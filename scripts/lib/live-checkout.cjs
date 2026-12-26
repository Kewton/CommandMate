/**
 * Is a production server running from this checkout? (Issue #4572)
 *
 * `next build` replaces the `.next` that a running `node dist/server/server.js` serves from, and every
 * open screen breaks. So the build is refused while one runs: by `next.config.js` in the build phase
 * ({@link assertBuildAllowed}), and before anything is stopped or written by
 * `scripts/check-live-checkout.sh` ({@link runCheck}), which build-and-start.sh and /rebuild call.
 *
 * This file only reads. It never stops, removes or writes anything (`kill` sends signal 0 only).
 *
 * `owner <pid>...` ({@link runOwner}) is a second question with the same reading of a process: does it run
 * from this checkout? stop.sh and stop-server.sh ask it before every signal (Issue #4919).
 *
 * A production server is a process whose `args` start with a `node` and whose script — the first word
 * after node's own options and their values — is `dist/server/server.js`, relative or absolute, and
 * whose cwd is this checkout (equal real paths, never a prefix). `comm` is not read: macOS cuts it.
 *
 * | seen | result |
 * |---|---|
 * | no such process | clear |
 * | one or more | refused, "in use" |
 * | one whose cwd cannot be read, still alive | refused, "could not be ruled out" |
 * | there is no `ps` | clear, one warning line |
 * | `ps` cannot be run (a sandbox) | ask `lsof` and logs/server.pid; any match is "could not be ruled out" |
 * | neither can be read | refused; the set is the word `unverified` |
 *
 * Not seen: `NODE_ENV=production npx tsx server.ts`, PM2's cluster mode, a server outside the container
 * that builds, and on macOS, where `ps` joins the words with spaces, a node whose own path holds a space
 * or, after node's options, an absolute script whose path holds one. Also not seen on macOS: a server.js
 * of another place, given by an absolute path that holds a space, with this checkout as its cwd (the
 * first version of this check missed it too). Nor a server that another start
 * brings up from this checkout after the check: two starts at once are not serialised (build-and-start.sh
 * lists what that leaves).
 */

'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { isMainThread } = require('node:worker_threads');

const SERVER_SCRIPT = 'dist/server/server.js';
/** The caller's "yes, over these": equal to the set of PIDs in the refusal, or it does nothing. */
const OVERRIDE_ENV = 'CM_BUILD_OVER_LIVE_PID';
/**
 * `<pid>@<start>:<checkout>` of the build that passed: Next loads the config again in its child processes.
 * The start tells the build from a later process with the same PID.
 */
const PASSED_ENV = 'CM_LIVE_CHECKOUT_PASSED';
/**
 * The PIDs whose accepted override was told about. Each check that accepts one hands it on (runCheck on
 * stdout, a build to its child processes), so one start says the line once, whichever check is the first.
 */
const TOLD_ENV = 'CM_LIVE_CHECKOUT_TOLD';
/** The value of the set when not one PID could be named. */
const UNVERIFIED = 'unverified';
const READ_TIMEOUT_MS = 10_000;
const POLL_MS = 100;

