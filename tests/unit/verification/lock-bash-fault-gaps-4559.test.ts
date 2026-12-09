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
  HANDOFF_ENUM,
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
  RESOLVED_CODES,
  triesFailClosed,
  SEAM_COUNT,
  type GateAnswer,
  type LoopTicks,
} from './lock-bash-fault-gaps-4559.oracle';
import { instrumentedCopy, loopItems, LOOP_SCENES, runLoopScene } from './lock-bash-fault-loops-4559';
import {
  BASH_SCENARIOS,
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
  it('the unreached points of each entry are the pinned ones (a ratchet: a new one is red, one reached is red to take out)', () => {
    const now = Object.fromEntries(
      Object.keys(HANDOFF_SCENES)
        .sort()
        .map((name) => {
          const row = e.rows.find((r) => r.entry === name);
          return [name, [...new Set((row?.sites ?? []).map((s) => s[3]))].filter((p) => !discovered[name].reach.has(p)).sort()];
        }),
    );
    expect(now).toEqual(HANDOFF_UNREACHED);
  });

  const rows = Object.keys(HANDOFF_SCENES)
    .sort()
    .flatMap((name) => handoffRows(name, discovered[name].reach));
  it('every entry has rows', () => {
    for (const entry of HANDOFF_ENTRIES) expect(rows.filter((r) => r.entry === entry).length, entry).toBeGreaterThan(0);
  });
  const referenceReach = runHandoff('reference', 'lock_hand_off', handoffDiscovery()).reach;
  /** the oracle's answer of a run_gate_handoff row */
  const gateWant = (point: string, code: string, spec: string): GateAnswer => {
    if (GATE_OWN[point]) return GATE_OWN[point](code);
    if (referenceReach.has(point)) return gateOfHandOff(runHandoff('reference', 'lock_hand_off', spec).result);
    return GATE_AFTER;
  };
  it.each(rows.map((r) => [`${r.entry} ${r.point}#1=${r.code}`, r] as const))('%s', (_t, r) => {
    const spec = `${r.point}#1=${r.code}`;
    const b = runHandoff('self', r.entry, spec);
    // no child left, no temporary left (I10)
    expect(b.kidsLeft).toEqual([]);
    expect(b.tmpLeft).toEqual([]);
    if (r.entry === 'run_gate_handoff' || r.entry === 'rga_handoff_fail') {
      const got = gateOf(b);
      const want = r.entry === 'rga_handoff_fail' ? FAIL_PATH : gateWant(r.point, r.code, spec);
      expect({
        status: got.status,
        code: got.code,
        stage: got.stage,
      }).toEqual(want);
      // a <lock> the gate's end kept is named — unless the injected value is one the read resolves (nothing failed)
      if (got.held && !RESOLVED_CODES.includes(r.code)) expect(b.err).toMatch(KEPT_NAMED);
      return;
    }
    const ref = runHandoff('reference', HANDOFF_SAME_AS[r.entry], spec);
    expect(b.result).toBe(ref.result);
    expect(summaryOf(b.disk)).toEqual(summaryOf(ref.disk));
  });

  it('negative: a stage named otherwise is red', () => {
    expect({
      ...GATE_OWN['handoff-signal']('EIO'),
      stage: 'abort',
    }).not.toEqual(gateWant('handoff-signal', 'EIO', 'handoff-signal#1=EIO'));
    expect(GATE_AFTER).not.toEqual(gateWant('handoff-group', 'EIO', 'handoff-group#1=EIO'));
  });
  it('negative: a body that runs the gate although ps did not confirm its group is red (a mutated copy)', () => {
    const repo = tempDir('mut');
    const src = text(ENUM_FILES.core).replace('!= "$rgh_pid" ]; then rgh_stage=group; fi', '!= "$rgh_pid" ]; then :; fi');
    expect(src).not.toBe(text(ENUM_FILES.core));
    fs.mkdirSync(path.dirname(path.join(repo, ENUM_FILES.core)), {
      recursive: true,
    });
    fs.writeFileSync(path.join(repo, ENUM_FILES.core), src);
    const b = runBashScene(HANDOFF_SCENES.run_gate_handoff, 'handoff-group#1=EIO', { env: () => ({ CM_T_REPO: repo }) });
    const got = gateOf(b);
    expect({
      status: got.status,
      code: got.code,
      stage: got.stage,
    }).not.toEqual(GATE_OWN['handoff-group']('EIO'));
  });
});

// ------------------------------------------------------------------------------------------- G3

describe('#4559 PR-3c-2 G3: every loop passed twice', () => {
  const items = loopItems(ENUM());
  it('the loops are the enumeration’s (their count pinned)', () => {
    expect(items).toHaveLength(LOOP_COUNT);
    expect(items.length).toBe(ENUM().loops.length);
  });
  // made in the row that runs the scenes (a run filtered by -t makes none, so nothing is left behind)
  let copy: ReturnType<typeof instrumentedCopy> | null = null;
  afterAll(() => copy?.dispose());
  const runs: Array<LoopTicks & { why: string }> = [];
  it('every scene runs on the instrumented copy', () => {
    copy = instrumentedCopy(items);
    for (const s of LOOP_SCENES) runs.push({ id: s.id, why: s.why, ticks: runLoopScene(copy.dir, s) });
    expect(runs).toHaveLength(LOOP_SCENES.length);
  }, 300_000);
  it('every loop item has a row whose body passed twice (its bound, a stale entry, or iteration)', () => {
    expect(loopGaps(items, runs)).toEqual([]);
  });
  it('negative: without the rows of the bounds, a loop is red', () => {
    expect(runs.some((r) => r.why === 'bound')).toBe(true);
    expect(
      loopGaps(
        items,
        runs.filter((r) => r.why !== 'bound'),
      ).length,
    ).toBeGreaterThan(0);
  });
  it('negative: a body passed once only is red', () => {
    const once = runs.map((r) => ({
      id: r.id,
      ticks: new Map([...r.ticks].map(([k, v]) => [k, Math.min(v, 1)])),
    }));
    expect(loopGaps(items, once).length).toBeGreaterThan(0);
  });
});

// ------------------------------------------------------------------------------------------- G4

describe('#4559 PR-3c-2 G4: the covers made from the rows', () => {
  const items = loadItems();
  const pairs = Object.keys(BASH_SCENARIOS)
    .sort()
    .flatMap((entry) => [...resolvedRun(entry).reach.keys()].map((point) => ({ entry, point })));
  const covers = faultRowCovers(items, pairs);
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
  });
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
    expect(heldByArms(core)).toHaveLength(Object.keys(HELD_BY_ARMS).length);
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
    expect(heldByArms(src)).toHaveLength(Object.keys(HELD_BY_ARMS).length + 1);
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

  it('the users of a function are read from the working tree (no git): a tree without .git, or no user at all, is red', () => {
    const bare = tempDir('nogit');
    fs.mkdirSync(path.join(bare, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(bare, '.claude', 'skills'), { recursive: true });
    expect(() => usersOf(bare)).toThrow();
    fs.mkdirSync(path.join(bare, '.git'));
    const source = Object.fromEntries(Object.values(ENUM_FILES).map((rel) => [rel, text(rel)]));
    expect(() => enumerate(bare, source)).toThrow(/no function of the four files has a user/);
    // the tree's own: users found
    expect(enumerate(REPO).rows.some((r) => r.users.length > 0)).toBe(true);
  });
});
