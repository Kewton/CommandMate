/**
 * Issue #4421: the one table of promote refusals (`src/lib/promote/refusal-hints.ts`) — its lookup
 * order, that every code and every reason the preview / approve / reconcile return has a sentence
 * (read from the sources, so a reason added without one fails here), and that the approval
 * screen's notice is built from it.
 *
 * @vitest-environment node
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import {
  lookupPromoteRefusal,
  PROMOTE_REFUSAL_BY_CODE,
  PROMOTE_REFUSAL_BY_REASON,
  PROMOTE_REFUSAL_SENTENCES,
} from '../../../../src/lib/promote/refusal-hints';
import { refusalText } from '../../../../src/components/mem/DecisionPromotePanel';

const ROOT = path.resolve(__dirname, '../../../..');
const source = (rel: string): string => readFileSync(path.join(ROOT, rel), 'utf8');

/** The literal union members after `marker` (from it to the terminator: `export type <name> = 'a' | 'b';`, or `{ code: 'a' | 'b' }`). */
function literalsAfter(text: string, marker: string, terminator = ';'): string[] {
  const start = text.indexOf(marker);
  if (start < 0) throw new Error(`marker not found: ${marker}`);
  const end = text.indexOf(terminator, start + marker.length);
  return [...text.slice(start, end).matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);
}

/** `promoteError('<code>', { ... reason: '<literal>' ... })` pairs (one line each), and the reasons given as an expression. */
function promoteErrorReasons(text: string): { pairs: Array<[string, string]>; dynamic: string[] } {
  const pairs: Array<[string, string]> = [];
  const dynamic: string[] = [];
  for (const match of text.matchAll(/promoteError\((?:'([a-z_]+)'|[^,\n)]+), *\{([^}\n]*)\}/g)) {
    const reason = /(?:^|[\s,{])reason(?::\s*([^,}]+))?\s*(?:,|$)/.exec(match[2]);
    if (!reason) continue;
    const value = (reason[1] ?? 'reason').trim();
    const literal = /^'([a-z_]+)'$/.exec(value);
    if (literal && match[1]) pairs.push([match[1], literal[1]]);
    else dynamic.push(value);
  }
  return { pairs, dynamic };
}

/** The reasons a refusal may carry, by the code it comes under, read from the sources. */
function reasonsFromSources(read: (rel: string) => string): { pairs: Array<[string, string]>; dynamic: string[] } {
  const pairs: Array<[string, string]> = [];
  const dynamic: string[] = [];
  for (const rel of ['src/lib/promote/service.ts', 'src/lib/promote/decision-branches.ts']) {
    const found = promoteErrorReasons(read(rel));
    pairs.push(...found.pairs);
    dynamic.push(...found.dynamic);
  }
  // `written.reason` (service.ts) is a DocWriteOutcome reason under invalid_destination.
  const docWrite = read('src/lib/promote/doc-write.ts');
  for (const match of docWrite.matchAll(/reason: ('[a-z_]+'(?:\s*\|\s*'[a-z_]+')*)/g)) {
    for (const literal of match[1].matchAll(/'([a-z_]+)'/g)) pairs.push(['invalid_destination', literal[1]]);
  }
  // `checked.code` (service.ts) and the not-written refusal of a document: a DocPathCheck code.
  for (const code of literalsAfter(read('src/lib/promote/destination.ts'), "{ ok: false; code: 'absolute_path'", '}')) {
    pairs.push(['invalid_destination', code]);
  }
  // `checkedDestination.error.reason` (service.ts) and the CLI's invalid_promote_to: the disk-free rule.
  for (const reason of literalsAfter(read('src/types/mem.ts'), 'export type MemPromoteToRefusal')) {
    pairs.push(['invalid_destination', reason], ['invalid_promote_to', reason]);
  }
  pairs.push(['invalid_promote_to', 'destination_removal']);
  return { pairs, dynamic };
}

/**
 * The reasons decided at run time, each named here with how it is covered: by its code's sentence
 * (the generic fallback never shows for them). A new one fails until it is listed.
 */
const DYNAMIC_REASONS: Record<string, string> = {
  reason: 'checkedDestination.error.reason: MemPromoteToRefusal, read from types/mem.ts above',
  'checked.code': 'DocPathCheck code, read from destination.ts above',
  'written.reason': 'DocWriteOutcome reason, read from doc-write.ts above',
  'rendered.rule': 'a secret rule under secret_like: the code sentence',
  'settled.reason': 'a PromoteTransitionReason: the code sentence of the code it maps to',
  'target.code': 'a MemTarget code under not_found: listed in the table',
};

