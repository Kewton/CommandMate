/**
 * The checks every free-text field of mem goes through, on the server (Issue #4221,
 * design §6). One function, called by the mem routes and by the #2427 note route
 * when it writes a row of mem.
 *
 * Lengths count code points, as #2427 does. A refusal says which field, which rule
 * and the limit, and never the refused value or the part that matched (§7).
 *
 * @module lib/mem/validate
 */

import { lstatSync } from 'fs';
import path from 'path';
import { findSensitivePathSegment } from '@/lib/security/sensitive-file-guard';
import { promoteToPathRule, type PromoteToPathRefusal } from '@/lib/promote/promote-to-rule';
import type { MemCloseWhen, MemErrorCode, MemKind } from '@/types/mem';
import { findSecretRule, type MemSecretRule, MEM_SECRET_RULES } from './secret-scan';

export const MEM_LIMITS = {
  nowText: 100,
  text: 1000,
  quote: 500,
  evidenceItems: 5,
  evidence: 300,
  promoteTo: 300,
  reason: 300,
  key: 128,
} as const;

/** How far ahead of the server clock a quote may be dated. */
export const MEM_QUOTE_FUTURE_SLACK_MS = 5 * 60 * 1000;

export interface MemFieldError {
  code: MemErrorCode;
  field: string;
  rule?: string;
  limit?: number;
  /**
   * Issue #4354: why a promote destination is refused (`invalid_promote_to`): a rule of the path
   * (`checkPromoteToPath`), or an update that takes the destination away (`destination_removal`, PR1b).
   */
  reason?: PromoteToPathRefusal | 'destination_removal' | MemExpiryRefusal | 'bad_time';
}

export type MemFieldResult<T> = { ok: true; value: T } | { ok: false; error: MemFieldError };

const fail = <T>(code: MemErrorCode, field: string, extra: Partial<MemFieldError> = {}): MemFieldResult<T> => ({
  ok: false,
  error: { code, field, ...extra },
});

const length = (text: string): number => Array.from(text).length;

const isC0 = (code: number): boolean => code < 0x20;
const DEL = 0x7f;
const isC1 = (code: number): boolean => code >= 0x80 && code <= 0x9f;
const isBidi = (code: number): boolean => (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
const BOM = 0xfeff;
const LF = 0x0a;
const TAB = 0x09;
const CR = 0x0d;

/** C1, a bidirectional control or a BOM: refused in every field, folded nowhere. */
function hasForbiddenControl(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (isC1(code) || isBidi(code) || code === BOM) return true;
  }
  return false;
}

/** Fold C0, DEL and whitespace runs to one space, as `normalizeSessionNoteText` does. */
function foldToLine(text: string): string {
  let folded = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    folded += isC0(code) || code === DEL ? ' ' : char;
  }
  return folded.replace(/\s+/g, ' ').trim();
}

/** CR / CRLF become LF; any other C0 or DEL but those allowed is refused. */
function normalizeMultiline(text: string, allowTab: boolean): string | null {
  const unified = text.replace(/\r\n?/g, '\n');
  for (const char of unified) {
    const code = char.codePointAt(0) ?? 0;
    if (code === LF || (allowTab && code === TAB)) continue;
    if (isC0(code) || code === DEL || code === CR) return null;
  }
  return unified.trim();
}

/** No line break or control at all (structured fields). */
function isSingleLineClean(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (isC0(code) || code === DEL) return false;
  }
  return true;
}

function checkSecret(field: string, value: string, rules: readonly MemSecretRule[]): MemFieldError | null {
  const rule = findSecretRule(value, rules);
  return rule ? { code: 'secret_like', field, rule } : null;
}

/** The text of a `now`: one line of at most 100, folded the #2427 way. */
export function validateNowText(raw: unknown, field = 'text', rules = MEM_SECRET_RULES): MemFieldResult<string> {
  if (typeof raw !== 'string') return fail('invalid_request', field);
  if (hasForbiddenControl(raw)) return fail('control_char', field);
  const text = foldToLine(raw);
  if (length(text) > MEM_LIMITS.nowText) return fail('too_long', field, { limit: MEM_LIMITS.nowText });
  const secret = checkSecret(field, text, rules);
  if (secret) return { ok: false, error: secret };
  return { ok: true, value: text };
}

