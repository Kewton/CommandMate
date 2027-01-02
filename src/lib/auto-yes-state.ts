/**
 * Auto-Yes State Management - In-memory state for auto-yes mode per worktree/agent.
 *
 * Extracted from auto-yes-manager.ts (Issue #479) to separate state management
 * from polling logic.
 *
 * Issue #525: Composite key migration (worktreeId:cliToolId) for per-agent auto-yes.
 *
 * Dependencies: path-validator.ts, auto-yes-config, cli-tools/types (one-way dependency).
 * auto-yes-poller.ts -> auto-yes-state.ts -> path-validator.ts
 */

import { DEFAULT_AUTO_YES_DURATION, executeRegexWithTimeout, isAllowedDuration, isReleasedByRestart, validateStopPattern, type AutoYesDuration, type AutoYesStopReason } from '@/config/auto-yes-config';
import { isValidWorktreeId } from './security/path-validator';
import { isCliToolType, type CLIToolType } from './cli-tools/types';
import { createLogger } from '@/lib/logger';
import { autoYesNotAnsweringReason } from '@/lib/polling/auto-yes-dialog-gate';
import type { AutoYesInstanceSummary } from '@/types/auto-yes';
import { DEFAULT_AUTO_YES_ANSWER_MODE, type AutoYesAnswerMode } from '@/types/auto-yes-answer-mode';
import { getOrInitGlobal } from './global-state';

const logger = createLogger('auto-yes-state');

// =============================================================================
// Composite Key Helpers (Issue #525: per-agent auto-yes)
// =============================================================================

/** [SF-002] Separator for composite key: "worktreeId:cliToolId" */
export const COMPOSITE_KEY_SEPARATOR = ':' as const;

/**
 * Build a composite key from worktreeId, cliToolId and (optionally) instanceId.
 *
 * Issue #896: per-instance auto-yes. A single worktree can run multiple instances
 * of the same CLI tool (e.g. "claude" + "claude-2"). Each instance must have its
 * own independent auto-yes state + poller.
 *
 * Key shape is backward-compatible:
 * - Primary instance (instanceId omitted or === cliToolId): 2-part "worktreeId:cliToolId"
 *   (unchanged from Issue #525, so existing state/tests are unaffected).
 * - Alias instance (instanceId !== cliToolId): 3-part "worktreeId:cliToolId:instanceId".
 *
 * @precondition worktreeId / instanceId must not contain COMPOSITE_KEY_SEPARATOR (':').
 *   Guaranteed by isValidWorktreeId() / isValidInstanceId() which restrict to
 *   alphanumeric + hyphens + underscores. If those allowed characters change,
 *   this function must be reviewed.
 *
 * [SEC4-SF-004] Defensive assertion: throws if worktreeId/instanceId contains separator.
 *
 * @param worktreeId - Worktree identifier
 * @param cliToolId - CLI tool type
 * @param instanceId - Optional instance identifier (defaults to the primary, i.e. cliToolId)
 * @returns Composite key string
 */
export function buildCompositeKey(worktreeId: string, cliToolId: CLIToolType, instanceId?: string): string {
  if (worktreeId.includes(COMPOSITE_KEY_SEPARATOR)) {
    throw new Error(`worktreeId must not contain '${COMPOSITE_KEY_SEPARATOR}': ${worktreeId}`);
  }
  // Primary instance keeps the 2-part key for backward compatibility.
  if (!instanceId || instanceId === cliToolId) {
    return `${worktreeId}${COMPOSITE_KEY_SEPARATOR}${cliToolId}`;
  }
  if (instanceId.includes(COMPOSITE_KEY_SEPARATOR)) {
    throw new Error(`instanceId must not contain '${COMPOSITE_KEY_SEPARATOR}': ${instanceId}`);
  }
  return `${worktreeId}${COMPOSITE_KEY_SEPARATOR}${cliToolId}${COMPOSITE_KEY_SEPARATOR}${instanceId}`;
}

/**
 * Extract worktreeId from a composite key.
 * worktreeId never contains a colon, so it is always the first segment.
 *
 * @param compositeKey - Composite key string
 * @returns worktreeId portion, or the full string if no separator found
 */
export function extractWorktreeId(compositeKey: string): string {
  const firstIndex = compositeKey.indexOf(COMPOSITE_KEY_SEPARATOR);
  return firstIndex === -1 ? compositeKey : compositeKey.substring(0, firstIndex);
}

/**
 * Extract cliToolId from a composite key.
 * cliToolId is always the second segment (it never contains a colon).
 * Validates the extracted value against known CLI tool IDs.
 *
 * @param compositeKey - Composite key string
 * @returns CLIToolType if valid, null otherwise
 */
export function extractCliToolId(compositeKey: string): CLIToolType | null {
  const cliToolId = compositeKey.split(COMPOSITE_KEY_SEPARATOR)[1];
  if (cliToolId === undefined) return null;
  return isCliToolType(cliToolId) ? cliToolId : null;
}

/**
 * Extract instanceId from a composite key (Issue #896).
 * - 3-part key "wt:cli:instance" -> "instance" (alias instance)
 * - 2-part key "wt:cli"          -> "cli"      (primary instance id === cliToolId)
 *
 * @param compositeKey - Composite key string
 * @returns instanceId portion, or null if the key has no cliToolId segment
 */
