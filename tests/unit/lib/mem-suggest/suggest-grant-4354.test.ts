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
 * K1 (#4354 PR1c S19-1): every `it` of the full list (`mem check --suggest`) is held (`heldIt`): the
 * check runs inside the row's one window (`runRow`; the world's full `suggest` throws outside it), and
 * the whole database after it is the image before plus the effects named here — a grant closed by the
 * evaluation leaves its row, its end record and its notice (`closedByCondition`), a row's own change
 * inside the window (the version moved after W4) is named too. The `it`s of the exclusion list stay
 * plain: the two pure ones (the quiet codes, the quiet line) and the three of quiet (`--quiet` evaluates
 * and closes nothing; its count reads only).
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getMemRecord } from '@/lib/db/mem-db';
import { formatQuietLine, MEM_SUGGEST_QUIET_LINE_MAX_BYTES } from '@/lib/mem-suggest/rules';
import type { MemSuggestDeps } from '@/lib/mem-suggest/service';
import type { MemWriteResponse } from '@/types/mem';
import { MEM_SUGGEST_QUIET_CODES, type MemSuggestResponse } from '@/types/mem-suggest';
import { bound, expectDbAfter, inWindow, resolveEffects, runRow, type Effect } from '../mem/db-diff-4354';
import { closedByCondition } from '../mem/effects-4354';
import { fx } from '../mem/entrances-4354';
import { heldIt } from '../mem/held-table-4354';
import { BASE as BASE_T, SuggestWorld } from './suggest-harness';

const HOUR = 60 * 60 * 1000;

/** The world whose full check (`mem check --suggest`) is an entrance: called outside the row's window it throws (S19-1 H1). */
class HeldSuggestWorld extends SuggestWorld {
  async suggest(full: boolean, instanceId: string | null = 'claude', worktreeId = 'wt-1', extra: Partial<MemSuggestDeps> = {}) {
    if (full) inWindow('memSuggest (full)');
    return super.suggest(full, instanceId, worktreeId, extra);
  }
}

const w = new HeldSuggestWorld();

/** The full check in the row's window; the database after it held to the image before plus `effects`. */
async function checkHeld(effects: () => Effect[], rewrites = 0, instanceId = 'claude') {
  const run = await runRow(w.db, () => w.suggest(true, instanceId));
  const inc = (instance: string) =>
    (w.db.prepare('SELECT incarnation FROM mem_instance_incarnations WHERE worktree_id = ? AND instance_id = ?').get('wt-1', instance) as { incarnation: string } | undefined)
      ?.incarnation;
  const wtInc = (w.db.prepare('SELECT incarnation FROM mem_worktree_incarnations WHERE worktree_id = ?').get('wt-1') as { incarnation: string } | undefined)?.incarnation;
  expectDbAfter(run.before, run.after, resolveEffects(effects(), { repo: w.repo, wtInc, inc: inc('claude'), codexInc: inc('codex') }), { rewrites });
  return run.value;
}

