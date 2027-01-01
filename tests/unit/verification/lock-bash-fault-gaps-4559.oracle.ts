/**
 * #4559 PR-3c-2 — the oracle of lock-bash-fault-gaps-4559.test.ts: what the rows that close the fault table's gaps
 * (PR-3b's G2・G3・G4・G6・G7 and P3) must answer. Written by hand from the design
 * (docs/design/verify-lock-holder-group-4288.md §2.3–§2.6 for the gate under the lock; machine-lock-generation-4559.md
 * §4 for the generation's fields and gc) and the product's reading named on each table, never from a run: this file
 * imports nothing.
 *
 *   G2  the gate under the lock (verify-run.sh after the lock's section: run_gate_handoff, lock_publish_group,
 *       rga_handoff_fail, lock_handoff_wait) is enumerated, nothing of it left out, and its rows answer as below
 *   G3  every loop of the enumeration (its 97 heads and continues) has a row whose run passes the loop's body twice
 *   G4  the fault table's covers are made by one rule from its (entry × point) rows
 *   G6  the heavy table's columns: stale, reverse, other-record, tries, env, seam
 *   G7  the generated forms: the fields' input forms, the gc's raw rm, the displays (LOCK_HELD_BY, PRODUCT_LOCK_KIND):
 *       one key per arm read from the code
 */

// ------------------------------------------------------------------------------------------- G2

/** The entries of the gate under the lock (the enumeration's, with `handoff`): each has rows, none is left out. */
export const HANDOFF_ENTRIES = ['lock_handoff_wait', 'lock_publish_group', 'rga_handoff_fail', 'run_gate_handoff'] as const;
/** The section's own observation points and the observer each is given to (§2.3 steps 2 and 4, the watchdog, the fail path). */
export const HANDOFF_OWN_POINTS: Readonly<Record<string, string>> = {
  'handoff-group': 'lock_obs_pgid',
  'handoff-watch': 'lock_obs_kill0',
  'handoff-signal': 'lock_obs_mkdir',
  'release-owner': 'lock_obs_owner',
};
/** A raw read of the group (ps, its pgid column) in the section: none (the group is read through lock_obs_pgid, §2.3 step 2). */
export const HANDOFF_RAW_PGID = 0;

export interface GateAnswer {
  status: 'pass' | 'handoff-fail';
  code: '0' | '125';
  /** the stage named on stderr (`machine-lock-handoff-failed <lock> stage=<s>`), null when the gate ran */
  stage: string | null;
}
const PASS: GateAnswer = { status: 'pass', code: '0', stage: null };
const fail = (stage: string): GateAnswer => ({
  status: 'handoff-fail',
  code: '125',
  stage,
});
/**
 * run_gate_handoff's answer when its own point (or its child's) answers `code` (§2.3: any step that fails leaves the gate
 * unstarted, FAIL 125 with the stage; never retried). lock_obs_kill0 answers `alive` only on kill's 0 — an injected errno
 * is gone (ESRCH) or unknown, never alive.
 */
export const GATE_OWN: Readonly<Record<string, (code: string) => GateAnswer>> = {
  // step 2: ps does not confirm the child leads its group
  'handoff-group': () => fail('group'),
  // step 4: the signal — someone made it first (the child withdrew: abort), else it could not be made
  'handoff-signal': (code) => fail(code === 'EEXIST' ? 'abort' : 'signal'),
  // the watchdog: gone ends the watch, unknown polls again; the gate's answer is not the watch's
  'handoff-watch': () => PASS,
  // the child (lock_child_wait): its body is not known alive → it makes the signal itself and withdraws → the body's abort
  'handoff-self': () => fail('abort'),
  // the child's ack not made → it runs nothing → the body finds no ack
  'handoff-ack': () => fail('ack'),
};
/** At a point of lock_hand_off reached in the gate's step 3: the stage lock_hand_off answers is the gate's (ok: it runs). */
export const gateOfHandOff = (stage: string): GateAnswer => (stage === 'ok' ? PASS : fail(stage));
/** At a point after the gate ran (the drain, the release; the watchdog's): the gate's answer stays. */
export const GATE_AFTER: GateAnswer = PASS;
/** rga_handoff_fail (called with `signal`): FAIL 125 with that stage, whatever its release meets. */
export const FAIL_PATH: GateAnswer = fail('signal');
/**
 * r1 M1: the <lock> after a row (held or free). A failed hand-off gives the lock back (rga_handoff_fail, §2.3), and so
 * does the gate's end — but for what the design keeps:
 *  - a `token` failure: the owner on record is not shown to be this run's (§2.3: "not on a token failure"), kept;
 *  - the release's own read of its owner (`release-owner`) that failed or found none: not shown to be its own, kept;
 *  - the release's read of the generation's holder (`holder-read`) unknown (an ENOENT is no holder: given back).
 */
