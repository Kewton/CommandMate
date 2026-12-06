/**
 * The table seal (Issue #4664 PR-2b α; r6.5 §1-1〜§1-4, T5, and the rule table C1・C4 of the brief),
 * held to table-seal-4664.oracle.ts, which imports nothing from the product.
 *
 * - Table F (T5 and §1-3's table): the facts of one branch — the marker in the head, a D / T of the
 *   marker, a change in an area, the history's shape, the root's marker, the sidecar — judged by
 *   table-judge.mjs `judgeFacts`, and the kind of seal table-seal.mjs `sealFor` writes for them.
 *   Every fail has `acts ≠ false` (checked over every row as a property too): a table that fails is
 *   never "no seal".
 * - Table S (C1): merge-pr's step 4 after the wait, `sealStep4`, over the input's state × the latest
 *   precheck of the HEAD saying table=fail × the seal (absent, unreadable, the acceptance, the
 *   acceptance with each field changed, a key added, a newline, cut short, keys in another order,
 *   the rejection). The input's facts throw on any read: step 4 judges nothing (Q3), and the result
 *   is the same as with facts that read (a control row shows `sealFor` throws on that input).
 * - Table A (C4): `sealAllows` over the write's kind × the seal. A rejection is never allowed, even
 *   with the acceptance of another version on disk. The function that builds the acceptance is not
 *   exported (the export list is fixed below).
 *
 * The product is loaded per row (`import()`), so a row is red on its own while the module is missing.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  type AllowsRow,
  type AllowsSeal,
  type FactsRow,
  type Step4Row,
  type Step4Seal,
  DATA_FILE,
  DOCS_FILE,
  MARKER,
  acceptText,
  allowsOracle,
  factsOracle,
  rejectText,
  step4Oracle,
} from './table-seal-4664.oracle';
import { type GateRow, type GateSeal, sealGateOracle } from './table-permit-4664.oracle';

const SEAL_MODULE = '../../../../scripts/orchestrate/table-seal.mjs';
const JUDGE_MODULE = '../../../../scripts/orchestrate/table-judge.mjs';

type Facts = Record<string, unknown>;
type SealRead = { state: 'absent' } | { state: 'read'; bytes: Buffer } | { state: 'unreadable'; why: string };
type Write = { kind: string; bytes: string | null };
interface SealModule {
  sealGate: (args: Record<string, unknown>) => 'pass' | 'stop';
  judgeDigest: (readFile?: (name: string) => Buffer | string) => string | null;
  JUDGE_FILES: readonly string[];
  JUDGE: string | null;
  sealFor: (args: Record<string, unknown>) => { judged: unknown; write: Write };
  sealAllows: (sealed: { judged: unknown; write: Write }, seal: SealRead) => boolean;
  sealStep4: (args: Record<string, unknown>) => 'run' | 'stop';
}
interface JudgeModule {
  judgeFacts: (facts: Facts) => { verdict: string; acts: unknown; reasons: Array<{ code: string }>; waived?: string };
}

const loadSeal = async (): Promise<SealModule> => (await import(SEAL_MODULE)) as SealModule;
const loadJudge = async (): Promise<JudgeModule> => (await import(JUDGE_MODULE)) as JudgeModule;

const ISSUE = 4664;
const HEAD = 'a'.repeat(40);
const BASE_OID = 'b'.repeat(40);
const BASE_REF = 'origin/develop';
const TIN = 'c'.repeat(64);
const JUDGE = 'd'.repeat(64);
const OWN = 'e'.repeat(40);
const MERGE = 'f'.repeat(40);
const SIDE = '1'.repeat(40);
const ROOT = '2'.repeat(40);

// ----------------------------------------------------------------------------- Table F (T5, §1-3)

const SIDECARS = {
  declares: { risk: { areas: ['data'] }, table: { test: 'tests/unit/x/t.test.ts', oracle: 'tests/unit/x/t.oracle.ts', writers: null } },
  empty: { risk: null, table: null },
  waiver: { risk: { none: '理由' }, table: null },
} as const;

function factsOf(row: FactsRow): Facts {
  const changes = [{ path: row.area === 'data' ? DATA_FILE : DOCS_FILE, status: 'M' }];
  if (row.markerChange !== 'none') changes.push({ path: MARKER, status: row.markerChange });
  const history = { own: [[OWN, BASE_OID]], empty: [], merges: [[MERGE, BASE_OID, SIDE]], root: [[ROOT]] }[row.history];
  const sidecar =
    row.sidecar === 'absent'
      ? { state: 'absent', value: null }
      : { state: 'read', value: { version: 1, issue: ISSUE, key: '4664-alpha', item: null, scopeAreas: [], ...SIDECARS[row.sidecar] } };
  return {
    item: null,
    baseRef: BASE_REF,
    head: HEAD,
    marker: row.marker,
    history,
    root: row.history === 'own' ? row.root : null,
    changes,
    sidecar,
  };
}

const readInput = (facts: Facts) => ({ state: 'read', facts, tin: TIN });

const FACTS_AXES = {
  marker: { values: ['present', 'absent'], neutral: 'present' },
  markerChange: { values: ['none', 'D', 'T'], neutral: 'none' },
  area: { values: ['data', 'none'], neutral: 'data' },
  history: { values: ['own', 'empty', 'merges', 'root'], neutral: 'own' },
  root: { values: ['present', 'absent'], neutral: 'present' },
  sidecar: { values: ['declares', 'absent', 'empty', 'waiver'], neutral: 'declares' },
};

defineTableTest({
  name: 'Table F: judgeFacts and the kind sealFor writes (T5, r6.5 §1-1〜§1-3)',
  axes: FACTS_AXES,
  oracle: factsOracle,
  run: async (row: TableRow) => {
    const facts = factsOf(row as unknown as FactsRow);
    const judged = (await loadJudge()).judgeFacts(facts);
    const sealed = (await loadSeal()).sealFor({ issue: ISSUE, item: null, head: HEAD, baseRef: BASE_REF, input: readInput(facts), judge: JUDGE });
    return {
      verdict: judged.verdict,
      codes: judged.reasons.map((reason) => reason.code),
      acts: judged.acts,
      waived: judged.waived !== undefined,
      kind: sealed.write.kind,
    };
  },
});

function everyFactsRow(): FactsRow[] {
  const rows: FactsRow[] = [];
  for (const marker of FACTS_AXES.marker.values)
    for (const markerChange of FACTS_AXES.markerChange.values)
      for (const area of FACTS_AXES.area.values)
        for (const history of FACTS_AXES.history.values)
          for (const root of FACTS_AXES.root.values)
            for (const sidecar of FACTS_AXES.sidecar.values) rows.push({ marker, markerChange, area, history, root, sidecar } as FactsRow);
  return rows;
}

describe('T5: a table that fails is never "no seal"', () => {
  it('over every facts of Table F: verdict fail ⇒ acts ≠ false (the product, row by row)', async () => {
    const { judgeFacts } = await loadJudge();
    const broken = everyFactsRow().filter((row) => {
      const judged = judgeFacts(factsOf(row));
      return judged.verdict === 'fail' && judged.acts === false;
    });
    expect(broken).toEqual([]);
  });

  it('the bytes sealFor writes: the acceptance and the rejection as canonical text, delete without bytes', async () => {
    const { sealFor } = await loadSeal();
    const args = (row: FactsRow) => ({ issue: ISSUE, item: null, head: HEAD, baseRef: BASE_REF, input: readInput(factsOf(row)), judge: JUDGE });
    const neutral: FactsRow = { marker: 'present', markerChange: 'none', area: 'data', history: 'own', root: 'present', sidecar: 'declares' };
    expect(sealFor(args(neutral)).write).toEqual({ kind: 'accept', bytes: acceptText({ issue: ISSUE, item: null, head: HEAD, baseRef: BASE_REF, tin: TIN, judge: JUDGE }) });
    expect(sealFor(args({ ...neutral, sidecar: 'absent' })).write).toEqual({ kind: 'reject', bytes: rejectText({ issue: ISSUE, item: null, head: HEAD }) });
    expect(sealFor(args({ ...neutral, marker: 'absent', history: 'empty', sidecar: 'absent' })).write).toEqual({ kind: 'delete', bytes: null });
  });
});

// ----------------------------------------------------------------------------- Table S (C1)

const ITEM = 'a1';
const FIELDS = { issue: ISSUE, item: ITEM, head: HEAD, baseRef: BASE_REF, tin: TIN, judge: JUDGE };

function step4SealOf(seal: Step4Seal): SealRead {
  const accept = acceptText(FIELDS);
  const bytes = (text: string): SealRead => ({ state: 'read', bytes: Buffer.from(text, 'utf8') });
  switch (seal) {
    case 'absent':
      return { state: 'absent' };
    case 'unreadable':
      return { state: 'unreadable', why: 'EACCES' };
    case 'match':
      return bytes(accept);
    case 'issue':
      return bytes(acceptText({ ...FIELDS, issue: ISSUE + 1 }));
    case 'item':
      return bytes(acceptText({ ...FIELDS, item: null }));
    case 'head':
      return bytes(acceptText({ ...FIELDS, head: '3'.repeat(40) }));
    case 'baseRef':
      return bytes(acceptText({ ...FIELDS, baseRef: 'origin/main' }));
    case 'tin':
      return bytes(acceptText({ ...FIELDS, tin: '4'.repeat(64) }));
    case 'judge':
      return bytes(acceptText({ ...FIELDS, judge: '5'.repeat(64) }));
    case 'v':
      return bytes(accept.replace('"v":1', '"v":2'));
    case 'extra-key':
      return bytes(accept.replace('{', '{"acts":true,'));
    case 'newline':
      return bytes(`${accept}\n`);
    case 'cut':
      return bytes(accept.slice(0, -1));
    case 'order':
      return bytes(JSON.stringify({ v: 1, issue: ISSUE, item: ITEM, head: HEAD, baseRef: BASE_REF, tin: TIN, judge: JUDGE }));
    case 'rejected':
      return bytes(rejectText(FIELDS));
  }
}

/** Facts that throw on any read: step 4 must not touch them. */
const THROWING_FACTS = new Proxy(
  {},
  {
    get: () => {
      throw new Error('step 4 read the facts');
    },
    has: () => {
      throw new Error('step 4 read the facts');
    },
    ownKeys: () => {
      throw new Error('step 4 read the facts');
    },
    getOwnPropertyDescriptor: () => {
      throw new Error('step 4 read the facts');
    },
  }
);

