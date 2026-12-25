/**
 * Whether a codex conversation's turn is open, or a request is still on its way to
 * it, answered from the record codex writes itself (Issue #4839, section 2-2). **Not wired to any reader yet**
 * (PR-2b): the status, the relay, the poller and `wait` do not import this.
 *
 * The marks are `task_started` (S) and `task_complete` / `turn_aborted` (E). The
 * last S and the ends after it say open or ended; the last prompt hook (U) and
 * the last send (P) of the seat, which the caller hands in, say whether a request
 * the record does not show yet is still on its way.
 *
 * A record without evidence moves nothing on. While a line could not be read, the answer is
 * `open` when the last turn is known to be, and otherwise `waiting` until the newest evidence
 * (the last line, U or P) is 60 s old, whatever the record looks like: what the line may have
 * been is not asked. Of U and P only a time not later than now can be the reason to wait;
 * the last line counts even when its time is later than now. The lines are judged in one
 * place, {@link parseCodexTurnMarks}, which hands out a table of turns and no line; what it
 * cannot see is judged where it is: a start, U or P later than now, a name's time that does
 * not exist or is too far ahead, and a directory that could not be listed.
 *
 * Which file is read is decided by the time in its name, never by its
 * modification time or by a hook's `transcript_path` (a subagent's hook names the
 * subagent's file). `./history` locates a file for another purpose — the reply —
 * and is neither used nor imported here (it reaches the poller, a future reader).
 *
 * Only kinds, times and ids leave a line; no text of the conversation is kept,
 * returned or logged. Nothing here throws: what cannot be read is `no_record`.
 *
 * @module lib/hooks/sources/codex/turn-record
 */

import { constants } from 'fs';
import { open, readdir } from 'fs/promises';
import { join } from 'path';
import { getOrInitGlobal } from '@/lib/global-state';
import { isPlainObject, readStringField } from '../event-mapper';
import { getCodexHome } from './hooks-config';
import { CODEX_SESSIONS_DIR_SEGMENTS } from './transcript';

/** How long a request the record does not show yet is waited for. Exactly this long has passed. */
export const CODEX_TURN_PENDING_MS = 60_000;

/** How often the files are looked for again while a request is pending. */
export const CODEX_TURN_RESCAN_MS = 5_000;

/** Read per file: 4 MiB, the bound the transcript readers use — the longest turn measured was 2.2 MB. */
export const CODEX_TURN_TAIL_BYTES = 4 * 1024 * 1024;

/** Files read per search: newer files of one conversation without a mark are rare; 8 bounds a search at 32 MiB. */
const MAX_FILES_READ = 8;

/** Directories listed per search, newest names first: about eight years of days. Listing reads no file. */
const MAX_DIRECTORIES = 3_000;

/** `<year>/<month>/<day>` below `sessions/`. */
const MAX_DEPTH = 3;

/** Conversations remembered at once; the least recently read is forgotten first. */
const MAX_CONVERSATIONS = 256;

/**
 * There is no "closed" and no "unknown" on purpose (PR-2a): a record that shows its
 * last turn ended does not prove that this seat has nothing left to do, so every such
 * case is `no_record`. PR-2b designs the evidence for "closed".
 */
export type CodexTurnAnswer =
  /** The last turn has no end yet. */
  | 'open'
  /**
   * The last turn ended, and a request sent less than 60 s ago is not in the record yet; or
   * the record has a line that could not be read, no turn is known to be open, and the newest
   * of its last line, the last prompt and the last send is less than 60 s old. Lines written
   * after the end of a turn put that off. Then `turnId` is null when no last turn is named.
   */
  | 'waiting'
  /** Nothing to say: the caller keeps reading the seat as it does today. */
  | 'no_record';

/** The requests of the seat, held by `lib/session/codex-turn-binding`. */
export interface CodexTurnPending {
  /** U: the last `UserPromptSubmit` that is not a subagent's. A null `turnId`: the hook named none. */
  readonly prompt: { readonly turnId: string | null; readonly at: number } | null;
  /** P: when the last send of CommandMate started typing, epoch ms. */
  readonly inputAt: number | null;
}

