/**
 * Issue #4874 — a time budget for tests that read the whole repository.
 *
 * ## What was wrong
 *
 * Without `CI=true` a test gets 5 seconds (`vitest.config.ts:24-28`, #3340) and
 * the files run in parallel. A test that reads every file of `src/` or `scripts/`
 * in one `it()` takes 1-2.5s on a quiet machine and was measured at about 6x that
 * while another suite ran, so it timed out with nothing wrong in the diff
 * (RCA: workspace/orchestration/runs/2026-12-19/s20/rca-guard-timeout.md).
 *
 * ## The shape of the fix
 *
 * `tests/setup.ts` asks {@link repoReadBudgetMs} once per test file. Two marks
 * give a file the budget, and one judgement is shared by setup and by the guard
 * (`tests/unit/guards/repo-walk-via-helper-4874.test.ts`):
 *
 *   (A) {@link reachedRepoReader} — it imports one of {@link SHARED_REPO_READERS},
 *       directly or through other modules under `tests/`. Compared by resolved
 *       path, never by name. Type-only imports and imports written in a comment
 *       count too: like #1950's markers this errs towards membership, because the
 *       budget only matters to a test that is already slow.
 *   (B) {@link findOwnWalks} — it walks `src/` or `scripts/` recursively itself.
 *       The guard turns that red unless the file is on its allowlist; the
 *       allowlist lifts the red only, the budget still applies.
 *
 * ## What (B) sees, and what it does not
 *
 * Read off the syntax tree: a directory listing with `recursive`; a listing inside
 * a function that reaches itself (whatever its name) or inside a worklist loop;
 * `glob` / `import.meta.glob` with `**`; `git ls-files` / `ls-tree` / `grep`,
 * `find` and `grep -r` started as a subprocess. The root is followed through the
 * file's own constants, parameters and call sites. A root that cannot be decided
 * is reported as {@link UNDECIDED}, not dropped.
 *
 * Four accepted limits, seen by neither mark nor by the guard:
 *
 *   1. a listing reached through a name assembled at run time;
 *   2. a walk done by a shell script the test starts;
 *   3. nested non-recursive listings to a fixed depth;
 *   4. a walk inside a module outside `tests/` (`src/`, `scripts/`) that the test
 *      imports. Modules under `tests/` are followed by (A) and judged by the guard;
 *      product modules are not, and do not belong in {@link SHARED_REPO_READERS}.
 *
 * This module is loaded by every test file, so it must stay cheap: `typescript` is
 * required only once the text says a walk is possible.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as TS from 'typescript';

/**
 * The budget, equal to what `CI=true` gives every test (`vitest.config.ts:29`), so
 * a whole-repository test is judged alike in both modes. The value was approved on
 * Issue #4874 (2026-12-23); it narrows #3340's "5 seconds outside CI" for this
 * family only.
 */
export const REPO_READ_TEST_TIMEOUT_MS = 20_000;

/** The modules under `tests/` that read the whole of `src/` or `scripts/` for their importers. */
export const SHARED_REPO_READERS: readonly string[] = [
  'tests/helpers/tolerant-walk.ts',
  'tests/unit/components/send-choke-point-scan-4622.ts',
  'tests/unit/guards/pane-key-writers-scan.ts',
  'tests/unit/guards/route-tmux-reach.ts',
  'tests/unit/lib/brief/brief-call-chain.ts',
  'tests/unit/lib/promote/promote-write-chain-4225.helpers.ts',
  'tests/unit/lib/send-outcome/route-post-site-judge.ts',
  'tests/unit/lib/send-outcome/send-post-sites-k1.ts',
  'tests/unit/pwa/api-route-corpus.ts',
  // Reads every tracked file of scripts/ and .claude/skills/ out of the git index.
  'tests/unit/verification/lock-bash-fault-enum-4559.ts',
];

/** Where the judgement reads from. Tests hand in their own tree. */
export interface RepoView {
  /** Absolute path of the repository root. */
  readonly root: string;
  /** Source of an absolute path, or `undefined` when there is no such file. */
  readonly read: (file: string) => string | undefined;
}

