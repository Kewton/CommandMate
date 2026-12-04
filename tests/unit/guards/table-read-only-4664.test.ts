/**
 * The table gate reads its inputs through the read layer only (Issue #4664 PR-2b r3, human decision
 * 12-02 (b); design-4664-pr2b-r3-readlayer.md §4, r3.1 P2-1, r3.2 (4)).
 *
 * ## What was wrong
 *
 * r2 read the marker, the sidecar and the branch's changes in several places, each its own way: a
 * `readFile` that turned every error into null, `existsSync` that read a dangling link as "none", a
 * `catch` that returned not-applicable. An input that could not be read became "absent", and the
 * table was not judged (fail-open). A list of forbidden names does not stop the next one: an alias
 * outside the function, a helper beside it, an injected reader, a `catch` that answers "absent".
 *
 * ## What this guard holds (an allow-list, read from TypeScript's syntax tree)
 *
 *   1. The judging functions — table-contract.mjs `judgeTable` / `checkTable` / `tableNotes`,
 *      table-read.mjs `judgeTableAt`, pr-common.mjs `assertTableInput` / `tableActs` / `tableWaiver`
 *      (table-change: r4 — R2・R6 compare the fingerprint; r3's `tableStale` / `currentTableHash` /
 *      `tableRecheck` are gone) — call nothing but: functions declared inside them, the
 *      top-level functions of their own module (held to the same rule, transitively), the read
 *      layer's readers (table-read.mjs `read…`), the imports named below, and a few globals. No
 *      `fs` / `child_process` binding is named in them; no call is made by a name of the file
 *      system or of a process (`readFileSync`, `spawnSync`, …), nor of an injected reader
 *      (`readFile`, `git`, `listFiles`, `importsOf`, `run`) — not even as a function handed in.
 *      `judgeTable`'s one exception is named with its reason (EXEMPT), and production never takes it.
 *   2. table-read.mjs: a `catch` ends in a return or a throw, and returns `{ state: 'unreadable' }`
 *      (or `unreadable(…)`) — never null, [], '', false, {} or `absent`. `{ state: 'absent' }` is
 *      written at two places only: under a test of ENOENT (lstat), and under git's empty output.
 *   3. `TABLE_GATE_MARKER` and `sidecarPath` are named for reading in table-read.mjs only; the
 *      writers (contract.mjs, table-contract.mjs writeSidecar / removeSidecar) are listed with their
 *      reasons. `readSidecar` (kept for develop's test of PR-2a) is named by nobody.
 *   4. Every production call of `judgeTable` passes `{ through: 'contract' }`; `judgeTableAt` is
 *      handed neither `changed` nor `deleted`; publish-pr and merge-pr hand `missingRecords` no `run`
 *      (table-change: r4 §3.3 — the table is compared at the operations, assertTableInput, never
 *      judged again in missingRecords), merge-train hands it `table: false` (the train judges no table).
 *
 * Each rule has a positive control on a synthetic source and on a mutated copy of the real file: a
 * forbidden call put in, a `catch` that answers absent, an alias outside the function.
 *
 * ## Out of scope
 *
 * A reader built at run time from strings (`globalThis[name]`) is not something a static guard
 * catches; element access is refused outright, which is as far as this goes.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const ORCH = 'scripts/orchestrate';
const read = (file: string): string => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
const exists = (file: string): boolean => fs.existsSync(path.join(REPO_ROOT, file));

// ---------------------------------------------------------------------------------------------
// the analyser
// ---------------------------------------------------------------------------------------------

type FunctionNode = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression;

interface ModuleInfo {
  file: string;
  source: ts.SourceFile;
  /** Top-level functions: `function f`, `const f = () => …`, `const f = function …`. */
  functions: Map<string, FunctionNode>;
  /** Other top-level bindings (a const that is not a function literal, a destructuring). */
  bindings: Set<string>;
  /** Local name → the module it is imported from (basename, or the node builtin) and the name there. */
  imports: Map<string, { from: string; name: string }>;
}

const NODE_IO = new Set(['node:fs', 'fs', 'node:fs/promises', 'fs/promises', 'node:child_process', 'child_process']);

