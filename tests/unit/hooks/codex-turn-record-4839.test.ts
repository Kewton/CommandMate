/**
 * Issue #4839 (PR-2a), acceptance 9a, 9b and 9d — whether a codex turn is open, or a
 * request is on its way, answered from the record codex writes itself. There are three
 * answers; "closed" is not one, whatever the input (PR-2b designs it).
 *
 * The grid is record form × the prompt hook (U) × the send (P) × whether the hook
 * named its turn; the expectations are written out in the oracle, which imports
 * nothing from src/. The sequences of the earlier reviews run through the seat's memory,
 * the ledger (in memory) and a file. Which file is read is tested on real files in a temporary
 * `CODEX_HOME`. The records hold kinds, times and ids only.
 *
 * @vitest-environment node
 */

import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import { upsertWorktree } from '@/lib/db';
import { runMigrations } from '@/lib/db/db-migrations';
import { openBoundary, type OpenBoundaryInput } from '@/lib/db/session-brief-db';
import {
  CODEX_TURN_TAIL_BYTES,
  judgeCodexTurn,
  parseCodexTurnMarks,
  readCodexTurn,
  resetCodexTurnRecords,
  type CodexTurnAnswer,
  type CodexTurnQuery,
} from '@/lib/hooks/sources/codex/turn-record';
import {
  beginCodexTurnSeat,
  noteCodexInputStart,
  noteCodexTurnHook,
  resetCodexTurnBindings,
  resolveCodexTurnBinding,
} from '@/lib/session/codex-turn-binding';
import { setBoundaryDatabaseForTest } from '@/lib/session/session-boundary';
import { defineTableTest } from '../../helpers/table-test';
import {
  codexTurnOracle,
  FORM_NAMES,
  FORMS,
  NOW,
  PENDING,
  SCENARIOS,
  section22,
  SEQUENCE_COUNTS,
  SEQUENCES,
  SWEEP_AFTER,
  SWEEP_COUNTS,
  SWEEP_EVENTS,
  SWEEP_LOST,
  SWEEP_UNSEEN,
  type FormName,
  type Pending,
  type RecordForm,
  type RecordLine,
  type SweepEvent,
} from './codex-turn-record-4839.oracle';

function lineOf(line: RecordLine): string {
  if ('raw' in line) return line.raw;
  const timestamp = new Date(NOW - line.ago).toISOString();
  if ('content' in line) {
    return JSON.stringify({ timestamp, type: 'response_item', payload: { type: line.content } });
  }
  const payload =
    's' in line
      ? {
          type: 'task_started',
          ...(line.s === null ? {} : { turn_id: line.s, root_turn_id: line.root ?? line.s }),
          ...(line.startedAgo === undefined ? {} : { started_at: Math.floor((NOW - line.startedAgo) / 1000) }),
        }
      : 'complete' in line
        ? { type: 'task_complete', turn_id: line.complete }
        : { type: 'turn_aborted', turn_id: line.aborted, reason: 'interrupted' };
  return JSON.stringify({ timestamp, type: 'event_msg', payload });
}

const textOf = (lines: readonly RecordLine[]): string => lines.map((line) => `${lineOf(line)}\n`).join('');

function marksOf(form: RecordForm) {
  if (form.lines === null) return null;
  let text = textOf(form.lines);
  if (form.unterminated) text = text.slice(0, form.unterminated === 'half-line' ? -30 : -1);
  return parseCodexTurnMarks(text, form.whole ?? true);
}

const agoOf = (value: Pending): number => (value === 'done' ? 301_000 : (value as number));

defineTableTest({
  name: '[#4839 9a] record × U × P × turn_id',
  axes: {
    record: {
      values: FORM_NAMES,
      neutral: 'S(A) E(A)',
      alike: FORM_NAMES.filter((name) => name !== 'S(A) E(A)' && FORMS[name].turn === 'closed').map((value) => ({
        value,
        reason: `ended as well: ${FORMS[value].why}`,
      })),
    },
    u: {
      values: PENDING,
      neutral: 'none',
      alike: [
        { value: 'done', reason: 'a settled hook is no hook' },
        { value: 60_000, reason: 'a hook left for exactly 60 s says no record (PR-2b: unknown)' },
        { value: 60_001, reason: 'and after it' },
      ],
    },
    p: {
      values: PENDING,
      neutral: 'none',
      alike: [
        { value: 'done', reason: 'a settled send is no send' },
        { value: 60_000, reason: 'a send alone stops counting at exactly 60 s' },
        { value: 60_001, reason: 'and after it' },
      ],
    },
    uTurnId: { values: ['present', 'absent'], neutral: 'present' },
  },
  exclude: [{ when: (row) => row.u === 'none' && row.uTurnId === 'absent', reason: 'no hook, so no turn id to lack' }],
  oracle: codexTurnOracle,
  run: (row) => {
    const u = row.u as Pending;
    const p = row.p as Pending;
    const query = {
      prompt:
        u === 'none'
          ? null
          : { turnId: row.uTurnId === 'absent' ? null : u === 'done' ? 'A' : 'B', at: NOW - agoOf(u) },
      inputAt: p === 'none' ? null : NOW - agoOf(p),
    };
    return judgeCodexTurn(marksOf(FORMS[row.record as FormName]), query, NOW).answer;
  },
});

