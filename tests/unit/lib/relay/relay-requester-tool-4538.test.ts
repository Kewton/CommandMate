/**
 * Issue #4538: the requester's tool is recorded on the relay row when the relay is
 * opened, and the delivery holds a reply on the record — not on a memory that a
 * restart or a pump run while nothing was listed forgets (#4498 r1).
 *
 * - S4 / S5: what the open records (`openRelay` → `recordOpenedRelay` → `createRelay`).
 * - S6 window 1: the row removed, held, the server restarts → still held.
 * - S7 window 2: a pump runs while no payload is listed, then the row goes away
 *   and the reply arrives → held.
 * - S8 / S9 / S10: what is sent as before (positive and negative controls).
 * - S12: no memory copy is left in `src/` (scan, with a control under `os.tmpdir()`).
 *
 * Every database is `:memory:`.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrations } from '@/lib/db/db-migrations';
import {
  createRelay,
  getRelayById,
  getRelayPendingPayload,
  stashRelayPayload,
} from '@/lib/db/relay-db';
import type { RelayEndpoint } from '@/lib/relay/types';

let db: Database.Database;

const sendUserMessage = vi.fn();
const findRelayHoldReason = vi.fn();
/** Fault injection on the roster read: the next N reads for one instance id throw. */
const rosterFault = vi.hoisted(() => ({ instanceId: null as string | null, remaining: 0 }));

vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn() }));
vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: () => db }));
vi.mock('@/lib/session/send-user-message', () => ({
  sendUserMessage: (...args: unknown[]) => sendUserMessage(...args),
}));
vi.mock('@/lib/relay/relay-readiness', () => ({
  findRelayHoldReason: (...args: unknown[]) => findRelayHoldReason(...args),
}));
vi.mock('@/lib/db/agent-instances-db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/agent-instances-db')>();
  return {
    ...actual,
    getAgentInstance: (...args: Parameters<typeof actual.getAgentInstance>) => {
      if (rosterFault.remaining > 0 && args[2] === rosterFault.instanceId) {
        rosterFault.remaining -= 1;
        throw new Error('roster unreadable (injected)');
      }
      return actual.getAgentInstance(...args);
    },
  };
});

const { pumpRelayDeliveries, resetRelayDeliveryState } = await import('@/lib/relay/relay-delivery');
const { openRelay } = await import('@/lib/relay/relay-service');
const { tryResolveRelayDeliveryTarget } = await import('@/lib/relay/relay-session-ref');

const NOW = Date.now();
const DAY_MS = 24 * 60 * 60 * 1000;
/** Default claude, registered as codex: a lost row resolves the same id to claude. */
const REG: RelayEndpoint = { worktreeId: 'wt-c', instanceId: 'reg-9' };
const WORKER: RelayEndpoint = { worktreeId: 'wt-b', instanceId: 'codex' };

function insertWorktree(id: string, cliToolId: string): void {
  db.prepare(`INSERT INTO worktrees (id, name, path, cli_tool_id, updated_at) VALUES (?, ?, ?, ?, ?)`).run(
    id, id, `/cm-4538/${id}`, cliToolId, NOW,
  );
}

function addRosterInstance(endpoint: RelayEndpoint, cliToolId: string): void {
  db.prepare(
    `INSERT INTO agent_instances (worktree_id, instance_id, cli_tool_id, alias, sort_order, created_at) VALUES (?, ?, ?, '', 0, ?)`,
  ).run(endpoint.worktreeId, endpoint.instanceId, cliToolId, NOW);
}

const removeRow = (endpoint: RelayEndpoint): void => {
  db.prepare('DELETE FROM agent_instances WHERE worktree_id = ? AND instance_id = ?').run(
    endpoint.worktreeId, endpoint.instanceId,
  );
};

/** The relay opened through the product's open (judgment, then the write). */
function open(from: RelayEndpoint): string {
  const result = openRelay(db, { from, to: WORKER, now: NOW });
  if (!result.ok) throw new Error(`open refused: ${JSON.stringify(result.refusal)}`);
  return result.relay.id;
}

