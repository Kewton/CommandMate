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

import { createHash } from 'crypto';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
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
import { observeHookBoundary, setBoundaryDatabaseForTest } from '@/lib/session/session-boundary';
import { defineTableTest } from '../../helpers/table-test';
import {
  codexTurnOracle,
  CUT_LINE,
  FORM_NAMES,
  FORMS,
  GATE_COUNTS,
  GATE_MS,
  isCut,
  LATE_HOOKS,
  MARK_FIELDS,
  movedOn,
  newestEvidence,
  NO_EVIDENCE,
  NOW,
  PENDING,
  repairsOf,
  SCENARIOS,
  section22,
  SEQUENCE_COUNTS,
  SEQUENCES,
  SHORT_LINES,
  startedIn,
  SWEEP_AFTER,
  SWEEP_COUNTS,
  SWEEP_EVENTS,
  SWEEP_LOST,
  SWEEP_SAID,
  SWEEP_UNSEEN,
  UNREAD_COUNTS,
  unreadLines,
  type FormName,
  type GateCounts,
  type Pending,
  type RecordForm,
  type RecordLine,
  type SweepEvent,
  type UnreadCounts,
} from './codex-turn-record-4839.oracle';

/** Directories whose listing fails, and with which code. */
const failing = vi.hoisted(() => new Map<string, string>());
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  const readdir = (dir: string, options: { withFileTypes: true }) => {
    const code = failing.get(dir);
    return code ? Promise.reject(Object.assign(new Error(code), { code })) : real.readdir(dir, options);
  };
  return { ...real, readdir };
});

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
          ...('startedRaw' in line
            ? { started_at: line.startedRaw }
            : line.startedAgo === null
              ? {}
              : { started_at: Math.floor((NOW - (line.startedAgo ?? line.ago)) / 1000) }),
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
    return judgeCodexTurn(marksOf(FORMS[row.record as FormName]), query, NOW);
  },
});

describe('[#4839 9a] orders of S, U, P and E', () => {
  it.each(SCENARIOS.map((scenario) => [scenario.name, scenario] as const))('%s', (_name, scenario) => {
    const marks = parseCodexTurnMarks(textOf(scenario.lines), scenario.whole ?? true);
    const query = {
      prompt: scenario.u ? { turnId: scenario.u.turnId, at: NOW - scenario.u.ago } : null,
      inputAt: scenario.p === null ? null : NOW - scenario.p,
    };
    expect(judgeCodexTurn(marks, query, NOW)).toEqual({
      answer: scenario.answer,
      turnId: scenario.turn?.[0] ?? null,
      startedAt: typeof scenario.turn?.[1] === 'number' ? NOW - scenario.turn[1] : null,
    });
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
  failing.clear();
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

/** The file chosen for a conversation: the time in its name, then the last digits of its ids. */
function chosen(conversationId: string | null): string {
  for (const [key, record] of globalThis.__codexTurnRecords ?? []) {
    if (key !== `${join(home, 'sessions')}\0${conversationId}` || record.path === null) continue;
    const [, time, ids] = /^rollout-(.{19})-(.*)\.jsonl$/.exec(basename(record.path))!;
    return `${time} ${ids.split('_').map((one) => Number(one.split('-').pop())).join('_')}`;
  }
  return 'none';
}

/** The whole reading and the file it came from: `<answer> <turn> <ms since it started> <- <file>`. */
const read = async (query: Partial<CodexTurnQuery> = P_NOW, now = NOW): Promise<string> => {
  const full = { conversationId: CONV, prompt: null, inputAt: null, ...query };
  const { answer, turnId, startedAt } = await readCodexTurn(full, { codexHome: home, now });
  return `${answer} ${turnId ?? '-'} ${startedAt === null ? '-' : NOW - startedAt} <- ${chosen(full.conversationId)}`;
};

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
    startedAt.clear();
    now = NOW;
  });
  afterEach(() => {
    setBoundaryDatabaseForTest(undefined);
    db.close();
  });

  const openRow = (instanceId: string, row: Pick<OpenBoundaryInput, 'kind' | 'evidence'>) =>
    openBoundary(db, {
      worktreeId: 'wt',
      instanceId,
      cliToolId: 'codex',
      lifetime: { incarnation: null, incarnationToolId: null, incarnationIssuedBy: null, onRoster: true },
      openedAt: now,
      ...row,
    });

  /** When each turn was first written, epoch ms. */
  const startedAt = new Map<string, number>();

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
    /** As the receiver does: the ledger first, then the seat; the ledger never sees a dropped copy. */
    const hook = (event: string, turnId: string | null) => {
      const observed = {
        ...seat,
        identified: true,
        event,
        detail: event === 'session_start' ? detail : null,
        sessionId: conversation,
        at: now,
      };
      if (!duplicate) observeHookBoundary(observed);
      noteCodexTurnHook({ ...observed, turnId, fromSubagent: false, duplicate });
    };
    const append = (type: string, payload: object) =>
      files.set(
        conversation,
        `${files.get(conversation) ?? ''}${JSON.stringify({ timestamp: new Date(now).toISOString(), type, payload })}\n`
      );
    const mark = (type: string, more: object = {}) => append('event_msg', { type, turn_id: detail, ...more });
    if (what === 'launch') {
      beginCodexTurnSeat(seat);
      openRow(instanceId, { kind: 'launch', evidence: 'launch' });
    } else if (what === 'restart') resetCodexTurnBindings();
    else if (what === 'reset') openRow(instanceId, { kind: 'reset', evidence: 'send_command' });
    else if (what === 'P') noteCodexInputStart(seat, new Date(now));
    else if (what === 'start') hook('session_start', null);
    else if (what === 'U') hook('user_prompt_submit', detail === '-' ? null : detail);
    else if (what === 'stop') hook('stop', detail);
    else if (what === 'meta') append('session_meta', { id: conversation, cwd: detail, source: root });
    else if (what === 'S') {
      if (!startedAt.has(detail)) startedAt.set(detail, now);
      mark('task_started', { started_at: Math.floor(now / 1000), ...(root ? { root_turn_id: root } : {}) });
    } else if (what === 'E') mark('task_complete');
    else if (what === 'copy' || what === 'bare') {
      mark('task_started', what === 'bare' ? {} : { started_at: Math.floor(startedAt.get(detail)! / 1000) });
      mark('task_complete');
    } else throw new Error(`no such step: ${text}`);
  }

  it.each([...SEQUENCES, ...LATE_HOOKS, ...NO_EVIDENCE].map((row) => [`${row.from}: ${row.name}`, row] as const))('%s', async (_name, row) => {
    row.steps.split('; ').forEach(step);
    for (const [conversation, text] of files) writeFileSync(rollout('2027-01-01T10-00-00', `${conversation}.jsonl`), text);
    const query = resolveCodexTurnBinding({ worktreeId: 'wt', instanceId: 'codex' });
    expect(await readCodexTurn(query, { codexHome: home, now })).toEqual({
      answer: row.answer,
      turnId: row.turn?.[0] ?? null,
      startedAt: typeof row.turn?.[1] === 'number' ? NOW + row.turn[1] : null,
    });
    // What the row says of itself: an open turn is the one at work, a waiting one is not.
    if (row.answer === 'open' && row.atWork !== null) expect(row.turn?.[0]).toBe(row.atWork);
    if (row.answer === 'waiting') expect(row.turn?.[0]).not.toBe(row.atWork);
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
    expect(LATE_HOOKS).toHaveLength(8);
    expect(NO_EVIDENCE).toHaveLength(7);
  });
});

