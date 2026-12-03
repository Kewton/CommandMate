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
 *   <LOCK_A_DIR> the directory <LOCK_A> is in
 *
 * The owner of <LOCK_A> is given as a symbol (lockBefore / lockAfter): T0 (A's run id, A's `up` shell),
 * T1 (`<run id>-g<server>`, the server after the handover), C (another run), B (the run of the row),
 * none (no owner file), unreadable, no-token (an owner without token=).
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

// ------------------------------------------------------------------ the observation of tables C・F・X

export type LockSymbol = 'T0' | 'T1' | 'C' | 'B' | 'none' | 'unreadable' | 'no-token';

export interface LeftoverObservation {
  /** B's acquisition ('down' when the actor is a `down`, which takes no lock). */
  b: 'acquired' | 'refused' | 'down';
  /** The lines about A's leftover (placeholders in), in order: B's refusal in full, the lines naming <SOCK_A>, down's refusal. */
  said: string[];
  /** status= in A's state afterwards. */
  status: string;
  /** A's socket directory afterwards. */
  sockDir: 'kept' | 'removed' | 'absent';
  /** A's server afterwards ('none' when no server was recorded). */
  server: 'alive' | 'gone' | 'none';
  /** cleanup_leftovers' return, or down's exit (null when B never got to cleanup). */
  rc: number | null;
  /** The owner of A's lock before the actor and after it (B: before its own release). */
  lockBefore: LockSymbol;
  lockAfter: LockSymbol;
}

export const LEFTOVER_LINE = 'leftover from an earlier run: <SOCK_A> (run dir <RUN_A>)';
export const keptLine = (lock: string, pid: string): string =>
  `<SOCK_A> is a live run's: its lock ${lock} is held by pid ${pid} under the token it recorded: left alone`;
export const unknownLine = (why: string): string => `cannot tell whether <SOCK_A> is a live run's: ${why}: left alone`;
/** P2-1: a state written before #4683 (lock_token, no lock_dir) names no lock; its server alive is not told to be a leftover. */
export const preLine = (server: string): string =>
  unknownLine(`its state has no lock_dir (written before #4683) and its server pid ${server} is alive`);
export const refusedLine = (pid: string): string =>
  `another run holds <LOCK_A> (pid ${pid}, label ${RECORD_LABEL}, since ${RECORD_SINCE}, run dir <RUN_A>)`;
export const NOT_MADE_LINE = '<SOCK_A> was not made by this script: left alone';
export const DOWN_REFUSED_LINE = 'up (pid <ASHELL>) is still running and holds the lock: wait for it to finish, or stop it, then run down again';