/** What this file reads the machine with; a test replaces any of it. */
function realIo() {
  return {
    platform: process.platform,
    env: process.env,
    pid: process.pid,
    ppid: process.ppid,
    isMainThread,
    run(command, args, env = {}) {
      const out = spawnSync(command, args, {
        encoding: 'utf8',
        env: { ...process.env, LC_ALL: 'C', ...env },
        maxBuffer: 64 * 1024 * 1024,
        timeout: READ_TIMEOUT_MS,
      });
      return { errorCode: out.error ? (out.error.code ?? 'UNKNOWN') : null, status: out.status, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
    },
    readdir: (dir) => fs.readdirSync(dir),
    readFile: (file) => fs.readFileSync(file, 'utf8'),
    readlink: (file) => fs.readlinkSync(file),
    realpath: (file) => fs.realpathSync.native(file),
    kill: (pid) => process.kill(pid, 0),
    sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    warn: (line) => process.stderr.write(`${line}\n`),
    print: (line) => process.stdout.write(`${line}\n`),
  };
}

const withIo = (io) => ({ ...realIo(), ...io });

function realPathOf(io, file) {
  try {
    return io.realpath(file);
  } catch {
    return file;
  }
}

/** ESRCH is gone; EPERM (another user's, or a sandbox) is alive. */
function isAlive(io, pid) {
  try {
    io.kill(pid);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

// ---------------------------------------------------------------------------
// The shape of a production server
// ---------------------------------------------------------------------------

const isServerScript = (word) => word === SERVER_SCRIPT || word.endsWith(`/${SERVER_SCRIPT}`);

/**
 * Whether the script `node` runs is the server. Which options take the next word is known in one place,
 * heavy-runs.mjs's table, so it is asked rather than copied: a place is the script's exactly when a
 * heavy script put there makes a run of words that were not one before.
 *
 * @returns {boolean | null} null when options are there and that table could not be loaded
 */
function runsServer(words) {
  if (words.length === 0 || path.posix.basename(words[0]) !== 'node') return false;
  if (!words.some((word, i) => i > 0 && isServerScript(word))) return false;
  if (!words[1].startsWith('-')) return isServerScript(words[1]);
  let isHeavyRow;
  try {
    // An ES module: require() loads it on Node 22.12 and later. Before that it throws, and a server
    // started with options is refused as "could not be ruled out"; one without options never gets here.
    ({ isHeavyRow } = require('../orchestrate/heavy-runs.mjs'));
  } catch {
    return null;
  }
  const isRun = (list) => isHeavyRow({ comm: 'node', args: list.map((word) => word.replace(/\s/g, '_')).join(' ') });
  return words.some((word, i) => {
    if (i === 0 || !isServerScript(word)) return false;
    const before = words.slice(0, i);
    return !isRun(before) && isRun([...before, 'precheck.mjs']);
  });
}

/**
 * A `ps` line whose words were cut inside this checkout's own path: `node /a b/dist/server/server.js`.
 * What follows `node` is one path only if it is this checkout's script; anything else is a script and
 * its arguments. (A counted server's cwd is this checkout, so this is its cwd's script too.)
 */
function runsServerOf(io, checkout, { words, line }) {
  if (line === undefined || path.posix.basename(words[0]) !== 'node') return false;
  const script = line.slice(words[0].length).trim();
  const suffix = `/${SERVER_SCRIPT}`;
  return script.startsWith('/') && script.endsWith(suffix) && realPathOf(io, script.slice(0, -suffix.length)) === checkout;
}

// ---------------------------------------------------------------------------
// Reading the machine
// ---------------------------------------------------------------------------

/** Linux: `/proc`, which needs no `ps`. null when it cannot be read. */
function rowsFromProc(io) {
  let names;
  try {
    names = io.readdir('/proc').filter((name) => /^\d+$/.test(name));
  } catch {
    return null;
  }
  if (names.length === 0) return null;
  const rows = [];
  for (const name of names) {
    try {
      rows.push({ pid: Number(name), words: io.readFile(`/proc/${name}/cmdline`).split('\0').filter(Boolean) });
    } catch {
      // It ended since the listing.
    }
  }
  return rows;
}

/** @returns {{ rows: { pid: number, words: string[], line?: string }[] } | { missing: true } | { failed: string }} */
function readProcesses(io) {
  const proc = io.platform === 'linux' ? rowsFromProc(io) : null;
  if (proc) return { rows: proc };
  const out = io.run('ps', ['-axww', '-o', 'pid=,args=']);
  if (out.errorCode === 'ENOENT') return { missing: true };
  if (out.errorCode) return { failed: `ps: ${out.errorCode}` };
  if (out.status !== 0) return { failed: `ps: exit ${out.status}` };
  const rows = [];
  for (const line of out.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (match) rows.push({ pid: Number(match[1]), words: match[2].trim().split(/\s+/), line: match[2].trim() });
  }
  return rows.length > 0 ? { rows } : { failed: 'ps: no output' };
}

/** `lsof` writes a byte it does not print as `\xNN`, and a backslash as two. */
function decodeLsofName(name) {
  const parts = name.split(/(\\x[0-9a-f]{2}|\\\\)/);
  return Buffer.concat(
    parts.map((part) => {
      if (part === '\\\\') return Buffer.from('\\');
      return /^\\x[0-9a-f]{2}$/.test(part) ? Buffer.from(part.slice(2), 'hex') : Buffer.from(part);
    }),
  ).toString('utf8');
}

/**
 * One `lsof -F` read. It exits 1 both when nothing matched and when it failed, so what tells them apart
 * is stderr.
 *
 * @returns {Map<number, Record<string, string>> | null} by PID, the last value of each field; null when unreadable
 */
function readLsof(io, args) {
  const out = io.run('lsof', ['-w', ...args]);
  if (out.errorCode || (out.status !== 0 && out.status !== 1) || out.stderr.trim() !== '') return null;
  const found = new Map();
  let fields = {};
  for (const line of out.stdout.split('\n')) {
    if (line.startsWith('p')) {
      fields = {};
      found.set(Number(line.slice(1)), fields);
    } else if (line !== '') {
      fields[line[0]] = line.slice(1);
    }
  }
  return found;
}

/** @returns {Map<number, string> | null} the cwd of each PID that shows one; null when nothing could be read */
function readCwds(io, pids) {
  if (pids.length === 0) return new Map();
  const cwds = new Map();
  if (io.platform === 'linux') {
    for (const pid of pids) {
      try {
        cwds.set(pid, io.readlink(`/proc/${pid}/cwd`));
      } catch {
        // Not ours to read, or it ended: the caller asks whether it is alive.
      }
    }
    return cwds;
  }
  const found = readLsof(io, ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fpn']);
  if (!found) return null;
  for (const [pid, fields] of found) {
    if (fields.n?.startsWith('/')) cwds.set(pid, decodeLsofName(fields.n));
  }
  return cwds;
}

// ---------------------------------------------------------------------------
// The judgement
// ---------------------------------------------------------------------------

const clear = (warning = null) => ({ state: 'clear', pids: [], confirmed: false, reason: null, warning });

function refusedOrClear(pids, confirmed, reason) {
  if (pids.length === 0) return clear();
  return { state: 'refused', pids: [...pids].sort((a, b) => a - b), confirmed, reason, warning: null };
}

/** `ps` is there but cannot be run: the node listeners, and the PID build-and-start.sh wrote down. */
function judgeWithoutPs(io, checkout, exceptPids, psFailure) {
  const blind = { state: 'refused', pids: [], confirmed: false, reason: `${psFailure}, and lsof could not be read`, warning: null };
  const listeners = readLsof(io, ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpc']);
  if (!listeners) return blind;
  // Linux names a newer node's main thread "node-MainThread".
  const nodes = [...listeners].filter(([, fields]) => /^node(?:-|$)/.test(fields.c ?? '')).map(([pid]) => pid);
  let written = null;
  try {
    const first = /^(\d+)\s*(?:\n|$)/.exec(io.readFile(path.join(checkout, 'logs/server.pid')));
    if (first && Number(first[1]) > 1 && isAlive(io, Number(first[1]))) written = Number(first[1]);
  } catch {
    // No PID file.
  }
  const candidates = [...new Set(written === null ? nodes : [...nodes, written])].filter((pid) => !exceptPids.includes(pid));
  const cwds = readCwds(io, candidates);
  if (!cwds) return blind;
  const here = candidates.filter((pid) => {
    const cwd = cwds.get(pid);
    return cwd === undefined ? pid === written && isAlive(io, pid) : realPathOf(io, cwd) === checkout;
  });
  return refusedOrClear(here, false, psFailure);
}

/**
 * @param {{ checkout: string, exceptPids?: number[], io?: object }} input
 * @returns {{ state: 'clear' | 'refused', pids: number[], confirmed: boolean, reason: string | null, warning: string | null }}
 */
function judge({ checkout: dir, exceptPids = [], io: overrides }) {
  const io = withIo(overrides);
  const checkout = realPathOf(io, dir);
  const table = readProcesses(io);
  if (table.missing) {
    return clear(`WARNING: ps was not found, so a production server using this checkout was not looked for (${checkout}).`);
  }
  if (table.failed) return judgeWithoutPs(io, checkout, exceptPids, table.failed);

  const rows = table.rows.filter((row) => !exceptPids.includes(row.pid));
  const shapes = new Map(rows.map((row) => [row.pid, runsServerOf(io, checkout, row) || runsServer(row.words)]));
  const candidates = [...shapes].filter(([, shape]) => shape !== false).map(([pid]) => pid);
  const cwds = readCwds(io, candidates) ?? new Map();
  const here = candidates.filter((pid) => {
    const cwd = cwds.get(pid);
    // Between the two reads it may have ended: only one that is still alive counts.
    return cwd === undefined ? isAlive(io, pid) : realPathOf(io, cwd) === checkout;
  });
  const confirmed = here.some((pid) => cwds.has(pid) && shapes.get(pid) === true);
  const reason = here.every((pid) => cwds.has(pid)) ? "node's options could not be read" : 'its working directory could not be read';
  return refusedOrClear(here, confirmed, reason);
}

const nameSet = (judgement) => (judgement.pids.length > 0 ? judgement.pids.map(String) : [UNVERIFIED]);

function refusalText(judgement, checkout) {
  const pids = nameSet(judgement).join(',');
  const head = judgement.confirmed
    ? `This checkout is in use by a running production server (PID ${pids}, ${checkout}).`
    : `A production server using this checkout could not be ruled out (${judgement.reason}; PID ${pids}, ${checkout}).`;
  return `ERROR: ${head} Next.js was not started, because it would replace the files that server is serving.`;
}

/** Whether the variable names exactly the PIDs seen now. */
function namesExactly(io, variable, judgement) {
  const given = new Set((io.env[variable] ?? '').split(',').map((word) => word.trim()));
  const seen = nameSet(judgement);
  return given.size === seen.length && seen.every((name) => given.has(name));
}

const isOverridden = (io, judgement) => namesExactly(io, OVERRIDE_ENV, judgement);

/**
 * @returns {string | null} the refusal, or null to go on, having said what there is to say. An override
 *   that was accepted is then in `io.env[TOLD_ENV]`.
 */
function settle(io, judgement, checkout) {
  if (judgement.warning) io.warn(judgement.warning);
  if (judgement.state === 'clear') return null;
  if (!isOverridden(io, judgement)) return refusalText(judgement, checkout);
  if (namesExactly(io, TOLD_ENV, judgement)) return null;
  const names = nameSet(judgement).join(',');
  io.warn(`WARNING: ${OVERRIDE_ENV}=${names} was given, so this goes on over a server using this checkout (${checkout}).`);
  io.env[TOLD_ENV] = names;
  return null;
}

// ---------------------------------------------------------------------------
// The entry of next.config.js
// ---------------------------------------------------------------------------

function parentOf(io, pid) {
  if (io.platform === 'linux') {
    try {
      return Number(/^PPid:\s*(\d+)/m.exec(io.readFile(`/proc/${pid}/status`))?.[1]);
    } catch {
      return NaN;
    }
  }
  const out = io.run('ps', ['-o', 'ppid=', '-p', String(pid)]);
  return out.errorCode || out.status !== 0 ? NaN : Number(out.stdout.trim());
}

/** When a process began, as the machine writes it; null when that cannot be read. */
function startOf(io, pid) {
  if (io.platform === 'linux') {
    try {
      // Field 22. The second, the name in parentheses, may hold spaces and parentheses itself.
      return io.readFile(`/proc/${pid}/stat`).replace(/^.*\)\s+/s, '').split(/\s+/)[19] || null;
    } catch {
      return null;
    }
  }
  const out = io.run('ps', ['-o', 'lstart=', '-p', String(pid)]);
  return out.errorCode || out.status !== 0 ? null : out.stdout.trim().replace(/\s+/g, ' ') || null;
}

function isAncestor(io, ancestor) {
  const seen = new Set();
  for (let pid = io.ppid; pid > 0 && !seen.has(pid); pid = parentOf(io, pid)) {
    if (pid === ancestor) return true;
    seen.add(pid);
  }
  return false;
}

/** The mark this very process left: a PID alone could be an ended build's, used again. */
let passedHere = null;

/** Whether the build this process belongs to has passed. A mark from anywhere else means checking again. */
function hasPassed(io, checkout) {
  const mark = io.env[PASSED_ENV];
  const match = /^(\d+)@([^/]*):(\/.*)$/s.exec(mark ?? '');
  if (!match || match[3] !== checkout) return false;
  const pid = Number(match[1]);
  if (pid === io.pid && mark === passedHere) return true;
  const mayBeOurs = pid === io.pid ? !io.isMainThread : isAncestor(io, pid);
  // A start that could not be read, then or now, proves nothing.
  return mayBeOurs && match[2] !== '' && match[2] === startOf(io, pid);
}

/**
 * Throws the refusal when a production server runs from `dir`. Once per build: having passed is handed
 * down to the build's child processes through the environment.
 */
function assertBuildAllowed(dir, overrides) {
  const io = withIo(overrides);
  const checkout = realPathOf(io, dir);
  if (hasPassed(io, checkout)) return;
  const refusal = settle(io, judge({ checkout, io }), checkout);
  if (refusal) throw new Error(refusal);
  passedHere = `${io.pid}@${startOf(io, io.pid) ?? ''}:${checkout}`;
  io.env[PASSED_ENV] = passedHere;
}

// ---------------------------------------------------------------------------
// The entry of scripts/check-live-checkout.sh
// ---------------------------------------------------------------------------

const USAGE = 'usage: node scripts/lib/live-checkout.cjs check [--checkout <dir>] [--except-pids <pid,...>] [--wait <seconds>]';

/**
 * Prints the PIDs of an override told about, by this check or (`CM_LIVE_CHECKOUT_TOLD`) before it.
 *
 * @returns {number} 0 to go on, 1 refused, 2 usage. With `--wait` the servers found get that long to
 *   exit first: one that was just stopped is still there for a moment (Issue #2488).
 */
function runCheck(argv, overrides) {
  const io = withIo(overrides);
  const options = { '--checkout': path.resolve(__dirname, '../..'), '--except-pids': '', '--wait': '0' };
  const [command, ...rest] = argv;
  const known = rest.every((word, i) => i % 2 === 1 || Object.hasOwn(options, word));
  if (command !== 'check' || rest.length % 2 !== 0 || !known) {
    io.warn(USAGE);
    return 2;
  }
  for (let i = 0; i < rest.length; i += 2) options[rest[i]] = rest[i + 1];
  if (!/^\d+$/.test(options['--wait']) || !/^[\d,]*$/.test(options['--except-pids'])) {
    io.warn(USAGE);
    return 2;
  }

  const checkout = realPathOf(io, options['--checkout']);
  const exceptPids = options['--except-pids'].split(',').filter(Boolean).map(Number);
  const waitSeconds = Number(options['--wait']);
  let judgement = judge({ checkout, exceptPids, io });
  if (waitSeconds > 0 && judgement.pids.length > 0 && !isOverridden(io, judgement)) {
    io.warn(`A server using this checkout (PID ${judgement.pids.join(',')}) is still there, waiting up to ${waitSeconds}s for it to exit...`);
    const deadline = Date.now() + waitSeconds * 1000;
    while (Date.now() < deadline && judgement.pids.some((pid) => isAlive(io, pid))) io.sleep(POLL_MS);
    judgement = judge({ checkout, exceptPids, io });
  }
  const refusal = settle(io, judgement, checkout);
  if (refusal) {
    io.warn(refusal);
    return 1;
  }
  if (io.env[TOLD_ENV]) io.print(io.env[TOLD_ENV]);
  return 0;
}

// ---------------------------------------------------------------------------
// The entry of the stop scripts (Issue #4919)
// ---------------------------------------------------------------------------

const OWNER_USAGE = 'usage: node scripts/lib/live-checkout.cjs owner [--checkout <dir>] <pid>...';
/** The unit of field 22 of `/proc/<pid>/stat` as every program is shown it. */
const TICKS_PER_SECOND = 100;

/**
 * When each process began: `token` to tell it from a later process with the same PID, `seconds` since the
 * epoch to compare with a file. `ended` is one that only waits for its parent to collect it.
 *
 * @returns {Map<number, { token: string, seconds: number, ended: boolean }>} without the PIDs that cannot be read
 */
function readStarts(io, pids) {
  const found = new Map();
  if (io.platform === 'linux') {
    for (const pid of pids) {
      try {
        const boot = Number(/^btime (\d+)$/m.exec(io.readFile('/proc/stat'))[1]);
        const fields = io.readFile(`/proc/${pid}/stat`).replace(/^.*\)\s+/s, '').split(/\s+/);
        const seconds = boot + Math.floor(Number(fields[19]) / TICKS_PER_SECOND);
        if (Number.isFinite(seconds)) found.set(pid, { token: fields[19], seconds, ended: /^[ZX]/.test(fields[0]) });
      } catch {
        // It ended, or it is not ours to read: the caller asks whether it is alive.
      }
    }
    return found;
  }
  const out = io.run('ps', ['-o', 'pid=,stat=,lstart=', '-p', pids.join(',')], { TZ: 'UTC' });
  if (out.errorCode) return found;
  for (const line of out.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    const seconds = match ? Date.parse(`${match[3]} UTC`) / 1000 : NaN;
    if (Number.isFinite(seconds)) found.set(Number(match[1]), { token: String(seconds), seconds, ended: match[2].startsWith('Z') });
  }
  return found;
}

/**
 * Whether each process runs from `checkout`: its cwd is that directory, by equal real paths, never a prefix.
 * The start is read before the cwd, so a number that is used again in between shows at the next look.
 *
 * @param {{ checkout: string, pids: number[], io?: object }} input
 * @returns {{ pid: number, start: string | null, seconds: number | null, verdict: 'own' | 'other' | 'unreadable' | 'gone', detail: string }[]}
 */
function judgeOwners({ checkout: dir, pids, io: overrides }) {
  const io = withIo(overrides);
  const starts = readStarts(io, pids);
  const cwds = readCwds(io, pids) ?? new Map();
  let checkout = null;
  try {
    checkout = io.realpath(dir);
  } catch {
    // Every process is then "unreadable".
  }
  return pids.map((pid) => {
    const start = starts.get(pid);
    const cwd = cwds.get(pid);
    const answer = (verdict, detail = '') => ({ pid, start: start?.token ?? null, seconds: start?.seconds ?? null, verdict, detail });
    if (start?.ended || !isAlive(io, pid)) return answer('gone');
    // One that is just ending loses its cwd a moment before it is gone.
    for (let look = 0; look < 5 && (!start || cwd === undefined); look += 1) {
      if (look > 0) io.sleep(POLL_MS);
      if (readStarts(io, [pid]).get(pid)?.ended || !isAlive(io, pid)) return answer('gone');
    }
    if (!start) return answer('unreadable', 'its start time could not be read');
    if (cwd === undefined) return answer('unreadable', 'its working directory could not be read');
    if (checkout === null) return answer('unreadable', `${dir} could not be resolved`);
    return realPathOf(io, cwd) === checkout ? answer('own') : answer('other', cwd);
  });
}

/** One line per PID, tabs between: pid, start, start in seconds, verdict, detail. `-` is nothing. */
function runOwner(argv, overrides) {
  const io = withIo(overrides);
  const [, ...rest] = argv;
  const checkout = rest[0] === '--checkout' ? rest.splice(0, 2)[1] : path.resolve(__dirname, '../..');
  if (!checkout || rest.length === 0 || !rest.every((word) => /^[1-9]\d{0,9}$/.test(word))) {
    io.warn(OWNER_USAGE);
    return 2;
  }
  for (const { pid, start, seconds, verdict, detail } of judgeOwners({ checkout, pids: rest.map(Number), io })) {
    // eslint-disable-next-line no-control-regex
    io.print([pid, start ?? '-', seconds ?? '-', verdict, detail.replace(/[\x00-\x1f\x7f]/g, '?') || '-'].join('\t'));
  }
  return 0;
}

module.exports = { judge, judgeOwners, assertBuildAllowed, runCheck, runOwner };

if (require.main === module) {
  const argv = process.argv.slice(2);
  process.exitCode = argv[0] === 'owner' ? runOwner(argv) : runCheck(argv);
}
