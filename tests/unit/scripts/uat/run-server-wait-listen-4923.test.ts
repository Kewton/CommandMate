/**
 * Issue #4953: `run-server.sh up --wait-listen N` waits N seconds by the clock and asks only about its own server.
 *
 * Before the fix the wait counted its looks (N × 10) and each look read the sockets of every process. On a busy
 * machine one such look took up to 16.6 s, so `--wait-listen 1` could last minutes, and a server that ended was
 * noticed only once the look under way had returned.
 *
 * One table (tests/helpers/table-test) held to run-server-wait-listen-4923.oracle.ts. Every row is a real `up` with
 * a small node server. A stand-in for lsof is first on `up`'s PATH (in this test's dir): it writes down each look at
 * a port with its form — narrow with `-p`, wide without — sleeps the row's seconds for that form and hands over to
 * the real one. In other-listens its narrow form adds one line to the real answer, the server's number with a 0
 * after it, so that a success read by a part of a line shows. It does so only until `up` has marked E10: a clean-up
 * that looked narrowly would get the real answer (nobody) and stop the server. In listens-wide-slow the server listens
 * only after the second look has begun, so the first one had ended without it. Times are `up`'s own marks
 * (mark:up-exit, perl's Time::HiRes) and the stand-in's.
 *
 * Known limit: no row has a narrow look slower than 1 s. The looks are made one after the other, so a server's end
 * is noticed only after the look under way; a narrow look of over 3 s would be late.
 *
 * Safety: CM_UAT_SOCK_BASE, CM_RUN_LOCK_DIR, HOME and CODEX_HOME are inside this test's temporary directory; tmux
 * always with `-S` on a socket in it. The ports are free ones of 127.0.0.1. All that is started is ended in afterEach.
 *
 * Skipped where tmux or lsof is absent (as up-ack-wait-4859).
 *
 * @vitest-environment node
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defineTableTest, type TableRow } from '../../../helpers/table-test';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS } from '@tests/helpers/real-shell-budget';
import { removeTempDir } from '@tests/helpers/temp-dir';
import {
  FORMS,
  LOOK_CELLS,
  ROW_SETUPS,
  ROW_VALUES,
  SERVERS,
  waitOracle,
  WAYS_OUT,
  type LookForm,
  type RowName,
  type RowSetup,
  type ServerDoes,
  type WaitOutcome,
} from './run-server-wait-listen-4923.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const RUN_SERVER = path.join(REPO_ROOT, 'scripts/uat/run-server.sh');

const pathOf = (command: string): string =>
  spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).stdout.trim();
const REAL_LSOF = pathOf('lsof');
const HAS_TOOLS = pathOf('tmux') !== '' && REAL_LSOF !== '';

/** W2: E1 → E10 with N = 2. The longest is never-wide-slow's; never-slow's is a number of looks (see the oracle). */
const WAIT_MIN_SEC = 2;
const WAIT_MAX_SEC = 5;
const NEVER_SLOW_MAX_LOOKS = 3;
/** W4: the server's end → E9. */
const NOTICE_SEC = 3;

/** Listens once <its dir>/listen exists. */
const LISTEN_JS = `
const fs = require('fs');
const go = require('path').join(require('path').dirname(process.argv[1]), 'listen');
const timer = setInterval(() => {
  if (!fs.existsSync(go)) return;
  clearInterval(timer);
  require('net').createServer((s) => s.end()).listen(Number(process.env.CM_PORT), '127.0.0.1');
}, 20);
`;
const IDLE_JS = `setInterval(() => {}, 1 << 30);\n`;
/** Ends, without having listened, once <its dir>/die exists. */
const DIE_JS = `
const fs = require('fs');
const die = require('path').join(require('path').dirname(process.argv[1]), 'die');
setInterval(() => { if (fs.existsSync(die)) process.exit(0); }, 20);
`;
const ENTRY: Record<ServerDoes, string> = {
  'never-listens': IDLE_JS,
  ends: DIE_JS,
  listens: LISTEN_JS,
  'other-listens': IDLE_JS,
};

let root = '';
let runDir = '';
let markDir = '';
let looksFile = '';
const ups: ChildProcess[] = [];
const listeners: net.Server[] = [];
/** What every row did, for the `it` after the table. */
const observed: { row: RowName; exits: string; forms: LookForm[] }[] = [];

beforeEach(() => {
  // Short: a socket path under it must stay within macOS's 104 bytes.
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'w'));
  runDir = path.join(root, 'run');
  markDir = path.join(root, 'mark');
  looksFile = path.join(root, 'looks');
  for (const dir of ['run', 'mark', 'codex', 'home', 'bin']) fs.mkdirSync(path.join(root, dir));
});

function alive(pid: number): boolean {
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return !spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().startsWith('Z');
}

function killHard(pid: number): void {
  if (!(pid > 0)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // gone already
  }
}

