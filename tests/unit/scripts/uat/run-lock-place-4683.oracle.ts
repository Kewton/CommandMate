/**
 * Issue #4683 — the expected answers of run-lock-place-4683.test.ts, read from
 * the invariants alone (brief §1 I1〜I5, brief v2 §1 J1〜J4, k7 §9-4). Nothing here imports src/.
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
// ------------------------------------------------------------------ v2: the writers, the readers and J1〜J4

/*
 * brief-4683-prA-v2 (the rebuild after the same-kind finding, RC = enabler-4683-samekind-rootcause):
 *   J1 the cleanup stops / removes, and `down` answers stopped / removes the socket dir, only when
 *      (i) the state is complete — the mark `state_form` and the fields it needs (run_id, lock_dir) came in
 *          one write, (ii) the RECORDED lock's owner (state's lock_dir, not the caller's run_lock_dir) was
 *          read, (iii) that owner is under none of the tokens of the state read AFTER it, or there is no
 *          owner nor a moved-aside record of it, or its recorded holder (pid, pgid) is dead
 *   J2 no mark / a missing field / mid-write / unreadable / unobservable → kept (rc 1 and one line; down
 *      stop-refused-*). A missing field is not filled from the caller's environment nor "as before"
 *   J3 the writer puts a token in the state before the owner shows it; the reader reads the owner first
 *   J4 a state without the mark: the form before #4288 (no lock_token, no lock_dir) is stopped as before
 *      (known limitation L1); lock_token without lock_dir is judged by its server (unrecorded); a `down`
 *      of a state without the mark reads the caller's place (known limitation L2)
 * Every expected answer below comes from cleanupJudge / downJudge over what the reader saw; no row is
 * written by hand.
 */

/** The writer of A's state: this PR (the mark), the versions between #4288 and #4683, and before #4288. */
export type Version = 'this' | '4288-4683' | 'pre-4288';
export const VERSIONS: readonly Version[] = ['this', '4288-4683', 'pre-4288'];
/** The commits whose cmd_up the older versions' writes are read from (a copy in the fixture, pinned here). */
export const VERSION_SHA: Record<Exclude<Version, 'this'>, string> = {
  '4288-4683': 'df14302a1af65042e21b8af79575ade49b132dad',
  'pre-4288': '626929aa5a99c818415d6e3561f6031c1388ad15',
};
/** The mark this PR's `up` writes in the state's header. */
export const STATE_FORM = '4683';
/** The fields of the header, written by one tmp → mv (J1 (i)). */
export const HEADER_KEYS = ['state_form', 'run_id', 'lock_dir', 'port', 'run_dir', 'sock_dir', 'isolation'] as const;

/** What each version's cmd_up writes, in order, from the moment it holds the lock (the test reads them from the code). */
export const WRITES: Record<Version, readonly string[]> = {
  this: [
    'state:header',
    'mkdir:sock_dir',
    'file:run-dir',
    'state:created',
    'state:tmux_pid',
    'state:server_pid',
    'state:lock_token',
    'owner:T1',
    'state:db_path',
    'state:status=up',
  ],
  '4288-4683': [
    'state:run_id',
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
  ],
  'pre-4288': [
    'state:run_id',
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
    'owner:T0@server',
    'state:db_path',
    'state:status=up',
  ],
};

/** This version's `down` and up_on_exit before / after `go` (up_handoff_fail's kill, run_lock_release, remove_socket_dir, status). */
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

export function stepsOf(version: Version): readonly string[] {
  return version === 'this' ? [...WRITES.this, ...DOWN_STEPS, ...TRAP_STEPS] : WRITES[version];
}
/** Every step of every version, in order (the step axis). */
export const ALL_STEPS: readonly string[] = (() => {
  const out: string[] = [];
  for (const v of VERSIONS) for (const s of stepsOf(v)) if (!out.includes(s)) out.push(s);
  return out;
})();

