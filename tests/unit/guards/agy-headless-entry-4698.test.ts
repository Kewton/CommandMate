/**
 * The entrances of the headless agy path, pinned off the syntax tree (Issue #4698,
 * design-4698-v4 §3 I6・I7・I14, §11-8).
 *
 * ## What is guarded
 *
 *  - **I14-a** the files that reference the identifier `decideHeadlessToolPolicy` — an
 *    import (aliased or not), a call, a value passed on, a property access — are
 *    exactly the policy module that defines it and the CLI's headless branch. A
 *    reference anywhere else is a second entrance to the exception.
 *  - **I14-b** the same for the execution split out of `claude-executor.ts`
 *    (`execToolProcess`): its own file, `claude-executor.ts` (and there only inside
 *    `executeClaudeCommand`), and the headless run file.
 *  - **I14-c** in `policy.ts`, the body of `decideToolPolicy` (tmux) does not reference
 *    `headlessOrigins`, and the body of `decideHeadlessToolPolicy` does not reference
 *    `allowedOrigins` nor `unlockedBy` (§12 Q5: the declaration is not read) and does
 *    reference `headlessOrigins` (the table is the rule). So neither path can borrow
 *    the other's cells.
 *  - **I6** the headless files never contain the text `dangerously` (no flag that lifts
 *    agy's permission checks), and never reference `executeClaudeCommand` or
 *    `buildCliArgs` (the Schedule's argv).
 *  - **I7** the headless files never contain the text `.gemini` (agy's credentials,
 *    #4439), and only the lock part (`headless-lock.ts`, which owns the state file and
 *    the cwd check) loads `fs` directly.
 *
 * The judges are pure functions of `{ path, text }`; the repository's files come from
 * `git ls-files` under `src/` and `scripts/`. Each judge has negative controls over
 * literal sources in this file — the forms a careless change would take — and they are
 * red under the judge (G3: a scan that read no file is red too).
 *
 * ## Out of range
 *
 * This catches a reference added by accident. A name assembled from strings
 * (`policy['decide' + 'Headless…']`), an `eval`, or a module the files do not import
 * by name are deliberate disguises and are left to review.
 *
 * @vitest-environment node
 */

import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const REPO_ROOT = process.cwd();

/** The headless files the design names (the worker's names, design §5: "ワーカーが名を決める"). */
const POLICY_FILE = 'src/lib/tool-policy/policy.ts';
const CLI_BRANCH_FILE = 'src/cli/commands/ask-headless.ts';
const RUN_FILE = 'src/lib/antigravity/headless-run.ts';
const LOCK_FILE = 'src/lib/antigravity/headless-lock.ts';
const EXEC_FILE = 'src/lib/session/exec-tool-process.ts';
const EXECUTOR_FILE = 'src/lib/session/claude-executor.ts';
const EXEC_NAME = 'execToolProcess';
const HEADLESS_FILES = [CLI_BRANCH_FILE, RUN_FILE, LOCK_FILE] as const;
/** The only headless file that may load `fs` itself. */
const FS_ALLOWED = [LOCK_FILE] as const;

interface SourceFile {
  path: string;
  text: string;
}

const SCANNED = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;

function parse(file: SourceFile): ts.SourceFile {
  const kind = file.path.endsWith('.tsx') ? ts.ScriptKind.TSX : file.path.match(/\.(m|c)?js$/) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  return ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true, kind);
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

/** Whether `name` appears as an identifier (import binding, property name, reference …). */
function referencesIdentifier(file: SourceFile, name: string): boolean {
  let found = false;
  walk(parse(file), (node) => {
    if (!found && (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) && node.text === name) found = true;
  });
  return found;
}

/** The files among `files` that reference `name`, sorted. */
function filesReferencing(files: readonly SourceFile[], name: string): string[] {
  return files.filter((file) => referencesIdentifier(file, name)).map((file) => file.path).sort();
}

/** The body of the top-level function (declaration, or a `const` arrow/function) named `fn`, or null. */
function functionBody(sf: ts.SourceFile, fn: string): ts.Node | null {
  let body: ts.Node | null = null;
  walk(sf, (node) => {
    if (body) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === fn && node.body) body = node.body;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === fn && node.initializer) {
      if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) body = node.initializer.body;
    }
  });
  return body;
}

/** Whether the body of `fn` references `name`: null when `fn` is not there. */
function bodyReferences(file: SourceFile, fn: string, name: string): boolean | null {
  const body = functionBody(parse(file), fn);
  if (!body) return null;
  let found = false;
  walk(body, (node) => {
    if (!found && ts.isIdentifier(node) && node.text === name) found = true;
    if (!found && ts.isStringLiteral(node) && node.text === name) found = true;
  });
  return found;
}

/**
 * The references to `name` in `file` that are neither in an import declaration nor
 * inside the body of `fn` (line numbers, 1-based).
 */
function referencesOutside(file: SourceFile, name: string, fn: string): number[] {
  const sf = parse(file);
  const body = functionBody(sf, fn);
  const lines: number[] = [];
  walk(sf, (node) => {
    if (!ts.isIdentifier(node) || node.text !== name) return;
    for (let up: ts.Node | undefined = node.parent; up; up = up.parent) {
      if (ts.isImportDeclaration(up)) return;
      if (body && up === body) return;
    }
    lines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
  });
  return lines;
}

