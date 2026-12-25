/**
 * Issue #4982: the gate `scripts/run-related-unit-tests.mjs --base <ref>` must end
 * with exit 0 only when `main` itself decided 0. Ending before every group was
 * judged (a promise of vitest's API that never settles, a `process.exit(0)` in
 * what it loads), or an exit(0) after a 1 or 2 was decided, must not pass for a
 * green gate.
 *
 * The names say which rows are red before the change (`先に赤`) and which are
 * controls, green on both sides (`対照`).
 *
 * Every repository here is a real git one under os.tmpdir(), removed after each
 * test. The tool runs as a process of its own on a copy of the product file; only
 * `vitest/node` and `.bin/vitest` are fakes (偽の部品). The fake creates no file
 * outside the temp dirs, and whatever group TMPDIR it records is the only path
 * removed afterwards.
 *
 * @vitest-environment node
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS, REAL_SHELL_TEST_TIMEOUT_MS } from '@tests/helpers/real-shell-budget';
import { defineTableTest } from '@tests/helpers/table-test';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';
import {
  ENDINGS,
  NEUTRAL_ENDING,
  RELATED_FILES,
  endingOracle,
  type Ending,
  type Observed,
} from './run-related-gate-endings-4982.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/run-related-unit-tests.mjs');
const LOG_PREFIX = 'run-related-unit-tests:';
/** Written to stderr by the fake right before its late exit(0) or mark: the row is void without it. */
const MARK = 'GATE-4982-MARK';

// Most of these start real processes; the limit is said here, not left to the setup file.
vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

/** The fixture at `base`; the product file is added from the checkout in beforeAll. */
const FILES: Record<string, string> = {
  '.gitignore': 'node_modules/\n',
  'package.json': '{ "name": "cm-gate-endings-4982-fixture", "private": true, "type": "commonjs" }\n',
  'src/lib/deep/old.ts': 'export const old = 1;\n',
};

let template = '';
let repo = '';
let ctl = '';
const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(makeTempDir(prefix));
  dirs.push(dir);
  return dir;
}

function put(root: string, rel: string, text: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

/** The machine's git settings and a caller's GIT_DIR stay out of the fixtures and the tool. */
function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
    env: gitEnv(),
  });
}

function commit(root: string): void {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'change');
}

/** The gate's own environment has no trace of the vitest that runs this test. */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('VITEST') || key === 'NODE_ENV' || key.startsWith('GIT_')) delete env[key];
  }
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  for (const [key, value] of Object.entries(extra)) env[key] = value;
  return env;
}

beforeAll(() => {
  template = fs.realpathSync(makeTempDir('cm-gate-endings-4982-template-'));
  for (const [rel, text] of Object.entries(FILES)) put(template, rel, text);
  put(template, 'scripts/run-related-unit-tests.mjs', fs.readFileSync(SCRIPT, 'utf8'));
  git(template, 'init', '-q', '-b', 'work');
  for (const [key, value] of [
    ['user.email', 'a@example.test'],
    ['user.name', 'A'],
    ['commit.gpgsign', 'false'],
  ]) {
    git(template, 'config', key, value);
  }
  commit(template);
  git(template, 'branch', 'base');
});

afterAll(() => {
  removeTempDir(template);
});

beforeEach(() => {
  repo = tempDir('cm-gate-endings-4982-');
  fs.cpSync(template, repo, { recursive: true });
  ctl = tempDir('cm-gate-endings-4982-ctl-');
});

afterEach(() => {
  cleanupRecordedTmpdirs(ctl);
  for (const dir of dirs.splice(0)) removeTempDir(dir);
});

interface CallRecord {
  pid: number;
  tmpdir: string;
  files: string[];
}

function readCalls(dir: string): CallRecord[] {
  let text = '';
  try {
    text = fs.readFileSync(path.join(dir, 'calls.log'), 'utf8');
  } catch {
    return [];
  }
  const records: CallRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      records.push(JSON.parse(line) as CallRecord);
    } catch {
      // A line cut short is not a call that finished.
    }
  }
  return records;
}

