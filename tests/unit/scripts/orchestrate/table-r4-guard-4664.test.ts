/**
 * Two static guards of the table gate r4.2 (Issue #4664 PR-2b; design-4664-pr2b-r42.md §1, §7),
 * read from TypeScript's syntax tree.
 *
 * ## G-pin: table-read.mjs never hands git the symbolic `HEAD`
 *
 * Every read of the table is made on the pin (`pin.head`, `pin.baseOid`; r4.2 §1). A read of `HEAD`
 * sees a commit made after the pin, so the judgement, the record and the push could name different
 * commits. So no string handed to a git reader of table-read.mjs — an argument of `run` / `git` /
 * `read…(…)`, an element of an array literal there, a template's text — names `HEAD`. Messages
 * (`failed(…)`, `unreadable(…)`) are not git's arguments and may say HEAD.
 *
 * ## G-fold: the callers never fold the read layer's answer into "absent"
 *
 * The three values are decided in table-read.mjs `readTableInput` and nowhere else (r4.2 §7). In
 * precheck.mjs, pr-common.mjs, merge-pr.mjs and publish-pr.mjs:
 *
 *   1. no `{ state: 'absent' }` is built, and the string `'absent'` is never returned, assigned or
 *      handed on — only compared (`x.state === 'absent'`);
 *   2. a call of `readTableInput(…)` is not inside a `try` (a catch could answer anything), and is
 *      not an operand of `??`, `||`, `&&` or `?:` (a fallback is a fold);
 *   3. the list of the calls is printed and is not empty: merge-pr.mjs `mergeOne` and publish-pr.mjs
 *      `main` each reach `readTableInput` — directly, or through a pr-common.mjs function that calls it.
 *
 * The negative controls (a deliberately folded copy of the real file, a synthetic source with
 * `HEAD` in a git argument) run first: a guard that cannot see the fault it is for is red before the
 * real files are judged.
 *
 * ## Out of scope
 *
 * A reader built from strings at run time, an alias of `readTableInput` made by assignment, and a
 * fold hidden in a helper module that is not one of the four are not chased.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const ORCH = 'scripts/orchestrate';
const read = (file: string): string => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
const parse = (file: string, text: string) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const lineOf = (source: ts.SourceFile, node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

// ---------------------------------------------------------------------------------------------
// G-pin
// ---------------------------------------------------------------------------------------------

const GIT_READER = /^(?:run|git|read[A-Z]\w*)$/;
const NAMES_HEAD = /\bHEAD\b/;

/** The strings naming HEAD that are handed to a git reader: `<line>: <text>`. */
function headInGitArgs(file: string, text: string): string[] {
  const source = parse(file, text);
  const found: string[] = [];
  const scan = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (NAMES_HEAD.test(node.text)) found.push(`${lineOf(source, node)}: ${node.getText(source)}`);
      return;
    }
    if (ts.isTemplateExpression(node)) {
      const parts = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
      if (parts.some((part) => NAMES_HEAD.test(part))) found.push(`${lineOf(source, node)}: ${node.getText(source)}`);
      for (const span of node.templateSpans) scan(span.expression);
      return;
    }
    // A nested call is judged on its own (a message built inside an argument is not git's).
    if (ts.isCallExpression(node) || ts.isFunctionLike(node)) return;
    ts.forEachChild(node, scan);
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && GIT_READER.test(node.expression.text)) {
      for (const argument of node.arguments) scan(argument);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('G-pin: table-read.mjs hands git the pinned OIDs, never the symbolic HEAD (r4.2 §1)', () => {
  it('negative control first: HEAD in a git argument is seen (a literal, an array element, a template); a message is not', () => {
    const synthetic = [
      "function a(run, w) { return readMarkerAt(run, w, 'HEAD'); }",
      "function b(run, w, base) { return readGitLines(run, w, ['rev-list', `${base}..HEAD`]); }",
      "function c(run, w) { return run('git', ['-C', w, 'rev-parse', 'HEAD^{commit}']); }",
      "function d(pin) { return failed('marker-unreadable', `HEAD の印を読めない ${pin.head}`); }",
      "function e(run, w, pin) { return readGitLines(run, w, ['rev-list', `${pin.baseOid}..${pin.head}`]); }",
      "function f(run, w, pin) { return readGit(run, w, ['log', unreadable(`HEAD moved from ${pin.head}`)]); }",
    ].join('\n');
    expect(headInGitArgs('synthetic.mjs', synthetic).map((hit) => hit.split(':')[0])).toEqual(['1', '2', '3']);
  });

  it('negative control first: a copy of the real file with one git read of HEAD added is one hit more', () => {
    const real = read(`${ORCH}/table-read.mjs`);
    const mutated = `${real}\nfunction mutatedRead(run, worktree) { return readGit(run, worktree, ['ls-tree', '-z', 'HEAD']); }\n`;
    expect(headInGitArgs('table-read.mjs', mutated).length).toBe(headInGitArgs('table-read.mjs', real).length + 1);
  });

  it('table-read.mjs: no git argument names HEAD', () => {
    expect(headInGitArgs('table-read.mjs', read(`${ORCH}/table-read.mjs`))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// G-fold
// ---------------------------------------------------------------------------------------------

const CALLERS = ['precheck.mjs', 'pr-common.mjs', 'merge-pr.mjs', 'publish-pr.mjs'];
const READER = 'readTableInput';

const isComparison = (node: ts.Node) =>
  ts.isBinaryExpression(node) &&
  [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(
    node.operatorToken.kind
  );
const FALLBACK = [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken];

/** The folds of a caller: `<line>: <why>`. */
function foldsIn(file: string, text: string): string[] {
  const source = parse(file, text);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === 'absent' && !isComparison(node.parent)) {
      // `case 'absent':` compares too.
      if (!ts.isCaseClause(node.parent)) found.push(`${lineOf(source, node)}: 'absent' is built, not compared`);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === READER) {
      for (let at: ts.Node = node; at.parent && !ts.isSourceFile(at.parent); at = at.parent) {
        const parent = at.parent;
        if (ts.isFunctionLike(parent)) break;
        if (ts.isTryStatement(parent) && parent.tryBlock === at) found.push(`${lineOf(source, node)}: ${READER}(…) inside a try`);
        if (ts.isBinaryExpression(parent) && FALLBACK.includes(parent.operatorToken.kind)) found.push(`${lineOf(source, node)}: ${READER}(…) under ${parent.operatorToken.getText(source)}`);
        if (ts.isConditionalExpression(parent) && parent.condition !== at) found.push(`${lineOf(source, node)}: ${READER}(…) in a branch of ?:`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The functions (top-level, by name) of `text` that call `callee`. */
function functionsCalling(file: string, text: string, callee: string): string[] {
  const source = parse(file, text);
  const names: string[] = [];
  source.forEachChild((top) => {
    let name: string | null = null;
    let body: ts.Node | null = null;
    if (ts.isFunctionDeclaration(top) && top.name) [name, body] = [top.name.text, top];
    if (ts.isVariableStatement(top)) {
      for (const decl of top.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
          [name, body] = [decl.name.text, decl.initializer];
        }
      }
    }
    if (name === null || body === null) return;
    let calls = false;
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === callee) calls = true;
      ts.forEachChild(node, visit);
    };
    visit(body);
    if (calls) names.push(name);
  });
  return names;
}

describe(`G-fold: the callers never fold ${READER}'s answer into "absent" (r4.2 §7)`, () => {
  it('negative control first: a copy of pr-common.mjs with a catch that answers absent is seen', () => {
    const real = read(`${ORCH}/pr-common.mjs`);
    const mutated = `${real}\nexport function folded(input) {\n  try {\n    return ${READER}(input);\n  } catch {\n    return { state: 'absent' };\n  }\n}\n`;
    const extra = foldsIn('pr-common.mjs', mutated).filter((hit) => !foldsIn('pr-common.mjs', real).includes(hit));
    expect(extra.map((hit) => hit.replace(/^\d+: /, ''))).toEqual([`${READER}(…) inside a try`, "'absent' is built, not compared"]);
  });

  it('negative control first: a copy of merge-pr.mjs with a fallback to absent is seen', () => {
    const real = read(`${ORCH}/merge-pr.mjs`);
    const mutated = `${real}\nconst fellBack = (input) => ${READER}(input) ?? { state: 'absent' };\n`;
    const extra = foldsIn('merge-pr.mjs', mutated).filter((hit) => !foldsIn('merge-pr.mjs', real).includes(hit));
    expect(extra.map((hit) => hit.replace(/^\d+: /, '')).sort()).toEqual([`${READER}(…) under ??`, "'absent' is built, not compared"].sort());
  });

  it('negative control: the read used as it is and compared is not a fold', () => {
    const synthetic = `function ok(input) {\n  const now = ${READER}(input);\n  if (now.state === 'absent') return null;\n  if (now.state !== 'read') return stop(now);\n  return now.tin;\n}\n`;
    expect(foldsIn('synthetic.mjs', synthetic)).toEqual([]);
  });

  for (const file of CALLERS) {
    it(`${file}: no fold`, () => {
      expect(foldsIn(file, read(`${ORCH}/${file}`))).toEqual([]);
    });
  }

  it(`merge-pr.mjs mergeOne and publish-pr.mjs main each reach ${READER} (directly or through pr-common.mjs)`, () => {
    const common = functionsCalling('pr-common.mjs', read(`${ORCH}/pr-common.mjs`), READER);
    const reaches = (file: string, fnName: string) => {
      const text = read(`${ORCH}/${file}`);
      return [READER, ...common].filter((callee) => functionsCalling(file, text, callee).includes(fnName));
    };
    const list = { 'pr-common.mjs': common, 'merge-pr.mjs mergeOne': reaches('merge-pr.mjs', 'mergeOne'), 'publish-pr.mjs main': reaches('publish-pr.mjs', 'main') };
    expect(list['merge-pr.mjs mergeOne'].length, JSON.stringify(list)).toBeGreaterThan(0);
    expect(list['publish-pr.mjs main'].length, JSON.stringify(list)).toBeGreaterThan(0);
  });
});
