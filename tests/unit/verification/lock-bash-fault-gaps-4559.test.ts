/**
 * #4559 PR-3c-2 — the rows that close the bash fault table's gaps (PR-3b's G2・G3・G4・G6・G7, and P3).
 *
 * The expectations are the oracle's (lock-bash-fault-gaps-4559.oracle.ts, which imports nothing); the scenes and runs
 * are lock-bash-fault-gaps-4559.ts / lock-bash-fault-loops-4559.ts on the fault table's runner. Each table has its
 * negative: a change of the code or of the table it reads (made on a copy, never the tree) turns it red.
 *
 *   G2  the gate under the lock (verify-run.sh after the lock's section) enumerated, nothing excluded, its rows judged
 *   G3  every loop of the enumeration passed twice by a scene (on an instrumented copy)
 *   G4  the fault table's covers made by the rule from its (entry × point) rows
 *   G6  the heavy table's columns (CM_LOCK_FAULT_TABLE_FULL=1); their statics here
 *   G7  the forms generated from the code's arms: fields, the gc's raw rm, LOCK_HELD_BY, PRODUCT_LOCK_KIND
 *   P3  disk:other counted; the census compared on every path; F4's points read per line; the enumeration's users
 *       read without git, an empty answer red
 *
 * Temporary roots only (os.tmpdir()); every child a scene starts is stopped in it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { enumerate, ENUM_FILES, HANDOFF_SECTION, usersOf } from './lock-bash-fault-enum-4559';
import {
  COLUMN_SCENES,
  envColumn,
  fieldsArms,
  fieldsReads,
  gcRmArms,
  gcScene,
  entryOf,
  HANDOFF_ENUM,
  LASTING,
  WAIT_DEADLINE,
  HANDOFF_SCENES,
  handoffDiscovery,
  handoffRows,
  heldByArms,
  heldByRun,
  kindArms,
  kindRun,
  liveProcess,
  PAIRED,
  runAtSeam,
  runHandoff,
  runJsEvery,
  seamScenes,
  seamsOf,
  seamsReached,
} from './lock-bash-fault-gaps-4559';
import {
  FAIL_PATH,
  FIELDS_ARMS,
  FIELDS_OUTSIDE,
  GATE_AFTER,
  GATE_OWN,
  gateOfHandOff,
  GC_RM_ARMS,
  HANDOFF_ENTRIES,
  HANDOFF_OWN_POINTS,
  HANDOFF_RAW_PGID,
  HANDOFF_SAME_AS,
  HANDOFF_UNREACHED,
  HEAVY_COLUMNS,
  HELD_BY_ARMS,
  HOLDING_COLUMNS,
  KEPT_NAMED,
  KIND_ARMS,
  LOOP_COUNT,
  loopGaps,
  coversByRule,
  keptNeedsName,
  lockAfter,
  CHILD_AFTER,
  HANDOFF_WAITS,
  CHILD_BEFORE,
  drainFirst,
  WAIT_NO_GO,
  triesFailClosed,
  SEAM_COUNT,
  type GateAnswer,
  type LoopTicks,
} from './lock-bash-fault-gaps-4559.oracle';
import { instrumentedCopy, loopItems, LOOP_SCENES, runLoopScene } from './lock-bash-fault-loops-4559';
import {
  BASH_SCENARIOS,
  DEAD,
  discoverySpec,
  ENUM,
  enumFileTexts,
  judgeRow,
  noAbsentObservers,
  noAbsentPoints,
  POINT_CALL,
  observedComponents,
  REPO,
  resolvedRun,
  unionReach,
  ruleOf,
  runBashScene,
  runJsScene,
  sameAnswer,
  summaryOf,
  type FaultRow,
  type Run,
} from './lock-bash-fault-rows-4559';
import { censusDiff, faultCoverSource, faultRowCovers } from './lock-bash-fault-table-4559';
import { loadItems, matchItems } from './lock-bash-generation-items-4559';

const FULL = process.env.CM_LOCK_FAULT_TABLE_FULL === '1';
const text = (rel: string): string => fs.readFileSync(path.join(REPO, rel), 'utf8');
const temps: string[] = [];
const tempDir = (tag: string): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `lock-bash-fault-gaps-${tag}-`));
  temps.push(d);
  return d;
};
afterAll(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});
/** run-lock's lock outside the lock root (its chain named by the path: hashed under by-path/). */
const outsideRoot = (base: string): Record<string, string> => {
  fs.mkdirSync(path.join(base, 'run'), { recursive: true });
  return { CM_RUN_LOCK_DIR: path.join(base, 'run', 'x.lock') };
};
/** supervisor.lock's base outside the lock root (the same). */
const outsideProduct = (base: string): Record<string, string> => {
  fs.mkdirSync(path.join(base, 'product'), { recursive: true });
  return { PRODUCT_BASE: path.join(base, 'product') };
};
/** rga_handoff_fail's probes (`child0=… child=… drain=…` after the answer). */
const rgaProbe = (r: Run): { child0: string; child: string; drain: string } => ({
  child0: /\bchild0=(\S+)/.exec(r.result)?.[1] ?? '?',
  child: /\bchild=(\S+)/.exec(r.result)?.[1] ?? '?',
  drain: /\bdrain=(\S+)/.exec(r.result)?.[1] ?? '?',
});
/** r3 N3: the scene's `waits=` (ok, or the waits for an event that ran out of their bound). */
const waitsOf = (r: Run): string => /\bwaits=(\S+)/.exec(r.result)?.[1] ?? '?';
/** The gate's answer read from a run: `R=<status> <code> <held|free>` and the stage stderr names. */
const gateOf = (r: Run): GateAnswer & { held: boolean } => {
  const [status, code, h] = r.result.split(' ');
  return {
    status: status as GateAnswer['status'],
    code: code as GateAnswer['code'],
    stage: /machine-lock-handoff-failed \S+ stage=(\S+)/.exec(r.err)?.[1] ?? null,
    held: h === 'held',
  };
};

