/**
 * Who may read the held status (Issue #5027).
 *
 * The last confirmed status is for showing. An operation — a send, a key, a kill
 * — has to be refused while tmux does not answer, whatever is held. So the module
 * that decides what is held has three importers, and the field that carries the
 * time is written nowhere under `src/app/api/` and only in a few files of
 * `src/lib/`.
 *
 * Starting an agent has to make its status forgotten, and is not one of those
 * three. It has a module of its own for that, which can forget and nothing else:
 * a second export there would be a way round the list of importers. So would a
 * return value, a second name taken from the record below it, and an import of
 * that record from anywhere else, none of which changes that one export.
 *
 * This reads the text of the files. It stops a reference added by accident; a
 * specifier put together from pieces is out of its reach.
 *
 * Rows marked `[先に赤]` failed before the product was changed; `[対照]` rows
 * held before it and have to go on holding.
 *
 * @vitest-environment node
 */

import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { walkTree } from '@tests/helpers/tolerant-walk';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

interface Source {
  /** Relative to the repository, with `/`. */
  file: string;
  text: string;
}

const MODULE = 'session-display-snapshot';
const FIELD = 'heldSince';

const STATUS_HELPER = 'src/lib/session/worktree-status-helper.ts';
const LIST_ROUTE = 'src/app/api/worktrees/route.ts';
const DETAIL_ROUTE = 'src/app/api/worktrees/[id]/route.ts';

const FORGET_MODULE = 'session-display-forget';
const FORGET_FILE = `src/lib/cli-tools/${FORGET_MODULE}.ts`;
const LIFECYCLE = 'src/lib/session/agent-session-lifecycle.ts';

const RECORD_MODULE = 'session-display-record';

/** The files of `src/lib/` the field may be written in. */
const FIELD_FILES: readonly string[] = [
  'src/lib/cli-tools/session-display-snapshot.ts',
  STATUS_HELPER,
  'src/lib/sidebar-utils.ts',
];

/**
 * The files of `src/lib/` that had the same word before, for something else. A
 * reference to the held status added to one of these later is not found.
 */
const SAME_WORD_FILES: Readonly<Record<string, string>> = {
  'src/lib/agent-health/claude3-reservation.ts': 'when a reservation began to be held',
  'src/lib/cli-tools/opencode-v2.ts': 'a variable inside one function: since when a row has not changed',
};

/** The files with an `import … from`, an `export … from` or an `import()` of the module. */
function importersOf(sources: readonly Source[], moduleName: string = MODULE): string[] {
  const specifier = new RegExp(`(?:from|import)\\s*\\(?\\s*['"][^'"]*\\b${moduleName}(?:\\.[jt]s)?['"]`);
  return sources.filter(({ text }) => specifier.test(text)).map(({ file }) => file).sort();
}

/**
 * Every statement that begins with `export`, up to its first parenthesis. All of
 * them, not the ones with a known name: a new way to read has a name nobody knows.
 */
function exportsOf(text: string): string[] {
  const { statements } = ts.createSourceFile('module.ts', text, ts.ScriptTarget.Latest, true);
  return statements
    .map((statement) => statement.getText())
    .filter((statement) => /^export\b/.test(statement))
    .map((statement) => statement.split('(')[0].trim());
}

/** The return type written on a function of the file; `none` without the type or the function. */
function returnTypeOf(text: string, functionName: string): string {
  const { statements } = ts.createSourceFile('module.ts', text, ts.ScriptTarget.Latest, true);
  const types = statements
    .filter(ts.isFunctionDeclaration)
    .filter(({ name }) => name?.text === functionName)
    .map(({ type }) => type?.getText() ?? 'none');
  return types.join(', ') || 'none';
}

/** What the file imports from the module, as it is written: `a`, `a as b`, `* as c`. */
function importedNamesOf(text: string, moduleName: string): string[] {
  const { statements } = ts.createSourceFile('module.ts', text, ts.ScriptTarget.Latest, true);
  const specifier = new RegExp(`\\b${moduleName}(?:\\.[jt]s)?['"]$`);
  return statements
    .filter(ts.isImportDeclaration)
    .filter(({ moduleSpecifier }) => specifier.test(moduleSpecifier.getText()))
    .flatMap(({ importClause }) => {
      const bindings = importClause?.namedBindings;
      const named = bindings === undefined ? [] : ts.isNamedImports(bindings) ? [...bindings.elements] : [bindings];
      return [importClause?.name, ...named].flatMap((node) => (node === undefined ? [] : [node.getText()]));
    });
}

