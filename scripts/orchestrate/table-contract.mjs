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
 * table-read.mjs `judgeTableAt` (PR-2b r3, re-exported by precheck.mjs) reads every input of the
 * judgement — the marker `TABLE_GATE_MARKER`, the branch's changes and commits, the sidecar — as
 * absent / read / unreadable, and hands the values here: `judgeTable(input, { through: 'contract' })`
 * judges steps 1〜6 (whether a change in the five areas has its table contract; the only verdict),
 * `tableNotes(facts)` turns the table check (step 7) into notes that never fail (human decision
 * 12-02 (b)). A branch whose root has no marker is never judged (I4). The judge runs nothing itself
 * and reads nothing: this module spawns no process and does not import contract.mjs. judgeTable's
 * default (no `through`) is PR-2a's, kept for its tests: steps 1〜7 with readers handed in.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { matchesPath } from './glob-path.mjs';

/** The five areas of team.md §6-2, in its order and its words (I7). */
export const RISK_AREAS = Object.freeze({
  send: '送信の経路と relay',
  lock: 'ロック',
  data: 'データ（migration・DB の書き込み）',
  'public-contract': '公開の API と CLI の契約',
  gate: 'ゲートと検証の定義',
});

/**
 * The five areas as scope globs (read as the scope gate reads them: `[` `]` literal). Wide on
 * purpose (human decision 12-01 Q1); a change that hits one by accident declares
 * `risk: { none: "<reason>" }`.
 */
export const AREA_PATHS = Object.freeze({
  send: [
    'src/lib/session/**',
    'src/lib/tmux/**',
    'src/lib/relay/**',
    'src/lib/send-outcome/**',
    'src/lib/cli-tools/**',
    'src/lib/polling/**',
    'src/lib/prompt-answer-sender.ts',
    'src/lib/session-key-sender.ts',
    'src/lib/timer-manager.ts',
    'src/app/api/worktrees/[id]/{send,direct-input,special-keys,interrupt,respond,prompt-response,terminal}/**',
    'src/hooks/{useSpecialKeys,useDirectInput}.ts',
    'src/types/{terminal-keys,cli-tool-contracts}.ts',
  ],
  lock: [
    '**/*-lock.{ts,tsx,mjs,sh}',
    '**/*-lock-*.{ts,mjs}',
    '**/machine-lock*',
    'src/lib/updates/**',
    'scripts/flow/flow.mjs',
  ],
  data: [
    'src/lib/db/**',
    'src/lib/job-executor.ts',
    'src/lib/mem/**',
    'src/lib/push/{delivery-health,prompt-card-state}.ts',
    'src/lib/schedule-manager.ts',
    'src/lib/skills/{installed-state,operation-audit}.ts',
    'src/lib/cron-parser.ts',
    'scripts/init-and-migrate.ts',
    'scripts/migrate-*.ts',
    'scripts/clean-duplicate-messages.ts',
    'scripts/cleanup-startup-banner-rows.mjs',
    'scripts/history/**',
  ],
  'public-contract': [
    'src/app/api/**',
    'src/cli/**',
    'bin/**',
    'src/types/**',
    'src/lib/ws-server.ts',
    'src/lib/realtime/**',
    'src/lib/tasks/contract-parser.ts',
  ],
  gate: [
    '.commandmate/verify.yaml',
    '.github/workflows/**',
    'src/lib/verification/**',
    'scripts/orchestrate/**',
    'scripts/{run-related-unit-tests,changelog-fragments,count-suppressions,run-lint-sh-if-changed,check-claudemd-size}.mjs',
    'tests/unit/guards/**',
    'tests/helpers/table-test.ts',
    'eslint.config.*',
    'tsconfig*.json',
    'vitest.config.*',
    'package.json',
    '.claude/commands/orchestrate.md',
  ],
});

/**
 * Files that carry an area's marker but are outside AREA_PATHS on purpose (I8). Read by the guard
 * tests/unit/guards/area-paths-markers-4664.test.ts only; a pattern here never removes a file
 * from an area.
 */
