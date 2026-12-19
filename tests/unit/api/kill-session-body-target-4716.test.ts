/**
 * #4716: kill-session reads the body; a target passed in the body never stops
 * every session of the worktree.
 *
 * The table is the direct product (defineTableTest; oracle
 * `./kill-session-body-target-4716.oracle`, written from the PM disposition):
 * body { none, empty (Content-Type: application/json), whitespace-only, `{}`,
 * object without target keys, each of the four target keys, malformed JSON,
 * array, string, number, null } × query { none, instance, cliTool, both }.
 *
 * The target key axis is generated from the route's one exported constant
 * (`config.killSessionBodyTargetKeys`); the oracle's four literal keys are
 * merged into the axis and checked against the route constant so the missing
 * key also has its own red row under a mutation.
 *
 * Before the fix the rows with a target key or a broken non-object body are
 * red (the route ignores the body and answers 200), while the empty / `{}` /
 * keyless rows are green before and after.
 *
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import Database from 'better-sqlite3';
import { runMigrations } from '@/lib/db/db-migrations';
import type { Worktree } from '@/types/models';

vi.mock('@/lib/logger', () => ({
  createLogger: () => {
    const quiet = () => undefined;
    return { info: quiet, warn: quiet, error: quiet, debug: quiet };
  },
}));

vi.mock('@/lib/ws-server', () => ({ broadcast: vi.fn() }));

vi.mock('@/lib/db/db-instance', () => {
  let mockDb: Database.Database | null = null;
  return {
    getDbInstance: () => {
      if (!mockDb) throw new Error('Mock database not initialized');
      return mockDb;
    },
    setMockDb: (db: Database.Database) => { mockDb = db; },
    closeDbInstance: () => { mockDb?.close(); mockDb = null; },
  };
});

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    deleteSessionState: vi.fn(),
    deleteAllMessages: vi.fn(),
    deleteMessagesByCliTool: vi.fn(),
    deleteMessagesByInstance: vi.fn(),
    recomputeLastUserMessage: vi.fn(),
  };
});

vi.mock('@/lib/auto-yes-lifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auto-yes-lifecycle')>();
  return { ...actual, releaseAutoYes: vi.fn() };
});

vi.mock('@/lib/session/session-starting-state', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/session/session-starting-state')>();
  return { ...actual, clearSessionStarting: vi.fn() };
});

vi.mock('@/lib/session/role-launch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/session/role-launch')>();
  return { ...actual, forgetLaunchRoleEvidence: vi.fn() };
});

vi.mock('@/lib/cli-tools/session-ownership', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cli-tools/session-ownership')>();
  return {
    ...actual,
    checkSessionOwnership: vi.fn(async () => ({ verdict: 'owned', sessionPath: null })),
  };
});

vi.mock('@/lib/verification/session-kill-ledger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/verification/session-kill-ledger')>();
  return { ...actual, appendSessionKillRecord: vi.fn() };
});

import * as killSessionRoute from '@/app/api/worktrees/[id]/kill-session/route';
import {
  upsertWorktree,
  deleteSessionState,
  deleteAllMessages,
  deleteMessagesByCliTool,
  deleteMessagesByInstance,
  recomputeLastUserMessage,
} from '@/lib/db';
import { setAgentInstances } from '@/lib/db/agent-instances-db';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { CLI_TOOL_IDS } from '@/lib/cli-tools/types';
import { checkSessionOwnership } from '@/lib/cli-tools/session-ownership';
import { releaseAutoYes } from '@/lib/auto-yes-lifecycle';
import { clearSessionStarting } from '@/lib/session/session-starting-state';
import { forgetLaunchRoleEvidence } from '@/lib/session/role-launch';
import { appendSessionKillRecord } from '@/lib/verification/session-kill-ledger';
import { broadcast } from '@/lib/ws-server';
import { defineTableTest } from '@tests/helpers/table-test';
import {
  TARGET_KEYS as ORACLE_TARGET_KEYS,
  QUERIES,
  bodyTargetObservation,
  type Observation,
  type QueryAxis,
} from './kill-session-body-target-4716.oracle';

type RouteWithBodyTargetConfig = typeof killSessionRoute & {
  config?: { killSessionBodyTargetKeys?: readonly string[] };
};

const routeKeys = (killSessionRoute as unknown as RouteWithBodyTargetConfig).config
  ?.killSessionBodyTargetKeys;

/** The route constant drives the key axis; the four oracle keys keep every key's row present. */
const KEY_AXIS = Array.from(new Set([...(routeKeys ?? []), ...ORACLE_TARGET_KEYS]));