export interface CodexTurnQuery extends CodexTurnPending {
  readonly conversationId: string | null;
}

export interface CodexTurnReading {
  readonly answer: CodexTurnAnswer;
  /**
   * The last turn of the record, and the earliest it can have begun, in epoch ms: the
   * earliest `started_at` of its starts. Null when unseen, unnamed or not said, and for `no_record`.
   */
  readonly turnId: string | null;
  readonly startedAt: number | null;
}

const NO_RECORD: CodexTurnReading = { answer: 'no_record', turnId: null, startedAt: null };

/** One line, before it is judged against the others. */
interface TurnMark {
  readonly kind: 'start' | 'end';
  /** Null when the line names no turn in a turn id's shape. */
  readonly turnId: string | null;
  /** `root_turn_id`, on a start. */
  readonly rootTurnId: string | null;
  /** On a start: the earliest the turn can have begun; null when the line gives no evidence of it. */
  readonly at: number | null;
}

/** What a record says of one turn, each decided once. */
export interface CodexTurn {
  /** The earliest it can have begun, epoch ms; null when one of its starts does not say, or none is seen. */
  readonly startedAt: number | null;
  /** It ended after its last start; or its end is there, its start is not, and every line of what was read could be. */
  readonly ended: boolean;
  /** Its end is the end of its own prompt: it ended, and no line that could not be read is after that end. */
  readonly settlesPrompt: boolean;
  /**
   * Once ended, it settles what was asked before this, epoch ms. `startedAt`, or null when a
   * line could not be read: that line may be an earlier start of it.
   */
  readonly settlesBefore: number | null;
}

declare const CODEX_TURN_MARKS: unique symbol;

/** What one read of a file found: turns, and no line. */
export interface CodexTurnMarks {
  readonly turns: ReadonlyMap<string, CodexTurn>;
  /** The id of the last turn; null when there is none, or it is not named. */
  readonly last: string | null;
  /**
   * A line could not be read, so nothing is settled for a while: when the last line that says
   * so was written, epoch ms, or -Infinity when none says it. Null when every line was read.
   */
  readonly unsettledFrom: number | null;
  /** The whole file was read, not only its end. */
  readonly whole: boolean;
  /** A line could not be read, or a mark names no turn: what is not seen may be in it. */
  readonly unreadable: boolean;
  /** Only the end of the file was read, and it holds a turn's content but no mark. */
  readonly contentOnlyTail: boolean;
  /** Type-only mark: a hand-built table lacks it; a copy keeps it (Issue #4839). */
  readonly [CODEX_TURN_MARKS]: true;
}

const MARK_KINDS: ReadonlyMap<string, TurnMark['kind']> = new Map([
  ['task_started', 'start'],
  ['task_complete', 'end'],
  ['turn_aborted', 'end'],
]);

/** The shape a hook's turn id must have too (`agent-event-intake`), so that the two can be compared. */
const TURN_ID = /^[A-Za-z0-9_-]{1,128}$/;

function readTurnId(payload: Record<string, unknown>, key: string): string | null {
  const value = readStringField(payload, key);
  return value !== null && TURN_ID.test(value) ? value : null;
}

/** The object a line holds; `unreadable` when it is cut or broken; null when it is empty or another JSON value. */
function parseLine(line: string): Record<string, unknown> | 'unreadable' | null {
  if (line === '') return null;
  try {
    const value: unknown = JSON.parse(line);
    return isPlainObject(value) ? value : null;
  } catch {
    return 'unreadable';
  }
}

