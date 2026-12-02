/**
 * S7's premise, S7's one sender and S8's one clock, by construction (Issue #4698 t6,
 * pm-answer-4698-t5-r3 §2・§4; codex r3 P2-5・P3-1, opus r3 P3). Read with the TypeScript AST:
 *
 *  (A) S7's premise: the headless CLI holds ONE asynchronous child — the sentry. Over the import
 *      closure of `src/cli/commands/ask-headless.ts` (relative and `@/` imports, type-only imports
 *      left out), every call of an asynchronous `child_process` API (`spawn`, `exec`,
 *      `execFile`, `fork`) — named, renamed (`import { spawn as s }`) or through a namespace
 *      (`cp.spawn`) — is the one in `headless-run.ts#startAgyHeadless`. `pgrep`, `ps` and the
 *      rest are `spawnSync` / `execFileSync` (another loop: no callback of theirs runs in Node's).
 *      Why it matters: libuv reaps the children of one SIGCHLD and then calls their exit
 *      callbacks one after another; with two asynchronous children, the first one's `'exit'`
 *      could run while the second was reaped but its `exitCode` still null. With one, the reap
 *      and its `'exit'` are in one native call (Node's `onexit` sets `exitCode` / `signalCode`
 *      and emits in the same function).
 *  (B) S7's one sender: every `kill(` in `src/lib/antigravity/**` and `ask-headless.ts` is in
 *      `sendToOwnGroup` (through `deps.kill`) or `defaultAgyHeadlessDeps` (the product's
 *      `process.kill`); `sendToOwnGroup` returns before its `kill` when the sentry's `exitCode`
 *      or `signalCode` is set (an `if` naming both, whose branch returns).
 *  (C) S8's one clock for the read: `ask-headless.ts` calls no `withDeadline(` (the client's
 *      deadline counts on the wall clock) and no `fetch(` of its own; `ask.ts` hands
 *      `runHeadlessAsk` a `startedAtMonotonic` read from `monotonicNow()` and nothing read from
 *      `Date.now` / `new Date`.
 *
 * Not covered: `require('child_process')`, a child API reached through a value handed around,
 * a kill reached by `Reflect.apply`. The run-time rows (`headless-run-owner-4698`, the wire rows
 * of `ask-headless-i11-4698`) are the proof; this notices a new shape. The positive controls run
 * on changed copies written under a `mkdtemp` directory (removed after each test).
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';

const ROOT = process.cwd();
const LIB = path.join(ROOT, 'src/lib/antigravity');
const RUN = path.join(LIB, 'headless-run.ts');
const CLI = path.join(ROOT, 'src/cli/commands/ask-headless.ts');
const ASK = path.join(ROOT, 'src/cli/commands/ask.ts');
const ASYNC_CHILD = new Set(['spawn', 'exec', 'execFile', 'fork']);

const rel = (file: string): string => path.relative(ROOT, file).split(path.sep).join('/');

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function siteOf(node: ts.Node): string {
  for (let c: ts.Node | undefined = node.parent; c; c = c.parent) {
    if ((ts.isFunctionDeclaration(c) || ts.isMethodDeclaration(c)) && c.name) return c.name.getText();
    if ((ts.isArrowFunction(c) || ts.isFunctionExpression(c)) && ts.isVariableDeclaration(c.parent) && ts.isIdentifier(c.parent.name)) return c.parent.name.text;
  }
  return '<module>';
}

function resolveImport(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith('@/')) base = path.join(ROOT, 'src', spec.slice(2));
  else if (spec.startsWith('.')) base = path.resolve(path.dirname(from), spec);
  else return null;
  for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}.js`, path.join(base, 'index.ts'), base]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** (A) The asynchronous child calls of the closure, as `file#function:api`. */
