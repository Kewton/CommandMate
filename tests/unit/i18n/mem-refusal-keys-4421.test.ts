/**
 * Issue #4421: the approval screen's refusal sentences (`mem.decisions.refusal.*` in
 * locales/{ja,en}/common.json) are the shared table's (`src/lib/promote/refusal-hints.ts`):
 * the same keys in ja and en, one for every entry of the table, none empty, and fixed (no
 * placeholder for a value, no `<…>` that the message format would read as a tag).
 */
import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { lookupPromoteRefusal, PROMOTE_REFUSAL_SENTENCES, type PromoteRefusalSentenceId } from '@/lib/promote/refusal-hints';

const LOCALES_DIR = path.resolve(__dirname, '../../../locales');

function load(locale: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, locale, 'common.json'), 'utf-8'));
}

function resolve(dict: Record<string, unknown>, key: string): unknown {
  return key.split('.').reduce<unknown>((acc, part) => (acc as Record<string, unknown> | undefined)?.[part], dict);
}

const IDS = Object.keys(PROMOTE_REFUSAL_SENTENCES) as PromoteRefusalSentenceId[];

describe('[#4421] mem.decisions.refusal keys', () => {
  it('ja and en hold the same keys, exactly the table entries', () => {
    const ja = resolve(load('ja'), 'mem.decisions.refusal') as Record<string, string>;
    const en = resolve(load('en'), 'mem.decisions.refusal') as Record<string, string>;
    expect(Object.keys(ja).sort()).toEqual(Object.keys(en).sort());
    expect(Object.keys(en).sort()).toEqual([...IDS].sort());
  });

  it.each(IDS)('%s is a fixed, non-empty string in ja and en', (id) => {
    for (const locale of ['ja', 'en']) {
      const value = resolve(load(locale), `mem.decisions.refusal.${id}`);
      expect(value, `${locale} ${id}`).toBeTypeOf('string');
      expect((value as string).trim()).not.toBe('');
      expect(value as string).not.toMatch(/[{}<>]/);
    }
  });

  it('the key lookupPromoteRefusal returns resolves in both locales', () => {
    const key = lookupPromoteRefusal('invalid_destination', 'agent_instructions').key;
    expect(resolve(load('ja'), key)).toMatch(/docs\//);
    expect(resolve(load('en'), key)).toMatch(/docs\//);
    expect(resolve(load('ja'), key)).toMatch(/手で反映/);
  });

  it('a name a sentence quotes is a real label of the screen (mem.decisions.*, not the refusals)', () => {
    const quoted = (text: string): string[] => [...text.matchAll(/"([^"]+)"|「([^」]+)」/g)].map((match) => match[1] ?? match[2]);
    const labels = (node: unknown, out: Set<string>): Set<string> => {
      if (typeof node === 'string') out.add(node);
      else if (node && typeof node === 'object') for (const [key, value] of Object.entries(node)) if (key !== 'refusal') labels(value, out);
      return out;
    };
    for (const locale of ['ja', 'en']) {
      const dict = load(locale);
      const known = labels(resolve(dict, 'mem.decisions'), new Set());
      for (const id of IDS) {
        for (const name of quoted(resolve(dict, `mem.decisions.refusal.${id}`) as string)) expect(known.has(name), `${locale} ${id}: ${name}`).toBe(true);
      }
    }
    const enKnown = labels(resolve(load('en'), 'mem.decisions'), new Set());
    for (const id of IDS) for (const name of quoted(PROMOTE_REFUSAL_SENTENCES[id])) expect(enKnown.has(name), `table ${id}: ${name}`).toBe(true);
  });

  it('item_closed names the acknowledgeItemClosed button, item_open the settleTransition one', () => {
    for (const locale of ['ja', 'en']) {
      const dict = load(locale);
      expect(resolve(dict, 'mem.decisions.refusal.item_closed')).toContain(resolve(dict, 'mem.decisions.acknowledgeItemClosed') as string);
      expect(resolve(dict, 'mem.decisions.refusal.item_open')).toContain(resolve(dict, 'mem.decisions.settleTransition') as string);
    }
    expect(PROMOTE_REFUSAL_SENTENCES.item_closed).toContain(resolve(load('en'), 'mem.decisions.acknowledgeItemClosed') as string);
    expect(PROMOTE_REFUSAL_SENTENCES.item_open).toContain(resolve(load('en'), 'mem.decisions.settleTransition') as string);
  });

  it('the failed line keeps its {code}', () => {
    expect(resolve(load('ja'), 'mem.decisions.failed')).toContain('{code}');
    expect(resolve(load('en'), 'mem.decisions.failed')).toContain('{code}');
  });
});
