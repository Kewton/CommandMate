#!/bin/bash
#
# CommandMate - Restart Script
# Restarts the application
#

APP_NAME="commandmate"

echo "Restarting CommandMate..."

if command -v pm2 &> /dev/null; then
  if pm2 list | grep -q "$APP_NAME"; then
    pm2 restart "$APP_NAME"
    echo "✓ Application restarted"
  else
    echo "Application is not running, starting it..."
    ./scripts/start.sh
  fi
else
  # Issue #4919: the scripts next to this one, not those of the current directory,
  # and no start after a stop that failed.
  SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
  echo "Stopping..."
  "$SCRIPT_DIR/stop.sh" || exit 1
  sleep 2
  echo "Starting..."
  "$SCRIPT_DIR/start.sh"
fi