// ------------------------------------------------------------------------------------------- G2

describe('#4559 PR-3c-2 G2: the gate under the lock', () => {
  const e = HANDOFF_ENUM();
  const [from, to] = (() => {
    const lines = text(ENUM_FILES.core).split('\n');
    return [lines.findIndex((l) => l.startsWith(HANDOFF_SECTION.from)) + 1, lines.findIndex((l) => l.startsWith(HANDOFF_SECTION.to)) + 1];
  })();
  const inSection = (line: number): boolean => line >= from && line < to;
  const coreBase = path.basename(ENUM_FILES.core);

  it('the section is found and its entries are enumerated, each with sites', () => {
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    for (const entry of HANDOFF_ENTRIES) expect(e.rows.find((r) => r.entry === entry)?.sites.length ?? 0, entry).toBeGreaterThan(0);
  });

  it("the section's own points: every observer call of the section is a site (nothing excluded), each given its observer", () => {
    const lines = text(ENUM_FILES.core).split('\n');
    const calls: string[] = [];
    for (let i = from; i < to; i++)
      for (const m of lines[i - 1].matchAll(/\b(lock_obs_[a-z0-9_]+)[ \t]+([a-z][a-z0-9-]*)\b/g))
        if (!lines[i - 1].trim().startsWith('#')) calls.push(`${i} ${m[2]}`);
    const sites = e.sites.filter((s) => path.basename(s[0]) === coreBase && inSection(s[1])).map((s) => `${s[1]} ${s[3]}`);
    expect(new Set(sites)).toEqual(new Set(calls));
    const own = Object.fromEntries(e.sites.filter((s) => path.basename(s[0]) === coreBase && inSection(s[1])).map((s) => [s[3], e.siteOps.get(s.join('|'))]));
    expect(own).toEqual(HANDOFF_OWN_POINTS);
  });

  it('the raw points of the section (kill, mkdir, a raw group read) are listed, none excluded', () => {
    const raw = e.raw.filter((r) => path.basename(r[0]) === coreBase && inSection(r[1]));
    expect(raw.filter((r) => r[3] === 'ps-pgid')).toHaveLength(HANDOFF_RAW_PGID);
    // the section's raw kills (the gate's group stopped, the watchdog) are each a listed raw site
    const kills = text(ENUM_FILES.core)
      .split('\n')
      .map((l, i) => [i + 1, l] as const)
      .filter(([n, l]) => inSection(n) && !l.trim().startsWith('#') && /(?:^|[;&|(\s])kill\s/.test(l))
      .map(([n]) => n);
    expect(raw.filter((r) => r[3] === 'kill').map((r) => r[1])).toEqual(kills);
  });

  it('negative: a point added to the section is a site of its entry (enumerated, not excluded)', () => {
    const src = text(ENUM_FILES.core).replace(
      'lock_publish_group() { # <lock-path> <T0> <G>\n',
      'lock_publish_group() { # <lock-path> <T0> <G>\n  lock_obs_mkdir handoff-extra "$1.x" >/dev/null\n',
    );
    const x = enumerate(REPO, { [ENUM_FILES.core]: src }, { handoff: true });
    expect(x.rows.find((r) => r.entry === 'lock_publish_group')?.sites.map((s) => s[3])).toContain('handoff-extra');
    expect(x.raw.length).toBe(e.raw.length);
  });

  const discovered = Object.fromEntries(Object.keys(HANDOFF_SCENES).map((name) => [name, runHandoff('self', name, handoffDiscovery())]));
  it('the unreached points of each entry (over all its scenes) are the pinned ones, each with where it is tried', () => {
    const now: Record<string, string[]> = {};
    for (const entry of HANDOFF_ENTRIES) {
      const row = e.rows.find((r) => r.entry === entry);
      const scenes = Object.keys(HANDOFF_SCENES).filter((n) => entryOf(n) === entry);
      now[entry] = [...new Set((row?.sites ?? []).map((s) => s[3]))].filter((p) => !scenes.some((n) => discovered[n].reach.has(p))).sort();
    }
    // a ratchet: a new one is red, one reached is red to take out
    expect(now).toEqual(Object.fromEntries(Object.entries(HANDOFF_UNREACHED).map(([k, v]) => [k, Object.keys(v).sort()])));
    for (const v of Object.values(HANDOFF_UNREACHED)) for (const why of Object.values(v)) expect(why.trim().length).toBeGreaterThan(0);
  });
  it("r2 S-3: each reason's entries of the fault table reach its point (their discovery runs)", () => {
    const wrong: string[] = [];
    for (const v of Object.values(HANDOFF_UNREACHED))
      for (const [point, why] of Object.entries(v))
        for (const name of why.match(/\b[a-z][a-z0-9_]*\b/g) ?? [])
          if (BASH_SCENARIOS[name] && !resolvedRun(name).reach.has(point)) wrong.push(`${point}: ${name}`);
    expect([...new Set(wrong)]).toEqual([]);
  });

  // the rows: every (point, value) each scene's discovery run reaches, at k = 1 — their number is the sum over the
  // scenes of the values (handoffValues: EIO, the observer's arms, the independent values) of each point reached
  const rows = Object.keys(HANDOFF_SCENES)
    .sort()
    .flatMap((name) => handoffRows(name, discovered[name].reach));
  it('every entry has rows', () => {
    for (const entry of HANDOFF_ENTRIES) expect(rows.filter((r) => entryOf(r.entry) === entry).length, entry).toBeGreaterThan(0);
  });
  const referenceReach = runHandoff('reference', 'lock_hand_off', handoffDiscovery()).reach;
  /** the oracle's answer of a run_gate_handoff row */
  const gateWant = (point: string, code: string, spec: string): GateAnswer => {
    if (GATE_OWN[point]) return GATE_OWN[point](code);
    if (referenceReach.has(point)) return gateOfHandOff(runHandoff('reference', 'lock_hand_off', spec).result);
    return GATE_AFTER;
  };
  /** A row's failures (empty: it holds) — the one judgement of the rows and of the negatives' mutated copies. */
  const judgeG2 = (name: string, point: string, code: string, b: Run): string[] => {
    const out: string[] = [];
    const spec = `${point}#1=${code}`;
    // no child left, no temporary left (I10)
    const kids = b.kidsLeft ?? ['(not read)'];
    if (kids.length) out.push(`kids left ${kids.join(',')}`);
    if (b.tmpLeft.length) out.push(`tmp left ${b.tmpLeft.join(',')}`);
    const entry = entryOf(name);
    if (entry === 'run_gate_handoff' || entry === 'rga_handoff_fail') {
      const got = gateOf(b);
      const want = entry === 'rga_handoff_fail' ? FAIL_PATH : gateWant(point, code, spec);
      const answer = { status: got.status, code: got.code, stage: got.stage };
      if (JSON.stringify(answer) !== JSON.stringify(want)) out.push(`answer ${JSON.stringify(answer)} not ${JSON.stringify(want)}`);
      // M1: the <lock> held or free as the oracle says
      const lock = lockAfter(point, code, got.stage);
      if ((got.held ? 'held' : 'free') !== lock) out.push(`the <lock> ${got.held ? 'held' : 'free'}, not ${lock}`);
      // what the end kept (the <lock>, an open generation) is named — but for the two (point, value) pairs (S-1)
      const kept = got.held || summaryOf(b.disk).some((d) => / open$/.test(d));
      if (kept && keptNeedsName(point, code) && !KEPT_NAMED.test(b.err)) out.push('kept, not named');
      if (waitsOf(b) !== HANDOFF_WAITS) out.push(`waits ${waitsOf(b)}`);
      if (entry === 'rga_handoff_fail') {
        // M2: the child's lasting group alive before, gone after the failure (before the scene's clean-up), the drain's first step
        const x = rgaProbe(b);
        if (x.child0 !== CHILD_BEFORE) out.push(`child0 ${x.child0}`);
        if (x.child !== CHILD_AFTER) out.push(`child ${x.child} after the failure`);
        if (x.drain !== drainFirst(point, code)) out.push(`drain ${x.drain}, not ${drainFirst(point, code)}`);
      }
      return out;
    }
    const ref = runHandoff('reference', name.replace(entry, HANDOFF_SAME_AS[entry]), spec);
    if (b.result !== ref.result) out.push(`answer ${b.result} not ${ref.result}`);
    if (JSON.stringify(summaryOf(b.disk)) !== JSON.stringify(summaryOf(ref.disk))) out.push('disk differs');
    return out;
  };
  it.each(rows.map((r) => [`${r.entry} ${r.point}#1=${r.code}`, r] as const))('%s', (_t, r) => {
    expect(judgeG2(r.entry, r.point, r.code, runHandoff('self', r.entry, `${r.point}#1=${r.code}`))).toEqual([]);
  });

  it('M2 positive control: the probe reads the lasting child (the pid of its long sleep) alive before the failure', () => {
    expect(rgaProbe(discovered.rga_handoff_fail).child0).toBe('alive');
  });
  it('r2 C-N2: the positive control is red on the scene without its lasting child (its long sleep taken out)', () => {
    const scene = HANDOFF_SCENES.rga_handoff_fail;
    expect(scene.bash.includes(LASTING)).toBe(true);
    const b = runBashScene({ ...scene, bash: scene.bash.replace(LASTING, ':') }, handoffDiscovery());
    expect(rgaProbe(b).child0).not.toBe('alive');
  });
  it('r2 (1): the no-go scenes read their deadline on their own clock (WAIT_DEADLINE calls of date)', () => {
    expect(WAIT_DEADLINE).toBe(3);
  });
  /** C-R1: lock_handoff_wait with no go, its parent alive or dead (discovery: every read counted) */
  const judgeWait = (variant: 'alive' | 'dead', b: Run): string[] => {
    const out: string[] = [];
    if (b.result !== WAIT_NO_GO[variant].result) out.push(`answer ${b.result}`);
    if (!WAIT_NO_GO[variant].selfReads(b.reach.get('handoff-self') ?? 0)) out.push(`handoff-self read ${b.reach.get('handoff-self') ?? 0} times`);
    return out;
  };
  it.each(['alive', 'dead'] as const)('C-R1: no go, the parent %s — read as the oracle says', (variant) => {
    expect(judgeWait(variant, discovered[`lock_handoff_wait:${variant}`])).toEqual([]);
  });

  /** a copy of verify-run.sh with `edits` made (each must change it), read through CM_T_REPO */
  const mutant = (tag: string, edits: ReadonlyArray<readonly [string, string]>): string => {
    const repo = tempDir(`mut-${tag}`);
    let src = text(ENUM_FILES.core);
    for (const [a, b] of edits) {
      expect(src.includes(a), a).toBe(true);
      src = src.replace(a, b);
    }
    fs.mkdirSync(path.dirname(path.join(repo, ENUM_FILES.core)), { recursive: true });
    fs.writeFileSync(path.join(repo, ENUM_FILES.core), src);
    return repo;
  };
  const KILL_CHILD = 'if [ "$1" = group ]; then kill -s KILL "$2" 2>/dev/null; else kill -s KILL -- "-$2" 2>/dev/null; fi';
  const DRAIN = 'if [ "$1" != group ] && ! lock_drain_group "$2" 1; then';
  const NEGATIVES: ReadonlyArray<{ id: string; edits: ReadonlyArray<readonly [string, string]>; name: string; point: string; code: string }> = [
    // M1: the branch that gives the lock back never taken
    {
      id: 'M1 release branch if false',
      edits: [['if [ "$1" != token ] && [ "$rhf_kept" = 0 ]; then', 'if false; then']],
      name: 'rga_handoff_fail',
      point: 'end-link',
      code: 'ENOENT',
    },
    {
      id: 'M1 release branch if false (the gate)',
      edits: [['if [ "$1" != token ] && [ "$rhf_kept" = 0 ]; then', 'if false; then']],
      name: 'run_gate_handoff',
      point: 'handoff-group',
      code: 'EIO',
    },
    // M2: the child not killed (the drain stops it: its first step is no longer empty) …
    { id: 'M2 kill line :', edits: [[KILL_CHILD, ':']], name: 'rga_handoff_fail', point: 'end-link', code: 'ENOENT' },
    // … and the drain's path taken out too (the child's group outlives the failure)
    {
      id: 'M2 kill line : and no drain',
      edits: [
        [KILL_CHILD, ':'],
        [DRAIN, 'if false; then'],
      ],
      name: 'rga_handoff_fail',
      point: 'end-link',
      code: 'ENOENT',
    },
    // C-R4(a): the signal someone made first named `signal` instead of `abort`
    {
      id: 'C-R4 abort named signal',
      edits: [['      exists) rgh_stage=abort;;', '      exists) rgh_stage=signal;;']],
      name: 'run_gate_handoff',
      point: 'handoff-signal',
      code: 'EEXIST',
    },
    // a body that runs the gate although ps did not confirm its group
    {
      id: 'group not confirmed',
      edits: [['!= "$rgh_pid" ]; then rgh_stage=group; fi', '!= "$rgh_pid" ]; then :; fi']],
      name: 'run_gate_handoff',
      point: 'handoff-group',
      code: 'EIO',
    },
  ];
  it.each(NEGATIVES.map((n) => [n.id, n] as const))(
    'negative (a mutated copy): %s is red on its row',
    (_id, n) => {
      expect(judgeG2(n.name, n.point, n.code, runHandoff('self', n.name, `${n.point}#1=${n.code}`))).toEqual([]);
      expect(
        judgeG2(n.name, n.point, n.code, runHandoff('self', n.name, `${n.point}#1=${n.code}`, mutant(n.id.replace(/\W+/g, '-'), n.edits))).length,
      ).toBeGreaterThan(0);
      // the outer bound: a body whose kill is taken out leaves the drain to stop the group (the product's own grace)
    },
    60_000,
  );
  it('negative (a mutated copy): lock_handoff_wait without its parent (LOCK_SELF_PID → a dead pid) is red on the live parent', () => {
    // r2 C-N3: the bench's dead pid, not pid 1 (alive or not by the environment)
    const repo = mutant('self-pid', [['lock_child_wait "$1" "$2" "$3" "$LOCK_SELF_PID"', `lock_child_wait "$1" "$2" "$3" ${DEAD}`]]);
    expect(judgeWait('alive', runHandoff('self', 'lock_handoff_wait:alive', handoffDiscovery(), repo)).length).toBeGreaterThan(0);
  });
});

// ------------------------------------------------------------------------------------------- G3

describe('#4559 PR-3c-2 G3: every loop passed twice', () => {
  const items = loopItems(ENUM());
  it('the loops are the enumeration’s (their count pinned)', () => {
    expect(items).toHaveLength(LOOP_COUNT);
    expect(items.length).toBe(ENUM().loops.length);
  });
  // made by the first row that asks, whichever it is (#4911): no row reads what another one left, and a run filtered
  // to rows that never ask makes nothing, so nothing is left behind
  let copy: ReturnType<typeof instrumentedCopy> | null = null;
  afterAll(() => copy?.dispose());
  let made: Array<LoopTicks & { why: string }> | null = null;
  const loopRuns = (): Array<LoopTicks & { why: string }> => {
    if (made) return made;
    copy ??= instrumentedCopy(items);
    const { dir } = copy;
    made = LOOP_SCENES.map((s) => ({ id: s.id, why: s.why, ticks: runLoopScene(dir, s) }));
    return made;
  };
  it('every scene runs on the instrumented copy', () => {
    const runs = loopRuns();
    expect(runs).toHaveLength(LOOP_SCENES.length);
  }, 300_000);
  it('every loop item has a row whose body passed twice (its bound, a stale entry, or iteration)', () => {
    const runs = loopRuns();
    expect(loopGaps(items, runs)).toEqual([]);
  }, 300_000);
  it('negative: without the rows of the bounds, a loop is red', () => {
    const runs = loopRuns();
    expect(runs.some((r) => r.why === 'bound')).toBe(true);
    expect(
      loopGaps(
        items,
        runs.filter((r) => r.why !== 'bound'),
      ).length,
    ).toBeGreaterThan(0);
  }, 300_000);
  it('negative: a body passed once only is red', () => {
    const runs = loopRuns();
    const once = runs.map((r) => ({
      id: r.id,
      ticks: new Map([...r.ticks].map(([k, v]) => [k, Math.min(v, 1)])),
    }));
    expect(loopGaps(items, once).length).toBeGreaterThan(0);
  }, 300_000);
});

// ------------------------------------------------------------------------------------------- G4

describe('#4559 PR-3c-2 G4: the covers made from the rows', () => {
  const items = loadItems();
  const pairs = Object.keys(BASH_SCENARIOS)
    .sort()
    .flatMap((entry) => [...resolvedRun(entry).reach.keys()].map((point) => ({ entry, point })));
  const covers = faultRowCovers(items, pairs);
  it('#4559 PR-3c-3 review r1: the covers are made from the own scenes’ rows (36 keys; the scenes’ union would make 49)', () => {
    expect(Object.keys(covers)).toHaveLength(36);
    const union = Object.keys(BASH_SCENARIOS)
      .sort()
      .flatMap((entry) => [...unionReach(entry).keys()].map((point) => ({ entry, point })));
    // control: the union read here would be red above
    expect(Object.keys(faultRowCovers(items, union)).length).toBeGreaterThan(36);
  }, 600_000); // the union runs the 57 G1 scenes' discovery (cached per worker)
  it('the covers are the rule’s, none added by hand and none missing', () => {
    expect(Object.keys(covers).length).toBeGreaterThan(0);
    expect(covers).toEqual(coversByRule(items, pairs));
  });
  it('every cover names an item of the contract’s table, of a kind a row covers', () => {
    expect(matchItems(items, [faultCoverSource(covers)]).filter((p) => !/: no row covers it$|: no row's staticCovers names it$/.test(p))).toEqual([]);
  });
  it('negative: a cover taken out, or one added by hand, is red', () => {
    const [k, v] = Object.entries(covers)[0];
    expect({ ...covers, [k]: v.slice(1) }).not.toEqual(coversByRule(items, pairs));
    expect({ ...covers, [k]: [...v, 'S01'].sort() }).not.toEqual(coversByRule(items, pairs));
  });
});

// ------------------------------------------------------------------------------------------- G6

describe('#4559 PR-3c-2 G6: the heavy table’s columns (statics)', () => {
  const seams = seamsOf(enumFileTexts());
  it('the columns are the six', () => {
    expect(Object.keys(HEAVY_COLUMNS).sort()).toEqual(['env', 'other-record', 'reverse', 'seam', 'stale', 'tries']);
  });
  it('the seams are the 28, every one passed by a scene of the seam column', () => {
    expect(seams).toHaveLength(SEAM_COUNT);
    const by = new Set<string>();
    for (const s of Object.values(BASH_SCENARIOS)) for (const x of seamsReached(s, seams)) by.add(x);
    for (const { scene, spec } of Object.values(seamScenes())) for (const x of seamsReached(scene, seams, spec)) by.add(x);
    expect(seams.filter((s) => !by.has(s))).toEqual([]);
  }, 120_000);
  it('the env column on a chain named by its path (run-lock outside the root): the fake sha256sum hashes it, no shasum, the same answer and disk (r1 C-R5)', () => {
    const env = envColumn();
    try {
      const b = runBashScene(BASH_SCENARIOS.run_lock_acquire, discoverySpec(), { env: (base) => ({ ...env.env(base), ...outsideRoot(base) }) });
      const d = runBashScene(BASH_SCENARIOS.run_lock_acquire, discoverySpec(), { env: outsideRoot });
      expect(d.reach.has('gen-hash')).toBe(true);
      expect([b.result, b.unknown, summaryOf(b.disk)]).toEqual([d.result, d.unknown, summaryOf(d.disk)]);
      expect(env.calls().some((c) => /^sha256sum\b/.test(c))).toBe(true);
      expect(env.calls().some((c) => /^shasum\b/.test(c))).toBe(false);
    } finally {
      env.dispose();
    }
  });
  it('negative: a seam added to the code is one more to stop at', () => {
    const t = enumFileTexts().map((x, i) => (i === 0 ? `${x}\nlock_gen_seam extra-seam\n` : x));
    expect(seamsOf(t)).toHaveLength(SEAM_COUNT + 1);
  });
});

describe.runIf(FULL)('#4559 PR-3c-2 G6: the heavy table’s columns', () => {
  const paired = FULL ? PAIRED() : [];
  for (const col of ['stale', 'reverse', 'other-record'] as const) {
    const cases = paired.flatMap((entry) => {
      const s = COLUMN_SCENES[col](entry, BASH_SCENARIOS[entry]);
      return s ? [[entry, s] as const] : [];
    });
    if (HOLDING_COLUMNS.includes(col)) it(`${col}: applies to a scene with a holding`, () => expect(cases.length).toBeGreaterThan(0));
    it.each(cases)(`${col} %s: the bash as the JS on the same disk`, (entry, s) => {
      const b = runBashScene(s, discoverySpec());
      const j = runJsScene(s, null);
      expect(sameAnswer(b, j, entry), `bash ${b.result}|${b.unknown}|${JSON.stringify(b.disk)} js ${j.result}|${j.unknown}|${JSON.stringify(j.disk)}`).toBe(
        true,
      );
    });
  }
  const tries = paired.flatMap((entry) => [...resolvedRun(entry).reach.keys()].sort().map((point) => [entry, point] as const));
  // #4559 PR-3c-3 review r1: the own scenes' points (167; the scenes' union, read here, would make 310 rows, 143 never reaching their point)
  it('tries: 167 rows, the paired entries’ own scenes’ points', () => expect(tries).toHaveLength(167));
  it.each(tries)('tries %s %s=EIO: every read fails, as the JS whose every read fails', (entry, point) => {
    const s = BASH_SCENARIOS[entry];
    const b = runBashScene(s, `${point}=EIO`);
    const j = runJsEvery(s, point, 'EIO');
    const r: FaultRow = { entry, point, k: 1, code: 'EIO' };
    if (ruleOf(r)?.kind === 'bash-only') {
      expect(triesFailClosed(b.result, b.unknown, point, 'EIO'), `${b.result}|${b.unknown}`).toBe(true);
      return;
    }
    const v = judgeRow(r, b, j);
    expect(v.ok, v.why).toBe(true);
  });
  const env = FULL ? envColumn() : null;
  afterAll(() => env?.dispose());
  it.each(Object.keys(BASH_SCENARIOS).sort())('env %s: shasum taken out, the same answer and disk', (entry) => {
    if (!env) return;
    const b = runBashScene(BASH_SCENARIOS[entry], discoverySpec(), {
      env: env.env,
    });
    const d = resolvedRun(entry);
    expect([b.result, b.unknown, summaryOf(b.disk)]).toEqual([d.result, d.unknown, summaryOf(d.disk)]);
    expect(env.calls().some((c) => /^shasum\b/.test(c))).toBe(false);
    // r1 C-R5: a scene that hashes its chain's path does it through the fake sha256sum
    if (d.reach.has('gen-hash')) expect(env.calls().some((c) => /^sha256sum\b/.test(c))).toBe(true);
  });
  it.each(['run_lock_acquire', 'product_lock_acquire'])(
    'env %s, the lock outside the root (its chain hashed): through the fake sha256sum, the same answer and disk',
    (entry) => {
      if (!env) return;
      const lockEnv = (base: string): Record<string, string> => (entry.startsWith('product_') ? outsideProduct(base) : outsideRoot(base));
      const b = runBashScene(BASH_SCENARIOS[entry], discoverySpec(), { env: (base) => ({ ...env.env(base), ...lockEnv(base) }) });
      const d = runBashScene(BASH_SCENARIOS[entry], discoverySpec(), { env: lockEnv });
      expect(d.reach.has('gen-hash')).toBe(true);
      expect([b.result, b.unknown, summaryOf(b.disk)]).toEqual([d.result, d.unknown, summaryOf(d.disk)]);
      expect(env.calls().some((c) => /^sha256sum\b/.test(c))).toBe(true);
      expect(env.calls().some((c) => /^shasum\b/.test(c))).toBe(false);
    },
  );
  const seams = FULL ? seamsOf(enumFileTexts()) : [];
  const seamCases = FULL
    ? seams.map((seam) => {
        const all: Array<[string, { scene: (typeof BASH_SCENARIOS)[string]; spec: string }]> = [
          ...Object.entries(BASH_SCENARIOS).map(([k, scene]) => [k, { scene, spec: '' }] as [string, { scene: (typeof BASH_SCENARIOS)[string]; spec: string }]),
          ...Object.entries(seamScenes()),
        ];
        const hit = all.find(([, x]) => seamsReached(x.scene, [seam], x.spec).length);
        return [seam, hit?.[0] ?? '', hit?.[1] ?? null] as const;
      })
    : [];
  it.each(seamCases)('seam %s (%s): stopped there and let go, the same answer and disk', (seam, _name, x) => {
    expect(x).not.toBeNull();
    if (!x) return;
    const stopped = runAtSeam(x.scene, seam, x.spec);
    const free = runBashScene(x.scene, x.spec);
    expect(stopped.reached).toBe(true);
    expect([stopped.run.result, stopped.run.unknown, summaryOf(stopped.run.disk)]).toEqual([free.result, free.unknown, summaryOf(free.disk)]);
  });
});

// ------------------------------------------------------------------------------------------- G7

describe('#4559 PR-3c-2 G7: the forms generated from the arms', () => {
  const core = text(ENUM_FILES.core);
  const lib = text(ENUM_FILES.lib);

  it('fields: one key per arm of lock_gen_fields_shape_ok, each form read alike by bash and the JS', () => {
    expect(fieldsArms(core)).toEqual(Object.keys(FIELDS_ARMS));
    const forms = Object.values(FIELDS_ARMS).map((f) => f.text);
    const r = fieldsReads(forms);
    expect(r.bash).toEqual(Object.values(FIELDS_ARMS).map((f) => f.ok));
    expect(r.js).toEqual(Object.values(FIELDS_ARMS).map((f) => f.ok));
  });
  it('fields: a form outside the arms is unknown to bash; the JS as the oracle says', () => {
    const r = fieldsReads(Object.values(FIELDS_OUTSIDE).map((f) => f.text));
    expect(r.bash).toEqual(Object.values(FIELDS_OUTSIDE).map(() => false));
    expect(r.js).toEqual(Object.values(FIELDS_OUTSIDE).map((f) => f.js));
  });
  it('negative: an arm added to the fields is a key missing', () => {
    expect(fieldsArms(core.replace('lgfs_val="(', 'lgfs_val="(\\[\\]|'))).not.toEqual(Object.keys(FIELDS_ARMS));
  });

  it('gc: one key per raw rm of lock_gen_collect, each failure named with what is left', () => {
    expect(gcRmArms(core)).toEqual(Object.keys(GC_RM_ARMS));
    for (const [arm, named] of Object.entries(GC_RM_ARMS)) {
      const r = runBashScene(gcScene(arm), '');
      expect(r.result, arm).toBe('acquired');
      expect(r.err, arm).toMatch(named);
    }
  });
  it('negative: an rm added to the gc is a key missing', () => {
    const src = core.replace(
      '  lock_obs_list gen-tmp-list "$LOCK_GEN_DIR.tmp"\n',
      '  rm -f -- "$LOCK_GEN_DIR.x" 2>/dev/null || echo "verify-run: machine-lock-gen-gc-failed x" >&2\n  lock_obs_list gen-tmp-list "$LOCK_GEN_DIR.tmp"\n',
    );
    expect(gcRmArms(src)).not.toEqual(Object.keys(GC_RM_ARMS));
  });

  it('LOCK_HELD_BY: one key per arm, each displayed, the JS’s heldBy on the same disk', () => {
    // r1 C-N2: the arms by name, in the code's order, as the keys
    expect(heldByArms(core)).toEqual(Object.keys(HELD_BY_ARMS));
    const live = liveProcess();
    const other = liveProcess();
    try {
      for (const [arm, want] of Object.entries(HELD_BY_ARMS)) {
        const h = heldByRun(arm, live.pid, other.pid);
        expect(h.bash, arm).toMatch(want.display);
        const norm = (s: string | null): string | null => s?.replace(/\/\S*\/locks\//g, '<root>/') ?? null;
        if (want.js === 'same') expect(norm(h.js), arm).toBe(norm(h.bash));
        else expect(h.js, arm).toMatch(want.js);
      }
    } finally {
      live.stop();
      other.stop();
    }
  }, 60_000);
  it('negative: an arm added to LOCK_HELD_BY is a key missing', () => {
    const src = core.replace(
      '    elif [ -n "$LOCK_UNKNOWN" ]; then\n      LOCK_HELD_BY="unknown $LOCK_UNKNOWN"\n',
      '    elif [ -n "$LOCK_UNKNOWN" ]; then\n      LOCK_HELD_BY="unknown $LOCK_UNKNOWN"\n    elif [ -n "$X" ]; then\n      LOCK_HELD_BY="x"\n',
    );
    expect(heldByArms(src)).not.toEqual(Object.keys(HELD_BY_ARMS));
    // and two arms swapped in order
    const swapped = core
      .replace('LOCK_HELD_BY="restore pending: $LOCK_GONE_PENDING"', 'LOCK_HELD_BY=X_GEN')
      .replace('LOCK_HELD_BY="restore pending: $LOCK_GEN_PENDING"', 'LOCK_HELD_BY="restore pending: $LOCK_GONE_PENDING"')
      .replace('LOCK_HELD_BY=X_GEN', 'LOCK_HELD_BY="restore pending: $LOCK_GEN_PENDING"');
    expect(swapped).not.toBe(core);
    expect(heldByArms(swapped)).not.toEqual(Object.keys(HELD_BY_ARMS));
  });

  it('PRODUCT_LOCK_KIND: one key per kind of product_lock_kind, each answered on its disk', () => {
    expect(kindArms(lib)).toEqual([...KIND_ARMS]);
    expect(kindRun(KIND_ARMS)).toEqual([...KIND_ARMS]);
  });
  it('negative: a kind added is a key missing', () => {
    expect(kindArms(lib.replace('        PRODUCT_LOCK_KIND=taking\n', '        PRODUCT_LOCK_KIND=taking\n        PRODUCT_LOCK_KIND=extra\n'))).not.toEqual([
      ...KIND_ARMS,
    ]);
  });
});

// ------------------------------------------------------------------------------------------- P3

describe('#4559 PR-3c-2 P3', () => {
  const run = (disk: string[]): Run =>
    ({
      result: 'acquired',
      unknown: null,
      disk,
      reach: new Map(),
      err: '',
      unobserved: [],
      tmpLeft: [],
      tmpNew: [],
      token: '',
      kidsLeft: [],
    }) as unknown as Run;
  const row: FaultRow = {
    entry: 'lock_acquire',
    point: 'gen-mkdir',
    k: 1,
    code: 'EIO',
  };
  it('disk:other is a component of a row whose disk has a line of no class', () => {
    expect(observedComponents(row, run(['somewhere/else: none -> file']), null)).toContain('disk:other');
  });
  it('negative: without such a line it is not', () => {
    expect(observedComponents(row, run([]), null)).not.toContain('disk:other');
  });

  it('the census is compared on every path: one pinned and on no row, a component more or less, a path not pinned', () => {
    const pinned = { a: ['result'], b: ['result', 'stderr'] };
    expect(censusDiff({ a: ['result'], b: ['result', 'stderr'] }, pinned)).toEqual([]);
    expect(censusDiff({ a: ['result'] }, pinned)).toEqual(['not on any row: b']);
    expect(censusDiff({ a: ['result', 'disk:other'], b: ['result'] }, pinned)).toEqual(['a: +disk:other', 'b: -stderr']);
    expect(censusDiff({ ...pinned, c: ['result'] }, pinned)).toEqual(['not pinned: c']);
  });

  it('F4: a point is the literal after an observer on the same line — not an observer given none, not a cross-line `if`', () => {
    const body = (n: string): string => `${n}() { # <point> <path>\n  echo unknown:EIO\n}\n`;
    const texts = [
      body('lock_obs_x'),
      body('lock_obs_z'),
      'y=$(lock_obs_x some-point "$p")',
      'lock_obs_z\nif [ -d x ]; then :; fi',
      'lock_obs_x\nif [ -d x ]; then :; fi',
    ];
    expect(noAbsentObservers(texts)).toEqual(['lock_obs_x']);
    expect(noAbsentPoints(texts)).toEqual(new Set(['some-point']));
  });
  it('negative: a point read across a line end would take `if` for a point', () => {
    expect([...'lock_obs_z\nif [ -d x ]'.matchAll(/\b(lock_obs_[a-z0-9_]+)\s+([a-z][a-z0-9-]*)\b/g)].map((m) => m[2])).toEqual(['if']);
    expect([...'lock_obs_z\nif [ -d x ]'.matchAll(POINT_CALL)]).toEqual([]);
  });

  /** a git index (version 2) of `paths` (what the checkout's index holds: the tracked files) */
  const indexOf = (paths: readonly string[], version = 2): Buffer => {
    const head = Buffer.alloc(12);
    head.write('DIRC', 0, 'latin1');
    head.writeUInt32BE(version, 4);
    head.writeUInt32BE(paths.length, 8);
    const entries = paths.map((p) => {
      const fixed = Buffer.alloc(62);
      fixed.writeUInt32BE(0o100644, 24);
      fixed.writeUInt16BE(Math.min(p.length, 0xfff), 60);
      const len = Math.ceil((62 + p.length + 1) / 8) * 8;
      return Buffer.concat([fixed, Buffer.from(p), Buffer.alloc(len - 62 - p.length)]);
    });
    return Buffer.concat([head, ...entries, Buffer.alloc(20)]);
  };
  it('the users of a function are the tracked files of the working tree, read without git: no .git, no index, or no user is red', () => {
    const bare = tempDir('nogit');
    fs.mkdirSync(path.join(bare, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(bare, '.claude', 'skills'), { recursive: true });
    expect(() => usersOf(bare)).toThrow(/has no \.git/);
    fs.mkdirSync(path.join(bare, '.git'));
    expect(() => usersOf(bare)).toThrow(/index is missing|is missing/);
    fs.writeFileSync(path.join(bare, '.git', 'index'), indexOf([]));
    expect(() => usersOf(bare)).toThrow(/git tracks no file/);
    // tracked: a.sh (no user); untracked: b.sh naming lock_acquire — r1: an untracked file is not read
    fs.writeFileSync(path.join(bare, 'scripts', 'a.sh'), 'echo a\n');
    fs.writeFileSync(path.join(bare, 'scripts', 'b.sh'), 'lock_acquire x 0\n');
    fs.writeFileSync(path.join(bare, '.git', 'index'), indexOf(['scripts/a.sh']));
    expect(usersOf(bare)('lock_acquire')).toEqual([]);
    const source = Object.fromEntries(Object.values(ENUM_FILES).map((rel) => [rel, text(rel)]));
    expect(() => enumerate(bare, source)).toThrow(/no function of the four files has a user/);
    // negative: the same file tracked is read
    fs.writeFileSync(path.join(bare, '.git', 'index'), indexOf(['scripts/a.sh', 'scripts/b.sh']));
    expect(usersOf(bare)('lock_acquire')).toEqual(['scripts/b.sh']);
    // r2 S-4: an index of version 4 (paths compressed) is not read — red, not another set
    fs.writeFileSync(path.join(bare, '.git', 'index'), indexOf(['scripts/a.sh', 'scripts/b.sh'], 4));
    expect(() => usersOf(bare)).toThrow(/version 4/);
    // the tree's own (a worktree: `.git` a file naming its gitdir): users found
    expect(enumerate(REPO).rows.some((r) => r.users.length > 0)).toBe(true);
  });
});
