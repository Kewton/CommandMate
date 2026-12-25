/**
 * Where a composer's draft (the text typed but not sent) is kept in `localStorage`.
 *
 * - **Split scope** (the worktree screen, PC and phone; Issue #728):
 *   `commandmate:draft-message:<worktreeId>:<splitIndex>` — the draft follows the pane.
 * - **Instance scope** (the `/sessions` tile; Issue #4419):
 *   `commandmate:draft-message:<worktreeId>:instance:<instanceId>` — the draft follows the
 *   instance the tile shows, so what is typed for one instance of a worktree never shows in
 *   another instance's composer (the tile switches instances in place).
 * - **Retarget tags** (Issue #4535 r7): the tags of the texts the send fence handed back into a draft,
 *   each naming the target its text was going to (see {@link RetargetTag}). They belong to that draft
 *   alone: no table is shared by the worktree.
 * - **One value** (Issue #4604 S13): a draft is kept as one value under one key, `<draftKey>:value` —
 *   `{"v":1,"text","tags","unknown","sendMark"}`: its text, its tags, its "unknown" and its #4503 mark
 *   change together with one `setItem` / `removeItem` ({@link writeRetarget}), so the store never holds
 *   a text without its marks. The keys of before (`<draftKey>` the text, `<draftKey>:retarget` the tags,
 *   `<draftKey>:send-unknown` the #4503 mark) are read while no value is stored, and folded into the
 *   value by the first write (the migration — the one exception to "one write on one key").
 *
 * @module lib/drafts/message-draft
 */

import { isSendOperationKey } from '@/types/send-operation-key';

/** localStorage key prefix for draft message persistence */
export const DRAFT_STORAGE_KEY_PREFIX = 'commandmate:draft-message:';

/** Which draft a composer keeps: its pane's (split) or its instance's. */
export type DraftScope = 'split' | 'instance';

/** Issue #728: Per-(worktree, split) draft key. */
export function getSplitDraftKey(worktreeId: string, splitIndex: number): string {
  return `${DRAFT_STORAGE_KEY_PREFIX}${worktreeId}:${splitIndex}`;
}

/** Issue #4419: Per-(worktree, instance) draft key. */
export function getInstanceDraftKey(worktreeId: string, instanceId: string): string {
  return `${DRAFT_STORAGE_KEY_PREFIX}${worktreeId}:instance:${instanceId}`;
}

/**
 * Issue #4604 S13 (記憶は値から): a listener hears the text and the marks the draft's value holds after the
 * write (`marks`: the value written, or what stayed when it could not be — with this page's mark), so the
 * composer showing the draft holds them as it holds the text.
 */
type DraftAppendListener = (text: string, marks?: RetargetStoreRead) => void;
const draftAppendListeners = new Map<string, Set<DraftAppendListener>>();

/**
 * Issue #4419: a mounted composer showing `key` hears text appended to that draft from elsewhere
 * (another `/sessions` tile of the same worktree handing a 409's text back to this instance), so its
 * state takes it in instead of overwriting it with the next keystroke's save. A `storage` event
 * does not fire in the document that wrote, hence this in-page channel. Returns the unsubscribe.
 */
export function subscribeDraftAppend(key: string, listener: DraftAppendListener): () => void {
  let listeners = draftAppendListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    draftAppendListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = draftAppendListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) draftAppendListeners.delete(key);
  };
}

/**
 * Issue #4419: put text back into a draft that is not on screen in the caller's composer (it shows
 * another instance), the way the composer takes an insert: appended after a blank line, or the
 * whole draft when it is empty. Composers showing that draft are told (see
 * {@link subscribeDraftAppend}). Best effort — `localStorage` may be unavailable.
 */
export function appendToStoredDraft(key: string, text: string): void {
  if (!text) return;
  // Issue #4604 S13: one write of the draft's value (its marks stay with it). The composers hear what the
  // value holds after it (a value over one that could not be read is "unknown" of a new generation).
  writeRetarget(key, { kind: 'append', text, tags: [] });
  const marks = heldMarksOf(key, readRetargetStore(key));
  draftAppendListeners.get(key)?.forEach((listener) => listener(text, marks));
}

/** Issue #4419: text added to a draft — the whole draft when it is empty, else after a blank line. */
export function appendDraftText(draft: string, text: string): string {
  return draft.trim() === '' ? text : `${draft}\n\n${text}`;
}

/** Issue #4535: a send's target — its instance and its tool (段 2 §3.2: both are compared). */
export interface RetargetTarget {
  instanceId: string;
  cliToolId: string;
}

/**
 * Issue #4535 r7 (INV-V2a, 設計書 §3.4.1): the tag of one text the send fence (#4534, 409
 * `SEND_TARGET_CHANGED` `not_sent`) handed back — made when it is handed back, naming the target the
 * text was going to. The composer the text goes into keeps it (state, and next to its draft); while
 * that composer's To is not `original`, it asks before sending (INV-V2c), whatever the draft holds;
 * only its own send lets the tag go (INV-V2b).
 */
export interface RetargetTag {
  id: string;
  original: RetargetTarget;
}

/** Issue #4535 r7 (INV-V2a): a fence's text and its tag — handed back as one value, never apart. */
export interface RetargetedText {
  text: string;
  tag: RetargetTag;
}

let retargetTagSeq = 0;

