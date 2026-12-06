/**
 * The table contract of the five high-risk areas, and its one judge (Issue #4664 PR-2a).
 *
 * docs/orchestrate/team.md §6-2 says a change to one of five areas — the send path and relay,
 * locks, data (migrations, DB writes), the public API and CLI contract, the gate and verification
 * definitions — is written from the start as invariants + a table test of every combination,
 * red first. This module is the code's copy of that rule:
 *
 * - `RISK_AREAS`: the five names, as team.md writes them (I7: a docs test binds the two);
 * - `AREA_PATHS`: the five as paths (Q1 of 12-01: wide). `AREA_EXCLUSIONS`: files that carry a
 *   marker of an area (`sendKeys(`, a DB write, `acquire…Lock`) but are deliberately outside it,
 *   each with a reason (I8: a guard test binds the two to the tree);
 * - the sidecar `<worktree>/.commandmate/tasks/table-<issue>.json` contract.mjs writes from a
 *   config's `risk` / `table` (git ignores it);
 * - `judgeTable`: the one judge. `requireReason`: the one reason check (routes, `risk.none`,
 *   `table-change:`).
 *
 * Nothing calls `judgeTable`: it is PR-2a's judge, kept for its tests (#4664 PR-2b α, R-e 1).
 * precheck judges through table-read.mjs readTableInput → table-seal.mjs sealFor →
 * table-judge.mjs judgeFacts, and the areas, the marker and `requireReason` now live in
 * table-judge.mjs (re-exported here). The table check (step 7) is a note, never a verdict
 * (table-notes.mjs through `tableCheck`). This module runs nothing itself — git, the working tree
 * and the import graph come in through its input (I6); it does not import contract.mjs.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AREA_EXCLUSIONS, AREA_PATHS, RISK_AREAS, TABLE_GATE_MARKER, areasOf, judgeOnValues, requireReason } from './table-judge.mjs';
import { canonical, sidecarPath } from './table-read.mjs';

// The areas, the marker and the reason check live in table-judge.mjs (#4664 PR-2b α, r6.5 §1-1);
// the sidecar's path and the canonical form in table-read.mjs. Re-exported for the callers of 2a.
export { AREA_EXCLUSIONS, AREA_PATHS, RISK_AREAS, TABLE_GATE_MARKER, areasOf, requireReason, sidecarPath };

/** The sidecar, or null when there is none. An unreadable one throws (fail-closed for a reader). */
export function readSidecar(worktree, issue) {
  const file = sidecarPath(worktree, issue);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** @param {string} worktree @param {{ issue: number }} sidecar */
export function writeSidecar(worktree, sidecar) {
  const file = sidecarPath(worktree, sidecar.issue);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(sidecar, null, 2)}\n`);
  return file;
}

/** Remove the sidecar of `issue`; an absent one is not an error. */
export function removeSidecar(worktree, issue) {
  fs.rmSync(sidecarPath(worktree, issue), { force: true });
}

/**
 * 12 hex characters of the fields the judge reads (`item`, `risk`, `table`, `scopeAreas`). `key`
 * only names the contract in logs, so a re-instruction (r2 → r3) keeps the hash.
 */
export function sidecarHash(sidecar) {
  const judged = {
    item: sidecar?.item ?? null,
    risk: sidecar?.risk ?? null,
    table: sidecar?.table ?? null,
    scopeAreas: sidecar?.scopeAreas ?? null,
  };
  return crypto.createHash('sha256').update(canonical(judged)).digest('hex').slice(0, 12);
}

/**
 * `start` and every file under tests/ it reaches by `importsOf` (value imports, already resolved
 * to repository paths), transitively; `start` first.
 *
 * @param {string} start
 * @param {(file: string) => string[]} importsOf
 */
export function importClosure(start, importsOf) {
  const seen = [start];
  for (let i = 0; i < seen.length; i++) {
    for (const next of importsOf(seen[i])) {
      if (next.startsWith('tests/') && !seen.includes(next)) seen.push(next);
    }
  }
  return seen;
}

const lines = (text) => text.split('\n').map((line) => line.trim()).filter(Boolean);
const withoutExtension = (file) => file.replace(/\.[cm]?[jt]sx?$/, '');
const TRAILER = /^table-change:(.*)$/m;

/** The specifiers a test file loads, resolved against its directory (`@tests/` is tests/). */
function specifiersOf(file, text) {
  const found = [];
  for (const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)) {
    const spec = match[1];
    if (spec.startsWith('@tests/')) found.push(`tests/${spec.slice('@tests/'.length)}`);
    else if (spec.startsWith('.')) found.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)));
  }
  return found.map(withoutExtension);
}

/**
 * Judge a branch against its table contract.
 *
 * @param {{ base: string, changed: string[], deleted: string[], item: string | null,
 *   sidecar: Record<string, any> | null,
 *   readFile: (file: string) => string | null, listFiles: (under: string) => string[],
 *   importsOf: (file: string) => string[], git: (args: string[]) => string }} input
 * @returns {{ verdict: 'not-applicable' | 'ok' | 'fail', reasons: Array<{ code: string, message: string }>,
 *   waived?: string, areas: string[] }}
 */
export function judgeTable(input) {
  const { base, changed = [], deleted = [], item = null, sidecar = null, readFile, git } = input;
  const areas = [...areasOf([...changed, ...deleted]).keys()];
  /** @type {Array<{ code: string, message: string }>} */
  const reasons = [];
  const done = (verdict, extra = {}) => ({ verdict, reasons, areas, ...extra });
  const fail = (code, message) => reasons.push({ code, message });
  const risk = sidecar?.risk ?? null;
  const table = sidecar?.table ?? null;

  // 1. Nothing in the five areas and nothing declared: today's verdict (I1).
  if (areas.length === 0 && !risk && !table) return done('not-applicable');

  // 2. The marker. Without it in HEAD, git is never read (the root is an ancestor of HEAD).
  if (readFile(TABLE_GATE_MARKER) === null) {
    if (deleted.includes(TABLE_GATE_MARKER)) {
      fail('marker-deleted', `${TABLE_GATE_MARKER} を消している（表の契約の照合の印。ゲートの定義の変更）`);
      return done('fail');
    }
    return done('not-applicable');
  }
  const own = lines(git(['rev-list', '--reverse', '--first-parent', '--no-merges', `${base}..HEAD`]));
  if (own.length === 0) return done('not-applicable');
  const first = own[0];
  try {
    git(['cat-file', '-e', `${first}^:${TABLE_GATE_MARKER}`]);
  } catch {
    // The branch started before the marker: a refresh merge does not move its root (I4).
    return done('not-applicable');
  }

  // 3〜6. The steps on values: table-judge.mjs judgeOnValues (#4664 PR-2b α, r6.5 §1-1).
  const onValues = judgeOnValues({ changed, deleted, item, sidecar });
  reasons.push(...onValues.reasons);
  if (onValues.verdict !== 'ok' || onValues.waived !== undefined) return done(onValues.verdict, onValues.waived === undefined ? {} : { waived: onValues.waived });

  // 7. The table itself.
  checkTable(input, table, first, fail);
  return done(reasons.length > 0 ? 'fail' : 'ok');
}

/**
 * The table check (step 7) alone, as reasons: table-notes.mjs reads its readers for precheck's
 * notes (#4664 PR-2b α: a note in the log, never the verdict).
 *
 * @param {{ readFile: (file: string) => string | null, listFiles: (under: string) => string[],
 *   importsOf: (file: string) => string[], git: (args: string[]) => string }} readers
 * @param {{ test: string, oracle: string, writers?: { grep: string, under: string } | null }} table
 * @param {string} first the branch's first own commit
 * @returns {Array<{ code: string, message: string }>}
 */
export function tableCheck(readers, table, first) {
  /** @type {Array<{ code: string, message: string }>} */
  const found = [];
  checkTable(readers, table, first, (code, message) => found.push({ code, message }));
  return found;
}

function checkTable({ readFile, listFiles, importsOf, git }, table, first, fail) {
  const testText = readFile(table.test);
  const oracleText = readFile(table.oracle);
  if (testText === null) {
    fail('test-missing', `表の試験 ${table.test} が HEAD に無い`);
  } else {
    if (!/\bdefineTableTest\s*\(/.test(testText)) fail('test-no-mouth', `${table.test} が defineTableTest を呼んでいない`);
    if (!specifiersOf(table.test, testText).includes(withoutExtension(table.oracle))) {
      fail('test-no-oracle-import', `${table.test} が ${table.oracle} を import していない`);
    }
  }
  if (oracleText === null) fail('oracle-missing', `oracle ${table.oracle} が HEAD に無い`);

  // (i) The first commit is the table alone.
  const firstFiles = lines(git(['diff-tree', '--no-commit-id', '--name-only', '-r', first]));
  const outside = firstFiles.filter((file) => !file.startsWith('tests/'));
  const missing = [table.test, table.oracle].filter((file) => !firstFiles.includes(file));
  if (outside.length > 0 || missing.length > 0) {
    const what = [outside.length > 0 ? `tests/ の外 ${outside.join(', ')}` : null, missing.length > 0 ? `${missing.join(', ')} が無い` : null]
      .filter(Boolean)
      .join('、');
    fail('first-commit', `1 コミット目 ${first} は表の試験だけのコミットでない（${what}）`);
  }

  // (i) Later changes to the oracle's closure carry `table-change: <reason>`.
  const closure = oracleText === null ? [table.oracle] : importClosure(table.oracle, importsOf);
  const trailer = (sha, why) => {
    const body = git(['log', '-1', '--format=%B', sha]);
    const match = TRAILER.exec(body);
    if (!match) {
      fail('table-change-missing', `${closure.join(', ')} を ${sha} が変えた（${why}）のに本文に table-change: が無い`);
      return;
    }
    const problems = [];
    if (requireReason(match[1], `${sha} の table-change: の理由が空`, problems) === null) fail('table-change-blank', problems[0]);
  };
  for (const sha of lines(git(['log', '--first-parent', '--no-merges', '--format=%H', `${first}..HEAD`, '--', ...closure]))) {
    trailer(sha, 'コミット');
  }
  const blob = (rev) => {
    try {
      return git(['rev-parse', '--verify', '--quiet', rev]).trim() || null;
    } catch {
      return null;
    }
  };
  for (const merge of lines(git(['rev-list', '--first-parent', '--merges', `${first}..HEAD`]))) {
    const edited = closure.some((file) => {
      const own = blob(`${merge}:${file}`);
      return own !== blob(`${merge}^1:${file}`) && own !== blob(`${merge}^2:${file}`);
    });
    if (edited) trailer(merge, 'merge で両方の親と違う');
  }

  // (ii') Every writer is named in the test or the oracle.
  if (table.writers) {
    const pattern = new RegExp(table.writers.grep);
    const hits = listFiles(table.writers.under).filter((file) => {
      const text = readFile(file);
      return text !== null && pattern.test(text);
    });
    if (hits.length === 0) {
      fail('writers-none', `writers の grep /${table.writers.grep}/ が ${table.writers.under} の下で 1 件も当たらない`);
      return;
    }
    const tracked = listFiles('');
    const name = (file) => withoutExtension(path.posix.basename(file));
    const texts = `${testText ?? ''}\n${oracleText ?? ''}`;
    for (const hit of hits) {
      const unique = tracked.filter((file) => name(file) === name(hit)).length <= 1;
      const named = unique ? texts.includes(name(hit)) : texts.includes(hit);
      if (!named) {
        fail('writer-unnamed', `書き手 ${hit} が表の試験にも oracle にも出ない（${unique ? `名前 ${name(hit)}` : 'パス'}で書く）`);
      }
    }
  }
}
