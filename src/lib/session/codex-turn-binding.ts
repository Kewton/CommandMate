/**
 * Which conversation a codex seat is in, and the requests its record may not show
 * yet (Issue #4839, sections 2-2 and 2-4). **Written to, and read by nobody yet**
 * (PR-2b hands it to `lib/hooks/sources/codex/turn-record`).
 *
 * In memory, per (worktree, instance):
 *
 *  - the conversation id, from hooks that named both the worktree and the instance;
 *  - U, the last `UserPromptSubmit` that is not a subagent's, and the last `Stop`;
 *  - P, when the last send of CommandMate started typing (never read off the
 *    message table, whose rows are partly copied from the record).
 *
 * After a server restart the memory is empty, and the conversation id and the
 * launch time come from the boundary ledger (#4274), which is only read here. U and
 * P are gone then, as every other hook state is.
 *
 * `prompt-submit-receipt` (#4035) is not reused: it knows only sessions this server
 * started, is moved by hooks that name no instance, and keeps no turn id.
 *
 * Nothing here throws, so no send, launch or hook answer depends on it — except
 * `moveCodexTurnSeats`, whose caller records the error. Only kinds, times and ids
 * are kept: no prompt text.
 *
 * @module lib/session/codex-turn-binding
 */

import { buildCompositeKey } from '@/lib/auto-yes-state';
import { readBoundaryConversation } from '@/lib/db/session-brief-db';
import { getOrInitGlobal } from '@/lib/global-state';
import { CODEX_CLI_TOOL_ID } from '@/lib/hooks/sources/codex/tool-id';
import { createLogger } from '@/lib/logger';
import { resolveBoundaryDatabase } from '@/lib/session/session-boundary';

const logger = createLogger('lib/session/codex-turn-binding');

/** Seats remembered at once; the least recently written is forgotten first and falls back to the ledger. */
export const MAX_CODEX_TURN_SEATS = 1024;

export interface CodexTurnSeat {
  readonly worktreeId: string;
  readonly cliToolId: string;
  /** Undefined for the primary instance. */
  readonly instanceId?: string;
}

/** A turn a hook named, and when the hook arrived (epoch ms). */
export interface CodexHookTurn {
  /** Null when the hook named no turn. */
  readonly turnId: string | null;
  readonly at: number;
}

interface SeatState {
  conversationId: string | null;
  prompt: CodexHookTurn | null;
  stop: CodexHookTurn | null;
  inputAt: number | null;
}

interface SeatMemory extends SeatState {
  /**
   * The conversations of the processes before this one, and when a prompt naming each was
   * last left out. A hook naming one is a late one, until it starts again (a resume).
   */
  retired: Map<string, number | null>;
  /** The conversations of this process. */
  seen: Set<string>;
  /** The turns whose prompt arrived: the same turn again is a copy. */
  turns: Set<string>;
  /** `retired` holds what the ledger knows, too. */
  ledgerRead: boolean;
}

/** Conversations and turns remembered per seat; the ledger retains 20 rows of a seat. */
const MAX_CONVERSATIONS = 20;
const MAX_TURNS = 64;

/** What is known of a seat. Fits `readCodexTurn`'s query. */
export interface CodexTurnBinding extends Readonly<SeatState> {
  /** When CommandMate launched this codex, epoch ms; null when that is not known. */
  readonly launchedAt: number | null;
}

declare global {
  // eslint-disable-next-line no-var
  var __codexTurnSeats: Map<string, SeatMemory> | undefined;
}

const seats = getOrInitGlobal('__codexTurnSeats', () => new Map<string, SeatMemory>());

/** Forget every seat. Test seam. */
export function resetCodexTurnBindings(): void {
  seats.clear();
}

/** How many seats are remembered. Test seam. */
export function countCodexTurnSeats(): number {
  return seats.size;
}

function keyOf(seat: CodexTurnSeat): string {
  return buildCompositeKey(seat.worktreeId, CODEX_CLI_TOOL_ID, seat.instanceId);
}

const emptySeat = (): SeatMemory => ({
  conversationId: null,
  prompt: null,
  stop: null,
  inputAt: null,
  retired: new Map(),
  seen: new Set(),
  turns: new Set(),
  ledgerRead: false,
});

/** Drop the oldest entries over `max`. */
function trim(entries: Map<string, unknown> | Set<string>, max: number): void {
  for (const key of entries.keys()) {
    if (entries.size <= max) return;
    entries.delete(key);
  }
}

function remember(seat: CodexTurnSeat, memory: SeatMemory): void {
  const key = keyOf(seat);
  seats.delete(key);
  seats.set(key, memory);
  if (seats.size > MAX_CODEX_TURN_SEATS) {
    const oldest = seats.keys().next().value;
    if (oldest !== undefined) seats.delete(oldest);
  }
}

