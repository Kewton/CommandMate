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
 * Nothing here throws, so no send, launch or hook answer depends on it. Only kinds,
 * times and ids are kept: no prompt text.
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
   * The conversation the seat was in when this codex was launched. A hook naming it is
   * a late one of the process before, until the conversation starts again (a resume).
   * `promptAt`: when a prompt naming it was last left out.
   */
  retired: { readonly conversationId: string; promptAt: number | null } | null;
}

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

const emptySeat = (): SeatMemory => ({ conversationId: null, prompt: null, stop: null, inputAt: null, retired: null });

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
 * row): the id, U and P were the old one's, and its conversation is retired. A second
 * launch with no conversation in between keeps the one retired by the first.
 */
export function beginCodexTurnSeat(seat: CodexTurnSeat): void {
  forCodex(seat, 'launch', () => {
    const before = seats.get(keyOf(seat));
    const conversationId =
      before?.conversationId ?? readLedger(seat)?.conversationId ?? before?.retired?.conversationId ?? null;
    if (conversationId === null) seats.delete(keyOf(seat));
    else remember(seat, { ...emptySeat(), retired: { conversationId, promptAt: null } });
  });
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
    const { retired } = memory;
    if (retired !== null && retired.conversationId === conversationId) {
      if (!isStart) {
        if (isPrompt) retired.promptAt = hook.at;
        return;
      }
      // Resumed. A prompt left out before this may have been the new process's: a prompt
      // with no turn id, so the record is not used until the next one says its turn.
      memory.retired = null;
      memory.conversationId = conversationId;
      memory.prompt = retired.promptAt === null ? null : { turnId: null, at: retired.promptAt };
      return;
    }
    // A copy from an older relay names no turn; the prompt it copies does.
    if (hook.duplicate && isPrompt && hook.turnId === null && memory.prompt !== null && memory.conversationId === conversationId) {
      return;
    }
    // Only what begins something names the conversation: a late `Stop` of the one before
    // must neither take the seat back nor win over the ledger.
    if (conversationId !== null && (isPrompt || isStart) && memory.conversationId !== conversationId) {
      memory.prompt = null;
      memory.conversationId = conversationId;
    }
    if (isPrompt) memory.prompt = { turnId: hook.turnId, at: hook.at };
    else if (hook.event === 'stop') memory.stop = { turnId: hook.turnId, at: hook.at };
  });
}

/**
 * What is known of a seat now: the memory first, the ledger for the conversation id
 * it does not hold and for the launch time. Never throws, never writes.
 */
export function resolveCodexTurnBinding(seat: Omit<CodexTurnSeat, 'cliToolId'>): CodexTurnBinding {
  const codexSeat = { ...seat, cliToolId: CODEX_CLI_TOOL_ID };
  const memory = forCodex(codexSeat, 'resolve', () => seats.get(keyOf(codexSeat)));
  const ledger = readLedger(codexSeat);
  // The ledger still names the retired conversation when it could not record the launch.
  const fromLedger = ledger?.conversationId === memory?.retired?.conversationId ? null : ledger?.conversationId;
  return {
    conversationId: memory?.conversationId ?? fromLedger ?? null,
    launchedAt: ledger?.launchedAt ?? null,
    prompt: memory?.prompt ?? null,
    stop: memory?.stop ?? null,
    inputAt: memory?.inputAt ?? null,
  };
}
