/**
 * The start preview answers within its own deadline (Issue #5025): whatever does not
 * return, the server says something before the screen gives up, and a deadline that
 * passed is never read as "nothing to ask".
 *
 * Time is vitest's (`setTimeout`, `clearTimeout`, `Date`); nothing waits for the real
 * clock. What "does not return" is a promise held until the end of the test, then
 * released, so that no reading outlives its database (a migrated file under
 * `os.tmpdir()`).
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Every warning, with the name its logger was made under. */
const logged = vi.hoisted(() => ({ warnings: [] as Array<{ logger: string; args: unknown[] }> }));
vi.mock('@/lib/logger', () => ({
  createLogger: (logger: string) => {
    const quiet = () => undefined;
    const warn = (...args: unknown[]): void => {
      logged.warnings.push({ logger, args });
    };
    return { info: quiet, warn, error: quiet, debug: quiet, withContext: () => ({}) };
  },
}));

// Loaded before the clock is replaced: a module the preview loads on its way takes no fake time.
import '@/lib/mem/git-observe';
import type { BriefBuildDeps, BriefTimeBudget } from '@/lib/brief/build';
import { readMemSource, readStateSource, type BriefSourceReader } from '@/lib/brief/sources';
import { getMemSettings, saveMemSettings } from '@/lib/db/mem-db';
import { openBoundary, readInstanceLifetime } from '@/lib/db/session-brief-db';
import * as previewModule from '@/lib/handoff/preview';
import type { StartPreviewResponse } from '@/lib/handoff/preview';
import { START_PREVIEW_TIMEOUT_MS } from '@/lib/handoff/screen-client';
import type { MemServiceDeps } from '@/lib/mem/service';
import { BriefWorld, resetBriefMemory } from '../brief/brief-4223-harness';

const world = new BriefWorld();

const WITHIN_MS = 1_500;
const NO_ANSWER = '1,500 ms 進めても答えが無い';

interface Answer {
  status: number;
  body: unknown;
}

/** The promises held by the test, released at its end. */
let releases: Array<() => void> = [];
let over = false;
/** The preview started by the test, awaited at its end. */
let running: Promise<void> | null = null;
/** How many times a membership observed the worktree's HEAD (twice each). */
let observed = 0;

/** Does not return until the test is over; from then on nothing is held. */
function held(): Promise<void> {
  if (over) return Promise.resolve();
  return new Promise<void>((resolve) => releases.push(resolve));
}

