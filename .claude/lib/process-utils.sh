#!/bin/bash
#
# process-utils.sh - the server stop of /worktree-cleanup
#
#   bash "$(git rev-parse --show-toplevel)/.claude/lib/process-utils.sh" stop-issue-servers "$ISSUE_NO"
#
# The worktree may be removed when BOTH hold, and only then:
#   - exit 0
#   - the last line on stdout is exactly  SAFE_TO_REMOVE issue=<N>
# Both, because the file of before Issue #4919 only defined functions: run, it did nothing and exited 0, and a
# worktree that was made then still has it. In every other case the exit is 1, and the screen says why and
# names the process.
#
# Run it with bash, do not source it: the shell of an agent may be zsh, and port-pids.sh is for bash only.
# Sourced, this file does nothing.
#
# What it may do (Issue #4919):
#   - It signals only who listens on the port 3<N> and whose working directory IS the worktree. Whose a process
#     is, and every signal, is left to scripts/lib/port-pids.sh. No signal is sent from here.
#   - Port 3000 is only looked at. Nobody there is signalled, not even a server of the worktree.
#   - "Could not be told" is never read as "nobody".
#   - The PID file of the Issue is handed to `commandmate stop --issue <N>` only when the start time in it is
#     that of the process that runs. This file never removes the PID file.
#
# bash 3.2 compatible (macOS). Names of variables are in braces where other than ASCII follows.

# Security log directory and file
SECURITY_LOG_DIR="$HOME/.commandmate/logs"
SECURITY_LOG_FILE="$SECURITY_LOG_DIR/security.log"

#######################################
# Log security audit event
# SF-SEC-002: Security audit logging for process termination
#
# Arguments:
#   $1 - Event message
#######################################
_log_security_event() {
  local message="$1"
  local timestamp
  timestamp=$(date '+%Y-%m-%d %H:%M:%S')

  # Create log directory if it doesn't exist
  mkdir -p "$SECURITY_LOG_DIR" 2>/dev/null

  # Append to security log
  echo "[$timestamp] $message" >> "$SECURITY_LOG_FILE" 2>/dev/null
}

say_error() {
  echo "ERROR: $*" >&2
}

is_there() {
  [ -e "$1" ] || [ -L "$1" ]
}

# ---------------------------------------------------------------------------
# The worktree
# ---------------------------------------------------------------------------

# common_dir_of <dir>: the real path of the git directory that all worktrees of its repository share. git may
# answer with a relative path, so it is opened from <dir>. Fails when there is no answer.
common_dir_of() (
  unset GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_NAMESPACE GIT_PREFIX GIT_CEILING_DIRECTORIES
  cd "$1" 2>/dev/null || exit 1
  common=$(git rev-parse --git-common-dir 2>/dev/null) || exit 1
  [ -n "$common" ] || exit 1
  cd "$common" 2>/dev/null && pwd -P
)

# check_worktree: is $WORKTREE a linked worktree of this very repository, and not a way to another directory?
# The PID file has only the number of the Issue for a name, and clones share it: so after a "no" nothing at all
# is done.
check_worktree() {
  local real ours theirs
  if [ ! -f "$WORKTREE/.git" ]; then
    say_error "${WORKTREE} は、つながれた作業木ではない（.git がファイルでない）。何も調べず、何も止めていない。"
    return 1
  fi
  if [ "$WORKTREE" -ef "$CHECKOUT" ]; then
    say_error "${WORKTREE} は、この片付けを流している checkout そのもの。別の checkout から流す。何も止めていない。"
    return 1
  fi
  real=$(cd "$WORKTREE" 2>/dev/null && pwd -P) || real=""
  if [ "${real##*/}" != "commandmate-issue-$ISSUE" ]; then
    say_error "${WORKTREE} の実体は ${real:-開けない場所} で、この Issue の作業木ではない。何も止めていない。"
    return 1
  fi
  ours=$(common_dir_of "$CHECKOUT") || ours=""
  theirs=$(common_dir_of "$WORKTREE") || theirs=""
  if [ -z "$ours" ] || [ -z "$theirs" ] || ! [ "$ours" -ef "$theirs" ]; then
    say_error "${WORKTREE} が、この checkout と同じリポジトリの作業木だと確かめられない（${theirs:-git の答えが無い}）。何も止めていない。"
    return 1
  fi
}

