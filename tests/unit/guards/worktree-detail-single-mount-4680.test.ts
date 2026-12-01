/**
 * Issue #4680 (the #4481 review a's P2): the two assumptions that keep P2 from
 * reaching a user, and the three token writers, pinned off the syntax tree.
 *
 * ## What this guards (and why off the syntax tree)
 *
 * #4481's review a found one P2: worktree X → Y → X with the SAME component
 * makes the toggle show X's refusal again before X is read — the component keeps
 * a per-target row and reads "the token changed" as "the parent read it again",
 * and `setAutoYesStateMap(new Map())` (useWorktreeDetailController.ts:910)
 * changes the token to `undefined`. It does not reach a user today for two
 * independent reasons, and each has a one-line tripwire:
 *
 *  - **G1** — the detail root is drawn in exactly one place, inside the
 *    `/worktrees/[id]` segment, so App Router re-keys the page when `[id]` changes
 *    and the component is made again (instead of being re-pointed to another
 *    worktree in place).
 *  - **G2** — none of the `next.config.*` files turns on Router BFCache, which
 *    would keep the previous segment's tree mounted.
 *  - **G3** — the token writers are exactly the three the table B (`#4680 P2-2`,
 *    `P2-3`) drives, counted by `{path: count}` so a second writer in an
 *    already-listed file is seen too.
 *
 * The first two are conditions the design calls out (`s14/enabler-4481-reach.md`
 * §2・§4); when one breaks, the P2 may reach a user and must be looked at, so the
 * red message names it. The judgment is made on TypeScript's syntax tree, never a
 * line regex (#4436 / #4439's lesson): comments and string literals are not uses.
 * G1 resolves every specifier that names the module — `@/…`, a relative `./…` /
 * `../…`, and an `import()` (a `next/dynamic` thunk included), and an
 * `export … from` — the same way `table-oracle-independence.test.ts` resolves an
 * edge (extensions and `index` tried), so how the import is spelled does not
 * decide the verdict.
 *
 * ## Out of range
 *
 * A name assembled from strings (`import('@/components/' + name)`), an alias
 * chain hidden behind arithmetic, a component reached through a barrel or a
 * factory that the file does not name, and a `next.config.*` that is
 * code-generated. These are deliberate disguises; this catches the accidental
 * ones. The conditions are pinned as they are at HEAD `7ece79801`.
 *
 * @vitest-environment node
 */

import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { READ_TOKEN_WRITERS } from '../components/worktree/AutoYesToggle-read-token-writers-4680.oracle';

const REPO_ROOT = process.cwd();
const PAGE = 'src/app/worktrees/[id]/page.tsx';
const DETAIL_NAME = 'WorktreeDetailRefactored';
/** The module as it sits on disk (G1 compares the resolved path to this). */
const DETAIL_FILE = 'src/components/worktree/WorktreeDetailRefactored.tsx';
const BFCACHE_FIELD = 'routerBFCache';
const SEE_P2 =
  '#4680: #4481 のレビュー a の P2（同じ部品のまま worktree を替えると、X を読む前に拒否が出し直される）を見直す。根拠 enabler-4481-reach.md';

export interface Source {
  path: string;
  text: string;
}

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

/** Tracked files matching a pathspec, repo-relative, sorted. */
export function trackedFiles(spec: string): string[] {
  return execFileSync('git', ['ls-files', '-z', '--', spec], { cwd: REPO_ROOT, encoding: 'utf-8' })
    .split('\0')
    .filter(Boolean)
    .sort();
}

/** Every tracked `src/**` file of the given extensions, read once each (a git pathspec has no `{a,b}`). */
export function readSrc(extensions: readonly string[]): Source[] {
  return extensions
    .flatMap((ext) => trackedFiles(`:(glob)src/**/*.${ext}`))
    .map((path) => ({ path, text: readFileSync(join(REPO_ROOT, path), 'utf-8') }));
}

