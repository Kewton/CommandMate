#!/bin/bash
#
# CommandMate - Stop Script
# Stops this checkout's server on the port, and no other process (Issue #4919).
# With PM2 installed it stops PM2's app of that name instead, wherever it runs.
#

APP_NAME="commandmate"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
LOG_DIR="$PROJECT_DIR/logs"
PID_FILE="$LOG_DIR/server.pid"

# Load .env file (for CM_PORT etc.)
source "$SCRIPT_DIR/load-env.sh" || exit 1
# find_listen_pids_by_port / print_port_targets / describe_pid (Issue #2473),
# decide_stop / confirm_targets (Issue #4919)
source "$SCRIPT_DIR/lib/port-pids.sh"

# ---------------------------------------------------------------------------
# Issue #2488: wait for the process to be GONE, not for the port to go quiet
# ---------------------------------------------------------------------------
# server.ts's gracefulShutdown closes the listening socket FIRST and only then
# waits — up to 3 seconds — for the connections that are still open (a browser
# tab on the dashboard holds keep-alive sockets with no request in flight). So
# between SIGTERM and exit there is a window in which nobody LISTENS on the port
# and the server process is very much alive, still owning logs/server.pid.
#
# This script used to read that window as "stopped": SIGTERM, `sleep 2`, look
# the port up again, see no listener, print "Application stopped". On
# 2026-09-11 the `./scripts/build-and-start.sh --daemon` chained after it then
# hit `Server is already running (PID: 93368)` and exited 1 BEFORE building, and
# port 3000 was left with no listener at all for three minutes.
#
# Liveness is therefore read from the PIDs we signalled (`kill -0`), never from
# the port. Restricting the wait to those PIDs is also what keeps Issue #2473's
# rule: the list came from a LISTEN-only lookup, so a process that is merely
# CONNECTED to the port is never waited on and never signalled.
#
# still_alive/wait_for_exit are repeated verbatim in stop-server.sh, start.sh
# and build-and-start.sh. Each of the four has to run on its own, and
# scripts/lib/port-pids.sh answers "who is the server on this port", which is a
# different question from "is this PID gone yet".

# How long a process that was asked to stop may take to actually exit before it
# is killed outright. Above server.ts's 3-second force-exit, with room for a
# loaded machine.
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

echo "Stopping CommandMate..."

if command -v pm2 &> /dev/null; then
  if pm2 list | grep -q "$APP_NAME"; then
    pm2 stop "$APP_NAME"
    echo "✓ Application stopped"
  else
    echo "Application is not running"
  fi
