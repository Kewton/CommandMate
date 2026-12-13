#!/usr/bin/env bash
#
# launch.sh — run an OpenCode V2 (`opencode2`) server and its TUI in ONE tmux
# pane, so the two live and die together (Issue #2934, Epic #2370 Phase 1).
#
# OpenCode 2's TUI does not host the API the way v1's does: the API is a
# separate `opencode2 serve`, and the TUI attaches to it with `--server`. If
# CommandMate started the server as a child of its own process, a CommandMate
# restart would take every agent's server down with it; if the server were
# started in the pane without a guard, closing the pane would leave the port
# bound (the #1905 failure, which v1 only avoided because its TUI WAS the
# server). So this wrapper owns both processes and a trap stops the server on
# every way out: the TUI exiting, `tmux kill-session` (SIGHUP), Ctrl-C (SIGINT)
# and SIGTERM.
#
# Usage:
#   launch.sh --port <N> --password-file <path> --directory <path>
#             [--executable <path>] [--session-file <path>]
#
# The executable
#   The OpenCode V2 binary to run for both the server and the TUI. CommandMate
#   passes the absolute path it identified as OpenCode V2 by `--version`
#   (Issue #2952), which may be named `opencode` as well as `opencode2`, and
#   which the pane's own PATH might resolve differently. Omitted, it is
#   `opencode2` looked up on PATH.
#
# The session file (Issue #4775, `send --model`)
#   With --session-file, the TUI is opened on a conversation CommandMate created
#   through the server with the requested model. After the server answers, this
#   script waits for the file: CommandMate writes it (one rename) once the server
#   lists the model and its one `POST /api/session` answered that model. A
#   session ID (`ses` + letters, digits and `_`) opens the TUI with
#   `--session <id>`; anything else — CommandMate's refusal, or no file within
#   CM_OPENCODE_V2_SESSION_TIMEOUT seconds — exits 65 without opening the TUI, so
#   the TUI is never opened on the default model instead. The file is removed
#   once read. Without --session-file nothing changes.
#
# The password
#   CommandMate generates one per launch and writes it to a 0600 file under
#   ~/.commandmate/opencode-v2/. It is read here and placed in the environment
#   variable OPENCODE_SERVER_PASSWORD ONLY: it is never echoed, never passed as
#   an argument (argv is readable by `ps`), and the readiness probe hands it to
#   curl through `--config -` on stdin for the same reason. Accepted, and stated
#   so nobody has to rediscover it: the serve and TUI processes carry it in their
#   environment, and so does any shell tool the agent runs. The server listens on
#   127.0.0.1 only, so what the password protects stays inside the same OS user.
#
# Environment (tests only):
#   CM_OPENCODE_V2_READY_TIMEOUT   seconds to wait for the server (default 15)
#   CM_OPENCODE_V2_SESSION_TIMEOUT seconds to wait for --session-file (default 40)
#
# Exit codes: the TUI's own status when it exits; 64 usage error; 65 no session
# for --session-file (refused, malformed or not written in time); 66 password
# file unreadable or empty; 69 the server did not answer in time; 129/130/143
# when stopped by SIGHUP / SIGINT / SIGTERM.
#
# Written for bash 3.2 (the macOS system bash): no associative arrays, no
# `mapfile`, no `${var^^}`, no `wait -n`.

set -u

PROGRAM_NAME="launch.sh"
READY_TIMEOUT_SECONDS="${CM_OPENCODE_V2_READY_TIMEOUT:-15}"
SESSION_TIMEOUT_SECONDS="${CM_OPENCODE_V2_SESSION_TIMEOUT:-40}"
STOP_GRACE_TICKS=30 # x 0.1 s before SIGKILL

port=""
password_file=""
directory=""
executable=""
session_file=""

usage() {
  echo "Usage: ${PROGRAM_NAME} --port <N> --password-file <path> --directory <path> [--executable <path>] [--session-file <path>]" >&2
}

die() {
  local code="$1"
  shift
  echo "${PROGRAM_NAME}: $*" >&2
  exit "$code"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --port)
      [ $# -ge 2 ] || { usage; exit 64; }
      port="$2"
      shift 2
      ;;
    --password-file)
      [ $# -ge 2 ] || { usage; exit 64; }
      password_file="$2"
      shift 2
      ;;
    --directory)
      [ $# -ge 2 ] || { usage; exit 64; }
      directory="$2"
      shift 2
      ;;
    --executable)
      [ $# -ge 2 ] || { usage; exit 64; }
      executable="$2"
      [ -n "$executable" ] || { usage; exit 64; }
      shift 2
      ;;
    --session-file)
      [ $# -ge 2 ] || { usage; exit 64; }
      session_file="$2"
      [ -n "$session_file" ] || { usage; exit 64; }
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage
      die 64 "unknown argument: $1"
      ;;
  esac
done

if [ -z "$port" ] || [ -z "$password_file" ] || [ -z "$directory" ]; then
  usage
  exit 64
fi
case "$port" in
  '' | *[!0-9]*) die 64 "--port must be a number: ${port}" ;;
esac
if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
  die 64 "--port out of range: ${port}"
fi
case "$READY_TIMEOUT_SECONDS" in
  '' | *[!0-9]*) READY_TIMEOUT_SECONDS=15 ;;
esac
case "$SESSION_TIMEOUT_SECONDS" in
  '' | *[!0-9]*) SESSION_TIMEOUT_SECONDS=40 ;;
esac
[ -d "$directory" ] || die 64 "--directory is not a directory: ${directory}"
if [ -n "$executable" ]; then
  { [ -f "$executable" ] && [ -x "$executable" ]; } ||
    die 64 "--executable is not an executable file: ${executable}"