export function lockAfter(point: string, code: string, stage: string | null): 'held' | 'free' {
  if (stage === 'token') return 'held';
  if (point === 'release-owner') return 'held';
  if (point === 'holder-read' && code !== 'ENOENT') return 'held';
  return 'free';
}
/**
 * What the gate's end kept (the <lock> held, or its generation left open: no `end`) is named on stderr (the failed
 * hand-off with its stage, a deferred release, an unknown) — never kept silently. r1 S-1: not asked of two (point,
 * value) pairs only, where the injected value is one the read resolves and nothing failed: the release's owner read
 * absent (not its own: kept, nothing to name) and the `end` link that exists (another wrote the end).
 */
export const KEPT_NAMED = /machine-lock-(?:handoff-failed|undrained|release-deferred|unknown|gone-unreadable)\b/;
export const UNNAMED_KEPT: ReadonlyArray<readonly [string, string]> = [
  ['release-owner', 'ENOENT'],
  ['end-link', 'EEXIST'],
];
export const keptNeedsName = (point: string, code: string): boolean => !UNNAMED_KEPT.some(([p, c]) => p === point && c === code);
/**
 * r1 M2: rga_handoff_fail's scene holds a process in the child's group that does not end by itself. The group lives
 * before the failure (the probe's positive control), is gone after it, before the scene's own clean-up (the failure path
 * stopped the child), and the drain that follows finds it empty at its first step — but where the injected value is the
 * drain's own read of the group failing (`group`, an errno but ESRCH: it cannot judge the group empty, and signals).
 */
/**
 * r3 N3: the scenes' waits for an event (the child's lasting pid, its withdrawal, the group's reaping, the body's seam
 * and the child's read) all came — none ran out of its bound (a run that names one is red as an answer).
 */
export const HANDOFF_WAITS = 'ok';
export const CHILD_BEFORE = 'alive';
export const CHILD_AFTER = 'gone';
export const drainFirst = (point: string, code: string): string => (point === 'group' && code !== 'ESRCH' ? 'term-sent' : 'empty');
/**
 * r1 C-R1: lock_handoff_wait with no go reads its parent (LOCK_SELF_PID, what it adds to lock_child_wait): a live
 * parent is read again and again until the deadline, then the child makes the go itself and withdraws; a dead one
 * withdraws at the first read. Both answer 1 with the go made.
 */
export const WAIT_NO_GO: Readonly<Record<'alive' | 'dead', { result: string; selfReads: (n: number) => boolean }>> = {
  // r2 (1): on the scene's clock (its date answers the count of its calls, the deadline the 3rd) a live parent is read
  // exactly 3 times — the 3rd read's date call is the one at the deadline
  alive: { result: 'rc1 go=made', selfReads: (n) => n === 3 },
  dead: { result: 'rc1 go=made', selfReads: (n) => n === 1 },
};
/**
 * The (entry, point) pairs of the section's entries their scenes do not reach — counted from the discovery runs (every
 * scene of the entry), pinned as the fault table's UNREACHED_FIXED is (a ratchet). r1 C-R2: each with where it is tried
 * — the fault table's entry that reaches it (lock-bash-fault-table-4559), or why none does.
 */