/** The text of any other kind: LF and TAB stay, at most 1000. */
export function validateItemText(raw: unknown, field = 'text'): MemFieldResult<string> {
  if (typeof raw !== 'string') return fail('invalid_request', field);
  if (hasForbiddenControl(raw)) return fail('control_char', field);
  const text = normalizeMultiline(raw, true);
  if (text === null) return fail('control_char', field);
  if (text.length === 0) return fail('invalid_request', field);
  if (length(text) > MEM_LIMITS.text) return fail('too_long', field, { limit: MEM_LIMITS.text });
  const secret = checkSecret(field, text, MEM_SECRET_RULES);
  if (secret) return { ok: false, error: secret };
  return { ok: true, value: text };
}

export function validateQuote(raw: unknown): MemFieldResult<string> {
  if (typeof raw !== 'string') return fail('invalid_request', 'quote');
  if (hasForbiddenControl(raw)) return fail('control_char', 'quote');
  const text = normalizeMultiline(raw, false);
  if (text === null) return fail('control_char', 'quote');
  if (text.length === 0) return fail('invalid_request', 'quote');
  if (length(text) > MEM_LIMITS.quote) return fail('too_long', 'quote', { limit: MEM_LIMITS.quote });
  const secret = checkSecret('quote', text, MEM_SECRET_RULES);
  if (secret) return { ok: false, error: secret };
  return { ok: true, value: text };
}

/** `close --reason`: folded to one line like a note. */
export function validateReason(raw: unknown): MemFieldResult<string> {
  if (typeof raw !== 'string') return fail('invalid_request', 'reason');
  if (hasForbiddenControl(raw)) return fail('control_char', 'reason');
  const text = foldToLine(raw);
  if (length(text) > MEM_LIMITS.reason) return fail('too_long', 'reason', { limit: MEM_LIMITS.reason });
  const secret = checkSecret('reason', text, MEM_SECRET_RULES);
  if (secret) return { ok: false, error: secret };
  return { ok: true, value: text };
}

const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** An ISO 8601 instant with its offset, as epoch ms; null when it is not one. */
export function parseIsoWithOffset(raw: string): number | null {
  if (!ISO_WITH_OFFSET.test(raw)) return null;
  const epoch = Date.parse(raw);
  return Number.isFinite(epoch) ? epoch : null;
}

export function validateQuoteAt(raw: unknown, now: number): MemFieldResult<number> {
  if (typeof raw !== 'string') return fail('invalid_quote_at', 'quoteAt');
  const epoch = parseIsoWithOffset(raw);
  if (epoch === null) return fail('invalid_quote_at', 'quoteAt');
  if (epoch > now + MEM_QUOTE_FUTURE_SLACK_MS) return fail('invalid_quote_at', 'quoteAt');
  return { ok: true, value: epoch };
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

export function validateKey(raw: unknown): MemFieldResult<string> {
  if (typeof raw !== 'string' || !IDEMPOTENCY_KEY.test(raw)) {
    return fail('invalid_key', 'key', { limit: MEM_LIMITS.key });
  }
  return { ok: true, value: raw };
}

// ---------------------------------------------------------------------------
// Paths (§6.2)
// ---------------------------------------------------------------------------

/**
 * A repository-relative path, normalized, with no symlink on the way (§6.2).
 *
 * @param root - The worktree root the path is relative to; null when the request has none
 * @param mustExist - `evidence` must point at something; `promote_to` may name what is to come
 * @returns The normalized relative path. The absolute path used to look is never returned.
 */
export function normalizeRepoPath(
  raw: string,
  root: string | null,
  field: string,
  mustExist: boolean
): MemFieldResult<string> {
  if (raw.length === 0) return fail(field === 'evidence' ? 'invalid_evidence' : 'invalid_promote_to', field);
  if (raw.startsWith('/') || raw.startsWith('~') || raw.includes('\u0000') || raw.includes('\\') || /^[A-Za-z]:/.test(raw)) {
    return fail('absolute_path', field);
  }
  const normalized = path.posix.normalize(raw);
  if (normalized === '..' || normalized.startsWith('../') || normalized === '.') {
    return fail('outside_repository', field);
  }
  if (findSensitivePathSegment(normalized)) return fail('sensitive_path', field);
  if (root === null) return fail('invalid_request', field);

  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      if (mustExist) return fail('invalid_evidence', field);
      break;
    }
    if (stat.isSymbolicLink()) return fail('symlink', field);
  }
  return { ok: true, value: normalized };
}