describe('[#4839 9a] orders of S, U, P and E', () => {
  it.each(SCENARIOS.map((scenario) => [scenario.name, scenario] as const))('%s', (_name, scenario) => {
    const marks = parseCodexTurnMarks(textOf(scenario.lines), true);
    const query = {
      prompt: scenario.u ? { turnId: scenario.u.turnId, at: NOW - scenario.u.ago } : null,
      inputAt: scenario.p === null ? null : NOW - scenario.p,
    };
    expect(judgeCodexTurn(marks, query, NOW).answer).toBe(scenario.answer);
  });

  it('names the turn it answered about and its start; no record names nothing', () => {
    const marks = parseCodexTurnMarks(textOf(FORMS['S(A) E(A)'].lines), true);
    expect(judgeCodexTurn(marks, { prompt: null, inputAt: NOW }, NOW)).toEqual({
      answer: 'waiting',
      turnId: 'A',
      startedAt: NOW - 300_000,
    });
    expect(judgeCodexTurn(marks, { prompt: null, inputAt: null }, NOW)).toEqual({
      answer: 'no_record',
      turnId: null,
      startedAt: null,
    });
  });

  it('has three answers, and "closed" is not one', () => {
    expectTypeOf<CodexTurnAnswer>().toEqualTypeOf<'open' | 'waiting' | 'no_record'>();
  });
});

// ---------------------------------------------------------------------------
// Which file
// ---------------------------------------------------------------------------

/** A made-up id in codex's shape, assembled so that no whole id is written here. */
const id = (n: number): string => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const CONV = id(1);

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cm4839-record-'));
  resetCodexTurnRecords();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** `sessions/<yyyy>/<mm>/<dd>/rollout-<time>-<suffix>`. */
function rollout(time: string, suffix: string): string {
  const path = join(home, 'sessions', ...time.slice(0, 10).split('-'), `rollout-${time}-${suffix}`);
  mkdirSync(dirname(path), { recursive: true });
  return path;
}

const CLOSED_A: readonly RecordLine[] = [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }];
const OPEN_B: readonly RecordLine[] = [{ s: 'B', ago: 1_000 }];

/** A send of this very moment: a record that ended answers `waiting`, and no record `no_record`. */
const P_NOW = { inputAt: NOW };

const read = async (query: Partial<CodexTurnQuery> = P_NOW, now = NOW) =>
  (await readCodexTurn({ conversationId: CONV, prompt: null, inputAt: null, ...query }, { codexHome: home, now })).answer;

