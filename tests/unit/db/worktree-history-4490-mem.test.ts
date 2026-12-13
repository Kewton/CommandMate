/**
 * Issue #4490 PR1 — mem conditions on records of a deleted worktree (design
 * `design-4490-pr1-v4.md` §4b).
 *
 * The delete closes what was in flight (`cancelled`). That `cancelled` is the
 * delete's, not a verdict on the work an item waits for, so a condition naming
 * a task / verify run / schedule run / relay of the deleted worktree reads it as
 * gone (unknown) and the item stays open — before #4490 the row vanished and
 * read as gone the same way.
 *
 * Negative control: before the delete the same conditions are evaluated
 * against the live record (not-met while it runs).
 *
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({
  createLogger: () => {
    const quiet = () => undefined;
    return { info: quiet, warn: quiet, error: quiet, debug: quiet, withContext: () => ({}) };
  },
}));

import { createTask, type CreateTaskInput } from '@/lib/db/tasks-db';
import { createVerificationRun } from '@/lib/db/verification-db';
import { createRelay } from '@/lib/db/relay-db';
import { deleteWorktreesByIds } from '@/lib/db/worktree-db';
import { memCheck } from '@/lib/mem/service';
import type { MemCheckResponse, MemConditionView } from '@/types/mem';
import { MemWorld } from '../lib/mem/mem-4222-harness';

const world = new MemWorld();

beforeEach(() => {
  world.open('mem-4490-');
  world.worktree('wt-1', [{ id: 'claude', cliTool: 'claude' }]);
  world.worktree('wt-2', [{ id: 'claude', cliTool: 'claude' }]);
  world.setMode('on');
});
afterEach(() => world.close());

const resultsOf = async (): Promise<Record<string, MemConditionView>> => {
  const outcome = await memCheck(world.db, { via: 'worktree', worktreeId: 'wt-1' }, { instanceId: 'claude' }, world.deps());
  expect(outcome.status).toBe(200);
  const out: Record<string, MemConditionView> = {};
  for (const entry of (outcome.body as MemCheckResponse).results) out[entry.itemId] = entry.condition;
  return out;
};

describe('#4490 §4b: a mem condition on a record of a deleted worktree', () => {
  it('task / verify / schedule / relay of the deleted worktree read as gone; the items stay open', async () => {
    const task = createTask(world.db, {
      worktreeId: 'wt-2',
      cliToolId: 'claude',
      contract: { title: 't', goal: 'g' } as unknown as CreateTaskInput['contract'],
      status: 'running',
    });
    const run = createVerificationRun(world.db, { worktreeId: 'wt-2', trigger: 'manual' as never });
    const now = Date.now();
    world.db
      .prepare(`INSERT INTO scheduled_executions (id, worktree_id, name, message, created_at, updated_at) VALUES ('s2', 'wt-2', 'n', 'm', ?, ?)`)
      .run(now, now);
    world.db
      .prepare(`INSERT INTO execution_logs (id, schedule_id, worktree_id, message, status, started_at, created_at) VALUES ('log-2', 's2', 'wt-2', 'm', 'running', ?, ?)`)
      .run(now, now);
    const relay = createRelay(world.db, {
      from: { worktreeId: 'wt-1', instanceId: 'claude' },
      to: { worktreeId: 'wt-2', instanceId: 'claude' },
      hops: 1,
      expiresAt: now + 60 * 60 * 1000,
      now,
    });

    const items = {
      task: await world.add('next', `session:task:${task.id}`),
      verify: await world.add('next', `session:verify:${run.id}`),
      schedule: await world.add('next', 'session:schedule:log-2'),
      relay: await world.add('next', `relay:${relay.id}`),
    };

    // Negative control: the live records are read (each still running / open).
    const before = await resultsOf();
    for (const item of Object.values(items)) expect(before[item.id]).toMatchObject({ result: 'not-met', closed: false });

    deleteWorktreesByIds(world.db, ['wt-2']);

    const after = await resultsOf();
    for (const [kind, item] of Object.entries(items)) {
      expect([kind, after[item.id]]).toEqual([kind, expect.objectContaining({ result: 'unknown', closed: false })]);
      expect(world.itemState(item.id)).not.toBe('closed');
    }
  });
});
