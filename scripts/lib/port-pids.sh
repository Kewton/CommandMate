#!/bin/bash
#
# CommandMate - which process is the server on this port?
#
# Sourced, not executed, by stop.sh / stop-server.sh / start.sh /
# build-and-start.sh / status.sh / health-check.sh:
#
#   SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
#   source "$SCRIPT_DIR/lib/port-pids.sh"
#
# Issue #2473: only a process that LISTENS on the port is the server.
# `lsof -i:<port>` matches every socket whose local OR remote port is <port>,
# so without `-sTCP:LISTEN` it also returns each process holding a connection
# TO the port: the browser showing CommandMate (Chrome's network service,
# which carries every other tab's traffic too), another session's
# `commandmate wait`, a hook relay's curl. stop.sh sent all of them SIGTERM
# and, two seconds later, SIGKILL, and logged nothing but their PIDs.
#
# .claude/lib/process-utils.sh (/worktree-cleanup) sources this file too.
# This file does not depend on it: scripts/ must work without .claude/.
#
# bash 3.2 compatible (macOS /bin/bash).

# find_listen_pids_by_port <port> [<pid>]
#
# Prints the PIDs listening on TCP <port>: one per line, numeric,
# deduplicated [D1-002]. Prints nothing when nobody listens. Returns 0, so it is
# safe under `set -e` and inside `$(...)`.
#
# With LISTEN_LOOKUP_STRICT set it returns 1 when it could not be told who
# listens, which is not the same as "nobody" (Issue #4919: a stop must not take
# the one for the other), and says on stderr why and what to do. So for whatever
# takes something away when nobody listens: a stop, and a build that replaces
# .next. A script that only reports, or starts (a server that finds its port taken
# ends before it touches anything), goes without and gets one warning line.
#
# lsof only. ss prints the name a process gave itself on the line its PID is read
# from, so that PID can be made up; fuser names everyone with a socket on that
# LOCAL port, so also whoever holds an accepted connection.
#
# +w, because -t means -w: lsof gives a warning when it could not read all of a
# table, and then has the same answer as for "nobody". Which warnings are about
# that is not told apart: with any of them it is not known who listens.
#
# With <pid>, only whether that process listens there (quick on a busy machine). -a: without it, "or".
find_listen_pids_by_port() {
    local port=$1 out="" pids="" rc=0 told=true why="lsof failed or gave a warning"
    if ! command -v lsof &>/dev/null; then
        told=false  # no lsof
        why="lsof was not found"
    else
        out=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t +w ${2:+-a -p "$2"} 2>&1) || rc=$?
        pids=$(printf '%s\n' "$out" | grep -E '^[0-9]+$' || true)
        # 1 is "nobody" and also an error, but an error is described.
        if [ "$rc" -gt 1 ] || { [ "$rc" -eq 1 ] && [ -n "$pids" ]; } ||
            printf '%s\n' "$out" | grep -qvE '^[0-9]*$'; then
            told=false
        fi
    fi
    printf '%s\n' "$pids" | grep -E '^[0-9]+$' | sort -u || true
    [ "$told" = false ] || return 0
    if [ -n "${LISTEN_LOOKUP_STRICT:-}" ]; then
        explain_failed_look "$out" >&2
        return 1
    fi
    echo "WARNING: $why, so who listens on port $port is not known for sure." >&2
}

# explain_failed_look <what lsof printed>
#
# Why a stop does not know who listens, and what its user can do.
explain_failed_look() {
    if ! command -v lsof &>/dev/null; then
        echo "  lsof was not found. Install it, or stop the server by hand:"
    else
        echo "  lsof failed, or gave a warning, so its answer may be incomplete:"
        printf '%s\n' "$1" | grep -vE '^([0-9]+|p[0-9]+|f[0-9]+|n.*:[0-9]+)?$' | head -5 | cut -c1-200 | sed 's/^/    /'
        echo "  Put that right, or stop the server by hand:"
    fi
    echo "    docs/user-guide/cli-setup-guide.md \"ポート競合\" / docs/en/user-guide/cli-setup-guide.md \"Port Conflict\""
}