function missing(pairs: Array<[string, string]>): string[] {
  return pairs.filter(([code, reason]) => !PROMOTE_REFUSAL_BY_REASON[`${code}:${reason}`]).map(([code, reason]) => `${code}:${reason}`);
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('S7: lookupPromoteRefusal', () => {
  it('code:reason first, then the code, then the generic sentence', () => {
    expect(lookupPromoteRefusal('invalid_destination', 'agent_instructions').id).toBe('agent_instructions');
    expect(lookupPromoteRefusal('invalid_destination', 'no_such_reason').id).toBe('invalid_destination');
    expect(lookupPromoteRefusal('invalid_destination').id).toBe('invalid_destination');
    expect(lookupPromoteRefusal('no_such_code', 'agent_instructions').id).toBe('generic');
    expect(lookupPromoteRefusal(undefined).id).toBe('generic');
  });

  it('a reason under another code is not taken (the pair decides)', () => {
    expect(lookupPromoteRefusal('gh_failed', 'agent_instructions').id).toBe('gh_failed');
  });

  it('returns the English sentence and its locale key', () => {
    expect(lookupPromoteRefusal('gh_failed', 'token_unavailable')).toEqual({
      id: 'token_unavailable',
      en: PROMOTE_REFUSAL_SENTENCES.token_unavailable,
      key: 'mem.decisions.refusal.token_unavailable',
    });
  });

  it('an inherited name is not a code', () => {
    expect(lookupPromoteRefusal('toString').id).toBe('generic');
  });
});

describe('S8: every PromoteErrorCode has a sentence', () => {
  it('the table has exactly the codes of model.ts', () => {
    const codes = literalsAfter(source('src/lib/promote/model.ts'), 'export type PromoteErrorCode');
    expect(codes.length).toBeGreaterThan(10);
    expect(Object.keys(PROMOTE_REFUSAL_BY_CODE).sort()).toEqual([...codes].sort());
    for (const id of Object.values(PROMOTE_REFUSAL_BY_CODE)) expect(PROMOTE_REFUSAL_SENTENCES[id]).toBeTruthy();
  });
});

describe('S9: every reason of a refusal has a sentence', () => {
  it('the reasons read from the sources are all in the table', () => {
    const { pairs } = reasonsFromSources(source);
    expect(pairs.length).toBeGreaterThan(20);
    expect(missing(pairs)).toEqual([]);
    for (const reason of ['ambiguous', 'issue_unreadable', 'token_unavailable', 'user_unreadable', 'host_not_allowed', 'branch_changed', 'branch_unresolved', 'unreadable', 'item_gone', 'item_open', 'item_closed', 'not_found', 'base_changed', 'hardlink', 'unsupported', 'block_missing', 'absolute_path', 'outside_repository', 'symlink', 'sensitive_path', 'agent_instructions', 'invalid_destination']) {
      expect(pairs.some(([, found]) => found === reason), reason).toBe(true);
    }
  });

  it('the reasons given as an expression are exactly the ones named', () => {
    const { dynamic } = reasonsFromSources(source);
    expect([...new Set(dynamic)].sort()).toEqual(Object.keys(DYNAMIC_REASONS).sort());
  });

  it('the not_found target codes are in the table', () => {
    for (const code of literalsAfter(source('src/lib/mem/target.ts'), "code: 'not_registered'")) {
      if (code === 'ambiguous') continue; // answered as 200 with the roots when there are members
      expect(PROMOTE_REFUSAL_BY_REASON[`not_found:${code}`]).toBeTruthy();
    }
  });

  it('(positive control) a new literal reason in a copy of service.ts fails the check', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'refusal-hints-4421-'));
    tempDirs.push(dir);
    const copy = path.join(dir, 'service.ts');
    writeFileSync(copy, `${source('src/lib/promote/service.ts')}\nconst x = () => promoteError('gh_failed', { reason: 'x_new' });\n`);
    const read = (rel: string) => (rel === 'src/lib/promote/service.ts' ? readFileSync(copy, 'utf8') : source(rel));
    expect(missing(reasonsFromSources(read).pairs)).toEqual(['gh_failed:x_new']);
  });

  it('(positive control) a new reason given as an expression fails the check', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'refusal-hints-4421-'));
    tempDirs.push(dir);
    const copy = path.join(dir, 'service.ts');
    writeFileSync(copy, `${source('src/lib/promote/service.ts')}\nconst y = () => promoteError('gh_failed', { reason: other.reason });\n`);
    const read = (rel: string) => (rel === 'src/lib/promote/service.ts' ? readFileSync(copy, 'utf8') : source(rel));
    expect([...new Set(reasonsFromSources(read).dynamic)]).toContain('other.reason');
  });

  it('every entry of the reason table names a sentence', () => {
    for (const id of Object.values(PROMOTE_REFUSAL_BY_REASON)) expect(PROMOTE_REFUSAL_SENTENCES[id]).toBeTruthy();
  });
});

describe('the sentences are fixed', () => {
  it('no placeholder for a value', () => {
    for (const sentence of Object.values(PROMOTE_REFUSAL_SENTENCES)) expect(sentence).not.toMatch(/[{}]/);
  });

  it('the instruction-file sentence names the way out (docs/ or an Issue, the file by hand)', () => {
    const sentence = lookupPromoteRefusal('invalid_destination', 'agent_instructions').en;
    expect(sentence).toMatch(/docs\//);
    expect(sentence).toMatch(/issue:#N/);
    expect(sentence).toMatch(/by hand/);
  });
});

describe('S10: the approval screen builds its notice from the table', () => {
  const t = (key: string, values?: Record<string, string>) => (values ? `${key}${JSON.stringify(values)}` : `<${key}>`);

  it('a known reason: the code, the reason and the sentence of the pair', () => {
    expect(refusalText(t, 'invalid_destination', 'agent_instructions', 400)).toBe(
      'mem.decisions.failed{"code":"invalid_destination: agent_instructions"} <mem.decisions.refusal.agent_instructions>'
    );
  });

  it('an unknown reason: the code sentence', () => {
    expect(refusalText(t, 'gh_failed', 'x_new', 502)).toBe('mem.decisions.failed{"code":"gh_failed: x_new"} <mem.decisions.refusal.gh_failed>');
  });

  it('no code: the status and the generic sentence', () => {
    expect(refusalText(t, undefined, undefined, 500)).toBe('mem.decisions.failed{"code":"500"} <mem.decisions.refusal.generic>');
  });
});
