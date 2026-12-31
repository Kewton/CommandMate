/**
 * scripts/orchestrate/launch-worker.mjs — OpenCode V2 as a worker (Issue #4878).
 *
 * The CLI is a fake (`main(argv, deps)` with run / sleep / now swapped); git
 * is fake too. Every file is under os.tmpdir() and removed after each test.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EXIT_AUTO_YES_UNCONFIRMED,
  EXIT_MODEL_MISMATCH,
  EXIT_MODEL_UNKNOWN,
  EXIT_ROLE_CHANGED,
  EXIT_STOP_UNCONFIRMED,
  INIT_MESSAGE,
  MAX_OPENCODE_V2_MODEL_NAME_LENGTH,
  MODEL_READS,
  OPENCODE_V2_MODEL_PATTERN,
  classifyOpencodeV2Model,
  isOpencodeV2Instance,
  isOpencodeV2Target,
  main,
  parseArgs,
  parseOpencodeV2Model,
  startErrorOf,
} from '../../../../scripts/orchestrate/launch-worker.mjs';
import {
  MAX_OPENCODE_V2_MODEL_NAME_LENGTH as SRC_MAX_MODEL_NAME_LENGTH,
  OPENCODE_V2_MODEL_PATTERN as SRC_MODEL_PATTERN,
  validateOpencodeV2ModelName,
} from '@/lib/cli-tools/opencode-v2-model';

const NOW = 1_700_000_000_000;
const MODEL = 'deepseek-v4.1-flash';
const PIN = { sessionGeneration: 'g1', injectionFingerprint: null };

let tmp: string;
let worktree: string;
let runDir: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-launch-worker-v2-4878-'));
  worktree = path.join(tmp, 'wt');
  runDir = path.join(tmp, 'runs', '2026-12-25');
  fs.mkdirSync(worktree, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Target = { instanceId: string; cliToolId?: string };
type Answer = Record<string, unknown>;
type RunResult = { status: number; stdout: string; stderr: string };

const MAX_FAKE_CALLS = 500;
const errorEvents = (extra: Answer = {}) => ({
  lastEventDetail: 'error',
  closedDetail: null,
  lastEventAt: NOW,
  ...extra,
});

function defaultTool(selector: string): string | undefined {
  if (selector === 'claude') return 'claude';
  if (selector === 'command-code' || /^command-code-[0-9]+$/.test(selector)) return 'command-code';
  if (selector === 'opencode' || /^opencode-[0-9]+$/.test(selector)) return 'opencode';
  if (selector === 'opencode-v2' || /^opencode-v2-[0-9]+$/.test(selector)) return 'opencode-v2';
  return undefined;
}

interface FakeOptions {
  running?: boolean;
  armed?: boolean;
  model?: string | null;
  captures?: Answer[];
  aliases?: Record<string, Target>;
  omitTools?: boolean;
  killExit?: number;
  killStops?: boolean;
  disableExit?: number;
  disableSticks?: boolean;
  initExit?: number | number[];
  contractExit?: number;
}

/**
 * A fake commandmatedev: `reply --json` resolves the target (an alias or the
 * id itself, with the tool unless `omitTools`), `instances` reports `running`
 * and the grant, `send` records the starting message (and its grant) and the
 * contract, `capture --json` answers from `captures` (the last repeats).
 */
