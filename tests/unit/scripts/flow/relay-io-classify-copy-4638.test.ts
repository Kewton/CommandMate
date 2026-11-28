/**
 * Issue #4638 (form (b), PM 11-29): `scripts/flow/relay-io.mjs` keeps a JS copy of the canon
 * `classifySendAnswer` (`src/lib/send-outcome/classify-send-answer.ts`) — relay-io imports nothing
 * outside scripts/flow and node:, and the canon cannot be shipped as `.mjs` (the CLI build has no
 * `allowJs`). This table pins the copy to the canon on every row of the K1 readers' table (§2.2
 * S1–S4・N1–N8・U1–U3: WIRE_ROWS, Q1_ROWS, TRANSPORT_ROWS and the K1 extra rows), by the whole
 * answer: fact, row, relayOwned, consultRelay.
 *
 * Positive controls: the copy's source, taken between its BEGIN/END markers, run from a temporary
 * directory as it is, agrees on every row; each mutation of it (a row shifted, a code dropped, a
 * bound moved) disagrees on at least one row — so an edit of the copy that the canon does not have
 * is red here.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PRE_SEND_REFUSAL_CODES,
  PRE_SEND_REFUSAL_PREFIX,
  classifySendAnswer,
  type SendAnswerInput,
} from '@/lib/send-outcome/classify-send-answer';
import { classifySendAnswer as copyClassify } from '../../../../scripts/flow/relay-io.mjs';
import { JSON_TYPE, K1_EXTRA_ROWS, Q1_ROWS, TRANSPORT_ROWS, WIRE_ROWS } from '../../lib/send-outcome/send-answer-rows';

const RELAY_IO = path.resolve(__dirname, '../../../../scripts/flow/relay-io.mjs');
const CANON = path.resolve(__dirname, '../../../../src/lib/send-outcome/classify-send-answer.ts');
const BEGIN = '// BEGIN classifySendAnswer copy';
const END = '// END classifySendAnswer copy';

interface Row {
  key: string;
  input: SendAnswerInput;
}

const response = (status: number, contentType: string | null, bodyText: string): SendAnswerInput => (
  { kind: 'response', status, contentType, bodyText }
);

/**
 * N5 (#4638 review a P2-1・b P2-2, disposition 1): one row per code of the canon's own set and one for its
 * prefix, made from the canon's exports — so a code the copy drops, or one the canon adds, is a row
 * the two disagree on. Plus the role refusals by name and their near misses (lower case, no `_`).
 */
function n5Rows(codes: Iterable<string> | undefined, prefix: string | undefined): Row[] {
  const refusal = (key: string, status: number, code: string): Row => (
    { key, input: response(status, JSON_TYPE, JSON.stringify({ error: 'x', code })) }
  );
  return [
    ...[...(codes ?? [])].map((code) => refusal(`n5 409 ${code} without sendOutcome (the canon's set)`, 409, code)),
    ...(prefix === undefined ? [] : [refusal(`n5 409 ${prefix}ANY without sendOutcome (the canon's prefix)`, 409, `${prefix}ANY`)]),
  ];
}

const N5_ROWS: Row[] = [
  ...n5Rows(PRE_SEND_REFUSAL_CODES, PRE_SEND_REFUSAL_PREFIX),
  { key: 'n5 409 ROLE_CONDITION_UNMET without sendOutcome', input: response(409, JSON_TYPE, JSON.stringify({ error: 'x', code: 'ROLE_CONDITION_UNMET' })) },
  { key: 'n5 409 ROLE_LAUNCH_REFUSED without sendOutcome', input: response(409, JSON_TYPE, JSON.stringify({ error: 'x', code: 'ROLE_LAUNCH_REFUSED' })) },
  { key: 'u2 409 role_condition_unmet (lower case) without sendOutcome', input: response(409, JSON_TYPE, JSON.stringify({ error: 'x', code: 'role_condition_unmet' })) },
  { key: 'u2 409 ROLEX (no underscore) without sendOutcome', input: response(409, JSON_TYPE, JSON.stringify({ error: 'x', code: 'ROLEX' })) },
];

