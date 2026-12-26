/**
 * Issue #4572 (PR-2): what the `check-live-checkout-4572*.test.ts` files share: the copy under the temp
 * directory, the fakes on its PATH, the servers, the clean-up after each test (registered by importing
 * this file), and the table of the override, which is slow and so is run in parts by three files.
 */
import { afterEach, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REPO_ROOT = path.resolve(__dirname, '../../..');
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
export const PORT = '39457';
export const TIMEOUT = 60_000;

const tempDirs: string[] = [];
const children: ChildProcess[] = [];
/** The process groups of `run`: a script, and every fake and server that came out of it. */
export const groups: number[] = [];

/** No fake server outlives this, even when the test run itself is cut off before its clean-up. */
const SERVER_LIFE_MS = 120_000;

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = once(child, 'exit');
  child.kill('SIGKILL');
  await gone;
}

/** Whether anything of the group still runs. macOS answers EPERM when only ended ones are left to reap. */
export function groupAlive(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch {
    return false;
  }
}

/** Ends what a run left behind, whoever its parent is by now. */
export async function endGroup(group: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (groupAlive(group)) {
    if (Date.now() > deadline) throw new Error(`process group ${group} did not end`);
    try {
      process.kill(-group, 'SIGKILL');
    } catch {
      // It ended in between.
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  for (const group of groups.splice(0)) await endGroup(group);
  for (const child of children.splice(0)) await stopChild(child);
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

export interface Sandbox {
  project: string;
  bin: string;
  calls: string;
}

export const LOGGED = (name: string, rest: string): string => `#!/bin/bash\necho "${name} $*" >> "$FAKE_CALLS"\n${rest}\n`;

/**
 * `FAKE_APPEAR` names the fake at which another start brings a production server up from this checkout, on
 * another port, with its PID file. `FAKE_STEPS` lists the servers of the override table below: before the
 * second check and before the build's, they come and go as planned. `FAKE_NEXT` makes the fake build load the real next.config.js.
 */
const FAKES: Record<string, string> = {
  'appear-at': [
    '#!/bin/bash',
    '[ "$FAKE_APPEAR" = "$1" ] && [ ! -e "$FAKE_CALLS.pid" ] || exit 0',
    'node dist/server/server.js 0 > "$FAKE_CALLS.up" 2>&1 < /dev/null &',
    'echo $! | tee "$FAKE_CALLS.pid" > logs/server.pid',
    'until [ -s "$FAKE_CALLS.up" ]; do await-server $! "the server at $1" || exit 1; done',
    '',
  ].join('\n'),
  // One turn of waiting for a fake server. When it ended, or the deadline came, that is a fault of the test
  // itself: it is written down for `run` to throw, and the fake that waited fails.
  'await-server': [
    '#!/bin/bash',
    'now=$(date +%s)',
    '[ -s "$FAKE_CALLS.deadline.$PPID" ] || echo $(( now + ${FAKE_DEADLINE:-20} )) > "$FAKE_CALLS.deadline.$PPID"',
    'fault=""',
    '/bin/kill -0 "$1" 2>/dev/null || fault="ended before it answered"',
    '[ "$now" -lt "$(cat "$FAKE_CALLS.deadline.$PPID")" ] || fault="did not answer in time"',
    '[ -z "$fault" ] || { echo "$2 (PID $1) $fault" >> "$FAKE_CALLS.fault"; exit 1; }',
    'exec /bin/sleep 0.02',
    '',
  ].join('\n'),
  'next-step': [
    '#!/bin/bash',
    '[ -n "$FAKE_STEPS" ] || exit 0',
    'echo "$1" > "$FAKE_CALLS.step"',
    'for entry in $FAKE_STEPS; do',
    '  until [ "$(cat "${entry#*:}")" = "$1" ]; do await-server "${entry%%:*}" "the server at step $1" || exit 1; done',
    'done',
    '',
  ].join('\n'),
  mkdir: '#!/bin/bash\nappear-at mkdir || exit 1\nnext-step 2 || exit 1\nPATH=/usr/bin:/bin exec mkdir "$@"\n',
  npm: LOGGED(
    'npm',
    [
      'appear-at "npm $*" || exit 1',
      `[ "$*" != 'run build:all' ] || next-step 3 || exit 1`,
      `[ "$*" = 'run build:all' ] && [ -n "$FAKE_NEXT" ] && exec node -e "require('./next.config.js')('phase-production-build')"`,
      'exit 0',
    ].join('\n'),
  ),
  pm2: LOGGED('pm2', 'exit 0'),
  kill: LOGGED('kill', 'exit 0'),
  sleep: '#!/bin/bash\nexec /bin/sleep 0.05\n',
  nohup: LOGGED('nohup', 'echo $$ > "$FAKE_CALLS.nohup"\nexec /bin/sleep 10'),
  ps: '#!/bin/bash\nPATH=/usr/bin:/bin exec ps "$@"\n',
  lsof: [
    '#!/bin/bash',
    'case " $* " in',
    '  *" -d cwd "*) PATH=/usr/sbin:/usr/bin:/sbin:/bin exec lsof "$@" ;;',
    `  *" -iTCP:${PORT} "*)`,
    '    if [ -n "$FAKE_LISTENERS" ]; then printf \'%s\\n\' $FAKE_LISTENERS; exit 0; fi',
    '    if [ -s "$FAKE_CALLS.nohup" ]; then cat "$FAKE_CALLS.nohup"; exit 0; fi',
    '    exit 1 ;;',
    'esac',
    'exit 1',
    '',
  ].join('\n'),
};

export function makeSandbox(): Sandbox {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'check-live-4572-')));
  tempDirs.push(root);
  const project = path.join(root, 'project');
  const bin = path.join(root, 'bin');
  for (const dir of ['scripts/lib', 'scripts/orchestrate', 'dist/server', 'logs', 'data', '.next']) {
    fs.mkdirSync(path.join(project, dir), { recursive: true });
  }
  fs.mkdirSync(bin);
  for (const [name, text] of Object.entries(FAKES)) fs.writeFileSync(path.join(bin, name), text, { mode: 0o755 });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  for (const name of ['build-and-start.sh', 'check-live-checkout.sh', 'load-env.sh', 'lib/port-pids.sh', 'lib/live-checkout.cjs', 'orchestrate/heavy-runs.mjs']) {
    const source = path.join(REPO_ROOT, 'scripts', name);
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(project, 'scripts', name));
  }
  fs.writeFileSync(
    path.join(project, 'dist/server/server.js'),
    `console.log('up'); const ms = Number(process.argv[2]); setTimeout(() => process.exit(0), ms || ${SERVER_LIFE_MS});\n`,
  );
  fs.writeFileSync(path.join(project, 'data/db.sqlite'), 'db');
  fs.writeFileSync(path.join(project, '.next/BUILD_ID'), 'old');
  // Over the rotation threshold: a run that got as far as the rotation shows in the snapshot.
  fs.writeFileSync(path.join(project, 'logs/server.log'), Buffer.alloc(11 * 1024 * 1024, 'x'));
  const calls = path.join(root, 'calls.log');
  fs.writeFileSync(calls, '');
  return { project, bin, calls };
}

