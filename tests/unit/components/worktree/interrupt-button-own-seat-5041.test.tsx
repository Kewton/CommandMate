/**
 * Issue #5041: the interrupt button reaches only the seat it was pressed on,
 * while a body with no target (the CLI's default) still reaches every running
 * seat.
 *
 * The bench runs the real button, the real route and the real `interrupt()`;
 * only the keystroke, liveness, ownership, the DB mouth and fetch are faked.
 * The DB is a migrated `:memory:` database.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ db: null as unknown as import('better-sqlite3').Database, escaped: [] as string[], live: new Set<string>() }));
vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: () => h.db }));
vi.mock('@/lib/tmux/tmux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tmux/tmux')>()),
  sendSpecialKey: vi.fn(async (session: string, key: string) => { h.escaped.push(`${session} ${key}`); }),
}));
vi.mock('@/lib/cli-tools/session-ownership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/session-ownership')>()),
  checkSessionOwnership: vi.fn(async () => ({ verdict: 'owned', sessionPath: '/own-seat/wt' })),
}));

import { runMigrations } from '@/lib/db/db-migrations';
import { addAgentInstance, upsertWorktree } from '@/lib/db';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { POST } from '@/app/api/worktrees/[id]/interrupt/route';
import { InterruptButton } from '@/components/worktree/InterruptButton';
import { SEND_OPERATION_KEY_PATTERN } from '@/types/send-operation-key';
import type { CLIToolType } from '@/lib/cli-tools/types';

const WT = 'wt-5041-interrupt';
let sent: Record<string, unknown>[] = [];
let answers: Array<{ status: number; body: Record<string, unknown> }> = [];
const name = (tool: CLIToolType, id: string) => CLIToolManager.getInstance().getTool(tool).getSessionName(WT, id);
const esc = (tool: CLIToolType, id: string) => `${name(tool, id)} Escape`;

beforeEach(() => {
  sent = []; answers = []; h.escaped.length = 0; h.live.clear();
  h.db = new Database(':memory:');
  runMigrations(h.db);
  upsertWorktree(h.db, { id: WT, name: WT, path: '/own-seat/wt', repositoryPath: '/own-seat/wt', repositoryName: 'r', cliToolId: 'claude' });
  addAgentInstance(h.db, WT, { cliTool: 'claude', id: 'claude-2' } as Parameters<typeof addAgentInstance>[2]);
  addAgentInstance(h.db, WT, { cliTool: 'codex', id: 'codex' } as Parameters<typeof addAgentInstance>[2]);
  for (const tool of ['claude', 'codex'] as const) {
    vi.spyOn(CLIToolManager.getInstance().getTool(tool), 'isRunning')
      .mockImplementation(async (_w: string, id?: string) => h.live.has(id ?? tool));
  }
  for (const id of ['claude', 'claude-2', 'codex']) h.live.add(id);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    const res = await POST(
      new NextRequest(`http://localhost${url}`, { method: 'POST', body: String(init.body), headers: { 'content-type': 'application/json' } }),
      { params: Promise.resolve({ id: WT }) },
    );
    const body = await res.clone().json();
    answers.push({ status: res.status, body });
    return { ok: res.ok, status: res.status, statusText: '', json: async () => body } as Response;
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); h.db.close(); });

async function press(instanceId?: string) {
  render(<InterruptButton worktreeId={WT} cliToolId="claude" instanceId={instanceId} />);
  fireEvent.click(screen.getByTestId('interrupt-button'));
  await waitFor(() => expect(answers).toHaveLength(1));
  await waitFor(() => expect(screen.getByTestId('interrupt-button')).not.toBeDisabled());
}

function expectOneKeyedRequest(): void {
  expect(sent).toHaveLength(1);
  expect(sent[0].operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
}

describe('Issue #5041: 中断ボタンは押した席 1 つだけに届く（claude・claude-2・codex が動いている）', () => {
  it.each([['画面が渡す形 instanceId="claude"', 'claude'], ['省略', undefined]] as const)(
    '[先に赤] 主の席のボタン %s: 200 で Escape は主の席の 1 つだけ',
    async (_n, id) => {
      await press(id);
      expectOneKeyedRequest();
      expect(answers[0].status).toBe(200);
      expect(h.escaped).toEqual([esc('claude', 'claude')]);
    });

  it('[先に赤] 主の席が止まり claude-2 は動いている時の主の席のボタン: Escape は 0 回', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.live.delete('claude');
    await press('claude');
    expectOneKeyedRequest();
    expect(answers[0].status).toBe(404);
    expect(h.escaped).toEqual([]);
  });

  it('[対照] claude-2 の席のボタンは claude-2 だけ', async () => {
    await press('claude-2');
    expectOneKeyedRequest();
    expect(answers[0].status).toBe(200);
    expect(h.escaped).toEqual([esc('claude', 'claude-2')]);
  });

  it('[対照] route に主の席を名指しすれば主の席だけ（サーバーは今のままで足りる）', async () => {
    const res = await POST(
      new NextRequest(`http://localhost/api/worktrees/${WT}/interrupt`, { method: 'POST', body: JSON.stringify({ cliToolId: 'claude', instanceId: 'claude' }) }),
      { params: Promise.resolve({ id: WT }) });
    expect([res.status, h.escaped]).toEqual([200, [esc('claude', 'claude')]]);
  });

  it('[対照] CLI の宛先なし（本文が空）は今までどおり全部', async () => {
    const res = await POST(
      new NextRequest(`http://localhost/api/worktrees/${WT}/interrupt`, { method: 'POST', body: '{}' }),
      { params: Promise.resolve({ id: WT }) });
    expect(res.status).toBe(200);
    expect([...h.escaped].sort()).toEqual([esc('claude', 'claude'), esc('claude', 'claude-2'), esc('codex', 'codex')].sort());
  });
});
