/**
 * The `commandmate ask … --headless` CLI as a process of its own (Issue #4698, rca-4698-ab
 * §1-4: the second CLI is another process; real signals, a real `exit`, a real SIGKILL).
 *
 * Bundled with esbuild by `agy-headless-cli.ts` and run with plain node. It reads its
 * configuration (JSON) from `CM_TEST_HEADLESS_RUNNER`, replaces `global.fetch` with the
 * fake server of `agy-headless-fake-server.ts` (appending each request to a file) — and hands
 * the headless read's one request (node:http since #4698 t7, `headless-http.ts`) to it — applies
 * the test seams of `headless-lock.ts` when this build has them (an older build has none:
 * the faults are then simply not there), and runs `createAskCommand().parseAsync`. It
 * never calls `process.exit` itself except on the `exitFile` (the `process-exit` row:
 * the CLI really exiting while agy runs).
 */

import fs from 'node:fs';
import path from 'node:path';
import { createAskCommand } from '../../src/cli/commands/ask';
import * as lockModule from '../../src/lib/antigravity/headless-lock';
import { headlessHttpSeams } from '../../src/lib/antigravity/headless-http';
import { answerFakeRequest, fakeResponse, type FakeServerConfig } from './agy-headless-fake-server';

/** What the runner is told. */
export interface HeadlessRunnerConfig {
  /** `ask`'s arguments. */
  args: string[];
  server: FakeServerConfig;
  /** Each request, one JSON line. */
  requestsFile?: string;
  /** Wait until this file exists before parsing (a second CLI started ahead of its moment). */
  goFile?: string;
  /** When this file appears, `process.exit(7)`. */
  exitFile?: string;
  seams?: {
    graceMs?: number;
    settleMs?: number;
    /** The core's `hooks.fault` at the hand-off's tmp (the hand-off fails). */
    handOffFails?: boolean;
    /** The stop's group observation answers this errno (`drain-group`). */
    groupProbe?: string;
    /** The state's start / end write throws this errno. */
    startWrite?: string;
    endWrite?: string;
    /** The records' clock, shifted. */
    clockOffsetMs?: number;
    /** The core's `hooks.kill` answers "alive" for every pid / group. */
    killAnswersAlive?: boolean;
    /** `releaseAsHead` answers this result. */
    releaseAsHead?: string;
    /** At this step (`spawned`, `handed-off`, `start-recorded`, `signalled`): write `pauseFile`, then stop forever. */
    pauseAt?: string;
    pauseFile?: string;
  };
}

const config = JSON.parse(process.env.CM_TEST_HEADLESS_RUNNER ?? '{}') as HeadlessRunnerConfig;

global.fetch = ((input: unknown, init?: RequestInit) => {
  const url = new URL(String(input), 'http://127.0.0.1');
  const method = (init?.method ?? 'GET').toUpperCase();
  if (config.requestsFile) fs.appendFileSync(config.requestsFile, `${JSON.stringify({ method, path: url.pathname, search: url.search })}\n`);
  return Promise.resolve(fakeResponse(answerFakeRequest(config.server, method, url)));
}) as typeof fetch;
headlessHttpSeams.transport = (url, init) => global.fetch(url, init);

const errnoError = (code: string): Error => Object.assign(new Error(`${code}: injected by the test`), { code });

function applySeams(): void {
  const seams = (lockModule as unknown as { agyHeadlessSeams?: Record<string, unknown> & { timing: Record<string, number> } }).agyHeadlessSeams;
  const wanted = config.seams;
  if (!seams || !wanted) return;
  if (wanted.graceMs !== undefined) seams.timing.graceMs = wanted.graceMs;
  if (wanted.settleMs !== undefined) seams.timing.settleMs = wanted.settleMs;
  const hooks: Record<string, unknown> = {};
  if (wanted.handOffFails || wanted.groupProbe) {
    hooks.fault = (point: string) => {
      if (wanted.handOffFails && point === 'handoff-tmp') return 'EIO';
      if (wanted.groupProbe && point === 'drain-group') return wanted.groupProbe;
      return null;
    };
  }
  if (wanted.killAnswersAlive) hooks.kill = () => {};
  if (Object.keys(hooks).length > 0) seams.coreHooks = hooks;
  if (wanted.startWrite || wanted.endWrite) {
    seams.writeStateFile = (file: string, text: string, kind: 'start' | 'end') => {
      if (kind === 'start' && wanted.startWrite) throw errnoError(wanted.startWrite);
      if (kind === 'end' && wanted.endWrite) throw errnoError(wanted.endWrite);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp-${process.pid}`, text);
      fs.renameSync(`${file}.tmp-${process.pid}`, file);
    };
  }
  if (wanted.clockOffsetMs) seams.now = () => Date.now() + (wanted.clockOffsetMs as number);
  if (wanted.releaseAsHead) seams.releaseAsHead = () => ({ result: wanted.releaseAsHead as string });
  if (wanted.pauseAt) {
    seams.onStep = (step: string) => {
      if (step !== wanted.pauseAt) return;
      if (wanted.pauseFile) fs.writeFileSync(wanted.pauseFile, String(process.pid));
      for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    };
  }
}

async function main(): Promise<void> {
  applySeams();
  if (config.exitFile) {
    const exitFile = config.exitFile;
    setInterval(() => {
      if (fs.existsSync(exitFile)) process.exit(7);
    }, 20).unref();
  }
  if (config.goFile) {
    const goFile = config.goFile;
    while (!fs.existsSync(goFile)) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await createAskCommand().parseAsync(['node', 'ask', ...config.args]);
}

void main();
