/**
 * #4559 PR-3b (redirect 7, 11, 17 (3); design v4 §2, §3): the normal bash fault table — every scened entry, every
 * reached (point, value), at k = 1 and the last k (the heavy table, lock-bash-fault-table-full-4559.test.ts, runs
 * every k). Each row runs the bash (and the JS's pair where there is one) and is checked by runRow: reached, answered,
 * no shell error, no temporary left (but its own .owner-<token>, gone with the release), the row's rule or the JS's
 * answer, the naming. The completeness checks of design §3 run first, each with its negative control.
 *
 * Rows that differ from the JS only as KNOWN_DIVERGENCE says (list-queue#1, before PR-3a2 #4796) pass as known; the
 * leader's rebase after #4796 takes that entry out.
 */
import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import { enumerate, ENUM_FILES } from './lock-bash-fault-enum-4559';
import { BASH_SCENARIOS, ENUM, KNOWN_DIVERGENCE, REPO, resolvedRun, rowsOf, runRow } from './lock-bash-fault-rows-4559';
import {
  BASH_ONLY,
  checkEntries,
  checkPairs,
  checkPoints,
  checkValues,
  enumeratedText,
  injectedValues,
  notEntry,
  rowKey,
  tableRows,
  unresolved,
} from './lock-bash-fault-table-4559';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

const core = (): string => fs.readFileSync(`${REPO}/${ENUM_FILES.core}`, 'utf8');
const OWNER_HEAD = 'lock_obs_owner() { # <point> <dir> [<file>]\n';

describe('#4559 the bash fault table: completeness (design §3)', () => {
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

  it('KNOWN_DIVERGENCE is the working-only list-queue entry (and the D5 self, now never matching)', () => {
    expect(KNOWN_DIVERGENCE.map((k) => k.entry)).toEqual(['lock_release_as_head', '*']);
  });
});

describe('#4559 the bash fault table: the rows (k = 1 and the last k)', () => {
  const rows = tableRows('ends');
  it('has rows for every scened entry', () => {
    expect(new Set(rows.map((r) => r.entry)).size).toBe(Object.keys(BASH_SCENARIOS).length);
  });
  it.each(rows.map((r) => [rowKey(r), r] as const))('%s', (_key, r) => {
    const x = runRow(r);
    expect(
      x.failures.filter((f) => f.kind !== 'known'),
      JSON.stringify(x.bash),
    ).toEqual([]);
  });
});