export function extractInstanceId(compositeKey: string): string | null {
  const parts = compositeKey.split(COMPOSITE_KEY_SEPARATOR);
  // parts[2] = alias instanceId; fall back to parts[1] (cliToolId) for primary keys.
  return parts[2] ?? parts[1] ?? null;
}

// Re-export from shared config for backward compatibility (Issue #314)
export type { AutoYesStopReason } from '@/config/auto-yes-config';

/** Auto yes state for a worktree */
export interface AutoYesState {
  /** Whether auto-yes is enabled */
  enabled: boolean;
  /** Timestamp when auto-yes was enabled (Date.now()) */
  enabledAt: number;
  /** Timestamp when auto-yes expires (enabledAt + selected duration) */
  expiresAt: number;
  /** Optional regex pattern for stop condition (Issue #314) */
  stopPattern?: string;
  /** Reason why auto-yes was stopped (Issue #314) */
  stopReason?: AutoYesStopReason;
  /**
   * Short excerpt of what `stopPattern` actually matched, with
   * {@link STOP_MATCH_EXCERPT_CONTEXT_LINES} line(s) of surrounding context
   * (Issue #1694).
   *
   * Set only alongside `stopReason === 'stop_pattern_matched'`, and cleared by
   * every other disable path: the excerpt is the evidence for *that* stop, so
   * an expired or manually disabled state carrying a stale excerpt would be
   * read as a stop that never happened.
   *
   * Truncated to {@link STOP_MATCH_EXCERPT_MAX_BYTES} UTF-8 bytes with
   * {@link STOP_MATCH_EXCERPT_TRUNCATION_MARKER} appended when it does not fit.
   */
  stopMatchedText?: string;
  /**
   * How Auto-Yes answers a question the agent asks (Issue #3863): `recommended`
   * answers it with its recommended option (else the default), `careful`
   * leaves it to a human. Set by every enable ({@link setAutoYesEnabled}), so
   * a mode change is a new state object — a tick holding the old one is no
   * longer current (#3706) and sends nothing under the old mode.
   *
   * Optional only for a state kept from before the field (hot reload keeps
   * the map on `globalThis`): read it through {@link autoYesAnswerModeOf},
   * which reads that absence as `recommended`.
   */
  answerMode?: AutoYesAnswerMode;
}

/**
 * The answer mode a state stands for (Issue #3863): its own, or
 * `recommended` for a state that predates the field. Not meaningful on a
 * disabled state, whose mode a later enable does not inherit.
 */
export function autoYesAnswerModeOf(state: Pick<AutoYesState, 'answerMode'>): AutoYesAnswerMode {
  return state.answerMode ?? DEFAULT_AUTO_YES_ANSWER_MODE;
}

// =============================================================================
// In-memory State (globalThis for hot reload persistence - Issue #153)
// =============================================================================

/**
 * globalThis pattern for hot reload persistence (Issue #153)
 *
 * Issue #525: Map key changed from worktreeId to compositeKey (worktreeId:cliToolId).
 */
declare global {
  // eslint-disable-next-line no-var
  var __autoYesStates: Map<string, AutoYesState> | undefined;
}

/** In-memory storage for auto-yes states (globalThis for hot reload persistence) */
const autoYesStates = getOrInitGlobal('__autoYesStates', () => new Map<string, AutoYesState>());

// =============================================================================
// Utility Functions
// =============================================================================

/**
 * Check if an auto-yes state has expired.
 * Compares current time against the expiresAt timestamp.
 *
 * Issue #959: Uses `>=` so the state expires exactly when the countdown reaches
 * 00:00 (the moment `Date.now() === expiresAt`). This matches the display side
 * (`formatTimeRemaining`), which clamps to 0 at that same instant. A strict `>`
 * left the state enabled for one extra polling tick after the timer hit zero.
 *
 * @param state - Auto-yes state to check
 * @returns true if the current time is at or past the expiration time
 */
export function isAutoYesExpired(state: AutoYesState): boolean {
  return Date.now() >= state.expiresAt;
}

// =============================================================================
// Auto-Yes State Management (Issue #525: compositeKey-based)
// =============================================================================

/**
 * Get the auto-yes state for a worktree and CLI tool.
 * Returns null if no state exists. If expired, auto-disables and returns the disabled state.
 *
 * Issue #525: Changed from (worktreeId) to (worktreeId, cliToolId).
 *
 * @param worktreeId - Worktree identifier
 * @param cliToolId - CLI tool type (default: 'claude')
 * @param instanceId - Optional instance identifier (Issue #896; defaults to primary)
 * @returns Current auto-yes state, or null if no state exists
 */
export function getAutoYesState(
  worktreeId: string,
  cliToolId: CLIToolType = 'claude',
  instanceId?: string
): AutoYesState | null {
  const key = buildCompositeKey(worktreeId, cliToolId, instanceId);
  const state = autoYesStates.get(key);
  if (!state) return null;

  // Issue #3730: a restart notice lives until the deadline of the grant it
  // explains, and then the instance reads as it would have had the notice never
  // been seeded — no state at all. Rewriting it to `expired` (the branch below)
  // would claim a countdown ran out on a grant that was not running.
  if (!state.enabled && state.stopReason === 'server-restart' && isAutoYesExpired(state)) {
    autoYesStates.delete(key);
    return null;
  }

  // Issue #3753: only a live grant can run out. A disabled state already has
  // its reason (manual OFF: none; stop pattern; session kill) and rewriting it
  // to `expired` after the old deadline would claim a countdown ended that was
  // not running; a key never armed (`expiresAt` 0) would read `expired` at once.
  if (!state.enabled) return state;

  // Auto-disable if expired (Issue #314: delegate to disableAutoYes)
  if (isAutoYesExpired(state)) {
    return disableAutoYes(worktreeId, cliToolId, 'expired', instanceId);
  }

  return state;
}