const BODY_AXIS = [
  'none',
  'empty-json',
  'whitespace-only',
  'empty-object',
  'no-target-keys',
  ...KEY_AXIS.map((key) => `target-key:${key}`),
  'malformed-json',
  'array',
  'string',
  'number',
  'null',
] as const;

const QUERY_STRING: Record<QueryAxis, string> = {
  none: '',
  instance: '?instance=codex',
  cliTool: '?cliTool=claude',
  both: '?instance=codex&cliTool=codex',
};

const WORKTREE_ID = 'wt-4716';
const RUNNING = new Set(['claude:claude', 'codex:codex']);

const killed: string[] = [];
let isRunningCalls = 0;
let stopPollersSpy: ReturnType<typeof vi.spyOn>;

function requestFor(bodyId: string, query: QueryAxis): NextRequest {
  const url = `http://localhost:3000/api/worktrees/${WORKTREE_ID}/kill-session${QUERY_STRING[query]}`;
  if (bodyId === 'none') {
    return new NextRequest(url, { method: 'POST' });
  }
  const headers = { 'Content-Type': 'application/json' };
  if (bodyId === 'empty-json') {
    return new NextRequest(url, { method: 'POST', headers, body: '' });
  }
  if (bodyId === 'whitespace-only') {
    return new NextRequest(url, { method: 'POST', headers, body: ' \n\t ' });
  }
  let body: string;
  if (bodyId === 'empty-object') {
    body = '{}';
  } else if (bodyId === 'no-target-keys') {
    body = JSON.stringify({ foo: 'bar' });
  } else if (bodyId.startsWith('target-key:')) {
    body = JSON.stringify({ [bodyId.slice('target-key:'.length)]: 'opencode' });
  } else if (bodyId === 'malformed-json') {
    body = '{"instanceId":';
  } else if (bodyId === 'array') {
    body = '["instanceId"]';
  } else if (bodyId === 'string') {
    body = '"instanceId"';
  } else if (bodyId === 'number') {
    body = '42';
  } else if (bodyId === 'null') {
    body = 'null';
  } else {
    throw new Error(`unknown body id: ${bodyId}`);
  }
  return new NextRequest(url, { method: 'POST', headers, body });
}