describe('[#4839 N2] the sequences that once answered "closed" while the seat was at work', () => {
  let db: Database.Database;
  let now: number;
  const files = new Map<string, string>();

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    upsertWorktree(db, { id: 'wt', name: 'wt', path: '/wt-4839', repositoryPath: '/wt-4839', repositoryName: 'repo' });
    setBoundaryDatabaseForTest(db);
    resetCodexTurnBindings();
    files.clear();
    now = NOW;
  });
  afterEach(() => {
    setBoundaryDatabaseForTest(undefined);
    db.close();
  });

  const ledger = (instanceId: string, row: Pick<OpenBoundaryInput, 'kind' | 'evidence'> & { conversationId?: string }) =>
    openBoundary(db, {
      worktreeId: 'wt',
      instanceId,
      cliToolId: 'codex',
      lifetime: { incarnation: null, incarnationToolId: null, incarnationIssuedBy: null, onRoster: true },
      openedAt: now,
      ...row,
    });

  function step(text: string): void {
    const other = text.startsWith('2: ');
    const instanceId = other ? 'codex-2' : 'codex';
    const seat = { worktreeId: 'wt', cliToolId: 'codex', instanceId };
    const words = text.replace(/^2: /, '').split(' ');
    const duplicate = words[0] === 'dup';
    const [what, conversation, detail, root] = duplicate ? words.slice(1) : words;
    if (what === 'wait') {
      now += Number(conversation);
      return;
    }
    now += 1_000;
    const hook = (event: string, turnId: string | null) =>
      noteCodexTurnHook({
        ...seat,
        identified: true,
        event,
        detail: event === 'session_start' ? detail : null,
        sessionId: conversation,
        turnId,
        fromSubagent: false,
        duplicate,
        at: now,
      });
    const append = (type: string) =>
      files.set(
        conversation,
        `${files.get(conversation) ?? ''}${JSON.stringify({
          timestamp: new Date(now).toISOString(),
          type: 'event_msg',
          payload: { type, turn_id: detail, ...(root ? { root_turn_id: root } : {}) },
        })}\n`
      );
    if (what === 'launch') {
      beginCodexTurnSeat(seat);
      ledger(instanceId, { kind: 'launch', evidence: 'launch' });
    } else if (what === 'restart') resetCodexTurnBindings();
    else if (what === 'reset') ledger(instanceId, { kind: 'reset', evidence: 'send_command' });
    else if (what === 'P') noteCodexInputStart(seat, new Date(now));
    else if (what === 'start') {
      hook('session_start', null);
      if (detail !== 'compact') ledger(instanceId, { kind: 'reset', evidence: 'hook', conversationId: conversation });
    } else if (what === 'U') hook('user_prompt_submit', detail === '-' ? null : detail);
    else if (what === 'stop') hook('stop', detail);
    else if (what === 'S') append('task_started');
    else if (what === 'E') append('task_complete');
    else throw new Error(`no such step: ${text}`);
  }

  it.each(SEQUENCES.map((row) => [`${row.from}: ${row.name}`, row] as const))('%s', async (_name, row) => {
    row.steps.split('; ').forEach(step);
    for (const [conversation, text] of files) writeFileSync(rollout('2027-01-01T10-00-00', `${conversation}.jsonl`), text);
    const query = resolveCodexTurnBinding({ worktreeId: 'wt', instanceId: 'codex' });
    expect((await readCodexTurn(query, { codexHome: home, now })).answer).toBe(row.answer);
  });

  it('none of the rows is missing', () => {
    const count = (answer: string) => SEQUENCES.filter((row) => row.answer === answer).length;
    expect({
      rows: new Set(SEQUENCES.map((row) => row.steps)).size,
      open: count('open'),
      waiting: count('waiting'),
      no_record: count('no_record'),
      atWork: SEQUENCES.filter((row) => row.atWork !== null).length,
    }).toEqual(SEQUENCE_COUNTS);
  });
});

describe('[#4839 N3] every order of two turns and a send, with hooks lost and marks unseen', () => {
  const orders = (events: readonly SweepEvent[]): SweepEvent[][] =>
    events.length === 0
      ? [[]]
      : events.flatMap((event) => orders(events.filter((other) => other !== event)).map((rest) => [event, ...rest]));

  it('answers as section 2-2 does, and `no_record` wherever that says closed or unknown', () => {
    const counts = { rows: 0, open: 0, waiting: 0, unknown: 0, closed: 0 };
    const wrong: string[] = [];
    const seat = { worktreeId: 'sweep', cliToolId: 'codex', instanceId: 'codex' };
    for (const order of orders(SWEEP_EVENTS)) {
      const at = (index: number) => NOW + index * 1_000;
      for (const unseen of SWEEP_UNSEEN) {
        const lines = order.flatMap((event, index): RecordLine[] => {
          if (unseen.includes(event) || !/^[SE]/.test(event)) return [];
          const ago = NOW - at(index);
          return [event[0] === 'S' ? { s: event[1], ago } : { complete: event[1], ago }];
        });
        const marks = parseCodexTurnMarks(textOf(lines), true);
        for (const lost of SWEEP_LOST) {
          resetCodexTurnBindings();
          order.forEach((event, index) => {
            if (event === 'P') noteCodexInputStart(seat, new Date(at(index)));
            else if (event[0] === 'U' && !lost.includes(event)) {
              noteCodexTurnHook({
                ...seat,
                identified: true,
                event: 'user_prompt_submit',
                detail: null,
                sessionId: 'c1',
                turnId: event[1],
                fromSubagent: false,
                duplicate: false,
                at: at(index),
              });
            }
          });
          const query = resolveCodexTurnBinding(seat);
          for (const after of SWEEP_AFTER) {
            const expected = section22(order, [...lost, ...unseen], after);
            counts.rows += 1;
            counts[expected] += 1;
            const { answer } = judgeCodexTurn(marks, query, at(order.length - 1) + after);
            if (answer !== (expected === 'closed' || expected === 'unknown' ? 'no_record' : expected)) {
              wrong.push(`${order.join(' ')} lost=${lost} unseen=${unseen} +${after}: ${answer}, not ${expected}`);
            }
          }
        }
      }
    }
    resetCodexTurnBindings();
    expect(wrong.slice(0, 5)).toEqual([]);
    expect(counts).toEqual(SWEEP_COUNTS);
  }, 60_000);
});