# ---------------------------------------------------------------------------
# The PID file of the Issue
# ---------------------------------------------------------------------------

# Prints verdict, number, port and start time, tabs between, `-` for what is not there. The forms are those of
# src/cli/utils/pid-manager.ts: the number alone, the number and JSON after it, JSON alone. What is not read as
# JSON as a whole gives no value: a start time in a file that was cut off proves nothing.
READ_RECORD='
const text = require("node:fs").readFileSync(process.argv[1], "utf8").trim();
const cut = text.indexOf("\n");
const head = (cut === -1 ? text : text.slice(0, cut)).trim();
const numbered = /^\d+$/.test(head);
const body = numbered ? (cut === -1 ? "" : text.slice(cut + 1).trim()) : text;
let verdict = "ok";
let state = {};
if (body !== "") {
  try {
    state = JSON.parse(body);
  } catch {
    state = null;
  }
  if (state === null || typeof state !== "object" || Array.isArray(state)) {
    verdict = "broken";
    state = {};
  }
}
const pid = numbered ? head : Number.isInteger(state.pid) ? String(state.pid) : "-";
if (verdict === "ok") {
  if (!/^[1-9]\d{0,9}$/.test(pid) || Number(pid) < 2 || Number(pid) > 2147483647) verdict = "nobody";
  else if (numbered && body !== "" && state.pid !== Number(head)) verdict = "mismatch";
}
const port = Number.isInteger(state.port) ? String(state.port) : "-";
const start = typeof state.startTime === "string" && /^[^\x00-\x1f\x7f]+$/.test(state.startTime) ? state.startTime : "-";
console.log([verdict, pid.slice(0, 20), port, start].join("\t"));
'

# start_time_of <pid>: in the words `commandmate start` writes down. The environment is left as it is, because
# the CLI reads it in its own too: another language or time zone here would make every record look wrong.
start_time_of() {
  local start
  start=$(ps -o lstart= -p "$1" 2>/dev/null) || return 1
  start=${start#"${start%%[![:space:]]*}"}
  start=${start%"${start##*[![:space:]]}"}
  [ -n "$start" ] || return 1
  printf '%s\n' "$start"
}

# who_has_number <pid>: `process` when that process runs, `group` when others are in a group of that number.
# One that ended and only waits to be collected does not count. Fails when the list of all processes could not
# be read, which shows in that this very shell is not on it.
who_has_number() {
  local list
  list=$(ps -axo pid=,pgid=,stat= 2>/dev/null) || return 1
  printf '%s\n' "$list" | awk -v number="$1" -v self="$$" '
    $1 == self { read = 1 }
    $3 ~ /^[ZX]/ { next }
    $1 == number { process = 1; next }
    $2 == number { group = 1 }
    END {
      if (!read) exit 1
      if (process) print "process"
      if (group) print "group"
    }'
}

# is_port_of_an_issue <port>: the port of the Issue, and those `commandmate start --issue N --auto-port` gives.
# Any other could be the production server's: without --auto-port and --port it is CM_PORT or 3000.
is_port_of_an_issue() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$1" = "$OWN_PORT" ] || { [ "$1" -ge 3001 ] && [ "$1" -le 3100 ]; }
}

# record_stays <file> <pid> <port>: the way out, for a person.
record_stays() {
  {
    echo "  記録: $1 (PID $2 / port $3)"
    echo "  この番号が、この Issue のサーバーでない（か、もう居ない）事を人が確かめたら、このファイルを消して流し直す。"
  } >&2
}