function asyncChildren(overrides: Record<string, string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const queue = [CLI];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = ts.createSourceFile(file, overrides[file] ?? readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const named = new Map<string, string>();
    const namespaces = new Set<string>();
    for (const statement of source.statements) {
      if (!(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) || !statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const spec = statement.moduleSpecifier.text;
      const typeOnly = ts.isImportDeclaration(statement) ? statement.importClause?.isTypeOnly === true : statement.isTypeOnly;
      if (/^(node:)?child_process$/.test(spec)) {
        const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
        if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
        // t7 (codex r4 P3-1): a default import (`import cp from 'node:child_process'`) is the module too
        const defaultName = ts.isImportDeclaration(statement) ? statement.importClause?.name : undefined;
        if (defaultName) namespaces.add(defaultName.text);
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) named.set(element.name.text, (element.propertyName ?? element.name).text);
        }
        continue;
      }
      if (typeOnly) continue;
      const target = resolveImport(file, spec);
      if (target) queue.push(target);
    }
    walk(source, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = node.expression;
      let api: string | null = null;
      if (ts.isIdentifier(callee) && named.has(callee.text)) api = named.get(callee.text) as string;
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && namespaces.has(callee.expression.text)) api = callee.name.text;
      if (api !== null && ASYNC_CHILD.has(api)) out.push(`${rel(file)}#${siteOf(node)}:${api}`);
    });
  }
  return out.sort();
}

/** (B) The sites of `kill(`, and whether sendToOwnGroup returns before its kill when the sentry is gone. */
function killSites(overrides: Record<string, string>): { sites: string[]; guarded: boolean } {
  const files = [...readdirSync(LIB).filter((name) => name.endsWith('.ts')).map((name) => path.join(LIB, name)), CLI];
  const sites: string[] = [];
  let guarded = false;
  for (const file of files) {
    const source = ts.createSourceFile(file, overrides[file] ?? readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    walk(source, (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : '';
        if (name === 'kill') sites.push(`${path.basename(file)}#${siteOf(node)}`);
      }
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'sendToOwnGroup' && node.body) {
        const killAt = node.body.getText().search(/\bkill\(/);
        for (const statement of node.body.statements) {
          if (!ts.isIfStatement(statement)) continue;
          const condition = statement.expression.getText();
          const returns = ts.isReturnStatement(statement.thenStatement)
            || (ts.isBlock(statement.thenStatement) && statement.thenStatement.statements.some((s) => ts.isReturnStatement(s)));
          const before = statement.getStart() - node.body.getStart() < killAt;
          if (/exitCode/.test(condition) && /signalCode/.test(condition) && returns && before) guarded = true;
        }
      }
    });
  }
  return { sites: [...new Set(sites)].sort(), guarded };
}

/** (C) The read's clock. */
function readClock(overrides: Record<string, string>): string[] {
  const out: string[] = [];
  const cli = ts.createSourceFile(CLI, overrides[CLI] ?? readFileSync(CLI, 'utf8'), ts.ScriptTarget.Latest, true);
  walk(cli, (node) => {
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression;
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'withDeadline') out.push(`ask-headless.ts#${siteOf(node)}: withDeadline(`);
    if (ts.isIdentifier(callee) && callee.text === 'fetch') out.push(`ask-headless.ts#${siteOf(node)}: fetch(`);
  });
  const ask = ts.createSourceFile(ASK, overrides[ASK] ?? readFileSync(ASK, 'utf8'), ts.ScriptTarget.Latest, true);
  let calls = 0;
  walk(ask, (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== 'runHeadlessAsk') return;
    calls += 1;
    const context = node.arguments[3];
    if (!context || !ts.isObjectLiteralExpression(context)) {
      out.push('ask.ts: runHeadlessAsk without its context object');
      return;
    }
    let monotonic = false;
    for (const property of context.properties) {
      const text = property.getText();
      if (/Date\.now\(|new Date\(/.test(text)) out.push(`ask.ts: the wall clock handed to runHeadlessAsk (${text})`);
      if (ts.isPropertyAssignment(property) && property.name.getText() === 'startedAtMonotonic') {
        monotonic = ts.isCallExpression(property.initializer) && property.initializer.expression.getText() === 'monotonicNow';
      }
    }
    if (!monotonic) out.push('ask.ts: startedAtMonotonic is not monotonicNow()');
  });
  if (calls !== 1) out.push(`ask.ts: ${calls} calls of runHeadlessAsk`);
  return out;
}

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'agy-headless-owner-4698-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function changed(file: string, edit: (text: string) => string): Record<string, string> {
  const copy = path.join(dir, path.basename(file));
  writeFileSync(copy, edit(readFileSync(file, 'utf8')));
  return { [file]: readFileSync(copy, 'utf8') };
}