describe('[#4839 9b] nothing to read: no record, never a throw', () => {
  it('no sessions directory, no conversation id, no file of this conversation', async () => {
    expect(await read()).toBe('no_record');
    expect(await read({ ...P_NOW, conversationId: null })).toBe('no_record');
    writeFileSync(rollout('2027-01-01T10-00-00', `${id(2)}.jsonl`), textOf(CLOSED_A));
    resetCodexTurnRecords();
    expect(await read()).toBe('no_record');
  });

  it('a compressed file', async () => {
    writeFileSync(rollout('2027-01-01T10-00-00', `${CONV}.jsonl.zst`), textOf(CLOSED_A));
    expect(await read()).toBe('no_record');
  });

  it('a compressed file newer than a plain one: the plain one is not what the seat is in', async () => {
    writeFileSync(rollout('2027-01-01T10-00-00', `${CONV}.jsonl`), textOf(CLOSED_A));
    writeFileSync(rollout('2027-01-02T10-00-00', `${CONV}_${id(3)}.jsonl.zst`), 'x');
    expect(await read()).toBe('no_record');
  });

  it('a link that points nowhere, and a directory of that name', async () => {
    symlinkSync(join(home, 'gone.jsonl'), rollout('2027-01-01T10-00-00', `${CONV}.jsonl`));
    expect(await read()).toBe('no_record');
    resetCodexTurnRecords();
    mkdirSync(rollout('2027-01-02T10-00-00', `${CONV}.jsonl`));
    expect(await read()).toBe('no_record');
  });

  it.each([['../../etc/passwd'], ['a/b'], [''], ['.*'], ['x'.repeat(300)]])(
    'a conversation id that is not one (%#)',
    async (conversationId) => {
      writeFileSync(rollout('2027-01-01T10-00-00', `${CONV}.jsonl`), textOf(CLOSED_A));
      expect(await read({ ...P_NOW, conversationId })).toBe('no_record');
    }
  );

  it('a file of broken lines, and bytes that are not UTF-8', async () => {
    writeFileSync(rollout('2027-01-01T10-00-00', `${CONV}.jsonl`), '{"task_started\n\n[]\nnull\n"task_complete"\n');
    expect(await read()).toBe('no_record');
    resetCodexTurnRecords();
    writeFileSync(rollout('2027-01-02T10-00-00', `${CONV}.jsonl`), Buffer.from([0xff, 0xfe, 0x0a, 0x80]));
    expect(await read()).toBe('no_record');
  });

  it('a link that took the place of a file read before is not followed', async () => {
    const path = rollout('2027-01-01T10-00-00', `${CONV}.jsonl`);
    writeFileSync(path, textOf(CLOSED_A));
    expect(await read()).toBe('waiting');
    renameSync(path, join(home, 'moved.jsonl'));
    symlinkSync(join(home, 'moved.jsonl'), path);
    expect(await read()).toBe('no_record');
  });

  it('a file that went away after it was read', async () => {
    const path = rollout('2027-01-01T10-00-00', `${CONV}.jsonl`);
    writeFileSync(path, textOf(CLOSED_A));
    expect(await read()).toBe('waiting');
    rmSync(path);
    expect(await read()).toBe('no_record');
  });
});