function readFromDisk(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** The checkout this module lives in. */
export const THIS_REPO: RepoView = {
  root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'),
  read: readFromDisk,
};

// ---------------------------------------------------------------------------
// (A) importing a shared reader
// ---------------------------------------------------------------------------

const SPECIFIER = /\b(?:from|import|require|importActual)\s*(?:<[^>]*>)?\s*\(?\s*(['"])([^'"\n]+)\1/g;

function resolveTestsModule(from: string, specifier: string, view: RepoView): string | undefined {
  let base: string;
  if (specifier.startsWith('@tests/')) base = path.join(view.root, 'tests', specifier.slice(7));
  else if (specifier.startsWith('.')) base = path.resolve(path.dirname(from), specifier);
  else return undefined;
  if (!base.startsWith(path.join(view.root, 'tests') + path.sep)) return undefined;
  const stem = base.replace(/\.[cm]?jsx?$/, '');
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${stem}.ts`, `${stem}.tsx`, path.join(base, 'index.ts')];
  return candidates.find((file) => /\.[cm]?[jt]sx?$/.test(file) && view.read(file) !== undefined);
}

/** The first shared reader `file` reaches through modules under `tests/`, repo-relative. */
export function reachedRepoReader(file: string, source: string, view: RepoView = THIS_REPO): string | undefined {
  const seen = new Set([file]);
  const queue: { file: string; source: string }[] = [{ file, source }];
  for (let next = queue.shift(); next; next = queue.shift()) {
    for (const match of next.source.matchAll(SPECIFIER)) {
      const target = resolveTestsModule(next.file, match[2], view);
      if (target === undefined || seen.has(target)) continue;
      seen.add(target);
      const rel = path.relative(view.root, target).split(path.sep).join('/');
      if (SHARED_REPO_READERS.includes(rel)) return rel;
      queue.push({ file: target, source: view.read(target) ?? '' });
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// (B) walking src/ or scripts/ by hand
// ---------------------------------------------------------------------------

/** The root of a walk whose place in the repository the syntax does not decide. */
export const UNDECIDED = '<undecided>';

export interface OwnWalk {
  readonly line: number;
  /** `recursive-option`, `self-call`, `worklist`, `glob` or `subprocess`. */
  readonly kind: string;
  /** Repo-relative roots (`.` is the repository itself) or {@link UNDECIDED}, sorted. */
  readonly roots: readonly string[];
}

/** `global` is in a quarter of the test files and lists nothing. */
const LISTING_TEXT = /readdir|opendir|glob(?!al)/i;
const SUBPROCESS_TEXT = /\bexec|\bspawn/;
const SUBPROCESS_LISTING_TEXT = /ls-files|ls-tree|\bgrep\b|\brg\b|\bfind\b/;

function mayWalk(source: string): boolean {
  return LISTING_TEXT.test(source) || (SUBPROCESS_TEXT.test(source) && SUBPROCESS_LISTING_TEXT.test(source));
}

/** A path segment the syntax does not decide. */
const HOLE = '\u0000';
/** Any directory outside the repository (a temp dir). */
const OUTSIDE = '/\u0001outside';
const MAX_VALUES = 200;
const MAX_DEPTH = 40;
/** How many modules a constant is followed through. */
const MAX_MODULES = 3;

const LISTERS = new Set(['readdirSync', 'readdir', 'opendirSync', 'opendir']);
const GLOBBERS = new Set(['glob', 'globSync', 'fg', 'fastGlob', 'globby', 'globbySync']);
const STARTERS = new Set(['execFileSync', 'execFile', 'spawnSync', 'spawn', 'execSync', 'exec']);
const SAME_ELEMENTS = new Set(['filter', 'sort', 'slice', 'reverse', 'toSorted', 'concat', 'values', 'flat']);
const ELEMENT_CALLBACKS = new Set(['map', 'flatMap', 'forEach', 'filter', 'some', 'every', 'find', 'each']);

type Fn = TS.FunctionLikeDeclaration;
type Env = ReadonlyMap<TS.Node, TS.Expression>;
const NO_ENV: Env = new Map();

let loadedTypeScript: typeof TS | undefined;
function typescript(): typeof TS {
  loadedTypeScript ??= createRequire(import.meta.url)('typescript') as typeof TS;
  return loadedTypeScript;
}

/** One file's constants, functions and call sites, enough to follow a path to its root. */
class FileReading {
  private readonly ts = typescript();
  readonly sf: TS.SourceFile;
  private readonly calls: TS.CallExpression[] = [];
  private readonly declarations = new Map<string, TS.Node[]>();
  private readonly references = new Map<string, TS.Identifier[]>();
  private readonly active = new Set<TS.Node>();

  private readonly root: string;

  constructor(private readonly file: string, source: string, private readonly view: RepoView, private readonly depth = 0) {
    this.root = view.root;
    const { ts } = this;
    const kind = /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    this.sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
    const visit = (node: TS.Node): void => {
      if (ts.isCallExpression(node)) this.calls.push(node);
      if (ts.isIdentifier(node)) {
        const parent = node.parent as TS.NamedDeclaration;
        const declares =
          (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent) ||
            ts.isBindingElement(parent) || ts.isImportSpecifier(parent) || ts.isImportClause(parent) ||
            ts.isNamespaceImport(parent)) && parent.name === node;
        const into: Map<string, TS.Node[]> = declares ? this.declarations : this.references;
        into.set(node.text, [...(into.get(node.text) ?? []), declares ? parent : node]);
      }
      ts.forEachChild(node, visit);
    };
    visit(this.sf);
  }

  // --- names -------------------------------------------------------------

  private scopeOf(declaration: TS.Node): TS.Node {
    const { ts } = this;
    let node = declaration.parent;
    while (
      node && !ts.isSourceFile(node) && !ts.isBlock(node) && !ts.isFunctionLike(node) && !ts.isModuleBlock(node) &&
      !ts.isForOfStatement(node) && !ts.isForStatement(node) && !ts.isForInStatement(node) && !ts.isCatchClause(node)
    ) node = node.parent;
    return node ?? this.sf;
  }

  /** The declaration an identifier names: the innermost scope that holds both. */
  private lookup(id: TS.Identifier): TS.Node | undefined {
    const candidates = this.declarations.get(id.text) ?? [];
    for (let at: TS.Node | undefined = id; at; at = at.parent) {
      const found = candidates.find((declaration) => this.scopeOf(declaration) === at);
      if (found) return found;
    }
    return undefined;
  }

  private isFn(node: TS.Node | undefined): node is Fn {
    return node !== undefined && this.ts.isFunctionLike(node) && (node as Fn).body !== undefined;
  }

  /** The function a name (or an inline function) stands for. */
  private functionOf(expression: TS.Expression): Fn | undefined {
    const { ts } = this;
    const bare = this.unwrap(expression);
    if (this.isFn(bare)) return bare;
    if (!ts.isIdentifier(bare)) return undefined;
    const declaration = this.lookup(bare);
    if (this.isFn(declaration)) return declaration;
    if (declaration && ts.isVariableDeclaration(declaration)) {
      if (declaration.initializer) {
        const value = this.unwrap(declaration.initializer);
        return this.isFn(value) ? value : undefined;
      }
    }
    return undefined;
  }

  private unwrap(expression: TS.Expression): TS.Expression {
    const { ts } = this;
    let at = expression;
    while (
      ts.isParenthesizedExpression(at) || ts.isAsExpression(at) || ts.isNonNullExpression(at) ||
      ts.isSatisfiesExpression(at) || ts.isAwaitExpression(at)
    ) at = at.expression;
    return at;
  }

  /** The called name with an import alias undone: `ls` of `readdirSync as ls` is `readdirSync`. */
  private calleeName(call: TS.CallExpression): string | undefined {
    const { ts } = this;
    const callee = this.unwrap(call.expression);
    if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
    if (!ts.isIdentifier(callee)) return undefined;
    const declaration = this.lookup(callee);
    if (declaration && (ts.isImportSpecifier(declaration) || ts.isBindingElement(declaration))) {
      const original = declaration.propertyName;
      return original && ts.isIdentifier(original) ? original.text : callee.text;
    }
    // A local function of the same name is not the library's.
    return this.functionOf(callee) ? undefined : callee.text;
  }

  private receiver(call: TS.CallExpression): TS.Expression | undefined {
    const callee = this.unwrap(call.expression);
    return this.ts.isPropertyAccessExpression(callee) ? callee.expression : undefined;
  }

  private enclosingFunctions(node: TS.Node): Fn[] {
    const out: Fn[] = [];
    for (let at = node.parent; at; at = at.parent) if (this.isFn(at)) out.push(at);
    return out;
  }

  // --- which functions reach themselves ------------------------------------

  private readonly outgoing = new Map<Fn, Set<Fn>>();

  /** Functions named inside `fn`: called, or handed on as a value (`flatMap(walk)`). */
  private namedIn(fn: Fn): Set<Fn> {
    const known = this.outgoing.get(fn);
    if (known) return known;
    const found = new Set<Fn>();
    this.outgoing.set(fn, found);
    const visit = (node: TS.Node): void => {
      if (this.ts.isIdentifier(node) && this.references.get(node.text)?.includes(node)) {
        const target = this.functionOf(node);
        if (target) found.add(target);
      }
      this.ts.forEachChild(node, visit);
    };
    if (fn.body) visit(fn.body);
    return found;
  }

  private reaches(from: Fn, to: Fn): boolean {
    const seen = new Set<Fn>();
    const queue = [...this.namedIn(from)];
    for (let next = queue.pop(); next; next = queue.pop()) {
      if (next === to) return true;
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...this.namedIn(next));
    }
    return false;
  }

  private inCycle(fn: Fn, site: TS.Node): boolean {
    return this.enclosingFunctions(site).some((around) => around === fn || (this.reaches(fn, around) && this.reaches(around, fn)));
  }

  /** Whether the listing repeats: around it, or around a call of the function it is in. */
  private repeats(node: TS.Node, seen = new Set<TS.Node>()): 'self-call' | 'worklist' | undefined {
    if (seen.has(node)) return undefined;
    seen.add(node);
    if (this.inWorklist(node)) return 'worklist';
    const around = this.enclosingFunctions(node);
    if (around.some((fn) => this.reaches(fn, fn))) return 'self-call';
    for (const fn of around) {
      for (const site of this.sitesOf(fn)) {
        const kind = this.repeats(site, seen);
        if (kind) return kind;
      }
    }
    return undefined;
  }

  /** Inside a loop that both feeds and drains one list: `while (todo.length) { … todo.pop() … todo.push(x) }`. */
  private inWorklist(node: TS.Node): boolean {
    const { ts } = this;
    for (let at = node.parent; at && !this.isFn(at); at = at.parent) {
      if (!ts.isIterationStatement(at, false)) continue;
      const loop = at.getText(this.sf);
      for (const [, name] of loop.matchAll(/\b(\w+)\.(?:push|unshift)\(/g)) {
        if (new RegExp(`\\b${name}\\.(?:pop|shift)\\(|\\b${name}\\.length|\\bof ${name}\\b|\\b${name}\\[`).test(loop)) return true;
      }
    }
    return false;
  }

  /** Every place that names `fn` outside its declaration. */
  private sitesOf(fn: Fn): TS.Identifier[] {
    const { ts } = this;
    let holder: TS.Node = fn;
    while (holder.parent && ts.isExpression(holder) && ts.isExpression(holder.parent)) holder = holder.parent;
    const named = ts.isFunctionDeclaration(fn) ? fn.name : ts.isVariableDeclaration(holder.parent) ? holder.parent.name : undefined;
    if (!named || !ts.isIdentifier(named)) return [];
    return (this.references.get(named.text) ?? []).filter((id) => this.functionOf(id) === fn);
  }

  // --- values ----------------------------------------------------------------

  private guarded(node: TS.Node, compute: () => string[]): string[] {
    // A value defined through itself adds nothing: the other sources decide it.
    if (this.active.has(node)) return [];
    if (this.active.size > MAX_DEPTH) return [HOLE];
    this.active.add(node);
    try {
      return [...new Set(compute())].slice(0, MAX_VALUES);
    } finally {
      this.active.delete(node);
    }
  }

  /** The strings an expression can be; {@link HOLE} stands for what is not decided. */
  strings(expression: TS.Expression | undefined, env: Env = NO_ENV): string[] {
    if (!expression) return [HOLE];
    const { ts } = this;
    const node = this.unwrap(expression);
    if (ts.isStringLiteralLike(node)) return [node.text];
    return this.guarded(node, () => {
      if (ts.isTemplateExpression(node)) {
        return node.templateSpans.reduce<string[]>(
          (heads, span) => this.pairs(heads, this.strings(span.expression, env)).map(([a, b]) => a + b + span.literal.text),
          [node.head.text]
        );
      }
      if (ts.isBinaryExpression(node)) {
        const left = this.strings(node.left, env);
        const right = this.strings(node.right, env);
        if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) return this.pairs(left, right).map(([a, b]) => a + b);
        return [...left, ...right];
      }
      if (ts.isConditionalExpression(node)) return [...this.strings(node.whenTrue, env), ...this.strings(node.whenFalse, env)];
      if (ts.isIdentifier(node)) return this.named(node, env, false);
      if (ts.isPropertyAccessExpression(node)) return this.property(node, env);
      if (ts.isElementAccessExpression(node)) return this.elements(node.expression, env);
      if (ts.isCallExpression(node)) return this.callValue(node, env);
      return [HOLE];
    });
  }

  private pairs(left: string[], right: string[]): [string, string][] {
    return left.flatMap((a) => right.map((b): [string, string] => [a, b])).slice(0, MAX_VALUES);
  }

  private property(node: TS.PropertyAccessExpression, env: Env): string[] {
    const { ts } = this;
    const text = node.getText(this.sf);
    if (text === 'import.meta.url') return [this.file];
    if (text === 'import.meta.dirname') return [path.dirname(this.file)];
    if (text === 'import.meta.filename') return [this.file];
    const holder = this.unwrap(node.expression);
    if (ts.isIdentifier(holder)) {
      const declaration = this.lookup(holder);
      const value = declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
        ? this.unwrap(declaration.initializer)
        : undefined;
      if (value && ts.isObjectLiteralExpression(value)) return this.strings(this.member(value, node.name.text), env);
      const entries = this.entries(holder);
      if (entries.length > 0) return entries.flatMap((entry) => this.strings(this.member(entry, node.name.text), env));
    }
    // `new URL('../..', import.meta.url).pathname`
    return node.name.text === 'pathname' ? this.url(holder, env) : [HOLE];
  }

  private url(expression: TS.Expression, env: Env): string[] {
    const { ts } = this;
    const node = this.unwrap(expression);
    if (!ts.isNewExpression(node) || node.expression.getText(this.sf) !== 'URL') return this.strings(node, env);
    const [spec, base] = node.arguments ?? [];
    return this.pairs(this.strings(base, env), this.strings(spec, env)).map(([from, to]) => path.resolve(path.dirname(from), to));
  }

  private member(object: TS.ObjectLiteralExpression, name: string): TS.Expression | undefined {
    const { ts } = this;
    for (const property of object.properties) {
      if (!property.name || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) || property.name.text !== name) continue;
      if (ts.isPropertyAssignment(property)) return property.initializer;
      if (ts.isShorthandPropertyAssignment(property)) return property.name;
    }
    return undefined;
  }

  /** What a name holds — as itself, or (`asList`) the elements of the list it holds. */
  private named(id: TS.Identifier, env: Env, asList: boolean): string[] {
    const { ts } = this;
    const read = (value: TS.Expression | undefined, within: Env): string[] =>
      asList ? this.elements(value, within) : this.strings(value, within);
    if (id.text === '__dirname') return [path.dirname(this.file)];
    if (id.text === '__filename') return [this.file];
    const declaration = this.lookup(id);
    if (!declaration) return [HOLE];
    const bound = env.get(declaration);
    if (bound) return read(bound, NO_ENV);
    if (ts.isParameter(declaration)) return this.parameter(declaration, asList);
    if (ts.isImportSpecifier(declaration)) return this.imported(declaration, asList);
    if (!ts.isVariableDeclaration(declaration)) return [HOLE];
    const loop = declaration.parent.parent;
    if (ts.isForOfStatement(loop) && loop.initializer === declaration.parent) return asList ? [HOLE] : this.elements(loop.expression, env);
    const values = declaration.initializer ? read(declaration.initializer, env) : [];
    for (const reference of this.references.get(id.text) ?? []) {
      if (this.lookup(reference) !== declaration) continue;
      const parent = reference.parent;
      if (ts.isBinaryExpression(parent) && parent.left === reference && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        values.push(...read(parent.right, env));
      }
      if (asList && ts.isPropertyAccessExpression(parent) && /^(?:push|unshift)$/.test(parent.name.text) && ts.isCallExpression(parent.parent)) {
        for (const argument of parent.parent.arguments) {
          values.push(...(ts.isSpreadElement(argument) ? this.elements(argument.expression, env) : this.strings(argument, env)));
        }
      }
    }
    return declaration.initializer || values.length > 0 ? values : [HOLE];
  }

  /** A constant of another module under `tests/` (`REPO_ROOT` of a shared helper). */
  private imported(specifier: TS.ImportSpecifier, asList: boolean): string[] {
    const { ts } = this;
    const from = specifier.parent.parent.parent as TS.ImportDeclaration;
    const module = ts.isStringLiteral(from.moduleSpecifier)
      ? resolveTestsModule(this.file, from.moduleSpecifier.text, this.view)
      : undefined;
    if (module === undefined || this.depth >= MAX_MODULES) return [HOLE];
    const reading = new FileReading(module, this.view.read(module) ?? '', this.view, this.depth + 1);
    return reading.exported((specifier.propertyName ?? specifier.name).text, asList);
  }

  private exported(name: string, asList: boolean): string[] {
    const { ts } = this;
    const declaration = (this.declarations.get(name) ?? []).find((node) => this.scopeOf(node) === this.sf);
    if (declaration && ts.isImportSpecifier(declaration)) return this.imported(declaration, asList);
    if (!declaration || !ts.isVariableDeclaration(declaration)) return [HOLE];
    return asList ? this.elements(declaration.initializer) : this.strings(declaration.initializer);
  }

  /** The object literals of the list a loop variable or a callback parameter runs over. */
  private entries(holder: TS.Identifier): TS.ObjectLiteralExpression[] {
    const { ts } = this;
    const declaration = this.lookup(holder);
    if (!declaration) return [];
    let list: TS.Expression | undefined;
    const loop = declaration.parent?.parent;
    if (ts.isVariableDeclaration(declaration) && loop && ts.isForOfStatement(loop)) list = loop.expression;
    else if (ts.isParameter(declaration) && ts.isCallExpression(declaration.parent.parent)) list = this.receiver(declaration.parent.parent);
    let node = list && this.unwrap(list);
    if (node && ts.isIdentifier(node)) {
      const source = this.lookup(node);
      node = source && ts.isVariableDeclaration(source) && source.initializer ? this.unwrap(source.initializer) : undefined;
    }
    if (!node || !ts.isArrayLiteralExpression(node)) return [];
    const objects = node.elements.map((element) => this.unwrap(element)).filter(ts.isObjectLiteralExpression);
    return objects.length === node.elements.length ? objects : [];
  }

  /** A parameter is what its callers hand in, plus its default. */
  private parameter(parameter: TS.ParameterDeclaration, asList: boolean): string[] {
    const { ts } = this;
    const fn = parameter.parent as Fn;
    const index = fn.parameters.indexOf(parameter);
    const read = (value: TS.Expression): string[] => (asList ? this.elements(value) : this.strings(value));
    return this.guarded(parameter, () => {
      const values = parameter.initializer ? read(parameter.initializer) : [];
      let sites = 0;
      const fromCallback = (call: TS.CallExpression): void => {
        const list = this.receiver(call);
        if (index !== 0 || asList || !list || !ELEMENT_CALLBACKS.has(this.calleeName(call) ?? '')) values.push(HOLE);
        else values.push(...this.elements(list));
      };
      const parent = fn.parent;
      if (ts.isCallExpression(parent) && (parent.arguments as readonly TS.Node[]).includes(fn)) {
        sites += 1;
        fromCallback(parent);
      }
      for (const site of this.sitesOf(fn)) {
        // The calls that make it recursive only go deeper below the same root.
        if (this.inCycle(fn, site)) continue;
        const user = site.parent;
        sites += 1;
        if (ts.isCallExpression(user) && user.expression === site) {
          if (parameter.dotDotDotToken) {
            values.push(...(asList ? user.arguments.slice(index).flatMap((argument) => this.strings(argument)) : [HOLE]));
          } else if (user.arguments[index]) values.push(...read(user.arguments[index]));
          else if (!parameter.initializer) values.push(HOLE);
        } else if (ts.isCallExpression(user)) fromCallback(user);
        else values.push(HOLE);
      }
      return sites === 0 && !parameter.initializer ? [HOLE] : values;
    });
  }

  private returned(fn: Fn): TS.Expression[] {
    const { ts } = this;
    if (!fn.body) return [];
    if (!ts.isBlock(fn.body)) return [fn.body as TS.Expression];
    const out: TS.Expression[] = [];
    const visit = (node: TS.Node): void => {
      if (this.isFn(node)) return;
      if (ts.isReturnStatement(node) && node.expression) out.push(node.expression);
      ts.forEachChild(node, visit);
    };
    visit(fn.body);
    return out;
  }

  private callEnv(call: TS.CallExpression, fn: Fn): Env {
    return new Map(fn.parameters.flatMap((parameter, index) =>
      call.arguments[index] && !parameter.dotDotDotToken ? [[parameter, call.arguments[index]] as const] : []));
  }

  private callValue(call: TS.CallExpression, env: Env): string[] {
    const local = this.functionOf(call.expression);
    if (local) {
      const inner = env.size === 0 ? this.callEnv(call, local) : NO_ENV;
      const values = this.returned(local).flatMap((value) => this.strings(value, inner));
      return values.length > 0 ? values : [HOLE];
    }
    const name = this.calleeName(call) ?? '';
    const first = call.arguments[0];
    const list = this.receiver(call);
    if (/^(?:tmpdir|homedir|mkdtempSync|mkdtemp)$/.test(name)) return [OUTSIDE];
    if (name === 'cwd') return [this.root];
    if (name === 'fileURLToPath') return this.url(first, env);
    if (name === 'dirname') return this.strings(first, env).map((value) => path.dirname(value));
    if (/^(?:realpathSync|realpath|normalize|String)$/.test(name)) return this.strings(first, env);
    if (name === 'join' || name === 'resolve') {
      if (name === 'join' && call.arguments.length < 2 && list && !/^path$|posix$/.test(list.getText(this.sf))) return [HOLE];
      const parts = call.arguments.reduce<string[]>((heads, argument) => {
        const tails = this.ts.isSpreadElement(argument) ? [HOLE] : this.strings(argument, env);
        return this.pairs(heads, tails).map(([a, b]) => (a === '' ? b : name === 'resolve' && b.startsWith('/') ? b : `${a}/${b}`));
      }, ['']);
      return parts.map((value) => (value.startsWith(HOLE) ? HOLE : path.normalize(name === 'resolve' ? path.resolve(this.root, value) : value)));
    }
    if ((name === 'pop' || name === 'shift' || name === 'at') && list) return this.elements(list, env);
    if ((name === 'trim' || name === 'toString') && list) {
      return /show-toplevel/.test(list.getText(this.sf)) ? [this.root] : this.strings(list, env);
    }
    return [HOLE];
  }

  /** The strings a list can hold. */
  elements(expression: TS.Expression | undefined, env: Env = NO_ENV): string[] {
    if (!expression) return [HOLE];
    const { ts } = this;
    const node = this.unwrap(expression);
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.flatMap((element) =>
        ts.isSpreadElement(element) ? this.elements(element.expression, env) : this.strings(element, env));
    }
    if (ts.isIdentifier(node)) return this.named(node, env, true);
    if (ts.isNewExpression(node) && node.expression.getText(this.sf) === 'Set') return this.elements(node.arguments?.[0], env);
    if (ts.isCallExpression(node)) {
      const list = this.receiver(node);
      const name = this.calleeName(node) ?? '';
      if (list && SAME_ELEMENTS.has(name)) return this.elements(list, env);
      if (list && (name === 'map' || name === 'flatMap') && node.arguments[0]) {
        const fn = this.functionOf(node.arguments[0]);
        if (fn) return this.guarded(node, () => this.returned(fn).flatMap((value) => (name === 'map' ? this.strings(value) : this.elements(value))));
      }
    }
    return [HOLE];
  }

  // --- the walks ---------------------------------------------------------------

  private place(value: string): string | undefined {
    if (value.startsWith(HOLE)) return UNDECIDED;
    const rel = path.relative(this.root, path.resolve(this.root, value)).split(path.sep).join('/');
    if (rel === '') return '.';
    const [top] = rel.split('/');
    if (top === '..') return undefined;
    if (top === 'src' || top === 'scripts') return rel.split(HOLE).join('*');
    return top.includes(HOLE) ? UNDECIDED : undefined;
  }

  private isRecursive(options: TS.Expression | undefined): boolean {
    const { ts } = this;
    if (!options) return false;
    const node = this.unwrap(options);
    if (ts.isStringLiteralLike(node)) return false;
    if (ts.isObjectLiteralExpression(node)) {
      const value = this.member(node, 'recursive');
      return value !== undefined && this.unwrap(value).kind !== ts.SyntaxKind.FalseKeyword;
    }
    if (ts.isIdentifier(node)) {
      const declaration = this.lookup(node);
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) return this.isRecursive(declaration.initializer);
      return node.text !== 'undefined';
    }
    return false;
  }

  /** The directory a pattern starts from, or `undefined` when it names one level or one file. */
  private patternRoot(pattern: string, everyLevel: boolean): string | undefined {
    if (pattern.includes(HOLE) && !/[*{?[]/.test(pattern)) return pattern;
    const parts = pattern.split('/');
    const wild = parts.findIndex((part) => /[*{?[]/.test(part));
    if (wild === -1) return everyLevel && path.extname(pattern) === '' ? pattern : undefined;
    if (!everyLevel && !pattern.includes('**')) return undefined;
    return parts.slice(0, wild).join('/') || '.';
  }

  private below(bases: string[], roots: (string | undefined)[]): string[] {
    const named = roots.filter((value): value is string => value !== undefined);
    return this.pairs(bases, named).map(([base, value]) =>
      value.startsWith('/') || value.startsWith(HOLE) ? value : base.startsWith(HOLE) ? HOLE : path.join(base, value));
  }

  private option(options: TS.Expression | undefined, name: string): TS.Expression | undefined {
    const { ts } = this;
    let node = options && this.unwrap(options);
    if (node && ts.isIdentifier(node)) {
      const declaration = this.lookup(node);
      node = declaration && ts.isVariableDeclaration(declaration) && declaration.initializer ? this.unwrap(declaration.initializer) : undefined;
    }
    return node && ts.isObjectLiteralExpression(node) ? this.member(node, name) : undefined;
  }

  private cwd(options: TS.Expression | undefined, env: Env): string[] {
    const value = this.option(options, 'cwd');
    return value ? this.strings(value, env) : [this.root];
  }

  /** The directories a command line lists recursively. */
  private listedBy(argv: readonly string[]): string[] {
    const [command, ...rest] = argv;
    const program = path.basename(command);
    const plain = (words: readonly string[]): string[] => words.filter((word) => !word.startsWith('-'));
    if (program === 'find') {
      if (rest.some((word, at) => word === '-maxdepth' && rest[at + 1] === '1')) return [];
      const end = rest.findIndex((word) => /^[-(!]/.test(word));
      const roots = end === -1 ? rest : rest.slice(0, end);
      return roots.length > 0 ? roots : ['.'];
    }
    let words: string[] | undefined;
    if (program === 'git') {
      const at = rest.findIndex((word) => /^(?:ls-files|ls-tree|grep)$/.test(word));
      if (at === -1) return [];
      if (rest[at] === 'ls-tree' && !rest.some((word) => /^-\w*r/.test(word))) return [];
      const base = rest[0] === '-C' ? rest[1] : '.';
      const args = rest.slice(at + 1);
      const dashes = args.indexOf('--');
      const skip = rest[at] === 'ls-files' || args.includes('-e') ? 0 : 1;
      const specs = (dashes === -1 ? plain(args).slice(skip) : args.slice(dashes + 1))
        .filter((spec) => !/^:(?:[!^]|\([^)]*exclude)/.test(spec))
        .map((spec) => spec.replace(/^:(?:\([^)]*\)|\/)/, ''));
      words = specs.length > 0 ? specs : ['.'];
      return this.below([base], words.map((spec) => this.patternRoot(spec, true)));
    }
    if (program === 'rg' || (program === 'grep' && rest.some((word) => /^-\w*[rR]|^--recursive$/.test(word)))) {
      // `rg --files` takes no pattern: every word is a directory.
      words = plain(rest).slice(rest.includes('--files') ? 0 : 1);
      return words.length > 0 ? words : ['.'];
    }
    return [];
  }

  private subprocessRoots(call: TS.CallExpression, name: string, env: Env): string[] {
    const { ts } = this;
    const lines: string[][] = [];
    const [command, second, third] = call.arguments;
    const shell = name === 'execSync' || name === 'exec';
    const commands = this.strings(command, env);
    if (shell) {
      for (const text of commands) {
        for (const piece of text.split(/&&|\|\|?|;|\n/)) lines.push(piece.trim().split(/\s+/).map((word) => word.replace(/^['"]|['"]$/g, '')));
      }
    } else if (second) {
      const args = this.argv(second, env);
      for (const program of commands) lines.push([program, ...args]);
      if (args[0] === '-c' && args[1]) for (const piece of args[1].split(/&&|\|\|?|;|\n/)) lines.push(piece.trim().split(/\s+/));
    }
    const options = shell || (second && !ts.isArrayLiteralExpression(this.unwrap(second)) && !third && ts.isObjectLiteralExpression(this.unwrap(second)))
      ? second : third;
    const listed = lines.flatMap((line) => (line[0] ? this.listedBy(line) : []));
    return listed.length === 0 ? [] : this.below(this.cwd(options, env), listed);
  }

  /** A command's arguments in order; a list handed in by the caller is spread from the call site. */
  private argv(expression: TS.Expression, env: Env): string[] {
    const { ts } = this;
    const node = this.unwrap(expression);
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.flatMap((element) =>
        ts.isSpreadElement(element) ? this.argv(element.expression, env) : [this.strings(element, env)[0] ?? HOLE]);
    }
    if (ts.isIdentifier(node)) {
      const declaration = this.lookup(node);
      const bound = declaration && env.get(declaration);
      if (bound) return this.argv(bound, NO_ENV);
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) return this.argv(declaration.initializer, env);
    }
    return [HOLE];
  }

  /** One environment per caller of the wrapper around a subprocess call, or a single empty one. */
  private callerEnvs(call: TS.CallExpression): Env[] {
    const { ts } = this;
    const fn = this.enclosingFunctions(call).find((around) => this.sitesOf(around).length > 0 && around.parameters.length > 0);
    if (!fn) return [NO_ENV];
    return this.sitesOf(fn).flatMap((site) => {
      const user = site.parent;
      if (!ts.isCallExpression(user) || user.expression !== site) return [];
      const env = new Map(this.callEnv(user, fn));
      const rest = fn.parameters.at(-1);
      if (rest?.dotDotDotToken) {
        env.set(rest, ts.factory.createArrayLiteralExpression(user.arguments.slice(fn.parameters.length - 1)));
      }
      return [env];
    });
  }

  walks(): OwnWalk[] {
    const { ts } = this;
    const out: OwnWalk[] = [];
    const add = (call: TS.CallExpression, kind: string, values: string[]): void => {
      const roots = [...new Set(values.map((value) => this.place(value)))].filter((value): value is string => value !== undefined).sort();
      if (roots.length > 0) out.push({ line: this.sf.getLineAndCharacterOfPosition(call.getStart(this.sf)).line + 1, kind, roots });
    };
    for (const call of this.calls) {
      const name = this.calleeName(call);
      if (name === undefined) continue;
      const [first, second] = call.arguments;
      if (LISTERS.has(name) && first) {
        const kind = this.isRecursive(second) ? 'recursive-option' : this.repeats(call);
        if (kind) add(call, kind, this.strings(first));
      } else if (this.isGlob(call, name) && first) {
        const meta = /^import\.meta\./.test(call.expression.getText(this.sf));
        const patterns = ts.isArrayLiteralExpression(this.unwrap(first)) ? this.elements(first) : this.strings(first);
        const bases = meta ? [path.dirname(this.file)] : this.cwd(second, NO_ENV);
        const rooted = patterns.map((pattern) => (meta && pattern.startsWith('/') ? path.join(this.root, pattern) : pattern));
        add(call, 'glob', this.below(bases, rooted.map((pattern) => this.patternRoot(pattern, false))));
      } else if (STARTERS.has(name) && first) {
        add(call, 'subprocess', this.callerEnvs(call).flatMap((env) => this.subprocessRoots(call, name, env)));
      }
    }
    return out;
  }

  private isGlob(call: TS.CallExpression, name: string): boolean {
    if (GLOBBERS.has(name)) return true;
    const list = this.receiver(call);
    return name === 'sync' && list !== undefined && /^(?:glob|fg|fastGlob)$/.test(list.getText(this.sf));
  }
}

/**
 * The recursive walks of `src/`, `scripts/` or the repository that `file` does
 * itself, including those whose root is not decided. A walk through a shared
 * reader is not one of them: that is mark (A).
 */
export function findOwnWalks(file: string, source: string, view: RepoView = THIS_REPO): OwnWalk[] {
  if (!mayWalk(source)) return [];
  return new FileReading(file, source, view).walks();
}

// ---------------------------------------------------------------------------
// the budget
// ---------------------------------------------------------------------------

/** Whether `file` carries mark (A) or mark (B). */
export function readsWholeRepo(file: string, source: string, view: RepoView = THIS_REPO): boolean {
  return reachedRepoReader(file, source, view) !== undefined || findOwnWalks(file, source, view).length > 0;
}

/**
 * The per-test budget `file` needs, or `undefined` to keep the default. Under
 * `CI=true` the default already is this value, so nothing is judged there.
 *
 * A judgement that throws gives the budget instead of failing the whole file from
 * inside setup: too much is harmless here. The fault is not hidden, because the
 * guard runs the same judgement over every file and names the one that throws.
 */
export function repoReadBudgetMs(file: string, source: string, ci: boolean, view: RepoView = THIS_REPO): number | undefined {
  if (ci) return undefined;
  try {
    return readsWholeRepo(file, source, view) ? REPO_READ_TEST_TIMEOUT_MS : undefined;
  } catch {
    return REPO_READ_TEST_TIMEOUT_MS;
  }
}
