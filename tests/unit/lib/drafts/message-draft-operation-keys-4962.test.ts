/**
 * Issue #4962 R3: pane entries of a draft's "did it arrive?" set carry the operation keys of their sends:
 * only keys of the agreed shape, once each, in order; adding the same text and target adds its keys in
 * place; entries without keys are stored and read as before; the awaited mark, the set's order and its
 * bound stay; malformed keys leave the entry without keys.
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getDraftValueKey,
  getSplitDraftKey,
  readDraft,
  readPaneUnknownMarks,
  readSendUnknownMark,
  subscribeSendMark,
  writeRetarget,
  writeSendUnknownMark,
} from '@/lib/drafts/message-draft';
import type { SendUnknownEntry, SendUnknownMark } from '@/lib/drafts/message-draft';

const WT = 'wt-4962';
const K = getSplitDraftKey(WT, 0);
const VALUE = getDraftValueKey(K);
const NUL = String.fromCharCode(0);
const TARGET = `${WT}${NUL}claude`;
const OTHER_TARGET = `${WT}${NUL}claude-2`;
const KEY_A = 'a'.repeat(32);
const KEY_B = 'b'.repeat(32);
const KEY_C = 'c'.repeat(32);
const KEY_D = 'd'.repeat(32);

/** written by the product before #4962 R3 */
const BEFORE_4962 = '{"v":1,"text":"","tags":[],"unknown":null,"sendMark":[{"text":"hello","target":"plain-target","via":"pane"}]}';

const paneItem = (text: string, target: string, keys?: readonly string[]): SendUnknownEntry => ({
  text,
  target,
  via: 'pane',
  ...(keys === undefined ? {} : { operationKeys: [...keys] }),
});
const badKeyEntry = (keys: unknown) => ({ text: 'hello', target: TARGET, via: 'pane', operationKeys: keys });
const raw = () => window.localStorage.getItem(VALUE);
const stored = (sendMark: unknown, text = '') => JSON.stringify({ v: 1, text, tags: [], unknown: null, sendMark });
const seed = (value: string) => window.localStorage.setItem(VALUE, value);