/** A grant the full check's evaluation closes at `at` (its expiry `expiry`, made an hour before it, by `owner`). */
function closedGrant(id: string, expiry: number, at: number, owner: 'claude' | 'codex' = 'claude', evaluatedVersion = 1): Effect[] {
  return closedByCondition({
    id,
    evaluatedVersion,
    condition: { schema: 1, type: 'at', epochMs: expiry, offset: '+00:00', expires: true },
    type: 'at',
    observation: { source: 'at', observedAt: new Date(at).toISOString(), facts: { epochMs: expiry } },
    endReason: 'time-passed',
    outcome: 'unknown',
    // The full check evaluates through `memList` (W4) for the caller.
    trigger: 'list',
    triggeredBy: { worktreeId: 'wt-1', instanceId: 'claude' },
    owner: { worktreeId: 'wt-1', instanceId: owner, cliToolId: owner, inc: bound(owner === 'claude' ? 'inc' : 'codexInc') },
    itemCreatedAt: expiry - HOUR,
    at,
    branch: 'feature/x',
  });
}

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
  const made = await fx.add(w.db, 'wt-1', { instanceId, kind: 'decision', text: 'a grant', expiresAt: new Date(w.t + HOUR).toISOString() }, w.deps());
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
  heldIt('one’s own grant past its expiry: closed by the evaluation, and named in the same answer', async () => {
    const id = await grant('claude');
    w.t += 2 * HOUR;
    const answered = await checkHeld(() => closedGrant(id, BASE_T + HOUR, w.t));
    expect(answered.status).toBe(200);
    const hits = grantHits(answered.body as MemSuggestResponse);
    expect(hits.map((hit) => hit.itemIds)).toEqual([[id]]);
    expect(hits[0].message).toContain('期限で閉じました');
    expect(getMemRecord(w.db, id)).toMatchObject({ state: 'closed', closeReason: 'condition' });
  });

  heldIt('another instance’s grant closed by the same evaluation is not named', async () => {
    const id = await grant('codex');
    w.t += 2 * HOUR;
    const answered = await checkHeld(() => closedGrant(id, BASE_T + HOUR, w.t, 'codex'));
    expect(grantHits(answered.body as MemSuggestResponse)).toEqual([]);
    expect(getMemRecord(w.db, id)?.state).toBe('closed');
  });

  heldIt('(control) a grant before its expiry: open, not named', async () => {
    const id = await grant('claude');
    w.t += HOUR / 2;
    expect(grantHits((await checkHeld(() => [])).body as MemSuggestResponse)).toEqual([]);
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

// ---------------------------------------------------------------------------
// #4354 PR1c S19 §4 (r3 codex P2-1・P2-2 = claude P3-5・P3-4)
// ---------------------------------------------------------------------------

const SECOND = 1000;
const CLOSED_WORDING = '期限を過ぎた許可（行き先の無い期限つきの decision）を期限で閉じました。続けるなら新しく作ってください';
const OPEN_WORDING = '期限を過ぎた許可（行き先の無い期限つきの decision）がまだ開いています。続けるなら期限を延ばし、要らなければ close してください';
const MIXED_WORDING =
  '期限を過ぎた許可（行き先の無い期限つきの decision）があります。期限で閉じたものは続けるなら新しく作り、まだ開いているものは期限を延ばすか close してください';

/** A grant whose expiry is `expiry` (made an hour before it). */
async function grantAt(instanceId: string, expiry: number): Promise<string> {
  const saved = w.t;
  w.t = expiry - HOUR;
  const id = await grant(instanceId);
  w.t = saved;
  return id;
}

const grantView = (body: MemSuggestResponse) => grantHits(body).map((hit) => ({ itemIds: hit.itemIds, message: hit.message, command: hit.command }));

describe('[#4354 PR1c S19] decision_grant_expired says "closed" only of the rows closed when the check answers (r3 P2-1)', () => {
  heldIt('the expiry passes between the evaluation (W4: 1 s before) and the read (W5: 1 s after): open, named, not said closed', async () => {
    const expiry = BASE_T + 3 * HOUR;
    const id = await grantAt('claude', expiry);
    w.t = expiry - SECOND;
    w.inject = { at: 'W4', change: () => void (w.t = expiry + SECOND) };
    // Nothing written: the evaluation came before the expiry, and the read closes nothing.
    const answered = await checkHeld(() => []);
    expect(answered.status).toBe(200);
    expect(grantView(answered.body as MemSuggestResponse)).toEqual([{ itemIds: [id], message: OPEN_WORDING, command: 'commandmate mem list' }]);
    expect(getMemRecord(w.db, id)?.state).toBe('open');
  });

  heldIt('one closed by the evaluation and one open past its expiry at the read: one hit, both ids, the wording of both', async () => {
    const early = BASE_T + 3 * HOUR;
    const late = early + 10 * SECOND;
    const closed = await grantAt('claude', early);
    const open = await grantAt('claude', late);
    w.t = early + SECOND;
    w.inject = { at: 'W4', change: () => void (w.t = late + SECOND) };
    const answered = await checkHeld(() => closedGrant(closed, early, early + SECOND));
    expect(grantView(answered.body as MemSuggestResponse)).toEqual([{ itemIds: [closed, open].sort(), message: MIXED_WORDING, command: 'commandmate mem list' }]);
    expect([getMemRecord(w.db, closed)?.state, getMemRecord(w.db, open)?.state]).toEqual(['closed', 'open']);
  });

  heldIt('(control) every named row closed by the evaluation: the wording says closed', async () => {
    const expiry = BASE_T + 3 * HOUR;
    const id = await grantAt('claude', expiry);
    w.t = expiry + SECOND;
    const answered = await checkHeld(() => closedGrant(id, expiry, expiry + SECOND));
    expect(grantView(answered.body as MemSuggestResponse)).toEqual([{ itemIds: [id], message: CLOSED_WORDING, command: 'commandmate mem list' }]);
  });
});

describe('[#4354 PR1c S19] "grants this check closed" are the rows open before, ended by time-passed, same condition, version + 1 (r3 P2-2)', () => {
  heldIt('a stored promoted decision, no destination, marked, past its expiry: closed as before, not named', async () => {
    const expiry = BASE_T + 3 * HOUR;
    const id = await grantAt('claude', expiry);
    w.db.prepare("UPDATE mem_items SET state = 'promoted' WHERE id = ?").run(id);
    w.t = expiry + SECOND;
    const answered = await checkHeld(() => closedGrant(id, expiry, expiry + SECOND));
    expect(answered.status).toBe(200);
    expect(grantHits(answered.body as MemSuggestResponse)).toEqual([]);
    expect(getMemRecord(w.db, id)).toMatchObject({ state: 'closed', closeReason: 'condition' });
  });

  heldIt('the version moved once more after the evaluation (W4): not named, skipped as version_changed', async () => {
    const expiry = BASE_T + 3 * HOUR;
    const id = await grantAt('claude', expiry);
    w.t = expiry + SECOND;
    w.inject = { at: 'W4', change: () => void w.db.prepare('UPDATE mem_items SET version = version + 1 WHERE id = ?').run(id) };
    // The close (version 2), then the row's own input after W4 (version 3): the item's row written twice.
    const closing = (): Effect[] => {
      const [item, ...rest] = closedGrant(id, expiry, expiry + SECOND);
      return [{ ...item, values: { ...item.values, version: 3 } }, ...rest];
    };
    const body = (await checkHeld(closing, 1)).body as MemSuggestResponse;
    expect(grantHits(body)).toEqual([]);
    expect(body.skipped).toContainEqual({ code: 'decision_unreflected', reason: 'version_changed', itemId: id });
  });

  heldIt('a person’s grant (created_by human) closed by the evaluation is named to any caller (ownsOrPerson, as now)', async () => {
    const expiry = BASE_T + 3 * HOUR;
    const id = await grantAt('codex', expiry);
    w.db.prepare("UPDATE mem_items SET created_by = 'human', updated_by = 'human' WHERE id = ?").run(id);
    w.t = expiry + SECOND;
    const answered = await checkHeld(() => closedGrant(id, expiry, expiry + SECOND, 'codex'), 0, 'claude');
    expect(grantView(answered.body as MemSuggestResponse)).toEqual([{ itemIds: [id], message: CLOSED_WORDING, command: 'commandmate mem list' }]);
    expect(getMemRecord(w.db, id)?.state).toBe('closed');
  });
});