/**
 * The stored auto-yes state as it is, or null (Issue #4223).
 *
 * The brief reads auto-yes without changing it: unlike {@link getAutoYesState}
 * this neither rewrites a grant that ran out to `expired` (which would notify
 * the shutdown listener) nor drops a restart notice past its deadline. Whether
 * a grant has run out is the reader's judgement (`now >= expiresAt`).
 */
export function peekAutoYesState(
  worktreeId: string,
  cliToolId: CLIToolType = 'claude',
  instanceId?: string
): AutoYesState | null {
  return autoYesStates.get(buildCompositeKey(worktreeId, cliToolId, instanceId)) ?? null;
}

/**
 * Set the auto-yes enabled state for a worktree and CLI tool.
 *
 * Issue #525: Changed from (worktreeId, enabled, duration?, stopPattern?) to
 * (worktreeId, cliToolId, enabled, duration?, stopPattern?).
 *
 * @param worktreeId - Worktree identifier
 * @param cliToolId - CLI tool type
 * @param enabled - Whether to enable or disable auto-yes
 * @param duration - Optional duration in milliseconds (must be an AUTO_YES_DURATIONS value,
 *                   1〜24 whole hours). Defaults to DEFAULT_AUTO_YES_DURATION (1 hour) when omitted.
 *                   Issue #3913: checked at run time too — an enable with any other
 *                   value throws a RangeError and leaves the state as it was.
 * @param stopPattern - Optional regex pattern for stop condition (Issue #314).
 * @param instanceId - Optional instance identifier (Issue #896; defaults to primary).
 * @param answerMode - Issue #3863: how questions are answered. Omitted, an
 *   enable over a LIVE grant keeps that grant's mode, and any other enable —
 *   from off, or over a grant that has run out — starts at `recommended`.
 *   Whether the grant is live is read through {@link getAutoYesState}, which
 *   turns an expired grant into a disabled one first, so an enable at or after
 *   the deadline is a new grant, not a continuation. Ignored when disabling.
 */
export function setAutoYesEnabled(
  worktreeId: string,
  cliToolId: CLIToolType,
  enabled: boolean,
  duration?: AutoYesDuration,
  stopPattern?: string,
  instanceId?: string,
  answerMode?: AutoYesAnswerMode
): AutoYesState {
  const key = buildCompositeKey(worktreeId, cliToolId, instanceId);
  if (enabled) {
    // Issue #3913: the type is not proof (a cast, or a caller outside the
    // route's check), so the value is checked before anything is written.
    if (duration !== undefined && !isAllowedDuration(duration)) {
      throw new RangeError(`Invalid Auto-Yes duration: ${String(duration)} (must be 1-24 whole hours in ms)`);
    }
    const current = answerMode === undefined ? getAutoYesState(worktreeId, cliToolId, instanceId) : null;
    const now = Date.now();
    const effectiveDuration = duration ?? DEFAULT_AUTO_YES_DURATION;
    const state: AutoYesState = {
      enabled: true,
      enabledAt: now,
      expiresAt: now + effectiveDuration,
      stopPattern,
      answerMode: answerMode ?? (current?.enabled ? autoYesAnswerModeOf(current) : DEFAULT_AUTO_YES_ANSWER_MODE),
    };
    autoYesStates.set(key, state);
    notifyChangeAfterShutdown();
    return state;
  } else {
    // Issue #314: Delegate disable path to disableAutoYes()
    return disableAutoYes(worktreeId, cliToolId, undefined, instanceId);
  }
}

/**
 * Disable auto-yes for a worktree and CLI tool with an optional reason.
 * Preserves existing state fields (enabledAt, expiresAt, stopPattern) for inspection.
 *
 * Issue #314: Centralized disable logic for expiration, stop pattern match, and manual disable.
 * Issue #525: Changed from (worktreeId, reason?) to (worktreeId, cliToolId, reason?).
 *
 * @param worktreeId - Worktree identifier
 * @param cliToolId - CLI tool type (default: 'claude')
 * @param reason - Optional reason for disabling ('expired' | 'stop_pattern_matched')
 * @param instanceId - Optional instance identifier (Issue #896; defaults to primary)
 * @param stopMatchedText - Optional excerpt of what the stop pattern matched
 *   (Issue #1694). Deliberately *not* carried over from the existing state: it
 *   belongs to `reason`, so a disable for any other reason stores none.
 * @returns Updated auto-yes state
 */
export function disableAutoYes(
  worktreeId: string,
  cliToolId: CLIToolType = 'claude',
  reason?: AutoYesStopReason,
  instanceId?: string,
  stopMatchedText?: string
): AutoYesState {
  const key = buildCompositeKey(worktreeId, cliToolId, instanceId);
  const existing = autoYesStates.get(key);
  const state: AutoYesState = {
    enabled: false,
    enabledAt: existing?.enabledAt ?? 0,
    expiresAt: existing?.expiresAt ?? 0,
    stopPattern: existing?.stopPattern,
    stopReason: reason,
    stopMatchedText,
  };
  autoYesStates.set(key, state);
  notifyChangeAfterShutdown();
  return state;
}