const orders = (events: readonly SweepEvent[]): SweepEvent[][] =>
  events.length === 0
    ? [[]]
    : events.flatMap((event) => orders(events.filter((other) => other !== event)).map((rest) => [event, ...rest]));

describe('[#4839 N3] every order of two turns and a send, with hooks lost and marks unseen', () => {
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
        const bare = lines.map((line): RecordLine => ('s' in line ? { ...line, startedAgo: null } : line));
        const marks = SWEEP_SAID.map((said) => parseCodexTurnMarks(textOf(said ? lines : bare), true));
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
          for (const [after, said] of SWEEP_AFTER.flatMap((ms) => SWEEP_SAID.map((value) => [ms, value] as const))) {
            const expected = section22(order, [...lost, ...unseen], after, said);
            counts.rows += 1;
            counts[expected.answer] += 1;
            const reading = judgeCodexTurn(marks[SWEEP_SAID.indexOf(said)], query, at(order.length - 1) + after);
            const answered = `${reading.answer} ${reading.turnId} ${reading.startedAt}`;
            const right =
              expected.answer === 'closed' || expected.answer === 'unknown'
                ? 'no_record null null'
                : `${expected.answer} ${expected.turnId} ${said ? at(expected.place) : null}`;
            if (answered !== right) {
              wrong.push(`${order.join(' ')} lost=${lost} unseen=${unseen} said=${said} +${after}: ${answered}, not ${right}`);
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

interface Asked {
  name: string;
  prompt: CodexTurnQuery['prompt'];
  inputAt: number | null;
  now: number;
}
interface Base {
  lines: readonly string[];
  whole: boolean;
  /** When a line put before line `index` was written. */
  writtenAt: (index: number) => number;
  ids: readonly string[];
  asked: readonly Asked[];
}

function scenarioBases(): Base[] {
  return SCENARIOS.map(({ name, lines, whole, u, p }): Base => ({
    lines: lines.map(lineOf),
    whole: whole ?? true,
    writtenAt: (index) => NOW - 1 - (lines.slice(index).find((line) => 'ago' in line)?.ago ?? 0),
    ids: [
      ...lines.flatMap((line) =>
        's' in line ? [line.s, line.root] : 'complete' in line ? [line.complete] : 'aborted' in line ? [line.aborted] : []
      ),
      u?.turnId,
    ].filter((turnId) => typeof turnId === 'string'),
    asked: [{ name, prompt: u && { turnId: u.turnId, at: NOW - u.ago }, inputAt: p === null ? null : NOW - p, now: NOW }],
  }));
}

function* sweepBases(unseen: readonly SweepEvent[]): Generator<Base> {
  const at = (index: number) => NOW + index * 1_000;
  for (const order of orders(SWEEP_EVENTS)) {
    const end = order.length - 1;
    const places = order.flatMap((event, index) => (/^[SE]/.test(event) && !unseen.includes(event) ? [index] : []));
    const asked = SWEEP_LOST.flatMap((lost) => {
      const lastU = order.filter((event) => event[0] === 'U' && !lost.includes(event)).pop();
      const prompt = lastU ? { turnId: lastU[1], at: at(order.indexOf(lastU)) } : null;
      // Without the send too: a send that is left would hide what becomes of the prompt.
      return [at(order.indexOf('P')), null].flatMap((inputAt) => {
        const newest = Math.max(at(places[places.length - 1]), prompt?.at ?? -Infinity, inputAt ?? -Infinity);
        // And at the last moment the invariant holds.
        return [...SWEEP_AFTER.map((after) => at(end) + after), newest + GATE_MS - 1].map((now) => ({
          name: `${order.join(' ')} lost=${lost} unseen=${unseen} P=${inputAt !== null}, ${now - newest} ms after the newest`,
          prompt,
          inputAt,
          now,
        }));
      });
    });
    for (const said of SWEEP_SAID) {
      const lines = places.map((index) => {
        const ago = NOW - at(index);
        const [kind, turnId] = order[index];
        return lineOf(kind === 'S' ? { s: turnId, ago, ...(said ? {} : { startedAgo: null }) } : { complete: turnId, ago });
      });
      yield { lines, whole: true, writtenAt: (index) => at(places[index] ?? end) - 1, ids: ['A', 'B'], asked };
    }
  }
}

/** Every record of up to three {@link SHORT_LINES}, a second apart, whole or the end of a longer one. */
function* shortBases(): Generator<Base> {
  const at = (index: number) => NOW + index * 1_000;
  let made: ((at: number) => RecordLine)[][] = [[]];
  for (let length = 0; length <= 3; length += 1) {
    for (const makers of made) {
      const early = NOW - 5_000;
      const late = at(length);
      const pending: Pick<Asked, 'prompt' | 'inputAt'>[] = [
        { prompt: null, inputAt: null },
        { prompt: { turnId: 'A', at: late }, inputAt: null },
        { prompt: null, inputAt: early },
        { prompt: { turnId: 'X', at: early }, inputAt: late },
      ];
      const lines = makers.map((make, index) => lineOf(make(at(index))));
      const asked = pending.flatMap(({ prompt, inputAt }) =>
        [0, GATE_MS - 1, GATE_MS, 2 * GATE_MS].map((after) => {
          const now = Math.max(at(length - 1), prompt?.at ?? -Infinity, inputAt ?? -Infinity) + after;
          return { name: `${lines.join(' ')} U=${prompt?.turnId} P=${inputAt} +${after}`, prompt, inputAt, now };
        })
      );
      for (const whole of [true, false]) yield { lines, whole, writtenAt: (index) => at(index) - 1, ids: [], asked };
    }
    made = made.flatMap((makers) => SHORT_LINES.map((make) => [...makers, make]));
  }
}

describe('[#4839 gate] with a line that cannot be read, put anywhere, nothing is settled within 60 s of the newest evidence', () => {
  function goThroughUnread(bases: Iterable<Base>): { counts: UnreadCounts; examples: string[] } {
    const counts: UnreadCounts = { inTime: 0, noRecordInTime: 0, past: 0, waitingPast: 0, open: {}, openHash: '' };
    const examples: string[] = [];
    const opens = createHash('sha256');
    let base = -1;
    for (const { lines, whole, writtenAt, asked } of bases) {
      base += 1;
      let opened = '';
      for (let index = 0; index <= lines.length; index += 1) {
        for (const [kind, { name: put, line }] of unreadLines(writtenAt(index)).entries()) {
          const record = [...lines.slice(0, index), line, ...lines.slice(index)];
          const marks = parseCodexTurnMarks([...record, ''].join('\n'), whole);
          const lastWritten = newestEvidence(record);
          for (const [question, { name, prompt, inputAt, now }] of asked.entries()) {
            const { answer, turnId } = judgeCodexTurn(marks, { prompt, inputAt }, now);
            const inTime = now - Math.max(lastWritten, prompt?.at ?? -Infinity, inputAt ?? -Infinity) < GATE_MS;
            counts[inTime ? 'inTime' : 'past'] += 1;
            if (answer === 'open') {
              counts.open[turnId ?? '-'] = (counts.open[turnId ?? '-'] ?? 0) + 1;
              opened += `${base} ${index} ${kind} ${question} ${turnId ?? '-'}\n`;
            }
            if (answer !== (inTime ? 'no_record' : 'waiting')) continue;
            counts[inTime ? 'noRecordInTime' : 'waitingPast'] += 1;
            if (examples.length < 20) examples.push(`${name}, ${put} before line ${index}: ${answer}`);
          }
        }
      }
      opens.update(opened);
    }
    counts.openHash = opens.digest('hex').slice(0, 16);
    return { counts, examples };
  }

  it('in the orders of 9a', () => {
    expect(goThroughUnread(scenarioBases())).toEqual({ counts: UNREAD_COUNTS.scenarios, examples: [] });
  }, 180_000);

  it('in every record of up to three lines', () => {
    expect(goThroughUnread(shortBases())).toEqual({ counts: UNREAD_COUNTS.short, examples: [] });
  }, 180_000);

  const parts = SWEEP_UNSEEN.map((unseen, part) => ({ unseen, part, missing: unseen.join(' ') || 'nothing' }));
  it.each(parts)('in every order of two turns and a send, none left out: $missing not in the record yet', ({ unseen, part }) => {
    expect(goThroughUnread(sweepBases(unseen))).toEqual({ counts: UNREAD_COUNTS.sweep[part], examples: [] });
  }, 180_000);
});

describe('[#4839 gate] a line that cannot be read, put anywhere before the last start: "no record" stands whatever it was', () => {
  function goThrough(bases: Iterable<Base>): { counts: GateCounts; examples: string[] } {
    const counts: GateCounts = { held: 0, movedOn: 0, past: 0, pastMovedOn: 0, after: 0, afterMovedOn: 0, hooksAndSends: 0 };
    const examples: string[] = [];
    for (const { lines, whole, writtenAt, ids, asked } of bases) {
      const starts = lines.map(startedIn);
      const lastStart = starts.findLastIndex((turnId) => turnId !== null);
      const started = new Set(starts.filter((turnId) => turnId !== null));
      for (const { prompt, inputAt } of asked) counts.hooksAndSends += Number(prompt !== null) + Number(inputAt !== null);
      for (let index = 0; index <= lines.length; index += 1) {
        const read = (all: readonly string[]) => parseCodexTurnMarks([...all, ''].join('\n'), whole);
        const withCut = [...lines.slice(0, index), CUT_LINE, ...lines.slice(index)];
        /** All the lines that are cut, those of the row too, each put right in every way: every pair of ways, for two. */
        const repaired = () =>
          withCut.reduce<{ name: string; lines: string[] }[]>(
            (records, line, place) => {
              if (!isCut(line)) return records.map((record) => ({ ...record, lines: [...record.lines, line] }));
              const ways = repairsOf(lines, ids, writtenAt(place > index ? place - 1 : place));
              return records.flatMap((record) =>
                ways.map((way) => ({ name: `${record.name} [${way.name}]`, lines: [...record.lines, way.line] }))
              );
            },
            [{ name: '', lines: [] }]
          ).map((record) => ({ name: record.name, marks: read(record.lines) }));
        const cut = read(withCut);
        let repairs: ReturnType<typeof repaired> | null = null;
        for (const { name, now, ...pending } of asked) {
          const inTime = now - newestEvidence(lines, pending.prompt?.at, pending.inputAt) < GATE_MS;
          const group = index > lastStart ? 'after' : inTime ? 'held' : 'past';
          counts[group] += 1;
          const answer = judgeCodexTurn(cut, pending, now);
          if (answer.answer !== 'no_record') continue;
          repairs ??= repaired();
          const wrong = repairs.find(({ marks }) => movedOn(answer, judgeCodexTurn(marks, pending, now), started));
          if (wrong === undefined) continue;
          counts[({ held: 'movedOn', past: 'pastMovedOn', after: 'afterMovedOn' } as const)[group]] += 1;
          if (group === 'held' && examples.length < 20) {
            const { answer: other, turnId } = judgeCodexTurn(wrong.marks, pending, now);
            examples.push(`${name}, cut before line ${index}: ${answer.answer}, but ${other} ${turnId} if it was${wrong.name}`);
          }
        }
      }
    }
    return { counts, examples };
  }

  it('in the orders of 9a', () => {
    expect(goThrough(scenarioBases())).toEqual({ counts: GATE_COUNTS.scenarios, examples: [] });
  }, 180_000);

  // One part for each entry of SWEEP_UNSEEN, so that no part is long under load; together they leave nothing out.
  const parts = SWEEP_UNSEEN.map((unseen, part) => ({ unseen, part, missing: unseen.join(' ') || 'nothing' }));
  it.each(parts)('in every order of two turns and a send, none left out: $missing not in the record yet', ({ unseen, part }) => {
    expect(goThrough(sweepBases(unseen))).toEqual({ counts: GATE_COUNTS.sweep[part], examples: [] });
  }, 180_000);

  /** The fields of each kind of mark that are read, as they are read: `payload.turn_id`; `*` when all are gone through. */
  function fieldsRead(lines: readonly string[]): Record<string, string[]> {
    const read = new Map<string, Set<string>>();
    const parse = JSON.parse;
    const watched = (value: object, path: string, seen: Set<string>): object =>
      new Proxy(value, {
        get(target, key) {
          const inner: unknown = Reflect.get(target, key);
          if (typeof key === 'symbol') return inner;
          seen.add(path + key);
          return typeof inner === 'object' && inner !== null ? watched(inner, `${path}${key}.`, seen) : inner;
        },
        has(target, key) {
          seen.add(path + String(key));
          return Reflect.has(target, key);
        },
        getOwnPropertyDescriptor(target, key) {
          seen.add(path + String(key));
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        ownKeys(target) {
          seen.add(`${path}*`);
          return Reflect.ownKeys(target);
        },
      });
    const spy = vi.spyOn(JSON, 'parse').mockImplementation((text: string) => {
      const value = parse(text);
      const kind = value?.type === 'event_msg' ? value.payload?.type : undefined;
      if (!(kind in MARK_FIELDS)) return value;
      const seen = read.get(kind) ?? new Set<string>();
      read.set(kind, seen);
      return watched(value, '', seen);
    });
    try {
      // All together, and each on its own: some fields are read of the last line only.
      for (const record of [lines, ...lines.map((line) => [line])]) {
        for (const whole of [true, false]) parseCodexTurnMarks([...record, ''].join('\n'), whole);
      }
    } finally {
      spy.mockRestore();
    }
    return Object.fromEntries([...read].map(([kind, seen]) => [kind, [...seen].sort()]));
  }

  it('the lines it may have been are made of every field that is read, and of no other', () => {
    const lines = [
      ...repairsOf([lineOf({ s: 'A', ago: 90_000 })], ['A', 'B'], NOW).map(({ line }) => line),
      ...SCENARIOS.flatMap((row) => row.lines.map(lineOf)),
    ];
    expect(fieldsRead(lines)).toEqual(
      Object.fromEntries(Object.entries(MARK_FIELDS).map(([kind, fields]) => [kind, Object.keys(fields).sort()]))
    );
  });

  it('a start is made with every pair of its ids and every time, an end with every id', () => {
    const made = repairsOf([lineOf({ s: 'A', ago: 90_000 })], ['A', 'B'], NOW).map(({ line }) => JSON.parse(line).payload);
    const count = (type: string) => made.filter((payload) => payload.type === type).length;
    expect([count('task_started'), count('task_complete'), count('turn_aborted'), made.length]).toEqual([64, 4, 4, 73]);
    const second = NOW / 1000;
    const times = made.filter(({ type }) => type === 'task_started').map((payload) => payload.started_at);
    expect(new Set(times)).toEqual(new Set([second - 91, second, second + 1, undefined]));
  });
});

describe('[#4839 9b] nothing to read: no record, never a throw', () => {
  it('no sessions directory, no conversation id, no file of this conversation', async () => {
    expect(await read()).toBe('no_record - - <- none');
    expect(await read({ ...P_NOW, conversationId: null })).toBe('no_record - - <- none');
    writeFileSync(rollout('2027-01-01T10-00-00', `${id(2)}.jsonl`), textOf(CLOSED_A));
    resetCodexTurnRecords();
    expect(await read()).toBe('no_record - - <- none');
  });

  it('a compressed file', async () => {
    writeFileSync(rollout('2027-01-01T10-00-00', `${CONV}.jsonl.zst`), textOf(CLOSED_A));
    expect(await read()).toBe('no_record - - <- none');
  });

  it('a compressed file newer than a plain one: the plain one is not what the seat is in', async () => {
    writeFileSync(rollout('2027-01-01T10-00-00', `${CONV}.jsonl`), textOf(CLOSED_A));
    writeFileSync(rollout('2027-01-02T10-00-00', `${CONV}_${id(3)}.jsonl.zst`), 'x');
    expect(await read()).toBe('no_record - - <- none');
  });

  it('a link that points nowhere, and a directory of that name', async () => {
    symlinkSync(join(home, 'gone.jsonl'), rollout('2027-01-01T10-00-00', `${CONV}.jsonl`));
    expect(await read()).toBe('no_record - - <- none');
    resetCodexTurnRecords();
    mkdirSync(rollout('2027-01-02T10-00-00', `${CONV}.jsonl`));
    expect(await read()).toBe('no_record - - <- none');
  });

  it.each([['../../etc/passwd'], ['a/b'], [''], ['.*'], ['x'.repeat(300)]])(
    'a conversation id that is not one (%#)',
    async (conversationId) => {
      writeFileSync(rollout('2027-01-01T10-00-00', `${CONV}.jsonl`), textOf(CLOSED_A));
      expect(await read({ ...P_NOW, conversationId })).toBe('no_record - - <- none');
    }
  );

  it('a file of broken lines, and bytes that are not UTF-8', async () => {
    writeFileSync(rollout('2027-01-01T10-00-00', `${CONV}.jsonl`), '{"task_started\n\n[]\nnull\n"task_complete"\n');
    expect(await read()).toBe('no_record - - <- none');
    resetCodexTurnRecords();
    writeFileSync(rollout('2027-01-02T10-00-00', `${CONV}.jsonl`), Buffer.from([0xff, 0xfe, 0x0a, 0x80]));
    expect(await read()).toBe('no_record - - <- none');
  });

  // Only the last part of the path is looked at: a directory above it that is a link is followed.
  it('a rollout file that a link replaced after it was read is not followed (the last path component only)', async () => {
    const path = rollout('2027-01-01T10-00-00', `${CONV}.jsonl`);
    writeFileSync(path, textOf(CLOSED_A));
    expect(await read()).toBe('waiting A 300000 <- 2027-01-01T10-00-00 1');
    renameSync(path, join(home, 'moved.jsonl'));
    symlinkSync(join(home, 'moved.jsonl'), path);
    expect(await read()).toBe('no_record - - <- 2027-01-01T10-00-00 1');
    expect(await read(P_NOW, NOW + 5_000)).toBe('no_record - - <- none');
  });

  it('a file that went away after it was read', async () => {
    const path = rollout('2027-01-01T10-00-00', `${CONV}.jsonl`);
    writeFileSync(path, textOf(CLOSED_A));
    expect(await read()).toBe('waiting A 300000 <- 2027-01-01T10-00-00 1');
    rmSync(path);
    expect(await read()).toBe('no_record - - <- 2027-01-01T10-00-00 1');
    expect(await read(P_NOW, NOW + 5_000)).toBe('no_record - - <- none');
  });
});

describe('[#4839 9d] the file is chosen by the time in its name', () => {
  const OLD = '2027-01-01T10-00-00';
  const NEW = '2027-01-01T11-00-00';
  const U_B = { turnId: 'B', at: NOW - 2_000 };

  it('a rewind whose new file was there before the prompt', async () => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf(OPEN_B));
    expect(await read({ prompt: U_B })).toBe('open B 1000 <- 2027-01-01T11-00-00 1_3');
  });

  it('a rewind whose new file appears after the prompt, looked for again 5 s later', async () => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    expect(await read({ prompt: U_B }, NOW)).toBe('waiting A 300000 <- 2027-01-01T10-00-00 1');
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf(OPEN_B));
    expect(await read({ prompt: U_B }, NOW + 4_999)).toBe('waiting A 300000 <- 2027-01-01T10-00-00 1');
    expect(await read({ prompt: U_B }, NOW + 5_000)).toBe('open B 1000 <- 2027-01-01T11-00-00 1_3');
  });

  it('is still looked for after 60 s, for a hook and for a send alone', async () => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    expect(await read({ prompt: U_B }, NOW + 90_000)).toBe('no_record - - <- 2027-01-01T10-00-00 1');
    expect(await read({ inputAt: NOW - 2_000 }, NOW + 100_000)).toBe('no_record - - <- 2027-01-01T10-00-00 1');
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf(OPEN_B));
    expect(await read({ inputAt: NOW - 2_000 }, NOW + 105_000)).toBe('open B 1000 <- 2027-01-01T11-00-00 1_3');
  });

  it.each<[string, readonly RecordLine[], Partial<CodexTurnQuery>, string]>([
    [
      'a line cut after the end of its turn, for a hook',
      [...CLOSED_A, { raw: CUT_LINE }],
      { prompt: { turnId: 'A', at: NOW - 2_000 } },
      'waiting A 300000',
    ],
    [
      'a line cut before a turn that began after the send',
      [{ raw: CUT_LINE }, { s: 'D', ago: 90_000 }, { complete: 'D', ago: 2_000 }],
      { inputAt: NOW - 100_000 },
      'waiting D 90000',
    ],
    [
      'an end whose start may be the cut line, for a hook of that turn',
      [{ raw: CUT_LINE }, { complete: 'A', ago: 200_000 }, { s: 'D', ago: 90_000 }, { complete: 'D', ago: 2_000 }],
      { prompt: { turnId: 'A', at: NOW - 2_000 } },
      'waiting D 90000',
    ],
  ])('is looked for while the old file may not have settled it: %s', async (_name, lines, query, before) => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(lines));
    expect(await read(query, NOW)).toBe(`${before} <- 2027-01-01T10-00-00 1`);
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf(OPEN_B));
    expect(await read(query, NOW + 5_000)).toBe('open B 1000 <- 2027-01-01T11-00-00 1_3');
  });

  it('is looked for while the old file is still open (a rewind of a turn that never ended)', async () => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf([{ s: 'A', ago: 300_000 }]));
    expect(await read({ prompt: U_B }, NOW)).toBe('open A 300000 <- 2027-01-01T10-00-00 1');
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf([{ s: 'B', ago: 1_000 }, { complete: 'B', ago: 500 }]));
    expect(await read({ prompt: U_B, inputAt: NOW }, NOW + 5_000)).toBe('waiting B 1000 <- 2027-01-01T11-00-00 1_3');
  });

  it('a late append to the old file does not bring it back', async () => {
    const old = rollout(OLD, `${CONV}.jsonl`);
    writeFileSync(old, textOf(CLOSED_A));
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf(OPEN_B));
    appendFileSync(old, textOf([{ s: 'Z', ago: 100 }, { complete: 'Z', ago: 50 }]));
    const later = new Date(Date.now() + 3_600_000);
    utimesSync(old, later, later);
    expect(await read({ prompt: U_B }, NOW)).toBe('open B 1000 <- 2027-01-01T11-00-00 1_3');
    expect(await read({ prompt: U_B }, NOW + 10_000)).toBe('open B 1000 <- 2027-01-01T11-00-00 1_3');
  });

  it('nor does one that leaves the old file with an open turn', async () => {
    const old = rollout(OLD, `${CONV}.jsonl`);
    writeFileSync(old, textOf(CLOSED_A));
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf(OPEN_B));
    expect(await read({ prompt: U_B }, NOW)).toBe('open B 1000 <- 2027-01-01T11-00-00 1_3');
    appendFileSync(old, textOf([{ s: 'Z', ago: 100 }]));
    expect(await read({ prompt: U_B }, NOW + 10_000)).toBe('open B 1000 <- 2027-01-01T11-00-00 1_3');
  });

  describe('once the new file was chosen, an older one never stands in', () => {
    let old: string;
    let rewound: string;
    beforeEach(async () => {
      old = rollout(OLD, `${CONV}.jsonl`);
      rewound = rollout(NEW, `${CONV}_${id(3)}.jsonl`);
      writeFileSync(old, textOf([{ s: 'A', ago: 300_000 }]));
      writeFileSync(rewound, textOf(OPEN_B));
      expect(await read({ prompt: U_B }, NOW)).toBe('open B 1000 <- 2027-01-01T11-00-00 1_3');
    });

    it('it went away: no record, however often it is looked for', async () => {
      rmSync(rewound);
      expect((await read({ prompt: U_B }, NOW + 1)).split(' <-')[0]).toBe('no_record - -');
      expect(await read({ prompt: U_B }, NOW + 5_000)).toBe('no_record - - <- none');
      expect(await read({ prompt: U_B }, NOW + 60_000)).toBe('no_record - - <- none');
    });

    it('it lost its marks: no record', async () => {
      writeFileSync(rewound, '');
      expect(await read({ prompt: U_B }, NOW + 5_000)).toBe('no_record - - <- none');
    });

    it('another file of its second is not it', async () => {
      renameSync(rewound, rollout(NEW, `${CONV}_${id(4)}.jsonl`));
      expect(await read({ prompt: U_B }, NOW + 5_000)).toBe('no_record - - <- none');
    });

    it('it comes back: read again', async () => {
      rmSync(rewound);
      expect(await read({ prompt: U_B }, NOW + 5_000)).toBe('no_record - - <- none');
      writeFileSync(rewound, textOf(OPEN_B));
      expect(await read({ prompt: U_B }, NOW + 10_000)).toBe('open B 1000 <- 2027-01-01T11-00-00 1_3');
    });

    it('a newer one that cannot be read, then one that can', async () => {
      rmSync(rewound);
      const newest = rollout('2027-01-01T12-00-00', `${CONV}_${id(6)}.jsonl`);
      symlinkSync(old, newest);
      expect(await read({ prompt: U_B }, NOW + 5_000)).toBe('no_record - - <- none');
      renameSync(newest, join(home, 'gone'));
      writeFileSync(newest, textOf([{ s: 'D', ago: 500 }]));
      expect(await read({ prompt: U_B }, NOW + 10_000)).toBe('open D 1000 <- 2027-01-01T12-00-00 1_6');
    });
  });

  describe('a new file that holds only a copy of A with no started_at settles nothing', () => {
    const BARE_A: readonly RecordLine[] = [{ s: 'A', ago: 5_000, startedAgo: null }, { complete: 'A', ago: 4_000 }];
    const SENT = NOW - 9_000;
    it.each<[string, Partial<CodexTurnQuery>, readonly RecordLine[], string]>([
      ['a send', { inputAt: SENT }, BARE_A, 'waiting A - <- 2027-01-01T11-00-00 1_3'],
      ['U(B)', { prompt: { turnId: 'B', at: SENT } }, BARE_A, 'waiting A - <- 2027-01-01T11-00-00 1_3'],
      [
        'control: a send, and a turn that says it began after it',
        { inputAt: SENT },
        [...BARE_A, { s: 'B', ago: 3_000 }, { complete: 'B', ago: 2_000 }],
        'no_record - - <- 2027-01-01T11-00-00 1_3',
      ],
      [
        'control: U(D), and a turn that says it began after it',
        { prompt: { turnId: 'D', at: SENT } },
        [...BARE_A, { s: 'B', ago: 3_000 }, { complete: 'B', ago: 2_000 }],
        'no_record - - <- 2027-01-01T11-00-00 1_3',
      ],
    ])('%s', async (_name, query, lines, expected) => {
      writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
      writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf(lines));
      expect(await read(query)).toBe(expected);
    });
  });

  describe('a new file whose marks cannot be used is a file that cannot be read', () => {
    const NAMELESS_END = '{"type":"event_msg","payload":{"type":"task_complete"}}';
    const BROKEN = '{"type":"event_msg","payload":{"type":"task_started","turn_id":"B';
    it.each<[string, readonly RecordLine[]]>([
      ['a broken start', [{ raw: BROKEN }]],
      ['a line cut before the word of a mark', [{ raw: '{"timestamp":"2027-01-01T11:00:00.000Z","type":"event_msg","payl' }]],
      ['an end that names no turn', [{ raw: NAMELESS_END }]],
      ['an end whose id is blank', [{ complete: ' ', ago: 100 }]],
      ['a start that names no turn', [{ s: null, ago: 1_000 }]],
    ])('%s: the older one does not stand in, until the new one is gone', async (_name, lines) => {
      const rewound = rollout(NEW, `${CONV}_${id(3)}.jsonl`);
      writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
      writeFileSync(rewound, textOf(lines));
      expect(await read()).toBe('no_record - - <- none');
      rmSync(rewound);
      expect(await read(P_NOW, NOW + 5_000)).toBe('waiting A 300000 <- 2027-01-01T10-00-00 1');
    });

    it.each([['an empty line', ''], ['null', 'null']])('control: a new file of only %s holds no mark, and is passed over', async (_name, raw) => {
      writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
      writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf([{ raw }]));
      expect(await read()).toBe('waiting A 300000 <- 2027-01-01T10-00-00 1');
    });

    it('control: beside one that can be used, it is read', async () => {
      writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
      writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf([{ raw: BROKEN }, { raw: NAMELESS_END }, ...OPEN_B]));
      expect(await read()).toBe('open B 1000 <- 2027-01-01T11-00-00 1_3');
    });
  });

  describe('a directory that cannot be listed', () => {
    const NEXT_DAY = '2027-01-02T10-00-00';
    let day: string;
    beforeEach(() => {
      writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf([{ s: 'A', ago: 300_000 }]));
      const rewound = rollout(NEXT_DAY, `${CONV}_${id(3)}.jsonl`);
      writeFileSync(rewound, textOf(OPEN_B));
      day = dirname(rewound);
    });

    it.each([
      ['EMFILE', 'a send', P_NOW],
      ['EACCES', 'a send', P_NOW],
      ['EMFILE', 'nothing', {}],
    ])('%s, with %s pending: the older file does not stand in, and it is looked for again', async (code, _name, query) => {
      failing.set(day, code);
      expect(await read(query)).toBe('no_record - - <- none');
      failing.clear();
      expect(await read(query, NOW + 5_000)).toBe('open B 1000 <- 2027-01-02T10-00-00 1_3');
    });

    it('control: one that is gone (ENOENT) is empty', async () => {
      failing.set(day, 'ENOENT');
      expect(await read()).toBe('open A 300000 <- 2027-01-01T10-00-00 1');
    });
  });

  it('the day directory does not decide, the name does', async () => {
    const misplaced = join(home, 'sessions', '2026', '12', '31', `rollout-${NEW}-${CONV}_${id(3)}.jsonl`);
    mkdirSync(dirname(misplaced), { recursive: true });
    writeFileSync(misplaced, textOf(OPEN_B));
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    expect(await read()).toBe('open B 1000 <- 2027-01-01T11-00-00 1_3');
  });

  it('a newer file with no mark yet is passed over', async () => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf([{ content: 'reasoning', ago: 10 }]));
    expect(await read()).toBe('waiting A 300000 <- 2027-01-01T10-00-00 1');
  });

  // A newer file whose start is out of reach: nothing in its last 4 MiB names a turn.
  it.each([
    ['many lines without a turn id', 5, 1024 * 1024],
    ['one line longer than what is read', 1, 5 * 1024 * 1024],
  ])('a newer file that says nothing in the part that was read is not passed over: %s', async (_name, count, size) => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    const line = `${JSON.stringify({ type: 'response_item', payload: { pad: 'x'.repeat(size) } })}\n`;
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf(OPEN_B) + line.repeat(count));
    expect(await read()).toBe('no_record - - <- none');
  });

  it('a clock that went back does not put the search off', async () => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    expect(await read({ prompt: U_B }, NOW)).toBe('waiting A 300000 <- 2027-01-01T10-00-00 1');
    writeFileSync(rollout(NEW, `${CONV}_${id(3)}.jsonl`), textOf(OPEN_B));
    expect(await read({ prompt: U_B }, NOW - 1)).toBe('open B 1000 <- 2027-01-01T11-00-00 1_3');
  });

  it.each([
    ['one with a second id and one without', `${CONV}.jsonl`, `${CONV}_${id(3)}.jsonl`],
    ['two with a second id', `${CONV}_${id(4)}.jsonl`, `${CONV}_${id(3)}.jsonl`],
  ])('two files of the same second are not told apart, and the older one does not stand in: %s', async (_name, a, b) => {
    writeFileSync(rollout(OLD, `${CONV}_${id(5)}.jsonl`), textOf(CLOSED_A));
    writeFileSync(rollout(NEW, a), textOf(CLOSED_A));
    writeFileSync(rollout(NEW, b), textOf(OPEN_B));
    expect(await read()).toBe('no_record - - <- none');
  });

  it('another conversation that names this one as its second id is not this one', async () => {
    writeFileSync(rollout(OLD, `${CONV}.jsonl`), textOf(CLOSED_A));
    writeFileSync(rollout(NEW, `${id(9)}_${CONV}.jsonl`), textOf(OPEN_B));
    expect(await read()).toBe('waiting A 300000 <- 2027-01-01T10-00-00 1');
  });
});

