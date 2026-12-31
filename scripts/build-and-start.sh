#!/bin/bash
#
# Build and Start Script
# Initializes database, builds application, and starts the production server
#
# Usage:
#   ./scripts/build-and-start.sh           # Run in foreground
#   ./scripts/build-and-start.sh --daemon  # Run in background (daemon mode)
#   ./scripts/build-and-start.sh --print-port  # Print the port it would use, and exit
#   ./scripts/build-and-start.sh -h        # Show help
#
# Limit (Issue #4572): two starts from this checkout at the same time are not
# serialised. A production server that another start brings up after a check below
# is met by the next one (before db:init, and in the build), and no server is
# stopped either way. What that leaves:
#   - between the second check and the migration, and once the build has begun,
#     nothing is left to see it;
#   - two --daemon starts: one may remove the logs/server.pid the other has just
#     written. That server keeps running; stop it by its port.
# In a copy without check-live-checkout.sh both checks here are skipped, and only
# the build's own, in next.config.js, remains.
#

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
LOG_DIR="$PROJECT_DIR/logs"
LOG_FILE="$LOG_DIR/server.log"
PID_FILE="$LOG_DIR/server.pid"
DATA_DIR="$PROJECT_DIR/data"
MAX_LOG_SIZE_MB=10           # Log rotation threshold (MB)
MAX_LOG_GENERATIONS=3        # Number of log generations to keep

# Load .env file (custom server does not auto-load .env)
source "$SCRIPT_DIR/load-env.sh" || exit 1
# find_listen_pids_by_port (Issue #2473)
source "$SCRIPT_DIR/lib/port-pids.sh"

# Support both CM_PORT and legacy MCBD_PORT
PORT=${CM_PORT:-${MCBD_PORT:-3000}}

# Port number validation (bash built-in pattern matching) [S4-001]
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    echo 'ERROR: Invalid port number specified in CM_PORT or MCBD_PORT' >&2
    exit 1
fi

# Issue #4572: check-live-checkout.sh asks for the port here rather than reading
# .env a second way.
if [ "$1" = "--print-port" ]; then
    echo "$PORT"
    exit 0
fi

# ---------------------------------------------------------------------------
# Issue #2488: a PID that is still alive may be a server on its way OUT
# ---------------------------------------------------------------------------
# server.ts's gracefulShutdown closes the listening socket FIRST and only then
# waits — up to 3 seconds — for the connections that are still open. A stop that
# has just returned can therefore leave the previous `npm start` alive for a
# moment longer, still named by logs/server.pid. The PID-file check below used
# to read that moment as "already running" and exit 1 BEFORE building, which on
# 2026-09-11 left port 3000 with no listener at all for three minutes.
#
# So the check waits for the PID to go, and only calls it a running server if it
# is still there afterwards. A server that really is up outlives the wait and is
# refused exactly as before.
#
# still_alive/wait_for_exit are repeated verbatim in stop.sh, stop-server.sh and
# start.sh: each of the four has to run on its own, and scripts/lib/port-pids.sh
# answers "who is the server on this port", a different question from "is this
# PID gone yet".

# How long a process that was asked to stop may take to actually exit. Above
# server.ts's 3-second force-exit, with room for a loaded machine.
STOP_GRACE_SECONDS=${CM_STOP_GRACE_SECONDS:-10}
if ! [[ "$STOP_GRACE_SECONDS" =~ ^[0-9]+$ ]] || [ "$STOP_GRACE_SECONDS" -lt 1 ] || [ "$STOP_GRACE_SECONDS" -gt 600 ]; then
    echo 'ERROR: Invalid CM_STOP_GRACE_SECONDS (expected 1-600)' >&2
    exit 1
fi

# still_alive <pid>...
#
# The PIDs that still exist, one per line. Nothing when they are all gone.
still_alive() {
    local pid
    for pid in "$@"; do
        if kill -0 "$pid" 2>/dev/null; then
            echo "$pid"
        fi
    done
}

# wait_for_exit <seconds> <pid>...
#
# Polls every 100ms until every PID is gone or <seconds> elapse, then prints the
# survivors (nothing when they all exited). Always returns 0, so it is safe
# under `set -e` and inside `$(...)`.
wait_for_exit() {
    local seconds=$1
    shift
    local ticks=$(( seconds * 10 ))
    local waited=0
    local remaining
    while :; do
        remaining=$(still_alive "$@")
        if [ -z "$remaining" ] || [ "$waited" -ge "$ticks" ]; then
            break
        fi
        sleep 0.1
        waited=$(( waited + 1 ))
    done
    if [ -n "$remaining" ]; then
        echo "$remaining"
    fi
    return 0
}

