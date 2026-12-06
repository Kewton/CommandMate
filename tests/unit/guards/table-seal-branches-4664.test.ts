/**
 * precheck.mjs and merge-pr.mjs do not decide the seal from `acts` or `verdict` (Issue #4664 PR-2b α;
 * r6.5 T2, I7, and the rule table C1・C2 of the brief).
 *
 * - C2・C7: the files held here are listed literally: precheck.mjs and merge-pr.mjs (α), and
 *   publish-pr.mjs, pr-common.mjs, table-permit.mjs (β, K4).
 * - T2・C2: neither file reads a property `acts` or `verdict`, nor `<x>.write.kind` (the seal's kind),
 *   by access or by destructuring (`const { verdict, acts } = x.judged`, `const { kind } = x.write`,
 *   `const { write: { kind } } = x`):
 *   whether a seal is written, removed, allowed or stops step 4 is table-seal.mjs's (sealFor,
 *   sealAllows, sealStep4, applySeal). Read from TypeScript's syntax tree, never a line regex.
 * - C1: merge-pr.mjs names none of sealFor, sealAllows, judgeFacts (step 4 judges nothing: Q3).
 * - C7 (β, K7): merge-pr, publish-pr, pr-common and table-permit name none of sealFor, sealAllows,
 *   judgeFacts, actsOf; sealGate is named by table-permit.mjs only (and defined in table-seal.mjs),
 *   sealStep4 by merge-pr.mjs only. Among every .mjs of scripts/orchestrate, actsOf is called in
 *   table-judge.mjs and, once, in table-seal.mjs — inside sealGate's body, in the branch of an `if`
 *   whose condition is `<x>.state === 'absent'` (Q3's one exception). sealGate's body names none of
 *   judgeFacts, sealFor, sealAllows. The identifier `actsOf` is counted anywhere outside an import
 *   (a destructured binding counts); a way in that never spells it — a renamed import, a re-export,
 *   a namespace with a computed key, an import() or require of a built specifier — is counted by the
 *   ways (edges) between the modules instead: every import, export-from, import(), require and
 *   eval-like call of each .mjs is compared whole with EXPECTED_EDGES (β fix, P2-1), and
 *   table-judge.mjs is imported by contract, table-contract, table-read and table-seal only.
 * - I7: precheck.mjs reads the table's input in one place (one call of readTableInput), and the judge
 *   takes facts alone (judgeFacts has one parameter).
 *
 * Negative controls: a copy of each file with one branch on the judgement added, and a copy of
 * merge-pr.mjs that calls sealFor, are red (written under os.tmpdir() and removed after each test).
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { judgeFacts } from '../../../scripts/orchestrate/table-judge.mjs';

const REPO_ROOT = path.resolve(__dirname, '../../..');
/** C2・C7 (β, K4): the files held to the rule, literally. */
const TARGETS = [
  'scripts/orchestrate/precheck.mjs',
  'scripts/orchestrate/merge-pr.mjs',
  'scripts/orchestrate/publish-pr.mjs',
  'scripts/orchestrate/pr-common.mjs',
  'scripts/orchestrate/table-permit.mjs',
];
const JUDGEMENT = new Set(['acts', 'verdict']);
const NOT_IN_MERGE_PR = new Set(['sealFor', 'sealAllows', 'judgeFacts']);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function parse(file: string, text = fs.readFileSync(file, 'utf8')) {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}

const nameOf = (node: ts.Node): string | null => {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return null;
};

/** The property a binding element takes: `{ key: x }` → key, `{ key }` → key, else null. */
const keyOf = (element: ts.BindingElement): string | null => {
  const key = element.propertyName ?? element.name;
  if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) return key.text;
  return null;
};

/** Whether a binding pattern destructures a `write`: `{ … } = <x>.write` or `{ write: { … } } = <x>`. */
const destructuresWrite = (pattern: ts.ObjectBindingPattern): boolean => {
  const parent = pattern.parent;
  if (ts.isBindingElement(parent)) return keyOf(parent) === 'write';
  if (ts.isVariableDeclaration(parent) && parent.initializer) return nameOf(parent.initializer) === 'write';
  if (ts.isParameter(parent) && parent.initializer) return nameOf(parent.initializer) === 'write';
  return false;
};