describe('[#4839 B6] how much is read', () => {
  it('an unchanged size and time is not read again; an append is', async () => {
    const path = rollout('2027-01-01T10-00-00', `${CONV}.jsonl`);
    writeFileSync(path, textOf(CLOSED_A));
    const { atime, mtime, size } = statSync(path);
    utimesSync(path, atime, mtime);
    expect(await read()).toBe('waiting A 300000 <- 2027-01-01T10-00-00 1');
    // Same bytes in length, another turn in content, the time put back.
    writeFileSync(path, textOf(CLOSED_A).replace('"task_complete","turn_id":"A"', '"task_complete","turn_id":"Y"'));
    utimesSync(path, atime, mtime);
    expect(statSync(path).size).toBe(size);
    expect(await read()).toBe('waiting A 300000 <- 2027-01-01T10-00-00 1');
    appendFileSync(path, textOf(OPEN_B));
    expect(await read()).toBe('open B 1000 <- 2027-01-01T10-00-00 1');
  });

  it('only the end of a long file is read: a turn with its start before it is open', async () => {
    const path = rollout('2027-01-01T10-00-00', `${CONV}.jsonl`);
    const filler = `${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', pad: 'x'.repeat(1_000) } })}\n`;
    const body = filler.repeat(Math.ceil(CODEX_TURN_TAIL_BYTES / filler.length) + 2);
    writeFileSync(path, textOf([...CLOSED_A, ...OPEN_B]) + body);
    expect(await read()).toBe('open - - <- 2027-01-01T10-00-00 1');
    appendFileSync(path, textOf([{ s: 'D', ago: 500 }, { complete: 'D', ago: 100 }]));
    expect(await read()).toBe('waiting D 1000 <- 2027-01-01T10-00-00 1');
  });

  it.each([
    ['whole', 0],
    ['its end only, the start of the root cut off', CODEX_TURN_TAIL_BYTES],
  ])('a child whose root started in the file is open after the root’s end, with a new send: %s', async (_name, pad) => {
    const lines = [{ s: 'C', root: 'R', ago: 290_000 }, { complete: 'R', ago: 200_000 }];
    const filler = `${JSON.stringify({ type: 'response_item', payload: { type: 'message', pad: 'x'.repeat(pad) } })}\n`;
    writeFileSync(rollout('2027-01-01T10-00-00', `${CONV}.jsonl`), textOf([{ s: 'R', ago: 300_000 }]) + filler + textOf(lines));
    expect(await read()).toBe('open C 290000 <- 2027-01-01T10-00-00 1');
  });

  it('the same size with another time is read again', async () => {
    const path = rollout('2027-01-01T10-00-00', `${CONV}.jsonl`);
    writeFileSync(path, textOf(CLOSED_A));
    utimesSync(path, 1_000, 1_000);
    expect(await read()).toBe('waiting A 300000 <- 2027-01-01T10-00-00 1');
    writeFileSync(path, textOf([CLOSED_A[0], { complete: 'Y', ago: 200_000 }]));
    utimesSync(path, 1_000, 1_001);
    expect(await read()).toBe('open A 300000 <- 2027-01-01T10-00-00 1');
  });

  it('a cut right at the start of a line keeps that line', async () => {
    const start = textOf([{ s: 'D', ago: 500 }]);
    const end = textOf([{ complete: 'D', ago: 100 }]);
    const pad = CODEX_TURN_TAIL_BYTES - start.length - end.length - '{"pad":""}\n'.length;
    const tail = `${start}{"pad":"${'x'.repeat(pad)}"}\n${end}`;
    expect(tail).toHaveLength(CODEX_TURN_TAIL_BYTES);
    writeFileSync(rollout('2027-01-01T10-00-00', `${CONV}.jsonl`), textOf(CLOSED_A) + tail);
    expect(await read()).toBe('waiting D 1000 <- 2027-01-01T10-00-00 1');
  });

  it.each([
    [7, 'waiting A 300000 <- 2027-01-01T09-00-00 1'],
    [8, 'no_record - - <- none'],
  ])('eight files are read per search: %i newer ones without a mark → %s', async (count, answer) => {
    writeFileSync(rollout('2027-01-01T09-00-00', `${CONV}.jsonl`), textOf(CLOSED_A));
    for (let n = 0; n < count; n += 1) {
      writeFileSync(rollout(`2027-01-01T10-00-0${n}`, `${CONV}_${id(10 + n)}.jsonl`), textOf([{ content: 'reasoning', ago: 10 }]));
    }
    expect(await read()).toBe(answer);
  });

  it.each([
    [255, 'waiting A 300000 <- 2027-01-01T10-00-00 1'],
    [256, 'open A 300000 <- 2027-01-01T10-00-00 1'],
  ])('256 conversations are remembered: after %i others the first is %s', async (others, answer) => {
    const path = rollout('2027-01-01T10-00-00', `${CONV}.jsonl`);
    writeFileSync(path, textOf(CLOSED_A));
    utimesSync(path, 1_000, 1_000);
    expect(await read()).toBe('waiting A 300000 <- 2027-01-01T10-00-00 1');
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
    expect(await read()).toBe('waiting A 300000 <- 2026-06-01T10-00-00 1');
  });

  it('two conversations read at once do not mix', async () => {
    writeFileSync(rollout('2027-01-01T10-00-00', `${CONV}.jsonl`), textOf(CLOSED_A));
    writeFileSync(rollout('2027-01-01T10-00-01', `${id(2)}.jsonl`), textOf(OPEN_B));
    expect(await Promise.all([read(), read({ ...P_NOW, conversationId: id(2) }), read()])).toEqual([
      'waiting A 300000 <- 2027-01-01T10-00-00 1',
      'open B 1000 <- 2027-01-01T10-00-01 2',
      'waiting A 300000 <- 2027-01-01T10-00-00 1',
    ]);
  });
});