/** A line's mark; `unreadable` for one that is not empty and not JSON; null for any other line. */
function readMark(line: string): TurnMark | 'unreadable' | null {
  // Every line is parsed, not only one with a mark's word: a mark cut before its word has none.
  const record = parseLine(line);
  if (record === null || record === 'unreadable') return record;
  if (record.type !== 'event_msg' || !isPlainObject(record.payload)) return null;
  const kind = MARK_KINDS.get(readStringField(record.payload, 'type') ?? '');
  if (kind === undefined) return null;
  const turnId = readTurnId(record.payload, 'turn_id');
  if (kind === 'end') return { kind, turnId, rootTurnId: null, at: null };
  // A copied start is stamped when it was copied, so when it was written is no evidence
  // of when it began; only `started_at` is, a whole second no later than the line that
  // says it. It is the earliest the turn can have begun, so "began after the send" is then
  // certain, and a turn that began in the second of the send leaves the send to wait its 60 s.
  const written = Date.parse(readStringField(record, 'timestamp') ?? '');
  const second = record.payload.started_at;
  const said = typeof second === 'number' && Number.isSafeInteger(second) && second >= 0 && second * 1000 <= written;
  return { kind, turnId, rootTurnId: readTurnId(record.payload, 'root_turn_id'), at: said ? second * 1000 : null };
}

/**
 * What only a running turn writes. Not a `message` nor an `item_completed`: both are
 * written outside a turn too (an injected message, a background command that ends).
 */
const TURN_CONTENT_KINDS: ReadonlySet<string> = new Set([
  'function_call',
  'function_call_output',
  'custom_tool_call',
  'custom_tool_call_output',
  'reasoning',
]);

/** When a line was written, epoch ms; null when it does not say. */
function writtenAt(line: string): number | null {
  const record = parseLine(line);
  if (record === null || record === 'unreadable') return null;
  const at = Date.parse(readStringField(record, 'timestamp') ?? '');
  return Number.isNaN(at) ? null : at;
}

function isTurnContent(line: string): boolean {
  if (!line.includes('"response_item"')) return false;
  const record = parseLine(line);
  return (
    record !== 'unreadable' &&
    record?.type === 'response_item' &&
    isPlainObject(record.payload) &&
    TURN_CONTENT_KINDS.has(readStringField(record.payload, 'type') ?? '')
  );
}

/** A turn while the lines are gone through. */
interface TurnSoFar {
  startedAt: number | null;
  /** Of its last start. */
  rootTurnId: string | null;
  started: boolean;
  /** As in {@link CodexTurn}, by the lines gone through. */
  ended: boolean;
  settlesPrompt: boolean;
  /** A line that could not be read is before its first start. */
  afterUnread: boolean;
}

/**
 * The turns of a record's text. Everything a line is evidence of is decided here, once.
 *
 * A last line without its newline is still being written and is not read, so an
 * append in progress never changes the answer.
 *
 * @param whole - The text is the whole file, not only its end
 */
