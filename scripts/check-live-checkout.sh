#!/bin/bash
#
# Is a production server running from this checkout? (Issue #4572)
#
# build-and-start.sh and /rebuild ask this BEFORE they stop, migrate or write
# anything: a build replaces the .next that server is serving. The judgement is
# in lib/live-checkout.cjs, the same one next.config.js makes for every build.
# This only reads; it never stops anything.
#
# Usage:
#   ./scripts/check-live-checkout.sh [--except-port <port>|auto] [--wait <seconds>]
#
#   --except-port  Leave out the server that listens on <port> (the one about to
#                  be stopped). auto: the port stop.sh would use, i.e. CM_PORT,
#                  then .env's CM_PORT, then MCBD_PORT, then 3000.
#   --wait         Give the servers found this long to exit before refusing.
#
# Exit: 0 go on, 1 refused (the reason is on stderr), 2 usage
#

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

# find_listen_pids_by_port (Issue #2473)
source "$SCRIPT_DIR/lib/port-pids.sh"

usage_error() {
    echo "ERROR: $1" >&2
    echo "Usage: $(basename "$0") [--except-port <port>|auto] [--wait <seconds>]" >&2
    exit 2
}

# The value .env would export for <name>: the first assignment, as it is written.
env_file_value() {
    sed -n "s/^$1=//p" "$PROJECT_DIR/.env" 2>/dev/null | head -1
}

EXCEPT_PORT=""
WAIT_SECONDS=0
while [ $# -gt 0 ]; do
    [ $# -ge 2 ] || usage_error "unknown option or missing value: $1"
    case "$1" in
        --except-port) EXCEPT_PORT=$2 ;;
        --wait) WAIT_SECONDS=$2 ;;
        *) usage_error "unknown option: $1" ;;
    esac
    shift 2
done

if ! [[ "$WAIT_SECONDS" =~ ^[0-9]+$ ]]; then
    usage_error "--wait takes a number of seconds"
fi

EXCEPT_PIDS=""
if [ -n "$EXCEPT_PORT" ]; then
    PORT=$EXCEPT_PORT
    if [ "$PORT" = "auto" ]; then
        PORT=${CM_PORT:-$(env_file_value CM_PORT)}
        PORT=${PORT:-${MCBD_PORT:-$(env_file_value MCBD_PORT)}}
        PORT=${PORT:-3000}
    fi
    if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
        usage_error "not a port number: $PORT"
    fi
    EXCEPT_PIDS=$(find_listen_pids_by_port "$PORT" | tr '\n' ',')
fi

exec node "$SCRIPT_DIR/lib/live-checkout.cjs" check \
    --checkout "$PROJECT_DIR" --except-pids "$EXCEPT_PIDS" --wait "$WAIT_SECONDS"