/** Every tracked `next.config.*`, read once each. */
export function readNextConfigs(): Source[] {
  return trackedFiles('next.config.*').map((path) => ({ path, text: readFileSync(join(REPO_ROOT, path), 'utf-8') }));
}

/**
 * The file a specifier names on disk, or null: `@/…` is `src/…`, a relative
 * specifier is resolved from `fromFile`, and the extension / `index` are tried
 * (the same resolution `table-oracle-independence.test.ts` uses for an edge).
 */
export function resolveSpecifier(specifier: string, fromFile: string): string | null {
  let base: string;
  if (specifier.startsWith('@/')) base = join(REPO_ROOT, 'src', specifier.slice(2));
  else if (specifier.startsWith('.')) base = resolve(REPO_ROOT, dirname(fromFile), specifier);
  else return null;
  const emitted = /\.jsx?$/.exec(base);
  const stem = emitted ? base.slice(0, -emitted[0].length) : null;
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')];
  if (stem !== null) candidates.push(`${stem}.ts`, `${stem}.tsx`);
  for (const candidate of candidates) {
    if (/\.tsx?$/.test(candidate) && existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Whether a specifier names the detail module (by resolving it, not by its spelling). */
export function namesDetailModule(specifier: string, fromFile: string): boolean {
  return resolveSpecifier(specifier, fromFile) === join(REPO_ROOT, DETAIL_FILE);
}

/**
 * The local names a file binds for the detail module — through a static
 * `import … from`, a dynamic `import('…')` assigned to a name, or an
 * `export … from` (a re-export means the file's callers reach the module here).
 */
function detailBindings(source: Source): { names: Set<string>; namespaces: Set<string> } {
  const names = new Set<string>();
  const namespaces = new Set<string>();
  const namesIt = (specifier: string): boolean => namesDetailModule(specifier, source.path);
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && namesIt(node.moduleSpecifier.text)) {
      const clause = node.importClause;
      if (clause?.name) names.add(clause.name.text);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      else if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          // `import { WorktreeDetailRefactored as W }` — the local name is what is written.
          if ((element.propertyName ?? element.name).text === DETAIL_NAME) names.add(element.name.text);
        }
      }
      return;
    }
    // `export { … } from '…'` / `export * from '…'`: the detail module is reached here.
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      namesIt(node.moduleSpecifier.text)
    ) {
      const clause = node.exportClause;
      if (clause && ts.isNamespaceExport(clause)) namespaces.add(clause.name.text);
      else if (clause && ts.isNamedExports(clause)) {
        for (const element of clause.elements) if ((element.propertyName ?? element.name).text === DETAIL_NAME) names.add(element.name.text);
      } else names.add('*');
      return;
    }
    // `import('…')` — the module is loaded here, whatever it is assigned to
    // (a `next/dynamic` thunk, `const M = await import(…)`, a `.then`).
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      namesIt(node.arguments[0].text)
    ) {
      names.add('import()');
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(source.path, source.text));
  return { names, namespaces };
}

/**
 * G1: the files that DRAW `WorktreeDetailRefactored` — as a JSX element or as the
 * argument of `createElement` / `jsx` / `jsxs` — directly or under a local name
 * it was imported as, and the files that REACH the module for a value at all
 * (a static import, a dynamic `import()`, an `export … from`) — an alias that
 * renders it through a helper is caught by the second leg.
 */
