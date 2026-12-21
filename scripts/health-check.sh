#!/bin/bash
#
# CommandMate - Health Check Script
# Comprehensive health check for monitoring systems
#

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Load .env file (for CM_PORT, CM_DB_PATH etc.)
source "$SCRIPT_DIR/load-env.sh" || echo "WARNING: inherited CM_DB_PATH or CM_ROOT_DIR differs from .env; continuing because this script is read-only." >&2
# find_listen_pids_by_port (Issue #2473)
source "$SCRIPT_DIR/lib/port-pids.sh"

# Support both CM_PORT and legacy MCBD_PORT
PORT=${CM_PORT:-${MCBD_PORT:-3000}}
HEALTH_URL="http://localhost:$PORT/"
EXIT_CODE=0

echo "CommandMate Health Check"
echo "=============================="
echo ""

# Check if application is running
echo -n "Checking if application is running... "
# Listeners only (Issue #2473): a browser connected to the port is not the server.
if [ -n "$(find_listen_pids_by_port "$PORT")" ]; then
  echo "✓"
else
  echo "✗ (not running on port $PORT)"
  EXIT_CODE=1
fi

# Check HTTP endpoint
echo -n "Checking HTTP endpoint... "
if command -v curl &> /dev/null; then
  HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" "$HEALTH_URL" 2>/dev/null || echo "000")

  if [ "$HTTP_CODE" = "200" ]; then
    echo "✓ (HTTP $HTTP_CODE)"
  else
    echo "✗ (HTTP $HTTP_CODE)"
    EXIT_CODE=1
  fi
else
  echo "! (curl not available)"
fi

# Check database
# Issue #135: Support CM_DB_PATH with fallback to DATABASE_PATH
echo -n "Checking database... "
DB_PATH="${CM_DB_PATH:-${DATABASE_PATH:-./data/cm.db}}"
if [ -f "$DB_PATH" ]; then
  if [ -r "$DB_PATH" ] && [ -w "$DB_PATH" ]; then
    echo "✓ ($DB_PATH)"
  else
    echo "✗ (permission issue)"
    EXIT_CODE=1
  fi
else
  echo "✗ (not found)"
  EXIT_CODE=1
fi

# Check disk space
echo -n "Checking disk space... "
DISK_USAGE=$(df -h . | awk 'NR==2 {print $5}' | sed 's/%//')
if [ "$DISK_USAGE" -lt 90 ]; then
  echo "✓ (${DISK_USAGE}% used)"
else
  echo "! (${DISK_USAGE}% used - low space)"
  EXIT_CODE=1
fi

# Check memory (if available)
if command -v free &> /dev/null; then
  echo -n "Checking memory... "
  MEM_USAGE=$(free | grep Mem | awk '{printf("%.0f", $3/$2 * 100)}')
  if [ "$MEM_USAGE" -lt 90 ]; then
    echo "✓ (${MEM_USAGE}% used)"
  else
    echo "! (${MEM_USAGE}% used - high usage)"
  fi
fi

echo ""

if [ $EXIT_CODE -eq 0 ]; then
  echo "Overall: ✓ Healthy"
else
  echo "Overall: ✗ Unhealthy"
fi

exit $EXIT_CODE