const ACQ_OWNER = "the acquisition's own owner record: lock_acquire / lock_acquire_path / run_lock_acquire / product_lock_acquire";
const TOMB = "a tomb (an owner-less generation past its grace, an own owner not linked): no scene of the fault table (the gaps' seam column passes it)";
const GONE = 'a moved-aside <lock> of its own: lock_release_own_gone';
const RECLAIM = 'a moved-aside <lock> reclaimed: lock_release_own_gone / lock_reclaim_gone';
// r2 S-3: the rmdir of a reclaim is reached by lock_reclaim_gone only (lock_release_own_gone's reclaim stops before it)
const RECLAIM_RMDIR = 'a moved-aside <lock> reclaimed to its end (its rmdir): lock_reclaim_gone';
const RECOVER = "a recovery of a dead holder's generation: lock_recover_only / lock_release_as_head / run_lock_release_as_head / product_lock_recover_only";
// r2 S-3: the listing is an acquisition's or a reclaim's (lock_recover_only reads the owner, it lists nothing)
const LOCK_LIST = "the <lock>'s listing of an acquisition or a reclaim: lock_acquire_path / lock_reclaim_gone / run_lock_acquire / product_lock_acquire";
const LOCK_OWNER = "the <lock>'s owner read of an acquisition or recovery: lock_acquire_path / lock_recover_only / lock_reclaim_gone / run_lock_acquire";
const PID = "a holder's pid judged (a recovery, a release as head): lock_recover_only / lock_release_held / run_lock_release / product_lock_release";
const RELEASE_LIST = "the release's listing of the generation (a head's release): lock_release_as_head / lock_release_held / run_lock_release";
const HOLDER_GROUP = "a generation's record with a group judged: no scene of the fault table either (its G1 ratchet holds it)";
const END = 'the end written after the hand-off (the hand-off itself writes none): lock_release / lock_recover_only / run_lock_release';
const HANDOFF_GEN = "the hand-off's record: lock_hand_off / run_lock_set_pid (rga_handoff_fail runs after it was written)";
export const HANDOFF_UNREACHED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  lock_handoff_wait: {},
  lock_publish_group: {
    'end-link': END,
    'end-tmp': END,
    'gen-owner-link': ACQ_OWNER,
    'gen-owner-tmp': ACQ_OWNER,
    'tomb-link': TOMB,
    'tomb-tmp': TOMB,
  },
  rga_handoff_fail: {
    'beacon-gen-end': RECOVER,
    'gen-owner-link': ACQ_OWNER,
    'gen-owner-tmp': ACQ_OWNER,
    'gone-lstat': GONE,
    'gone-owner': GONE,
    'handoff-gen-link': HANDOFF_GEN,
    'handoff-gen-tmp': HANDOFF_GEN,
    'holder-group': HOLDER_GROUP,
    'lock-list': LOCK_LIST,
    'lock-owner': LOCK_OWNER,
    pid: PID,
    'reclaim-owner': RECLAIM,
    'reclaim-rename': RECLAIM,
    'reclaim-rmdir': RECLAIM_RMDIR,
    'release-list': RELEASE_LIST,
    'tomb-link': TOMB,
    'tomb-tmp': TOMB,
  },
  run_gate_handoff: {
    'beacon-gen-end': RECOVER,
    'gen-owner-link': ACQ_OWNER,
    'gen-owner-tmp': ACQ_OWNER,
    'gone-lstat': GONE,
    'gone-owner': GONE,
    'holder-group': HOLDER_GROUP,
    'lock-list': LOCK_LIST,
    'lock-owner': LOCK_OWNER,
    pid: PID,
    'reclaim-owner': RECLAIM,
    'reclaim-rename': RECLAIM,
    'reclaim-rmdir': RECLAIM_RMDIR,
    'release-list': RELEASE_LIST,
    'tomb-link': TOMB,
    'tomb-tmp': TOMB,
  },
};
/** The entry each hand-off entry hands to on the same scene: the same answer and the same disk. */
export const HANDOFF_SAME_AS: Readonly<Record<string, string>> = {
  lock_publish_group: 'lock_hand_off',
  lock_handoff_wait: 'lock_child_wait',
};