function step4InputOf(input: Step4Row['input'], facts: object = THROWING_FACTS) {
  if (input === 'read') return { state: 'read', facts, tin: TIN };
  return { state: input, why: `the input is ${input}` };
}

const STEP4_SEALS: Step4Seal[] = ['match', 'absent', 'unreadable', 'issue', 'item', 'head', 'baseRef', 'tin', 'judge', 'v', 'extra-key', 'newline', 'cut', 'order', 'rejected'];

const step4Args = (row: Step4Row, facts?: object) => ({
  input: step4InputOf(row.input, facts),
  issue: ISSUE,
  item: ITEM,
  head: HEAD,
  baseRef: BASE_REF,
  judge: JUDGE,
  seal: step4SealOf(row.seal),
  tableFail: row.tableFail,
});

defineTableTest({
  name: 'Table S: sealStep4 judges nothing and compares bytes (C1)',
  axes: {
    input: { values: ['read', 'unreadable', 'malformed'], neutral: 'read' },
    tableFail: { values: [false, true], neutral: false },
    seal: {
      values: STEP4_SEALS,
      neutral: 'match',
      alike: [{ value: 'absent', reason: 'r6.5 §1-4 (d): table=fail でなく seal が無ければ今どおり走らせてよい — 一致と同じ run（止まるのは read でない・table=fail の行）' }],
    },
  },
  oracle: step4Oracle,
  run: async (row: TableRow) => (await loadSeal()).sealStep4(step4Args(row as unknown as Step4Row)),
});

