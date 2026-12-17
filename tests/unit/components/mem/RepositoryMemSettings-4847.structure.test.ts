/**
 * Issue #4847 (structure, secondary): the points where a server answer silently replaces
 * the draft (the rules/features on the screen) are counted in the source, 3 → 0.
 *
 * - Which answers keep and which follow the draft (the clean/dirty split) is guarded by the
 *   table's rows (the behaviour) in `RepositoryMemSettings-4847.test.tsx`, not here.
 * - The range is a reference added by mistake; a deliberate obfuscation is out of range.
 *
 * The source is read as a TypeScript AST (no regex counting). Every reference of the two
 * setters of the draft, `setRules` and `setFeatures` (not only as a callee: an alias or an
 * argument counts too), must sit in an allowed enclosing function:
 *   (a) a person's operation: a JSX `onChange` / `onClick` attribute (except the band's
 *       "keep the draft" button, which does not touch the draft), `updateRule`, `moveRule`;
 *   (b) the one function that lines the draft up with B (or the answer): `alignDraft`. It is
 *       referenced at most 4 times, only from `load` (the first read), `settle` (the answer)
 *       and the band's "read the server's" button's `onClick`.
 * Any other function that references a setter is a copy (each of its references counts).
 * `updateRule` and `moveRule` themselves are referenced only from a person's operation (a JSX
 * `onChange` / `onClick` attribute, not the band's "keep the draft" button): a reference anywhere
 * else is a copy too (r1, review P2-6).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { describe, it, expect, afterEach } from 'vitest';

const SOURCE_PATH = path.resolve(__dirname, '../../../../src/components/mem/RepositoryMemSettings.tsx');
const SETTERS = ['setRules', 'setFeatures'] as const;
const ALIGN = 'alignDraft';
const ALIGN_MAX_REFS = 4;
const ALIGN_CALLERS = new Set(['load', 'settle']);
const USER_FUNCTIONS = new Set(['updateRule', 'moveRule']);
const HOOKS_WITH_DEPS = new Set(['useCallback', 'useEffect', 'useMemo', 'useLayoutEffect']);

interface Enclosure {
  /** A named function (`const x = ...` / `useCallback` / a declaration), or a JSX attribute. */
  kind: 'named' | 'jsx' | 'none';
  name: string;
  testId: string;
}

export interface StructureReport {
  declarations: Record<string, number>;
  userRefs: Record<string, number>;
  alignHasBoth: boolean;
  alignRefs: number;
  /** The points that silently replace the draft (each with where it is). */
  copies: string[];
}

const isFunctionLike = (node: ts.Node): node is ts.SignatureDeclaration =>
  ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node);

function jsxTestId(attribute: ts.JsxAttribute): string {
  const attributes = attribute.parent;
  for (const property of attributes.properties) {
    if (ts.isJsxAttribute(property) && property.name.getText() === 'data-testid' && property.initializer) {
      return property.initializer.getText();
    }
  }
  return '';
}

/** The nearest enclosing function that has a name (an anonymous callback is looked through). */
function enclosureOf(node: ts.Node): Enclosure {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (isFunctionLike(current)) {
      if (ts.isFunctionDeclaration(current) && current.name) return { kind: 'named', name: current.name.text, testId: '' };
      const parent = current.parent;
      if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return { kind: 'named', name: parent.name.text, testId: '' };
      if (ts.isCallExpression(parent) && ts.isVariableDeclaration(parent.parent) && ts.isIdentifier(parent.parent.name)) {
        return { kind: 'named', name: parent.parent.name.text, testId: '' };
      }
      if (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent)) {
        return { kind: 'jsx', name: parent.parent.name.getText(), testId: jsxTestId(parent.parent) };
      }
    }
    current = current.parent;
  }
  return { kind: 'none', name: '(top level)', testId: '' };
}

const label = (e: Enclosure) => (e.kind === 'jsx' ? `JSX ${e.name} ${e.testId || '(no testid)'}` : e.name);

function isUseStateDeclaration(id: ts.Identifier): boolean {
  const element = id.parent;
  if (!ts.isBindingElement(element) || !ts.isArrayBindingPattern(element.parent)) return false;
  const declaration = element.parent.parent;
  return (
    ts.isVariableDeclaration(declaration) &&
    !!declaration.initializer &&
    ts.isCallExpression(declaration.initializer) &&
    declaration.initializer.expression.getText().replace(/^React\./, '') === 'useState'
  );
}

/** A reference inside a hook's deps array (`useCallback(fn, [x])`) is not a use. */
function isInDeps(id: ts.Identifier): boolean {
  const array = id.parent;
  if (!ts.isArrayLiteralExpression(array)) return false;
  const call = array.parent;
  return ts.isCallExpression(call) && call.arguments[1] === array && HOOKS_WITH_DEPS.has(call.expression.getText().replace(/^React\./, ''));
}

const isDeclarationName = (id: ts.Identifier) =>
  (ts.isVariableDeclaration(id.parent) || ts.isFunctionDeclaration(id.parent)) && id.parent.name === id;