/**
 * Clear all auto-yes states.
 * @internal Exported for testing purposes only.
 */
export function clearAllAutoYesStates(): void {
  autoYesStates.clear();
}

// =============================================================================
// Server restart (Issue #3730)
// =============================================================================

/**
 * Whether this process has begun shutting down, as far as Auto-Yes goes
 * (Issue #3730). Set once, by {@link beginAutoYesShutdown}, and never cleared
 * in production: a process does not come back from a shutdown.
 */
declare global {
  // eslint-disable-next-line no-var
  var __autoYesShutdownStarted:
    | { value: boolean; onChangeAfterShutdown?: (() => void) | null }
    | undefined;
}

const autoYesShutdown = getOrInitGlobal('__autoYesShutdownStarted', () => ({
  value: false,
  onChangeAfterShutdown: null,
}));

/**
 * Who to tell when a state changes after the shutdown began (Issue #3730).
 *
 * The shutdown record is taken first, and the HTTP drain that follows still
 * answers requests: an OFF, a session kill or an instance removal accepted then
 * changes memory only, and the record would bring back the notice the user just
 * cleared. The record module registers here when it writes the record and
 * rewrites it on every later change (an enable is refused by then, so a change
 * can only withdraw). A listener rather than an import: the record module reads
 * this one, not the other way round.
 *
 * @param listener - Called after each change once the shutdown began; null to clear
 */
export function setAutoYesChangeAfterShutdownListener(listener: (() => void) | null): void {
  autoYesShutdown.onChangeAfterShutdown = listener;
}

/** Tell the listener, if the shutdown began and one is registered. Never throws. */
function notifyChangeAfterShutdown(): void {
  if (!autoYesShutdown.value) return;
  const listener = autoYesShutdown.onChangeAfterShutdown;
  if (!listener) return;
  try {
    listener();
  } catch {
    // The listener logs its own failures; a write path must not fail on it.
  }
}

/**
 * Mark the start of a graceful shutdown. From here on no grant may be added:
 * the shutdown record has been (or is being) taken, and a grant written after
 * it would be one the next process never hears about. The auto-yes route
 * refuses an enable that returns from its await after this, and
 * `startAutoYesPolling` refuses to start.
 */
export function beginAutoYesShutdown(): void {
  autoYesShutdown.value = true;
}

/** Whether {@link beginAutoYesShutdown} has run in this process. */
export function isAutoYesShutdownStarted(): boolean {
  return autoYesShutdown.value;
}

/**
 * Undo {@link beginAutoYesShutdown}.
 * @internal Exported for testing purposes only.
 */
export function resetAutoYesShutdownForTesting(): void {
  autoYesShutdown.value = false;
  autoYesShutdown.onChangeAfterShutdown = null;
}

/** One grant a shutdown released, as the next process is told about it. */
export interface ReleasedAutoYesGrant {
  worktreeId: string;
  cliToolId: CLIToolType;
  /** Equals cliToolId for the primary instance. */
  instanceId: string;
  enabledAt: number;
  /** The grant's own deadline; the restart notice lives until then. */
  expiresAt: number;
}

/**
 * The grants a shutdown at `now` releases (Issue #3730): every state that is
 * enabled with time left — read from the state map, not from the pollers, so
 * a grant whose poller never started (no session yet, the poller cap) is
 * included — and every restart notice that is itself still in period, so a
 * second restart inside the window keeps saying why.
 *
 * Read raw rather than through {@link getAutoYesState}: this only looks, and
 * the getter's expiry rewrite is a write.
 *
 * @param now - The shutdown's clock reading
 */
export function collectReleasedAutoYesGrants(now: number = Date.now()): ReleasedAutoYesGrant[] {
  const released: ReleasedAutoYesGrant[] = [];
  for (const [key, state] of autoYesStates) {
    if (!(now < state.expiresAt)) continue;
    const live = state.enabled || state.stopReason === 'server-restart';
    if (!live) continue;
    const cliToolId = extractCliToolId(key);
    if (!cliToolId) continue;
    released.push({
      worktreeId: extractWorktreeId(key),
      cliToolId,
      instanceId: extractInstanceId(key) ?? cliToolId,
      enabledAt: state.enabledAt,
      expiresAt: state.expiresAt,
    });
  }
  return released;
}

/**
 * Seed one restart notice (Issue #3730): a DISABLED state with
 * `stopReason: 'server-restart'` and the released grant's own deadline. Never
 * enables anything and starts no poller.
 *
 * Refused — returns false — when the instance already has a state (whatever
 * wrote it is newer than a record from the previous process) or the deadline
 * has passed (it would be deleted on its first read anyway).
 *
 * @param grant - The released grant
 * @param now - Clock reading to judge the deadline against
 * @returns Whether a notice was written
 */
export function seedServerRestartNotice(grant: ReleasedAutoYesGrant, now: number = Date.now()): boolean {
  const key = buildCompositeKey(grant.worktreeId, grant.cliToolId, grant.instanceId);
  if (autoYesStates.has(key)) return false;
  if (!(now < grant.expiresAt)) return false;
  autoYesStates.set(key, {
    enabled: false,
    enabledAt: grant.enabledAt,
    expiresAt: grant.expiresAt,
    stopReason: 'server-restart',
  });
  return true;
}

// =============================================================================
// Stop Condition (Issue #314)
// =============================================================================

