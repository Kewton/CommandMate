/**
 * Issue #4683 — the expected answers of run-lock-place-4683.test.ts, read from
 * the invariants alone (brief §1 I1〜I5, k7 §9-4). Nothing here imports src/.
 *
 * Each expected* takes a table row as the table hands it (a record of the axes) and reads it as its
 * row type, so a caller passes the function itself as `oracle` (the table guard's G4).
 *
 * Placeholders in the strings (the test puts them in for the real values):
 *   <LOCK_A>  the lock the leftover's run took (and recorded as lock_dir)
 *   <SOCK_A>  the leftover's socket directory      <RUN_A>  its run dir
 *   <OLD>     the lock's place before #4683 (${TMPDIR}/commandmate-run.lock)
 *   <OWNER>   the pid in the owner of <LOCK_A>       <SERVER> the leftover's server pid
 *   <ASHELL>  the pid of the leftover's `up` shell (the owner before the handover)
 *   <HOLDER>  the pid in the owner at <OLD>
 */

/** I1: the lock's one default place, whatever TMPDIR says. */
export const DEFAULT_PLACE = '/tmp/commandmate-run.lock';

/** What the owner records written by the test carry (since / label). */
export const RECORD_SINCE = '2026-12-03T00:00:00Z';
export const RECORD_LABEL = 'uat';

// ------------------------------------------------------------------ table P: the place (I1)

export type TmpdirValue = 'unset' | '/var/folders/x/T' | '/var/folders/x/T//';
export type ConfiguredValue = 'unset' | '/x/configured.lock';

export interface PlaceRow {
  tmpdir: TmpdirValue;
  configured: ConfiguredValue;
}

/** bash run_lock_dir / TS runLockDir, and the place before #4683 that the acquisition looks at (I3; '' = none). */
export interface PlaceObservation {
  bash: string;
  ts: string;
  bashOld: string;
  tsOld: string;
}

export function expectedPlace(input: Readonly<Record<string, unknown>>): PlaceObservation {
  const row = input as unknown as PlaceRow;
  const configured = row.configured === 'unset' ? null : row.configured;
  const place = configured ?? DEFAULT_PLACE;
  let old = '';
  if (configured === null && row.tmpdir !== 'unset') {
    const trimmed = row.tmpdir.replace(/\/+$/, '') || '/';
    const candidate = `${trimmed === '/' ? '' : trimmed}/commandmate-run.lock`;
    if (candidate !== DEFAULT_PLACE) old = candidate;
  }
  return { bash: place, ts: place, bashOld: old, tsOld: old };
}

// ------------------------------------------------------------------ table C: B's `up` against A's leftover (I2)

/**
 * place: where A's lock and B's lock are.
 *   same-tmpdir — both callers had the same TMPDIR: one place
 *   no-tmpdir   — both called under `env -i`: one place (the default, stood in by a sandbox dir, I5)
 *   split       — A's lock and B's lock are two places (the 11-30 incident: TMPDIR differed)
 * holder: the owner of A's lock is alive / dead.
 * token: the owner's token is the one A's state recorded / another run's.
 */
export type Place = 'same-tmpdir' | 'no-tmpdir' | 'split';
export type Holder = 'alive' | 'dead';
export type TokenOf = 'recorded' | 'other';

export interface CleanupRow {
  place: Place;
  holder: Holder;
  token: TokenOf;
}

export interface LeftoverObservation {
  /** B's acquisition. */
  b: 'acquired' | 'refused';
  /** The lines about A's leftover (stderr of B, placeholders in), in order. */
  said: string[];
  /** status= in A's state afterwards. */
  status: string;
  /** A's socket directory afterwards. */
  sockDir: 'kept' | 'removed' | 'absent';
  /** A's server afterwards ('none' when no server was recorded). */
  server: 'alive' | 'gone' | 'none';
  /** cleanup_leftovers' return (null when B never got to it). */
  rc: number | null;
}

export const LEFTOVER_LINE = 'leftover from an earlier run: <SOCK_A> (run dir <RUN_A>)';
export const keptLine = (owner: string): string =>
  `<SOCK_A> is a live run's: its lock <LOCK_A> is held by pid ${owner} under the token it recorded: left alone`;
export const unknownLine = (point: string, errno: string): string =>
  `cannot tell whether <SOCK_A> is a live run's: point=${point} path=<LOCK_A>/owner errno=${errno}: left alone`;
export const REFUSED_LINE = 'another run holds <LOCK_A>';

function stopped(server: 'gone' | 'none' = 'gone'): Omit<LeftoverObservation, 'b' | 'rc'> {
  return { said: [LEFTOVER_LINE], status: 'cleaned', sockDir: 'removed', server };
}

export function expectedCleanup(input: Readonly<Record<string, unknown>>): LeftoverObservation {
  const row = input as unknown as CleanupRow;
  const onePlace = row.place !== 'split';
  if (row.holder === 'alive') {
    // One place: whoever holds it alive keeps B out before anything is cleaned.
    if (onePlace) return { b: 'refused', said: [REFUSED_LINE], status: 'up', sockDir: 'kept', server: 'alive', rc: null };
    // I2: the leftover's own lock, held alive under its own token, is a live run's.
    if (row.token === 'recorded') return { b: 'acquired', said: [keptLine('<OWNER>')], status: 'up', sockDir: 'kept', server: 'alive', rc: 0 };
    // Its lock is held by another run: it no longer holds it, so it is a leftover (as before).
    return { b: 'acquired', ...stopped(), rc: 0 };
  }
  // The holder is dead (B takes a stale lock over when it is the same one): a leftover, stopped as before.
  return { b: 'acquired', ...stopped(), rc: 0 };
}