# describe_pid <pid>
#
# The command line of <pid> on one line (tabs and newlines flattened, cut at
# 400 characters), or "command unavailable" when ps cannot say, typically
# because the process exited between the lookup and this call.
describe_pid() {
    local cmd
    cmd=$(ps -ww -o command= -p "$1" 2>/dev/null || true)
    cmd=$(printf '%s' "$cmd" | tr '\t\r\n' '   ' | sed -e 's/^ *//' -e 's/ *$//' | cut -c1-400)
    printf '%s\n' "${cmd:-command unavailable}"
}

# print_port_targets <verb> <pid>...
#
# One line per PID, "<verb> <pid> (<command line>)", e.g.
#   Stopping 31511 (node dist/server/server.js)
# Call it BEFORE sending the signal. Once a process is gone its PID says
# nothing about what it was: Issue #2473 could not tell what 51331 had been.
print_port_targets() {
    local verb=$1 pid
    shift
    for pid in "$@"; do
        echo "$verb $pid ($(describe_pid "$pid"))"
    done
}

# ---------------------------------------------------------------------------
# Issue #4919: is that server ours to stop?
# ---------------------------------------------------------------------------
# A port, or a number in logs/server.pid, says nothing about whose process it
# is: in a checkout without a .env the port is 3000, and a stop there ended the
# production server of another checkout. So stop.sh and stop-server.sh signal
# only a process whose working directory IS their own checkout, decide about
# all of them before the first signal, and when one cannot be decided signal
# none, leave the PID file as it is and exit 1.
#
# The judgement itself is live-checkout.cjs's `owner`. These functions only ask
# it and put the answers together.

# judge_owners <checkout> <pid>...
#
# One line per PID, tabs between: pid, start, start in epoch seconds, verdict
# (own / other / unreadable / gone), detail (the cwd of an other, the reason of
# an unreadable). What gives no such answer is unreadable.
judge_owners() {
    local checkout=$1 judge answers="" why="live-checkout.cjs gave no answer" pid line
    shift
    judge="$(dirname "${BASH_SOURCE[0]}")/live-checkout.cjs"
    if ! command -v node &>/dev/null; then
        why="node not found on PATH"
    elif [ $# -gt 0 ]; then
        answers=$(node "$judge" owner --checkout "$checkout" "$@" 2>/dev/null) || answers=""
    fi
    for pid in "$@"; do
        line=$(printf '%s\n' "$answers" |
            grep -E "^$pid"$'\t[0-9]+\t[0-9]+\t(own|other|unreadable|gone)\t.|'"^$pid"$'\t-\t-\t(unreadable|gone)\t.' | head -1)
        [ -n "$line" ] || line=$(printf '%s\t-\t-\tunreadable\t%s' "$pid" "$why")
        printf '%s\n' "$line"
    done
}

# print_not_ours <checkout>
#
# Says, for each line of judge_owners on stdin that is an other or unreadable,
# who that is and where it runs (or why that is not known).
print_not_ours() {
    local pid verdict detail
    while IFS=$'\t' read -r pid _ _ verdict detail; do
        case "$verdict" in
            other) echo "  PID $pid runs from $detail ($(describe_pid "$pid"))" ;;
            unreadable) echo "  PID $pid could not be checked: $detail ($(describe_pid "$pid"))" ;;
        esac
    done
    echo "  This checkout: $1"
}

# process_tree <pid>: it and every process that came out of it.
process_tree() {
    ps -axo pid=,ppid= 2>/dev/null | awk -v root="$1" '
        { parent[$1] = $2 }
        END {
            for (pid in parent) {
                up = pid
                for (n = 0; up != root && (up in parent) && n < 1000; n++) up = parent[up]
                if (up == root) print pid
            }
        }'
}

# server_processes <pid>
#
# The server logs/server.pid names: that process, every process that came out of
# it, and the members of its process group. Both, because `nohup npm start &` in
# a script does not lead a group of its own, and because a member of its group
# may have lost its parent. Without this very stop: neither what it runs nor what
# it was started from, should it be run from inside the server.
server_processes() {
    ps -axo pid=,ppid=,pgid= 2>/dev/null | awk -v root="$1" -v self="$$" '
        function under(pid, top, n) {
            for (n = 0; pid != top && (pid in parent) && n < 1000; n++) pid = parent[pid]
            return pid == top
        }
        { parent[$1] = $2; group[$1] = $3 }
        END {
            for (pid in parent) {
                if (pid != root) {
                    if (!under(pid, root) && group[pid] != root) continue
                    if (under(pid, self) || under(self, pid)) continue
                }
                print pid
            }
        }'
}