/** A `cause` chain that loops (a → b → a), and one that is its own cause. */
function causeLoop(): Error {
  const a = new Error('a') as Error & { cause?: unknown };
  const b = new Error('b', { cause: a });
  a.cause = b;
  return a;
}
const selfCaused = (): Error => {
  const e = new Error('self') as Error & { cause?: unknown };
  e.cause = e;
  return e;
};

/** #4638 review b P3 (disposition 4): the branches no shared row reaches (M17・M18・M19). */
const BRANCH_ROWS: Row[] = [
  {
    key: "s2 201 ChatMessage, sendOutcome 'unknown', ask.sendState 'not_sent' (S2 reads the ask)",
    input: response(201, JSON_TYPE, JSON.stringify({ id: 'm', role: 'user', content: 'x', timestamp: '2026-01-01T00:00:00.000Z', sendOutcome: 'unknown', ask: { sendState: 'not_sent' } })),
  },
  { key: 'u2 307 PROMPT_WAITING (a 3xx is not an N5 status)', input: response(307, JSON_TYPE, JSON.stringify({ error: 'x', code: 'PROMPT_WAITING' })) },
  { key: 'u3 a cause chain that loops (a → b → a)', input: { kind: 'error', error: causeLoop() } },
  { key: 'u3 an error that is its own cause', input: { kind: 'error', error: selfCaused() } },
];

const ROWS: Row[] = [
  ...N5_ROWS,
  ...BRANCH_ROWS,
  ...WIRE_ROWS.map((w) => ({ key: `wire ${w.row} ${w.name}`, input: response(w.status, w.contentType, w.body) })),
  ...Q1_ROWS.map((q) => ({ key: `2xx ${q.name}`, input: response(q.answer.status, q.answer.contentType, q.answer.body) })),
  ...K1_EXTRA_ROWS.map((e) => ({ key: `extra ${e.name}`, input: response(e.answer.status, e.answer.contentType, e.answer.body) })),
  ...TRANSPORT_ROWS.map((t): Row => ({ key: `transport ${t.row} ${t.name}`, input: { kind: 'error', error: t.cliError } })),
  // What relay-io's own `call` keeps when `fetch` throws (Node's undici shapes), beside the CLI's wrapped ones.
  {
    key: 'transport N7 fetch failed ← ECONNREFUSED (Node fetch, unwrapped)',
    input: { kind: 'error', error: new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }) },
  },
  {
    key: 'transport N7 AggregateError, both refused (IPv4 and IPv6)',
    input: {
      kind: 'error',
      error: new TypeError('fetch failed', {
        cause: Object.assign(new AggregateError([
          Object.assign(new Error('a'), { code: 'ECONNREFUSED' }),
          Object.assign(new Error('b'), { code: 'ECONNREFUSED' }),
        ]), { code: 'ECONNREFUSED' }),
      }),
    },
  },
  {
    key: 'transport U3 AggregateError, one refused one timed out',
    input: {
      kind: 'error',
      error: new TypeError('fetch failed', {
        cause: Object.assign(new AggregateError([
          Object.assign(new Error('a'), { code: 'ECONNREFUSED' }),
          Object.assign(new Error('b'), { code: 'ETIMEDOUT' }),
        ]), { code: 'ECONNREFUSED' }),
      }),
    },
  },
  {
    key: 'transport U3 TimeoutError (AbortSignal.timeout)',
    input: { kind: 'error', error: new DOMException('The operation was aborted due to timeout', 'TimeoutError') },
  },
  { key: 'transport U3 a thrown string', input: { kind: 'error', error: 'boom' } },
  { key: 'transport U3 nothing thrown (undefined)', input: { kind: 'error', error: undefined } },
];

type Classify = (input: SendAnswerInput) => unknown;

function disagreements(classify: Classify, rows: readonly Row[] = ROWS, reference: Classify = classifySendAnswer): string[] {
  return rows.filter((row) => JSON.stringify(classify(row.input)) !== JSON.stringify(reference(row.input))).map((row) => row.key);
}