/** Issue #4535 r7: a new tag for a text handed back now (`crypto.randomUUID` is not on plain http). */
export function newRetargetTag(original: RetargetTarget): RetargetTag {
  retargetTagSeq += 1;
  const id = `${Date.now().toString(36)}-${retargetTagSeq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return { id, original: { instanceId: original.instanceId, cliToolId: original.cliToolId } };
}

/**
 * Issue #4535 r7: where a draft's {@link RetargetTag}s were kept before the one value (Issue #4604 S13) —
 * read while no value is stored, folded into the value by the first write.
 */
export function getRetargetTagKey(draftKey: string): string {
  return `${draftKey}:retarget`;
}

/** Issue #4604 S13: where a draft is kept — its text and its marks, one value under one key. */
export function getDraftValueKey(draftKey: string): string {
  return `${draftKey}:value`;
}

/** Issue #4503 (review P2-5): where a draft's send-unknown mark was kept before the one value. */
export function getSendUnknownMarkKey(draftKey: string): string {
  return `${draftKey}:send-unknown`;
}

function isRetargetTag(value: unknown): value is RetargetTag {
  if (typeof value !== 'object' || value === null) return false;
  const { id, original } = value as { id?: unknown; original?: unknown };
  if (typeof id !== 'string' || id === '' || typeof original !== 'object' || original === null) return false;
  const { instanceId, cliToolId } = original as { instanceId?: unknown; cliToolId?: unknown };
  return typeof instanceId === 'string' && typeof cliToolId === 'string';
}

/** Issue #4535 r7: a draft's stored tags. Best effort — `localStorage` may be unavailable or hold junk. */
export function readRetargetTags(draftKey: string): RetargetTag[] {
  // Issue #4604 S13: from the draft's value (an "unknown", junk or a store that throws reads as no tags).
  const marks = readRetargetStore(draftKey);
  if (marks.kind === 'list') return marks.tags;
  if (marks.kind !== 'junk') return [];
  // A list of before with an element of another shape: the rest are its tags (as it always read).
  try {
    if (window.localStorage.getItem(getDraftValueKey(draftKey)) !== null) return [];
    const raw = window.localStorage.getItem(getRetargetTagKey(draftKey));
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter(isRetargetTag) : [];
  } catch {
    return [];
  }
}

/** Issue #4607: a draft's stored tags, and whether the store could be read at all. */
export interface RetargetTagState {
  tags: RetargetTag[];
  /** False when the store could not be read (it threw, or holds what is not a list of tags). */
  known: boolean;
}

/**
 * Issue #4607 (INV-V2c'): the stored tags for the send's check. Unlike {@link readRetargetTags}
 * (junk reads as no tags), a store that throws or holds junk — broken JSON, not an array, an element
 * of another shape — is `known: false`, so the send asks. No key is no tags, known.
 */
export function readRetargetTagState(draftKey: string): RetargetTagState {
  // Issue #4604 S13: from the draft's value — the same answers as the `:retarget` key gave.
  const marks = readRetargetStore(draftKey);
  if (marks.kind === 'absent') return { tags: [], known: true };
  if (marks.kind === 'list') return { tags: marks.tags, known: true };
  return { tags: [], known: false };
}

/** `a` with the tags of `b` it does not have yet (by id), in order. */
export function mergeRetargetTags(a: readonly RetargetTag[], b: readonly RetargetTag[]): RetargetTag[] {
  const ids = new Set(a.map((tag) => tag.id));
  return [...a, ...b.filter((tag) => !ids.has(tag.id))];
}

/**
 * Issue #4535 r7 (INV-V2b): a composer sent its draft — the tags it held when it sent go from the store.
 * Only those (by id): a tag stored meanwhile, or another composer's, stays.
 * Issue #4604 (N-7・N-11): and the "unknown" generations its yes saw (`seen`, none when it was not
 * asked) — called even with no ids, so an asked send of a draft holding no tag lets them go too.
 */
export function releaseRetargetTags(draftKey: string, ids: readonly string[], seen: readonly string[] | null = null): void {
  if (ids.length === 0 && (seen === null || seen.length === 0)) return;
  writeRetarget(draftKey, { kind: 'release', ids, seen });
}

/*
 * ---------------------------------------------------------------------------------------------
 * Issue #4604 (設計書 §3.4.1): the one fail-closed road to a draft's store.
 *
 * Issue #4604 S13: the store of a draft is one value under `<draftKey>:value` — its text, its tags, its
 * "unknown" (the generation, or null) and its #4503 mark — written with one `setItem` / `removeItem`.
 * The marks part reads in the five shapes of {@link RetargetStoreRead}: "unknown" is kept only when the
 * tags could not be kept as a list (the store could not be read, or the value with the tags could not be
 * written); `readRetargetTagState` reads it `known: false` and every send of that draft asks;
 * `readRetargetTags` reads it as no tags. When not even the short value (the text, no tag, "unknown")
 * goes in, this page keeps it (`unstorable`, the key and its generation — no tag, no text): its composers
 * ask too. A generation is what a yes covers: a yes lets go only the generations its question saw (案 A').
 * ---------------------------------------------------------------------------------------------
 */

/** Issue #4604: what a draft's marks are, as the one road reads them (S13: the marks part of its one value). */
export type RetargetStoreRead =
  | { kind: 'absent' }
  | { kind: 'list'; tags: RetargetTag[] }
  | { kind: 'unknown'; generation: string; tags: RetargetTag[] }
  | { kind: 'junk' }
  | { kind: 'throws' };

/** Issue #4604: a value the road writes (`absent` removes the key). */
export type RetargetStoreValue = Extract<RetargetStoreRead, { kind: 'absent' | 'list' | 'unknown' }>;

/** Issue #4604: what the road is asked to do. */
export type RetargetOp =
  /** A tag for a text handed back, or the awaited road's 409 (`keepRetargetTag`). */
  | { kind: 'add'; tags: readonly RetargetTag[] }
  /** A composer writes back the tags it holds (the switch, `storage`, the debounced save). */
  | { kind: 'writeBack'; tags: readonly RetargetTag[] }
  /** A composer's own send went: the ids it held, the generations its question saw (null: not asked). */
  | { kind: 'release'; ids: readonly string[]; seen: readonly string[] | null }
  /**
   * Q2: a draft moved here from another key — what that key held, and its unstorable mark. S13: `text`,
   * the moved text (appended to this draft's, in the same write).
   */
  | { kind: 'moveIn'; from: RetargetStoreRead; fromUnstorable: string | null; text?: string }
  /** Q2: the `from` side of a move — only its text goes; its marks stay. */
  | { kind: 'moveOut' };

/** Issue #4503: an awaited send of a draft whose outcome is unknown — its text and the target it went to. */
export interface SendUnknownMark {
  text: string;
  target: string;
}

/**
 * Issue #4638: one entry of a draft's "did it arrive?" set (its value's `sendMark` column) — a send of
 * `text` to `target` ({@link sendUnknownMarkTarget}) whose outcome nobody knows. No `via`: the awaited
 * road's mark (#4503, at most one per draft); `via: 'pane'`: the PC split's optimistic send (the terminal
 * surface, at most {@link PANE_UNKNOWN_MARKS_MAX} per draft, the oldest going first).
 */
export interface SendUnknownEntry {
  text: string;
  target: string;
  via?: 'pane';
  /** Issue #4962: the keys of the sends this entry stands for (a pane entry only), when they are known. Not part of what makes two entries the same. */
  operationKeys?: string[];
}

/**
 * Issue #4638 S15 t3 (I-2′): the person's yes to sending again the text of the one "did it arrive?" item a
 * composer asked about — the draft `key` that holds it (its split's; another split's is read only), its
 * `text` and its `target`. Held by that composer only until the send it was given for is handed over (it
 * then goes with that send's row) or returns early; never kept anywhere else.
 */
export interface ConfirmedSendUnknown {
  key: string;
  text: string;
  target: string;
  /** Issue #4962: the item's keys, handed to the row (`resendOf`). Not part of what the yes is for (`key`, `text`, `target`). */
  operationKeys?: string[];
}

/**
 * Issue #4962 R3: whether every one of `keys` has arrived. No keys (absent or empty) is not "every".
 */
export function allKeysArrived(
  keys: readonly string[] | undefined,
  arrived: (key: string) => boolean,
): boolean {
  return keys !== undefined && keys.length > 0 && keys.every(arrived);
}

/** Issue #4638: what {@link writeSendUnknownMark} is asked to do to a draft's set. */
export type SendMarkChange =
  /** The awaited road's mark (null: it goes); the pane's entries stay. */
  | { set: SendUnknownMark | null }
  /** A pane entry comes in (the same one is one entry). */
  | { add: SendUnknownEntry }
  /**
   * A pane entry goes (it arrived) when every key of the stored entry is known: `known` is the keys
   * known to have arrived (or been answered). The comparison is here only — with the entry as stored
   * at this writing moment, never by the caller; an entry without keys goes as before.
   */
  | { release: SendUnknownEntry; known: readonly string[] }
  /** The person removes a pane entry (［消す］): it goes whatever keys it holds. */
  | { dismiss: SendUnknownEntry };

/** Issue #4638: the pane entries one draft holds at most (design §9 Q2: the oldest goes first). */
export const PANE_UNKNOWN_MARKS_MAX = 8;

/** Issue #4638: the target of an entry — the worktree and the instance (the composer's `previewKey`). */
export function sendUnknownMarkTarget(worktreeId: string, instance: string): string {
  return `${worktreeId}\u0000${instance}`;
}

/**
 * Issue #4604 S13: what {@link writeRetarget} is asked to do to a draft's one value — an op on its marks
 * ({@link RetargetOp}), or one of the composer's and the lib's writes of the whole value.
 */
export type DraftOp =
  | RetargetOp
  /**
   * A composer writes its draft (the debounced save, the switch): its text (null: the stored text stays),
   * and the marks it holds — its tags and the "unknown" generation it holds (they go in with the text).
   * `seen`: the composer read this draft (its restore did) — its text may go over a value that cannot be
   * read now, as "unknown"; without it, a value that cannot be read is not written over (it was not seen).
   * Issue #4877: `guard` — check the stored text against this page's known text before replacing it
   * (`known` skips the write on a collision; `known-append` writes the stored text followed by this
   * text, in the same read).
   */
  | {
      kind: 'save';
      text: string | null;
      tags: readonly RetargetTag[];
      unknown: string | null;
      seen?: boolean;
      guard?: 'known' | 'known-append' | 'band';
    }
  /**
   * A composer sent its draft: the text and the #4503 mark go; the marks its send lets go (as `release`).
   * Issue #4877: `guard: 'known'` skips the write on a collision (leaving the stored text and its marks).
   */
  | { kind: 'sent'; ids: readonly string[]; seen: readonly string[] | null; guard?: 'known' }
  /** A text appended to the draft (a fence's handed-back text with its tags, or the tile's 409 text). */
  | { kind: 'append'; text: string; tags: readonly RetargetTag[] }
  /** Issue #4503: the draft's send-unknown mark. Issue #4638: a change of its set (the awaited mark, a pane entry). */
  | { kind: 'sendMark'; change: SendMarkChange }
  /** The composer's restore: nothing changes — the keys of before are folded into the value, if any. */
  | { kind: 'restore' };

/** Issue #4604: what {@link nextRetarget} decides. */
export interface RetargetTransition {
  /** The value to write; null: write nothing. */
  next: RetargetStoreValue | null;
  /** After the write went in (or with nothing to write): whether this page's unstorable mark goes. */
  clearUnstorable: boolean;
  /** Whether a write that throws leaves the short "unknown" (and then this page's mark). */
  failClosed: boolean;
}


let retargetGenerationSeq = 0;

/** Issue #4604: a new generation of the "unknown" mark (the same make as a tag's id). */
export function newRetargetGeneration(): string {
  retargetGenerationSeq += 1;
  return `g-${Date.now().toString(36)}-${retargetGenerationSeq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Issue #4604: the storage the road uses (the page's `localStorage`, or a test's). */
export type RetargetStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Issue #4604: where this page keeps the keys whose "unknown" could not be stored (key → generation). */
const unstorableRetarget = new Map<string, string>();

/**
 * Issue #4877: the text this page last knew each draft to hold (key → text) — the one copy for the page,
 * like {@link unstorableRetarget}. It moves only through {@link adoptKnownDraftText}: the text the page
 * showed the person (restore, W7's O, the band's load, a recovery read) or the whole text the page wrote
 * (a replacement save, sent, moveOut, W2's appended text, the band's overwrite), and an append/moveIn
 * when this page knew the text it was appended to. A replacement write with a `guard` does not write
 * over a non-empty readable stored text different from it.
 */
const knownText = new Map<string, string>();

/** Issue #4877 r2 (INV-4'): why this page adopted a known text — the one list the static test pins. */
export type KnownDraftReason = 'write' | 'append' | 'restore' | 'recover' | 'show' | 'load';

/** Issue #4877 r2 (INV-4'): the one place `knownText` moves. */
export function adoptKnownDraftText(draftKey: string, text: string, reason: KnownDraftReason): void {
  void reason;
  knownText.set(draftKey, text);
}

/** Issue #4604: what the road works on — the defaults are the page's; a test gives its own. */
export interface RetargetEnv {
  storage?: RetargetStorage;
  unstorable?: Map<string, string>;
  newGeneration?: () => string;
  /**
   * Whether step 5 (this page's mark) is taken (default true). False for a road that, when nothing
   * could be stored, hands nothing back ({@link returnRetargetedText}): there is no text to mark.
   */
  markPage?: boolean;
  /**
   * Issue #4604 accept r1 (F2): called when the value could not be written and only the short "unknown"
   * went in (step 4) — the tags asked for are not in the store as asked (every reader asks, but the
   * person is told: `retargetPartiallyStored`). The return value stays `'unknown-stored'`.
   */
  onShortUnknown?: () => void;
  /**
   * Issue #4604 S13: filled by {@link writeRetarget} — `written`: the value now holds what was asked (its
   * text included; the short value counts, a write that threw and left the value as it was does not).
   * `marks`: the marks the draft's value holds after the call — the value written, or what stayed (and this
   * page's mark, as an "unknown") — what the composer that wrote holds from it (記憶は値から, S13).
   * Issue #4877: `conflict` — a guarded replacement write found a non-empty readable stored text the page
   * did not know (no write unless the op's guard appends); `conflictText` — that stored text;
   * `writtenText` — the text the value holds after an actual write; `noChange` — a guarded W2 had no
   * difference to add (success with no write); `sendMark` / `sendEntries` — the marks and "did it arrive?"
   * entries of the same read (for the composer's display).
   */
  outcome?: {
    written: boolean;
    marks?: RetargetStoreRead;
    conflict?: boolean;
    conflictText?: string;
    writtenText?: string;
    noChange?: boolean;
    sendMark?: SendUnknownMark | null;
    sendEntries?: SendUnknownEntry[];
  };
}

/** Issue #4604: this page's unstorable mark for `draftKey` (its generation), if any. */
export function readRetargetUnstorable(draftKey: string, env: RetargetEnv = {}): string | null {
  return (env.unstorable ?? unstorableRetarget).get(draftKey) ?? null;
}

/**
 * Issue #4604 S13 (記憶は値から): the marks a composer holds from `read` — the marks of `draftKey`'s value —
 * with this page's mark: while the value does not say "unknown" itself, this page's mark is held as its
 * "unknown" (the value could not take it).
 */
export function heldMarksOf(draftKey: string, read: RetargetStoreRead, env: RetargetEnv = {}): RetargetStoreRead {
  if (read.kind === 'unknown') return read;
  const page = readRetargetUnstorable(draftKey, env);
  return page === null ? read : { kind: 'unknown', generation: page, tags: tagsOf(read) };
}

/** Issue #4604: read a draft's marks in their five shapes (S13: the marks part of its one value). */
export function readRetargetStore(draftKey: string, env: RetargetEnv = {}): RetargetStoreRead {
  return readDraft(draftKey, env).marks;
}

/** Issue #4604 S13: what the store holds for a draft, read once. */
export interface DraftRead {
  /** The draft's text ('' when none, or when it could not be read). */
  text: string;
  /** False when the store could not be read (it threw): the text is not known. */
  textKnown: boolean;
  /** Its marks, in the five shapes. */
  marks: RetargetStoreRead;
  /** Its #4503 mark (the awaited road's entry). */
  sendMark: SendUnknownMark | null;
  /** Issue #4638: every entry of its "did it arrive?" set (the awaited mark, the pane's entries), in order. */
  sendEntries: SendUnknownEntry[];
  /** Whether the one value is stored (or a value that cannot be read). */
  value: boolean;
  /** The keys of before that hold something (read only while no value is stored; the next write folds them). */
  legacy: string[];
}

interface DraftValue {
  text: string;
  tags: RetargetTag[];
  unknown: string | null;
  /** Issue #4638: the `sendMark` column as a set (#4503's one mark is its awaited entry). */
  sendMark: SendUnknownEntry[];
}

const EMPTY_VALUE: DraftValue = { text: '', tags: [], unknown: null, sendMark: [] };

function parseSendUnknownMark(value: unknown): SendUnknownMark | null {
  if (typeof value !== 'object' || value === null) return null;
  const { text, target } = value as { text?: unknown; target?: unknown };
  return typeof text === 'string' && typeof target === 'string' ? { text, target } : null;
}

/** Issue #4962: the keys of a stored entry — those of the agreed shape, once each; none: undefined (the entry itself stays). */
function readEntryKeys(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const keys: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !isSendOperationKey(item) || keys.includes(item)) continue;
    keys.push(item);
  }
  return keys.length > 0 ? keys : undefined;
}