# listen_ports_of <pid>...
#
# The TCP ports these processes listen on, lowest first. Returns 1 when that
# could not be read, which is not the same as "none"; with LISTEN_LOOKUP_STRICT it
# says why, as find_listen_pids_by_port does.
listen_ports_of() {
    local out="" rc=0
    if command -v lsof &>/dev/null; then
        # What is not a field is an error message or a warning. 1 is also what it
        # returns when one of the processes listens on nothing.
        out=$(lsof +w -nP -a -iTCP -sTCP:LISTEN -p "$(echo "$@" | tr ' ' ',')" -Fn 2>&1) || rc=$?
        if [ "$rc" -le 1 ] && ! printf '%s\n' "$out" | grep -qvE '^(p[0-9]+|f[0-9]+|n.*:[0-9]+)?$'; then
            printf '%s\n' "$out" | sed -n 's/^n.*:\([0-9][0-9]*\)$/\1/p' | sort -un
            return 0
        fi
    fi
    [ -z "${LISTEN_LOOKUP_STRICT:-}" ] || explain_failed_look "$out" >&2
    return 1
}

# What decide_stop decided, for the scripts that source this file to act on.
# shellcheck disable=SC2034
{
STOP_LISTENERS=""   # ours, listening on the port: one PID per line
STOP_GROUP=""       # the process logs/server.pid names and what of its server is ours,
                    # when they are to be stopped too
STOP_PID_FILE=keep  # keep / remove
STOP_FILE_STATE=""  # what pid_file_state said when the file was read
STOP_JUDGED=""      # "<pid> <start>" of each of them, for confirm_targets
}

# pid_file_state <file>: when it was written, and what it says.
pid_file_state() {
    local at
    at=$(stat -c %y "$1" 2>/dev/null || stat -f %Fm "$1" 2>/dev/null) || return 1
    printf '%s %s\n' "$at" "$(cat "$1" 2>/dev/null)"
}

# remove_pid_file <file>
#
# Removes it when it is still what decide_stop read. One that was written since
# is another start's. (A start between this look and the removal is not seen:
# starts and stops do not take turns, as in live-checkout.cjs.)
remove_pid_file() {
    [ -f "$1" ] || return 0
    if [ "$(pid_file_state "$1")" = "$STOP_FILE_STATE" ]; then
        rm -f "$1"
    else
        echo "logs/server.pid was written again during the stop: another start did that. The file is left as it is."
    fi
}