export const AREA_EXCLUSIONS = Object.freeze({
  'src/components/worktree/{NavigationButtons,UnsentComposerBar}.tsx':
    '画面が送信の API を呼ぶだけ。打鍵は API の側（src/app/api/worktrees/[id]/… と src/lib/session）で send に当たる',
  'src/config/cli-tool-timing-config.ts': '待ち時間の定数。send-keys の語はコメントの中だけ',
  'src/lib/hooks/**': '生成する hook の設定の文字列の中の語。tmux へは打たない',
  'src/lib/history/user-turn-recorder.ts': '記録の分類のコメントの中の語（tmux send-keys を打つ外のスクリプトの話）。打鍵はしない',
  'scripts/agent-health/**': '日次の確認の道具（隔離の tmux に打つ）。製品の送信の経路でない',
  'scripts/canary/**': 'canary の道具（隔離の tmux に打つ）。製品の送信の経路でない',
  'scripts/spike/**': '実験のスクリプト。製品の経路でない',
  'scripts/measure-tile-polling/**': '計測の道具（計測用の DB に行を入れる）。製品の DB の書き込みの経路でない',
});

/** The file whose presence at a branch's root turns the judge on (PR-2b adds it; I4). */
export const TABLE_GATE_MARKER = 'scripts/orchestrate/table-gate.json';

/**
 * The value the options token's `table:` takes for a sidecar that is not JSON (I-A; precheck.mjs). Since
 * r4 merge-pr and publish-pr compare the fingerprint `tin:` instead (pr-common.mjs assertTableInput); the
 * token stays in the record as a name of the sidecar the precheck saw.
 */
export const UNREADABLE_SIDECAR = 'unreadable';

/**
 * The one reason check: a non-blank string, returned trimmed. Anything else pushes `message`
 * once and returns null.
 *
 * @param {unknown} value
 * @param {string} message
 * @param {string[]} problems
 * @returns {string | null}
 */
export function requireReason(value, message, problems) {
  if (typeof value !== 'string' || value.trim() === '') {
    problems.push(message);
    return null;
  }
  return value.trim();
}

/**
 * The areas `files` hit, in RISK_AREAS order; only areas with a hit are keys.
 *
 * @param {string[]} files repository-relative POSIX paths
 * @returns {Map<string, string[]>}
 */
export function areasOf(files) {
  /** @type {Map<string, string[]>} */
  const areas = new Map();
  for (const area of Object.keys(RISK_AREAS)) {
    const hit = files.filter((file) => AREA_PATHS[area].some((pattern) => matchesPath(pattern, file)));
    if (hit.length > 0) areas.set(area, hit);
  }
  return areas;
}

/** @param {string} worktree @param {number | string} issue */
export function sidecarPath(worktree, issue) {
  return path.join(worktree, '.commandmate', 'tasks', `table-${issue}.json`);
}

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

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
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
const AREA_IDS = Object.keys(RISK_AREAS);
const SIDECAR_TEST = /^tests\/[^\s]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SIDECAR_ORACLE = /^tests\/[^\s]+\.oracle\.tsx?$/;
/** The longest writers.grep contract.mjs accepts. */
const MAX_GREP_LENGTH = 200;
const isMapping = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const climbs = (file) => file.split('/').includes('..');

/**
 * Whether a regular expression has a repeated group whose body repeats or alternates (`(a+)+`,
 * `([a-z]*)*`, `(a|aa)+`): the shapes that backtrack exponentially on a near miss. Read from the
 * source text; a character class and an escape are skipped. Errs on the refusing side.
 */
export function backtracksBadly(source) {
  /** @type {Array<{ risky: boolean }>} */
  const stack = [];
  let lastClosed = null;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') {
      i += 1;
      lastClosed = null;
      continue;
    }
    if (ch === '[') {
      for (i += 1; i < source.length && source[i] !== ']'; i++) if (source[i] === '\\') i += 1;
      lastClosed = null;
      continue;
    }
    if (ch === '(') {
      stack.push({ risky: false });
      lastClosed = null;
      continue;
    }
    if (ch === ')') {
      lastClosed = stack.pop() ?? null;
      continue;
    }
    const repeats = ch === '*' || ch === '+' || (ch === '{' && /^\{\d*,?\d*\}/.test(source.slice(i)));
    if (repeats && lastClosed?.risky) return true;
    if (repeats || ch === '|') {
      for (const group of stack) group.risky = true;
    }
    if (repeats && lastClosed) {
      // A repeated group makes every group around it risky too.
      for (const group of stack) group.risky = true;
    }
    lastClosed = null;
  }
  return false;
}