/** The files that write the field although they are not among those that may. */
function strayReadersOf(sources: readonly Source[]): string[] {
  return sources
    .filter(({ file }) => file.startsWith('src/app/api/') || file.startsWith('src/lib/'))
    .filter(({ file, text }) => text.includes(FIELD) && !FIELD_FILES.includes(file) && !(file in SAME_WORD_FILES))
    .map(({ file }) => file)
    .sort();
}

const sources: Source[] = [];

beforeAll(() => {
  const root = process.cwd();
  walkTree(join(root, 'src'), (full, name, stat) => {
    if (stat.isDirectory() || !/\.tsx?$/.test(name)) return;
    sources.push({ file: relative(root, full).split(sep).join('/'), text: readFileSync(full, 'utf8') });
  });
  for (const file of [STATUS_HELPER, LIST_ROUTE, DETAIL_ROUTE]) {
    if (!sources.some((source) => source.file === file)) throw new Error(`前提: ${file} was not read`);
  }
});

describe('the held status is read by what shows it only (Issue #5027)', () => {
  it('[先に赤] the status helper and the two GETs are the importers of the decision', () => {
    expect(importersOf(sources)).toStrictEqual([STATUS_HELPER, LIST_ROUTE, DETAIL_ROUTE].sort());
  });

  it('[対照] the time is written in no other file of the API and of the library', () => {
    expect(strayReadersOf(sources)).toStrictEqual([]);
  });

  it('[対照] one line added to an operation is found by both', () => {
    const operation = 'src/app/api/worktrees/[id]/send/route.ts';
    if (!sources.some(({ file }) => file === operation)) throw new Error(`前提: ${operation} was not read`);
    const addTo = (line: string): Source[] =>
      sources.map((source) => (source.file === operation ? { ...source, text: `${source.text}\n${line}\n` } : source));

    expect({
      importer: importersOf(addTo(`import { held } from '@/lib/cli-tools/${MODULE}';`)).includes(operation),
      reader: strayReadersOf(addTo(`if (status.${FIELD} !== undefined) return;`)).includes(operation),
    }).toStrictEqual({ importer: true, reader: true });
  });

  it('[先に赤] what the start of an agent uses can forget the status, and cannot read it', () => {
    if (!sources.some(({ file }) => file === LIFECYCLE)) throw new Error(`前提: ${LIFECYCLE} was not read`);
    const text = sources.find(({ file }) => file === FORGET_FILE)?.text ?? '';
    const added = [
      "export { peekDisplayRecord } from '../tmux/session-display-record';",
      "export * from '../tmux/session-display-record';",
      'export const peek = peekDisplayRecord;',
    ];

    expect({
      exports: exportsOf(text),
      importers: importersOf(sources, FORGET_MODULE),
      foundWhenAdded: added.map((line) => exportsOf(`${text}\n${line}\n`).length - exportsOf(text).length),
    }).toStrictEqual({
      exports: ['export function forgetDisplayedStatus'],
      importers: [LIFECYCLE],
      foundWhenAdded: [1, 1, 1],
    });
  });

  it('[対照] what makes the status forgotten returns nothing', () => {
    const text = sources.find(({ file }) => file === FORGET_FILE)?.text ?? '';
    expect(returnTypeOf(text, 'forgetDisplayedStatus')).toBe('void');
  });

  it('[対照] only tmux.ts, the decision and the forget module import the record', () => {
    expect(importersOf(sources, RECORD_MODULE)).toStrictEqual(
      [FORGET_FILE, `src/lib/cli-tools/${MODULE}.ts`, 'src/lib/tmux/tmux.ts'].sort()
    );
  });

  it('[対照] the forget module takes only the drop from the record', () => {
    const text = sources.find(({ file }) => file === FORGET_FILE)?.text ?? '';
    expect(importedNamesOf(text, RECORD_MODULE)).toStrictEqual(['dropDisplayRecord']);
  });
});