/** Issue #4638: one entry of the set's array (null: not one — the value is junk). */
function parseSendUnknownEntry(value: unknown): SendUnknownEntry | null {
  const mark = Array.isArray(value) ? null : parseSendUnknownMark(value);
  if (mark === null) return null;
  const { via, operationKeys } = value as { via?: unknown; operationKeys?: unknown };
  if (via === undefined) return mark;
  if (via !== 'pane') return null;
  const keys = readEntryKeys(operationKeys);
  return keys === undefined ? { ...mark, via: 'pane' } : { ...mark, via: 'pane', operationKeys: keys };
}

/**
 * Issue #4638: the `sendMark` column in its three shapes — null (no entry), one object (the awaited
 * road's mark, as #4503 wrote it), an array of entries. Null: not one of them (the value is junk).
 */
function parseSendMarkColumn(value: unknown): SendUnknownEntry[] | null {
  if (value === null) return [];
  if (!Array.isArray(value)) {
    const mark = parseSendUnknownMark(value);
    return mark === null ? null : [mark];
  }
  const entries: SendUnknownEntry[] = [];
  for (const item of value) {
    const entry = parseSendUnknownEntry(item);
    if (entry === null) return null;
    entries.push(entry);
  }
  return entries;
}

/**
 * Issue #4638: the column as it is written — no entry: null; the awaited road's one mark alone: the one
 * object of #4503 (the same string); anything else: the array of entries.
 */
