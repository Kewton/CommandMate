/**
 * #4559 PR-3b (redirect 29, review B4): the census — per observed component (the result, the unknown's point and errno,
 * the stderr naming, each class of disk line, the reach), (a) a kind of wrong answer changes it and (b) every path of the
 * judgement compares it. The table's rows count it (lock-bash-fault-table-4559.test.ts, pinned in CENSUS); here the
 * pieces, each with a negative control, and F1 … F5.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import {
  BASH_ROW_RULES,
  BASE_COMPONENTS,
  DISK_CLASSES,
  JUDGE_PATHS,
  REPO,
  bashRuleOf,
  censusOf,
  changedComponents,
  diskCatalogue,
  diskClassOf,
  judge,
  judgeBashRow,
  mutants,
  noAbsentObservers,
  noAbsentPoints,
  observedComponents,
  planOf,
  preRun,
  resolveAnchor,
  resolvedRun,
  runRow,
  valueClass,
  type FaultRow,
  type Run,
} from './lock-bash-fault-rows-4559';
import { CENSUS, CENSUS_NOT_OBSERVED } from './lock-bash-fault-registry-4559';
import { addCensus, censusTable, type CensusAcc } from './lock-bash-fault-table-4559';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

const row = (entry: string, point: string, code = 'EIO', k = 1): FaultRow => ({ entry, point, k, code });
const run = (o: Partial<Run>): Run => ({ result: '', unknown: null, disk: [], reach: new Map(), err: '', tmpLeft: [], tmpNew: [], token: '', ...o });

describe('redirect 29 (1): the census of components × kinds × paths', () => {
  it('every disk line of the catalogue has its class (none is "other"); negative control: an unknown line is "other"', () => {
    const cls = [...diskCatalogue().values()].map(diskClassOf);
    expect(cls.filter((c) => c === 'other')).toEqual([]);
    for (const c of DISK_CLASSES.filter((x) => x !== 'dot')) expect(cls, c).toContain(c);
    expect(diskClassOf('locks/.x.lock.tmp-1: dot -> none')).toBe('dot');
    expect(diskClassOf('elsewhere/foo: none -> file')).toBe('other');
  });

  it('the components a wrong answer changes are read from the two runs, field by field', () => {
    const a = run({ result: 'rc0', unknown: 'group EIO', disk: ['lock none -> caller'], reach: new Map([['group', 2]]), err: 'x' });
    expect([...changedComponents(a, a)]).toEqual([]);
    expect([...changedComponents(a, { ...a, unknown: 'group EACCES' })]).toEqual(['unknown:errno']);
    expect([...changedComponents(a, { ...a, unknown: 'pid EIO' })]).toEqual(['unknown:point']);
    expect([...changedComponents(a, { ...a, unknown: null })].sort()).toEqual(['unknown:errno', 'unknown:point']);
    expect([...changedComponents(a, { ...a, err: '' })]).toEqual(['stderr']);
    expect([...changedComponents(a, { ...a, reach: new Map([['group', 1]]) })]).toEqual(['reach']);
    expect([...changedComponents(a, { ...a, disk: ['lock none -> caller', 'locks/go: none -> dir'] })]).toEqual(['disk:goack']);
  });

  it('CENSUS: every path compares the base components; the ones it does not observe say why', () => {
    expect(Object.keys(CENSUS).sort()).toEqual([...JUDGE_PATHS].sort());
    for (const p of JUDGE_PATHS) for (const c of BASE_COMPONENTS) expect(CENSUS[p], `${p} ${c}`).toContain(c);
    // reach and stderr: observed where the path reads them; elsewhere a reason per (path, component)
    for (const p of JUDGE_PATHS)
      for (const c of ['reach', 'stderr'] as const) if (!CENSUS[p].includes(c)) expect(CENSUS_NOT_OBSERVED[`${p} ${c}`]?.trim().length ?? 0, `${p} ${c}`).toBeGreaterThan(0);
    for (const k of Object.keys(CENSUS_NOT_OBSERVED)) {
      const [p, c] = [k.slice(0, k.lastIndexOf(' ')), k.slice(k.lastIndexOf(' ') + 1)];
      expect(CENSUS[p as (typeof JUDGE_PATHS)[number]], k).not.toContain(c);
    }
    expect(CENSUS['read-again again']).toContain('reach');
    expect(CENSUS.withdrawn).toContain('reach');
  });

  it('a real row: each component it observes has a kind, and each kind is red; negative controls (no kind, a path that does not compare)', () => {
    const r = row('lock_drain_group', 'group', 'EIO');
    const x = runRow(r);
    const c = censusOf(r, x);
    expect(c.path).toBe('read-again again');
    for (const cell of c.cells) {
      expect(cell.kinds.length, cell.component).toBeGreaterThan(0);
      expect(cell.green, cell.component).toEqual([]);
    }
    expect(c.cells.map((x) => x.component)).toContain('reach');
    // redirect 30 (1): each control checks a set that is not empty — the cells are every component the row observes
    const observed = observedComponents(r, x.run, c.path);
    expect(observed.length).toBe(BASE_COMPONENTS.length + 1);
    expect(c.cells.map((x) => x.component)).toEqual(observed);
    // a judgement that does not compare the disk: every disk kind is green there
    const lax = censusOf(r, x, (rr, b, ctx) => judge(rr, { ...b, disk: x.run.disk }, ctx));
    expect(lax.cells.map((x) => x.component)).toEqual(observed);
    expect(lax.cells.filter((x) => x.component.startsWith('disk:') && x.green.length > 0).length).toBe(DISK_CLASSES.length);
    // a component no kind changes: the cell is there, with no kinds (not dropped)
    const none = censusOf(r, x, judge, () => []);
    expect(none.cells.map((x) => x.component)).toEqual(observed);
    expect(none.cells.every((x) => x.kinds.length === 0 && x.green.length === 0)).toBe(true);
  });

  it('redirect 30 (2): addCensus and censusTable record the holes of a made row (a component with no kind, a path that does not compare)', () => {
    const r = row('lock_drain_group', 'group', 'EIO');
    const x = runRow(r);
    const key = 'lock_drain_group group#1=EIO';
    // no hole: the path and its components, no gap
    const ok: CensusAcc = new Map();
    addCensus(ok, r, x);
    const t0 = censusTable(ok);
    expect(Object.keys(t0.table)).toEqual(['read-again again']);
    expect(t0.table['read-again again']).toEqual([...observedComponents(r, x.run, 'read-again again')].sort());
    expect(t0.gaps).toEqual([]);
    // a component no kind changes: one gap per component, named
    const noKind: CensusAcc = new Map();
    addCensus(noKind, r, x, judge, () => []);
    const t1 = censusTable(noKind);
    expect(t1.gaps.length).toBe(observedComponents(r, x.run, 'read-again again').length);
    expect(t1.gaps).toContain(`${key} reach: no kind changes it`);
    // a path that does not compare the disk: the disk kinds passed, named
    const lax: CensusAcc = new Map();
    addCensus(lax, r, x, (rr, b, ctx) => judge(rr, { ...b, disk: x.run.disk }, ctx));
    const t2 = censusTable(lax);
    expect(t2.gaps.length).toBeGreaterThan(0);
    expect(t2.gaps.every((g) => /^lock_drain_group group#1=EIO disk:\S+: disk[-~+]:\S+ passed$/.test(g))).toBe(true);
    expect(new Set(t2.gaps.map((g) => g.split(' ')[2])).size).toBe(DISK_CLASSES.length);
  });
});

describe('redirect 29 F1: read-again rows have a wrong answer that does not read again (reach lowered)', () => {
  for (const entry of ['lock_drain_group', 'lock_stop_gate'])
    for (const code of ['EIO', 'EINVAL', 'EPERM'])
      it(`${entry} group#1=${code}: "read as empty without reading again" is generated and red`, () => {
        const r = row(entry, 'group', code);
        const x = runRow(r);
        expect(x.failures).toEqual([]);
        const m = mutants(r, x.run, x.ctx).find((y) => y.kind === 'reach-');
        expect(m, 'reach-').toBeDefined();
        expect(m!.run.reach.get('group')).toBe(x.ctx.res!.reach.get('group') ?? 0);
        expect(judge(r, m!.run, x.ctx).failures.length).toBeGreaterThan(0);
      });
  it('negative control: the evidence row (ESRCH, the resolved reading) has no reach kind', () => {
    const r = row('lock_drain_group', 'group', 'ESRCH');
    const x = runRow(r);
    expect(mutants(r, x.run, x.ctx).map((y) => y.kind)).not.toContain('reach-');
  });
});

describe('redirect 29 F2: the named branch requires the unknown (LOCK_UNKNOWN), point and errno', () => {
  const rule = bashRuleOf(row('lock_wait_head', 'list-queue'))!;
  const res = resolvedRun('lock_wait_head');
  it('the form it requires is the code’s: lock_wait_head notes the listing’s unknown (lock_note_unknown list-queue)', () => {
    expect(rule.namedBy).toBeDefined();
    expect(resolveAnchor(rule.namedBy!)).not.toHaveProperty('error');
  });
  it('named on stderr with the unknown dropped is red; the unknown of the row is green; another errno red', () => {
    const r = row('lock_wait_head', 'list-queue', 'EIO');
    // k=1 is a namedPreK: the scene's disk (no ticket taken)
    const named = { result: rule.namedResult ?? '', disk: preRun('lock_wait_head').disk, reach: new Map([['list-queue', 1]]) };
    expect(judgeBashRow(rule, r, run({ ...named, unknown: 'list-queue EIO' }), res)).toBeNull();
    expect(judgeBashRow(rule, r, run({ ...named, unknown: null, err: 'machine-lock-unknown point=list-queue path=/x errno=EIO' }), res)).not.toBeNull();
    expect(judgeBashRow(rule, r, run({ ...named, unknown: 'list-queue EACCES' }), res)).not.toBeNull();
  });
});

describe('redirect 29 F3: no dead kind', () => {
  it('the bash rules are read-again or as-core; a row with no rule plans nothing (it is red by judge)', () => {
    expect([...new Set(BASH_ROW_RULES.map((x) => x.kind))].sort()).toEqual(['as-core', 'read-again']);
    expect(planOf(row('no_such_entry', 'pid'))).toEqual([]);
  });
});

describe('redirect 29 F4: the observers with no absent answer are read from their bodies', () => {
  it('mkdir, mkdir_p, pgid, put, kill0, hash have none; record has one (it reads through lock_obs_owner)', () => {
    const n = noAbsentObservers();
    for (const o of ['lock_obs_mkdir', 'lock_obs_mkdir_p', 'lock_obs_pgid', 'lock_obs_put', 'lock_obs_kill0', 'lock_obs_hash']) expect(n, o).toContain(o);
    for (const o of ['lock_obs_record', 'lock_obs_owner', 'lock_obs_lstat', 'lock_obs_list']) expect(n, o).not.toContain(o);
  });
  it('their points read ENOENT as an unknown; negative controls: list-queue, holder-read (absent)', () => {
    for (const p of ['gen-root-mkdir', 'end-tmp', 'gen-owner-tmp', 'handoff-gen-tmp', 'tomb-tmp', 'handoff-group', 'handoff-signal'])
      expect(valueClass(p, 'ENOENT'), p).toBe('unknown');
    expect(valueClass('list-queue', 'ENOENT')).toBe('absent');
    expect(valueClass('holder-read', 'ENOENT')).toBe('absent');
    expect(noAbsentPoints().has('holder-read')).toBe(false);
  });
});

describe('redirect 29 F5: the withdrawn disk cites its source with the claim', () => {
  it('withdrawnK.source names a line that holds the claim; negative control: another line does not', () => {
    const w = BASH_ROW_RULES.filter((x) => x.withdrawnK);
    expect(w.length).toBe(1);
    for (const x of w) {
      const s = x.withdrawnK!.source;
      const lines = fs.readFileSync(path.join(REPO, s.file), 'utf8').split('\n');
      expect(lines[s.line - 1], s.file).toContain(s.claim);
      expect(lines[s.line], 'the next line').not.toContain(s.claim);
    }
  });
});