else
  executable="opencode2"
fi
[ -r "$password_file" ] || die 66 "password file is not readable: ${password_file}"

# `read` returns non-zero on a file without a trailing newline even though it
# filled the variable, so success is judged by the value, not the status.
OPENCODE_SERVER_PASSWORD=""
IFS= read -r OPENCODE_SERVER_PASSWORD <"$password_file" || true
[ -n "$OPENCODE_SERVER_PASSWORD" ] || die 66 "password file is empty: ${password_file}"
export OPENCODE_SERVER_PASSWORD

# Keep the user's project untouched (Issue #2957). On start the TUI checks for
# its own update by running `npm`/`pnpm`/`yarn`/`bun list -g` in the directory
# it was started from; where `pnpm`/`yarn` are corepack shims, corepack then
# writes a "packageManager" field into the nearest package.json (auto-pin).
# Measured with opencode2 v2.0.18: OPENCODE_DISABLE_AUTOUPDATE=1 stops those
# spawns altogether, and COREPACK_ENABLE_AUTO_PIN=0 keeps corepack from writing
# should any package manager run anyway. CommandMate reports updates itself.
export OPENCODE_DISABLE_AUTOUPDATE=1
export COREPACK_ENABLE_AUTO_PIN=0

server_url="http://127.0.0.1:${port}"
serve_pid=""
tui_pid=""

# Stop one child: SIGTERM, a short grace period, then SIGKILL, then reap it so
# the port is released before this script's own exit is observable.
# shellcheck disable=SC2329 # invoked from the EXIT trap via cleanup
stop_child() {
  local pid="$1"
  local ticks=0
  [ -n "$pid" ] || return 0
  kill -TERM "$pid" 2>/dev/null || true
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$ticks" -ge "$STOP_GRACE_TICKS" ]; then
      kill -KILL "$pid" 2>/dev/null || true
      break
    fi
    sleep 0.1
    ticks=$((ticks + 1))
  done
  wait "$pid" 2>/dev/null || true
}

# shellcheck disable=SC2329 # invoked by the EXIT trap
cleanup() {
  local tui="$tui_pid"
  local serve="$serve_pid"
  tui_pid=""
  serve_pid=""
  stop_child "$tui"
  stop_child "$serve"
}

trap cleanup EXIT
# Each signal becomes an ordinary exit, which runs the EXIT trap above exactly
# once. The TUI is waited on with `wait` (below) rather than run as a
# foreground command precisely so these fire immediately: bash defers a
# trapped signal until a foreground child returns, and a TUI that ignores the
# hangup would otherwise keep the server alive forever.
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# The server's own output would only be painted over by the TUI's alternate
# screen, and with OPENCODE_SERVER_PASSWORD set it prints no secret anyway.
"$executable" serve --hostname 127.0.0.1 --port "$port" </dev/null >/dev/null 2>&1 &
serve_pid=$!

# Ready means `GET /openapi.json` answered 200 with our credentials. The
# credentials go to curl on stdin (`--config -`), never on its command line.
probe_ready() {
  local code
  code="$(printf 'user = "opencode:%s"\n' "$OPENCODE_SERVER_PASSWORD" |
    curl --config - --silent --output /dev/null --write-out '%{http_code}' \
      --max-time 1 "${server_url}/openapi.json" 2>/dev/null)" || true
  [ "$code" = "200" ]
}

ready=0
deadline=$((SECONDS + READY_TIMEOUT_SECONDS))
while [ "$SECONDS" -lt "$deadline" ]; do
  if ! kill -0 "$serve_pid" 2>/dev/null; then
    die 69 "${executable} serve exited before answering on ${server_url}"
  fi
  if probe_ready; then
    ready=1
    break
  fi
  sleep 0.25
done
[ "$ready" -eq 1 ] || die 69 "${executable} serve did not answer on ${server_url} within ${READY_TIMEOUT_SECONDS}s"

# Issue #4775: with --session-file, the TUI opens only on the conversation
# CommandMate created with the requested model, and on nothing else.
session_args=""
if [ -n "$session_file" ]; then
  session_id=""
  session_deadline=$((SECONDS + SESSION_TIMEOUT_SECONDS))
  while [ ! -f "$session_file" ]; do
    if ! kill -0 "$serve_pid" 2>/dev/null; then
      die 69 "${executable} serve exited while waiting for the session"
    fi
    [ "$SECONDS" -lt "$session_deadline" ] ||
      die 65 "no session for the requested model within ${SESSION_TIMEOUT_SECONDS}s; the TUI was not opened"
    sleep 0.1
  done
  IFS= read -r session_id <"$session_file" || true
  rm -f "$session_file"
  case "$session_id" in
    ses*) ;;
    *) die 65 "the session for the requested model was refused; the TUI was not opened" ;;
  esac
  case "${session_id#ses}" in
    '' | *[!A-Za-z0-9_]*) die 65 "the session file did not hold a session ID; the TUI was not opened" ;;
  esac
  session_args="$session_id"
fi

# Asynchronous commands in a non-interactive shell get /dev/null as stdin
# unless they are given an explicit redirection, so the terminal is handed over
# on fd 3. The TUI still shares this script's process group, which is the
# pane's foreground group, so it keeps reading the terminal.
exec 3<&0
if [ -n "$session_args" ]; then
  "$executable" --server "$server_url" --session "$session_args" "$directory" <&3 3<&- &
else
  "$executable" --server "$server_url" "$directory" <&3 3<&- &
fi
tui_pid=$!
exec 3<&-

status=0
wait "$tui_pid" || status=$?
tui_pid=""
exit "$status"