/** A's next step after `step` (null at the end of the up, of the down, of a trap). */
export function nextStep(version: Version, step: string): string | null {
  const writes = WRITES[version];
  const at = writes.indexOf(step);
  if (at >= 0) return at + 1 < writes.length ? writes[at + 1] : null;
  for (const seq of [DOWN_STEPS, TRAP_STEPS.slice(0, 4), TRAP_STEPS.slice(4)] as readonly (readonly string[])[]) {
    const i = seq.indexOf(step);
    if (i >= 0) return i + 1 < seq.length ? seq[i + 1] : null;
  }
  return null;
}

export type OwnerOfA = 'none' | 'T0' | 'T1' | 'T0@server';

/** A's run as it stands after a step: the state's fields, the owner of its lock, its socket dir. */
export interface Snapshot {
  /** Fields in the state (status apart), in the order written; [] = no state file. */
  keys: string[];
  status: string;
  owner: OwnerOfA;
  sock: boolean;
  runDir: boolean;
  /** A's own step stopped (killed) the server. */
  serverStopped: boolean;
}

export function snapshot(version: Version, step: string): Snapshot {
  const writes = WRITES[version];
  let through: string;
  let after: string | null = null;
  if (writes.includes(step)) through = step;
  else {
    after = step;
    through = step.startsWith('down:') ? 'state:status=up' : step.startsWith('trap-before-go:') ? 'state:lock_token' : 'state:db_path';
  }
  const snap: Snapshot = { keys: [], status: '', owner: 'T0', sock: false, runDir: false, serverStopped: false };
  for (const w of writes.slice(0, writes.indexOf(through) + 1)) {
    if (w === 'state:header') {
      snap.keys.push(...HEADER_KEYS);
      snap.status = 'starting';
    } else if (w.startsWith('state:status=')) snap.status = w.slice('state:status='.length);
    else if (w.startsWith('state:')) snap.keys.push(w.slice('state:'.length));
    else if (w === 'mkdir:sock_dir') snap.sock = true;
    else if (w === 'file:run-dir') snap.runDir = true;
    else if (w === 'owner:T1') snap.owner = 'T1';
    else if (w === 'owner:T0@server') snap.owner = 'T0@server';
  }
  if (after !== null) {
    const [phase, what] = after.split(':');
    const order = ['server-stopped', 'child-killed', 'lock-released', 'sock-removed', 'status=failed'];
    const reached = (name: string) => order.indexOf(what) >= order.indexOf(name);
    snap.serverStopped = true;
    if (reached('lock-released')) snap.owner = 'none';
    if (phase !== 'down' && reached('sock-removed')) {
      snap.sock = false;
      snap.runDir = false;
    }
    if (phase !== 'down' && reached('status=failed')) snap.status = 'failed';
  }
  return snap;
}

export type Life = 'alive' | 'gone';

/** The owner as a reader sees it at A's lock. */
export type OwnerSeen =
  | { kind: 'none'; aside: AsideSeen }
  | { kind: 'record'; token: 'T0' | 'T1' | 'C' | 'B'; holder: string; alive: boolean | 'unknown'; why?: string }
  | { kind: 'unreadable'; why: string }
  | { kind: 'corrupt'; why: string };
/** What lies beside a lock with no owner: nothing, a moved-aside record, an unreadable one, or no listing. */
export type AsideSeen =
  | { kind: 'empty' }
  | { kind: 'record'; path: string; token: 'T0' | 'T1'; holder: string; alive: boolean }
  | { kind: 'unknown'; why: string };

const EMPTY: AsideSeen = { kind: 'empty' };

/** The owner of A's lock in a snapshot, as a reader sees it (holder alive from A's life). */
export function ownerSeen(snap: Snapshot, life: Life): OwnerSeen {
  if (snap.owner === 'none') return { kind: 'none', aside: EMPTY };
  if (snap.owner === 'T0') return { kind: 'record', token: 'T0', holder: '<ASHELL>', alive: life === 'alive' };
  return { kind: 'record', token: snap.owner === 'T1' ? 'T1' : 'T0', holder: '<SERVER>', alive: life === 'alive' && !snap.serverStopped };
}

