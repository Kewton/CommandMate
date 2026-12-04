/**
 * The sidecar's shape has one declaration (Issue #4664 PR-2b r4 §2, r4.1 P1-3, r4.2 §3).
 *
 * ## What was wrong
 *
 * r1〜r3 held the sidecar's shape in three places — contract.mjs's literal (the writer),
 * table-read.mjs `sidecarFormProblem` and table-contract.mjs `sidecarShapeProblem` (the readers) —
 * each its own sum of per-field checks. A field one reader forgot read as fine: a sidecar without
 * `key` was `read` (a3-P1-2).
 *
 * ## What this holds
 *
 * scripts/orchestrate/table-shape.mjs exports `SIDECAR_SHAPE` (the one declaration; map fields are
 * `{ shape, required, nullable }`) and `checkShape(shape, value)` (a problem, or null; it never
 * throws). The rows are made by machine, never by hand:
 *
 *   - the paths are walked from `SIDECAR_SHAPE` (from the writer's outputs while it does not exist;
 *     one `it` holds the two walks equal, so the rows are the same either way);
 *   - every path gets the mutations {none, delete the key, null, another type, an extra key in the
 *     mapping}, applied to a writer's output (contract.mjs `tableSidecar`) that has the path;
 *   - the positive table is the writer's output for `risk` × `table` × `item`, with each of the four
 *     nullable fields left out, null, or as written — all combinations.
 *
 * The expectation is table-r4-4664.oracle.ts's; the read is table-read.mjs `readSidecarFile` on a
 * worktree under os.tmpdir() (removed after each row). The row counts are asserted.
 *
 * table-shape.mjs does not exist before r4's step 2: it is loaded by its path at run time, so this
 * file is red there (not a type error).
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { tableSidecar } from '../../../../scripts/orchestrate/contract.mjs';
import { readSidecarFile } from '../../../../scripts/orchestrate/table-read.mjs';
import { defineTableTest, type AlikeSpec, type TableRow } from '@tests/helpers/table-test';
import {
  NULLABLE_SIDECAR_PATHS,
  REQUIRED_SIDECAR_KEYS,
  SHAPE_ISSUE,
  SHAPE_KEY,
  SHAPE_RISK,
  SHAPE_TABLE,
  shapeOracle,
  writtenOracle,
  type ShapeMutation,
} from './table-r4-4664.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const SHAPE_MODULE = path.join(REPO_ROOT, 'scripts/orchestrate/table-shape.mjs');

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type ShapeModule = { SIDECAR_SHAPE?: unknown; checkShape?: (shape: unknown, value: unknown) => unknown };

const shapeModule: ShapeModule | null = await import(pathToFileURL(SHAPE_MODULE).href).catch(() => null);

// ---------------------------------------------------------------------------------------------
// the writer's outputs: contract.mjs tableSidecar over risk × table × item
// ---------------------------------------------------------------------------------------------

const RISKS = { null: null, areas: SHAPE_RISK.areas, none: SHAPE_RISK.none } as const;
const TABLES = { null: null, plain: SHAPE_TABLE.plain, writers: SHAPE_TABLE.writers } as const;
const ITEMS = { null: null, d2: 'd2' } as const;

function written(risk: keyof typeof RISKS, table: keyof typeof TABLES, item: keyof typeof ITEMS): Record<string, Json> {
  const out = tableSidecar({
    issue: SHAPE_ISSUE,
    key: SHAPE_KEY,
    item: ITEMS[item],
    scope: ['scripts/orchestrate/**'],
    risk: structuredClone(RISKS[risk]),
    table: structuredClone(TABLES[table]),
  });
  return JSON.parse(JSON.stringify(out));
}

const WRITTEN: Record<string, Json>[] = [];
for (const risk of Object.keys(RISKS) as (keyof typeof RISKS)[]) {
  for (const table of Object.keys(TABLES) as (keyof typeof TABLES)[]) {
    for (const item of Object.keys(ITEMS) as (keyof typeof ITEMS)[]) WRITTEN.push(written(risk, table, item));
  }
}

// ---------------------------------------------------------------------------------------------
// the paths: walked from the declaration (or from the writer's outputs before it exists)
// ---------------------------------------------------------------------------------------------

const join = (prefix: string, name: string) => (prefix === '' ? name : `${prefix}.${name}`);
const isMapping = (value: unknown): value is Record<string, Json> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Every path of a value: the keys of its mappings, `.0` for a list's first element. */
function walkValue(value: Json, prefix: string, out: Set<string>): void {
  if (Array.isArray(value)) {
    if (value.length === 0) return;
    out.add(join(prefix, '0'));
    walkValue(value[0], join(prefix, '0'), out);
  } else if (isMapping(value)) {
    for (const [key, inner] of Object.entries(value)) {
      out.add(join(prefix, key));
      walkValue(inner, join(prefix, key), out);
    }
  }
}