export function detailMountSites(sources: readonly Source[]): { draws: string[]; imports: string[] } {
  const draws: string[] = [];
  const imports: string[] = [];
  for (const source of sources) {
    const { names, namespaces } = detailBindings(source);
    // A dynamic `import()` or an `export … from` names the module but binds no
    // local JSX name; it still reaches it for a value.
    if (names.size > 0 || namespaces.size > 0) imports.push(source.path);

    const isDetailTag = (name: ts.JsxTagNameExpression): boolean => {
      if (ts.isIdentifier(name)) return names.has(name.text);
      // `<M.WorktreeDetailRefactored />` when `M` is a namespace import of the module.
      return ts.isPropertyAccessExpression(name) && ts.isIdentifier(name.expression) && namespaces.has(name.expression.text) && name.name.text === DETAIL_NAME;
    };
    const isDetailCall = (call: ts.CallExpression): boolean => {
      const callee = call.expression;
      const calleeName =
        ts.isIdentifier(callee) ? callee.text
        : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) ? callee.expression.text
        : null;
      // React.createElement(WorktreeDetailRefactored) / jsx(WorktreeDetailRefactored) / jsxs(…).
      if (calleeName === 'createElement' || calleeName === 'jsx' || calleeName === 'jsxs') {
        const [first] = call.arguments;
        if (first && ts.isIdentifier(first) && names.has(first.text)) return true;
        if (first && ts.isPropertyAccessExpression(first) && ts.isIdentifier(first.expression) && namespaces.has(first.expression.text) && first.name.text === DETAIL_NAME) return true;
      }
      return false;
    };

    let drawn = false;
    const visit = (node: ts.Node): void => {
      if (ts.isJsxSelfClosingElement(node) && isDetailTag(node.tagName)) drawn = true;
      else if (ts.isJsxOpeningElement(node) && isDetailTag(node.tagName)) drawn = true;
      else if (ts.isCallExpression(node) && isDetailCall(node)) drawn = true;
      ts.forEachChild(node, visit);
    };
    visit(parse(source.path, source.text));
    if (drawn) draws.push(source.path);
  }
  return { draws, imports };
}

/** Whether a property name chain (Identifier, string, computed) spells `wanted`. */
function namesProperty(name: ts.PropertyName | ts.Expression, wanted: string): boolean {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text === wanted;
  if (ts.isComputedPropertyName(name)) return namesProperty(name.expression, wanted);
  // An element access `x['prop']` names the property its argument spells; the
  // object it reads is not part of the name.
  if (ts.isElementAccessExpression(name)) {
    const arg = name.argumentExpression;
    return (ts.isStringLiteral(arg) || ts.isIdentifier(arg)) && arg.text === wanted;
  }
  return false;
}

/**
 * G2: every place in a `next.config.*` source that SETS `routerBFCache` — an
 * object property (plain, quoted or computed) or an assignment whose LEFT names
 * it (`x.routerBFCache = true` / `x['routerBFCache'] = true`) — since any of them
 * could enable it. Reading the field elsewhere is not a setting. Comments are
 * not uses (the syntax tree has none).
 */
