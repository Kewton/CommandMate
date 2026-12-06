/**
 * Issue #4421: the one table of promote refusals (`src/lib/promote/refusal-hints.ts`) — its lookup
 * order, that every code and every reason the preview / approve / reconcile return has a sentence
 * (read from the sources, so a reason added without one fails here), and that the approval
 * screen's notice is built from it.
 *
 * @vitest-environment node
 */
import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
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

/** The `promoteError(` calls of a source, each with its argument text up to the matching `)` (lines included). */
function promoteErrorCalls(text: string): string[] {
  const calls: string[] = [];
  const opener = /\bpromoteError\(/g;
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    let depth = 1;
    let quote: string | null = null;
    let index = match.index + match[0].length;
    for (; index < text.length && depth > 0; index += 1) {
      const char = text[index];
      if (quote) {
        if (char === '\\') index += 1;
        else if (char === quote) quote = null;
      } else if (char === "'" || char === '"' || char === '`') quote = char;
      else if ('({['.includes(char)) depth += 1;
      else if (')}]'.includes(char)) depth -= 1;
    }
    calls.push(text.slice(match.index + match[0].length, index - 1));
  }
  return calls;
}

/** The arguments of a call, split at the commas outside any bracket or string. */
function topLevelArgs(args: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let from = 0;
  for (let index = 0; index < args.length; index += 1) {
    const char = args[index];
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = null;
    } else if (char === "'" || char === '"' || char === '`') quote = char;
    else if ('({['.includes(char)) depth += 1;
    else if (')}]'.includes(char)) depth -= 1;
    else if (char === ',' && depth === 0) {
      out.push(args.slice(from, index).trim());
      from = index + 1;
    }
  }
  out.push(args.slice(from).trim());
  return out.filter((arg) => arg !== '');
}

/**
 * `promoteError('<code>', { ... reason: '<literal>' ... })` pairs, and every reason given as an
 * expression (or under a code given as an expression), named `<file>#<code>:<reason>` one by one.
 * A call may span lines; the property may be written short (`{ reason }`).
 */
function promoteErrorReasons(file: string, text: string): { pairs: Array<[string, string]>; dynamic: string[] } {
  const pairs: Array<[string, string]> = [];
  const dynamic: string[] = [];
  for (const call of promoteErrorCalls(text)) {
    const [codeArg, extra] = topLevelArgs(call);
    if (!extra || !extra.startsWith('{')) continue; // the definition, or no extra
    const reason = /(?:^|[\s,{])reason\b(?:\s*:\s*([^,}]+?))?\s*(?:[,}]|$)/.exec(extra);
    if (!reason) continue;
    const value = (reason[1] ?? 'reason').trim();
    const code = /^'([a-z_]+)'$/.exec(codeArg)?.[1];
    const literal = /^'([a-z_]+)'$/.exec(value)?.[1];
    if (code && literal) pairs.push([code, literal]);
    else dynamic.push(`${file}#${code ?? '(expression)'}:${value.replace(/\s+/g, ' ')}`);
  }
  return { pairs, dynamic };
}

/** The reasons a refusal may carry, by the code it comes under, read from every `.ts` of a promote directory. */
function reasonsFromSources(promoteDir: string): { pairs: Array<[string, string]>; dynamic: string[] } {
  const pairs: Array<[string, string]> = [];
  const dynamic: string[] = [];
  const read = (name: string): string => readFileSync(path.join(promoteDir, name), 'utf8');
  for (const name of readdirSync(promoteDir).filter((entry) => entry.endsWith('.ts')).sort()) {
    const found = promoteErrorReasons(name, read(name));
    pairs.push(...found.pairs);
    dynamic.push(...found.dynamic);
  }
  // `written.reason` (service.ts) is a DocWriteOutcome reason under invalid_destination.
  for (const match of read('doc-write.ts').matchAll(/reason: ('[a-z_]+'(?:\s*\|\s*'[a-z_]+')*)/g)) {
    for (const literal of match[1].matchAll(/'([a-z_]+)'/g)) pairs.push(['invalid_destination', literal[1]]);
  }
  // `checked.code` (service.ts) and the not-written refusal of a document: a DocPathCheck code.
  for (const code of literalsAfter(read('destination.ts'), "{ ok: false; code: 'absolute_path'", '}')) {
    pairs.push(['invalid_destination', code]);
  }
  // The shorthand `reason` of the destination check (service.ts) and the CLI's invalid_promote_to: the disk-free rule.
  for (const reason of literalsAfter(source('src/types/mem.ts'), 'export type MemPromoteToRefusal')) {
    pairs.push(['invalid_destination', reason], ['invalid_promote_to', reason]);
  }
  pairs.push(['invalid_promote_to', 'destination_removal']);
  return { pairs, dynamic };
}

const PROMOTE_DIR = path.join(ROOT, 'src/lib/promote');

/**
 * Every reason decided at run time, one entry per call (not deduplicated), each with how it is
 * covered. A new one — or a second call of an existing shape — fails until it is listed here.
 */