# check_record: 0 when no server of a PID file is left, 1 when one is, or when that cannot be told.
check_record() {
  local file="$HOME/.commandmate/pids/$ISSUE.pid"
  local dir other fields verdict="" pid="" port="" recorded="" now holders trouble="" rc=0

  if [ -z "$HOME" ]; then
    say_error "HOME が空なので、PID ファイルの記録を探せない。"
    return 1
  fi
  for dir in "$HOME" "$HOME/.commandmate" "$HOME/.commandmate/pids"; do
    if [ -d "$dir" ] && [ ! -x "$dir" ]; then
      say_error "${dir} を開けないので、PID ファイルの記録が在るか分からない。"
      return 1
    fi
  done
  # The CLI of a checkout keeps the record in the directory it is run from, and this may be run from below that.
  for other in "$PWD/pids/$ISSUE.pid" "$CHECKOUT/pids/$ISSUE.pid" "$WORKTREE/pids/$ISSUE.pid"; do
    if is_there "$other" && ! [ "$other" -ef "$file" ]; then
      say_error "この Issue の記録が、ふつうと違う場所に在る。どちらのサーバーか決められないので、記録からは何も止めていない。"
      record_stays "$other" "未読" "未読"
      return 1
    fi
  done
  is_there "$file" || return 0

  if ! fields=$(node -e "$READ_RECORD" "$file" 2>/dev/null); then
    say_error "PID ファイルの記録を読めない（権限が無いか、node が無い）。記録からは何も止めていない。"
    record_stays "$file" "不明" "不明"
    return 1
  fi
  IFS=$'\t' read -r verdict pid port recorded <<< "$fields"
  case "$verdict" in
    ok) ;;
    nobody) trouble="記録に、使える番号が無い" ;;
    broken) trouble="記録の中身が壊れている" ;;
    mismatch) trouble="記録の 1 行目と 2 行目の番号が違う" ;;
    *) trouble="記録を読んだ答えが分からない" ;;
  esac

  if [ -z "$trouble" ]; then
    if ! holders=$(who_has_number "$pid"); then
      trouble="process の一覧を読めないので、PID ${pid} が居るか分からない"
    elif [ -z "$holders" ] && ! kill -0 "$pid" 2>/dev/null; then
      echo "古い記録が残っている（PID ${pid} は、もう居ない）。消さずに置く: ${file}"
      return 0
    elif [ "$holders" = group ]; then
      trouble="PID ${pid} は終わったが、同じ番号の process group が残っている"
    elif [ "$recorded" = "-" ]; then
      trouble="起動時刻の記録が無いので、今の PID ${pid} がこの Issue のサーバーか分からない"
    elif ! now=$(start_time_of "$pid"); then
      trouble="今の PID ${pid} の起動時刻を読めない"
    elif [ "$now" != "$recorded" ]; then
      trouble="PID ${pid} は別の process が使っている（起動 ${now}、記録は ${recorded}）"
    elif [ "$port" = "-" ]; then
      trouble="記録に port の欄が無いので、自動では止めない"
    elif ! is_port_of_an_issue "$port"; then
      trouble="記録の port ${port} は、この Issue の port でも 3001-3100 でもないので、自動では止めない"
    elif ! command -v commandmate >/dev/null 2>&1; then
      trouble="commandmate が見つからないので、PID ${pid} を止められない"
    fi
  fi
  if [ -n "$trouble" ]; then
    say_error "${trouble}。記録からは何も止めていない。"
    record_stays "$file" "$pid" "$port"
    return 1
  fi

  echo "記録のサーバーを止める: PID ${pid} / port ${port} (commandmate stop --issue ${ISSUE})"
  _log_security_event "CLEANUP_RECORD_STOP_START issue=$ISSUE pid=$pid port=$port"
  commandmate stop --issue "$ISSUE" < /dev/null || rc=$?

  # Its exit 0 and the removed file do not say that the process ended. What is just ending gets two seconds.
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    trouble=""
    if ! holders=$(who_has_number "$pid"); then
      trouble="process の一覧を読めないので、PID ${pid} が終わったか分からない"
      break
    fi
    case "$holders" in
      *process*)
        now=$(start_time_of "$pid") || now=""
        if [ -z "$now" ] || [ "$now" = "$recorded" ]; then trouble="PID ${pid} がまだ動いている"; fi ;;
    esac
    case "$holders" in
      *group*) trouble="${trouble:-PID ${pid} と同じ番号の process group が残っている}" ;;
    esac
    [ -n "$trouble" ] || break
    sleep 0.1
  done
  if [ "$rc" -ne 0 ]; then
    trouble="commandmate stop が失敗した (exit ${rc})${trouble:+。${trouble}}"
  fi

  if is_there "$file"; then
    trouble=${trouble:-commandmate stop の後も、記録が残っている}
    say_error "${trouble}。止めたとは言えない。"
    record_stays "$file" "$pid" "$port"
  elif [ -n "$trouble" ]; then
    {
      say_error "${trouble}。止めたとは言えない。"
      echo "  記録はもう無い (PID ${pid} / port ${port})。流し直すと「消してよい」と出る。"
      echo "  流し直す前に、PID ${pid} とその group が居ない事を人が確かめる。"
    } >&2
  fi
  if [ -n "$trouble" ]; then
    _log_security_event "CLEANUP_RECORD_STOP issue=$ISSUE pid=$pid port=$port result=failed"
    return 1
  fi
  _log_security_event "CLEANUP_RECORD_STOP issue=$ISSUE pid=$pid port=$port result=stopped"
  echo "PID ${pid} は終わった。"
}

