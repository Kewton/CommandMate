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
  /** The last turn ended, and a request sent less than 60 s ago is not in the record yet. */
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
   * The last turn of the record, and the earliest it can have begun: the `started_at` of
   * its first start, in epoch ms. Null when unseen or not said, and for `no_record`.
   */
  readonly turnId: string | null;
  readonly startedAt: number | null;
}

const NO_RECORD: CodexTurnReading = { answer: 'no_record', turnId: null, startedAt: null };

interface TurnMark {
  readonly kind: 'start' | 'end';
  readonly turnId: string | null;
  /** `root_turn_id`, on a start. */
  readonly rootTurnId: string | null;
  /** On a start: the earliest the turn can have begun; null when the record gives no evidence of it. */
  readonly at: number | null;
}

/** What one read of a file found. */
export interface CodexTurnMarks {
  readonly marks: readonly TurnMark[];
  /** The whole file was read, not only its end. */
  readonly whole: boolean;
  /** Only the end of the file was read, and it holds a turn's content but no mark. */
  readonly contentOnlyTail: boolean;
}

const MARK_KINDS: ReadonlyMap<string, TurnMark['kind']> = new Map([
  ['task_started', 'start'],
  ['task_complete', 'end'],
  ['turn_aborted', 'end'],
]);

function parseLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