function analyse(file: string, text: string): ModuleInfo {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const functions = new Map<string, FunctionNode>();
  const bindings = new Set<string>();
  const imports = new Map<string, { from: string; name: string }>();
  const bindNames = (name: ts.BindingName) => {
    if (ts.isIdentifier(name)) bindings.add(name.text);
    else for (const element of name.elements) if (!ts.isOmittedExpression(element)) bindNames(element.name);
  };
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const spec = statement.moduleSpecifier.text;
      const from = NODE_IO.has(spec) || spec.startsWith('node:') ? spec : path.posix.basename(spec);
      const clause = statement.importClause;
      if (clause?.name) imports.set(clause.name.text, { from, name: 'default' });
      const named = clause?.namedBindings;
      if (named && ts.isNamespaceImport(named)) imports.set(named.name.text, { from, name: '*' });
      if (named && ts.isNamedImports(named)) {
        for (const element of named.elements) imports.set(element.name.text, { from, name: (element.propertyName ?? element.name).text });
      }
    } else if (ts.isFunctionDeclaration(statement) && statement.name) {
      functions.set(statement.name.text, statement);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const init = declaration.initializer;
        if (ts.isIdentifier(declaration.name) && init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          functions.set(declaration.name.text, init);
        } else {
          bindNames(declaration.name);
        }
      }
    }
  }
  return { file, source, functions, bindings, imports };
}

interface Policy {
  /** Imports a judging function may call: by the basename of the module, the names (or '*'). */
  imports: Record<string, readonly string[] | '*'>;
  /** Top-level non-function bindings of the module a judging function may call, with the reason. */
  callableBindings?: Record<string, string>;
  /** Top-level functions not held to the rule (not walked into), with the reason. */
  exempt?: Record<string, string>;
  /** Top-level functions that are the read layer's readers: called, never walked into. */
  isReader?: (name: string) => boolean;
}

const GLOBALS = new Set(['String', 'Number', 'Boolean', 'Array', 'Object', 'JSON', 'Math', 'Set', 'Map', 'Error', 'RegExp', 'Symbol', 'parseInt', 'isFinite', 'encodeURIComponent']);
/** Names of the file system and of processes: never called in a judging function, as a function or a method. */
const IO_NAMES = new Set([
  'readFileSync',
  'existsSync',
  'statSync',
  'lstatSync',
  'fstatSync',
  'readdirSync',
  'readlinkSync',
  'realpathSync',
  'accessSync',
  'openSync',
  'readSync',
  'execFileSync',
  'execSync',
  'spawnSync',
  'spawn',
  'execFile',
]);
/** The readers r2 handed in (and the run of git): never called in a judging function, injected or not. */
const INJECTED_NAMES = new Set(['readFile', 'git', 'listFiles', 'importsOf', 'run']);

