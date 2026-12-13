/**
 * The judging code is what the digest covers (Issue #4664 PR-2b α; r6.5 §1-1, §1-3, T2, T6, and the
 * rule table C5 of the brief).
 *
 * - C5・T6: the static import closure of table-read.mjs, table-judge.mjs and table-seal.mjs (`node:`
 *   left out) is exactly the five files of table-seal.mjs JUDGE_FILES. The imports are read from
 *   TypeScript's syntax tree (an `import` / `export … from` declaration and `import()` of a literal),
 *   never a line regex. A negative control: a copy of table-seal.mjs that imports one more module
 *   makes the closure larger (red).
 * - C5: the item's form table-seal.mjs copies is execution-key.mjs ITEM_PATTERN (source and flags).
 * - T2: table-judge.mjs imports glob-path.mjs only; table-read.mjs imports neither table-contract.mjs
 *   nor table-notes.mjs; `tin` is made in one place, `sha256(canonical(facts))`.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { JUDGE_FILES, SEAL_ITEM_PATTERN } from '../../../scripts/orchestrate/table-seal.mjs';
import { ITEM_PATTERN } from '../../../scripts/orchestrate/execution-key.mjs';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const DIR = path.join(REPO_ROOT, 'scripts/orchestrate');
const ENTRIES = ['table-read.mjs', 'table-judge.mjs', 'table-seal.mjs'];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** The module specifiers `file` loads, from its syntax tree. */
function specifiersOf(file: string): string[] {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      found.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The closure of `entries` under `dir` (`node:` left out), as file names relative to `dir`. */
function closureOf(dir: string, entries: string[]): string[] {
  const seen = [...entries];
  for (let i = 0; i < seen.length; i++) {
    for (const spec of specifiersOf(path.join(dir, seen[i]))) {
      if (spec.startsWith('node:')) continue;
      const target = path.relative(dir, path.resolve(dir, path.dirname(seen[i]), spec)).split(path.sep).join('/');
      if (!seen.includes(target)) seen.push(target);
    }
  }
  return seen.sort();
}

describe('C5・T6: the closure of the judging code', () => {
  it('the closure of table-read / table-judge / table-seal is the five files of JUDGE_FILES', () => {
    expect(closureOf(DIR, ENTRIES)).toEqual(['glob-path.mjs', 'table-judge.mjs', 'table-read.mjs', 'table-seal.mjs', 'table-shape.mjs']);
    expect([...JUDGE_FILES].sort()).toEqual(closureOf(DIR, ENTRIES));
  });

  it('negative control: a copy of table-seal.mjs that imports one more module has a larger closure', () => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-table-closure-4664-'));
    dirs.push(copy);
    for (const name of fs.readdirSync(DIR)) if (name.endsWith('.mjs')) fs.copyFileSync(path.join(DIR, name), path.join(copy, name));
    const seal = path.join(copy, 'table-seal.mjs');
    fs.writeFileSync(seal, `import { ITEM_PATTERN } from './execution-key.mjs';\n${fs.readFileSync(seal, 'utf8')}`);
    expect(closureOf(copy, ENTRIES)).toContain('execution-key.mjs');
    expect(closureOf(copy, ENTRIES)).not.toEqual([...JUDGE_FILES].sort());
  });

  it('the item form table-seal.mjs copies is execution-key.mjs ITEM_PATTERN (source and flags)', () => {
    expect(SEAL_ITEM_PATTERN.source).toBe(ITEM_PATTERN.source);
    expect(SEAL_ITEM_PATTERN.flags).toBe(ITEM_PATTERN.flags);
  });
});

describe('T2: the judge is a function of facts, and tin is made in one place', () => {
  it('table-judge.mjs imports glob-path.mjs only', () => {
    expect(specifiersOf(path.join(DIR, 'table-judge.mjs'))).toEqual(['./glob-path.mjs']);
  });

  it('table-read.mjs imports neither table-contract.mjs nor table-notes.mjs', () => {
    const specs = specifiersOf(path.join(DIR, 'table-read.mjs'));
    expect(specs.filter((spec) => /table-(?:contract|notes)\.mjs$/.test(spec))).toEqual([]);
  });

  it('`tin` is sha256(canonical(facts)) in table-read.mjs, once; no other module of scripts/orchestrate calls sha256(canonical(facts))', () => {
    const calls: string[] = [];
    for (const name of fs.readdirSync(DIR).filter((file) => file.endsWith('.mjs'))) {
      const source = ts.createSourceFile(name, fs.readFileSync(path.join(DIR, name), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'sha256' &&
          node.arguments.length === 1 &&
          ts.isCallExpression(node.arguments[0]) &&
          ts.isIdentifier(node.arguments[0].expression) &&
          node.arguments[0].expression.text === 'canonical' &&
          node.arguments[0].arguments.length === 1 &&
          ts.isIdentifier(node.arguments[0].arguments[0]) &&
          node.arguments[0].arguments[0].text === 'facts'
        ) {
          calls.push(name);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(calls).toEqual(['table-read.mjs']);
  });
});
