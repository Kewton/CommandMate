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
 * `look` is the statement that looks, whole — its refusal too, for a look that does not stop is none; the letters of
 * a `log` in it are `…`. `between` is what ran between the look and the act beyond the shell's own tests and assignments. `before` is the
 * statement just before the act in the control flow (`then: …` / `else: …` / `case … in …)` when the act is the first
 * of its branch): one line put between them changes it. Both are the script's own letters with blanks made one.
 *
 * `scene` names the run that reaches the act (the test's scenes). A row that no scene reaches would say
 * `static: <reason>` there; STATIC_ROWS holds how many there are.
 *
 * OLD_FORM: an act that reads otherwise on the older form of the state (no server_lstart, no lock_token). It is not
 * one of the 44, but it is one for stage 2.
 *
 * No line numbers: an act is its kind, its function and which of the function's acts of that kind it is.
 */

export type OracleGrade = 'same' | 'weak' | 'argument' | 'none';

export interface OraclePoint {
  text: string;
  grade: OracleGrade;
  look: string;
  between: string[];
  before: string;
  scene: string;
}

/** Acts that no scene reaches (`scene` says `static: <reason>`). */
export const STATIC_ROWS = 0;

/** How many acts there are, by kind. */
export const COUNTS: Record<string, number> = { signal: 10, mark: 3, state: 29, success: 2 };

const START = '"$(server_lstart_of "$UP_SERVER_PID")" != "$UP_SERVER_LSTART"';
const ITS_OWN_GROUP = '"$(lock_obs_pgid handoff-group "$UP_SERVER_PID")" = "$UP_SERVER_PID"';

/** The look of state_set_owned, next to its write. */
const OWNED_LOOK = 'if [ -z "$2" ] || [ ! -f "$1" ] || [ "$(state_get "$1" run_id)" != "$2" ]; then log …; return 1; fi';

/** The two looks of up_handoff_fail before it signals a group. */
const LEADS_ITS_GROUP =
  '[ "$(lock_obs_kill0 pid "$UP_SERVER_PID")" = alive ] && [ "$(lock_obs_pgid handoff-group "$UP_SERVER_PID")" = "$UP_SERVER_PID" ]';

/** A write by state_set_owned looks at the run_id inside state_set_owned, next to the write (the row state_set_owned#1). */
function owned(text: string, before: string, scene: string): OraclePoint {
  return { text, grade: 'same', look: OWNED_LOOK, between: [], before, scene };
}

/** `up`'s first writes: it has just removed the state and makes it again; nothing is looked at (#4906 is the window). */
function fresh(text: string, before: string, scene = 'up'): OraclePoint {
  return { text, grade: 'none', look: '', between: [], before, scene };
}

const KILL_CHILD = 'kill -s KILL "$UP_SERVER_PID" 2>/dev/null';
const KILL_GROUP = 'kill -s KILL -- "-$UP_SERVER_PID" 2>/dev/null';

export const POINTS: Record<string, OraclePoint> = {
  // ---------------------------------------------------------------- signals (10)
  'signal signal_member#1': {
    text: 'kill -s "$2" "$3" 2>/dev/null',
    grade: 'weak',
    look: 'member_in_group "$1" "$3" || return 1',
    between: [],
    before: 'member_in_group "$1" "$3" || return 1',
    scene: 'down',
  },
  'signal stop_recorded#1': {
    // With no start time in the copy (the older form of the state) this look is skipped: OLD_FORM.
    text: 'kill "$pid" 2>/dev/null',
    grade: 'same',
    look: 'if [ -n "$lstart" ] && [ "$(server_lstart_of "$pid")" != "$lstart" ]; then LEADER_STATE="alive-unverified"; log …; return 1; fi',
    between: [],
    before: 'if [ -n "$lstart" ] && [ "$(server_lstart_of "$pid")" != "$lstart" ] … fi',
    scene: 'down',
  },
  'signal up_on_exit#1': {
    text: KILL_CHILD,
    grade: 'same',
    look: `if [ -n "$UP_SERVER_PID" ] && [ "$UP_CHILD_REAPED" != 1 ] && { [ -z "$UP_SERVER_LSTART" ] || [ ${START} ]; }; then log …; UP_CHILD_REAPED=1; fi`,
    between: [],
    before: 'else: [ -n "$RUN_LOCK_G" ]',
    scene: 'trap-before-go',
  },
  'signal up_handoff_fail#1': {
    text: KILL_CHILD,
    grade: 'none',
    look: '',
    between: [],
    before: 'case "$(run_lock_abort_settle "$UP_SERVER_PID" "$UP_ACK")" in stuck)',
    scene: 'handoff-stuck',
  },
  'signal up_handoff_fail#2': {
    text: KILL_CHILD,
    grade: 'none',
    look: '',
    between: [],
    before: 'case "$stage" in arg | token | group | tmp | mv)',
    scene: 'handoff-token',
  },
  'signal up_handoff_fail#3': {
    text: KILL_GROUP,
    grade: 'weak',
    look: `if ${LEADS_ITS_GROUP}; then`,
    between: [],
    before: `then: ${LEADS_ITS_GROUP}`,
    scene: 'handoff-verify',
  },
  'signal up_handoff_fail#4': {
    text: KILL_CHILD,
    grade: 'none',
    look: '',
    between: [],
    before: `else: ${LEADS_ITS_GROUP}`,
    scene: 'handoff-verify-no-group',
  },
  'signal cmd_up#1': {
    text: KILL_CHILD,
    grade: 'none',
    look: '',
    between: [],
    before:
      'then: ! state_set "$UP_STATE" server_pid "$UP_SERVER_PID" || ! state_set "$UP_STATE" lock_token "$UP_LOCK_TOKEN" || ! state_set "$UP_STATE" server_lstart "$UP_SERVER_LSTART"',
    scene: 'up-state-unwritable',
  },
  'signal cmd_up#2': {
    text: KILL_GROUP,
    grade: 'weak',
    look: `if [ ${ITS_OWN_GROUP} ]; then`,
    between: ['up_exit_mark E5-kill'],
    before: 'up_exit_mark E5-kill',
    scene: 'up-limit-group',
  },
  'signal cmd_up#3': {
    text: KILL_CHILD,
    grade: 'none',
    look: '',
    between: [],
    before: 'up_exit_mark E6-kill',
    scene: 'up-limit-pid',
  },

  // ---------------------------------------------------------------- the launch mark's entry (3)
  'mark mark_prepare#1': {
    // Nobody to look at yet: it only names the record.
    text: 'node "$SERVER_MARK_CLI" prepare 2>/dev/null',
    grade: 'none',
    look: '',
    between: [],
    before: 'if [ ! -f "$SERVER_MARK_CLI" ] … fi',
    scene: 'up',
  },
  'mark mark_write#1': {
    text: 'node "$SERVER_MARK_CLI" write --path "$UP_MARK_PATH" --pid "$UP_SERVER_PID" --lstart "$UP_SERVER_LSTART" --cwd "$1" --repo-root "$REPO_ROOT" --run-id "$UP_TOKEN" 2>/dev/null',
    grade: 'argument',
    look: '',
    between: [],
    before: '[ -n "$UP_MARK_PATH" ] || return 0',
    scene: 'up',
  },
  'mark mark_remove_recorded#1': {
    text: 'node "$SERVER_MARK_CLI" remove --path "$path" --pgid "$(text_get "$copy" server_pid)" --lstart "$(text_get "$copy" server_lstart)" --run-id "$(text_get "$copy" run_id)" 2>/dev/null',
    grade: 'argument',
    look: '',
    between: [],
    before: '[ -n "$path" ] && [ -e "$path" ] && [ -f "$SERVER_MARK_CLI" ] || return 0',
    scene: 'down',
  },

  // ---------------------------------------------------------------- writes of the state (29)
  'state state_set_owned#1': {
    text: 'state_set "$1" "$3" "$4"',
    grade: 'same',
    look: OWNED_LOOK,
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
    look: 'if [ -f "$state" ] && [ "$(state_get "$state" run_id)" = "$run_id" ]; then',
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
    'while [ "$WAIT_LISTEN" -gt 0 ] && ! find_listen_pids_by_port "$PORT" "$UP_SERVER_PID" | grep -qx "$UP_SERVER_PID" … done',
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
    look: 'case "$RUN_LOCK_RESULT" in released | missing)',
    between: [],
    before: 'case "$RUN_LOCK_RESULT" in released | missing)',
    scene: 'down',
  },
  'success cmd_up#1': {
    text: 'UP_DONE=1',
    grade: 'same',
    look: `if up_server_ended || [ ${START} ]; then log …; up_exit_mark E11; exit 1; fi`,
    between: [],
    before: 'if up_server_ended || [ "$(server_lstart_of "$UP_SERVER_PID")" != "$UP_SERVER_LSTART" ] … fi',
    scene: 'up',
  },
};

/** What the act reads on the older form of the state, and the scene that runs it. */
export const OLD_FORM: Record<string, { grade: OracleGrade; between: string[]; scene: string }> = {
  'signal stop_recorded#1': { grade: 'none', between: [], scene: 'down-old-form' },
};

/**
 * Acts with no grade: held by their letters and their number only (the tmux servers and the trees removed; the calls
 * of the lock section's own senders, whose bodies are in verify-run.sh; and the two flags that say whether things may
 * be removed — successes in a way: candidates for stage 2 to look at).
 */
export const UNGRADED: readonly string[] = [
  'cmd_up: rm -rf "$UP_GO" "$UP_ACK" 2>/dev/null',
  'cmd_up: rm -rf "$UP_GO" "$UP_ACK" 2>/dev/null',
  'down_stop: DOWN_SERVER_STOPPED=1',
  'owners_judge: OJ_GONE=1',
  'remove_socket_dir: rm -rf "$dir"',
  'remove_socket_dir: tmux -S "$sock" kill-server >/dev/null 2>&1 </dev/null &',
  'remove_socket_dir_tmux_only: tmux -S "$sock" kill-server >/dev/null 2>&1 </dev/null &',
  'up_handoff_fail: lock_drain_group "$UP_SERVER_PID" 1',
  'up_on_exit: lock_stop_gate "$RUN_LOCK_G" "$UP_SERVER_PID"',
  'up_on_exit: rm -rf "$UP_GO" "$UP_ACK" 2>/dev/null',
];

/** The child `up` forks: its shell code (the scan reads it too) and what it is given. Its environment is not held. */
const FORK = [
  '/bin/bash -c \'. "$1" || exit 75; lock_child_wait "$2" "$3" "$4" "$5" || exit 75; unset CM_VERIFY_TEST_HANDOFF CM_VERIFY_TEST_HANDOFF_DIR CM_VERIFY_TEST_OBS_FAULT CM_VERIFY_TEST_OBS_FAULT_FILE; shift 6; exec "$@"\'',
  'cm-uat-child "$REPO_ROOT/scripts/lib/machine-lock.sh" "$UP_GO" "$UP_ACK" "$deadline" "$$" -- node "$SERVER_ENTRY"',
].join(' ');

/**
 * Every statement that gives a value to what a look compares, or to what an act is done to, in the script's order. A
 * line here that reads the thing itself again (`server_lstart_of`, `state_get`) makes its look hold always; where the
 * one there is stands is held too (`after`). Of a declaration, only the names that count.
 */
export const GIVEN: readonly string[] = [
  '(top): DOWN_STATE_FILE=""',
  'stop_recorded: local copy=$1 pid lstart',
  'stop_recorded: pid=$(text_get "$copy" server_pid)',
  'stop_recorded: lstart=$(text_get "$copy" server_lstart)',
  'down_classify: local copy=$1 run_id',
  'down_classify: run_id=$(text_get "$copy" run_id)',
  'down_stop: local copy=$1',
  'down_release: local copy=$1 run_id',
  'down_release: run_id=$(text_get "$copy" run_id)',
  'down_procedure: local copy=""',
  'down_procedure: copy=$(cat "$1" 2>/dev/null)',
  'down_procedure: DOWN_STATE_FILE=$1',
  'owners_judge: local pid',
  'owners_judge: pid=${entry#*:}',
  'cleanup_leftovers: local state copy run_id',
  'cleanup_leftovers: state=""',
  'cleanup_leftovers: copy=""',
  'cleanup_leftovers: state="$run_dir/$STATE_NAME"',
  'cleanup_leftovers: copy=$(cat "$state" 2>/dev/null)',
  'cleanup_leftovers: run_id=$(text_get "$copy" run_id)',
  'mark_remove_recorded: local copy=$1',
  '(top): UP_TOKEN=""',
  '(top): UP_STATE=""',
  '(top): UP_SERVER_PID=""',
  '(top): UP_CHILD_REAPED=0',
  '(top): UP_SERVER_LSTART=""',
  'up_on_exit: local copy',
  'up_on_exit: DOWN_STATE_FILE=$UP_STATE',
  'up_on_exit: copy=$(up_memory_copy)',
  'up_on_exit: UP_CHILD_REAPED=1',
  'up_on_exit: UP_CHILD_REAPED=1',
  'up_handoff_fail: UP_CHILD_REAPED=1',
  'up_handoff_fail: UP_CHILD_REAPED=1',
  'up_handoff_fail: UP_CHILD_REAPED=1',
  'up_handoff_fail: UP_CHILD_REAPED=1',
  'up_server_ended: UP_CHILD_REAPED=1',
  'up_refuse_live_run_dir: local state="$RUN_DIR/$STATE_NAME" copy',
  'up_refuse_live_run_dir: copy=$(cat "$state" 2>/dev/null)',
  'cmd_up: local run_id',
  'cmd_up: run_id="$(date -u +%y%m%d%H%M%S)-$(printf \'%04x\' $RANDOM)"',
  'cmd_up: UP_TOKEN="$run_id"',
  'cmd_up: UP_CHILD_REAPED=0',
  'cmd_up: UP_SERVER_PID=""',
  'cmd_up: UP_STATE="$RUN_DIR/$STATE_NAME"',
  'cmd_up: UP_SERVER_PID=$!',
  'cmd_up: UP_SERVER_LSTART=$(server_lstart_of "$UP_SERVER_PID") (after UP_LOCK_TOKEN="$run_id-g$UP_SERVER_PID")',
  'cmd_up: UP_CHILD_REAPED=1',
  'cmd_up: UP_CHILD_REAPED=1',
  'cmd_up: UP_CHILD_REAPED=1',
  'cmd_down: local state copy run_id',
  'cmd_down: state="$RUN_DIR/$STATE_NAME"',
  'cmd_down: copy=$(cat "$state" 2>/dev/null)',
  'cmd_down: run_id=$(text_get "$copy" run_id)',
  'cmd_down: DOWN_STATE_FILE=$state',
];

const LOCK_TAKEN =
  'if ! run_lock_acquire uat $$ "$run_id" "$RUN_DIR"; then if [ -n "$RUN_LOCK_HOLDER_RUN_DIR" ]; then log …; else log …; fi; exit 1; fi';
const CLEANUP_LOCK_TAKEN = 'if ! run_lock_acquire cleanup $$ "$token"; then log …; exit 1; fi';
const FORK_RECORDED = [
  'if ! state_set "$UP_STATE" server_pid "$UP_SERVER_PID" || ! state_set "$UP_STATE" lock_token "$UP_LOCK_TOKEN" || ! state_set "$UP_STATE" server_lstart "$UP_SERVER_LSTART"; then',
  'kill -s KILL "$UP_SERVER_PID" 2>/dev/null; wait "$UP_SERVER_PID" 2>/dev/null; UP_CHILD_REAPED=1; fail_up "state-write-failed"; fi',
].join(' ');

/**
 * Every call of a function that acts or calls one that does (and of run-lock.sh's four that take, hand over or give
 * back the lock), in the script's order: `<function>: <call> <= <the nearest test that decides whether it is reached>`.
 */
export const CALLS: readonly string[] = [
  'drain_members: signal_member "$g" TERM "$p" <= if [ -n "$alive" ]; then',
  'drain_members: signal_member "$g" KILL "$p" <= if [ -n "$alive" ]; then',
  'down_stop: stop_recorded "$copy" "$form" <= case "$class" in t0-up-alive) log … $(run_lock_field "$(run_lock_dir)" pid); DOWN_STATUS=stop-refused-lock; return 1 ;; old) form=old ;; esac',
  'down_stop: drain_members "$server_pid" $members <= if [ "$form" = new ] && [ "$LEADER_STUCK" -ne 1 ] && [ -n "$server_pid" ]; then',
  'down_release: run_lock_release_as_head $tokens <= ',
  'down_procedure: down_stop "$copy" "${2:-}" <= ',
  'down_procedure: down_release "$copy" <= down_stop "$copy" "${2:-}" || return 1',
  'cleanup_leftovers: owners_judge "$copy" <= if [ "$(basename "$(text_get "$copy" sock_dir)")" != "$(basename "$dir")" ]; else',
  'cleanup_leftovers: remove_socket_dir "$dir" <= if [ -n "$why" ]; then sock="$dir/tmux.sock"; log …; continue; fi',
  'up_on_exit: down_stop "$copy" t1 <= if [ "$UP_PHASE" = after-go ]; then',
  'up_on_exit: mark_remove_recorded "$copy" <= [ "$LEADER_STUCK" -eq 1 ] ||',
  'up_on_exit: down_release "$copy" <= if down_stop "$copy" t1; then',
  'up_on_exit: run_lock_release "$UP_TOKEN" <= if [ "$UP_PHASE" = after-go ]; else',
  'up_on_exit: remove_socket_dir_tmux_only "$sock_dir" <= if [ "$st" = failed-server-left ]; then',
  'up_on_exit: remove_socket_dir "$sock_dir" <= if [ "$st" = failed-server-left ]; else',
  'up_refuse_live_run_dir: owners_judge "$copy" <= if ! copy=$(cat "$state" 2>/dev/null); else',
  'cmd_up: run_lock_acquire uat $$ "$run_id" "$RUN_DIR" <= mkdir -p "$RUN_DIR" || exit 1',
  `cmd_up: up_on_exit <= ${LOCK_TAKEN}`,
  `cmd_up: cleanup_leftovers <= ${LOCK_TAKEN}`,
  `cmd_up: up_refuse_live_run_dir <= ${LOCK_TAKEN}`,
  'cmd_up: mark_prepare <= [ -n "$tmux_pid" ] || exit 1',
  `cmd_up: run_lock_set_pid "$run_id" "$UP_SERVER_PID" "$UP_SERVER_PID" "$UP_GO" <= ${FORK_RECORDED}`,
  'cmd_up: up_handoff_fail "$RUN_LOCK_STAGE" <= run_lock_set_pid "$run_id" "$UP_SERVER_PID" "$UP_SERVER_PID" "$UP_GO" ||',
  'cmd_up: mark_write "$caller_cwd" <= state_set_owned "$UP_STATE" "$run_id" db_path "$db" || fail_up "state-owned-by-another-run"',
  'cmd_down: down_stop "$copy" <= if ! copy=$(cat "$state" 2>/dev/null); then log …; exit 1; fi',
  'cmd_down: mark_remove_recorded "$copy" <= [ "$LEADER_STUCK" -eq 1 ] ||',
  'cmd_down: down_release "$copy" <= if [ "$go" -eq 1 ]; then',
  'cmd_down: remove_socket_dir "$sock_dir" <= if [ "$DOWN_STATUS" = stopped ] || [ "$DOWN_SERVER_STOPPED" -eq 1 ]; then',
  'cmd_down: remove_socket_dir_tmux_only "$sock_dir" <= if [ "$DOWN_STATUS" = stopped ] || [ "$DOWN_SERVER_STOPPED" -eq 1 ]; else',
  'cmd_cleanup: run_lock_acquire cleanup $$ "$token" <= if ! run_lock_require_same_base; then log …; exit 2; fi',
  `cmd_cleanup: cleanup_leftovers <= ${CLEANUP_LOCK_TAKEN}`,
  `cmd_cleanup: run_lock_release "$token" <= ${CLEANUP_LOCK_TAKEN}`,
  'main: cmd_up <= case "$subcommand" in up)',
  'main: cmd_down <= case "$subcommand" in down)',
  'main: cmd_cleanup <= case "$subcommand" in cleanup)',
  '(top): main "$@" <= if [ "${BASH_SOURCE[0]}" = "$0" ]; then',
];

/** Every other statement that names a flag that says whether things may be removed: put back to 0, or asked. */
export const FLAGS: readonly string[] = [
  '(top): DOWN_SERVER_STOPPED=0',
  'down_stop: DOWN_SERVER_STOPPED=0',
  'down_release: DOWN_SERVER_STOPPED=0',
  '(top): OJ_GONE=0',
  'owners_judge: OJ_GONE=0',
  'cleanup_leftovers: [ "$OJ_GONE" -eq 1 ] || why=$OJ_WHY',
  'up_refuse_live_run_dir: [ "$OJ_GONE" -eq 1 ] && return 0',
  'cmd_down: [ "$DOWN_STATUS" = stopped ] || [ "$DOWN_SERVER_STOPPED" -eq 1 ]',
];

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
  'cmd_up: tmux [>"$sock_dir/tmux.err"]',
  'cmd_up: tmux [>"$sock_dir/tmux.pid"]',
  'cmd_up: rm -f "$UP_STATE"',
  'tmux_record: echo [>>"${1%/tmux.sock}/tmux.unfinished"]',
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

/**
 * The whole of run-server.sh, cut in its order into its functions and what is between them (`after <function>`), each
 * with the first 16 letters of the sha256 of its letters, comments and blanks too. So anything the lists above do not
 * look for is red as well. Nothing writes these: a print is changed by hand, from what the red test says, after the
 * grades were read again, with a `table-change:` in the commit. Of a change that comes with new prints they say
 * nothing: whether the lists above got weaker is then to be looked at. Only this one file is held.
 */
export const PIECES: readonly (readonly [string, string])[] = [
  ['after the start', 'b0800f469c0d06f8'],
  ['log', '1ddfb6ad9480a987'],
  ['after log', '98a49357bdb80693'],
  ['tmux_await', 'fc71be9f80359a15'],
  ['after tmux_await', '5bf33a4537e6da9a'],
  ['tmux_settle', '2ff1e2129f4e2a69'],
  ['after tmux_settle', '7c1879667eeb359b'],
  ['tmux_record', 'f3fb772be8ed6de0'],
  ['after tmux_record', 'a0df5d5431bccb9c'],
  ['tmux_record_marked', '4ce83a7d0cb564dd'],
  ['after tmux_record_marked', '0887f18255ef2d1b'],
  ['tmux_client_left', '428e1bab6224276e'],
  ['after tmux_client_left', 'e5bb4d83a1e64381'],
  ['tmux_unfinished', '3d980d5c467f2f5d'],
  ['after tmux_unfinished', 'ce22b5de02fa8df4'],
  ['state_get', '73a6cbc1d3a19de4'],
  ['after state_get', '533c6d0a844f05cf'],
  ['state_set', 'c24ab3a942be22ba'],
  ['after state_set', '35ded2b9c15193a1'],
  ['state_set_owned', '3772c505a1990d26'],
  ['after state_set_owned', 'a26821889457f229'],
  ['server_lstart_of', '675a92e515d86aae'],
  ['after server_lstart_of', 'a01da2482d2d475c'],
  ['env_value_of', '31ca109b2cb46ce4'],
  ['after env_value_of', 'a822cf738e3d0283'],
  ['group_members', 'b14768e9ab015f54'],
  ['after group_members', 'db89083a8865e274'],
  ['member_in_group', '96b1072cc2058e03'],
  ['after member_in_group', '5fcc22f58d215c95'],
  ['signal_member', '986e1ec3907e8724'],
  ['after signal_member', 'efede28fae05aa42'],
  ['drain_members', 'f1589b6537cf7144'],
  ['after drain_members', 'c1cf7a061a048508'],
  ['stop_recorded', '7139c0821c3d9fd0'],
  ['after stop_recorded', '90d8f158e1719ae2'],
  ['down_classify', '15a14f8597f6ad3e'],
  ['after down_classify', '4cdf7ff0c2524559'],
  ['down_stop', '17434460a283caea'],
  ['after down_stop', '01ba4719c80b6fe9'],
  ['down_release', '8a8e22483777feab'],
  ['after down_release', '3256c52c6bbef4b9'],
  ['down_procedure', '483363a5876868b0'],
  ['after down_procedure', '42ee571935fa488b'],
  ['remove_socket_dir', '37c01333aeb716a5'],
  ['after remove_socket_dir', '68027e2c130e3c0e'],
  ['text_get', 'afa38aade2ec910a'],
  ['after text_get', 'a332ba9b50874f46'],
  ['owners_judge', 'eb35a4bd22b6cb8f'],
  ['after owners_judge', '82895a38262a83bb'],
  ['cleanup_leftovers', '44542edd830b5996'],
  ['after cleanup_leftovers', 'f25732c6a98b7933'],
  ['parse_args', 'cd57f974da4d5fdc'],
  ['after parse_args', '01ba4719c80b6fe9'],
  ['require_run_dir', 'b0020a4e0cdd0016'],
  ['after require_run_dir', 'a762bed033979180'],
  ['sha_of', '805f885414c021e1'],
  ['after sha_of', '7bde3c16f58159ad'],
  ['decide_codex_home', '19c4caa321f54195'],
  ['after decide_codex_home', '6d56f1772e3ae829'],
  ['write_shared_record', '181304a04356fbe8'],
  ['after write_shared_record', '7a4994f7f7b64d58'],
  ['check_shared_record', '3473cfc9afe66276'],
  ['after check_shared_record', 'b43c135ecf5a565a'],
  ['mark_prepare', 'a73776928abfc1e8'],
  ['after mark_prepare', '66179b25f8b63960'],
  ['mark_write', '51520a66d0cd3ab5'],
  ['after mark_write', '64426d0c6e89e7e4'],
  ['mark_remove_recorded', '1d7720d46bff0903'],
  ['after mark_remove_recorded', '17954dee42ab70ce'],
  ['up_memory_copy', '6f2074324a9f5a29'],
  ['after up_memory_copy', '8b9d79e1308750d0'],
  ['up_on_exit', '1f090c87067ec3f9'],
  ['after up_on_exit', '01ba4719c80b6fe9'],
  ['remove_socket_dir_tmux_only', '9787829ee1c8a69f'],
  ['after remove_socket_dir_tmux_only', '04520b250485f57d'],
  ['up_exit_mark', 'f53e07c57d9743a5'],
  ['after up_exit_mark', '01ba4719c80b6fe9'],
  ['fail_up', '4271a32bbe140cea'],
  ['after fail_up', '956109af8249b567'],
  ['up_handoff_fail', '7399a57278a9b233'],
  ['after up_handoff_fail', '8fe73f727e0acb1f'],
  ['up_server_ended', '8ab35e23557f91ff'],
  ['after up_server_ended', '461dc315da286d73'],
  ['up_refuse_live_run_dir', 'af72a703f6e9977c'],
  ['after up_refuse_live_run_dir', '01ba4719c80b6fe9'],
  ['cmd_up', '184b98499a5e5ee4'],
  ['after cmd_up', '535ed392df004741'],
  ['cmd_down', 'efe8d6e497b1b62c'],
  ['after cmd_down', '0300f2856b9b0b17'],
  ['cmd_cleanup', '5d9d6642883bc1b4'],
  ['after cmd_cleanup', '26e68332fe95ab6d'],
  ['main', '0f0ef66eb7a5c2bf'],
  ['after main', '77f1f5cff74daf1f'],
];

/** The expected row of the act <point>. */
export function valueAtUseOracle(row: Record<string, unknown>): OraclePoint & { seen: { grade: OracleGrade; between: string[] } | string } {
  const point = POINTS[row.point as string];
  if (!point) throw new Error(`unknown act: ${String(row.point)}`);
  return { ...point, seen: point.scene.startsWith('static: ') ? point.scene : { grade: point.grade, between: point.between } };
}