interface DeclaredField {
  path: string;
  required: unknown;
  nullable: unknown;
}

/** Every path of the declaration (r4 §2.1: const / string / int / list / map / oneOf), with a map field's flags. */
function walkShape(shape: unknown, prefix: string, fields: DeclaredField[], seen: Set<string>): void {
  if (!isMapping(shape as Json)) return;
  const node = shape as Record<string, unknown>;
  if (node.kind === 'list') {
    const p = join(prefix, '0');
    if (!seen.has(p)) {
      seen.add(p);
      fields.push({ path: p, required: undefined, nullable: undefined });
    }
    walkShape(node.of, p, fields, seen);
  } else if (node.kind === 'map') {
    for (const [name, field] of Object.entries((node.fields ?? {}) as Record<string, Record<string, unknown>>)) {
      const p = join(prefix, name);
      if (!seen.has(p)) {
        seen.add(p);
        fields.push({ path: p, required: field.required, nullable: field.nullable });
      }
      walkShape(field.shape, p, fields, seen);
    }
  } else if (node.kind === 'oneOf') {
    for (const alternative of (node.of ?? []) as unknown[]) walkShape(alternative, prefix, fields, seen);
  }
}

const WRITER_PATHS = new Set<string>();
for (const value of WRITTEN) walkValue(value, '', WRITER_PATHS);

const DECLARED: DeclaredField[] = [];
if (shapeModule?.SIDECAR_SHAPE !== undefined) walkShape(shapeModule.SIDECAR_SHAPE, '', DECLARED, new Set());

const sortedPaths = (paths: Iterable<string>) => [...paths].sort();
/** The rows' paths: the root ('') and every declared path; the writer's while there is no declaration. */
const PATHS = ['', ...sortedPaths(DECLARED.length > 0 ? DECLARED.map((field) => field.path) : WRITER_PATHS)];

const valueAt = (root: Json, dotted: string): Json | undefined => {
  if (dotted === '') return root;
  let at: Json | undefined = root;
  for (const part of dotted.split('.')) {
    if (at === null || at === undefined || typeof at !== 'object') return undefined;
    at = Array.isArray(at) ? at[Number(part)] : (at as Record<string, Json>)[part];
  }
  return at;
};

/** The first writer's output in which `dotted` holds a value that is not null (the base the mutation is applied to). */
function baseFor(dotted: string): Record<string, Json> | null {
  return WRITTEN.find((value) => {
    const at = valueAt(value, dotted);
    return at !== undefined && at !== null;
  }) ?? null;
}

const isListElement = (dotted: string) => /(^|\.)\d+$/.test(dotted);
const isMapPath = (dotted: string) => {
  const base = baseFor(dotted);
  return base !== null && isMapping(valueAt(base, dotted) as Json);
};

function otherType(value: Json): Json {
  if (typeof value === 'string') return 1;
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) return 'a list was here';
  if (isMapping(value)) return [];
  return 'x';
}