/**
 * What is wrong with a sidecar's shape — the one contract.mjs writes (`risk` null, `{ areas }` or
 * `{ none }`; `table` null or `{ test, oracle, writers }`) — or null when nothing is (F4). A hand
 * edit can put anything there; the judge never runs a path or a pattern it has not checked here.
 */
export function sidecarShapeProblem(sidecar) {
  if (!isMapping(sidecar)) return 'the sidecar is not a mapping';
  if (sidecar.item !== undefined && sidecar.item !== null && typeof sidecar.item !== 'string') return 'item is not a string';
  const { risk, table } = sidecar;
  if (risk !== undefined && risk !== null) {
    if (!isMapping(risk)) return 'risk is not { areas } nor { none }';
    const keys = Object.keys(risk);
    if (keys.length === 1 && keys[0] === 'none') {
      if (typeof risk.none !== 'string') return 'risk.none is not a string';
    } else if (keys.length === 1 && keys[0] === 'areas') {
      if (!Array.isArray(risk.areas) || risk.areas.length === 0) return 'risk.areas is not a non-empty list';
      const bad = risk.areas.filter((id) => typeof id !== 'string' || !AREA_IDS.includes(id));
      if (bad.length > 0) return `risk.areas names no area: ${bad.map(String).join(', ')}`;
    } else {
      return `risk has the keys ${keys.join(', ') || '(none)'}, not areas or none`;
    }
  }
  if (table !== undefined && table !== null) {
    if (!isMapping(table)) return 'table is not a mapping { test, oracle, writers }';
    if (typeof table.test !== 'string' || !SIDECAR_TEST.test(table.test) || climbs(table.test)) return `table.test is not a test file under tests/ (${String(table.test)})`;
    if (typeof table.oracle !== 'string' || !SIDECAR_ORACLE.test(table.oracle) || climbs(table.oracle)) {
      return `table.oracle is not a tests/…/*.oracle.ts file (${String(table.oracle)})`;
    }
    const writers = table.writers;
    if (writers !== undefined && writers !== null) {
      if (!isMapping(writers)) return 'table.writers is not a mapping { grep, under }';
      if (typeof writers.grep !== 'string' || writers.grep === '' || writers.grep.length > MAX_GREP_LENGTH) {
        return `table.writers.grep is not a regular expression of 1〜${MAX_GREP_LENGTH} characters`;
      }
      try {
        new RegExp(writers.grep);
      } catch (error) {
        return `table.writers.grep is not a JS regular expression (${error.message})`;
      }
      if (backtracksBadly(writers.grep)) return `table.writers.grep /${writers.grep}/ repeats a group that repeats or alternates (it can backtrack for ever)`;
      if (typeof writers.under !== 'string' || writers.under === '' || writers.under.startsWith('/') || climbs(writers.under)) {
        return `table.writers.under is not a directory relative to the worktree root (${String(writers.under)})`;
      }
    }
  }
  return null;
}
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const withoutExtension = (file) => file.replace(/\.[cm]?[jt]sx?$/, '');
const TRAILER = /^table-change:(.*)$/m;

const requireHere = createRequire(import.meta.url);
/** @type {typeof import('typescript') | undefined} */
let typescript;

/**
 * The module specifiers `text` (the file `file`) loads at run time, read from TypeScript's syntax
 * tree (I-B; the reading of tests/unit/guards/route-tmux-reach.ts analyseSource): a value import
 * (a bare `import '<spec>'` too), `export … from` / `export * from`, `import x = require('<spec>')`,
 * and a call `import('<spec>')` / `require('<spec>')` of a string literal. An `import type`, a clause
 * of `type` specifiers only (no default), `export type … from`, `export { type X } from`,
 * `import type x = require(…)`, a comment, a string and a template are not loads. Without
 * `typescript` it throws: the judge fails rather than guess (I-A).
 *
 * @param {string} file repository-relative, for the script kind
 * @param {string} text
 * @returns {string[]}
 */