# decide_stop <port> <checkout> <pid file> <pid>...
#
# <pid>... are the processes that listen on <port> (find_listen_pids_by_port).
#
# Decides who is to be stopped, without a signal or a write. Returns 1, having
# said why, when the port or the PID file names a process that is not this
# checkout's or that cannot be told. With an empty <pid file> it is the last look,
# after the stop: only at who listens on the port now, and what was decided about
# the file stands.
# shellcheck disable=SC2034
decide_stop() {
    local port=$1 checkout=$2 pid_file=$3 headline pids
    shift 3
    local listeners named="" written="" judged="" refused="" line pid start seconds verdict tree ports
    STOP_LISTENERS="" STOP_JUDGED=""

    if [ -n "$pid_file" ]; then
        STOP_GROUP="" STOP_PID_FILE=keep STOP_FILE_STATE=""
        headline="ERROR: Nothing was stopped. On port $port, or in logs/server.pid, is a process that is not known to be this checkout's:"
    else
        headline="ERROR: Port $port is now used by a process that is not known to be this checkout's. It was left alone:"
    fi

    listeners=$(printf '%s\n' "$@")
    if [ -n "$pid_file" ] && [ -f "$pid_file" ]; then
        STOP_FILE_STATE=$(pid_file_state "$pid_file")
        written=$(stat -c %Y "$pid_file" 2>/dev/null || stat -f %m "$pid_file" 2>/dev/null)
        if [ ! -r "$pid_file" ] || ! [[ "$written" =~ ^[0-9]+$ ]]; then
            echo "ERROR: Nothing was stopped: $pid_file could not be read." >&2
            return 1
        fi
        # First line only, numeric only. Anything else names nobody: a stale file.
        named=$(head -1 "$pid_file" 2>/dev/null | grep -E '^[1-9][0-9]{0,9}$')
        STOP_PID_FILE=remove
    fi
    [ -n "$listeners$named" ] || return 0
    pids=$(printf '%s\n' $listeners $named | sort -u)
    judged=$(judge_owners "$checkout" $pids)

    while IFS=$'\t' read -r pid start seconds verdict _; do
        line=$(printf '%s\n' "$judged" | grep "^$pid"$'\t')
        if [ "$pid" = "$named" ]; then
            if [ "$verdict" = gone ]; then
                named=""
            elif [ "$seconds" != "-" ] && [ "$seconds" -gt $(( written + 2 )) ]; then
                # The file was written right after the server began. One that began
                # later only has the same number by now, wherever it runs.
                echo "PID $pid in logs/server.pid began after that file was written: another process uses the number now. It is left alone."
                named=""
            elif [ "$verdict" != own ]; then
                refused="$refused$line"$'\n'
                continue
            fi
        fi
        if printf '%s\n' "$listeners" | grep -qx "$pid"; then
            case "$verdict" in
                own) STOP_LISTENERS="${STOP_LISTENERS:+$STOP_LISTENERS$'\n'}$pid" ;;
                gone) ;;
                *) refused="$refused$line"$'\n' ;;
            esac
        fi
        STOP_JUDGED="$STOP_JUDGED$pid $start"$'\n'
    done <<< "$judged"

    if [ -n "$refused" ]; then
        STOP_PID_FILE=keep
        {
            echo "$headline"
            printf '%s' "$refused" | print_not_ours "$checkout"
        } >&2
        return 1
    fi
    [ -n "$named" ] || return 0

    # Is the server the file names the one on this port, or one on another port?
    tree=$(process_tree "$named")
    if ! printf '%s\n' "$tree" | grep -qx "$named"; then
        STOP_PID_FILE=keep
        echo "ERROR: Nothing was stopped: the processes of PID $named (logs/server.pid) could not be listed." >&2
        return 1
    fi
    if [ -z "$STOP_LISTENERS" ] || ! printf '%s\n' "$tree" | grep -qxF "$STOP_LISTENERS"; then
        if ! ports=$(listen_ports_of $tree); then
            STOP_PID_FILE=keep
            echo "ERROR: Nothing was stopped: the port of PID $named (logs/server.pid) could not be read." >&2
            return 1
        fi
        if [ -n "$ports" ]; then
            STOP_PID_FILE=keep
            ports=${ports%%$'\n'*}
            echo "This checkout's server in logs/server.pid (PID $named) is running on port $ports, not on port $port. It is left running."
            echo "To stop it:  CM_PORT=$ports ./scripts/stop-server.sh"
            return 0
        fi
    fi

    # It was signalled as a process group [D1-006]. It may also hold what the server
    # started in other checkouts, so its processes are asked about one by one: an
    # other is left out, and one that cannot be told stops everything.
    STOP_GROUP=$named
    tree=$(server_processes "$named" | grep -vx "$named")
    if [ -n "$tree" ]; then
        while IFS=$'\t' read -r pid start seconds verdict line; do
            case "$verdict" in
                own)
                    STOP_GROUP="$STOP_GROUP"$'\n'"$pid"
                    STOP_JUDGED="$STOP_JUDGED$pid $start"$'\n'
                    ;;
                unreadable) refused="$refused$pid"$'\t'"$start"$'\t'"$seconds"$'\t'"$verdict"$'\t'"$line"$'\n' ;;
            esac
        done <<< "$(judge_owners "$checkout" $tree)"
    fi
    if [ -n "$refused" ]; then
        STOP_PID_FILE=keep
        {
            echo "ERROR: Nothing was stopped. A process of the server in logs/server.pid (PID $named) could not be checked:"
            printf '%s' "$refused" | print_not_ours "$checkout"
        } >&2
        return 1
    fi
    return 0
}