beforeEach(() => {
  window.localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('[#4962 R3] operation keys on the "did it arrive?" pane entries', () => {
  it('[D-1] a numbered add writes the entry with its keys and reads them back', () => {
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET, [KEY_A]) });
    expect.soft(raw()).toBe(stored([paneItem('hello', TARGET, [KEY_A])]));
    expect.soft(readPaneUnknownMarks(K)).toEqual([paneItem('hello', TARGET, [KEY_A])]);
  });

  it('[D-2] an add without keys or with an empty list writes the pre-#4962 string and reads no keys', () => {
    writeSendUnknownMark(K, { add: paneItem('hello', 'plain-target') });
    expect.soft(raw()).toBe(BEFORE_4962);
    expect.soft('operationKeys' in (readPaneUnknownMarks(K)[0] ?? { operationKeys: 'no entry' })).toBe(false);

    window.localStorage.clear();
    writeSendUnknownMark(K, { add: paneItem('hello', 'plain-target', []) });
    expect.soft(raw()).toBe(BEFORE_4962);
    expect.soft('operationKeys' in (readPaneUnknownMarks(K)[0] ?? { operationKeys: 'no entry' })).toBe(false);
  });

  it('[D-3] adding the same text and target with more keys merges keys in place and keeps entry order', () => {
    writeSendUnknownMark(K, { add: paneItem('before', TARGET) });
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET, [KEY_A, KEY_B]) });
    writeSendUnknownMark(K, { add: paneItem('after', OTHER_TARGET) });
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET, [KEY_B, KEY_C]) });
    expect.soft(readPaneUnknownMarks(K)).toEqual([
      paneItem('before', TARGET),
      paneItem('hello', TARGET, [KEY_A, KEY_B, KEY_C]),
      paneItem('after', OTHER_TARGET),
    ]);
    expect.soft(readPaneUnknownMarks(K).filter((entry) => entry.text === 'hello' && entry.target === TARGET)).toHaveLength(1);
  });

  it('[D-4] an unnumbered add keeps existing keys; a numbered add attaches keys to an unnumbered entry', () => {
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET, [KEY_A]) });
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET) });
    expect.soft(readPaneUnknownMarks(K)).toEqual([paneItem('hello', TARGET, [KEY_A])]);

    writeSendUnknownMark(K, { add: paneItem('world', TARGET) });
    writeSendUnknownMark(K, { add: paneItem('world', TARGET, [KEY_B]) });
    expect.soft(readPaneUnknownMarks(K)).toEqual([
      paneItem('hello', TARGET, [KEY_A]),
      paneItem('world', TARGET, [KEY_B]),
    ]);
  });

  it('[D-5] an add that only adds keys is written and reaches listeners once with the numbered entry', () => {
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET, [KEY_A]) });
    const heard: Array<readonly SendUnknownEntry[]> = [];
    const stop = subscribeSendMark(K, (entries) => heard.push(entries));
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET, [KEY_B]) });
    expect.soft(raw()).toBe(stored([paneItem('hello', TARGET, [KEY_A, KEY_B])]));
    expect.soft(heard).toHaveLength(1);
    expect.soft(heard[0]).toEqual([paneItem('hello', TARGET, [KEY_A, KEY_B])]);
    stop();
  });

  it('[D-6] different text or different target makes a separate entry even with the same key', () => {
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET, [KEY_A]) });
    writeSendUnknownMark(K, { add: paneItem('other', TARGET, [KEY_A]) });
    writeSendUnknownMark(K, { add: paneItem('hello', OTHER_TARGET, [KEY_A]) });
    expect.soft(readPaneUnknownMarks(K)).toEqual([
      paneItem('hello', TARGET, [KEY_A]),
      paneItem('other', TARGET, [KEY_A]),
      paneItem('hello', OTHER_TARGET, [KEY_A]),
    ]);
  });

  const releaseCases: Array<[string, SendUnknownEntry]> = [
    ['without keys', paneItem('hello', TARGET)],
    ['with different keys', paneItem('hello', TARGET, [KEY_B])],
  ];
  it.each(releaseCases)('[D-7] release %s removes the same text and target entry', (_name, release) => {
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET, [KEY_A]) });
    writeSendUnknownMark(K, { add: paneItem('keep', TARGET, [KEY_C]) });
    writeSendUnknownMark(K, { release, known: [KEY_A] });
    expect.soft(readPaneUnknownMarks(K)).toEqual([paneItem('keep', TARGET, [KEY_C])]);
  });

  const badKeyShapes: Array<[string, unknown]> = [
    ['a string', 'not-an-array'],
    ['a number', 42],
    ['null', null],
    ['an empty array', []],
    ['only too-short strings', ['a'.repeat(15)]],
    ['an object', { key: KEY_A }],
  ];
  it.each(badKeyShapes)(
    '[D-8] malformed keys (%s): the value is not junk, the text and entries stay, the entry has no keys',
    (_name, badKeys) => {
      seed(stored([paneItem('other', TARGET), badKeyEntry(badKeys)], 'draft'));
      const draft = readDraft(K);
      const entries = readPaneUnknownMarks(K);
      expect.soft(draft.marks.kind).toBe('absent');
      expect.soft(draft.text).toBe('draft');
      expect.soft(entries).toEqual([paneItem('other', TARGET), paneItem('hello', TARGET)]);
      expect.soft('operationKeys' in (entries[1] ?? { operationKeys: 'no entry' })).toBe(false);
    },
  );

  it('[D-9] good keys, bad keys and duplicates mixed: only the good keys, once each, in original order', () => {
    const mixed = [KEY_B, 'short', KEY_A, KEY_B, 123, KEY_C, KEY_A, KEY_D, null];
    seed(stored([badKeyEntry(mixed)], 'draft'));
    const [entry] = readPaneUnknownMarks(K);
    expect.soft(entry).toEqual(paneItem('hello', TARGET, [KEY_B, KEY_A, KEY_C, KEY_D]));
    expect.soft(entry?.operationKeys).toEqual([KEY_B, KEY_A, KEY_C, KEY_D]);
  });

  it('[D-10] keys on an awaited entry are dropped on read and never written; set ignores extra keys', () => {
    seed(stored([{ text: 'hello', target: TARGET, operationKeys: [KEY_A] }], 'draft'));
    const [entry] = readDraft(K).sendEntries;
    expect.soft(entry).toEqual({ text: 'hello', target: TARGET });
    expect.soft(entry !== undefined && 'operationKeys' in entry).toBe(false);
    expect.soft(readSendUnknownMark(K)).toEqual({ text: 'hello', target: TARGET });
    writeSendUnknownMark(K, { add: paneItem('next', TARGET) });
    expect.soft(raw()).toBe(stored([{ text: 'hello', target: TARGET }, paneItem('next', TARGET)], 'draft'));

    window.localStorage.clear();
    writeSendUnknownMark(K, { set: { text: 'm', target: TARGET, operationKeys: [KEY_A] } as SendUnknownMark });
    expect.soft(raw()).toBe(stored({ text: 'm', target: TARGET }));
    expect.soft(raw() ?? '').not.toContain('operationKeys');
  });

  it('[D-11] numbered pane entries keep their keys across save, sent and adding another entry', () => {
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET, [KEY_A]) });
    writeRetarget(K, { kind: 'save', text: 'typing B', tags: [], unknown: null, seen: true });
    expect.soft({ text: readDraft(K).text, entries: readPaneUnknownMarks(K) }).toEqual({
      text: 'typing B',
      entries: [paneItem('hello', TARGET, [KEY_A])],
    });

    writeSendUnknownMark(K, { set: { text: 'm1', target: TARGET } });
    writeRetarget(K, { kind: 'sent', ids: [], seen: null });
    expect.soft({ awaited: readSendUnknownMark(K), entries: readPaneUnknownMarks(K) }).toEqual({
      awaited: null,
      entries: [paneItem('hello', TARGET, [KEY_A])],
    });

    writeSendUnknownMark(K, { add: paneItem('other', TARGET, [KEY_B]) });
    expect.soft(readPaneUnknownMarks(K)).toEqual([
      paneItem('hello', TARGET, [KEY_A]),
      paneItem('other', TARGET, [KEY_B]),
    ]);
  });

  it('[D-12] nine numbered entries: eight stay, the first is out, and the remaining keys are right', () => {
    for (let i = 1; i <= 9; i += 1) {
      writeSendUnknownMark(K, { add: paneItem(`text ${i}`, TARGET, [`${i}`.repeat(32)]) });
    }
    const entries = readPaneUnknownMarks(K);
    expect.soft(entries).toHaveLength(8);
    expect.soft(entries[0]).toEqual(paneItem('text 2', TARGET, ['2'.repeat(32)]));
    expect.soft(entries).toEqual(
      [2, 3, 4, 5, 6, 7, 8, 9].map((i) => paneItem(`text ${i}`, TARGET, [`${i}`.repeat(32)])),
    );
  });
});