/**
 * Re-exported from the shared auto-yes config (Issue #1547 moved it there so the
 * client-safe auto-yes resolver can share the same guarded execution path).
 */
export { executeRegexWithTimeout } from '@/config/auto-yes-config';

/**
 * Maximum size of the stop-pattern excerpt, in UTF-8 bytes, marker included
 * (Issue #1694).
 *
 * The excerpt answers one question — "is this a real stop or did a build log
 * happen to contain the pattern?" (#1678 A-5) — and a couple of lines answer
 * it. The cap is a hard bound rather than a hint because `cleanOutput` is a
 * whole terminal frame and a greedy pattern can match all of it, and because
 * the value rides in every `capture --json` poll for the rest of the session.
 */
export const STOP_MATCH_EXCERPT_MAX_BYTES = 400;

/**
 * Appended when the excerpt was cut to fit {@link STOP_MATCH_EXCERPT_MAX_BYTES}.
 *
 * Cutting silently would make a fragment read as the whole match, which is the
 * wrong conclusion in exactly the triage this field exists for.
 */
export const STOP_MATCH_EXCERPT_TRUNCATION_MARKER = '…[truncated]';

/** Lines of context kept on either side of the match (Issue #1694). */
export const STOP_MATCH_EXCERPT_CONTEXT_LINES = 1;

/** Shared encoder for byte-length math (UTF-8 by spec). */
const utf8Encoder = new TextEncoder();

/** UTF-8 byte length of a string. */
function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

/**
 * Cut `text` down to `maxBytes` UTF-8 bytes, marker included, never splitting a
 * character (Issue #1694).
 *
 * The budget is measured in bytes rather than characters because the excerpt is
 * copied verbatim into a JSON payload, and a Japanese terminal frame costs 3
 * bytes per character — a character cap would let one frame publish three times
 * the intended payload.
 *
 * @internal Exported for testing purposes only.
 * @param text - Text to bound
 * @param maxBytes - Byte ceiling for the returned string (marker included)
 * @returns `text` unchanged when it already fits, otherwise a prefix of it with
 *   {@link STOP_MATCH_EXCERPT_TRUNCATION_MARKER} appended
 */
export function truncateToUtf8Bytes(
  text: string,
  maxBytes: number = STOP_MATCH_EXCERPT_MAX_BYTES
): string {
  if (utf8ByteLength(text) <= maxBytes) return text;

  const budget = maxBytes - utf8ByteLength(STOP_MATCH_EXCERPT_TRUNCATION_MARKER);
  if (budget <= 0) return STOP_MATCH_EXCERPT_TRUNCATION_MARKER;

  let used = 0;
  let kept = '';
  // for..of iterates code points, so a surrogate pair is never halved.
  for (const char of text) {
    const size = utf8ByteLength(char);
    if (used + size > budget) break;
    kept += char;
    used += size;
  }
  return kept + STOP_MATCH_EXCERPT_TRUNCATION_MARKER;
}

/**
 * Build the excerpt shown for a stop-pattern hit (Issue #1694).
 *
 * Whole lines, not the raw match: a pattern like `error` matched against a
 * terminal frame yields the six characters `error`, which tells the operator
 * nothing about whether it came from the agent asking a question or from a
 * dependency's build log scrolling past. The surrounding line is the smallest
 * unit that carries that.
 *
 * @param regex - The already-constructed stop pattern (no `g` flag, so `exec`
 *   is position-independent and does not disturb the caller's `test`)
 * @param output - ANSI-stripped terminal output the pattern matched
 * @returns Bounded excerpt, or null when the match cannot be located
 */
function buildStopMatchExcerpt(regex: RegExp, output: string): string | null {
  let match: RegExpExecArray | null;
  try {
    match = regex.exec(output);
  } catch {
    return null;
  }
  if (!match) return null;

  const matchStart = match.index;
  const matchEnd = matchStart + match[0].length;

  const lines = output.split('\n');
  const firstLine = output.slice(0, matchStart).split('\n').length - 1;
  const lastLine = output.slice(0, matchEnd).split('\n').length - 1;
  const from = Math.max(0, firstLine - STOP_MATCH_EXCERPT_CONTEXT_LINES);
  const to = Math.min(lines.length - 1, lastLine + STOP_MATCH_EXCERPT_CONTEXT_LINES);

  const raw = lines.slice(from, to + 1).join('\n');
  // Terminal frames are padded with blank lines and trailing spaces; those are
  // pure noise here and eat the byte budget. A whitespace-only match keeps its
  // raw form rather than becoming an empty, unexplained field.
  const trimmed = raw.trim();
  return truncateToUtf8Bytes(trimmed.length > 0 ? trimmed : raw);
}

/**
 * Check if the terminal output matches the stop condition pattern.
 * If matched, disables auto-yes for the worktree/agent.
 *
 * Issue #525: Changed from (worktreeId, ...) to (compositeKey, ...).
 * [MF-001] compositeKey is validated by extracting worktreeId and cliToolId.
 *
 * @internal Exported for testing purposes only.
 * @param compositeKey - Composite key (worktreeId:cliToolId)
 * @param cleanOutput - ANSI-stripped terminal output to check
 * @param onStopMatched - Optional callback invoked with compositeKey when stop condition matches
 * @returns true if stop condition matched and auto-yes was disabled
 */
