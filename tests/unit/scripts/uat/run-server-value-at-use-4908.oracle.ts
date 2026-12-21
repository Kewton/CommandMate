/**
 * The list of the acts of `scripts/uat/run-server.sh` and what was looked at just before each (Issue #4908, stage 1).
 *
 * Written out by hand from a reading of the script (24eb67df1). It imports nothing, does not read run-server.sh and
 * is not made from the scan's output: the scan and the runs are held to it, not the other way round.
 *
 * THIS IS A BASELINE, NOT A MARK OF SAFETY. A row that says `weak` or `none` is an act whose look is weak or missing
 * today: these rows are what stage 2 (one form for the sends, its own approval) is for. The table holds the script
 * still, so that an act is not added, moved away from its look, or given another look without this file being changed
 * — for the better as much as for the worse.
 *
 * The grades:
 *   same      the same identity was looked at: a signal — the start time of that pid; a state write — the run_id of
 *             that file; the success — the start time of that server
 *   weak      only that it is there (alive, its group's number: both can be somebody else's by now), or only what a
 *             release answered
 *   argument  the act is given the fixed identity and looks itself (the launch mark's entry; its inside is out of scope)
 *   none      no look at what is acted on, or the nearest look denied it / was about something else
 *
 * `between` is what ran between the look and the act beyond the shell's own tests and assignments. `before` is the
 * statement just before the act in the control flow (`then: …` / `else: …` / `case … in …)` when the act is the first
 * of its branch): one line put between them changes it. Both are the script's own letters with blanks made one.
 *
 * `scene` names the run that reaches the act (the test's scenes). A row that no scene reaches would say
 * `static: <reason>` there; STATIC_ROWS holds how many there are.
 *
 * No line numbers: an act is its kind, its function and which of the function's acts of that kind it is.
 */

export type OracleGrade = 'same' | 'weak' | 'argument' | 'none';

export interface OraclePoint {
  text: string;
  grade: OracleGrade;
  between: string[];
  before: string;
  scene: string;
}

/** Acts that no scene reaches (`scene` says `static: <reason>`). */
export const STATIC_ROWS = 0;

/** How many acts there are, by kind. */
export const COUNTS: Record<string, number> = { signal: 10, mark: 3, state: 29, success: 2 };

/** The two looks of up_handoff_fail before it signals a group. */
const LEADS_ITS_GROUP =
  '[ "$(lock_obs_kill0 pid "$UP_SERVER_PID")" = alive ] && [ "$(lock_obs_pgid handoff-group "$UP_SERVER_PID")" = "$UP_SERVER_PID" ]';

/** A write by state_set_owned looks at the run_id inside state_set_owned, next to the write (the row state_set_owned#1). */
function owned(text: string, before: string, scene: string): OraclePoint {
  return { text, grade: 'same', between: [], before, scene };
}

/** `up`'s first writes: it has just removed the state and makes it again; nothing is looked at (#4906 is the window). */
function fresh(text: string, before: string, scene = 'up'): OraclePoint {
  return { text, grade: 'none', between: [], before, scene };
}

const KILL_CHILD = 'kill -s KILL "$UP_SERVER_PID" 2>/dev/null';
const KILL_GROUP = 'kill -s KILL -- "-$UP_SERVER_PID" 2>/dev/null';