# confirm_targets <checkout> <pid>...
#
# The look right before a signal: prints those that are still the very process
# decide_stop decided on. One that ended, or whose number another process has by
# now (another start), is left out. Returns 1, printing no PID, when that cannot
# be told: nothing may be signalled then.
confirm_targets() {
    local checkout=$1 pids pid start verdict detail confirmed="" unclear=""
    shift
    [ $# -gt 0 ] || return 0
    pids=$(printf '%s\n' "$@" | sort -u)
    while IFS=$'\t' read -r pid start _ verdict detail; do
        if [ "$verdict" = gone ]; then
            continue
        elif [ "$start" != "-" ] && ! printf '%s' "$STOP_JUDGED" | grep -qxF "$pid $start"; then
            continue
        elif [ "$verdict" = own ]; then
            confirmed="$confirmed$pid"$'\n'
        else
            unclear="$unclear$pid"$'\t-\t-\t'"$verdict"$'\t'"$detail"$'\n'
        fi
    done <<< "$(judge_owners "$checkout" $pids)"
    if [ -n "$unclear" ]; then
        {
            echo "ERROR: The stop does not go on, because a process could not be checked right before its signal:"
            printf '%s' "$unclear" | print_not_ours "$checkout"
        } >&2
        return 1
    fi
    printf '%s' "$confirmed"
}

STOP_SENT=""    # who got the last signal_targets' signal: one PID per line
STOP_UNSENT=""  # those of them whose `kill` failed: EPERM reads as gone in `kill -0`

# signal_targets <checkout> TERM|KILL <pid>...
#
# The one place that sends a signal. Print the names first (print_port_targets):
# that takes time, and in that time a process can end or go elsewhere. Here each
# is looked at once more, and the signal follows with nothing in between.
# Returns 1, without signalling the rest, when one cannot be confirmed.
signal_targets() {
    local checkout=$1 option="" target pid
    [ "$2" = KILL ] && option=-9
    shift 2
    STOP_SENT="" STOP_UNSENT=""
    for target in "$@"; do
        pid=$(confirm_targets "$checkout" "$target") || return 1
        [ -z "$pid" ] || kill $option "$pid" 2>/dev/null || STOP_UNSENT="$STOP_UNSENT$pid"$'\n'
        [ -z "$pid" ] || STOP_SENT="$STOP_SENT$pid"$'\n'
    done
}

# advise_port_in_use <port> <checkout> <pid>...
#
# What a start that found <port> taken tells the user. Stopping it is suggested
# only when it is this checkout's own.
advise_port_in_use() {
    local port=$1 checkout=$2 judged
    shift 2
    judged=$(judge_owners "$checkout" "$@")
    if printf '%s\n' "$judged" | grep -qE $'\t(other|unreadable)\t'; then
        printf '%s\n' "$judged" | print_not_ours "$checkout"
        echo "stop-server.sh does not stop a process that is not known to be this checkout's. Use another CM_PORT."
    else
        echo "Use CM_PORT=$port ./scripts/stop-server.sh to stop it first"
    fi
}

# advise_running <port> <pid>
#
# What a start that found logs/server.pid's process running tells the user.
# With its port when that is another one: stop-server.sh leaves it alone without.
advise_running() {
    local pids ports prefix=""
    pids=$(process_tree "$2")
    ports=$(listen_ports_of $pids) || ports=""
    if [ -n "$ports" ] && ! printf '%s\n' "$ports" | grep -qx "$1"; then
        prefix="CM_PORT=${ports%%$'\n'*} "
    fi
    echo "Use $prefix./scripts/stop-server.sh to stop it first"
}

# ---------------------------------------------------------------------------
# Issue #5002: what a daemon start turns into
# ---------------------------------------------------------------------------

# start_log_offset <log file>
#
# The byte size of the log right before the server is spawned. Whatever is
# appended after this is the output of this start.
start_log_offset() {
    local size
    size=$(wc -c < "$1" 2>/dev/null) || return 0
    printf '%s' "$size" | tr -d '[:space:]'
}

# print_start_log_reason <log file> <offset>
#
# Print the last 20 lines appended after <offset>, each cut at 500 characters
# with control characters removed. A log that is missing, unreadable, shorter
# than <offset>, or has no new line prints which of those it is and where, never
# an earlier run's lines. Always returns 0.
print_start_log_reason() {
    local log_file=$1 offset=$2 current line
    case "$offset" in
        ''|*[!0-9]*)
            echo "The log of this start was not found: $log_file"
            return 0
            ;;
    esac
    if [ ! -r "$log_file" ]; then
        echo "The log of this start was not found: $log_file"
        return 0
    fi
    current=$(wc -c < "$log_file" 2>/dev/null) || current=""
    current=$(printf '%s' "$current" | tr -d '[:space:]')
    case "$current" in
        ''|*[!0-9]*)
            echo "The log of this start was not found: $log_file"
            return 0
            ;;
    esac
    if [ "$current" -lt "$offset" ]; then
        echo "The log of this start was not found: $log_file"
        return 0
    fi
    if [ "$current" -eq "$offset" ]; then
        echo "The server wrote nothing to its log: $log_file"
        return 0
    fi
    if ! tail -c +"$((offset + 1))" "$log_file" 2>/dev/null | grep -q '[^[:space:]]'; then
        echo "The server wrote nothing to its log: $log_file"
        return 0
    fi
    tail -c +"$((offset + 1))" "$log_file" 2>/dev/null | tail -n 20 | while IFS= read -r line || [ -n "$line" ]; do
        line=$(printf '%s' "$line" | LC_ALL=C tr -d '\000-\037\177')
        printf '%s\n' "${line:0:500}"
    done
}