/** `base` with `mutation` applied at `dotted` (a fresh copy). */
function mutate(base: Record<string, Json>, dotted: string, mutation: ShapeMutation): Json {
  const copy = structuredClone(base) as Json;
  if (mutation === 'none') return copy;
  if (dotted === '') {
    if (mutation === 'null') return null;
    if (mutation === 'wrongType') return otherType(copy);
    return { ...(copy as Record<string, Json>), extraKey: 1 };
  }
  const parts = dotted.split('.');
  const last = parts.pop() as string;
  const parent = valueAt(copy, parts.join('.')) as Record<string, Json> | Json[];
  const slot = Array.isArray(parent) ? Number(last) : last;
  const current = (parent as Record<string | number, Json>)[slot];
  if (mutation === 'delete') delete (parent as Record<string, Json>)[last];
  else if (mutation === 'null') (parent as Record<string | number, Json>)[slot] = null;
  else if (mutation === 'wrongType') (parent as Record<string | number, Json>)[slot] = otherType(current);
  else (current as Record<string, Json>).extraKey = 1;
  return copy;
}

// ---------------------------------------------------------------------------------------------
// the worktree under os.tmpdir()
// ---------------------------------------------------------------------------------------------

let tmp: string | null = null;
afterEach(() => {
  if (tmp !== null) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = null;
});

function readWritten(value: Json): ReturnType<typeof readSidecarFile> {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-table-shape-4664-'));
  const file = path.join(tmp, '.commandmate', 'tasks', `table-${SHAPE_ISSUE}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
  return readSidecarFile(tmp, SHAPE_ISSUE);
}

// ---------------------------------------------------------------------------------------------
// the declaration
// ---------------------------------------------------------------------------------------------

describe('table-shape.mjs: one declaration, which the writer and the readers are made from (r4 §2, r4.2 §3)', () => {
  it('exports SIDECAR_SHAPE and checkShape', () => {
    expect(shapeModule, `${SHAPE_MODULE} is loaded`).not.toBeNull();
    expect(typeof shapeModule?.SIDECAR_SHAPE).toBe('object');
    expect(typeof shapeModule?.checkShape).toBe('function');
  });

  it('declares exactly the paths the writer writes (contract.mjs tableSidecar over risk × table × item)', () => {
    expect(sortedPaths(DECLARED.map((field) => field.path))).toEqual(sortedPaths(WRITER_PATHS));
  });

  it('the top-level and nested map fields: the four nullable ones are { required: false, nullable: true }, every other one { required: true, nullable: false }', () => {
    const fields = DECLARED.filter((field) => !isListElement(field.path));
    expect(fields.length).toBeGreaterThan(0);
    const flags = Object.fromEntries(fields.map((field) => [field.path, { required: field.required, nullable: field.nullable }]));
    const expected = Object.fromEntries(
      fields.map((field) => {
        const nullable = (NULLABLE_SIDECAR_PATHS as readonly string[]).includes(field.path);
        return [field.path, { required: !nullable, nullable }];
      })
    );
    expect(flags).toEqual(expected);
    for (const key of REQUIRED_SIDECAR_KEYS) expect(flags[key], key).toEqual({ required: true, nullable: false });
  });

  it('checkShape never throws, and answers null for every writer output', () => {
    const check = shapeModule?.checkShape;
    expect(typeof check).toBe('function');
    for (const value of WRITTEN) expect(check!(shapeModule!.SIDECAR_SHAPE, value)).toBeNull();
    for (const odd of [null, undefined, 1, 'x', [], {}, { version: 1 }]) expect(() => check!(shapeModule!.SIDECAR_SHAPE, odd)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------
// the negative table: every path × every mutation
// ---------------------------------------------------------------------------------------------

const MUTATIONS: ShapeMutation[] = ['none', 'delete', 'null', 'wrongType', 'extraKey'];
const SHAPE_EXCLUDE = [
  { when: (row: TableRow) => row.mutation === 'delete' && (row.path === '' || isListElement(row.path as string)), reason: 'the root and a list element have no key to delete' },
  { when: (row: TableRow) => row.mutation === 'extraKey' && !(row.path === '' || isMapPath(row.path as string)), reason: 'only a mapping takes an extra key' },
  { when: (row: TableRow) => row.path !== '' && baseFor(row.path as string) === null, reason: 'no writer output holds a value at the path (the declaration test above is red then)' },
];
const shapeExcluded = (row: TableRow) => SHAPE_EXCLUDE.some((exclusion) => exclusion.when(row));
const NEUTRAL_PATH = 'version';

/** Paths that answer as `version` does on every mutation both keep (required, not nullable): alike by the declaration, not by hand. */
const PATH_ALIKE: AlikeSpec[] = PATHS.filter((p) => p !== NEUTRAL_PATH)
  .filter((p) =>
    !MUTATIONS.some((mutation) => {
      const row = { path: p, mutation };
      const neutral = { path: NEUTRAL_PATH, mutation };
      return !shapeExcluded(row) && !shapeExcluded(neutral) && JSON.stringify(shapeOracle(row)) !== JSON.stringify(shapeOracle(neutral));
    })
  )
  .map((value) => ({ value, reason: `required and not nullable like ${NEUTRAL_PATH}: the same answer on every mutation both rows take` }));

const SHAPE_ROWS_EXPECTED = 78;
const shapeHandle = defineTableTest({
  name: `the sidecar's shape: ${PATHS.length} paths × ${MUTATIONS.length} mutations, read by readSidecarFile (r4.2 §3)`,
  axes: {
    path: { values: PATHS, neutral: NEUTRAL_PATH, alike: PATH_ALIKE },
    mutation: { values: MUTATIONS, neutral: 'none' },
  },
  exclude: SHAPE_EXCLUDE,
  oracle: shapeOracle,
  run: (row) => {
    const base = row.path === '' ? WRITTEN[WRITTEN.length - 1] : (baseFor(row.path as string) as Record<string, Json>);
    return { state: readWritten(mutate(base, row.path as string, row.mutation as ShapeMutation)).state };
  },
});

