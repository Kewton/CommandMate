/**
 * Reference implementations (`*.oracle.ts`) must not depend on `src/`
 * (Issue #4664 PR-1).
 *
 * ## Why
 *
 * A table test's expectation is supposed to be an *independent* reading: it
 * states what the answer should be, not what the product happens to answer. If
 * the oracle imports a value from `src/`, it stops being independent — it can
 * inherit the very bug it is there to catch, and the row turns green while the
 * product is wrong.
 *
 * ## What is checked
 *
 * Every `tests/**\/*.oracle.ts` git tracks is read. An import that reaches a
 * `src/` value is red; a type-only import is erased by the compiler and is
 * green. The judgement is made on the TypeScript syntax tree, never a line
 * regex, because a regex sees `import type` and `import { type A }` as the same
 * text it sees a value import.
 *
 * A specifier that *names* `src/` is red whether or not the file happens to
 * exist: `@/…` and `src/…` are red on the prefix alone (`.json`, `.js`, a path
 * that does not exist — a future file is the accident this guard is for), and a
 * relative specifier is red when `resolve(dirname(from), spec)` lands under
 * `src/`. Disk resolution is used only to decide which `tests/` file to follow
 * next.
 *
 * Reaching is *transitive*: a value import of another file under `tests/` is
 * followed with the same rule (a helper one module away that imports `src/` is
 * red too). Package specifiers (`node:`, `vitest`, …) are not followed.
 *
 * ## G4: a caller must import its oracle from `*.oracle`
 *
 * Every call of the mouth (`defineTableTest`, and any alias imported from it) is
 * judged one call at a time: its `oracle` must be a name bound by a value import
 * from a module under `tests/` whose file ends in `.oracle`, or a member of a
 * namespace import from such a module. A call with no `oracle`, an inline
 * function, a local name, a name from another module, or a `.oracle` outside
 * `tests/` (`@/x.oracle`) is red. So is a spec that is not an object literal
 * (`defineTableTest(spec)`), or one whose spread may carry `oracle` (a spread
 * after the `oracle` property, or a spread with no `oracle` property). A
 * namespace call (`tt.defineTableTest(…)`) is a caller too. A scan that found
 * no caller is red.
 *
 * ## Out of scope
 *
 * This catches "a reference added by accident". Deliberately hidden forms are
 * deliberately not chased: a specifier assembled from strings
 * (`import('@/lib/' + name)`), an alias chain hidden behind arithmetic, a file
 * git does not track (never scanned), and `import { A }` where `A` is in fact
 * only a type (this guard cannot know, so it stays conservative — write
 * `import type`). A `.js` specifier is read as the `.ts` it names (`./helper.js`
 * → `helper.ts`), for following a helper and for recognising the mouth or an
 * `*.oracle` module; a bare `@` is `src` (the alias itself). Also not chased:
 * the mouth re-exported through a barrel (`export { defineTableTest } from …`
 * in another helper — G4 recognises only a direct import of
 * `tests/helpers/table-test`); a helper outside `tests/` (`scripts/` and the
 * like) is not followed, so a `src/` value reached through it is not seen; and
 * G4 judges names by their import, not by scope, so a local that shadows an
 * imported `*.oracle` name is not told apart from it.
 * G4 does not see the mouth taken by `const { defineTableTest } = await import(<mouth>)`.
 * G4 does not read `const f = defineTableTest; f({…})` as a call of the mouth.
 * A real `.mjs` / `.js` / `.cjs` helper under `tests/` is not followed (only `.ts` / `.tsx` resolve).
 * A factory-less `vi.mock('@/…')` (automock loads the module) is not read as an edge.
 * G3: a scan that read zero
 * files is itself red, so a broken glob cannot make every claim true for the
 * wrong reason.
 *
 * @vitest-environment node
 */

import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const REPO_ROOT = process.cwd();
const SRC_DIR = join(REPO_ROOT, 'src');
const TESTS_DIR = join(REPO_ROOT, 'tests');
const MOUTH_FILE = join(TESTS_DIR, 'helpers', 'table-test.ts');

/** A pointer from one file to the module it loads, plus whether it is value-only. */
export interface ImportEdge {
  specifier: string;
  /** `true` when nothing of this import survives to runtime (type-only). */
  typeOnly: boolean;
}

/** `import type …`, and `import { type A, type B } …` bring nothing to runtime. */
export function isTypeOnlyImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) return false; // `import './x'` — a side effect, always a value
  if (clause.isTypeOnly) return true;
  if (clause.name) return false; // a default import is a value
  const bindings = clause.namedBindings;
  if (!bindings || ts.isNamespaceImport(bindings)) return false;
  return bindings.elements.length > 0 && bindings.elements.every((element) => element.isTypeOnly);
}

