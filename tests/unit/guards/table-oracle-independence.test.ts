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
 * Reaching is *transitive*: `@/` aliases, relative paths and `src/…` specifiers
 * are resolved, and a value import of another file under `tests/` is followed
 * with the same rule (a helper one module away that imports `src/` is red too).
 * Package specifiers (`node:`, `vitest`, …) are not followed.
 *
 * ## Out of scope
 *
 * This catches "a reference added by accident". A specifier assembled from
 * strings (`import('@/lib/' + name)`), or an alias chain hidden behind
 * arithmetic, is deliberately not chased. G3: a scan that read zero files is
 * itself red, so a broken glob cannot make every claim true for the wrong
 * reason.
 *
 * @vitest-environment node
 */

import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const REPO_ROOT = process.cwd();
const SRC_DIR = join(REPO_ROOT, 'src');
const TESTS_DIR = join(REPO_ROOT, 'tests');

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

/**
 * Every module-loading edge of a file, read off its syntax tree: `import … from`,
 * a side-effect `import 'x'`, `export … from`, `import('x')`, `require('x')` and
 * `vi.importActual('x')`. Pure, so the detector can be held to literal sources.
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
      const importActual =
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'importActual' &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'vi';
      if ((dynamicImport || requireCall || importActual) && first && ts.isStringLiteralLike(first)) {
        edges.push({ specifier: first.text, typeOnly: false });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return edges;
}

/** Apply TypeScript's extension / index resolution to a specifier-derived path. */
function resolveModulePath(base: string): string | null {
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (/\.tsx?$/.test(candidate) && existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** The resolver the real scan uses: alias / relative / `src/` specifiers on disk. */
export function resolveEdge(specifier: string, fromFile: string): string | null {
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
  /** The path the specifier resolves to. */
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
      const target = resolver(edge.specifier, current.path);
      if (!target) continue;
      if (isUnder(SRC_DIR, target)) {
        violations.push({ file: repoRelative(current.path), specifier: edge.specifier, target: repoRelative(target) });
        continue;
      }
      if (isUnder(TESTS_DIR, target) && !seen.has(target)) {
        const next = read(target);
        if (next !== null) queue.push({ path: target, text: next });
      }
    }
  }
  return violations;
}

/** Every `tests/**\/*.oracle.ts` git tracks, absolute and sorted. */
export function trackedOracleFiles(): string[] {
  return execFileSync('git', ['ls-files', '-z', 'tests/**/*.oracle.ts'], { cwd: REPO_ROOT, encoding: 'utf-8' })
    .split('\0')
    .filter(Boolean)
    .map((rel) => join(REPO_ROOT, rel))
    .sort();
}

/** Files that call `defineTableTest(`, and the `oracle` they hand it, if any. */
export interface TableTestCaller {
  file: string;
  /** `oracle: <name>` the call wrote, or null when there is no `oracle` property. */
  oracleName: string | null;
}

