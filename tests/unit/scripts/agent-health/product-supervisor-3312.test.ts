/**
 * Issue #3312 (step 1b) — the product-path check's supervisor and deadline
 * guard (scripts/agent-health/product/), without a model and without the real
 * server:
 *
 *   - the server is a small node script (CM_UAT_SERVER_ENTRY) that listens on
 *     CM_PORT, opens CM_DB_PATH and answers `[]`, started through
 *     run-server.sh's own `env -i` line, so the isolation checks of
 *     .commandmate/uat-own-home.yaml really run against it;
 *   - tmux is a stub on PATH (no tmux server is started);
 *   - the stage is a shell command (CM_PRODUCT_STAGE_CMD);
 *   - every directory is under os.tmpdir(); HOME is moved there too.
 *
 * Each crash case kills the supervisor with SIGKILL at a checkpoint
 * (CM_PRODUCT_TEST_PAUSE_AT) or while the stage runs, and checks that the next
 * supervisor or the deadline guard stops exactly what the ledger recorded —
 * and that a process whose pid was reused is NOT stopped.
 *
 * @vitest-environment node
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as lockSync from '../../../../scripts/orchestrate/machine-lock-sync.mjs';
import { descendantsMark, fileMark, followChild, runWithProgress, treeMark, waitForProgress, type Marks, type Peer, type ProgressRunResult } from '@tests/helpers/progress-wait';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS, REAL_SHELL_TEST_TIMEOUT_MS } from '@tests/helpers/real-shell-budget';

import { judgeProductRun } from '@/lib/agent-health/product-judgement';
import { parseProductRunResult, type ProductRunResult } from '@/lib/agent-health/product-result';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const SUPERVISOR = path.join(REPO_ROOT, 'scripts/agent-health/product/supervisor.sh');
const GUARD = path.join(REPO_ROOT, 'scripts/agent-health/product/deadline-guard.sh');
const DATE = '2026-10-06';
const SHA = 'abcdef1234567';
// #4949: the waits below fail when the progress stops (tests/helpers/progress-wait.ts); this only bounds a run that
// keeps moving.
const TEST_TIMEOUT = REAL_SHELL_TEST_TIMEOUT_MS;

const has = (command: string): boolean =>
  spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).status === 0;
const HAS_TOOLS = has('lsof') && has('python3') && fs.existsSync(path.join(REPO_ROOT, 'node_modules/.bin/tsx'));

const SERVER_JS = `
const http = require('http');
const fs = require('fs');
fs.openSync(process.env.CM_DB_PATH, 'a');
http
  .createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end('[]');
  })
  .listen(Number(process.env.CM_PORT), '127.0.0.1');
setInterval(() => {}, 1 << 30);
`;

// tmux stub: `tmux -S <sock> <command> ...`. A regular file stands for the
// socket; every other command (stopping the server included) does nothing, and
// the socket directory's removal takes the file with it.
const FAKE_TMUX = `#!/bin/sh
sock="$2"
case "$3" in
  new-session) : > "$sock" ;;
  display-message) echo $$ ;;
esac
exit 0
`;

let root: string;
let base: string;
let publish: string;
let children: ChildProcess[];
let port: number;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port: p } = server.address() as net.AddressInfo;
      server.close(() => resolve(p));
    });
  });
}

const nowSec = () => Math.floor(Date.now() / 1000);

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: Record<string, string> = {
    PATH: `${path.join(root, 'bin')}:${process.env.PATH ?? ''}`,
    HOME: root,
    USER: process.env.USER ?? '',
    LOGNAME: process.env.LOGNAME ?? '',
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    LANG: 'en_US.UTF-8',
    CM_PRODUCT_RUN_DIR: base,
    CM_PRODUCT_PUBLISH_DIR: publish,
    CM_PRODUCT_PORT: String(port),
    CM_PRODUCT_DATE: DATE,
    CM_PRODUCT_SHA: SHA,
    CM_PRODUCT_LATE_START: `@${nowSec() + 3600}`,
    CM_PRODUCT_STOP_AT: `@${nowSec() + 3600}`,
    CM_PRODUCT_FINAL_AT: `@${nowSec() + 3600}`,
    CM_UAT_SOCK_BASE: path.join(root, 's'),
    CM_RUN_LOCK_DIR: path.join(root, 'l'),
    CM_UAT_SERVER_ENTRY: path.join(root, 'server.js'),
    CM_PRODUCT_STOP_WAIT_TENTHS: '30',
    ...extra,
  };
  return out as unknown as NodeJS.ProcessEnv;
}

/**
 * Whether the run `peer` itself supervises (its pid is in that run's ledger) is between the start of its isolation stage
 * and the result of it. Whatever cannot be read is a no: the wait is then judged by the files alone, which fails sooner.
 */
function inIsolation(peer: Peer): boolean {
  const dir = path.join(base, 'ledger');
  const own = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((name) => {
    try {
      return JSON.parse(fileMark(path.join(dir, name))).supervisorPid === String(peer.pid);
    } catch {
      return false;
    }
  });
  if (own.length !== 1) return false;
  const state = fileMark(path.join(base, 'runs', path.basename(own[0], '.json'), 'run.state'));
  return /^stages=(?:.* )?isolation$/m.test(state) && !/^stage_isolation=/m.test(state);
}