else
  # If not using PM2, try to find and kill the process
  # Support both CM_PORT and legacy MCBD_PORT
  PORT=${CM_PORT:-${MCBD_PORT:-3000}}

  # Port number validation (bash built-in pattern matching) [S4-001]
  if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    echo 'ERROR: Invalid port number specified in CM_PORT or MCBD_PORT' >&2
    exit 1
  fi

  stopped=false

  # Decide everything before the first signal (Issue #4919): who listens on the
  # port, and what the process in the PID file is, must be this checkout's own.
  # If one is not, or cannot be told, nothing is signalled and the file stays.
  # shellcheck disable=SC2034  # read by find_listen_pids_by_port
  LISTEN_LOOKUP_STRICT=1
  if ! PIDS=$(find_listen_pids_by_port "$PORT"); then
    echo "ERROR: Nothing was stopped: who listens on port $PORT could not be read." >&2
    exit 1
  fi
  decide_stop "$PORT" "$PROJECT_DIR" "$PID_FILE" $PIDS || exit 1

  # Step 1: the process(es) LISTENING on the port.
  # Listeners only (Issue #2473): a process merely CONNECTED to the port (the
  # browser showing CommandMate, another session's CLI) is not the server, and
  # the SIGKILL below leaves it no grace period. The cross-platform lookup and
  # the numeric/dedup validation [D1-002] live in lib/port-pids.sh.
  PIDS=$STOP_LISTENERS

  if [ -n "$PIDS" ]; then
    echo "Stopping process(es) listening on port $PORT:"
    # Name each target before signalling it; a bare PID identifies nothing
    # once the process is gone. signal_targets then looks at each once more.
    print_port_targets "Stopping" $PIDS
    signal_targets "$PROJECT_DIR" TERM $PIDS || exit 1
    PIDS=$STOP_SENT
    [ -z "$PIDS" ] || stopped=true

    # SIGTERM -> SIGKILL fallback [D1-002]
    # Issue #2488: the survivors of the grace period, by PID, not by port.
    REMAINING=$(wait_for_exit "$STOP_GRACE_SECONDS" $PIDS)
    # Issue #4919: that number may be another process's by now.
    REMAINING=$(confirm_targets "$PROJECT_DIR" $REMAINING $STOP_UNSENT) || exit 1
    if [ -n "$REMAINING" ]; then
      echo "Force killing remaining processes:"
      print_port_targets "Force killing" $REMAINING
      signal_targets "$PROJECT_DIR" KILL $REMAINING || exit 1
      wait_for_exit 2 $REMAINING > /dev/null
      REMAINING=$(confirm_targets "$PROJECT_DIR" $REMAINING) || exit 1
      if [ -n "$REMAINING" ]; then
        echo "ERROR: still running after SIGKILL: $(echo $REMAINING | tr '\n' ' ')" >&2
        exit 1
      fi
    fi
  fi

  # Step 2 (Issue #2488): the PID file's `npm start`, the parent of the node the
  # port lookup found. It is not a listener, so Step 1 never saw it, and it is
  # exactly the PID that build-and-start.sh / start.sh read back as "Server is
  # already running". Left alone when its server is on another port (Issue #4919).
  # With it goes what else of that server is ours, also when the parent itself
  # went together with the listener.
  if [ -n "$STOP_GROUP" ]; then
    GROUP=$(confirm_targets "$PROJECT_DIR" $STOP_GROUP) || exit 1
    if [ -n "$GROUP" ]; then
      print_port_targets "Stopping npm process" $GROUP
      signal_targets "$PROJECT_DIR" TERM $GROUP || exit 1
      GROUP=$STOP_SENT
      [ -z "$GROUP" ] || stopped=true

      # Issue #2488: wait for the PIDs themselves, not a fixed time.
      GROUP=$(wait_for_exit "$STOP_GRACE_SECONDS" $GROUP)
      GROUP=$(confirm_targets "$PROJECT_DIR" $GROUP $STOP_UNSENT) || exit 1
      if [ -n "$GROUP" ]; then
        # SIGKILL fallback [D1-006]
        print_port_targets "Force killing" $GROUP
        signal_targets "$PROJECT_DIR" KILL $GROUP || exit 1
        wait_for_exit 2 $GROUP > /dev/null
        GROUP=$(confirm_targets "$PROJECT_DIR" $GROUP) || exit 1
        if [ -n "$GROUP" ]; then
          # EPERM [S4-004]
          echo 'ERROR: Process could not be stopped (permission denied or other error)' >&2
          exit 1
        fi
      fi
    fi
  fi

  # Step 3: Final check - make sure port is free [C2-003]
  # Steps 1 and 2 returned only once the processes they signalled were gone, so
  # anything still listening here is a server nobody asked us to stop. One of this
  # checkout is a stale orphan and gets SIGKILL as a last resort. Anybody else's
  # has just taken the port and is left alone (Issue #4919).
  if ! LEFTOVER=$(find_listen_pids_by_port "$PORT"); then
    echo "ERROR: Who listens on port $PORT now could not be read, so the stop is not known to be complete." >&2
    exit 1
  fi
  decide_stop "$PORT" "$PROJECT_DIR" "" $LEFTOVER || exit 1
  LEFTOVER=$STOP_LISTENERS
  if [ -n "$LEFTOVER" ]; then
    echo "Cleaning up remaining processes:"
    print_port_targets "Cleaning up" $LEFTOVER
    signal_targets "$PROJECT_DIR" KILL $LEFTOVER || exit 1
    wait_for_exit 2 $LEFTOVER > /dev/null
    LEFTOVER=$(confirm_targets "$PROJECT_DIR" $LEFTOVER) || exit 1
    if [ -n "$LEFTOVER" ]; then
      echo "ERROR: still running after SIGKILL: $(echo $LEFTOVER | tr '\n' ' ')" >&2
      exit 1
    fi
    stopped=true
  fi

  # Stale or honoured, the file must not outlive the process it names: a
  # leftover PID file is the other half of `Server is already running`. Last, so
  # that it is still there when any look before this could not be made.
  if [ "$STOP_PID_FILE" = remove ]; then
    remove_pid_file "$PID_FILE"
  fi

  if [ "$stopped" = true ]; then
    echo "✓ Application stopped"
  else
    echo "Application is not running on port $PORT"
  fi
fi