# wait_for_server_start <pid> <port> <log file> <pid file> <offset> <started at> <show port>
#
# Watch the daemon just spawned: listening, ended, or still starting at the cap
# of 300 checks / 300 seconds. Uses still_alive from the calling start.sh /
# build-and-start.sh. <show port> is "yes" for start.sh, which lists the port
# in its success lines. Prints the outcome and returns:
#   0  listening (the caller prints the final "To stop" line)
#   1  failed (failure line and log reason printed, PID file removed)
#   2  still starting at the cap (PID file kept)
wait_for_server_start() {
    local pid=$1 port=$2 log_file=$3 pid_file=$4 offset=$5 started_at=$6 show_port=$7
    local result="" unverified=0 uncertain=0 attempts=0 next_notice=10
    local now=0 elapsed=0 settle_until="" remaining=0 lookup_rc=0 lookup_out=""

    while [ -z "$result" ]; do
        now=$SECONDS
        if [ -z "$settle_until" ]; then
            settle_until=$((now + 3))
        fi
        elapsed=$((now - started_at))
        if [ -z "$(still_alive "$pid")" ]; then
            result=failed
            break
        fi
        lookup_rc=0
        lookup_out=""
        lookup_out=$(LISTEN_LOOKUP_STRICT=1 find_listen_pids_by_port "$port" 2>/dev/null) || lookup_rc=$?
        if [ -n "$lookup_out" ]; then
            remaining=$((settle_until - now))
            if [ "$remaining" -gt 3 ]; then
                remaining=3
            fi
            if [ "$remaining" -gt 0 ]; then
                sleep "$remaining"
            fi
            if [ -z "$(still_alive "$pid")" ]; then
                result=failed
                break
            fi
            result=listening
            break
        fi
        if [ "$lookup_rc" -ne 0 ]; then
            uncertain=1
        else
            uncertain=0
        fi
        if [ "$uncertain" -eq 1 ] && [ "$now" -ge "$settle_until" ]; then
            if [ -z "$(still_alive "$pid")" ]; then
                result=failed
                break
            fi
            unverified=1
            result=listening
            break
        fi
        if [ "$attempts" -ge 300 ] || [ "$elapsed" -ge 300 ]; then
            result=starting
            break
        fi
        while [ "$elapsed" -ge "$next_notice" ]; do
            echo "Server is still starting (PID: $pid). Log file: $log_file. Press Ctrl+C to stop waiting; the server also stops."
            next_notice=$((next_notice + 60))
        done
        sleep 1
        attempts=$((attempts + 1))
    done

    if [ "$result" = listening ]; then
        echo "✓ Server started successfully (PID: $pid)"
        if [ "$unverified" -eq 1 ]; then
            echo "  Listening port: not verified"
        fi
        if [ "$show_port" = yes ]; then
            echo "  Port:     $port"
        fi
        echo "  Log file: $log_file"
        echo "  PID file: $pid_file"
        echo ""
        echo "To view logs:  tail -f $log_file"
        return 0
    fi
    if [ "$result" = starting ]; then
        echo "Server is still starting (PID: $pid). It has NOT been confirmed to be usable yet."
        echo "Log file: $log_file"
        return 2
    fi
    echo "✗ Server failed to start. Check logs: $log_file"
    print_start_log_reason "$log_file" "$offset"
    rm -f "$pid_file"
    return 1
}