/** Each place `source` reads a judgement: `.acts`, `.verdict`, `<x>.write.kind`, by access or destructuring. */
function judgementReads(source: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = keyOf(node);
      if (key !== null && (JUDGEMENT.has(key) || (key === 'kind' && destructuresWrite(node.parent)))) {
        found.push(`${source.fileName}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} { ${node.getText()} }`);
      }
    }
    const name = nameOf(node);
    if (name !== null) {
      const inner = (node as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression;
      if (JUDGEMENT.has(name) || (name === 'kind' && nameOf(inner) === 'write')) {
        found.push(`${source.fileName}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.getText()}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Each identifier of `names` in `source` (imports, calls, references). */
function identifiers(source: ts.SourceFile, names: Set<string>): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && names.has(node.text)) found.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function calls(source: ts.SourceFile, callee: string): number {
  let count = 0;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === callee) count += 1;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return count;
}

function copyWith(file: string, edit: (text: string) => string): ts.SourceFile {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-table-branches-4664-'));
  dirs.push(dir);
  const target = path.join(dir, path.basename(file));
  fs.writeFileSync(target, edit(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')));
  return parse(target);
}

describe('C2・T2: no branch on the judgement in precheck.mjs and merge-pr.mjs', () => {
  it('the files held are precheck.mjs, merge-pr.mjs, publish-pr.mjs, pr-common.mjs and table-permit.mjs', () => {
    expect(TARGETS).toEqual([
      'scripts/orchestrate/precheck.mjs',
      'scripts/orchestrate/merge-pr.mjs',
      'scripts/orchestrate/publish-pr.mjs',
      'scripts/orchestrate/pr-common.mjs',
      'scripts/orchestrate/table-permit.mjs',
    ]);
    for (const file of TARGETS) expect(fs.existsSync(path.join(REPO_ROOT, file))).toBe(true);
  });

  for (const file of TARGETS) {
    it(`${file} reads no .acts / .verdict / .write.kind`, () => {
      expect(judgementReads(parse(path.join(REPO_ROOT, file)))).toEqual([]);
    });
  }

  const added: Array<[string, string]> = [
    ['if (x.judged.verdict === \'fail\') {}', 'a verdict'],
    ['const y = x.judged.acts === false ? 1 : 0;', 'acts'],
    ['if (x.write.kind === \'accept\') {}', 'the seal\'s kind'],
    ['if (x[\'write\'][\'kind\'] === \'reject\') {}', 'the seal\'s kind by element access'],
    ['const { verdict: v } = x.judged; if (v === \'fail\') {}', 'a verdict by destructuring'],
    ['const { acts } = x.judged; if (acts) {}', 'acts by destructuring'],
    ['const { kind } = x.write; if (kind === \'delete\') {}', 'the seal\'s kind by destructuring'],
    ['const { write: { kind: k } } = x; if (k === \'accept\') {}', 'the seal\'s kind by nested destructuring'],
  ];
  for (const file of TARGETS) {
    for (const [line, what] of added) {
      it(`negative control: a copy of ${path.basename(file)} with a branch on ${what} is red`, () => {
        const copy = copyWith(file, (text) => `${text}\nfunction added(x) {\n  ${line}\n}\n`);
        expect(judgementReads(copy)).toHaveLength(1);
      });
    }
  }
});

describe('P3-2: the destructuring check counts what it should and no more', () => {
  it('a `kind` destructured from something that is not the seal\'s write is not counted (no false red)', () => {
    const copy = copyWith('scripts/orchestrate/precheck.mjs', (text) => `${text}\nfunction added(x) {\n  const { kind } = x.options;\n  return kind;\n}\n`);
    expect(judgementReads(copy)).toEqual([]);
  });
});

describe('C1: merge-pr.mjs step 4 judges nothing', () => {
  it('merge-pr.mjs names none of sealFor, sealAllows, judgeFacts', () => {
    expect(identifiers(parse(path.join(REPO_ROOT, 'scripts/orchestrate/merge-pr.mjs')), NOT_IN_MERGE_PR)).toEqual([]);
  });

  it('negative control: a copy that imports and calls sealFor is red', () => {
    const copy = copyWith('scripts/orchestrate/merge-pr.mjs', (text) => `import { sealFor } from './table-seal.mjs';\n${text}\nsealFor({});\n`);
    expect(identifiers(copy, NOT_IN_MERGE_PR)).toEqual(['sealFor', 'sealFor']);
  });
});

describe('I7: one read of the input in precheck.mjs, and the judge takes facts alone', () => {
  it('precheck.mjs calls readTableInput once', () => {
    expect(calls(parse(path.join(REPO_ROOT, 'scripts/orchestrate/precheck.mjs')), 'readTableInput')).toBe(1);
  });

  it('judgeFacts has one parameter (facts): no run, no worktree', () => {
    expect(judgeFacts.length).toBe(1);
  });
});

// ----------------------------------------------------------------------------- C7 (β, K7)

const ORCH = path.join(REPO_ROOT, 'scripts/orchestrate');
const CALLERS = ['merge-pr.mjs', 'publish-pr.mjs', 'pr-common.mjs', 'table-permit.mjs'];
/** C7: what the callers never name (a new set; NOT_IN_MERGE_PR above is α's and stays). */
const NOT_IN_CALLERS = new Set(['sealFor', 'sealAllows', 'judgeFacts', 'actsOf']);

const lineOf = (source: ts.SourceFile, node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
const inImport = (node: ts.Node): boolean => {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) return true;
  return false;
};

/** Each use of `name` outside an import / export clause and its own declaration's name. */
function uses(source: ts.SourceFile, name: string): ts.Identifier[] {
  const found: ts.Identifier[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && node.text === name && !inImport(node)) {
      const parent = node.parent;
      if (!(ts.isFunctionDeclaration(parent) && parent.name === node)) found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The function declaration `name` of `source`. */
function fnNamed(source: ts.SourceFile, name: string): ts.FunctionDeclaration | null {
  let found: ts.FunctionDeclaration | null = null;
  source.forEachChild((node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
  });
  return found;
}

/** Whether `node` is in the then-branch of an `if (<x>.state === 'absent')` that is inside `fn`. */
function underAbsentBranch(node: ts.Node, fn: ts.Node): boolean {
  for (let child: ts.Node = node, p: ts.Node | undefined = node.parent; p && child !== fn; child = p, p = p.parent) {
    if (ts.isIfStatement(p) && p.thenStatement === child) {
      const c = p.expression;
      if (
        ts.isBinaryExpression(c) &&
        c.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
        ts.isPropertyAccessExpression(c.left) &&
        c.left.name.text === 'state' &&
        ts.isStringLiteralLike(c.right) &&
        c.right.text === 'absent'
      ) {
        return true;
      }
    }
  }
  return false;
}
const within = (node: ts.Node, outer: ts.Node) => node.getStart() >= outer.getStart() && node.getEnd() <= outer.getEnd();

/** C7's findings over the given sources (file name → source); empty when the rule holds. */
function c7Findings(sources: Map<string, ts.SourceFile>): string[] {
  const out: string[] = [];
  for (const name of CALLERS) {
    const source = sources.get(name);
    if (!source) {
      out.push(`${name}: missing`);
      continue;
    }
    for (const id of NOT_IN_CALLERS) for (const node of uses(source, id)) out.push(`${name}:${lineOf(source, node)} names ${id}`);
  }
  for (const [name, source] of sources) {
    if (name !== 'table-permit.mjs' && name !== 'table-seal.mjs') for (const node of uses(source, 'sealGate')) out.push(`${name}:${lineOf(source, node)} names sealGate`);
    if (name !== 'merge-pr.mjs' && name !== 'table-seal.mjs') for (const node of uses(source, 'sealStep4')) out.push(`${name}:${lineOf(source, node)} names sealStep4`);
    // The callers' actsOf is counted above (NOT_IN_CALLERS); table-judge.mjs defines it.
    if (name === 'table-judge.mjs' || CALLERS.includes(name)) continue;
    const acts = uses(source, 'actsOf');
    if (name !== 'table-seal.mjs') {
      for (const node of acts) out.push(`${name}:${lineOf(source, node)} names actsOf`);
      continue;
    }
    const gate = fnNamed(source, 'sealGate');
    if (!gate || !gate.body) {
      out.push('table-seal.mjs: no sealGate');
      continue;
    }
    if (acts.length !== 1) out.push(`table-seal.mjs: actsOf named ${acts.length} times, not once`);
    for (const node of acts) {
      if (!within(node, gate.body) || !underAbsentBranch(node, gate.body)) out.push(`table-seal.mjs:${lineOf(source, node)} actsOf outside sealGate's absent branch`);
    }
    for (const id of ['judgeFacts', 'sealFor', 'sealAllows']) {
      for (const node of uses(source, id)) if (within(node, gate.body)) out.push(`table-seal.mjs:${lineOf(source, node)} sealGate names ${id}`);
    }
  }
  return out;
}

function realSources(): Map<string, ts.SourceFile> {
  const map = new Map<string, ts.SourceFile>();
  for (const name of fs.readdirSync(ORCH).filter((n) => n.endsWith('.mjs')).sort()) map.set(name, parse(path.join(ORCH, name)));
  return map;
}
function withCopy(name: string, edit: (text: string) => string): Map<string, ts.SourceFile> {
  const map = realSources();
  map.set(name, copyWith(`scripts/orchestrate/${name}`, edit));
  return map;
}

describe('C7 (β, K7): the gate judges nothing; actsOf in one place', () => {
  it('every .mjs of scripts/orchestrate holds C7', () => {
    const sources = realSources();
    expect(sources.size).toBeGreaterThan(10);
    expect(c7Findings(sources)).toEqual([]);
  });

  it('negative control (i): a copy of table-permit.mjs that calls actsOf is red', () => {
    const red = c7Findings(withCopy('table-permit.mjs', (t) => `import { actsOf } from './table-judge.mjs';\n${t}\nexport const x = (f) => actsOf(f);\n`));
    expect(red.filter((f) => f.startsWith('table-permit.mjs'))).toHaveLength(1);
  });

  it('negative control (ii): a copy of table-seal.mjs whose sealGate calls actsOf when the seal reads is red', () => {
    const red = c7Findings(withCopy('table-seal.mjs', (t) => t.replace("if (seal.state !== 'read') return 'stop';", "if (seal.state !== 'read') return 'stop';\n  if (actsOf(input.facts) === true) return 'stop';")));
    expect(red).toEqual(expect.arrayContaining([expect.stringMatching(/^table-seal\.mjs:\d+ actsOf outside sealGate's absent branch$/)]));
    expect(red).toHaveLength(2);
  });

  it('negative control (iii): a copy of table-seal.mjs that calls actsOf in another function is red', () => {
    const red = c7Findings(withCopy('table-seal.mjs', (t) => `${t}\nexport function other(f) {\n  if (f.state === 'absent') return actsOf(f);\n  return null;\n}\n`));
    expect(red).toHaveLength(2);
  });

  it('negative control (iv): a copy of publish-pr.mjs that imports and calls actsOf is red', () => {
    const red = c7Findings(withCopy('publish-pr.mjs', (t) => `import { actsOf } from './table-judge.mjs';\n${t}\nactsOf({});\n`));
    expect(red).toEqual([expect.stringMatching(/^publish-pr\.mjs:\d+ names actsOf$/)]);
  });

  it('negative control: a copy whose sealGate calls judgeFacts is red, and one that calls actsOf through a renamed import is red', () => {
    const judged = c7Findings(withCopy('table-seal.mjs', (t) => t.replace("if (input?.state !== 'read') return 'stop';\n  if (typeof judge", "if (input?.state !== 'read') return 'stop';\n  judgeFacts(input.facts);\n  if (typeof judge")));
    expect(judged).toEqual([expect.stringMatching(/^table-seal\.mjs:\d+ sealGate names judgeFacts$/)]);
    const renamed = c7Findings(withCopy('merge-pr.mjs', (t) => `import { actsOf as a } from './table-judge.mjs';\n${t}\nconst { actsOf } = { actsOf: a };\nactsOf({});\n`));
    expect(renamed.filter((f) => f.startsWith('merge-pr.mjs'))).toHaveLength(3);
  });

  it('negative control: sealGate named outside table-permit.mjs, sealStep4 outside merge-pr.mjs → red', () => {
    expect(c7Findings(withCopy('publish-pr.mjs', (t) => `${t}\nsealGate({});\n`))).toEqual([expect.stringMatching(/^publish-pr\.mjs:\d+ names sealGate$/)]);
    expect(c7Findings(withCopy('pr-common.mjs', (t) => `${t}\nsealStep4({});\n`))).toEqual([expect.stringMatching(/^pr-common\.mjs:\d+ names sealStep4$/)]);
  });
});

// ----------------------------------------------------------------------------- C7's ways in (β fix, P2-1)
//
// The identifier check above counts the letters `actsOf` outside an import; a reference that never
// spells them (a renamed import, a re-export, a namespace with a computed key, an import() of a built
// specifier, a require made by createRequire) is not counted. Here the ways one module reaches another
// are counted instead: every static import, `export … from`, `import(…)` and `require(…)` of each .mjs
// of scripts/orchestrate is an edge `<kind> | <specifier> | <names>`, and the edges are compared whole
// with the expected ones written below. Which edges are compared is derived from the edge, not listed:
// every export-from, import(), require and eval-like call, and the static imports of ./table-*.mjs,
// ./pr-common.mjs, node:module, node:vm, of a path that leaves scripts/orchestrate and of no string. A file not in the
// list expects none of them.

const ref = (kind: string, spec: string, names: string[] = []) => `${kind} | ${spec} | ${[...names].sort().join(',')}`;

/** The edges each .mjs of scripts/orchestrate has (only the compared ones); a file not here has none. */
const EXPECTED_EDGES: Record<string, string[]> = {
  'contract.mjs': [
    ref('import', './table-contract.mjs', ['AREA_PATHS', 'RISK_AREAS', 'areasOf', 'removeSidecar', 'requireReason', 'sidecarPath', 'writeSidecar']),
    ref('import', './table-judge.mjs', ['sidecarShapeProblem']),
    ref('import', './table-shape.mjs', ['SIDECAR_SHAPE', 'checkShape']),
    ref('import', '../changelog-fragments.mjs', ['SECTION_ORDER']),
    ref('import', '../run-related-unit-tests.mjs', ['classifyChanges']),
  ],
  'flow-wip.mjs': [
    ref('import', './pr-common.mjs', ['isGhRead']),
    ref('import', '../flow/runner.mjs', ['defaultMonoNow', 'makeRunBounded']),
    ref('import', '../flow/config.mjs', ['readFlowConfig', 'readRawFlowConfig']),
  ],
  'merge-pr.mjs': [
    ref('import', './table-read.mjs', ['readTableInput']),
    ref('import', './table-seal.mjs', ['readSeal', 'sealPath', 'sealStep4']),
    ref('import', './table-permit.mjs', ['originUrlProblem', 'recoverGate', 'tableGate']),
    ref('import', './pr-common.mjs', [
      'DEFAULT_BASE_BRANCH', 'DEFAULT_REPO', 'defaultRun', 'defaultSleep', 'dirtyPaths', 'fragmentProblems', 'ghJson', 'ghWrite', 'git', 'itemOption',
      'lines', 'markerFiles', 'missingRecords', 'prsOfBranch', 'withGhRetry', 'workHeadOf',
    ]),
  ],
  'merge-train.mjs': [
    ref('import', './pr-common.mjs', [
      'DEFAULT_BASE_BRANCH', 'DEFAULT_REPO', 'defaultRun', 'defaultSleep', 'dirtyPaths', 'fragmentProblems', 'ghWrite', 'git', 'lines', 'markerFiles',
      'missingRecords', 'pushHead', 'withGhRetry', 'workHeadOf',
    ]),
  ],
  'milestone-check.mjs': [
    ref('import', './pr-common.mjs', ['isGhRead']),
    ref('import', '../flow/runner.mjs', ['defaultMonoNow', 'makeRunBounded']),
    ref('import', '../flow/config.mjs', ['readFlowConfig', 'readRawFlowConfig']),
  ],
  'precheck.mjs': [
    ref('import', 'node:module', ['createRequire']),
    ref('import', './pr-common.mjs', ['itemOption', 'workHeadOf']),
    ref('import', './table-read.mjs', ['readTableInput']),
    ref('import', './table-seal.mjs', ['applySeal', 'readSeal', 'sealAllows', 'sealFor', 'sealPath']),
    ref('import', './table-notes.mjs', ['readTableNotes']),
    ref('require', 'typescript'),
  ],
  'publish-pr.mjs': [
    ref('import', './table-permit.mjs', ['originUrlProblem', 'tableGate']),
    ref('import', './pr-common.mjs', [
      'DEFAULT_BASE_BRANCH', 'DEFAULT_REPO', 'defaultRun', 'defaultSleep', 'dirtyPaths', 'fragmentProblems', 'ghJson', 'git', 'markerFiles',
      'missingRecords', 'moduleReferenceBackup', 'moduleReferenceFragment', 'prsOfBranch', 'itemOption', 'refersToIssue', 'siblingPrNumbers',
      'setUpstream', 'withGhRetry', 'workHeadOf',
    ]),
  ],
  'table-contract.mjs': [
    ref('import', './table-judge.mjs', ['AREA_EXCLUSIONS', 'AREA_PATHS', 'RISK_AREAS', 'TABLE_GATE_MARKER', 'areasOf', 'judgeOnValues', 'requireReason']),
    ref('import', './table-read.mjs', ['canonical', 'sidecarPath']),
  ],
  'table-notes.mjs': [ref('import', './table-contract.mjs', ['tableCheck'])],
  'table-permit.mjs': [
    ref('import', './table-read.mjs', ['readTableInput']),
    ref('import', './table-seal.mjs', ['SEAL_ITEM_PATTERN', 'readSeal', 'sealGate', 'sealPath']),
    ref('import', './pr-common.mjs', ['GH_ATTEMPTS', 'GH_RETRY_DELAYS_MS', 'RETRY_MARK', 'ghWrite', 'isTransientGhFailure', 'pushHead']),
  ],
  'table-read.mjs': [
    ref('import', './table-judge.mjs', ['TABLE_GATE_MARKER', 'sidecarShapeProblem']),
    ref('import', './table-shape.mjs', ['SIDECAR_SHAPE', 'checkShape', 'withNulls']),
  ],
  // No alias: the letters `actsOf` in table-seal.mjs are the binding's name, so the count above holds.
  'table-seal.mjs': [ref('import', './table-judge.mjs', ['actsOf', 'judgeFacts']), ref('import', './table-read.mjs', ['canonical'])],
};
/** The files that may import table-judge.mjs (PM 12-06): contract, table-contract, table-read, table-seal. */
const JUDGE_IMPORTERS = ['contract.mjs', 'table-contract.mjs', 'table-read.mjs', 'table-seal.mjs'];

/** A specifier as an edge names it: a path inside scripts/orchestrate as `./<file>`, `module` as `node:module`. */
function specifierOf(node: ts.Node | undefined): string {
  if (!node || !ts.isStringLiteralLike(node)) return '<non-literal>';
  let spec = node.text;
  if (spec === 'module' || spec === 'vm') return `node:${spec}`;
  if (spec.startsWith('file:')) spec = fileURLToPath(spec);
  if (!spec.startsWith('.') && !path.isAbsolute(spec)) return spec;
  const rel = path.relative(ORCH, path.resolve(ORCH, spec));
  return rel.startsWith('..') || path.isAbsolute(rel) ? spec : `./${rel.split(path.sep).join('/')}`;
}

/** Whether an edge is one of those compared (derived from the edge: see the head of this part). */
const COMPARED_IMPORT = /^\.\/(?:table-[\w-]+|pr-common)\.mjs$/;
const compared = (kind: string, spec: string) =>
  kind !== 'import' || spec === '<non-literal>' || COMPARED_IMPORT.test(spec) || spec === 'node:module' || spec === 'node:vm' || ((spec.startsWith('.') || path.isAbsolute(spec)) && !spec.startsWith('./'));

/** Each compared way `source` reaches another module: static import, export-from, import(), require, eval-like. */
function edgesOf(source: ts.SourceFile): string[] {
  const out: string[] = [];
  const add = (kind: string, spec: string, names: string[] = []) => {
    if (compared(kind, spec)) out.push(ref(kind, spec, names));
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      const names: string[] = [];
      const clause = node.importClause;
      if (clause?.name) names.push(`default AS ${clause.name.text}`);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) names.push(`* AS ${bindings.name.text}`);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) names.push(el.propertyName ? `${el.propertyName.text} AS ${el.name.text}` : el.name.text);
      }
      add('import', specifierOf(node.moduleSpecifier), names);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const names: string[] = [];
      const clause = node.exportClause;
      if (!clause) names.push('*');
      else if (ts.isNamespaceExport(clause)) names.push(`* AS ${clause.name.text}`);
      else for (const el of clause.elements) names.push(el.propertyName ? `${el.propertyName.text} AS ${el.name.text}` : el.name.text);
      add('export-from', specifierOf(node.moduleSpecifier), names);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add('dynamic-import', specifierOf(node.arguments[0]));
    } else if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isIdentifier(node.expression) && ['eval', 'Function'].includes(node.expression.text)) {
      add('eval', node.expression.text);
    } else if (ts.isIdentifier(node) && node.text === 'require') {
      const parent = node.parent;
      if (ts.isCallExpression(parent) && parent.expression === node) add('require', specifierOf(parent.arguments[0]));
      // `const require = createRequire(…)` declares it; `x.require` is another name. Any other use passes require on.
      else if (!(ts.isVariableDeclaration(parent) && parent.name === node) && !(ts.isPropertyAccessExpression(parent) && parent.name === node)) add('require', '<non-literal>');
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** The edges that differ from EXPECTED_EDGES, over the given sources; empty when they agree. */
function edgeFindings(sources: Map<string, ts.SourceFile>): string[] {
  const out: string[] = [];
  for (const [name, source] of sources) {
    const got = edgesOf(source);
    const expected = EXPECTED_EDGES[name] ?? [];
    for (const edge of got) if (!expected.includes(edge)) out.push(`${name}: edge ${edge} not expected`);
    for (const edge of expected) if (!got.includes(edge)) out.push(`${name}: edge ${edge} missing`);
  }
  for (const name of Object.keys(EXPECTED_EDGES)) if (!sources.has(name)) out.push(`${name}: missing`);
  return out;
}

describe('C7 (β fix, P2-1): every way into a module is an expected edge', () => {
  it('the edges of every .mjs of scripts/orchestrate are the expected ones, and there are some (not green on none)', () => {
    const sources = realSources();
    expect(edgeFindings(sources)).toEqual([]);
    const counted = [...sources.values()].reduce((n, source) => n + edgesOf(source).length, 0);
    expect(counted).toBe(Object.values(EXPECTED_EDGES).reduce((n, list) => n + list.length, 0));
    expect(counted).toBeGreaterThan(0);
    for (const name of CALLERS) expect(edgesOf(sources.get(name) as ts.SourceFile)).toHaveLength((EXPECTED_EDGES[name] ?? []).length);
    // pr-common.mjs imports none of the compared modules; the other three callers do.
    for (const name of ['merge-pr.mjs', 'publish-pr.mjs', 'table-permit.mjs']) expect(EXPECTED_EDGES[name].length).toBeGreaterThan(0);
    expect(EXPECTED_EDGES['pr-common.mjs']).toBeUndefined();
  });

  it('only contract, table-contract, table-read and table-seal import table-judge.mjs (read from the edges)', () => {
    const importers = [...realSources()].filter(([, source]) => edgesOf(source).some((edge) => edge.includes('| ./table-judge.mjs |'))).map(([name]) => name);
    expect(importers).toEqual(JUDGE_IMPORTERS);
  });

  it('every .mjs of scripts/orchestrate is a file of its own (no link that would name another module)', () => {
    for (const name of fs.readdirSync(ORCH).filter((n) => n.endsWith('.mjs'))) expect(fs.lstatSync(path.join(ORCH, name)).isFile()).toBe(true);
  });

  /** The eight ways in of the static check (enabler §1 A), each added to a copy of table-permit.mjs. */
  const WAYS: Array<[string, (t: string) => string]> = [
    ['a renamed import', (t) => `import { actsOf as a } from './table-judge.mjs';\n${t}\nexport const x1 = (f) => a(f);\n`],
    ['a re-export by name', (t) => `${t}\nexport { actsOf } from './table-judge.mjs';\n`],
    ['a re-export of everything', (t) => `${t}\nexport * from './table-judge.mjs';\n`],
    ['a namespace with a computed key', (t) => `import * as J from './table-judge.mjs';\n${t}\nexport const x4 = (f) => J['acts' + 'Of'](f);\n`],
    ['an import() destructured', (t) => `${t}\nexport const x5 = async (f) => {\n  const { actsOf: g } = await import('./table-judge.mjs');\n  return g(f);\n};\n`],
    ['an import() of a built specifier', (t) => `${t}\nexport const x6 = async (f, m = './table-' + 'judge.mjs') => (await import(m)).default(f);\n`],
    ['a require made by createRequire', (t) => `import { createRequire } from 'node:module';\n${t}\nexport const x7 = (f) => createRequire(import.meta.url)('./table-judge.mjs').actsOf(f);\n`],
    ['an import through table-seal.mjs', (t) => `import { actsOf as viaSeal } from './table-seal.mjs';\n${t}\nexport const x8 = (f) => viaSeal(f);\n`],
  ];
  it('the ways in are eight (not green on none)', () => {
    expect(WAYS).toHaveLength(8);
  });
  for (const [what, edit] of WAYS) {
    it(`negative control: a copy of table-permit.mjs with ${what} is red`, () => {
      const red = edgeFindings(withCopy('table-permit.mjs', edit));
      expect(red).toContainEqual(expect.stringMatching(/^table-permit\.mjs: edge .* not expected$/));
    });
  }

  it('negative control: a copy of table-seal.mjs that imports actsOf again under another name is red', () => {
    const red = edgeFindings(withCopy('table-seal.mjs', (t) => `import { actsOf as a } from './table-judge.mjs';\n${t}\nexport const other = (f) => a(f);\n`));
    expect(red).toContainEqual(expect.stringMatching(/^table-seal\.mjs: edge import \| \.\/table-judge\.mjs \| actsOf AS a not expected$/));
  });

  for (const name of ['pr-common.mjs', 'publish-pr.mjs', 'merge-pr.mjs']) {
    it(`negative control: a copy of ${name} with a renamed import of actsOf is red`, () => {
      const red = edgeFindings(withCopy(name, (t) => `import { actsOf as a } from './table-judge.mjs';\n${t}\nexport const viaAlias = (f) => a(f);\n`));
      expect(red).toContainEqual(`${name}: edge import | ./table-judge.mjs | actsOf AS a not expected`);
    });
  }

  it('negative control: eval, new Function and node:vm in a copy are red', () => {
    for (const added of ['export const e1 = (s) => eval(s);', 'export const e2 = (s) => new Function(s);', "import vm from 'node:vm';\nexport const e3 = vm;"]) {
      const red = edgeFindings(withCopy('pr-common.mjs', (t) => `${t}\n${added}\n`));
      expect(red).toContainEqual(expect.stringMatching(/^pr-common\.mjs: edge .* not expected$/));
    }
  });
});

// ----------------------------------------------------------------------------- C7's `<non-literal>` forms (β fix r2)
//
// The forms for which edgesOf gives `<non-literal>` are read from the text of edgesOf and specifierOf
// in this file, not listed by hand: each `add(kind, specifierOf(…))` of edgesOf, once for each `||`
// operand of the condition under which specifierOf returns '<non-literal>', and each `add(kind,
// '<non-literal>')` (require passed on as a value). Every other add of edgesOf is a form too (eval and
// new Function name their callee). NON_LITERAL_CONTROLS holds the negative controls of each form, by
// it name; a form with no control, or a control of no form, is red.

/** The labels of the `||` operands of specifierOf's '<non-literal>' condition; an operand not here is a form with no label. */
const NON_LITERAL_CASES: Record<string, string> = { '!node': 'no specifier', '!ts.isStringLiteralLike(node)': 'not a string literal' };

/** The forms edgesOf can give, as `<kind> | <case>` (see the head of this part), in the order of the text. */
function edgeForms(): string[] {
  const self = ts.createSourceFile('self.ts', fs.readFileSync(fileURLToPath(import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const fn = (name: string) => self.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name);
  const walk = (node: ts.Node, see: (n: ts.Node) => void) => {
    see(node);
    ts.forEachChild(node, (child) => walk(child, see));
  };
  const isNonLiteral = (node: ts.Node | undefined) => !!node && ts.isStringLiteralLike(node) && node.text === '<non-literal>';
  const cases: string[] = [];
  walk(fn('specifierOf') as ts.Node, (node) => {
    if (!ts.isIfStatement(node) || !ts.isReturnStatement(node.thenStatement) || !isNonLiteral(node.thenStatement.expression)) return;
    const operands = (e: ts.Expression): ts.Expression[] =>
      ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.BarBarToken ? [...operands(e.left), ...operands(e.right)] : [e];
    for (const e of operands(node.expression)) cases.push(NON_LITERAL_CASES[e.getText()] ?? e.getText());
  });
  const forms: string[] = [];
  walk(fn('edgesOf') as ts.Node, (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== 'add') return;
    const [kind, spec] = node.arguments;
    const k = kind && ts.isStringLiteralLike(kind) ? kind.text : kind?.getText();
    if (spec && ts.isCallExpression(spec) && ts.isIdentifier(spec.expression) && spec.expression.text === 'specifierOf') for (const c of cases) forms.push(`${k} | ${c}`);
    else if (isNonLiteral(spec)) forms.push(`${k} | passed on`);
    else forms.push(`${k} | ${spec?.getText()}`);
  });
  return forms;
}

/** Appended to a copy of precheck.mjs, which already has `const require = createRequire(…)`: only the added edge differs. */
const NON_LITERAL_CONTROLS: Record<string, Array<[string, string]>> = {
  'import | no specifier': [['an import declaration with no specifier', 'import x9 from;']],
  'import | not a string literal': [['an import declaration of a name', 'import x9 from y9;']],
  'export-from | no specifier': [['an export-from with no specifier', 'export { a9 } from;']],
  'export-from | not a string literal': [['an export-from of a name', 'export * from y9;']],
  'dynamic-import | no specifier': [['an import() with no argument', 'export const d1 = () => import();']],
  'dynamic-import | not a string literal': [
    ['an import() of a parameter', 'export const d2 = (m) => import(m);'],
    ['an import() of a template with a substitution', "export const d3 = (j = 'judge') => import(`./table-${j}.mjs`);"],
  ],
  'require | no specifier': [['a require() with no argument', 'export const q1 = () => require();']],
  'require | not a string literal': [
    ['a require() of a parameter', 'export const q2 = (m) => require(m);'],
    ['a require() of a built specifier', "export const q3 = () => require('./table-' + 'judge.mjs');"],
  ],
  'require | passed on': [
    ['require held in a const and called', "const r9 = require;\nexport const q4 = () => r9('./table-judge.mjs');"],
    ['require passed as an argument', "export const q5 = (foo) => foo(require);"],
    ['require in a shorthand property', 'export const q6 = { require };'],
    ['require assigned', "let r10;\nr10 = require;\nexport const q7 = () => r10('./table-judge.mjs');"],
    ['require in an array', 'export const q8 = [require];'],
    ['require returned', 'export const q9 = () => require;'],
  ],
};
/** The forms whose controls are written above this part (eval and new Function name their callee). */
const EARLIER_CONTROLS: Record<string, string> = { 'eval | node.expression.text': 'negative control: eval, new Function and node:vm in a copy are red' };

describe('C7 (β fix r2): every form for which edgesOf gives <non-literal> has a negative control', () => {
  it('the forms read from edgesOf and specifierOf are the forms of the controls, and there are some (not green on none)', () => {
    const forms = edgeForms();
    expect(forms.length).toBeGreaterThan(0);
    expect(forms.filter((f) => f.endsWith(' | passed on'))).toEqual(['require | passed on']);
    expect([...forms].sort()).toEqual([...Object.keys(NON_LITERAL_CONTROLS), ...Object.keys(EARLIER_CONTROLS)].sort());
    for (const list of Object.values(NON_LITERAL_CONTROLS)) expect(list.length).toBeGreaterThan(0);
    const self = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
    for (const name of Object.values(EARLIER_CONTROLS)) expect(self).toContain(`it('${name}'`);
  });

  it('the copies of precheck.mjs start from no finding (the controls below differ by the added edge alone)', () => {
    expect(edgeFindings(withCopy('precheck.mjs', (t) => `${t}\n`))).toEqual([]);
  });

  for (const [form, list] of Object.entries(NON_LITERAL_CONTROLS)) {
    const kind = form.split(' | ')[0];
    for (const [what, added] of list) {
      it(`negative control (${form}): a copy of precheck.mjs with ${what} is red`, () => {
        const red = edgeFindings(withCopy('precheck.mjs', (t) => `${t}\n${added}\n`));
        expect(red.length).toBeGreaterThan(0);
        expect(red).toContainEqual(expect.stringMatching(new RegExp(`^precheck\\.mjs: edge ${kind} \\| <non-literal> \\|.* not expected$`)));
      });
    }
  }
});