# Log rotation function
# Rotates server.log when file size exceeds MAX_LOG_SIZE_MB.
# Uses rename strategy (safe because rotation runs before nohup).
# Generation shift: .3 deleted -> .2->.3 -> .1->.2 -> current->.1
#
# Error handling: This function is called with a failure-safe pattern (see below).
# If any command fails (mv, rm, wc), the function exits with non-zero status,
# the caller catches it with "|| echo WARNING... >&2", and server startup continues.
rotate_logs() {
    # Skip if log file doesn't exist
    if [ ! -f "$LOG_FILE" ]; then
        return 0
    fi

    # [S4-006] Symlink guard: prevent symlink attacks by refusing to rotate symbolic links
    if [ -L "$LOG_FILE" ]; then
        echo "WARNING: Log file is a symbolic link, skipping rotation" >&2
        return 1
    fi

    # Get file size in bytes (POSIX-compliant)
    local file_size_bytes
    file_size_bytes=$(wc -c < "$LOG_FILE")
    local max_size_bytes=$((MAX_LOG_SIZE_MB * 1024 * 1024))

    # Skip if under threshold
    if [ "$file_size_bytes" -lt "$max_size_bytes" ]; then
        return 0
    fi

    echo "=== Rotating log file ($(( file_size_bytes / 1024 / 1024 ))MB > ${MAX_LOG_SIZE_MB}MB) ==="

    # Delete oldest generation
    if [ -f "${LOG_FILE}.${MAX_LOG_GENERATIONS}" ]; then
        # [S4-006] Symlink guard for oldest generation file
        if [ -L "${LOG_FILE}.${MAX_LOG_GENERATIONS}" ]; then
            echo "WARNING: ${LOG_FILE}.${MAX_LOG_GENERATIONS} is a symbolic link, skipping rotation" >&2
            return 1
        fi
        rm -f "${LOG_FILE}.${MAX_LOG_GENERATIONS}"
    fi

    # Shift generations (N-1 -> N, N-2 -> N-1, ..., 1 -> 2)
    local i=$((MAX_LOG_GENERATIONS - 1))
    while [ "$i" -ge 1 ]; do
        if [ -f "${LOG_FILE}.${i}" ]; then
            # [S4-006] Symlink guard for each generation file
            if [ -L "${LOG_FILE}.${i}" ]; then
                echo "WARNING: ${LOG_FILE}.${i} is a symbolic link, skipping rotation" >&2
                return 1
            fi
            mv "${LOG_FILE}.${i}" "${LOG_FILE}.$((i + 1))"
        fi
        i=$((i - 1))
    done

    # Move current to .1
    mv "$LOG_FILE" "${LOG_FILE}.1"
    for rotated in "${LOG_FILE}".[0-9]*; do
        [ -f "$rotated" ] && [ ! -L "$rotated" ] && chmod 600 "$rotated" 2>/dev/null
    done

    echo "Log rotated: ${LOG_FILE} -> ${LOG_FILE}.1"
}

