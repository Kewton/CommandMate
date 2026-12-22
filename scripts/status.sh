#!/bin/bash
#
# CommandMate - Status Script
# Shows application status and health
#

APP_NAME="commandmate"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

# Load .env file (for CM_PORT, CM_DB_PATH etc.)
source "$SCRIPT_DIR/load-env.sh" || echo "WARNING: inherited CM_DB_PATH or CM_ROOT_DIR differs from .env; continuing because this script is read-only." >&2
# find_listen_pids_by_port (Issue #2473)
source "$SCRIPT_DIR/lib/port-pids.sh"

echo "CommandMate Status"
echo "=================="
echo "Project: $PROJECT_DIR"
echo ""

# Check PM2 status
if command -v pm2 &> /dev/null; then
  if pm2 list | grep -q "$APP_NAME"; then
    echo "PM2 Status:"
    pm2 status "$APP_NAME"
    echo ""
  else
    echo "PM2: Not running"
    echo ""
  fi
fi

# Check port
# Support both CM_PORT and legacy MCBD_PORT
PORT=${CM_PORT:-${MCBD_PORT:-3000}}
# Listeners only (Issue #2473): a browser connected to the port is not the
# server, and its PID must not be reported as the server's.
PID=$(find_listen_pids_by_port "$PORT")
if [ -n "$PID" ]; then
  echo "Process:"
  echo "  Port: $PORT"
  echo "  PID: $(echo $PID)"
  echo ""
else
  echo "Process: Not running on port $PORT"
  echo ""
fi

# PID file target (same reading as stop.sh: first line, numeric only)
PID_FILE="$PROJECT_DIR/logs/server.pid"
if [ -f "$PID_FILE" ]; then
  PID_FILE_PID=$(head -1 "$PID_FILE" 2>/dev/null | grep -E '^[0-9]+$')
  if [ -n "$PID_FILE_PID" ] && ps -p "$PID_FILE_PID" >/dev/null 2>&1; then
    echo "PID file (logs/server.pid): $PID_FILE_PID"
    echo "  stop-server.sh, and stop.sh when PM2 is not installed, also stop this process if it runs from this checkout and serves no other port."
    echo ""
  fi
fi

# Check health endpoint
echo "Health Check:"
if command -v curl &> /dev/null; then
  HEALTH_URL="http://localhost:$PORT/"
  HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" "$HEALTH_URL" 2>/dev/null || echo "000")

  if [ "$HTTP_CODE" = "200" ]; then
    echo "  ✓ Application is healthy (HTTP $HTTP_CODE)"
  elif [ "$HTTP_CODE" = "000" ]; then
    echo "  ✗ Cannot connect to application"
  else
    echo "  ! Unexpected response (HTTP $HTTP_CODE)"
  fi
else
  echo "  ! curl not available, cannot check health"
fi
echo ""

# Check database
# Issue #135: Support CM_DB_PATH with fallback to DATABASE_PATH
DB_PATH="${CM_DB_PATH:-${DATABASE_PATH:-./data/cm.db}}"
if [ -f "$DB_PATH" ]; then
  DB_SIZE=$(du -h "$DB_PATH" | cut -f1)
  echo "Database:"
  echo "  Path: $DB_PATH"
  echo "  Size: $DB_SIZE"
else
  echo "Database: Not found"
fi
echo ""
