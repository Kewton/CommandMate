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
import { afterEach, describe, expect, it } from 'vitest';
import { classifySendAnswer, type SendAnswerInput } from '@/lib/send-outcome/classify-send-answer';
import { classifySendAnswer as copyClassify } from '../../../../scripts/flow/relay-io.mjs';
import { K1_EXTRA_ROWS, Q1_ROWS, TRANSPORT_ROWS, WIRE_ROWS } from '../../lib/send-outcome/send-answer-rows';

const RELAY_IO = path.resolve(__dirname, '../../../../scripts/flow/relay-io.mjs');
const BEGIN = '// BEGIN classifySendAnswer copy';
const END = '// END classifySendAnswer copy';

interface Row {
  key: string;
  input: SendAnswerInput;
}

const response = (status: number, contentType: string | null, bodyText: string): SendAnswerInput => (
  { kind: 'response', status, contentType, bodyText }
);

const ROWS: Row[] = [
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

function disagreements(classify: Classify): string[] {
  return ROWS.filter((row) => JSON.stringify(classify(row.input)) !== JSON.stringify(classifySendAnswer(row.input))).map((row) => row.key);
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

describe('[#4638] relay-io.mjs classifySendAnswer is the canon, row by row (form (b))', () => {
  it('the table covers every §2.2 row of the canon', () => {
    const rows = new Set(ROWS.map((row) => classifySendAnswer(row.input).row));
    const all = ['S1', 'S2', 'S3', 'S4', 'N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8', 'U1', 'U2', 'U3'];
    expect(all.filter((r) => !rows.has(r as never))).toEqual([]);
    expect(new Set(ROWS.map((row) => row.key)).size).toBe(ROWS.length);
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
  ])('%s → red on at least one row', async (_name, from, to) => {
    const source = copySource();
    expect(source.split(from).length - 1, `the mutation finds "${from}" once`).toBe(1);
    expect(disagreements(await loadCopy(source.replace(from, to))).length).toBeGreaterThan(0);
  });
});