/** Remove only the group TMPDIRs the fake `.bin/vitest` recorded receiving, inside ctl or `/tmp/cms*`. */
function cleanupRecordedTmpdirs(dir: string): void {
  for (const record of readCalls(dir)) {
    const tmpdir = record.tmpdir;
    if (typeof tmpdir !== 'string' || tmpdir === '') continue;
    if (!path.isAbsolute(tmpdir) || tmpdir === path.parse(tmpdir).root) continue;
    const rel = path.relative(dir, tmpdir);
    const insideCtl = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    const inTmpCms = path.dirname(tmpdir) === '/tmp' && path.basename(tmpdir).startsWith('cms');
    if (!insideCtl && !inTmpCms) continue;
    try {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    } catch {
      // already removed by the tool's own cleanup
    }
  }
}

async function waitForDone(ctlDir: string, expected: number): Promise<void> {
  if (expected === 0) return;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    let done = 0;
    try {
      done = fs.readFileSync(path.join(ctlDir, 'done.log'), 'utf8').split('\n').length - 1;
    } catch {
      done = 0;
    }
    if (done >= expected) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`狙いを外した: 偽の .bin/vitest の子 ${expected} 本が 5 秒以内に終わらなかった`);
}

function normalApi(): string[] {
  return [
    `export async function createVitest() {`,
    `  return {`,
    `    getRelevantTestSpecifications: async () => specs(),`,
    `    close: async () => {},`,
    `  };`,
    `}`,
  ];
}