/** Let everything that waits for no timer go on (`setImmediate` is the real one). */
async function turns(): Promise<void> {
  for (let n = 0; n < 20; n += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  releases = [];
  over = false;
  running = null;
  observed = 0;
  logged.warnings = [];
  resetBriefMemory();
  world.open('start-preview-deadline-5025-');
  world.worktree('wt-1', [{ id: 'claude', cliTool: 'claude' }]);
  const current = getMemSettings(world.db, world.repo);
  saveMemSettings(world.db, world.repo, {
    version: current.version,
    features: { ...current.features, popup: true, injectOnStart: true },
    rules: [{ match: 'glob', pattern: '**', mode: 'on' }],
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(async () => {
  over = true;
  for (const release of releases) release();
  for (let n = 0; n < 20; n += 1) {
    await turns();
    await vi.advanceTimersByTimeAsync(1_000);
  }
  await running;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  world.close();
  resetBriefMemory();
});

function openPending(): string {
  return openBoundary(world.db, {
    worktreeId: 'wt-1',
    instanceId: 'claude',
    cliToolId: 'claude',
    lifetime: readInstanceLifetime(world.db, 'wt-1', 'claude'),
    kind: 'launch',
    evidence: 'launch',
    openedAt: Date.now(),
  }).id;
}

/**
 * Start the preview and move the clock 1,500 ms at most, 50 ms at a time.
 *
 * @param holdObserve - Whether this observation of HEAD (counted from 1) never returns
 * @param time - The build's share-out of its time, in place of the preview's own
 */
async function previewWithin(
  readers: BriefBuildDeps['readers'] = {},
  holdObserve: (nth: number) => boolean = () => false,
  time?: BriefTimeBudget
): Promise<Answer | typeof NO_ANSWER> {
  const deps = world.deps();
  const mem: MemServiceDeps = {
    ...deps,
    observe: async (dir) => {
      observed += 1;
      if (holdObserve(observed)) await held();
      return deps.observe!(dir);
    },
  };
  const seen: { answer: Answer | null } = { answer: null };
  running = previewModule
    .handoffStartPreview(world.db, 'wt-1', 'claude', { mem, brief: world.briefDeps({ target: mem, readers, ...(time ? { time } : {}) }) })
    .then(
      (outcome) => {
        seen.answer = { status: outcome.status, body: outcome.body };
      },
      (error: unknown) => {
        seen.answer = { status: 0, body: String(error) };
      }
    );
  await turns();
  for (let ms = 0; seen.answer === null && ms < WITHIN_MS; ms += 50) {
    await vi.advanceTimersByTimeAsync(50);
    await turns();
  }
  return seen.answer ?? NO_ANSWER;
}

/** What the screen would show: whether it asks, and the three lines (null: not read). */
function shown(answer: Answer | typeof NO_ANSWER) {
  if (answer === NO_ANSWER) return { answer };
  const body = answer.body as StartPreviewResponse;
  if (!body.show) return { status: answer.status, show: body.show };
  const lines = body.preview;
  return {
    status: answer.status,
    show: true,
    lines:
      lines === null
        ? null
        : { open: lines.open.count, questions: lines.humanQuestions, updated: lines.lastUpdatedAt !== null },
  };
}

describe('Issue #5025: no pending boundary, nothing is asked', () => {
  it.each(['none', 'claimed', 'sent', 'unknown', 'superseded', 'skipped'])(
    '境界が %s なら、所属を 1 回も聞かずに show:false だけを答える',
    async (state) => {
      if (state !== 'none') {
        const id = openPending();
        world.db.prepare('UPDATE session_brief_boundaries SET state = ?, settled_at = ? WHERE id = ?').run(state, Date.now(), id);
      }
      const answer = await previewWithin();
      expect({ answer, observed }).toEqual({ answer: { status: 200, body: { ok: true, show: false } }, observed: 0 });
    }
  );
});

describe('Issue #5025: the lines within the deadline', () => {
  it('gh が返らない Issue の条件が在っても、gh に聞かずに 3 行を出す', async () => {
    await world.add('next', 'issue:#1');
    openPending();
    world.fake.handler = async () => {
      await held();
      return { code: 1 };
    };
    const answer = shown(await previewWithin());
    expect({ answer, gh: world.fake.count((call) => call.file === 'gh') }).toEqual({
      answer: { status: 200, show: true, lines: { open: 1, questions: { count: 0, unknownSources: [] }, updated: true } },
      gh: 0,
    });
  });

  it('[対照] 期限の来た項目は、今どおり閉じて数えない', async () => {
    const ended = await world.add('waiting', 'at:2020-01-01T00:00+00:00', { text: 'ended' });
    await world.add('note', undefined, { text: 'kept' });
    openPending();
    const answer = shown(await previewWithin());
    expect({ answer, ended: world.itemState(ended.id) }).toEqual({
      answer: { status: 200, show: true, lines: { open: 1, questions: { count: 0, unknownSources: [] }, updated: true } },
      ended: 'closed',
    });
  });

  it('情報源が返らない時は、3 行を読めなかった事にして聞く', async () => {
    openPending();
    const state: BriefSourceReader = async (ctx) => {
      await held();
      return readStateSource(ctx);
    };
    expect(shown(await previewWithin({ state }))).toEqual({ status: 200, show: true, lines: null });
  });

  it('[対照] mem の情報源が 1,050 ms で答えた時は、正しい件数を出す', async () => {
    await world.add('note', undefined, { text: 'one' });
    await world.add('note', undefined, { text: 'two' });
    openPending();
    const mem: BriefSourceReader = async (ctx) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 1_050));
      return readMemSource(ctx);
    };
    expect(shown(await previewWithin({ mem }))).toEqual({
      status: 200,
      show: true,
      lines: { open: 2, questions: { count: 0, unknownSources: [] }, updated: true },
    });
  });

  it('mem の情報源だけが build の内側で時間切れになった時は、その 1 行を項目に数えず、3 行を読めなかった事にする', async () => {
    openPending();
    const mem: BriefSourceReader = async (ctx) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 600));
      return readMemSource(ctx);
    };
    const startedAt = Date.now();
    const answer = await previewWithin({ mem }, undefined, {
      totalMs: 1_100,
      membershipReserveMs: 0,
      evaluateMinMs: 400,
      evaluateCapMs: 700,
      evaluateReserveMs: 300,
      sourceCapMs: 200,
      sourceReserveMs: 0,
      externalQueries: 0,
    });
    // Answered before the lines' own deadline: it is not that one which made them null.
    expect({ answer: shown(answer), beforeTheLinesDeadline: Date.now() - startedAt < 1_100 }).toEqual({
      answer: { status: 200, show: true, lines: null },
      beforeTheLinesDeadline: true,
    });
  });

  it('[先に赤] mem の情報源の読みが投げた時は、その 1 行を項目に数えず、3 行を読めなかった事にして聞く', async () => {
    openPending();
    const mem: BriefSourceReader = () => {
      throw new Error('mem store gone');
    };
    expect(shown(await previewWithin({ mem }))).toEqual({ status: 200, show: true, lines: null });
  });

  it('[対照] derived で項目の一覧の所属が返らない時は、3 行を読めなかった事にして聞く', async () => {
    world.setMode('derived');
    openPending();
    // Two observations a membership: the first one, the build's, then the list's (the 5th).
    const answer = shown(await previewWithin({}, (nth) => nth === 5));
    // Seven: the list's held one, and the two of the final membership after it.
    expect({ answer, observed }).toEqual({ answer: { status: 200, show: true, lines: null }, observed: 7 });
  });
});