export function tableTestCallers(files: readonly string[], read: (path: string) => string): TableTestCaller[] {
  const callers: TableTestCaller[] = [];
  for (const file of files) {
    const source = read(file);
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    let found = false;
    let oracleName: string | null = null;
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'defineTableTest' &&
        node.arguments.length > 0 &&
        ts.isObjectLiteralExpression(node.arguments[0])
      ) {
        found = true;
        for (const property of node.arguments[0].properties) {
          if (
            ts.isPropertyAssignment(property) &&
            ts.isIdentifier(property.name) &&
            property.name.text === 'oracle' &&
            ts.isIdentifier(property.initializer)
          ) {
            oracleName = property.initializer.text;
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (found) callers.push({ file: repoRelative(file), oracleName });
  }
  return callers;
}

/** Names imported from a module whose specifier ends in `.oracle`. */
export function oracleImportedNames(file: string, source: string): Set<string> {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!node.moduleSpecifier.text.endsWith('.oracle')) return;
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) names.add(element.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

/**
 * The brief excludes two files from G4: the mouth's own definition and the
 * mouth's own test (its `defineTableTest` calls are the pass-through and the
 * positive controls, which build their oracle inline by design).
 */
const G4_EXEMPT = new Set(['tests/helpers/table-test.ts', 'tests/unit/helpers/table-test.test.ts']);

function trackedFilesUnder(pattern: string): string[] {
  return execFileSync('git', ['ls-files', '-z', pattern], { cwd: REPO_ROOT, encoding: 'utf-8' })
    .split('\0')
    .filter(Boolean)
    .map((rel) => join(REPO_ROOT, rel))
    .sort();
}

describe('oracle independence — detector control (literal sources)', () => {
  const oracleFile = join(TESTS_DIR, 'unit', 'sample.oracle.ts');

  /** A source and whether a value edge to `src/` must be found. */
  const CASES: readonly { title: string; source: string; red: boolean }[] = [
    { title: '`import { x } from @/`', source: "import { x } from '@/lib/auto-yes-state';", red: true },
    { title: '`import x from ../../src/`', source: "import x from '../../src/lib/auto-yes-state';", red: true },
    { title: '`import … from src/`', source: "import x from 'src/lib/auto-yes-state';", red: true },
    { title: '`export { x } from @/`', source: "export { x } from '@/lib/auto-yes-state';", red: true },
    { title: "`import '@/lib/…'`", source: "import '@/lib/auto-yes-state';", red: true },
    { title: "`await import('@/lib/…')`", source: "await import('@/lib/auto-yes-state');", red: true },
    { title: "`require('@/lib/…')`", source: "require('@/lib/auto-yes-state');", red: true },
    { title: "`vi.importActual('@/lib/…')`", source: "await vi.importActual('@/lib/auto-yes-state');", red: true },
    { title: '`import { type A, b } from @/`', source: "import { type A, b } from '@/lib/auto-yes-state';", red: true },
    { title: '`import type { A } from @/`', source: "import type { A } from '@/lib/auto-yes-state';", red: false },
    { title: '`import { type A } from @/`', source: "import { type A } from '@/lib/auto-yes-state';", red: false },
    { title: '`export type { A } from @/`', source: "export type { A } from '@/lib/auto-yes-state';", red: false },
    { title: "`import … from 'vitest'`", source: "import { describe } from 'vitest';", red: false },
    { title: "`import … from 'node:path'`", source: "import { join } from 'node:path';", red: false },
  ];

  it.each(CASES)('$title', ({ source, red }) => {
    const violations = oracleImportViolations(oracleFile, source);
    if (red) {
      expect(violations).toEqual([
        { file: repoRelative(oracleFile), specifier: importEdges(oracleFile, source)[0].specifier, target: 'src/lib/auto-yes-state.ts' },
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

  it('a tests helper that reaches nothing in src/ is green', () => {
    const helper = join(TESTS_DIR, 'unit', 'guards', 'sample-helper.ts');
    const entry = join(TESTS_DIR, 'unit', 'guards', 'sample.oracle.ts');
    const violations = oracleImportViolations(entry, "import { helper } from './sample-helper';", (specifier) =>
      specifier === './sample-helper' ? helper : null
    , () => "import { join } from 'node:path';");
    expect(violations).toEqual([]);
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

  it('a caller of defineTableTest imports its oracle from *.oracle', () => {
    const callers = tableTestCallers(
      trackedFilesUnder('tests/**/*.ts').filter((f) => !G4_EXEMPT.has(repoRelative(f))),
      (file) => readFileSync(file, 'utf-8')
    );
    const offenders = callers.filter((caller) => {
      if (caller.oracleName === null) return true;
      const file = join(REPO_ROOT, caller.file);
      return !oracleImportedNames(file, readFileSync(file, 'utf-8')).has(caller.oracleName);
    });
    expect(offenders).toEqual([]);
  });
});
