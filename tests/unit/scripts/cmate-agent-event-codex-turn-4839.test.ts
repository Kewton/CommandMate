/**
 * Issue #4839 (PR-2a), acceptance 9o — the relay carries codex's `turn_id` and
 * `agent_id`, and what it sent, unedited, reaches the seat through the real hook
 * route. Every other body is what it was, byte for byte.
 *
 * `curl` is a fake on PATH that writes the body to a file; nothing is sent.
 *
 * @vitest-environment node
 */

import { spawn } from 'child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDir } from '@tests/helpers/temp-dir';
import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree } from '@/lib/db';

const dbHolder = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: () => dbHolder.db }));
vi.mock('@/lib/session/cli-session', () => ({ isSessionRunning: async () => true }));

import { POST } from '@/app/api/hooks/agent-event/route';
import { clearAgentStopEvents, discardAgentEventState, getLastAgentEvent } from '@/lib/session/agent-event-state';
import { resetCodexTurnBindings, resolveCodexTurnBinding } from '@/lib/session/codex-turn-binding';

const SCRIPT = join(process.cwd(), 'scripts/hooks/cmate-agent-event.sh');
/** macOS ships bash 3.2 here. */
const BASH = '/bin/bash';
const WT = 'wt-relay-4839';

let dir: string;
let run = 0;

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'cm4839-relay-')));
  const curl = join(dir, 'curl');
  writeFileSync(
    curl,
    '#!/bin/bash\nwhile [ $# -gt 0 ]; do\n  if [ "$1" = --data-binary ]; then printf %s "$2" > "$BODY_FILE"; fi\n  shift\ndone\n'
  );
  chmodSync(curl, 0o755);
});

afterAll(() => removeTempDir(dir));

/** The exact body the relay posted. */
function relay(tool: string, event: string, stdin: string, extra: string[] = []): Promise<string> {
  const file = join(dir, `body-${(run += 1)}`);
  const args = [SCRIPT, '--tool', tool, '--event', event, '--cwd', '/tmp/wt', ...extra, '--stdin-json'];
  const unset = { CM_HOOK_URL: '', CM_AUTH_TOKEN: '', CM_AGENT_TOOL: '', CM_AGENT_CWD: '', CLAUDE_PROJECT_DIR: '' };
  return new Promise((resolve, reject) => {
    const child = spawn(BASH, args, {
      env: { ...process.env, ...unset, CM_HOST: '', CM_PORT: '', PATH: `${dir}:${process.env.PATH ?? ''}`, BODY_FILE: file },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(readFileSync(file, 'utf8')) : reject(new Error(`exit ${code}: ${stderr}`))));
    child.stdin.end(stdin);
  });
}

// ---------------------------------------------------------------------------
// 6 tools × 7 events × 5 payloads
// ---------------------------------------------------------------------------

const TOOLS = ['claude', 'codex', 'copilot', 'gemini', 'antigravity', 'command-code'] as const;
const EVENTS = [
  'stop',
  'notification',
  'session_start',
  'user_prompt_submit',
  'session_end',
  'pre_tool_use',
  'post_tool_use',
] as const;

const REST = {
  notification_type: 'idle',
  source: 'startup',
  reason: 'exit',
  tool_name: 'Bash',
  prompt: 'say "turn_id": "FAKE" and "agent_id": "FAKE"',
};
const PAYLOADS = {
  both: { session_id: 's-1', turn_id: 't-1', agent_id: 'a-1', ...REST },
  'turn_id only': { turn_id: 't-1' },
  neither: { session_id: 's-1', ...REST },
  null: { session_id: 's-1', turn_id: null, agent_id: null, ...REST },
  'no session_id': { turn_id: 't-1', ...REST },
} as const;
type PayloadName = keyof typeof PAYLOADS;

/** What followed `"cwd":"/tmp/wt"` before this Issue, copied from the old relay's output (the same for all six tools). */
const DETAIL: Record<(typeof EVENTS)[number], string> = {
  stop: '',
  notification: ',"detail":"idle"',
  session_start: ',"detail":"startup"',
  user_prompt_submit: '',
  session_end: ',"detail":"exit"',
  pre_tool_use: ',"detail":"Bash"',
  post_tool_use: ',"detail":"Bash"',
};
const SESSION: Record<PayloadName, string> = {
  both: ',"sessionId":"s-1"',
  'turn_id only': ',"sessionId":"t-1"',
  neither: ',"sessionId":"s-1"',
  null: ',"sessionId":"s-1"',
  'no session_id': ',"sessionId":"t-1"',
};
const oldBody = (tool: string, event: (typeof EVENTS)[number], payload: PayloadName): string =>
  `{"tool":"${tool}","event":"${event}","cwd":"/tmp/wt"${SESSION[payload]}${payload === 'turn_id only' ? '' : DETAIL[event]}}`;