describe('C1: step 4 reads no facts', () => {
  const neutralFacts = factsOf({ marker: 'present', markerChange: 'none', area: 'data', history: 'own', root: 'present', sidecar: 'declares' });

  it('control: sealFor on the same input (facts that throw on any read) throws', async () => {
    const { sealFor } = await loadSeal();
    expect(() => sealFor({ issue: ISSUE, item: ITEM, head: HEAD, baseRef: BASE_REF, input: step4InputOf('read'), judge: JUDGE })).toThrow();
  });

  it('every seal × table=fail: the answer with facts that throw is the answer with facts that read', async () => {
    const { sealStep4 } = await loadSeal();
    for (const seal of STEP4_SEALS) {
      for (const tableFail of [false, true]) {
        const row: Step4Row = { input: 'read', tableFail, seal };
        expect(sealStep4(step4Args(row)), `${seal} table=fail ${tableFail}`).toBe(sealStep4(step4Args(row, neutralFacts)));
      }
    }
  });
});

// ----------------------------------------------------------------------------- Table A (C4)

const ACCEPT = acceptText({ ...FIELDS, item: null });
const REJECT = rejectText({ issue: ISSUE, item: null, head: HEAD });

function writeOf(kind: AllowsRow['kind']): Write {
  if (kind === 'accept') return { kind, bytes: ACCEPT };
  if (kind === 'reject') return { kind, bytes: REJECT };
  return { kind, bytes: null };
}