export const LEFTOVER_LINE = 'leftover from an earlier run: <SOCK_A> (run dir <RUN_A>)';
export const keptLine = (lock: string, pid: string): string =>
  `<SOCK_A> is a live run's: its lock ${lock} is held by pid ${pid} under the token it recorded: left alone`;
export const unknownLine = (why: string): string => `cannot tell whether <SOCK_A> is a live run's: ${why}: left alone`;
/** J4: lock_token without lock_dir names no lock; its server alive is not told to be a leftover. */
export const preLine = (server: string): string =>
  unknownLine(`its state has no lock_dir (written before #4683) and its server pid ${server} is alive`);
/** J2: the mark without lock_dir is a broken state, not one to fill from the caller's place. */
export const CORRUPT_STATE_WHY = `its state has state_form=${STATE_FORM} but no lock_dir`;
export const refusedLine = (pid: string): string =>
  `another run holds <LOCK_A> (pid ${pid}, label ${RECORD_LABEL}, since ${RECORD_SINCE}, run dir <RUN_A>)`;
export const NOT_MADE_LINE = '<SOCK_A> was not made by this script: left alone';
/** down's refusal names the holder it judged by (the one read of the owner: team.md §6-2, J3), not a second read. */
export const downRefusedLine = (holder: string): string =>
  `up (pid ${holder}) is still running and holds the lock: wait for it to finish, or stop it, then run down again`;
export const DOWN_KEPT_OTHER_LINE = 'the lock is held by another run (token): this run\'s server is stopped';
export const DOWN_DEFERRED_LINE = 'the lock is kept: its holder (pid <SERVER>) or group is still there, or cannot be told';

/** What leftover_holder answers (LEFTOVER_CLASS): the test holds the code's set of answers to these. */
export type LeftoverClass = 'old' | 'unrecorded' | 'live' | 'gone' | 'free' | 'unknown';

export interface CleanupVerdict {
  cls: LeftoverClass;
  stop: boolean;
  line?: string;
  rc: 0 | 1;
}

const has = (keys: readonly string[], key: string) => keys.includes(key);

/**
 * J1〜J4 for the cleanup: `state` is the state the reader read (after the owner, J3), `owner` what it read
 * at the RECORDED lock (only read when the state carries the mark), `serverAlive` the recorded server.
 */
export function cleanupJudge(state: readonly string[], owner: () => OwnerSeen, serverAlive: boolean | 'unknown'): CleanupVerdict {
  if (!has(state, 'state_form')) {
    if (!has(state, 'lock_token')) return { cls: 'old', stop: true, rc: 0 }; // J4 (L1)
    if (has(state, 'server_pid') && serverAlive === false) return { cls: 'gone', stop: true, rc: 0 };
    return { cls: 'unrecorded', stop: false, line: preLine('<SERVER>'), rc: 1 };
  }
  if (!has(state, 'lock_dir')) return { cls: 'unknown', stop: false, line: unknownLine(CORRUPT_STATE_WHY), rc: 1 };
  const seen = owner();
  const tokens = has(state, 'lock_token') ? ['T0', 'T1'] : ['T0'];
  switch (seen.kind) {
    case 'unreadable':
    case 'corrupt':
      return { cls: 'unknown', stop: false, line: unknownLine(seen.why), rc: 1 };
    case 'record':
      if (!tokens.includes(seen.token)) return { cls: 'free', stop: true, rc: 0 };
      if (seen.alive === true) return { cls: 'live', stop: false, line: keptLine('<LOCK_A>', seen.holder), rc: 0 };
      if (seen.alive === false) return { cls: 'gone', stop: true, rc: 0 };
      return { cls: 'unknown', stop: false, line: unknownLine(seen.why ?? '?'), rc: 1 };
    case 'none': {
      const aside = seen.aside;
      if (aside.kind === 'unknown') return { cls: 'unknown', stop: false, line: unknownLine(aside.why), rc: 1 };
      if (aside.kind === 'record' && tokens.includes(aside.token) && aside.alive) {
        return { cls: 'live', stop: false, line: keptLine(aside.path, aside.holder), rc: 0 };
      }
      return { cls: 'free', stop: true, rc: 0 };
    }
  }
}