export function valueSpecifiers(file, text) {
  typescript ??= requireHere('typescript');
  const ts = typescript;
  const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.[cm]?jsx?$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, kind);
  /** @type {string[]} */
  const specs = [];
  const typeOnlyImport = (node) => {
    const clause = node.importClause;
    if (!clause) return false;
    if (clause.isTypeOnly) return true;
    const bindings = clause.namedBindings;
    return !clause.name && bindings !== undefined && ts.isNamedImports(bindings) && bindings.elements.length > 0 && bindings.elements.every((e) => e.isTypeOnly);
  };
  const typeOnlyExport = (node) => {
    if (node.isTypeOnly) return true;
    const clause = node.exportClause;
    return clause !== undefined && ts.isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every((e) => e.isTypeOnly);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteral(node.moduleSpecifier) && !typeOnlyImport(node)) specs.push(node.moduleSpecifier.text);
      return;
    }
    if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && !typeOnlyExport(node)) specs.push(node.moduleSpecifier.text);
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      const ref = node.moduleReference;
      if (!node.isTypeOnly && ts.isExternalModuleReference(ref) && ref.expression && ts.isStringLiteral(ref.expression)) specs.push(ref.expression.text);
      return;
    }
    if (ts.isCallExpression(node)) {
      const [first] = node.arguments;
      const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if ((dynamicImport || isRequire) && first && ts.isStringLiteralLike(first)) specs.push(first.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specs;
}

/** The files under tests/ a test file loads (valueSpecifiers), resolved against its directory (`@tests/` is tests/), without extension. */
function loadedTestFiles(file, text) {
  const found = [];
  for (const spec of valueSpecifiers(file, text)) {
    if (spec.startsWith('@tests/')) found.push(`tests/${spec.slice('@tests/'.length)}`);
    else if (spec.startsWith('.')) found.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)));
  }
  return found.map(withoutExtension);
}

/**
 * Judge a branch against its table contract.
 *
 * `{ through: 'contract' }` (the gate, table-read.mjs judgeTableAt): steps 1〜6 on values — the
 * changed and deleted files, the item and the sidecar (null without one). The marker, the root and
 * step 7 are the read layer's; nothing is read here and no reader is called, whatever the input
 * carries (r3.1 P1-2, r3.2 (4)).
 *
 * Without it (PR-2a's tests): judgeWithReaders, steps 1〜7 with `readFile`, `git`, `listFiles` and
 * `importsOf` handed in.
 *
 * @param {{ base?: string, changed?: string[], deleted?: string[], item?: string | null,
 *   sidecar?: Record<string, any> | null, readFile?: (file: string) => string | null,
 *   listFiles?: (under: string) => string[], importsOf?: (file: string) => string[],
 *   git?: (args: string[]) => string }} input
 * @param {{ through?: 'contract' }} [options]
 * @returns {{ verdict: 'not-applicable' | 'ok' | 'fail', reasons: Array<{ code: string, message: string }>,
 *   waived?: string, areas: string[] }}
 */
export function judgeTable(input, { through } = {}) {
  if (through !== 'contract') return judgeWithReaders(input);
  return judgeOnValues(input);
}

/**
 * Steps 1 and 2b〜6 on values: not-applicable only at step 1 (no change in the five areas and
 * nothing declared); a sidecar of a broken shape is never "nothing declared" (I-A).
 */
function judgeOnValues({ changed = [], deleted = [], item = null, sidecar = null }) {
  const areaMap = areasOf([...changed, ...deleted]);
  const areas = [...areaMap.keys()];
  /** @type {Array<{ code: string, message: string }>} */
  const reasons = [];
  const done = (verdict, extra = {}) => ({ verdict, reasons, areas, ...extra });
  const fail = (code, message) => reasons.push({ code, message });
  const risk = sidecar?.risk ?? null;
  const table = sidecar?.table ?? null;
  const shapeProblem = sidecar === null ? null : sidecarShapeProblem(sidecar);

  // 1. Nothing in the five areas and nothing declared: today's verdict (I1).
  if (areas.length === 0 && !risk && !table && shapeProblem === null) return done('not-applicable');

  // 2b. The sidecar is the shape contract.mjs writes (F4): nothing below runs a path or a pattern it has not checked.
  if (shapeProblem !== null) {
    fail('sidecar-malformed', `sidecar の形が違う（${shapeProblem}）。設定から --worktree つきで生成し直す`);
    return done('fail');
  }

  // 3. A sidecar of another work item.
  if (sidecar && sidecar.item !== null && sidecar.item !== undefined && sidecar.item !== item) {
    fail('other-item', `別の work item の表の契約（sidecar の item ${sidecar.item}、--item ${item ?? '(無し)'}）`);
    return done('fail');
  }

  // 4. A change in an area with no table contract.
  if (areas.length > 0 && !risk) {
    for (const [area, files] of areaMap) {
      for (const file of files) {
        fail(
          'no-contract',
          `${file} は ${area}（${RISK_AREAS[area]}）。表の契約が無い。設定に risk と table（または risk.none と理由）を書いて --worktree つきで生成し直す`
        );
      }
    }
    return done('fail');
  }

  // 5. A waiver.
  if (risk && typeof risk === 'object' && 'none' in risk) {
    const problems = [];
    const reason = requireReason(risk.none, 'risk.none: 免除の理由が空', problems);
    if (reason === null) {
      fail('blank-waiver', problems[0]);
      return done('fail');
    }
    return done('ok', { waived: reason });
  }

  // 6. The declared areas cover the change, and there is a table.
  const declared = Array.isArray(risk?.areas) ? risk.areas : [];
  for (const area of areas) {
    if (!declared.includes(area)) fail('area-not-declared', `${areaMap.get(area).join(', ')} は ${area} に当たるが risk に無い`);
  }
  if (!table) fail('no-table', `risk [${declared.join(', ')}] requires table`);
  return done(reasons.length > 0 ? 'fail' : 'ok');
}