describe('(A) S7\'s premise: one asynchronous child on the headless path (codex r3 P2-5)', () => {
  it('today: the sentry\'s spawn, and nothing else', () => {
    expect(asyncChildren({})).toEqual(['src/lib/antigravity/headless-run.ts#startAgyHeadless:spawn']);
  });

  it('positive control: a renamed execFile in headless-run is a second child', () => {
    const overrides = changed(RUN, (text) =>
      `import { execFile as runLater } from 'node:child_process';\n${text}\nexport function listLater(): void { runLater('/bin/ps', ['-o', 'pid=']); }\n`,
    );
    expect(asyncChildren(overrides)).toContain('src/lib/antigravity/headless-run.ts#listLater:execFile');
  });

  it('positive control: a namespace spawn in ask-headless is a second child', () => {
    const overrides = changed(CLI, (text) => `import * as cp from 'node:child_process';\n${text}\nexport function lookLater(): void { cp.spawn('/usr/bin/pgrep', ['-g', '1']); }\n`);
    expect(asyncChildren(overrides)).toContain('src/cli/commands/ask-headless.ts#lookLater:spawn');
  });
});

describe('(B) S7\'s one sender (codex r3 P3-1)', () => {
  it('today: kill( only in sendToOwnGroup and the product\'s deps; sendToOwnGroup returns first when the sentry is gone', () => {
    const found = killSites({});
    expect(found.sites).toEqual(['headless-run.ts#defaultAgyHeadlessDeps', 'headless-run.ts#sendToOwnGroup']);
    expect(found.guarded).toBe(true);
  });

  it('positive control: a kill through a variable (not `-x`) outside sendToOwnGroup is red', () => {
    const overrides = changed(RUN, (text) => `${text}\nexport function stopAgain(deps: AgyHeadlessDeps, target: number): void { deps.kill(target, 'SIGKILL'); }\n`);
    expect(killSites(overrides).sites).toContain('headless-run.ts#stopAgain');
  });

  it('positive control: the sentry\'s fields read only after the kill is red', () => {
    const overrides = changed(RUN, (text) =>
      text.replace(/export function sendToOwnGroup\([^)]*\)[^{]*\{[\s\S]*?\n\}\n/, () =>
        "export function sendToOwnGroup(sentry: AgyHeadlessSentry, signal: NodeJS.Signals, deps: Pick<AgyHeadlessDeps, 'kill'>): boolean {\n  deps.kill(-sentry.pid, signal);\n  if (sentry.exitCode !== null || sentry.signalCode !== null) return false;\n  return true;\n}\n",
      ),
    );
    expect(killSites(overrides).guarded).toBe(false);
  });
});

describe('(C) S8: the read\'s one clock (codex r3 P2-2・P3-1)', () => {
  it('today: no withDeadline, no fetch of its own; ask.ts hands monotonicNow()', () => {
    expect(readClock({})).toEqual([]);
  });

  it('positive control: the client\'s wall-clock deadline in ask-headless is red', () => {
    const overrides = changed(CLI, (text) => `${text}\nexport function boundBad(client: ApiClient): ApiClient { return client.withDeadline(1); }\n`);
    expect(readClock(overrides)).toContain('ask-headless.ts#boundBad: withDeadline(');
  });

  it('positive control: ask.ts handing Date.now() as the monotonic start is red', () => {
    const overrides = changed(ASK, (text) => text.replace(/startedAtMonotonic: [^,}]+/, 'startedAtMonotonic: Date.now()'));
    expect(readClock(overrides)).toEqual(expect.arrayContaining(['ask.ts: startedAtMonotonic is not monotonicNow()']));
  });
});

// ---------------------------------------------------------------------------
// t7 (codex r4 P3-1, opus r4 P3): the entrances of the headless path
// ---------------------------------------------------------------------------

const INDEX = path.join(ROOT, 'src/cli/index.ts');
const API_CLIENT = path.join(ROOT, 'src/cli/utils/api-client.ts');
const HTTP_ONCE = path.join(LIB, 'headless-http.ts');

const isFunctionLike = (node: ts.Node): boolean =>
  ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)
  || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);