/** What the real next.config.js needs to load. */
export function addNextConfig(box: Sandbox): void {
  fs.mkdirSync(path.join(box.project, 'src'));
  for (const name of ['next.config.js', 'package.json', 'src/i18n.ts']) fs.copyFileSync(path.join(REPO_ROOT, name), path.join(box.project, name));
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(box.project, 'node_modules'), 'dir');
}

export async function startServer(box: Sandbox, exitAfterMs = 0): Promise<ChildProcess & { pid: number }> {
  const child = spawn(path.join(box.bin, 'node'), ['dist/server/server.js', String(exitAfterMs)], {
    cwd: box.project,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  await once(child.stdout!, 'data');
  return child as ChildProcess & { pid: number };
}

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

export async function run(box: Sandbox, command: string, env: Record<string, string> = {}): Promise<Result> {
  const child = spawn('/bin/bash', ['-c', command], {
    cwd: box.project,
    env: {
      NODE_ENV: 'test',
      PATH: `${box.bin}:${SYSTEM_PATH}`,
      HOME: box.project,
      FAKE_CALLS: box.calls,
      FAKE_LISTENERS: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true, // its own process group, for the clean-up
  });
  children.push(child);
  groups.push(child.pid!);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += String(chunk)));
  child.stderr.on('data', (chunk) => (stderr += String(chunk)));
  const [code] = (await once(child, 'close')) as [number | null];
  const fault = `${box.calls}.fault`;
  if (fs.existsSync(fault)) throw new Error(`the fakes failed: ${fs.readFileSync(fault, 'utf8').trim()}`);
  return { code, stdout, stderr };
}

export const callsOf = (box: Sandbox): string[] => fs.readFileSync(box.calls, 'utf8').split('\n').filter(Boolean);

/** Every file and directory of the project: bytes and modification time. */
export function snapshot(root: string): Record<string, string> {
  const seen: Record<string, string> = {};
  const visit = (file: string): void => {
    const stat = fs.lstatSync(file);
    const bytes = stat.isDirectory() ? 'dir' : createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    seen[path.relative(root, file)] = `${bytes} ${stat.mode} ${stat.mtimeMs}`;
    if (stat.isDirectory()) for (const name of fs.readdirSync(file)) visit(path.join(file, name));
  };
  visit(root);
  return seen;
}

export const isAlive = (child: ChildProcess): boolean => child.exitCode === null && child.signalCode === null;

// =============================================================================
// The override: whichever check accepts it, it is told about exactly once
// =============================================================================

// Why these rows are enough: the value of the override does not change during a run, so every check that
// accepts it accepts the same set. How often it is told about can then only depend on which check accepts
// it first, and on whether the servers go away and come back in between: the seven plans of one server
// are all of that. The rows with two servers show that a set is compared as a whole.

/** Whether a server is seen by (1) the first check, (2) the one before db:init, (3) the build's own. */
type Plan = [boolean, boolean, boolean];

/** A production server that is in this checkout only when its plan says so: its PID is known beforehand. */
export async function startPlanned(box: Sandbox, name: string, plan: Plan): Promise<{ child: ChildProcess; pid: number; ack: string }> {
  const away = path.join(path.dirname(box.project), `away-${name}`);
  const ack = `${box.calls}.ack-${name}`;
  fs.mkdirSync(path.join(away, 'dist/server'), { recursive: true });
  fs.writeFileSync(
    path.join(away, 'dist/server/server.js'),
    `const fs = require('node:fs');
const [step, ack, away, project, plan] = ${JSON.stringify([`${box.calls}.step`, ack, away, box.project, plan])};
let last = 0;
setInterval(() => {
  const now = Number(fs.readFileSync(step, 'utf8'));
  if (!now || now === last) return;
  process.chdir(plan[now - 1] ? project : away);
  fs.writeFileSync(ack, String((last = now)));
}, 5);
setTimeout(() => process.exit(0), ${SERVER_LIFE_MS});
`,
  );
  const child = spawn(path.join(box.bin, 'node'), ['dist/server/server.js'], { cwd: away, stdio: ['ignore', 'ignore', 'inherit'] });
  children.push(child);
  const deadline = Date.now() + 20_000;
  while (!fs.existsSync(ack)) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`the planned server ${name} ended before it answered`);
    if (Date.now() > deadline) throw new Error(`the planned server ${name} did not answer in time`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return { child, pid: child.pid!, ack };
}

interface OverrideRow {
  flag: string;
  plans: Plan[];
  value: string;
}

const PLANS = [1, 2, 3, 4, 5, 6, 7].map((bits): Plan => [(bits & 1) > 0, (bits & 2) > 0, (bits & 4) > 0]);
const FROM: Plan[] = [[true, true, true], [false, true, true], [false, false, true]];
const OVERRIDE_ROWS: OverrideRow[] = [
  // One server, every way it can come and go.
  ...['', ' --daemon'].flatMap((flag) =>
    PLANS.flatMap((plan) => ['A', 'A,1', '1', ''].map((value) => ({ flag, plans: [plan], value }))),
  ),
  // Two servers, each first seen by any of the checks; and one of two that goes away after the first.
  ...['', ' --daemon'].flatMap((flag) => [
    ...FROM.flatMap((a) => FROM.flatMap((b) => ['A', 'B,A'].map((value) => ({ flag, plans: [a, b], value })))),
    { flag, plans: [[true, true, true], [true, false, false]] as Plan[], value: 'B,A' },
  ]),
];

/** The rule itself: each check that sees servers accepts exactly their set, or everything ends there. */
function expectedRun({ plans, value }: OverrideRow): { accepted: boolean; calls: string[]; refused: boolean } {
  const names = value.split(',').sort().join();
  const callsBefore = [[], [], ['npm run db:init', 'npm run build:all']];
  let accepted = false;
  for (const check of [0, 1, 2]) {
    const seen = plans.flatMap((plan, i) => (plan[check] ? ['AB'[i]] : [])).join();
    if (seen === '') continue;
    if (seen !== names) return { accepted, calls: callsBefore[check], refused: true };
    accepted = true;
  }
  return { accepted, calls: callsBefore[2], refused: false };
}

const show = (plan: Plan): string => plan.map((seen, i) => (seen ? i + 1 : '-')).join('');

export async function runPlanned(row: OverrideRow, extra: Record<string, string> = {}): Promise<{ result: Result; told: string[]; calls: string[]; alive: boolean }> {
  const box = makeSandbox();
  addNextConfig(box);
  fs.writeFileSync(`${box.calls}.step`, '1');
  const servers = await Promise.all(row.plans.map((plan, i) => startPlanned(box, 'AB'[i], plan)));
  const value = row.value.replace('A', String(servers[0].pid)).replace('B', String(servers[1]?.pid));
  const result = await run(box, `./scripts/build-and-start.sh${row.flag}`, {
    CM_PORT: PORT,
    CM_STOP_GRACE_SECONDS: '1',
    CM_BUILD_OVER_LIVE_PID: value,
    FAKE_NEXT: '1',
    FAKE_STEPS: servers.map((server) => `${server.pid}:${server.ack}`).join(' '),
    ...Object.fromEntries(Object.entries(extra).map(([name, text]) => [name, text.replace('A', String(servers[0].pid))])),
  });
  return { result, told: result.stderr.split('\n').filter((line) => line.includes('CM_BUILD_OVER_LIVE_PID')), calls: callsOf(box), alive: servers.every((server) => pidAlive(server.pid)) };
}

/** The rows of one file. Together the files run all of OVERRIDE_ROWS. */
export const overrideRows = (servers: number, flag?: string): OverrideRow[] =>
  OVERRIDE_ROWS.filter((row) => row.plans.length === servers && (flag === undefined || row.flag === flag));

export const TOLD_ONCE = 'Issue #4572 PR-2: an accepted override is told about exactly once';

export function itTellsOnce(rows: OverrideRow[]): void {
  it.each(rows.map((row) => ({ ...row, label: `build-and-start.sh${row.flag}, seen by ${row.plans.map(show).join(' and ')}, "${row.value}"` })))(
    '$label',
    async (row) => {
      const expected = expectedRun(row);
      const { result, told, calls, alive } = await runPlanned(row);
      expect(told, result.stderr).toHaveLength(expected.accepted ? 1 : 0);
      expect(result.code === 0, result.stderr).toBe(!expected.refused);
      expect(result.stderr.includes('ERROR: This checkout is in use')).toBe(expected.refused);
      expect(calls.slice(0, 2)).toEqual(expected.calls);
      expect(alive).toBe(true);
    },
    TIMEOUT,
  );
}
