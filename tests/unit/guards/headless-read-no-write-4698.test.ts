/**
 * I11-c (Issue #4698 t5, rca-4698-r2 §1-3 (c)・§1-4): the one read a headless ask makes —
 * `GET /api/worktrees/:id/resolve-target` — reaches no function that writes business state,
 * and the CLI makes that read only, after the policy's refusal.
 *
 *  (1) Closed set: every function the route's `GET` reaches (followed across files with the
 *      TypeScript type checker, references resolved to their declarations) is the list below.
 *      A new callee turns this red; a person looks at it and adds it.
 *  (2) No writer: in the body of each reached function there is no `prepare(` of an
 *      INSERT / UPDATE / DELETE / REPLACE, no `.run(` of a statement nor `.exec(` of a
 *      database, no `.set(` / `.delete(` / `.clear(` / `.add(` on a module-level variable, no
 *      write of `fs`. Allowed by name only: the request counting of
 *      `createRequestRateLimiter` and the derived `cache` of `agents-config.ts`.
 *  (3) Named: none of `getAutoYesState`, `disableAutoYes`, `setAutoYesEnabled`,
 *      `markPendingPromptsAsAnswered`, `startWorktreeWaitingObservations`,
 *      `observeStatusEvidence`, `observeWaitingEdge`, `listSessions` is reached.
 *  (4) The CLI (`src/cli/commands/ask-headless.ts`): one call on an `ApiClient` — the
 *      resolve-target `with=path` read — and in `runHeadlessAsk` the call of
 *      `decideHeadlessToolPolicy(` comes before `new ApiClient(`.
 *
 * What this guarantees, and what not (as #4226's guard says it): direct calls and references,
 * import aliases (an fs writer under another name included, t6), namespace members, assignments to
 * a module-level variable or through its properties and `++` / `--` on one, a Map / Set write
 * through a property of a module-level variable (t6, codex r3 P3-1), module-level variables whose initializer is a call (the
 * initializer is followed), methods of object literals inside a reached function (the
 * function's whole body is read, nested functions included). Not followed: dynamic calls
 * (computed names, `.call` / `.apply`, lookups by string), a function handed as a value and
 * called elsewhere (higher-order), a method reached only through an interface whose
 * implementation is not inside a reached body. I11 itself is shown by the run-time table
 * (`tests/unit/cli/commands/ask-headless-i11-4698.test.ts`); this guard notices a new writing
 * read in the shapes above.
 *
 * The positive controls run the same checks on changed copies written under a `mkdtemp`
 * directory (removed after each test) and handed to the compiler in memory at the path they
 * replace; the repository's files are not touched.
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';

const ROOT = process.cwd();
const ROUTE = path.join(ROOT, 'src/app/api/worktrees/[id]/resolve-target/route.ts');
const LIST_ROUTE = path.join(ROOT, 'src/app/api/worktrees/route.ts');
const CLI = path.join(ROOT, 'src/cli/commands/ask-headless.ts');

/** The functions `GET` of resolve-target reaches today (`file#name`). */
const REACHED: readonly string[] = [
  'src/app/api/worktrees/[id]/resolve-target/route.ts#GET',
  'src/app/api/worktrees/[id]/resolve-target/route.ts#isPlausibleAlias',
  'src/app/api/worktrees/[id]/resolve-target/route.ts#logger',
  'src/app/api/worktrees/[id]/resolve-target/route.ts#matchAlias',
  'src/app/api/worktrees/[id]/resolve-target/route.ts#rateLimiter',
  'src/app/api/worktrees/[id]/resolve-target/route.ts#resolveInstanceSelector',
  'src/lib/cli-tools/types.ts#getCliToolDisplayName',
  'src/lib/cli-tools/types.ts#isCliToolType',
  'src/lib/cli-tools/types.ts#isValidInstanceId',
  'src/lib/db/agent-instances-db.ts#getAgentInstance',
  'src/lib/db/agent-instances-db.ts#getAgentInstances',
  'src/lib/db/agent-instances-db.ts#mapAgentInstance',
  'src/lib/db/app-settings-db.ts#getDefaultSelectedAgents',
  'src/lib/db/app-settings-db.ts#readStringArray',
  'src/lib/db/db-instance.ts#getDbInstance',
  'src/lib/db/worktree-alias-db.ts#hasAliasTable',
  'src/lib/db/worktree-alias-db.ts#resolveWorktreeIdWithAlias',
  'src/lib/db/worktree-db.ts#getWorktreeById',
  'src/lib/db/worktree-db.ts#hasAgentInstances',
  'src/lib/db/worktree-db.ts#repoDefaultWithheldFromRoster',
  'src/lib/git/git-route-worktree.ts#canonicalWorktreeId',
  'src/lib/logger.ts#createLogger',
  'src/lib/repo-config/agents-config.ts#cache',
  'src/lib/repo-config/agents-config.ts#forLog',
  'src/lib/repo-config/agents-config.ts#getRepoDefaultSelectedAgents',
  'src/lib/repo-config/agents-config.ts#isMapping',
  'src/lib/repo-config/agents-config.ts#loadRepoAgentsConfig',
  'src/lib/repo-config/agents-config.ts#logger',
  'src/lib/repo-config/agents-config.ts#parseRepoAgentsConfig',
  'src/lib/repo-config/agents-config.ts#refreshRepoAgentsConfig',
  'src/lib/security/ip-restriction.ts#getClientIp',
  'src/lib/security/path-validator.ts#isValidWorktreeId',
  'src/lib/security/request-rate-limiter.ts#check',
  'src/lib/security/request-rate-limiter.ts#createRequestRateLimiter',
  'src/lib/selected-agents-validator.ts#parseSelectedAgents',
  'src/lib/selected-agents-validator.ts#resolveSelectedAgents',
  'src/lib/selected-agents-validator.ts#validateAgentsPair',
  'src/lib/session/resolve-session-target.ts#resolveSessionTarget',
  'src/lib/session/resolve-session-target.ts#worktreeDefaultTarget',
];