function copySource(): string {
  const src = fs.readFileSync(RELAY_IO, 'utf8');
  const begin = src.indexOf(BEGIN);
  const end = src.indexOf(END);
  expect(begin, 'the BEGIN marker').toBeGreaterThan(0);
  expect(end, 'the END marker').toBeGreaterThan(begin);
  return src.slice(begin + BEGIN.length, end);
}

let tmp: string | null = null;
afterEach(() => {
  if (tmp !== null) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = null;
});

async function loadCopy(source: string): Promise<Classify> {
  tmp ??= fs.mkdtempSync(path.join(os.tmpdir(), 'relay-io-copy-4638-'));
  const file = path.join(tmp, `copy-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(file, source);
  const mod = (await import(pathToFileURL(file).href)) as { classifySendAnswer: Classify };
  return mod.classifySendAnswer;
}

/** The canon, edited by `from` → `to`, as JS from the temporary directory (the repository's file is not written). */
async function loadCanon(from: string, to: string): Promise<{ classify: Classify; codes?: ReadonlySet<string>; prefix?: string }> {
  const source = fs.readFileSync(CANON, 'utf8');
  expect(source.split(from).length - 1, `the canon edit finds "${from}" once`).toBe(1);
  const js = ts.transpileModule(source.replace(from, to), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  tmp ??= fs.mkdtempSync(path.join(os.tmpdir(), 'relay-io-copy-4638-'));
  const file = path.join(tmp, `canon-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(file, js);
  const mod = (await import(pathToFileURL(file).href)) as {
    classifySendAnswer: Classify; PRE_SEND_REFUSAL_CODES?: ReadonlySet<string>; PRE_SEND_REFUSAL_PREFIX?: string;
  };
  return { classify: mod.classifySendAnswer, codes: mod.PRE_SEND_REFUSAL_CODES, prefix: mod.PRE_SEND_REFUSAL_PREFIX };
}

describe('[#4638] relay-io.mjs classifySendAnswer is the canon, row by row (form (b))', () => {
  it('the table covers every §2.2 row of the canon', () => {
    const rows = new Set(ROWS.map((row) => classifySendAnswer(row.input).row));
    const all = ['S1', 'S2', 'S3', 'S4', 'N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8', 'U1', 'U2', 'U3'];
    expect(all.filter((r) => !rows.has(r as never))).toEqual([]);
    expect(new Set(ROWS.map((row) => row.key)).size).toBe(ROWS.length);
  });

  it("the N5 rows are made from the canon's own set and prefix (exported, #4638 disposition 1)", () => {
    expect(PRE_SEND_REFUSAL_CODES instanceof Set, 'the canon exports PRE_SEND_REFUSAL_CODES').toBe(true);
    expect(typeof PRE_SEND_REFUSAL_PREFIX, 'the canon exports PRE_SEND_REFUSAL_PREFIX').toBe('string');
    const made = N5_ROWS.filter((row) => row.key.endsWith("(the canon's set)") || row.key.endsWith("(the canon's prefix)"));
    expect(made).toHaveLength((PRE_SEND_REFUSAL_CODES?.size ?? 0) + 1);
    expect(made.map((row) => classifySendAnswer(row.input).row)).toEqual(made.map(() => 'N5'));
  });

  it.each(ROWS.map((row) => [row.key, row] as const))('%s', (_key, row) => {
    expect(copyClassify(row.input)).toEqual(classifySendAnswer(row.input));
  });

  it('the copy names its canon at its head (#4638)', () => {
    const src = fs.readFileSync(RELAY_IO, 'utf8');
    const head = src.slice(Math.max(0, src.indexOf(BEGIN) - 600), src.indexOf(BEGIN));
    expect(head).toContain('正本は src/lib/send-outcome/classify-send-answer.ts。ここを直すときは正本と同じ表で一致を確かめる（#4638）');
  });
});

describe('[#4638] the copy table catches an edit of the copy (positive controls)', () => {
  it('(negative control) the copy as it is, run from a temporary directory, agrees on every row', async () => {
    expect(disagreements(await loadCopy(copySource()))).toEqual([]);
  });

  it.each([
    ['a row shifted: N2 answered as N1', "result('not_sent', 'N2')", "result('not_sent', 'N1')"],
    ['a pre-send code dropped: ROSTER_CHANGED', "  'ROSTER_CHANGED',\n", ''],
    ['the 2xx bound moved: 200 is not a success', 'input.status >= 200', 'input.status >= 201'],
    ['N4 owned: RELAY_BIND_CONFLICT relayOwned true', 'relayOwned: false', 'relayOwned: true'],
    ['N7 widened: any error with a code is refused', "node.code === 'ECONNREFUSED'", 'node.code !== undefined'],
    ['S4 consultRelay dropped', "if (body === null) return result('unknown', 'S4', true);", "if (body === null) return result('unknown', 'S4');"],
    // #4638 review b (disposition 1・2・4): the mutations that stayed green on ec4066474's rows.
    ['M6b a pre-send code dropped: ASK_ID_CONFLICT', "  'ASK_ID_CONFLICT',\n", ''],
    ['M6c a pre-send code dropped: INVALID_PATH', "  'INVALID_PATH',\n", ''],
    ['M15 the ROLE_ prefix test dropped', ' || code.startsWith(PRE_SEND_REFUSAL_PREFIX)', ''],
    ['M15b the prefix widened: ROLE (ROLEX is a refusal)', "const PRE_SEND_REFUSAL_PREFIX = 'ROLE_';", "const PRE_SEND_REFUSAL_PREFIX = 'ROLE';"],
    ['M15c the prefix read case-blind', 'code.startsWith(PRE_SEND_REFUSAL_PREFIX)', 'code.toUpperCase().startsWith(PRE_SEND_REFUSAL_PREFIX)'],
    ["M14 sendOutcome not_sent with a disagreeing ask is not_sent (U1's weaker dropped)", "    if (fact !== 'not_sent') return result('unknown', 'U1');\n", ''],
    ['M17 S2 ignores the ask', "return result(fact, 'S2', fact === 'unknown');", "return result('sent', 'S2');"],
    ['M18 a cause loop reads as refused', 'if (seen.has(current)) return false;', 'if (seen.has(current)) return true;'],
    ['M19 the N5 status bound 400 → 300', 'status >= 400 && status < 600', 'status >= 300 && status < 600'],
  ])('%s → red on at least one row', async (_name, from, to) => {
    const source = copySource();
    expect(source.split(from).length - 1, `the mutation finds "${from}" once`).toBe(1);
    expect(disagreements(await loadCopy(source.replace(from, to))).length).toBeGreaterThan(0);
  });
});

describe("[#4638] the copy table catches an edit of the canon's N5 set or prefix (positive controls, disposition 1)", () => {
  it('(negative control) the canon as it is, run as JS from a temporary directory, agrees with the copy on its own N5 rows', async () => {
    const canon = await loadCanon("const MAX_CAUSE_DEPTH = 6;", "const MAX_CAUSE_DEPTH = 6;");
    expect(canon.codes instanceof Set, 'the canon exports PRE_SEND_REFUSAL_CODES').toBe(true);
    expect(disagreements(copyClassify as Classify, [...n5Rows(canon.codes, canon.prefix), ...ROWS], canon.classify)).toEqual([]);
  });

  it.each([
    ['the canon adds a code to its set', "  'ROSTER_CHANGED',\n]);", "  'ROSTER_CHANGED',\n  'NEW_PRE_SEND_CODE',\n]);"],
    ['the canon renames its prefix', "PRE_SEND_REFUSAL_PREFIX = 'ROLE_';", "PRE_SEND_REFUSAL_PREFIX = 'RULE_';"],
  ])('%s → the copy is red on the rows made from it', async (_name, from, to) => {
    const canon = await loadCanon(from, to);
    expect(disagreements(copyClassify as Classify, n5Rows(canon.codes, canon.prefix), canon.classify).length).toBeGreaterThan(0);
  });
});