/** The six bodies that change, in full. */
const CHANGED: Record<string, string> = {
  'codex stop both': '{"tool":"codex","event":"stop","cwd":"/tmp/wt","sessionId":"s-1","turnId":"t-1"}',
  'codex stop turn_id only': '{"tool":"codex","event":"stop","cwd":"/tmp/wt","sessionId":"t-1","turnId":"t-1"}',
  'codex stop no session_id': '{"tool":"codex","event":"stop","cwd":"/tmp/wt","sessionId":"t-1","turnId":"t-1"}',
  'codex user_prompt_submit both':
    '{"tool":"codex","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1","turnId":"t-1","agentId":"a-1"}',
  'codex user_prompt_submit turn_id only':
    '{"tool":"codex","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"t-1","turnId":"t-1"}',
  'codex user_prompt_submit no session_id':
    '{"tool":"codex","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"t-1","turnId":"t-1"}',
};

describe('[#4839 9o] 210 bodies', () => {
  it.each(TOOLS)(
    '%s: 35 bodies are what they were, but for codex’s six',
    async (tool) => {
      const cells = EVENTS.flatMap((event) => (Object.keys(PAYLOADS) as PayloadName[]).map((payload) => ({ event, payload })));
      const bodies: Record<string, string> = {};
      const expected: Record<string, string> = {};
      // Five at a time: the machine is shared.
      for (let at = 0; at < cells.length; at += 5) {
        await Promise.all(
          cells.slice(at, at + 5).map(async ({ event, payload }) => {
            const name = `${tool} ${event} ${payload}`;
            bodies[name] = await relay(tool, event, JSON.stringify(PAYLOADS[payload]));
            expected[name] = CHANGED[name] ?? oldBody(tool, event, payload);
          })
        );
      }
      expect(Object.keys(bodies)).toHaveLength(35);
      expect(bodies).toEqual(expected);
    },
    60_000
  );
});

// ---------------------------------------------------------------------------
// The relay's body, as it is, into the real route
// ---------------------------------------------------------------------------

describe('[#4839 9o] from codex’s payload to the seat', () => {
  beforeEach(() => {
    const db = new Database(':memory:');
    runMigrations(db);
    dbHolder.db = db;
    upsertWorktree(db, { id: WT, name: WT, path: dir, repositoryPath: dir, repositoryName: 'repo' });
    clearAgentStopEvents();
    discardAgentEventState(WT, 'codex', 'codex-2');
    resetCodexTurnBindings();
  });

  async function deliver(event: string, payload: object, named = true): Promise<void> {
    const extra = ['--cwd', dir, ...(named ? ['--worktree-id', WT, '--instance-id', 'codex-2'] : [])];
    const body = await relay('codex', event, JSON.stringify(payload), extra);
    const response = await POST(new NextRequest('http://localhost/api/hooks/agent-event', { method: 'POST', body }));
    expect([response.status, await response.json()]).toEqual([202, { accepted: true }]);
  }
  const seat = () => resolveCodexTurnBinding({ worktreeId: WT, instanceId: 'codex-2' });

  it('U and the stop carry their turn; a subagent’s prompt is not U', async () => {
    await deliver('user_prompt_submit', { session_id: 's-1', turn_id: 't-1', prompt: REST.prompt });
    expect(seat()).toMatchObject({ conversationId: 's-1', prompt: { turnId: 't-1' }, stop: null });
    await deliver('user_prompt_submit', { session_id: 's-1', turn_id: 't-child', agent_id: 'a-1', prompt: 'x' });
    expect(seat().prompt?.turnId).toBe('t-1');
    await deliver('stop', { session_id: 's-1', turn_id: 't-1' });
    expect(seat()).toMatchObject({ prompt: { turnId: 't-1' }, stop: { turnId: 't-1' } });
  }, 30_000);

  it('words inside the prompt are not the turn, nor a subagent’s mark', async () => {
    await deliver('user_prompt_submit', { session_id: 's-1', prompt: `${REST.prompt} \\` });
    expect(seat().prompt).toMatchObject({ turnId: null });
    await deliver('user_prompt_submit', { session_id: 's-1', turn_id: 't-2', prompt: 'line\n"turn_id":"FAKE"\\' });
    expect(seat().prompt?.turnId).toBe('t-2');
  }, 30_000);

  it('a hook that names no instance leaves the seat alone', async () => {
    await deliver('user_prompt_submit', { session_id: 's-9', turn_id: 't-9' }, false);
    expect(getLastAgentEvent(WT, 'codex')?.sessionId).toBe('s-9');
    expect(seat()).toMatchObject({ conversationId: null, prompt: null });
    expect(resolveCodexTurnBinding({ worktreeId: WT })).toMatchObject({ conversationId: null, prompt: null });
  }, 30_000);
});