export function analyze(source: string): StructureReport {
  const file = ts.createSourceFile('RepositoryMemSettings.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const identifiers: ts.Identifier[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node)) identifiers.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);

  const report: StructureReport = { declarations: {}, userRefs: {}, alignHasBoth: false, alignRefs: 0, copies: [] };
  const alignSetters = new Set<string>();
  /** Other functions that reference a setter (wrappers): each of their uses is a copy. */
  const wrappers = new Set<string>();
  for (const setter of SETTERS) {
    report.declarations[setter] = 0;
    report.userRefs[setter] = 0;
  }

  for (const id of identifiers) {
    const setter = SETTERS.find((name) => name === id.text);
    if (!setter) continue;
    if (isUseStateDeclaration(id)) {
      report.declarations[setter] += 1;
      continue;
    }
    if (isInDeps(id)) continue;
    const where = enclosureOf(id);
    const line = file.getLineAndCharacterOfPosition(id.getStart()).line + 1;
    if (where.kind === 'jsx' && (where.name === 'onChange' || where.name === 'onClick') && !where.testId.includes('conflict-keep')) {
      report.userRefs[setter] += 1;
    } else if (where.kind === 'named' && USER_FUNCTIONS.has(where.name)) {
      report.userRefs[setter] += 1;
    } else if (where.kind === 'named' && where.name === ALIGN) {
      alignSetters.add(setter);
    } else if (where.kind === 'named') {
      wrappers.add(where.name);
    } else {
      report.copies.push(`${setter} in ${label(where)} (line ${line})`);
    }
  }
  report.alignHasBoth = SETTERS.every((setter) => alignSetters.has(setter));

  for (const id of identifiers) {
    if (isDeclarationName(id) || isInDeps(id)) continue;
    const line = file.getLineAndCharacterOfPosition(id.getStart()).line + 1;
    if (id.text === ALIGN) {
      report.alignRefs += 1;
      const where = enclosureOf(id);
      const allowed =
        (where.kind === 'named' && ALIGN_CALLERS.has(where.name)) ||
        (where.kind === 'jsx' && where.name === 'onClick' && where.testId.includes('conflict-load'));
      if (!allowed) report.copies.push(`${ALIGN} in ${label(where)} (line ${line})`);
    } else if (USER_FUNCTIONS.has(id.text)) {
      const where = enclosureOf(id);
      const allowed = where.kind === 'jsx' && (where.name === 'onChange' || where.name === 'onClick') && !where.testId.includes('conflict-keep');
      if (!allowed) report.copies.push(`${id.text} (a person's operation) in ${label(where)} (line ${line})`);
    } else if (wrappers.has(id.text)) {
      report.copies.push(`${id.text} (sets the draft) in ${label(enclosureOf(id))} (line ${line})`);
    }
  }
  // A wrapper never called still sets the draft from somewhere: count it once.
  for (const wrapper of wrappers) {
    if (!report.copies.some((copy) => copy.startsWith(`${wrapper} (sets the draft)`))) report.copies.push(`${wrapper} (sets the draft, uncalled)`);
  }
  if (report.alignRefs > ALIGN_MAX_REFS) report.copies.push(`${ALIGN} referenced ${report.alignRefs} times (> ${ALIGN_MAX_REFS})`);
  return report;
}

/** The real source passes: found, and no copy. */
function expectClean(report: StructureReport) {
  expect(report.declarations).toEqual({ setRules: 1, setFeatures: 1 });
  // updateRule, moveRule, the rule's ×, the add-rule button / the checkbox.
  expect(report.userRefs.setRules).toBeGreaterThanOrEqual(4);
  expect(report.userRefs.setFeatures).toBeGreaterThanOrEqual(1);
  expect(report.alignHasBoth).toBe(true);
  expect(report.alignRefs).toBeGreaterThanOrEqual(1);
  expect(report.copies).toEqual([]);
}

const realSource = () => fs.readFileSync(SOURCE_PATH, 'utf8');

/** The real source with one change (the repository's file is not touched). */
function mutated(anchor: string, insert: string): string {
  const source = realSource();
  expect(source.split(anchor)).toHaveLength(2);
  return source.replace(anchor, `${anchor}\n${insert}\n`);
}

let tempDir: string | null = null;
afterEach(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
});

/** Each control is written under os.tmpdir() and read back, as the real file is. */
function throughTempFile(source: string): StructureReport {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-settings-4847-'));
  const file = path.join(tempDir, 'RepositoryMemSettings.tsx');
  fs.writeFileSync(file, source);
  return analyze(fs.readFileSync(file, 'utf8'));
}

describe('[#4847] the draft is replaced by an answer only through alignDraft (copies 3 → 0)', () => {
  it('the real source: setRules / setFeatures are found, and no copy', () => {
    expectClean(analyze(realSource()));
  });

  it('negative ①: setRules(result.settings.rules) added in the success branch is a copy', () => {
    const report = throughTempFile(mutated("setSaveState('saved');", 'setRules(result.settings.rules);'));
    expect(report.copies.length).toBeGreaterThan(0);
    expect(report.copies.join('\n')).toMatch(/settle/);
  });

  it('negative ②: alignDraft called from addOverride (the A2 side) is a copy', () => {
    const report = throughTempFile(
      mutated('const addOverride = useCallback(async () => {', `${ALIGN}({ rules: [], features: { injectOnStart: false, promptOnEvents: false, popup: false } });`)
    );
    expect(report.copies.join('\n')).toMatch(/alignDraft in addOverride/);
  });

  it('negative ④ (r1): updateRule(...) added in the success branch is a copy', () => {
    const report = throughTempFile(mutated("setSaveState('saved');", 'updateRule(0, { pattern: result.settings.rules[0].pattern });'));
    expect(report.copies.join('\n')).toMatch(/updateRule \(a person's operation\) in settle/);
  });

  it('negative ⑤ (r1): moveRule(0, 1) added in the success branch is a copy', () => {
    const report = throughTempFile(mutated("setSaveState('saved');", 'moveRule(0, 1);'));
    expect(report.copies.join('\n')).toMatch(/moveRule \(a person's operation\) in settle/);
  });

  it('negative ③: an alias (const put = setRules; put(...)) is a copy', () => {
    const report = throughTempFile(mutated("setSaveState('saved');", 'const put = setRules;\nput(result.settings.rules);'));
    expect(report.copies.join('\n')).toMatch(/settle/);
  });
});