describe('Issue #5025: a membership that does not return is never "nothing to ask"', () => {
  const refusal = (answer: Answer | typeof NO_ANSWER) =>
    answer === NO_ANSWER
      ? { answer }
      : {
          status: answer.status,
          code: (answer.body as { code?: string }).code ?? null,
          saysShow: JSON.stringify(answer.body).includes('"show"'),
        };

  it('最初の所属が返らない時は 503 preview_timeout', async () => {
    openPending();
    const answer = await previewWithin({}, (nth) => nth === 1);
    expect(refusal(answer)).toEqual({ status: 503, code: 'preview_timeout', saysShow: false });
  });

  it('最後の所属が返らない時は 503 preview_timeout', async () => {
    openPending();
    let linesRead = false;
    const state: BriefSourceReader = (ctx) => {
      linesRead = true;
      return readStateSource(ctx);
    };
    // The first observation after the sources were read is the final membership's.
    const answer = await previewWithin({ state }, () => linesRead);
    expect(refusal(answer)).toEqual({ status: 503, code: 'preview_timeout', saysShow: false });
  });

  /** All the arguments of each record of a timed-out preview: a field too many is seen. */
  const records = (): unknown[][] =>
    logged.warnings
      .filter(({ logger, args }) => logger === 'handoff/preview' && args[0] === 'start-preview-timed-out')
      .map(({ args }) => args);

  it('[先に赤] 最初の所属の 503 は、段と経過 ms だけを 1 行記録する', async () => {
    openPending();
    await previewWithin({}, (nth) => nth === 1);
    expect(records()).toEqual([['start-preview-timed-out', { stage: 'first', elapsedMs: 1_100 }]]);
  });

  it('[先に赤] 最後の所属の 503 は、段と経過 ms だけを 1 行記録する', async () => {
    openPending();
    let linesRead = false;
    const state: BriefSourceReader = (ctx) => {
      linesRead = true;
      return readStateSource(ctx);
    };
    await previewWithin({ state }, () => linesRead);
    expect(records()).toEqual([['start-preview-timed-out', { stage: 'final', elapsedMs: 1_500 }]]);
  });
});

describe('Issue #5025: one deadline for the whole preview', () => {
  it('mode が変わって作り直した 2 回目が返らなくても、全体で 1,500 ms の内に答える', async () => {
    openPending();
    let builds = 0;
    const state: BriefSourceReader = async (ctx) => {
      builds += 1;
      if (builds === 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 600));
        world.setMode('derived');
      } else {
        await held();
      }
      return readStateSource(ctx);
    };
    const answer = await previewWithin({ state });
    const body = answer === NO_ANSWER ? null : (answer.body as { show?: boolean; preview?: unknown });
    const allowed = answer !== NO_ANSWER && (answer.status === 409 || (body?.show === true && body.preview === null));
    expect({ builds, answer: allowed ? 'preview:null か 409' : answer }).toEqual({ builds: 2, answer: 'preview:null か 409' });
  });

  it('サーバーの締め切りは 1,500 ms で画面の締め切りより短く、最後の確かめに 400 ms を残す', () => {
    const server: {
      START_PREVIEW_BOUNDARY_CHANGED: string;
      START_PREVIEW_SERVER_MS?: number;
      START_PREVIEW_FINAL_RESERVE_MS?: number;
    } = previewModule;
    const serverMs = server.START_PREVIEW_SERVER_MS ?? null;
    expect({
      serverMs,
      beforeTheScreen: serverMs !== null && serverMs < START_PREVIEW_TIMEOUT_MS,
      reserveMs: server.START_PREVIEW_FINAL_RESERVE_MS ?? null,
    }).toEqual({ serverMs: 1_500, beforeTheScreen: true, reserveMs: 400 });
  });

  it('[対照] 503 を受けた画面の読みは null（show:false と読まない）', async () => {
    // The suite's setup replaces fetchStartPreview for every file: the real one is taken here.
    const { fetchStartPreview } = await vi.importActual<typeof import('@/lib/handoff/screen-client')>('@/lib/handoff/screen-client');
    const answer = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: false, code: 'preview_timeout', message: 'timed out' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    vi.stubGlobal('fetch', answer);
    const read = await fetchStartPreview('wt-1', 'claude');
    expect({ read, asked: answer.mock.calls.length }).toEqual({ read: null, asked: 1 });
  });
});