// ------------------------------------------------------------------------------------------- G3

/**
 * The loops of the enumeration (heads and continues), counted when PR-3b sent G3 (94), and the 3 that #4923 added to
 * lib.sh (tmux_await's while, tmux_client_left's while and continue).
 */
export const LOOP_COUNT = 97;
/** A loop is exercised by a row that passes its body at least twice (a bound reached, or a stale entry skipped). */
export const LOOP_MIN_BODY = 2;
export interface LoopTicks {
  id: string;
  ticks: ReadonlyMap<string, number>;
}
/**
 * The loop items no row exercises: a head (`loop`) needs a row with its body passed ≥ LOOP_MIN_BODY times; a `continue`
 * needs a row that ran it and passed its loop's body ≥ LOOP_MIN_BODY times.
 */
export function loopGaps(
  items: ReadonlyArray<{
    file: string;
    line: number;
    kind: 'loop' | 'continue';
    head: number;
  }>,
  runs: readonly LoopTicks[],
): string[] {
  const out: string[] = [];
  for (const it of items) {
    const h = `H${it.file}:${it.head}`;
    const c = `C${it.file}:${it.line}`;
    const ok = runs.some((r) => (r.ticks.get(h) ?? 0) >= LOOP_MIN_BODY && (it.kind === 'loop' || (r.ticks.get(c) ?? 0) >= 1));
    if (!ok) out.push(`${it.file}:${it.line} ${it.kind} (head ${it.head})`);
  }
  return out;
}

// ------------------------------------------------------------------------------------------- G4

/**
 * The rule of the fault table's covers: a row (entry × point) covers every item of the contract's table (but a static
 * one) whose text names the point — the point's name as a word of the text (`gen-realpath`, `beacon-gen-end` …).
 */
export function coversByRule(
  items: ReadonlyArray<{ id: string; kind: string; text: string }>,
  rows: ReadonlyArray<{ entry: string; point: string }>,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const r of rows) {
    const re = new RegExp(`(?:^|[^a-z0-9-])${r.point.replace(/-/g, '\\-')}(?![a-z0-9-])`);
    const covers = items.filter((i) => i.kind !== 'static' && re.test(i.text)).map((i) => i.id);
    if (covers.length) out[`${r.entry} ${r.point}`] = [...new Set([...(out[`${r.entry} ${r.point}`] ?? []), ...covers])].sort();
  }
  return out;
}

// ------------------------------------------------------------------------------------------- G6

/** The heavy table's columns (PR-3b's G6), each with what it is compared with. */
export const HEAVY_COLUMNS = {
  // a done ticket and another writer's old tmp beside the scene: the bash answers as the JS on the same disk
  stale: 'js',
  // the holding's hand-off record older than its owner (the reverse of the hand-off order): as the JS
  reverse: 'js',
  // the holding continued by a record of another token: as the JS
  'other-record': 'js',
  // every read of the point fails (the loops run to their bound): as the JS with every read failing
  tries: 'js',
  // shasum taken out (the env axes' fake commands, PR-3c-1): as the same row with the machine's commands
  env: 'default',
  // stopped at a seam (lock_gen_seam) and let go: as the run that was not stopped
  seam: 'default',
} as const;
export type HeavyColumn = keyof typeof HEAVY_COLUMNS;
/**
 * The tries column on a row the JS has no pair for (a bash-only rule): every read of the point failing, the entry fails
 * closed — nothing claimed (not acquired / released / recovered) and the point and errno named.
 */
export const TRIES_CLAIMED = /^(?:acquired|released|recovered|rc0)$/;
export const triesFailClosed = (result: string, unknown: string | null, point: string, code: string): boolean =>
  !TRIES_CLAIMED.test(result) && unknown === `${point} ${code}`;