export function bfcacheSettings(sources: readonly Source[]): string[] {
  const found: string[] = [];
  for (const source of sources) {
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && namesProperty(node.name, BFCACHE_FIELD)) {
        found.push(`${source.path}: ${node.name.getText()}`);
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left)) &&
        namesProperty(
          ts.isPropertyAccessExpression(node.left) ? node.left.name : node.left.argumentExpression,
          BFCACHE_FIELD,
        )
      ) {
        found.push(`${source.path}: ${node.left.getText()}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(source.path, source.text));
  }
  return found;
}

/** How many times each file WRITES a property named `readToken` (shorthand, named, computed, assigned). */
export function readTokenWriterCells(sources: readonly Source[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const source of sources) {
    let count = 0;
    const visit = (node: ts.Node): void => {
      // `{ …, readToken }` — a shorthand property names itself.
      if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'readToken') count += 1;
      // `{ readToken: x }` and `{ 'readToken': x }` — a value into the property.
      else if (ts.isPropertyAssignment(node) && namesProperty(node.name, 'readToken')) count += 1;
      // `x.readToken = y` / `x['readToken'] = y` — an assignment whose LEFT
      // names the property. A bare `readToken = y` names a local, not a property.
      else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left)) &&
        namesProperty(
          ts.isPropertyAccessExpression(node.left) ? node.left.name : node.left.argumentExpression,
          'readToken',
        )
      ) {
        count += 1;
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(source.path, source.text));
    if (count > 0) counts[source.path] = (counts[source.path] ?? 0) + count;
  }
  return counts;
}

/** G1's claim against the repository's `src/**\/*.tsx`. */
function judgeSingleMount(sources: readonly Source[]): string[] {
  const { draws, imports } = detailMountSites(sources);
  const problems: string[] = [];
  if (!draws.includes(PAGE) || draws.length !== 1) {
    problems.push(`G1: the files drawing <${DETAIL_NAME}> are not exactly {${PAGE}}: ${JSON.stringify(draws)}. ${SEE_P2}`);
  }
  if (!imports.includes(PAGE) || imports.length !== 1) {
    problems.push(`G1: the files reaching ${DETAIL_FILE} for a value are not exactly {${PAGE}}: ${JSON.stringify(imports)}. ${SEE_P2}`);
  }
  return problems;
}

/** G2's claim against every `next.config.*`. */
function judgeNoBFCache(configs: readonly Source[]): string[] {
  if (configs.length === 0) {
    return [`G2: no next.config.* is tracked (a read of 0 is red). ${SEE_P2}`];
  }
  const settings = bfcacheSettings(configs);
  if (settings.length > 0) {
    return [
      `G2: a next.config.* sets ${BFCACHE_FIELD} (${settings.join(', ')}). ${SEE_P2} ` +
        'next のメジャーを上げる時に、BFCache を有効にする口を見直す（15.5.28 では `experimental.routerBFCache` だけ）',
    ];
  }
  return [];
}

/** G3's claim against `src/**`. */
function judgeWriters(sources: readonly Source[]): string[] {
  const found = readTokenWriterCells(sources);
  const expected: Record<string, number> = {};
  for (const writer of READ_TOKEN_WRITERS) expected[writer.path] = 1;
  const problems: string[] = [];
  for (const [path, count] of Object.entries(found)) {
    const want = expected[path];
    if (want === undefined) problems.push(`G3: a file not among table B's writers writes \`readToken\`: ${path} (${count}). 表 B の writer に足す`);
    else if (count !== want) problems.push(`G3: ${path} writes \`readToken\` ${count} times, the table's writer list says ${want}. 表 B の writer に足す`);
  }
  for (const path of Object.keys(expected)) {
    if (found[path] === undefined) problems.push(`G3: ${path} writes no \`readToken\`, but it is on table B's writer list. 表 B の writer に足す`);
  }
  return problems;
}

const SOURCE = (path: string, text: string): Source => ({ path, text });

describe('[#4680] the judge is not blind: fixed sources held in memory go red before the tree is looked at', () => {
  it('G1: a second <WorktreeDetailRefactored /> is red; the real one is not', () => {
    const one = SOURCE(PAGE, `import { WorktreeDetailRefactored } from '@/components/worktree/WorktreeDetailRefactored';\nexport default function P() { return <WorktreeDetailRefactored worktreeId="x" />; }`);
    expect(judgeSingleMount([one])).toEqual([]);
    const two = SOURCE('src/app/other/page.tsx', `import { WorktreeDetailRefactored } from '@/components/worktree/WorktreeDetailRefactored';\nexport default function Q() { return <WorktreeDetailRefactored worktreeId="y" />; }`);
    expect(judgeSingleMount([one, two]).join('\n')).toContain('G1: the files drawing');
  });

  it('G1: a renamed import, createElement, a namespace and a bare import-for-a-value are all seen', () => {
    const cases: readonly string[] = [
      `import { ${DETAIL_NAME} as W } from '@/components/worktree/WorktreeDetailRefactored';\nexport default function P() { return <W worktreeId="x" />; }`,
      `import { ${DETAIL_NAME} } from '@/components/worktree/WorktreeDetailRefactored';\nconst React = { createElement: (...a: unknown[]) => a };\nexport default function P() { return React.createElement(${DETAIL_NAME}, { worktreeId: 'x' }); }`,
      `import * as M from '@/components/worktree/WorktreeDetailRefactored';\nexport default function P() { return <M.${DETAIL_NAME} worktreeId="x" />; }`,
      `import { ${DETAIL_NAME} } from '@/components/worktree/WorktreeDetailRefactored';\nexport const render = () => ${DETAIL_NAME};`,
    ];
    for (const text of cases) {
      const extra = SOURCE('src/app/other/page.tsx', text);
      expect(judgeSingleMount([SOURCE(PAGE, `import { ${DETAIL_NAME} } from '@/components/worktree/WorktreeDetailRefactored';\nexport default function P() { return <${DETAIL_NAME} worktreeId="x" />; }`), extra]).join('\n'), text).toContain('G1');
    }
  });

  it('G1: a RELATIVE import of the module that draws it is red (the specifier is resolved, not compared as text)', () => {
    // A SECOND drawing site cannot hide by spelling the import relatively: from
    // `src/components/worktree/` it is `./WorktreeDetailRefactored`, and from the
    // page's segment three levels up. Both resolve to the same file.
    const page = SOURCE(PAGE, `import { ${DETAIL_NAME} } from '@/components/worktree/WorktreeDetailRefactored';\nexport default function P() { return <${DETAIL_NAME} worktreeId="x" />; }`);
    const sibling = SOURCE(
      'src/components/worktree/Sibling.tsx',
      `import { ${DETAIL_NAME} as W } from './WorktreeDetailRefactored';\nexport default function Q() { return <W worktreeId="y" />; }`,
    );
    const upAndOver = SOURCE(
      'src/app/worktrees/[id]/SomeView.tsx',
      `import { ${DETAIL_NAME} as V } from '../../../components/worktree/WorktreeDetailRefactored';\nexport default function R() { return <V worktreeId="z" />; }`,
    );
    for (const second of [sibling, upAndOver]) {
      expect(judgeSingleMount([page, second]).join('\n'), second.path).toContain('G1: the files drawing');
      expect(judgeSingleMount([page, second]).join('\n'), second.path).toContain('G1: the files reaching');
    }
  });

  it('G1: a next/dynamic thunk that import()s the module is red (dynamic import counts as the value reach)', () => {
    const dynamicPage = SOURCE(
      'src/app/other/page.tsx',
      `const W = dynamic(() => import('@/components/worktree/WorktreeDetailRefactored').then((m) => m.${DETAIL_NAME}));\nexport default function P() { return <W worktreeId="x" />; }`,
    );
    expect(judgeSingleMount([SOURCE(PAGE, `import { ${DETAIL_NAME} } from '@/components/worktree/WorktreeDetailRefactored';\nexport default function P() { return <${DETAIL_NAME} worktreeId="x" />; }`), dynamicPage]).join('\n')).toContain('G1: the files reaching');
    // And a re-export of the module from another file reaches it too.
    const reexport = SOURCE('src/components/worktree/index.ts', `export { ${DETAIL_NAME} } from './WorktreeDetailRefactored';`);
    expect(judgeSingleMount([SOURCE(PAGE, `import { ${DETAIL_NAME} } from '@/components/worktree/WorktreeDetailRefactored';\nexport default function P() { return <${DETAIL_NAME} worktreeId="x" />; }`), reexport]).join('\n')).toContain('G1: the files reaching');
  });

  it('G1: the detail name in a comment, a string, or another module with the same basename is not a site', () => {
    const quiet = SOURCE(
      'src/app/other/page.tsx',
      `// <${DETAIL_NAME} /> is drawn by the page\n/** ${DETAIL_NAME} */\nconst label = '<${DETAIL_NAME}>';\nimport '@/components/worktree/WorktreeDetailRefactoredElsewhere';\nexport const a = label;`,
    );
    expect(judgeSingleMount([SOURCE(PAGE, `import { ${DETAIL_NAME} } from '@/components/worktree/WorktreeDetailRefactored';\nexport default function P() { return <${DETAIL_NAME} worktreeId="x" />; }`), quiet])).toEqual([]);
  });

  it('G2: routerBFCache is red as a property, a quoted key, a computed key and an assignment', () => {
    const real = SOURCE('next.config.js', 'const c = { experimental: { serverActions: {} } };\nmodule.exports = c;');
    expect(judgeNoBFCache([real])).toEqual([]);
    for (const text of [
      'const c = { experimental: { routerBFCache: true } };',
      "const c = { experimental: { 'routerBFCache': true } };",
      "const c = { experimental: { ['routerBFCache']: true } };",
      'const c = { experimental: {} }; c.experimental.routerBFCache = true;',
      "const c = { experimental: {} }; c.experimental['routerBFCache'] = true;",
    ]) {
      expect(judgeNoBFCache([SOURCE('next.config.js', text)]).join('\n'), text).toContain('G2');
    }
  });

  it('G2: reading the field is green; no next.config at all is red', () => {
    expect(judgeNoBFCache([SOURCE('next.config.js', 'const v = process.env.NEXT_ROUTER_BF_CACHE;')])).toEqual([]);
    expect(judgeNoBFCache([]).join('\n')).toContain('G2');
  });

  it('G2: an .mjs config that sets routerBFCache is red too (every next.config.* is judged)', () => {
    expect(
      judgeNoBFCache([
        SOURCE('next.config.js', 'const c = { experimental: { serverActions: {} } };'),
        SOURCE('next.config.mjs', 'export default { experimental: { routerBFCache: true } };'),
      ]).join('\n'),
    ).toContain('G2');
  });

  it('G3: a fourth writer, a shorthand, a second write in a listed file and an assignment are all red', () => {
    const writer = (id: string): Source =>
      SOURCE(`src/components/x/${id}.tsx`, `export const f = () => ({ readToken: 1 });`);
    const three = READ_TOKEN_WRITERS.map((w) => SOURCE(w.path, 'export const f = () => ({ readToken: 1 });'));
    expect(judgeWriters(three)).toEqual([]);
    expect(judgeWriters([...three, writer('fourth')]).join('\n')).toContain('G3');
    // The existing three keep a named property; swap one to the shorthand.
    expect(judgeWriters(three.map((s, i) => (i === 0 ? SOURCE(s.path, 'export const f = (readToken: unknown) => ({ readToken });') : s)))).toEqual([]);
    // A FOURTH file that writes the shorthand (the design E3 shape) is red.
    expect(
      judgeWriters([...three, SOURCE('src/components/x/shorthand.tsx', 'export const f = (readToken: unknown) => ({ readToken });')]).join('\n'),
    ).toContain('G3');
    expect(judgeWriters([...three, SOURCE(three[0].path, 'export const g = () => ({ readToken: 2 });')]).join('\n')).toContain('G3');
    expect(judgeWriters([...three, SOURCE('src/components/x/assigned.tsx', 'export const g = (o: any) => { o.readToken = 2; };')]).join('\n')).toContain('G3');
    // A bare local assignment (`readToken = x`) is not a property write.
    expect(judgeWriters([...three, SOURCE('src/components/x/local.tsx', 'let readToken = 0; readToken = 1;')])).toEqual([]);
  });
});

describe('[#4680] the repository satisfies the three assumptions (the false alarm goes red first)', () => {
  it('G1: <WorktreeDetailRefactored> is drawn in exactly one place, and reached for a value in exactly one', () => {
    expect(judgeSingleMount(readSrc(['tsx']))).toEqual([]);
  });

  it('G2: no tracked next.config.* sets routerBFCache', () => {
    const configs = readNextConfigs();
    expect(configs.map((c) => c.path)).toEqual(['next.config.js']);
    expect(judgeNoBFCache(configs)).toEqual([]);
  });

  it('G3: the read-token writers of src/** are exactly table B\'s three, once each', () => {
    expect(judgeWriters(readSrc(['ts', 'tsx']))).toEqual([]);
  });
});
