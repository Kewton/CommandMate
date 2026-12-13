/**
 * Every remote write of scripts/orchestrate, counted (Issue #4664 PR-2b β; I1, C9).
 *
 * Read from TypeScript's syntax tree over every .mjs of scripts/orchestrate, never a line regex:
 *   - a call of `pushHead(...)`;
 *   - a call of `ghWrite(run, [<literal>, <literal>, ...])`, by its first two string literals
 *     (`pr create`, `pr merge`, `run rerun`, `issue close`); a second argument that is not an array
 *     literal starting with two string literals is `ghWrite ?` (unclassified, red);
 *   - a call `run('git', [..., 'push', ...])` / `run('gh', ['pr', 'create' | 'merge', ...])` — any callee,
 *     an array literal holding the string literal `push` after `git`, or `pr` then `create` / `merge`
 *     after `gh`.
 * The whole list is compared with the independent one below (C9): the push of publish and merge and
 * `gh pr create` / `gh pr merge` are table-permit.mjs's (its perform) only; merge-pr.mjs keeps
 * `run rerun` and `issue close` (left to #4755); merge-train.mjs pushes the train; pr-common.mjs's
 * pushHead holds the one `git push` it is built on. Out of scope: a write whose words are built from
 * strings elsewhere (an args array made in another function), `gh api` POSTs (none sends a PR).
 *
 * Negative controls (copies under os.tmpdir(), removed after each test): a pushHead added to
 * publish-pr.mjs, a `gh pr merge` sent by merge-pr.mjs's own ghWrite, a ghWrite whose args are a
 * variable, a direct `run('gh', ['pr', 'create', ...])` are each red.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

const ORCH = path.resolve(__dirname, '../../../scripts/orchestrate');

/** C9 / I1: the writes there are, by file and kind (written by hand). */
const EXPECTED = [
  'merge-pr.mjs ghWrite issue close',
  'merge-pr.mjs ghWrite run rerun',
  'merge-train.mjs ghWrite run rerun',
  'merge-train.mjs git push',
  'merge-train.mjs pushHead',
  'pr-common.mjs git push',
  'table-permit.mjs ghWrite pr create',
  'table-permit.mjs ghWrite pr merge',
  'table-permit.mjs pushHead',
];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const parse = (file: string, text: string) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const literal = (node: ts.Node | undefined): string | null => (node && ts.isStringLiteralLike(node) ? node.text : null);

function writesOf(name: string, source: ts.SourceFile): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = ts.isIdentifier(node.expression) ? node.expression.text : null;
      const [first, second] = node.arguments;
      if (callee === 'pushHead') out.push(`${name} pushHead`);
      else if (callee === 'ghWrite') {
        const words = second && ts.isArrayLiteralExpression(second) ? second.elements.slice(0, 2).map(literal) : [];
        out.push(`${name} ghWrite ${words.length === 2 && words.every((w) => w !== null) ? words.join(' ') : '?'}`);
      } else if (second && ts.isArrayLiteralExpression(second)) {
        const command = literal(first);
        const words = second.elements.map(literal);
        if (command === 'git' && words.includes('push')) out.push(`${name} git push`);
        const at = words.indexOf('pr');
        if (command === 'gh' && at >= 0 && ['create', 'merge'].includes(String(words[at + 1]))) out.push(`${name} gh pr ${words[at + 1]}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

function allWrites(replace: Record<string, (text: string) => string> = {}): string[] {
  const names = fs.readdirSync(ORCH).filter((n) => n.endsWith('.mjs')).sort();
  expect(names.length).toBeGreaterThan(10);
  return names.flatMap((name) => {
    let text = fs.readFileSync(path.join(ORCH, name), 'utf8');
    if (replace[name]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-table-writes-4664-'));
      dirs.push(dir);
      text = replace[name](text);
      fs.writeFileSync(path.join(dir, name), text);
    }
    return writesOf(name, parse(name, text));
  }).sort();
}

describe('I1・C9: every remote write of scripts/orchestrate, by file and kind', () => {
  it('the writes are the independent list', () => {
    expect(allWrites()).toEqual(EXPECTED);
  });

  it('negative control: publish-pr.mjs calling pushHead itself is red', () => {
    expect(allWrites({ 'publish-pr.mjs': (t) => `${t}\npushHead(run, w, {});\n` })).toEqual([...EXPECTED, 'publish-pr.mjs pushHead'].sort());
  });

  it('negative control: merge-pr.mjs sending gh pr merge through its own ghWrite is red', () => {
    expect(allWrites({ 'merge-pr.mjs': (t) => `${t}\nghWrite(run, ['pr', 'merge', '1'], {});\n` })).toEqual([...EXPECTED, 'merge-pr.mjs ghWrite pr merge'].sort());
  });

  it('negative control: a ghWrite whose args are a variable is unclassified (red)', () => {
    expect(allWrites({ 'merge-pr.mjs': (t) => `${t}\nghWrite(run, args, {});\n` })).toEqual([...EXPECTED, 'merge-pr.mjs ghWrite ?'].sort());
  });

  it('negative control: a direct run(\'gh\', [\'pr\', \'create\', ...]) is red', () => {
    expect(allWrites({ 'publish-pr.mjs': (t) => `${t}\nrun('gh', ['pr', 'create', '--repo', r]);\n` })).toEqual([...EXPECTED, 'publish-pr.mjs gh pr create'].sort());
  });
});