/** The seams of the enumeration (lock_gen_seam's stages), every one stopped at by a row of the seam column. */
export const SEAM_COUNT = 28;
/** The columns that change a holding's records apply to the scenes with a holding (a dead holder D); the others to every paired scene. */
export const HOLDING_COLUMNS: readonly HeavyColumn[] = ['reverse', 'other-record'];

// ------------------------------------------------------------------------------------------- G7

/** The generation's fields (lock_gen_fields_shape_ok): one form per arm of its value and object, read by bash and the JS alike. */
export const FIELDS_ARMS: Readonly<Record<string, { text: string; ok: boolean }>> = {
  string: { text: '{"phase":"merge"}', ok: true },
  number: { text: '{"n":-1.5e3}', ok: true },
  true: { text: '{"b":true}', ok: true },
  false: { text: '{"b":false}', ok: true },
  null: { text: '{"b":null}', ok: true },
  empty: { text: '{ }', ok: true },
  pairs: { text: '{"a":"x", "b":1,"c":"q\\"r"}', ok: true },
};
/**
 * Forms outside the arms: bash reads them unknown (EINVAL). Where the JS reads one (a nested value, an array), the
 * difference is the code's (verify-run.sh lock_gen_fields_shape_ok: "stricter than the JS: not recovered, never taken on
 * a misread").
 */
export const FIELDS_OUTSIDE: Readonly<Record<string, { text: string; js: boolean }>> = {
  'bad-closed': { text: '{bad}', js: false },
  'bad-open': { text: '{bad', js: false },
  nested: { text: '{"a":{"b":1}}', js: true },
  array: { text: '[]', js: true },
  'null-text': { text: 'null', js: false },
};

/** The gc's raw rm (lock_gen_collect): one per removal, each failure named with what is left (S27.gc-fail-named). */
export const GC_RM_ARMS: Readonly<Record<string, RegExp>> = {
  generation: /verify-run: machine-lock-gen-gc-failed \S+\.gen\/g000000000001 \(a generation below the largest is left\)/,
  tmp: /verify-run: machine-lock-gen-gc-failed \S+\.gen\.tmp\/\S+ \(an old tmp is left\)/,
};

/**
 * lock_acquire_path's LOCK_HELD_BY, one per arm (the poll's precedence: the <lock>'s record, its group, a record of
 * another codec, the generation's holder, the ticket ahead, a moved-aside record, an owner-less generation, an unknown).
 * `js`: the JS's heldBy on the same disk (machine-lock-sync.mjs heldBy) — the same text (paths aside), or its own form.
 */
export const HELD_BY_ARMS: Readonly<Record<string, { display: RegExp; js: 'same' | RegExp }>> = {
  owner: { display: /^pid \d+ on \S+$/, js: 'same' },
  pgid: { display: /^pid \d+ on \S+ \(pgid \d+\)$/, js: 'same' },
  // a <lock> record of the key=value codec read by a shell of that codec (machine-lock.sh), no generation: as the JS of that codec
  seen: { display: /^pid \d+ on \S+$/, js: 'same' },
  'gen-holder': { display: /^pid \d+ on \S+$/, js: 'same' },
  ticket: {
    display: /^queue ticket \S+\/000000000001 \(pid \d+ on \S+\)$/,
    js: 'same',
  },
  'ticket-unreadable': {
    display: /^queue ticket \S+\/000000000001 \(unreadable\)$/,
    js: 'same',
  },
  'gone-pending': {
    display: /^restore pending: \S+\.lock\.gone-\S+(?: unreadable)?$/,
    js: 'same',
  },
  'gen-pending': {
    display: /^restore pending: an owner-less generation \S+$/,
    js: 'same',
  },
  unknown: {
    display: /^unknown point=[a-z0-9-]+ path=\S+ errno=[A-Z]+$/,
    js: /^unknown [a-z0-9-]+ \S+ [A-Z]+$/,
  },
};
/** product_lock_kind (lib.sh): its precedence, one kind per arm. */
export const KIND_ARMS = ['eperm', 'unk', 'queue', 'corrupt', 'tmp', 'host', 'aside', 'rec', 'taking'] as const;
