/**
 * Issue #4669: the gate's `--base` run, signalled, waits (3 s at most) for what it signalled to end before
 * it removes its work dir. Before it, a vitest that ended late made `cm-related-shards-*` again to write
 * its report, after the only one who would remove it had gone.
 *
 * The names say which rows are red before the change (`先に赤`) and which are controls, green on both sides
 * (`対照`).
 *
 * The gate signals the whole process group, so a vitest can be gone before `ps` is read and its children are
 * then pid 1's: the group rows start the parent as the leader of a group of its own and signal that group only.
 *
 * No real vitest is started. The parent is a node process that calls `main` with fake collectors, so its
 * death by a signal is seen from outside; each group is a fake node process (偽の部品). Everything lives in
 * temp dirs of the test's own, and only processes those fakes reported are ever stopped.
 *
 * @vitest-environment node
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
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
/** A short limit of the wait, and what a run that waited it out took at the least. */
const SHORT_WAIT_MS = 1_500;
const WAITED_MS = 1_200;
/** Under a subreaper an orphan is not pid 1's: the rows about one cannot be built there. */
const NO_PID_ONE = !orphansGoToPidOne();

function orphansGoToPidOne(): boolean {
  const sleeper = "['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' }";
  const script = `const c = require('node:child_process').spawn(process.execPath, ${sleeper}); c.unref(); process.stdout.write(String(c.pid));`;
  const pid = Number(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: DEADLINE_MS }));
  try {
    return execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: DEADLINE_MS }).trim() === '1';
  } finally {
    process.kill(pid, 'SIGKILL');
  }
}

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

/**
 * A group's vitest. `late`: on SIGTERM, after FAKE_DELAY ms, makes the report's directory again and writes
 * the report. `ignore`: only notes the SIGTERM. `grandchild`: a child of it is the late one, and it dies of
 * the SIGTERM at once. `finish`: writes the report and ends, with no signal. `orphan`: the group of a.test.ts
 * starts a child that ignores SIGTERM, writes its report and ends, so the child is pid 1's before any signal;
 * the other group is a `late` one. FAKE_OTHER_DELAY: the delay of the group of b.test.ts. FAKE_GRAND=ignore:
 * the grandchild only notes the signal. The grandchild takes a SIGINT as it does a SIGTERM: a Ctrl-C to the
 * group reaches it.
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
const isB = files.includes('tests/unit/b.test.ts');
const delay = Number(isB && process.env.FAKE_OTHER_DELAY ? process.env.FAKE_OTHER_DELAY : process.env.FAKE_DELAY);
const grandchild = process.env.FAKE_ROLE === 'grandchild';
const ignores = mode === 'ignore' || (grandchild && process.env.FAKE_GRAND === 'ignore');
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
} else if (mode === 'grandchild' && !grandchild) {
  mark('pid');
  spawn(process.execPath, [process.argv[1], ...args], { stdio: 'ignore', env: { ...process.env, FAKE_ROLE: 'grandchild' } });
} else if (mode === 'orphan' && !isB && !grandchild) {
  mark('pid');
  mark('maker');
  const kid = spawn(process.execPath, [process.argv[1], ...args], { stdio: 'ignore', env: { ...process.env, FAKE_ROLE: 'grandchild', FAKE_GRAND: 'ignore' } });
  kid.unref();
  setInterval(() => {
    if (!fs.existsSync(path.join(ctl, 'ready-' + kid.pid))) return;
    write();
    process.exit(0);
  }, 20);
} else {
  const stop = () => {
    mark('term');
    if (ignores) return;
    setTimeout(() => { write(); process.exit(0); }, delay);
  };
  process.on('SIGTERM', stop);
  if (grandchild) process.on('SIGINT', stop);
  mark('pid');
  if (grandchild) mark('grand');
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

/**
 * What a gate's command looks like around the run: a leader that stays (it ignores SIGTERM) with the run and
 * a sibling of the run (as `| tee` is) in its process group. With `orphaned`, it first waits to be pid 1's.
 */