function memoryOf(seat: CodexTurnSeat): SeatMemory {
  const memory = seats.get(keyOf(seat)) ?? emptySeat();
  remember(seat, memory);
  return memory;
}

/** Run `fn` for a codex seat; anything it throws costs a log line and answers null. */
function forCodex<T>(seat: CodexTurnSeat, what: string, fn: () => T): T | null {
  if (seat.cliToolId !== CODEX_CLI_TOOL_ID) return null;
  try {
    return fn();
  } catch (error) {
    logger.warn('codex-turn-binding-failed', {
      what,
      worktreeId: seat.worktreeId,
      instanceId: seat.instanceId ?? seat.cliToolId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function readLedger(seat: CodexTurnSeat): ReturnType<typeof readBoundaryConversation> | null {
  return forCodex(seat, 'ledger', () => {
    const db = resolveBoundaryDatabase();
    return db && readBoundaryConversation(db, seat.worktreeId, seat.instanceId ?? CODEX_CLI_TOOL_ID, CODEX_CLI_TOOL_ID);
  });
}

/**
 * A new codex process in this seat (`beginAgentSession`, before the ledger opens its
 * row): the id, U and P were the old one's, and every conversation known is retired.
 */
export function beginCodexTurnSeat(seat: CodexTurnSeat): void {
  forCodex(seat, 'launch', () => {
    const before = seats.get(keyOf(seat));
    const ledger = readLedger(seat);
    const memory = { ...emptySeat(), turns: before?.turns ?? new Set<string>(), ledgerRead: ledger !== null };
    // Oldest first: the oldest are forgotten first.
    const known = [
      ...[...(ledger?.current ?? []), ...(ledger?.retired ?? [])].reverse(),
      ...(before?.retired.keys() ?? []),
      ...(before?.seen ?? []),
    ];
    for (const conversationId of known) {
      memory.retired.delete(conversationId);
      memory.retired.set(conversationId, null);
    }
    trim(memory.retired, MAX_CONVERSATIONS);
    if (memory.retired.size === 0) seats.delete(keyOf(seat));
    else remember(seat, memory);
  });
}

/** One seat whose worktree ID a successful session rename moved (Issue #4839). */
export interface CodexTurnSeatMove {
  readonly cliToolId: string;
  readonly instanceId?: string;
  readonly oldWorktreeId: string;
  readonly newWorktreeId: string;
  /** False when a new codex began in the old seat during the rename (K1c). */
  readonly moveMemory: boolean;
}

/**
 * Carry the memory of codex seats whose sessions moved (Issue #4839). All old memories
 * are read before any key changes, so swaps and chains do not mix; a seat that is not
 * moved keeps its old key, and every destination's old memory is dropped
 * unconditionally. Throws so the caller can record it.
 */
export function moveCodexTurnSeats(moves: ReadonlyArray<CodexTurnSeatMove>): void {
  const codexMoves = moves
    .filter((move) => move.cliToolId === CODEX_CLI_TOOL_ID)
    .map((move) => {
      const oldSeat: CodexTurnSeat = {
        worktreeId: move.oldWorktreeId,
        cliToolId: move.cliToolId,
        instanceId: move.instanceId,
      };
      const newSeat: CodexTurnSeat = {
        worktreeId: move.newWorktreeId,
        cliToolId: move.cliToolId,
        instanceId: move.instanceId,
      };
      return {
        oldKey: keyOf(oldSeat),
        newKey: keyOf(newSeat),
        newSeat,
        moveMemory: move.moveMemory,
      };
    });
  const held = codexMoves.map((move) => ({ ...move, memory: seats.get(move.oldKey) }));
  for (const move of held) {
    if (move.moveMemory) seats.delete(move.oldKey);
  }
  for (const move of held) seats.delete(move.newKey);
  for (const move of held) {
    const memory = move.memory;
    if (move.moveMemory && memory !== undefined) remember(move.newSeat, memory);
  }
}

/** The body of a send started going into the composer (P). */
export function noteCodexInputStart(seat: CodexTurnSeat, at: Date): void {
  forCodex(seat, 'input', () => {
    memoryOf(seat).inputAt = at.getTime();
  });
}

export interface CodexHookObservation extends CodexTurnSeat {
  /** The hook named both the worktree and the instance (not resolved from `cwd`). */
  readonly identified: boolean;
  readonly event: string;
  /** What the event is about: a `session_start`'s source. */
  readonly detail: string | null;
  readonly sessionId: string | null;
  readonly turnId: string | null;
  /** The hook is a subagent's (`agent_id`). */
  readonly fromSubagent: boolean;
  /** The receiver's duplicate window dropped it. */
  readonly duplicate: boolean;
  readonly at: number;
}

/**
 * A hook the receiver got. A subagent shares its parent's `session_id` and names its
 * own turn, so a hook marked as a subagent's is not kept. Only prompts carry the mark:
 * the relay does not send it for a `Stop`, whose payload has none (codex 0.179.0).
 */
export function noteCodexTurnHook(hook: CodexHookObservation): void {
  if (!hook.identified || hook.instanceId === undefined || hook.fromSubagent) return;
  forCodex(hook, 'hook', () => {
    const isPrompt = hook.event === 'user_prompt_submit';
    // A compaction reports a start too, in the middle of a conversation: it begins none.
    const isStart = hook.event === 'session_start' && hook.detail !== 'compact';
    // A payload with no `session_id`: the relay sends the turn's id in its place.
    const conversationId = hook.sessionId !== null && hook.sessionId !== hook.turnId ? hook.sessionId : null;
    const memory = memoryOf(hook);
    // The first hook after a restart: what the ledger says of the processes before.
    if (!memory.ledgerRead) {
      const ledger = readLedger(hook);
      memory.ledgerRead = ledger !== null;
      for (const id of ledger?.retired.reverse() ?? []) {
        if (!memory.retired.has(id) && !memory.seen.has(id)) memory.retired.set(id, null);
      }
    }
    if (isStart && conversationId !== null && isLateStart(hook, memory, conversationId)) return;
    if (conversationId !== null && memory.retired.has(conversationId)) {
      if (!isStart) {
        if (isPrompt && (hook.turnId === null || !memory.turns.has(hook.turnId))) {
          memory.retired.set(conversationId, hook.at);
        }
        return;
      }
      // Resumed. A prompt left out before this may have been the new process's: a prompt
      // with no turn id, so the record is not used until the next one says its turn.
      const promptAt = memory.retired.get(conversationId) ?? null;
      memory.retired.delete(conversationId);
      enter(memory, conversationId);
      memory.prompt = promptAt === null ? null : { turnId: null, at: promptAt };
      return;
    }
    if (isPrompt) {
      // The same turn again: a copy, or one that comes late. It moves neither the turn nor its time.
      if (hook.turnId !== null && memory.turns.has(hook.turnId)) return;
      // A copy from an older relay names no turn; the prompt it copies does.
      if (hook.duplicate && hook.turnId === null && memory.prompt !== null && memory.conversationId === conversationId) {
        return;
      }
    }
    // Only what begins something names the conversation: a late `Stop` of the one before
    // must neither take the seat back nor win over the ledger.
    if (conversationId !== null && (isPrompt || isStart) && memory.conversationId !== conversationId) {
      enter(memory, conversationId);
    }
    if (isPrompt) {
      memory.prompt = { turnId: hook.turnId, at: hook.at };
      if (hook.turnId !== null) memory.turns.add(hook.turnId);
      trim(memory.turns, MAX_TURNS);
    } else if (hook.event === 'stop') memory.stop = { turnId: hook.turnId, at: hook.at };
  });
}

/** The seat is in this conversation now, with no prompt of it yet. */
function enter(memory: SeatMemory, conversationId: string): void {
  memory.conversationId = conversationId;
  memory.prompt = null;
  memory.seen.delete(conversationId);
  memory.seen.add(conversationId);
  trim(memory.seen, MAX_CONVERSATIONS);
}

/**
 * Whether a start is a late delivery. Only a resume goes back to a conversation: any
 * other start of one already known is late. And the ledger, which saw this hook first and
 * knows the starts of before a restart, must have taken it: the two never disagree.
 */
function isLateStart(hook: CodexHookObservation, memory: SeatMemory, conversationId: string): boolean {
  if (memory.conversationId === conversationId) return false;
  if (hook.detail !== 'resume' && (memory.retired.has(conversationId) || memory.seen.has(conversationId))) return true;
  const ledger = readLedger(hook);
  return ledger !== null && ledger.conversationId !== conversationId;
}

/**
 * What is known of a seat now: the memory first, the ledger for the conversation id
 * it does not hold and for the launch time. Never throws, never writes.
 */
export function resolveCodexTurnBinding(seat: Omit<CodexTurnSeat, 'cliToolId'>): CodexTurnBinding {
  const codexSeat = { ...seat, cliToolId: CODEX_CLI_TOOL_ID };
  const memory = forCodex(codexSeat, 'resolve', () => seats.get(keyOf(codexSeat)));
  const ledger = readLedger(codexSeat);
  // The ledger still names a retired conversation when it could not record the launch.
  const fromLedger = ledger?.conversationId ?? null;
  const usable = fromLedger !== null && !memory?.retired.has(fromLedger) ? fromLedger : null;
  return {
    conversationId: memory?.conversationId ?? usable,
    launchedAt: ledger?.launchedAt ?? null,
    prompt: memory?.prompt ?? null,
    stop: memory?.stop ?? null,
    inputAt: memory?.inputAt ?? null,
  };
}