function fakeCli(options: FakeOptions = {}) {
  const {
    running = true,
    armed = true,
    model = MODEL,
    captures = [],
    aliases = {},
    omitTools = false,
    killExit = 0,
    killStops = true,
    disableExit = 0,
    disableSticks = false,
    initExit = 0,
    contractExit = 0,
  } = options;
  const calls: string[][] = [];
  const sleeps: number[] = [];
  const armedAtInit: boolean[] = [];
  let alive = running;
  let grant = armed;
  let currentInstance = 'opencode-v2';
  let captureIndex = 0;
  let initCount = 0;
  let contractCount = 0;

  const answerAt = (): Answer => {
    const extra = captures.length === 0 ? {} : captures[Math.min(captureIndex++, captures.length - 1)];
    return { model, sessionStatus: 'ready', ...extra };
  };
  const initStatus = () =>
    typeof initExit === 'number' ? initExit : (initExit[Math.min(initCount, initExit.length - 1)] ?? 0);

  const run = (command: string, args: string[]): RunResult => {
    if (calls.length >= MAX_FAKE_CALLS) throw new Error(`fake CLI runaway after ${MAX_FAKE_CALLS} calls`);
    calls.push([command, ...args]);
    const ok = (stdout = ''): RunResult => ({ status: 0, stdout, stderr: '' });
    if (command === 'git') return ok();
    if (args[0] === 'reply') {
      const selector = args[args.indexOf('--instance') + 1];
      const target =
        aliases[selector] ?? { instanceId: selector, cliToolId: omitTools ? undefined : defaultTool(selector) };
      currentInstance = target.instanceId;
      const payload: Record<string, unknown> = { worktreeId: args[1], instanceId: target.instanceId, reply: null };
      if (target.cliToolId) payload.cliToolId = target.cliToolId;
      return ok(JSON.stringify(payload));
    }
    if (args[0] === 'instances' && args[2] === 'kill') {
      if (killExit !== 0) return { status: killExit, stdout: '', stderr: 'Error: Failed to kill session' };
      if (killStops) alive = false;
      return ok();
    }
    if (args[0] === 'instances') {
      return ok(JSON.stringify([{ instanceId: currentInstance, running: alive, autoYes: grant }]));
    }
    if (args[0] === 'auto-yes') {
      if (disableExit !== 0) return { status: disableExit, stdout: '', stderr: 'Error: server down' };
      if (!disableSticks) grant = false;
      return ok();
    }
    if (args[0] === 'send') {
      alive = true;
      if (!args.includes('--contract')) {
        armedAtInit.push(grant);
        const status = initStatus();
        initCount += 1;
        if (status !== 0) return { status, stdout: '', stderr: 'initialization timeout' };
        return ok('Message sent.');
      }
      contractCount += 1;
      if (contractExit !== 0) return { status: contractExit, stdout: '', stderr: 'contract refused' };
      if (args.includes('--auto-yes')) grant = true;
      return ok(`task-${contractCount}\n`);
    }
    if (args[0] === 'capture') return ok(JSON.stringify(answerAt()));
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  const sleep = (ms: number) => {
    sleeps.push(ms);
    if (sleeps.length > 1000) throw new Error('fake CLI runaway sleeps');
  };
  return { run, sleep, calls, sleeps, armedAtInit };
}

function go(fake: ReturnType<typeof fakeCli>, argv: string[], now: () => number = () => NOW) {
  const log: string[] = [];
  const out: string[] = [];
  const code = main(argv, {
    run: fake.run,
    sleep: fake.sleep,
    now,
    out: (line: string) => out.push(line),
    log: (line: string) => log.push(line),
    error: (line: string) => log.push(line),
  });
  return { code, log, out };
}

const sendArgv = (instance: string, model?: string) => [
  'send',
  '--run-dir', runDir,
  '--issue', '4878',
  '--wt', 'wt-1',
  '--worktree', worktree,
  '--instance', instance,
  '--contract', '.commandmate/tasks/issue-4878.yaml',
  ...(model === undefined ? [] : ['--model', model]),
];

const sends = (fake: ReturnType<typeof fakeCli>) => fake.calls.filter((c) => c[0] === 'commandmatedev' && c[1] === 'send');
const initSends = (fake: ReturnType<typeof fakeCli>) => sends(fake).filter((c) => !c.includes('--contract'));
const contractSends = (fake: ReturnType<typeof fakeCli>) => sends(fake).filter((c) => c.includes('--contract'));
const captures = (fake: ReturnType<typeof fakeCli>) => fake.calls.filter((c) => c[1] === 'capture');
const autoYesCalls = (fake: ReturnType<typeof fakeCli>) => fake.calls.filter((c) => c[1] === 'auto-yes');
const verbs = (fake: ReturnType<typeof fakeCli>) =>
  fake.calls
    .filter((c) => c[1] !== 'reply')
    .map((c) => {
      if (c[0] === 'git') return 'git';
      if (c[1] === 'instances') return `instances ${c[3]}`;
      if (c[1] === 'send') return c.includes('--contract') ? 'send contract' : 'send init';
      return c[1];
    });
const STOP = ['instances --json', 'instances kill', 'instances --json'];
const V2_SEQUENCE = [
  ...STOP,
  'auto-yes',
  'instances --json',
  'send init',
  'capture',
  'capture',
  'capture',
  'send contract',
];

describe('I3: OpenCode V2 send order — stop → auto-yes off → init → model → ready ×2 → contract', () => {
  it('I3: fixes the whole call sequence for a V2 send with --model -', () => {
    const fake = fakeCli({ running: true, armed: true, model: MODEL });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(0);
    expect(r.out).toEqual(['task-1']);
    expect(fake.calls).toEqual([
      ['commandmatedev', 'reply', 'wt-1', '--instance', 'opencode-v2', '--since', '9999-12-31T23:59:59Z', '--json'],
      ['commandmatedev', 'instances', 'wt-1', '--json'],
      ['commandmatedev', 'instances', 'wt-1', 'kill', 'opencode-v2'],
      ['commandmatedev', 'instances', 'wt-1', '--json'],
      ['commandmatedev', 'auto-yes', 'wt-1', '--disable', '--instance', 'opencode-v2'],
      ['commandmatedev', 'instances', 'wt-1', '--json', '--require-roles'],
      ['commandmatedev', 'send', 'wt-1', INIT_MESSAGE, '--instance', 'opencode-v2', '--allow-extra-session'],
      ['commandmatedev', 'capture', 'wt-1', '--instance', 'opencode-v2', '--json'],
      ['commandmatedev', 'capture', 'wt-1', '--instance', 'opencode-v2', '--json'],
      ['commandmatedev', 'capture', 'wt-1', '--instance', 'opencode-v2', '--json'],
      [
        'commandmatedev', 'send', 'wt-1', '--contract', '.commandmate/tasks/issue-4878.yaml',
        '--instance', 'opencode-v2', '--auto-yes', '--duration', '3h',
      ],
    ]);
    expect(fake.armedAtInit).toEqual([false]);
    expect(fake.calls.some((c) => c[0] === 'git')).toBe(false);
    expect(fs.existsSync(path.join(worktree, '.claude'))).toBe(false);
  });

  it('I3: the starting message carries no contract and no Auto-Yes', () => {
    const fake = fakeCli({ running: false, armed: true, model: MODEL });
    expect(go(fake, sendArgv('opencode-v2', '-')).code).toBe(0);
    const init = initSends(fake)[0];
    expect(init).not.toContain('--contract');
    expect(init).not.toContain('--auto-yes');
    expect(fake.armedAtInit).toEqual([false]);
    // Auto-Yes is turned off before the starting message even with no killed session.
    expect(verbs(fake).indexOf('auto-yes')).toBeLessThan(verbs(fake).indexOf('send init'));
  });
});

describe('I4: every V2 failure branch ends with no contract sent', () => {
  it('I4: a different model after one restart exits 40 (EXIT_MODEL_MISMATCH), contract 0', () => {
    const fake = fakeCli({ captures: [{ model: 'deepseek-v4.1-flash-lite' }] });
    const r = go(fake, sendArgv('opencode-v2', 'opencode-go/deepseek-v4.1-flash'));
    expect(r.code).toBe(EXIT_MODEL_MISMATCH);
    expect(initSends(fake)).toHaveLength(2);
    expect(contractSends(fake)).toEqual([]);
    expect(verbs(fake).slice(-3)).toEqual(STOP);
  });

  it('I4: an unreadable model after one restart exits 41 (EXIT_MODEL_UNKNOWN), contract 0', () => {
    const fake = fakeCli({ model: null });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(EXIT_MODEL_UNKNOWN);
    expect(initSends(fake)).toHaveLength(2);
    expect(contractSends(fake)).toEqual([]);
    expect(captures(fake)).toHaveLength(MODEL_READS * 2);
    expect(verbs(fake).slice(-3)).toEqual(STOP);
  });

  it('I4: a stop that cannot be confirmed exits 42 (EXIT_STOP_UNCONFIRMED), nothing sent', () => {
    const fake = fakeCli({ running: true, killExit: 1 });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(EXIT_STOP_UNCONFIRMED);
    expect(sends(fake)).toEqual([]);
  });

  it.each([
    ['disable fails', { disableExit: 1 }],
    ['disable does not stick', { disableSticks: true }],
  ] as Array<[string, Partial<FakeOptions>]>)(
    'I4: Auto-Yes that cannot be confirmed off exits 43 (%s), nothing sent',
    (_name, options) => {
      const fake = fakeCli({ armed: true, ...options });
      const r = go(fake, sendArgv('opencode-v2', '-'));
      expect(r.code).toBe(EXIT_AUTO_YES_UNCONFIRMED);
      expect(sends(fake)).toEqual([]);
      expect(autoYesCalls(fake).length).toBeGreaterThan(0);
    }
  );

  it('I4: a role changed between the starting message and the contract exits 44, contract 0', () => {
    const fake = fakeCli({
      captures: [
        { roleLaunch: PIN },
        { roleLaunch: { ...PIN, sessionGeneration: 'g2' } },
      ],
    });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(EXIT_ROLE_CHANGED);
    expect(initSends(fake)).toHaveLength(1);
    expect(contractSends(fake)).toEqual([]);
    expect(verbs(fake).slice(-3)).toEqual(STOP);
  });

  it('I4: never ready after the starting message exits 1, contract 0', () => {
    const fake = fakeCli({ captures: [{}, { sessionStatus: 'running' }] });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(1);
    expect(initSends(fake)).toHaveLength(1);
    expect(contractSends(fake)).toEqual([]);
    expect(r.log.join('\n')).toContain('not ready: opencode-v2 of wt-1');
    expect(verbs(fake).slice(-3)).toEqual(STOP);
  });
});

describe('I5: V2 model matching is exact after trimming, never includes', () => {
  it.each(['deepseek-v4.1-flash-lite', 'x-deepseek-v4.1-flash'])(
    'I5: %s is a mismatch for deepseek-v4.1-flash → exit 40, contract 0',
    (reported) => {
      const fake = fakeCli({ model: reported });
      const r = go(fake, sendArgv('opencode-v2', 'opencode-go/deepseek-v4.1-flash'));
      expect(r.code).toBe(EXIT_MODEL_MISMATCH);
      expect(contractSends(fake)).toEqual([]);
      expect(classifyOpencodeV2Model(reported, 'deepseek-v4.1-flash')).toBe('mismatch');
    }
  );

  it('I5: the exact modelID, or it with surrounding whitespace, matches', () => {
    expect(classifyOpencodeV2Model('deepseek-v4.1-flash', 'deepseek-v4.1-flash')).toBe('ok');
    expect(classifyOpencodeV2Model('  deepseek-v4.1-flash  ', 'deepseek-v4.1-flash')).toBe('ok');
    expect(classifyOpencodeV2Model('  ', 'deepseek-v4.1-flash')).toBe('unknown');
    const fake = fakeCli({ model: '  deepseek-v4.1-flash  ' });
    const r = go(fake, sendArgv('opencode-v2', 'opencode-go/deepseek-v4.1-flash'));
    expect(r.code).toBe(0);
    expect(contractSends(fake)).toHaveLength(1);
  });
});

describe('I6: V2 seat detection — alias and second instance; V1 stays direct', () => {
  it('I6: an alias resolved to opencode-v2 runs the same sequence and sends to the resolved id', () => {
    const fake = fakeCli({
      running: true,
      armed: true,
      aliases: { v2alias: { instanceId: 'opencode-v2-2', cliToolId: 'opencode-v2' } },
    });
    const r = go(fake, sendArgv('v2alias', '-'));
    expect(r.code).toBe(0);
    expect(verbs(fake)).toEqual(V2_SEQUENCE);
    const sent = contractSends(fake)[0];
    expect(sent).toContain('opencode-v2-2');
    expect(sent).not.toContain('v2alias');
    expect(initSends(fake)[0]).toContain('opencode-v2-2');
    expect(r.log.join('\n')).toContain('instance v2alias -> opencode-v2-2 (opencode-v2)');
  });

  it('I6: opencode-v2-2 (second instance) runs the same sequence', () => {
    const fake = fakeCli({ running: true, armed: true });
    const r = go(fake, sendArgv('opencode-v2-2', '-'));
    expect(r.code).toBe(0);
    expect(verbs(fake)).toEqual(V2_SEQUENCE);
    expect(contractSends(fake)[0]).toContain('opencode-v2-2');
  });

  it.each(['opencode-v2', 'opencode-v2-2'])(
    'I6: an older server with no cliToolId reads the id form %s as V2',
    (instance) => {
      const fake = fakeCli({ running: false, armed: true, omitTools: true });
      const r = go(fake, sendArgv(instance, '-'));
      expect(r.code).toBe(0);
      expect(initSends(fake)).toHaveLength(1);
      expect(captures(fake)).toHaveLength(3);
      expect(contractSends(fake)).toHaveLength(1);
    }
  );

  it('I6: isOpencodeV2Instance accepts only opencode-v2 and opencode-v2-<digits>', () => {
    expect(isOpencodeV2Instance('opencode-v2')).toBe(true);
    expect(isOpencodeV2Instance('opencode-v2-2')).toBe(true);
    expect(isOpencodeV2Instance('opencode-v2-10')).toBe(true);
    expect(isOpencodeV2Instance('opencode')).toBe(false);
    expect(isOpencodeV2Instance('opencode-2')).toBe(false);
    expect(isOpencodeV2Instance('opencode-v2-')).toBe(false);
    expect(isOpencodeV2Instance('opencode-v2-beta')).toBe(false);
    expect(isOpencodeV2Instance('opencode-v2x')).toBe(false);
  });

  it('I6: isOpencodeV2Target lets the resolved cliToolId decide over the id form', () => {
    expect(isOpencodeV2Target({ instanceId: 'anything', cliToolId: 'opencode-v2' })).toBe(true);
    expect(isOpencodeV2Target({ instanceId: 'opencode-v2', cliToolId: 'opencode' })).toBe(false);
    expect(isOpencodeV2Target({ instanceId: 'opencode-v2-2' })).toBe(true);
    expect(isOpencodeV2Target({ instanceId: 'opencode-v2-beta' })).toBe(false);
  });

  it('I6: opencode (1.x) with --model - is still sent directly (negative control)', () => {
    const fake = fakeCli();
    const r = go(fake, sendArgv('opencode', '-'));
    expect(r.code).toBe(0);
    expect(verbs(fake)).toEqual(['send contract']);
    expect(captures(fake)).toEqual([]);
    expect(autoYesCalls(fake)).toEqual([]);
    expect(contractSends(fake)[0]).toContain('opencode');
  });

  it('I6: cliToolId opencode wins over an opencode-v2-2-like id (negative control)', () => {
    const fake = fakeCli({ aliases: { v1: { instanceId: 'opencode-v2-2', cliToolId: 'opencode' } } });
    const r = go(fake, sendArgv('v1', '-'));
    expect(r.code).toBe(0);
    expect(verbs(fake)).toEqual(['send contract']);
    expect(initSends(fake)).toEqual([]);
    expect(captures(fake)).toEqual([]);
  });

  it('I6: a non-V2 id that begins with opencode-v2 is not V2 without a cliToolId', () => {
    const fake = fakeCli({ omitTools: true });
    const r = go(fake, sendArgv('opencode-v2-beta', '-'));
    expect(r.code).toBe(0);
    expect(verbs(fake)).toEqual(['send contract']);
    expect(initSends(fake)).toEqual([]);
  });
});

describe('I7: claude and command-code sequences are unchanged', () => {
  it('I7: claude still writes .claude/settings.local.json and launches after reading the model', () => {
    const fake = fakeCli({ model: 'claude-opus-5-5' });
    const r = go(fake, sendArgv('claude', 'opus'));
    expect(r.code).toBe(0);
    expect(contractSends(fake)).toHaveLength(1);
    expect(initSends(fake)).toHaveLength(1);
    expect(initSends(fake)[0]).not.toContain('--model');
    expect(fake.calls.some((c) => c[0] === 'git' && c.includes('check-ignore'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(worktree, '.claude', 'settings.local.json'), 'utf8'))).toEqual({
      model: 'opus[1m]',
    });
  });

  it('I7: claude with --model - still sends directly as before (negative control)', () => {
    const fake = fakeCli();
    const r = go(fake, sendArgv('claude', '-'));
    expect(r.code).toBe(0);
    expect(verbs(fake)).toEqual(['send contract']);
    expect(fake.calls.some((c) => c[0] === 'git')).toBe(false);
    expect(captures(fake)).toEqual([]);
  });

  it('I7: command-code still sends the contract directly with --model - (negative control)', () => {
    const fake = fakeCli({ running: false });
    const r = go(fake, sendArgv('command-code', '-'));
    expect(r.code).toBe(0);
    expect(verbs(fake)).toEqual(['instances --json', 'send contract']);
    expect(initSends(fake)).toEqual([]);
    expect(captures(fake)).toEqual([]);
    expect(fake.calls.some((c) => c[0] === 'git')).toBe(false);
  });
});

describe('I9: a starting-message error stops the V2 launch without a contract', () => {
  it('I9: an error in the model read stops with exit 1 and no contract (model is readable)', () => {
    const fake = fakeCli({ captures: [{ structuredEvents: errorEvents() }] });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(1);
    expect(initSends(fake)).toHaveLength(1);
    expect(contractSends(fake)).toEqual([]);
    expect(r.log.join('\n')).toContain('start FAILED');
    expect(r.log.join('\n')).toContain('lastEventDetail');
    expect(verbs(fake).slice(-3)).toEqual(STOP);
  });

  it('I9: an error in the ready read stops with exit 1 and no contract', () => {
    const fake = fakeCli({ captures: [{}, { structuredEvents: errorEvents() }] });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(1);
    expect(initSends(fake)).toHaveLength(1);
    expect(contractSends(fake)).toEqual([]);
    expect(r.log.join('\n')).toContain('start FAILED');
  });

  it('I9: closedDetail being error alone stops with exit 1 and no contract', () => {
    const fake = fakeCli({
      captures: [{ structuredEvents: { lastEventDetail: null, closedDetail: 'error', lastEventAt: NOW } }],
    });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(1);
    expect(initSends(fake)).toHaveLength(1);
    expect(contractSends(fake)).toEqual([]);
    expect(r.log.join('\n')).toContain('start FAILED');
    expect(r.log.join('\n')).toContain('closedDetail');
  });

  it.each([undefined, null, '1700000000000'])(
    'I9: a missing or non-numeric lastEventAt counts as an error (%j)',
    (lastEventAt) => {
      const events: Answer = {
        lastEventDetail: 'error',
        closedDetail: null,
        ...(lastEventAt === undefined ? {} : { lastEventAt }),
      };
      const fake = fakeCli({ captures: [{ structuredEvents: events }] });
      const r = go(fake, sendArgv('opencode-v2', '-'));
      expect(r.code).toBe(1);
      expect(initSends(fake)).toHaveLength(1);
      expect(contractSends(fake)).toEqual([]);
      expect(r.log.join('\n')).toContain('start FAILED');
    }
  );

  it('I9: an error with an unreadable model stops with exit 1 (not 41) and no restart', () => {
    const fake = fakeCli({ captures: [{ model: null, structuredEvents: errorEvents() }] });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(1);
    expect(initSends(fake)).toHaveLength(1);
    expect(contractSends(fake)).toEqual([]);
    expect(r.log.join('\n')).toContain('start FAILED');
  });

  it('I9: an older error (lastEventAt before the starting message) does not stop the launch (negative control)', () => {
    const old = errorEvents({ closedDetail: 'error', lastEventAt: NOW - 1 });
    const fake = fakeCli({ captures: [{ structuredEvents: old }, { structuredEvents: old }, { structuredEvents: old }] });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(0);
    expect(initSends(fake)).toHaveLength(1);
    expect(contractSends(fake)).toHaveLength(1);
    expect(r.log.join('\n')).not.toContain('start FAILED');
  });

  it('I9: a server with no structuredEvents proceeds as before (negative control)', () => {
    const fake = fakeCli({ captures: [{}] });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(0);
    expect(contractSends(fake)).toHaveLength(1);
  });

  it('I9: startErrorOf reads both fields and the timestamp boundary', () => {
    expect(startErrorOf({ structuredEvents: errorEvents() }, NOW)).toBe('lastEventDetail');
    expect(startErrorOf({ structuredEvents: errorEvents({ closedDetail: 'error' }) }, NOW)).toBe(
      'lastEventDetail / closedDetail'
    );
    expect(startErrorOf({ structuredEvents: errorEvents({ lastEventAt: NOW - 1 }) }, NOW)).toBeNull();
    expect(startErrorOf({ structuredEvents: { lastEventDetail: 'stop', closedDetail: null, lastEventAt: NOW } }, NOW)).toBeNull();
    expect(startErrorOf({}, NOW)).toBeNull();
    expect(startErrorOf({ structuredEvents: { lastEventDetail: 'error' } }, NOW)).toBe('lastEventDetail');
  });
});

describe('the measured cold start: 99 with model null restarts, 99 with a readable model hits the composer', () => {
  it('first start 99 with model null → stopped → second start 0 → one contract', () => {
    const fake = fakeCli({
      running: false,
      armed: false,
      initExit: [99, 0],
      captures: [{ model: null }, { model: null }, { model: null }, {}, {}, {}],
    });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(0);
    expect(initSends(fake)).toHaveLength(2);
    expect(contractSends(fake)).toHaveLength(1);
    expect(fake.calls.filter((c) => c[1] === 'instances' && c[3] === 'kill')).toHaveLength(1);
    expect(r.out).toEqual(['task-1']);
  });

  it('99 with a readable model but composerState unsupported_tool: exit 1, contract 0, session left running', () => {
    const fake = fakeCli({
      running: false,
      armed: false,
      initExit: 99,
      captures: [{ composerState: 'unsupported_tool' }],
    });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(1);
    expect(initSends(fake)).toHaveLength(1);
    expect(contractSends(fake)).toEqual([]);
    expect(r.log.join('\n')).toContain('composer NOT CLEAN');
    // Not killed: the composer is what a person has to look at.
    expect(fake.calls.some((c) => c[1] === 'instances' && c[3] === 'kill')).toBe(false);
  });
});

describe('I10: the --model matrix for every seat', () => {
  it.each([
    ['-', '-'],
    ['omitted', undefined],
  ] as Array<[string, string | undefined]>)(
    'I10: V2 --model %s starts on the default, logs the read model, no --model reaches any send',
    (_label, model) => {
      const fake = fakeCli({ model: MODEL });
      const r = go(fake, sendArgv('opencode-v2', model));
      expect(r.code).toBe(0);
      expect(contractSends(fake)).toHaveLength(1);
      expect(sends(fake).some((c) => c.includes('--model'))).toBe(false);
      const modelLine = r.log.find((line) => line.startsWith('model ok'));
      expect(modelLine).toContain(`got=${MODEL}`);
      expect(modelLine).toContain('want=-');
      expect(modelLine).toContain('課金先（providerID）と variant は確かめていない');
    }
  );

  it('I10: V2 <providerID>/<modelID> passes no --model to any send but matches the modelID', () => {
    const fake = fakeCli({ model: MODEL });
    const r = go(fake, sendArgv('opencode-v2', 'opencode-go/deepseek-v4.1-flash'));
    expect(r.code).toBe(0);
    expect(initSends(fake)).toHaveLength(1);
    expect(contractSends(fake)).toHaveLength(1);
    expect(sends(fake).some((c) => c.includes('--model'))).toBe(false);
    const modelLine = r.log.find((line) => line.startsWith('model ok'));
    expect(modelLine).toContain('want=deepseek-v4.1-flash');
    expect(modelLine).toContain('got=deepseek-v4.1-flash');
    expect(modelLine).toContain('課金先（providerID）と variant は確かめていない');
    expect(modelLine).not.toContain('#max');
  });

  it('I10: V2 <providerID>/<modelID>#<variant> passes --model to the starting send only, ever', () => {
    const fake = fakeCli({ model: MODEL });
    const r = go(fake, sendArgv('opencode-v2', 'opencode-go/deepseek-v4.1-flash#max'));
    expect(r.code).toBe(0);
    const init = initSends(fake)[0];
    expect(init).toContain('--model');
    expect(init[init.indexOf('--model') + 1]).toBe('opencode-go/deepseek-v4.1-flash#max');
    const sent = contractSends(fake)[0];
    expect(sent).not.toContain('--model');
    const modelLine = r.log.find((line) => line.startsWith('model ok'));
    expect(modelLine).toContain('want=deepseek-v4.1-flash');
    expect(modelLine).not.toContain('#max');
    expect(modelLine).not.toContain('opencode-go');
  });

  it('I10: modelID is read after the first / and before # (openrouter/anthropic/x#high → anthropic/x)', () => {
    expect(parseOpencodeV2Model('openrouter/anthropic/x#high')).toEqual({
      providerID: 'openrouter',
      modelID: 'anthropic/x',
      variant: 'high',
    });
    expect(parseOpencodeV2Model('opencode-go/deepseek-v4.1-flash')).toEqual({
      providerID: 'opencode-go',
      modelID: 'deepseek-v4.1-flash',
      variant: null,
    });
    const fake = fakeCli({ model: 'anthropic/x' });
    const r = go(fake, sendArgv('opencode-v2', 'openrouter/anthropic/x#high'));
    expect(r.code).toBe(0);
    expect(initSends(fake)[0]).toContain('openrouter/anthropic/x#high');
    expect(contractSends(fake)).toHaveLength(1);
    expect(r.log.find((line) => line.startsWith('model ok'))).toContain('want=anthropic/x');
  });

  it.each(['opus', 'sonnet'])('I10: V2 refuses --model %s with exit 2 and sends nothing', (model) => {
    const fake = fakeCli();
    const r = go(fake, sendArgv('opencode-v2', model));
    expect(r.code).toBe(2);
    expect(sends(fake)).toEqual([]);
    expect(fake.calls.filter((c) => c[1] !== 'reply')).toEqual([]);
    expect(fs.existsSync(path.join(worktree, '.claude'))).toBe(false);
  });

  it.each([
    'opencode-go/deepseek-v4.1-flash#',
    'opencode-go/#max',
    'deepseek-v4.1-flash',
    '/x#high',
    'opencode-go/deepseek-v4.1-flash #max',
    'opencode-go/deepseek-v4.1-flash#ma x',
    'opencode-go/deepseek-v4.1-flash#max ',
    'opencode-go/deepseek-v4.1-flash#max#high',
    'opencode-go/deepseek\u0007-v4.1-flash#max',
    '-go/deepseek-v4.1-flash#max',
    'opencode-go/deepseek-v4.1-flash#-max',
    'o'.repeat(129),
  ])('I10: V2 refuses malformed --model %j with exit 2 and sends nothing', (model) => {
    const fake = fakeCli();
    const r = go(fake, sendArgv('opencode-v2', model));
    expect(r.code).toBe(2);
    expect(sends(fake)).toEqual([]);
    expect(fs.existsSync(path.join(worktree, '.claude'))).toBe(false);
  });

  it.each([
    ['claude', 'opencode-go/deepseek-v4.1-flash'],
    ['claude', 'opencode-go/deepseek-v4.1-flash#max'],
    ['command-code', 'opencode-go/deepseek-v4.1-flash'],
    ['command-code', 'opencode-go/deepseek-v4.1-flash#max'],
  ] as Array<[string, string]>)(
    'I10: %s refuses a V2-shaped --model %s with exit 2 and sends nothing',
    (seat, model) => {
      const fake = fakeCli({ model: 'claude-opus-5-5' });
      const r = go(fake, sendArgv(seat, model));
      expect(r.code).toBe(2);
      expect(sends(fake)).toEqual([]);
      expect(fake.calls.filter((c) => c[1] !== 'reply')).toEqual([]);
      expect(fs.existsSync(path.join(worktree, '.claude'))).toBe(false);
    }
  );

  it.each(['opus', 'sonnet'])('I10: command-code refuses --model %s with exit 2 and sends nothing', (model) => {
    const fake = fakeCli();
    const r = go(fake, sendArgv('command-code', model));
    expect(r.code).toBe(2);
    expect(sends(fake)).toEqual([]);
    expect(fake.calls.filter((c) => c[1] !== 'reply')).toEqual([]);
  });

  it.each([
    ['opus', 'claude-opus-5-5', 'opus[1m]'],
    ['sonnet', 'claude-sonnet-5-5', 'sonnet'],
  ] as Array<[string, string, string]>)(
    'I10: claude still takes --model %s as before (reports %s, writes %s)',
    (model, reported, written) => {
      const fake = fakeCli({ model: reported });
      const r = go(fake, sendArgv('claude', model));
      expect(r.code).toBe(0);
      expect(initSends(fake)).toHaveLength(1);
      expect(contractSends(fake)).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(path.join(worktree, '.claude', 'settings.local.json'), 'utf8'))).toEqual({
        model: written,
      });
    }
  );
});