export const POINTS: Record<string, OraclePoint> = {
  // ---------------------------------------------------------------- signals (10)
  'signal signal_member#1': {
    text: 'kill -s "$2" "$3" 2>/dev/null',
    grade: 'weak',
    between: [],
    before: 'member_in_group "$1" "$3" || return 1',
    scene: 'down',
  },
  'signal stop_recorded#1': {
    // With no start time in the copy (the older form of the state) this look is skipped: no scene of that form here.
    text: 'kill "$pid" 2>/dev/null',
    grade: 'same',
    between: [],
    before: 'if [ -n "$lstart" ] && [ "$(server_lstart_of "$pid")" != "$lstart" ] … fi',
    scene: 'down',
  },
  'signal up_on_exit#1': {
    text: KILL_CHILD,
    grade: 'same',
    between: [],
    before: 'else: [ -n "$RUN_LOCK_G" ]',
    scene: 'trap-before-go',
  },
  'signal up_handoff_fail#1': {
    text: KILL_CHILD,
    grade: 'none',
    between: [],
    before: 'case "$(run_lock_abort_settle "$UP_SERVER_PID" "$UP_ACK")" in stuck)',
    scene: 'handoff-stuck',
  },
  'signal up_handoff_fail#2': {
    text: KILL_CHILD,
    grade: 'none',
    between: [],
    before: 'case "$stage" in arg | token | group | tmp | mv)',
    scene: 'handoff-token',
  },
  'signal up_handoff_fail#3': {
    text: KILL_GROUP,
    grade: 'weak',
    between: [],
    before: `then: ${LEADS_ITS_GROUP}`,
    scene: 'handoff-verify',
  },
  'signal up_handoff_fail#4': {
    text: KILL_CHILD,
    grade: 'none',
    between: [],
    before: `else: ${LEADS_ITS_GROUP}`,
    scene: 'handoff-verify-no-group',
  },
  'signal cmd_up#1': {
    text: KILL_CHILD,
    grade: 'none',
    between: [],
    before:
      'then: ! state_set "$UP_STATE" server_pid "$UP_SERVER_PID" || ! state_set "$UP_STATE" lock_token "$UP_LOCK_TOKEN" || ! state_set "$UP_STATE" server_lstart "$UP_SERVER_LSTART"',
    scene: 'up-state-unwritable',
  },
  'signal cmd_up#2': {
    text: KILL_GROUP,
    grade: 'weak',
    between: ['up_exit_mark E5-kill'],
    before: 'up_exit_mark E5-kill',
    scene: 'up-limit-group',
  },
  'signal cmd_up#3': {
    text: KILL_CHILD,
    grade: 'none',
    between: [],
    before: 'up_exit_mark E6-kill',
    scene: 'up-limit-pid',
  },

  // ---------------------------------------------------------------- the launch mark's entry (3)
  'mark mark_prepare#1': {
    // Nobody to look at yet: it only names the record.
    text: 'node "$SERVER_MARK_CLI" prepare 2>/dev/null',
    grade: 'none',
    between: [],
    before: 'if [ ! -f "$SERVER_MARK_CLI" ] … fi',
    scene: 'up',
  },
  'mark mark_write#1': {
    text: 'node "$SERVER_MARK_CLI" write --path "$UP_MARK_PATH" --pid "$UP_SERVER_PID" --lstart "$UP_SERVER_LSTART" --cwd "$1" --repo-root "$REPO_ROOT" --run-id "$UP_TOKEN" 2>/dev/null',
    grade: 'argument',
    between: [],
    before: '[ -n "$UP_MARK_PATH" ] || return 0',
    scene: 'up',
  },
  'mark mark_remove_recorded#1': {
    text: 'node "$SERVER_MARK_CLI" remove --path "$path" --pgid "$(text_get "$copy" server_pid)" --lstart "$(text_get "$copy" server_lstart)" --run-id "$(text_get "$copy" run_id)" 2>/dev/null',
    grade: 'argument',
    between: [],
    before: '[ -n "$path" ] && [ -e "$path" ] && [ -f "$SERVER_MARK_CLI" ] || return 0',
    scene: 'down',
  },

  // ---------------------------------------------------------------- writes of the state (29)
  'state state_set_owned#1': {
    text: 'state_set "$1" "$3" "$4"',
    grade: 'same',
    between: [],
    before: 'if [ -z "$2" ] || [ ! -f "$1" ] || [ "$(state_get "$1" run_id)" != "$2" ] … fi',
    scene: 'down',
  },
  'state stop_recorded#1': owned(
    'state_set_owned "$DOWN_STATE_FILE" "$(text_get "$copy" run_id)" server_pid_stopped "$pid"',
    'if [ "$DOWN_REAP_PID" = "$pid" ] … fi',
    'down',
  ),
  'state cleanup_leftovers#1': {
    text: 'state_set "$state" status cleaned',
    grade: 'same',
    between: [],
    before: 'then: [ -f "$state" ] && [ "$(state_get "$state" run_id)" = "$run_id" ]',
    scene: 'cleanup',
  },
  'state up_on_exit#1': owned('state_set_owned "$UP_STATE" "$UP_TOKEN" status "$expect"', '|| [ -z "$UP_STATE" ]', 'trap-release-unknown'),
  'state up_on_exit#2': owned(
    'state_set_owned "$UP_STATE" "$UP_TOKEN" status "$st"',
    'then: [ "$st" != "$expect" ] && [ "$RUN_LOCK_RESULT" != kept ] && [ -n "$UP_STATE" ]',
    'trap-release-unknown',
  ),
  'state up_on_exit#3': owned('state_set_owned "$UP_STATE" "$UP_TOKEN" status "$st"', '|| [ -z "$UP_STATE" ]', 'trap-not-the-server'),
  'state up_on_exit#4': owned('state_set_owned "$UP_STATE" "$UP_TOKEN" status failed', '|| [ ! -f "$UP_STATE" ]', 'trap-before-go'),
  'state up_on_exit#5': owned('state_set_owned "$UP_STATE" "$UP_TOKEN" status "$st"', '|| [ ! -f "$UP_STATE" ]', 'trap-before-go'),
  'state cmd_up#1': fresh('state_set "$UP_STATE" run_id "$run_id"', 'rm -f "$UP_STATE"'),
  'state cmd_up#2': fresh('state_set "$UP_STATE" up_pid "$$"', 'state_set "$UP_STATE" run_id "$run_id"'),
  'state cmd_up#3': fresh('state_set "$UP_STATE" port "$PORT"', 'state_set "$UP_STATE" up_pid "$$"'),
  'state cmd_up#4': fresh('state_set "$UP_STATE" run_dir "$RUN_DIR"', 'state_set "$UP_STATE" port "$PORT"'),
  'state cmd_up#5': fresh('state_set "$UP_STATE" sock_dir "$sock_dir"', 'state_set "$UP_STATE" run_dir "$RUN_DIR"'),
  'state cmd_up#6': fresh('state_set "$UP_STATE" isolation "$isolation"', 'UP_SOCK_DIR=$sock_dir'),
  'state cmd_up#7': fresh('state_set "$UP_STATE" status starting', 'state_set "$UP_STATE" isolation "$isolation"'),
  'state cmd_up#8': fresh('state_set "$UP_STATE" created "$sock_dir"', 'printf \'%s\\n\' "$RUN_DIR" >"$sock_dir/run-dir" || exit 1'),
  'state cmd_up#9': fresh('state_set "$UP_STATE" tmux_pid "$tmux_pid"', '[ -n "$tmux_pid" ] || exit 1'),
  'state cmd_up#10': fresh('state_set "$UP_STATE" server_pid "$UP_SERVER_PID"', 'if [ -z "$UP_SERVER_LSTART" ] … fi'),
  'state cmd_up#11': fresh('state_set "$UP_STATE" lock_token "$UP_LOCK_TOKEN"', '|| ! state_set "$UP_STATE" server_pid "$UP_SERVER_PID"'),
  'state cmd_up#12': fresh('state_set "$UP_STATE" server_lstart "$UP_SERVER_LSTART"', '|| ! state_set "$UP_STATE" lock_token "$UP_LOCK_TOKEN"'),
  'state cmd_up#13': fresh('state_set "$UP_STATE" mark_path "$UP_MARK_PATH"', '&& [ -n "$UP_MARK_PATH" ]'),
  'state cmd_up#14': owned('state_set_owned "$UP_STATE" "$run_id" db_path "$db"', 'case "$db" … esac', 'up'),
  'state cmd_up#15': owned(
    'state_set_owned "$UP_STATE" "$run_id" up_pid ""',
    'while [ "$WAIT_LISTEN" -gt 0 ] && ! find_listen_pids_by_port "$PORT" | grep -qx "$UP_SERVER_PID" … done',
    'up',
  ),
  'state cmd_up#16': owned(
    'state_set_owned "$UP_STATE" "$run_id" status up',
    'state_set_owned "$UP_STATE" "$run_id" up_pid "" || fail_up "state-owned-by-another-run"',
    'up',
  ),
  'state cmd_down#1': owned('state_set_owned "$state" "$run_id" status "$expect"', 'if down_stop "$copy" … fi', 'down'),
  'state cmd_down#2': owned(
    'state_set_owned "$state" "$run_id" shared_changed no',
    'then: check_shared_record "$RUN_DIR/$SHARED_RECORD_NAME"',
    'down',
  ),
  'state cmd_down#3': owned(
    'state_set_owned "$state" "$run_id" shared_changed yes',
    'else: [ "$SHARED_RECORD_OTHER" -eq 1 ]',
    'down-release-unknown',
  ),
  'state cmd_down#4': owned(
    'state_set_owned "$state" "$run_id" opencode_v1_real_changed "$OBSERVED_CHANGED"',
    '|| [ "$SHARED_RECORD_OTHER" -eq 1 ]',
    'down',
  ),
  'state cmd_down#5': owned(
    'state_set_owned "$state" "$run_id" status "$DOWN_STATUS"',
    'then: [ "$DOWN_STATUS" != "$expect" ] && [ "$RUN_LOCK_RESULT" != kept ]',
    'down-release-unknown',
  ),

  // ---------------------------------------------------------------- a success being fixed (2)
  'success down_release#1': {
    // What the release answered (released / missing); whether the server is gone was down_stop's to see, earlier.
    text: 'DOWN_STATUS=stopped',
    grade: 'weak',
    between: [],
    before: 'case "$RUN_LOCK_RESULT" in released | missing)',
    scene: 'down',
  },
  'success cmd_up#1': {
    text: 'UP_DONE=1',
    grade: 'same',
    between: [],
    before: 'if up_server_ended || [ "$(server_lstart_of "$UP_SERVER_PID")" != "$UP_SERVER_LSTART" ] … fi',
    scene: 'up',
  },
};

