#!/bin/bash
#
# CommandMate - start and stop an isolated server for a real-environment run
# (Issue #3359). `.commandmate/uat.yaml` calls it for `up` / `down`; the daily
# check (#3312) is meant to call it too.
#
#   bash scripts/uat/run-server.sh up      --port <port> --run-dir <dir> [--wait-listen <sec>] [--own-home]
#   bash scripts/uat/run-server.sh down    --run-dir <dir>
#   bash scripts/uat/run-server.sh cleanup
#
# What makes it safe to run next to other servers:
#
#   - Every run has its own id (UTC yymmddHHMMSS + 15 random bits), and its private tmux server
#     lives on /tmp/cmuat-<port>-<run id>/tmux.sock. The socket is not under
#     <run dir> because a unix socket path is capped at 104 bytes on macOS.
#   - `up` records, in <run dir>/uat-run.state, the server pid and the
#     CM_DB_PATH read off that pid's own environment. `down` stops the pid only
#     when (a) it is the pid LISTENING on the port (or nothing listens yet) and
#     (b) its environment's CM_DB_PATH is under <run dir>. Otherwise it stops
#     nothing and fails. It never looks a process up by the port alone: whoever
#     else listens there is left alone.
#   - The socket directory carries `run-dir`, a pointer back to the state, so
#     the next `up` (or `cleanup`) can find what a killed run left behind. It
#     stops a leftover only when every owner the state records (server_pid, its
#     group, and up_pid — the `up` writes its own pid before it makes the socket
#     directory and empties it where it writes status=up) is shown gone; anything
#     alive, unknown or unreadable is kept and logged, and is not a failure (#4683). Taking the lock says nothing about runs under another
#     CM_RUN_LOCK_DIR, which share the socket base. An `up` whose --run-dir holds
#     the state of such a run that has not ended refuses before it writes there.
#   - The shared run lock (run-lock.sh, the machine-wide lock of scripts/lib/machine-lock.sh)
#     is taken before anything starts and released after the server is gone. The server is
#     started as the leader of a process group of its own and waits for a signal; the lock's
#     owner is then rewritten with that group (pgid=) and the server's pid under a new token
#     (<run id>-g<pid>) BEFORE the signal, so the lock outlives the `up` shell and is held
#     while any process of the group is alive (docs/design/run-lock-machine-lock-4288.md).
#     `down` stops the server and what is left of its group (only what is shown to be this
#     run's), then releases the lock as the head of its queue; it says "stopped" only then.
#   - Whose run it acts on (#4814): `up` fixes its own run in memory when it forks the server (run id,
#     server pid and start time, lock token, port, run dir, socket directory), and its failure trap stops,
#     releases and removes by those alone — never by reading the state again, which another run on the
#     same run dir may have written. `down` reads the state once and decides by that copy. Both write the
#     state only after looking that it still records their run, and before they release the lock. Once
#     `down` has stopped the server the lock's holder is dead and the same lock's next `up` may recover it
#     and make the state again: the window between that look and the write is a known limit (#4906). Its
#     harm is the state's content only (old values in the new state, or the new run's lines lost); the
#     destructive acts are decided by memory and stay closed. `up` and `cleanup` refuse (exit 2) a CM_RUN_LOCK_DIR without CM_UAT_SOCK_BASE, or a
#     relative one of the two (run_lock_require_same_base).
#   - The launch mark (#4814 PR-C): `up` marks its server the way `commandmate start --daemon` does, through
#     dist/cli/utils/server-mark-cli.js (daemon.ts's writer: run-server.sh never builds a record). `prepare` names
#     the record before the fork (the server gets CM_SERVER_MARK=<record>), `write` writes it after the
#     CM_DB_PATH check and before the wait for the listen (never before go), from the caller's cwd before `up`
#     moved into the checkout, and only when the leader's start time is the one fixed at the fork. No entry, an
#     entry that fails, an answer that cannot be read or a record path the state cannot keep is a server started
#     unmarked (env-clean judges it as before): a mark never fails `up` nor signals its server. Whether the record
#     was written or not, `up` looks at its server once more before it says it is up (one that ended fails `up`).
#     `up`'s trap and `down` remove only the record at the path fixed in memory (down: its one read of the
#     state), and the entry removes it only when it is that run's (pgid, start time, run id), once the server is
#     shown gone (a leader that does not end on TERM keeps it).
#   - A failed `up` undoes what it made (its own pid, tmux server, socket
#     directory, lock) before it exits. With --wait-listen, `up` also waits for
#     the recorded pid to LISTEN on the port and fails when it exits first (for
#     a caller with no health check of its own; uat.yaml has one).
#   - No tmux call is waited for without end (#4923: CM_UAT_TMUX_LIMIT_SEC, else
#     30 s). Past the limit the command fails and says so. The client is left
#     (nothing is signalled), and a socket directory is kept while a call on its
#     socket is not seen to end: its pid is written into the directory
#     (tmux.unfinished), so the processes after this one keep it too.
#
# Isolation of the server itself (env -i, CM_DB_PATH / CM_ROOT_DIR / TMUX ...)
# is unchanged from #2590 / #3342; `.commandmate/uat.yaml` describes why. The
# server also runs with CM_UAT_ISOLATION=1 (#3360,
# docs/user-guide/uat-isolation.md): it writes none of the agents' shared hook
# files, grants no codex hook trust and reads no user-level claude settings.
# The shared-file record below is the check on that.
#
# --own-home (#3312, for the daily product-path check run as a dedicated OS
# user): the server runs with CM_UAT_ISOLATION=own-home and
# CM_UAT_DEDICATED_USER=$(id -un) instead. It then WRITES the agents' hook
# files, but only inside that user's own HOME (the server checks the user, the
# HOME and every path before each launch, and refuses otherwise). Put the
# sockets and the lock under that HOME with CM_UAT_SOCK_BASE / CM_RUN_LOCK_DIR.
# Its checks are .commandmate/uat-own-home.yaml.
# `down` still records whether the shared files changed, and does not fail on
# it: under own-home they are the dedicated user's, written on purpose. Without
# --own-home nothing changes.
#
# Test hooks: CM_UAT_SOCK_BASE (default /tmp) moves the socket directories,
# CM_UAT_SERVER_ENTRY (default dist/server/server.js) replaces the server.
#
# bash 3.2 compatible (macOS /bin/bash).

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
. "$REPO_ROOT/scripts/uat/run-lock.sh"
. "$REPO_ROOT/scripts/lib/port-pids.sh"

SOCK_BASE="${CM_UAT_SOCK_BASE:-/tmp}"
SOCK_BASE="${SOCK_BASE%/}"
SERVER_ENTRY="${CM_UAT_SERVER_ENTRY:-dist/server/server.js}"
# The entry over daemon.ts's launch-mark writer (#4814 PR-C); without it the server starts unmarked.
SERVER_MARK_CLI="$REPO_ROOT/dist/cli/utils/server-mark-cli.js"
STATE_NAME="uat-run.state"
# A unix socket path may be at most 104 bytes on macOS, including the NUL.
SOCK_PATH_MAX=103
STOP_WAIT_TENTHS=100

log() {
    echo "run-server: $*" >&2
}

# ---------------------------------------------------------------------- tmux

# The sockets a tmux call was started on and not seen to end: one "|<socket>|" a call (#4923).
TMUX_UNFINISHED=""

# tmux_await <pid> — waits for a tmux call put in the background: its own status once it has ended, 124 once more than
# the limit passed on the clock (whole seconds) and it is still there 1 s later. Only whether it is there is looked at
# (kill -0): nothing is sent to a client that does not answer, it is left running (#4923). The limit is
# CM_UAT_TMUX_LIMIT_SEC (a whole number, 1 or more, of 5 digits at most), else 30 s, and is left in TMUX_AWAIT_LIMIT for
# the caller's message.
# The same letters in scripts/uat/run-server.sh and scripts/agent-health/product/lib.sh, which do not load each other.
tmux_await() {
    local limit=${CM_UAT_TMUX_LIMIT_SEC:-30} from
    case "$limit" in
        *[!0-9]* | ??????*) limit=30 ;;
    esac
    TMUX_AWAIT_LIMIT=$((10#$limit))
    [ "$TMUX_AWAIT_LIMIT" -ge 1 ] || TMUX_AWAIT_LIMIT=30
    from=$(date +%s)
    while kill -0 "$1" 2>/dev/null; do
        if [ "$(date +%s)" -gt $((from + TMUX_AWAIT_LIMIT)) ]; then
            # Looked at once more: a clock that jumped (a Mac waking) does not fail a call about to end. A clock set
            # back is not allowed for: the wait is only longer.
            sleep 1
            ! kill -0 "$1" 2>/dev/null || return 124
            break
        fi
        sleep 0.05 2>/dev/null || sleep 1
    done
    wait "$1" 2>/dev/null
}

# tmux_settle <socket> <what> <pid> — tmux_await for a call marked in TMUX_UNFINISHED before it was started. The mark
# goes once the call is seen to end; a call that does not end is said, and its mark stays.
tmux_settle() {
    local rc
    tmux_await "$3"
    rc=$?
    if [ "$rc" -eq 124 ]; then
        tmux_record "$1" "$3"
        log "the tmux $2 on $1 did not answer in $TMUX_AWAIT_LIMIT s: its client (pid $3) is left running and the socket directory is kept; by hand, once that process is stopped: tmux -S $1 kill-server; rm -rf ${1%/tmux.sock}"
        return 124
    fi
    TMUX_UNFINISHED=${TMUX_UNFINISHED/"|$1|"/}
    return "$rc"
}

# tmux_record <socket> <pid> — writes a client that was not seen to end into the socket directory, for the processes
# after this one (the reclaim, the next `up` / `cleanup`). Added to: a later call that answers takes no pid out (#4923).
tmux_record() {
    [ -n "$2" ] && [ -d "${1%/tmux.sock}" ] || return 0
    echo "$2" >>"${1%/tmux.sock}/tmux.unfinished"
}

# tmux_record_marked — the same from the clean-up after an INT / TERM during a wait: `$!` is the client waited on, and
# is written for every socket still marked (for another socket it does not count, tmux_client_left).
tmux_record_marked() {
    local marks=$TMUX_UNFINISHED client
    # bash 3.2: under `set -u`, `$!` cannot be read before anything was put in the background, not even as ${!:-}.
    set +u
    client=$!
    set -u
    while [ -n "$marks" ]; do
        marks=${marks#|}
        tmux_record "${marks%%|*}" "$client"
        marks=${marks#*|}
    done
}

# tmux_client_left <socket dir> — 0, with its pid on stdout, when a client written in <socket dir>/tmux.unfinished is
# still that client: alive, with the socket's path in its command line (a pid used again is not one). A command line
# that cannot be read counts as that client. Nothing is sent to it. The same letters in both files (#4923).
tmux_client_left() {
    local client line
    [ -f "$1/tmux.unfinished" ] || return 1
    while read -r client; do
        kill -0 "$client" 2>/dev/null || continue
        line=$(ps -ww -o command= -p "$client" 2>/dev/null)
        case "$line" in
            '' | *"$1/tmux.sock"*)
                echo "$client"
                return 0
                ;;
        esac
    done <"$1/tmux.unfinished"
    return 1
}

# tmux_unfinished <socket dir> — 0, and says so, when a call on its socket was started and not seen to end.
tmux_unfinished() {
    local sock="$1/tmux.sock"
    case "$TMUX_UNFINISHED" in
        *"|$sock|"*) ;;
        *) return 1 ;;
    esac
    log "$1 is kept: a tmux call on its socket was not seen to end; by hand, once that client is stopped: tmux -S $sock kill-server; rm -rf $1"
}