const lineOf = (source: ts.SourceFile, node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

/**
 * What `target` (and every top-level function of its module it reaches) calls that the policy does
 * not allow, as `<file>:<line> <what>`. A target that is not there is a finding too.
 */
function strictFindings(mod: ModuleInfo, target: string, policy: Policy): string[] {
  const findings: string[] = [];
  const io = new Set([...mod.imports].filter(([, from]) => NODE_IO.has(from.from)).map(([local]) => local));
  const seen = new Set<string>();
  const visitFunction = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    const fn = mod.functions.get(name);
    if (!fn) {
      findings.push(`${mod.file}: ${name} is not a top-level function`);
      return;
    }
    const locals = new Set<string>();
    const collect = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
        locals.add(node.name.text);
      }
      if (ts.isFunctionDeclaration(node) && node.name && node !== fn) locals.add(node.name.text);
      ts.forEachChild(node, collect);
    };
    if (fn.body) collect(fn.body);
    const at = (node: ts.Node, what: string) => findings.push(`${mod.file}:${lineOf(mod.source, node)} ${name}: ${what}`);
    const calleeName = (callee: ts.Identifier, node: ts.Node) => {
      const id = callee.text;
      if (IO_NAMES.has(id)) return at(node, `calls ${id} (the file system / a process)`);
      if (INJECTED_NAMES.has(id)) return at(node, `calls ${id} (an injected reader or git)`);
      if (locals.has(id)) return;
      if (mod.functions.has(id)) {
        if (policy.exempt?.[id]) return;
        if (policy.isReader?.(id)) return;
        visitFunction(id);
        return;
      }
      const imported = mod.imports.get(id);
      if (imported) {
        const allowed = policy.imports[imported.from];
        if (allowed === '*' || allowed?.includes(imported.name)) return;
        return at(node, `calls ${id} imported from ${imported.from} (not in the allow-list)`);
      }
      if (mod.bindings.has(id)) {
        if (policy.callableBindings?.[id]) return;
        return at(node, `calls ${id}, a top-level binding that is not a function (an alias?)`);
      }
      if (GLOBALS.has(id)) return;
      return at(node, `calls ${id}, which is neither declared in it, in its module, imported nor a global (injected?)`);
    };
    const walk = (node: ts.Node) => {
      if (ts.isIdentifier(node) && io.has(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
        at(node, `names ${node.text} (the file system / a process)`);
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        if (ts.isIdentifier(callee)) calleeName(callee, node);
        else if (ts.isPropertyAccessExpression(callee)) {
          const method = callee.name.text;
          if (IO_NAMES.has(method)) at(node, `calls .${method} (the file system / a process)`);
          else if (INJECTED_NAMES.has(method)) at(node, `calls .${method} (an injected reader or git)`);
          else if (['call', 'apply', 'bind'].includes(method) && ts.isIdentifier(callee.expression)) calleeName(callee.expression, node);
        } else if (ts.isElementAccessExpression(callee)) {
          at(node, 'calls through an element access (a name the guard cannot read)');
        } else if (callee.kind !== ts.SyntaxKind.ImportKeyword) {
          at(node, 'calls something that is not a name (a call of a call, a parenthesised expression)');
        }
      }
      ts.forEachChild(node, walk);
    };
    if (fn.body) walk(fn.body);
    for (const parameter of fn.parameters) if (parameter.initializer) walk(parameter.initializer);
  };
  visitFunction(target);
  return findings;
}

/** Where an object literal `{ state: 'absent' }` (or any property `state: 'absent'`) is written. */
function absentSites(mod: ModuleInfo): ts.PropertyAssignment[] {
  const sites: ts.PropertyAssignment[] = [];
  const walk = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'state' && ts.isStringLiteralLike(node.initializer) && node.initializer.text === 'absent') {
      sites.push(node);
    }
    ts.forEachChild(node, walk);
  };
  walk(mod.source);
  return sites;
}

/** The condition text of the nearest `if` around `node` whose then-branch holds it, or ''. */
function guardOf(mod: ModuleInfo, node: ts.Node): string {
  for (let at: ts.Node | undefined = node; at; at = at.parent) {
    const parent: ts.Node | undefined = at.parent;
    if (parent && ts.isIfStatement(parent) && parent.thenStatement === at) return parent.expression.getText(mod.source);
    if (parent && (ts.isConditionalExpression(parent) && parent.whenTrue === at)) return parent.condition.getText(mod.source);
    if (parent && ts.isFunctionLike(parent)) return '';
  }
  return '';
}

/** The read layer's rule on its own text: the two places `absent` is born, and what a `catch` answers. */
function readLayerFindings(mod: ModuleInfo): string[] {
  const findings: string[] = [];
  const at = (node: ts.Node, what: string) => findings.push(`${mod.file}:${lineOf(mod.source, node)} ${what}`);
  const sites = absentSites(mod);
  const guards = sites.map((site) => guardOf(mod, site));
  const enoent = guards.filter((guard) => /\bENOENT\b/.test(guard)).length;
  const empty = guards.filter((guard) => /stdout/.test(guard) && /===\s*''|\.length\s*===\s*0/.test(guard)).length;
  if (sites.length !== 2 || enoent !== 1 || empty !== 1) {
    findings.push(`${mod.file}: { state: 'absent' } is written at ${sites.length} places (guards: ${guards.map((g) => JSON.stringify(g)).join(', ') || '-'}); it is born at two only — under ENOENT and under git's empty output`);
  }
  const returnsUnreadable = (expression: ts.Expression | undefined, clause: ts.CatchClause, statement: ts.Node): boolean => {
    if (!expression) return false;
    let e: ts.Expression = expression;
    while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e)) e = e.expression;
    if (ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'unreadable') return true;
    if (ts.isObjectLiteralExpression(e)) {
      const state = e.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'state');
      if (state && ts.isStringLiteralLike(state.initializer)) {
        if (state.initializer.text === 'unreadable') return true;
        if (state.initializer.text === 'absent') return /\bENOENT\b/.test(guardOf(mod, statement)) && clause.block.statements.length > 0;
      }
    }
    return false;
  };
  const walk = (node: ts.Node) => {
    if (ts.isCatchClause(node)) {
      const statements = node.block.statements;
      const last = statements[statements.length - 1];
      if (!last || !(ts.isReturnStatement(last) || ts.isThrowStatement(last))) at(node, 'a catch that does not end in a return or a throw (it falls through as if nothing failed)');
      const inner = (child: ts.Node) => {
        if (ts.isFunctionLike(child)) return;
        if (ts.isReturnStatement(child) && !returnsUnreadable(child.expression, node, child)) {
          at(child, `a catch returns ${child.expression ? child.expression.getText(mod.source) : '(nothing)'} — only { state: 'unreadable' } (or absent under ENOENT)`);
        }
        ts.forEachChild(child, inner);
      };
      inner(node.block);
    }
    ts.forEachChild(node, walk);
  };
  walk(mod.source);
  return findings;
}