/** Module specifiers a file loads: import / export from / import() / require() / import = require(). */
function loadedSpecifiers(file: SourceFile): string[] {
  const specs: string[] = [];
  walk(parse(file), (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expr = node.moduleReference.expression;
      if (ts.isStringLiteralLike(expr)) specs.push(expr.text);
    }
    if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0])) {
      const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (isImport || isRequire) specs.push(node.arguments[0].text);
    }
  });
  return specs;
}

const FS_SPECIFIERS = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises']);

/** Whether the file loads `fs` itself. */
function loadsFs(file: SourceFile): boolean {
  return loadedSpecifiers(file).some((spec) => FS_SPECIFIERS.has(spec));
}

/** The I6・I7 findings for one headless file. */
function headlessFileFindings(file: SourceFile, fsAllowed: boolean): string[] {
  const findings: string[] = [];
  if (/dangerously/i.test(file.text)) findings.push('text: dangerously');
  if (file.text.includes('.gemini')) findings.push('text: .gemini');
  for (const name of ['executeClaudeCommand', 'buildCliArgs']) {
    if (referencesIdentifier(file, name)) findings.push(`reference: ${name}`);
  }
  if (!fsAllowed && loadsFs(file)) findings.push('loads fs');
  return findings;
}

// ---------------------------------------------------------------------------
// The repository
// ---------------------------------------------------------------------------

function trackedSources(): SourceFile[] {
  const listed = execFileSync('git', ['ls-files', '-z', '--', 'src', 'scripts'], { cwd: REPO_ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((path) => SCANNED.test(path));
  const files: SourceFile[] = [];
  for (const path of listed) {
    try {
      files.push({ path, text: readFileSync(join(REPO_ROOT, path), 'utf8') });
    } catch {
      // deleted in the working tree: not part of what ships
    }
  }
  return files;
}

function readRepo(path: string): SourceFile | null {
  try {
    return { path, text: readFileSync(join(REPO_ROOT, path), 'utf8') };
  } catch {
    return null;
  }
}

describe('the repository (#4698 I14・I6・I7)', () => {
  const files = trackedSources();

  it('G3: the scan read files (src and scripts, tracked)', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files.some((file) => file.path === POLICY_FILE)).toBe(true);
  });

  it('I14-a: decideHeadlessToolPolicy is referenced by the policy module and the CLI branch only', () => {
    expect(filesReferencing(files, 'decideHeadlessToolPolicy')).toEqual([CLI_BRANCH_FILE, POLICY_FILE].sort());
  });

  it(`I14-b: ${EXEC_NAME} is referenced by its own file, claude-executor.ts and the headless run file only`, () => {
    // #4698 t4: the headless run starts its own sentry (rca-4698-ab §1-2) and no longer uses execToolProcess.
    expect(filesReferencing(files, EXEC_NAME)).toEqual([EXECUTOR_FILE, EXEC_FILE].sort());
  });

  it(`I14-b: in claude-executor.ts, ${EXEC_NAME} is used inside executeClaudeCommand only`, () => {
    const executor = readRepo(EXECUTOR_FILE);
    expect(executor).not.toBeNull();
    expect(referencesIdentifier(executor as SourceFile, EXEC_NAME)).toBe(true);
    expect(referencesOutside(executor as SourceFile, EXEC_NAME, 'executeClaudeCommand')).toEqual([]);
  });

  it('I14-c: decideToolPolicy does not read headlessOrigins; decideHeadlessToolPolicy reads headlessOrigins and not allowedOrigins nor unlockedBy', () => {
    const policy = readRepo(POLICY_FILE) as SourceFile;
    expect({
      tmuxReadsHeadless: bodyReferences(policy, 'decideToolPolicy', 'headlessOrigins'),
      headlessReadsHeadless: bodyReferences(policy, 'decideHeadlessToolPolicy', 'headlessOrigins'),
      headlessReadsTmux: bodyReferences(policy, 'decideHeadlessToolPolicy', 'allowedOrigins'),
      headlessReadsUnlock: bodyReferences(policy, 'decideHeadlessToolPolicy', 'unlockedBy'),
    }).toEqual({
      tmuxReadsHeadless: false,
      headlessReadsHeadless: true,
      headlessReadsTmux: false,
      headlessReadsUnlock: false,
    });
  });

  for (const path of HEADLESS_FILES) {
    it(`I6・I7: ${path} exists and has no dangerously, no .gemini, no Schedule argv, ${FS_ALLOWED.includes(path as typeof LOCK_FILE) ? 'fs allowed (the lock part)' : 'no fs'}`, () => {
      const file = readRepo(path);
      expect(file, `${path} is missing`).not.toBeNull();
      expect(headlessFileFindings(file as SourceFile, FS_ALLOWED.includes(path as typeof LOCK_FILE))).toEqual([]);
    });
  }
});