// ------------------------------------------------------------------ table F: the state's form × the observation (I2)

/**
 * form: new (lock_dir and lock_token) / pre-4683 (lock_token, no lock_dir: the lock is read at
 * run_lock_dir) / old (neither: the form before #4288, handled as before).
 * lock: the lock the state points at is held alive under the recorded token / its owner cannot be read.
 */
export type StateForm = 'new' | 'pre-4683' | 'old';
export type LockSeen = 'held-recorded' | 'unreadable';

export interface FormRow {
  form: StateForm;
  lock: LockSeen;
}

export function expectedForm(input: Readonly<Record<string, unknown>>): LeftoverObservation {
  const row = input as unknown as FormRow;
  if (row.form === 'old') return { b: 'acquired', ...stopped(), rc: 0 };
  if (row.lock === 'held-recorded') {
    return { b: 'acquired', said: [keptLine('<OWNER>')], status: 'up', sockDir: 'kept', server: 'alive', rc: 0 };
  }
  // Cannot tell: nothing is stopped, and cleanup says so (rc 1).
  return { b: 'acquired', said: [unknownLine('cleanup-owner', 'EACCES')], status: 'up', sockDir: 'kept', server: 'alive', rc: 1 };
}

// ------------------------------------------------------------------ table X: B's cleanup between A's writes (I2)

/**
 * What A's `up` writes, in order, from the moment it holds the lock (owner T0 = run id, pid = A's shell)
 * — read from cmd_up of scripts/uat/run-server.sh (the test checks the order against the code) — then
 * the two steps of A's `down`. B's cleanup runs right after the step.
 */
export const UP_WRITES = [
  'state:run_id',
  'state:lock_dir',
  'state:port',
  'state:run_dir',
  'state:sock_dir',
  'state:isolation',
  'state:status=starting',
  'mkdir:sock_dir',
  'file:run-dir',
  'state:created',
  'state:tmux_pid',
  'state:server_pid',
  'state:lock_token',
  'owner:T1',
  'state:db_path',
  'state:status=up',
] as const;
export const DOWN_STEPS = ['down:server-stopped', 'down:lock-released'] as const;
export const CROSS_STEPS = [...UP_WRITES, ...DOWN_STEPS] as const;
export type CrossStep = (typeof CROSS_STEPS)[number];

export type ALife = 'alive' | 'dead';

export interface CrossRow {
  step: CrossStep;
  a: ALife;
}

const at = (step: CrossStep): number => CROSS_STEPS.indexOf(step);
export const writtenThrough = (step: CrossStep, write: CrossStep): boolean => at(step) >= at(write);

export function expectedCross(input: Readonly<Record<string, unknown>>): LeftoverObservation {
  const row = input as unknown as CrossRow;
  const down = (DOWN_STEPS as readonly string[]).includes(row.step);
  const has = (write: CrossStep) => writtenThrough(row.step, write);
  const status = has('state:status=up') ? 'up' : has('state:status=starting') ? 'starting' : '';
  const recorded = has('state:server_pid');
  const serverNow: LeftoverObservation['server'] = !recorded ? 'none' : row.a === 'alive' && !down ? 'alive' : 'gone';
  // A socket directory without run-dir is not looked at.
  if (!has('file:run-dir')) {
    return { b: 'acquired', said: [], status, sockDir: has('mkdir:sock_dir') ? 'kept' : 'absent', server: serverNow, rc: 0 };
  }
  if (row.a === 'alive' && !down) {
    const owner = has('owner:T1') ? '<SERVER>' : '<ASHELL>';
    return { b: 'acquired', said: [keptLine(owner)], status, sockDir: 'kept', server: serverNow, rc: 0 };
  }
  return { b: 'acquired', ...stopped(recorded ? 'gone' : 'none'), rc: 0 };
}

// ------------------------------------------------------------------ table M: the place before #4683 (I3)

export type Side = 'bash' | 'ts';
export type OldHolder = 'none' | 'alive' | 'dead' | 'unreadable';

export interface MigrationRow {
  side: Side;
  old: OldHolder;
}

export interface MigrationObservation {
  refused: boolean;
  said: string;
  /** The old place afterwards: never removed nor rewritten. */
  oldDir: 'untouched' | 'absent';
}

export function expectedMigration(input: Readonly<Record<string, unknown>>): MigrationObservation {
  const row = input as unknown as MigrationRow;
  const oldDir = row.old === 'none' ? 'absent' : 'untouched';
  if (row.old === 'none' || row.old === 'dead') return { refused: false, said: '', oldDir };
  if (row.side === 'bash') {
    const why =
      row.old === 'alive'
        ? `pid <HOLDER>, label ${RECORD_LABEL}, since ${RECORD_SINCE}, run dir <RUN_A>`
        : 'cannot tell: point=old-place-owner path=<OLD>/owner errno=EACCES';
    return { refused: true, said: `another run holds <OLD> (${why}; its place before #4683)`, oldDir };
  }
  const why =
    row.old === 'alive'
      ? `pid <HOLDER>, ${RECORD_LABEL}, ${RECORD_SINCE}, <RUN_A>`
      : 'cannot tell: point=old-place-owner path=<OLD>/owner errno=EACCES';
  return { refused: true, said: `別の実行がロックを持っている: <OLD>（${why}; #4683 より前の置き場）`, oldDir };
}

// ------------------------------------------------------------------ what the table counts in the code

/** The calls in cleanup_leftovers that stop or remove a leftover: one each. */
export const CLEANUP_ACTS = { stop_recorded: 1, remove_socket_dir: 1, 'state_set "$state" status cleaned': 1 } as const;
