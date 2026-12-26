/**
 * Issue #4863: static guards for the extra-session refusal.
 *
 * Scope: these guards keep out a reference someone adds by accident. They read
 * TypeScript / JavaScript syntax through the TypeScript parser, not comments or
 * free text, and they only judge the literals and direct call names written in
 * the scanned files. A name assembled at run time, imported under another alias,
 * hidden behind a helper or built by concatenation is outside this range. Tests,
 * docs and files outside `src/` and `scripts/` are outside this range too.
 *
 * The temporary-tree controls run before the repository checks and show that
 * each scanner finds a second copy, a second launcher or a second script mark.
 *
 * @vitest-environment node
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { walkTree } from '../../helpers/tolerant-walk';

const REPO_ROOT = process.cwd();
const SCANNED_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIPPED_DIRS = new Set(['node_modules', '.next', 'dist', 'build', 'coverage']);
const ENV_CLEAN_GATE = 'src/lib/verification/env-clean-gate.ts';
const EXTRA_SESSION_REFUSAL = 'src/lib/verification/extra-session-refusal.ts';
const SEND_EXTRA_SESSION = 'src/app/api/worktrees/[id]/send/send-extra-session.ts';
const SEND_SESSION_START = 'src/app/api/worktrees/[id]/send/send-session-start.ts';
const LAUNCH_WORKER = 'scripts/orchestrate/launch-worker.mjs';
const CLI_MESSAGE_DISPATCH = 'src/cli/commands/message-dispatch.ts';
const MARK_HEADER = 'x-commandmate-refuse-extra-session';
const ALLOW_EXTRA_SESSION_FLAG = '--allow-extra-session';
const NAME_RESOLVER_NAMES = new Set(['resolveSessionName', 'resolveNamespacedSessionName', 'resolveLegacySessionName']);

interface SourceFileEntry {
  /** Repo-relative, `/`-separated. */
  file: string;
  text: string;
}

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function readOptional(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.(js|mjs|cjs)$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
}

function sourceFilesIn(root: string, subdir: string, keep: (rel: string) => boolean = () => true): SourceFileEntry[] {
  const base = path.join(root, subdir);
  if (!existsSync(base)) return [];
  const entries: SourceFileEntry[] = [];
  walkTree(base, (full, name, stat) => {
    if (stat.isDirectory()) return !SKIPPED_DIRS.has(name);
    if (!SCANNED_EXT.test(name)) return undefined;
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (!keep(rel)) return undefined;
    const text = readOptional(full);
    if (text !== undefined) entries.push({ file: rel, text });
    return undefined;
  });
  return entries.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

function identifierName(node: ts.Expression): string | undefined {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return undefined;
}

function declarationName(node: ts.Node): string | undefined {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
    return node.name && ts.isIdentifier(node.name) ? node.name.text : undefined;
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) return node.name.text;
  return undefined;
}

function literalParts(node: ts.Node): string[] {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
  }
  return [];
}

function scanResolveTaskSessionName(root: string): { callers: string[]; definitions: string[]; missing: string[] } {
  const callers = new Set<string>();
  const definitions: string[] = [];
  for (const { file, text } of sourceFilesIn(root, 'src')) {
    if (!text.includes('resolveTaskSessionName')) continue;
    const source = parse(file, text);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && identifierName(node.expression) === 'resolveTaskSessionName') {
        callers.add(file);
      }
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'resolveTaskSessionName') {
        definitions.push(file);
      }
      if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.name.text === 'resolveTaskSessionName'
        && node.initializer
      ) {
        definitions.push(file);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const missing = [ENV_CLEAN_GATE, EXTRA_SESSION_REFUSAL]
    .filter((file) => readOptional(path.join(root, file)) === undefined)
    .sort();
  return { callers: [...callers].sort(), definitions: definitions.sort(), missing };
}