/**
 * The one check of a `promote_to` document path (Issue #4354 I-B1): every entrance that takes
 * one — `mem add` (CLI・API), the screen's add, a handoff proposal ({@link validatePromoteTo}),
 * the preview, the approval and right before the write (`checkDocPath`) — goes through it.
 * The path is normalized ({@link normalizeRepoPath}: relative, inside, no sensitive name, no
 * symlink on the way), then judged by the disk-free rule (`promoteToPathRule`): no `.git`, no
 * agent's instruction file, a `.md`. The rule's refusal is `invalid_promote_to` with its reason.
 */
export function checkPromoteToPath(raw: string, root: string | null): MemFieldResult<string> {
  const checked = normalizeRepoPath(raw, root, 'promoteTo', false);
  if (!checked.ok) return checked;
  const reason = promoteToPathRule(checked.value);
  if (reason) return fail('invalid_promote_to', 'promoteTo', { reason });
  return checked;
}

const TARGET = '(?:[A-Za-z0-9.-]+/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+)?';
const ISSUE_REF = new RegExp(`^(?:issue|pr):${TARGET}#[1-9][0-9]{0,9}$`);
const EVIDENCE_SIMPLE = [
  /^commit:[0-9a-f]{7,40}$/,
  ISSUE_REF,
  /^task:[A-Za-z0-9._:-]{1,128}$/,
  /^relay:[A-Za-z0-9._:-]{1,128}$/,
];

