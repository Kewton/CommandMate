/**
 * An answer that says "could not be read" is never taken for "free" or "taken" (Issue #4934 S1b, 表 A).
 *
 * The five files are held literally: resource-budget.mjs, precheck.mjs, merge-pr.mjs, merge-train.mjs and
 * wait-verify.mjs. Only the answers of the functions named below are looked at.
 *
 * - A1: resource-budget.mjs takes `acquireMachineLockSync`, `sleepSync` and `parseEtime` from
 *   machine-lock-sync.mjs, and nothing else (no reading of the lock's own files).
 * - A3: no statement drops the answer of `askWait`, `budgetedWait`, `budgetedAcquire`, `waitHeavy`, `waitHeavyStep`.
 * - A5: the answers of `askWait`, `budgetedWait`, `budgetedAcquire` and precheck's `acquireHeavyLock` are
 *   judged by `state === 'free'` / `!== 'free'` and `acquired === true` / `!== true` only; the answer of
 *   `waitForNoHeavy` by `unreadable === null` / `!== null` only.
 * - A5b: `timedOut` is read in precheck.mjs's `stepWaitHeld` only.
 * - A6: in resource-budget.mjs, only `boundedStartOf` answers `null` / `[]` / `false` / `undefined` from a
 *   `catch` or from a branch on a `status` (its null is "a live ticket": the side that waits).
 *
 * What it is for: a call written directly, an answer dropped, an answer read as a truth value — by
 * oversight. A deliberate way round (an alias, a value carried through another variable) is out of its
 * reach, and so are an empty `catch` and a test of existence that answers `[]`: 表 F of
 * resource-budget-4934.test.ts puts those faults in for real. Out of scope: the locks of merge-pr and
 * merge-train themselves, and wait-verify's reads of tasks and verdicts (#4967).
 *
 * Read from TypeScript's syntax tree. The negative controls are the same sources with one piece of code
 * added, held in memory.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ORCH = path.resolve(__dirname, '../../../scripts/orchestrate');
const BUDGET = 'resource-budget.mjs';
const PRECHECK = 'precheck.mjs';
const TARGETS = [BUDGET, PRECHECK, 'merge-pr.mjs', 'merge-train.mjs', 'wait-verify.mjs'];

const LOCK_NAMES = ['acquireMachineLockSync', 'parseEtime', 'sleepSync'];
const NOT_DROPPED = new Set(['askWait', 'budgetedWait', 'budgetedAcquire', 'waitHeavy', 'waitHeavyStep']);
const JUDGED = new Set(['askWait', 'budgetedWait', 'budgetedAcquire']);

type Source = { file: string; ast: ts.SourceFile };
const parse = (file: string, text: string): Source => ({ file, ast: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS) });
const textOf = (file: string) => fs.readFileSync(path.join(ORCH, file), 'utf8');
const real = (file: string) => parse(file, textOf(file));
/** The file with `code` added at its end. */
const copyWith = (file: string, code: string) => parse(file, `${textOf(file)}\n${code}\n`);

const at = ({ file, ast }: Source, node: ts.Node) => `${file}:${ast.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.getText().replace(/\s+/g, ' ').slice(0, 80)}`;
function walk(node: ts.Node, visit: (node: ts.Node) => void) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}
/** The name a call goes by: `f(…)`, `x.f(…)`, `x?.f?.(…)`. */
function calledName(node: ts.Node): string | null {
  if (!ts.isCallExpression(node)) return null;
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
}
const bare = (node: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isVoidExpression(node) ? bare(node.expression) : node;
/** The names of the functions around a node, the nearest first. */
function functionsAround(node: ts.Node): string[] {
  const names: string[] = [];
  for (let up: ts.Node | undefined = node.parent; up; up = up.parent) {
    if (ts.isFunctionDeclaration(up) && up.name) names.push(up.name.text);
    if (ts.isArrowFunction(up) && ts.isVariableDeclaration(up.parent) && ts.isIdentifier(up.parent.name)) names.push(up.parent.name.text);
  }
  return names;
}

function lockImports({ ast }: Source): string[] {
  const names: string[] = [];
  for (const statement of ast.statements) {
    if (!ts.isImportDeclaration(statement) || !(statement.moduleSpecifier as ts.StringLiteral).text.endsWith('/machine-lock-sync.mjs')) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) names.push(...bindings.elements.map((e) => (e.propertyName ?? e.name).text));
    else names.push('*');
  }
  return names.sort();
}