function encodeSendMarkColumn(entries: readonly SendUnknownEntry[]): SendUnknownMark | SendUnknownEntry[] | null {
  if (entries.length === 0) return null;
  if (entries.length === 1 && entries[0]!.via === undefined) return { text: entries[0]!.text, target: entries[0]!.target };
  return entries.map((entry) => {
    if (entry.via !== 'pane') return { text: entry.text, target: entry.target };
    const keys = entry.operationKeys;
    return keys !== undefined && keys.length > 0
      ? { text: entry.text, target: entry.target, via: 'pane' as const, operationKeys: keys }
      : { text: entry.text, target: entry.target, via: 'pane' as const };
  });
}

const awaitedOf = (entries: readonly SendUnknownEntry[]): SendUnknownMark | null => {
  const found = entries.find((entry) => entry.via === undefined);
  return found === undefined ? null : { text: found.text, target: found.target };
};
const isPaneEntry = (entry: SendUnknownEntry): boolean => entry.via === 'pane';
const sameEntry = (a: SendUnknownEntry, b: SendUnknownEntry): boolean => a.text === b.text && a.target === b.target && a.via === b.via;

/**
 * Issue #4638 (design §3-2 (c)): the set after `change` — the awaited road holds at most one (a new one
 * replaces it, first in the set); the same pane entry is one (its keys add up, the earlier ones first);
 * at most {@link PANE_UNKNOWN_MARKS_MAX} pane entries (the oldest goes); a release lets a pane entry go
 * only when every key the stored entry holds is in `known` — the keys are compared here only, at the
 * writing moment, with the entry as stored now (no keys: as before). The awaited mark of the same text
 * is another road's. A dismiss lets the entry go without looking at its keys.
 */
function nextSendMarks(prev: readonly SendUnknownEntry[], change: SendMarkChange): SendUnknownEntry[] {
  if ('set' in change) {
    const panes = prev.filter(isPaneEntry);
    return change.set === null ? panes : [{ text: change.set.text, target: change.set.target }, ...panes];
  }
  if ('add' in change) {
    const addedKeys = readEntryKeys(change.add.operationKeys);
    const entry: SendUnknownEntry = {
      text: change.add.text,
      target: change.add.target,
      via: 'pane',
      ...(addedKeys !== undefined ? { operationKeys: addedKeys } : {}),
    };
    const at = prev.findIndex((cur) => sameEntry(cur, entry));
    if (at !== -1) {
      if (addedKeys === undefined) return [...prev];
      const existing = prev[at]!.operationKeys ?? [];
      const keys = readEntryKeys([...existing, ...addedKeys]);
      if (keys === undefined) return [...prev];
      const next = [...prev];
      next[at] = { ...prev[at]!, operationKeys: keys };
      return next;
    }
    const next = [...prev, entry];
    const panes = next.filter(isPaneEntry);
    if (panes.length <= PANE_UNKNOWN_MARKS_MAX) return next;
    const oldest = panes[0]!;
    return next.filter((cur) => cur !== oldest);
  }
  if ('dismiss' in change) {
    const gone: SendUnknownEntry = { text: change.dismiss.text, target: change.dismiss.target, via: 'pane' };
    return prev.filter((cur) => !sameEntry(cur, gone));
  }
  const gone: SendUnknownEntry = { text: change.release.text, target: change.release.target, via: 'pane' };
  const known = new Set(change.known ?? []);
  return prev.filter((cur) => {
    if (!sameEntry(cur, gone)) return true;
    if (cur.operationKeys === undefined || cur.operationKeys.length === 0) return false;
    return !allKeysArrived(cur.operationKeys, (key) => known.has(key));
  });
}

/** Issue #4604 S13: a raw `<draftKey>:value`, or null when it is not one (junk). */
function parseDraftValue(raw: string): DraftValue | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const { v, text, tags, unknown, sendMark } = parsed as { v?: unknown; text?: unknown; tags?: unknown; unknown?: unknown; sendMark?: unknown };
  if (v !== 1 || typeof text !== 'string' || !Array.isArray(tags) || !tags.every(isRetargetTag)) return null;
  if (unknown !== null && (typeof unknown !== 'string' || unknown === '')) return null;
  const entries = parseSendMarkColumn(sendMark);
  if (entries === null) return null;
  return { text, tags, unknown, sendMark: entries };
}

function marksOfValue(value: DraftValue): RetargetStoreRead {
  if (value.unknown !== null) return { kind: 'unknown', generation: value.unknown, tags: value.tags };
  return value.tags.length > 0 ? { kind: 'list', tags: value.tags } : { kind: 'absent' };
}

function encodeDraftValue(value: DraftValue): string {
  return JSON.stringify({ v: 1, text: value.text, tags: value.tags, unknown: value.unknown, sendMark: encodeSendMarkColumn(value.sendMark) });
}

const isEmptyValue = (value: DraftValue): boolean =>
  value.text === '' && value.tags.length === 0 && value.unknown === null && value.sendMark.length === 0;

/**
 * Issue #4604 S13 (accept r1c F1): the marks of a raw `<draftKey>:value` (a `StorageEvent`'s `newValue`:
 * null is `absent`, a value that is not one is `junk`).
 */
export function parseDraftValueMarks(raw: string | null): RetargetStoreRead {
  if (raw === null) return { kind: 'absent' };
  const value = parseDraftValue(raw);
  return value === null ? { kind: 'junk' } : marksOfValue(value);
}

function storageOf(env: RetargetEnv): RetargetStorage {
  try {
    return env.storage ?? window.localStorage;
  } catch {
    // No storage at all: every call throws (this page keeps what it must).
    const unavailable = (): never => {
      throw new Error('localStorage unavailable');
    };
    return { getItem: unavailable, setItem: unavailable, removeItem: unavailable };
  }
}

/**
 * Issue #4604 S13: read a draft once — its one value (one `getItem`), or, while none is stored, the keys
 * of before (its text, its `:retarget`, its `:send-unknown`) as one value would hold them.
 */