export type DownClass = 't1' | 't0-up-alive' | 't0-up-dead' | 'old' | 'other' | 'absent';

/**
 * `down`: reads the owner at the recorded lock (state without the mark: the caller's place, J4 L2), then the
 * state (J3). A live `up` shell holding T0 is not stopped (stop-refused-lock); otherwise the recorded server
 * is stopped and the lock released as the head under the state's tokens — stopped only when the owner
 * then is gone (missing) or under one of the tokens with its holder dead (J1 (iii)).
 */
export function downClass(state: readonly string[], seen: OwnerSeen): DownClass {
  if (seen.kind === 'none') return 'absent';
  if (seen.kind !== 'record') return 'other';
  if (seen.token === 'T1' && has(state, 'lock_token')) return 't1';
  if (seen.token !== 'T0') return 'other';
  if (!has(state, 'lock_token') && seen.holder === '<SERVER>') return 'old';
  return seen.alive === false ? 't0-up-dead' : 't0-up-alive';
}

// ------------------------------------------------------------------ the observation

export type LockSymbol = 'T0' | 'T1' | 'C' | 'B' | 'none' | 'unreadable' | 'no-token';

export interface LeftoverObservation {
  /** B's acquisition ('down' when the actor is a `down`, which takes no lock). */
  b: 'acquired' | 'refused' | 'down';
  /** The lines about A's leftover (placeholders in), in order. */
  said: string[];
  /** status= in A's state afterwards. */
  status: string;
  /** A's socket directory afterwards. */
  sockDir: 'kept' | 'removed' | 'absent';
  /** A's server afterwards ('none' when the state records none). */
  server: 'alive' | 'gone' | 'none';
  /** cleanup_leftovers' return, or down's exit (null when B never got to cleanup). */
  rc: number | null;
  /** The owner of A's lock before the actor and after it (B: before its own release). */
  lockBefore: LockSymbol;
  lockAfter: LockSymbol;
}

const symbolOf = (owner: OwnerOfA): LockSymbol => (owner === 'none' ? 'none' : owner === 'T1' ? 'T1' : 'T0');

// ------------------------------------------------------------------ table X: the writers × the readers (J1〜J3)

/**
 * version × A's step × B's read × A's life × actor.
 *   read: still — A makes no step while B reads; before-owner / after-owner — A makes its next step just
 *         before / just after B reads A's lock's owner; two-before-owner — A makes its next two steps just
 *         before it (lock_token in the state, then the owner T1: N1 is a reader whose two reads straddle
 *         both). The moment is the owner read in the code before and after the fix alike; in the code before
 *         it, "before-owner" falls between B's state read and its owner read
 *   actor: cleanup — B's `up` with its lock elsewhere; down — `down --run-dir <A>` from A's lock place;
 *          down-elsewhere — the same from another lock place
 */
export type Read = 'still' | 'before-owner' | 'two-before-owner' | 'after-owner';
export const READS: readonly Read[] = ['still', 'before-owner', 'two-before-owner', 'after-owner'];

/** The step A stands at once B is done reading (the shadow the test copies in at the read). */
export function stepAfterRead(version: Version, step: string, read: Read): string | null {
  if (read === 'still') return step;
  const one = nextStep(version, step);
  if (read !== 'two-before-owner' || one === null) return one;
  return nextStep(version, one);
}
export type Actor = 'cleanup' | 'down' | 'down-elsewhere';

export interface CrossRow {
  version: Version;
  step: string;
  read: Read;
  life: Life;
  actor: Actor;
}