/**
 * PR-2a's judgement (judgeTable without `through`), kept for its tests: the marker in the working
 * tree by `readFile`, the root by `git`, then steps 2b〜6 (judgeOnValues) and the table check
 * (step 7) as a verdict, on facts read by the readers handed in. A reader that throws throws here.
 * The gate never comes here (table-read.mjs passes `through: 'contract'`; a guard holds every call).
 */
function judgeWithReaders(input) {
  const { base, deleted = [], sidecar = null, readFile, git } = input;
  const onValues = judgeOnValues(input);
  if (onValues.verdict === 'not-applicable') return onValues;
  const { areas } = onValues;
  const failed = (code, message) => ({ verdict: 'fail', reasons: [{ code, message }], areas });

  // 2. The marker. Without it in HEAD, git is never read (the root is an ancestor of HEAD).
  if (readFile(TABLE_GATE_MARKER) === null) {
    if (deleted.includes(TABLE_GATE_MARKER)) return failed('marker-deleted', `${TABLE_GATE_MARKER} を消している（表の契約の照合の印。ゲートの定義の変更）`);
    return { verdict: 'not-applicable', reasons: [], areas };
  }
  const own = lines(git(['rev-list', '--reverse', '--first-parent', '--no-merges', `${base}..HEAD`]));
  if (own.length === 0) {
    // F6: the work came in by merges only — there is no root to read, so nothing says it is old.
    return failed('no-own-commit', `${base}..HEAD に first-parent の merge でないコミットが無い（枝の根を決められない）。作業は枝に直にコミットする`);
  }
  const first = own[0];
  let rootListing;
  try {
    rootListing = git(['ls-tree', '--name-only', `${first}^`, '--', TABLE_GATE_MARKER]);
  } catch (error) {
    // F5: a root git cannot read (a shallow boundary, the first commit of the repository) is not "no marker".
    const why = error instanceof Error ? error.message.split('\n')[0] : String(error);
    return failed('root-unreadable', `枝の根 ${first}^ を git が読めない（shallow など）。根の印を確かめられない: ${why}`);
  }
  // The branch started before the marker: a refresh merge does not move its root (I4) — but with the
  // marker in HEAD a broken sidecar is still a fail (I-A).
  if (!lines(rootListing).includes(TABLE_GATE_MARKER)) {
    return sidecar === null || sidecarShapeProblem(sidecar) === null ? { verdict: 'not-applicable', reasons: [], areas } : onValues;
  }
  if (onValues.verdict !== 'ok' || onValues.waived !== undefined) return onValues;

  // 7. The table itself, a verdict here (PR-2a).
  const table = sidecar.table;
  const read = (value) => ({ state: 'read', value });
  const text = (file) => {
    const found = readFile(file);
    return found === null ? { state: 'absent' } : read(found);
  };
  const test = text(table.test);
  const oracle = text(table.oracle);
  const firstFiles = read(lines(git(['diff-tree', '--no-commit-id', '--name-only', '-r', first])));
  const closure = oracle.state === 'read' ? importClosure(table.oracle, input.importsOf) : [table.oracle];
  const changers = lines(git(['log', '--first-parent', '--no-merges', '--format=%H', `${first}..HEAD`, '--', ...closure])).map((sha) => ({
    sha,
    body: git(['log', '-1', '--format=%B', sha]),
  }));
  const blob = (rev) => {
    try {
      return git(['rev-parse', '--verify', '--quiet', rev]).trim() || null;
    } catch {
      return null;
    }
  };
  const merges = [];
  for (const merge of lines(git(['rev-list', '--first-parent', '--merges', `${first}..HEAD`]))) {
    const edited = closure.some((file) => {
      const ownBlob = blob(`${merge}:${file}`);
      return ownBlob !== blob(`${merge}^1:${file}`) && ownBlob !== blob(`${merge}^2:${file}`);
    });
    if (edited) merges.push({ sha: merge, body: git(['log', '-1', '--format=%B', merge]) });
  }
  let writers = null;
  if (table.writers) {
    const pattern = new RegExp(table.writers.grep);
    const hits = input.listFiles(table.writers.under).filter((file) => {
      const found = readFile(file);
      return found !== null && pattern.test(found);
    });
    writers = read({ hits, tracked: hits.length > 0 ? input.listFiles('') : [] });
  }
  const reasons = checkTable({ table, first, test, oracle, firstFiles, closure: read(closure), changers: read(changers), merges: read(merges), writers });
  return { ...onValues, verdict: reasons.length > 0 ? 'fail' : 'ok', reasons };
}