/** The fake `vitest/node` for one ending: it runs in the product's own process. */
function fakeNodeSource(ending: Ending): string {
  const files = ending === 'N6' ? [] : [...RELATED_FILES];
  const header = [
    `import { existsSync, readFileSync, writeSync } from 'node:fs';`,
    `import path from 'node:path';`,
    `const ctl = process.env.GATE_4982_CTL;`,
    `const MARK = process.env.GATE_4982_MARK;`,
    `const FILES = ${JSON.stringify(files)};`,
    `const never = new Promise(() => {});`,
    `const specs = () => FILES.map((f) => ({ moduleId: process.cwd() + '/' + f }));`,
    `const countCalls = () => {`,
    `  try {`,
    `    return readFileSync(path.join(ctl, 'calls.log'), 'utf8').split('\\n').length - 1;`,
    `  } catch {`,
    `    return 0;`,
    `  }`,
    `};`,
    `const countDone = () => {`,
    `  try {`,
    `    return readFileSync(path.join(ctl, 'done.log'), 'utf8').split('\\n').length - 1;`,
    `  } catch {`,
    `    return 0;`,
    `  }`,
    `};`,
    `// Waits, for at most 1000 microtask turns, until exitAfterFlush has set process.exitCode: from the trigger to the decision there are only microtasks. If that changes, no mark is written and the row fails.`,
    `const afterDecided = async () => {`,
    `  for (let i = 0; i < 1000 && process.exitCode === undefined; i++) await null;`,
    `  if (process.exitCode === undefined) return; // no mark: the test says it missed its target`,
    `  writeSync(2, MARK + '\\n');`,
    `  process.exit(0);`,
    `};`,
  ];
  const normal = normalApi();
  let body: string[];
  switch (ending) {
    case 'R1':
      body = [`export async function createVitest() {`, `  await never;`, `}`];
      break;
    case 'R2':
      body = [
        `export async function createVitest() {`,
        `  return {`,
        `    getRelevantTestSpecifications: async () => { await never; },`,
        `    close: async () => {},`,
        `  };`,
        `}`,
      ];
      break;
    case 'R3':
      body = [
        `export async function createVitest() {`,
        `  return {`,
        `    getRelevantTestSpecifications: async () => specs(),`,
        `    close: async () => { await never; },`,
        `  };`,
        `}`,
      ];
      break;
    case 'R4':
      body = [`export async function createVitest() {`, `  process.exit(0);`, `}`];
      break;
    case 'R5':
      body = [`export async function createVitest() {`, `  process.exit();`, `}`];
      break;
    case 'R6':
      body = [`process.exit(0);`, ``, `export async function createVitest() {}`];
      break;
    case 'R7':
      body = [
        `export async function createVitest() {`,
        `  const timer = setInterval(() => {`,
        `    if (existsSync(path.join(ctl, 'started')) && countCalls() >= 4) {`,
        `      clearInterval(timer);`,
        `      writeSync(2, MARK + '\\n');`,
        `      process.exit(0);`,
        `    }`,
        `  }, 20);`,
        `  setTimeout(() => clearInterval(timer), 20000);`,
        `  return {`,
        `    getRelevantTestSpecifications: async () => specs(),`,
        `    close: async () => {},`,
        `  };`,
        `}`,
      ];
      break;
    case 'R8':
      body = [
        `export async function createVitest() {`,
        `  process.on('uncaughtException', () => {});`,
        `  setImmediate(() => { throw new Error('lost'); });`,
        `  await never;`,
        `}`,
      ];
      break;
    case 'R9':
      body = [
        `export async function createVitest() {`,
        `  process.on('exit', () => { process.exitCode = 0; });`,
        `  await never;`,
        `}`,
      ];
      break;
    case 'R10':
      body = [
        `export async function createVitest() {`,
        `  void afterDecided();`,
        `  throw new Error('no config');`,
        `}`,
      ];
      break;
    case 'R11':
      body = [
        `const realStdoutWrite = process.stdout.write.bind(process.stdout);`,
        `let lateArmed = false;`,
        `process.stdout.write = function (...args) {`,
        `  const result = realStdoutWrite(...args);`,
        `  const first = args[0];`,
        `  const chunk = typeof first === 'string' ? first : Buffer.isBuffer(first) ? first.toString('utf8') : '';`,
        `  if (!lateArmed && chunk.includes('result exit=1')) {`,
        `    lateArmed = true;`,
        `    void afterDecided();`,
        `  }`,
        `  return result;`,
        `};`,
        ...normal,
      ];
      break;
    case 'R12':
      body = [
        `export async function createVitest() {`,
        `  process.on('exit', () => {`,
        `    writeSync(2, MARK + '\\n');`,
        `    process.exitCode = 0;`,
        `  });`,
        `  return {`,
        `    getRelevantTestSpecifications: async () => specs(),`,
        `    close: async () => {},`,
        `  };`,
        `}`,
      ];
      break;
    case 'R13':
      body = [
        `const realNow = Date.now;`,
        `let dateThrew = false;`,
        `Date.now = function () {`,
        `  if (!dateThrew && countCalls() >= 4 && countDone() < 4 && existsSync(path.join(ctl, 'started'))) {`,
        `    dateThrew = true;`,
        `    throw new Error('MAIN-THROWS-MIDWAY');`,
        `  }`,
        `  return realNow();`,
        `};`,
        `const realStderrWrite = process.stderr.write.bind(process.stderr);`,
        `let lateArmed = false;`,
        `process.stderr.write = function (...args) {`,
        `  const result = realStderrWrite(...args);`,
        `  const first = args[0];`,
        `  const chunk = typeof first === 'string' ? first : Buffer.isBuffer(first) ? first.toString('utf8') : '';`,
        `  if (!lateArmed && chunk.includes('MAIN-THROWS-MIDWAY')) {`,
        `    lateArmed = true;`,
        `    void afterDecided();`,
        `  }`,
        `  return result;`,
        `};`,
        ...normal,
      ];
      break;
    case 'R14':
      body = [`export async function createVitest() {`, `  process.exit(256);`, `}`];
      break;
    case 'R15':
      body = [
        `export async function createVitest() {`,
        `  process.on('exit', () => {`,
        `    writeSync(2, MARK + '\\n');`,
        `    process.exitCode = 256;`,
        `  });`,
        `  return {`,
        `    getRelevantTestSpecifications: async () => specs(),`,
        `    close: async () => {},`,
        `  };`,
        `}`,
      ];
      break;
    case 'U1':
      body = [
        `export async function createVitest() {`,
        `  setImmediate(() => { throw new Error('UNCAUGHT-IN-COLLECT'); });`,
        `  await never;`,
        `}`,
      ];
      break;
    case 'U2':
      body = [
        `export async function createVitest() {`,
        `  // Same shape as vitest 4.1.2's Logger addCleanupListeners.`,
        `  const onExit = (signal, n) => {`,
        `    if (process.exitCode === undefined) process.exitCode = n !== undefined ? 128 + n : Number(signal);`,
        `    setTimeout(() => process.exit(), 1);`,
        `  };`,
        `  process.once('SIGINT', onExit); process.once('SIGTERM', onExit); process.once('exit', onExit);`,
        `  setTimeout(() => {}, 30_000);`,
        `  process.kill(process.pid, 'SIGTERM');`,
        `  await never;`,
        `}`,
      ];
      break;
    case 'N2':
      body = [
        `export async function createVitest() {`,
        `  process.on('exit', () => {`,
        `    writeSync(2, MARK + '\\n');`,
        `  });`,
        `  return {`,
        `    getRelevantTestSpecifications: async () => specs(),`,
        `    close: async () => {},`,
        `  };`,
        `}`,
      ];
      break;
    case 'N7-collect-throws':
      body = [`export async function createVitest() {`, `  throw new Error('no config');`, `}`];
      break;
    case 'N8':
      body = [
        `export async function createVitest() {`,
        `  setTimeout(() => {}, 30_000);`,
        `  process.kill(process.pid, 'SIGTERM');`,
        `  await never;`,
        `}`,
      ];
      break;
    case 'N9':
      body = [
        `const realNow = Date.now;`,
        `let dateThrew = false;`,
        `Date.now = function () {`,
        `  if (!dateThrew && countCalls() >= 4 && countDone() < 4 && existsSync(path.join(ctl, 'started'))) {`,
        `    dateThrew = true;`,
        `    throw new Error('MAIN-THROWS-MIDWAY');`,
        `  }`,
        `  return realNow();`,
        `};`,
        `const realStderrWrite = process.stderr.write.bind(process.stderr);`,
        `let markWritten = false;`,
        `process.stderr.write = function (...args) {`,
        `  const result = realStderrWrite(...args);`,
        `  const first = args[0];`,
        `  const chunk = typeof first === 'string' ? first : Buffer.isBuffer(first) ? first.toString('utf8') : '';`,
        `  if (!markWritten && chunk.includes('MAIN-THROWS-MIDWAY')) {`,
        `    markWritten = true;`,
        `    writeSync(2, MARK + '\\n');`,
        `  }`,
        `  return result;`,
        `};`,
        ...normal,
      ];
      break;
    case 'L1-listeners-removed':
      body = [
        `export async function createVitest() {`,
        `  process.removeAllListeners('exit');`,
        `  await never;`,
        `}`,
      ];
      break;
    case 'L1-really-exit':
      body = [`export async function createVitest() {`, `  process.reallyExit(0);`, `}`];
      break;
    case 'L1-listener-exits':
      body = [
        `export async function createVitest() {`,
        `  process.on('exit', () => {`,
        `    writeSync(2, MARK + '\\n');`,
        `    process.exit(0);`,
        `  });`,
        `  return {`,
        `    getRelevantTestSpecifications: async () => specs(),`,
        `    close: async () => {},`,
        `  };`,
        `}`,
      ];
      break;
    default:
      body = normal;
      break;
  }
  return [...header, ...body, ''].join('\n');
}

