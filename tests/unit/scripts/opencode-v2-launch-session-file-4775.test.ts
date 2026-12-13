/**
 * `scripts/opencode-v2/launch.sh --session-file` (Issue #4775 PR2, `send --model`).
 *
 * The wrapper opens the TUI with `--session <id>` only on a session ID CommandMate wrote into the
 * session file after the server answered; a refusal, a malformed value or no file in time exits 65
 * without ever starting the TUI (so it is never opened on the default model), and the server is
 * stopped. Without `--session-file` the TUI's arguments are today's (negative control).
 *
 * `opencode2` is a fake on PATH (the same shape as `opencode-v2/launch.test.ts`): its `serve` role
 * answers `GET /openapi.json` on the given port, its TUI role writes down its argv. Everything lives
 * in a `mkdtemp` sandbox under `os.tmpdir()`, removed in `afterEach`. Run under `/bin/bash` (3.2 on macOS).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';

const SCRIPT = resolve(__dirname, '../../../scripts/opencode-v2/launch.sh');
const PASSWORD = 'pw-4775-session-file';
const SESSION_ID = 'ses_db69249ebffepfjN0lm8rUDtR7';

const FAKE_SERVE_JS = `
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
const port = Number(argv[argv.indexOf('--port') + 1]);
fs.writeFileSync(path.join(process.env.FAKE_RECORD_DIR, 'serve.json'), JSON.stringify({ pid: process.pid }));
process.on('SIGTERM', () => process.exit(0));
http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }).listen(port, '127.0.0.1');
`;

const FAKE_OPENCODE2 = `#!/bin/bash
if [ "\${1:-}" = "serve" ]; then
  shift
  exec node "$FAKE_RECORD_DIR/fake-serve.js" "$@"
fi
node -e 'require("node:fs").writeFileSync(process.env.FAKE_RECORD_DIR + "/tui.json", JSON.stringify(process.argv.slice(2)))' "$$" "$@"
sleep 0.2
exit 0
`;

let sandbox: string;
let children: ChildProcess[] = [];

function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('condition not met in time');
}

function run(args: string[], env: Record<string, string> = {}): { exited: Promise<number | null>; stderr: () => string } {
  const child = spawn('/bin/bash', [SCRIPT, ...args], {
    cwd: sandbox,
    env: { ...process.env, PATH: `${join(sandbox, 'bin')}:${process.env.PATH ?? ''}`, FAKE_RECORD_DIR: sandbox, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  return { exited: new Promise((done) => child.once('exit', (code) => done(code))), stderr: () => stderr };
}

function args(port: number, sessionFile?: string): string[] {
  return [
    '--port', String(port),
    '--password-file', join(sandbox, 'pw'),
    '--directory', join(sandbox, 'repo'),
    ...(sessionFile ? ['--session-file', sessionFile] : []),
  ];
}

const servePid = (): number => (JSON.parse(readFileSync(join(sandbox, 'serve.json'), 'utf8')) as { pid: number }).pid;

beforeEach(() => {
  sandbox = makeTempDir('cm-4775-session-file-');
  mkdirSync(join(sandbox, 'bin'));
  writeFileSync(join(sandbox, 'bin', 'opencode2'), FAKE_OPENCODE2);
  chmodSync(join(sandbox, 'bin', 'opencode2'), 0o755);
  writeFileSync(join(sandbox, 'fake-serve.js'), FAKE_SERVE_JS);
  writeFileSync(join(sandbox, 'pw'), `${PASSWORD}\n`, { mode: 0o600 });
  mkdirSync(join(sandbox, 'repo'));
  children = [];
});

afterEach(() => {
  for (const child of children) {
    if (child.exitCode === null && child.pid !== undefined) {
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
  if (existsSync(join(sandbox, 'serve.json'))) {
    const pid = servePid();
    if (isAlive(pid)) process.kill(pid, 'SIGKILL');
  }
  removeTempDir(sandbox);
});

describe('scripts/opencode-v2/launch.sh --session-file (Issue #4775 PR2)', () => {
  it('opens the TUI with --session <the ID written after the server answered>, and removes the file', async () => {
    const port = await freePort();
    const file = join(sandbox, 'ocv2.pw.session');
    const wrapper = run(args(port, file));
    await waitFor(() => existsSync(join(sandbox, 'serve.json')));
    // Not yet: the TUI waits for the file.
    await new Promise((r) => setTimeout(r, 500));
    expect(existsSync(join(sandbox, 'tui.json'))).toBe(false);
    writeFileSync(file, `${SESSION_ID}\n`);
    expect(await wrapper.exited).toBe(0);
    expect(JSON.parse(readFileSync(join(sandbox, 'tui.json'), 'utf8'))).toEqual([
      '--server', `http://127.0.0.1:${port}`, '--session', SESSION_ID, join(sandbox, 'repo'),
    ]);
    expect(existsSync(file)).toBe(false);
  });

  it.each([
    ['a refusal', 'refused'],
    ['a value that is not a session ID', 'ses_ok;touch hacked'],
    ['an empty ID after ses', 'ses'],
  ])('exits 65 without starting the TUI on %s, and stops the server', async (_label, content) => {
    const port = await freePort();
    const file = join(sandbox, 'ocv2.pw.session');
    const wrapper = run(args(port, file));
    await waitFor(() => existsSync(join(sandbox, 'serve.json')));
    writeFileSync(file, `${content}\n`);
    expect(await wrapper.exited).toBe(65);
    expect(existsSync(join(sandbox, 'tui.json'))).toBe(false);
    expect(existsSync(join(sandbox, 'hacked'))).toBe(false);
    await waitFor(() => !isAlive(servePid()), 10_000);
  });

  it('exits 65 without starting the TUI when no session file comes in time', async () => {
    const port = await freePort();
    const wrapper = run(args(port, join(sandbox, 'never.session')), { CM_OPENCODE_V2_SESSION_TIMEOUT: '1' });
    expect(await wrapper.exited).toBe(65);
    expect(wrapper.stderr()).toContain('the TUI was not opened');
    expect(existsSync(join(sandbox, 'tui.json'))).toBe(false);
    await waitFor(() => !isAlive(servePid()), 10_000);
  });

  it('negative control: without --session-file the TUI gets today\'s arguments', async () => {
    const port = await freePort();
    const wrapper = run(args(port));
    expect(await wrapper.exited).toBe(0);
    expect(JSON.parse(readFileSync(join(sandbox, 'tui.json'), 'utf8'))).toEqual([
      '--server', `http://127.0.0.1:${port}`, join(sandbox, 'repo'),
    ]);
  });

  it('waits 40 seconds for the session file by default', () => {
    expect(readFileSync(SCRIPT, 'utf8')).toMatch(/^SESSION_TIMEOUT_SECONDS="\$\{CM_OPENCODE_V2_SESSION_TIMEOUT:-40\}"$/m);
  });
});