# ---------------------------------------------------------------- state file

# state_get <state file> <key>
state_get() {
    [ -f "$1" ] || return 0
    sed -n "s/^$2=//p" "$1" | tail -n 1
}

# state_set <state file> <key> <value> — replaces the key, atomically.
state_set() {
    local file=$1 key=$2 value=$3 tmp
    tmp="$file.tmp.$$"
    {
        [ -f "$file" ] && grep -v "^$key=" "$file"
        printf '%s=%s\n' "$key" "$value"
    } >"$tmp" && mv -f "$tmp" "$file"
}

# state_set_owned <state file> <run id> <key> <value> — state_set after looking that the file is there and
# records <run id> (#4814 M4): a state that is not there when it looks is not written (nor made), and a state
# that records another run is not written. 1, logged, when it did not write. The look and the write are two
# steps: a run that makes the
# state again between them (the same lock's next `up` after a `down` stopped the server, or an `up` under
# another lock) can still get this value. That window is a known limit (#4906); its harm is the state's
# content only.
state_set_owned() {
    if [ -z "$2" ] || [ ! -f "$1" ] || [ "$(state_get "$1" run_id)" != "$2" ]; then
        log "${1:-the state} no longer records run ${2:-?}: $3 is not written there"
        return 1
    fi
    state_set "$1" "$3" "$4"
}

# ------------------------------------------------------------- verification

# server_lstart_of <pid> — the process's start time as ps prints it in the C locale and UTC (blanks squeezed),
# or nothing when ps cannot say. `up` fixes it when it forks the server; a stop compares it (#4814 M4).
server_lstart_of() {
    LC_ALL=C TZ=UTC0 ps -o lstart= -p "$1" 2>/dev/null | tr -s ' ' | sed 's/^ //; s/ $//'
}

# env_value_of <pid> <name> — a variable from the process's own environment.
env_value_of() {
    ps eww -o command= -p "$1" 2>/dev/null | tr ' ' '\n' | sed -n "s/^$2=//p" | head -n 1
}

# group_members <G> — the pids (not the leader <G>) whose process group is <G>, one per
# line. Returns 1 when ps cannot say. Zombies are listed (a zombie keeps its group alive).
group_members() {
    local out
    out=$(ps -A -o pid= -o pgid= 2>/dev/null) || return 1
    [ -n "$out" ] || return 1
    printf '%s\n' "$out" | awk -v g="$1" '$2 == g && $1 != g { print $1 }'
}

# member_in_group <G> <pid> — 0 when <pid> is alive and ps says its process group is <G> now; 1 when it
# is gone, in another group, or ps cannot say (unknown is "not a member").
member_in_group() {
    kill -0 "$2" 2>/dev/null || return 1
    [ "$(ps -o pgid= -p "$2" 2>/dev/null | tr -d ' ')" = "$1" ] || return 1
    return 0
}

# signal_member <G> <TERM|KILL> <pid> — the one place a member of a group is sent a signal (design §12 of
# docs/design/run-lock-machine-lock-4288.md, pr1b-4): just before the send it looks again (alive, in group
# <G> now) and sends nothing to a pid that is not, or cannot be shown to be — a number seen in <G> earlier may
# be somebody else's by now. 0 when it was sent, 1 when it was not.
signal_member() {
    member_in_group "$1" "$3" || return 1
    kill -s "$2" "$3" 2>/dev/null
}

# drain_members <G> <pid>... — TERM, grace, KILL for those of the pids that are still in group <G>
# (one by one, never the group's number: an emptied group's number may be reused). Every signal goes
# through signal_member, which looks at the pid again just before it. Returns 0 when the group <G> is
# empty afterwards (ESRCH), 1 when it is not or cannot be shown to be.
drain_members() {
    local g=$1 p alive="" i
    shift
    for p in "$@"; do
        member_in_group "$g" "$p" && alive="$alive $p"
    done
    if [ -n "$alive" ]; then
        log "stopping what is left of group $g:$alive"
        for p in $alive; do signal_member "$g" TERM "$p" || true; done
        i=0
        while [ $i -lt 50 ]; do
            [ "$(lock_obs_kill0 group "-$g")" = gone ] && return 0
            sleep 0.1
            i=$((i + 1))
        done
        # The grace may have been long: a pid that ended meanwhile may be somebody else's by now.
        for p in $alive; do signal_member "$g" KILL "$p" || true; done
        i=0
        while [ $i -lt 20 ]; do
            [ "$(lock_obs_kill0 group "-$g")" = gone ] && return 0
            sleep 0.1
            i=$((i + 1))
        done
    fi
    [ "$(lock_obs_kill0 group "-$g")" = gone ]
}