export function readDraft(draftKey: string, env: RetargetEnv = {}): DraftRead {
  const storage = storageOf(env);
  let raw: string | null;
  try {
    raw = storage.getItem(getDraftValueKey(draftKey));
  } catch {
    return { text: '', textKnown: false, marks: { kind: 'throws' }, sendMark: null, sendEntries: [], value: true, legacy: [] };
  }
  if (raw !== null) {
    const value = parseDraftValue(raw);
    if (value === null) return { text: '', textKnown: true, marks: { kind: 'junk' }, sendMark: null, sendEntries: [], value: true, legacy: [] };
    return { text: value.text, textKnown: true, marks: marksOfValue(value), sendMark: awaitedOf(value.sendMark), sendEntries: value.sendMark, value: true, legacy: [] };
  }
  const legacy: string[] = [];
  let text = '';
  let textKnown = true;
  try {
    const stored = storage.getItem(draftKey);
    if (stored !== null) {
      legacy.push(draftKey);
      text = stored;
    }
  } catch {
    textKnown = false;
  }
  let marks: RetargetStoreRead;
  const tagKey = getRetargetTagKey(draftKey);
  try {
    const stored = storage.getItem(tagKey);
    if (stored !== null) legacy.push(tagKey);
    marks = parseRetargetStore(stored);
  } catch {
    // Unreadable: it may be there — the next write folds it as "unknown" and lets the key go.
    marks = { kind: 'throws' };
    legacy.push(tagKey);
  }
  let sendMark: SendUnknownMark | null = null;
  const markKey = getSendUnknownMarkKey(draftKey);
  try {
    const stored = storage.getItem(markKey);
    if (stored !== null) {
      legacy.push(markKey);
      try {
        sendMark = parseSendUnknownMark(JSON.parse(stored));
      } catch {
        sendMark = null;
      }
    }
  } catch {
    /* no mark known */
  }
  return { text, textKnown, marks, sendMark, sendEntries: sendMark === null ? [] : [sendMark], value: false, legacy };
}

/** Issue #4503: a draft's send-unknown mark (from its value) — the awaited road's entry. */
export function readSendUnknownMark(draftKey: string): SendUnknownMark | null {
  return readDraft(draftKey).sendMark;
}

/** Issue #4638: the pane entries of a draft's "did it arrive?" set (from its value), in order. */
export function readPaneUnknownMarks(draftKey: string): SendUnknownEntry[] {
  return readDraft(draftKey).sendEntries.filter(isPaneEntry);
}

/**
 * Issue #4638 (design §3-2 (d)): a composer showing `draftKey` hears every write of its "did it arrive?"
 * set — the entries the value holds after it, and its marks (記憶は値から). Returns the unsubscribe.
 */
type SendMarkListener = (entries: readonly SendUnknownEntry[], marks?: RetargetStoreRead) => void;
const sendMarkListeners = new Map<string, Set<SendMarkListener>>();
export function subscribeSendMark(draftKey: string, listener: SendMarkListener): () => void {
  let listeners = sendMarkListeners.get(draftKey);
  if (!listeners) {
    listeners = new Set();
    sendMarkListeners.set(draftKey, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = sendMarkListeners.get(draftKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) sendMarkListeners.delete(draftKey);
  };
}

const isSendMarkChange = (value: SendMarkChange | SendUnknownMark): value is SendMarkChange =>
  'set' in value || 'add' in value || 'release' in value || 'dismiss' in value;

/**
 * Issue #4503: set (or let go, null) a draft's send-unknown mark — one write of its value. Issue #4604 S13:
 * returns the marks the value holds after it (a mark written over a value that could not be read makes it
 * "unknown" of a new generation — the composer holds it: 記憶は値から).
 * Issue #4638: a change of the draft's set ({@link SendMarkChange}; the call of before, `(key, mark | null)`,
 * is `{ set: mark }`). The composers showing the draft hear the entries the value holds after it — also when
 * nothing was written (the value already held it: a composer drawn again since still takes it).
 */
export function writeSendUnknownMark(draftKey: string, change: SendMarkChange | SendUnknownMark | null): RetargetStoreRead {
  const asked: SendMarkChange = change === null ? { set: null } : isSendMarkChange(change) ? change : { set: change };
  const outcome: NonNullable<RetargetEnv['outcome']> = { written: false };
  writeRetarget(draftKey, { kind: 'sendMark', change: asked }, { outcome });
  const marks = outcome.marks ?? heldMarksOf(draftKey, readRetargetStore(draftKey));
  const entries = readDraft(draftKey).sendEntries;
  sendMarkListeners.get(draftKey)?.forEach((listener) => listener(entries, marks));
  return marks;
}

/**
 * Issue #4604 accept r1c (F1): a raw `<draftKey>:retarget` value in the shapes {@link readRetargetStore}
 * reads (a `StorageEvent`'s `newValue`: null is `absent`).
 */
export function parseRetargetStore(raw: string | null): RetargetStoreRead {
  if (raw === null) return { kind: 'absent' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'junk' };
  }
  if (Array.isArray(parsed)) return parsed.every(isRetargetTag) ? { kind: 'list', tags: parsed } : { kind: 'junk' };
  if (typeof parsed === 'object' && parsed !== null) {
    const { unknown, tags } = parsed as { unknown?: unknown; tags?: unknown };
    if (typeof unknown === 'string' && unknown !== '' && Array.isArray(tags) && tags.every(isRetargetTag)) {
      return { kind: 'unknown', generation: unknown, tags };
    }
  }
  return { kind: 'junk' };
}

const tagsOf = (read: RetargetStoreRead): RetargetTag[] => (read.kind === 'list' || read.kind === 'unknown' ? read.tags : []);

/**
 * Issue #4604 (設計書 §3.4.1, the table): the next marks of a draft (S13: the marks part of its one value) — a pure function.
 * `unstorable` is this page's mark for the key (its generation); `newGeneration` makes one when the
 * table says "a new generation" (called only then, in the table's order).
 *
 * "Ask" never turns into "do not ask" here except on a composer's own send that was asked (`release`
 * with the generations its question saw, and the ids it held): no other op, failure or order does.
 */
export function nextRetarget(
  prev: RetargetStoreRead,
  op: RetargetOp,
  unstorable: string | null,
  newGeneration: () => string,
): RetargetTransition {
  const keep = (next: RetargetStoreValue | null, clearUnstorable = false, failClosed = true): RetargetTransition => ({ next, clearUnstorable, failClosed });
  switch (op.kind) {
    case 'add':
    case 'writeBack': {
      if (op.tags.length === 0) return keep(null, false, false);
      if (prev.kind === 'absent' || prev.kind === 'list') {
        const tags = mergeRetargetTags(tagsOf(prev), op.tags);
        // N-1: while this page holds the key's unstorable mark, the tags go in as its "unknown".
        if (unstorable === null) return keep({ kind: 'list', tags });
        return keep({ kind: 'unknown', generation: unstorable, tags }, true);
      }
      if (prev.kind === 'unknown') {
        const tags = mergeRetargetTags(prev.tags, op.tags);
        if (unstorable !== null && unstorable !== prev.generation) {
          // #4616 (review r2 P2-1): a write-back of the marks a composer holds keeps the store's generation and
          // puts this page's mark into it (it goes once written) — else each save would turn the generation
          // over and another tab's yes would never cover. A tag that comes in (`add`) takes a new one.
          if (op.kind === 'writeBack') return keep({ kind: 'unknown', generation: prev.generation, tags }, true);
          return keep({ kind: 'unknown', generation: newGeneration(), tags });
        }
        return keep({ kind: 'unknown', generation: prev.generation, tags }, unstorable === prev.generation);
      }
      // junk / throws (V2-A・N-10): what was there cannot be read — "unknown", never a list over it.
      return keep({ kind: 'unknown', generation: newGeneration(), tags: [...op.tags] });
    }
    case 'release': {
      const gone = new Set(op.ids);
      const seen = op.seen;
      const sawUnstorable = unstorable !== null && seen !== null && seen.includes(unstorable);
      if (prev.kind === 'list') {
        const left = prev.tags.filter((tag) => !gone.has(tag.id));
        return keep(left.length > 0 ? { kind: 'list', tags: left } : { kind: 'absent' }, sawUnstorable, false);
      }
      if (prev.kind === 'unknown') {
        const left = prev.tags.filter((tag) => !gone.has(tag.id));
        if (seen !== null && seen.includes(prev.generation)) {
          return keep(left.length > 0 ? { kind: 'list', tags: left } : { kind: 'absent' }, sawUnstorable, false);
        }
        // N-7: an "unknown" born after the question is not covered by its yes.
        return keep({ kind: 'unknown', generation: prev.generation, tags: left }, sawUnstorable, false);
      }
      if (prev.kind === 'absent') return keep(null, sawUnstorable, false);
      // junk / throws: what cannot be read is not let go (the next send asks again).
      return keep(null, false, false);
    }
    case 'moveIn': {
      const fromTags = tagsOf(op.from);
      if (op.from.kind === 'list' && op.fromUnstorable === null) {
        return nextRetarget(prev, { kind: 'add', tags: fromTags }, unstorable, newGeneration);
      }
      // N-4: "unknown" moves too (an unreadable, an "unknown", a draft with no list, or this page's mark).
      return keep({ kind: 'unknown', generation: newGeneration(), tags: mergeRetargetTags(tagsOf(prev), fromTags) });
    }
    case 'moveOut':
      // v4.3 (M-1): the text goes, the marks stay — a composer still showing the text may write it back.
      return keep(null, false, false);
  }
}