describe('[#4962 R3] release compares the stored entry’s keys at the writing point', () => {
  it('[W1] keys added after the read: release with known [K1] keeps [K1, K2] whole', () => {
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET, [KEY_A]) });
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET, [KEY_B]) });
    writeSendUnknownMark(K, { release: paneItem('hello', TARGET, [KEY_A]), known: [KEY_A] });
    expect.soft(readPaneUnknownMarks(K)).toEqual([paneItem('hello', TARGET, [KEY_A, KEY_B])]);
  });

  it('[W2] release with all stored keys known in any order removes the entry; other texts and targets stay', () => {
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET, [KEY_A]) });
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET, [KEY_B]) });
    writeSendUnknownMark(K, { add: paneItem('keep', TARGET, [KEY_C]) });
    writeSendUnknownMark(K, { add: paneItem('hello', OTHER_TARGET, [KEY_D]) });
    writeSendUnknownMark(K, { release: paneItem('hello', TARGET, [KEY_A]), known: [KEY_B, KEY_A] });
    expect.soft(readPaneUnknownMarks(K)).toEqual([
      paneItem('keep', TARGET, [KEY_C]),
      paneItem('hello', OTHER_TARGET, [KEY_D]),
    ]);
  });

  it('[W3] an entry without keys is released with known empty as before', () => {
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET) });
    writeSendUnknownMark(K, { release: paneItem('hello', TARGET), known: [] });
    expect.soft(readPaneUnknownMarks(K)).toEqual([]);
  });

  it('[W4] dismiss removes the entry whatever keys it holds; other entries stay', () => {
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET, [KEY_A]) });
    writeSendUnknownMark(K, { add: paneItem('hello', TARGET, [KEY_B]) });
    writeSendUnknownMark(K, { add: paneItem('keep', TARGET, [KEY_C]) });
    writeSendUnknownMark(K, { add: paneItem('hello', OTHER_TARGET, [KEY_D]) });
    writeSendUnknownMark(K, { dismiss: paneItem('hello', TARGET, [KEY_A, KEY_B]) });
    expect.soft(readPaneUnknownMarks(K)).toEqual([
      paneItem('keep', TARGET, [KEY_C]),
      paneItem('hello', OTHER_TARGET, [KEY_D]),
    ]);
  });
});