const DYNAMIC_REASONS: ReadonlyArray<[string, string]> = [
  ['service.ts#reapproval_required:reason', 'a PromoteReapprovalReason: the screen shows its own reapproval line'],
  ['service.ts#invalid_destination:reason', 'checkedDestination.error.reason: MemPromoteToRefusal, read from types/mem.ts above'],
  ['service.ts#invalid_destination:checked.code', 'DocPathCheck code, read from destination.ts above'],
  ['service.ts#secret_like:rendered.rule', 'a secret rule under secret_like: the code sentence'],
  ['service.ts#invalid_destination:written.reason', 'DocWriteOutcome reason, read from doc-write.ts above'],
  ['service.ts#(expression):settled.reason', 'a PromoteTransitionReason: the code sentence of the code it maps to'],
  ['service.ts#not_found:target.code', 'a MemTarget code under not_found: listed in the table (see the not_found test)'],
];

/**
 * Rows of the table that no call returns today (kept as a defence: harmless, the code sentence is
 * right, and a later path may return them): not_found:branch_unresolved / not_registered / not_found
 * via target.code, invalid_destination:hardlink / base_changed / block_* (a refusal of the write goes
 * to reapproval, an unknown outcome is not an error), absolute_path / outside_repository /
 * sensitive_path (a DocPathCheck code reached through checked.code).
 */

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
    const { pairs } = reasonsFromSources(PROMOTE_DIR);
    expect(pairs.length).toBeGreaterThan(20);
    expect(missing(pairs)).toEqual([]);
    for (const reason of ['ambiguous', 'issue_unreadable', 'token_unavailable', 'user_unreadable', 'host_not_allowed', 'branch_changed', 'branch_unresolved', 'unreadable', 'item_gone', 'item_open', 'item_closed', 'not_found', 'base_changed', 'hardlink', 'unsupported', 'block_missing', 'absolute_path', 'outside_repository', 'symlink', 'sensitive_path', 'agent_instructions', 'invalid_destination']) {
      expect(pairs.some(([, found]) => found === reason), reason).toBe(true);
    }
  });

  it('the reasons given as an expression are exactly the ones named', () => {
    const { dynamic } = reasonsFromSources(PROMOTE_DIR);
    // One by one, not deduplicated: a second call of the same shape is a new entry to name.
    expect([...dynamic].sort()).toEqual(DYNAMIC_REASONS.map(([name]) => name).sort());
  });

  it('the not_found target codes are in the table', () => {
    for (const code of literalsAfter(source('src/lib/mem/target.ts'), "code: 'not_registered'")) {
      if (code === 'ambiguous') continue; // answered as 200 with the roots when there are members
      expect(PROMOTE_REFUSAL_BY_REASON[`not_found:${code}`]).toBeTruthy();
    }
  });

  /** A copy of src/lib/promote in a temporary directory, with `edit` applied to it. */
  function promoteCopy(edit: (dir: string) => void): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'refusal-hints-4421-'));
    tempDirs.push(dir);
    for (const name of readdirSync(PROMOTE_DIR).filter((entry) => entry.endsWith('.ts'))) copyFileSync(path.join(PROMOTE_DIR, name), path.join(dir, name));
    edit(dir);
    return dir;
  }
  const append = (dir: string, name: string, text: string) => writeFileSync(path.join(dir, name), `${readFileSync(path.join(dir, name), 'utf8')}\n${text}\n`);

  it('(positive control) a new literal reason in a copy of service.ts fails the check', () => {
    const dir = promoteCopy((copy) => append(copy, 'service.ts', "const x = () => promoteError('gh_failed', { reason: 'x_new' });"));
    expect(missing(reasonsFromSources(dir).pairs)).toEqual(['gh_failed:x_new']);
  });

  it('(positive control) a call over several lines is read too', () => {
    const dir = promoteCopy((copy) =>
      append(copy, 'service.ts', "const x = () =>\n  promoteError(\n    'invalid_destination',\n    {\n      field: 'destination',\n      reason: 'x_multiline',\n    }\n  );")
    );
    expect(missing(reasonsFromSources(dir).pairs)).toEqual(['invalid_destination:x_multiline']);
  });

  it('(positive control) a call in another file of src/lib/promote is read too', () => {
    const dir = promoteCopy((copy) => writeFileSync(path.join(copy, 'x-new-file.ts'), "export const x = () => promoteError('not_found', { reason: 'x_new_file' });\n"));
    expect(missing(reasonsFromSources(dir).pairs)).toEqual(['not_found:x_new_file']);
  });

  it('(positive control) a new reason given as an expression fails the check', () => {
    const dir = promoteCopy((copy) => append(copy, 'service.ts', "const y = () => promoteError('gh_failed', { reason: other.reason });"));
    expect(reasonsFromSources(dir).dynamic).toContain('service.ts#gh_failed:other.reason');
  });

  it('(positive control) a second shorthand `reason` is a new entry (not folded into the first)', () => {
    const dir = promoteCopy((copy) => append(copy, 'service.ts', "const z = (reason: string) => promoteError('gh_failed', { reason });"));
    const dynamic = reasonsFromSources(dir).dynamic;
    expect(dynamic).toContain('service.ts#gh_failed:reason');
    expect([...dynamic].sort()).not.toEqual(DYNAMIC_REASONS.map(([name]) => name).sort());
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
