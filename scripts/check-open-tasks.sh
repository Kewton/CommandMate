#!/bin/bash
#
# Is there a task whose verification is not finished? (Issue #5054)
#
# /rebuild and restart-nobuild.sh ask this BEFORE they stop the server: a server
# restarted between the registration of a task and the end of its verification
# fails that verification's env-clean gate.
#
# This only reads. It stops no process, writes nothing to the database, leaves no
# file and rebuilds nothing. What cannot be told is never read as "there is none".
#
# Usage: ./scripts/check-open-tasks.sh
#   CM_PORT / MCBD_PORT     the port of the server that is about to be stopped
#   CM_REBUILD_OVER_TASKS   go on over what a refusal listed: its value, copied
#
# Exit: 0 go on, 1 stop (the reason is on stderr), 2 usage
#

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

if [ $# -gt 0 ]; then
    echo "ERROR: unknown option: $1" >&2
    echo "Usage: $(basename "$0")" >&2
    exit 2
fi

# The loader's port warning is left to the stop and the start that follow (one
# more of it here tells nothing), so the port is held aside while .env is read.
# A refusal (CM_DB_PATH / CM_ROOT_DIR, Issue #4916) is shown as the stop shows it.
GIVEN_PORT=${CM_PORT-}
HAD_PORT=${CM_PORT+yes}
unset CM_PORT
source "$SCRIPT_DIR/load-env.sh" || exit 1
[ -z "$HAD_PORT" ] || export CM_PORT="$GIVEN_PORT"
# find_listen_pids_by_port / judge_owners / process_tree / explain_failed_look
source "$SCRIPT_DIR/lib/port-pids.sh"

JUDGE="$SCRIPT_DIR/lib/open-tasks.cjs"
PORT=${CM_PORT:-${MCBD_PORT:-3000}}
# The stop that follows refuses such a port before it does anything.
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    exit 0
fi

# The server resolves a relative path against its working directory: this checkout.
ROOT="$(cd -P "$PROJECT_DIR" && pwd -P)"
if ! DB=$(node "$JUDGE" db-path "$ROOT"); then
    echo "ERROR: サーバーを止めていません。検証の終わっていない作業の有無を確かめられません（node で DB の道を決められません）。" >&2
    exit 1
fi

# ---------------------------------------------------------------------------
# Who uses that database? none / using / unknown. Asked before it is opened.
# ---------------------------------------------------------------------------
USE=""
WHY=""
unknown() {
    USE=unknown
    WHY="${WHY:+$WHY / }$1"
}

# The server about to be stopped: who listens on the port, and the server that
# logs/server.pid names (its `npm start` and everything that came out of it).
if ! SERVER=$(LISTEN_LOOKUP_STRICT=1 find_listen_pids_by_port "$PORT"); then
    unknown "ポート $PORT の待ち受けを読めません"
fi
PID_FILE="$PROJECT_DIR/logs/server.pid"
if [ -f "$PID_FILE" ]; then
    WRITTEN=$(stat -c %Y "$PID_FILE" 2>/dev/null || stat -f %m "$PID_FILE" 2>/dev/null)
    if [ ! -r "$PID_FILE" ] || ! [[ "$WRITTEN" =~ ^[0-9]+$ ]]; then
        unknown "logs/server.pid を読めません"
    else
        NAMED=$(head -1 "$PID_FILE" | grep -E '^[1-9][0-9]{0,9}$')
        if [ -n "$NAMED" ]; then
            IFS=$'\t' read -r _ _ BEGAN VERDICT _ <<< "$(judge_owners "$PROJECT_DIR" "$NAMED")"
            # As decide_stop: one that began after the file was written only has the number by now.
            if [ "$VERDICT" != gone ] && { [ "$BEGAN" = "-" ] || [ "$BEGAN" -le $(( WRITTEN + 2 )) ]; }; then
                TREE=$(process_tree "$NAMED")
                if printf '%s\n' "$TREE" | grep -qx "$NAMED"; then
                    SERVER=$(printf '%s\n%s\n' "$SERVER" "$TREE")
                else
                    unknown "logs/server.pid の process ($NAMED) の親子を読めません"
                fi
            fi
        fi
    fi
fi
SERVER=$(printf '%s\n' "$SERVER" | grep -E '^[0-9]+$' | sort -u)

if [ ! -e "$DB" ]; then
    [ -z "$SERVER" ] || unknown "DB のファイルが無いのに、サーバーが居ます"
elif ! command -v lsof &>/dev/null; then
    unknown "lsof がありません"
else
    # +w: -t means -w, and then a partial answer reads as "nobody".
    OUT=$(lsof -t +w -- "$DB" 2>&1)
    RC=$?
    HOLDERS=$(printf '%s\n' "$OUT" | grep -E '^[0-9]+$')
    if { [ "$RC" -eq 0 ] && [ -z "$HOLDERS" ]; } || [ "$RC" -gt 1 ] || { [ "$RC" -eq 1 ] && [ -n "$OUT" ]; } ||
        printf '%s\n' "$OUT" | grep -qvE '^[0-9]*$'; then
        explain_failed_look "$OUT" >&2
        unknown "DB を開いている process を lsof で読めません"
    elif [ -z "$SERVER" ]; then
        [ -z "$HOLDERS" ] || USE=${USE:-using}
    elif [ -n "$HOLDERS" ] && printf '%s\n' "$HOLDERS" | grep -qxF "$SERVER"; then
        USE=${USE:-using}
    else
        unknown "ポート $PORT（または logs/server.pid）のサーバーが、この DB を開いていません"
    fi
fi

exec node "$JUDGE" judge "$DB" "${USE:-none}" "$PORT" "$WHY"
