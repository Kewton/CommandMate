/**
 * The call paths that decide whether merge-pr waits for the whole CI (Issue #4666, the PM's
 * condition): read from the syntax tree of scripts/orchestrate/*.mjs, not run.
 *
 *   - every call of `judgeChecks(` and the expression its `last` is given — merge-pr.mjs `mergeOne`
 *     passes `o.last` (the option, `true` by default), merge-train.mjs passes the literal `true`.
 *     A call added or removed is red too;
 *   - `parseArgs` starts its options with `last: true`;
 *   - no `last: false` is written anywhere (no form that does not wait);
 *   - `--queue` hands each entry `last: o.last` — not `|| index === lastIndex`, which once made
 *     only the queue's last entry wait;
 *   - no file imports `judgeChecks` under another name (or the whole module as a namespace), so the
 *     list of call sites above, which looks for the bare name, sees every call.
 *
 * And, run rather than read (review of #4666, I7): `parseArgs` itself never answers `last: false` —
 * a flag that would turn the wait off is an unknown argument, `--last` given twice is still `true`,
 * and no `CM_MERGE_PR*` environment variable changes it.
 *
 * Out of scope: this keeps an accidental default from coming back. A deliberately disguised one (a
 * value computed at run time, a property name built from strings) is not something it chases.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../../../scripts/orchestrate/merge-pr.mjs';

const DIR = path.resolve(__dirname, '../../../../scripts/orchestrate');
const FILES = fs.readdirSync(DIR).filter((name) => name.endsWith('.mjs')).sort();

const parse = (name: string, text: string): ts.SourceFile => ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const sourceOf = (name: string): ts.SourceFile => parse(name, fs.readFileSync(path.join(DIR, name), 'utf-8'));

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

function enclosingFunction(node: ts.Node): ts.FunctionLikeDeclaration | null {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isFunctionDeclaration(at) || ts.isFunctionExpression(at) || ts.isArrowFunction(at) || ts.isMethodDeclaration(at)) return at;
  }
  return null;
}

function functionName(fn: ts.FunctionLikeDeclaration | null): string {
  if (!fn) return '(top level)';
  if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  if (ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) return fn.parent.name.text;
  return '(anonymous)';
}

function namedFunction(sf: ts.SourceFile, name: string): ts.FunctionDeclaration | null {
  let found: ts.FunctionDeclaration | null = null;
  walk(sf, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
  });
  return found;
}

/** The object literal a `const <name> = { … }` in `scope` starts with. */
function objectOfVariable(scope: ts.Node, name: string): ts.ObjectLiteralExpression | null {
  let found: ts.ObjectLiteralExpression | null = null;
  walk(scope, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
      found = node.initializer;
    }
  });
  return found;
}

/** The text of `last` in an object literal: `last: <expr>` gives the expression, `{ last }` gives `last`. */
function lastOf(object: ts.ObjectLiteralExpression | null): string | null {
  if (!object) return null;
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property) && property.name.getText() === 'last') return property.initializer.getText();
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === 'last') return 'last';
  }
  return null;
}

interface CallSite {
  file: string;
  fn: string;
  last: string | null;
}

/** Every `judgeChecks(…)` call, and its `last`: an object literal read in place, a name read from its `const` in the same function. */
function judgeCallSites(file: string, sf: ts.SourceFile): CallSite[] {
  const sites: CallSite[] = [];
  walk(sf, (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== 'judgeChecks') return;
    const fn = enclosingFunction(node);
    const need = node.arguments[1];
    let object: ts.ObjectLiteralExpression | null = null;
    if (need && ts.isObjectLiteralExpression(need)) object = need;
    else if (need && ts.isIdentifier(need) && fn) object = objectOfVariable(fn, need.text);
    sites.push({ file, fn: functionName(fn), last: lastOf(object) });
  });
  return sites;
}

