/**
 * Issue #4638 S15 (design-4638-term-s15.md v2 §3-2 (c)(d), §5-2 T16・T17): the draft value's `sendMark`
 * column becomes a small set of "did it arrive?" entries per target — the awaited road's one mark (as
 * today) and the terminal pane's optimistic sends (`via: 'pane'`, at most 8 per key, the oldest dropped).
 *
 * The value's shape (T17): no entry → `null`; the awaited road's one mark alone → the one object of today
 * (the same string, byte for byte); anything else → an array of entries. An entry that is not
 * `{ text: string, target: string }` makes the value junk, as today.
 *
 * The set's rules: the same `{text, target, via}` is one entry; the awaited road holds at most one (a new
 * one replaces it); `sent` (a composer sent its draft) lets the awaited road's mark go and keeps the
 * pane's entries (A → B → A, P1-1 (a)); `release` lets one pane entry go and writes nothing when it is not
 * there. Every write tells the page's listeners (`subscribeSendMark`), also when the value is already the
 * same (P1-2 (ii)).
 *
 * The new functions are reached through a cast of the module (`NewDraftApi`): before the fix they are not
 * there (a TypeError) or the old `writeSendUnknownMark(key, mark)` stores the change object as a mark —
 * red per `it`, and `tsc` stays clean. Negative controls (green before the fix): the awaited road's mark
 * written the old way keeps today's string; a broken entry is junk; `sent` lets the awaited mark go.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as draftModule from '@/lib/drafts/message-draft';
import type { RetargetStoreRead, SendUnknownMark } from '@/lib/drafts/message-draft';

/** One entry of the set (design §3-2 (c)): no `via` is the awaited road's mark. */
interface SendUnknownEntry {
  text: string;
  target: string;
  via?: 'pane';
}

/** What `writeSendUnknownMark` is asked (design §3-2 (c)). The old `(key, mark | null)` is `{ set }`. */
type SendMarkChange = { set: SendUnknownMark | null } | { add: SendUnknownEntry } | { release: SendUnknownEntry };

/** The functions design §3-2 (c)(d) adds or widens — not there before the fix. */
interface NewDraftApi {
  writeSendUnknownMark(draftKey: string, change: SendMarkChange | SendUnknownMark | null): RetargetStoreRead;
  readPaneUnknownMarks(draftKey: string): SendUnknownEntry[];
  subscribeSendMark(
    draftKey: string,
    listener: (entries: readonly SendUnknownEntry[], marks?: RetargetStoreRead) => void,
  ): () => void;
  sendUnknownMarkTarget(worktreeId: string, instance: string): string;
}

const lib = draftModule as unknown as Omit<typeof draftModule, 'writeSendUnknownMark'> & NewDraftApi;
const { getDraftValueKey, getSplitDraftKey, readDraft, readSendUnknownMark, writeRetarget } = draftModule;

const WT = 'wt-4638';
const K = getSplitDraftKey(WT, 0);
const VALUE = getDraftValueKey(K);
const TARGET = `${WT}\u0000claude`;
const OTHER_TARGET = `${WT}\u0000claude-2`;

const pane = (text: string, target = TARGET): SendUnknownEntry => ({ text, target, via: 'pane' });
/** The pane's entries as `readPaneUnknownMarks` gives them, by text and target (the `via` is implied). */
const paneTexts = (key = K) => lib.readPaneUnknownMarks(key).map(({ text, target }) => ({ text, target }));
const raw = () => window.localStorage.getItem(VALUE);
const seed = (value: unknown) => window.localStorage.setItem(VALUE, JSON.stringify(value));
/** Today's string of a value holding the awaited road's one mark and nothing else (written out, not encoded). */
const awaitedOnly = (text: string) =>
  `{"v":1,"text":"","tags":[],"unknown":null,"sendMark":{"text":${JSON.stringify(text)},"target":${JSON.stringify(TARGET)}}}`;