/** Issue #4604: what the road did — the value went in, an "unknown" went in, or only this page holds it. */
export type RetargetWriteResult = 'stored' | 'unknown-stored' | 'unstored';

/** Issue #4604 S13: the op on the marks part of a {@link DraftOp} (null: the marks stay as they are). */
function marksOpOf(op: DraftOp): RetargetOp | null {
  switch (op.kind) {
    case 'save':
      return { kind: 'writeBack', tags: op.tags };
    case 'sent':
      return { kind: 'release', ids: op.ids, seen: op.seen };
    case 'append':
      return { kind: 'add', tags: op.tags };
    case 'sendMark':
    case 'restore':
      return null;
    default:
      return op;
  }
}

/** The marks part of a value from what {@link nextRetarget} decided. */
function marksPart(next: RetargetStoreValue): Pick<DraftValue, 'tags' | 'unknown'> {
  if (next.kind === 'absent') return { tags: [], unknown: null };
  if (next.kind === 'list') return { tags: next.tags, unknown: null };
  return { tags: next.tags, unknown: next.generation };
}

/**
 * Issue #4604 (設計書 §3.4.1): the one road to a draft's store — nothing else calls `setItem` or
 * `removeItem` on it. Issue #4604 S13: the store is one value (`<draftKey>:value`), so every op is one
 * write: (1) read the value once, (2) the next value — its marks by {@link nextRetarget}, its text and its
 * #4503 mark by the op — (3) write it (an empty value removes the key; a value equal to the stored one is
 * not written again unless the marks' table asks for a write — §3.4.1), (4) if that throws and the marks
 * were to change, the short value (the text and the #4503 mark kept, no tag, "unknown": for a write-back
 * of the marks a composer holds — a save, a switch — the store's generation when it says "unknown" already,
 * so the yes to a question that saw it still covers it — #4616 受入 1 —; else a new one), (5) if that throws
 * too, this page's mark (a new generation): `'unstored'` — another tab, or this page after a reload, cannot
 * know. A release or a move's `from` side does not take steps 4・5 (letting go never adds an "ask"). What
 * could not be read is never written over as known: it becomes "unknown".
 * While no value is stored, the keys of before are read and folded in: the value goes in first, then they
 * go (the migration — the one exception to one write; a remove that throws leaves them, the value is read;
 * the text key goes first, and the marks' keys only once it went — c P2-3). A send or a move's `from` side
 * whose value (the marks left, no text) does not fit lets the text of before go alone: its marks stay under
 * their keys of before (no text is left without them, and the sent text does not come back — c P2-2).
 * `env.outcome.written` says whether the value now holds what was asked (the text included);
 * `env.outcome.marks` what its marks are after the call (the composer that wrote holds them: 記憶は値から).
 */