afterEach(async () => {
  for (const up of ups.splice(0)) killHard(up.pid ?? 0);
  for (const server of listeners.splice(0)) await new Promise((resolve) => server.close(resolve));
  if (root && fs.existsSync(root)) {
    const pid = serverPid();
    if (alive(pid)) killHard(pid);
    for (const name of fs.readdirSync(root).filter((entry) => entry.startsWith('cmuat-'))) {
      const sock = path.join(root, name, 'tmux.sock');
      spawnSync('tmux', ['-S', sock, 'kill-server'], { stdio: 'ignore' });
    }
  }
  removeTempDir(root);
});

const readLines = (file: string): string[] =>
  fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];

function serverPid(): number {
  const line = readLines(path.join(runDir, 'uat-run.state')).find((entry) => entry.startsWith('server_pid='));
  return Number(line?.slice('server_pid='.length));
}

interface Timed {
  name: string;
  t: number;
}
/** `up`'s marks: `<name> go=… t=<now> …`. */
const marks = (): Timed[] =>
  readLines(path.join(markDir, 'up-exits')).map((line) => ({
    name: line.split(' ')[0],
    t: Number(/ t=(\S+)/.exec(line)?.[1]),
  }));
/** The looks at a port: `<form> <when it began>`. */
const looks = (): Timed[] =>
  readLines(looksFile).map((line) => ({ name: line.split(' ')[0], t: Number(line.split(' ')[1]) }));

/** The stand-in: `-p` makes a look at a port the narrow form. Anything but a look at a port is handed over as it is. */
function standIn({ narrowSec, wideSec, longerPid }: RowSetup): string {
  const bin = path.join(root, 'bin');
  const script = `#!/bin/sh
form=
case " $* " in *" -iTCP:"*) form=wide ;; esac
pid=
last=
for a in "$@"; do
    [ "$last" != -p ] || pid=$a
    case "$a" in -p*) [ -z "$form" ] || form=narrow ;; esac
    last=$a
done
if [ -n "$form" ]; then
    perl -MTime::HiRes=time -e 'printf "%s %.3f\\n", $ARGV[0], time' "$form" >>'${looksFile}'
    if [ "$form" = narrow ]; then sleep ${narrowSec}; else sleep ${wideSec}; fi
fi
if [ "$form" = narrow ] && [ '${longerPid ? 'longer' : ''}' = longer ] && ! grep -q '^E10 ' '${markDir}/up-exits' 2>/dev/null; then
    '${REAL_LSOF}' "$@"
    echo "\${pid}0"
    exit 0
fi
exec '${REAL_LSOF}' "$@"
`;
  fs.writeFileSync(path.join(bin, 'lsof'), script, { mode: 0o755 });
  return bin;
}

function listenOn(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.end());
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

/** A port of 127.0.0.1: nobody's, or (<held>) one this test's process listens on until afterEach. */
async function takePort(held: boolean): Promise<number> {
  const server = await listenOn(0);
  const { port } = server.address() as net.AddressInfo;
  if (held) listeners.push(server);
  else await new Promise((resolve) => server.close(resolve));
  return port;
}

function envOf(bin: string, entry: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ['TMUX', 'TMUX_PANE', 'CM_RUN_LOCK_TOKEN', 'TMPDIR']) delete env[key];
  for (const key of Object.keys(env)) if (key.startsWith('CM_VERIFY_TEST_')) delete env[key];
  return Object.assign(env, {
    PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    HOME: path.join(root, 'home'),
    CODEX_HOME: path.join(root, 'codex'),
    CM_RUN_LOCK_DIR: path.join(root, 'lock'),
    CM_UAT_SOCK_BASE: root,
    CM_UAT_SERVER_ENTRY: entry,
    CM_VERIFY_TEST_HANDOFF: 'mark:up-exit',
    CM_VERIFY_TEST_HANDOFF_DIR: markDir,
  });
}

interface Ended {
  exit: number;
  stderr: string;
}
function startUp(port: number, wait: number, env: NodeJS.ProcessEnv): Promise<Ended> {
  const args = [RUN_SERVER, 'up', '--port', String(port), '--run-dir', runDir, '--wait-listen', String(wait)];
  const proc = spawn('bash', args, { cwd: REPO_ROOT, env, stdio: ['ignore', 'ignore', 'pipe'] });
  ups.push(proc);
  let stderr = '';
  proc.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  return new Promise((resolve) => {
    const timer = setTimeout(() => killHard(proc.pid ?? 0), REAL_SHELL_SUBPROCESS_TIMEOUT_MS);
    // `exit`, not `close`: a look still asleep holds stderr after an `up` that was killed
    proc.on('exit', (code, signal) => {
      clearTimeout(timer);
      setTimeout(() => resolve({ exit: code ?? -1, stderr: signal ? `${stderr}\n(up ended by ${signal})` : stderr }), 100);
    });
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() >= end) throw new Error(`not seen in 15 s: ${what}`);
    await sleep(20);
  }
}