beforeEach(() => {
  window.localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('[#4638 S15 T17] the value: null, the awaited road’s one object, or an array', () => {
  it('(negative control) the awaited road’s mark written the old way is today’s string, byte for byte', () => {
    draftModule.writeSendUnknownMark(K, { text: 'hello', target: TARGET });
    expect(raw()).toBe(awaitedOnly('hello'));
    expect(readSendUnknownMark(K)).toEqual({ text: 'hello', target: TARGET });
  });

  it('{ set: mark } is the old call: the same string, byte for byte (m31: always an array → red)', () => {
    lib.writeSendUnknownMark(K, { set: { text: 'hello', target: TARGET } });
    expect(raw()).toBe(awaitedOnly('hello'));
  });

  it('{ set: null } lets the awaited mark go: sendMark null (an empty value is not stored)', () => {
    lib.writeSendUnknownMark(K, { set: { text: 'hello', target: TARGET } });
    lib.writeSendUnknownMark(K, { set: null });
    expect(readSendUnknownMark(K)).toBeNull();
    expect(raw() === null || JSON.parse(raw()!).sendMark === null).toBe(true);
  });

  it('a pane entry is stored as an array of entries, with its via', () => {
    lib.writeSendUnknownMark(K, { add: pane('hello') });
    expect(JSON.parse(raw()!)).toEqual({ v: 1, text: '', tags: [], unknown: null, sendMark: [{ text: 'hello', target: TARGET, via: 'pane' }] });
  });

  it('reads the three shapes: null, one object (the awaited mark), an array (both roads)', () => {
    seed({ v: 1, text: 'draft', tags: [], unknown: null, sendMark: null });
    expect({ awaited: readSendUnknownMark(K), pane: paneTexts(), marks: readDraft(K).marks.kind }).toEqual({ awaited: null, pane: [], marks: 'absent' });

    seed({ v: 1, text: 'draft', tags: [], unknown: null, sendMark: { text: 'a', target: TARGET } });
    expect({ awaited: readSendUnknownMark(K), pane: paneTexts(), marks: readDraft(K).marks.kind }).toEqual({
      awaited: { text: 'a', target: TARGET }, pane: [], marks: 'absent',
    });

    seed({
      v: 1, text: 'draft', tags: [], unknown: null,
      sendMark: [{ text: 'a', target: TARGET }, { text: 'b', target: TARGET, via: 'pane' }, { text: 'c', target: OTHER_TARGET, via: 'pane' }],
    });
    expect({ awaited: readSendUnknownMark(K), pane: paneTexts(), marks: readDraft(K).marks.kind, text: readDraft(K).text }).toEqual({
      awaited: { text: 'a', target: TARGET },
      pane: [{ text: 'b', target: TARGET }, { text: 'c', target: OTHER_TARGET }],
      marks: 'absent',
      text: 'draft',
    });
  });

  it.each([
    ['an entry without a target', [{ text: 'a', via: 'pane' }]],
    ['an entry whose text is not a string', [{ text: 1, target: TARGET, via: 'pane' }]],
    ['an entry that is not an object', ['a']],
    ['one object without a target (today too)', { text: 'a' }],
  ])('(negative control) %s: the value is junk, no mark read', (_name, sendMark) => {
    seed({ v: 1, text: 'draft', tags: [], unknown: null, sendMark });
    expect(readDraft(K).marks.kind).toBe('junk');
    expect(readSendUnknownMark(K)).toBeNull();
  });
});

describe('[#4638 S15 §3-2 (c)] the set’s rules', () => {
  it('the same {text, target, via} is one entry', () => {
    lib.writeSendUnknownMark(K, { add: pane('hello') });
    lib.writeSendUnknownMark(K, { add: pane('hello') });
    expect(paneTexts()).toEqual([{ text: 'hello', target: TARGET }]);
  });

  it('two texts, two targets: each is its own entry, in the order they came (P1-1 (b))', () => {
    lib.writeSendUnknownMark(K, { add: pane('A') });
    lib.writeSendUnknownMark(K, { add: pane('B') });
    lib.writeSendUnknownMark(K, { add: pane('A', OTHER_TARGET) });
    expect(paneTexts()).toEqual([
      { text: 'A', target: TARGET },
      { text: 'B', target: TARGET },
      { text: 'A', target: OTHER_TARGET },
    ]);
  });

  it('the awaited road holds at most one (a new one replaces it); the pane’s entries stay', () => {
    lib.writeSendUnknownMark(K, { add: pane('P') });
    lib.writeSendUnknownMark(K, { set: { text: 'm1', target: TARGET } });
    lib.writeSendUnknownMark(K, { set: { text: 'm2', target: TARGET } });
    expect({ awaited: readSendUnknownMark(K), pane: paneTexts() }).toEqual({ awaited: { text: 'm2', target: TARGET }, pane: [{ text: 'P', target: TARGET }] });
    lib.writeSendUnknownMark(K, { set: null });
    expect({ awaited: readSendUnknownMark(K), pane: paneTexts() }).toEqual({ awaited: null, pane: [{ text: 'P', target: TARGET }] });
  });

  it('(negative control) sent lets the awaited mark go', () => {
    draftModule.writeSendUnknownMark(K, { text: 'm1', target: TARGET });
    writeRetarget(K, { kind: 'sent', ids: [], seen: null });
    expect(readSendUnknownMark(K)).toBeNull();
  });

  it('sent lets the awaited mark go and keeps the pane’s entries (A → B → A, m19)', () => {
    lib.writeSendUnknownMark(K, { set: { text: 'm1', target: TARGET } });
    lib.writeSendUnknownMark(K, { add: pane('A') });
    writeRetarget(K, { kind: 'sent', ids: [], seen: null });
    expect({ awaited: readSendUnknownMark(K), pane: paneTexts() }).toEqual({ awaited: null, pane: [{ text: 'A', target: TARGET }] });
  });

  it('a save of the composer’s text keeps the entries (T12, m15)', () => {
    lib.writeSendUnknownMark(K, { add: pane('A') });
    writeRetarget(K, { kind: 'save', text: 'typing B', tags: [], unknown: null, seen: true });
    expect({ text: readDraft(K).text, pane: paneTexts() }).toEqual({ text: 'typing B', pane: [{ text: 'A', target: TARGET }] });
  });

  it('an entry added over a text being typed keeps the text', () => {
    writeRetarget(K, { kind: 'save', text: 'typing B', tags: [], unknown: null, seen: true });
    lib.writeSendUnknownMark(K, { add: pane('A') });
    expect({ text: readDraft(K).text, pane: paneTexts() }).toEqual({ text: 'typing B', pane: [{ text: 'A', target: TARGET }] });
  });

  it('release lets that one entry go (only that text and target)', () => {
    lib.writeSendUnknownMark(K, { add: pane('A') });
    lib.writeSendUnknownMark(K, { add: pane('B') });
    lib.writeSendUnknownMark(K, { add: pane('A', OTHER_TARGET) });
    lib.writeSendUnknownMark(K, { release: pane('A') });
    expect(paneTexts()).toEqual([{ text: 'B', target: TARGET }, { text: 'A', target: OTHER_TARGET }]);
  });

  it('release of an entry that is not there writes nothing', () => {
    lib.writeSendUnknownMark(K, { add: pane('A') });
    const before = raw();
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    lib.writeSendUnknownMark(K, { release: pane('B') });
    expect(setItem).not.toHaveBeenCalled();
    expect(raw()).toBe(before);
  });

  it('release does not let the awaited mark of the same text go (it is another road’s)', () => {
    lib.writeSendUnknownMark(K, { set: { text: 'A', target: TARGET } });
    lib.writeSendUnknownMark(K, { add: pane('A') });
    lib.writeSendUnknownMark(K, { release: pane('A') });
    expect({ awaited: readSendUnknownMark(K), pane: paneTexts() }).toEqual({ awaited: { text: 'A', target: TARGET }, pane: [] });
  });

  it('the last pane entry released: the value is today’s shape again (null, or the awaited one object)', () => {
    lib.writeSendUnknownMark(K, { set: { text: 'm', target: TARGET } });
    lib.writeSendUnknownMark(K, { add: pane('A') });
    lib.writeSendUnknownMark(K, { release: pane('A') });
    expect(raw()).toBe(awaitedOnly('m'));
  });
});

describe('[#4638 S15 T16] the bound: 8 pane entries per key, the oldest goes', () => {
  it('nine added: eight stay, the first one is out, the newest is in (m30)', () => {
    for (let i = 1; i <= 9; i += 1) lib.writeSendUnknownMark(K, { add: pane(`text ${i}`) });
    expect(paneTexts().map((e) => e.text)).toEqual(['text 2', 'text 3', 'text 4', 'text 5', 'text 6', 'text 7', 'text 8', 'text 9']);
  });

  it('the awaited mark is not counted in (and never dropped by) the bound', () => {
    lib.writeSendUnknownMark(K, { set: { text: 'awaited', target: TARGET } });
    for (let i = 1; i <= 9; i += 1) lib.writeSendUnknownMark(K, { add: pane(`text ${i}`) });
    expect(readSendUnknownMark(K)).toEqual({ text: 'awaited', target: TARGET });
    expect(paneTexts()).toHaveLength(8);
  });

  it('the bound is per key: another split’s key holds its own', () => {
    const K1 = getSplitDraftKey(WT, 1);
    for (let i = 1; i <= 8; i += 1) lib.writeSendUnknownMark(K, { add: pane(`text ${i}`) });
    lib.writeSendUnknownMark(K1, { add: pane('other split') });
    expect({ k0: paneTexts(K).length, k1: paneTexts(K1) }).toEqual({ k0: 8, k1: [{ text: 'other split', target: TARGET }] });
  });
});

describe('[#4638 S15 §3-2 (d)] the page is told (subscribeSendMark)', () => {
  it('an add tells the key’s listeners, with the entries the value holds', () => {
    const heard: Array<readonly SendUnknownEntry[]> = [];
    const other = vi.fn();
    const stop = lib.subscribeSendMark(K, (entries) => heard.push(entries));
    const stopOther = lib.subscribeSendMark(getSplitDraftKey(WT, 1), other);
    lib.writeSendUnknownMark(K, { add: pane('A') });
    expect(heard).toHaveLength(1);
    expect(heard[0]!.map(({ text, target, via }) => ({ text, target, via }))).toEqual([{ text: 'A', target: TARGET, via: 'pane' }]);
    expect(other).not.toHaveBeenCalled();
    stop();
    stopOther();
  });

  it('the same entry written again (the value already the same): told again (P1-2 (ii), m25)', () => {
    lib.writeSendUnknownMark(K, { add: pane('A') });
    const listener = vi.fn();
    const stop = lib.subscribeSendMark(K, listener);
    lib.writeSendUnknownMark(K, { add: pane('A') });
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
  });

  it('a release tells (the entries left), and an unsubscribed listener hears nothing', () => {
    lib.writeSendUnknownMark(K, { add: pane('A') });
    lib.writeSendUnknownMark(K, { add: pane('B') });
    const heard: Array<readonly SendUnknownEntry[]> = [];
    const stop = lib.subscribeSendMark(K, (entries) => heard.push(entries));
    lib.writeSendUnknownMark(K, { release: pane('A') });
    expect(heard.map((entries) => entries.map((e) => e.text))).toEqual([['B']]);
    stop();
    lib.writeSendUnknownMark(K, { release: pane('B') });
    expect(heard).toHaveLength(1);
  });

  it('the awaited road’s mark goes through the same notice (one road of writes)', () => {
    const listener = vi.fn();
    const stop = lib.subscribeSendMark(K, listener);
    lib.writeSendUnknownMark(K, { set: { text: 'm', target: TARGET } });
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe('[#4638 S15 §3-2 (b)] one way to make the target', () => {
  it('sendUnknownMarkTarget(worktree, instance) is the composer’s previewKey: worktree NUL instance', () => {
    expect(lib.sendUnknownMarkTarget(WT, 'claude')).toBe(TARGET);
    expect(lib.sendUnknownMarkTarget(WT, 'claude-2')).toBe(OTHER_TARGET);
  });
});
