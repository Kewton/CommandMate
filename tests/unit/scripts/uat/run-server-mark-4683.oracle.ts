/**
 * The reference reading of "the judge's UAT server carries a launch mark, and env-clean attributes it by
 * that mark" (Issue #4814 PR-C, design-4525-4683r2-v2.md: table T3, §3-3, M2・M3・M4・M6; the design's test
 * name 4683 is kept as the file name).
 *
 * It imports neither src/ nor scripts/: the answers are written out from the rules of the design —
 *
 *   H2  one writer: `run-server.sh up` asks `dist/cli/utils/server-mark-cli.js` (the entry over daemon.ts's
 *       writer) to `prepare` a record path before the fork (the server's environment gets
 *       CM_SERVER_MARK=<that path>), `write` the record after the CM_DB_PATH check and before the wait for
 *       the listen (never before go), and `remove` it. No entry, an entry that fails or an answer that cannot
 *       be read is a server started unmarked.
 *   §3-3 the record: v1, launcher `run-server`, repoRoot = the run-server.sh checkout, launcherCwd and
 *       worktreeRoot from the caller's cwd before `up` moves into the checkout, session the pane's (checked
 *       against the launcher's ancestors: `no-tmux` without TMUX, `lookup-failed` for an inherited TMUX),
 *       pgid = the server (the leader of its own group), runId = the run's id (for the removal only).
 *   M2  env-clean excuses the listener (`ignoredAdded`, owner `other`) only when its mark is verified, its
 *       session is another worktree's CommandMate session, and every path (the process's cwd, launcherCwd,
 *       worktreeRoot, repoRoot) is shown outside the worker's worktree (not inside, not an ancestor). The run
 *       dir is not an input.
 *   M4  `up`'s failure trap and `down` remove only the record at the path fixed in memory (`down`: its one
 *       read of the state) and only when that record is a complete v1 `run-server` record of the same pgid,
 *       leader start time and runId. A record another run put at that path, or another run's record named
 *       by a state rewritten meanwhile, is kept.
 *   M6  a record left behind or removed never loosens the verdict: the old record after `down` is
 *       `leader-gone`, a removed one `record-unreadable`; a record cut short is `record-malformed`. And a mark
 *       is never a reason for `up` to fail or to signal its server: no entry, a `prepare` that fails or answers
 *       something that is not one absolute path → the server starts with no CM_SERVER_MARK at all; a `write`
 *       that does not write, or a record path the state cannot keep → no record, `up` goes on.
 *   r2  (reinst-4814c-r2 §1) `write` is given the leader's start time `up` fixed at the fork and writes only
 *       when the start time it reads is that one (the record holds the value it compared). Whether the record
 *       was written or not, `up` looks at its server once more just before it says it is up: one that ended
 *       is a failed `up` (the way after go). The record goes only once the server is shown gone: a leader
 *       that does not end on TERM (LEADER_STUCK) keeps its record.
 *
 * Words (the test file makes them): `caller` the cwd `up` is called from (another worktree's checkout,
 * a git repository), `repo` the run-server.sh checkout, `judge` the CommandMate session of another
 * worktree the caller runs in, `state` the run id uat-run.state records, `server` the server pid it
 * records. Every observation is a flat record of strings / numbers.
 */

export type MarkOutcome = Record<string, string | number>;

// ------------------------------------------------------------------ table T3

/**
 * The rows of T3 (design §2-3): 1 2 3 3a 3b 4 5 6 7 8 9, and three variants of row 8: 8r (another run's
 * record put at the run's own path before the trap), 8s (the state rewritten by another run, naming that
 * run's record, before the trap) and 8e (`up` fails after go but before the record's point — its CM_DB_PATH
 * check — and nothing is written: the record is not written before go, #4551).
 *
 * Rows of the r2 (reinst-4814c-r2 §1; called outside tmux, `up --wait-listen 30` unless said):
 *   2l            the start time `write` reads is not the one `up` fixed at the fork (row 2 is the matching one)
 *   m6-none       no entry in the checkout (negative control: the server starts unmarked)
 *   m6-prepare    `prepare` fails;  m6-answer  `prepare` answers something that is not a path
 *   m6-write      `write` fails
 *   end-in-write  `up` without --wait-listen (uat.yaml's form) whose server ends while the record is written
 *   path-unkept   the state does not take `mark_path` (only that key)
 *   stuck         `down` of a server that does not end on TERM (LEADER_STUCK): down says it waited after TERM
 * Rows of the r3 (reinst-4814c-r3-worker §1):
 *   end-between-writes  the server ends by itself between `up`'s two last state writes (up_pid, then status up)
 *   lstart-given        the start time `write` is given is the one `up` fixed at the fork (the state's server_lstart),
 *                       not one read again when the record is written
 */
export const T3_ROWS: readonly string[] = [
  '1', '2', '3', '3a', '3b', '4', '5', '6', '7', '8', '8r', '8s', '8e', '9',
  '2l', 'm6-none', 'm6-prepare', 'm6-answer', 'm6-write', 'end-in-write', 'path-unkept', 'stuck',
  'end-between-writes', 'lstart-given',
];