function allowsSealOf(seal: AllowsSeal): SealRead {
  const bytes = (text: string): SealRead => ({ state: 'read', bytes: Buffer.from(text, 'utf8') });
  if (seal === 'absent') return { state: 'absent' };
  if (seal === 'unreadable') return { state: 'unreadable', why: 'ELOOP' };
  if (seal === 'accept') return bytes(ACCEPT);
  if (seal === 'reject') return bytes(REJECT);
  if (seal === 'other-judge') return bytes(acceptText({ ...FIELDS, item: null, judge: '6'.repeat(64) }));
  return bytes(`${ACCEPT}\n`);
}

defineTableTest({
  name: 'Table A: sealAllows (C4)',
  axes: {
    kind: { values: ['accept', 'reject', 'delete'], neutral: 'accept' },
    seal: { values: ['accept', 'absent', 'unreadable', 'reject', 'other-judge', 'accept-newline'], neutral: 'accept' },
  },
  oracle: allowsOracle,
  run: async (row: TableRow) => {
    const r = row as unknown as AllowsRow;
    return (await loadSeal()).sealAllows({ judged: null, write: writeOf(r.kind) }, allowsSealOf(r.seal));
  },
});

describe('C4: what table-seal.mjs exports', () => {
  it('the export list is fixed: the builder of the acceptance is not among them', async () => {
    const exported = Object.keys(await loadSeal()).sort();
    expect(exported).toEqual(['JUDGE', 'JUDGE_FILES', 'SEAL_ITEM_PATTERN', 'applySeal', 'judgeDigest', 'readSeal', 'sealAllows', 'sealFor', 'sealGate', 'sealPath', 'sealStep4']);
  });
});

// ----------------------------------------------------------------------------- Table Gt (C6, #4664 PR-2b β)