/** The child_process bindings of `source`: named (local → api) and the module's own names (namespace, default). */
function childBindings(source: ts.SourceFile): { named: Map<string, string>; modules: Set<string> } {
  const named = new Map<string, string>();
  const modules = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !/^(node:)?child_process$/.test(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (clause?.name) modules.add(clause.name.text);
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) modules.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) named.set(element.name.text, (element.propertyName ?? element.name).text);
  }
  return { named, modules };
}

/**
 * (D) Over the import closure of the CLI's entry (`src/cli/index.ts`: every command, `ask.ts` and the
 * headless branch included), an asynchronous child started at module level — outside every function,
 * so run on import, before any command's action — is a child the headless CLI would hold besides the
 * sentry. Today: none.
 */
function moduleLevelChildren(overrides: Record<string, string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const queue = [INDEX];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = ts.createSourceFile(file, overrides[file] ?? readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    for (const statement of source.statements) {
      if (!(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) || !statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const typeOnly = ts.isImportDeclaration(statement) ? statement.importClause?.isTypeOnly === true : statement.isTypeOnly;
      if (typeOnly) continue;
      const target = resolveImport(file, statement.moduleSpecifier.text);
      if (target && /\.tsx?$/.test(target)) queue.push(target);
    }
    const { named, modules } = childBindings(source);
    walk(source, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = node.expression;
      let api: string | null = null;
      if (ts.isIdentifier(callee) && named.has(callee.text)) api = named.get(callee.text) as string;
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && modules.has(callee.expression.text)) api = callee.name.text;
      if (api === null || !ASYNC_CHILD.has(api)) return;
      for (let c: ts.Node | undefined = node.parent; c; c = c.parent) if (isFunctionLike(c)) return;
      out.push(`${rel(file)}:${api}`);
    });
  }
  return out.sort();
}

/**
 * (E) `ask.ts`'s action before its headless branch: the statements ahead of `if (options.headless)`
 * call nothing but `Date.now()` (the plain ask's start, not handed to the headless branch), and the
 * branch calls `runHeadlessAsk` and `monotonicNow` only.
 */
function beforeHeadlessBranch(overrides: Record<string, string>): string[] {
  const out: string[] = [];
  const ask = ts.createSourceFile(ASK, overrides[ASK] ?? readFileSync(ASK, 'utf8'), ts.ScriptTarget.Latest, true);
  let branch: ts.IfStatement | undefined;
  walk(ask, (node) => {
    if (ts.isIfStatement(node) && /^options\.headless$/.test(node.expression.getText())) branch = branch ?? node;
  });
  if (!branch || !ts.isBlock(branch.parent)) return ['ask.ts: no `if (options.headless)` branch in a block'];
  const block = branch.parent;
  const calls = (node: ts.Node): string[] => {
    const found: string[] = [];
    walk(node, (n) => {
      if (ts.isCallExpression(n)) found.push(n.expression.getText());
      if (ts.isNewExpression(n)) found.push(`new ${n.expression.getText()}`);
    });
    return found;
  };
  for (const statement of block.statements) {
    if (statement === branch) break;
    for (const callee of calls(statement)) if (callee !== 'Date.now') out.push(`ask.ts: ${callee}( before the headless branch`);
  }
  for (const callee of calls(branch.thenStatement)) if (callee !== 'runHeadlessAsk' && callee !== 'monotonicNow') out.push(`ask.ts: ${callee}( in the headless branch`);
  return out;
}

/**
 * (F) The read's transport keeps no clock of its own (S8): `ApiClient.getOnce` and every function of
 * `headless-http.ts` read no wall clock (`Date.now`, `new Date()`), no epoch deadline of the client
 * (`deadlineAt`, `startDeadline`, `withDeadline`), call no `fetch(`, and give node:http no idle
 * `timeout` option (a socket's silence is not the command's deadline).
 */