export function parseCodexTurnMarks(text: string, whole: boolean): CodexTurnMarks {
  const lines = text.split('\n');
  lines.pop();
  const read = lines.map(readMark).filter((mark) => mark !== null);
  /** A line that could not be read, or a mark that names no turn. */
  const isUnread = (mark: TurnMark | 'unreadable'): boolean => mark === 'unreadable' || mark.turnId === null;
  const marks = read.filter((mark) => mark !== 'unreadable');
  // What says "it is not there" is known of the text as a whole, before any line is judged.
  const unreadable = read.some(isUnread);
  const startsSeen = new Set(marks.filter(({ kind }) => kind === 'start').map(({ turnId }) => turnId));
  /** Only the whole file, with every mark read, shows that a turn never started here. */
  const neverStarted = (turnId: string): boolean => whole && !unreadable && !startsSeen.has(turnId);

  const turns = new Map<string, TurnSoFar>();
  let last: TurnMark | null = null;
  /** A line that could not be read was gone through. */
  let unreadSeen = false;
  /**
   * The turns that were last and open when a later start, which may be a copy, took their
   * place, the one replaced last at the end. Not every open turn: an `open` has no end in time.
   */
  const replaced = new Set<string>();
  /**
   * Whether a start, written after the last turn's while that one is open, is known to be
   * of an older turn: a copy, which must not hide the open one.
   */
  const isOlder = (start: TurnMark, current: TurnSoFar | undefined): boolean => {
    if (current === undefined || current.ended) return false;
    const seenBefore = start.turnId !== null && turns.get(start.turnId)?.started === true;
    return seenBefore || (start.at !== null && current.startedAt !== null && start.at < current.startedAt);
  };

  for (const mark of read) {
    if (isUnread(mark)) {
      // It may be a later start of any turn that ended so far.
      for (const turn of turns.values()) turn.settlesPrompt = false;
      unreadSeen = true;
    }
    if (mark === 'unreadable') continue;
    const { turnId } = mark;
    if (mark.kind === 'start') {
      const lastId: string | null = last?.turnId ?? null;
      const current = lastId === null || lastId === turnId ? undefined : turns.get(lastId);
      if (!isOlder(mark, current)) {
        // Unless a line that could not be read was an earlier start of this one: then it is the copy.
        if (lastId !== null && current?.ended === false) {
          // Put in again at the end: the order says which was replaced last.
          replaced.delete(lastId);
          replaced.add(lastId);
        }
        last = mark;
      }
      if (turnId === null) continue;
      const before = turns.get(turnId);
      const startedAt = !before?.started
        ? mark.at
        : mark.at === null || before.startedAt === null
          ? null
          : Math.min(mark.at, before.startedAt);
      turns.set(turnId, {
        startedAt,
        rootTurnId: mark.rootTurnId,
        started: true,
        ended: false,
        settlesPrompt: false,
        afterUnread: before?.started ? before.afterUnread : unreadSeen,
      });
    } else if (turnId !== null) {
      const own = turns.get(turnId);
      if (own?.started) own.ended = own.settlesPrompt = true;
      // No start is seen: it is before what was read, unless a mark that was not read may be it.
      else {
        const ended = !unreadable;
        turns.set(turnId, { startedAt: null, rootTurnId: null, started: false, ended, settlesPrompt: ended, afterUnread: false });
      }
      // The end of the root is the child's when the root never started here (`/review`).
      if (neverStarted(turnId)) {
        for (const turn of turns.values()) if (turn.rootTurnId === turnId) turn.ended = turn.settlesPrompt = true;
      }
    }
  }
  const lastId: string | null = last?.turnId ?? null;
  // What may be the last turn and has no end is not passed over for one that ended.
  const lastEnded = lastId !== null && turns.get(lastId)?.ended === true;
  const isOpenAfterUnread = (turnId: string): boolean => {
    const turn = turns.get(turnId);
    return turn?.ended === false && turn.afterUnread;
  };
  const open = lastEnded ? [...replaced].findLast(isOpenAfterUnread) : undefined;
  const lastLineAt = lines.reduceRight<number | null>((at, line) => at ?? writtenAt(line), null);
  const table: Omit<CodexTurnMarks, typeof CODEX_TURN_MARKS> = {
    turns: new Map(
      [...turns].map(([turnId, { startedAt, ended, settlesPrompt }]) => [
        turnId,
        { startedAt, ended, settlesPrompt, settlesBefore: unreadable ? null : startedAt },
      ])
    ),
    last: open ?? lastId,
    unsettledFrom: unreadable ? (lastLineAt ?? -Infinity) : null,
    whole,
    unreadable,
    contentOnlyTail: !whole && read.length === 0 && lines.some(isTurnContent),
  };
  return table as CodexTurnMarks;
}

/** An answer, and whether the file may be the wrong one: U or P is not in it, or it says nothing. */
interface Judgement {
  readonly reading: CodexTurnReading;
  readonly lookAgain: boolean;
}

/**
 * The answer of section 2-2, less its "closed" and "unknown" ({@link CodexTurnAnswer}).
 *
 * @param marks - The record, or null when there is none
 * @param pending - The seat's U and P
 * @param now - Epoch ms
 */
export function judgeCodexTurn(
  marks: CodexTurnMarks | null,
  pending: CodexTurnPending,
  now: number
): CodexTurnReading {
  return judge(marks, pending, now).reading;
}