# stop_recorded <state copy> [new|old]
#
# Stops the server recorded in <state copy> (the text of a state read once, or the memory of `up`'s
# trap; #4814 M4), verified: alive, not a zombie, started when the copy says (server_lstart, when it
# records one), its CM_DB_PATH under the run dir, listening alone on the port (or not yet), and — in
# the new form — the leader of a group of its own. server_pid_stopped goes to DOWN_STATE_FILE only
# while that file still records the copy's run. Sets LEADER_STATE: unrecorded | dead | zombie | alive-unverified |
# alive-verified, and, for a verified leader in the new form, GROUP_SNAPSHOT (the pids that were in
# its group while it lived; GROUP_SNAPSHOT_RC 1 when ps could not say). LEADER_STUCK=1 when it was
# sent TERM and did not end. Returns 0 when it is gone (or was never started), 1 when it refused or
# the pid would not exit.
LEADER_STATE=""
LEADER_STUCK=0
GROUP_SNAPSHOT=""
GROUP_SNAPSHOT_RC=0
# A pid the caller is the parent of (up's trap): reaped with `wait` as soon as it has ended.
DOWN_REAP_PID=""
# The state file the procedure below may write (server_pid_stopped), only while it records the copy's run.
DOWN_STATE_FILE=""
stop_recorded() {
    local copy=$1 form=${2:-new} pid port run_dir lstart now db listeners i kout stat leads
    LEADER_STATE=unrecorded
    LEADER_STUCK=0
    GROUP_SNAPSHOT=""
    GROUP_SNAPSHOT_RC=0
    pid=$(text_get "$copy" server_pid)
    port=$(text_get "$copy" port)
    run_dir=$(text_get "$copy" run_dir)
    lstart=$(text_get "$copy" server_lstart)
    [ -n "$pid" ] || return 0
    kout=$(lock_obs_kill0 pid "$pid")
    case "$kout" in
        alive) ;;
        gone)
            LEADER_STATE=dead
            return 0
            ;;
        *)
            LEADER_STATE="alive-unverified"
            log "pid $pid cannot be observed (${kout#unknown:}): not stopping it"
            return 1
            ;;
    esac
    stat=$(ps -o stat= -p "$pid" 2>/dev/null | tr -d ' ')
    case "$stat" in
        Z*)
            LEADER_STATE=zombie
            log "pid $pid is a zombie (its parent $(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ') has not reaped it): not stopping anything"
            return 1
            ;;
    esac
    LEADER_STATE="alive-unverified"
    if [ -z "$run_dir" ] || [ -z "$port" ]; then
        log "the state has no run_dir/port: not stopping pid $pid"
        return 1
    fi
    if [ -z "$lstart" ] && [ -n "$(text_get "$copy" lock_token)" ]; then
        log "the state records no start time for pid $pid (a run of the new form records one): it cannot be shown to be that run's, not stopping it"
        return 1
    fi
    if [ -n "$lstart" ]; then
        now=$(server_lstart_of "$pid")
        if [ "$now" != "$lstart" ]; then
            log "pid $pid started at '${now:-?}', not at the recorded '$lstart' (its number may be somebody else's now): not stopping it"
            return 1
        fi
    fi
    db=$(env_value_of "$pid" CM_DB_PATH)
    case "$db" in
        "$run_dir"/*) ;;
        *)
            log "pid $pid ($(describe_pid "$pid")) has CM_DB_PATH='$db', not under $run_dir: not stopping it"
            return 1
            ;;
    esac
    listeners=$(find_listen_pids_by_port "$port" | tr '\n' ' ')
    listeners="${listeners% }"
    if [ -n "$listeners" ] && [ "$listeners" != "$pid" ]; then
        log "port $port is listened on by '$listeners', not by the recorded pid $pid: not stopping anything"
        return 1
    fi
    if [ "$form" = new ]; then
        leads=$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')
        if [ "$leads" != "$pid" ]; then
            log "pid $pid does not lead a process group of its own (pgid '$leads'): not stopping it"
            return 1
        fi
    fi
    LEADER_STATE="alive-verified"
    if [ "$form" = new ]; then
        if GROUP_SNAPSHOT=$(group_members "$pid"); then
            GROUP_SNAPSHOT=$(printf '%s' "$GROUP_SNAPSHOT" | tr '\n' ' ')
        else
            GROUP_SNAPSHOT=""
            GROUP_SNAPSHOT_RC=1
        fi
    fi
    log "stopping $pid ($(describe_pid "$pid"))"
    # The observations above took time: the start time is looked at again, and the signal follows it at once
    # (#4814 r3b: no command, log or subshell between the look and the send).
    if [ -n "$lstart" ] && [ "$(server_lstart_of "$pid")" != "$lstart" ]; then
        LEADER_STATE="alive-unverified"
        log "pid $pid no longer started at the recorded '$lstart': not stopping it"
        return 1
    fi
    kill "$pid" 2>/dev/null || true
    i=0
    while [ $i -lt $STOP_WAIT_TENTHS ] && ! run_lock_child_ended "$pid"; do
        sleep 0.1
        i=$((i + 1))
    done
    if ! run_lock_child_ended "$pid"; then
        LEADER_STUCK=1
        log "pid $pid did not exit within $((STOP_WAIT_TENTHS / 10)) s"
        return 1
    fi
    if [ "$DOWN_REAP_PID" = "$pid" ]; then wait "$pid" 2>/dev/null; fi
    state_set_owned "$DOWN_STATE_FILE" "$(text_get "$copy" run_id)" server_pid_stopped "$pid" || true
    return 0
}

# down_classify <state copy> — prints what the lock's record is, against the copy of uat-run.state
# (design §2.4): t1 | t0-up-alive | t0-up-dead | old | other | absent.
down_classify() {
    local copy=$1 run_id lock_token server_pid
    run_id=$(text_get "$copy" run_id)
    lock_token=$(text_get "$copy" lock_token)
    server_pid=$(text_get "$copy" server_pid)
    run_lock_begin "$(run_lock_dir)"
    lock_obs_owner down-owner "$(run_lock_dir)"
    run_lock_end
    case "$LOB_CLASS" in
        missing)
            echo absent
            ;;
        record)
            if [ -n "$lock_token" ] && [ "$LOB_TOKEN" = "$lock_token" ]; then
                echo t1
            elif [ "$LOB_TOKEN" = "$run_id" ]; then
                if [ -z "$lock_token" ] && [ -z "$LOB_PGID" ] && [ "$LOB_PID" = "$server_pid" ]; then
                    echo old
                elif run_lock_child_ended "$LOB_PID"; then
                    echo t0-up-dead
                else
                    echo t0-up-alive
                fi
            else
                echo other
            fi
            ;;
        *)
            echo other
            ;;
    esac
}

# What `down` does, and what the failure trap of `up` does after the signal (design §2.4 tables C and
# C′), in two halves so that its caller writes the state and compares the shared-file record between
# them, before it releases the lock (#4814 N1). Not under the lock: `down` holds neither the lock nor the
# head of its queue, and once the server is stopped the same lock's next `up` may recover the lock and
# make the state again. Every write looks first that the state still records the copy's run; the window
# between that look and the write is a known limit (#4906): its harm is the state's content only, the
# stop, the release and the removal being decided by the copy:
#
#   down_stop <state copy> [<record class>] — stop the server and, in the new form, what is left of its
#     group when that is shown to be this run's. Returns 0 when the release may be asked (the server and
#     its group are gone, or the leader would not exit: the release then defers), 1 with DOWN_STATUS
#     (stop-refused | stop-refused-group | stop-refused-lock) otherwise. Sets DOWN_SERVER_STOPPED and
#     DOWN_CLASS (the lock's record against the copy).
#   down_release <state copy> — release the lock as the head under the copy's tokens. DOWN_STATUS
#     stopped only when the release answered released or missing (returns 0), else stop-refused-lock.
#
# Everything is decided by the copy (#4814 M4): the text of a state read once, or `up`'s memory. The form
# (new / old) is the copy's lock_token's.
DOWN_STATUS=""
DOWN_SERVER_STOPPED=0
DOWN_CLASS=""
down_stop() {
    local copy=$1 class=${2:-} lock_token server_pid run_dir form=new members="" p db unverified="" gs
    DOWN_STATUS=stop-refused
    DOWN_SERVER_STOPPED=0
    lock_token=$(text_get "$copy" lock_token)
    server_pid=$(text_get "$copy" server_pid)
    run_dir=$(text_get "$copy" run_dir)
    [ -n "$class" ] || class=$(down_classify "$copy")
    DOWN_CLASS=$class
    case "$class" in
        t0-up-alive)
            log "up (pid $(run_lock_field "$(run_lock_dir)" pid)) is still running and holds the lock: wait for it to finish, or stop it, then run down again"
            DOWN_STATUS=stop-refused-lock
            return 1
            ;;
        old) form=old ;;
    esac
    # The older form is the copy's (design §2.4, as cleanup_leftovers): no lock_token, whatever the lock holds.
    [ -n "$lock_token" ] || form=old
    if ! stop_recorded "$copy" "$form"; then
        if [ "$LEADER_STUCK" -ne 1 ]; then
            DOWN_STATUS=stop-refused
            return 1
        fi
    fi
    if [ "$form" = new ] && [ "$LEADER_STUCK" -ne 1 ] && [ -n "$server_pid" ]; then
        case "$LEADER_STATE" in
            alive-verified)
                if [ "$GROUP_SNAPSHOT_RC" -ne 0 ]; then
                    log "ps cannot say who else is in group $server_pid: only the server was stopped, the lock is kept"
                    DOWN_STATUS=stop-refused-group
                    return 1
                fi
                members=$GROUP_SNAPSHOT
                ;;
            dead)
                gs=$(lock_obs_kill0 group "-$server_pid")
                case "$gs" in
                    gone) ;;
                    alive)
                        if members=$(group_members "$server_pid") && [ -n "$members" ]; then
                            members=$(printf '%s' "$members" | tr '\n' ' ')
                            for p in $members; do
                                db=$(env_value_of "$p" CM_DB_PATH)
                                case "$db" in
                                    "$run_dir"/*) ;;
                                    *) unverified="$unverified $p" ;;
                                esac
                            done
                            if [ -n "$unverified" ]; then
                                log "group $server_pid of the dead server still has:$unverified (CM_DB_PATH not under $run_dir, or not readable): not stopping them, the lock is kept"
                                DOWN_STATUS=stop-refused-group
                                return 1
                            fi
                        else
                            log "group $server_pid of the dead server is not empty and ps cannot say who is in it: the lock is kept"
                            DOWN_STATUS=stop-refused-group
                            return 1
                        fi
                        ;;
                    *)
                        log "group $server_pid of the dead server cannot be shown empty ($gs): the lock is kept"
                        DOWN_STATUS=stop-refused-group
                        return 1
                        ;;
                esac
                ;;
        esac
        # shellcheck disable=SC2086 # pids
        if ! drain_members "$server_pid" $members; then
            log "group $server_pid is not empty after KILL (left: $(group_members "$server_pid" | tr '\n' ' ')): the lock is kept"
            DOWN_STATUS=stop-refused-group
            return 1
        fi
    fi
    DOWN_SERVER_STOPPED=1
    return 0
}

down_release() {
    local copy=$1 run_id lock_token server_pid tokens
    run_id=$(text_get "$copy" run_id)
    lock_token=$(text_get "$copy" lock_token)
    server_pid=$(text_get "$copy" server_pid)
    tokens="$run_id"
    [ -z "$lock_token" ] || tokens="$tokens $lock_token"
    # shellcheck disable=SC2086 # the tokens are [A-Za-z0-9-]+
    run_lock_release_as_head $tokens
    case "$RUN_LOCK_RESULT" in
        released | missing)
            DOWN_STATUS=stopped
            return 0
            ;;
        deferred)
            if [ "$LEADER_STUCK" -eq 1 ]; then DOWN_SERVER_STOPPED=0; fi
            log "the lock is kept: its holder (pid $server_pid) or group is still there, or cannot be told"
            ;;
        kept) log "the lock is held by another run (token): this run's server is stopped" ;;
        not-head) log "could not become the head of the lock's queue within 10 s: run down again" ;;
        *) log "the lock's owner cannot be read: the lock is kept (${RUN_LOCK_RESULT:-unknown})" ;;
    esac
    DOWN_STATUS=stop-refused-lock
    return 1
}

# down_procedure <state file> [<record class>] — both halves on one read of <state file>, writing nothing
# but server_pid_stopped (to that file, while it records the run). Returns 0 only for stopped.
down_procedure() {
    local copy=""
    [ ! -f "$1" ] || copy=$(cat "$1" 2>/dev/null)
    DOWN_STATE_FILE=$1
    down_stop "$copy" "${2:-}" || return 1
    down_release "$copy"
}

# remove_socket_dir <socket dir> — stops the private tmux server and removes
# the directory. Only a directory this script made (it holds `run-dir`). 124,
# the directory kept, when a call on its socket (this stop, an earlier call, or
# the client of an earlier process) was not seen to end (#4923).
remove_socket_dir() {
    local dir=$1 sock client
    [ -n "$dir" ] && [ -d "$dir" ] || return 0
    if [ ! -f "$dir/run-dir" ]; then
        log "$dir was not made by this script: left alone"
        return 0
    fi
    sock="$dir/tmux.sock"
    if [ -S "$sock" ]; then
        TMUX_UNFINISHED="$TMUX_UNFINISHED|$sock|"
        tmux -S "$sock" kill-server >/dev/null 2>&1 </dev/null &
        tmux_settle "$sock" "server stop" $!
    fi
    tmux_unfinished "$dir" && return 124
    if client=$(tmux_client_left "$dir"); then
        log "$dir is kept: a tmux client of its socket was not seen to end and is still there (pid $client); by hand, once that process is stopped: tmux -S $sock kill-server; rm -rf $dir"
        return 124
    fi
    rm -rf "$dir"
}

# text_get <state text> <key> — state_get over a copy of the state already read (the last value wins).
text_get() {
    printf '%s\n' "$1" | sed -n "s/^$2=//p" | tail -n 1
}

# owners_judge <state text> — judges the owners a state records, from a copy the caller read once
# (#4683): its server_pid, that pid's process group (only in the new form, with lock_token), and the
# up_pid of the `up` that wrote it. OJ_GONE=1 only when there is at least one owner recorded and every
# one is gone (lock_obs_kill0 answers ESRCH); otherwise OJ_GONE=0 and OJ_WHY says what was alive, could
# not be told (EPERM, EIO, a pid that is not a number; a zombie answers alive) or was not recorded.
OJ_GONE=0
OJ_WHY=""
# 1 when the state records no owner at all (no server_pid, no up_pid).
OJ_NONE=0
owners_judge() {
    local text=$1 server_pid up_pid lock_token entry key pid kout n=0
    OJ_GONE=0
    OJ_WHY=""
    OJ_NONE=0
    server_pid=$(text_get "$text" server_pid)
    up_pid=$(text_get "$text" up_pid)
    lock_token=$(text_get "$text" lock_token)
    for entry in "server_pid:$server_pid" "up_pid:$up_pid"; do
        key=${entry%%:*}
        pid=${entry#*:}
        [ -n "$pid" ] || continue
        n=$((n + 1))
        case "$pid" in
            *[!0-9]*)
                OJ_WHY="$key '$pid' is not a pid"
                return 0
                ;;
        esac
        kout=$(lock_obs_kill0 pid "$pid")
        if [ "$kout" != gone ]; then
            OJ_WHY="$key $pid is $kout"
            return 0
        fi
    done
    if [ "$n" -eq 0 ]; then
        OJ_NONE=1
        OJ_WHY="no owner recorded (no server_pid, no up_pid)"
        return 0
    fi
    if [ -n "$lock_token" ] && [ -n "$server_pid" ]; then
        kout=$(lock_obs_kill0 group "-$server_pid")
        if [ "$kout" != gone ]; then
            OJ_WHY="process group $server_pid is $kout"
            return 0
        fi
    fi
    OJ_GONE=1
}

# cleanup_leftovers — what earlier runs left under the socket base: their socket directories (and the
# private tmux servers in them), and the state those point to (#4683).
#
# Holding the lock does NOT mean every `cmuat-*` is dead: a run under another lock (another
# CM_RUN_LOCK_DIR) shares the socket base. So a leftover is stopped — its tmux server killed, its
# directory removed, its state `status=cleaned` — only when the state it points to records owners and
# every one of them is gone (owners_judge). The state is read once and judged as that copy; nothing is
# read again to decide what to act on, and no server is signalled (its owners are gone). `status=cleaned`
# is written only while the state's run_id is still the one judged. Everything that cannot be read or
# told is kept and logged with the directory to remove by hand: an owner alive or unknown, no owner
# recorded, a `run-dir` pointer unreadable / empty / not absolute, a state missing or unreadable, a
# state whose sock_dir names another directory (the run dir was used again). Kept is not a failure:
# returns 0. A leftover whose tmux does not answer is kept too, without `status=cleaned`; the others are
# still looked at, and 1 is returned then (#4923: `cleanup` fails, `up` goes on).
cleanup_leftovers() {
    local dir run_dir state copy why run_id sock unanswered=0
    for dir in "$SOCK_BASE"/cmuat-*-*; do
        [ -d "$dir" ] && [ -O "$dir" ] && [ -f "$dir/run-dir" ] || continue
        why=""
        run_dir=""
        state=""
        copy=""
        if ! run_dir=$(cat "$dir/run-dir" 2>/dev/null); then
            why="its run-dir pointer cannot be read"
        elif [ -z "$run_dir" ]; then
            why="its run-dir pointer is empty"
        else
            case "$run_dir" in
                /*) ;;
                *) why="its run-dir pointer '$run_dir' is not an absolute path" ;;
            esac
        fi
        if [ -z "$why" ]; then
            state="$run_dir/$STATE_NAME"
            if [ ! -f "$state" ]; then
                why="no state at $state"
            elif ! copy=$(cat "$state" 2>/dev/null); then
                why="its state $state cannot be read"
            elif [ "$(basename "$(text_get "$copy" sock_dir)")" != "$(basename "$dir")" ]; then
                why="its state $state names another socket directory ($(text_get "$copy" sock_dir))"
            else
                owners_judge "$copy"
                [ "$OJ_GONE" -eq 1 ] || why=$OJ_WHY
            fi
        fi
        if [ -n "$why" ]; then
            sock="$dir/tmux.sock"
            log "leftover kept ($why): $dir (run dir ${run_dir:-?}); once its run is gone, remove it by hand: tmux -S $sock kill-server; rm -rf $dir"
            continue
        fi
        log "leftover stopped (every owner is gone): $dir (run dir $run_dir)"
        remove_socket_dir "$dir"
        if [ $? -eq 124 ]; then
            unanswered=1
            continue
        fi
        run_id=$(text_get "$copy" run_id)
        if [ -f "$state" ] && [ "$(state_get "$state" run_id)" = "$run_id" ]; then
            state_set "$state" status cleaned
        else
            log "$state no longer records run ${run_id:-?}: its status is left as it is"
        fi
    done
    return "$unanswered"
}

# ---------------------------------------------------------------- arguments

PORT=""
RUN_DIR=""
WAIT_LISTEN=0
OWN_HOME=0
parse_args() {
    while [ $# -gt 0 ]; do
        case "$1" in
            --port)
                PORT="${2:-}"
                shift 2 || shift
                ;;
            --run-dir)
                RUN_DIR="${2:-}"
                shift 2 || shift
                ;;
            --wait-listen)
                WAIT_LISTEN="${2:-}"
                shift 2 || shift
                ;;
            --own-home)
                OWN_HOME=1
                shift
                ;;
            *)
                log "unknown argument: $1"
                exit 2
                ;;
        esac
    done
}

require_run_dir() {
    if [ -z "$RUN_DIR" ]; then
        log "--run-dir is required"
        exit 2
    fi
}

# ------------------------------------------------------- shared-file record

# codex's two shared files are keyed by $CODEX_HOME alone, so they cannot be
# moved without moving codex's login. `up` decides ONE absolute CODEX_HOME (CH)
# and uses it for the record, the private tmux server and the server (#3358);
# `down` reads it back from the record instead of re-deriving it. The record is
# compared, never written back.
#
# <run dir>/codex-shared.sha256, one line per entry, the first word saying what
# the line is (add a new kind as one more `case` arm in each of the two
# functions below):
#   CODEX_HOME  <CH>          the decided home; the lines after it are relative to it
#   <sha256|absent>  <path>   a file under CH, path relative to CH
#   ABSOLUTE  <sha256|absent>  <path>
#                             a shared file outside CH, by absolute path (#3360):
#                             antigravity's ~/.gemini/config/hooks.json and
#                             copilot's ~/.copilot/settings.json (#3391)
#   OBSERVED  <sha256|absent>  <path>
#                             opencode V1's two records in ~/.commandmate (#4149).
#                             Reported, never a failure: the run's server is pointed
#                             away from them, and a production server on this machine
#                             keeps writing them, so a change does not say who did it.
#                             isolation.checks is what holds the run's server to it.
#   RUN_ID  <run id>          the run that wrote the record (#4814), last; `down` compares
#                             the record only when it is its copy's run's (a record
#                             without the line, from before, is compared as before).
#                             The record is written to a temporary file and moved in
#                             whole, and read once for both the RUN_ID and the hashes.
SHARED_RECORD_NAME="codex-shared.sha256"
CODEX_SHARED_FILES="hooks.json commandmate/cmate-agent-event.sh"

# sha_of <file> — its sha256, or "absent".
sha_of() {
    if [ -f "$1" ]; then
        shasum -a 256 "$1" | cut -d' ' -f1
    else
        echo absent
    fi
}

# decide_codex_home — sets CH. Returns 1 (with a message) for a value the run
# must not start with. Writes nothing.
#
# Absolute, because a relative value means the server's cwd for CommandMate
# and codex's own cwd for codex: two places. The server
# (src/config/system-directories.ts, VIRTUAL_FILESYSTEM_ROOTS) swaps a
# CODEX_HOME under /proc, /sys or /dev for ~/.codex, so the record would watch
# one place while the server writes another: refused in the lexical and the
# symlink-resolved form. An explicit value must already be a directory (a typo
# would silently check nothing); the default may be absent (no codex here).
decide_codex_home() {
    local ch_real d
    CH="$(python3 -c 'import os,sys; print(os.path.abspath(sys.argv[1]))' "${CODEX_HOME:-$HOME/.codex}")"
    ch_real="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$CH")"
    if [ -z "$CH" ] || [ -z "$ch_real" ]; then
        log "cannot resolve CODEX_HOME"
        return 1
    fi
    for d in "$CH" "$ch_real"; do
        case "$d" in
            /proc|/proc/*|/sys|/sys/*|/dev|/dev/*)
                log "CODEX_HOME is refused by the server (virtual filesystem): $d"
                return 1
                ;;
        esac
    done
    if [ -n "${CODEX_HOME:-}" ] && [ ! -d "$CH" ]; then
        log "CODEX_HOME is not an existing directory: $CH"
        return 1
    fi
}

# write_shared_record <record file> [<run id>] — needs CH. Published whole (a temporary file moved in): a
# reader never meets a record without its last line. 1 when the record is not made (as a write that failed):
# something at <record file> that is not a regular file (a directory, a FIFO, a symbolic link, anything else)
# is refused before the temporary file is made or anything is moved; and the move is judged again by what it
# did. A swap between the look and the move is a deliberate one with the same user's rights (out of scope).
write_shared_record() {
    local n tmp="$1.tmp.$$"
    if [ -L "$1" ] || { [ -e "$1" ] && [ ! -f "$1" ]; }; then
        log "$1 is there and is not a regular file: the shared-file record is not made there"
        return 1
    fi
    {
        printf 'CODEX_HOME  %s\n' "$CH"
        for n in $CODEX_SHARED_FILES; do
            printf '%s  %s\n' "$(sha_of "$CH/$n")" "$n"
        done
        # The server's os.homedir() is this $HOME (env -i passes it through).
        for n in "$HOME/.gemini/config/hooks.json" "$HOME/.copilot/settings.json"; do
            printf 'ABSOLUTE  %s  %s\n' "$(sha_of "$n")" "$n"
        done
        for n in "$HOME/.commandmate/opencode-sessions.json" "$HOME/.commandmate/opencode-ports.json"; do
            printf 'OBSERVED  %s  %s\n' "$(sha_of "$n")" "$n"
        done
        [ -z "${2:-}" ] || printf 'RUN_ID  %s\n' "$2"
    }>"$tmp" || {
        rm -f "$tmp"
        return 1
    }
    mv -f "$tmp" "$1" || {
        rm -f "$tmp"
        return 1
    }
    # Judged after the move, by what it did (no look before it): something that is not a file at <record
    # file> (a directory takes the temporary file in) is a record not made.
    if [ ! -f "$1" ] || [ -e "$1/${tmp##*/}" ]; then
        rm -f "$1/${tmp##*/}" 2>/dev/null
        log "$1 is not a file: the shared-file record is not made there"
        return 1
    fi
    return 0
}