/** Writes allowed by name: `file#function` → the receivers it may change. */
const ALLOWED_WRITES: Readonly<Record<string, readonly string[]>> = {
  'src/lib/security/request-rate-limiter.ts#createRequestRateLimiter': ['entries'],
  'src/lib/repo-config/agents-config.ts#refreshRepoAgentsConfig': ['cache'],
};

/**
 * Not followed, by name: what every route shares and no read of a worktree decides — the DB
 * handle (its first use opens and migrates the database: the server's start, not this read)
 * and the logger (a log line is not business state). Their names are still in the set.
 */
const OPAQUE: readonly string[] = ['src/lib/db/db-instance.ts#getDbInstance', 'src/lib/logger.ts#createLogger'];

const FORBIDDEN = [
  'getAutoYesState',
  'disableAutoYes',
  'setAutoYesEnabled',
  'markPendingPromptsAsAnswered',
  'startWorktreeWaitingObservations',
  'observeStatusEvidence',
  'observeWaitingEdge',
  'listSessions',
];

const parsedConfig = (() => {
  const config = ts.readConfigFile(path.join(ROOT, 'tsconfig.json'), ts.sys.readFile);
  return ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT);
})();

let lastProgram: ts.Program | undefined;

function programWith(rootFiles: string[], overrides: Record<string, string>): ts.Program {
  const options: ts.CompilerOptions = { ...parsedConfig.options, noEmit: true };
  const host = ts.createCompilerHost(options, true);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  host.readFile = (file) => overrides[path.resolve(file)] ?? readFile(file);
  host.fileExists = (file) => overrides[path.resolve(file)] !== undefined || fileExists(file);
  host.getSourceFile = (file, language, onError, create) => {
    const replaced = overrides[path.resolve(file)];
    if (replaced !== undefined) return ts.createSourceFile(file, replaced, language, true);
    return getSourceFile(file, language, onError, create);
  };
  lastProgram = ts.createProgram(rootFiles, options, host, lastProgram);
  return lastProgram;
}

const rel = (file: string): string => path.relative(ROOT, file).split(path.sep).join('/');
const inRepoSource = (file: string): boolean => rel(file).startsWith('src/') && !file.endsWith('.d.ts');

type Body = ts.FunctionLikeDeclaration | ts.VariableDeclaration;