describe('the OpenCode V2 model pattern is a copy of src (variant optional)', () => {
  it('parity: the character classes match src, differing only by the optional variant', () => {
    const rows: Array<[string, boolean, boolean]> = [
      ['opencode-go/deepseek-v4.1-flash#max', true, true],
      ['openrouter/anthropic/x#high', true, true],
      ['ab/c.d-e:f@g+h/i.j#v.1', true, true],
      ['opencode-go/deepseek-v4.1-flash', false, true],
      ['openrouter/anthropic/x', false, true],
      ['opencode-go/deepseek-v4.1-flash#', false, false],
      ['opencode-go/#max', false, false],
      ['deepseek-v4.1-flash', false, false],
      ['/x#high', false, false],
      ['opencode-go/deepseek v4.1-flash#max', false, false],
      ['opencode-go/deepseek-v4.1-flash#ma x', false, false],
      ['opencode-go/deepseek-v4.1-flash#max#high', false, false],
      ['opencode-go/deepseek\u0007#max', false, false],
      ['-go/deepseek-v4.1-flash#max', false, false],
      ['opencode-go/deepseek-v4.1-flash#-max', false, false],
    ];
    for (const [value, srcValid, toolValid] of rows) {
      expect(SRC_MODEL_PATTERN.test(value), `src ${value}`).toBe(srcValid);
      expect(OPENCODE_V2_MODEL_PATTERN.test(value), `tool ${value}`).toBe(toolValid);
      expect(parseOpencodeV2Model(value) !== null, `parse ${value}`).toBe(toolValid);
    }
  });

  it('parity: the 128-character bound matches the src validator', () => {
    expect(MAX_OPENCODE_V2_MODEL_NAME_LENGTH).toBe(SRC_MAX_MODEL_NAME_LENGTH);
    const prefix = 'opencode-go/';
    const suffix = '#max';
    const atMax = `${prefix}${'m'.repeat(128 - prefix.length - suffix.length)}${suffix}`;
    expect(atMax).toHaveLength(128);
    expect(validateOpencodeV2ModelName(atMax).valid).toBe(true);
    expect(parseOpencodeV2Model(atMax)).not.toBeNull();
    const over = `${atMax}m`;
    expect(over).toHaveLength(129);
    expect(validateOpencodeV2ModelName(over).valid).toBe(false);
    expect(parseOpencodeV2Model(over)).toBeNull();
    const noVariantOver = `${prefix}${'m'.repeat(129 - prefix.length)}`;
    expect(noVariantOver).toHaveLength(129);
    expect(validateOpencodeV2ModelName(noVariantOver).valid).toBe(false);
    expect(parseOpencodeV2Model(noVariantOver)).toBeNull();
  });

  it('check-model and set-model do not take V2 model values', () => {
    expect(parseArgs(['check-model', '--wt', 'wt-1', '--model', 'opencode-go/deepseek-v4.1-flash']).error).toMatch(
      /--model must be/
    );
    expect(parseArgs(['set-model', '--worktree', worktree, '--model', 'opencode-go/deepseek-v4.1-flash']).error).toMatch(
      /--model must be/
    );
    expect(parseArgs(sendArgv('opencode-v2')).options).toMatchObject({ model: '-' });
  });
});

