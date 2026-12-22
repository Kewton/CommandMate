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
# .claude/lib/process-utils.sh get_pid_by_port() was already LISTEN-only.
# This file does not depend on it: scripts/ must work without .claude/.
#
# bash 3.2 compatible (macOS /bin/bash).

# find_listen_pids_by_port <port>
#
# Prints the PIDs listening on TCP <port>: one per line, numeric,
# deduplicated [D1-002]. Prints nothing when nobody listens. Always returns 0,
# so it is safe under `set -e` and inside `$(...)`.
#
# lsof (macOS/Linux) -> ss+fuser fallback (WSL2/Linux). The fallback is left
# as it was: `fuser <port>/tcp` names the LOCAL port only, so a process that
# is connected to <port> is not returned there in the first place.
find_listen_pids_by_port() {
    local port=$1
    if command -v lsof &>/dev/null; then
        lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | grep -E '^[0-9]+$' | sort -u || true
    elif command -v ss &>/dev/null && command -v fuser &>/dev/null; then
        fuser "$port"/tcp 2>/dev/null | tr -s ' ' '\n' | grep -E '^[0-9]+$' | sort -u || true
    else
        echo "WARNING: Neither lsof nor ss+fuser available. Cannot find processes by port." >&2
    fi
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

# listen_ports_of <pid>...
#
# The TCP ports these processes listen on, lowest first. Returns 1 when that
# could not be read, which is not the same as "none".
listen_ports_of() {
    local out pid
    if command -v lsof &>/dev/null; then
        # With -w, anything that is not a field is an error message.
        out=$(lsof -w -nP -a -iTCP -sTCP:LISTEN -p "$(echo "$@" | tr ' ' ',')" -Fn 2>&1) || true
        if printf '%s\n' "$out" | grep -qvE '^([pfn].*)?$'; then
            return 1
        fi
        printf '%s\n' "$out" | sed -n 's/^n.*:\([0-9][0-9]*\)$/\1/p' | sort -un
    elif command -v ss &>/dev/null; then
        out=$(ss -ltnpH 2>/dev/null) || return 1
        for pid in "$@"; do
            printf '%s\n' "$out" | awk -v pid="pid=$pid," 'index($0, pid) { sub(/.*:/, "", $4); print $4 }'
        done | sort -un
    else
        return 1
    fi
}

# What decide_stop decided, for the scripts that source this file to act on.
# shellcheck disable=SC2034
{
STOP_LISTENERS=""   # ours, listening on the port: one PID per line
STOP_PARENT=""      # the process logs/server.pid names, when it is to be stopped too
STOP_GROUP=""       # STOP_PARENT and the processes of its group that are ours
STOP_PID_FILE=keep  # keep / remove
STOP_JUDGED=""      # "<pid> <start>" of each of them, for confirm_targets
}

# decide_stop <port> <checkout> <pid file> <pid>...
#
# <pid>... are the processes that listen on <port> (find_listen_pids_by_port).
#
# Decides who is to be stopped, without a signal or a write. Returns 1, having
# said why, when the port or the PID file names a process that is not this
# checkout's or that cannot be told. With an empty <pid file> it is the last look,
# after the stop: only at who listens on the port now.
# shellcheck disable=SC2034
decide_stop() {
    local port=$1 checkout=$2 pid_file=$3 headline pids
    shift 3
    local listeners named="" written="" judged="" refused="" line pid start seconds verdict tree ports
    STOP_LISTENERS="" STOP_PARENT="" STOP_GROUP="" STOP_PID_FILE=keep STOP_JUDGED=""

    if [ -n "$pid_file" ]; then
        headline="ERROR: Nothing was stopped. On port $port, or in logs/server.pid, is a process that is not known to be this checkout's:"
    else
        headline="ERROR: Port $port is now used by a process that is not known to be this checkout's. It was left alone:"
    fi
    if ! command -v lsof &>/dev/null && ! { command -v ss &>/dev/null && command -v fuser &>/dev/null; }; then
        echo "ERROR: Nothing was stopped: neither lsof nor ss+fuser is available, so who uses port $port is not known." >&2
        return 1
    fi

    listeners=$(printf '%s\n' "$@")
    if [ -n "$pid_file" ] && [ -f "$pid_file" ]; then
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

    # It was signalled as a process group [D1-006]. A group may also hold what the
    # server started in other checkouts, so its members are asked about one by one.
    STOP_PARENT=$named
    STOP_GROUP=$named
    tree=$(ps -axo pid=,pgid= 2>/dev/null | awk -v group="$named" '$2 == group && $1 != group { print $1 }')
    if [ -n "$tree" ]; then
        while IFS=$'\t' read -r pid start _ verdict _; do
            [ "$verdict" = own ] || continue
            STOP_GROUP="$STOP_GROUP"$'\n'"$pid"
            STOP_JUDGED="$STOP_JUDGED$pid $start"$'\n'
        done <<< "$(judge_owners "$checkout" $tree)"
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