function scanNameCopies(root: string): { findings: string[]; missing: string[] } {
  const findings: string[] = [];
  const missing: string[] = [];
  for (const file of [EXTRA_SESSION_REFUSAL, SEND_EXTRA_SESSION].sort()) {
    const text = readOptional(path.join(root, file));
    if (text === undefined) {
      missing.push(file);
      continue;
    }
    const source = parse(file, text);
    const add = (kind: string): void => {
      findings.push(`${file}:${kind}`);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const name = identifierName(node.expression);
        if (name !== undefined && NAME_RESOLVER_NAMES.has(name)) add(`call:${name}`);
      }
      const declared = declarationName(node);
      if (declared !== undefined && NAME_RESOLVER_NAMES.has(declared)) add(`declaration:${declared}`);
      for (const part of literalParts(node)) {
        if (part.includes('mcbd')) add('mcbd-literal');
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { findings: [...new Set(findings)].sort(), missing: missing.sort() };
}

function scanSendStartCallers(root: string): string[] {
  const callers = new Set<string>();
  for (const { file, text } of sourceFilesIn(root, 'src/app/api/worktrees/[id]/send')) {
    const source = parse(file, text);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && identifierName(node.expression) === 'startSession') {
        callers.add(file);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return [...callers].sort();
}

function scanHeaderLiterals(root: string): { files: string[]; occurrences: number } {
  const files = new Set<string>();
  let occurrences = 0;
  const keep = (rel: string): boolean => !rel.startsWith('src/cli/docs/');
  for (const { file, text } of sourceFilesIn(root, 'src/cli', keep)) {
    if (!text.includes(MARK_HEADER)) continue;
    const source = parse(file, text);
    const visit = (node: ts.Node): void => {
      if (literalParts(node).some((part) => part.includes(MARK_HEADER))) {
        files.add(file);
        occurrences += 1;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { files: [...files].sort(), occurrences };
}

function enclosingSendLabel(node: ts.Node): string {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (!ts.isCallExpression(at) || !ts.isIdentifier(at.expression) || at.expression.text !== 'sendTo') continue;
    const first = at.arguments[0];
    return first && ts.isStringLiteralLike(first) ? first.text : '<sendTo>';
  }
  return '<none>';
}

function scanAllowFlagSites(root: string): Array<{ file: string; label: string }> {
  const found: Array<{ file: string; label: string }> = [];
  for (const { file, text } of sourceFilesIn(root, 'scripts')) {
    if (!text.includes(ALLOW_EXTRA_SESSION_FLAG)) continue;
    const source = parse(file, text);
    const visit = (node: ts.Node): void => {
      if (literalParts(node).some((part) => part === ALLOW_EXTRA_SESSION_FLAG)) {
        found.push({ file, label: enclosingSendLabel(node) });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found.sort((a, b) =>
    a.file < b.file ? -1 : a.file > b.file ? 1 : a.label < b.label ? -1 : a.label > b.label ? 1 : 0
  );
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(root, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
}

describe('Issue #4863: the task session name has one source', () => {
  it('(control) a copied caller and a second definition in a temporary tree are found [対照]', () => {
    const root = tempRoot('cm-4863-name-control-');
    writeTree(root, {
      [ENV_CLEAN_GATE]: [
        'export function resolveTaskSessionName(task: { id: string }): string { return task.id; }',
        'export function record(task: { id: string }) { return [resolveTaskSessionName(task)]; }',
      ].join('\n'),
      [EXTRA_SESSION_REFUSAL]: 'export function refuse(task: { id: string }) { return resolveTaskSessionName(task); }',
      'src/lib/verification/copy.ts': [
        'export function resolveTaskSessionName(task: { id: string }): string { return task.id; }',
        'export const name = (task: { id: string }) => resolveTaskSessionName(task);',
      ].join('\n'),
    });

    expect(scanResolveTaskSessionName(root)).toEqual({
      callers: [ENV_CLEAN_GATE, EXTRA_SESSION_REFUSAL, 'src/lib/verification/copy.ts'].sort(),
      definitions: [ENV_CLEAN_GATE, 'src/lib/verification/copy.ts'].sort(),
      missing: [],
    });
  });

  it('(control) copied name calls and mcbd literals in the two files are found, comments are not [対照]', () => {
    const root = tempRoot('cm-4863-copy-control-');
    writeTree(root, {
      [EXTRA_SESSION_REFUSAL]: [
        'import { resolveSessionName } from "../../cli-tools/session-name";',
        '// resolveSessionName mcbd- in a comment is not a copy.',
        'export const name = (tool: string, wt: string) => resolveSessionName(tool as never, wt);',
        'export const other = (tool: string, wt: string) => `mcbd-${tool}-${wt}`;',
      ].join('\n'),
      [SEND_EXTRA_SESSION]: [
        '// mcbd- in a comment is not a copy.',
        'export const prefix = "mcbd-";',
      ].join('\n'),
    });

    expect(scanNameCopies(root)).toEqual({
      findings: [
        `${EXTRA_SESSION_REFUSAL}:call:resolveSessionName`,
        `${EXTRA_SESSION_REFUSAL}:mcbd-literal`,
        `${SEND_EXTRA_SESSION}:mcbd-literal`,
      ].sort(),
      missing: [],
    });
  });

  it('the callers are env-clean-gate.ts and extra-session-refusal.ts and the definition is only one [先に赤]', () => {
    expect(scanResolveTaskSessionName(REPO_ROOT)).toEqual({
      callers: [ENV_CLEAN_GATE, EXTRA_SESSION_REFUSAL].sort(),
      definitions: [ENV_CLEAN_GATE],
      missing: [],
    });
  });

  it('extra-session-refusal.ts and send-extra-session.ts exist and hold no copied name logic [先に赤]', () => {
    expect(scanNameCopies(REPO_ROOT)).toEqual({ findings: [], missing: [] });
  });
});

describe('Issue #4863: starting a session has one entrance', () => {
  it('(control) a second startSession caller in a temporary send directory is found [対照]', () => {
    const root = tempRoot('cm-4863-start-control-');
    writeTree(root, {
      [SEND_SESSION_START]: 'export async function start(tool: { startSession: (id: string) => Promise<void> }, id: string) { await tool.startSession(id); }',
      [SEND_EXTRA_SESSION]: 'export async function startOther(tool: { startSession: (id: string) => Promise<void> }, id: string) { return tool.startSession(id); }',
      'src/app/api/worktrees/[id]/send/route.ts': 'export const later = (startSessionForSend: (x: string) => void, x: string) => startSessionForSend(x);',
    });

    expect(scanSendStartCallers(root)).toEqual([SEND_SESSION_START, SEND_EXTRA_SESSION].sort());
  });

  it('only send-session-start.ts calls startSession in the send route directory [対照]', () => {
    expect(scanSendStartCallers(REPO_ROOT)).toEqual([SEND_SESSION_START]);
  });
});

describe('Issue #4863: the mark header is attached in message-dispatch only', () => {
  it('(control) the header literal in two command files is found and a comment is ignored [対照]', () => {
    const root = tempRoot('cm-4863-header-control-');
    writeTree(root, {
      [CLI_MESSAGE_DISPATCH]: [
        `export const HEADER = '${MARK_HEADER}';`,
        `// '${MARK_HEADER}'`,
        'export function postMessage() { return { [HEADER]: "1" }; }',
      ].join('\n'),
      'src/cli/commands/respond.ts': `export const request = { headers: { '${MARK_HEADER}': '1' } };`,
      'src/cli/commands/send.ts': `// ${MARK_HEADER}\nexport const quiet = 1;`,
    });

    expect(scanHeaderLiterals(root)).toEqual({
      files: [CLI_MESSAGE_DISPATCH, 'src/cli/commands/respond.ts'].sort(),
      occurrences: 2,
    });
  });

  it('the mark header literal is in CLI message-dispatch.ts alone and only once [先に赤]', () => {
    expect(scanHeaderLiterals(REPO_ROOT)).toEqual({ files: [CLI_MESSAGE_DISPATCH], occurrences: 1 });
  });
});

describe('Issue #4863: only send-init in launch-worker.mjs passes the allow flag', () => {
  it('(control) a second script and a contract send mark in a temporary tree are found [対照]', () => {
    const root = tempRoot('cm-4863-script-control-');
    writeTree(root, {
      [LAUNCH_WORKER]: [
        'export function go(o) {',
        `  const contractArgs = ['--contract', o.contract, '${ALLOW_EXTRA_SESSION_FLAG}'];`,
        "  sendTo('send', contractArgs);",
        `  sendTo('send', ['${ALLOW_EXTRA_SESSION_FLAG}']);`,
        `  sendTo('send-init', ['hi', '${ALLOW_EXTRA_SESSION_FLAG}']);`,
        '}',
      ].join('\n'),
      'scripts/other.mjs': `sendTo('send', ['${ALLOW_EXTRA_SESSION_FLAG}']);`,
      'scripts/quiet.mjs': `// ${ALLOW_EXTRA_SESSION_FLAG}`,
    });

    expect(scanAllowFlagSites(root)).toEqual([
      { file: LAUNCH_WORKER, label: '<none>' },
      { file: LAUNCH_WORKER, label: 'send' },
      { file: LAUNCH_WORKER, label: 'send-init' },
      { file: 'scripts/other.mjs', label: 'send' },
    ]);
  });

  it('scripts pass --allow-extra-session only at launch-worker.mjs send-init [先に赤]', () => {
    expect(scanAllowFlagSites(REPO_ROOT)).toEqual([{ file: LAUNCH_WORKER, label: 'send-init' }]);
  });
});