const OTHER_JUDGE = '5'.repeat(64);
const THIRD_JUDGE = '6'.repeat(64);
/** Facts whose actsOf is the row's: false (nothing), true (the marker in the head), unknown (a row with no parent). */
function gateFactsOf(acts: GateRow['acts']): object {
  if (acts === 'throws') return THROWING_FACTS;
  const base = { item: ITEM, baseRef: BASE_REF, head: HEAD, marker: 'absent', history: [], root: null, changes: [], sidecar: { state: 'absent', value: null } };
  if (acts === true) return { ...base, marker: 'present' };
  if (acts === 'unknown') return { ...base, history: [[OWN]] };
  return base;
}
const gateJudgeOf = (judge: GateRow['judge']) => (judge === 'now' ? JUDGE : judge === 'other' ? OTHER_JUDGE : null);
function gateSealOf(seal: GateSeal, judge: string | null): SealRead {
  const bytes = (text: string): SealRead => ({ state: 'read', bytes: Buffer.from(text, 'utf8') });
  const fields = { ...FIELDS, judge: judge ?? JUDGE };
  if (seal === 'absent') return { state: 'absent' };
  if (seal === 'unreadable') return { state: 'unreadable', why: 'ELOOP' };
  if (seal === 'match') return bytes(acceptText(fields));
  if (seal === 'issue') return bytes(acceptText({ ...fields, issue: ISSUE + 1 }));
  if (seal === 'item') return bytes(acceptText({ ...fields, item: 'b2' }));
  if (seal === 'head') return bytes(acceptText({ ...fields, head: OWN }));
  if (seal === 'baseRef') return bytes(acceptText({ ...fields, baseRef: 'develop' }));
  if (seal === 'tin') return bytes(acceptText({ ...fields, tin: '9'.repeat(64) }));
  if (seal === 'newline') return bytes(`${acceptText(fields)}\n`);
  if (seal === 'rejected') return bytes(rejectText({ issue: ISSUE, item: ITEM, head: HEAD }));
  return bytes(acceptText({ ...fields, judge: THIRD_JUDGE }));
}
const gateArgs = (row: GateRow, facts?: object) => {
  const judge = gateJudgeOf(row.judge);
  const input = row.input === 'read' ? { state: 'read', facts: facts ?? gateFactsOf(row.acts), tin: TIN } : { state: row.input, why: `the input is ${row.input}` };
  return { input, issue: ISSUE, item: ITEM, head: HEAD, baseRef: BASE_REF, judge, seal: gateSealOf(row.seal, judge) };
};
const GATE_SEALS: GateSeal[] = ['match', 'absent', 'unreadable', 'issue', 'item', 'head', 'baseRef', 'tin', 'newline', 'rejected', 'other-judge'];

defineTableTest({
  name: 'Table Gt: sealGate compares bytes, and asks actsOf only with no seal (C6・K7)',
  axes: {
    input: { values: ['read', 'unreadable', 'malformed'], neutral: 'read' },
    judge: {
      values: ['now', 'other', 'null'],
      neutral: 'now',
      alike: [{ value: 'other', reason: 'C6: 受理の字はゲートに渡した judge で組む。match の行はその judge の字なので、今・別の版のどちらでも同じ答え（別の版の字の不一致は seal の other-judge の軸が見る）' }],
    },
    seal: { values: GATE_SEALS, neutral: 'match' },
    acts: { values: [false, true, 'unknown', 'throws'], neutral: false },
  },
  oracle: sealGateOracle,
  run: async (row: TableRow) => (await loadSeal()).sealGate(gateArgs(row as unknown as GateRow)),
});

describe('C6・K7: sealGate reads the facts only when no seal is there', () => {
  it('a seal that reads or does not read: the answer with facts that throw on any read is the answer with facts that read', async () => {
    const { sealGate } = await loadSeal();
    for (const seal of GATE_SEALS.filter((x) => x !== 'absent')) {
      for (const judge of ['now', 'other', 'null'] as const) {
        const row: GateRow = { input: 'read', judge, seal, acts: false };
        expect(sealGate(gateArgs(row, THROWING_FACTS)), `${seal} ${judge}`).toBe(sealGate(gateArgs(row)));
      }
    }
  });

  it('control: no seal and facts that throw → stop (actsOf was asked)', async () => {
    const { sealGate } = await loadSeal();
    expect(sealGate(gateArgs({ input: 'read', judge: 'now', seal: 'absent', acts: false }, THROWING_FACTS))).toBe('stop');
  });
});