export function checkStopCondition(
  compositeKey: string,
  cleanOutput: string,
  onStopMatched?: (compositeKey: string) => void
): boolean {
  const worktreeId = extractWorktreeId(compositeKey);
  const cliToolId = extractCliToolId(compositeKey);
  if (!cliToolId) return false;
  // Issue #896: alias instances carry a 3-part key; resolve their instanceId so
  // the stop-condition disable targets the correct instance state.
  const instanceId = extractInstanceId(compositeKey) ?? undefined;

  const autoYesState = getAutoYesState(worktreeId, cliToolId, instanceId);
  if (!autoYesState?.stopPattern) return false;

  const validation = validateStopPattern(autoYesState.stopPattern);
  if (!validation.valid) {
    logger.warn('invalid-stop-pattern', { detail: String({ compositeKey }) });
    disableAutoYes(worktreeId, cliToolId, undefined, instanceId);
    return false;
  }

  try {
    const regex = new RegExp(autoYesState.stopPattern);
    const matched = executeRegexWithTimeout(regex, cleanOutput);

    if (matched === null) {
      // Execution failed - disable to prevent future errors
      logger.warn('stop-condition-check', { detail: String({ compositeKey }) });
      disableAutoYes(worktreeId, cliToolId, undefined, instanceId);
      return false;
    }

    if (matched) {
      // Issue #1694: what matched, not just that something did. Built here
      // because this is the only frame that still holds the output.
      const stopMatchedText = buildStopMatchExcerpt(regex, cleanOutput) ?? undefined;
      disableAutoYes(worktreeId, cliToolId, 'stop_pattern_matched', instanceId, stopMatchedText);
      if (onStopMatched) {
        onStopMatched(compositeKey);
      }
      logger.warn('stop-condition-matched', { detail: String({ compositeKey }) });
      return true;
    }
  } catch {
    logger.warn('stop-condition-check', { detail: String({ compositeKey }) });
  }

  return false;
}

// =============================================================================
// Cleanup Functions (Issue #404: Resource leak prevention)
// =============================================================================

/**
 * Delete the auto-yes state by composite key.
 * Used during worktree deletion to prevent memory leaks in the autoYesStates Map.
 *
 * Issue #525: Changed from (worktreeId) to (compositeKey).
 * [MF-001] Validates compositeKey by extracting and checking worktreeId and cliToolId.
 *
 * @param compositeKey - Composite key (worktreeId:cliToolId)
 * @returns true if compositeKey was valid (deletion attempted), false if invalid
 */
export function deleteAutoYesState(compositeKey: string): boolean {
  const worktreeId = extractWorktreeId(compositeKey);
  if (!isValidWorktreeId(worktreeId)) {
    return false;
  }
  const cliToolId = extractCliToolId(compositeKey);
  if (!cliToolId) {
    return false;
  }
  autoYesStates.delete(compositeKey);
  notifyChangeAfterShutdown();
  return true;
}

/**
 * Get all composite keys that have auto-yes state entries.
 * Used by periodic resource cleanup to detect orphaned entries.
 *
 * Issue #525: Returns composite keys (worktreeId:cliToolId).
 *
 * @internal Exported for resource-cleanup and testing purposes.
 * @returns Array of composite keys present in the autoYesStates Map
 */
export function getAutoYesStateCompositeKeys(): string[] {
  return Array.from(autoYesStates.keys());
}


// =============================================================================
// byWorktree Helpers (Issue #525)
// =============================================================================

/**
 * Filter an array of composite keys to those belonging to a given worktreeId.
 * Shared utility to avoid duplicating the extractWorktreeId filter pattern (DRY).
 *
 * @param compositeKeys - Array of composite keys to filter
 * @param worktreeId - Worktree identifier to match
 * @returns Filtered array of composite keys belonging to this worktree
 */
export function filterCompositeKeysByWorktree(compositeKeys: string[], worktreeId: string): string[] {
  return compositeKeys.filter(key => extractWorktreeId(key) === worktreeId);
}

/**
 * Get all composite keys for a given worktreeId.
 *
 * @param worktreeId - Worktree identifier
 * @returns Array of composite keys belonging to this worktree
 */
export function getCompositeKeysByWorktree(worktreeId: string): string[] {
  return filterCompositeKeysByWorktree(Array.from(autoYesStates.keys()), worktreeId);
}

/**
 * Delete all auto-yes states for a given worktreeId (all agents).
 *
 * @param worktreeId - Worktree identifier
 * @returns Number of states deleted
 */
export function deleteAutoYesStateByWorktree(worktreeId: string): number {
  const keys = getCompositeKeysByWorktree(worktreeId);
  keys.forEach(key => autoYesStates.delete(key));
  if (keys.length > 0) notifyChangeAfterShutdown();
  return keys.length;
}

/**
 * Every enabled Auto-Yes state, grouped by worktree and keyed by instance, for
 * the worktree list payload (Issue #2512).
 *
 * One pass over the map for the whole server rather than a
 * {@link getCompositeKeysByWorktree} scan per row, so the list route stays
 * O(states) however many worktrees it returns. Reads go through
 * {@link getAutoYesState}, which resolves an expired state to disabled — the
 * same read-time expiry `GET /api/worktrees/:id/auto-yes` applies — so the list
 * never reports a countdown that has already run out on the server.
 *
 * Disabled states are left out: a reader renders "never enabled", "turned off"
 * and "expired" identically, and the map keeps disabled entries around for
 * inspection long after anyone needs them on the wire.
 *
 * Issue #3723: `isBlocked`, when given, marks an armed instance whose contract
 * withholds every answer (`blockedByContract: true`). A callback rather than a
 * lookup here, because the contract lives in SQLite and this module stays free
 * of a database dependency; the list route passes the poller's own policy read.
 *
 * Issue #3823: an armed instance that answers nothing whatever its contract says
 * (its tool is not supported, or the operator stopped it) carries `notAnswering`.
 *
 * @param isBlocked - Whether the contract blocks Auto-Yes for one instance
 * @returns worktreeId -> instanceId -> summary; worktrees with nothing armed are absent
 */
