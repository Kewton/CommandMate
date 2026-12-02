/**
 * S7・S3'・S8 by construction (Issue #4698 t5, rca-4698-r2 §2-3・§2-4・§2-5): the three
 * materials — the group's identity, the state's absence, the elapsed time — are each read in
 * one function, and nowhere else. Read with the TypeScript AST over `src/lib/antigravity/**`
 * and `src/cli/commands/ask-headless.ts`:
 *
 *  - S7  a `kill(` whose first argument is negative (`-x`) is only inside `sendToOwnGroup`,
 *        and `sendToOwnGroup` reads the sentry's `exitCode` and `signalCode` before it;
 *  - S3' `agyHeadlessStatePath()` is called only in `readAgyHeadlessState`,
 *        `writeAgyHeadlessState` and (for the sentence) `intervalRefusal`, which touches no
 *        file; in `readAgyHeadlessState`, `'ENOENT'` is named only in the catch of the try
 *        that calls `lstatSync`;
 *  - S8  `Date.now(` and an argument-less `new Date(` are only inside `headlessNow`.
 *
 * Covered: the forms above, written directly. Not covered: a kill reached through a variable
 * holding `-pgid`, `Reflect.apply`, a clock read through another module. The run-time rows
 * (`headless-run-s7-4698.test.ts`, `headless-lock-s3-4698.test.ts`) are the proof; this
 * notices a new reader. The positive controls add a function to a copy of the file under a
 * `mkdtemp` directory (removed after each test); the repository's files are not touched.
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';

const ROOT = process.cwd();
const LIB = path.join(ROOT, 'src/lib/antigravity');
const RUN = path.join(LIB, 'headless-run.ts');
const LOCK = path.join(LIB, 'headless-lock.ts');
const CLI = path.join(ROOT, 'src/cli/commands/ask-headless.ts');

function files(): string[] {
  return [...readdirSync(LIB).filter((name) => name.endsWith('.ts')).map((name) => path.join(LIB, name)), CLI].sort();
}

/** The name of the function `node` is in (the nearest named one), or `<module>`. */
function siteOf(node: ts.Node): string {
  for (let c: ts.Node | undefined = node.parent; c; c = c.parent) {
    if ((ts.isFunctionDeclaration(c) || ts.isMethodDeclaration(c)) && c.name) return c.name.getText();
    if ((ts.isArrowFunction(c) || ts.isFunctionExpression(c)) && ts.isVariableDeclaration(c.parent) && ts.isIdentifier(c.parent.name)) return c.parent.name.text;
  }
  return '<module>';
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

interface Findings {
  negativeKills: string[];
  sendReadsSentry: boolean;
  statePathCallers: string[];
  intervalTouchesFiles: boolean;
  enoentOutsideLstat: string[];
  wallClock: string[];
}

function read(overrides: Record<string, string>): Findings {
  const out: Findings = { negativeKills: [], sendReadsSentry: false, statePathCallers: [], intervalTouchesFiles: false, enoentOutsideLstat: [], wallClock: [] };
  for (const file of files()) {
    const text = overrides[file] ?? readFileSync(file, 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const where = (node: ts.Node): string => `${path.basename(file)}#${siteOf(node)}`;
    walk(source, (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : '';
        const first = node.arguments[0];
        if (name === 'kill' && first && ts.isPrefixUnaryExpression(first) && first.operator === ts.SyntaxKind.MinusToken) out.negativeKills.push(where(node));
        if (name === 'agyHeadlessStatePath') out.statePathCallers.push(where(node));
        if (ts.isPropertyAccessExpression(callee) && callee.expression.getText() === 'Date' && name === 'now') out.wallClock.push(where(node));
      }
      if (ts.isNewExpression(node) && node.expression.getText() === 'Date' && (node.arguments?.length ?? 0) === 0) out.wallClock.push(where(node));
      if ((ts.isFunctionDeclaration(node) && node.name?.text === 'sendToOwnGroup') || (ts.isVariableDeclaration(node) && node.name.getText() === 'sendToOwnGroup')) {
        const body = node.getText();
        const kill = body.search(/kill\(\s*-/);
        out.sendReadsSentry = kill > 0 && body.indexOf('exitCode') > 0 && body.indexOf('exitCode') < kill && body.indexOf('signalCode') > 0 && body.indexOf('signalCode') < kill;
      }
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'intervalRefusal') {
        out.intervalTouchesFiles = /\bfs\.|readFileSync|openSync|statSync|lstatSync/.test(node.getText());
      }
      if (ts.isStringLiteral(node) && node.text === 'ENOENT' && siteOf(node) === 'readAgyHeadlessState') {
        let inLstatCatch = false;
        for (let c: ts.Node | undefined = node.parent; c; c = c.parent) {
          if (ts.isCatchClause(c) && ts.isTryStatement(c.parent) && /lstatSync\(/.test(c.parent.tryBlock.getText())) inLstatCatch = true;
        }
        if (!inLstatCatch) out.enoentOutsideLstat.push(where(node));
      }
    });
  }
  return out;
}

const ALLOWED_STATE_PATH = ['headless-lock.ts#readAgyHeadlessState', 'headless-lock.ts#writeAgyHeadlessState', 'ask-headless.ts#intervalRefusal'];

function violations(f: Findings): string[] {
  const out: string[] = [];
  for (const site of f.negativeKills) if (!site.endsWith('#sendToOwnGroup')) out.push(`S7: kill(-…) in ${site}`);
  if (!f.sendReadsSentry) out.push('S7: sendToOwnGroup does not read the sentry\'s exitCode and signalCode before its kill');
  for (const site of f.statePathCallers) if (!ALLOWED_STATE_PATH.includes(site)) out.push(`S3': the state path in ${site}`);
  if (f.intervalTouchesFiles) out.push('S3\': intervalRefusal touches a file');
  for (const site of f.enoentOutsideLstat) out.push(`S3': ENOENT outside the lstat's catch in ${site}`);
  for (const site of f.wallClock) if (site !== 'headless-lock.ts#headlessNow') out.push(`S8: the wall clock in ${site}`);
  return out;
}

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'agy-headless-primitives-4698-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** `file` with `added` appended, written under the sandbox and read back. */
function plus(file: string, added: string): Record<string, string> {
  const copy = path.join(dir, path.basename(file));
  writeFileSync(copy, `${readFileSync(file, 'utf8')}\n${added}\n`);
  return { [file]: readFileSync(copy, 'utf8') };
}

describe('S7・S3\'・S8: one reader each (rca-4698-r2 §2-5)', () => {
  it('today: no violation', () => {
    expect(violations(read({}))).toEqual([]);
  });

  it('positive control S7: a drain that sends to the number directly is red', () => {
    const v = violations(read(plus(RUN, "export function drainGroupBad(pgid: number): void { process.kill(-pgid, 'SIGTERM'); }")));
    expect(v).toContain('S7: kill(-…) in headless-run.ts#drainGroupBad');
  });

  it('positive control S3\': reading the state with readFileSync and ENOENT as none is red', () => {
    const v = violations(
      read(
        plus(
          LOCK,
          "export function readStateBad(): string | null {\n  try {\n    return fs.readFileSync(agyHeadlessStatePath(), 'utf8');\n  } catch (error) {\n    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;\n    throw error;\n  }\n}",
        ),
      ),
    );
    expect(v).toContain("S3': the state path in headless-lock.ts#readStateBad");
  });

  it('positive control S3\': ENOENT read as none outside the lstat in readAgyHeadlessState is red', () => {
    const text = readFileSync(LOCK, 'utf8').replace(/export function readAgyHeadlessState\(\)[^{]*\{/, (head) => `${head}\n  try { fs.readFileSync('/x'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'none' }; }`);
    const copy = path.join(dir, 'lock.ts');
    writeFileSync(copy, text);
    expect(violations(read({ [LOCK]: readFileSync(copy, 'utf8') }))).toContain("S3': ENOENT outside the lstat's catch in headless-lock.ts#readAgyHeadlessState");
  });

  it('positive control S8: a wait measured by Date.now is red', () => {
    const v = violations(read(plus(RUN, 'export function waitBad(ms: number): number { return Date.now() + ms; }')));
    expect(v).toContain('S8: the wall clock in headless-run.ts#waitBad');
  });
});