/**
 * What a supervisor or a guard moves while it works: every ledger, run.state and uat-run.state (#4949). The isolation
 * stage runs its checks one after another and writes nothing until the last, so the pids below the supervisor are a mark
 * there, and only there: other stages wait in loops of short `sleep`s, which would move it with nothing going on.
 */
function runMarks(peer?: Peer): Marks {
  const marks: Marks = peer && inIsolation(peer) ? { descendants: descendantsMark(peer) } : {};
  const names = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
  for (const name of names(path.join(base, 'ledger'))) marks[`ledger/${name}`] = fileMark(path.join(base, 'ledger', name));
  for (const runId of names(path.join(base, 'runs'))) {
    for (const name of ['run.state', 'uat-run.state']) marks[`runs/${runId}/${name}`] = fileMark(path.join(base, 'runs', runId, name));
  }
  return marks;
}

/** The stages each run has entered, the last one being where it is. */
function runStage(): string {
  return Object.entries(runMarks())
    .filter(([name]) => name.endsWith('/run.state'))
    .map(([name, text]) => `${name.split('/')[1]}: ${/^stages=(.*)$/m.exec(text)?.[1] || 'before reclaim'}`)
    .join('; ');
}

function supervise(extra: Record<string, string> = {}): Promise<ProgressRunResult> {
  return runWithProgress('bash', [SUPERVISOR], { label: 'supervisor.sh', cwd: REPO_ROOT, env: env(extra), marks: runMarks, stage: runStage });
}

function guard(extra: Record<string, string> = {}): Promise<ProgressRunResult> {
  return runWithProgress('bash', [GUARD], { label: 'deadline-guard.sh', cwd: REPO_ROOT, env: env(extra), marks: runMarks, stage: runStage });
}

function superviseInBackground(extra: Record<string, string>): Peer {
  const child = spawn('bash', [SUPERVISOR], { cwd: REPO_ROOT, env: env(extra), stdio: ['ignore', 'ignore', 'pipe'] });
  children.push(child);
  return followChild('the background supervisor', child);
}

/**
 * The pid is gone from the process table (reaped), not only dead: the machine lock reads a zombie as a holder that
 * is still there (kill -0 succeeds), which the old per-owner check did not (Issue #4288 PR1c, design F4). A child of
 * this test is reaped by the event loop, so the wait gives it the turn before a synchronous spawn blocks it.
 */
function reaped(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

/** `peer` is the process that makes it happen; left out when what is waited for is the end of a process. */
function waitFor(predicate: () => boolean, what: string, peer?: Peer): Promise<void> {
  return waitForProgress({
    what,
    reached: predicate,
    peer,
    marks: () => ({ ...runMarks(peer), ...(peer ? { stderr: peer.stderr() } : {}) }),
    stage: runStage,
  });
}

interface LedgerJson {
  runId: string;
  status: string;
  resources: Array<{ id: string; kind: string; state: string; pid?: string; note?: string }>;
  reclaimedRuns: string[];
  unknownElsewhere: string[];
}

function ledgers(): LedgerJson[] {
  const dir = path.join(base, 'ledger');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as LedgerJson);
}

function resource(ledger: LedgerJson, id: string) {
  return ledger.resources.find((item) => item.id === id);
}

function published(): ProductRunResult {
  const file = path.join(publish, `product-${DATE}.json`);
  const result = parseProductRunResult(fs.readFileSync(file, 'utf8'));
  expect(result, 'the published result parses').not.toBeNull();
  return result!;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const stat = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
  return stat !== '' && !stat.startsWith('Z');
}

/** Every process of this user whose command line or environment mentions the temp root. */
function pidsUnderRoot(): number[] {
  const out = spawnSync('ps', ['eww', '-U', String(process.getuid!()), '-o', 'pid=,command='], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).stdout;
  return out
    .split('\n')
    .filter((line) => line.includes(root) && !line.includes('vitest'))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
    .filter((pid) => Number.isInteger(pid) && pid !== process.pid);
}

function serverPid(ledger: LedgerJson): number {
  const state = fs.readFileSync(path.join(base, 'runs', ledger.runId, 'uat-run.state'), 'utf8');
  return Number(/^server_pid=(\d+)$/m.exec(state)![1]);
}

beforeEach(async () => {
  // Logical (short) path for HOME and the socket base: a unix socket path is
  // capped at 104 bytes on macOS. The supervisor resolves its own base.
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'p-'));
  base = path.join(root, 'b');
  publish = path.join(root, 'pub');
  fs.mkdirSync(publish);
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'bin', 'tmux'), FAKE_TMUX, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'server.js'), SERVER_JS);
  children = [];
  port = await freePort();
});

