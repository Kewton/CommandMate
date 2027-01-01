/**
 * Issue #4669: the gate's `--base` run, signalled, waits (3 s at most) for what it signalled to end before
 * it removes its work dir. Before it, a vitest that ended late made `cm-related-shards-*` again to write
 * its report, after the only one who would remove it had gone.
 *
 * The names say which rows are red before the change (`先に赤`) and which are controls, green on both sides
 * (`対照`).
 *
 * No real vitest is started. The parent is a node process that calls `main` with fake collectors, so its
 * death by a signal is seen from outside; each group is a fake node process (偽の部品). Everything lives in
 * temp dirs of the test's own, and only processes those fakes reported are ever stopped.
 *
 * @vitest-environment node
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '@tests/helpers/real-shell-budget';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';
import * as related from '../../../scripts/run-related-unit-tests.mjs';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/run-related-unit-tests.mjs');
const TESTS = ['tests/unit/a.test.ts', 'tests/unit/b.test.ts'];
/** Far past every wait of the tool: reaching it means the tool does not end. */
const DEADLINE_MS = 30_000;

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

/**
 * A group's vitest. `late`: on SIGTERM, after FAKE_DELAY ms, makes the report's directory again and writes
 * the report. `ignore`: only notes the SIGTERM. `grandchild`: a child of it is the late one, and it dies of
 * the SIGTERM at once. `finish`: writes the report and ends, with no signal.
 */
const FAKE = `
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const ctl = process.env.CTL;
const mode = process.env.FAKE_MODE;
const args = process.argv.slice(2);
const report = args.find((a) => a.startsWith('--outputFile.json=')).slice('--outputFile.json='.length);
const files = args.slice(1, args.indexOf('--passWithNoTests'));
const mark = (name) => fs.writeFileSync(path.join(ctl, name + '-' + process.pid), String(process.pid));
const write = () => {
  fs.mkdirSync(path.dirname(report), { recursive: true });
  const testResults = files.map((f) => ({ name: path.join(process.cwd(), f), status: 'passed', startTime: 0, endTime: 1, assertionResults: [] }));
  fs.writeFileSync(report, JSON.stringify({ testResults }));
};
// A fake that no one stops ends by itself.
setTimeout(() => process.exit(3), 120_000);
if (mode === 'finish') {
  write();
  process.exit(0);
} else if (mode === 'grandchild' && process.env.FAKE_ROLE !== 'grandchild') {
  mark('pid');
  spawn(process.execPath, [process.argv[1], ...args], { stdio: 'ignore', env: { ...process.env, FAKE_ROLE: 'grandchild' } });
} else {
  process.on('SIGTERM', () => {
    mark('term');
    if (mode === 'ignore') return;
    setTimeout(() => { write(); process.exit(0); }, Number(process.env.FAKE_DELAY));
  });
  mark('pid');
  mark('ready');
}
`;

/** The parent: the product's `main`, its groups run by the product's `runGroupProcess` on the fake. */
const RUNNER = `
import fs from 'node:fs';
import path from 'node:path';
import { main, runGroupProcess } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};
const cfg = JSON.parse(process.argv[2]);
const none = () => ({ status: 'missing', durations: new Map(), mtimeMs: 0, vitestCache: null });
const runGroup = cfg.noGroup
  ? () => {
      // A group that never starts a process: nothing is there to wait for.
      fs.writeFileSync(path.join(process.env.CTL, 'ready-' + Math.random()), '0');
      setInterval(() => {}, 1000);
      return new Promise(() => {});
    }
  : (call) => runGroupProcess({ ...call, cmd: process.execPath, args: [cfg.fake, ...call.args] });
main(['--base', 'base'], {
  root: cfg.root,
  tmpBase: cfg.tmpBase,
  maxGroups: 2,
  collectChangedFiles: () => ({ mergeBase: 'base', files: ['src/a.ts'] }),
  findTextScanTests: () => [],
  collectSet: async () => ${JSON.stringify(TESTS)},
  readCache: none,
  readStore: none,
  readPeers: () => ({ status: 'ok', count: 0, peers: [] }),
  readBaseline: none,
  writeStore: () => {
    fs.writeFileSync(path.join(process.env.CTL, 'record'), 'x');
    return { status: 'written', count: 0 };
  },
  runGroup,
  ...(cfg.signalWaitMs ? { signalWaitMs: cfg.signalWaitMs } : {}),
}).then((code) => { process.exitCode = code; });
`;

let root = '';
let tmp = '';
let ctl = '';
let parent: ChildProcess | undefined;

beforeEach(() => {
  root = fs.realpathSync(makeTempDir('cm-4669-root-'));
  tmp = fs.realpathSync(makeTempDir('cm-4669-tmp-'));
  ctl = fs.realpathSync(makeTempDir('cm-4669-ctl-'));
  fs.writeFileSync(path.join(root, 'fake-vitest.mjs'), FAKE);
  fs.writeFileSync(path.join(root, 'runner.mjs'), RUNNER);
});

