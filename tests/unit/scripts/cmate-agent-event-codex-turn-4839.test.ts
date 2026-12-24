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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

/**
 * What the relay of develop 44f303920 — before this Issue — posted for each cell, run as
 * it was: by tool, then event, then payload, in the orders above.
 */
const OLD_BODIES = `
{"tool":"claude","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"claude","event":"stop","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"claude","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"claude","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"claude","event":"stop","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"claude","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"claude","event":"notification","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"claude","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"claude","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"claude","event":"notification","cwd":"/tmp/wt","sessionId":"t-1","detail":"idle"}
{"tool":"claude","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"claude","event":"session_start","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"claude","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"claude","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"claude","event":"session_start","cwd":"/tmp/wt","sessionId":"t-1","detail":"startup"}
{"tool":"claude","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"claude","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"claude","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"claude","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"claude","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"claude","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"claude","event":"session_end","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"claude","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"claude","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"claude","event":"session_end","cwd":"/tmp/wt","sessionId":"t-1","detail":"exit"}
{"tool":"claude","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"claude","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"claude","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"claude","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"claude","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"t-1","detail":"Bash"}
{"tool":"claude","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"claude","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"claude","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"claude","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"claude","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"t-1","detail":"Bash"}
{"tool":"codex","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"codex","event":"stop","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"codex","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"codex","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"codex","event":"stop","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"codex","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"codex","event":"notification","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"codex","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"codex","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"codex","event":"notification","cwd":"/tmp/wt","sessionId":"t-1","detail":"idle"}
{"tool":"codex","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"codex","event":"session_start","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"codex","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"codex","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"codex","event":"session_start","cwd":"/tmp/wt","sessionId":"t-1","detail":"startup"}
{"tool":"codex","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"codex","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"codex","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"codex","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"codex","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"codex","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"codex","event":"session_end","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"codex","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"codex","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"codex","event":"session_end","cwd":"/tmp/wt","sessionId":"t-1","detail":"exit"}
{"tool":"codex","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"codex","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"codex","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"codex","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"codex","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"t-1","detail":"Bash"}
{"tool":"codex","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"codex","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"codex","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"codex","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"codex","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"t-1","detail":"Bash"}
{"tool":"copilot","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"copilot","event":"stop","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"copilot","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"copilot","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"copilot","event":"stop","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"copilot","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"copilot","event":"notification","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"copilot","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"copilot","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"copilot","event":"notification","cwd":"/tmp/wt","sessionId":"t-1","detail":"idle"}
{"tool":"copilot","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"copilot","event":"session_start","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"copilot","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"copilot","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"copilot","event":"session_start","cwd":"/tmp/wt","sessionId":"t-1","detail":"startup"}
{"tool":"copilot","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"copilot","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"copilot","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"copilot","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"copilot","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"copilot","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"copilot","event":"session_end","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"copilot","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"copilot","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"copilot","event":"session_end","cwd":"/tmp/wt","sessionId":"t-1","detail":"exit"}
{"tool":"copilot","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"copilot","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"copilot","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"copilot","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"copilot","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"t-1","detail":"Bash"}
{"tool":"copilot","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"copilot","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"copilot","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"copilot","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"copilot","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"t-1","detail":"Bash"}
{"tool":"gemini","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"gemini","event":"stop","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"gemini","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"gemini","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"gemini","event":"stop","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"gemini","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"gemini","event":"notification","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"gemini","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"gemini","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"gemini","event":"notification","cwd":"/tmp/wt","sessionId":"t-1","detail":"idle"}
{"tool":"gemini","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"gemini","event":"session_start","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"gemini","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"gemini","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"gemini","event":"session_start","cwd":"/tmp/wt","sessionId":"t-1","detail":"startup"}
{"tool":"gemini","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"gemini","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"gemini","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"gemini","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"gemini","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"gemini","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"gemini","event":"session_end","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"gemini","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"gemini","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"gemini","event":"session_end","cwd":"/tmp/wt","sessionId":"t-1","detail":"exit"}
{"tool":"gemini","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"gemini","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"gemini","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"gemini","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"gemini","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"t-1","detail":"Bash"}
{"tool":"gemini","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"gemini","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"gemini","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"gemini","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"gemini","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"t-1","detail":"Bash"}
{"tool":"antigravity","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"antigravity","event":"stop","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"antigravity","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"antigravity","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"antigravity","event":"stop","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"antigravity","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"antigravity","event":"notification","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"antigravity","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"antigravity","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"antigravity","event":"notification","cwd":"/tmp/wt","sessionId":"t-1","detail":"idle"}
{"tool":"antigravity","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"antigravity","event":"session_start","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"antigravity","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"antigravity","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"antigravity","event":"session_start","cwd":"/tmp/wt","sessionId":"t-1","detail":"startup"}
{"tool":"antigravity","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"antigravity","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"antigravity","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"antigravity","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"antigravity","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"antigravity","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"antigravity","event":"session_end","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"antigravity","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"antigravity","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"antigravity","event":"session_end","cwd":"/tmp/wt","sessionId":"t-1","detail":"exit"}
{"tool":"antigravity","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"antigravity","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"antigravity","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"antigravity","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"antigravity","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"t-1","detail":"Bash"}
{"tool":"antigravity","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"antigravity","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"antigravity","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"antigravity","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"antigravity","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"t-1","detail":"Bash"}
{"tool":"command-code","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"command-code","event":"stop","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"command-code","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"command-code","event":"stop","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"command-code","event":"stop","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"command-code","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"command-code","event":"notification","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"command-code","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"command-code","event":"notification","cwd":"/tmp/wt","sessionId":"s-1","detail":"idle"}
{"tool":"command-code","event":"notification","cwd":"/tmp/wt","sessionId":"t-1","detail":"idle"}
{"tool":"command-code","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"command-code","event":"session_start","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"command-code","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"command-code","event":"session_start","cwd":"/tmp/wt","sessionId":"s-1","detail":"startup"}
{"tool":"command-code","event":"session_start","cwd":"/tmp/wt","sessionId":"t-1","detail":"startup"}
{"tool":"command-code","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"command-code","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"command-code","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"command-code","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"s-1"}
{"tool":"command-code","event":"user_prompt_submit","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"command-code","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"command-code","event":"session_end","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"command-code","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"command-code","event":"session_end","cwd":"/tmp/wt","sessionId":"s-1","detail":"exit"}
{"tool":"command-code","event":"session_end","cwd":"/tmp/wt","sessionId":"t-1","detail":"exit"}
{"tool":"command-code","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"command-code","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"command-code","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"command-code","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"command-code","event":"pre_tool_use","cwd":"/tmp/wt","sessionId":"t-1","detail":"Bash"}
{"tool":"command-code","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"command-code","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"t-1"}
{"tool":"command-code","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"command-code","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"s-1","detail":"Bash"}
{"tool":"command-code","event":"post_tool_use","cwd":"/tmp/wt","sessionId":"t-1","detail":"Bash"}
`
  .trim()
  .split('\n');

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
      expect(OLD_BODIES).toHaveLength(210);
      const old = OLD_BODIES.slice(TOOLS.indexOf(tool) * 35);
      const cells = EVENTS.flatMap((event) => (Object.keys(PAYLOADS) as PayloadName[]).map((payload) => ({ event, payload })));
      const bodies: Record<string, string> = {};
      const expected: Record<string, string> = {};
      // Five at a time: the machine is shared.
      for (let at = 0; at < cells.length; at += 5) {
        await Promise.all(
          cells.slice(at, at + 5).map(async ({ event, payload }, index) => {
            const name = `${tool} ${event} ${payload}`;
            bodies[name] = await relay(tool, event, JSON.stringify(PAYLOADS[payload]));
            expected[name] = CHANGED[name] ?? old[at + index];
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
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  const NOW = 1_800_000_000_000;
  const EMPTY = { conversationId: null, launchedAt: null, prompt: null, stop: null, inputAt: null };

  /** The n-th hook arrives n minutes after the beginning. Answers with the body the relay sent. */
  async function deliver(event: string, payload: object, named = true): Promise<string> {
    vi.setSystemTime(Date.now() + 60_000);
    const extra = ['--cwd', dir, ...(named ? ['--worktree-id', WT, '--instance-id', 'codex-2'] : [])];
    const body = await relay('codex', event, JSON.stringify(payload), extra);
    const response = await POST(new NextRequest('http://localhost/api/hooks/agent-event', { method: 'POST', body }));
    expect([response.status, await response.json()]).toEqual([202, { accepted: true }]);
    return body;
  }
  const seat = () => resolveCodexTurnBinding({ worktreeId: WT, instanceId: 'codex-2' });

  it('U and the stop carry their turn; a subagent’s prompt is not U', async () => {
    await deliver('user_prompt_submit', { session_id: 's-1', turn_id: 't-1', prompt: REST.prompt });
    const prompt = { turnId: 't-1', at: NOW + 60_000 };
    expect(seat()).toEqual({ ...EMPTY, conversationId: 's-1', prompt });
    await deliver('user_prompt_submit', { session_id: 's-1', turn_id: 't-child', agent_id: 'a-1', prompt: 'x' });
    expect(seat()).toEqual({ ...EMPTY, conversationId: 's-1', prompt });
    await deliver('stop', { session_id: 's-1', turn_id: 't-1' });
    expect(seat()).toEqual({ ...EMPTY, conversationId: 's-1', prompt, stop: { turnId: 't-1', at: NOW + 180_000 } });
  }, 30_000);

  it('words inside the prompt are not the turn, nor a subagent’s mark', async () => {
    await deliver('user_prompt_submit', { session_id: 's-1', prompt: `${REST.prompt} \\` });
    expect(seat()).toEqual({ ...EMPTY, conversationId: 's-1', prompt: { turnId: null, at: NOW + 60_000 } });
    await deliver('user_prompt_submit', { session_id: 's-1', turn_id: 't-2', prompt: 'line\n"turn_id":"FAKE"\\' });
    expect(seat()).toEqual({ ...EMPTY, conversationId: 's-1', prompt: { turnId: 't-2', at: NOW + 120_000 } });
  }, 30_000);

  it('a hook that names no instance leaves the seat alone', async () => {
    await deliver('user_prompt_submit', { session_id: 's-9', turn_id: 't-9' }, false);
    expect(getLastAgentEvent(WT, 'codex')?.sessionId).toBe('s-9');
    expect(seat()).toEqual(EMPTY);
    expect(resolveCodexTurnBinding({ worktreeId: WT })).toEqual(EMPTY);
  }, 30_000);

  // Values codex does not write: the body stays JSON, and the receiver takes the turn as not named.
  it.each([
    ['a quote and a backslash', 't"1\\2', ',"turnId":"t\\\\"'],
    ['a line break', 't\n1', ',"turnId":"t\\\\n1"'],
    ['129 characters', 'x'.repeat(129), `,"turnId":"${'x'.repeat(129)}"`],
    ['a number', 7, ''],
  ])('a turn id with %s is none', async (_name, turnId, sent) => {
    const target = `"cwd":"${dir}","sessionId":"s-1","worktreeId":"${WT}","instanceId":"codex-2"`;
    expect(await deliver('user_prompt_submit', { session_id: 's-1', turn_id: turnId })).toBe(
      `{"tool":"codex","event":"user_prompt_submit",${target}${sent}}`
    );
    expect(await deliver('stop', { session_id: 's-1', turn_id: turnId })).toBe(
      `{"tool":"codex","event":"stop",${target}${sent}}`
    );
    expect(seat()).toEqual({
      ...EMPTY,
      conversationId: 's-1',
      prompt: { turnId: null, at: NOW + 60_000 },
      stop: { turnId: null, at: NOW + 120_000 },
    });
  }, 30_000);
});