/** `export type { A } from` and `export { type A } from` are erased. */
export function isTypeOnlyExport(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true;
  const clause = node.exportClause;
  if (!clause || !ts.isNamedExports(clause)) return false;
  return clause.elements.length > 0 && clause.elements.every((element) => element.isTypeOnly);
}

const MODULE_MOCKING_METHODS = new Set(['importActual', 'importMock', 'requireActual']);

/**
 * Every module-loading edge of a file, read off its syntax tree: `import … from`,
 * a side-effect `import 'x'`, `export … from`, `import x = require('x')`,
 * `import('x')`, `require('x')`, and `vi.importActual` / `vi.importMock` /
 * `vi.requireActual`. Pure, so the detector can be held to literal sources.
 */
export function importEdges(fileName: string, source: string): ImportEdge[] {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const edges: ImportEdge[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      edges.push({ specifier: node.moduleSpecifier.text, typeOnly: isTypeOnlyImport(node) });
      return;
    }
    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression !== undefined &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      edges.push({ specifier: node.moduleReference.expression.text, typeOnly: node.isTypeOnly });
      return;
    }
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      edges.push({ specifier: node.moduleSpecifier.text, typeOnly: isTypeOnlyExport(node) });
      return;
    }
    if (ts.isCallExpression(node)) {
      const [first] = node.arguments;
      const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const requireCall = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const mockingCall =
        ts.isPropertyAccessExpression(node.expression) &&
        MODULE_MOCKING_METHODS.has(node.expression.name.text) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'vi';
      if ((dynamicImport || requireCall || mockingCall) && first && ts.isStringLiteralLike(first)) {
        edges.push({ specifier: first.text, typeOnly: false });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return edges;
}

/**
 * Apply TypeScript's extension / index resolution to a specifier-derived path. A
 * `.js` / `.jsx` specifier names the `.ts` / `.tsx` it is emitted from (the
 * ESM-style spelling), so the suffix is dropped and the `.ts` forms are tried.
 */
function resolveModulePath(base: string): string | null {
  const emitted = /\.jsx?$/.exec(base);
  const stem = emitted ? base.slice(0, -emitted[0].length) : null;
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')];
  if (stem !== null) candidates.push(`${stem}.ts`, `${stem}.tsx`);
  for (const candidate of candidates) {
    if (/\.tsx?$/.test(candidate) && existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/**
 * The resolver the real scan uses: `@/`, `@tests/`, relative and `src/`
 * specifiers on disk. A specifier naming a file that does not exist answers
 * `null` — the prefix judgement does not need disk; this only decides which
 * `tests/` file to follow.
 */
export function resolveEdge(specifier: string, fromFile: string): string | null {
  if (specifier === '@') return resolveModulePath(SRC_DIR);
  if (specifier.startsWith('@/')) return resolveModulePath(join(SRC_DIR, specifier.slice(2)));
  if (specifier.startsWith('@tests/')) return resolveModulePath(join(TESTS_DIR, specifier.slice(7)));
  if (specifier.startsWith('.')) return resolveModulePath(resolve(dirname(fromFile), specifier));
  if (specifier.startsWith('src/')) return resolveModulePath(join(REPO_ROOT, specifier));
  return null;
}

export interface OracleViolation {
  /** Repo-relative path of the offending module. */
  file: string;
  /** The specifier it wrote. */
  specifier: string;
  /** The path the specifier names, repo-relative. */
  target: string;
}

/** Repo-relative path with forward slashes. */
function repoRelative(file: string): string {
  return relative(REPO_ROOT, file).split(sep).join('/');
}

function isUnder(dir: string, file: string): boolean {
  const rel = relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep);
}

function readOrNull(file: string): string | null {
  try {
    return readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
}

/** Where a value specifier points, judged by name first and by disk second. */
interface EdgeTarget {
  /** Repo-relative path the specifier names. */
  named: string;
  /** Absolute path when it resolves to a file on disk (for following). */
  resolved: string | null;
  /** The specifier itself names a `src/` path (prefix or lexical relative). */
  namesSource: boolean;
}

function edgeTarget(specifier: string, fromFile: string, resolver: (s: string, f: string) => string | null): EdgeTarget {
  if (specifier.startsWith('@/')) {
    return {
      named: repoRelative(join(SRC_DIR, specifier.slice(2))),
      resolved: resolver(specifier, fromFile),
      namesSource: true,
    };
  }
  // A bare `@` is the alias itself: vitest.config.ts resolves it to `src`.
  if (specifier === '@') {
    return { named: 'src', resolved: resolver(specifier, fromFile), namesSource: true };
  }
  if (specifier === 'src' || specifier.startsWith('src/')) {
    return { named: specifier, resolved: resolver(specifier, fromFile), namesSource: true };
  }
  if (specifier.startsWith('.')) {
    const absolute = resolve(dirname(fromFile), specifier);
    return {
      named: repoRelative(absolute),
      resolved: resolver(specifier, fromFile),
      // `src` itself names its index as much as `src/x` names x.
      namesSource: absolute === SRC_DIR || isUnder(SRC_DIR, absolute),
    };
  }
  if (specifier.startsWith('@tests/')) {
    const absolute = join(TESTS_DIR, specifier.slice(7));
    return { named: repoRelative(absolute), resolved: resolver(specifier, fromFile), namesSource: false };
  }
  return { named: specifier, resolved: resolver(specifier, fromFile), namesSource: false };
}

/**
 * Resolve and scan one file, following value imports of other `tests/` files
 * transitively. Each violation names the file that wrote the offending
 * specifier (not only the oracle entry point). `resolver` and `read` are
 * injectable so the controls can run literal sources without touching disk.
 */
export function oracleImportViolations(
  file: string,
  source: string,
  resolver: (specifier: string, fromFile: string) => string | null = resolveEdge,
  read: (path: string) => string | null = readOrNull
): OracleViolation[] {
  const violations: OracleViolation[] = [];
  const seen = new Set<string>();
  const queue: { path: string; text: string }[] = [{ path: file, text: source }];

  while (queue.length > 0) {
    const current = queue.shift() as { path: string; text: string };
    if (seen.has(current.path)) continue;
    seen.add(current.path);

    for (const edge of importEdges(current.path, current.text)) {
      if (edge.typeOnly) continue;
      const target = edgeTarget(edge.specifier, current.path, resolver);
      if (target.namesSource || (target.resolved !== null && isUnder(SRC_DIR, target.resolved))) {
        violations.push({
          file: repoRelative(current.path),
          specifier: edge.specifier,
          target: target.resolved !== null ? repoRelative(target.resolved) : target.named,
        });
        continue;
      }
      const next = target.resolved;
      if (next !== null && isUnder(TESTS_DIR, next) && !seen.has(next)) {
        const text = read(next);
        if (text !== null) queue.push({ path: next, text });
      }
    }
  }
  return violations;
}

/** Every `tests/**\/*.oracle.ts` git tracks under `root`, absolute and sorted. */
export function trackedOracleFiles(root: string = REPO_ROOT): string[] {
  return execFileSync('git', ['ls-files', '-z', '--', ':(glob)tests/**/*.oracle.ts'], {
    cwd: root,
    encoding: 'utf-8',
  })
    .split('\0')
    .filter(Boolean)
    .map((rel) => join(root, rel))
    .sort();
}

/** Every `tests/**\/*.{ts,tsx}` git tracks under `root`, absolute and sorted. */
export function trackedTestFiles(root: string = REPO_ROOT): string[] {
  return execFileSync(
    'git',
    ['ls-files', '-z', '--', ':(glob)tests/**/*.ts', ':(glob)tests/**/*.tsx'],
    { cwd: root, encoding: 'utf-8' }
  )
    .split('\0')
    .filter(Boolean)
    .map((rel) => join(root, rel))
    .sort();
}

function createSourceFile(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
}

/** A name a file binds from a value import. */
interface ValueBinding {
  /** Local name the file writes. */
  local: string;
  /** The name the source module exports (differs when aliased). */
  imported: string;
  /** The module it came from. */
  specifier: string;
  /** `import * as local` (a member access is judged by its property). */
  namespace: boolean;
}

/** Every name a value import binds, `import type` and `import { type A }` excluded. */
export function valueBindings(file: string, source: string): ValueBinding[] {
  const sf = createSourceFile(file, source);
  const bindings: ValueBinding[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (clause?.isTypeOnly) return;
      const defaultName = clause?.name;
      if (defaultName) {
        bindings.push({ local: defaultName.text, imported: 'default', specifier, namespace: false });
      }
      const named = clause?.namedBindings;
      if (named && ts.isNamespaceImport(named)) {
        bindings.push({ local: named.name.text, imported: '*', specifier, namespace: true });
      } else if (named && ts.isNamedImports(named)) {
        for (const element of named.elements) {
          if (element.isTypeOnly) continue;
          bindings.push({
            local: element.name.text,
            imported: (element.propertyName ?? element.name).text,
            specifier,
            namespace: false,
          });
        }
      }
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return bindings;
}

function resolvesToMouth(specifier: string, fromFile: string, resolver: (s: string, f: string) => string | null): boolean {
  if (specifier === '@tests/helpers/table-test' || specifier === '@tests/helpers/table-test.js') return true;
  const target = resolver(specifier, fromFile);
  return target !== null && target === MOUTH_FILE;
}

/**
 * How `file` can name the mouth's `defineTableTest`: the local names of a named
 * import (an alias included, `import { defineTableTest as dtt }`), and the
 * namespaces of `import * as tt` (called as `tt.defineTableTest`).
 */
export function mouthCalleeNames(
  file: string,
  source: string,
  resolver: (s: string, f: string) => string | null = resolveEdge
): { names: Set<string>; namespaces: Set<string> } {
  const names = new Set<string>();
  const namespaces = new Set<string>();
  for (const binding of valueBindings(file, source)) {
    if (!resolvesToMouth(binding.specifier, file, resolver)) continue;
    if (binding.namespace) namespaces.add(binding.local);
    else if (binding.imported === 'defineTableTest') names.add(binding.local);
  }
  return { names, namespaces };
}

/** One `defineTableTest` call, and the expression it wrote for `oracle`. */
export interface TableTestCaller {
  file: string;
  /** `oracle: <…>` — its text, or `null` when the property is absent. */
  oracle: string | null;
  /** The name (or `ns.name`) the property wrote, when it wrote one. */
  oracleName: string | null;
  /**
   * Why the spec itself cannot be judged, or `null`: it is not an object
   * literal, or a spread in it may carry `oracle` (after the property, or with
   * no property at all).
   */
  specDefect: string | null;
}

/** Is `call` a call of the mouth, by a named import or through a namespace? */
function callsMouth(call: ts.CallExpression, callees: { names: Set<string>; namespaces: Set<string> }): boolean {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callees.names.has(callee.text);
  return (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callees.namespaces.has(callee.expression.text) &&
    callee.name.text === 'defineTableTest'
  );
}

/** Every `defineTableTest(…)` call in `file` (aliases included), one entry each. */
export function tableTestCallers(
  file: string,
  source: string,
  resolver: (s: string, f: string) => string | null = resolveEdge
): TableTestCaller[] {
  const sf = createSourceFile(file, source);
  const callees = mouthCalleeNames(file, source, resolver);
  const callers: TableTestCaller[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && callsMouth(node, callees)) {
      const [spec] = node.arguments;
      if (spec === undefined || !ts.isObjectLiteralExpression(spec)) {
        callers.push({ file: repoRelative(file), oracle: null, oracleName: null, specDefect: 'spec is not an object literal' });
      } else {
        let oracle: string | null = null;
        let oracleName: string | null = null;
        let oracleAt = -1;
        let lastSpreadAt = -1;
        spec.properties.forEach((property, index) => {
          if (ts.isSpreadAssignment(property)) {
            lastSpreadAt = index;
            return;
          }
          // `{ oracle }` — a shorthand writes the identifier as both key and value.
          if (ts.isShorthandPropertyAssignment(property) && property.name.text === 'oracle') {
            oracle = property.getText(sf);
            oracleName = property.name.text;
            oracleAt = index;
            return;
          }
          if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) return;
          if (property.name.text !== 'oracle') return;
          oracle = property.initializer.getText(sf);
          oracleName = null;
          oracleAt = index;
          if (ts.isIdentifier(property.initializer)) oracleName = property.initializer.text;
          else if (
            ts.isPropertyAccessExpression(property.initializer) &&
            ts.isIdentifier(property.initializer.expression)
          ) {
            oracleName = `${property.initializer.expression.text}.${property.initializer.name.text}`;
          }
        });
        // A spread after the (last) `oracle` property, or with none, may carry it.
        if (lastSpreadAt > oracleAt) {
          callers.push({
            file: repoRelative(file),
            oracle: null,
            oracleName: null,
            specDefect: 'spec has a spread that may carry oracle',
          });
        } else {
          callers.push({ file: repoRelative(file), oracle, oracleName, specDefect: null });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return callers;
}

export interface OracleFieldViolation {
  /** Repo-relative file holding the call. */
  file: string;
  /** The `oracle` text, or `null` when absent. */
  oracle: string | null;
  /** Why the call is red. */
  reason: string;
}

/**
 * G4 over literal sources: each `defineTableTest(…)` call's `oracle` must be a
 * name bound by a value import from a `tests/` module ending in `.oracle`, or a
 * member of a namespace import from one. One violation per offending call.
 */
export function oracleFieldViolations(
  files: readonly { file: string; source: string }[],
  resolver: (s: string, f: string) => string | null = resolveEdge
): OracleFieldViolation[] {
  const violations: OracleFieldViolation[] = [];
  for (const { file, source } of files) {
    const bindings = valueBindings(file, source);
    const byLocal = new Map(bindings.map((binding) => [binding.local, binding]));
    for (const caller of tableTestCallers(file, source, resolver)) {
      const oracle = caller.oracle;
      if (caller.specDefect !== null) {
        violations.push({ file: caller.file, oracle, reason: caller.specDefect });
        continue;
      }
      if (oracle === null) {
        violations.push({ file: caller.file, oracle, reason: 'no oracle field' });
        continue;
      }
      if (caller.oracleName === null) {
        violations.push({ file: caller.file, oracle, reason: 'oracle is not a name' });
        continue;
      }
      const [head, member] = caller.oracleName.split('.');
      const binding = byLocal.get(head);
      if (binding === undefined) {
        violations.push({ file: caller.file, oracle, reason: `oracle ${head} is not imported` });
        continue;
      }
      if (member !== undefined && !binding.namespace) {
        violations.push({ file: caller.file, oracle, reason: `${head} is not a namespace import` });
        continue;
      }
      if (binding.namespace && member === undefined) {
        violations.push({ file: caller.file, oracle, reason: `${head} is a namespace, not a name` });
        continue;
      }
      const target = resolver(binding.specifier, file);
      const fromOracle =
        target !== null && isUnder(TESTS_DIR, target) && target.endsWith('.oracle.ts');
      if (!fromOracle) {
        violations.push({
          file: caller.file,
          oracle,
          reason: `oracle ${caller.oracleName} is not imported from *.oracle under tests/`,
        });
      }
    }
  }
  return violations;
}

describe('oracle independence — detector control (literal sources)', () => {
  const oracleFile = join(TESTS_DIR, 'unit', 'sample.oracle.ts');
  const relativeSrc = '../../src/x.json';

  /** A source and whether a value edge to `src/` must be found. */
  const CASES: readonly { title: string; source: string; red: boolean; target?: string }[] = [
    { title: '`import { x } from @/`', source: "import { x } from '@/lib/auto-yes-state';", red: true },
    { title: '`import x from ../../src/`', source: "import x from '../../src/lib/auto-yes-state';", red: true },
    { title: '`import x from src/`', source: "import x from 'src/lib/auto-yes-state';", red: true },
    { title: '`export { x } from @/`', source: "export { x } from '@/lib/auto-yes-state';", red: true },
    { title: "`export * from '@/…'`", source: "export * from '@/lib/auto-yes-state';", red: true },
    { title: "`import '@/lib/…'`", source: "import '@/lib/auto-yes-state';", red: true },
    { title: "`await import('@/lib/…')`", source: "await import('@/lib/auto-yes-state');", red: true },
    { title: "`require('@/lib/…')`", source: "require('@/lib/auto-yes-state');", red: true },
    { title: '`import x = require("@/…")`', source: "import x = require('@/lib/auto-yes-state');", red: true },
    { title: "`vi.importActual('@/lib/…')`", source: "await vi.importActual('@/lib/auto-yes-state');", red: true },
    { title: "`vi.importMock('@/lib/…')`", source: "await vi.importMock('@/lib/auto-yes-state');", red: true },
    { title: "`vi.requireActual('@/lib/…')`", source: "await vi.requireActual('@/lib/auto-yes-state');", red: true },
    {
      title: '`@/…json` — a file that is not here',
      source: "import catalog from '@/config/slash-commands-catalog.json';",
      red: true,
      target: 'src/config/slash-commands-catalog.json',
    },
    {
      title: '`@/…js` — a file that is not here',
      source: "import x from '@/lib/does-not-exist.js';",
      red: true,
      target: 'src/lib/does-not-exist.js',
    },
    {
      title: '`@/…js` naming a .ts by its emitted name is red, and resolves to that .ts',
      source: "import x from '@/lib/auto-yes-state.js';",
      red: true,
      target: 'src/lib/auto-yes-state.ts',
    },
    {
      title: '`@/…` — a path that never existed',
      source: "import x from '@/lib/does-not-exist';",
      red: true,
      target: 'src/lib/does-not-exist',
    },
    {
      title: 'a relative path into `src/` that is not here',
      source: `import x from '${relativeSrc}';`,
      red: true,
      target: 'src/x.json',
    },
    { title: "a bare relative `'../../src'` is under src/", source: "import x from '../../src';", red: true, target: 'src' },
    { title: "exactly `'src'` is under src/", source: "import x from 'src';", red: true, target: 'src' },
    {
      title: "a bare `'@'` is under src/ (vitest.config.ts aliases it to src)",
      source: "import x from '@';",
      red: true,
      target: 'src',
    },
    { title: '`import { type A, b } from @/`', source: "import { type A, b } from '@/lib/auto-yes-state';", red: true },
    { title: '`import type { A } from @/`', source: "import type { A } from '@/lib/auto-yes-state';", red: false },
    { title: '`import { type A } from @/`', source: "import { type A } from '@/lib/auto-yes-state';", red: false },
    { title: '`export type { A } from @/`', source: "export type { A } from '@/lib/auto-yes-state';", red: false },
    { title: "`import … from 'vitest'`", source: "import { describe } from 'vitest';", red: false },
    { title: "`import … from 'node:path'`", source: "import { join } from 'node:path';", red: false },
  ];

  it.each(CASES)('$title', ({ source, red, target }) => {
    const violations = oracleImportViolations(oracleFile, source);
    if (red) {
      expect(violations).toEqual([
        {
          file: repoRelative(oracleFile),
          specifier: importEdges(oracleFile, source)[0].specifier,
          target: target ?? 'src/lib/auto-yes-state.ts',
        },
      ]);
    } else {
      expect(violations).toEqual([]);
    }
  });

  it('follows a tests helper transitively into src/', () => {
    const helper = join(TESTS_DIR, 'unit', 'guards', 'sample-helper.ts');
    const entry = join(TESTS_DIR, 'unit', 'guards', 'sample.oracle.ts');
    const sources: Record<string, string> = {
      [helper]: "import { x } from '@/lib/auto-yes-state';",
    };
    const violations = oracleImportViolations(
      entry,
      "import { helper } from './sample-helper';",
      (specifier, fromFile) => (specifier === './sample-helper' ? helper : resolveEdge(specifier, fromFile)),
      (path) => sources[path] ?? null
    );
    expect(violations).toEqual([
      { file: repoRelative(helper), specifier: '@/lib/auto-yes-state', target: 'src/lib/auto-yes-state.ts' },
    ]);
  });

  it('the real resolver follows an @tests/ helper transitively into src/', () => {
    // No injected resolver and no injected reader: `@tests/` is resolved on
    // disk, and the helper read from it is a real tracked file that imports
    // `@/lib/db/db-migrations` for its value.
    const entry = join(TESTS_DIR, 'unit', 'guards', 'sample.oracle.ts');
    const violations = oracleImportViolations(entry, "import { x } from '@tests/helpers/migrated-file-db';");
    expect(violations).toEqual([
      {
        file: 'tests/helpers/migrated-file-db.ts',
        specifier: '@/lib/db/db-migrations',
        target: 'src/lib/db/db-migrations.ts',
      },
    ]);
  });

  it('the real resolver follows a `.js`-named @tests/ helper to its .ts and into src/', () => {
    const entry = join(TESTS_DIR, 'unit', 'guards', 'sample.oracle.ts');
    const violations = oracleImportViolations(entry, "import { x } from '@tests/helpers/migrated-file-db.js';");
    expect(violations).toEqual([
      {
        file: 'tests/helpers/migrated-file-db.ts',
        specifier: '@/lib/db/db-migrations',
        target: 'src/lib/db/db-migrations.ts',
      },
    ]);
  });

  it('a tests helper that reaches nothing in src/ is green', () => {
    const helper = join(TESTS_DIR, 'unit', 'guards', 'sample-helper.ts');
    const entry = join(TESTS_DIR, 'unit', 'guards', 'sample.oracle.ts');
    const violations = oracleImportViolations(
      entry,
      "import { helper } from './sample-helper';",
      (specifier) => (specifier === './sample-helper' ? helper : null),
      () => "import { join } from 'node:path';"
    );
    expect(violations).toEqual([]);
  });
});

describe('G4 detector control — the oracle must come from *.oracle', () => {
  const callerFile = join(TESTS_DIR, 'unit', 'helpers', 'sample.test.ts');
  const oracleUnderTests = join(TESTS_DIR, 'unit', 'helpers', 'fixture.oracle.ts');
  const oracleUnderSrc = join(SRC_DIR, 'x.oracle.ts');

  const resolveLiteral = (specifier: string): string | null => {
    if (specifier === './fixture.oracle') return oracleUnderTests;
    if (specifier === '@/x.oracle') return oracleUnderSrc;
    if (specifier === './notoracle') return join(TESTS_DIR, 'unit', 'helpers', 'notoracle.ts');
    return null;
  };

  const IMPORT_MOUTH = "import { defineTableTest } from '@tests/helpers/table-test';\n";
  const IMPORT_ORACLE = "import { fixtureOracle } from './fixture.oracle';\n";

  /** A caller source, and the violation it must produce (`null`: none). */
  const CASES: readonly {
    title: string;
    source: string;
    file?: string;
    violation: { oracle: string | null; reason: string } | null;
  }[] = [
    {
      title: 'a name imported from *.oracle is green',
      source: `${IMPORT_MOUTH}${IMPORT_ORACLE}defineTableTest({ oracle: fixtureOracle, run: fixtureOracle });`,
      violation: null,
    },
    {
      title: 'the `{ oracle }` shorthand from *.oracle is green',
      source: `${IMPORT_MOUTH}import { oracle } from './fixture.oracle';\ndefineTableTest({ oracle });`,
      violation: null,
    },
    {
      title: 'a namespace member from *.oracle is green',
      source: `${IMPORT_MOUTH}import * as fixture from './fixture.oracle';\ndefineTableTest({ oracle: fixture.fixtureOracle });`,
      violation: null,
    },
    {
      title: 'a spread before the oracle property cannot carry it (green)',
      source: `${IMPORT_MOUTH}${IMPORT_ORACLE}const base = { run: fixtureOracle };\ndefineTableTest({ ...base, oracle: fixtureOracle });`,
      violation: null,
    },
    {
      title: 'a second argument is not the spec (green)',
      source: `${IMPORT_MOUTH}${IMPORT_ORACLE}defineTableTest({ oracle: fixtureOracle, run: fixtureOracle }, register);`,
      violation: null,
    },
    {
      title: 'an alias of defineTableTest is still a caller (inline oracle)',
      source: "import { defineTableTest as dtt } from '@tests/helpers/table-test';\ndtt({ oracle: (row) => row });",
      violation: { oracle: '(row) => row', reason: 'oracle is not a name' },
    },
    {
      title: 'a namespace call of the mouth is still a caller (inline oracle)',
      source: "import * as tt from '@tests/helpers/table-test';\ntt.defineTableTest({ oracle: (row) => row });",
      violation: { oracle: '(row) => row', reason: 'oracle is not a name' },
    },
    {
      title: 'a .tsx caller with JSX and an inline oracle is red',
      file: join(TESTS_DIR, 'unit', 'helpers', 'sample.test.tsx'),
      source: `${IMPORT_MOUTH}const view = <div className="x">{'shown'}</div>;\ndefineTableTest({ oracle: (row) => row, run: () => view });`,
      violation: { oracle: '(row) => row', reason: 'oracle is not a name' },
    },
    {
      // Read as plain TS, a call inside a JSX child is not even a call: only a
      // .tsx parse finds it (kills "parse every caller as TS").
      title: 'a .tsx caller inside a JSX child is red (only a TSX parse finds the call)',
      file: join(TESTS_DIR, 'unit', 'helpers', 'sample.test.tsx'),
      source: `${IMPORT_MOUTH}const view = <section>{defineTableTest({ oracle: (row) => row })}</section>;`,
      violation: { oracle: '(row) => row', reason: 'oracle is not a name' },
    },
    {
      title: 'an inline function is red',
      source: `${IMPORT_MOUTH}defineTableTest({ oracle: (row) => row });`,
      violation: { oracle: '(row) => row', reason: 'oracle is not a name' },
    },
    {
      title: 'a name from a module that is not *.oracle is red',
      source: `${IMPORT_MOUTH}import { helper } from './notoracle';\ndefineTableTest({ oracle: helper });`,
      violation: { oracle: 'helper', reason: 'oracle helper is not imported from *.oracle under tests/' },
    },
    {
      title: 'a local name is red',
      source: `${IMPORT_MOUTH}const helper = (row: unknown) => row;\ndefineTableTest({ oracle: helper });`,
      violation: { oracle: 'helper', reason: 'oracle helper is not imported' },
    },
    {
      title: 'no oracle field is red',
      source: `${IMPORT_MOUTH}defineTableTest({ run: () => 1 });`,
      violation: { oracle: null, reason: 'no oracle field' },
    },
    {
      title: 'a *.oracle outside tests/ is red',
      source: `${IMPORT_MOUTH}import { x } from '@/x.oracle';\ndefineTableTest({ oracle: x });`,
      violation: { oracle: 'x', reason: 'oracle x is not imported from *.oracle under tests/' },
    },
    {
      title: 'a type-only import is not a value binding (red)',
      source: `${IMPORT_MOUTH}import type { fixtureOracle } from './fixture.oracle';\ndefineTableTest({ oracle: fixtureOracle });`,
      violation: { oracle: 'fixtureOracle', reason: 'oracle fixtureOracle is not imported' },
    },
    {
      title: 'a spec that is not an object literal is red, even if it holds an *.oracle name',
      source: `${IMPORT_MOUTH}${IMPORT_ORACLE}const spec = { oracle: fixtureOracle, run: fixtureOracle };\ndefineTableTest(spec);`,
      violation: { oracle: null, reason: 'spec is not an object literal' },
    },
    {
      title: 'a spread after the oracle property may replace it (red)',
      source: `${IMPORT_MOUTH}${IMPORT_ORACLE}const overrides = { oracle: (row: unknown) => row };\ndefineTableTest({ oracle: fixtureOracle, ...overrides });`,
      violation: { oracle: null, reason: 'spec has a spread that may carry oracle' },
    },
    {
      title: 'a spread with no oracle property may carry it (red)',
      source: `${IMPORT_MOUTH}const base = { oracle: (row: unknown) => row };\ndefineTableTest({ ...base, run: () => 1 });`,
      violation: { oracle: null, reason: 'spec has a spread that may carry oracle' },
    },
  ];

  it.each(CASES)('$title', ({ source, file, violation }) => {
    const caller = file ?? callerFile;
    const violations = oracleFieldViolations([{ file: caller, source }], resolveLiteral);
    expect(violations).toEqual(violation === null ? [] : [{ file: repoRelative(caller), ...violation }]);
  });

  it('judges each call, not only the last one in a file', () => {
    // The offender is FIRST: a detector that keeps only the last call sees the
    // green one and passes.
    const source =
      "import { defineTableTest } from '@tests/helpers/table-test';\nimport { fixtureOracle } from './fixture.oracle';\ndefineTableTest({ oracle: (row) => row });\ndefineTableTest({ oracle: fixtureOracle });";
    const violations = oracleFieldViolations([{ file: callerFile, source }], resolveLiteral);
    expect(violations).toHaveLength(1);
    expect(violations[0].reason).toBe('oracle is not a name');
  });
});

describe('G4 sees the mouth and the oracle through a `.js` specifier (the real resolver)', () => {
  const callerFile = join(TESTS_DIR, 'unit', 'helpers', 'sample.test.ts');

  it('resolveEdge reads `.js` as the .ts it names', () => {
    expect(resolveEdge('./table-test-fixture.oracle.js', callerFile)).toBe(
      join(TESTS_DIR, 'unit', 'helpers', 'table-test-fixture.oracle.ts')
    );
    expect(resolveEdge('@tests/helpers/table-test.js', callerFile)).toBe(MOUTH_FILE);
  });

  it.each(["'@tests/helpers/table-test.js'", "'../../helpers/table-test.js'"])(
    'the mouth imported as %s is a caller (inline oracle is red)',
    (specifier) => {
      const source = `import { defineTableTest } from ${specifier};\ndefineTableTest({ oracle: (row) => row });`;
      expect(oracleFieldViolations([{ file: callerFile, source }])).toEqual([
        { file: repoRelative(callerFile), oracle: '(row) => row', reason: 'oracle is not a name' },
      ]);
    }
  );

  it('an oracle imported from `./x.oracle.js` is from *.oracle (green)', () => {
    const source =
      "import { defineTableTest } from '@tests/helpers/table-test.js';\nimport { fixtureOracle } from './table-test-fixture.oracle.js';\ndefineTableTest({ oracle: fixtureOracle });";
    expect(tableTestCallers(callerFile, source)).toHaveLength(1);
    expect(oracleFieldViolations([{ file: callerFile, source }])).toEqual([]);
  });
});

describe('the oracle pathspec reaches tests/ itself and below, and nothing else', () => {
  let root: string | null = null;

  afterEach(() => {
    if (root !== null) rmSync(root, { recursive: true, force: true });
    root = null;
  });

  it('a tests/ top-level *.oracle.ts and a nested one are read; .tsx, non-oracle and src/ are not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'table-oracle-pathspec-'));
    root = dir;
    for (const rel of [
      'tests/top.oracle.ts',
      'tests/unit/deep/nested.oracle.ts',
      'tests/unit/not-an-oracle.ts',
      'tests/unit/view.oracle.tsx',
      'src/lib/product.oracle.ts',
    ]) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), 'export const x = 1;\n');
    }
    // A git hook's GIT_DIR / GIT_INDEX_FILE would point these at the real repo.
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
    execFileSync('git', ['init', '-q'], { cwd: dir, env });
    execFileSync('git', ['add', '-A'], { cwd: dir, env });
    const rel = (file: string): string => relative(dir, file).split(sep).join('/');
    expect(trackedOracleFiles(dir).map(rel)).toEqual(['tests/top.oracle.ts', 'tests/unit/deep/nested.oracle.ts']);
    // G4's caller scan reads .tsx too, and nothing outside tests/.
    expect(trackedTestFiles(dir).map(rel)).toEqual([
      'tests/top.oracle.ts',
      'tests/unit/deep/nested.oracle.ts',
      'tests/unit/not-an-oracle.ts',
      'tests/unit/view.oracle.tsx',
    ]);
  });
});

describe('oracle independence — the real scan', () => {
  it('reads at least one tracked *.oracle.ts (an empty scan is red)', () => {
    expect(trackedOracleFiles().length).toBeGreaterThan(0);
  });

  it('no tracked *.oracle.ts reaches a src/ value, directly or transitively', () => {
    const offenders: OracleViolation[] = [];
    for (const file of trackedOracleFiles()) {
      offenders.push(...oracleImportViolations(file, readFileSync(file, 'utf-8')));
    }
    expect(offenders).toEqual([]);
  });

  it('every caller of defineTableTest imports its oracle from *.oracle (and some exist)', () => {
    const files = trackedTestFiles();
    expect(files.length).toBeGreaterThan(0);
    // A file can only call the mouth if it names it: the import clause has
    // `defineTableTest` (aliased or not) and the specifier holds `table-test`.
    // This is a prefilter, not the judgement — the judgement is the AST below,
    // and a file without either string cannot bind the mouth at all.
    const sources = files
      .map((file) => ({ file, source: readFileSync(file, 'utf-8') }))
      .filter(({ source }) => source.includes('defineTableTest') && source.includes('table-test'));
    expect(sources.length).toBeGreaterThan(0);
    const callers = sources.flatMap(({ file, source }) => tableTestCallers(file, source));
    expect(callers.length).toBeGreaterThan(0);
    expect(oracleFieldViolations(sources)).toEqual([]);
  });
});