function nameOf(node: Body): string {
  if (ts.isVariableDeclaration(node)) return node.name.getText();
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) {
    const owner = node.parent;
    const prefix = ts.isClassDeclaration(owner) && owner.name ? `${owner.name.text}.` : '';
    return `${prefix}${node.name.getText()}`;
  }
  if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) return node.parent.name.text;
  return '<anonymous>';
}

function inTypePosition(node: ts.Node): boolean {
  for (let c: ts.Node | undefined = node.parent; c; c = c.parent) {
    if (ts.isTypeNode(c) || ts.isTypeAliasDeclaration(c) || ts.isInterfaceDeclaration(c) || ts.isImportDeclaration(c) || ts.isExportDeclaration(c)) return true;
    if (ts.isBlock(c) || ts.isSourceFile(c)) return false;
  }
  return false;
}

/** The body to follow for a declaration, or null (a type, a parameter, a property of a value…). */
function bodyOf(decl: ts.Declaration): Body | null {
  if ((ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl)) && decl.body) return decl;
  if (ts.isVariableDeclaration(decl) && decl.initializer) {
    const init = decl.initializer;
    if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return init;
    // A module-level value made by a call or `new`: its initializer runs and is followed.
    if (ts.isSourceFile(decl.parent.parent.parent) && (ts.isCallExpression(init) || ts.isNewExpression(init))) return decl;
  }
  return null;
}

interface Walk {
  reached: Map<string, Body>;
}

function walkFrom(program: ts.Program, entryFile: string, entryName: string): Walk {
  const checker = program.getTypeChecker();
  const entry = program.getSourceFile(entryFile);
  if (!entry) throw new Error(`not in the program: ${entryFile}`);
  let start: Body | null = null;
  entry.forEachChild((node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === entryName) start = node;
  });
  if (start === null) throw new Error(`no function ${entryName} in ${entryFile}`);
  const reached = new Map<string, Body>();
  const queue: Body[] = [start];
  const keyOf = (node: Body): string => `${rel(node.getSourceFile().fileName)}#${nameOf(node)}`;
  reached.set(keyOf(start), start);
  while (queue.length > 0) {
    const node = queue.shift() as Body;
    if (OPAQUE.includes(keyOf(node))) continue;
    const visit = (child: ts.Node): void => {
      if (ts.isIdentifier(child) && !inTypePosition(child)) {
        let symbol = checker.getSymbolAtLocation(child);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        for (const decl of symbol?.declarations ?? []) {
          if (!inRepoSource(decl.getSourceFile().fileName)) continue;
          const body = bodyOf(decl);
          if (body === null) continue;
          const key = keyOf(body);
          if (reached.has(key)) continue;
          reached.set(key, body);
          queue.push(body);
        }
      }
      ts.forEachChild(child, visit);
    };
    ts.forEachChild(node, visit);
  }
  return { reached };
}

const WRITE_SQL = /\b(INSERT|UPDATE|DELETE|REPLACE)\b/i;
const FS_WRITE = /\b(write\w*|append\w*|rename\w*|unlink\w*|mkdir\w*|rm|rmSync|rmdir\w*|copyFile\w*|symlink\w*|truncate\w*|chmod\w*)$/;

/** The name an identifier has in `fs` / `fs/promises` when it was imported from there (under any name), else null. */
function nodeFsName(checker: ts.TypeChecker, id: ts.Identifier): string | null {
  const local = checker.getSymbolAtLocation(id);
  if (!local || !(local.flags & ts.SymbolFlags.Alias)) return null;
  const decl = local.declarations?.[0];
  if (!decl || !ts.isImportSpecifier(decl)) return null;
  const spec = decl.parent.parent.parent.moduleSpecifier;
  if (!ts.isStringLiteral(spec) || !/^(node:)?fs(\/promises)?$/.test(spec.text)) return null;
  return (decl.propertyName ?? decl.name).text;
}

/**
 * The module-level variable an expression writes through (`x`, `x.p`, `x.p.q`, `x[i]`), or null —
 * a local, a parameter, `this` or anything declared inside the reached body `within` is not one.
 */
