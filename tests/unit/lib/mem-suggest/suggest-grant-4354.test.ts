/**
 * `decision_grant_expired` is the full list's only (Issue #4354 PR1c; re-instruction 1, claude P2-2):
 * quiet keeps its seven codes (design `mem-prompt-4226.md` §3.2 is not rewritten), and the quiet line
 * with every quiet code at once, and 999+ items, stays within its 280 bytes (§3.4).
 *
 * The public entrance (re-instruction 2, codex r2 P2-1, the PM's choice (a)): `mem check --suggest`
 * (`memSuggest`, full) evaluates first, and the evaluation closes one's own grant past its expiry; the
 * same answer then names that grant under `decision_grant_expired` ("closed by its expiry; make a new
 * one to go on"). Another instance's grant is not named; quiet names none. The database is a file in a
 * `mkdtemp` sandbox under `os.tmpdir()` (the harness), removed after each test; gh is a fake.
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getMemRecord } from '@/lib/db/mem-db';
import { formatQuietLine, MEM_SUGGEST_QUIET_LINE_MAX_BYTES } from '@/lib/mem-suggest/rules';
import { memAddItem } from '@/lib/mem/service';
import type { MemWriteResponse } from '@/types/mem';
import { MEM_SUGGEST_QUIET_CODES, type MemSuggestResponse } from '@/types/mem-suggest';
import { SuggestWorld } from './suggest-harness';

const HOUR = 60 * 60 * 1000;
const w = new SuggestWorld();

beforeEach(() => {
  w.open('mem-suggest-grant-4354-');
  w.worktree('wt-1', [
    { id: 'claude', cliTool: 'claude' },
    { id: 'codex', cliTool: 'codex' },
  ]);
  w.on();
});
afterEach(() => w.close());

/** A grant (a decision with an expiry and no destination) by `instanceId`, its expiry an hour ahead. */
async function grant(instanceId: string): Promise<string> {
  const made = await memAddItem(w.db, 'wt-1', { instanceId, kind: 'decision', text: 'a grant', expiresAt: new Date(w.t + HOUR).toISOString() }, w.deps());
  if (made.status !== 201) throw new Error(`grant: ${JSON.stringify(made.body)}`);
  return (made.body as MemWriteResponse).item.id;
}

const grantHits = (body: MemSuggestResponse) => body.suggestions.filter((hit) => hit.code === 'decision_grant_expired');

const QUIET_BEFORE_4354 = ['now_missing', 'now_stale', 'decision_unreflected', 'manual_stale', 'open_count', 'evidence_missing', 'decision_no_destination'];

describe('[#4354 PR1c] decision_grant_expired and the quiet line', () => {
  it('quiet’s codes are the seven it had; decision_grant_expired is not one of them', () => {
    expect([...MEM_SUGGEST_QUIET_CODES].sort()).toEqual([...QUIET_BEFORE_4354].sort());
    expect(MEM_SUGGEST_QUIET_CODES).not.toContain('decision_grant_expired');
  });

  it('every quiet code at once, 999+ items: the line is within 280 bytes', () => {
    const hits = MEM_SUGGEST_QUIET_CODES.map((code, index) => ({ code, itemIds: Array.from({ length: 200 }, (_, n) => `id-${index}-${n}`) }));
    const line = formatQuietLine(hits);
    expect(line).not.toBeNull();
    expect(line).toContain('999+');
    expect(Buffer.byteLength(line as string, 'utf8')).toBeLessThanOrEqual(MEM_SUGGEST_QUIET_LINE_MAX_BYTES);
  });
});

describe('[#4354 PR1c] mem check --suggest names the grant its evaluation closed by its expiry (codex r2 P2-1)', () => {
  it('one’s own grant past its expiry: closed by the evaluation, and named in the same answer', async () => {
    const id = await grant('claude');
    w.t += 2 * HOUR;
    const answered = await w.suggest(true);
    expect(answered.status).toBe(200);
    const hits = grantHits(answered.body as MemSuggestResponse);
    expect(hits.map((hit) => hit.itemIds)).toEqual([[id]]);
    expect(hits[0].message).toContain('期限で閉じました');
    expect(getMemRecord(w.db, id)).toMatchObject({ state: 'closed', closeReason: 'condition' });
  });

  it('another instance’s grant closed by the same evaluation is not named', async () => {
    const id = await grant('codex');
    w.t += 2 * HOUR;
    const answered = await w.suggest(true);
    expect(grantHits(answered.body as MemSuggestResponse)).toEqual([]);
    expect(getMemRecord(w.db, id)?.state).toBe('closed');
  });

  it('(control) a grant before its expiry: open, not named', async () => {
    const id = await grant('claude');
    w.t += HOUR / 2;
    expect(grantHits((await w.suggest(true)).body as MemSuggestResponse)).toEqual([]);
    expect(getMemRecord(w.db, id)?.state).toBe('open');
  });

  it('quiet names none (it keeps its seven codes)', async () => {
    await grant('claude');
    w.t += 2 * HOUR;
    expect(grantHits(await w.quiet())).toEqual([]);
  });
});

describe('[#4354 PR1c] the count of the prompts reads the request’s clock (issuecomment-7421145365)', () => {
  // The service's count (`countOpenItems` → `open_count`) on quiet, which evaluates nothing: the
  // grants stay open past their expiry. The clock is 2099, so the wall clock is always before
  // their expiry — counting with `Date.now()` would count them.
  const FAR = Date.parse('2099-01-01T00:00:00Z');
  const openCount = (body: MemSuggestResponse) => body.suggestions.filter((hit) => hit.code === 'open_count');

  it('grants past their expiry on the request’s clock are not counted (no open_count)', async () => {
    w.t = FAR;
    for (let n = 0; n < 20; n += 1) await grant('claude');
    w.t += 2 * HOUR;
    expect(openCount(await w.quiet())).toEqual([]);
  });

  it('(control) the same grants before their expiry are counted (open_count at the warning)', async () => {
    w.t = FAR;
    for (let n = 0; n < 20; n += 1) await grant('claude');
    w.t += HOUR / 2;
    expect(openCount(await w.quiet()).length).toBe(1);
  });
});