export function getEnabledAutoYesByWorktree(
  isBlocked?: (worktreeId: string, cliToolId: CLIToolType, instanceId: string) => boolean
): Map<string, Record<string, AutoYesInstanceSummary>> {
  const byWorktree = new Map<string, Record<string, AutoYesInstanceSummary>>();
  // A snapshot of the keys: an expired read below rewrites its own entry.
  for (const key of Array.from(autoYesStates.keys())) {
    const cliToolId = extractCliToolId(key);
    if (!cliToolId) continue;
    const worktreeId = extractWorktreeId(key);
    const instanceId = extractInstanceId(key) ?? cliToolId;
    const state = getAutoYesState(worktreeId, cliToolId, instanceId);
    if (!state?.enabled) continue;
    const entries = byWorktree.get(worktreeId) ?? {};
    const summary: AutoYesInstanceSummary = { enabled: true, expiresAt: state.expiresAt };
    if (isBlocked?.(worktreeId, cliToolId, instanceId)) summary.blockedByContract = true;
    const notAnswering = autoYesNotAnsweringReason(cliToolId);
    if (notAnswering !== undefined) summary.notAnswering = notAnswering;
    entries[instanceId] = summary;
    byWorktree.set(worktreeId, entries);
  }
  return byWorktree;
}

/**
 * Every restart notice still in period, grouped by worktree and keyed by
 * instance, for the worktree list (Issue #3730).
 *
 * Its own map rather than entries in {@link getEnabledAutoYesByWorktree}'s:
 * that map is "armed instances", and its readers (the Sessions tile, `ls`'s
 * idle fallback, the new-task targets) count every entry as armed. Reads go
 * through {@link getAutoYesState}, so a notice past its deadline is dropped
 * here, as everywhere.
 *
 * @returns worktreeId -> instanceId -> 'server-restart'; worktrees with none are absent
 */
export function getRestartReleasedAutoYesByWorktree(): Map<string, Record<string, AutoYesStopReason>> {
  const byWorktree = new Map<string, Record<string, AutoYesStopReason>>();
  // A snapshot of the keys: an expired read below deletes its own entry.
  for (const key of Array.from(autoYesStates.keys())) {
    const cliToolId = extractCliToolId(key);
    if (!cliToolId) continue;
    const worktreeId = extractWorktreeId(key);
    const instanceId = extractInstanceId(key) ?? cliToolId;
    const state = getAutoYesState(worktreeId, cliToolId, instanceId);
    if (!state || state.enabled || state.stopReason !== 'server-restart') continue;
    const entries = byWorktree.get(worktreeId) ?? {};
    entries[instanceId] = 'server-restart';
    byWorktree.set(worktreeId, entries);
  }
  return byWorktree;
}

/**
 * The answer mode of every armed instance, grouped by worktree and keyed by
 * instance, for the worktree list (Issue #3863).
 *
 * Its own map rather than a field on {@link getEnabledAutoYesByWorktree}'s
 * entries, whose `{ enabled, expiresAt }` shape the list pins (#2512). The same
 * instances that map holds (armed, read through {@link getAutoYesState} so an
 * expiry resolved at read time drops out), each with the mode it runs under.
 *
 * @returns worktreeId -> instanceId -> mode; worktrees with nothing armed are absent
 */
export function getEnabledAutoYesAnswerModeByWorktree(): Map<string, Record<string, AutoYesAnswerMode>> {
  const byWorktree = new Map<string, Record<string, AutoYesAnswerMode>>();
  // A snapshot of the keys: an expired read below rewrites its own entry.
  for (const key of Array.from(autoYesStates.keys())) {
    const cliToolId = extractCliToolId(key);
    if (!cliToolId) continue;
    const worktreeId = extractWorktreeId(key);
    const instanceId = extractInstanceId(key) ?? cliToolId;
    const state = getAutoYesState(worktreeId, cliToolId, instanceId);
    if (!state?.enabled) continue;
    const entries = byWorktree.get(worktreeId) ?? {};
    entries[instanceId] = autoYesAnswerModeOf(state);
    byWorktree.set(worktreeId, entries);
  }
  return byWorktree;
}

// =============================================================================
// Worktree ID migration (Issue #1621 Phase 3)
// =============================================================================

/** One auto-yes state that moved from one worktree ID to another. */
export interface MigratedAutoYesKey {
  /** Composite key the state used to live under */
  oldKey: string;
  /** Composite key it lives under now */
  newKey: string;
  /** Worktree ID before the move */
  oldWorktreeId: string;
  /** Worktree ID after the move */
  newWorktreeId: string;
  /** CLI tool the state belongs to */
  cliToolId: CLIToolType;
  /** Agent instance the state belongs to (equals cliToolId for the primary) */
  instanceId: string;
}