# Show help
show_help() {
    cat << EOF
CommandMate Build and Start Script

Usage: $(basename "$0") [OPTIONS]

Options:
    -h, --help      Show this help message
    -d, --daemon    Run server in background (daemon mode)
    --print-port    Print the port this would use, and exit

Description:
    Refuses, before changing anything, while a production server is running
    from this checkout (Issue #4572).

    This script performs the following steps:
    1. Creates data directory (if needed)
    2. Initializes database (npm run db:init)
    3. Builds application (npm run build:all)
    4. Starts production server (npm start)

Examples:
    $(basename "$0")           # Build and run in foreground
    $(basename "$0") --daemon  # Build and run in background

EOF
}

# Parse arguments
if [ "$1" = "-h" ] || [ "$1" = "--help" ]; then
    show_help
    exit 0
fi

# Issue #4572: refuse while a production server runs from this checkout, before
# the directories, the log rotation and the migration below: the build would
# replace the .next it is serving. A server that was just stopped may still be on
# its way out (Issue #2488), so it gets the same grace period first. Without the
# script (a partial copy) the build's own check in next.config.js remains.
check_live_checkout() {
    if [ -f "$SCRIPT_DIR/check-live-checkout.sh" ]; then
        bash "$SCRIPT_DIR/check-live-checkout.sh" "$@"
    fi
}
# TOLD: the servers an accepted override was told about so far, for the next check
# not to repeat it. Empty until a check accepts one. Handed to each check on its
# own, not exported: the server started below must not pass it on.
TOLD=$(CM_LIVE_CHECKOUT_TOLD="" check_live_checkout --wait "$STOP_GRACE_SECONDS") || exit 1

cd "$PROJECT_DIR"

# Create directories
mkdir -p "$LOG_DIR"
mkdir -p "$DATA_DIR"
chmod 755 "$DATA_DIR"

# Rotate log file if needed (before server starts)
# [S4-006] Symlink checks are performed inside rotate_logs()
rotate_logs || echo "WARNING: Log rotation failed, continuing with server startup" >&2

# Issue #4572: once more, right before the database. A server that another start
# brought up since the check above would be left running its old code on a schema
# this migrates, and could not be started again until it is rebuilt.
TOLD=$(CM_LIVE_CHECKOUT_TOLD="$TOLD" check_live_checkout) || exit 1

# Initialize database
echo "=== Initializing database ==="
# Issue #5002: a database that cannot be used stops here, unchanged, before the build.
npm run db:init || exit 1
echo ""

# Check for daemon mode
if [ "$1" = "--daemon" ] || [ "$1" = "-d" ]; then
    echo "=== Starting in daemon mode ==="

    # Check if already running (PID file-based)
    if [ -f "$PID_FILE" ]; then
        # PID file validation: first line only, numeric only
        OLD_PID=$(cat "$PID_FILE" 2>/dev/null | head -1 | grep -E '^[0-9]+$')
        # Issue #2488: give a shutting-down predecessor the grace period before
        # calling it a running server. See the note next to wait_for_exit.
        if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
            echo "Previous server (PID: $OLD_PID) is still exiting, waiting up to ${STOP_GRACE_SECONDS}s..."
            if [ -n "$(wait_for_exit "$STOP_GRACE_SECONDS" "$OLD_PID")" ]; then
                echo "Server is already running (PID: $OLD_PID)"
                advise_running "$PORT" "$OLD_PID"
                exit 1
            fi
            echo "Previous server (PID: $OLD_PID) has exited."
        fi
        # PID file is invalid or process has exited -> remove stale PID file
        rm -f "$PID_FILE"
    fi

    # Check if already running (port-based) [D1-004]
    # Detects orphaned processes even when PID file is missing.
    # stop-server.sh Step 1 (port-based stop) can handle this without a PID file.
    # Listeners only (Issue #2473): a process that is merely connected to the
    # port is not a server.
    # Not known is not free (Issue #4919): the build below replaces the .next that
    # a development server of this checkout may be using, and the checks above
    # know only a production server.
    # shellcheck disable=SC2034  # read by find_listen_pids_by_port
    LISTEN_LOOKUP_STRICT=1
    if ! PORT_PIDS=$(find_listen_pids_by_port "$PORT"); then
        echo "ERROR: Nothing was built: who listens on port $PORT could not be read, and the build replaces the files a server may be using." >&2
        exit 1
    fi
    if [ -n "$PORT_PIDS" ]; then
        echo "Port $PORT is already in use by process(es): $(echo $PORT_PIDS | tr '\n' ' ')"
        advise_port_in_use "$PORT" "$PROJECT_DIR" $PORT_PIDS
        exit 1
    fi

    # Build first (in foreground to see errors)
    echo "=== Building application ==="
    CM_LIVE_CHECKOUT_TOLD="$TOLD" npm run build:all

    echo ""
    echo "=== Starting production server in background ==="

    # Start server in background with nohup
    # [S4-005] Create the log owner-only up front (0600, as the CLI does), not 0640 after the fact
    [ -e "$LOG_FILE" ] || (umask 077; : > "$LOG_FILE")
    START_SECONDS=$SECONDS
    LOG_OFFSET=$(start_log_offset "$LOG_FILE")
    nohup npm start >> "$LOG_FILE" 2>&1 &
    SERVER_PID=$!
    echo $SERVER_PID > "$PID_FILE" && chmod 600 "$PID_FILE"  # [S4-003]

    # Wait a moment for nohup to create the log file, then set permissions
    sleep 1
    chmod 600 "$LOG_FILE" 2>/dev/null || true  # [S4-005] same 0600 as the CLI daemon log

    # Watch the server: listening, ended (reason printed), or still starting at the cap.
    START_RESULT=0
    wait_for_server_start "$SERVER_PID" "$PORT" "$LOG_FILE" "$PID_FILE" "$LOG_OFFSET" "$START_SECONDS" no || START_RESULT=$?
    if [ "$START_RESULT" -eq 0 ]; then
        echo "To stop:       CM_PORT=$PORT ./scripts/stop-server.sh"
    elif [ "$START_RESULT" -ne 2 ]; then
        exit 1
    fi
else
    # Foreground mode
    echo "=== Building application ==="
    CM_LIVE_CHECKOUT_TOLD="$TOLD" npm run build:all

    echo ""
    echo "=== Starting production server ==="
    npm start
fi