/** The record `up` writes when it runs in the judge's pane (§3-3). */
const RECORD_IN_PANE = 'run-server cwd=caller root=caller repo=repo session=judge run=state pgid=server';

/** The calls a successful `up` makes to the entry. */
const UP_CALLS = 'prepare write';

/** No mark at all (M6): the listener is judged as any unmarked CommandMate server. */
const UNMARKED = { env: 'absent', records: 0, status: 'violated', where: 'added', owner: 'unattributed', mark: 'absent:no-mark' };
/** A mark whose record was never written (M6): judged, never excused. */
const UNWRITTEN = { calls: UP_CALLS, env: 'present', records: 0, status: 'violated', where: 'added', owner: 'unattributed', mark: 'invalid:record-unreadable' };

/** The expected answer, by row (the design's "ワーカーの verify" column). */
export function markOracle(row: Record<string, unknown>): MarkOutcome {
  switch (row.row as string) {
    case '1':
      // Listening before the record is there (a stub fixes the moment): the mark names a file not yet written.
      return { status: 'violated', where: 'added', owner: 'unattributed', mark: 'invalid:record-unreadable' };
    case '2':
      // Verified, another worktree's session, every path outside: excused as another worktree's.
      return { exit: 0, calls: UP_CALLS, record: RECORD_IN_PANE, status: 'clean', where: 'ignoredAdded', owner: 'other', mark: 'verified' };
    case '3':
      // REPO_ROOT inside the worker's worktree (the worker's checkout ran run-server.sh): self.
      return { exit: 0, calls: UP_CALLS, record: RECORD_IN_PANE, status: 'violated', where: 'added', owner: 'self', mark: 'verified' };
    case '3a':
      // REPO_ROOT an ancestor of the worker's worktree (.claude/worktrees/…): not shown outside.
      return { exit: 0, calls: UP_CALLS, record: RECORD_IN_PANE, status: 'violated', where: 'added', owner: 'unattributed', mark: 'verified' };
    case '3b':
      // As 2 with only the run dir inside the worker's worktree: the run dir is not an input (negative control).
      return { exit: 0, calls: UP_CALLS, record: RECORD_IN_PANE, status: 'clean', where: 'ignoredAdded', owner: 'other', mark: 'verified' };
    case '4':
      // Called outside tmux: the record says no-tmux, which is no evidence.
      return {
        exit: 0,
        calls: UP_CALLS,
        record: 'run-server cwd=caller root=caller repo=repo session=no-tmux run=state pgid=server',
        status: 'violated',
        where: 'added',
        owner: 'unattributed',
        mark: 'verified',
      };
    case '5':
      // TMUX inherited, not the launcher's pane: lookup-failed, no evidence.
      return {
        exit: 0,
        calls: UP_CALLS,
        record: 'run-server cwd=caller root=caller repo=repo session=lookup-failed run=state pgid=server',
        status: 'violated',
        where: 'added',
        owner: 'unattributed',
        mark: 'verified',
      };
    case '6':
      // The record as 2, then cut short after two fields: record-malformed, judged.
      return { exit: 0, calls: UP_CALLS, record: RECORD_IN_PANE, status: 'violated', where: 'added', owner: 'unattributed', mark: 'invalid:record-malformed' };
    case '7':
      // down then another run on the same port: the new server is judged by its own record (another file, its
      // own group and run); down removed the old record (record-unreadable for anything still naming it), and
      // the old record put back is leader-gone (M6).
      return {
        exits: '0 0 0',
        calls: 'prepare write remove prepare write',
        newRecord: 'own',
        status: 'clean',
        where: 'ignoredAdded',
        owner: 'other',
        mark: 'verified',
        oldAfterDown: 'record-unreadable',
        oldPutBack: 'leader-gone',
      };
    case '8':
      // up fails after the record (the server never listens): the trap removes the record it wrote.
      return { exit: 1, calls: 'prepare write remove', seen: 'run-server', own: 'absent' };
    case '8r':
      // Another run's record put at the run's path before the trap: not this run's (runId) — kept.
      return { exit: 1, calls: 'prepare write remove', seen: 'run-server', own: 'present:other-run' };
    case '8s':
      // The state rewritten by another run, naming that run's record: the trap removes its own record from
      // memory and leaves the other one.
      return { exit: 1, calls: 'prepare write remove', seen: 'run-server', own: 'absent', other: 'present' };
    case '8e':
      // up fails at the CM_DB_PATH check (after go, before the record's point): the record is never written —
      // it is not written before go (#4551).
      return { exit: 1, calls: 'prepare', records: 0 };
    case '2l':
      // The start time read at `write` is not the one fixed at the fork (the pid is another's now): not written.
      return { exit: 0, ...UNWRITTEN };
    case 'm6-none':
      // No entry: nothing asked, no CM_SERVER_MARK handed on, `up` as before.
      return { exit: 0, calls: 'none', ...UNMARKED };
    case 'm6-prepare':
    case 'm6-answer':
      // prepare failed or its answer is not one absolute path: no CM_SERVER_MARK (not even an empty one).
      return { exit: 0, calls: 'prepare', ...UNMARKED };
    case 'm6-write':
      // write failed: `up` goes on; the mark names no record.
      return { exit: 0, ...UNWRITTEN };
    case 'end-in-write':
      // The server ended while the record was written: `up` fails (after go), nothing written.
      return { exit: 1, calls: UP_CALLS, records: 0, server: 'dead' };
    case 'path-unkept':
      // mark_path not kept in the state: no record published, the server not signalled, `up` goes on.
      return { exit: 0, calls: 'prepare', records: 0, server: 'alive' };
    case 'stuck':
      // down's TERM does not end the leader: the server is not shown gone, its record stays (and so does it).
      return { exit: 0, calls: UP_CALLS, own: 'present:own', server: 'alive', down: 'did-not-exit' };
    case 'end-between-writes':
      // Looked at once more after the last state write: the ended server is a failed `up` (the trap's down on the
      // run's memory removes its record and writes status failed).
      return { exit: 1, calls: 'prepare write remove', records: 0, server: 'dead', status: 'failed' };
    case 'lstart-given':
      // The record is written with the start time fixed at the fork.
      return { exit: 0, calls: UP_CALLS, lstart: 'fork', records: 1 };
    case '9':
      // A child of the server (its group) listening on another port carries no mark (server.ts drops it): a
      // CommandMate command line is judged no-mark; any other command line is not listed.
      return { commandmateChild: 'violated added unattributed absent:no-mark', otherChild: 'not-listed' };
    default:
      throw new Error(`unknown row ${String(row.row)}`);
  }
}