function stashReply(relayId: string): void {
  expect(stashRelayPayload(db, relayId, 'reply', '[from B] done', NOW)).toBe(true);
}

const recorded = (relayId: string): unknown =>
  (db.prepare('SELECT requester_tool FROM session_relays WHERE id = ?').get(relayId) as { requester_tool: unknown })
    .requester_tool;

/** Every tool the send went to. */
const sentTools = (): unknown[] => sendUserMessage.mock.calls.map((call) => (call[1] as { cliToolId: unknown }).cliToolId);

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  insertWorktree('wt-c', 'claude');
  insertWorktree('wt-b', 'codex');
  rosterFault.instanceId = null;
  rosterFault.remaining = 0;
  resetRelayDeliveryState();
  sendUserMessage.mockReset();
  sendUserMessage.mockResolvedValue({ ok: true, message: { id: 'm1' } });
  findRelayHoldReason.mockReset();
  findRelayHoldReason.mockResolvedValue(null);
  vi.stubEnv('CM_ANTIGRAVITY_USAGE', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetRelayDeliveryState();
  db.close();
});

describe('Issue #4538 S4 / S5: what the open records', () => {
  it('4538 S4 a requester on the roster: its row\'s tool, on the row, the answer and every reader alike', () => {
    addRosterInstance(REG, 'codex');
    const result = openRelay(db, { from: REG, to: WORKER, now: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.relay.requesterTool).toBe('codex');
    expect(recorded(result.relay.id)).toBe('codex');
    expect(getRelayById(db, result.relay.id)?.requesterTool).toBe('codex');
  });

  it('4538 S4 createRelay\'s own answer names what it wrote', () => {
    addRosterInstance(REG, 'gemini');
    const relay = createRelay(db, { from: REG, to: WORKER, hops: 1, expiresAt: NOW + DAY_MS, now: NOW });
    expect(relay.requesterTool).toBe('gemini');
    expect(getRelayById(db, relay.id)?.requesterTool).toBe(relay.requesterTool);
  });

  it('4538 S5 an ad-hoc id never on the roster: NULL', () => {
    const relayId = open({ worktreeId: 'wt-c', instanceId: 'helper-7' });
    expect(recorded(relayId)).toBeNull();
    expect(getRelayById(db, relayId)?.requesterTool).toBeNull();
  });

  it('4538 S5 a tool-named id with no roster row (the primary instance): NULL', () => {
    const relayId = open({ worktreeId: 'wt-c', instanceId: 'claude' });
    expect(recorded(relayId)).toBeNull();
  });

  it('4538 S5 the roster read fails at the open: NULL', () => {
    addRosterInstance(REG, 'codex');
    rosterFault.instanceId = REG.instanceId;
    rosterFault.remaining = 1;
    const relay = createRelay(db, { from: REG, to: WORKER, hops: 1, expiresAt: NOW + DAY_MS, now: NOW });
    expect(rosterFault.remaining).toBe(0);
    expect(recorded(relay.id)).toBeNull();
    expect(relay.requesterTool).toBeNull();
  });

  it('4538 S5 the resolver\'s fallback (the worktree declares no usable tool): NULL', () => {
    db.prepare('UPDATE worktrees SET cli_tool_id = ? WHERE id = ?').run('not-a-tool', 'wt-c');
    const relay = createRelay(db, { from: { worktreeId: 'wt-c', instanceId: 'helper-7' }, to: WORKER, hops: 1, expiresAt: NOW + DAY_MS, now: NOW });
    expect(recorded(relay.id)).toBeNull();
  });

  it('4538 S4 / S5 the record agrees with the delivery resolver\'s roster stage, case by case', () => {
    addRosterInstance(REG, 'codex');
    addRosterInstance({ worktreeId: 'wt-c', instanceId: 'odd-1' }, 'not-a-tool');
    addRosterInstance({ worktreeId: 'wt-b', instanceId: 'claude' }, 'claude');
    const ends: RelayEndpoint[] = [
      REG,
      { worktreeId: 'wt-c', instanceId: 'odd-1' },
      { worktreeId: 'wt-c', instanceId: 'helper-7' },
      { worktreeId: 'wt-c', instanceId: 'codex' },
      { worktreeId: 'wt-b', instanceId: 'claude' },
    ];
    const answers = ends.map((from) => {
      const target = tryResolveRelayDeliveryTarget(db, from);
      const expected = target?.resolvedBy === 'roster' ? target.session.cliToolId : null;
      const relay = createRelay(db, { from, to: WORKER, hops: 1, expiresAt: NOW + DAY_MS, now: NOW });
      return [relay.requesterTool, expected];
    });
    expect(answers).toEqual([['codex', 'codex'], [null, null], [null, null], [null, null], ['claude', 'claude']]);
  });

  it('4538 S4 (I1) the record is not rewritten by a later roster change or a delivery', async () => {
    addRosterInstance(REG, 'codex');
    const relayId = open(REG);
    db.prepare('UPDATE agent_instances SET cli_tool_id = ? WHERE worktree_id = ? AND instance_id = ?').run('gemini', 'wt-c', 'reg-9');
    stashReply(relayId);
    await pumpRelayDeliveries();
    expect(sentTools()).toEqual(['gemini']);
    expect(recorded(relayId)).toBe('codex');
  });
});

describe('Issue #4538 S6 window 1: removed, held, then a restart', () => {
  it('4538 S6 held before and after the restart; never typed into claude; the row back → codex once', async () => {
    addRosterInstance(REG, 'codex');
    const relayId = open(REG);
    removeRow(REG);
    stashReply(relayId);
    await pumpRelayDeliveries();
    expect(sendUserMessage).not.toHaveBeenCalled();

    resetRelayDeliveryState();
    await pumpRelayDeliveries();
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(getRelayPendingPayload(db, relayId)).toMatchObject({ kind: 'reply' });

    // S8: the row back → the held payload goes to codex.
    addRosterInstance(REG, 'codex');
    await pumpRelayDeliveries();
    expect(sentTools()).toEqual(['codex']);
    expect(sendUserMessage.mock.calls[0][1]).toMatchObject({ worktreeId: 'wt-c', instanceId: 'reg-9' });
    expect(getRelayPendingPayload(db, relayId)).toBeNull();
  });

  it('4538 S6 the first pump ran while the row was there (held by readiness), restart, row removed: held', async () => {
    addRosterInstance(REG, 'codex');
    const relayId = open(REG);
    stashReply(relayId);
    findRelayHoldReason.mockResolvedValueOnce('generating');
    await pumpRelayDeliveries();
    resetRelayDeliveryState();
    removeRow(REG);
    await pumpRelayDeliveries();
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(getRelayPendingPayload(db, relayId)).toMatchObject({ kind: 'reply' });
  });
});

describe('Issue #4538 S7 window 2: a pump while nothing is listed, then the row goes away', () => {
  it('4538 S7 the notice delivered, a pump with nothing listed, the row removed, the reply: held, not claude', async () => {
    addRosterInstance(REG, 'codex');
    const relayId = open(REG);
    expect(stashRelayPayload(db, relayId, 'prompt', '[from B] waiting on a prompt', NOW)).toBe(true);
    await pumpRelayDeliveries();
    expect(sentTools()).toEqual(['codex']);
    // Nothing listed: the old memory was dropped here.
    await pumpRelayDeliveries();
    removeRow(REG);
    stashReply(relayId);
    await pumpRelayDeliveries();
    expect(sentTools()).toEqual(['codex']);
    expect(getRelayPendingPayload(db, relayId)).toMatchObject({ kind: 'reply' });
  });
});

describe('Issue #4538 S8 / S9 / S10: what is sent as before', () => {
  it('4538 S8 positive control — the same worktree, tool and id on the roster: sent to codex', async () => {
    addRosterInstance(REG, 'codex');
    const relayId = open(REG);
    stashReply(relayId);
    await pumpRelayDeliveries();
    expect(sentTools()).toEqual(['codex']);
  });

  it('4538 S9 an ad-hoc id (nothing recorded): the worktree default (claude)', async () => {
    const relayId = open({ worktreeId: 'wt-c', instanceId: 'helper-7' });
    stashReply(relayId);
    await pumpRelayDeliveries();
    expect(sentTools()).toEqual(['claude']);
  });

  it('4538 S9 recorded codex, the row removed, the worktree default is codex too: sent to codex', async () => {
    const SAME: RelayEndpoint = { worktreeId: 'wt-b', instanceId: 'rev-1' };
    addRosterInstance(SAME, 'codex');
    const relay = createRelay(db, { from: SAME, to: { worktreeId: 'wt-c', instanceId: 'claude' }, hops: 1, expiresAt: NOW + DAY_MS, now: NOW });
    expect(relay.requesterTool).toBe('codex');
    removeRow(SAME);
    stashReply(relay.id);
    await pumpRelayDeliveries();
    expect(sentTools()).toEqual(['codex']);
  });

  it('4538 S9 a row opened before v74 (NULL), its row removed: the worktree default, as before', async () => {
    addRosterInstance(REG, 'codex');
    const relayId = open(REG);
    db.prepare('UPDATE session_relays SET requester_tool = NULL WHERE id = ?').run(relayId);
    removeRow(REG);
    stashReply(relayId);
    await pumpRelayDeliveries();
    expect(sentTools()).toEqual(['claude']);
  });

  it('4538 S10 the row registered again under another tool: sent to the roster\'s tool (gemini), not held', async () => {
    addRosterInstance(REG, 'codex');
    const relayId = open(REG);
    db.prepare('UPDATE agent_instances SET cli_tool_id = ? WHERE worktree_id = ? AND instance_id = ?').run('gemini', 'wt-c', 'reg-9');
    stashReply(relayId);
    await pumpRelayDeliveries();
    expect(sentTools()).toEqual(['gemini']);
  });
});

// ---------------------------------------------------------------------------
// S12: no memory copy left in src/
// ---------------------------------------------------------------------------

const FORBIDDEN = ['rosterRequesters', '__relayRosterRequesters'] as const;

/** Every `.ts` / `.tsx` file under `root` naming one of {@link FORBIDDEN}, relative paths. */
function scanForMemory(root: string): string[] {
  const hits: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        walk(path);
      } else if (/\.tsx?$/.test(name)) {
        const text = readFileSync(path, 'utf8');
        if (FORBIDDEN.some((word) => text.includes(word))) hits.push(path.slice(root.length + 1));
      }
    }
  };
  walk(root);
  return hits.sort();
}

describe('Issue #4538 S12: the in-memory requester map is gone from src/', () => {
  let sandbox: string | null = null;
  afterEach(() => {
    if (sandbox) rmSync(sandbox, { recursive: true, force: true });
    sandbox = null;
  });

  it('4538 S12 no file under src/ names rosterRequesters or __relayRosterRequesters', () => {
    expect(scanForMemory(join(process.cwd(), 'src'))).toEqual([]);
  });

  it('4538 S12 control — the scan finds each name in a file under os.tmpdir()', () => {
    sandbox = mkdtempSync(join(tmpdir(), 'cm-4538-scan-'));
    writeFileSync(join(sandbox, 'a.ts'), 'const rosterRequesters = new Map();\n');
    writeFileSync(join(sandbox, 'b.ts'), 'declare global { var __relayRosterRequesters: unknown }\n');
    writeFileSync(join(sandbox, 'c.ts'), 'export const ok = 1;\n');
    expect(scanForMemory(sandbox)).toEqual(['a.ts', 'b.ts']);
  });
});