/**
 * Acts with no grade: held by their letters and their number only (the tmux servers and the trees removed; the calls
 * of the lock section's own senders, whose bodies are in verify-run.sh).
 */
export const UNGRADED: readonly string[] = [
  'cmd_up: rm -rf "$UP_GO" "$UP_ACK" 2>/dev/null',
  'cmd_up: rm -rf "$UP_GO" "$UP_ACK" 2>/dev/null',
  'remove_socket_dir: rm -rf "$dir"',
  'remove_socket_dir: tmux -S "$sock" kill-server 2>/dev/null',
  'remove_socket_dir_tmux_only: tmux -S "$sock" kill-server 2>/dev/null',
  'up_handoff_fail: lock_drain_group "$UP_SERVER_PID" 1',
  'up_on_exit: lock_stop_gate "$RUN_LOCK_G" "$UP_SERVER_PID"',
  'up_on_exit: rm -rf "$UP_GO" "$UP_ACK" 2>/dev/null',
];

/** The child `up` forks: one command, whose shell code the scan reads too. */
const FORK = [
  'env -i HOME="$HOME" PATH="$PATH" USER="${USER:-}" LOGNAME="${LOGNAME:-}" SHELL="${SHELL:-/bin/sh}"',
  'CODEX_HOME="$CH" LANG="${LANG:-en_US.UTF-8}" TERM="${TERM:-xterm-256color}"',
  'TMUX="$sock,$tmux_pid,0"',
  'NODE_ENV=production CM_PORT="$PORT" CM_BIND=127.0.0.1 CM_UAT_ISOLATION=1',
  '${own_home_env[@]+"${own_home_env[@]}"}',
  'CM_DB_PATH="$RUN_DIR/uat.db" CM_ROOT_DIR="$RUN_DIR/root"',
  'CM_OPENCODE_V2_DIR="$RUN_DIR/opencode-v2" CM_AGENT_HOOKS_DIR="$RUN_DIR/hooks"',
  'CM_AGENT_ROLE_ARTIFACTS_DIR="$RUN_DIR/agent-roles"',
  'CM_OPENCODE_SESSION_FILE="$RUN_DIR/opencode-sessions.json"',
  'CM_OPENCODE_PORT_FILE="$RUN_DIR/opencode-ports.json"',
  '${test_seams[@]+"${test_seams[@]}"}',
  '${mark_env[@]+"${mark_env[@]}"}',
  'nohup /bin/bash -c \'. "$1" || exit 75; lock_child_wait "$2" "$3" "$4" "$5" || exit 75; unset CM_VERIFY_TEST_HANDOFF CM_VERIFY_TEST_HANDOFF_DIR CM_VERIFY_TEST_OBS_FAULT CM_VERIFY_TEST_OBS_FAULT_FILE; shift 6; exec "$@"\'',
  'cm-uat-child "$REPO_ROOT/scripts/lib/machine-lock.sh" "$UP_GO" "$UP_ACK" "$deadline" "$$" -- node "$SERVER_ENTRY" >"$RUN_DIR/server.log" 2>&1 </dev/null',
].join(' ');