/** Only a child that has not ended: the pid of one that has may be another process by now (#4949). */
function stopChildren(): void {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

afterEach(() => {
  stopChildren();
  for (const pid of pidsUnderRoot()) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the cleanup of this file (Issue #4949)', () => {
  it('sends no signal to a child that has ended, and SIGKILL to one that runs', async () => {
    const ended = spawn('true', [], { stdio: 'ignore' });
    const running = spawn('sleep', ['60'], { stdio: 'ignore' });
    children.push(ended, running);
    await waitFor(() => ended.exitCode !== null, 'the short child to end');
    // Recorded, and not sent: `ended`'s pid may be anyone's.
    const sent: string[] = [];
    const byPid = vi.spyOn(process, 'kill').mockImplementation((pid) => {
      sent.push(`pid ${pid}`);
      return true;
    });
    const toEnded = vi.spyOn(ended, 'kill').mockImplementation(() => {
      sent.push('ended');
      return true;
    });
    const toRunning = vi.spyOn(running, 'kill');
    try {
      stopChildren();
    } finally {
      byPid.mockRestore();
      toEnded.mockRestore();
    }
    expect(sent).toEqual([]);
    expect(toRunning.mock.calls).toEqual([['SIGKILL']]);
    await waitFor(() => running.signalCode === 'SIGKILL', 'the running child to be killed');
  }, TEST_TIMEOUT);
});

describe('the pids below the supervisor as a mark (Issue #4949)', () => {
  const RESULT = 'stage_isolation=pass\nstage_isolation_reason=\n';

  /** What supervisor.sh writes for a run: its ledger with its pid, and run.state (null: not there). */
  function writeRun(runId: string, supervisorPid: number, state: string | null): string {
    const runDir = path.join(base, 'runs', runId);
    fs.mkdirSync(path.join(base, 'ledger'), { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(base, 'ledger', `${runId}.json`), JSON.stringify({ runId, supervisorPid: String(supervisorPid) }));
    if (state !== null) fs.writeFileSync(path.join(runDir, 'run.state'), state);
    return path.join(runDir, 'run.state');
  }

  /** A process with one child below it at a time. stopChildren stops it; its child then ends by itself. */
  function parent(script: string): Peer {
    const child = spawn('/bin/sh', ['-c', script], { stdio: ['pipe', 'ignore', 'pipe'] });
    children.push(child);
    return followChild('the parent', child);
  }

  it.each<[state: string, text: string | null, added: boolean]>([
    ['in the middle of isolation', 'sha=x\nstages=reclaim safety up isolation\n', true],
    ['not there', null, false],
    ['not readable', 'a directory', false],
    ['in a stage before it', 'stages=reclaim safety up\n', false],
    ['in a stage after it', 'stages=reclaim safety up isolation run\n', false],
    ['with isolation done and no next stage yet', `stages=reclaim safety up isolation\n${RESULT}`, false],
  ])('run.state %s: added or not', async (state, text, added) => {
    const peer = parent('cat; :');
    await waitFor(() => descendantsMark(peer) !== '', 'the child of the parent');
    const file = writeRun('own', peer.pid!, state === 'not readable' ? null : text);
    if (state === 'not readable') fs.mkdirSync(file);
    expect(runMarks(peer).descendants).toBe(added ? descendantsMark(peer) : undefined);
  }, TEST_TIMEOUT);

  it('only the run of the process waited for decides, not one an earlier supervisor left', async () => {
    const peer = parent('cat; :');
    await waitFor(() => descendantsMark(peer) !== '', 'the child of the parent');
    const isolation = 'stages=reclaim safety up isolation\n';
    writeRun('earlier', process.pid, isolation);
    expect(runMarks(peer)).not.toHaveProperty('descendants');
    const own = writeRun('own', peer.pid!, 'stages=reclaim\n');
    expect(runMarks(peer)).not.toHaveProperty('descendants');
    writeRun('earlier', process.pid, 'stages=reclaim\n');
    fs.writeFileSync(own, isolation);
    expect(runMarks(peer).descendants).toBe(descendantsMark(peer));
  }, TEST_TIMEOUT);

  it('a run stage that stopped in a loop of short sleeps is told as stopped, with its stage and its marks', async () => {
    const peer = parent('while :; do sleep 0.05; done');
    writeRun('own', peer.pid!, 'stages=reclaim safety up isolation run\n');
    // Every turn of the clock lasts until the loop has another child, so the pids would move at every look.
    let t = 0;
    const wait = waitForProgress({
      what: 'the runner to end',
      reached: () => false,
      peer,
      marks: () => runMarks(peer),
      stage: runStage,
      now: () => t,
      sleep: async () => {
        t += REAL_SHELL_SUBPROCESS_TIMEOUT_MS / 4;
        if (t > REAL_SHELL_SUBPROCESS_TIMEOUT_MS * 2) throw new Error('not told as stopped');
        const before = descendantsMark(peer);
        await waitFor(() => !['', before].includes(descendantsMark(peer)), 'the next sleep of the loop');
      },
    });
    await expect(wait).rejects.toThrow(
      /^stopped while waiting for the runner to end: no mark moved for 60000ms\nstage: own: reclaim safety up isolation run\nlast mark that moved: none since the wait began\nmarks:\n[^]*runs\/own\/run\.state: stages=/,
    );
  }, TEST_TIMEOUT);

  it('an isolation check that never returns is told as stopped, though the pids are a mark there', async () => {
    const peer = parent('cat; :');
    await waitFor(() => descendantsMark(peer) !== '', 'the child of the parent');
    writeRun('own', peer.pid!, 'stages=reclaim safety up isolation\n');
    let t = 0;
    const wait = waitForProgress({
      what: 'the checks to end',
      reached: () => false,
      peer,
      marks: () => runMarks(peer),
      stage: runStage,
      now: () => t,
      sleep: async () => {
        t += REAL_SHELL_SUBPROCESS_TIMEOUT_MS / 4;
        if (t > REAL_SHELL_SUBPROCESS_TIMEOUT_MS * 2) throw new Error('not told as stopped');
      },
    });
    await expect(wait).rejects.toThrow(
      /^stopped while waiting for the checks to end: no mark moved for 60000ms\nstage: own: reclaim safety up isolation\nlast mark that moved: none since the wait began\nmarks:\n[^]*descendants: \d+\n/,
    );
  }, TEST_TIMEOUT);
});

describe.skipIf(!HAS_TOOLS)('supervisor.sh (Issue #3312)', () => {
  it(
    'runs exclusive -> reclaim -> safety -> up -> isolation -> run -> down -> finalize and leaves nothing',
    async () => {
      const res = await supervise({ CM_PRODUCT_STAGE_CMD: 'test "$CM_PORT" = "$CM_PRODUCT_PORT_EXPECTED"', CM_PRODUCT_PORT_EXPECTED: String(port) });
      expect(res.status, res.stderr).toBe(0);
      const result = published();
      expect(result.stages.map((stage) => [stage.id, stage.status])).toEqual([
        ['reclaim', 'pass'],
        ['safety', 'pass'],
        ['up', 'pass'],
        ['isolation', 'pass'],
        ['run', 'pass'],
        ['down', 'pass'],
      ]);
      expect(result).toMatchObject({ date: DATE, sha: SHA, lateStart: false });
      expect(result.cleanup).toEqual({ status: 'pass', unknown: [] });
      expect(result.reclaim).toMatchObject({ status: 'pass', by: 'supervisor' });
      expect(fs.statSync(path.join(publish, `product-${DATE}.json`)).mode & 0o777).toBe(0o644);

      const [ledger] = ledgers();
      expect(ledger.status).toBe('closed');
      expect(ledger.resources.map((item) => [item.id, item.state])).toEqual([
        ['server', 'released'],
        ['tmux', 'released'],
        ['runner', 'released'],
      ]);
      expect(alive(serverPid(ledger))).toBe(false);
      expect(fs.readdirSync(path.join(root, 's'))).toEqual([]);
      expect(fs.existsSync(path.join(base, 'supervisor.lock'))).toBe(false);
      expect(pidsUnderRoot()).toEqual([]);

      const final = judgeProductRun({ date: DATE, runResult: result, leak: 'pass', now: new Date() });
      expect(final.status).toBe('pass');
    },
    TEST_TIMEOUT
  );

  it(
    'a stage that fails is a failed run stage, and still cleans up',
    async () => {
      const res = await supervise({ CM_PRODUCT_STAGE_CMD: 'exit 1' });
      expect(res.status, res.stderr).toBe(0);
      const result = published();
      expect(result.stages.find((stage) => stage.id === 'run')).toMatchObject({ status: 'fail' });
      expect(result.cleanup.status).toBe('pass');
      expect(pidsUnderRoot()).toEqual([]);
    },
    TEST_TIMEOUT
  );

  it(
    'a second supervisor exits 75 and touches nothing; after a kill -9 the next one takes over and reclaims',
    async () => {
      const first = superviseInBackground({ CM_PRODUCT_TEST_PAUSE_AT: 'reclaim' });
      await waitFor(() => fs.existsSync(path.join(base, 'paused-reclaim')), 'the first supervisor to pause', first);

      const second = await supervise();
      expect(second.status, second.stderr).toBe(75);
      expect(second.stderr).toContain('busy');
      const firstLedgers = ledgers();
      expect(firstLedgers).toHaveLength(1);
      const oldRunId = firstLedgers[0].runId;

      process.kill(first.pid!, 'SIGKILL');
      await waitFor(() => reaped(first.pid!), 'the first supervisor to die');
      fs.rmSync(path.join(base, 'paused-reclaim'));

      const third = await supervise({ CM_PRODUCT_STAGE_CMD: 'exit 0' });
      expect(third.status, third.stderr).toBe(0);
      // Picked by run id, not by file-name order: a run id is the start second
      // plus a random suffix, so two runs started within the same second sort
      // in random order (#3447).
      const all = ledgers();
      expect(all).toHaveLength(2);
      const old = all.find((ledger) => ledger.runId === oldRunId)!;
      const current = all.find((ledger) => ledger.runId !== oldRunId)!;
      expect(old.status).toBe('reclaimed');
      expect(current.reclaimedRuns).toEqual([old.runId]);
      expect(published().reclaim).toMatchObject({ status: 'pass', reclaimed: [old.runId] });
    },
    TEST_TIMEOUT
  );

  it(
    'kill -9 while the stage runs: the deadline guard stops the server and the runner group and says so',
    async () => {
      const sup = superviseInBackground({ CM_PRODUCT_STAGE_CMD: 'sleep 60' });
      await waitFor(() => {
        const [ledger] = ledgers();
        return ledger !== undefined && resource(ledger, 'runner')?.state === 'acquired';
      }, 'the runner to be acquired', sup);
      process.kill(sup.pid!, 'SIGKILL');
      await waitFor(() => reaped(sup.pid!), 'the supervisor to die');

      const [ledger] = ledgers();
      const server = serverPid(ledger);
      const runner = Number(resource(ledger, 'runner')!.pid);
      expect(alive(server)).toBe(true);
      expect(alive(runner)).toBe(true);

      const res = await guard({ CM_PRODUCT_FINAL_AT: `@${nowSec() - 1}` });
      expect(res.status, res.stderr).toBe(0);
      expect(alive(server)).toBe(false);
      expect(alive(runner)).toBe(false);
      expect(pidsUnderRoot()).toEqual([]);
      const result = published();
      expect(result.reclaim).toMatchObject({ status: 'pass', by: 'deadline-guard' });
      expect(result.stages.find((stage) => stage.id === 'run')).toMatchObject({ status: 'unknown' });
      expect(ledgers()[0].status).toBe('closed');
      expect(fs.existsSync(path.join(base, 'supervisor.lock'))).toBe(false);

      const final = judgeProductRun({ date: DATE, runResult: result, leak: 'pass', now: new Date() });
      expect(final.status).toBe('unknown');
      expect(final.reasons.join('\n')).toContain('期限の番人が回収した');

      // Nothing left: a second guard has nothing to do.
      const again = await guard({ CM_PRODUCT_FINAL_AT: `@${nowSec() - 1}` });
      expect(again.status).toBe(0);
      expect(again.stderr).toContain('nothing to reclaim');
    },
    TEST_TIMEOUT
  );

  // #4958: two supervisor runs, so one limit for each (the hook's and the case's), not one over both. Each wait inside
  // still fails when the progress stops.
  describe('a server left by a supervisor killed in cleanup', () => {
    let oldRunId: string;
    let server: number;

    beforeEach(async () => {
      const sup = superviseInBackground({ CM_PRODUCT_STAGE_CMD: 'exit 0', CM_PRODUCT_TEST_PAUSE_AT: 'cleanup' });
      await waitFor(() => fs.existsSync(path.join(base, 'paused-cleanup')), 'the supervisor to reach cleanup', sup);
      process.kill(sup.pid!, 'SIGKILL');
      await waitFor(() => reaped(sup.pid!), 'the supervisor to die');
      const [left] = ledgers();
      oldRunId = left.runId;
      server = serverPid(left);
      expect(alive(server)).toBe(true);
    }, TEST_TIMEOUT);

    it(
      'kill -9 in cleanup: the next supervisor stops the server it left',
      async () => {
        const next = await supervise({ CM_PRODUCT_STAGE_CMD: 'exit 0' });
        expect(next.status, next.stderr).toBe(0);
        expect(alive(server)).toBe(false);
        // By run id, not file-name order: runs started in the same second sort randomly (#3460).
        expect(ledgers().find((ledger) => ledger.runId === oldRunId)!.status).toBe('reclaimed');
        expect(published().stages.find((stage) => stage.id === 'run')).toMatchObject({ status: 'pass' });
        expect(pidsUnderRoot()).toEqual([]);
      },
      TEST_TIMEOUT
    );
  });

  it(
    'a ledger written only as far as `planned`: the server is found by its CM_DB_PATH and stopped',
    async () => {
      const sup = superviseInBackground({ CM_PRODUCT_TEST_PAUSE_AT: 'up' });
      await waitFor(() => fs.existsSync(path.join(base, 'paused-up')), 'the server to be up, not yet acquired', sup);
      process.kill(sup.pid!, 'SIGKILL');
      await waitFor(() => reaped(sup.pid!), 'the supervisor to die');
      const [ledger] = ledgers();
      expect(resource(ledger, 'server')!.state).toBe('planned');
      expect(resource(ledger, 'tmux')!.state).toBe('planned');
      const server = serverPid(ledger);
      expect(alive(server)).toBe(true);

      const res = await guard({ CM_PRODUCT_FINAL_AT: `@${nowSec() - 1}` });
      expect(res.status, res.stderr).toBe(0);
      expect(alive(server)).toBe(false);
      const after = ledgers()[0];
      expect(resource(after, 'server')).toMatchObject({ state: 'released', note: 'found by name' });
      expect(resource(after, 'tmux')!.state).toBe('released');
      expect(fs.readdirSync(path.join(root, 's'))).toEqual([]);
    },
    TEST_TIMEOUT
  );

  it(
    'a reused pid is never stopped: the resource is left unknown and nothing runs today',
    async () => {
      // Positive control below: the same ledger with the right start time is stopped.
      const sleeper = spawn('sleep', ['60'], { stdio: 'ignore' });
      children.push(sleeper);
      const runId = 'old-run';
      fs.mkdirSync(path.join(base, 'ledger'), { recursive: true });
      const ledgerFile = path.join(base, 'ledger', `${runId}.json`);
      fs.writeFileSync(
        ledgerFile,
        JSON.stringify({
          runId,
          date: '2026-10-05',
          runDir: path.join(base, 'runs', runId),
          status: 'open',
          reclaimedRuns: [],
          unknownElsewhere: [],
          resources: [
            {
              id: 'server',
              kind: 'server',
              state: 'acquired',
              pid: String(sleeper.pid),
              lstart: 'Thu Jan  1 00:00:00 2026',
              db: path.join(base, 'runs', runId, 'uat.db'),
            },
            {
              id: 'runner',
              kind: 'runner',
              state: 'acquired',
              pid: String(sleeper.pid),
              lstart: spawnSync('ps', ['-o', 'lstart=', '-p', String(sleeper.pid)], {
                encoding: 'utf8',
                env: { ...process.env, LC_ALL: 'C' },
              }).stdout.trim(),
              pgid: '1',
            },
          ],
        })
      );

      const res = await supervise({ CM_PRODUCT_STAGE_CMD: 'exit 0' });
      expect(res.status, res.stderr).toBe(0);
      expect(alive(sleeper.pid!)).toBe(true);
      const old = JSON.parse(fs.readFileSync(ledgerFile, 'utf8')) as LedgerJson;
      expect(old.resources.map((item) => item.state)).toEqual(['unknown', 'unknown']);
      const result = published();
      expect(result.reclaim).toMatchObject({ status: 'unknown', unknown: ['old-run_server', 'old-run_runner'] });
      expect(result.stages.map((stage) => [stage.id, stage.status])).toEqual([
        ['reclaim', 'unknown'],
        ['safety', 'fail'],
      ]);
      expect(judgeProductRun({ date: DATE, runResult: result, leak: 'pass', now: new Date() }).status).toBe('fail');
    },
    TEST_TIMEOUT
  );

  it(
    'positive control for the reused pid: the same runner entry with its real start time and group is stopped',
    async () => {
      const sleeper = spawn('sleep', ['60'], { stdio: 'ignore', detached: true });
      children.push(sleeper);
      const runId = 'old-run';
      fs.mkdirSync(path.join(base, 'ledger'), { recursive: true });
      fs.writeFileSync(
        path.join(base, 'ledger', `${runId}.json`),
        JSON.stringify({
          runId,
          date: '2026-10-05',
          runDir: path.join(base, 'runs', runId),
          status: 'open',
          reclaimedRuns: [],
          unknownElsewhere: [],
          resources: [
            {
              id: 'runner',
              kind: 'runner',
              state: 'acquired',
              pid: String(sleeper.pid),
              lstart: spawnSync('ps', ['-o', 'lstart=', '-p', String(sleeper.pid)], {
                encoding: 'utf8',
                env: { ...process.env, LC_ALL: 'C' },
              }).stdout.trim(),
              pgid: String(sleeper.pid),
            },
          ],
        })
      );
      const res = await supervise({ CM_PRODUCT_STAGE_CMD: 'exit 0' });
      expect(res.status, res.stderr).toBe(0);
      expect(alive(sleeper.pid!)).toBe(false);
      expect(published().reclaim).toMatchObject({ status: 'pass', reclaimed: [runId] });
    },
    TEST_TIMEOUT
  );

  it(
    'stops the runner at the deadline and cleans up',
    async () => {
      const started = Date.now();
      const res = await supervise({ CM_PRODUCT_STAGE_CMD: 'sleep 60', CM_PRODUCT_STOP_AT: `@${nowSec() + 8}` });
      expect(res.status, res.stderr).toBe(0);
      expect(Date.now() - started).toBeLessThan(55_000);
      const result = published();
      expect(result.stages.find((stage) => stage.id === 'run')).toMatchObject({
        status: 'unknown',
        reason: 'stopped at the deadline',
      });
      expect(result.cleanup.status).toBe('pass');
      expect(pidsUnderRoot()).toEqual([]);
    },
    TEST_TIMEOUT
  );

  it(
    'a late start runs nothing but still reclaims what an earlier run left',
    async () => {
      const sup = superviseInBackground({ CM_PRODUCT_TEST_PAUSE_AT: 'up' });
      await waitFor(() => fs.existsSync(path.join(base, 'paused-up')), 'the server to be up', sup);
      process.kill(sup.pid!, 'SIGKILL');
      await waitFor(() => reaped(sup.pid!), 'the supervisor to die');
      const [left] = ledgers();
      const oldRunId = left.runId;
      const server = serverPid(left);

      const res = await supervise({ CM_PRODUCT_STAGE_CMD: 'exit 0', CM_PRODUCT_LATE_START: `@${nowSec() - 60}` });
      expect(res.status, res.stderr).toBe(0);
      expect(alive(server)).toBe(false);
      const result = published();
      expect(result.lateStart).toBe(true);
      expect(result.stages.map((stage) => stage.id)).toEqual(['reclaim']);
      // The late run is the one that is not the old run (by id, not file-name order, #3460).
      expect(ledgers().find((ledger) => ledger.runId !== oldRunId)!.resources).toEqual([]);
      expect(judgeProductRun({ date: DATE, runResult: result, leak: 'pass', now: new Date() }).status).toBe('skip');
    },
    TEST_TIMEOUT
  );

  it(
    'refuses to publish into a symlinked directory (exit 1) and writes nothing through it',
    async () => {
      const elsewhere = path.join(root, 'elsewhere');
      fs.mkdirSync(elsewhere);
      const link = path.join(root, 'pub-link');
      fs.symlinkSync(elsewhere, link);
      const res = await supervise({ CM_PRODUCT_STAGE_CMD: 'exit 0', CM_PRODUCT_PUBLISH_DIR: link });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('is a symlink');
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      // The run's own resources are still gone.
      expect(pidsUnderRoot()).toEqual([]);
    },
    TEST_TIMEOUT
  );
});

describe.skipIf(!HAS_TOOLS)('deadline-guard.sh (Issue #3312)', () => {
  it(
    'leaves a live supervisor alone before its deadline (exit 75)',
    async () => {
      const sup = superviseInBackground({ CM_PRODUCT_TEST_PAUSE_AT: 'reclaim' });
      await waitFor(() => fs.existsSync(path.join(base, 'paused-reclaim')), 'the supervisor to pause', sup);
      const res = await guard();
      expect(res.status).toBe(75);
      expect(alive(sup.pid!)).toBe(true);
      expect(fs.existsSync(path.join(publish, `product-${DATE}.json`))).toBe(false);
    },
    TEST_TIMEOUT
  );

  it(
    'stops a supervisor alive past its deadline (pid and start time checked), then reclaims and publishes',
    async () => {
      const sup = superviseInBackground({ CM_PRODUCT_TEST_PAUSE_AT: 'up' });
      await waitFor(() => fs.existsSync(path.join(base, 'paused-up')), 'the server to be up', sup);
      const server = serverPid(ledgers()[0]);
      const res = await guard({ CM_PRODUCT_FINAL_AT: `@${nowSec() - 1}` });
      expect(res.status, res.stderr).toBe(0);
      await waitFor(() => !alive(sup.pid!), 'the supervisor to be stopped');
      expect(alive(server)).toBe(false);
      expect(published().reclaim.by).toBe('deadline-guard');
      expect(fs.existsSync(path.join(base, 'supervisor.lock'))).toBe(false);
    },
    TEST_TIMEOUT
  );
});

describe.skipIf(!HAS_TOOLS)('the supervisor lock (Issue #3312, review of PR #3405)', () => {
  const LIB = path.join(REPO_ROOT, 'scripts/agent-health/product/lib.sh');
  const lockDir = () => path.join(base, 'supervisor.lock');

  /**
   * Sources lib.sh with PRODUCT_BASE set, then runs `body`. Waited for by its progress (#4949, #4958): one acquisition
   * starts hundreds of processes.
   */
  function libRun(body: string): Promise<ProgressRunResult> {
    fs.mkdirSync(base, { recursive: true });
    return runWithProgress('bash', ['-c', `PRODUCT_BASE='${base}'\n. '${LIB}'\n${body}`], {
      label: 'lib.sh',
      env: env(),
      marks: () => ({ files: treeMark(root) }),
    });
  }

  it('a lock still being made (no owner yet) is not taken over: the second supervisor exits 75', async () => {
    fs.mkdirSync(lockDir(), { recursive: true });
    const res = await supervise({ CM_PRODUCT_STAGE_CMD: 'exit 0' });
    expect(res.status).toBe(75);
    expect(res.stderr).toContain('being taken by another supervisor');
    expect(fs.existsSync(lockDir())).toBe(true);
    expect(ledgers()).toEqual([]);
  }, TEST_TIMEOUT);

  it('an ownerless lock older than a minute is taken over (its maker died)', async () => {
    fs.mkdirSync(lockDir(), { recursive: true });
    spawnSync('touch', ['-t', '202601010000', lockDir()]);
    const res = await libRun('product_lock_acquire test && echo HELD');
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('HELD');
  }, TEST_TIMEOUT);

  it('a lock whose owner is dead is taken over; one whose owner is alive is not', async () => {
    fs.mkdirSync(lockDir(), { recursive: true });
    fs.writeFileSync(path.join(lockDir(), 'owner'), 'pid=999999\nlstart=x\nlabel=old\ntoken=t\n');
    expect((await libRun('product_lock_acquire test && echo HELD')).stdout).toContain('HELD');

    fs.rmSync(lockDir(), { recursive: true, force: true });
    fs.mkdirSync(lockDir());
    const lstart = spawnSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    }).stdout.trim();
    // A new writer's record (v=1, PR1a-f I9) with started_at= (UTC, whatever the TZ of the reader): the
    // lstart texts need not match for it to read as alive (Issue #4288 PR1c).
    const startedAt = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString().replace('.000Z', 'Z');
    fs.writeFileSync(
      path.join(lockDir(), 'owner'),
      `pid=${process.pid}\nhost=${os.hostname()}\ntoken=t\nstarted_at=${startedAt}\nv=1\nlabel=alive\nlstart=${lstart}\n`
    );
    const res = await libRun('product_lock_acquire test && echo HELD');
    expect(res.stdout).not.toContain('HELD');
    // #4559 PR-3b: only the named lines — the previous step's dead holder's generation ended by the recovery
    // (machine-lock-gen-recovered) and this live <lock> without `g` named as an older writer and waited for
    // (machine-lock-legacy-writer, §6.1 (c) M1). The live lock's own line names it, by its path and pid.
    const lines = res.stderr.split('\n').filter((l) => l !== '');
    expect(lines).toContain(`verify-run: machine-lock-legacy-writer ${lockDir()} pid=${process.pid}`);
    // Only lines naming this lock: its own path, or a generation of its chain (genDirOf under the bash's root, the
    // test's HOME: named as the env root — the JS's root follows os.homedir(), never this process's real home).
    const chain = lockSync.genDirOf(lockDir(), { NODE_ENV: 'test', CM_VERIFY_LOCK_ROOT: path.join(root, '.commandmate', 'locks') }).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const recovered = new RegExp(`^verify-run: machine-lock-gen-recovered ${chain}/g\\d{12} pid=\\d+$`);
    const legacy = `verify-run: machine-lock-legacy-writer ${lockDir()} pid=${process.pid}`;
    expect(lines.filter((l) => !recovered.test(l) && l !== legacy)).toEqual([]);
    expect(fs.readFileSync(path.join(lockDir(), 'owner'), 'utf8')).toContain('label=alive');
  }, TEST_TIMEOUT);

  it('of supervisors racing for the lock, exactly one gets it', async () => {
    const racer = `( if product_lock_acquire race; then echo GOT; sleep 2; product_lock_release; else echo LOST; fi ) &`;
    const res = await libRun(`${Array.from({ length: 8 }, () => racer).join('\n')}\nwait`);
    expect(res.status, res.stderr).toBe(0);
    const lines = res.stdout.split('\n').filter(Boolean);
    expect(lines).toHaveLength(8);
    expect(lines.filter((line) => line === 'GOT')).toHaveLength(1);
  }, TEST_TIMEOUT);

  it('release removes only its own lock', async () => {
    fs.mkdirSync(lockDir(), { recursive: true });
    fs.writeFileSync(path.join(lockDir(), 'owner'), `pid=${process.pid}\nlstart=x\nlabel=other\ntoken=theirs\n`);
    await libRun('PRODUCT_LOCK_TOKEN=mine\nproduct_lock_release');
    expect(fs.existsSync(lockDir())).toBe(true);
  }, TEST_TIMEOUT);
});

describe.skipIf(!HAS_TOOLS)('deadline-guard.sh and a supervisor starting at the same time (Issue #3312)', () => {
  it('does not remove a fresh lock made between its stale check and its takeover', async () => {
    // The stale lock: a dead owner. While the guard has judged it dead and is about to recover it
    // (CM_VERIFY_TEST_HANDOFF=pause:recover-only-judged), this test swaps in a fresh lock owned by a
    // live process, as a supervisor starting at that moment would make it (Issue #4288 PR1c: the
    // interrupt is the lock section's pause, not a `ps` stub — the dead pid is judged by kill -0).
    const lock = path.join(base, 'supervisor.lock');
    const next = path.join(base, 'supervisor.lock.next');
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, 'owner'), 'pid=999999\nlstart=x\nlabel=dead\ntoken=old\n');
    fs.mkdirSync(next);
    const lstart = spawnSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    }).stdout.trim();
    fs.writeFileSync(path.join(next, 'owner'), `pid=${process.pid}\nlstart=${lstart}\nlabel=fresh\ntoken=new\n`);

    const pauseDir = path.join(root, 'pause');
    fs.mkdirSync(pauseDir);
    const child = spawn('bash', [GUARD], {
      cwd: REPO_ROOT,
      env: { ...env(), CM_VERIFY_TEST_HANDOFF: 'pause:recover-only-judged', CM_VERIFY_TEST_HANDOFF_DIR: pauseDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (d) => (stderr += d));
    const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
    await waitFor(() => fs.existsSync(path.join(pauseDir, 'recover-only-judged.reached')), 'the guard to have judged the lock', followChild('deadline-guard.sh', child));
    fs.rmSync(lock, { recursive: true, force: true });
    fs.renameSync(next, lock);
    fs.writeFileSync(path.join(pauseDir, 'recover-only-judged.go'), '');
    const status = await closed;
    expect(status, stderr).toBe(0);
    expect(fs.existsSync(next), 'the swap happened during the stale check').toBe(false);
    expect(fs.readFileSync(path.join(lock, 'owner'), 'utf8')).toContain('token=new');
  }, TEST_TIMEOUT);

  it('control: with no supervisor starting, the stale lock is taken away', async () => {
    const lock = path.join(base, 'supervisor.lock');
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, 'owner'), 'pid=999999\nlstart=x\nlabel=dead\ntoken=old\n');
    const res = await guard();
    expect(res.status, res.stderr).toBe(0);
    expect(fs.existsSync(lock)).toBe(false);
  }, TEST_TIMEOUT);
});