/** Every reference of `names` in `mod`, as `<top-level declaration>` (or `(module)` outside one). */
function referencesOf(mod: ModuleInfo, names: readonly string[]): Array<{ name: string; owner: string; line: number }> {
  const found: Array<{ name: string; owner: string; line: number }> = [];
  for (const statement of mod.source.statements) {
    if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) continue;
    let owner = '(module)';
    if (ts.isFunctionDeclaration(statement) && statement.name) owner = statement.name.text;
    if (ts.isVariableStatement(statement)) {
      const first = statement.declarationList.declarations[0];
      if (first && ts.isIdentifier(first.name)) owner = first.name.text;
    }
    const walk = (node: ts.Node) => {
      if (ts.isIdentifier(node) && names.includes(node.text)) {
        const declaresIt =
          (ts.isFunctionDeclaration(node.parent) || ts.isVariableDeclaration(node.parent)) && (node.parent as ts.NamedDeclaration).name === node;
        const propertyName = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
        if (!declaresIt && !propertyName) found.push({ name: node.text, owner, line: lineOf(mod.source, node) });
      }
      ts.forEachChild(node, walk);
    };
    walk(statement);
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// the policies
// ---------------------------------------------------------------------------------------------

const isReader = (name: string) => /^read[A-Z]/.test(name);

/** table-contract.mjs: the judge. It reads nothing; values come in. */
const CONTRACT_POLICY: Policy = {
  imports: { 'glob-path.mjs': ['matchesPath'], 'node:path': '*', 'node:crypto': '*' },
  callableBindings: { requireHere: 'createRequire の結果。typescript を読み込むだけ（表の入力を読まない）' },
  exempt: {
    judgeWithReaders:
      'develop の 2a の試験（table-contract-4664.test.ts）が readFile・git を渡して judgeTable の既定（段 7 まで）を呼ぶ経路。' +
      '本番の呼び手は through: \'contract\' だけ（下の 4. で縛る）で、ここへは来ない',
  },
};

/** table-read.mjs: the procedure judgeTableAt calls the readers and the judge, never git or fs itself. */
const READ_POLICY: Policy = {
  imports: { 'table-contract.mjs': ['judgeTable', 'tableNotes', 'sidecarHash', 'areasOf', 'requireReason'], 'node:path': '*' },
  isReader,
};

/** pr-common.mjs: R2・R6's helpers take the read layer's answers (table-change: r4 — no table-contract.mjs import is left). */
const PR_COMMON_POLICY: Policy = {
  imports: { 'table-read.mjs': '*' },
  exempt: {
    // Q3 of r4.1 (human 12-04): at each operation HEAD is read again and only compared with pin.head; no verdict is made of it.
    commitOid:
      'r4.2 §1・Q3: 操作の点で HEAD を `rev-parse --verify HEAD^{commit}` で 1 回読み直し、pin.head と等しいかを比べるだけ（判定の段 1〜6 には使わない）。表の入力は readTableInput で読む',
  },
};

const TARGETS: Array<{ file: string; names: readonly string[]; policy: Policy }> = [
  { file: `${ORCH}/table-contract.mjs`, names: ['judgeTable', 'checkTable', 'tableNotes'], policy: CONTRACT_POLICY },
  { file: `${ORCH}/table-read.mjs`, names: ['judgeTableAt'], policy: READ_POLICY },
  { file: `${ORCH}/pr-common.mjs`, names: ['assertTableInput', 'tableActs', 'tableWaiver'], policy: PR_COMMON_POLICY },
];

/** Where TABLE_GATE_MARKER / sidecarPath may be named outside table-read.mjs: a writer, a definition, a message. */
const MARKER_NAMERS: Record<string, Record<string, string>> = {
  [`${ORCH}/table-contract.mjs`]: {
    TABLE_GATE_MARKER: '定義',
    sidecarPath: '定義',
    writeSidecar: '書き手（contract.mjs の生成）',
    removeSidecar: '書き手（contract.mjs の生成）',
    readSidecar: 'develop の 2a の試験が呼ぶ。本番の呼び手は無い（3. で縛る）',
    judgeWithReaders: '2a の試験の既定の経路（注入の readFile に印の名を渡すだけ）。本番は来ない',
  },
  [`${ORCH}/contract.mjs`]: {
    tableNotes: '書き手の側の note の文（sidecar の置き場所を人に示す）',
    syncTableSidecar: '書き手。生成の前に元の sidecar を写し、出力に失敗したら戻す（P2-5）',
  },
};

const SCRIPTS = fs
  .readdirSync(path.join(REPO_ROOT, ORCH))
  .filter((name) => name.endsWith('.mjs'))
  .map((name) => `${ORCH}/${name}`);

// ---------------------------------------------------------------------------------------------
// 1. the judging functions
// ---------------------------------------------------------------------------------------------

describe('1. the judging functions call only what the allow-list names', () => {
  it('table-read.mjs exists (the read layer, r3)', () => {
    expect(exists(`${ORCH}/table-read.mjs`)).toBe(true);
  });

  for (const { file, names, policy } of TARGETS) {
    for (const name of names) {
      it(`${file} ${name}`, () => {
        expect(strictFindings(analyse(file, read(file)), name, policy)).toEqual([]);
      });
    }
  }

  it('precheck.mjs defines no judgeTableAt of its own: it re-exports the read layer\'s', () => {
    const mod = analyse(`${ORCH}/precheck.mjs`, read(`${ORCH}/precheck.mjs`));
    expect(mod.functions.has('judgeTableAt')).toBe(false);
    expect(read(`${ORCH}/precheck.mjs`)).toMatch(/export\s*\{[^}]*\bjudgeTableAt\b[^}]*\}\s*from\s*'\.\/table-read\.mjs'/);
  });

  it('judgeTableAt takes neither changed nor deleted (the changes are the read layer\'s)', () => {
    const mod = analyse(`${ORCH}/table-read.mjs`, read(`${ORCH}/table-read.mjs`));
    const fn = mod.functions.get('judgeTableAt');
    expect(fn).toBeDefined();
    const names = fn!.parameters.flatMap((p) => (ts.isObjectBindingPattern(p.name) ? p.name.elements.map((e) => (e.propertyName ?? e.name).getText(mod.source)) : [p.name.getText(mod.source)]));
    expect(names).not.toContain('changed');
    expect(names).not.toContain('deleted');
  });

  describe('positive controls (synthetic sources)', () => {
    const findings = (text: string, target = 'judgeTable', policy: Policy = CONTRACT_POLICY) => strictFindings(analyse('x.mjs', text), target, policy);

    it('a reader injected through the input and called: red', () => {
      expect(findings('export function judgeTable(input) { const { readFile } = input; return readFile("x"); }')).not.toEqual([]);
    });

    it('git injected and called: red', () => {
      expect(findings('export function judgeTable({ git }) { return git(["ls-tree"]); }')).not.toEqual([]);
    });

    it('an alias of fs outside the function: red', () => {
      expect(findings("import fs from 'node:fs';\nconst { readFileSync: rd } = fs;\nexport function judgeTable() { return rd('x'); }")).not.toEqual([]);
    });

    it('fs named in the function: red', () => {
      expect(findings("import fs from 'node:fs';\nexport function judgeTable() { return fs.readFileSync('x'); }")).not.toEqual([]);
    });

    it('a helper beside it that reads: red (the helper is walked into)', () => {
      expect(findings("import fs from 'node:fs';\nfunction helper() { return fs.existsSync('x'); }\nexport function judgeTable() { return helper(); }")).not.toEqual([]);
    });

    it('an element access call: red', () => {
      expect(findings('export function judgeTable(input) { return input["readFile"]("x"); }')).not.toEqual([]);
    });

    it('readFile.call: red', () => {
      expect(findings('export function judgeTable({ readFile }) { return readFile.call(null, "x"); }')).not.toEqual([]);
    });

    it('a method of the injected input: red', () => {
      expect(findings('export function judgeTable(input) { return input.git(["x"]); }')).not.toEqual([]);
    });

    it('the procedure calling run itself: red', () => {
      expect(findings('export function judgeTableAt({ run }) { return run("git", ["ls-tree"]); }', 'judgeTableAt', READ_POLICY)).not.toEqual([]);
    });

    it('the procedure calling an import outside the allow-list: red', () => {
      expect(findings("import { readSidecar } from './table-contract.mjs';\nexport function judgeTableAt({ worktree }) { return readSidecar(worktree, 1); }", 'judgeTableAt', READ_POLICY)).not.toEqual([]);
    });

    it('negative: values in, local helpers, a reader of the layer, the judge — no finding', () => {
      const text = [
        "import { judgeTable } from './table-contract.mjs';",
        'const pick = (xs) => xs.filter(Boolean);',
        'function readMarkerAt(run, wt, rev) { return run("git", ["-C", wt, "ls-tree", rev]); }',
        'export function judgeTableAt({ run, worktree }) {',
        '  const marker = readMarkerAt(run, worktree, "HEAD");',
        '  const done = (v) => ({ verdict: v });',
        '  if (marker.state !== "read") return done(String("fail"));',
        '  return judgeTable({ changed: pick([]) }, { through: "contract" });',
        '}',
      ].join('\n');
      expect(findings(text, 'judgeTableAt', READ_POLICY)).toEqual([]);
    });
  });

  it('positive control on a copy of table-contract.mjs: judgeTable calling an injected readFile is red', () => {
    const file = `${ORCH}/table-contract.mjs`;
    const text = read(file).replace(/export function judgeTable\(([^)]*)\) \{/, (whole) => `${whole}\n  input.readFile('${'scripts/orchestrate/table-gate.json'}');`);
    expect(text).not.toBe(read(file));
    expect(strictFindings(analyse(file, text), 'judgeTable', CONTRACT_POLICY)).not.toEqual([]);
  });

  it('positive control on a copy of table-read.mjs: judgeTableAt calling git through run is red', () => {
    const file = `${ORCH}/table-read.mjs`;
    const text = read(file).replace(/export function judgeTableAt\(([^)]*)\) \{/, (whole) => `${whole}\n  run('git', ['status']);`);
    expect(text).not.toBe(read(file));
    expect(strictFindings(analyse(file, text), 'judgeTableAt', READ_POLICY)).not.toEqual([]);
  });

  it('positive control on a copy of pr-common.mjs: tableWaiver reading the sidecar with fs is red', () => {
    const file = `${ORCH}/pr-common.mjs`;
    const text = read(file).replace(/export function tableWaiver\(([^)]*)\) \{/, (whole) => `${whole}\n  fs.readFileSync('x');`);
    expect(text).not.toBe(read(file));
    expect(strictFindings(analyse(file, text), 'tableWaiver', PR_COMMON_POLICY)).not.toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// 2. the read layer's own text
// ---------------------------------------------------------------------------------------------

describe('2. table-read.mjs: absent is born at two places; a catch answers unreadable', () => {
  it('table-read.mjs', () => {
    const file = `${ORCH}/table-read.mjs`;
    expect(readLayerFindings(analyse(file, read(file)))).toEqual([]);
  });

  describe('positive controls (synthetic sources)', () => {
    const findings = (text: string) => readLayerFindings(analyse('table-read.mjs', text));
    const TWO_SITES = [
      'function readA(fs, f) { try { fs.lstatSync(f); } catch (e) { if (e.code === "ENOENT") return { state: "absent" }; return { state: "unreadable", why: String(e) }; } return { state: "read", value: 1 }; }',
      'function readB(run) { const out = run(); if (out.status !== 0) return { state: "unreadable", why: "x" }; if (out.stdout === \'\') return { state: "absent" }; return { state: "read", value: out.stdout }; }',
    ];

    it('negative: the two places, and catches that answer unreadable — no finding', () => {
      expect(findings(TWO_SITES.join('\n'))).toEqual([]);
    });

    for (const [what, answer] of [
      ['absent', '{ state: "absent" }'],
      ['null', 'null'],
      ['[]', '[]'],
      ["''", "''"],
      ['false', 'false'],
      ['{}', '{}'],
    ] as const) {
      it(`a catch that returns ${what}: red`, () => {
        expect(findings([...TWO_SITES, `function readC() { try { return { state: "read", value: 1 }; } catch { return ${answer}; } }`].join('\n'))).not.toEqual([]);
      });
    }

    it('a catch that swallows (falls through): red', () => {
      expect(findings([...TWO_SITES, 'function readC() { let v = null; try { v = 1; } catch { /* nothing */ } return { state: "read", value: v }; }'].join('\n'))).not.toEqual([]);
    });

    it('a third place that writes absent: red', () => {
      expect(findings([...TWO_SITES, 'function readC(x) { if (!x) return { state: "absent" }; return { state: "read", value: x }; }'].join('\n'))).not.toEqual([]);
    });
  });

  it('positive control on a copy of table-read.mjs: a catch made to answer absent is red', () => {
    const file = `${ORCH}/table-read.mjs`;
    const original = read(file);
    const mutated = original.replace(/catch(\s*\([^)]*\))?\s*\{/, (whole) => `${whole}\n    return { state: 'absent' };`);
    expect(mutated).not.toBe(original);
    expect(readLayerFindings(analyse(file, mutated))).not.toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// 3. who names the marker and the sidecar's path
// ---------------------------------------------------------------------------------------------

describe('3. TABLE_GATE_MARKER and sidecarPath are named for reading in table-read.mjs only', () => {
  it('every reference outside table-read.mjs is a writer, a definition or a message listed with its reason', () => {
    const offenders: string[] = [];
    for (const file of SCRIPTS) {
      if (file.endsWith('/table-read.mjs')) continue;
      const mod = analyse(file, read(file));
      for (const ref of referencesOf(mod, ['TABLE_GATE_MARKER', 'sidecarPath'])) {
        if (!MARKER_NAMERS[file]?.[ref.owner]) offenders.push(`${file}:${ref.line} ${ref.owner} names ${ref.name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('readSidecar (existsSync: a dangling link reads as none) is named by no file of scripts/, src/ or bin/ but its definition', () => {
    const files: string[] = [];
    const walk = (rel: string) => {
      for (const entry of fs.readdirSync(path.join(REPO_ROOT, rel), { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const next = `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(next);
        else if (/\.(?:[cm]?[jt]sx?)$/.test(entry.name)) files.push(next);
      }
    };
    for (const root of ['scripts', 'src', 'bin']) walk(root);
    const naming = files.filter((file) => /\breadSidecar\b/.test(read(file)));
    expect(naming).toEqual([`${ORCH}/table-contract.mjs`]);
    const mod = analyse(`${ORCH}/table-contract.mjs`, read(`${ORCH}/table-contract.mjs`));
    expect(referencesOf(mod, ['readSidecar'])).toEqual([]);
  });

  it('positive control: pr-common.mjs naming sidecarPath to read is red', () => {
    const file = `${ORCH}/pr-common.mjs`;
    const mod = analyse(file, `${read(file)}\nexport function sneak(wt) { return sidecarPath(wt, 1); }\n`);
    expect(referencesOf(mod, ['sidecarPath']).filter((ref) => !MARKER_NAMERS[file]?.[ref.owner])).not.toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// 4. the call sites
// ---------------------------------------------------------------------------------------------

/** Every call of `name` in `mod`, with its arguments. */
function callsOf(mod: ModuleInfo, name: string): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  const walk = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) calls.push(node);
    ts.forEachChild(node, walk);
  };
  walk(mod.source);
  return calls;
}

/** The property names of an object literal argument, spreads of a `const X = { … }` of the same file resolved. */
function propertiesOf(mod: ModuleInfo, arg: ts.Expression | undefined): string[] {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return [];
  const names: string[] = [];
  for (const property of arg.properties) {
    if (ts.isSpreadAssignment(property) && ts.isIdentifier(property.expression)) {
      const target = property.expression.text;
      const find = (node: ts.Node): ts.Expression | undefined => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === target) return node.initializer;
        return ts.forEachChild(node, find);
      };
      names.push(...propertiesOf(mod, find(mod.source)));
    } else if (property.name) {
      names.push(property.name.getText(mod.source));
    }
  }
  return names;
}

describe('4. the call sites: judgeTable through the contract, judgeTableAt without lists, R6 with its run', () => {
  // table-change: r4 §3.3 — the describe's name is r3's; missingRecords is now handed no run (the its below).
  it('every call of judgeTable in scripts/ (but judgeWithReaders\'s) passes { through: \'contract\' }', () => {
    const offenders: string[] = [];
    let seen = 0;
    for (const file of SCRIPTS) {
      const mod = analyse(file, read(file));
      for (const call of callsOf(mod, 'judgeTable')) {
        seen += 1;
        const options = call.arguments[1];
        const through =
          options && ts.isObjectLiteralExpression(options)
            ? options.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(mod.source) === 'through')
            : undefined;
        if (!through || !ts.isStringLiteralLike(through.initializer) || through.initializer.text !== 'contract') {
          offenders.push(`${file}:${lineOf(mod.source, call)} ${call.getText(mod.source).slice(0, 80)}`);
        }
      }
    }
    expect(seen).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  it('judgeWithReaders (the 2a path) is called by judgeTable only, once', () => {
    const file = `${ORCH}/table-contract.mjs`;
    const mod = analyse(file, read(file));
    const calls = callsOf(mod, 'judgeWithReaders');
    expect(calls).toHaveLength(1);
    let owner: ts.Node | undefined = calls[0];
    while (owner && !(ts.isFunctionDeclaration(owner) && owner.parent === mod.source)) owner = owner.parent;
    expect(owner && ts.isFunctionDeclaration(owner) ? owner.name?.text : null).toBe('judgeTable');
  });

  it('every call of judgeTableAt in scripts/ hands neither changed nor deleted', () => {
    const offenders: string[] = [];
    let seen = 0;
    for (const file of SCRIPTS) {
      const mod = analyse(file, read(file));
      for (const call of callsOf(mod, 'judgeTableAt')) {
        seen += 1;
        const names = propertiesOf(mod, call.arguments[0]);
        if (names.includes('changed') || names.includes('deleted')) offenders.push(`${file}:${lineOf(mod.source, call)}`);
      }
    }
    expect(seen).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  for (const file of [`${ORCH}/publish-pr.mjs`, `${ORCH}/merge-pr.mjs`]) {
    it(`${file}: no missingRecords call hands a run (r4 §3.3: R2・R6 compare the fingerprint at the operations, assertTableInput)`, () => {
      const mod = analyse(file, read(file));
      const calls = callsOf(mod, 'missingRecords');
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(propertiesOf(mod, call.arguments[4])).not.toContain('run');
      expect(callsOf(mod, 'assertTableInput').length).toBeGreaterThan(0);
    });
  }

  it('positive control: a copy of publish-pr.mjs whose missingRecords call hands its run again is seen', () => {
    const file = `${ORCH}/publish-pr.mjs`;
    const text = read(file).replace(/warn: log, precheck:/, 'warn: log, run, precheck:');
    expect(text).not.toBe(read(file));
    const mod = analyse(file, text);
    expect(callsOf(mod, 'missingRecords').some((call) => propertiesOf(mod, call.arguments[4]).includes('run'))).toBe(true);
  });

  it(`${ORCH}/merge-train.mjs: missingRecords is handed table: false (the train judges no table; PM 12-02 (2))`, () => {
    const file = `${ORCH}/merge-train.mjs`;
    const mod = analyse(file, read(file));
    const calls = callsOf(mod, 'missingRecords');
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const arg = call.arguments[4];
      expect(arg && ts.isObjectLiteralExpression(arg) ? arg.getText(mod.source) : '').toMatch(/\btable: false\b/);
    }
  });
});