const LAUNCHER = `
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const ctl = process.env.CTL;
const [runner, cfg, orphaned] = process.argv.slice(2);
process.on('SIGTERM', () => {});
setTimeout(() => process.exit(3), 120_000);
for (let i = 0; orphaned === 'yes' && process.ppid !== 1 && i < 500; i++) await new Promise((r) => setTimeout(r, 20));
const sleeper = "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.env.CTL + '/sibling', String(process.pid)); setTimeout(() => {}, 120000);";
spawn(process.execPath, ['-e', sleeper], { stdio: 'ignore' });
while (!fs.existsSync(path.join(ctl, 'sibling'))) await new Promise((r) => setTimeout(r, 20));
fs.writeFileSync(path.join(ctl, 'launcher'), JSON.stringify({ pid: process.pid, ppid: process.ppid }));
const out = fs.openSync(path.join(ctl, 'out'), 'w');
const run = spawn(process.execPath, [runner, cfg], { stdio: ['ignore', out, out] });
run.on('exit', (code, signal) => fs.writeFileSync(path.join(ctl, 'result'), JSON.stringify({ code, signal })));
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
  fs.writeFileSync(path.join(root, 'launcher.mjs'), LAUNCHER);
});

afterEach(async () => {
  // Only what this test started: its parent, and the pids its own fakes reported.
  if (parent && parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
  parent = undefined;
  const mine = () => [...fakePids(), ...wrapperPids()];
  for (const pid of mine()) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  await until(() => mine().every((pid) => !alive(pid)));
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

/** The launcher and its sibling, where a row started them. */
function wrapperPids(): number[] {
  const pids: number[] = [];
  if (fs.existsSync(path.join(ctl, 'launcher'))) pids.push(readJson<{ pid: number }>('launcher').pid);
  if (fs.existsSync(path.join(ctl, 'sibling'))) pids.push(Number(fs.readFileSync(path.join(ctl, 'sibling'), 'utf8')));
  return pids;
}

function readJson<T>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(ctl, name), 'utf8')) as T;
}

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
  mode: 'late' | 'ignore' | 'grandchild' | 'orphan' | 'finish' | 'no-group';
  delay?: number;
  otherDelay?: number;
  grand?: 'ignore';
  signalWaitMs?: number;
  /** The parent leads a process group of its own, so the group can be signalled. */
  group?: boolean;
}

/** The environment and the argument of the parent, for a run as `config` says. */
function parentOf({ mode, delay = 0, otherDelay, grand, signalWaitMs }: Config): { env: NodeJS.ProcessEnv; cfg: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, CTL: ctl, FAKE_MODE: mode, FAKE_DELAY: String(delay) };
  for (const key of Object.keys(env)) if (key.startsWith('VITEST') || key.startsWith('FAKE_OTHER') || key === 'NODE_ENV') delete env[key];
  if (otherDelay !== undefined) env.FAKE_OTHER_DELAY = String(otherDelay);
  if (grand) env.FAKE_GRAND = grand;
  const cfg = {
    root,
    tmpBase: path.join(tmp, 'cms'),
    fake: path.join(root, 'fake-vitest.mjs'),
    noGroup: mode === 'no-group',
    signalWaitMs,
  };
  return { env, cfg: JSON.stringify(cfg) };
}

/** The parent, started, once its two groups are ready for a signal. */
async function start(config: Config): Promise<Started> {
  const { mode, group = false } = config;
  const { env, cfg } = parentOf(config);
  const child = spawn(process.execPath, [path.join(root, 'runner.mjs'), cfg], { cwd: root, env, detached: group });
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

/** Signals, waits for the parent to die of it, and says how long that took. */
async function endedBy(run: Started, signal: NodeJS.Signals, to = run.pid): Promise<number> {
  const from = Date.now();
  process.kill(to, signal);
  expect(await run.ended(), run.stderr()).toEqual({ code: null, signal });
  return Date.now() - from;
}

describe('#4669 組の全部への信号と、待つ相手', () => {
  it.skipIf(NO_PID_ONE)('先に赤: 組の全部へ SIGTERM・孫だけが 300 ms 遅れる → 残り 0', async () => {
    const run = await start({ mode: 'grandchild', delay: 300, group: true });
    const pids = fakePids();
    await endedBy(run, 'SIGTERM', -run.pid);
    expect(await until(() => pids.every((pid) => !alive(pid)))).toBe(true);
    expect(leftovers()).toEqual([]);
    expectNoJudgement(run);
  });

  it('対照: 組の全部へ SIGTERM・組の遅れ 300 ms → 残り 0', async () => {
    const run = await start({ mode: 'late', delay: 300, group: true });
    const pids = fakePids();
    await endedBy(run, 'SIGTERM', -run.pid);
    expect(await until(() => pids.every((pid) => !alive(pid)))).toBe(true);
    expect(leftovers()).toEqual([]);
    expectNoJudgement(run);
  });

  it('対照: 片方の組だけが遅れる → 両方の終わりを待つ、残り 0', async () => {
    const run = await start({ mode: 'late', delay: 600, otherDelay: 0 });
    const pids = fakePids();
    await endedBy(run, 'SIGTERM');
    expect(await until(() => pids.every((pid) => !alive(pid)))).toBe(true);
    expect(leftovers()).toEqual([]);
    expectNoJudgement(run);
  });

  it.each<[string, Config]>([
    ['相手が SIGTERM を無視する', { mode: 'ignore' }],
    ['孫だけが SIGTERM を無視する', { mode: 'grandchild', grand: 'ignore' }],
  ])('対照: SIGINT を受け、%s → 上限で終わり、SIGINT で死ぬ', async (_label, config) => {
    const run = await start({ ...config, signalWaitMs: SHORT_WAIT_MS });
    expect(await endedBy(run, 'SIGINT')).toBeGreaterThanOrEqual(WAITED_MS);
    expect(leftovers()).toEqual([]);
    expectNoJudgement(run);
  });

  it.skipIf(NO_PID_ONE)('先に赤: 組の全部へ SIGTERM・親を失った孫が SIGTERM を無視する → 上限で終わる', async () => {
    const run = await start({ mode: 'grandchild', grand: 'ignore', signalWaitMs: SHORT_WAIT_MS, group: true });
    expect(await endedBy(run, 'SIGTERM', -run.pid)).toBeGreaterThanOrEqual(WAITED_MS);
    expect(leftovers()).toEqual([]);
    // Waited for, never SIGKILLed: the grandchildren are still there.
    expect(fakePids().filter(alive)).toHaveLength(TESTS.length);
    expectNoJudgement(run);
  });

  it.skipIf(NO_PID_ONE)('組の全部へ SIGINT・孫だけが 300 ms 遅れる → 残り 0', async () => {
    const run = await start({ mode: 'grandchild', delay: 300, group: true });
    const pids = fakePids();
    await endedBy(run, 'SIGINT', -run.pid);
    expect(await until(() => pids.every((pid) => !alive(pid)))).toBe(true);
    expect(leftovers()).toEqual([]);
    expectNoJudgement(run);
  });

  it.skipIf(NO_PID_ONE)('組の全部へ SIGINT を 2 回（Ctrl-C を 2 回）・孫が無視 → 待つのをやめ、SIGINT で死ぬ', async () => {
    // A limit past the deadline: only the second signal can end it.
    const run = await start({ mode: 'grandchild', grand: 'ignore', signalWaitMs: 10 * DEADLINE_MS, group: true });
    process.kill(-run.pid, 'SIGINT');
    expect(await until(() => marks('term').length === TESTS.length)).toBe(true);
    expect(await run.ended(500), 'it waits after the first signal').toBeNull();
    process.kill(-run.pid, 'SIGINT');
    expect(await run.ended(), run.stderr()).toEqual({ code: null, signal: 'SIGINT' });
    expect(leftovers()).toEqual([]);
    expect(fakePids().filter(alive)).toHaveLength(TESTS.length);
    expectNoJudgement(run);
  });

  it.skipIf(NO_PID_ONE)('先に赤: 信号の前に親を失った物は、待つが信号を送らない', async () => {
    const run = await start({ mode: 'orphan', signalWaitMs: SHORT_WAIT_MS, group: true });
    const maker = Number(fs.readFileSync(path.join(ctl, marks('maker')[0]), 'utf8'));
    expect(await until(() => !alive(maker))).toBe(true);
    const orphan = Number(fs.readFileSync(path.join(ctl, marks('grand')[0]), 'utf8'));
    expect(alive(orphan)).toBe(true);
    // To the parent alone: what the orphan hears of it can only come from the parent.
    expect(await endedBy(run, 'SIGTERM')).toBeGreaterThanOrEqual(WAITED_MS);
    expect(marks('term')).not.toContain(`term-${orphan}`);
    expect(alive(orphan)).toBe(true);
    expect(leftovers()).toEqual([]);
    expectNoJudgement(run);
  });

  it.each<[NodeJS.Signals, NodeJS.Signals]>([
    ['SIGTERM', 'SIGINT'],
    ['SIGINT', 'SIGTERM'],
  ])('対照: 1 度目 %s・2 度目 %s → 1 度目の信号で死ぬ', async (first, second) => {
    const run = await start({ mode: 'ignore', signalWaitMs: 10 * DEADLINE_MS });
    process.kill(run.pid, first);
    expect(await until(() => marks('term').length === TESTS.length)).toBe(true);
    process.kill(run.pid, second);
    expect(await run.ended(), run.stderr()).toEqual({ code: null, signal: first });
    expect(leftovers()).toEqual([]);
    expectNoJudgement(run);
  });

  it.for<[string, boolean]>([
    ['兄弟（親が 1 でない、終わらない物）と親', false],
    ['親が 1 の祖先と兄弟', true],
  ])('対照: 同じプロセスの組の%sは待たない', async ([_label, orphaned], ctx) => {
    ctx.skip(orphaned && NO_PID_ONE);
    // A limit past the deadline: waiting for one of them would never end.
    const { env, cfg } = parentOf({ mode: 'late', delay: 100, signalWaitMs: 10 * DEADLINE_MS });
    const argv = [path.join(root, 'launcher.mjs'), path.join(root, 'runner.mjs'), cfg, orphaned ? 'yes' : 'no'];
    if (orphaned) {
      // A process in between that ends at once: the launcher is then pid 1's.
      const between = `require('node:child_process').spawn(process.execPath, ${JSON.stringify(argv)}, { cwd: ${JSON.stringify(root)}, detached: true, stdio: 'ignore' }).unref();`;
      execFileSync(process.execPath, ['-e', between], { env, timeout: DEADLINE_MS });
    } else {
      spawn(process.execPath, argv, { cwd: root, env, detached: true, stdio: 'ignore' }).unref();
    }
    expect(await until(() => marks('ready').length === TESTS.length && fs.existsSync(path.join(ctl, 'launcher')))).toBe(true);
    const launcher = readJson<{ pid: number; ppid: number }>('launcher');
    expect(launcher.ppid === 1).toBe(orphaned);
    process.kill(-launcher.pid, 'SIGTERM');
    expect(await until(() => fs.existsSync(path.join(ctl, 'result')))).toBe(true);
    expect(await until(() => fs.readFileSync(path.join(ctl, 'result'), 'utf8') !== '')).toBe(true);
    expect(readJson('result')).toEqual({ code: null, signal: 'SIGTERM' });
    expect(leftovers()).toEqual([]);
    expect(wrapperPids().filter(alive)).toHaveLength(2);
    expect(fs.readFileSync(path.join(ctl, 'out'), 'utf8')).not.toContain('result exit=');
  });
});