# ---------------------------------------------------------------------------
# The ports
# ---------------------------------------------------------------------------

# load_port_pids: bash goes on after a `source` that failed, so what is needed is looked for.
load_port_pids() {
  local lib="$CHECKOUT/scripts/lib/port-pids.sh" name
  if [ -r "$lib" ]; then
    # shellcheck source=lib/port-pids.sh
    source "$lib" || return 1
  fi
  for name in find_listen_pids_by_port judge_owners describe_pid decide_stop confirm_targets signal_targets; do
    declare -F "$name" >/dev/null || return 1
  done
}

# still_alive / wait_for_exit: as in scripts/stop.sh, where the reasons are (Issue #2488). By number, never by port.
still_alive() {
  local pid
  for pid in "$@"; do
    if kill -0 "$pid" 2>/dev/null; then
      echo "$pid"
    fi
  done
}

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

# is_in_worktree <real path>: the worktree or a directory below it. By directory, not by the letters of the path.
is_in_worktree() {
  local dir=$1
  while [ -n "$dir" ]; do
    if [ "$dir" -ef "$WORKTREE" ]; then return 0; fi
    dir=${dir%/*}
  done
  return 1
}

OURS=""    # PIDs that run from the worktree itself, one per line
OTHERS=""  # lines about those that are known to run from elsewhere
UNSURE=""  # lines about those that cannot be told, or run from below the worktree

# look_at_port <port>
#
# Who listens there, sorted into the three above. Returns 1, having said why, when that could not be read.
look_at_port() {
  local port=$1 pids judged pid verdict detail place count=0
  OURS="" OTHERS="" UNSURE=""
  if ! pids=$(find_listen_pids_by_port "$port"); then
    say_error "port ${port} で誰が待ち受けているかを調べられない。"
    return 1
  fi
  [ -n "$pids" ] || return 0
  set -- $pids
  judged=$(judge_owners "$WORKTREE" "$@")
  while IFS=$'\t' read -r pid _ _ verdict detail; do
    [ -n "$pid" ] || continue
    count=$(( count + 1 ))
    case "$verdict" in
      gone) ;;
      own) OURS="$OURS$pid"$'\n' ;;
      other)
        # A directory that was deleted, or whose name is not shown as it is, may be one of the worktree.
        place=""
        if [ "${detail#/}" != "$detail" ]; then place=$(cd "$detail" 2>/dev/null && pwd -P) || place=""; fi
        if [ -z "$place" ]; then
          UNSURE="${UNSURE}  PID ${pid} の場所を開けない: ${detail} ($(describe_pid "$pid"))"$'\n'
        elif is_in_worktree "$place"; then
          UNSURE="${UNSURE}  PID ${pid} は、作業木の下の dir で動いている: ${detail} ($(describe_pid "$pid"))"$'\n'
        else
          OTHERS="${OTHERS}  PID ${pid} は、よその物: ${detail} ($(describe_pid "$pid"))"$'\n'
        fi ;;
      *) UNSURE="${UNSURE}  PID ${pid} を確かめられない: ${detail} ($(describe_pid "$pid"))"$'\n' ;;
    esac
  done <<< "$judged"
  # Nobody may get lost on the way here: that would read as "nobody".
  if [ "$count" -ne $# ]; then
    say_error "port ${port} の process を全部は確かめられない: $*"
    return 1
  fi
}

# show_port <port>: what look_at_port found.
show_port() {
  local pid
  if [ -n "$OTHERS" ]; then
    echo "port $1 で、よそのサーバーが動いている（触らない）:"
    printf '%s' "$OTHERS"
  fi
  if [ -n "$UNSURE" ]; then
    {
      echo "port $1 に、この作業木の物か決められない process が居る:"
      printf '%s' "$UNSURE"
    } >&2
  fi
  for pid in $OURS; do
    echo "port $1 で、この作業木のサーバーが動いている: PID ${pid}: ${WORKTREE} ($(describe_pid "$pid"))"
  done
}

# check_production_port: port 3000 is only looked at, whoever is there.
check_production_port() {
  look_at_port 3000 || return 1
  show_port 3000
  if [ -n "$OURS" ]; then
    say_error "port 3000 は本番の port なので、この作業木の物でも自動では止めない。人が確かめて止めてから、流し直す。"
    return 1
  fi
  [ -z "$UNSURE" ] || return 1
}

# end_ours <port> <pid>...: SIGTERM, a time to exit, SIGKILL. Returns 1 unless all of them are gone.
end_ours() {
  local port=$1 remaining
  shift
  decide_stop "$port" "$WORKTREE" "" "$@" || return 1
  [ -n "$STOP_LISTENERS" ] || return 0
  signal_targets "$WORKTREE" TERM $STOP_LISTENERS || return 1
  remaining=$(wait_for_exit "$STOP_GRACE_SECONDS" $STOP_SENT) || return 1
  remaining=$(confirm_targets "$WORKTREE" $remaining $STOP_UNSENT) || return 1
  [ -n "$remaining" ] || return 0
  echo "まだ終わらないので、強制終了する: PID $(echo $remaining)"
  signal_targets "$WORKTREE" KILL $remaining || return 1
  wait_for_exit 2 $remaining > /dev/null
  remaining=$(confirm_targets "$WORKTREE" $remaining) || return 1
  [ -n "$remaining" ] || return 0
  say_error "強制終了の後も動いている: PID $(echo $remaining)"
  return 1
}

# stop_on_port <port>: 0 when no server of the worktree is left there.
stop_on_port() {
  local port=$1 ours
  look_at_port "$port" || return 1
  show_port "$port"
  if [ -n "$UNSURE" ] || { [ -n "$OURS" ] && [ -n "$OTHERS" ]; }; then
    say_error "port ${port} の process を全部は決められないので、この port では 1 つも止めていない。"
    return 1
  fi
  [ -n "$OURS" ] || return 0

  ours=$(echo $OURS)
  _log_security_event "CLEANUP_STOP_START issue=$ISSUE port=$port pids=$ours cwd=$WORKTREE"
  if ! end_ours "$port" $ours; then
    _log_security_event "CLEANUP_STOP issue=$ISSUE port=$port pids=$ours cwd=$WORKTREE result=failed"
    {
      say_error "port ${port} のサーバーを止めきれない: PID ${ours}"
      echo "  待ち受けはもう無い事が在り、その時は、流し直すと「消してよい」と出る。"
      echo "  流し直す前に、PID ${ours} が居ない事を人が確かめる。"
    } >&2
    return 1
  fi
  _log_security_event "CLEANUP_STOP issue=$ISSUE port=$port pids=$ours cwd=$WORKTREE result=stopped"
  echo "port ${port}: PID ${ours} は終わった。"

  # The port may have a new listener by now. Another one of the worktree is not chased.
  if ! look_at_port "$port"; then
    say_error "止めた後の port ${port} を確かめられない。"
    return 1
  fi
  show_port "$port"
  if [ -n "$OURS$UNSURE" ]; then
    say_error "止めた後の port ${port} に、この作業木の物（か、決められない物）が居る。"
    return 1
  fi
}

# ---------------------------------------------------------------------------
# The entry
# ---------------------------------------------------------------------------

stop_issue_servers() {
  local failed=false has_worktree=true ports=3000

  if [ $# -ne 1 ] || ! [[ "$1" =~ ^[1-9][0-9]{0,9}$ ]] || [ "$1" -gt 2147483647 ]; then
    say_error "Issue 番号を 1 つだけ渡す（1-2147483647、頭に 0 を付けない）。何も調べず、何も止めていない。"
    return 1
  fi
  ISSUE=$1
  OWN_PORT=""
  if [ "$ISSUE" -le 9999 ]; then OWN_PORT="3$ISSUE"; fi

  STOP_GRACE_SECONDS=${CM_STOP_GRACE_SECONDS:-10}
  # No zero in front, which would make it octal in $(( )), and no more digits than can be compared.
  if ! [[ "$STOP_GRACE_SECONDS" =~ ^[1-9][0-9]{0,2}$ ]] || [ "$STOP_GRACE_SECONDS" -gt 600 ]; then
    say_error "CM_STOP_GRACE_SECONDS は 1-600 の数字（頭に 0 を付けない）。何も止めていない。"
    return 1
  fi

  # The path of the worktree is made here, from where this file is, so that no caller can hand over a wrong one.
  unset CDPATH
  CHECKOUT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd -P) || CHECKOUT=""
  if [ -z "$CHECKOUT" ]; then
    say_error "この script の置いてある checkout が分からない。何も止めていない。"
    return 1
  fi
  WORKTREE="${CHECKOUT%/*}/commandmate-issue-$ISSUE"
  if is_there "$WORKTREE"; then
    check_worktree || return 1
  else
    has_worktree=false
  fi
  if ! load_port_pids; then
    say_error "${CHECKOUT}/scripts/lib/port-pids.sh を読み込めない。何も止めていない。"
    return 1
  fi
  # shellcheck disable=SC2034  # read by find_listen_pids_by_port: a look that failed is not "nobody"
  LISTEN_LOOKUP_STRICT=1

  check_record || failed=true
  if [ "$has_worktree" = true ]; then
    check_production_port || failed=true
    if [ -n "$OWN_PORT" ]; then
      ports="3000 と ${OWN_PORT}"
      stop_on_port "$OWN_PORT" || failed=true
    fi
  fi

  if [ "$failed" = true ]; then
    say_error "Issue #${ISSUE} の作業木を消してはいけない。理由は上に在る。"
    return 1
  fi
  if [ "$has_worktree" = true ]; then
    echo "port ${ports} には、この作業木のサーバーは居ない。ほかの port は見ていない。"
  else
    echo "${WORKTREE} が無いので、port は 1 つも見ていない。"
  fi
  # Nothing may be printed after this line.
  echo "SAFE_TO_REMOVE issue=$ISSUE"
}

if [ "${BASH_SOURCE[0]:-}" = "$0" ]; then
  if [ "${1:-}" != stop-issue-servers ]; then
    say_error "使い方: bash process-utils.sh stop-issue-servers <Issue 番号>"
    exit 1
  fi
  shift
  stop_issue_servers "$@"
  exit $?
fi