function transportClock(overrides: Record<string, string>): string[] {
  const out: string[] = [];
  const check = (label: string, node: ts.Node): void => {
    walk(node, (n) => {
      if (ts.isCallExpression(n) && n.expression.getText() === 'Date.now') out.push(`${label}: Date.now(`);
      if (ts.isNewExpression(n) && n.expression.getText() === 'Date' && (n.arguments?.length ?? 0) === 0) out.push(`${label}: new Date()`);
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'fetch') out.push(`${label}: fetch(`);
      if (ts.isPropertyAccessExpression(n) && ['deadlineAt', 'startDeadline', 'withDeadline'].includes(n.name.text)) out.push(`${label}: ${n.name.text}`);
      if (ts.isPropertyAssignment(n) && n.name.getText() === 'timeout') out.push(`${label}: a timeout option`);
    });
  };
  const client = ts.createSourceFile(API_CLIENT, overrides[API_CLIENT] ?? readFileSync(API_CLIENT, 'utf8'), ts.ScriptTarget.Latest, true);
  let method: ts.MethodDeclaration | undefined;
  walk(client, (n) => {
    if (ts.isMethodDeclaration(n) && n.name.getText() === 'getOnce') method = n;
  });
  if (!method) out.push('api-client.ts: no getOnce');
  else check('api-client.ts#getOnce', method);
  if (!existsSync(HTTP_ONCE) && !overrides[HTTP_ONCE]) out.push('headless-http.ts: missing');
  else check('headless-http.ts', ts.createSourceFile(HTTP_ONCE, overrides[HTTP_ONCE] ?? readFileSync(HTTP_ONCE, 'utf8'), ts.ScriptTarget.Latest, true));
  return out;
}

describe('(A) t7: a default import of child_process is the module too (codex r4 P3-1)', () => {
  it('positive control: a default-imported spawn in headless-run is a second child', () => {
    const overrides = changed(RUN, (text) => `import childProcess from 'node:child_process';\n${text}\nexport function lookLater(): void { childProcess.spawn('/usr/bin/pgrep', ['-g', '1']); }\n`);
    expect(asyncChildren(overrides)).toContain('src/lib/antigravity/headless-run.ts#lookLater:spawn');
  });
});

describe('(D) t7: no asynchronous child on import, over the CLI\'s whole closure (codex r4 P3-1, opus r4 P3)', () => {
  it('today: none', () => {
    expect(moduleLevelChildren({})).toEqual([]);
  });

  it('positive control: a default-imported spawn at ask.ts\'s module level is red', () => {
    const overrides = changed(ASK, (text) => `import childProcess from 'node:child_process';\n${text}\nchildProcess.spawn('/bin/true');\n`);
    expect(moduleLevelChildren(overrides)).toContain('src/cli/commands/ask.ts:spawn');
  });

  it('negative control: the same spawn inside a function is not on import', () => {
    const overrides = changed(ASK, (text) => `import childProcess from 'node:child_process';\n${text}\nexport function later(): void { childProcess.spawn('/bin/true'); }\n`);
    expect(moduleLevelChildren(overrides)).toEqual([]);
  });
});

describe('(E) t7: nothing runs in ask.ts\'s action before the headless branch but Date.now (codex r4 P3-1)', () => {
  it('today: none', () => {
    expect(beforeHeadlessBranch({})).toEqual([]);
  });

  it('positive control: a call before the branch is red', () => {
    const overrides = changed(ASK, (text) => text.replace('const commandStartedAt = Date.now();', 'const commandStartedAt = Date.now();\n      installSendOrigin();'));
    expect(beforeHeadlessBranch(overrides)).toContain('ask.ts: installSendOrigin( before the headless branch');
  });
});

describe('(F) t7: the read\'s transport has no clock of its own (S8; codex r4 P3-1)', () => {
  it('(red) today: getOnce and headless-http read no wall clock, no epoch deadline, no fetch, no idle timeout', () => {
    expect(transportClock({})).toEqual([]);
  });

  it('positive control: getOnce bounded by the client\'s epoch deadline is red', () => {
    const overrides = changed(API_CLIENT, (text) => text.replace(/(async getOnce<T>\([^)]*\)[^{]*\{)/, '$1\n    void this.startDeadline();'));
    expect(transportClock(overrides)).toContain('api-client.ts#getOnce: startDeadline');
  });

  it('positive control: an idle timeout or Date.now in headless-http is red', () => {
    const overrides = { [HTTP_ONCE]: 'export function late(): number { const options = { timeout: 5 }; return Date.now() + options.timeout; }\n' };
    expect(transportClock(overrides)).toEqual(expect.arrayContaining(['headless-http.ts: Date.now(', 'headless-http.ts: a timeout option']));
  });
});