export function writeRetarget(draftKey: string, op: DraftOp, env: RetargetEnv = {}): RetargetWriteResult {
  const unstorable = env.unstorable ?? unstorableRetarget;
  const newGeneration = env.newGeneration ?? newRetargetGeneration;
  const storage = storageOf(env);
  const outcome: NonNullable<RetargetEnv['outcome']> = env.outcome ?? { written: false };
  outcome.written = false;
  outcome.conflict = false;
  outcome.conflictText = undefined;
  outcome.writtenText = undefined;
  outcome.noChange = false;
  const prev = readDraft(draftKey, { storage });
  /** The marks after the call (`read`: what the value holds), with this page's mark. */
  const after = (read: RetargetStoreRead): void => {
    outcome.marks = heldMarksOf(draftKey, read, { unstorable });
  };
  after(prev.marks);
  outcome.sendMark = prev.sendMark;
  outcome.sendEntries = prev.sendEntries;
  // Issue #4877: a guarded replacement write checks the stored text against the one text this page knows
  // (read in this same call). A non-empty readable stored text that differs is a collision: no write,
  // unless the guard appends this composer's text after the stored one (W2). Issue #4877 r3: the band's
  // guard (`band`) decides the band's keep/close and the write in this same read: an unreadable or
  // non-empty stored text keeps the band (no write); a readable empty store lets the write go (INV-3).
  const known = knownText.get(draftKey);
  const guard = op.kind === 'save' || op.kind === 'sent' ? op.guard : undefined;
  const bandGuard = op.kind === 'save' && guard === 'band';
  const conflict = bandGuard
    ? !prev.textKnown || prev.text !== ''
    : guard !== undefined &&
      prev.textKnown &&
      prev.text !== '' &&
      known !== undefined &&
      prev.text !== known &&
      (op.kind === 'sent' || (op.kind === 'save' && op.text !== null));
  const appendOnConflict = conflict && op.kind === 'save' && guard === 'known-append' && op.text !== null;
  let conflictAdded = '';
  let conflictAsIs = false;
  if (conflict) {
    outcome.conflict = true;
    outcome.conflictText = prev.text;
    outcome.sendMark = prev.sendMark;
    outcome.sendEntries = prev.sendEntries;
    if (appendOnConflict && op.kind === 'save' && op.text !== null) {
      // Issue #4877 r4 (INV-8' PM decision):
      // (i) typed includes the current stored text anywhere (no boundary; prev.text empty is not (i)) → write typed as it is;
      // (ii) typed starts with known at a boundary (known === '', known ends with whitespace/newline, end, or
      //      whitespace right after known) → add only the difference after known;
      // (iii) otherwise → add the whole typed text (never lose the person's text).
      const typed = op.text;
      const containsStored = prev.text !== '' && typed.includes(prev.text);
      if (containsStored) {
        conflictAsIs = true;
      } else if (known !== undefined && typed.startsWith(known)) {
        const boundary =
          known === '' ||
          /\s$/.test(known) ||
          typed.length === known.length ||
          /\s/.test(typed[known.length]!);
        conflictAdded = boundary ? typed.slice(known.length).trimStart() : typed;
      } else {
        conflictAdded = typed;
      }
      if (!conflictAsIs && conflictAdded === '') {
        // Nothing this page added: success with no write (not a write failure — Issue #4877 r3 Y7).
        outcome.written = false;
        outcome.noChange = true;
        after(prev.marks);
        return 'stored';
      }
    } else {
      outcome.written = false;
      after(prev.marks);
      return 'stored';
    }
  }
  const valueKey = getDraftValueKey(draftKey);
  const marksOp = marksOpOf(op);
  const transition = marksOp === null ? null : nextRetarget(prev.marks, marksOp, unstorable.get(draftKey) ?? null, newGeneration);
  const unreadable = prev.marks.kind === 'junk' || prev.marks.kind === 'throws';
  const prevMarks = marksOfStore(prev.marks);
  let marks = transition !== null && transition.next !== null ? marksPart(transition.next) : prevMarks;
  // The composer's held "unknown" goes in with its text (another tab's send may have let it go).
  if (op.kind === 'save' && op.unknown !== null && marks.unknown === null) marks = { tags: marks.tags, unknown: op.unknown };
  let text =
    op.kind === 'sent' || op.kind === 'moveOut'
      ? ''
      : op.kind === 'save'
        ? op.text ?? prev.text
        : op.kind === 'append'
          ? appendDraftText(prev.text, op.text)
          : op.kind === 'moveIn' && op.text
            ? appendDraftText(prev.text, op.text)
            : prev.text;
  const prevSendMarks = prev.sendEntries;
  if (appendOnConflict && op.kind === 'save' && op.text !== null) {
    text = conflictAsIs ? op.text : appendDraftText(prev.text, conflictAdded);
  }
  // Issue #4638: a send lets go the awaited road's mark (the text it was) — the pane's entries stay
  // (they wait for their own delivery, A → B → A).
  const sendMark =
    op.kind === 'sent' ? prevSendMarks.filter(isPaneEntry) : op.kind === 'sendMark' ? nextSendMarks(prevSendMarks, op.change) : prevSendMarks;
  // Whether anything is asked to change (a marks op whose table writes nothing, over what cannot be read
  // too, writes nothing: junk is never let go).
  const asked =
    (transition !== null && transition.next !== null) ||
    text !== prev.text ||
    JSON.stringify(encodeSendMarkColumn(sendMark)) !== JSON.stringify(encodeSendMarkColumn(prevSendMarks)) ||
    (op.kind === 'restore' && prev.legacy.length > 0);
  // What could not be read is not written over as known (V2-A・N-10): "unknown" of a new generation.
  if (asked && unreadable && marks.unknown === null) marks = { tags: marks.tags, unknown: newGeneration() };
  const next: DraftValue = { text, tags: marks.tags, unknown: marks.unknown, sendMark };
  const prevValue: DraftValue = { text: prev.text, tags: prevMarks.tags, unknown: prevMarks.unknown, sendMark: prevSendMarks };
  const marksChange = unreadable || JSON.stringify([next.tags, next.unknown]) !== JSON.stringify([prevValue.tags, prevValue.unknown]);
  const told = (): RetargetWriteResult => (next.unknown !== null || unstorable.has(draftKey) ? 'unknown-stored' : 'stored');
  /** Issue #4877 r2 (INV-4'): the known text for writeRetarget's successful write (only the whole or an append). */
  const adoptWritten = (writtenText: string): void => {
    let added: string | null = null;
    if (op.kind === 'append') added = op.text;
    else if (op.kind === 'moveIn' && op.text) added = op.text;
    if (added !== null && added !== '') {
      if (known !== undefined) adoptKnownDraftText(draftKey, appendDraftText(known, added), 'append');
      return;
    }
    if (op.kind === 'sent' || op.kind === 'moveOut' || (op.kind === 'save' && (op.text !== null || appendOnConflict))) {
      adoptKnownDraftText(draftKey, writtenText, 'write');
    }
  };
  /**
   * The migration: the keys of before go once the value holds what they held (`strict`: they are the
   * write itself — the value is empty and none is stored —, so one that cannot go is a write that failed).
   */
  const foldLegacy = (strict: boolean, textOnly = false) => {
    const keep = (error: unknown) => {
      if (strict) throw error;
    };
    if (prev.legacy.includes(draftKey)) {
      try {
        storage.removeItem(draftKey);
      } catch (error) {
        keep(error);
        // c P2-3: the text of before stays — so do its marks (a text is never left without them).
        return;
      }
    }
    if (textOnly) return;
    if (prev.legacy.includes(getRetargetTagKey(draftKey))) {
      try {
        storage.removeItem(getRetargetTagKey(draftKey));
      } catch (error) {
        keep(error);
      }
    }
    if (prev.legacy.includes(getSendUnknownMarkKey(draftKey))) {
      try {
        storage.removeItem(getSendUnknownMarkKey(draftKey));
      } catch (error) {
        keep(error);
      }
    }
  };
  const marksWrite = transition !== null && transition.next !== null;
  if (!asked || (!marksWrite && !unreadable && prev.legacy.length === 0 && encodeDraftValue(next) === encodeDraftValue(prev.value ? prevValue : EMPTY_VALUE))) {
    // Nothing changes: nothing is written.
    if (transition?.clearUnstorable) unstorable.delete(draftKey);
    outcome.written = true;
    adoptWritten(next.text);
    after(prev.marks);
    return unreadable || prev.marks.kind === 'unknown' || unstorable.has(draftKey) ? 'unknown-stored' : 'stored';
  }
  if (!prev.textKnown && !(op.kind === 'save' && op.seen === true && op.text !== null)) {
    // The draft itself could not be read: nothing is written over it (its text would go unseen — a text
    // is never let go silently), but by the save of a composer that read it (its text is what it saw, and
    // more). An "ask" the op was to add stays on this page (step 5).
    if (marksWrite && transition !== null && transition.failClosed) {
      if (env.markPage !== false) unstorable.set(draftKey, newGeneration());
      after(prev.marks);
      return 'unstored';
    }
    return 'unknown-stored';
  }
  try {
    if (isEmptyValue(next)) {
      if (prev.value) storage.removeItem(valueKey);
      foldLegacy(!prev.value);
    } else {
      storage.setItem(valueKey, encodeDraftValue(next));
      foldLegacy(false);
    }
    if (transition?.clearUnstorable) unstorable.delete(draftKey);
    outcome.written = true;
    outcome.writtenText = next.text;
    adoptWritten(next.text);
    after(marksOfValue(next));
    return told();
  } catch {
    if (!prev.value && text === '' && prev.text !== '') {
      // c P2-2: a send (or a move's `from` side) over the keys of before whose value does not fit — the text
      // of before goes alone; its marks stay under their keys (no text left without them, none sent again).
      try {
        foldLegacy(true, true);
      } catch {
        /* it stays: the text and its marks of before, as they were */
      }
    }
    // A text (or #4503 mark) that does not fit: the value stays as it was, its marks with it.
    if (!marksWrite && !marksChange) return unreadable || prev.marks.kind === 'unknown' || unstorable.has(draftKey) ? 'unknown-stored' : 'stored';
    if (transition !== null && transition.next !== null && !transition.failClosed) return 'unstored';
  }
  try {
    // #4616 受入 1: a write-back of the marks a composer holds (a save, a switch) adds nothing the store's
    // "unknown" has not covered — its generation stays (a yes to a question that saw it still covers it).
    // A text or a tag that comes into the draft (an append, an add, a move) takes a new one (N-7).
    const generation = prev.marks.kind === 'unknown' && (op.kind === 'save' || op.kind === 'writeBack') ? prev.marks.generation : newGeneration();
    storage.setItem(valueKey, encodeDraftValue({ text, tags: [], unknown: generation, sendMark }));
    foldLegacy(false);
    outcome.written = true;
    outcome.writtenText = text;
    adoptWritten(text);
    after({ kind: 'unknown', generation, tags: [] });
    env.onShortUnknown?.();
    return 'unknown-stored';
  } catch {
    if (env.markPage !== false) unstorable.set(draftKey, newGeneration());
    after(prev.marks);
    return 'unstored';
  }
}

/** The marks of a store read as a value holds them (what cannot be read holds none here: see the road). */
function marksOfStore(read: RetargetStoreRead): Pick<DraftValue, 'tags' | 'unknown'> {
  if (read.kind === 'list') return { tags: read.tags, unknown: null };
  if (read.kind === 'unknown') return { tags: read.tags, unknown: read.generation };
  return { tags: [], unknown: null };
}