// ------------------------------------------------------------------ the entry

/**
 * The cases of the entry `server-mark-cli` (run in-process): its verbs, their arguments and the machine
 * they meet. Exit 0 = done, 1 = not done (the server starts unmarked, or the record is kept), 2 = the
 * arguments are wrong. The line between 1 and 2 is the same for every verb (r2 §1-6): an argument not of its
 * shape (an unknown verb or option, a missing one, a relative path, a path that is not
 * `<base>/commandmate-server-marks-<uid>/<32 hex>.json`, a pid, start time or run id not of its shape) is 2;
 * what cannot be used when it runs (the record directory, the record, the leader) is 1.
 */
export const CLI_ROWS: readonly string[] = [
  'prepare',
  'prepare-base-missing',
  'prepare-dir-not-private',
  'prepare-extra-arg',
  'write',
  'write-pid-gone',
  'write-relative-cwd',
  'write-bad-run-id',
  'write-path-outside',
  'write-exists',
  'write-lstart-differs',
  'write-lstart-empty',
  'write-dir-not-private',
  'remove',
  'remove-other-run',
  'remove-other-pgid',
  'remove-other-lstart',
  'remove-broken',
  'remove-daemon',
  'remove-no-run-id',
  'remove-absent',
  'remove-symlink',
  'remove-missing-arg',
  'remove-path-outside',
  'remove-dir-not-private',
  'unknown-verb',
];

export function cliOracle(row: Record<string, unknown>): MarkOutcome {
  switch (row.case as string) {
    case 'prepare':
      // A path in <base>/commandmate-server-marks-<uid>/ (made 0700), nothing written there yet.
      return { exit: 0, stdout: 'record-path', dir: 'private', files: 0 };
    case 'prepare-base-missing':
    case 'prepare-dir-not-private':
      return { exit: 1, stdout: '', files: 0 };
    case 'prepare-extra-arg':
      return { exit: 2, stdout: '', files: 0 };
    case 'write':
      return { exit: 0, record: 'run-server cwd=cwd root=git repo=repo session=no-tmux run=given pgid=pid', mode: '600' };
    case 'write-pid-gone':
      // The leader's start time cannot be read: no record.
      return { exit: 1, record: 'none' };
    case 'write-lstart-differs':
      // The leader's start time is not the one given (fixed at the fork): no record.
      return { exit: 1, record: 'none' };
    case 'write-dir-not-private':
      // A record path of the right shape whose directory cannot be used: not done.
      return { exit: 1, record: 'none' };
    case 'write-relative-cwd':
    case 'write-bad-run-id':
    case 'write-path-outside':
    case 'write-lstart-empty':
      return { exit: 2, record: 'none' };
    case 'write-exists':
      // Exclusive create: what is there stays as it was.
      return { exit: 1, record: 'as-before' };
    case 'remove':
      return { exit: 0, file: 'absent' };
    case 'remove-other-run':
    case 'remove-other-pgid':
    case 'remove-other-lstart':
    case 'remove-broken':
    case 'remove-daemon':
    case 'remove-no-run-id':
    case 'remove-symlink':
    case 'remove-dir-not-private':
      return { exit: 1, file: 'present' };
    case 'remove-absent':
      return { exit: 1, file: 'absent' };
    case 'remove-missing-arg':
    case 'remove-path-outside':
    case 'unknown-verb':
      return { exit: 2, file: 'present' };
    default:
      throw new Error(`unknown case ${String(row.case)}`);
  }
}