describe('negative controls: the judges see the careless forms (#4698)', () => {
  const policyLike: SourceFile = {
    path: POLICY_FILE,
    text: `
      export function decideToolPolicy(input) { const r = TABLE[input.tool]; return r.headlessOrigins[input.operation].includes(input.origin); }
      export function decideHeadlessToolPolicy(input) { const r = TABLE[input.tool]; if (r.unlockedBy.includes(input.declaration)) return 1; return r['allowedOrigins'][input.operation]; }
    `,
  };

  it('I14-c: a tmux body reading headlessOrigins, a headless body reading allowedOrigins (even as a string key) and unlockedBy', () => {
    expect(bodyReferences(policyLike, 'decideToolPolicy', 'headlessOrigins')).toBe(true);
    expect(bodyReferences(policyLike, 'decideHeadlessToolPolicy', 'allowedOrigins')).toBe(true);
    expect(bodyReferences(policyLike, 'decideHeadlessToolPolicy', 'unlockedBy')).toBe(true);
    expect(bodyReferences(policyLike, 'decideHeadlessToolPolicy', 'headlessOrigins')).toBe(false);
    expect(bodyReferences(policyLike, 'notThere', 'x')).toBeNull();
  });

  it('I14-a: an aliased import, a value passed on and a property access are references; a comment and a string are not', () => {
    const third: SourceFile[] = [
      { path: 'src/a.ts', text: "import { decideHeadlessToolPolicy as d } from './policy';\nd({});" },
      { path: 'src/b.ts', text: "import * as p from './policy';\nconst table = [p.decideHeadlessToolPolicy];" },
      { path: 'src/c.ts', text: "import { decideHeadlessToolPolicy } from './policy';\nrun(decideHeadlessToolPolicy);" },
      { path: 'src/d.ts', text: "// decideHeadlessToolPolicy is mentioned\nconst s = 'decideHeadlessToolPolicy';" },
    ];
    expect(filesReferencing(third, 'decideHeadlessToolPolicy')).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('I14-b: a use outside executeClaudeCommand is named by its line; one inside it is not', () => {
    const executor: SourceFile = {
      path: EXECUTOR_FILE,
      text: [
        `import { ${EXEC_NAME} } from './exec-tool-process';`,
        `export async function executeClaudeCommand() { return ${EXEC_NAME}('claude', []); }`,
        `export function sideDoor() { return ${EXEC_NAME}('agy', []); }`,
        `export const another = () => ${EXEC_NAME};`,
      ].join('\n'),
    };
    expect(referencesOutside(executor, EXEC_NAME, 'executeClaudeCommand')).toEqual([3, 4]);
  });

  it('I6・I7: the flag text, the credential path, the Schedule argv and each way of loading fs', () => {
    const cases: [string, string[]][] = [
      ["const args = ['-p', m, '--dangerously-skip-permissions'];", ['text: dangerously']],
      ["const dir = join(homedir(), '.gemini');", ['text: .gemini']],
      ["import { executeClaudeCommand } from '../session/claude-executor';", ['reference: executeClaudeCommand']],
      ["import * as ex from '../session/claude-executor';\nex.buildCliArgs('x', 'antigravity');", ['reference: buildCliArgs']],
      ["import fs from 'node:fs';", ['loads fs']],
      ["const { readFileSync } = require('fs');", ['loads fs']],
      ["const fsp = await import('fs/promises');", ['loads fs']],
      ["import fs = require('node:fs/promises');", ['loads fs']],
      ["export { statSync } from 'fs';", ['loads fs']],
      ["import { spawn } from 'node:child_process';\nexport const args = (m: string) => ['-p', m];", []],
    ];
    for (const [text, expected] of cases) {
      expect(headlessFileFindings({ path: RUN_FILE, text }, false), text).toEqual(expected);
    }
    expect(headlessFileFindings({ path: LOCK_FILE, text: "import fs from 'node:fs';" }, true)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// I14-d (#4698 t4, disposition 採用): the run's entry and the CLI branch's entry
// ---------------------------------------------------------------------------

const ASK_FILE = 'src/cli/commands/ask.ts';
/** Who may reference each entry: the run only from the CLI branch, the branch only from `ask`. */
const ENTRY_REFERRERS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['startAgyHeadless', [CLI_BRANCH_FILE, RUN_FILE]],
  ['runHeadlessAsk', [ASK_FILE, CLI_BRANCH_FILE]],
];

describe('I14-d: startAgyHeadless and runHeadlessAsk are referenced by their fixed files only (#4698 t4)', () => {
  const files = trackedSources();

  it.each(ENTRY_REFERRERS)('%s', (name, referrers) => {
    expect(filesReferencing(files, name)).toEqual([...referrers].sort());
  });

  it.each(ENTRY_REFERRERS)('negative control: a third src file referencing %s is red', (name, referrers) => {
    const third: SourceFile = {
      path: 'src/lib/schedule/sneaky.ts',
      text: `import { ${name} } from '../antigravity/headless-run';\nexport const go = () => ${name}('x' as never, {} as never, {} as never);\n`,
    };
    expect(filesReferencing([...files, third], name)).not.toEqual([...referrers].sort());
    expect(filesReferencing([...files, third], name)).toContain(third.path);
  });
});