# check_shared_record <record file> — 0 when nothing changed, 1 (with one
# message per change) otherwise. An OBSERVED line only sets OBSERVED_CHANGED.
# The record is read once. With SHARED_RECORD_RUN_CHECK=1 a record whose RUN_ID
# line is not SHARED_RECORD_RUN's is not compared: 1, SHARED_RECORD_OTHER=1
# (#4814; a record without the line, the older form, is compared).
OBSERVED_CHANGED=no
SHARED_RECORD_RUN_CHECK=0
SHARED_RECORD_RUN=""
SHARED_RECORD_OTHER=0
check_shared_record() {
    local kind rest base="" rc=0 h p text recorded
    SHARED_RECORD_OTHER=0
    if ! text=$(cat "$1" 2>/dev/null); then
        log "$1 cannot be read"
        return 1
    fi
    if [ "$SHARED_RECORD_RUN_CHECK" = 1 ]; then
        recorded=$(printf '%s\n' "$text" | sed -n 's/^RUN_ID  //p' | tail -n 1)
        if [ -n "$recorded" ] && [ "$recorded" != "$SHARED_RECORD_RUN" ]; then
            log "$1 is run $recorded's, not run ${SHARED_RECORD_RUN:-?}'s: it is not compared"
            SHARED_RECORD_OTHER=1
            return 1
        fi
    fi
    while read -r kind rest; do
        case "$kind" in
            '' | RUN_ID) ;;
            CODEX_HOME) base="$rest" ;;
            OBSERVED)
                h=${rest%%  *}
                p=${rest#*  }
                if [ "$(sha_of "$p")" != "$h" ]; then
                    log "opencode V1 record changed during the run: $p (not a failure: a production server writes it too)"
                    OBSERVED_CHANGED=yes
                fi
                ;;
            ABSOLUTE)
                h=${rest%%  *}
                p=${rest#*  }
                if [ "$(sha_of "$p")" != "$h" ]; then
                    log "shared agent hook file changed during the run: $p"
                    rc=1
                fi
                ;;
            *)
                if [ -z "$base" ]; then
                    log "$1: a file line before the CODEX_HOME line: $kind $rest"
                    rc=1
                elif [ "$(sha_of "$base/$rest")" != "$kind" ]; then
                    log "codex shared file changed during the run: $base/$rest"
                    rc=1
                fi
                ;;
        esac
    done <<RECORD