describe('[#4839 9d] the file is chosen by the time in its name', () => {
  const OLD = '2027-01-01T10-00-00';
  const NEW = '2027-01-01T11-00-00';
  const U_B = { turnId: 'B', at: NOW - 2_000 };

  it('a rewind whose new file was there before the prompt', async () => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf(OPEN_B));
    expect(await read({ prompt: U_B })).toBe('open');
  });

  it('a rewind whose new file appears after the prompt, looked for again 5 s later', async () => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    expect(await read({ prompt: U_B }, NOW)).toBe('waiting');
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf(OPEN_B));
    expect(await read({ prompt: U_B }, NOW + 4_999)).toBe('waiting');
    expect(await read({ prompt: U_B }, NOW + 5_000)).toBe('open');
  });

  it('is still looked for after 60 s, for a hook and for a send alone', async () => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    expect(await read({ prompt: U_B }, NOW + 90_000)).toBe('no_record');
    expect(await read({ inputAt: NOW - 2_000 }, NOW + 100_000)).toBe('no_record');
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf(OPEN_B));
    expect(await read({ inputAt: NOW - 2_000 }, NOW + 105_000)).toBe('open');
  });

  it('is looked for while the old file is still open (a rewind of a turn that never ended)', async () => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf([{ s: 'A', ago: 300_000 }]));
    expect(await read({ prompt: U_B }, NOW)).toBe('open');
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf([{ s: 'B', ago: 1_000 }, { complete: 'B', ago: 500 }]));
    expect(await read({ prompt: U_B, inputAt: NOW }, NOW + 5_000)).toBe('waiting');
  });

  it('a late append to the old file does not bring it back', async () => {
    const old = rollout(OLD, `${CONV}.jsonl`);
    writeFileSync(old, textOf(CLOSED_A));
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf(OPEN_B));
    appendFileSync(old, textOf([{ s: 'Z', ago: 100 }, { complete: 'Z', ago: 50 }]));
    const later = new Date(Date.now() + 3_600_000);
    utimesSync(old, later, later);
    expect(await read({ prompt: U_B }, NOW)).toBe('open');
    expect(await read({ prompt: U_B }, NOW + 10_000)).toBe('open');
  });

  it('the day directory does not decide, the name does', async () => {
    const misplaced = join(home, 'sessions', '2026', '12', '31', `rollout-${NEW}-${CONV}_${id(3)}.jsonl`);
    mkdirSync(dirname(misplaced), { recursive: true });
    writeFileSync(misplaced, textOf(OPEN_B));
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    expect(await read()).toBe('open');
  });

  it('a newer file with no mark yet is passed over', async () => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf([{ content: 'reasoning', ago: 10 }]));
    expect(await read()).toBe('waiting');
  });

  // A newer file whose start is out of reach: nothing in its last 4 MiB names a turn.
  it.each([
    ['many lines without a turn id', 5, 1024 * 1024],
    ['one line longer than what is read', 1, 5 * 1024 * 1024],
  ])('a newer file that says nothing in the part that was read is not passed over: %s', async (_name, count, size) => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    const line = `${JSON.stringify({ type: 'response_item', payload: { pad: 'x'.repeat(size) } })}\n`;
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf(OPEN_B) + line.repeat(count));
    expect(await read()).toBe('no_record');
  });

  it('a clock that went back does not put the search off', async () => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    expect(await read({ prompt: U_B }, NOW)).toBe('waiting');
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf(OPEN_B));
    expect(await read({ prompt: U_B }, NOW - 1)).toBe('open');
  });

  it.each([
    ['one with a second id and one without', `${CONV}.jsonl`, `${CONV}_${id(3)}.jsonl`],
    ['two with a second id', `${CONV}_${id(4)}.jsonl`, `${CONV}_${id(3)}.jsonl`],
  ])('two files of the same second are not told apart, and the older one does not stand in: %s', async (_name, a, b) => {
    writeFileSync(rollout(OLD, `${CONV}_${id(5)}.jsonl`), textOf(CLOSED_A));
    writeFileSync(rollout(NEW, a), textOf(CLOSED_A));
    writeFileSync(rollout(NEW, b), textOf(OPEN_B));
    expect(await read()).toBe('no_record');
  });

  it('another conversation that names this one as its second id is not this one', async () => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    writeFileSync(rollout(NEW, `${id(9)}_${CONV}.jsonl`), textOf(OPEN_B));
    expect(await read()).toBe('waiting');
  });
});