/** The fake `.bin/vitest`: counts the files it was handed and writes the group's json report. */
function fakeBinSource(): string {
  const fastFile = RELATED_FILES[0];
  const missingFile = RELATED_FILES[0];
  const failFile = RELATED_FILES[2];
  return [
    '#!/usr/bin/env node',
    `const fs = require('fs');`,
    `const path = require('path');`,
    `const ctl = process.env.GATE_4982_CTL;`,
    `const ending = process.env.GATE_4982_ENDING;`,
    `const FAST_FILE = ${JSON.stringify(fastFile)};`,
    `const MISSING_FILE = ${JSON.stringify(missingFile)};`,
    `const FAIL_FILE = ${JSON.stringify(failFile)};`,
    `const args = process.argv.slice(2);`,
    `const files = [];`,
    `for (let i = 1; i < args.length; i++) {`,
    `  if (args[i].startsWith('--')) break;`,
    `  files.push(args[i]);`,
    `}`,
    `const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);`,
    `const callsCount = () => {`,
    `  try {`,
    `    return fs.readFileSync(path.join(ctl, 'calls.log'), 'utf8').split('\\n').length - 1;`,
    `  } catch {`,
    `    return 0;`,
    `  }`,
    `};`,
    `const done = () => {`,
    `  try {`,
    `    fs.appendFileSync(path.join(ctl, 'done.log'), process.pid + '\\n');`,
    `  } catch {}`,
    `};`,
    `const writeReport = (mode) => {`,
    `  const flag = args.find((a) => a.startsWith('--outputFile.json='));`,
    `  if (!flag) return;`,
    `  const reportPath = flag.slice('--outputFile.json='.length);`,
    `  const failed = mode === 'failed';`,
    `  let testResults = files.map((f) => ({`,
    `    name: path.join(process.cwd(), f),`,
    `    status: failed ? 'failed' : 'passed',`,
    `    startTime: 1000,`,
    `    endTime: 1100,`,
    `    assertionResults: [{ fullName: f + ' case', status: failed ? 'failed' : 'passed' }],`,
    `  }));`,
    `  if (mode === 'empty') testResults = [];`,
    `  try {`,
    `    fs.writeFileSync(reportPath, JSON.stringify({ testResults }));`,
    `  } catch {}`,
    `};`,
    `fs.mkdirSync(ctl, { recursive: true });`,
    `fs.appendFileSync(path.join(ctl, 'calls.log'), JSON.stringify({ pid: process.pid, tmpdir: process.env.TMPDIR || '', files }) + '\\n');`,
    `fs.writeFileSync(path.join(ctl, 'started'), '1');`,
    `if (ending === 'R7') {`,
    `  sleep(600);`,
    `  writeReport('ok');`,
    `  done();`,
    `  process.exit(0);`,
    `}`,
    `if (ending === 'R13' || ending === 'N9') {`,
    `  if (files.includes(FAST_FILE)) {`,
    `    const deadline = Date.now() + 4000;`,
    `    while (callsCount() < 4 && Date.now() < deadline) sleep(20);`,
    `    writeReport('ok');`,
    `    done();`,
    `    process.exit(0);`,
    `  }`,
    `  sleep(1000);`,
    `  writeReport('ok');`,
    `  done();`,
    `  process.exit(0);`,
    `}`,
    `if (ending === 'N4') {`,
    `  done();`,
    `  process.exit(0);`,
    `}`,
    `if (ending === 'N3' && files.includes(MISSING_FILE)) {`,
    `  writeReport('empty');`,
    `  done();`,
    `  process.exit(0);`,
    `}`,
    `if ((ending === 'N2' || ending === 'R11' || ending === 'R12' || ending === 'R15' || ending === 'L1-listener-exits') && files.includes(FAIL_FILE)) {`,
    `  writeReport('failed');`,
    `  done();`,
    `  process.exit(1);`,
    `}`,
    `writeReport('ok');`,
    `done();`,
    `process.exit(0);`,
    '',
  ].join('\n');
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

/** The `<n>` of `decided exit=<n>, then something else ended it with 0`, or null for any other line. */
function afterDecided(line: string): number | null {
  const head = `${LOG_PREFIX} decided exit=`;
  const tail = ', then something else ended it with 0';
  if (!line.startsWith(head) || !line.endsWith(tail)) return null;
  const digits = line.slice(head.length, line.length - tail.length);
  return /^\d+$/.test(digits) ? Number(digits) : null;
}

const ORDER_ROWS: Partial<Record<Ending, string>> = {
  R7: `${LOG_PREFIX} split=lpt`,
  R10: 'could not collect the related set: no config',
  R11: `${LOG_PREFIX} result exit=1`,
  R12: `${LOG_PREFIX} result exit=1`,
  R13: 'MAIN-THROWS-MIDWAY',
  R15: `${LOG_PREFIX} result exit=1`,
  N2: `${LOG_PREFIX} result exit=1`,
  N9: 'MAIN-THROWS-MIDWAY',
  'L1-listener-exits': `${LOG_PREFIX} result exit=1`,
};

/** Rows whose fake always writes the mark; N2, R12, R15 and L1-listener-exits are left to the returned `mark` (their listener may not run). */
const MARK_REQUIRED = new Set<Ending>(['R7', 'R10', 'R11', 'R13', 'N9']);

async function runEnding(ending: Ending): Promise<Observed> {
  if (ending === 'N5') {
    put(repo, 'changelog.d/4982.md', 'x\n');
  } else {
    put(repo, 'src/lib/deep/old.ts', 'export const old = 2;\n');
  }
  commit(repo);

  put(
    repo,
    'node_modules/vitest/package.json',
    '{ "name": "vitest", "type": "module", "exports": { "./node": "./node.mjs" } }\n'
  );
  put(repo, 'node_modules/vitest/node.mjs', fakeNodeSource(ending));
  put(repo, 'node_modules/.bin/vitest', fakeBinSource());
  fs.chmodSync(path.join(repo, 'node_modules/.bin/vitest'), 0o755);

  const childTmp = path.join(ctl, 'tmp');
  const fakeHome = path.join(ctl, 'home');
  fs.mkdirSync(childTmp, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  const env = childEnv({
    TMPDIR: childTmp,
    HOME: fakeHome,
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ''}`,
    GATE_4982_CTL: ctl,
    GATE_4982_ENDING: ending,
    GATE_4982_MARK: MARK,
  });

  const tail =
    ending === 'N7-missing-base'
      ? ['--base']
      : ending === 'N7-bad-ref'
        ? ['--base', 'no-such-ref']
        : ['--base', 'base'];
  let scriptPath = 'scripts/run-related-unit-tests.mjs';
  if (ending === 'L1-symlink') {
    const link = path.join(ctl, 'link');
    fs.symlinkSync(repo, link);
    scriptPath = path.join(link, 'scripts', 'run-related-unit-tests.mjs');
  }
  const outPath = path.join(ctl, 'out.txt');
  const line = `exec ${shellQuote(process.execPath)} ${[scriptPath, ...tail].map(shellQuote).join(' ')} > ${shellQuote(outPath)} 2>&1`;
  const run = spawnSync('bash', ['-c', line], {
    cwd: repo,
    env,
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  let combined = '';
  try {
    combined = fs.readFileSync(outPath, 'utf8');
  } catch {
    combined = '';
  }
  expect(
    run.error,
    `spawn failed: ${String(run.error ?? '')} status=${String(run.status)} signal=${String(run.signal)}\n${combined}`
  ).toBeUndefined();

  const callRecords = readCalls(ctl);
  const calls = callRecords.length;
  const files = callRecords.flatMap((record) => record.files).sort();
  await waitForDone(ctl, calls);

  const lines = combined.split('\n');
  const beforeLine = `${LOG_PREFIX} ended before every group was judged`;
  const beforeCount = lines.filter((item) => item === beforeLine).length;
  const decidedNumbers = lines.map(afterDecided).filter((value): value is number => value !== null);
  const afterCount = decidedNumbers.length;
  const decided = decidedNumbers.length > 0 ? decidedNumbers[0] : null;
  const reasonLines = beforeCount + afterCount;
  const reason: Observed['reason'] =
    beforeCount > 0 && afterCount > 0
      ? 'other'
      : beforeCount > 0
        ? 'before'
        : afterCount > 0
          ? 'after'
          : 'none';
  const mark = lines.includes(MARK);

  const indicator = ORDER_ROWS[ending];
  if (indicator !== undefined) {
    const markAt = combined.indexOf(`${MARK}\n`);
    const at = combined.indexOf(indicator);
    expect(at, `狙いを外した: ${ending} の目印「${indicator}」が出力に無い`).toBeGreaterThanOrEqual(0);
    if (MARK_REQUIRED.has(ending)) {
      expect(markAt, `狙いを外した: ${ending} の印 ${MARK} が stderr に無い`).toBeGreaterThanOrEqual(0);
    }
    if (markAt >= 0) {
      expect(markAt, `狙いを外した: ${ending} の印が「${indicator}」より前に出た`).toBeGreaterThan(at);
    }
  }

  return {
    exit: run.signal !== null ? run.signal : (run.status ?? -1),
    reason,
    reasonLines,
    decided,
    calls,
    files,
    mark,
  };
}

defineTableTest<Observed>({
  name: '#4982 受入 1（先に赤の行を含む）: --base の終わり方ごとに、決めた時だけ exit 0（偽の vitest/node と .bin/vitest）',
  axes: {
    ending: {
      values: Object.keys(ENDINGS),
      neutral: NEUTRAL_ENDING,
      label: (value) => ENDINGS[value as Ending],
    },
  },
  oracle: endingOracle,
  run: async ({ ending }) => runEnding(ending as Ending),
});

describe('#4982 I5（対照）: 口の外と import だけでは見張りが付かない', () => {
  it('対照: import しただけの子プロセスで、exit の聞き手は増えない', () => {
    const childTmp = path.join(ctl, 'tmp');
    const fakeHome = path.join(ctl, 'home');
    fs.mkdirSync(childTmp, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    const target = path.join(repo, 'scripts', 'run-related-unit-tests.mjs');
    const probe = path.join(ctl, 'import-only.mjs');
    put(
      ctl,
      'import-only.mjs',
      [
        `const before = process.listenerCount('exit');`,
        `const mod = await import(${JSON.stringify(pathToFileURL(target).href)});`,
        `const after = process.listenerCount('exit');`,
        `process.stdout.write(JSON.stringify({ before, after, hasMain: typeof mod.main === 'function' }) + '\\n');`,
        '',
      ].join('\n')
    );
    const run = spawnSync(process.execPath, [probe], {
      cwd: repo,
      env: childEnv({
        TMPDIR: childTmp,
        HOME: fakeHome,
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ''}`,
      }),
      encoding: 'utf8',
      timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
    });
    expect(run.error).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    const answer = JSON.parse(run.stdout) as { before: number; after: number; hasMain: boolean };
    expect(answer.hasMain).toBe(true);
    expect(answer.after).toBe(answer.before);
  });

  it.each<[string, string[], number]>([
    ['--write-baseline（引数の誤り）は 0', ['--write-baseline'], 0],
    ['--list-selfcheck（引数の誤り）は 1（#4868 の物だけ）', ['--list-selfcheck'], 1],
  ])('対照: %s', (_label, argv, expected) => {
    const childTmp = path.join(ctl, 'tmp');
    const fakeHome = path.join(ctl, 'home');
    fs.mkdirSync(childTmp, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    const countFile = path.join(ctl, 'exit-registrations.txt');
    fs.writeFileSync(countFile, '0');
    const preload = path.join(ctl, 'count-exit.mjs');
    put(
      ctl,
      'count-exit.mjs',
      [
        `import fs from 'node:fs';`,
        `const out = process.env.GATE_4982_COUNT_FILE;`,
        `const originalOn = process.on;`,
        `const originalOnce = process.once;`,
        `const originalAdd = process.addListener;`,
        `let count = 0;`,
        `let depth = 0;`,
        `const record = (event) => {`,
        `  if (depth === 0 && event === 'exit') {`,
        `    count += 1;`,
        `    fs.writeFileSync(out, String(count));`,
        `  }`,
        `};`,
        `process.on = function (event, ...args) {`,
        `  record(event);`,
        `  depth += 1;`,
        `  try { return originalOn.call(this, event, ...args); } finally { depth -= 1; }`,
        `};`,
        `process.once = function (event, ...args) {`,
        `  record(event);`,
        `  depth += 1;`,
        `  try { return originalOnce.call(this, event, ...args); } finally { depth -= 1; }`,
        `};`,
        `process.addListener = function (event, ...args) {`,
        `  record(event);`,
        `  depth += 1;`,
        `  try { return originalAdd.call(this, event, ...args); } finally { depth -= 1; }`,
        `};`,
        '',
      ].join('\n')
    );
    const run = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(preload).href, 'scripts/run-related-unit-tests.mjs', ...argv],
      {
        cwd: repo,
        env: childEnv({
          TMPDIR: childTmp,
          HOME: fakeHome,
          PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ''}`,
          GATE_4982_COUNT_FILE: countFile,
        }),
        encoding: 'utf8',
        timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
      }
    );
    expect(run.error).toBeUndefined();
    expect(run.status, run.stderr).toBe(2);
    expect(Number(fs.readFileSync(countFile, 'utf8'))).toBe(expected);
  });
});