async function waitRow(row: TableRow): Promise<WaitOutcome> {
  const name = row.row as RowName;
  const setup = ROW_SETUPS[name];
  const control = name === 'other-listens';
  const entry = path.join(root, 'server.js');
  fs.writeFileSync(entry, ENTRY[setup.server]);
  const port = await takePort(setup.server === 'other-listens');
  const running = startUp(port, setup.wait, envOf(standIn(setup), entry));

  let serverEnd = NaN;
  if (setup.server === 'ends') {
    await waitFor(() => looks().length > 0, 'the first look of the wait');
    const pid = serverPid();
    fs.writeFileSync(path.join(root, 'die'), '');
    await waitFor(() => !alive(pid), 'the end of the server');
    serverEnd = Date.now() / 1000;
  }
  if (setup.server === 'listens') {
    // The second look, not the first: a look is written down before the real lsof runs, so the first could still see it.
    await waitFor(() => looks().length > 1, 'the second look of the wait');
    fs.writeFileSync(path.join(root, 'listen'), '');
  }

  const { exit, stderr } = await running;
  const all = marks();
  const ways = all.filter((mark) => mark.name !== 'trap');
  const at = (way: string): number => ways.find((mark) => mark.name === way)?.t ?? NaN;
  const from = at('E1');
  const out = ways.find((mark) => (WAYS_OUT as readonly string[]).includes(mark.name));
  const seen = looks();
  const exits = ways.map((mark) => mark.name).join('>');
  observed.push({ row: name, exits, forms: FORMS.filter((form) => seen.some((look) => look.name === form)) });

  const inWait = seen.filter((look) => look.t >= from && !(out && look.t > out.t));

  let waited: WaitOutcome['waited'] = 'n/a';
  let lookTook: WaitOutcome['lookTook'] = 'n/a';
  if (setup.server === 'never-listens') {
    const sec = at('E10') - from;
    // no E10 at all (`up` was killed at its limit) is late too: sec is NaN
    const inTime = name === 'never-slow' ? sec >= WAIT_MIN_SEC && inWait.length <= NEVER_SLOW_MAX_LOOKS : sec <= WAIT_MAX_SEC;
    waited = sec < WAIT_MIN_SEC ? 'early' : inTime ? 'in-window' : 'late';
    const took = /did not listen on \d+ within 2 s \(the last look took (\d+) s\)/.exec(stderr);
    lookTook = took === null ? 'absent' : Number(took[1]) >= setup.narrowSec ? 'shown' : 'wrong';
  }
  const outcome: WaitOutcome = {
    exits,
    exit,
    waited,
    noticed: setup.server !== 'ends' ? 'n/a' : at('E9') - serverEnd <= NOTICE_SEC ? 'prompt' : 'late',
    wideInWait: control ? 'n/a' : inWait.some((look) => look.name === 'wide') ? 'some' : 'none',
    lookTook,
    server: alive(serverPid()) ? 'running' : 'gone',
    refusedStop: stderr.includes(`port ${port} is listened on by '${process.pid}'`),
  };
  if (JSON.stringify(outcome) !== JSON.stringify(waitOracle(row))) {
    process.stderr.write(`[wait-listen-4923] ${name}: up's stderr:\n${stderr}\nmarks: ${JSON.stringify(all)}\nlooks: ${JSON.stringify(seen)}\n`);
  }
  return outcome;
}

describe.skipIf(!HAS_TOOLS)('run-server.sh up --wait-listen: a limit by the clock, looks at its own server only (#4953)', () => {
  defineTableTest<WaitOutcome>({
    name: 'run-server.sh up --wait-listen: what the server does × how slow each form of the look is',
    axes: { row: { values: ROW_VALUES, neutral: 'listens-wide-slow' } },
    oracle: waitOracle,
    run: waitRow,
  });

  it('the rows passed every way out of the wait and every cell of form × server that can be reached', (ctx) => {
    if (observed.length < ROW_VALUES.length) {
      ctx.skip();
      return;
    }
    expect(WAYS_OUT.filter((way) => !observed.some((o) => o.exits.split('>').includes(way)))).toEqual([]);
    const cells = FORMS.flatMap((form) => SERVERS.map((server) => ({ form, server })));
    expect(Object.keys(LOOK_CELLS)).toHaveLength(cells.length);
    for (const { form, server } of cells) {
      const cell = LOOK_CELLS[`${form} ${server}`];
      const did = observed.filter((o) => ROW_SETUPS[o.row].server === server && o.forms.includes(form)).map((o) => o.row);
      expect(did.sort(), `${form} ${server}`).toEqual('rows' in cell ? [...cell.rows].sort() : []);
    }
  });
});