describe('[#4839 B6] how much is read', () => {
  it('an unchanged size and time is not read again; an append is', async () => {
    const path = rollout('2027-01-01T10-00-00', `${CONV}.jsonl`);
    writeFileSync(path, textOf(CLOSED_A));
    const { atime, mtime, size } = statSync(path);
    utimesSync(path, atime, mtime);
    expect(await read()).toBe('waiting');
    // Same bytes in length, another turn in content, the time put back.
    writeFileSync(path, textOf(CLOSED_A).replace('"task_complete","turn_id":"A"', '"task_complete","turn_id":"Y"'));
    utimesSync(path, atime, mtime);
    expect(statSync(path).size).toBe(size);
    expect(await read()).toBe('waiting');
    appendFileSync(path, textOf(OPEN_B));
    expect(await read()).toBe('open');
  });

  it('only the end of a long file is read: a turn with its start before it is open', async () => {
    const path = rollout('2027-01-01T10-00-00', `${CONV}.jsonl`);
    const filler = `${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', pad: 'x'.repeat(1_000) } })}\n`;
    const body = filler.repeat(Math.ceil(CODEX_TURN_TAIL_BYTES / filler.length) + 2);
    writeFileSync(path, textOf([...CLOSED_A, ...OPEN_B]) + body);
    expect(await read()).toBe('open');
    appendFileSync(path, textOf([{ s: 'D', ago: 500 }, { complete: 'D', ago: 100 }]));
    expect(await read()).toBe('waiting');
  });

  it('the same size with another time is read again', async () => {
    const path = rollout('2027-01-01T10-00-00', `${CONV}.jsonl`);
    writeFileSync(path, textOf(CLOSED_A));
    utimesSync(path, 1_000, 1_000);
    expect(await read()).toBe('waiting');
    writeFileSync(path, textOf([CLOSED_A[0], { complete: 'Y', ago: 200_000 }]));
    utimesSync(path, 1_000, 1_001);
    expect(await read()).toBe('open');
  });

  it('a cut right at the start of a line keeps that line', async () => {
    const start = textOf([{ s: 'D', ago: 500 }]);
    const end = textOf([{ complete: 'D', ago: 100 }]);
    const pad = CODEX_TURN_TAIL_BYTES - start.length - end.length - '{"pad":""}\n'.length;
    const tail = `${start}{"pad":"${'x'.repeat(pad)}"}\n${end}`;
    expect(tail).toHaveLength(CODEX_TURN_TAIL_BYTES);
    writeFileSync(rollout('2027-01-01T10-00-00', `${CONV}.jsonl`), textOf(CLOSED_A) + tail);
    expect(await read()).toBe('waiting');
  });

  it.each([
    [7, 'waiting'],
    [8, 'no_record'],
  ])('eight files are read per search: %i newer ones without a mark → %s', async (count, answer) => {
    writeFileSync(rollout('2027-01-01T09-00-00', `${CONV}.jsonl`), textOf(CLOSED_A));
    for (let n = 0; n < count; n += 1) {
      writeFileSync(rollout(`2027-01-01T10-00-0${n}`, `${CONV}_${id(10 + n)}.jsonl`), textOf([{ content: 'reasoning', ago: 10 }]));
    }
    expect(await read()).toBe(answer);
  });

  it.each([
    [255, 'waiting'],
    [256, 'open'],
  ])('256 conversations are remembered: after %i others the first is %s', async (others, answer) => {
    const path = rollout('2027-01-01T10-00-00', `${CONV}.jsonl`);
    writeFileSync(path, textOf(CLOSED_A));
    utimesSync(path, 1_000, 1_000);
    expect(await read()).toBe('waiting');
    // Neither the size nor the time shows the change: only a forgotten file is read again.
    writeFileSync(path, textOf([CLOSED_A[0], { complete: 'Y', ago: 200_000 }]));
    utimesSync(path, 1_000, 1_000);
    for (let n = 0; n < others; n += 1) await read({ ...P_NOW, conversationId: id(1_000 + n) });
    expect(await read()).toBe(answer);
  });

  it('finds a conversation among many others', async () => {
    for (let day = 1; day <= 28; day += 1) {
      for (let n = 0; n < 20; n += 1) {
        const time = `2027-01-${String(day).padStart(2, '0')}T10-00-${String(n).padStart(2, '0')}`;
        writeFileSync(rollout(time, `${id(100 + n)}.jsonl`), '');
      }
    }
    writeFileSync(rollout('2026-06-01T10-00-00', `${CONV}.jsonl`), textOf(CLOSED_A));
    expect(await read()).toBe('waiting');
  });

  it('two conversations read at once do not mix', async () => {
    writeFileSync(rollout('2027-01-01T10-00-00', `${CONV}.jsonl`), textOf(CLOSED_A));
    writeFileSync(rollout('2027-01-01T10-00-01', `${id(2)}.jsonl`), textOf(OPEN_B));
    expect(await Promise.all([read(), read({ ...P_NOW, conversationId: id(2) }), read()])).toEqual(['waiting', 'open', 'waiting']);
  });
});
