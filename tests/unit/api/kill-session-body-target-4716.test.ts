/**
 * #4716: kill-session reads the body; a target passed in the body never stops
 * every session of the worktree.
 *
 * The table is the direct product (defineTableTest; oracle
 * `./kill-session-body-target-4716.oracle`, written from the PM disposition and
 * the r1/r2 fixes): body { none, empty (Content-Type: application/json),
 * whitespace-only, `{}`, object without target keys, BOM + `{}`, exactly 64 KiB
 * (ASCII and multibyte), each of the four target keys, a target key with null
 * or empty-string value, malformed JSON, array, string, number, null, invalid
 * UTF-8, 65537 bytes (ASCII and multibyte), Content-Length claiming over
 * 64 KiB } × query { none, instance, cliTool, both }. The exact-64 KiB and
 * 65537-byte ASCII rows declare Content-Length explicitly. The Content-Length
 * over row also asserts `request.arrayBuffer` was not called.
 *
 * The target key axis is the oracle's four literal keys (not imported from the
 * route). Three separate tests pin the order: missing worktree (404), malformed
 * query (query's 400), and a roster conflict (the body's 400, no `code`).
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

import { POST } from '@/app/api/worktrees/[id]/kill-session/route';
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

/** The four target keys are the oracle's literals; the route constant is not imported. */
const KEY_AXIS = ORACLE_TARGET_KEYS;

const BODY_AXIS = [
  'none',
  'empty-json',
  'whitespace-only',
  'empty-object',
  'no-target-keys',
  'bom-object',
  'boundary-65536',
  'boundary-multibyte-65536',
  ...KEY_AXIS.map((key) => `target-key:${key}`),
  'target-key-null',
  'target-key-empty-string',
  'malformed-json',
  'array',
  'string',
  'number',
  'null',
  'invalid-utf8',
  'boundary-65537',
  'boundary-multibyte-65537',
  'content-length-over',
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

function paddedBody(base: string, bytes: number): string {
  const missing = bytes - Buffer.byteLength(base, 'utf8');
  if (missing < 0) throw new Error(`base is ${Buffer.byteLength(base, 'utf8')} bytes, over ${bytes}`);
  return base + ' '.repeat(missing);
}

function paddedObjectBody(bytes: number): string {
  return paddedBody(JSON.stringify({ note: 'ok' }), bytes);
}

function paddedMultibyteObjectBody(bytes: number): string {
  const body = paddedBody(JSON.stringify({ note: 'あ' }), bytes);
  if (Buffer.byteLength(body, 'utf8') !== bytes) {
    throw new Error(`multibyte body is not ${bytes} bytes`);
  }
  return body;
}

function utf8Bytes(text: string): number[] {
  return Array.from(new TextEncoder().encode(text));
}

function arrayBufferOf(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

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
  if (bodyId === 'content-length-over') {
    return new NextRequest(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Length': '65537' },
      body: JSON.stringify({ note: 'ok' }),
    });
  }
  if (bodyId === 'boundary-65536' || bodyId === 'boundary-65537') {
    const bytes = bodyId === 'boundary-65536' ? 65536 : 65537;
    return new NextRequest(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Length': String(bytes) },
      body: paddedObjectBody(bytes),
    });
  }
  let body: string | ArrayBuffer;
  if (bodyId === 'empty-object') {
    body = '{}';
  } else if (bodyId === 'no-target-keys') {
    body = JSON.stringify({ foo: 'bar' });
  } else if (bodyId === 'bom-object') {
    body = arrayBufferOf(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8Bytes('{}')]));
  } else if (bodyId === 'boundary-multibyte-65536') {
    body = paddedMultibyteObjectBody(65536);
  } else if (bodyId === 'boundary-multibyte-65537') {
    body = paddedMultibyteObjectBody(65537);
  } else if (bodyId.startsWith('target-key:')) {
    body = JSON.stringify({ [bodyId.slice('target-key:'.length)]: 'opencode' });
  } else if (bodyId === 'target-key-null') {
    body = JSON.stringify({ [ORACLE_TARGET_KEYS[0]]: null });
  } else if (bodyId === 'target-key-empty-string') {
    body = JSON.stringify({ [ORACLE_TARGET_KEYS[0]]: '' });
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
  } else if (bodyId === 'invalid-utf8') {
    body = arrayBufferOf(new Uint8Array([...utf8Bytes('{"note":"'), 0xff, ...utf8Bytes('"}')]));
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
    vi.mocked(appendSessionKillRecord).mockImplementation(() => true);
    vi.mocked(broadcast).mockImplementation(() => {});
    vi.mocked(deleteSessionState).mockImplementation(() => {});
    vi.mocked(deleteAllMessages).mockImplementation(() => 0);
    vi.mocked(deleteMessagesByCliTool).mockImplementation(() => 0);
    vi.mocked(deleteMessagesByInstance).mockImplementation(() => 0);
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

  function postWithBody(worktreeId: string, query: string, body: string): Promise<Response> {
    const request = new NextRequest(
      `http://localhost:3000/api/worktrees/${worktreeId}/kill-session${query}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      }
    );
    return POST(request, { params: Promise.resolve({ id: worktreeId }) });
  }

  it('answers 404 for a missing worktree before inspecting a body target key', async () => {
    const response = await postWithBody('wt-4716-missing', '', JSON.stringify({ instanceId: 'opencode' }));
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining('not found') });
    expect(killed).toEqual([]);
  });

  it('answers the malformed query 400 before inspecting a body target key', async () => {
    const response = await postWithBody(WORKTREE_ID, '?cliTool=bogus', JSON.stringify({ instanceId: 'opencode' }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining('Invalid cliTool') });
    expect(killed).toEqual([]);
  });

  it('answers the body target key 400 (no code) before resolving a roster conflict', async () => {
    const response = await postWithBody(WORKTREE_ID, '?instance=codex&cliTool=claude', JSON.stringify({ instanceId: 'opencode' }));
    expect(response.status).toBe(400);
    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(['error']);
    expect(typeof body.error).toBe('string');
    expect(body.code).toBeUndefined();
    expect(killed).toEqual([]);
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
          { value: 'bom-object', reason: '先頭 BOM 付きの本文は BOM を外して読むので今のまま' },
          { value: 'boundary-65536', reason: 'ちょうど 64 KiB（65536 バイト）の本文は今のまま' },
          { value: 'boundary-multibyte-65536', reason: '多バイト文字を含みバイト数でちょうど 64 KiB の本文は今のまま' },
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
      const request = requestFor(bodyId, query);
      let bodyRead: number | null = null;
      let response: Response;
      if (bodyId === 'content-length-over') {
        const arrayBufferSpy = vi.spyOn(request, 'arrayBuffer');
        response = await POST(request, { params: Promise.resolve({ id: WORKTREE_ID }) });
        bodyRead = arrayBufferSpy.mock.calls.length;
      } else {
        response = await POST(request, { params: Promise.resolve({ id: WORKTREE_ID }) });
      }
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
        bodyRead,
      };
    },
  });
});