/** Commands the scan cannot see through: a word that is not written out, or code in another language or in a string. */
export const OPAQUE: readonly string[] = [
  '(top): . "$REPO_ROOT/scripts/lib/port-pids.sh"',
  '(top): . "$REPO_ROOT/scripts/uat/run-lock.sh"',
  `cmd_up: ${FORK}`,
  'cmd_up: . "$1"',
  'cmd_up: exec "$@"',
  "cmd_up: trap 'exit 130' INT",
  "cmd_up: trap 'exit 143' TERM",
  'cmd_up: trap - EXIT INT TERM',
  'cmd_up: trap up_on_exit EXIT',
  "decide_codex_home: python3 -c 'import os,sys; print(os.path.abspath(sys.argv[1]))' \"${CODEX_HOME:-$HOME/.codex}\"",
  "decide_codex_home: python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' \"$CH\"",
  "group_members: awk -v g=\"$1\" '$2 == g && $1 != g { print $1 }'",
  'up_exit_mark: perl -MTime::HiRes=time,stat -e \'my @s = stat($ARGV[0]); printf "t=%.3f ack=%s", time, (@s ? sprintf("%.3f", $s[9]) : "-")\' "${UP_ACK:-/nonexistent}" 2>/dev/null',
];

/** Every other write, move or removal of a file: a write of the state that goes round state_set would be here. */
export const FILES: readonly string[] = [
  'cmd_up: env [>"$RUN_DIR/server.log"]',
  'cmd_up: printf [>"$sock_dir/run-dir"]',
  'cmd_up: rm -f "$UP_STATE"',
  'state_set: mv -f "$tmp" "$file"',
  'state_set: { … } [>"$tmp"]',
  'up_exit_mark: printf [>>"$CM_VERIFY_TEST_HANDOFF_DIR/up-exits"]',
  'write_shared_record: mv -f "$tmp" "$1"',
  'write_shared_record: rm -f "$1/${tmp##*/}" 2>/dev/null',
  'write_shared_record: rm -f "$tmp"',
  'write_shared_record: rm -f "$tmp"',
  'write_shared_record: { … } [>"$tmp"]',
];