/** Issue #4604: what the send's check decides, and what its question saw (the yes covers only that). */
export interface RetargetDecision {
  /** Whether this send asks first. */
  ask: boolean;
  /** Whether the draft's tags are not known (unreadable, "unknown", this page's mark): its yes is for one send. */
  unknown: boolean;
  /** The first tag whose original target is not the To (null when none, or not known). */
  original: RetargetTarget | null;
  /** The ids of the tags looked at (this composer's ∪ the stored ones). */
  ids: string[];
  /** The generations of the "unknown" marks looked at (the store's, this page's). */
  seen: string[];
}

/**
 * Issue #4604 (設計書 §3.2「聞く」): whether a send of the draft whose store reads `stored` (and whose
 * composer holds `held`) to `current` asks — a store it cannot read, an "unknown", this page's mark
 * (`unstorable`), or a tag whose original target is not `current`.
 * r3 (P1-2): `heldUnknown` — the "unknown" generation the composer restored the text under and still
 * holds (another tab's send may have let it go from the store): it asks, as a held tag does.
 */
export function decideRetarget(
  stored: RetargetStoreRead,
  held: readonly RetargetTag[],
  unstorable: string | null,
  current: RetargetTarget,
  heldUnknown: string | null = null,
): RetargetDecision {
  const tags = mergeRetargetTags(held, tagsOf(stored));
  const changed = tags.find((tag) => tag.original.instanceId !== current.instanceId || tag.original.cliToolId !== current.cliToolId);
  const seen: string[] = [];
  if (stored.kind === 'unknown') seen.push(stored.generation);
  if (unstorable !== null && !seen.includes(unstorable)) seen.push(unstorable);
  if (heldUnknown !== null && !seen.includes(heldUnknown)) seen.push(heldUnknown);
  const unknown = stored.kind === 'throws' || stored.kind === 'junk' || stored.kind === 'unknown' || unstorable !== null || heldUnknown !== null;
  return { ask: unknown || changed !== undefined, unknown, original: changed?.original ?? null, ids: tags.map((tag) => tag.id), seen };
}

/**
 * Issue #4604 r3 (P1-1, 案 A'): whether a yes — the ids and the "unknown" generations its question
 * showed — covers `decision` now: every id and every generation the check sees now was shown by that
 * question. A mark born after the question (a text handed back into the same generation, a new
 * generation) is not covered: the send asks again.
 */
export function retargetYesCovers(
  yes: { ids: readonly string[]; seen: readonly string[] },
  decision: Pick<RetargetDecision, 'ids' | 'seen'>,
): boolean {
  return decision.ids.every((id) => yes.ids.includes(id)) && decision.seen.every((generation) => yes.seen.includes(generation));
}

/** Issue #4606 r3 (P1-6): what {@link moveDraft} did — moved, nothing to move, or could not move it. */
export type MoveDraftResult = 'moved' | 'nothing' | 'failed';

/**
 * Issue #4604 (Q2, 設計書 §3.6): move the draft `from` into `to` (the tile's instance went from the
 * roster and it fell back to another). Its marks (`moveIn`: an "unknown" moves as one) and its text —
 * appended to `to`'s, never over it — go into `to`'s value in one write (S13), and the composers showing
 * `to` hear it; then `from`'s text goes (`moveOut`: its marks stay). Nothing moves when `to` cannot take
 * it (§1.10 決め 4: `from` is let go only once `to` holds it).
 * r3 (P1-6): `'failed'` when there was a text and it could not be moved (it stays under `from`) — the
 * caller says so; `'nothing'` when there was no text to move. S13 (c P2-2): `'failed'` too when `from`'s
 * text could not go once `to` held it (the text is under both: it was not moved).
 * S13 (記憶は値から, c P1-1): the composers showing `to` hear the text with the marks `to`'s value holds
 * after the write, and hold them.
 */
export function moveDraft(from: string, to: string): MoveDraftResult {
  if (from === to) return 'nothing';
  // Issue #4604 S13: one read of `from`; `to` takes the marks and the text in one write; `from`'s text goes
  // only once `to` holds it (its marks stay) — a `to` that cannot take it leaves `from` as it was.
  const source = readDraft(from);
  if (!source.textKnown) return 'failed';
  const text = source.text;
  if (text.trim() === '') return 'nothing';
  const outcome: NonNullable<RetargetEnv['outcome']> = { written: false };
  writeRetarget(to, { kind: 'moveIn', from: source.marks, fromUnstorable: readRetargetUnstorable(from), text }, { outcome });
  if (!outcome.written) return 'failed';
  const marks = outcome.marks;
  draftAppendListeners.get(to)?.forEach((listener) => listener(text, marks));
  writeRetarget(from, { kind: 'moveOut' });
  const left = readDraft(from);
  return left.textKnown && left.text.trim() === '' ? 'moved' : 'failed';
}

/**
 * Issue #4604 accept r1 (F2): `takeShortUnknown()` — true, once for all the composers hearing it, when the
 * tag went into the store only as the short "unknown" (the one that takes it says so with
 * `retargetPartiallyStored`, so two composers of the draft do not both say it).
 */
type RetargetedTextListener = (
  returned: RetargetedText,
  info: { takeShortUnknown: () => boolean },
  /** Issue #4604 S13 (記憶は値から): the marks the draft's value holds after the write. */
  marks?: RetargetStoreRead,
) => void;
const retargetedTextListeners = new Map<string, Set<RetargetedTextListener>>();

/**
 * Issue #4535 r7: a mounted composer showing `draftKey` hears a fence's text handed back into its
 * draft, with its tag (see {@link returnRetargetedText}). Returns the unsubscribe.
 */
export function subscribeRetargetedText(draftKey: string, listener: RetargetedTextListener): () => void {
  let listeners = retargetedTextListeners.get(draftKey);
  if (!listeners) {
    listeners = new Set();
    retargetedTextListeners.set(draftKey, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = retargetedTextListeners.get(draftKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) retargetedTextListeners.delete(draftKey);
  };
}

/**
 * Issue #4535 r7 (INV-V2a, 設計書 §3.4.1): hand a text the send fence stopped back into the draft
 * `draftKey`, bound to its tag — the one road a fence's text takes into a composer (the optimistic
 * send's answer, the row's discard; the awaited send keeps its text in its own composer). The text is
 * appended to the stored draft with its tag, in one write of the draft's value (S13): a value that cannot
 * be stored hands nothing back (review H4: fail-closed — a reload would bring the text back without it).
 * A composer showing that draft takes both. Returns whether it was handed back.
 */
export function returnRetargetedText(draftKey: string, returned: RetargetedText): boolean {
  const { text, tag } = returned;
  if (!text) return false;
  // Issue #4604: through the one road — a tag that went in only as "unknown" still asks everywhere;
  // one that could not be stored at all hands nothing back (H4), so there is nothing for this page to
  // mark either (`markPage: false`: the text is nowhere). S13: the text and its tag are one write — a
  // value that went in holds both, one that did not leaves the store as it was.
  let shortUnknown = false;
  const onShortUnknown = () => {
    shortUnknown = true;
  };
  const outcome: NonNullable<RetargetEnv['outcome']> = { written: false };
  if (writeRetarget(draftKey, { kind: 'append', text, tags: [tag] }, { markPage: false, onShortUnknown, outcome }) === 'unstored' || !outcome.written) {
    return false;
  }
  const marks = outcome.marks;
  const listeners = retargetedTextListeners.get(draftKey);
  const info = {
    takeShortUnknown: () => {
      const told = shortUnknown;
      shortUnknown = false;
      return told;
    },
  };
  listeners?.forEach((listener) => listener({ text, tag }, info, marks));
  return true;
}