$text
RECORD
    return $rc
}

# ---------------------------------------------------------------- launch mark

# mark_prepare — sets UP_MARK_PATH to the record path the entry names (`prepare`: the private directory made,
# nothing written), or leaves it empty: no entry, an entry that failed or an answer that is not one absolute
# path without blanks is a server started unmarked (#4814 M6). Never fails `up`.
mark_prepare() {
    local out
    UP_MARK_PATH=""
    if [ ! -f "$SERVER_MARK_CLI" ]; then
        log "no launch mark: $SERVER_MARK_CLI is not there (the server starts unmarked)"
        return 0
    fi
    if ! out=$(node "$SERVER_MARK_CLI" prepare 2>/dev/null); then
        log "no launch mark: the record directory cannot be used (the server starts unmarked)"
        return 0
    fi
    case "$out" in
        /*) ;;
        *)
            log "no launch mark: the entry's answer is not a path (the server starts unmarked)"
            return 0
            ;;
    esac
    case "$out" in
        *[[:space:]]*)
            log "no launch mark: the entry's answer is not one path (the server starts unmarked)"
            return 0
            ;;
    esac
    UP_MARK_PATH=$out
}

# mark_write <caller's cwd> — the record of this run's server (UP_SERVER_PID leads its group), written by the
# entry, which writes it only when the leader's start time it reads is UP_SERVER_LSTART (fixed at the fork; the
# record holds the value it compared). A record not written is logged: the server then carries a mark nobody
# can verify (judged as unmarked), and `up` goes on.
mark_write() {
    [ -n "$UP_MARK_PATH" ] || return 0
    node "$SERVER_MARK_CLI" write --path "$UP_MARK_PATH" --pid "$UP_SERVER_PID" --lstart "$UP_SERVER_LSTART" \
        --cwd "$1" --repo-root "$REPO_ROOT" --run-id "$UP_TOKEN" 2>/dev/null ||
        log "the launch mark record was not written ($UP_MARK_PATH): env-clean judges this server as unmarked"
}

# mark_remove_recorded <state copy> — removes the record the copy names (mark_path; `up`'s memory or the text
# of a state read once), by the copy's server_pid, server_lstart and run_id alone: the entry removes it only
# when it is that run's complete record. One that is not (another run's, broken) is kept, and logged.
mark_remove_recorded() {
    local copy=$1 path
    path=$(text_get "$copy" mark_path)
    [ -n "$path" ] && [ -e "$path" ] && [ -f "$SERVER_MARK_CLI" ] || return 0
    node "$SERVER_MARK_CLI" remove --path "$path" --pgid "$(text_get "$copy" server_pid)" \
        --lstart "$(text_get "$copy" server_lstart)" --run-id "$(text_get "$copy" run_id)" 2>/dev/null ||
        log "the launch mark record $path is kept: it is not shown to be run $(text_get "$copy" run_id)'s"
}

# ------------------------------------------------------------------------ up

UP_TOKEN=""
UP_STATE=""
UP_DONE=0
UP_PHASE=before-go
UP_SERVER_PID=""
UP_CHILD_REAPED=0
UP_GO=""
UP_ACK=""
# What this run fixed in memory (#4814 M4): its trap decides every destructive act by these alone, never
# by reading uat-run.state again (another run may have written it meanwhile). UP_TOKEN is the run id.
UP_SERVER_LSTART=""
UP_LOCK_TOKEN=""
UP_PORT=""
UP_RUN_DIR=""
UP_SOCK_DIR=""
# The launch mark's record path (#4814 PR-C), fixed before the fork; empty for a server started unmarked.
UP_MARK_PATH=""

# up_memory_copy — this run's memory in the form of a state copy (for down_stop / down_release / mark_remove_recorded).
up_memory_copy() {
    printf 'run_id=%s\nserver_pid=%s\nserver_lstart=%s\nlock_token=%s\nport=%s\nrun_dir=%s\nsock_dir=%s\nmark_path=%s\n' \
        "$UP_TOKEN" "$UP_SERVER_PID" "$UP_SERVER_LSTART" "$UP_LOCK_TOKEN" "$UP_PORT" "$UP_RUN_DIR" "$UP_SOCK_DIR" "$UP_MARK_PATH"
}

# Undoes a failed `up`: only what this run made and recorded (design §4.5). Before `go` the server (the
# waiting child) is stopped by pid (before the publish) or by its group (after it) and the lock is
# released by D12; after `go` it is down's own procedure on the record t1, once a server that ended
# by itself has been reaped.
#
# #4814: what it stops, releases and removes is this run's memory (up_memory_copy, UP_SOCK_DIR), and
# `status` is written only into a state that still records this run (state_set_owned): the value it expects
# first, before it releases the lock (N1), and again only when the release did not give the value expected.
# A release that answers `kept` (the lock is another run's) writes nothing again: with this run's server
# shown gone that is `failed`, the socket directory removed whole. Before go the child is signalled only
# when its start time is the one fixed at the fork (UP_SERVER_LSTART); else it is left to withdraw by itself
# (lock_child_wait gives up once this shell is gone). After go, once the server is shown gone, the launch
# mark's record at UP_MARK_PATH is removed when it is this run's (mark_remove_recorded on the memory; before
# go no record has been written).
up_on_exit() {
    local rc=$? st expect sock_dir copy
    [ "$UP_DONE" -eq 1 ] && return 0
    [ -n "$UP_TOKEN" ] || return 0
    # Before anything else is put in the background: the client an INT / TERM left waited on (#4923).
    tmux_record_marked
    up_exit_mark trap
    log "up failed (exit $rc): removing what this run made"
    sock_dir=$UP_SOCK_DIR
    DOWN_STATE_FILE=$UP_STATE
    if [ "$UP_PHASE" = after-go ]; then
        run_lock_reap_if_ended "$UP_SERVER_PID"
        DOWN_REAP_PID=$UP_SERVER_PID
        copy=$(up_memory_copy)
        if down_stop "$copy" t1; then
            # The server is shown gone: its record goes, by this run's memory alone (#4814 PR-C, M4).
            [ "$LEADER_STUCK" -eq 1 ] || mark_remove_recorded "$copy"
            expect=failed
            [ "$LEADER_STUCK" -ne 1 ] || expect=failed-server-left
            [ -z "$UP_STATE" ] || state_set_owned "$UP_STATE" "$UP_TOKEN" status "$expect" || true
            down_release "$copy"
            case "$RUN_LOCK_RESULT" in
                released | missing) st=failed ;;
                kept) st=$expect ;;
                *) st=failed-server-left ;;
            esac
            if [ "$st" != "$expect" ] && [ "$RUN_LOCK_RESULT" != kept ] && [ -n "$UP_STATE" ]; then
                state_set_owned "$UP_STATE" "$UP_TOKEN" status "$st" || true
            fi
        else
            st=failed-server-left
            [ -z "$UP_STATE" ] || state_set_owned "$UP_STATE" "$UP_TOKEN" status "$st" || true
        fi
    else
        if [ -n "$UP_SERVER_PID" ] && [ "$UP_CHILD_REAPED" != 1 ] &&
            { [ -z "$UP_SERVER_LSTART" ] || [ "$(server_lstart_of "$UP_SERVER_PID")" != "$UP_SERVER_LSTART" ]; }; then
            log "pid $UP_SERVER_PID is not shown to be the child this run forked (start time '${UP_SERVER_LSTART:-?}'): not signalling it; a waiting child withdraws once this shell is gone"
            UP_CHILD_REAPED=1
        fi
        if [ -n "$UP_SERVER_PID" ] && [ "$UP_CHILD_REAPED" != 1 ]; then
            if [ -n "$RUN_LOCK_G" ]; then
                lock_stop_gate "$RUN_LOCK_G" "$UP_SERVER_PID"
            else
                kill -s KILL "$UP_SERVER_PID" 2>/dev/null
                wait "$UP_SERVER_PID" 2>/dev/null
            fi
            UP_CHILD_REAPED=1
        fi
        [ -z "$UP_STATE" ] || [ ! -f "$UP_STATE" ] || state_set_owned "$UP_STATE" "$UP_TOKEN" status failed || true
        run_lock_release "$UP_TOKEN"
        case "$RUN_LOCK_RESULT" in
            released | missing | none) st=failed ;;
            *)
                # The release did not release (deferred, kept, not-head, unknown): written again, into a state
                # that still records this run only.
                st=failed-lock-left
                [ -z "$UP_STATE" ] || [ ! -f "$UP_STATE" ] || state_set_owned "$UP_STATE" "$UP_TOKEN" status "$st" || true
                ;;
        esac
    fi
    if [ "$st" = failed-server-left ]; then
        # Our server could not be verified or stopped: keep the lock and the pointer, so `down` / the next run deal with it.
        remove_socket_dir_tmux_only "$sock_dir"
    else
        remove_socket_dir "$sock_dir"
    fi
    rm -rf "$UP_GO" "$UP_ACK" 2>/dev/null
    exit "$rc"
}

remove_socket_dir_tmux_only() {
    local sock="$1/tmux.sock"
    [ -n "$1" ] && [ -S "$sock" ] || return 0
    TMUX_UNFINISHED="$TMUX_UNFINISHED|$sock|"
    tmux -S "$sock" kill-server >/dev/null 2>&1 </dev/null &
    tmux_settle "$sock" "server stop" $!
}

# Test seam only (#4859 r3): with mark:up-exit in CM_VERIFY_TEST_HANDOFF and CM_VERIFY_TEST_HANDOFF_DIR set, each
# way out of `up`'s after-go part (E1〜E11, OK; and `trap`, up_on_exit's start) appends a line to <dir>/up-exits:
# `<name> go=<present|absent> t=<now> ack=<ack's mtime|-> dl=<the child's deadline|->` (times by perl's Time::HiRes;
# "-" when it cannot say; dl is cmd_up's `deadline`, the one handed to the child).
# Without the seam it does nothing.
up_exit_mark() { # <name>
    [ -n "${CM_VERIFY_TEST_HANDOFF_DIR:-}" ] || return 0
    case ",${CM_VERIFY_TEST_HANDOFF:-}," in *",mark:up-exit,"*) ;; *) return 0 ;; esac
    local go=absent times
    [ -n "$UP_GO" ] && [ -d "$UP_GO" ] && go=present
    times=$(perl -MTime::HiRes=time,stat -e 'my @s = stat($ARGV[0]); printf "t=%.3f ack=%s", time, (@s ? sprintf("%.3f", $s[9]) : "-")' "${UP_ACK:-/nonexistent}" 2>/dev/null) || times="t=- ack=-"
    printf '%s go=%s %s dl=%s\n' "$1" "$go" "$times" "${deadline:--}" >> "$CM_VERIFY_TEST_HANDOFF_DIR/up-exits" 2>/dev/null || true
    return 0
}

fail_up() { # <message> — says why and ends `up`; the state and the release are up_on_exit's
    log "up: $1"
    exit 1
}

# up_handoff_fail <stage> — a step of the handover failed while this shell lives (table D, UAT column).
# Never waits for the child's own deadline: the KILL is followed by a `wait` that returns at once.
up_handoff_fail() {
    local stage=$1
    if [ "$stage" = abort ]; then
        # `go` was already there: did the child start (ack) or withdraw?
        case "$(run_lock_abort_settle "$UP_SERVER_PID" "$UP_ACK")" in
            acked) stage=abort-acked ;;
            stuck) kill -s KILL "$UP_SERVER_PID" 2>/dev/null ;;
        esac
    fi
    case "$stage" in
        arg | token | group | tmp | mv)
            # before the publish: the child waits alone in its group, signal its pid only
            kill -s KILL "$UP_SERVER_PID" 2>/dev/null
            wait "$UP_SERVER_PID" 2>/dev/null
            UP_CHILD_REAPED=1
            ;;
        verify | verify-unreadable | signal)
            # published, `go` not made: the group only when the leader is alive and leads it (never an unchecked number)
            if [ "$(lock_obs_kill0 pid "$UP_SERVER_PID")" = alive ] &&
                [ "$(lock_obs_pgid handoff-group "$UP_SERVER_PID")" = "$UP_SERVER_PID" ]; then
                kill -s KILL -- "-$UP_SERVER_PID" 2>/dev/null
                wait "$UP_SERVER_PID" 2>/dev/null
                UP_CHILD_REAPED=1
                lock_drain_group "$UP_SERVER_PID" 1
            else
                kill -s KILL "$UP_SERVER_PID" 2>/dev/null
                wait "$UP_SERVER_PID" 2>/dev/null
                UP_CHILD_REAPED=1
            fi
            ;;
        abort)
            # the child withdrew without making ack and ended: reap it
            wait "$UP_SERVER_PID" 2>/dev/null
            UP_CHILD_REAPED=1
            ;;
        abort-acked)
            # the child started: the trap runs down's procedure on t1
            UP_PHASE=after-go
            ;;
    esac
    fail_up "handoff-failed stage=${stage%%-*}"
}

# up_server_ended — 0 when the server has ended (ESRCH or a zombie of this shell, which is reaped here).
up_server_ended() {
    run_lock_child_ended "$UP_SERVER_PID" || return 1
    wait "$UP_SERVER_PID" 2>/dev/null
    UP_CHILD_REAPED=1
    return 0
}

# up_refuse_live_run_dir — ends `up` (exit 1) when <run dir>/uat-run.state is there and records owners
# that are not all shown gone, or cannot be read (#4683 C4): a run under another lock must not lose its
# record. The status does not let it through (#4814): an `up` that is still alive keeps its up_pid in a
# state whose status a `down` wrote as stopped, and its trap would meet the new run. Only an ended status
# (stopped / cleaned / failed) with no owner recorded at all (an `up` that failed before its fork) is let
# through as it is. A recorded pid that is alive may be that run's or a number used again; either way it
# is refused (the safe side). Such a run may be live, so the message offers another --run-dir first and
# `down` only for a run known to be the caller's (`down` stops a server it can verify whichever lock it
# ran under).
# Known limit: two calls on the same run dir under two different locks at once are not excluded from each
# other (the window between this judgement and the `rm -f` of the state in cmd_up).
up_refuse_live_run_dir() {
    local state="$RUN_DIR/$STATE_NAME" copy status why=""
    [ -e "$state" ] || return 0
    if ! copy=$(cat "$state" 2>/dev/null); then
        why="it cannot be read"
    else
        status=$(text_get "$copy" status)
        owners_judge "$copy"
        [ "$OJ_GONE" -eq 1 ] && return 0
        case "$status" in
            stopped | cleaned | failed)
                [ "$OJ_NONE" -eq 1 ] && return 0
                why="run $(text_get "$copy" run_id), status $status, but $OJ_WHY (that run's, or its number used again)"
                ;;
            *) why="run $(text_get "$copy" run_id), status ${status:-?}: $OJ_WHY" ;;
        esac
    fi
    fail_up "the run dir $RUN_DIR holds the state of a run that is not shown gone ($why); it may be a live run, under this lock or another: use another --run-dir; run scripts/uat/run-server.sh down --run-dir $RUN_DIR only if you know that run is yours (down stops a server it can verify, whichever lock it ran under)"
}

cmd_up() {
    local run_id sock_dir sock tmux_pid tmux_rc db db_from isolation=1 deadline v limit_exit limit_t0 caller_cwd listen_from look_from look_end
    # The launch mark's launcherCwd / worktreeRoot are the caller's (#4814 PR-C), read before `up` moves anywhere.
    caller_cwd=$PWD
    # --own-home (#3312): appended after CM_UAT_ISOLATION=1 on the server line,
    # so env sets the later value. Empty otherwise (the expansion below is the
    # bash 3.2 `set -u` safe form of an empty array).
    local own_home_env=()
    # Test seams only, set across env -i (empty in production; ${arr[@]+...} is the bash 3.2 form).
    local test_seams=()
    # CM_SERVER_MARK=<record> for the server when the launch is marked (#4814 PR-C); empty otherwise.
    local mark_env=()
    if [ "$OWN_HOME" -eq 1 ]; then
        isolation=own-home
        own_home_env=(CM_UAT_ISOLATION=own-home "CM_UAT_DEDICATED_USER=$(id -un)")
    fi
    if [ -z "$PORT" ] || [ -z "$RUN_DIR" ]; then
        log "up needs --port and --run-dir"
        exit 2
    fi
    case "$PORT$WAIT_LISTEN" in
        *[!0-9]*)
            log "--port and --wait-listen must be numbers"
            exit 2
            ;;
    esac
    # #4814 M5: the lock and the sockets it guards on one basis, before anything is made.
    if ! run_lock_require_same_base; then
        log "$RUN_LOCK_ERROR"
        exit 2
    fi
    # Not a child of another run: a token left in the environment would "inherit" a live run's lock.
    unset CM_RUN_LOCK_TOKEN
    # Before anything is made or started (#3358).
    decide_codex_home || exit 1
    mkdir -p "$RUN_DIR" || exit 1
    RUN_DIR="$(cd "$RUN_DIR" && pwd)"

    run_id="$(date -u +%y%m%d%H%M%S)-$(printf '%04x' $RANDOM)"
    if ! run_lock_acquire uat $$ "$run_id" "$RUN_DIR"; then
        if [ -n "$RUN_LOCK_HOLDER_RUN_DIR" ]; then
            log "$RUN_LOCK_ERROR; stop it with: scripts/uat/run-server.sh down --run-dir $RUN_LOCK_HOLDER_RUN_DIR"
        else
            log "$RUN_LOCK_ERROR"
        fi
        exit 1
    fi
    UP_TOKEN="$run_id"
    UP_PORT=$PORT
    UP_RUN_DIR=$RUN_DIR
    UP_PHASE=before-go
    UP_CHILD_REAPED=0
    UP_SERVER_PID=""
    trap up_on_exit EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM

    # What it keeps (alive, unknown, unreadable) is logged and is not a failure (#4683). Its status (1 when a
    # leftover's tmux did not answer, #4923) is `cleanup`'s: `up` goes on.
    cleanup_leftovers

    # C4 (#4683): this run dir's state may be another lock's live run. It is not removed nor written
    # unless that run ended (stopped / cleaned / failed) or its owners are all shown gone.
    up_refuse_live_run_dir

    sock_dir="$SOCK_BASE/cmuat-$PORT-$run_id"
    sock="$sock_dir/tmux.sock"
    if [ "${#sock}" -gt $SOCK_PATH_MAX ]; then
        log "socket path is ${#sock} bytes, over the $SOCK_PATH_MAX-byte limit: $sock"
        exit 1
    fi

    UP_STATE="$RUN_DIR/$STATE_NAME"
    rm -f "$UP_STATE"
    state_set "$UP_STATE" run_id "$run_id"
    # The `up` itself is an owner until the server is recorded (#4683): written before the socket
    # directory, so a cleanup meeting that directory sees a live run and keeps it.
    state_set "$UP_STATE" up_pid "$$"
    state_set "$UP_STATE" port "$PORT"
    state_set "$UP_STATE" run_dir "$RUN_DIR"
    state_set "$UP_STATE" sock_dir "$sock_dir"
    UP_SOCK_DIR=$sock_dir
    state_set "$UP_STATE" isolation "$isolation"
    state_set "$UP_STATE" status starting

    mkdir -p "$RUN_DIR/root" || exit 1
    write_shared_record "$RUN_DIR/$SHARED_RECORD_NAME" "$run_id" || exit 1

    mkdir -m 700 "$sock_dir" || exit 1
    printf '%s\n' "$RUN_DIR" >"$sock_dir/run-dir" || exit 1
    state_set "$UP_STATE" created "$sock_dir"

    # The tmux server is started from the caller's normal environment: one born
    # under `env -i` loses Keychain access and a claude session in it comes up
    # logged out. Always -S: a bare tmux would reach the user's own server. Its
    # environment is what a codex it launches inherits when hook setup fails and
    # CommandMate leaves CODEX_HOME off the launch line, so it carries CH too.
    # Each call is put in the background and waited for with a limit (#4923). Its socket is marked first, so the
    # clean-up after a call not seen to end (also after an INT / TERM during the wait) keeps the directory. No
    # output is the caller's: a client that is left would hold the caller's pipes.
    TMUX_UNFINISHED="$TMUX_UNFINISHED|$sock|"
    CODEX_HOME="$CH" tmux -S "$sock" new-session -d -s keepalive 'sleep 86400' >/dev/null 2>"$sock_dir/tmux.err" </dev/null &
    tmux_settle "$sock" "server start" $!
    tmux_rc=$?
    cat "$sock_dir/tmux.err" >&2
    [ "$tmux_rc" -eq 0 ] || exit 1
    TMUX_UNFINISHED="$TMUX_UNFINISHED|$sock|"
    tmux -S "$sock" display-message -p '#{pid}' >"$sock_dir/tmux.pid" 2>/dev/null </dev/null &
    tmux_settle "$sock" "pid query" $!
    [ $? -ne 124 ] || exit 1
    tmux_pid="$(cat "$sock_dir/tmux.pid" 2>/dev/null)"
    [ -n "$tmux_pid" ] || exit 1
    state_set "$UP_STATE" tmux_pid "$tmux_pid"

    # #4814 PR-C: the record is named before the fork and handed to the server; it is written after go.
    mark_prepare
    [ -z "$UP_MARK_PATH" ] || mark_env=("CM_SERVER_MARK=$UP_MARK_PATH")

    cd "$REPO_ROOT" || exit 1
    # The handover's signal (go) and receipt (ack) are named by this run: a second `up` on the same run dir
    # (after `down`) never meets an earlier run's. Removed and seen absent before the fork, or nothing starts.
    UP_GO="$RUN_DIR/handoff-$run_id.go"
    UP_ACK="$RUN_DIR/handoff-$run_id.ack"
    rm -rf "$UP_GO" "$UP_ACK" 2>/dev/null
    if [ -e "$UP_GO" ] || [ -e "$UP_ACK" ] || [ -L "$UP_GO" ] || [ -L "$UP_ACK" ]; then
        fail_up "handoff-failed stage=arg"
    fi
    deadline=$(($(date +%s) + HANDOFF_WAIT_SEC))
    for v in CM_VERIFY_TEST_HANDOFF CM_VERIFY_TEST_HANDOFF_DIR CM_VERIFY_TEST_OBS_FAULT CM_VERIFY_TEST_OBS_FAULT_FILE; do
        [ -z "${!v+x}" ] || test_seams+=("$v=${!v}")
    done
    # The server is started as the leader of a group of its own (set -m) and waits for `go` before it
    # execs: the lock's owner names that group first (run_lock_set_pid), then the signal is made.
    set -m
    # shellcheck disable=SC2016 # the child's script is single-quoted on purpose: its $1..$5 are the child's
    env -i HOME="$HOME" PATH="$PATH" USER="${USER:-}" LOGNAME="${LOGNAME:-}" SHELL="${SHELL:-/bin/sh}" \
        CODEX_HOME="$CH" LANG="${LANG:-en_US.UTF-8}" TERM="${TERM:-xterm-256color}" \
        TMUX="$sock,$tmux_pid,0" \
        NODE_ENV=production CM_PORT="$PORT" CM_BIND=127.0.0.1 CM_UAT_ISOLATION=1 \
        ${own_home_env[@]+"${own_home_env[@]}"} \
        CM_DB_PATH="$RUN_DIR/uat.db" CM_ROOT_DIR="$RUN_DIR/root" \
        CM_OPENCODE_V2_DIR="$RUN_DIR/opencode-v2" CM_AGENT_HOOKS_DIR="$RUN_DIR/hooks" \
        CM_AGENT_ROLE_ARTIFACTS_DIR="$RUN_DIR/agent-roles" \
        CM_OPENCODE_SESSION_FILE="$RUN_DIR/opencode-sessions.json" \
        CM_OPENCODE_PORT_FILE="$RUN_DIR/opencode-ports.json" \
        ${test_seams[@]+"${test_seams[@]}"} \
        ${mark_env[@]+"${mark_env[@]}"} \
        nohup /bin/bash -c '. "$1" || exit 75; lock_child_wait "$2" "$3" "$4" "$5" || exit 75; unset CM_VERIFY_TEST_HANDOFF CM_VERIFY_TEST_HANDOFF_DIR CM_VERIFY_TEST_OBS_FAULT CM_VERIFY_TEST_OBS_FAULT_FILE; shift 6; exec "$@"' \
        cm-uat-child "$REPO_ROOT/scripts/lib/machine-lock.sh" "$UP_GO" "$UP_ACK" "$deadline" "$$" -- node "$SERVER_ENTRY" >"$RUN_DIR/server.log" 2>&1 </dev/null &
    UP_SERVER_PID=$!
    set +m
    # #4814 M4: fixed in memory before anything is written: the trap's stop and release are decided by these.
    UP_LOCK_TOKEN="$run_id-g$UP_SERVER_PID"
    UP_SERVER_LSTART=$(server_lstart_of "$UP_SERVER_PID")
    if [ -z "$UP_SERVER_LSTART" ]; then
        # A run of the new form is stopped only by its start time: without one nothing is sent to the pid (it
        # cannot be shown to be the child). `go` is not made: the waiting child withdraws by itself once this
        # shell is gone (lock_child_wait), and the trap does not signal it (UP_SERVER_LSTART is empty).
        if run_lock_child_ended "$UP_SERVER_PID"; then
            wait "$UP_SERVER_PID" 2>/dev/null
            UP_CHILD_REAPED=1
            log "the server (pid $UP_SERVER_PID) exited at once; see $RUN_DIR/server.log"
            fail_up "handoff-failed stage=ack"
        fi
        fail_up "server-lstart-unreadable (ps -o lstart= said nothing for pid $UP_SERVER_PID): not signalling it, go is not made"
    fi
    if ! state_set "$UP_STATE" server_pid "$UP_SERVER_PID" ||
        ! state_set "$UP_STATE" lock_token "$UP_LOCK_TOKEN" ||
        ! state_set "$UP_STATE" server_lstart "$UP_SERVER_LSTART"; then
        kill -s KILL "$UP_SERVER_PID" 2>/dev/null
        wait "$UP_SERVER_PID" 2>/dev/null
        UP_CHILD_REAPED=1
        fail_up "state-write-failed"
    fi
    # #4814 PR-C: the record's path is kept for `down`, but it is not one of the child's must-haves: a state that
    # does not take it publishes no record (never written, so nothing to remove) and the server runs on unmarked.
    if [ -n "$UP_MARK_PATH" ] && ! state_set "$UP_STATE" mark_path "$UP_MARK_PATH"; then
        log "the launch mark's path could not be kept in $UP_STATE: no record is written (env-clean judges this server as unmarked)"
        UP_MARK_PATH=""
    fi
    run_lock_set_pid "$run_id" "$UP_SERVER_PID" "$UP_SERVER_PID" "$UP_GO" || up_handoff_fail "$RUN_LOCK_STAGE"
    UP_PHASE=after-go

    # #4859 (K16): `up` is a success only once the child made its receipt (ack: it goes on to exec the server).
    # `go` stays until then (the child may look late). ack is read again after each other observation, so a receipt
    # made in between is never read as its absence:
    #   - the child ended: with ack (it took the handover, then ended) the server ended — exit 1 at once, the reaped
    #     pid not looked at again; without ack, stage=ack;
    #   - the limit (the child's own deadline + 2 s, daily.sh's form) passed: with ack it is a receipt; without, the
    #     waiting child is sent one KILL — to its group only when ps shows it leads one (never an unchecked number,
    #     as up_handoff_fail), else to its pid — then looked at every 0.1 s for 2 s (elapsed) and reaped only once it
    #     has ended (run_lock_child_ended); if it has not ended in 2 s it is not reaped here and is left to down's
    #     procedure (after-go, up_on_exit). Its group is not drained here. On E6 (the pid alone) its group is then
    #     watched, never signalled, for 2 s (elapsed) to empty. Then stage=ack.
    # Test seams only: pause:up-ack-wait (CM_VERIFY_TEST_HANDOFF) holds `up` between its look at ack and the others;
    # mark:up-exit names each way out (up_exit_mark E1〜E11, OK), the limit's KILL (E5-kill, E6-kill) and the end of
    # the wait for the child after it (E5-reaped, E6-reaped): times only, not ways.
    while :; do
        if [ -d "$UP_ACK" ]; then
            up_exit_mark E1
            break
        fi
        lock_test_pause up-ack-wait
        if up_server_ended; then
            if [ -d "$UP_ACK" ]; then
                log "the server (pid $UP_SERVER_PID) exited at once; see $RUN_DIR/server.log"
                up_exit_mark E2
                exit 1
            fi
            log "the server (pid $UP_SERVER_PID) exited at once; see $RUN_DIR/server.log"
            up_exit_mark E3
            fail_up "handoff-failed stage=ack"
        fi
        if [ "$(date +%s)" -gt $((deadline + 2)) ]; then
            if [ -d "$UP_ACK" ]; then
                up_exit_mark E4
                break
            fi
            log "the server (pid $UP_SERVER_PID) did not take the handover by its deadline; stopping it"
            if [ "$(lock_obs_pgid handoff-group "$UP_SERVER_PID")" = "$UP_SERVER_PID" ]; then
                limit_exit=E5
                up_exit_mark E5-kill
                kill -s KILL -- "-$UP_SERVER_PID" 2>/dev/null
            else
                limit_exit=E6
                up_exit_mark E6-kill
                kill -s KILL "$UP_SERVER_PID" 2>/dev/null
            fi
            # Each wait below is cut by elapsed time, not by a count of sleeps: 2 s on `date +%s`'s whole seconds, so
            # up to 3 s of real time, plus one `sleep 1` where `sleep` takes no fraction.
            limit_t0=$(date +%s)
            while [ "$(date +%s)" -le $((limit_t0 + 2)) ]; do
                if run_lock_child_ended "$UP_SERVER_PID"; then
                    wait "$UP_SERVER_PID" 2>/dev/null
                    UP_CHILD_REAPED=1
                    break
                fi
                sleep 0.1 2>/dev/null || sleep 1
            done
            up_exit_mark "$limit_exit-reaped"
            # E6 only: the pid alone was KILLed, so a member of its group may stay. On macOS down cannot verify that
            # member's environment and leaves it; the group is watched (kill -0, no signal: its number was never
            # shown) for up to 2 s to empty before `fail_up`. What stays is down's (after-go).
            if [ "$limit_exit" = E6 ]; then
                limit_t0=$(date +%s)
                while [ "$(date +%s)" -le $((limit_t0 + 2)) ] \
                    && [ "$(lock_obs_kill0 up-limit-group "-$UP_SERVER_PID")" = alive ]; do
                    sleep 0.1 2>/dev/null || sleep 1
                done
            fi
            up_exit_mark "$limit_exit"
            fail_up "handoff-failed stage=ack"
        fi
        sleep 0.05 2>/dev/null || sleep 1
    done

    # Record CM_DB_PATH as the running pid sees it, not as this script meant it. The limit is the clock's (5 s in
    # whole seconds), not a count of reads: a slow ps does not stretch it. It is read at least once (#4923).
    db=""
    db_from=$(date +%s)
    while :; do
        if up_server_ended; then
            log "the server (pid $UP_SERVER_PID) exited at once; see $RUN_DIR/server.log"
            up_exit_mark E7
            exit 1
        fi
        db=$(env_value_of "$UP_SERVER_PID" CM_DB_PATH)
        # Test seam only (fault:up-db-unreadable in CM_VERIFY_TEST_HANDOFF): the environment reads as unreadable.
        if lock_test_fault up-db-unreadable; then db=""; fi
        [ -z "$db" ] || break
        [ "$(date +%s)" -le $((db_from + 5)) ] || break
        sleep 0.1
    done
    case "$db" in
        "$RUN_DIR"/*) ;;
        *)
            log "pid $UP_SERVER_PID has CM_DB_PATH='$db', not under $RUN_DIR"
            up_exit_mark E8
            exit 1
            ;;
    esac
    # #4814 (T2 row 5): the success end writes only its own run's state; another run's there (another lock on
    # the same run dir) fails this `up`, and the trap undoes this run from memory.
    state_set_owned "$UP_STATE" "$run_id" db_path "$db" || fail_up "state-owned-by-another-run"
    # #4814 PR-C: the launch mark's record, after the CM_DB_PATH check and before the wait for the listen (never
    # before go, #4551). Whether it is written or not, what follows looks at the server as before.
    mark_write "$caller_cwd"
    # #4953: the limit is the clock's (whole seconds), not a count of looks, and each look asks about this server's pid
    # alone: a look at the whole port can take many seconds on a busy machine. The clean-up's look stays whole.
    listen_from=$(date +%s)
    look_from=$listen_from
    while [ "$WAIT_LISTEN" -gt 0 ] && ! find_listen_pids_by_port "$PORT" "$UP_SERVER_PID" | grep -qx "$UP_SERVER_PID"; do
        look_end=$(date +%s)
        if up_server_ended; then
            log "the server (pid $UP_SERVER_PID) exited before it listened on $PORT; see $RUN_DIR/server.log"
            up_exit_mark E9
            exit 1
        fi
        if [ "$look_end" -gt $((listen_from + WAIT_LISTEN)) ]; then
            log "the server (pid $UP_SERVER_PID) did not listen on $PORT within $WAIT_LISTEN s (the last look took $((look_end - look_from)) s)"
            up_exit_mark E10
            exit 1
        fi
        sleep 0.1 2>/dev/null || sleep 1
        look_from=$(date +%s)
    done
    # The `up` stops being an owner once the run is up (#4683): the server (and its group) is what keeps
    # the run alive from here, and a reused pid must not keep a dead run's leftover.
    state_set_owned "$UP_STATE" "$run_id" up_pid "" || fail_up "state-owned-by-another-run"
    state_set_owned "$UP_STATE" "$run_id" status up || fail_up "state-owned-by-another-run"
    # #4814 PR-C (§3-3): whether the record was written or not, the server is looked at once more after the last
    # state write, just before `up` says it is up (without --wait-listen nothing above looked after the record):
    # still there (not ended) and started when the fork fixed (UP_SERVER_LSTART). Otherwise exit 1, the way after
    # go (the trap's down on this run's memory, which writes status again). The two writes above looked at the
    # state's ownership. A server that ends after `up` returned is left to `down` and to the checks (a window kept).
    if up_server_ended || [ "$(server_lstart_of "$UP_SERVER_PID")" != "$UP_SERVER_LSTART" ]; then
        log "the server (pid $UP_SERVER_PID) ended, or is no longer the one started at '$UP_SERVER_LSTART', before up's end; see $RUN_DIR/server.log"
        up_exit_mark E11
        exit 1
    fi
    UP_DONE=1
    up_exit_mark OK
    trap - EXIT INT TERM
    rm -rf "$UP_GO" "$UP_ACK" 2>/dev/null
    log "up: run $run_id, pid $UP_SERVER_PID, port $PORT, tmux $sock"
}

# ---------------------------------------------------------------------- down

# The state is read once (the copy) and every decision is the copy's: what is stopped and released, the
# socket directory, the launch mark's record (removed once the server is gone, when it is the copy's run's), `isolation`, the run whose state and record are written and compared (#4814 M4). The
# writes to the state and the comparison of the shared-file record are made after the stop and before the
# release (N1): `status` as expected first (stop-refused-lock when the lock's record is another run's, else
# stopped), written again only when the release answered otherwise (deferred / not-head / unknown, or
# released / missing after a stop-refused-lock); `kept` writes nothing again. Every write is to a state that
# still records the copy's run (state_set_owned). `down` does not hold the lock meanwhile: after the stop the
# same lock's next `up` may come in, and between state_set_owned's look and its write it can still get this
# run's values (a known limit, #4906; the stop, the release and the removal are the copy's and stay closed).
cmd_down() {
    local state copy run_id sock_dir rc=0 go=0 expect record
    require_run_dir
    RUN_DIR="$(cd "$RUN_DIR" 2>/dev/null && pwd)" || {
        log "no run dir: refusing to stop anything by port"
        exit 1
    }
    state="$RUN_DIR/$STATE_NAME"
    if [ ! -f "$state" ]; then
        log "no $state: nothing recorded, and nothing is stopped by port"
        exit 1
    fi
    if ! copy=$(cat "$state" 2>/dev/null); then
        log "$state cannot be read: nothing is stopped"
        exit 1
    fi
    run_id=$(text_get "$copy" run_id)
    sock_dir=$(text_get "$copy" sock_dir)
    record="$RUN_DIR/$SHARED_RECORD_NAME"
    DOWN_STATE_FILE=$state

    if down_stop "$copy"; then
        go=1
        # The server is shown gone: the record the copy names goes, when it is the copy's run's (#4814 PR-C, M4).
        [ "$LEADER_STUCK" -eq 1 ] || mark_remove_recorded "$copy"
        expect=stopped
        [ "$DOWN_CLASS" != other ] || expect=stop-refused-lock
    else
        expect=$DOWN_STATUS
    fi
    state_set_owned "$state" "$run_id" status "$expect" || true

    # Fail when the run rewrote codex's shared hook or relay script, or
    # antigravity's ~/.gemini/config/hooks.json, or copilot's
    # ~/.copilot/settings.json. Under --own-home (#3312) the change is recorded
    # (the messages, and shared_changed in the state) but is not a failure.
    # A record another run wrote (its RUN_ID line) is not compared, and fails (#4814): check_shared_record
    # reads the record once for both.
    if [ -f "$record" ]; then
        SHARED_RECORD_RUN_CHECK=1
        SHARED_RECORD_RUN=$run_id
        if [ "$(text_get "$copy" isolation)" = "own-home" ]; then
            if check_shared_record "$RUN_DIR/$SHARED_RECORD_NAME"; then
                state_set_owned "$state" "$run_id" shared_changed no || true
            elif [ "$SHARED_RECORD_OTHER" -eq 1 ]; then
                rc=1
            else
                state_set_owned "$state" "$run_id" shared_changed yes || true
                log "own-home: the dedicated user's shared hook files changed (recorded, not a failure)"
            fi
        else
            check_shared_record "$RUN_DIR/$SHARED_RECORD_NAME" || rc=1
        fi
        [ "$SHARED_RECORD_OTHER" -eq 1 ] || state_set_owned "$state" "$run_id" opencode_v1_real_changed "$OBSERVED_CHANGED" || true
    fi

    if [ "$go" -eq 1 ]; then
        down_release "$copy"
        if [ "$DOWN_STATUS" != "$expect" ] && [ "$RUN_LOCK_RESULT" != kept ]; then
            state_set_owned "$state" "$run_id" status "$DOWN_STATUS" || true
        fi
    fi
    if [ "$DOWN_STATUS" = stopped ] || [ "$DOWN_SERVER_STOPPED" -eq 1 ]; then
        remove_socket_dir "$sock_dir"
        # A tmux that did not answer: `down` fails, with what it did before as it is (#4923).
        [ $? -ne 124 ] || rc=1
    else
        # The lock stays when the server or its group may still be running (or the lock is another run's).
        remove_socket_dir_tmux_only "$sock_dir"
    fi
    [ "$DOWN_STATUS" = stopped ] || rc=1
    exit $rc
}

# ------------------------------------------------------------------- cleanup

cmd_cleanup() {
    local token
    token="cleanup-$$-$RANDOM"
    # #4814 M5: the lock and the sockets it guards on one basis, before anything is made.
    if ! run_lock_require_same_base; then
        log "$RUN_LOCK_ERROR"
        exit 2
    fi
    unset CM_RUN_LOCK_TOKEN
    if ! run_lock_acquire cleanup $$ "$token"; then
        log "$RUN_LOCK_ERROR"
        exit 1
    fi
    cleanup_leftovers
    local rc=$?
    run_lock_release "$token"
    exit $rc
}

# ---------------------------------------------------------------------- main

main() {
    local subcommand="${1:-}"
    [ $# -gt 0 ] && shift
    parse_args "$@"
    case "$subcommand" in
        up) cmd_up ;;
        down) cmd_down ;;
        cleanup) cmd_cleanup ;;
        *)
            echo "usage: run-server.sh up --port <port> --run-dir <dir> [--own-home] | down --run-dir <dir> | cleanup" >&2
            exit 2
            ;;
    esac
}

# Sourcing defines the functions only (the tests call decide_codex_home and
# the record functions without starting anything).
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
    main "$@"
fi
