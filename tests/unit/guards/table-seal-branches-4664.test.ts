/**
 * precheck.mjs and merge-pr.mjs do not decide the seal from `acts` or `verdict` (Issue #4664 PR-2b α;
 * r6.5 T2, I7, and the rule table C1・C2 of the brief).
 *
 * - C2: the files held here are listed literally: precheck.mjs and merge-pr.mjs (α). Widening the
 *   list to table-permit.mjs and pr-common.mjs is β's.
 * - T2・C2: neither file reads a property `acts` or `verdict`, nor `<x>.write.kind` (the seal's kind),
 *   by access or by destructuring (`const { verdict, acts } = x.judged`, `const { kind } = x.write`,
 *   `const { write: { kind } } = x`):
 *   whether a seal is written, removed, allowed or stops step 4 is table-seal.mjs's (sealFor,
 *   sealAllows, sealStep4, applySeal). Read from TypeScript's syntax tree, never a line regex.
 * - C1: merge-pr.mjs names none of sealFor, sealAllows, judgeFacts (step 4 judges nothing: Q3).
 * - I7: precheck.mjs reads the table's input in one place (one call of readTableInput), and the judge
 *   takes facts alone (judgeFacts has one parameter).
 *
 * Negative controls: a copy of each file with one branch on the judgement added, and a copy of
 * merge-pr.mjs that calls sealFor, are red (written under os.tmpdir() and removed after each test).
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { judgeFacts } from '../../../scripts/orchestrate/table-judge.mjs';

const REPO_ROOT = path.resolve(__dirname, '../../..');
/** C2: the files α holds to the rule, literally. */
const TARGETS = ['scripts/orchestrate/precheck.mjs', 'scripts/orchestrate/merge-pr.mjs'];
const JUDGEMENT = new Set(['acts', 'verdict']);
const NOT_IN_MERGE_PR = new Set(['sealFor', 'sealAllows', 'judgeFacts']);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function parse(file: string, text = fs.readFileSync(file, 'utf8')) {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}

const nameOf = (node: ts.Node): string | null => {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return null;
};

/** The property a binding element takes: `{ key: x }` → key, `{ key }` → key, else null. */
const keyOf = (element: ts.BindingElement): string | null => {
  const key = element.propertyName ?? element.name;
  if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) return key.text;
  return null;
};

/** Whether a binding pattern destructures a `write`: `{ … } = <x>.write` or `{ write: { … } } = <x>`. */
const destructuresWrite = (pattern: ts.ObjectBindingPattern): boolean => {
  const parent = pattern.parent;
  if (ts.isBindingElement(parent)) return keyOf(parent) === 'write';
  if (ts.isVariableDeclaration(parent) && parent.initializer) return nameOf(parent.initializer) === 'write';
  if (ts.isParameter(parent) && parent.initializer) return nameOf(parent.initializer) === 'write';
  return false;
};

/** Each place `source` reads a judgement: `.acts`, `.verdict`, `<x>.write.kind`, by access or destructuring. */
function judgementReads(source: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = keyOf(node);
      if (key !== null && (JUDGEMENT.has(key) || (key === 'kind' && destructuresWrite(node.parent)))) {
        found.push(`${source.fileName}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} { ${node.getText()} }`);
      }
    }
    const name = nameOf(node);
    if (name !== null) {
      const inner = (node as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression;
      if (JUDGEMENT.has(name) || (name === 'kind' && nameOf(inner) === 'write')) {
        found.push(`${source.fileName}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.getText()}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Each identifier of `names` in `source` (imports, calls, references). */
function identifiers(source: ts.SourceFile, names: Set<string>): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && names.has(node.text)) found.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function calls(source: ts.SourceFile, callee: string): number {
  let count = 0;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === callee) count += 1;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return count;
}

function copyWith(file: string, edit: (text: string) => string): ts.SourceFile {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-table-branches-4664-'));
  dirs.push(dir);
  const target = path.join(dir, path.basename(file));
  fs.writeFileSync(target, edit(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')));
  return parse(target);
}

describe('C2・T2: no branch on the judgement in precheck.mjs and merge-pr.mjs', () => {
  it('the files held are precheck.mjs and merge-pr.mjs (α)', () => {
    expect(TARGETS).toEqual(['scripts/orchestrate/precheck.mjs', 'scripts/orchestrate/merge-pr.mjs']);
    for (const file of TARGETS) expect(fs.existsSync(path.join(REPO_ROOT, file))).toBe(true);
  });

  for (const file of TARGETS) {
    it(`${file} reads no .acts / .verdict / .write.kind`, () => {
      expect(judgementReads(parse(path.join(REPO_ROOT, file)))).toEqual([]);
    });
  }

  const added: Array<[string, string]> = [
    ['if (x.judged.verdict === \'fail\') {}', 'a verdict'],
    ['const y = x.judged.acts === false ? 1 : 0;', 'acts'],
    ['if (x.write.kind === \'accept\') {}', 'the seal\'s kind'],
    ['if (x[\'write\'][\'kind\'] === \'reject\') {}', 'the seal\'s kind by element access'],
    ['const { verdict: v } = x.judged; if (v === \'fail\') {}', 'a verdict by destructuring'],
    ['const { acts } = x.judged; if (acts) {}', 'acts by destructuring'],
    ['const { kind } = x.write; if (kind === \'delete\') {}', 'the seal\'s kind by destructuring'],
    ['const { write: { kind: k } } = x; if (k === \'accept\') {}', 'the seal\'s kind by nested destructuring'],
  ];
  for (const file of TARGETS) {
    for (const [line, what] of added) {
      it(`negative control: a copy of ${path.basename(file)} with a branch on ${what} is red`, () => {
        const copy = copyWith(file, (text) => `${text}\nfunction added(x) {\n  ${line}\n}\n`);
        expect(judgementReads(copy)).toHaveLength(1);
      });
    }
  }
});

describe('P3-2: the destructuring check counts what it should and no more', () => {
  it('a `kind` destructured from something that is not the seal\'s write is not counted (no false red)', () => {
    const copy = copyWith('scripts/orchestrate/precheck.mjs', (text) => `${text}\nfunction added(x) {\n  const { kind } = x.options;\n  return kind;\n}\n`);
    expect(judgementReads(copy)).toEqual([]);
  });
});

describe('C1: merge-pr.mjs step 4 judges nothing', () => {
  it('merge-pr.mjs names none of sealFor, sealAllows, judgeFacts', () => {
    expect(identifiers(parse(path.join(REPO_ROOT, 'scripts/orchestrate/merge-pr.mjs')), NOT_IN_MERGE_PR)).toEqual([]);
  });

  it('negative control: a copy that imports and calls sealFor is red', () => {
    const copy = copyWith('scripts/orchestrate/merge-pr.mjs', (text) => `import { sealFor } from './table-seal.mjs';\n${text}\nsealFor({});\n`);
    expect(identifiers(copy, NOT_IN_MERGE_PR)).toEqual(['sealFor', 'sealFor']);
  });
});

describe('I7: one read of the input in precheck.mjs, and the judge takes facts alone', () => {
  it('precheck.mjs calls readTableInput once', () => {
    expect(calls(parse(path.join(REPO_ROOT, 'scripts/orchestrate/precheck.mjs')), 'readTableInput')).toBe(1);
  });

  it('judgeFacts has one parameter (facts): no run, no worktree', () => {
    expect(judgeFacts.length).toBe(1);
  });
});
