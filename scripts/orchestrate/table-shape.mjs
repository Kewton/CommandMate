/**
 * The one declaration of the sidecar's shape (Issue #4664 PR-2b r4 §2, r4.1 P1-3, r4.2 §3).
 *
 * contract.mjs `tableSidecar` (the writer) checks its output against `SIDECAR_SHAPE` before it hands
 * it on, and table-read.mjs `readSidecarFile` (the reader) checks what it read against the same
 * declaration: neither holds a list of its own of the keys, their types or which may be left out.
 * A field added here is written, read and tested in one step (tests/unit/scripts/orchestrate/
 * table-shape-4664.test.ts walks the declaration to make its rows).
 *
 * The words of a shape: `{ kind: 'const', value }`, `{ kind: 'string' }`, `{ kind: 'int' }`,
 * `{ kind: 'list', of }`, `{ kind: 'map', fields: { <name>: { shape, required, nullable } } }` (a key
 * not named is never allowed) and `{ kind: 'oneOf', of: [...] }`. A map field that is not `required`
 * may be left out; one that is `nullable` may be null. The four fields that are both — `item`,
 * `risk`, `table`, `table.writers` — read the same left out or null: `withNulls` hands them back as
 * null (r4.2 §3: what PR-2a's writer left out and what today's writes as null are one sidecar).
 *
 * Values only: no I/O, nothing thrown (`checkShape` answers a problem or null).
 */

const string = Object.freeze({ kind: 'string' });
/** A field that must be there and is never null. */
const required = (shape) => Object.freeze({ shape, required: true, nullable: false });
/** A field that may be left out or null (both read as null). */
const nullable = (shape) => Object.freeze({ shape, required: false, nullable: true });
const map = (fields) => Object.freeze({ kind: 'map', fields: Object.freeze(fields) });
const list = (of) => Object.freeze({ kind: 'list', of });

/** `<worktree>/.commandmate/tasks/table-<issue>.json`, as contract.mjs writes it. */
export const SIDECAR_SHAPE = map({
  version: required(Object.freeze({ kind: 'const', value: 1 })),
  issue: required(Object.freeze({ kind: 'int' })),
  key: required(string),
  item: nullable(string),
  scopeAreas: required(list(map({ area: required(string), pattern: required(string) }))),
  risk: nullable(
    Object.freeze({
      kind: 'oneOf',
      of: Object.freeze([map({ areas: required(list(string)) }), map({ none: required(string) })]),
    })
  ),
  table: nullable(
    map({
      test: required(string),
      oracle: required(string),
      writers: nullable(map({ grep: required(string), under: required(string) })),
    })
  ),
});

const isMapping = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const describe = (value) => (value === null ? 'null' : Array.isArray(value) ? 'a list' : typeof value);
const at = (where) => (where === '' ? 'the sidecar' : where);
const join = (where, name) => (where === '' ? String(name) : `${where}.${name}`);

/** The problem of `value` against `shape` at `where`, or null. Recursive; the caller catches. */
function problemOf(shape, value, where) {
  switch (shape.kind) {
    case 'const':
      return value === shape.value ? null : `${at(where)} is ${JSON.stringify(value) ?? describe(value)}, not ${JSON.stringify(shape.value)}`;
    case 'string':
      return typeof value === 'string' ? null : `${at(where)} is ${describe(value)}, not a string`;
    case 'int':
      return Number.isInteger(value) ? null : `${at(where)} is ${describe(value)}, not an integer`;
    case 'list': {
      if (!Array.isArray(value)) return `${at(where)} is ${describe(value)}, not a list`;
      for (let i = 0; i < value.length; i++) {
        const problem = problemOf(shape.of, value[i], join(where, i));
        if (problem !== null) return problem;
      }
      return null;
    }
    case 'map': {
      if (!isMapping(value)) return `${at(where)} is ${describe(value)}, not a mapping`;
      const extra = Object.keys(value).filter((name) => !Object.hasOwn(shape.fields, name));
      if (extra.length > 0) return `${at(where)} has keys the declaration does not name: ${extra.join(', ')}`;
      for (const [name, field] of Object.entries(shape.fields)) {
        const inner = value[name];
        if (inner === undefined) {
          if (field.required) return `${join(where, name)} is missing`;
          continue;
        }
        if (inner === null) {
          if (!field.nullable) return `${join(where, name)} is null`;
          continue;
        }
        const problem = problemOf(field.shape, inner, join(where, name));
        if (problem !== null) return problem;
      }
      return null;
    }
    case 'oneOf': {
      const problems = shape.of.map((alternative) => problemOf(alternative, value, where));
      return problems.includes(null) ? null : `${at(where)} is none of its forms (${problems.join('; ')})`;
    }
    default:
      return `the declaration has a shape of kind ${JSON.stringify(shape.kind)}`;
  }
}

/**
 * What is wrong with `value` against `shape` (a sentence), or null when nothing is. It never throws:
 * a value it cannot walk is a problem too.
 *
 * @param {unknown} shape
 * @param {unknown} value
 * @returns {string | null}
 */
export function checkShape(shape, value) {
  try {
    return problemOf(shape, value, '');
  } catch (error) {
    return `the value cannot be checked: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * `value` (which `checkShape` passed) with every field that may be left out and is left out set to
 * null, at every depth: one value whether the writer left a field out or wrote null (r4.2 §3).
 *
 * @template T
 * @param {unknown} shape
 * @param {T} value
 * @returns {T}
 */
export function withNulls(shape, value) {
  if (value === null || value === undefined) return value;
  if (shape.kind === 'list') return value.map((element) => withNulls(shape.of, element));
  if (shape.kind === 'oneOf') {
    const chosen = shape.of.find((alternative) => problemOf(alternative, value, '') === null);
    return chosen ? withNulls(chosen, value) : value;
  }
  if (shape.kind !== 'map') return value;
  const out = {};
  for (const [name, field] of Object.entries(shape.fields)) {
    if (value[name] === undefined) {
      if (field.nullable) out[name] = null;
      continue;
    }
    out[name] = withNulls(field.shape, value[name]);
  }
  return out;
}