function stopped(server: 'gone' | 'none', lock: LockSymbol): Omit<LeftoverObservation, 'b' | 'rc'> {
  return { said: [LEFTOVER_LINE], status: 'cleaned', sockDir: 'removed', server, lockBefore: lock, lockAfter: lock };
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

export function expectedCleanup(input: Readonly<Record<string, unknown>>): LeftoverObservation {
  const row = input as unknown as CleanupRow;
  const onePlace = row.place !== 'split';
  const before: LockSymbol = row.token === 'recorded' ? 'T1' : 'C';
  if (row.holder === 'alive') {
    // One place: whoever holds it alive keeps B out before anything is cleaned; A's lock is not touched.
    if (onePlace) {
      return { b: 'refused', said: [refusedLine('<OWNER>')], status: 'up', sockDir: 'kept', server: 'alive', rc: null, lockBefore: before, lockAfter: before };
    }
    // I2: the leftover's own lock, held alive under its own token, is a live run's.
    if (row.token === 'recorded') {
      return { b: 'acquired', said: [keptLine('<LOCK_A>', '<OWNER>')], status: 'up', sockDir: 'kept', server: 'alive', rc: 0, lockBefore: before, lockAfter: before };
    }
    // Its lock is held by another run: it no longer holds it, so it is a leftover (as before).
    return { b: 'acquired', ...stopped('gone', before), rc: 0 };
  }
  // The holder is dead: a leftover, stopped as before. B took the stale lock over when it is the same one.
  return { b: 'acquired', ...stopped('gone', before), lockAfter: onePlace ? 'B' : before, rc: 0 };
}

// ------------------------------------------------------------------ table F: the state's form × the observation (I2)

/**
 * form: new (lock_dir and lock_token) / pre-4683 (lock_token, no lock_dir: #4288〜#4683) / old (neither: the
 * form before #4288, handled as before). B holds its own lock elsewhere (the production shape, P2-1).
 * lock: what A's lock (<LOCK_A>) shows —
 *   held-recorded     the owner under the recorded token, alive (the server)
 *   unreadable        the owner cannot be read (EACCES)
 *   aside-live        no owner; a moved-aside record (<LOCK_A>.gone-rec-1) of the recorded token, alive
 *   aside-dead        the same, its holder dead (and the server dead)
 *   aside-unreadable  no owner; the moved-aside record cannot be read
 *   list-unknown      no owner; the directory around <LOCK_A> cannot be listed
 *   corrupt           an owner without pid= / token=
 *   holder-unknown    the owner under the recorded token, its holder cannot be observed (pid 1: EPERM)
 */
export type StateForm = 'new' | 'pre-4683' | 'old';
export type LockSeen =
  | 'held-recorded'
  | 'unreadable'
  | 'aside-live'
  | 'aside-dead'
  | 'aside-unreadable'
  | 'list-unknown'
  | 'corrupt'
  | 'holder-unknown';

export interface FormRow {
  form: StateForm;
  lock: LockSeen;
}

export const ASIDE = '<LOCK_A>.gone-rec-1';

/** What leftover_holder answers for the row (LEFTOVER_CLASS): the test holds the code's set of answers to these. */
export type LeftoverClass = 'old' | 'unrecorded' | 'live' | 'gone' | 'free' | 'unknown';

export function formClass(input: Readonly<Record<string, unknown>>): LeftoverClass {
  const row = input as unknown as FormRow;
  if (row.form === 'old') return 'old';
  // pre-4683: the lock is not read; the recorded server decides (dead → gone, else not told).
  if (row.form === 'pre-4683') return row.lock === 'aside-dead' ? 'gone' : 'unrecorded';
  switch (row.lock) {
    case 'held-recorded':
    case 'aside-live':
      return 'live';
    case 'aside-dead':
      return 'free';
    default:
      return 'unknown';
  }
}

const FORM_WHY: Partial<Record<LockSeen, string>> = {
  unreadable: 'point=cleanup-owner path=<LOCK_A>/owner errno=EACCES',
  'aside-unreadable': `point=cleanup-gone-owner path=${ASIDE}/owner errno=EACCES`,
  'list-unknown': 'point=cleanup-list path=<LOCK_A_DIR> errno=EACCES',
  corrupt: 'point=cleanup-owner path=<LOCK_A>/owner errno=EINVAL (no pid= or token=)',
  'holder-unknown': 'point=pid path=<LOCK_A>/owner pid=1 errno=EPERM',
};

export function formLockSymbol(row: FormRow): LockSymbol {
  switch (row.lock) {
    case 'held-recorded':
      return row.form === 'old' ? 'T0' : 'T1';
    case 'holder-unknown':
      return 'T1';
    case 'unreadable':
      return 'unreadable';
    case 'corrupt':
      return 'no-token';
    default:
      return 'none';
  }
}

export function expectedForm(input: Readonly<Record<string, unknown>>): LeftoverObservation {
  const row = input as unknown as FormRow;
  const lock = formLockSymbol(row);
  const kept = (said: string, rc: number): LeftoverObservation => ({
    b: 'acquired',
    said: [said],
    status: 'up',
    sockDir: 'kept',
    server: 'alive',
    rc,
    lockBefore: lock,
    lockAfter: lock,
  });
  switch (formClass(input)) {
    case 'live':
      return kept(keptLine(row.lock === 'aside-live' ? ASIDE : '<LOCK_A>', '<SERVER>'), 0);
    case 'unknown':
      return kept(unknownLine(FORM_WHY[row.lock] ?? '?'), 1);
    case 'unrecorded':
      return kept(preLine('<SERVER>'), 1);
    default:
      // old / gone / free: stopped as before (the server of aside-dead is dead already)
      return { b: 'acquired', ...stopped('gone', lock), rc: 0 };
  }
}

// ------------------------------------------------------------------ table X: the actors between A's writes (I2, P2-4)

/**
 * What A's `up` writes, in order, from the moment it holds the lock (owner T0 = run id, pid = A's shell)
 * — read from cmd_up of scripts/uat/run-server.sh (the test checks the order against the code).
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
export type UpWrite = (typeof UP_WRITES)[number];

/** A's `down`, and up_on_exit before / after `go` (up_handoff_fail's kill, run_lock_release, remove_socket_dir, status). */
export const DOWN_STEPS = ['down:server-stopped', 'down:lock-released'] as const;
export const TRAP_STEPS = [
  'trap-before-go:child-killed',
  'trap-before-go:lock-released',
  'trap-before-go:sock-removed',
  'trap-before-go:status=failed',
  'trap-after-go:server-stopped',
  'trap-after-go:lock-released',
  'trap-after-go:sock-removed',
  'trap-after-go:status=failed',
] as const;
export const CROSS_STEPS = [...UP_WRITES, ...DOWN_STEPS, ...TRAP_STEPS] as const;
export type CrossStep = (typeof CROSS_STEPS)[number];

export interface StepShape {
  /** The last of A's up writes made. */
  through: UpWrite;
  serverStopped: boolean;
  lockReleased: boolean;
  sockRemoved: boolean;
  status?: string;
}

export function stepShape(step: CrossStep): StepShape {
  const base = (through: UpWrite): StepShape => ({ through, serverStopped: false, lockReleased: false, sockRemoved: false });
  if ((UP_WRITES as readonly string[]).includes(step)) return base(step as UpWrite);
  const [phase, what] = step.split(':');
  const from: UpWrite = phase === 'down' ? 'state:status=up' : phase === 'trap-before-go' ? 'state:lock_token' : 'state:db_path';
  const order = ['server-stopped', 'child-killed', 'lock-released', 'sock-removed', 'status=failed'];
  const reached = (name: string) => order.indexOf(what) >= order.indexOf(name);
  return {
    through: from,
    serverStopped: true,
    lockReleased: reached('lock-released'),
    sockRemoved: reached('sock-removed'),
    ...(reached('status=failed') ? { status: 'failed' } : {}),
  };
}

const writeAt = (write: UpWrite): number => UP_WRITES.indexOf(write);
/** Whether A's up has made `write` by the step. */
export const writtenThrough = (step: CrossStep, write: UpWrite): boolean => writeAt(stepShape(step).through) >= writeAt(write);

export type ALife = 'alive' | 'dead';
/** cleanup — B's `up` (its lock elsewhere); down-elsewhere — `down --run-dir <A>` with another lock place than A's. */
export type Actor = 'cleanup' | 'down-elsewhere';

export interface CrossRow {
  actor: Actor;
  step: CrossStep;
  a: ALife;
}

export function expectedCross(input: Readonly<Record<string, unknown>>): LeftoverObservation {
  const row = input as unknown as CrossRow;
  const shape = stepShape(row.step);
  const has = (write: UpWrite) => writtenThrough(row.step, write);
  const alive = row.a === 'alive';
  const owner: LockSymbol = shape.lockReleased ? 'none' : has('owner:T1') ? 'T1' : 'T0';
  // T1's holder is the server; T0's is A's `up` shell (alive while A is, the trap included).
  const holderAlive = owner === 'T1' ? alive && !shape.serverStopped : owner === 'T0' && alive;
  const recorded = has('state:server_pid');
  const serverNow: LeftoverObservation['server'] = !recorded ? 'none' : alive && !shape.serverStopped ? 'alive' : 'gone';
  const status = shape.status ?? (has('state:status=up') ? 'up' : has('state:status=starting') ? 'starting' : '');
  const sockMade = has('mkdir:sock_dir') && !shape.sockRemoved;
  const runDirFile = has('file:run-dir') && !shape.sockRemoved;
  const untouchedSock: LeftoverObservation['sockDir'] = sockMade ? 'kept' : 'absent';

  if (row.actor === 'cleanup') {
    const same = { b: 'acquired' as const, rc: 0, lockBefore: owner, lockAfter: owner };
    // A socket directory without run-dir is not looked at.
    if (!runDirFile) return { ...same, said: [], status, sockDir: untouchedSock, server: serverNow };
    if (owner !== 'none' && holderAlive) {
      return { ...same, said: [keptLine('<LOCK_A>', owner === 'T1' ? '<SERVER>' : '<ASHELL>')], status, sockDir: 'kept', server: serverNow };
    }
    return { ...same, ...stopped(recorded ? 'gone' : 'none', owner), lockBefore: owner, lockAfter: owner };
  }

  // P2-4: down reads the lock A recorded (lock_dir); only a state without it falls back to the caller's place (empty here).
  const readsA = has('state:lock_dir');
  const seen = readsA ? owner : 'none';
  if (seen === 'T0' && holderAlive) {
    return { b: 'down', said: [DOWN_REFUSED_LINE], status: 'stop-refused-lock', sockDir: untouchedSock, server: serverNow, rc: 1, lockBefore: owner, lockAfter: owner };
  }
  // Stopped (a live server is stopped, verified) and released as the head at the place read. A socket dir made
  // but without run-dir yet is not this script's to remove_socket_dir (as before #4683).
  return {
    b: 'down',
    said: sockMade && !runDirFile ? [NOT_MADE_LINE] : [],
    status: 'stopped',
    sockDir: runDirFile ? 'removed' : untouchedSock,
    server: recorded ? 'gone' : 'none',
    rc: 0,
    lockBefore: owner,
    lockAfter: readsA ? 'none' : owner,
  };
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
  /**
   * P2-3, through the acquisition (run_lock_acquire / acquireRunLock) with TMPDIR at a sandbox copy of the old
   * place. Before I1 the new place IS that place (TMPDIR's), so this is the acquisition's ordinary answer there;
   * the column changes with I1 (with a test-only seam for the default place).
   */
  acquire: 'acquired' | 'refused';
  /** Acquisitions made (0 / 1). */
  acquisitions: number;
  /** The owner at the place after the acquisition (before its release): O (the old run), N (this one), unreadable. */
  placeAfter: 'O' | 'N' | 'unreadable';
}

export function expectedMigration(input: Readonly<Record<string, unknown>>): MigrationObservation {
  const row = input as unknown as MigrationRow;
  const oldDir = row.old === 'none' ? 'absent' : 'untouched';
  const held = row.old === 'alive' || row.old === 'unreadable';
  const acquire = held
    ? { acquire: 'refused' as const, acquisitions: 0, placeAfter: row.old === 'alive' ? ('O' as const) : ('unreadable' as const) }
    : { acquire: 'acquired' as const, acquisitions: 1, placeAfter: 'N' as const };
  if (!held) return { refused: false, said: '', oldDir, ...acquire };
  if (row.side === 'bash') {
    const why =
      row.old === 'alive'
        ? `pid <HOLDER>, label ${RECORD_LABEL}, since ${RECORD_SINCE}, run dir <RUN_A>`
        : 'cannot tell: point=old-place-owner path=<OLD>/owner errno=EACCES';
    return { refused: true, said: `another run holds <OLD> (${why}; its place before #4683)`, oldDir, ...acquire };
  }
  const why =
    row.old === 'alive'
      ? `pid <HOLDER>, ${RECORD_LABEL}, ${RECORD_SINCE}, <RUN_A>`
      : 'cannot tell: point=old-place-owner path=<OLD>/owner errno=EACCES';
  return { refused: true, said: `別の実行がロックを持っている: <OLD>（${why}; #4683 より前の置き場）`, oldDir, ...acquire };
}

// ------------------------------------------------------------------ what the table counts in the code

/** The calls in cleanup_leftovers that stop or remove a leftover: one each. */
export const CLEANUP_ACTS = { stop_recorded: 1, remove_socket_dir: 1, 'state_set "$state" status cleaned': 1 } as const;