function dropped(source: Source): string[] {
  const found: string[] = [];
  walk(source.ast, (node) => {
    if (ts.isExpressionStatement(node) && NOT_DROPPED.has(calledName(bare(node.expression)) ?? '')) found.push(at(source, node));
  });
  return found;
}

const scopeOf = (node: ts.Node): ts.Node => {
  for (let up = node.parent; up; up = up.parent) if (ts.isBlock(up) || ts.isSourceFile(up)) return up;
  return node.getSourceFile();
};
/** A call of `names` that gives the value of the expression itself, not one inside a function in it. */
function givenBy(node: ts.Node, names: Set<string>): boolean {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return false;
  if (names.has(calledName(node) ?? '')) return true;
  if (ts.isCallExpression(node)) return false;
  return ts.forEachChild(node, (child) => givenBy(child, names) || undefined) ?? false;
}

/** The judgements of one answer that are not the affirmative one, and how many affirmative ones there are. */
function judgements(source: Source, names: Set<string>, affirmative: Record<string, string>): { answers: number; good: number; bad: string[] } {
  const out = { answers: 0, good: 0, bad: [] as string[] };
  const isTruth = (node: ts.Node): boolean => {
    const up = node.parent;
    if (ts.isParenthesizedExpression(up)) return isTruth(up);
    if (ts.isPrefixUnaryExpression(up)) return up.operator === ts.SyntaxKind.ExclamationToken;
    if (ts.isIfStatement(up) || ts.isWhileStatement(up) || ts.isDoStatement(up)) return up.expression === node;
    if (ts.isConditionalExpression(up)) return up.condition === node;
    if (ts.isCallExpression(up)) return up.expression.getText() === 'Boolean';
    return ts.isBinaryExpression(up) && (up.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || up.operatorToken.kind === ts.SyntaxKind.BarBarToken);
  };
  const EQUALITY = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);
  walk(source.ast, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer || !givenBy(node.initializer, names)) return;
    out.answers += 1;
    const name = node.name.text;
    walk(scopeOf(node), (use) => {
      if (!ts.isIdentifier(use) || use.text !== name || use === node.name) return;
      if (ts.isPropertyAccessExpression(use.parent) && use.parent.name === use) return;
      if (ts.isPropertyAssignment(use.parent) && use.parent.name === use) return;
      const read = ts.isPropertyAccessExpression(use.parent) && use.parent.expression === use ? use.parent : null;
      const value: ts.Node = read ?? use;
      const up = value.parent;
      if (ts.isBinaryExpression(up) && EQUALITY.has(up.operatorToken.kind)) {
        const other = up.left === value ? up.right : up.left;
        const strict = up.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || up.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken;
        if (strict && read && affirmative[read.name.text] === other.getText().replace(/"/g, "'")) out.good += 1;
        else out.bad.push(at(source, up));
      } else if (isTruth(value)) out.bad.push(at(source, up));
    });
  });
  return out;
}
const judgedIn = (file: string) => (file === PRECHECK ? new Set([...JUDGED, 'acquireHeavyLock']) : JUDGED);
const answersOf = (source: Source) => judgements(source, judgedIn(source.file), { state: "'free'", acquired: 'true' });
const tablesOf = (source: Source) => judgements(source, new Set(['waitForNoHeavy']), { unreadable: 'null' });

function timedOutReads(source: Source): { where: string; inside: string[] }[] {
  const found: { where: string; inside: string[] }[] = [];
  walk(source.ast, (node) => {
    const read =
      (ts.isPropertyAccessExpression(node) && node.name.text === 'timedOut') ||
      (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText() === 'timedOut') ||
      (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && node.argumentExpression.text === 'timedOut');
    if (read) found.push({ where: at(source, node), inside: functionsAround(node) });
  });
  return found;
}
const timedOutElsewhere = (source: Source) =>
  timedOutReads(source).filter((r) => !(source.file === PRECHECK && r.inside.includes('stepWaitHeld'))).map((r) => r.where);