function moduleRoot(checker: ts.TypeChecker, target: ts.Expression, within: ts.Node): string | null {
  let root: ts.Expression = target;
  while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root) || ts.isParenthesizedExpression(root) || ts.isNonNullExpression(root)) root = root.expression;
  if (!ts.isIdentifier(root)) return null;
  let symbol = checker.getSymbolAtLocation(root);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const decl = symbol?.declarations?.[0];
  if (!decl || !ts.isVariableDeclaration(decl) || !ts.isVariableDeclarationList(decl.parent) || !ts.isVariableStatement(decl.parent.parent)) return null;
  if (!ts.isSourceFile(decl.parent.parent.parent)) return null;
  if (decl.getSourceFile() === within.getSourceFile() && decl.pos >= within.pos && decl.end <= within.end) return null;
  return root.text;
}

/** The writes found in one reached body, as `file#name: what`. */
function writersIn(checker: ts.TypeChecker, key: string, node: Body): string[] {
  const out: string[] = [];
  const allowed = ALLOWED_WRITES[key] ?? [];
  const visit = (child: ts.Node): void => {
    if (ts.isCallExpression(child) && ts.isPropertyAccessExpression(child.expression)) {
      const member = child.expression.name.text;
      const receiver = child.expression.expression;
      const receiverText = receiver.getText();
      if (member === 'prepare' && child.arguments[0] && WRITE_SQL.test(child.arguments[0].getText())) out.push(`${key}: prepare(${child.arguments[0].getText().slice(0, 40)})`);
      if (member === 'run' && (ts.isCallExpression(receiver) || /Statement/.test(checker.typeToString(checker.getTypeAtLocation(receiver))))) out.push(`${key}: .run(`);
      if (member === 'exec' && /Database/.test(checker.typeToString(checker.getTypeAtLocation(receiver)))) out.push(`${key}: .exec(`);
      if (['set', 'delete', 'clear', 'add'].includes(member) && ts.isIdentifier(receiver) && !allowed.includes(receiverText)) {
        let symbol = checker.getSymbolAtLocation(receiver);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        const decl = symbol?.declarations?.[0];
        if (decl && ts.isVariableDeclaration(decl) && ts.isSourceFile(decl.parent.parent.parent)) out.push(`${key}: ${receiverText}.${member}(`);
      }
      if (/^(fs|fsp|fsPromises|promises)$/.test(receiverText) && FS_WRITE.test(member)) out.push(`${key}: ${receiverText}.${member}(`);
    }
    if (ts.isCallExpression(child) && ts.isIdentifier(child.expression) && /^(writeFile|writeFileSync|appendFile|appendFileSync|renameSync|unlinkSync|mkdirSync|rmSync)$/.test(child.expression.text)) {
      out.push(`${key}: ${child.expression.text}(`);
    }
    // t6 (codex r3 P3-1): an fs writer imported under another name (`import { writeFileSync as keep }`).
    if (ts.isCallExpression(child) && ts.isIdentifier(child.expression)) {
      const original = nodeFsName(checker, child.expression);
      if (original !== null && original !== child.expression.text && FS_WRITE.test(original)) out.push(`${key}: ${child.expression.text}( (fs ${original})`);
    }
    // t6 (codex r3 P3-1, opus r3 P3): an assignment to a module-level variable or to a property of one
    // (`x = …`, `x += …`, `obj.p = …`, `x++`), and a Map / Set write through a property of one (`state.map.set(`).
    if (ts.isBinaryExpression(child) && child.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && child.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const root = moduleRoot(checker, child.left, node);
      if (root !== null && !allowed.includes(root)) out.push(`${key}: ${child.left.getText()} ${child.operatorToken.getText()}`);
    }
    if ((ts.isPrefixUnaryExpression(child) || ts.isPostfixUnaryExpression(child)) && (child.operator === ts.SyntaxKind.PlusPlusToken || child.operator === ts.SyntaxKind.MinusMinusToken)) {
      const root = moduleRoot(checker, child.operand, node);
      if (root !== null && !allowed.includes(root)) out.push(`${key}: ${child.getText()}`);
    }
    if (ts.isCallExpression(child) && ts.isPropertyAccessExpression(child.expression) && ['set', 'delete', 'clear', 'add'].includes(child.expression.name.text)) {
      const receiver = child.expression.expression;
      if (ts.isPropertyAccessExpression(receiver)) {
        const root = moduleRoot(checker, receiver, node);
        if (root !== null && !allowed.includes(root)) out.push(`${key}: ${receiver.getText()}.${child.expression.name.text}(`);
      }
    }
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(node, visit);
  return out;
}

interface Verdict {
  reached: string[];
  writers: string[];
  forbidden: string[];
}

function judge(entryFile: string, overrides: Record<string, string> = {}): Verdict {
  const program = programWith([entryFile], overrides);
  const walk = walkFrom(program, entryFile, 'GET');
  const checker = program.getTypeChecker();
  const reached = [...walk.reached.keys()].sort();
  const writers = [...walk.reached].filter(([key]) => !OPAQUE.includes(key)).flatMap(([key, node]) => writersIn(checker, key, node));
  const forbidden = reached.filter((key) => FORBIDDEN.includes(key.split('#')[1]));
  return { reached, writers, forbidden };
}

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'headless-read-no-write-4698-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A changed copy of `file`, written under the sandbox and read back. */
function changed(file: string, edit: (text: string) => string): Record<string, string> {
  const copy = path.join(dir, path.basename(file));
  writeFileSync(copy, edit(readFileSync(file, 'utf8')));
  return { [file]: readFileSync(copy, 'utf8') };
}

describe('I11-c: resolve-target\'s GET reaches no writer (rca-4698-r2 §1-3 (c))', () => {
  const today = judge(ROUTE);

  it('(1) the reached functions are exactly the list', () => {
    expect(today.reached).toEqual([...REACHED].sort());
  });

  it('(2) no writer in any reached body, save the two named', () => {
    expect(today.writers).toEqual([]);
  });

  it('(3) none of the named functions is reached', () => {
    expect(today.forbidden).toEqual([]);
  });

  it('positive control: a copy of the route that reads auto-yes through getAutoYesState is red', () => {
    const overrides = changed(ROUTE, (text) =>
      text
        .replace("import { createLogger } from '@/lib/logger';", "import { createLogger } from '@/lib/logger';\nimport { getAutoYesState } from '@/lib/auto-yes-state';")
        .replace('    const db = getDbInstance();', "    getAutoYesState(id, 'claude');\n    const db = getDbInstance();"),
    );
    const verdict = judge(ROUTE, overrides);
    expect(verdict.forbidden).toContain('src/lib/auto-yes-state.ts#getAutoYesState');
    expect(verdict.reached).not.toEqual([...REACHED].sort());
  });

  it('positive control: a copy of the route that runs an UPDATE is red', () => {
    const overrides = changed(ROUTE, (text) =>
      text.replace('    const db = getDbInstance();', "    const db = getDbInstance();\n    db.prepare('UPDATE worktrees SET name = name WHERE id = ?').run(id);"),
    );
    const verdict = judge(ROUTE, overrides);
    expect(verdict.writers.some((line) => line.startsWith('src/app/api/worktrees/[id]/resolve-target/route.ts#GET: prepare('))).toBe(true);
    expect(verdict.writers).toContain('src/app/api/worktrees/[id]/resolve-target/route.ts#GET: .run(');
  });

  it('positive control (t6, codex r3 P3-1): an fs writer imported under another name is red', () => {
    const overrides = changed(ROUTE, (text) =>
      text
        .replace("import { createLogger } from '@/lib/logger';", "import { createLogger } from '@/lib/logger';\nimport { writeFileSync as keepNote } from 'fs';")
        .replace('    const db = getDbInstance();', "    keepNote('/nonexistent/x', id);\n    const db = getDbInstance();"),
    );
    expect(judge(ROUTE, overrides).writers).toContain('src/app/api/worktrees/[id]/resolve-target/route.ts#GET: keepNote( (fs writeFileSync)');
  });

  it('positive control (t6, codex r3 P3-1・opus r3 P3): an assignment to a module variable, ++ on one and a Map write through its property are red', () => {
    const overrides = changed(ROUTE, (text) =>
      text
        .replace("import { createLogger } from '@/lib/logger';", "import { createLogger } from '@/lib/logger';\nlet lastSeen = '';\nlet reads = 0;\nconst memo = { byId: new Map<string, number>() };")
        .replace('    const db = getDbInstance();', "    lastSeen = id;\n    reads++;\n    memo.byId.set(id, reads);\n    const db = getDbInstance();"),
    );
    const writers = judge(ROUTE, overrides).writers;
    expect(writers).toEqual(
      expect.arrayContaining([
        'src/app/api/worktrees/[id]/resolve-target/route.ts#GET: lastSeen =',
        'src/app/api/worktrees/[id]/resolve-target/route.ts#GET: reads++',
        'src/app/api/worktrees/[id]/resolve-target/route.ts#GET: memo.byId.set(',
      ]),
    );
  });

  it('positive control: the worktree list\'s GET (t4\'s read) as the entry is red', () => {
    const verdict = judge(LIST_ROUTE);
    expect(verdict.forbidden).toContain('src/lib/auto-yes-state.ts#getAutoYesState');
  });
});

describe('I11-a・b: the CLI makes the one read, after the policy (rca-4698-r2 §1-3 (a))', () => {
  const source = (text?: string): ts.SourceFile => ts.createSourceFile(CLI, text ?? readFileSync(CLI, 'utf8'), ts.ScriptTarget.Latest, true);
  // t7: `getOnce` (the one node:http request, I11 the fourth time) is an ApiClient method too
  const API_METHODS = new Set(['get', 'post', 'patch', 'put', 'delete', 'rawGet', 'getOnce']);

  function clientCalls(file: ts.SourceFile): string[] {
    const program = programWith([CLI], { [CLI]: file.getFullText() });
    const checker = program.getTypeChecker();
    const checked = program.getSourceFile(CLI) as ts.SourceFile;
    const out: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && API_METHODS.has(node.expression.name.text)) {
        const type = checker.typeToString(checker.getTypeAtLocation(node.expression.expression));
        if (type === 'ApiClient') out.push(node.getText().replace(/\s+/g, ' '));
      }
      ts.forEachChild(node, visit);
    };
    visit(checked);
    return out;
  }

  function order(file: ts.SourceFile): { policy: number; client: number } {
    let fn: ts.FunctionDeclaration | undefined;
    file.forEachChild((node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'runHeadlessAsk') fn = node;
    });
    const at = { policy: -1, client: -1 };
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'decideHeadlessToolPolicy' && at.policy < 0) at.policy = node.getStart();
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'ApiClient' && at.client < 0) at.client = node.getStart();
      ts.forEachChild(node, visit);
    };
    if (fn) visit(fn);
    return at;
  }

  it('one ApiClient call: resolve-target with=path', () => {
    const calls = clientCalls(source());
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/resolve-target/);
    expect(calls[0]).toMatch(/with=path/);
  });

  it('decideHeadlessToolPolicy( comes before new ApiClient( in runHeadlessAsk', () => {
    const at = order(source());
    expect(at.policy).toBeGreaterThan(0);
    expect(at.client).toBeGreaterThan(at.policy);
  });

  it('positive control: a second read (the list) is a second call', () => {
    const text = readFileSync(CLI, 'utf8').replace(
      /export async function runHeadlessAsk\(/,
      "async function listAgain(reader: ApiClient): Promise<unknown> {\n  return reader.get('/api/worktrees?includeStatus=0');\n}\n\nexport async function runHeadlessAsk(",
    );
    expect(clientCalls(source(text))).toHaveLength(clientCalls(source()).length + 1);
  });

  it('(red) t7 (I11 the fourth time): the one call is getOnce (node:http), not get (fetch); no fetch( of its own', () => {
    const calls = clientCalls(source());
    expect(calls.map((call) => /^\w+\.(\w+)/.exec(call)?.[1])).toEqual(['getOnce']);
    expect(/(^|[^\w.])fetch\(/m.test(readFileSync(CLI, 'utf8'))).toBe(false);
  });

  it('positive control (t7): the read through get (fetch) instead is red', () => {
    const text = readFileSync(CLI, 'utf8').replace(/\.getOnce</, '.get<');
    expect(clientCalls(source(text)).map((call) => /^\w+\.(\w+)/.exec(call)?.[1])).not.toEqual(['getOnce']);
  });
});