function readMark(line: string): TurnMark | null {
  // Most lines are content, and content is long: only a line with a mark's word is parsed.
  if (!/task_started|task_complete|turn_aborted/.test(line)) return null;
  const record = parseLine(line);
  if (record?.type !== 'event_msg' || !isPlainObject(record.payload)) return null;
  const kind = MARK_KINDS.get(readStringField(record.payload, 'type') ?? '');
  if (kind === undefined) return null;
  const written = Date.parse(readStringField(record, 'timestamp') ?? '');
  // A record without evidence moves nothing on. A copied start is stamped when it was
  // copied, so when it was written is no evidence of when it began; only `started_at` is,
  // and not one later than the line that says it. It is cut to the second: the earliest
  // the turn can have begun, so "began after the send" is then certain, and a turn that
  // began in the second of the send leaves the send to wait its 60 s.
  const startedAt = record.payload.started_at;
  const at = typeof startedAt === 'number' && startedAt * 1000 <= written ? startedAt * 1000 : null;
  return {
    kind,
    turnId: readStringField(record.payload, 'turn_id'),
    rootTurnId: kind === 'start' ? readStringField(record.payload, 'root_turn_id') : null,
    at: kind === 'start' ? at : null,
  };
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

function isTurnContent(line: string): boolean {
  if (!line.includes('"response_item"')) return false;
  const record = parseLine(line);
  return (
    record?.type === 'response_item' &&
    isPlainObject(record.payload) &&
    TURN_CONTENT_KINDS.has(readStringField(record.payload, 'type') ?? '')
  );
}

/**
 * The marks of a record's text.
 *
 * A last line without its newline is still being written and is not read, so an
 * append in progress never changes the answer.
 *
 * @param whole - The text is the whole file, not only its end
 */
export function parseCodexTurnMarks(text: string, whole: boolean): CodexTurnMarks {
  const lines = text.split('\n');
  lines.pop();
  const marks: TurnMark[] = [];
  for (const line of lines) {
    const mark = readMark(line);
    if (mark) marks.push(mark);
  }
  return { marks, whole, contentOnlyTail: !whole && marks.length === 0 && lines.some(isTurnContent) };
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

  /** When each turn first started: a start written again (a copied history) is not a new turn. */
  const startedAt = new Map<string, number | null>();
  const lastEnd = new Map<string, number>();
  let last = -1;
  marks.marks.forEach((mark, index) => {
    if (mark.kind === 'start') {
      last = index;
      if (mark.turnId !== null && !startedAt.has(mark.turnId)) startedAt.set(mark.turnId, mark.at);
    } else if (mark.turnId !== null) {
      lastEnd.set(mark.turnId, index);
    }
  });
  const start = marks.marks[last];
  // No start, or one that names no turn: its end could never be told from another's.
  if (start === undefined || start.turnId === null) return { reading: NO_RECORD, lookAgain: true };

  /**
   * The turn that starts at `index` ended: by its own id, or its root's when the root
   * never started here (`/review`). Only the whole file shows that it never did: from the
   * end of a file, such a turn stays open.
   */
  const ended = (index: number): boolean => {
    const { turnId, rootTurnId } = marks.marks[index];
    const ids = [turnId, marks.whole && rootTurnId !== null && !startedAt.has(rootTurnId) ? rootTurnId : null];
    return ids.some((id) => id !== null && (lastEnd.get(id) ?? -1) > index);
  };
  /** Some turn known to have begun after `at` has ended. */
  const laterTurnEnded = (at: number): boolean =>
    marks.marks.some(
      ({ kind, turnId }, index) =>
        kind === 'start' && turnId !== null && (startedAt.get(turnId) ?? -Infinity) > at && ended(index)
    );
  const promptTurnEnded = (promptTurnId: string): boolean =>
    lastEnd.has(promptTurnId) ||
    marks.marks.some(({ kind, turnId }, index) => kind === 'start' && turnId === promptTurnId && ended(index));

  const promptLeft =
    prompt !== null && prompt.turnId !== null && !promptTurnEnded(prompt.turnId) && !laterTurnEnded(prompt.at);
  // Only a turn that began after the send settles it. U does not: it may be another turn's.
  const inputLeft = inputAt !== null && !laterTurnEnded(inputAt);
  const newest = Math.max(promptLeft ? prompt.at : -Infinity, inputLeft ? inputAt : -Infinity);

  const answer: CodexTurnAnswer = !ended(last)
    ? 'open'
    : now - newest < CODEX_TURN_PENDING_MS
      ? 'waiting'
      : 'no_record';
  return {
    reading:
      answer === 'no_record'
        ? NO_RECORD
        : { answer, turnId: start.turnId, startedAt: startedAt.get(start.turnId) ?? null },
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
  /** Not a plain `.jsonl` file: compressed, a link, a directory. */
  readonly unreadable: boolean;
}

/** A rewind writes `rollout-<time>-<id>_<another id>`. */
const ROLLOUT_NAME = /^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([0-9A-Za-z-]+)(?:_[0-9A-Za-z-]+)?\.jsonl(\.zst)?$/;

/** Every file of this conversation under `sessions/`. Reads directories only. */
async function listCandidates(root: string, conversationId: string): Promise<Candidate[]> {
  const found: Candidate[] = [];
  let listed = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (listed >= MAX_DIRECTORIES) return;
    listed += 1;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const directories: string[] = [];
    for (const entry of entries) {
      const match = ROLLOUT_NAME.exec(entry.name);
      if (match) {
        if (match[2] !== conversationId) continue;
        found.push({
          path: join(dir, entry.name),
          time: match[1],
          unreadable: match[3] !== undefined || !entry.isFile(),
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
 * read, is no file — the caller falls back to today's reading rather than to an older
 * file. (Which of a tie to take is decided in PR-2b.) For the same reason nothing older
 * than `reached`, nor another file of its second, is ever chosen.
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
      if (read !== null && (read.marks.length > 0 || read.contentOnlyTail)) usable.push(candidate);
      // Passed over only when all of it was read: an end that says nothing may hide an open turn.
      else if (read === null || !read.whole) usable.push({ ...candidate, unreadable: true });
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

async function scan(record: ConversationRecord, root: string, conversationId: string): Promise<void> {
  const candidates = await listCandidates(root, conversationId);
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
 * @param options - Test seams; `codexHome` defaults to `$CODEX_HOME`, else `~/.codex`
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
        record.scanning = scan(record, root, conversationId).finally(() => {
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