const isNothing = (node: ts.Expression | undefined): boolean => {
  if (!node) return true;
  const value = bare(node);
  return value.kind === ts.SyntaxKind.NullKeyword || value.kind === ts.SyntaxKind.FalseKeyword ||
    (ts.isIdentifier(value) && value.text === 'undefined') || (ts.isArrayLiteralExpression(value) && value.elements.length === 0);
};
function nothingAnswered(source: Source): { where: string; inside: string[] }[] {
  const found: { where: string; inside: string[] }[] = [];
  walk(source.ast, (node) => {
    if (!ts.isReturnStatement(node) || !isNothing(node.expression)) return;
    let failed = false;
    for (let up: ts.Node = node; up.parent && !ts.isFunctionLike(up); up = up.parent) {
      if (ts.isCatchClause(up)) failed = true;
      if (ts.isIfStatement(up.parent) && up.parent.expression !== up && /\bstatus\b/.test(up.parent.expression.getText())) failed = true;
    }
    if (failed) found.push({ where: at(source, node), inside: functionsAround(node) });
  });
  return found;
}
const nothingElsewhere = (source: Source) => nothingAnswered(source).filter((r) => !r.inside.includes('boundedStartOf')).map((r) => r.where);

describe('#4934 S1b 表 A: an answer that could not be read is never taken for free or taken', () => {
  it('A1: resource-budget.mjs takes three names from machine-lock-sync.mjs', () => {
    expect(lockImports(real(BUDGET))).toEqual(LOCK_NAMES);
    const reading = copyWith(BUDGET, "import { listQueue, readHolder } from './machine-lock-sync.mjs';");
    expect(lockImports(reading)).not.toEqual(LOCK_NAMES);
  });

  it('A3: no statement drops the answer of a wait or of an acquisition', () => {
    expect(TARGETS.flatMap((file) => dropped(real(file)))).toEqual([]);
    for (const [file, code] of [
      ['wait-verify.mjs', 'function copy(waitHeavy) { waitHeavy?.(); }'],
      ['merge-pr.mjs', 'function copy(deps) { deps.waitHeavy?.(); }'],
      ['merge-train.mjs', 'function copy(deps, budget) { askWait(budget, deps.waitHeavy); }'],
    ]) expect({ code, dropped: dropped(copyWith(file, code)).length }).toEqual({ code, dropped: 1 });
  });

  it("A5: an answer is judged by the affirmative one only ('free', acquired, a table that was read)", () => {
    const answers = TARGETS.map((file) => answersOf(real(file)));
    expect(answers.flatMap((a) => a.bad)).toEqual([]);
    // merge-pr, merge-train and wait-verify each judge the wait; precheck judges the acquisition.
    expect(TARGETS.slice(1).map((file, i) => ({ file, judged: answers[i + 1].good > 0 }))).toEqual(TARGETS.slice(1).map((file) => ({ file, judged: true })));
    const table = tablesOf(real(BUDGET));
    expect({ bad: table.bad, answers: table.answers, judged: table.good > 0 }).toEqual({ bad: [], answers: 1, judged: true });

    const wait = (judged: string) => `function copy(budget, w0) { const w = askWait(budget, w0); if (${judged}) return 3; return 0; }`;
    const lock = (judged: string) => `function copy(acquireHeavyLock, heavy) { const lock = heavy ? acquireHeavyLock(1) : null; if (${judged}) return 3; return 0; }`;
    for (const code of [wait('w'), wait('!w.timedOut'), lock('!lock.acquired'), lock('lock'), lock('lock && lock.acquired !== true'), wait("w.state !== 'unobservable'")]) {
      expect({ code, bad: answersOf(copyWith(PRECHECK, code)).bad.length }).toEqual({ code, bad: 1 });
    }
    expect(answersOf(copyWith(PRECHECK, lock('lock?.acquired !== true'))).bad).toEqual([]);
    expect(tablesOf(copyWith(BUDGET, 'function copy() { const seen = waitForNoHeavy({}); return seen.unreadable ? 1 : 0; }')).bad).toHaveLength(1);
  });

  it('A5b: `timedOut` is read in stepWaitHeld only', () => {
    expect(TARGETS.flatMap((file) => timedOutElsewhere(real(file)))).toEqual([]);
    expect(timedOutReads(real(PRECHECK))).toHaveLength(1);
    expect(timedOutElsewhere(copyWith(PRECHECK, 'function copy(waited) { return waited?.timedOut ? 3 : 0; }'))).toHaveLength(1);
  });

  it('A6: only boundedStartOf answers nothing when a read failed', () => {
    expect(nothingElsewhere(real(BUDGET))).toEqual([]);
    expect(nothingAnswered(real(BUDGET)).length).toBeGreaterThan(0);
    const readers = [
      'function readX(f) { try { return f(); } catch { return []; } }',
      "function readX(run) { const out = run('ps'); if (out.status !== 0) return null; return out.stdout; }",
    ];
    for (const code of readers) expect({ code, found: nothingElsewhere(copyWith(BUDGET, code)).length }).toEqual({ code, found: 1 });
  });
});