function judge(marks: CodexTurnMarks | null, pending: CodexTurnPending, now: number): Judgement {
  const { prompt, inputAt } = pending;
  // Without the turn's id nothing can say when U is done: the seat does not use the record.
  if (marks === null || (prompt !== null && prompt.turnId === null)) return { reading: NO_RECORD, lookAgain: true };
  if (marks.contentOnlyTail) {
    return { reading: { ...NO_RECORD, answer: 'open' }, lookAgain: prompt !== null || inputAt !== null };
  }

  // A time later than now is no evidence yet; exactly now is (Issue #4839).
  const waitedAt = (at: number | null | undefined): number =>
    at === null || at === undefined || at > now ? -Infinity : at;
  // With a line that could not be read nothing is known to be settled, U and P neither.
  const unsettledAt =
    marks.unsettledFrom === null
      ? -Infinity
      : Math.max(marks.unsettledFrom, waitedAt(prompt?.at), waitedAt(inputAt));
  const isWaitedFrom = (at: number): boolean => now - at < CODEX_TURN_PENDING_MS;

  const turn = marks.last === null ? undefined : marks.turns.get(marks.last);
  // No start, or one that names no turn: its end could never be told from another's.
  if (turn === undefined) {
    return { reading: isWaitedFrom(unsettledAt) ? { ...NO_RECORD, answer: 'waiting' } : NO_RECORD, lookAgain: true };
  }

  /** Some turn known to have begun after `at`, and not later than now, has ended. */
  const laterTurnEnded = (at: number): boolean =>
    [...marks.turns.values()].some(
      ({ ended, settlesBefore }) => ended && settlesBefore !== null && settlesBefore > at && settlesBefore <= now
    );
  const promptLeft =
    prompt !== null &&
    prompt.turnId !== null &&
    marks.turns.get(prompt.turnId)?.settlesPrompt !== true &&
    !laterTurnEnded(prompt.at);
  // Only a turn that began after the send settles it. U does not: it may be another turn's.
  const inputLeft = inputAt !== null && !laterTurnEnded(inputAt);
  const newest = Math.max(
    promptLeft ? waitedAt(prompt.at) : -Infinity,
    inputLeft ? waitedAt(inputAt) : -Infinity,
    unsettledAt
  );

  const answer: CodexTurnAnswer = !turn.ended ? 'open' : isWaitedFrom(newest) ? 'waiting' : 'no_record';
  return {
    reading: answer === 'no_record' ? NO_RECORD : { answer, turnId: marks.last, startedAt: turn.startedAt },
    lookAgain: promptLeft || inputLeft,
  };
}

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

interface FileRead {
  readonly size: number;
  readonly mtimeMs: number;
  readonly marks: CodexTurnMarks;
}

interface ConversationRecord {
  /** When the files were last looked for. */
  scannedAt: number;
  /** The file chosen then, or null. */
  path: string | null;
  /** The last file ever chosen. Only a newer one takes its place, also when it is gone. */
  reached: Candidate | null;
  /** What was read of each file, by path. */
  files: Map<string, FileRead>;
  /** A search in progress, shared by everybody who asks meanwhile. */
  scanning: Promise<void> | null;
}

declare global {
  // eslint-disable-next-line no-var
  var __codexTurnRecords: Map<string, ConversationRecord> | undefined;
}

const conversations = getOrInitGlobal('__codexTurnRecords', () => new Map<string, ConversationRecord>());

/** Forget every file and every answer. Test seam. */
export function resetCodexTurnRecords(): void {
  conversations.clear();
}

