/**
 * #4559 PR-3c-1 — the oracle of lock-env-axes-4559.test.ts: the environment's axes of the lock's bash, the arms of
 * each, the rows run (the default, one axis away from it, and every pair of date × pgid) × the four representative
 * scenes, and the answer of each row. Written by hand from the product's reading (the functions named below) and
 * the design (docs/design/machine-lock-generation-4559.md; machine-lock-owner-atomic-4288.md F65), never from a run:
 * this file imports nothing.
 *
 * The axes are the environment's commands the lock's bash calls (I-E2): the census of
 * `.claude/skills/cmate-verify/scripts/verify-run.sh` (its lock section), `scripts/lib/machine-lock.sh`,
 * `scripts/uat/run-lock.sh` and `scripts/agent-health/product/lib.sh` (the `.agents` copy is not a source: it is
 * pinned to the core by its own test) finds exactly the commands of COMMAND_AXIS, and their axes are exactly the
 * keys of AXES. A new environment's command (an `uname`) is a command without an axis: red until it has one.
 */

export type Scene = 'acquire' | 'release' | 'reap' | 'handoff';
export const SCENES: readonly Scene[] = ['acquire', 'release', 'reap', 'handoff'];

/**
 * The arms of every axis (the first is the default). What each arm is on a machine:
 *   date      ms: GNU date (`+%s%3N` prints milliseconds; `-d` parses and prints) — sec: BSD date (`%3N` prints
 *             `3N`, lock_now_ms falls back to seconds * 1000; `-j -f` parses, `-r` prints)
 *   stat      gnu: `stat -c` answers — bsd: `-c` is an illegal option, `-f` answers (lock_obs_stat tries -c first)
 *   pgid      group: `ps -o pgid=` answers the group the process leads — one: a container whose processes are all
 *             in group 1
 *   hostname  short: a name without a dot — dotted: a fully qualified one (the records' host is whatever it prints)
 *   hash      both: shasum and sha256sum (lock_obs_hash runs shasum first) — shasum alone — sha256sum alone
 *   realpath  present (the only arm here: a machine without it — macOS 12 and before — takes no lock, by design
 *             (PR-3b: `machine-lock-unknown point=gen-realpath`); that row is S05 of lock-bash-generation-table-4559)
 */
export const AXES = {
  date: ['ms', 'sec'],
  stat: ['gnu', 'bsd'],
  pgid: ['group', 'one'],
  hostname: ['short', 'dotted'],
  hash: ['both', 'shasum', 'sha256sum'],
  realpath: ['present'],
} as const;
export type Axis = keyof typeof AXES;
export const AXIS_NAMES = Object.keys(AXES) as Axis[];
export type ArmsRow = { [A in Axis]: (typeof AXES)[A][number] };
export const NEUTRAL: ArmsRow = { date: 'ms', stat: 'gnu', pgid: 'group', hostname: 'short', hash: 'both', realpath: 'present' };

/**
 * The environment's command → its axis (I-E2). `ps` is the pgid axis: the group (`-o pgid=`) is the column whose answer
 * differs by machine in the lock (a container's 1). It is read in several places — verify-run.sh's lock_obs_pgid and
 * run_gate_attempt's raw `ps -o pgid= -p`, scripts/uat/run-lock.sh's own group (`ps -o pgid= -p $$`),
 * scripts/agent-health/product/lib.sh's proc_pgid and the runner's `ps -U … -o pid=,pgid=,command=` — and the scenes
 * here run lock_obs_pgid (run-lock.sh's and lib.sh's reads have no scene in this table). `-o lstart=` / `-o etime=` /
 * `-o stat=` print the same columns on procps and BSD and go to the machine's ps through the fake.
 */
export const COMMAND_AXIS: Readonly<Record<string, Axis>> = {
  date: 'date',
  stat: 'stat',
  ps: 'pgid',
  hostname: 'hostname',
  shasum: 'hash',
  sha256sum: 'hash',
  realpath: 'realpath',
};

/**
 * The words the census looks for at a command's place: the commands whose presence, dialect or answer differs by
 * machine. One found that COMMAND_AXIS does not name is a command without an axis.
 */
export const ENV_WORDS: readonly string[] = [
  ...Object.keys(COMMAND_AXIS),
  'uname',
  'sysctl',
  'getconf',
  'sw_vers',
  'nproc',
  'lsb_release',
  'readlink',
  'md5',
  'md5sum',
  'sha1sum',
  'openssl',
  'gdate',
  'gstat',
  'greadlink',
  'locale',
  'tty',
  'whoami',
  'logname',
];

/** The rows run: one axis away from the default (7 with it), and every pair of date × pgid (one more: sec × one). */
export function keptCombo(row: ArmsRow): boolean {
  const off = AXIS_NAMES.filter((a) => row[a] !== NEUTRAL[a]);
  return off.length <= 1 || off.every((a) => a === 'date' || a === 'pgid');
}
export const KEPT_COMBOS = 8;
export const ROW_COUNT = KEPT_COMBOS * SCENES.length;