describe('P2-1: running with an empty model waits for OpenCode V2', () => {
  const runningNull = { model: null, sessionStatus: 'running' };
  const readyNull = { model: null, sessionStatus: 'ready' };

  it('P2-1a: more than MODEL_READS running-null answers do not use up the reads; a readable model then sends one contract from one start', () => {
    const fake = fakeCli({
      running: false,
      captures: [runningNull, runningNull, runningNull, runningNull, runningNull, {}],
    });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(0);
    expect(initSends(fake)).toHaveLength(1);
    expect(contractSends(fake)).toHaveLength(1);
    // 5 running waits at READY_POLL_SEC (10s), then 1 model read and 2 ready reads.
    expect(captures(fake)).toHaveLength(8);
    expect(fake.sleeps).toEqual([10000, 10000, 10000, 10000, 10000, 10000]);
  });

  it('P2-1b: running-null forever uses 300s per start, stops, restarts once, exits 41, contract 0', () => {
    const fake = fakeCli({ running: false, captures: [runningNull] });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(EXIT_MODEL_UNKNOWN);
    expect(initSends(fake)).toHaveLength(2);
    expect(contractSends(fake)).toEqual([]);
    expect(fake.sleeps.every((ms) => ms === 10000)).toBe(true);
    expect(fake.sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(600000);
  });

  it('P2-1c: ready-null reads still end after MODEL_READS among running waits', () => {
    const pattern = [runningNull, readyNull, runningNull, readyNull, runningNull, readyNull];
    const fake = fakeCli({ running: false, captures: [...pattern, ...pattern] });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(EXIT_MODEL_UNKNOWN);
    expect(initSends(fake)).toHaveLength(2);
    expect(contractSends(fake)).toEqual([]);
    // Per start: running 10s, ready-null 20s, running 10s, ready-null 20s, running 10s; the 3rd ready-null ends it.
    expect(fake.sleeps).toEqual([
      10000, 20000, 10000, 20000, 10000,
      10000, 20000, 10000, 20000, 10000,
    ]);
  });

  it('P2-1c: a ready-null read does not reset the 300s running wait', () => {
    const fake = fakeCli({
      running: false,
      captures: [
        ...Array.from({ length: 20 }, () => runningNull),
        readyNull,
        ...Array.from({ length: 25 }, () => runningNull),
      ],
    });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(EXIT_MODEL_UNKNOWN);
    expect(initSends(fake)).toHaveLength(2);
    expect(contractSends(fake)).toEqual([]);
    expect(fake.sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(620000);
    expect(fake.sleeps.filter((ms) => ms === 10000)).toHaveLength(60);
    expect(fake.sleeps.filter((ms) => ms === 20000)).toHaveLength(1);
  });

  it('P2-1d: a non-running null model on V2 is still MODEL_READS reads 20s apart', () => {
    const fake = fakeCli({ running: false, captures: [readyNull] });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(EXIT_MODEL_UNKNOWN);
    expect(initSends(fake)).toHaveLength(2);
    expect(contractSends(fake)).toEqual([]);
    expect(captures(fake)).toHaveLength(6);
    expect(fake.sleeps).toEqual([20000, 20000, 20000, 20000]);
  });

  it('P2-1e: claude send keeps running-null as 3 reads 20s apart per attempt', () => {
    const fake = fakeCli({ running: false, captures: [runningNull] });
    const r = go(fake, sendArgv('claude', 'opus'));
    expect(r.code).toBe(EXIT_MODEL_UNKNOWN);
    expect(initSends(fake)).toHaveLength(2);
    expect(contractSends(fake)).toEqual([]);
    expect(captures(fake)).toHaveLength(6);
    expect(fake.sleeps).toEqual([20000, 20000, 20000, 20000]);
  });

  it('P2-1e: check-model keeps running-null as 3 reads 20s apart', () => {
    const fake = fakeCli({ captures: [runningNull] });
    const r = go(fake, ['check-model', '--wt', 'wt-1', '--model', 'opus']);
    expect(r.code).toBe(EXIT_MODEL_UNKNOWN);
    expect(captures(fake)).toHaveLength(3);
    expect(fake.sleeps).toEqual([20000, 20000]);
    expect(r.out).toEqual(['']);
  });

  it('P2-1f: an error seen during the running wait stops at once with exit 1 and no contract', () => {
    const fake = fakeCli({
      running: false,
      captures: [runningNull, { ...runningNull, structuredEvents: errorEvents() }],
    });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(1);
    expect(initSends(fake)).toHaveLength(1);
    expect(contractSends(fake)).toEqual([]);
    expect(captures(fake)).toHaveLength(2);
    expect(fake.sleeps).toEqual([10000]);
    expect(r.log.join('\n')).toContain('start FAILED');
  });
});

describe('P3-1/P3-2/P3-3/P3-4/P3-5: review fixes r1', () => {
  it('P3-1: an error whose lastEventAt is during the starting-message send stops with exit 1 and no contract', () => {
    let clock = NOW;
    const fake = fakeCli({
      running: false,
      captures: [{ structuredEvents: { lastEventDetail: 'error', closedDetail: null, lastEventAt: NOW + 2000 } }],
    });
    const inner = fake.run;
    fake.run = (command: string, args: string[]): RunResult => {
      if (command === 'commandmatedev' && args[0] === 'send' && !args.includes('--contract')) clock += 5000;
      return inner(command, args);
    };
    const r = go(fake, sendArgv('opencode-v2', '-'), () => clock);
    expect(r.code).toBe(1);
    expect(initSends(fake)).toHaveLength(1);
    expect(contractSends(fake)).toEqual([]);
    expect(r.log.join('\n')).toContain('start FAILED');
  });

  it('P3-1: the second start takes the clock again, so an error between the two starts is old', () => {
    let clock = NOW;
    const fake = fakeCli({
      running: false,
      captures: [
        { model: null, sessionStatus: 'ready' },
        { model: null, sessionStatus: 'ready' },
        { model: null, sessionStatus: 'ready' },
        { structuredEvents: { lastEventDetail: 'error', closedDetail: null, lastEventAt: NOW + 3000 } },
      ],
    });
    const inner = fake.run;
    fake.run = (command: string, args: string[]): RunResult => {
      if (command === 'commandmatedev' && args[0] === 'send' && !args.includes('--contract')) clock += 5000;
      return inner(command, args);
    };
    const r = go(fake, sendArgv('opencode-v2', '-'), () => clock);
    expect(r.code).toBe(0);
    expect(initSends(fake)).toHaveLength(2);
    expect(contractSends(fake)).toHaveLength(1);
    expect(r.log.join('\n')).not.toContain('start FAILED');
  });

  it('P3-2: a kill that fails after the model-read error exits 42, contract 0', () => {
    const fake = fakeCli({
      running: false,
      killExit: 1,
      captures: [{ structuredEvents: errorEvents() }],
    });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(EXIT_STOP_UNCONFIRMED);
    expect(initSends(fake)).toHaveLength(1);
    expect(contractSends(fake)).toEqual([]);
    expect(r.log.join('\n')).toContain('start FAILED');
  });

  it('P3-2: a kill that fails after the ready-read error exits 42, contract 0', () => {
    const fake = fakeCli({
      running: false,
      killExit: 1,
      captures: [{}, { structuredEvents: errorEvents() }],
    });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(EXIT_STOP_UNCONFIRMED);
    expect(initSends(fake)).toHaveLength(1);
    expect(contractSends(fake)).toEqual([]);
    expect(r.log.join('\n')).toContain('start FAILED');
  });

  it('P3-3: the measured answer shape sends the contract with the role pin exactly', () => {
    const measured = {
      structuredEvents: {
        lastEventType: 'stop',
        lastEventAt: NOW + 100,
        lastEventDetail: null,
        closedDetail: null,
        closedBy: 'stop',
      },
      composerState: 'unsupported_tool',
      roleLaunch: { sessionGeneration: 'g1', injectionFingerprint: null },
    };
    const fake = fakeCli({ running: false, captures: [measured] });
    const r = go(fake, sendArgv('opencode-v2', '-'));
    expect(r.code).toBe(0);
    expect(initSends(fake)).toHaveLength(1);
    expect(contractSends(fake)).toHaveLength(1);
    expect(contractSends(fake)[0]).toEqual([
      'commandmatedev', 'send', 'wt-1',
      '--contract', '.commandmate/tasks/issue-4878.yaml',
      '--instance', 'opencode-v2',
      '--auto-yes', '--duration', '3h',
      '--expect-role-generation', 'g1', '--expect-no-role',
    ]);
  });

  it('P3-4: a variant model is passed on both starting sends and never on the contract send', () => {
    const model = 'opencode-go/deepseek-v4.1-flash#max';
    const fake = fakeCli({
      running: false,
      captures: [
        { model: null, sessionStatus: 'ready' },
        { model: null, sessionStatus: 'ready' },
        { model: null, sessionStatus: 'ready' },
        {},
      ],
    });
    const r = go(fake, sendArgv('opencode-v2', model));
    expect(r.code).toBe(0);
    expect(initSends(fake)).toHaveLength(2);
    for (const init of initSends(fake)) {
      expect(init).toContain('--model');
      expect(init[init.indexOf('--model') + 1]).toBe(model);
    }
    const sent = contractSends(fake);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain('--model');
  });

  it.each([
    'opencode-go/deepseek-v4.1-flash',
    'opencode-go/deepseek-v4.1-flash#max',
  ])('P3-5: command-code rejects the V2-shaped --model %s with the Command Code wording, send 0', (model) => {
    const fake = fakeCli();
    const r = go(fake, sendArgv('command-code', model));
    expect(r.code).toBe(2);
    expect(sends(fake)).toEqual([]);
    const text = r.log.join('\n');
    expect(text).toContain('Command Code takes --model -');
    expect(text).not.toContain('Claude model');
  });
});