/** The marks of a file, read again only when its size or modification time changed. Null: unreadable. */
async function readFileMarks(path: string, files: Map<string, FileRead>): Promise<CodexTurnMarks | null> {
  let file: Awaited<ReturnType<typeof open>> | null = null;
  try {
    // A link is not followed, also when it took the place of a file read before. This is
    // about the file itself, the last part of the path: a directory above it may be a link.
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await file.stat();
    if (!stats.isFile()) throw new Error('not a file');
    const { size, mtimeMs } = stats;
    const known = files.get(path);
    if (known && known.size === size && known.mtimeMs === mtimeMs) return known.marks;

    // One byte more than the bound, so that a cut right at a line's start keeps that line.
    const offset = Math.max(0, size - CODEX_TURN_TAIL_BYTES - 1);
    const chunks: Buffer[] = [];
    if (size > 0) {
      const stream = file.createReadStream({ start: offset, end: size - 1, autoClose: false });
      for await (const chunk of stream) chunks.push(chunk as Buffer);
    }
    let text = Buffer.concat(chunks).toString('utf8');
    if (offset > 0) {
      const firstBreak = text.indexOf('\n');
      text = firstBreak === -1 ? '' : text.slice(firstBreak + 1);
    }
    const marks = parseCodexTurnMarks(text, offset === 0);
    files.set(path, { size, mtimeMs, marks });
    return marks;
  } catch {
    files.delete(path);
    return null;
  } finally {
    await file?.close().catch(() => undefined);
  }
}

interface Candidate {
  readonly path: string;
  /** The time in the name, `yyyy-mm-ddThh-mm-ss`: sorts as it reads. */
  readonly time: string;
  /** Not a plain `.jsonl` file (compressed, a link, a directory), or its name's time does not exist or is too far ahead. */
  readonly unreadable: boolean;
}

/** A rewind writes `rollout-<time>-<id>_<another id>`. */
const ROLLOUT_NAME = /^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([0-9A-Za-z-]+)(?:_[0-9A-Za-z-]+)?\.jsonl(\.zst)?$/;

/** A name's time is local and now is UTC, so the real span is 24 h minus the time-zone offset (at most 14 h). */
const MAX_NAME_AHEAD_MS = 24 * 60 * 60 * 1000;

/** UTC ms of a time in a file's name, or null when no such date and time exists. */
function nameTimeMs(time: string): number | null {
  const [year, month, day, hour, minute, second] = time.split(/[-T]/).map(Number);
  const at = Date.UTC(year, month - 1, day, hour, minute, second);
  if (!Number.isFinite(at)) return null;
  const rebuilt = new Date(at).toISOString().slice(0, 19).replace(/:/g, '-');
  return rebuilt === time ? at : null;
}

/** A name's time that does not exist or is later than now + 24 h is unreadable. */
function nameTimeUnreadable(time: string, now: number): boolean {
  const at = nameTimeMs(time);
  return at === null || at > now + MAX_NAME_AHEAD_MS;
}

/**
 * Every file of this conversation under `sessions/`. Reads directories only. Throws when
 * one cannot be listed: a newer file may be in it. One that is gone is empty.
 */
async function listCandidates(root: string, conversationId: string, now: number): Promise<Candidate[]> {
  const found: Candidate[] = [];
  let listed = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (listed >= MAX_DIRECTORIES) return;
    listed += 1;
    const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const directories: string[] = [];
    for (const entry of entries) {
      const match = ROLLOUT_NAME.exec(entry.name);
      if (match) {
        if (match[2] !== conversationId) continue;
        found.push({
          path: join(dir, entry.name),
          time: match[1],
          unreadable:
            match[3] !== undefined ||
            !entry.isFile() ||
            nameTimeUnreadable(match[1], now),
        });
      } else if (entry.isDirectory() && depth < MAX_DEPTH) {
        directories.push(entry.name);
      }
    }
    for (const name of directories.sort().reverse()) await walk(join(dir, name), depth + 1);
  };
  await walk(root, 0);
  return found;
}

/**
 * The file the conversation is in: of those with a mark, the one with the newest
 * time in its name. Names go to the second; a tie, or a newest file that cannot be
 * read or whose marks name no turn, is no file — the caller falls back to today's
 * reading rather than to an older file. (Which of a tie to take is decided in PR-2b.)
 * For the same reason nothing older than `reached`, nor another file of its second, is
 * ever chosen.
 */