/** The commands run-server.sh calls that are neither the shell's own nor its own functions. */
export const OUTSIDE: readonly string[] = [
  // programs
  'awk',
  'basename',
  'bash',
  'cat',
  'cut',
  'date',
  'dirname',
  'grep',
  'head',
  'id',
  'mkdir',
  'mv',
  'node',
  'perl',
  'ps',
  'python3',
  'rm',
  'sed',
  'shasum',
  'sleep',
  'tail',
  'tmux',
  'tr',
  // functions of run-lock.sh
  'run_lock_abort_settle',
  'run_lock_acquire',
  'run_lock_begin',
  'run_lock_child_ended',
  'run_lock_dir',
  'run_lock_end',
  'run_lock_field',
  'run_lock_reap_if_ended',
  'run_lock_release',
  'run_lock_release_as_head',
  'run_lock_require_same_base',
  'run_lock_set_pid',
  // functions of the lock section (verify-run.sh)
  'lock_child_wait',
  'lock_drain_group',
  'lock_obs_kill0',
  'lock_obs_owner',
  'lock_obs_pgid',
  'lock_stop_gate',
  'lock_test_fault',
  'lock_test_pause',
  // functions of port-pids.sh
  'describe_pid',
  'find_listen_pids_by_port',
];

/** The expected row of the act <point>. */
export function valueAtUseOracle(row: Record<string, unknown>): OraclePoint & { seen: { grade: OracleGrade; between: string[] } | string } {
  const point = POINTS[row.point as string];
  if (!point) throw new Error(`unknown act: ${String(row.point)}`);
  return { ...point, seen: point.scene.startsWith('static: ') ? point.scene : { grade: point.grade, between: point.between } };
}