describe('POST /api/worktrees/:id/kill-session — body target keys (Issue #4716)', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = new Database(':memory:');
    runMigrations(db);
    const { setMockDb } = await import('@/lib/db/db-instance');
    setMockDb(db);

    const worktree: Worktree = {
      id: WORKTREE_ID,
      name: 'Body target',
      path: `/path/to/${WORKTREE_ID}`,
      repositoryPath: '/path/to/repo',
      repositoryName: 'repo',
      cliToolId: 'claude',
    };
    upsertWorktree(db, worktree);
    setAgentInstances(db, WORKTREE_ID, [
      { id: 'codex', cliTool: 'codex', alias: 'Codex', order: 0 },
    ]);

    killed.length = 0;
    isRunningCalls = 0;
    vi.clearAllMocks();

    vi.mocked(checkSessionOwnership).mockResolvedValue({ verdict: 'owned', sessionPath: null });
    vi.mocked(releaseAutoYes).mockImplementation(() => {});
    vi.mocked(clearSessionStarting).mockImplementation(() => {});
    vi.mocked(forgetLaunchRoleEvidence).mockImplementation(() => {});
    vi.mocked(appendSessionKillRecord).mockImplementation(() => {});
    vi.mocked(broadcast).mockImplementation(() => {});
    vi.mocked(deleteSessionState).mockImplementation(() => {});
    vi.mocked(deleteAllMessages).mockImplementation(() => {});
    vi.mocked(deleteMessagesByCliTool).mockImplementation(() => {});
    vi.mocked(deleteMessagesByInstance).mockImplementation(() => {});
    vi.mocked(recomputeLastUserMessage).mockImplementation(() => {});

    const manager = CLIToolManager.getInstance();
    for (const tool of CLI_TOOL_IDS) {
      const impl = manager.getTool(tool);
      vi.spyOn(impl, 'isRunning').mockImplementation(async (_worktreeId, instance) => {
        isRunningCalls += 1;
        return RUNNING.has(`${tool}:${instance ?? tool}`);
      });
      vi.spyOn(impl, 'killSession').mockImplementation(async (_worktreeId, instance) => {
        killed.push(`${tool}:${instance ?? tool}`);
      });
    }
    stopPollersSpy = vi.spyOn(manager, 'stopPollers').mockImplementation(async () => {});
  });

  afterEach(async () => {
    const { closeDbInstance } = await import('@/lib/db/db-instance');
    closeDbInstance();
    vi.restoreAllMocks();
  });

  it('route exports the four target keys as one constant', () => {
    expect(routeKeys).toBeDefined();
    expect(routeKeys).toHaveLength(4);
    expect([...routeKeys!].sort()).toEqual([...ORACLE_TARGET_KEYS].sort());
  });

  defineTableTest<Observation>({
    name: '[#4716] body target keys × query scope',
    axes: {
      body: {
        values: BODY_AXIS,
        neutral: 'none',
        alike: [
          { value: 'empty-json', reason: '空の本文（Content-Type: application/json）は宛先なしで今のまま' },
          { value: 'whitespace-only', reason: '空白だけの本文は空として今のまま' },
          { value: 'empty-object', reason: '{} は宛先の鍵が無いので今のまま' },
          { value: 'no-target-keys', reason: '宛先の鍵の無いオブジェクトは今のまま' },
        ],
      },
      query: {
        values: QUERIES,
        neutral: 'none',
      },
    },
    oracle: bodyTargetObservation,
    run: async (row) => {
      const bodyId = row.body as string;
      const query = row.query as QueryAxis;
      const response = await killSessionRoute.POST(requestFor(bodyId, query), {
        params: Promise.resolve({ id: WORKTREE_ID }),
      });
      const body = (await response.json()) as Record<string, unknown>;
      const keys = Object.keys(body).sort();
      const errorShape =
        response.status === 400
          ? keys.length === 1 && keys[0] === 'error' && typeof body.error === 'string' && body.error.length > 0
            ? 'error-only'
            : 'unexpected'
          : null;
      const zeroChecks =
        response.status === 400
          ? {
              ownership: vi.mocked(checkSessionOwnership).mock.calls.length,
              isRunning: isRunningCalls,
              killSession: killed.length,
              releaseAutoYes: vi.mocked(releaseAutoYes).mock.calls.length,
              forgetLaunchRoleEvidence: vi.mocked(forgetLaunchRoleEvidence).mock.calls.length,
              clearSessionStarting: vi.mocked(clearSessionStarting).mock.calls.length,
              ledger: vi.mocked(appendSessionKillRecord).mock.calls.length,
              messageDeletes:
                vi.mocked(deleteAllMessages).mock.calls.length +
                vi.mocked(deleteMessagesByCliTool).mock.calls.length +
                vi.mocked(deleteMessagesByInstance).mock.calls.length,
              deleteSessionState: vi.mocked(deleteSessionState).mock.calls.length,
              recomputeLastUserMessage: vi.mocked(recomputeLastUserMessage).mock.calls.length,
              broadcast: vi.mocked(broadcast).mock.calls.length,
              stopPollers: stopPollersSpy.mock.calls.length,
            }
          : null;
      return {
        status: response.status,
        killed: [...killed].sort(),
        errorShape: errorShape === 'error-only' ? 'error-only' : errorShape === null ? null : 'unexpected',
        zeroChecks,
      };
    },
  });
});