/**
 * @typedef {{ state: 'absent' } | { state: 'read', value: any } | { state: 'unreadable', why: string }} Fact
 * @typedef {{ table: { test: string, oracle: string, writers?: { grep: string, under: string } | null },
 *   first: string, test: Fact, oracle: Fact, firstFiles: Fact, closure: Fact, changers: Fact, merges: Fact,
 *   writers: Fact | null }} TableFacts
 *   test / oracle: the text at HEAD (absent: not there); firstFiles: what the first commit changed;
 *   closure: the oracle and the tests/ files it loads; changers: the non-merge commits that changed
 *   the closure after the first, with their bodies; merges: the merges whose closure differs from
 *   both parents, with their bodies; writers: the files writers.grep hits under writers.under and the
 *   tracked files (null without writers).
 */

/** The table check (step 7) on facts, as notes: each `ok`, `ng` (with its reasons) or `unknown` (a fact could not be read). */
function tableFindings(facts) {
  const { table, first } = facts;
  const unknown = (...inputs) => {
    const why = inputs.filter((fact) => fact && fact.state === 'unreadable').map((fact) => fact.why);
    return { state: 'unknown', reasons: [], why };
  };
  const judged = (reasons) => ({ state: reasons.length > 0 ? 'ng' : 'ok', reasons, why: [] });
  const finding = (code, message) => ({ code, message });
  /** @type {Record<string, { state: 'ok' | 'ng' | 'unknown', reasons: Array<{ code: string, message: string }>, why: string[] }>} */
  const notes = {};

  // test: there, calls defineTableTest, loads the oracle (a value import: F8, I-B).
  if (facts.test.state === 'unreadable') notes.test = unknown(facts.test);
  else if (facts.test.state === 'absent') notes.test = judged([finding('test-missing', `表の試験 ${table.test} が HEAD に無い`)]);
  else {
    const reasons = [];
    if (!/\bdefineTableTest\s*\(/.test(facts.test.value)) reasons.push(finding('test-no-mouth', `${table.test} が defineTableTest を呼んでいない`));
    let loaded = null;
    try {
      loaded = loadedTestFiles(table.test, facts.test.value);
    } catch (error) {
      notes.test = { state: 'unknown', reasons: [], why: [`the imports of ${table.test} cannot be read: ${error instanceof Error ? error.message : String(error)}`] };
    }
    if (loaded !== null) {
      if (!loaded.includes(withoutExtension(table.oracle))) reasons.push(finding('test-no-oracle-import', `${table.test} が ${table.oracle} を import していない`));
      notes.test = judged(reasons);
    }
  }

  // oracle: there.
  if (facts.oracle.state === 'unreadable') notes.oracle = unknown(facts.oracle);
  else notes.oracle = judged(facts.oracle.state === 'absent' ? [finding('oracle-missing', `oracle ${table.oracle} が HEAD に無い`)] : []);

  // (i) The first commit is the table alone.
  if (facts.firstFiles.state !== 'read') notes['first-commit'] = unknown(facts.firstFiles);
  else {
    const firstFiles = facts.firstFiles.value;
    const outside = firstFiles.filter((file) => !file.startsWith('tests/'));
    const missing = [table.test, table.oracle].filter((file) => !firstFiles.includes(file));
    const reasons = [];
    if (outside.length > 0 || missing.length > 0) {
      const what = [outside.length > 0 ? `tests/ の外 ${outside.join(', ')}` : null, missing.length > 0 ? `${missing.join(', ')} が無い` : null]
        .filter(Boolean)
        .join('、');
      reasons.push(finding('first-commit', `1 コミット目 ${first} は表の試験だけのコミットでない（${what}）`));
    }
    notes['first-commit'] = judged(reasons);
  }

  // (i) Later changes to the oracle's closure carry `table-change: <reason>`: the commits, then the merges.
  const trailer = (closure, sha, body, why) => {
    const match = TRAILER.exec(body);
    if (!match) return [finding('table-change-missing', `${closure.join(', ')} を ${sha} が変えた（${why}）のに本文に table-change: が無い`)];
    const problems = [];
    if (requireReason(match[1], `${sha} の table-change: の理由が空`, problems) === null) return [finding('table-change-blank', problems[0])];
    return [];
  };
  for (const [code, fact, why] of [
    ['table-change', facts.changers, 'コミット'],
    ['merge', facts.merges, 'merge で両方の親と違う'],
  ]) {
    if (facts.closure.state !== 'read' || fact.state !== 'read') notes[code] = unknown(facts.closure, fact);
    else notes[code] = judged(fact.value.flatMap(({ sha, body }) => trailer(facts.closure.value, sha, body, why)));
  }

  // (ii') Every writer is named in the test or the oracle.
  if (facts.writers !== null && table.writers) {
    if (facts.writers.state !== 'read') notes.writers = unknown(facts.writers);
    else {
      const { hits, tracked } = facts.writers.value;
      const reasons = [];
      if (hits.length === 0) {
        reasons.push(finding('writers-none', `writers の grep /${table.writers.grep}/ が ${table.writers.under} の下で 1 件も当たらない`));
      } else {
        const name = (file) => withoutExtension(path.posix.basename(file));
        const texts = `${facts.test.state === 'read' ? facts.test.value : ''}\n${facts.oracle.state === 'read' ? facts.oracle.value : ''}`;
        // F7: a name counts as a word of its own, not inside a longer one (`db` in `dbx-store`).
        const asWord = (word) => new RegExp(`(?:^|[^\\w$-])${escapeRegExp(word)}(?=$|[^\\w$-])`).test(texts);
        for (const hit of hits) {
          const unique = tracked.filter((file) => name(file) === name(hit)).length <= 1;
          const named = unique ? asWord(name(hit)) : texts.includes(hit);
          if (!named) reasons.push(finding('writer-unnamed', `書き手 ${hit} が表の試験にも oracle にも出ない（${unique ? `名前 ${name(hit)}` : 'パス'}で書く）`));
        }
      }
      notes.writers = judged(reasons);
    }
  }
  return notes;
}

/**
 * The table check (step 7) as PR-2a's verdict: every finding of tableFindings, in its order. A fact
 * that could not be read throws (the default judgeTable is fail-closed by its caller's catch).
 *
 * @param {TableFacts} facts
 * @returns {Array<{ code: string, message: string }>}
 */
function checkTable(facts) {
  const notes = tableFindings(facts);
  const unread = Object.entries(notes).filter(([, note]) => note.state === 'unknown');
  if (unread.length > 0) throw new Error(unread.map(([code, note]) => `${code}: ${note.why.join('; ')}`).join('; '));
  return Object.values(notes).flatMap((note) => note.reasons);
}

/**
 * The table check (step 7) as notes, never the verdict (human decision 12-02 (b)): one per check —
 * `test`, `oracle`, `first-commit`, `table-change`, `merge`, and `writers` when the table names
 * writers — each `ok`, `ng` (its findings in `details`) or `unknown` (a fact could not be read: never
 * ok). table-read.mjs judgeTableAt reads the facts. It does not throw.
 *
 * @param {TableFacts} facts
 * @returns {Array<{ code: string, state: 'ok' | 'ng' | 'unknown', details: string[] }>}
 */
export function tableNotes(facts) {
  return Object.entries(tableFindings(facts)).map(([code, note]) => ({
    code,
    state: note.state,
    details: note.state === 'unknown' ? note.why : note.reasons.map((reason) => `${reason.code}: ${reason.message}`),
  }));
}