/** `last: false` and `<x>.last = false`, wherever they are written. */
function lastFalseLiterals(file: string, sf: ts.SourceFile): string[] {
  const found: string[] = [];
  const at = (node: ts.Node) => `${file}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  walk(sf, (node) => {
    if (ts.isPropertyAssignment(node) && node.name.getText() === 'last' && node.initializer.kind === ts.SyntaxKind.FalseKeyword) found.push(at(node));
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      node.right.kind === ts.SyntaxKind.FalseKeyword &&
      (ts.isPropertyAccessExpression(node.left) ? node.left.name.text === 'last' : ts.isElementAccessExpression(node.left) && node.left.argumentExpression.getText() === "'last'")
    ) {
      found.push(at(node));
    }
  });
  return found;
}

/** `parseArgs`'s `const options = { … last: <here> … }`. */
function parseArgsDefault(sf: ts.SourceFile): string | null {
  const fn = namedFunction(sf, 'parseArgs');
  return fn ? lastOf(objectOfVariable(fn, 'options')) : null;
}

/** `runQueue`'s `const options = { … last: <here> … }`, handed to each entry's mergeOne. */
function queueEntryLast(sf: ts.SourceFile): string | null {
  const fn = namedFunction(sf, 'runQueue');
  return fn ? lastOf(objectOfVariable(fn, 'options')) : null;
}

/** `import { judgeChecks as <other> }` and `import * as <ns> from './merge-pr.mjs'`: ways to call it the bare-name list would miss. */
function judgeChecksAliases(file: string, sf: ts.SourceFile): string[] {
  const found: string[] = [];
  walk(sf, (node) => {
    if (!ts.isImportDeclaration(node) || !node.importClause?.namedBindings) return;
    const bindings = node.importClause.namedBindings;
    const from = ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : '';
    if (ts.isNamespaceImport(bindings)) {
      if (/(^|\/)merge-pr\.mjs$/.test(from)) found.push(`${file}: * as ${bindings.name.text}`);
      return;
    }
    for (const element of bindings.elements) {
      if ((element.propertyName?.text ?? element.name.text) === 'judgeChecks' && element.propertyName) found.push(`${file}: judgeChecks as ${element.name.text}`);
    }
  });
  return found;
}

const MERGE_PR = sourceOf('merge-pr.mjs');

describe('the paths that decide what merge-pr waits for (#4666, read from the syntax tree)', () => {
  it('reads the scripts it is about', () => {
    expect(FILES).toEqual(expect.arrayContaining(['merge-pr.mjs', 'merge-train.mjs']));
  });

  it('judgeChecks( is called at these places, with this `last`, and nowhere else', () => {
    const sites = FILES.flatMap((file) => judgeCallSites(file, sourceOf(file)));
    expect(sites).toEqual([
      { file: 'merge-pr.mjs', fn: 'mergeOne', last: 'o.last' },
      { file: 'merge-train.mjs', fn: 'judgeTrain', last: 'true' },
      { file: 'merge-train.mjs', fn: 'judgeTrain', last: 'true' },
      { file: 'merge-train.mjs', fn: 'classifyEntries', last: 'true' },
    ]);
  });

  it.each([
    { claim: 'parseArgs starts with last: true (I1, I7)', read: () => parseArgsDefault(MERGE_PR), expected: 'true' },
    { claim: '--queue hands every entry last: o.last, not || index === lastIndex (I5)', read: () => queueEntryLast(MERGE_PR), expected: 'o.last' },
  ])('$claim', ({ read, expected }) => {
    expect(read()).toBe(expected);
  });

  it('no script under scripts/orchestrate writes last: false (I7)', () => {
    expect(FILES.flatMap((file) => lastFalseLiterals(file, sourceOf(file)))).toEqual([]);
  });

  it('no script imports judgeChecks under another name or merge-pr.mjs as a namespace', () => {
    expect(FILES.flatMap((file) => judgeChecksAliases(file, sourceOf(file)))).toEqual([]);
  });
});

describe('parseArgs never answers last: false, whatever the arguments (I2, I7; run, not read)', () => {
  const single = ['--run-dir', 'r', '--issues', '1', '--issue', '1', '--worktree', '/w'];
  const queue = ['--run-dir', 'r', '--issues', '1,2', '--queue', '1,2'];

  it.each(['--no-last', '--fast', '--no-wait', '--last=false'])('%s is an unknown argument, not a way to stop waiting', (flag) => {
    expect(parseArgs([...single, flag]).error).toMatch(/unknown or incomplete argument/);
  });

  it.each([
    { call: 'no flag', argv: single },
    { call: '--last', argv: [...single, '--last'] },
    { call: '--last twice (not a toggle)', argv: [...single, '--last', '--last'] },
    { call: '--queue', argv: queue },
    { call: '--queue --last', argv: [...queue, '--last'] },
  ])('$call: last is true', ({ argv }) => {
    const parsed = parseArgs(argv);
    expect(parsed.error).toBeUndefined();
    expect(parsed.options?.last).toBe(true);
  });

  it('a CM_MERGE_PR* environment variable does not change it', () => {
    const names = ['CM_MERGE_PR_LAST', 'CM_MERGE_PR_NO_WAIT', 'CM_MERGE_PR_FAST', 'CM_MERGE_PR_INNER'];
    const saved = new Map(names.map((name) => [name, process.env[name]]));
    try {
      for (const value of ['0', 'false', '1']) {
        for (const name of names) process.env[name] = value;
        expect(parseArgs(single).options?.last, value).toBe(true);
        expect(parseArgs(queue).options?.last, value).toBe(true);
      }
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe('positive controls: each reader sees what it is there to see, in a written source', () => {
  it.each([
    { what: 'a property last: false', text: 'const options = { base: 1, last: false };', found: ['x.mjs:1'] },
    { what: 'an assignment o.last = false', text: 'const o = {};\no.last = false;', found: ['x.mjs:2'] },
    { what: "an assignment o['last'] = false", text: "const o = {};\no['last'] = false;", found: ['x.mjs:2'] },
    { what: 'last: true is not one', text: 'const options = { last: true, other: false };', found: [] },
  ])('last: false — $what', ({ text, found }) => {
    expect(lastFalseLiterals('x.mjs', parse('x.mjs', text))).toEqual(found);
  });

  it('parseArgs with last: false is read as false', () => {
    expect(parseArgsDefault(parse('x.mjs', 'export function parseArgs(argv) {\n  const options = { base: 1, last: false };\n  return { options };\n}'))).toBe('false');
  });

  it('a queue that forces only its last entry is read as such', () => {
    const text = 'export function runQueue(o) {\n  const lastIndex = 2;\n  for (const [index] of [1].entries()) {\n    const options = { ...o, last: o.last || index === lastIndex };\n  }\n}';
    expect(queueEntryLast(parse('x.mjs', text))).toBe('o.last || index === lastIndex');
  });

  it.each([
    { what: 'a renamed import', text: "import { judgeChecks as judge } from './merge-pr.mjs';", found: ['x.mjs: judgeChecks as judge'] },
    { what: 'a namespace import', text: "import * as mp from './merge-pr.mjs';", found: ['x.mjs: * as mp'] },
    { what: 'the bare import is not one', text: "import { judgeChecks, parseArgs as p } from './merge-pr.mjs';", found: [] },
  ])('judgeChecks under another name — $what', ({ text, found }) => {
    expect(judgeChecksAliases('x.mjs', parse('x.mjs', text))).toEqual(found);
  });

  it('a call of judgeChecks is found in place and through a const, and a new one is counted', () => {
    const text = [
      'function a(o, checks) {',
      '  const need = { needBuild: true, last: o.last };',
      '  return judgeChecks(checks, need);',
      '}',
      'const b = (checks) => judgeChecks(checks, { last: false });',
      'export function judgeChecks(checks, { last }) { return last; }',
    ].join('\n');
    expect(judgeCallSites('x.mjs', parse('x.mjs', text))).toEqual([
      { file: 'x.mjs', fn: 'a', last: 'o.last' },
      { file: 'x.mjs', fn: 'b', last: 'false' },
    ]);
  });
});
