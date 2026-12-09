/**
 * #4559 PR-3b (redirect 7, 11, 17 (3); design v4 §2, §3): the normal bash fault table — every scened entry, every
 * reached (point, value), at k = 1 and the last k (the heavy table, lock-bash-fault-table-full-4559.test.ts, runs
 * every k). Each row runs the bash (and the JS's pair where there is one) and is checked by runRow: reached, answered,
 * no shell error, no temporary left (but its own .owner-<token>, gone with the release), the row's rule or the JS's
 * answer, the naming. The completeness checks of design §3 run first, each with its negative control.
 *
 * KNOWN_DIVERGENCE is empty since the rebase onto PR-3a2 (#4796): the list-queue#1 rows match the JS.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import { enumerate, ENUM_FILES } from './lock-bash-fault-enum-4559';
import { BASH_SCENARIOS, definedRuleIds, heavyOnlyRuleIds, ENUM, KNOWN_DIVERGENCE, REPO, resolvedRun, rowsOf, runRow } from './lock-bash-fault-rows-4559';
import { CENSUS, HEAVY_REGISTRY, REGISTRY } from './lock-bash-fault-registry-4559';
import {
  BASH_ONLY,
  checkEntries,
  checkPairs,
  checkPoints,
  checkValues,
  enumeratedText,
  injectedValues,
  notEntry,
  ratchet,
  rowKey,
  rowsWithoutAnswerOrDisk,
  rowVerdict,
  effectiveRules,
  addCensus,
  censusTable,
  type CensusAcc,
  countMutants,
  exceptionsWithoutReason,
  MUTANT_EXCEPTIONS,
  registryDiff,
  tableRows,
  unreachedAll,
  unresolved,
} from './lock-bash-fault-table-4559';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

/** every row's verdict, written to dev-reports/ (when it exists) for the red list by cause (redirect 23 (5)) */
const VERDICTS: Array<{ row: string; verdict: string[]; bash: unknown; checked: string[]; hits: string[] }> = [];
afterAll(() => {
  const dir = path.join(REPO, 'dev-reports');
  if (VERDICTS.length && fs.existsSync(dir)) fs.writeFileSync(path.join(dir, 'issue-4559-pr3b-verdicts-normal.json'), JSON.stringify(VERDICTS, null, 1));
});

const core = (): string => fs.readFileSync(`${REPO}/${ENUM_FILES.core}`, 'utf8');
const OWNER_HEAD = 'lock_obs_owner() { # <point> <dir> [<file>]\n';

/**
 * G1, the ratchet (redirect 19; design v4.1 §3 (b); redirect 23 P3: the set, not the count): per entry, the points its
 * sites reach in the code that its scene does not reach (no row in the table). A point added is red (named); a point
 * gone is red until it is taken out here — one gone and another added is red too.
 * Total 403 at 83a3ff71c and after the rebase onto 064cde77e; 401 after redirect 24 C1 (a) (lock_acquire_path's scene takes
 * the owner-less grace lib.sh sets: lock-list and lock-owner reached). The list is written to dev-reports/issue-4559-pr3b-unreached.md
 * when dev-reports/ exists (it is not committed).
 */