afterEach(async () => {
  // Only what this test started: its parent, and the pids its own fakes reported.
  if (parent && parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
  parent = undefined;
  for (const pid of fakePids()) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  await until(() => fakePids().every((pid) => !alive(pid)));
  for (const dir of [root, tmp, ctl]) removeTempDir(dir);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const marks = (name: string): string[] => fs.readdirSync(ctl).filter((file) => file.startsWith(`${name}-`));
const fakePids = (): number[] => marks('pid').map((file) => Number(fs.readFileSync(path.join(ctl, file), 'utf8')));

async function until(done: () => boolean, ms = DEADLINE_MS): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (done()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return done();
}

interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface Started {
  pid: number;
  /** null: still running after `ms`. */
  ended: (ms?: number) => Promise<Ended | null>;
  stdout: () => string;
  stderr: () => string;
}

interface Config {
  mode: 'late' | 'ignore' | 'grandchild' | 'finish' | 'no-group';
  delay?: number;
  signalWaitMs?: number;
}

/** The parent, started, once its two groups are ready for a signal. */
async function start({ mode, delay = 0, signalWaitMs }: Config): Promise<Started> {
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, CTL: ctl, FAKE_MODE: mode, FAKE_DELAY: String(delay) };
  for (const key of Object.keys(env)) if (key.startsWith('VITEST') || key === 'NODE_ENV') delete env[key];
  const cfg = {
    root,
    tmpBase: path.join(tmp, 'cms'),
    fake: path.join(root, 'fake-vitest.mjs'),
    noGroup: mode === 'no-group',
    signalWaitMs,
  };
  const child = spawn(process.execPath, [path.join(root, 'runner.mjs'), JSON.stringify(cfg)], { cwd: root, env });
  parent = child;
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  let end: Ended | null = null;
  child.on('close', (code, signal) => (end = { code, signal }));
  if (mode !== 'finish') {
    const ready = await until(() => marks('ready').length === TESTS.length || end !== null);
    expect(ready && end === null, `the groups did not start: ${stderr}`).toBe(true);
  }
  return {
    pid: child.pid as number,
    ended: async (ms = DEADLINE_MS) => {
      await until(() => end !== null, ms);
      return end;
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

/** What the run left in its temp dir: the work dir and the groups' TMPDIRs. */
const leftovers = (): string[] => fs.readdirSync(tmp).filter((name) => /^(cm-related-shards-|cms)/.test(name));

/** No result line and no record after a signal (B3). */
function expectNoJudgement(run: Started): void {
  expect(run.stdout()).not.toContain('result exit=');
  expect(fs.existsSync(path.join(ctl, 'record'))).toBe(false);
}

describe('#4669 信号の後は、相手の終わりを待ってから消し、その信号で死ぬ', () => {
  it.each<[string, NodeJS.Signals, 'late' | 'grandchild', number]>([
    ['先に赤: SIGTERM・組の遅れ 0 ms', 'SIGTERM', 'late', 0],
    ['先に赤: SIGTERM・組の遅れ 300 ms', 'SIGTERM', 'late', 300],
    ['先に赤: SIGINT・組の遅れ 300 ms', 'SIGINT', 'late', 300],
    ['先に赤: SIGTERM・孫だけが 300 ms 遅れる', 'SIGTERM', 'grandchild', 300],
  ])('%s → 残り 0・死んだ信号は同じ・まとめの行と記録は無い', async (_label, signal, mode, delay) => {
    const run = await start({ mode, delay });
    const pids = fakePids();
    process.kill(run.pid, signal);
    expect(await run.ended(), run.stderr()).toEqual({ code: null, signal });
    // The late writers have ended before the leftovers are read.
    expect(await until(() => pids.every((pid) => !alive(pid)))).toBe(true);
    expect(leftovers()).toEqual([]);
    expectNoJudgement(run);
  });

  it('先に赤: SIGTERM を無視する相手は、上限（3 秒）で待つのをやめて消す。SIGKILL は送らない', async () => {
    expect((related as unknown as { SIGNAL_WAIT_MS?: number }).SIGNAL_WAIT_MS).toBe(3000);
    const run = await start({ mode: 'ignore' });
    const pids = fakePids();
    const from = Date.now();
    process.kill(run.pid, 'SIGTERM');
    expect(await run.ended(), run.stderr()).toEqual({ code: null, signal: 'SIGTERM' });
    const took = Date.now() - from;
    expect(took).toBeGreaterThanOrEqual(2_500);
    expect(took).toBeLessThan(20_000);
    expect(leftovers()).toEqual([]);
    expect(pids.filter(alive)).toEqual(pids);
    expectNoJudgement(run);
  });

  it('先に赤: 待つ間の 2 度目の信号で、待つのをやめてすぐ消して死ぬ', async () => {
    // A limit past the deadline: only the second signal can end it.
    const run = await start({ mode: 'ignore', signalWaitMs: 10 * DEADLINE_MS });
    process.kill(run.pid, 'SIGTERM');
    expect(await until(() => marks('term').length === TESTS.length)).toBe(true);
    expect(await run.ended(500), 'it waits after the first signal').toBeNull();
    process.kill(run.pid, 'SIGTERM');
    expect(await run.ended(), run.stderr()).toEqual({ code: null, signal: 'SIGTERM' });
    expect(leftovers()).toEqual([]);
    expectNoJudgement(run);
  });

  it('対照: 組が 1 つも始まっていなければ待たない', async () => {
    const run = await start({ mode: 'no-group', signalWaitMs: 10 * DEADLINE_MS });
    process.kill(run.pid, 'SIGTERM');
    expect(await run.ended(), run.stderr()).toEqual({ code: null, signal: 'SIGTERM' });
    expect(leftovers()).toEqual([]);
    expectNoJudgement(run);
  });

  it('対照: 信号の無い走りは、まとめの行と記録を出して exit 0、残りは 0', async () => {
    const run = await start({ mode: 'finish' });
    expect(await run.ended(), run.stderr()).toEqual({ code: 0, signal: null });
    expect(run.stdout()).toContain('run-related-unit-tests: result exit=0 groups=2 union=2');
    expect(fs.existsSync(path.join(ctl, 'record'))).toBe(true);
    expect(leftovers()).toEqual([]);
  });
});