/**
 * The axes each scene's bash reaches (an arm line runs), from the product:
 *   every scene      hostname — `LOCK_HOST=$(hostname …)` when the section loads; realpath — lock_gen_chain resolves
 *                    the lock's parent and the root (lock_obs_realpath); date — lock_now_ms (the ticket's deadline)
 *   acquire          a path lock (lock_acquire_path of `<base>/other/x.lock`): the by-path chain hashes its name
 *                    (lock_obs_hash: hash); a stale entry in the chain's `.tmp` is stat'ed by lock_gen_collect
 *                    (gen-tmp-lstat: stat) and removed
 *   release          the same path lock taken then released by machine-lock.sh's lock_release_held: hash
 *   reap             a named lock under the root (no hash) whose generation's kv record is a live pid with another
 *                    lstart and an old started_at (machine_lock_pid_identity: `ps -o lstart=` / `-o etime=` through
 *                    the fake ps, started_at read by date -j -f / date -d): reused, so the next generation is taken
 *   handoff          a named lock taken, then the caller's way (verify-run.sh run_gate_handoff): the child is used
 *                    as a group only when lock_obs_pgid (`ps -o pgid=`) says it leads its own group (else stage group,
 *                    nothing handed), then lock_publish_group → lock_hand_off to that group: pgid
 */
export const REACHED: Readonly<Record<Scene, readonly Axis[]>> = {
  acquire: ['date', 'stat', 'hostname', 'hash', 'realpath'],
  release: ['date', 'hostname', 'hash', 'realpath'],
  reap: ['date', 'hostname', 'realpath'],
  handoff: ['date', 'pgid', 'hostname', 'realpath'],
};

/** The scene's answer on the default arms. */
export const DEFAULT_ANSWER: Readonly<Record<Scene, Record<string, string | number | boolean | null>>> = {
  /** taken (rc 0), the first generation is the holder's, its record names this host, the stale tmp entry is gone */
  acquire: { rc: 0, holder: 'g000000000001', host: 'self', staleTmp: 'removed' },
  /** taken and released: the <lock> is gone, the generation ended `released` */
  release: { rc: 0, release: 'released', beacon: false, end: 'released' },
  /** the reused pid's generation ended dead, the next generation is the taker's */
  reap: { holder: 'g000000000002', end1: 'dead' },
  /** handed to the child's group: owner.h1 in the generation, the <lock>'s record names the group */
  handoff: { rc: 0, stage: 'ok', h: 1, beaconPgid: 'child' },
};

/**
 * The rows whose answer differs from the default's, each with its reason (the only ones):
 *   pgid one × handoff — in a container every process is in group 1, so `ps -o pgid=` of the child does not name the
 *   child: the caller (verify-run.sh run_gate_handoff, as run-lock.sh's run_lock_set_pid) stops at stage group before
 *   lock_hand_off — nothing is handed (no owner.h1, the <lock>'s record keeps the holder's, without a pgid).
 * (date sec does not differ here: the fake clock does not cross a second's edge within a scene, so the identity's
 * before / after reads are in one second; an observation across the edge is unknown at budget 0 — F65 — and that
 * row is S43's of lock-bash-generation-table-4559, with lock_now_ms fixed.)
 */
export const DIFFERS: readonly { when: (row: ArmsRow, scene: Scene) => boolean; answer: Record<string, string | number | boolean | null>; reason: string }[] = [
  {
    when: (row, scene) => row.pgid === 'one' && scene === 'handoff',
    answer: { rc: 0, stage: 'group', h: 0, beaconPgid: 'none' },
    reason: 'pgid 1 is not the child: the caller stops at stage group before lock_hand_off (run_gate_handoff, run_lock_set_pid)',
  },
];

/** The fake commands a scene calls (the calls file), on its arms. */
export function calledOf(row: ArmsRow, scene: Scene): string[] {
  const reached = REACHED[scene];
  const called = new Set<string>(['date', 'hostname', 'realpath']);
  if (reached.includes('stat')) called.add('stat');
  if (reached.includes('pgid') || scene === 'reap') called.add('ps');
  if (reached.includes('hash')) called.add(row.hash === 'sha256sum' ? 'sha256sum' : 'shasum');
  return [...called].sort();
}

/** The arm whose line ran on each axis ('-': none of the axis's lines). `both` runs shasum's line. */
export function armsOf(row: ArmsRow, scene: Scene): Record<Axis, string> {
  const out = {} as Record<Axis, string>;
  for (const a of AXIS_NAMES) {
    const arm: string = row[a];
    out[a] = REACHED[scene].includes(a) ? (a === 'hash' && arm === 'both' ? 'shasum' : arm) : '-';
  }
  return out;
}

export interface Obs {
  answer: Record<string, string | number | boolean | null>;
  arms: Record<Axis, string>;
  called: string[];
  strays: string[];
}

export function envAxesOracle(row: ArmsRow, scene: Scene): Obs {
  const differ = DIFFERS.find((d) => d.when(row, scene));
  return { answer: { ...(differ ? differ.answer : DEFAULT_ANSWER[scene]) }, arms: armsOf(row, scene), called: calledOf(row, scene), strays: [] };
}

/** The oracle as the table's mouth calls it: a row of the axes and `scene`. */
export function envAxesTableOracle(row: Readonly<Record<string, unknown>>): Obs {
  const arms = {} as Record<Axis, string>;
  for (const a of AXIS_NAMES) arms[a] = String(row[a]);
  return envAxesOracle(arms as ArmsRow, row.scene as Scene);
}