const UNREACHED_FIXED: Readonly<Record<string, readonly string[]>> = {
  lock_acquire: [
    'beacon-gen-end',
    'empty-owner-move',
    'end-link',
    'end-tmp',
    'gen-end-read',
    'gen-fields-read',
    'gen-hash',
    'gen-tmp-lstat',
    'gone-lstat',
    'gone-owner',
    'group',
    'handoff-gen-link',
    'handoff-gen-tmp',
    'holder-group',
    'holder-pid',
    'holder-read',
    'holder-relist',
    'lock-list',
    'lock-owner',
    'lock-rmdir',
    'owner-tmp-pid',
    'owner-undo-link',
    'owner-undo-lstat',
    'owner-undo-rename',
    'ownerless-gen-mtime',
    'ownerless-mtime',
    'ownerless-rmdir',
    'ownerless-tmp-lstat',
    'ownerless-tmp-unlink',
    'pid',
    'reclaim-owner',
    'reclaim-rename',
    'reclaim-rmdir',
    'recover-owner',
    'rename-aside',
    'restore-mkdir',
    'restore-rename',
    'tomb-link',
    'tomb-tmp',
  ],
  lock_acquire_path: [
    'beacon-gen-end',
    'empty-owner-move',
    'end-link',
    'end-tmp',
    'gen-end-read',
    'gen-fields-read',
    'gen-hash',
    'gen-tmp-lstat',
    'gone-lstat',
    'gone-owner',
    'group',
    'handoff-gen-link',
    'handoff-gen-tmp',
    'holder-group',
    'holder-pid',
    'holder-read',
    'holder-relist',
    'lock-rmdir',
    'owner-tmp-pid',
    'owner-undo-link',
    'owner-undo-lstat',
    'owner-undo-rename',
    'ownerless-gen-mtime',
    'ownerless-mtime',
    'ownerless-rmdir',
    'ownerless-tmp-lstat',
    'ownerless-tmp-unlink',
    'pid',
    'reclaim-owner',
    'reclaim-rename',
    'reclaim-rmdir',
    'recover-owner',
    'rename-aside',
    'restore-mkdir',
    'restore-rename',
    'tomb-link',
    'tomb-tmp',
  ],
  lock_child_wait: ['handoff-go', 'handoff-self'],
  lock_cleanup_on_exit: [
    'beacon-gen-end',
    'gen-owner-link',
    'gen-owner-tmp',
    'gone-lstat',
    'gone-owner',
    'group',
    'handoff-gen-link',
    'handoff-gen-tmp',
    'holder-group',
    'lock-list',
    'lock-owner',
    'pid',
    'reclaim-owner',
    'reclaim-rename',
    'reclaim-rmdir',
    'release-list',
    'tomb-link',
    'tomb-tmp',
  ],
  lock_collect_garbage: [],
  lock_drain_group: ['holder-group'],
  lock_hand_off: ['end-link', 'end-tmp', 'gen-owner-link', 'gen-owner-tmp', 'tomb-link', 'tomb-tmp'],
  lock_process_undrained: [
    'beacon-gen-end',
    'gen-owner-link',
    'gen-owner-tmp',
    'gone-lstat',
    'gone-owner',
    'group',
    'handoff-gen-link',
    'handoff-gen-tmp',
    'holder-group',
    'lock-list',
    'lock-owner',
    'pid',
    'reclaim-owner',
    'reclaim-rename',
    'reclaim-rmdir',
    'release-list',
    'tomb-link',
    'tomb-tmp',
  ],
  lock_reclaim_gone: [],
  lock_recover_judged: ['lock-list', 'restore-mkdir', 'restore-rename'],
  lock_recover_only: [
    'empty-owner-move',
    'gen-hash',
    'gen-owner-link',
    'gen-owner-tmp',
    'gen-postlist',
    'gone-lstat',
    'gone-owner',
    'group',
    'handoff-gen-link',
    'handoff-gen-tmp',
    'holder-group',
    'lock-list',
    'owner-tmp-pid',
    'ownerless-gen-mtime',
    'ownerless-mtime',
    'ownerless-rmdir',
    'ownerless-tmp-lstat',
    'ownerless-tmp-unlink',
    'reclaim-owner',
    'reclaim-rename',
    'reclaim-rmdir',
    'restore-mkdir',
    'restore-rename',
    'tomb-link',
    'tomb-tmp',
  ],
  lock_release: [
    'beacon-gen-end',
    'gen-owner-link',
    'gen-owner-tmp',
    'gone-lstat',
    'gone-owner',
    'group',
    'handoff-gen-link',
    'handoff-gen-tmp',
    'holder-group',
    'lock-list',
    'lock-owner',
    'pid',
    'reclaim-owner',
    'reclaim-rename',
    'reclaim-rmdir',
    'release-list',
    'tomb-link',
    'tomb-tmp',
  ],
  lock_release_as_head: [
    'gen-hash',
    'gen-owner-link',
    'gen-owner-tmp',
    'gen-postlist',
    'gone-lstat',
    'gone-owner',
    'group',
    'handoff-gen-link',
    'handoff-gen-tmp',
    'holder-group',
    'lock-list',
    'ownerless-gen-mtime',
    'reclaim-owner',
    'reclaim-rename',
    'reclaim-rmdir',
    'restore-mkdir',
    'restore-rename',
    'tomb-link',
    'tomb-tmp',
  ],
  lock_release_held: [
    'beacon-gen-end',
    'gen-owner-link',
    'gen-owner-tmp',
    'gone-lstat',
    'gone-owner',
    'group',
    'handoff-gen-link',
    'handoff-gen-tmp',
    'holder-group',
    'lock-list',
    'lock-owner',
    'reclaim-owner',
    'reclaim-rename',
    'reclaim-rmdir',
    'tomb-link',
    'tomb-tmp',
  ],
  lock_release_own_gone: ['group', 'holder-group', 'lock-list', 'lock-owner', 'reclaim-rmdir'],
  lock_stop_gate: ['holder-group'],
  lock_take_ticket: [],
  lock_ticket_retirable: ['group', 'holder-group', 'holder-pid'],
  lock_wait_head: ['group', 'holder-group', 'holder-pid', 'pid'],
  product_lock_acquire: [
    'beacon-gen-end',
    'empty-owner-move',
    'end-link',
    'end-tmp',
    'etime',
    'gen-end-read',
    'gen-fields-read',
    'gen-hash',
    'gen-tmp-lstat',
    'gone-lstat',
    'gone-owner',
    'group',
    'handoff-gen-link',
    'handoff-gen-tmp',
    'holder-group',
    'holder-pid',
    'holder-read',
    'holder-relist',
    'lock-rmdir',
    'lstart',
    'owner-tmp-pid',
    'owner-undo-link',
    'owner-undo-lstat',
    'owner-undo-rename',
    'ownerless-gen-mtime',
    'ownerless-mtime',
    'ownerless-rmdir',
    'ownerless-tmp-lstat',
    'ownerless-tmp-unlink',
    'pid',
    'reclaim-owner',
    'reclaim-rename',
    'reclaim-rmdir',
    'recover-owner',
    'rename-aside',
    'restore-mkdir',
    'restore-rename',
    'tomb-link',
    'tomb-tmp',
  ],
  product_lock_recover_only: [
    'empty-owner-move',
    'etime',
    'gen-hash',
    'gen-owner-link',
    'gen-owner-tmp',
    'gen-postlist',
    'gone-lstat',
    'gone-owner',
    'group',
    'handoff-gen-link',
    'handoff-gen-tmp',
    'holder-group',
    'lock-list',
    'lstart',
    'owner-tmp-pid',
    'ownerless-gen-mtime',
    'ownerless-mtime',
    'ownerless-rmdir',
    'ownerless-tmp-lstat',
    'ownerless-tmp-unlink',
    'reclaim-owner',
    'reclaim-rename',
    'reclaim-rmdir',
    'restore-mkdir',
    'restore-rename',
    'tomb-link',
    'tomb-tmp',
  ],
  product_lock_release: [
    'beacon-gen-end',
    'gen-owner-link',
    'gen-owner-tmp',
    'gone-lstat',
    'gone-owner',
    'group',
    'handoff-gen-link',
    'handoff-gen-tmp',
    'holder-group',
    'lock-list',
    'lock-owner',
    'reclaim-owner',
    'reclaim-rename',
    'reclaim-rmdir',
    'tomb-link',
    'tomb-tmp',
  ],
  run_lock_acquire: [
    'beacon-gen-end',
    'empty-owner-move',
    'end-link',
    'end-tmp',
    'etime',
    'gen-end-read',
    'gen-fields-read',
    'gen-hash',
    'gen-tmp-lstat',
    'gone-lstat',
    'gone-owner',
    'group',
    'handoff-gen-link',
    'handoff-gen-tmp',
    'holder-group',
    'holder-pid',
    'holder-read',
    'holder-relist',
    'inherit-gone-owner',
    'inherit-list',
    'inherit-owner',
    'lock-rmdir',
    'lstart',
    'owner-tmp-pid',
    'owner-undo-link',
    'owner-undo-lstat',
    'owner-undo-rename',
    'ownerless-gen-mtime',
    'ownerless-mtime',
    'ownerless-rmdir',
    'ownerless-tmp-lstat',
    'ownerless-tmp-unlink',
    'pid',
    'reclaim-owner',
    'reclaim-rename',
    'reclaim-rmdir',
    'recover-owner',
    'rename-aside',
    'restore-mkdir',
    'restore-rename',
    'tomb-link',
    'tomb-tmp',
    'why-list',
    'why-owner',
  ],
  run_lock_release: [
    'beacon-gen-end',
    'etime',
    'gen-end-read',
    'gen-fields-read',
    'gen-hash',
    'gen-list',
    'gen-owner-link',
    'gen-owner-tmp',
    'gen-postlist',
    'gen-realpath',
    'gen-root-mkdir',
    'gone-lstat',
    'gone-owner',
    'group',
    'handoff-gen-link',
    'handoff-gen-tmp',
    'holder-group',
    'holder-pid',
    'holder-relist',
    'list-queue',
    'lock-list',
    'lock-owner',
    'lstart',
    'ownerless-gen-mtime',
    'reclaim-owner',
    'reclaim-rename',
    'reclaim-rmdir',
    'recover-owner',
    'rename-aside',
    'restore-mkdir',
    'restore-rename',
    'tomb-link',
    'tomb-tmp',
  ],
  run_lock_release_as_head: [
    'etime',
    'gen-hash',
    'gen-owner-link',
    'gen-owner-tmp',
    'gen-postlist',
    'gone-lstat',
    'gone-owner',
    'group',
    'handoff-gen-link',
    'handoff-gen-tmp',
    'holder-group',
    'lock-list',
    'lstart',
    'ownerless-gen-mtime',
    'reclaim-owner',
    'reclaim-rename',
    'reclaim-rmdir',
    'restore-mkdir',
    'restore-rename',
    'tomb-link',
    'tomb-tmp',
  ],
  run_lock_set_pid: ['end-link', 'end-tmp', 'gen-owner-link', 'gen-owner-tmp', 'tomb-link', 'tomb-tmp'],
};