function validateStructured(
  raw: unknown,
  field: 'evidence' | 'promoteTo',
  root: string | null
): MemFieldResult<string> {
  const invalid: MemErrorCode = field === 'evidence' ? 'invalid_evidence' : 'invalid_promote_to';
  const limit = field === 'evidence' ? MEM_LIMITS.evidence : MEM_LIMITS.promoteTo;
  if (typeof raw !== 'string' || raw.length === 0) return fail(invalid, field);
  if (hasForbiddenControl(raw) || !isSingleLineClean(raw)) return fail('control_char', field);
  if (length(raw) > limit) return fail('too_long', field, { limit });
  const secret = checkSecret(field, raw, MEM_SECRET_RULES);
  if (secret) return { ok: false, error: secret };

  if (raw.startsWith('path:')) {
    const rest = raw.slice('path:'.length);
    const lineMatch = /^(.*?)(:[1-9][0-9]{0,6})?$/.exec(rest);
    const relative = lineMatch?.[1] ?? rest;
    const line = field === 'evidence' ? (lineMatch?.[2] ?? '') : '';
    const checked = field === 'evidence' ? normalizeRepoPath(relative, root, field, true) : checkPromoteToPath(rest, root);
    if (!checked.ok) return checked;
    return { ok: true, value: `path:${checked.value}${line}` };
  }
  if (field === 'evidence') {
    if (raw.startsWith('url:')) {
      return /^url:https:\/\/[^\s]+$/.test(raw) ? { ok: true, value: raw } : fail(invalid, field);
    }
    if (EVIDENCE_SIMPLE.some((pattern) => pattern.test(raw))) return { ok: true, value: raw };
    if (/^\//.test(raw) || /^~/.test(raw)) return fail('absolute_path', field);
    return fail(invalid, field);
  }
  if (ISSUE_REF.test(raw)) return { ok: true, value: raw };
  if (/^\//.test(raw) || /^~/.test(raw)) return fail('absolute_path', field);
  return fail(invalid, field);
}

export function validateEvidence(raw: unknown, root: string | null): MemFieldResult<string[]> {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length > MEM_LIMITS.evidenceItems) {
    return fail('too_long', 'evidence', { limit: MEM_LIMITS.evidenceItems });
  }
  const out: string[] = [];
  for (const entry of list) {
    const checked = validateStructured(entry, 'evidence', root);
    if (!checked.ok) return checked;
    out.push(checked.value);
  }
  return { ok: true, value: out };
}

/**
 * Issue #4354 PR1b (design §3.1, §4.4): an update that takes the destination away (`''` or `null`)
 * is refused from the input alone, whatever the stored row holds — a destination is replaced, never
 * removed. null: not a removal (`undefined`, not given, is not one either); the value then goes
 * through {@link validatePromoteTo} as the creation's does.
 */
export function destinationRemoval(raw: unknown): MemFieldError | null {
  return raw === '' || raw === null ? { code: 'invalid_promote_to', field: 'promoteTo', reason: 'destination_removal' } : null;
}

/**
 * A destination {@link validatePromoteTo} checked (Issue #4354 PR1b, codex P2-7): never empty, its
 * `path:` normalized and passed by `checkPromoteToPath`. The store's update takes only this, so a raw
 * string — the empty one, which would remove the destination, included — does not type-check there.
 */
export type CheckedPromoteTo = string & { readonly __checkedPromoteTo: unique symbol };

export function validatePromoteTo(raw: unknown, root: string | null): MemFieldResult<CheckedPromoteTo | null> {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  const checked = validateStructured(raw, 'promoteTo', root);
  if (!checked.ok) return checked;
  return { ok: true, value: checked.value as CheckedPromoteTo };
}

/** What a write of an item carries once checked. */
export interface MemCheckedFields {
  text: string;
  quote: string | null;
  quoteAt: number | null;
  evidence: string[];
  promoteTo: string | null;
}

/**
 * Every free field of one write, in a fixed order so the first refusal is stable.
 *
 * @param input - Fields as received; undefined means not given
 * @param root - Worktree root for `path:` references; null when there is none
 */
export function validateMemFields(
  kind: MemKind,
  input: { text?: unknown; quote?: unknown; quoteAt?: unknown; evidence?: unknown; promoteTo?: unknown },
  root: string | null,
  now: number = Date.now()
): MemFieldResult<MemCheckedFields> {
  const text = kind === 'now' ? validateNowText(input.text) : validateItemText(input.text);
  if (!text.ok) return text;
  if (kind === 'now' && text.value.length === 0) return fail('invalid_request', 'text');

  let quote: string | null = null;
  let quoteAt: number | null = null;
  const hasQuote = input.quote !== undefined && input.quote !== null;
  const hasQuoteAt = input.quoteAt !== undefined && input.quoteAt !== null;
  if (hasQuote !== hasQuoteAt) return fail('invalid_request', hasQuote ? 'quoteAt' : 'quote');
  if (hasQuote) {
    const q = validateQuote(input.quote);
    if (!q.ok) return q;
    const at = validateQuoteAt(input.quoteAt, now);
    if (!at.ok) return at;
    quote = q.value;
    quoteAt = at.value;
  }

  const evidence = validateEvidence(input.evidence, root);
  if (!evidence.ok) return evidence;
  const promoteTo = validatePromoteTo(input.promoteTo, root);
  if (!promoteTo.ok) return promoteTo;

  return {
    ok: true,
    value: { text: text.value, quote, quoteAt, evidence: evidence.value, promoteTo: promoteTo.value },
  };
}

// ---------------------------------------------------------------------------
// A decision's destination or expiry (Issue #4354 PR1c, design `mem-approval-4354.md` §3.1・§3.2)
// ---------------------------------------------------------------------------

/** The shortest a grant's expiry may be, from the write (design §3.1). */
export const MEM_GRANT_MIN_MS = 5 * 60 * 1000;
/** The longest a grant lives, from its creation: an update cannot push it further (D1, N1). */
export const MEM_GRANT_MAX_MS = 7 * 24 * 60 * 60 * 1000;

/** Why an expiry is refused (`invalid_close_when`). */
export type MemExpiryRefusal = 'expiry_out_of_range' | 'expiry_not_allowed';

/** Whether a stored condition is a marked expiry (`--expires-at`): an `at` with `expires: true`. */
export function isMarkedExpiry(closeWhen: MemCloseWhen | null): closeWhen is Extract<MemCloseWhen, { type: 'at' }> {
  // A finite time only (#4354 PR1c r2, codex P2-6): a stored `-1e999` reads as -Infinity, no expiry.
  return closeWhen !== null && closeWhen.type === 'at' && closeWhen.expires === true && Number.isFinite(closeWhen.epochMs);
}

/** A decision's row as {@link checkDecisionDestinationRule} reads it. */
export interface DecisionRuleRow {
  promoteTo: string | null;
  closeWhen: MemCloseWhen | null;
  createdAt: number;
}

/** The row after the write, and what the write sent. */
export interface DecisionRuleNext extends DecisionRuleRow {
  /** The write touches the destination, the condition or the expiry (a creation always does). */
  touchesRule: boolean;
  /** The write sends an expiry (`expiresAt`). */
  expiresAtGiven: boolean;
}

export type DecisionRuleRefusal =
  | { code: 'destination_required'; field: 'promoteTo'; reason?: undefined }
  | { code: 'invalid_close_when'; field: 'expiresAt'; reason: MemExpiryRefusal };

/**
 * The rule of a decision's destination (Issue #4354 PR1c, design §3.1, I7): `createMemItem` and
 * `updateMemItem` call it inside their transaction, on the row they read there, before anything is
 * written. Every entrance (CLI, API, the screen, the hand-off's application) reaches it through them.
 *
 * - A stored row is never refused for what it holds (I6): an update that does not touch the
 *   destination, the condition or the expiry is outside the rule.
 * - An expiry goes only to a decision stored with a marked one (`expiry_not_allowed`, N2): a grant,
 *   or a decision made with both a destination and an expiry.
 * - With a destination (after the write) it is taken, with or without an expiry.
 * - Without one, a marked expiry is needed (`destination_required` otherwise: no condition, an
 *   unmarked `at`, `issue`, `pr`, `branch`). An expiry sent here lies in
 *   `[now + 5 min, created_at + 7 days]` (`expiry_out_of_range`); a creation's `created_at` is `now`.
 *
 * @param prev - The stored row (in the transaction); null for a creation
 * @param next - The row after the write
 * @returns null when the write may go on; otherwise the refusal, nothing written
 */
export function checkDecisionDestinationRule(prev: DecisionRuleRow | null, next: DecisionRuleNext, now: number): DecisionRuleRefusal | null {
  if (prev !== null && !next.touchesRule) return null;
  if (prev !== null && next.expiresAtGiven && !isMarkedExpiry(prev.closeWhen)) {
    return { code: 'invalid_close_when', field: 'expiresAt', reason: 'expiry_not_allowed' };
  }
  if (next.promoteTo !== null) return null;
  if (!isMarkedExpiry(next.closeWhen)) return { code: 'destination_required', field: 'promoteTo' };
  if (!next.expiresAtGiven) return null;
  const ceiling = (prev ?? next).createdAt + MEM_GRANT_MAX_MS;
  if (next.closeWhen.epochMs < now + MEM_GRANT_MIN_MS || next.closeWhen.epochMs > ceiling) {
    return { code: 'invalid_close_when', field: 'expiresAt', reason: 'expiry_out_of_range' };
  }
  return null;
}