/** Whether the reader reads A's lock's owner at all (when it does not, A makes no step: such rows are dropped). */
export function readsOwner(row: CrossRow): boolean {
  if (row.actor !== 'cleanup') return true;
  const snap = snapshot(row.version, row.step);
  return snap.runDir && snap.keys.includes('state_form');
}

/** Where `down` reads and releases: the recorded lock, or (no mark) the caller's place. */
const downAtA = (row: CrossRow, state: readonly string[]) => state.includes('lock_dir') || row.actor === 'down';

export function expectedCross(input: Readonly<Record<string, unknown>>): LeftoverObservation {
  const row = input as unknown as CrossRow;
  const now = snapshot(row.version, row.step);
  const then = snapshot(row.version, stepAfterRead(row.version, row.step, row.read) ?? row.step);
  // J3: the owner is read first (before-owner: after A's step), the state after it (after A's step either way)
  const ownerSnap = row.read === 'after-owner' ? now : then;
  const stateSnap = then;
  const alive = row.life === 'alive';
  const serverRuns = (snap: Snapshot) => alive && !snap.serverStopped;
  const serverObs = (killed: boolean): LeftoverObservation['server'] =>
    !then.keys.includes('server_pid') ? 'none' : serverRuns(then) && !killed ? 'alive' : 'gone';
  const sockObs = (removed: boolean): LeftoverObservation['sockDir'] =>
    then.sock && !removed ? 'kept' : now.sock || then.sock ? 'removed' : 'absent';
  const lockBefore = symbolOf(now.owner);

  if (row.actor === 'cleanup') {
    const common = { b: 'acquired' as const, lockBefore, lockAfter: symbolOf(then.owner) };
    if (!now.runDir) return { ...common, said: [], status: then.status, sockDir: sockObs(false), server: serverObs(false), rc: 0 };
    const verdict = cleanupJudge(stateSnap.keys, () => ownerSeen(ownerSnap, row.life), serverRuns(stateSnap));
    if (verdict.stop) {
      return { ...common, said: [LEFTOVER_LINE], status: 'cleaned', sockDir: sockObs(true), server: serverObs(true), rc: 0 };
    }
    return { ...common, said: [verdict.line!], status: then.status, sockDir: sockObs(false), server: serverObs(false), rc: verdict.rc };
  }

  const atA = downAtA(row, stateSnap.keys);
  const seen: OwnerSeen = atA ? ownerSeen(ownerSnap, row.life) : { kind: 'none', aside: EMPTY };
  const cls = downClass(stateSnap.keys, seen);
  if (cls === 't0-up-alive') {
    const holder = seen.kind === 'record' ? seen.holder : '?';
    return { b: 'down', said: [downRefusedLine(holder)], status: 'stop-refused-lock', sockDir: sockObs(false), server: serverObs(false), rc: 1, lockBefore, lockAfter: symbolOf(then.owner) };
  }
  // The recorded server is stopped; the release as the head reads the owner again (A's step made).
  const tokens = stateSnap.keys.includes('lock_token') ? ['T0', 'T1'] : ['T0'];
  const final: OwnerSeen = atA ? ownerSeen({ ...then, serverStopped: true }, row.life) : { kind: 'none', aside: EMPTY };
  let released: 'released' | 'kept' | 'deferred';
  if (final.kind !== 'record') released = 'released';
  else if (!tokens.includes(final.token)) released = 'kept';
  else released = final.alive === false ? 'released' : 'deferred';
  const lockAfter = atA && released === 'released' ? 'none' : symbolOf(then.owner);
  if (released !== 'released') {
    return {
      b: 'down',
      said: [released === 'kept' ? DOWN_KEPT_OTHER_LINE : DOWN_DEFERRED_LINE],
      status: 'stop-refused-lock',
      sockDir: sockObs(false),
      server: serverObs(true),
      rc: 1,
      lockBefore,
      lockAfter,
    };
  }
  // stopped: the socket dir goes when it is this script's (run-dir in it), else it is named and left
  const notMade = then.sock && !then.runDir;
  return {
    b: 'down',
    said: notMade ? [NOT_MADE_LINE] : [],
    status: 'stopped',
    sockDir: sockObs(then.runDir),
    server: serverObs(true),
    rc: 0,
    lockBefore,
    lockAfter,
  };
}