describe('T6: the judge\'s digest covers the judging code (sealGate)', () => {
  const readReal = (name: string) => fs.readFileSync(path.join(path.resolve(__dirname, '../../../../scripts/orchestrate'), name));
  const acceptWith = (judge: string) => ({ state: 'read', bytes: Buffer.from(acceptText({ ...FIELDS, judge }), 'utf8') });
  const input = { state: 'read', facts: gateFactsOf(false), tin: TIN };
  const args = (judge: string | null, seal: unknown) => ({ input, issue: ISSUE, item: ITEM, head: HEAD, baseRef: BASE_REF, judge, seal });

  it('control: the same version → pass', async () => {
    const { sealGate, judgeDigest } = await loadSeal();
    const now = judgeDigest(readReal) as string;
    expect(sealGate(args(now, acceptWith(now)))).toBe('pass');
  });

  it('each of the five files unreadable → no judge → stop (the acceptance and no seal alike)', async () => {
    const { sealGate, judgeDigest, JUDGE_FILES, JUDGE: now } = await loadSeal();
    const answers = JUDGE_FILES.map((name) => {
      const judge = judgeDigest((n) => {
        if (n === name) throw new Error('EACCES');
        return readReal(n);
      });
      return [name, judge, sealGate(args(judge, acceptWith(now as string))), sealGate(args(judge, { state: 'absent' }))];
    });
    expect(answers).toEqual(JUDGE_FILES.map((name) => [name, null, 'stop', 'stop']));
  });

  it('each of the five files one byte changed → another digest → the acceptance of this version stops; no seal with acts false still passes', async () => {
    const { sealGate, judgeDigest, JUDGE_FILES, JUDGE: now } = await loadSeal();
    const answers = JUDGE_FILES.map((name) => {
      const judge = judgeDigest((n) => (n === name ? Buffer.concat([readReal(n), Buffer.from(' ')]) : readReal(n))) as string;
      return [name, judge === now, sealGate(args(judge, acceptWith(now as string))), sealGate(args(judge, { state: 'absent' }))];
    });
    expect(answers).toEqual(JUDGE_FILES.map((name) => [name, false, 'stop', 'pass']));
  });
});

describe('C6 (observation form, S43): sealGate on inputs the table Gt does not build', () => {
  const facts = gateFactsOf(false);
  const accept = { state: 'read', bytes: Buffer.from(acceptText(FIELDS), 'utf8') };
  const base = { issue: ISSUE, item: ITEM, head: HEAD, baseRef: BASE_REF, judge: JUDGE };
  const call = (sealGate: SealModule['sealGate'], args: Record<string, unknown>) => {
    try {
      return sealGate(args);
    } catch (error) {
      return `threw ${String(error)}`;
    }
  };

  it('an input not read that carries facts and tin → stop (with no seal, and with the acceptance)', async () => {
    const { sealGate } = await loadSeal();
    const input = { state: 'unreadable', why: 'x', facts, tin: TIN };
    expect([call(sealGate, { ...base, input, seal: { state: 'absent' } }), call(sealGate, { ...base, input, seal: accept })]).toEqual(['stop', 'stop']);
  });

  it('a seal not read that carries the acceptance\'s bytes → stop', async () => {
    const { sealGate } = await loadSeal();
    expect(call(sealGate, { ...base, input: { state: 'read', facts, tin: TIN }, seal: { ...accept, state: 'unreadable' } })).toBe('stop');
  });

  it('no acceptance can be built (an item not of the pattern) → stop; an empty judge → stop', async () => {
    const { sealGate } = await loadSeal();
    const input = { state: 'read', facts, tin: TIN };
    expect([call(sealGate, { ...base, item: 'not an item', input, seal: accept }), call(sealGate, { ...base, judge: '', input, seal: { state: 'absent' } })]).toEqual(['stop', 'stop']);
  });
});