// ---------------------------------------------------------------------------------------------
// the positive table: the writer's output, the four nullable fields left out / null / as written
// ---------------------------------------------------------------------------------------------

const OMIT_ALIKE = 'left out and null read the same (r4.2 §3: the four nullable fields are normalized to null)';
const WRITTEN_ROWS_EXPECTED = 60;
const writtenHandle = defineTableTest({
  name: 'the writer\'s output with item × risk × table left out / null / as written: 3 × 4 × 5 rows, all read (r4.2 §3)',
  axes: {
    item: { values: [null, 'd2', 'omit'], neutral: null, alike: [{ value: 'omit', reason: OMIT_ALIKE }] },
    risk: { values: [null, 'areas', 'none', 'omit'], neutral: null, alike: [{ value: 'omit', reason: OMIT_ALIKE }] },
    table: { values: [null, 'plain', 'writers', 'omit', 'writersOmitted'], neutral: null, alike: [{ value: 'omit', reason: OMIT_ALIKE }] },
  },
  oracle: writtenOracle,
  run: (row) => {
    const value = written(
      row.risk === 'areas' || row.risk === 'none' ? row.risk : 'null',
      row.table === 'writers' ? 'writers' : row.table === 'plain' || row.table === 'writersOmitted' ? 'plain' : 'null',
      row.item === 'd2' ? 'd2' : 'null'
    );
    if (row.item === 'omit') delete value.item;
    if (row.risk === 'omit') delete value.risk;
    if (row.table === 'omit') delete value.table;
    if (row.table === 'writersOmitted') delete (value.table as Record<string, Json>).writers;
    const read = readWritten(value);
    return read.state === 'read' ? { state: read.state, value: read.value } : { state: read.state };
  },
});

describe('the row counts of the two shape tables (made by machine from the declaration and the writer)', () => {
  it(`negative: ${SHAPE_ROWS_EXPECTED} rows, positive: ${WRITTEN_ROWS_EXPECTED} rows`, () => {
    expect({ shape: shapeHandle.rows.length, written: writtenHandle.rows.length }).toEqual({
      shape: SHAPE_ROWS_EXPECTED,
      written: WRITTEN_ROWS_EXPECTED,
    });
  });
});