/** The rows of table X that are not made, each with why (the test counts them). */
export const CROSS_DROPPED: readonly { reason: string; when: (row: CrossRow) => boolean }[] = [
  { reason: 'the version makes no such step (read from its cmd_up)', when: (r) => !stepsOf(r.version).includes(r.step) },
  { reason: 'a dead A makes no further step', when: (r) => r.read !== 'still' && r.life === 'gone' },
  { reason: 'nothing follows this step of A (two steps: nothing two steps on)', when: (r) => stepAfterRead(r.version, r.step, r.read) === null },
  {
    reason: 'the cleanup does not read the owner here (no run-dir yet, or a state without the mark): A would not step',
    when: (r) => r.read !== 'still' && !readsOwner(r),
  },
];

// ------------------------------------------------------------------ table C: B's `up` against A's leftover (I2)

/**
 * place: where A's lock and B's lock are.
 *   same-tmpdir — both callers had the same TMPDIR: one place
 *   no-tmpdir   — both called under `env -i`: one place (the default, stood in by a sandbox dir, I5)
 *   split       — A's lock and B's lock are two places (the 11-30 incident: TMPDIR differed)
 * holder: the owner of A's lock is alive / dead.  token: the owner's token is A's (T1) / another run's (C).
 * A is this version at status=up.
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
  const alive = row.holder === 'alive';
  // One place: a live holder keeps B out before anything is cleaned (the acquisition, not the cleanup).
  if (onePlace && alive) {
    return { b: 'refused', said: [refusedLine('<OWNER>')], status: 'up', sockDir: 'kept', server: 'alive', rc: null, lockBefore: before, lockAfter: before };
  }
  // B took a stale lock over when it is the same one: the owner the cleanup reads is then B's.
  const after: LockSymbol = onePlace ? 'B' : before;
  const seen: OwnerSeen =
    after === 'B'
      ? { kind: 'record', token: 'B', holder: '<B>', alive: true }
      : { kind: 'record', token: row.token === 'recorded' ? 'T1' : 'C', holder: '<OWNER>', alive };
  const state = snapshot('this', 'state:status=up').keys;
  const verdict = cleanupJudge(state, () => seen, alive && row.token === 'recorded');
  if (verdict.stop) return { b: 'acquired', said: [LEFTOVER_LINE], status: 'cleaned', sockDir: 'removed', server: 'gone', rc: 0, lockBefore: before, lockAfter: after };
  return { b: 'acquired', said: [verdict.line!], status: 'up', sockDir: 'kept', server: 'alive', rc: verdict.rc, lockBefore: before, lockAfter: after };
}

// ------------------------------------------------------------------ table F: the state's form × what A's lock shows (J1・J2・J4)

/**
 * form: this (the mark) / this-no-lock_dir (the mark without lock_dir: a broken state) / 4288-4683
 * (lock_token, no lock_dir) / pre-4288 (neither). A at status=up; B holds its own lock elsewhere.
 * lock: what A's lock (<LOCK_A>) shows —
 *   held-recorded     the owner under A's token, alive (the server)
 *   unreadable        the owner cannot be read (EACCES)
 *   aside-live        no owner; a moved-aside record (<LOCK_A>.gone-rec-1) of A's token, alive
 *   aside-dead        the same, its holder dead (and the server dead)
 *   aside-unreadable  no owner; the moved-aside record cannot be read
 *   list-unknown      no owner; the directory around <LOCK_A> cannot be listed
 *   corrupt           an owner without pid= / token=
 *   holder-unknown    the owner under A's token, its holder cannot be observed (pid 1: EPERM)
 */