async function chooseFile(
  candidates: readonly Candidate[],
  files: Map<string, FileRead>,
  reached: Candidate | null
): Promise<Candidate | null> {
  const times = [...new Set(candidates.map((candidate) => candidate.time))].sort().reverse();
  let budget = MAX_FILES_READ;
  for (const time of times) {
    if (reached !== null && time < reached.time) return null;
    const usable: Candidate[] = [];
    for (const candidate of candidates.filter((entry) => entry.time === time)) {
      if (candidate.unreadable) {
        usable.push(candidate);
        continue;
      }
      if (budget === 0) return null;
      budget -= 1;
      const read = await readFileMarks(candidate.path, files);
      if (read !== null && (read.turns.size > 0 || read.contentOnlyTail)) usable.push(candidate);
      // Passed over only when all of it was read, every mark too: what was not may be an open turn.
      else if (read === null || !read.whole || read.unreadable) usable.push({ ...candidate, unreadable: true });
    }
    if (usable.length === 0) continue;
    const [chosen, ...others] = usable;
    if (others.length > 0 || chosen.unreadable) return null;
    return reached !== null && time === reached.time && chosen.path !== reached.path ? null : chosen;
  }
  return null;
}

function recordOf(key: string): ConversationRecord {
  const record = conversations.get(key) ?? { scannedAt: -Infinity, path: null, reached: null, files: new Map(), scanning: null };
  conversations.delete(key);
  conversations.set(key, record);
  if (conversations.size > MAX_CONVERSATIONS) {
    const oldest = conversations.keys().next().value;
    if (oldest !== undefined) conversations.delete(oldest);
  }
  return record;
}

async function scan(
  record: ConversationRecord,
  root: string,
  conversationId: string,
  now: number
): Promise<void> {
  // Until the listing is through, no file is the one.
  record.path = null;
  const candidates = await listCandidates(root, conversationId, now).catch(() => null);
  if (candidates === null) return;
  const listed = new Set(candidates.map((candidate) => candidate.path));
  for (const path of record.files.keys()) if (!listed.has(path)) record.files.delete(path);
  const chosen = await chooseFile(candidates, record.files, record.reached);
  record.path = chosen?.path ?? null;
  record.reached = chosen ?? record.reached;
}

/**
 * Read the seat's conversation and answer.
 *
 * The file is looked for when none is known, and again on every read while U or P
 * is not in the record — a rewind goes on in a new file — at most once in
 * {@link CODEX_TURN_RESCAN_MS}.
 *
 * Never throws.
 *
 * @param query - The seat's conversation, U and P (`resolveCodexTurnBinding`)
 * @param options - Test seams; `codexHome` defaults to `$CODEX_HOME`, else `~/.codex`; `now` is taken after U and P are copied (earlier, a later U or P would look like a future time)
 */
export async function readCodexTurn(
  query: CodexTurnQuery,
  options: { readonly codexHome?: string; readonly now?: number } = {}
): Promise<CodexTurnReading> {
  const { conversationId } = query;
  if (!conversationId || (query.prompt !== null && query.prompt.turnId === null)) return NO_RECORD;
  const now = options.now ?? Date.now();
  try {
    const root = join(options.codexHome ?? getCodexHome(), ...CODEX_SESSIONS_DIR_SEGMENTS);
    const record = recordOf(`${root}\0${conversationId}`);
    const judgeFile = async (): Promise<Judgement> =>
      judge(record.path === null ? null : await readFileMarks(record.path, record.files), query, now);

    if (record.scanning === null) {
      const { reading, lookAgain } = await judgeFile();
      if (!lookAgain) return reading;
      if (record.scanning === null) {
        // A clock that went back never postpones the search.
        const due = now - record.scannedAt >= CODEX_TURN_RESCAN_MS || now < record.scannedAt;
        if (!due) return reading;
        record.scannedAt = now;
        record.scanning = scan(record, root, conversationId, now).finally(() => {
          record.scanning = null;
        });
      }
    }
    await record.scanning;
    return (await judgeFile()).reading;
  } catch {
    return NO_RECORD;
  }
}