describe('#4559 the bash fault table: completeness (design §3)', () => {
  it('(b) G1 ratchet: the unreached (entry, point) pairs per entry are the fixed set (401); negative controls: a scene taken away, a count too high', () => {
    const e = ENUM();
    const now = unreachedAll(e, BASH_SCENARIOS, (entry) => resolvedRun(entry).reach);
    const dir = path.join(REPO, 'dev-reports');
    if (fs.existsSync(dir)) {
      const lines = Object.entries(now).map(([k, v]) => `| ${k} | ${v.length} | ${v.join(', ')} |`);
      fs.writeFileSync(
        path.join(dir, 'issue-4559-pr3b-unreached.md'),
        `# #4559 PR-3b: the points each entry reaches in the code but not in its scene (generated by lock-bash-fault-table-4559.test.ts)\n\n| entry | count | points |\n|---|---:|---|\n${lines.join('\n')}\n`,
      );
    }
    expect(ratchet(now, UNREACHED_FIXED)).toEqual([]);
    expect(Object.values(UNREACHED_FIXED).reduce((a, b) => a + b.length, 0)).toBe(401);
    // a scene that reaches nothing (taken away): its entry's set grows, the points named
    const lost = unreachedAll(e, BASH_SCENARIOS, (entry) => (entry === 'lock_release' ? new Map() : resolvedRun(entry).reach));
    expect(ratchet(lost, UNREACHED_FIXED)).toEqual([expect.stringMatching(/^more unreached: lock_release: \+/)]);
    // a point the fixed set has that is reached now: asks to take it out
    expect(ratchet(now, { ...UNREACHED_FIXED, lock_hand_off: [...UNREACHED_FIXED.lock_hand_off, 'neg-x'] })).toEqual(['take out of the fixed set: lock_hand_off: -neg-x']);
    // one gone and one added (the same count): red with both
    const [first, ...rest] = UNREACHED_FIXED.lock_hand_off;
    expect(ratchet(now, { ...UNREACHED_FIXED, lock_hand_off: [...rest, 'neg-x'] })).toEqual([
      `more unreached: lock_hand_off: +${first}`,
      'take out of the fixed set: lock_hand_off: -neg-x',
    ]);
  });

  it('(a) every entry has a scene or reaches no observation point (NOT_ENTRY); negative control: a scene taken out', () => {
    const e = ENUM();
    expect(checkEntries(e, BASH_SCENARIOS)).toEqual([]);
    expect(notEntry(e).length + Object.keys(BASH_SCENARIOS).length).toBe(e.rows.length);
    const without = Object.fromEntries(Object.entries(BASH_SCENARIOS).filter(([k]) => k !== 'lock_hand_off'));
    expect(checkEntries(e, without)).toEqual(['no scene: lock_hand_off']);
  });

  it('(c) every non-literal point is resolved by its callers; negative control: a call with a variable point', () => {
    expect(unresolved(ENUM())).toEqual([]);
    const copy = core().replace('lock_cleanup_on_exit() {\n', 'neg_dyn_x() {\n  lock_obs_owner "$1" /x\n}\nlock_cleanup_on_exit() {\n  neg_dyn_x "$LOB_CLASS"\n');
    expect(unresolved(enumerate(REPO, { [ENUM_FILES.core]: copy })).length).toBe(1);
  });

  it('(f) the enumeration grows with a point inside an observer and with an indented function definition', () => {
    const e0 = ENUM();
    const c = core();
    expect(c.includes(OWNER_HEAD)).toBe(true);
    const e1 = enumerate(REPO, { [ENUM_FILES.core]: c.replace(OWNER_HEAD, `${OWNER_HEAD}  lock_test_obs_fault neg-point-x "$2"\n`) });
    expect(e1.points).toContain('neg-point-x');
    expect(e1.sites.length).toBeGreaterThan(e0.sites.length);
    const ml = fs.readFileSync(`${REPO}/${ENUM_FILES.ml}`, 'utf8');
    const e2 = enumerate(REPO, {
      [ENUM_FILES.ml]: ml.replace(/\nlock_release_held\(\) \{[^\n]*\n/, (m) => `${m}  neg_inner_x() { lock_obs_kill0 neg-kill-x 1; }\n  neg_inner_x\n`),
    });
    expect(e2.defs.length).toBe(e0.defs.length + 1);
    expect(e2.points).toContain('neg-kill-x');
  });

  it("(g) the enumeration's points are scanObservationPoints('bash') over the same text; negative control: a point added to one", () => {
    expect(checkPoints(ENUM(), enumeratedText())).toEqual([]);
    const c = core().replace(OWNER_HEAD, `${OWNER_HEAD}  lock_test_obs_fault neg-point-x "$2"\n`);
    expect(checkPoints(enumerate(REPO, { [ENUM_FILES.core]: c }), enumeratedText())).toEqual(['enumerated only: neg-point-x']);
  });

  it('(i) at every site, the two readings of the values are injected; negative controls: an arm in a wrapped observer, a word in a caller, a value dropped', () => {
    expect(checkValues(ENUM(), {}, injectedValues)).toEqual([]);
    // (1) a new errno arm in lock_obs_owner (wrapped by lock_obs_record and others)
    const c1 = core().replace(OWNER_HEAD, `${OWNER_HEAD}  [ "\${LOB_CODE:-}" = ENOTSUP ] && :\n`);
    expect(checkValues(enumerate(REPO, { [ENUM_FILES.core]: c1 }), { [ENUM_FILES.core]: c1 }, injectedValues).some((l) => l.endsWith(' ENOTSUP'))).toBe(true);
    // (2) an answer word in a caller's case after a site
    const L = core().split('\n');
    const at = L.findIndex((l) => l.includes('lock_obs_owner release-owner "$LOCK_HELD_PATH"'));
    expect(at).toBeGreaterThan(0);
    L.splice(at + 1, 0, '    case "$LOB_CLASS" in gone) ;; esac');
    const c2 = L.join('\n');
    expect(checkValues(enumerate(REPO, { [ENUM_FILES.core]: c2 }), { [ENUM_FILES.core]: c2 }, injectedValues)).toEqual([
      expect.stringMatching(/^lock_cleanup_on_exit verify-run\.sh:\d+:lock_cleanup_on_exit:release-owner ESRCH$/),
    ]);
    // (3) one value not injected
    const drop = (en: string, p: string): string[] => injectedValues(en, p).filter((v) => !(en === 'lock_acquire' && p === 'owner-create' && v === 'EEXIST'));
    expect(checkValues(ENUM(), {}, drop)).toEqual([expect.stringMatching(/^lock_acquire verify-run\.sh:\d+:lock_acquire_path:owner-create EEXIST$/)]);
  });

  it('(j) every scened entry has the JS pair or a BASH_ONLY reason; negative controls: a reason left empty, a pair taken out', () => {
    expect(checkPairs(BASH_SCENARIOS, BASH_ONLY)).toEqual([]);
    expect(checkPairs(BASH_SCENARIOS, { ...BASH_ONLY, lock_child_wait: ' ' })).toEqual(['no JS pair and no reason: lock_child_wait']);
    const { js: _js, ...noPair } = BASH_SCENARIOS.lock_hand_off;
    expect(checkPairs({ ...BASH_SCENARIOS, lock_hand_off: noPair }, BASH_ONLY)).toEqual(['no JS pair and no reason: lock_hand_off']);
  });

  it('the normal table is the heavy one at k = 1 and the last k (every entry, every value kept)', () => {
    const normal = tableRows('ends');
    const all = new Set(tableRows('all').map(rowKey));
    expect(normal.filter((r) => !all.has(rowKey(r)))).toEqual([]);
    for (const entry of Object.keys(BASH_SCENARIOS)) {
      const reach = resolvedRun(entry).reach;
      const kinds = (rows: typeof normal): string[] => [...new Set(rows.map((r) => `${r.point}=${r.code}`))].sort();
      expect(kinds(rowsOf(entry, reach, 'ends'))).toEqual(kinds(rowsOf(entry, reach, 'all')));
    }
  });

  it('redirect 23 (1): every row of the normal and the heavy table is judged on its answer and its disk (no path passes a row unchecked)', () => {
    expect(rowsWithoutAnswerOrDisk(tableRows('ends'))).toEqual([]);
    expect(rowsWithoutAnswerOrDisk(tableRows('all'))).toEqual([]);
  });

  it('KNOWN_DIVERGENCE is empty (after PR-3a2 #4796): every row is compared with the JS as it is', () => {
    expect(KNOWN_DIVERGENCE).toEqual([]);
  });

  it('redirect 25 (2): every pinned wrong-answer exception says why; negative control: an empty reason', () => {
    expect(exceptionsWithoutReason(MUTANT_EXCEPTIONS)).toEqual([]);
    expect(exceptionsWithoutReason({ 'a b#1=EIO result': '  ' })).toEqual(['a b#1=EIO result']);
  });

  it('redirect 25 (4): every reading and exception rule defined is in the registry with a set of rows; negative controls', () => {
    // redirect 28 (2): the heavy table's own rules are pinned in HEAVY_REGISTRY (checked by the heavy run), not here
    const heavy = heavyOnlyRuleIds();
    expect(Object.keys(HEAVY_REGISTRY).sort()).toEqual([...heavy].sort());
    for (const id of heavy) expect(HEAVY_REGISTRY[id].length, id).toBeGreaterThan(0);
    const ids = definedRuleIds().filter((id) => !heavy.includes(id));
    expect(ids.filter((id) => !(REGISTRY[id]?.length > 0))).toEqual([]);
    expect(Object.keys(REGISTRY).filter((id) => !ids.includes(id))).toEqual([]);
    // the comparison names a rule on no row, a row more and a row fewer
    const pinned = { a: ['r1', 'r2'], b: ['r3'] };
    expect(registryDiff(pinned, new Map([['a', new Set(['r1', 'r2', 'r4'])]]))).toEqual(['a: +r4', 'b: on no row (pinned r3)']);
    expect(
      registryDiff(
        pinned,
        new Map([
          ['a', new Set(['r1'])],
          ['b', new Set(['r3'])],
        ]),
      ),
    ).toEqual(['a: -r2']);
  });
});

describe('#4559 the bash fault table: the rows (k = 1 and the last k)', () => {
  const rows = tableRows('ends');
  // redirect 25 (4): the rules' rows; (2): the wrong answers generated per component, and the components seen
  const hits = new Map<string, Set<string>>();
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  const census: CensusAcc = new Map();
  it('has rows for every scened entry', () => {
    expect(new Set(rows.map((r) => r.entry)).size).toBe(Object.keys(BASH_SCENARIOS).length);
  });
  it.each(rows.map((r) => [rowKey(r), r] as const))('%s', (_key, r) => {
    const x = runRow(r);
    const v = rowVerdict(r, x);
    VERDICTS.push({ row: rowKey(r), verdict: v, bash: x.bash, checked: x.checked, hits: x.hits });
    // redirect 27 (2): a rule counts on a row only when taking it out changes the row's verdict
    for (const h of effectiveRules(r, x)) hits.set(h, (hits.get(h) ?? new Set()).add(rowKey(r)));
    countMutants(r, x, counts, seen);
    addCensus(census, r, x);
    expect(v, JSON.stringify(x.bash)).toEqual([]);
  });
  it('redirect 29 (1): the census — every component a row observes has a kind, every kind is red, per path as pinned (CENSUS)', () => {
    const { table, gaps } = censusTable(census);
    const dir = path.join(REPO, 'dev-reports');
    if (fs.existsSync(dir)) fs.writeFileSync(path.join(dir, 'issue-4559-pr3b-census.json'), JSON.stringify({ table, gaps }, null, 1));
    expect(gaps).toEqual([]);
    // every path but the heavy table's own (withdrawn) is on a row of the normal table
    expect(table).toEqual(Object.fromEntries(Object.entries(CENSUS).filter(([p]) => p !== 'withdrawn')));
  });
  it('redirect 25 (4): each rule took effect on the pinned set of rows (more or fewer is red, a rule on no row is red)', () => {
    expect(registryDiff(REGISTRY, hits)).toEqual([]);
  });
  it('redirect 25 (2): every component the rows observe has wrong answers generated (counted)', () => {
    const dir = path.join(REPO, 'dev-reports');
    if (fs.existsSync(dir)) fs.writeFileSync(path.join(dir, 'issue-4559-pr3b-mutant-counts.json'), JSON.stringify(Object.fromEntries([...counts].sort()), null, 1));
    expect([...seen].filter((c) => !(counts.get(c) ?? 0)).sort()).toEqual([]);
  });
});