export type StateForm = 'this' | 'this-no-lock_dir' | '4288-4683' | 'pre-4288';
export type LockSeen =
  | 'held-recorded'
  | 'unreadable'
  | 'aside-live'
  | 'aside-dead'
  | 'aside-unreadable'
  | 'list-unknown'
  | 'corrupt'
  | 'holder-unknown';
export const LOCK_SEEN: readonly LockSeen[] = [
  'held-recorded',
  'unreadable',
  'aside-live',
  'aside-dead',
  'aside-unreadable',
  'list-unknown',
  'corrupt',
  'holder-unknown',
];
export const STATE_FORMS: readonly StateForm[] = ['this', 'this-no-lock_dir', '4288-4683', 'pre-4288'];

export interface FormRow {
  form: StateForm;
  lock: LockSeen;
}

export const ASIDE = '<LOCK_A>.gone-rec-1';

/** The state's fields for a form (A at status=up). */
export function formKeys(form: StateForm): string[] {
  const version: Version = form === 'this-no-lock_dir' ? 'this' : form;
  const keys = snapshot(version, 'state:status=up').keys;
  return form === 'this-no-lock_dir' ? keys.filter((k) => k !== 'lock_dir') : keys;
}

/** The owner A's lock shows for a lock value (the token is the form's: T0 held by the server before #4288). */
export function formOwnerSeen(row: FormRow): OwnerSeen {
  const token = row.form === 'pre-4288' ? 'T0' : 'T1';
  switch (row.lock) {
    case 'held-recorded':
      return { kind: 'record', token, holder: '<SERVER>', alive: true };
    case 'unreadable':
      return { kind: 'unreadable', why: 'point=cleanup-owner path=<LOCK_A>/owner errno=EACCES' };
    case 'corrupt':
      return { kind: 'corrupt', why: 'point=cleanup-owner path=<LOCK_A>/owner errno=EINVAL (no pid= or token=)' };
    case 'holder-unknown':
      return { kind: 'record', token, holder: '1', alive: 'unknown', why: 'point=pid path=<LOCK_A>/owner pid=1 errno=EPERM' };
    case 'aside-live':
      return { kind: 'none', aside: { kind: 'record', path: ASIDE, token, holder: '<SERVER>', alive: true } };
    case 'aside-dead':
      return { kind: 'none', aside: { kind: 'record', path: ASIDE, token, holder: '<SERVER>', alive: false } };
    case 'aside-unreadable':
      return { kind: 'none', aside: { kind: 'unknown', why: `point=cleanup-gone-owner path=${ASIDE}/owner errno=EACCES` } };
    case 'list-unknown':
      return { kind: 'none', aside: { kind: 'unknown', why: 'point=cleanup-list path=<LOCK_A_DIR> errno=EACCES' } };
  }
}

/** The server of a row is dead only with aside-dead. */
const formServerAlive = (row: FormRow) => row.lock !== 'aside-dead';

export function formClass(input: Readonly<Record<string, unknown>>): LeftoverClass {
  const row = input as unknown as FormRow;
  return cleanupJudge(formKeys(row.form), () => formOwnerSeen(row), formServerAlive(row)).cls;
}

export function formLockSymbol(row: FormRow): LockSymbol {
  switch (row.lock) {
    case 'held-recorded':
    case 'holder-unknown':
      return row.form === 'pre-4288' ? 'T0' : 'T1';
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
  const verdict = cleanupJudge(formKeys(row.form), () => formOwnerSeen(row), formServerAlive(row));
  const common = { b: 'acquired' as const, lockBefore: lock, lockAfter: lock };
  if (verdict.stop) return { ...common, said: [LEFTOVER_LINE], status: 'cleaned', sockDir: 'removed', server: 'gone', rc: 0 };
  return { ...common, said: [verdict.line!], status: 'up', sockDir: 'kept', server: 'alive', rc: verdict.rc };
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