/**
 * Re-key every auto-yes state whose worktree ID is being renamed
 * (Issue #1621 Phase 3).
 *
 * **Transfer, never invalidate.** Auto-Yes is what keeps an unattended worker
 * answering prompts; dropping the state at rename time would leave the agent
 * alive and silently stuck at the next confirmation, hours later, with nothing
 * in the UI to explain it. The state object itself (enabledAt / expiresAt /
 * stopPattern) is moved verbatim, so the countdown a user started keeps running
 * against its original deadline.
 *
 * Takes the whole batch rather than one pair because IDs can **swap**: with
 * A→B and B→A applied one at a time, the first move overwrites the destination's
 * state before the destination has been read. Every source key is therefore read
 * and removed first, and only then are the new keys written.
 *
 * The poller that consumes these states is a separate map with its own timers,
 * and its timer callbacks capture the worktree ID — see
 * `reconcileWorktreeSessions`, which restarts them. Moving the state without
 * restarting the poller would stop Auto-Yes just as surely as deleting it.
 *
 * @param renames - Worktree ID pairs being applied
 * @returns One entry per state that moved
 */
export function migrateAutoYesStateWorktreeIds(
  renames: ReadonlyArray<{ oldId: string; newId: string }>
): MigratedAutoYesKey[] {
  const targets = new Map<string, string>();
  for (const { oldId, newId } of renames) {
    if (!oldId || !newId || oldId === newId) continue;
    targets.set(oldId, newId);
  }
  if (targets.size === 0) return [];

  const moves: Array<MigratedAutoYesKey & { state: AutoYesState }> = [];
  for (const [key, state] of autoYesStates) {
    const oldWorktreeId = extractWorktreeId(key);
    const newWorktreeId = targets.get(oldWorktreeId);
    if (!newWorktreeId) continue;

    const cliToolId = extractCliToolId(key);
    // A key whose second segment is not a known CLI tool cannot be rebuilt
    // safely; leave it where it is rather than guess (it is unreachable through
    // buildCompositeKey, so this only fires on hand-written state).
    if (!cliToolId) continue;
    const instanceId = extractInstanceId(key) ?? cliToolId;

    moves.push({
      oldKey: key,
      newKey: buildCompositeKey(newWorktreeId, cliToolId, instanceId),
      oldWorktreeId,
      newWorktreeId,
      cliToolId,
      instanceId,
      state,
    });
  }

  // Two passes so a swap (A→B, B→A) cannot have one half clobber the other.
  for (const move of moves) autoYesStates.delete(move.oldKey);
  // Issue #3730: a restart notice is only an explanation, seeded before the
  // first request; whatever sits under the new key once the sources are gone
  // was written after it (an enable or a disable made while the start-up ID
  // move was still awaiting) and is newer. The notice yields and is dropped.
  // A grant still moves as before — the move exists to keep grants alive.
  const applied = moves.filter(
    (move) => !(isReleasedByRestart(move.state) && autoYesStates.has(move.newKey)),
  );
  for (const move of applied) autoYesStates.set(move.newKey, move.state);

  // Issue #3753: the move changes memory without going through a setter, so
  // after the shutdown record was taken it must be told: the record still
  // names the old ID, and the next start would bring back a notice (for a state
  // withdrawn under the new ID) the user had already cleared.
  if (moves.length > 0) notifyChangeAfterShutdown();

  return applied.map(({ state: _state, ...rest }) => rest);
}


/**
 * Calculate backoff interval based on consecutive errors.
 * Returns the normal polling interval when errors are below the threshold,
 * and applies exponential backoff (capped at MAX_BACKOFF_MS) above it.
 *
 * @param consecutiveErrors - Number of consecutive errors encountered
 * @returns Polling interval in milliseconds
 */
export function calculateBackoffInterval(consecutiveErrors: number): number {
  if (consecutiveErrors < MAX_CONSECUTIVE_ERRORS) {
    return POLLING_INTERVAL_MS;
  }

  // Exponential backoff: 2^(errors - 4) * 2000
  // 5 errors: 2^1 * 2000 = 4000
  // 6 errors: 2^2 * 2000 = 8000
  // etc.
  const backoffMultiplier = Math.pow(2, consecutiveErrors - MAX_CONSECUTIVE_ERRORS + 1);
  const backoffMs = POLLING_INTERVAL_MS * backoffMultiplier;
  return Math.min(backoffMs, MAX_BACKOFF_MS);
}

// =============================================================================
// Constants (shared with auto-yes-poller.ts)
// =============================================================================

/** Polling interval in milliseconds */
export const POLLING_INTERVAL_MS = 2000;

/** Cooldown interval after successful response (milliseconds) (Issue #306) */
export const COOLDOWN_INTERVAL_MS = 5000;

/**
 * Duplicate prompt retry expiry in milliseconds (10 seconds).
 */
export const DUPLICATE_RETRY_EXPIRY_MS = 10000;

/** Maximum backoff interval in milliseconds (60 seconds) */
export const MAX_BACKOFF_MS = 60000;

/** Number of consecutive errors before applying backoff */
export const MAX_CONSECUTIVE_ERRORS = 5;

/** Maximum concurrent pollers (DoS protection) */
export const MAX_CONCURRENT_POLLERS = 50;

/**
 * Number of lines from the end to check for thinking indicators (Issue #191)
 */
export const THINKING_CHECK_LINE_COUNT = 50;
