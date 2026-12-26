/**
 * Issue #4572 (PR-2): a build is refused while a production server runs from this checkout.
 *
 * The tables below are the spec's (what a production server looks like, and what each thing seen
 * leads to), written by hand and fed to the judgement through its injected reader. One row runs a real
 * node process with nothing injected, and the `next.config.js` rows load a copy of the real file in a
 * child process — `next build` itself is never run.
 *
 * @vitest-environment node
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const requireRepo = createRequire(path.join(REPO_ROOT, 'package.json'));

interface RunOutcome {
  errorCode: string | null;
  status: number | null;
  stdout: string;
  stderr: string;
}

interface Judgement {
  state: 'clear' | 'refused';
  pids: number[];
  confirmed: boolean;
  warning: string | null;
}

interface LiveCheckout {
  judge(input: { checkout: string; exceptPids?: number[]; io?: object }): Judgement;
  assertBuildAllowed(dir: string, io?: object): void;
  runCheck(argv: string[], io?: object): number;
  runOwner(argv: string[], io?: object): number;
}

/** Loaded anew each time: the module remembers that this process passed. */
function live(): LiveCheckout {
  const file = requireRepo.resolve('./scripts/lib/live-checkout.cjs');
  delete requireRepo.cache[file];
  return requireRepo(file) as LiveCheckout;
}

const tempDirs: string[] = [];
const children: ChildProcess[] = [];

function makeTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'live-checkout-4572-')));
  tempDirs.push(dir);
  return dir;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = once(child, 'exit');
  child.kill('SIGKILL');
  await gone;
}

afterEach(async () => {
  for (const child of children.splice(0)) await stopChild(child);
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// =============================================================================
// The injected reader
// =============================================================================

const HERE = '/work/checkout';
const ELSEWHERE = '/work/other';

/** What reading a process's cwd gives: a path, or one of the two ways it is not readable. */
type Cwd = string | 'UNREADABLE' | 'DEAD';

interface World {
  platform?: 'darwin' | 'linux';
  /** `pid -> args` for `ps`, or how `ps` fails. */
  ps?: Record<number, string> | Partial<RunOutcome>;
  psFails?: boolean;
  cwd?: Record<number, Cwd>;
  /** `pid -> command` of the TCP listeners. */
  listeners?: Record<number, string>;
  /** Replaces every `lsof` answer. */
  lsof?: Partial<RunOutcome>;
  pidFile?: string;
  kill?: Record<number, 'EPERM' | 'ESRCH'>;
  env?: Record<string, string>;
  realpath?: Record<string, string>;
  pid?: number;
  ppid?: number;
  /** When each process began, where it is not `START`; null when that cannot be read. */
  starts?: Record<number, number | null>;
}

/** The minute (`ps`) or the tick (`/proc`) at which the processes of these tests began. */
const START = 10;

const outcome = (partial: Partial<RunOutcome>): RunOutcome => ({
  errorCode: null,
  status: 0,
  stdout: '',
  stderr: '',
  ...partial,
});

const errno = (code: string): Error => Object.assign(new Error(code), { code });

function fakeIo(world: World): { io: object; lines: string[]; calls: string[] } {
  const lines: string[] = [];
  const calls: string[] = [];
  const cwd = world.cwd ?? {};
  const cwdRows = (pids: number[]): string =>
    pids
      .filter((pid) => cwd[pid] !== undefined && cwd[pid] !== 'UNREADABLE' && cwd[pid] !== 'DEAD')
      .map((pid) => `p${pid}\nfcwd\nn${cwd[pid]}\n`)
      .join('');
  const rows = (world.psFails ? {} : (world.ps ?? {})) as Record<number, string>;
  const startOf = (pid: number): number | null => (world.starts?.[pid] === undefined ? START : world.starts[pid]);
  const parents: Record<string, string> = { 900: '800', 800: '700', 700: '1' };
  const io = {
    platform: world.platform ?? 'darwin',
    env: world.env ?? {},
    pid: world.pid ?? 900,
    ppid: world.ppid ?? 800,
    isMainThread: true,
    run(command: string, args: string[]): RunOutcome {
      calls.push(command);
      if (command === 'ps') {
        if (world.psFails) return outcome(world.ps as Partial<RunOutcome>);
        if (args.includes('lstart=')) {
          const start = startOf(Number(args[args.indexOf('-p') + 1]));
          return outcome(start === null ? { status: 1 } : { stdout: `Tue Dec 22 09:${start}:00 2026    \n` });
        }
        if (args.includes('ppid=')) return outcome({ stdout: `  ${parents[args[args.indexOf('-p') + 1]] ?? '0'}\n` });
        const own = '1 /sbin/launchd\n';
        return outcome({ stdout: own + Object.entries(rows).map(([pid, text]) => `  ${pid} ${text}\n`).join('') });
      }
      if (command !== 'lsof') throw new Error(`unexpected command ${command}`);
      if (world.lsof) return outcome(world.lsof);
      if (args.includes('-iTCP')) {
        const found = Object.entries(world.listeners ?? {});
        return outcome({
          status: found.length === 0 ? 1 : 0,
          stdout: found.map(([pid, name]) => `p${pid}\nc${name}\nf12\n`).join(''),
        });
      }
      const wanted = args[args.indexOf('-p') + 1].split(',').map(Number);
      const text = cwdRows(wanted);
      return outcome({ status: text === '' ? 1 : 0, stdout: text });
    },
    readdir(dir: string): string[] {
      if (dir !== '/proc') throw errno('ENOENT');
      return ['self', 'version', '1', ...Object.keys(rows)];
    },
    readFile(file: string): string {
      const proc = /^\/proc\/(\d+)\/cmdline$/.exec(file);
      if (proc) return (rows[Number(proc[1])] ?? '/sbin/init').split(' ').join('\0') + '\0';
      const own = /^\/proc\/(\d+)\/(stat|status)$/.exec(file);
      if (own && own[2] === 'status') return `Name:\tnode\nPPid:\t${parents[own[1]] ?? '0'}\n`;
      // The name in parentheses may itself hold spaces and a parenthesis; field 22 is the start.
      if (own && startOf(Number(own[1])) !== null) return `${own[1]} (a) b) S ${Array.from({ length: 18 }, (_, i) => i).join(' ')} ${startOf(Number(own[1]))} 5 6\n`;
      if (file === `${HERE}/logs/server.pid` && world.pidFile !== undefined) return world.pidFile;
      throw errno('ENOENT');
    },
    readlink(file: string): string {
      const pid = Number(/^\/proc\/(\d+)\/cwd$/.exec(file)?.[1]);
      const value = cwd[pid];
      if (value === undefined || value === 'UNREADABLE') throw errno('EACCES');
      if (value === 'DEAD') throw errno('ENOENT');
      return value;
    },
    realpath: (value: string): string => world.realpath?.[value] ?? value,
    kill(pid: number): void {
      const code = world.kill?.[pid] ?? (cwd[pid] === 'DEAD' ? 'ESRCH' : undefined);
      if (code) throw errno(code);
    },
    warn: (line: string): void => void lines.push(line),
  };
  return { io, lines, calls };
}

const pidsSeen = (world: World, checkout = HERE): number[] =>
  live().judge({ checkout, io: fakeIo(world).io }).pids;

// =============================================================================
// Shape
// =============================================================================

const SHAPES: { label: string; args: string; counted: boolean }[] = [
  { label: 'relative path', args: 'node dist/server/server.js', counted: true },
  { label: 'absolute script', args: `node ${HERE}/dist/server/server.js`, counted: true },
  { label: 'absolute node (ps cuts its comm, C1)', args: '/opt/homebrew/Cellar/node/24.1.0/bin/node dist/server/server.js', counted: true },
  { label: 'an option holding its value', args: 'node --max-old-space-size=4096 dist/server/server.js', counted: true },
  { label: 'an option taking the next word', args: 'node -r x dist/server/server.js', counted: true },
  { label: 'the end-of-options mark', args: 'node --enable-source-maps -- dist/server/server.js', counted: true },
  { label: 'npm start', args: 'npm start', counted: false },
  { label: 'sh -c, the npm child on Linux', args: 'sh -c NODE_ENV=production node dist/server/server.js', counted: false },
  { label: 'zsh with the name in its string', args: 'zsh -c echo node dist/server/server.js', counted: false },
  { label: 'grep for the name', args: 'grep dist/server/server.js', counted: false },
  { label: 'node -e with the name in its string', args: 'node -e x dist/server/server.js', counted: false },
  { label: 'another script given the name', args: 'node send.mjs dist/server/server.js', counted: false },
  { label: 'another script after an option without a value', args: 'node --inspect send.mjs dist/server/server.js', counted: false },
  { label: 'precheck.mjs given the name', args: 'node --inspect precheck.mjs dist/server/server.js', counted: false },
  { label: 'vitest given the name', args: 'node --inspect vitest dist/server/server.js', counted: false },
  { label: 'the name as an option value', args: 'node -r dist/server/server.js other.js', counted: false },
  { label: 'server.ts through tsx', args: 'node --require tsx/preflight.cjs server.ts', counted: false },
  { label: 'a longer directory name', args: 'node mydist/server/server.js', counted: false },
];

describe('Issue #4572 PR-2: what counts as a production server', () => {
  describe.each(['darwin', 'linux'] as const)('%s', (platform) => {
    it.each(SHAPES)('$label -> $counted', ({ args, counted }) => {
      expect(pidsSeen({ platform, ps: { 41: args }, cwd: { 41: HERE } })).toEqual(counted ? [41] : []);
    });

    it('counts the parent sh and the child node as one server', () => {
      const ps = { 40: 'npm start', 41: 'sh -c NODE_ENV=production node dist/server/server.js', 42: 'node dist/server/server.js' };
      expect(pidsSeen({ platform, ps, cwd: { 40: HERE, 41: HERE, 42: HERE } })).toEqual([42]);
    });

    it.each([
      ['another checkout', ELSEWHERE],
      ['a neighbour whose name only starts the same', `${HERE}-pr2`],
      ['a directory inside the checkout', `${HERE}/sub`],
    ])('does not count %s', (_label, cwd) => {
      expect(pidsSeen({ platform, ps: { 41: 'node dist/server/server.js' }, cwd: { 41: cwd } })).toEqual([]);
    });

    it('compares real paths when the checkout is a symlink', () => {
      const world = { platform, ps: { 41: 'node dist/server/server.js' }, cwd: { 41: HERE }, realpath: { '/link': HERE } };
      expect(pidsSeen(world, '/link')).toEqual([41]);
    });
  });

  it('reads a cwd lsof escaped (LC_ALL=C)', () => {
    const cwd = '/work/\\xe6\\x97\\xa5\\\\x';
    expect(pidsSeen({ ps: { 41: 'node dist/server/server.js' }, cwd: { 41: cwd } }, '/work/日\\x')).toEqual([41]);
  });
});

// =============================================================================
// Judgement
// =============================================================================

const SERVER = 'node dist/server/server.js';
const PS_DENIED = { psFails: true, ps: { status: 126, stderr: 'ps: Operation not permitted' } } as const;

interface VerdictRow {
  label: string;
  world: World;
  pids: number[];
  refused?: 'in use' | 'could not be ruled out';
  value?: string;
}

const VERDICTS: VerdictRow[] = [
  { label: '1: no production server', world: { ps: { 41: SERVER }, cwd: { 41: ELSEWHERE } }, pids: [] },
  { label: '1: a stale server.pid is not read when ps works', world: { ps: {}, pidFile: '77\n', cwd: { 77: HERE } }, pids: [] },
  { label: '2: one', world: { ps: { 41: SERVER }, cwd: { 41: HERE } }, pids: [41], refused: 'in use' },
  { label: '2: two', world: { ps: { 42: SERVER, 41: SERVER }, cwd: { 41: HERE, 42: HERE } }, pids: [41, 42], refused: 'in use' },
  { label: '3: cwd unreadable, alive', world: { ps: { 41: SERVER }, cwd: { 41: 'UNREADABLE' } }, pids: [41], refused: 'could not be ruled out' },
  { label: '3: cwd unreadable, alive by EPERM', world: { ps: { 41: SERVER }, cwd: { 41: 'UNREADABLE' }, kill: { 41: 'EPERM' } }, pids: [41], refused: 'could not be ruled out' },
  { label: '3: cwd unreadable because it ended', world: { ps: { 41: SERVER }, cwd: { 41: 'DEAD' } }, pids: [] },
  { label: '5: ps denied, nothing seen (lsof exit 1, both streams empty)', world: { ...PS_DENIED }, pids: [] },
  { label: '5: ps timed out, nothing seen', world: { psFails: true, ps: { errorCode: 'ETIMEDOUT', status: null } }, pids: [] },
  { label: '5: ps not executable, nothing seen', world: { psFails: true, ps: { errorCode: 'EPERM', status: null } }, pids: [] },
  { label: '5: a node listener elsewhere', world: { ...PS_DENIED, listeners: { 41: 'node' }, cwd: { 41: ELSEWHERE } }, pids: [] },
  { label: '5: a listener here that is not node', world: { ...PS_DENIED, listeners: { 41: 'Python' }, cwd: { 41: HERE } }, pids: [] },
  { label: '6: a node listener here', world: { ...PS_DENIED, listeners: { 41: 'node' }, cwd: { 41: HERE } }, pids: [41], refused: 'could not be ruled out' },
  { label: '6: server.pid here', world: { ...PS_DENIED, pidFile: '77\n', cwd: { 77: HERE } }, pids: [77], refused: 'could not be ruled out' },
  { label: '6: server.pid alive (EPERM), cwd unreadable', world: { ...PS_DENIED, pidFile: '77\n', cwd: { 77: 'UNREADABLE' }, kill: { 77: 'EPERM' } }, pids: [77], refused: 'could not be ruled out' },
  { label: '6: server.pid ended', world: { ...PS_DENIED, pidFile: '77\n', cwd: { 77: 'DEAD' } }, pids: [] },
  { label: '7: lsof writes to stderr with exit 1', world: { ...PS_DENIED, lsof: { status: 1, stderr: 'lsof: denied' } }, pids: [], refused: 'could not be ruled out', value: 'unverified' },
  { label: '7: lsof missing', world: { ...PS_DENIED, lsof: { errorCode: 'ENOENT', status: null } }, pids: [], refused: 'could not be ruled out', value: 'unverified' },
  { label: '7: lsof timed out', world: { ...PS_DENIED, lsof: { errorCode: 'ETIMEDOUT', status: null } }, pids: [], refused: 'could not be ruled out', value: 'unverified' },
  { label: '8: server.pid names a process elsewhere', world: { ...PS_DENIED, pidFile: '77\n', cwd: { 77: ELSEWHERE } }, pids: [] },
];

function messageOf(action: () => void): string | null {
  try {
    action();
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

// `ps` joins the words with spaces, so a script path that holds one arrives cut (macOS; /proc keeps the words).
describe('Issue #4572 PR-2: a checkout whose path holds a space', () => {
  const spaced = '/Users/a b/check out';
  it.each<[string, string, boolean]>([
    ['the absolute script', `node ${spaced}/dist/server/server.js`, true],
    ['the absolute script, by an absolute node', `/opt/homebrew/bin/node ${spaced}/dist/server/server.js`, true],
    ['the relative script', 'node dist/server/server.js', true],
    ['another script given an absolute name', `node /tools/send.mjs ${spaced}/dist/server/server.js`, false],
    ['another script given the relative name', 'node /tools/send.mjs dist/server/server.js', false],
    ['a longer directory name', 'node /Users/a b/mydist/server/server.js', false],
    ['another script given ./', 'node /tools/send.mjs ./dist/server/server.js', false],
    ['another script given a name under build/', 'node /tools/report.js build/dist/server/server.js', false],
    ['another script given a name under x/', 'node /tools/report.js x/dist/server/server.js', false],
    ['esbuild given ./', `node ${spaced}/node_modules/.bin/esbuild ./dist/server/server.js`, false],
    ['a server.js of another place whose path holds a space, run from this checkout (a known miss)', 'node /Users/a b/other/dist/server/server.js', false],
  ])('%s', (_label, args, counted) => {
    expect(pidsSeen({ ps: { 41: args }, cwd: { 41: spaced } }, spaced)).toEqual(counted ? [41] : []);
  });

  it('counts the script by its real path, and one whose cwd cannot be read as not ruled out', () => {
    const args = `node ${spaced}/dist/server/server.js`;
    expect(pidsSeen({ ps: { 41: args }, cwd: { 41: '/real/check out' }, realpath: { [spaced]: '/real/check out' } }, spaced)).toEqual([41]);
    const { io } = fakeIo({ ps: { 41: args }, cwd: { 41: 'UNREADABLE' } });
    expect(live().judge({ checkout: spaced, io })).toMatchObject({ pids: [41], confirmed: false });
  });

  it.each(['./', 'build/', 'x/'])('does not count another script given %sdist/server/server.js, without a space either', (prefix) => {
    const world: World = { ps: { 41: `node /tools/report.js ${prefix}dist/server/server.js` }, cwd: { 41: HERE } };
    expect(pidsSeen(world)).toEqual([]);
    // Linux when /proc cannot be listed: ps answers there too.
    const readdir = (): string[] => {
      throw errno('EACCES');
    };
    expect(live().judge({ checkout: HERE, io: { ...fakeIo({ ...world, platform: 'linux' }).io, readdir } }).pids).toEqual([]);
  });
});

describe('Issue #4572 PR-2: the judgement table', () => {
  it.each(VERDICTS.filter((row) => row.label.startsWith('3:')))('linux $label', ({ world, pids, refused }) => {
    const { io } = fakeIo({ ...world, platform: 'linux' });
    expect(live().judge({ checkout: HERE, io })).toMatchObject({ pids, confirmed: false });
    const message = messageOf(() => live().assertBuildAllowed(HERE, io));
    if (refused) expect(message).toContain(refused);
    else expect(message).toBeNull();
  });


  it.each(VERDICTS)('$label', ({ world, pids, refused, value }) => {
    expect(live().judge({ checkout: HERE, io: fakeIo(world).io }).pids).toEqual(pids);
    const message = messageOf(() => live().assertBuildAllowed(HERE, fakeIo(world).io));
    if (!refused) {
      expect(message).toBeNull();
      return;
    }
    const names = value ?? pids.join(',');
    const tail = 'Next.js was not started, because it would replace the files that server is serving.';
    if (refused === 'in use') {
      expect(message).toBe(`ERROR: This checkout is in use by a running production server (PID ${names}, ${HERE}). ${tail}`);
    } else {
      expect(message).toMatch(/^ERROR: A production server using this checkout could not be ruled out \(.+; PID /);
      expect(message).toContain(`; PID ${names}, ${HERE}). ${tail}`);
    }
    expect(message).not.toContain('CM_BUILD_OVER_LIVE_PID');
  });

  it('4: no ps at all passes with one warning line', () => {
    const { io, lines } = fakeIo({ psFails: true, ps: { errorCode: 'ENOENT', status: null } });
    expect(messageOf(() => live().assertBuildAllowed(HERE, io))).toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^WARNING: /);
  });

  it('leaves out only the excepted servers', () => {
    const { io } = fakeIo({ ps: { 41: SERVER, 42: SERVER }, cwd: { 41: HERE, 42: HERE } });
    expect(live().judge({ checkout: HERE, exceptPids: [41], io }).pids).toEqual([42]);
    expect(live().judge({ checkout: HERE, exceptPids: [41, 42], io }).state).toBe('clear');
  });
});

// =============================================================================
// Override, and the check running once per build
// =============================================================================

describe('Issue #4572 PR-2: CM_BUILD_OVER_LIVE_PID', () => {
  const two: World = { ps: { 41: SERVER, 42: SERVER }, cwd: { 41: HERE, 42: HERE } };
  const blind: World = { ...PS_DENIED, lsof: { errorCode: 'ENOENT', status: null } };

  it.each<[string, World, string, boolean]>([
    ['equal', two, '41,42', true],
    ['another order and spaces', two, '42, 41', true],
    ['one missing', two, '41', false],
    ['one too many', two, '41,42,43', false],
    ['an old PID', two, '31,32', false],
    ['empty', two, '', false],
    ['unverified while PIDs are known', two, 'unverified', false],
    ['unverified when nothing could be read', blind, 'unverified', true],
    ['a PID when nothing could be read', blind, '41', false],
  ])('%s', (_label, world, value, passes) => {
    const { io, lines } = fakeIo({ ...world, env: { CM_BUILD_OVER_LIVE_PID: value } });
    const message = messageOf(() => live().assertBuildAllowed(HERE, io));
    expect(message === null).toBe(passes);
    expect(lines.filter((line) => line.includes('CM_BUILD_OVER_LIVE_PID'))).toHaveLength(passes ? 1 : 0);
  });

  /** The mark a build leaves when it passes as `pid`. */
  function markOf(pid: number, checkout: string, world: World = {}): string {
    const env: Record<string, string> = {};
    live().assertBuildAllowed(checkout, fakeIo({ ...world, pid, env }).io);
    return env.CM_LIVE_CHECKOUT_PASSED;
  }

  describe.each(['darwin', 'linux'] as const)('the mark, %s', (platform) => {
    it.each<[string, () => string, World, boolean]>([
      ['the parent process', () => markOf(800, HERE, { platform }), {}, true],
      ['a further ancestor', () => markOf(700, HERE, { platform }), {}, true],
      ['a process that is not an ancestor', () => markOf(555, HERE, { platform }), {}, false],
      ['the parent, for another checkout', () => markOf(800, ELSEWHERE, { platform }), {}, false],
      ['its own PID, inherited from an ended build', () => markOf(900, HERE, { platform }), {}, false],
      ['not a mark', () => 'x', {}, false],
      ['a PID without its start', () => `800:${HERE}`, {}, false],
      ['the parent, whose PID was an ended build\'s', () => markOf(800, HERE, { platform }), { starts: { 800: 20 } }, false],
      ['a further ancestor, whose PID was an ended build\'s', () => markOf(700, HERE, { platform }), { starts: { 700: 20 } }, false],
      ['the parent, its start not readable now', () => markOf(800, HERE, { platform }), { starts: { 800: null } }, false],
      ['the parent, its start never readable', () => markOf(800, HERE, { platform, starts: { 800: null } }), { starts: { 800: null } }, false],
    ])('of %s', (_label, mark, extra, trusted) => {
      const { io } = fakeIo({ ...two, platform, ...extra, env: { CM_LIVE_CHECKOUT_PASSED: mark() } });
      expect(messageOf(() => live().assertBuildAllowed(HERE, io)) === null).toBe(trusted);
    });
  });

  it('the mark of a further ancestor when ps is denied', () => {
    const { io } = fakeIo({ ...two, ...PS_DENIED, listeners: { 41: 'node' }, env: { CM_LIVE_CHECKOUT_PASSED: markOf(700, HERE) } });
    expect(messageOf(() => live().assertBuildAllowed(HERE, io))).not.toBeNull();
  });

  it('a child process that has to check again does not repeat the line (ps denied: no start to go by)', () => {
    const env = { CM_BUILD_OVER_LIVE_PID: 'unverified' };
    const build = fakeIo({ ...blind, pid: 800, ppid: 700, env });
    const child = fakeIo({ ...blind, env });
    live().assertBuildAllowed(HERE, build.io);
    live().assertBuildAllowed(HERE, child.io);
    expect([...build.lines, ...child.lines]).toHaveLength(1);
  });

  it('a worker thread trusts its own process, not an ended one with the same PID', () => {
    const judged = (starts: World['starts']): boolean => {
      const { io } = fakeIo({ ...two, starts, env: { CM_LIVE_CHECKOUT_PASSED: markOf(900, HERE) } });
      return messageOf(() => live().assertBuildAllowed(HERE, { ...io, isMainThread: false })) === null;
    };
    expect(judged({})).toBe(true);
    expect(judged({ 900: 20 })).toBe(false);
  });
});

// =============================================================================
// Real processes, nothing injected
// =============================================================================

function makeCheckout(): string {
  const dir = makeTempDir();
  for (const sub of ['dist/server', 'scripts/lib', 'scripts/orchestrate', 'src']) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
  }
  fs.writeFileSync(path.join(dir, 'dist/server/server.js'), "console.log('up'); setInterval(() => {}, 1 << 30);\n");
  for (const file of ['next.config.js', 'package.json', 'src/i18n.ts', 'scripts/orchestrate/heavy-runs.mjs', 'scripts/lib/live-checkout.cjs']) {
    if (fs.existsSync(path.join(REPO_ROOT, file))) fs.copyFileSync(path.join(REPO_ROOT, file), path.join(dir, file));
  }
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  return dir;
}

async function startServer(checkout: string, options: string[] = []): Promise<ChildProcess & { pid: number }> {
  const child = spawn(process.execPath, [...options, 'dist/server/server.js'], {
    cwd: checkout,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  await once(child.stdout!, 'data');
  return child as ChildProcess & { pid: number };
}

interface ChildResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

async function runNode(script: string, cwd: string, env: Record<string, string> = {}): Promise<ChildResult> {
  const inherited: NodeJS.ProcessEnv = { ...process.env, ...env };
  if (!('CM_LIVE_CHECKOUT_PASSED' in env)) delete inherited.CM_LIVE_CHECKOUT_PASSED;
  if (!('CM_BUILD_OVER_LIVE_PID' in env)) delete inherited.CM_BUILD_OVER_LIVE_PID;
  const child = spawn(process.execPath, ['-e', script], { cwd, env: inherited, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += String(chunk)));
  child.stderr.on('data', (chunk) => (stderr += String(chunk)));
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, stdout, stderr };
}

const loadPhase = (checkout: string, phase: string): string =>
  `const c = require(${JSON.stringify(path.join(checkout, 'next.config.js'))})(${JSON.stringify(phase)});` +
  `process.stdout.write('loaded ' + (c.distDir ?? '.next'));`;

describe('Issue #4572 PR-2: with real processes', () => {
  it('finds a real server, and stops finding it once it ended', async () => {
    const checkout = makeCheckout();
    const server = await startServer(checkout, ['--max-old-space-size=256']);
    const neighbour = makeCheckout();
    expect(live().judge({ checkout })).toMatchObject({ state: 'refused', pids: [server.pid], confirmed: true });
    expect(live().judge({ checkout: neighbour })).toMatchObject({ state: 'clear', pids: [] });
    await stopChild(server);
    expect(live().judge({ checkout })).toMatchObject({ state: 'clear', pids: [] });
  }, 60_000);

  it('finds a real server started without any option, as npm start does', async () => {
    const checkout = makeCheckout();
    const server = await startServer(checkout);
    expect(live().judge({ checkout })).toMatchObject({ state: 'refused', pids: [server.pid], confirmed: true });
  }, 60_000);

  it('next.config.js refuses only in the build phase, wherever it is loaded from', async () => {
    const checkout = makeCheckout();
    const build = 'phase-production-build'; // next build, next lint and next typegen
    expect((await runNode(loadPhase(checkout, build), checkout)).stdout).toBe('loaded .next');

    const server = await startServer(checkout);
    for (const cwd of [checkout, makeTempDir()]) {
      const refused = await runNode(loadPhase(checkout, build), cwd);
      expect(refused.code).not.toBe(0);
      expect(refused.stdout).toBe('');
      expect(refused.stderr).toContain(`in use by a running production server (PID ${server.pid}, ${checkout})`);
    }
    for (const [phase, distDir] of [
      ['phase-development-server', '.next-dev'],
      ['phase-production-server', '.next'],
      ['phase-export', '.next'],
    ]) {
      expect(await runNode(loadPhase(checkout, phase), checkout)).toMatchObject({ code: 0, stdout: `loaded ${distDir}` });
    }
  }, 60_000);

  it('the production server and dev start without scripts/ at all', async () => {
    const checkout = makeCheckout();
    fs.rmSync(path.join(checkout, 'scripts'), { recursive: true });
    for (const phase of ['phase-development-server', 'phase-production-server']) {
      expect((await runNode(loadPhase(checkout, phase), checkout)).code, phase).toBe(0);
    }
    expect((await runNode(loadPhase(checkout, 'phase-production-build'), checkout)).code).not.toBe(0);
  }, 60_000);

  it("checks once per build: Next's own loader in the build and in its child process", async () => {
    const checkout = makeCheckout();
    const server = await startServer(checkout);
    // The override line is printed by every check that really runs, so it counts them.
    const load = `require('next/dist/server/config').default('phase-production-build', ${JSON.stringify(checkout)}, { silent: true })`;
    const script =
      `const run = async () => { await ${load}; await ${load}; ` +
      `require('node:child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(`${load}.then(() => console.log('child'))`)}], { stdio: 'inherit' }); };` +
      `run().catch((error) => { console.error(error); process.exit(1); });`;
    const result = await runNode(script, checkout, { CM_BUILD_OVER_LIVE_PID: String(server.pid) });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('child');
    expect(result.stderr.split('\n').filter((line) => line.includes('CM_BUILD_OVER_LIVE_PID'))).toHaveLength(1);
  }, 60_000);
});

// =============================================================================
// server.ts, and the published update steps
// =============================================================================

/** The options of server.ts's `next({ … })`: a `conf` there would replace next.config.js altogether. */
function passesConf(source: string): boolean {
  const call = /\bnext\(\{([\s\S]*?)\}\)/.exec(source.replace(/\/\/.*$/gm, ''));
  if (!call) throw new Error('server.ts no longer calls next({ … })');
  return /\bconf\b/.test(call[1]);
}

describe('Issue #4572 PR-2: server.ts reads next.config.js', () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'server.ts'), 'utf8');

  it('does not pass conf to next()', () => {
    expect(passesConf(source)).toBe(false);
  });

  it('control: a conf option is seen', () => {
    const mutated = source.replace('next({ dev,', "next({ conf: { distDir: '.next' }, dev,");
    expect(mutated).not.toBe(source);
    expect(passesConf(mutated)).toBe(true);
  });
});

/** Every fenced block that builds: the stop comes before the build, and the start after it. */
function updateStepProblems(markdown: string): string[] {
  const blocks = [...markdown.matchAll(/```bash\n([\s\S]*?)```/g)]
    .map((match) => match[1])
    .filter((block) => block.includes('git pull') && block.includes('npm run build:all'));
  if (blocks.length === 0) return ['no update steps'];
  return blocks.flatMap((block) => {
    const build = block.indexOf('npm run build:all');
    const stop = block.search(/^(?!#).*\bstop\b/m);
    const start = block.slice(build).search(/^(?!#).*\bstart\b/m);
    return [...(stop >= 0 && stop < build ? [] : ['no stop before the build']), ...(start >= 0 ? [] : ['no start after the build'])];
  });
}

describe('Issue #4572 PR-2: the git clone update steps are stop, build, start', () => {
  it.each([
    'docs/DEPLOYMENT.md',
    'docs/en/DEPLOYMENT.md',
    'docs/user-guide/cli-setup-guide.md',
    'docs/en/user-guide/cli-setup-guide.md',
  ])('%s', (file) => {
    expect(updateStepProblems(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'))).toEqual([]);
  });

  it('control: the old order is a problem', () => {
    const old = '```bash\ngit pull\nnpm run build:all\ncommandmate stop && commandmate start --daemon\n```\n';
    expect(updateStepProblems(old)).toEqual(['no stop before the build']);
  });
});

// =============================================================================
// Issue #4919: `owner`, the question of the stop scripts
// =============================================================================

describe.each(['darwin', 'linux'] as const)('Issue #4919: live-checkout.cjs owner (%s)', (platform) => {
  interface Seen {
    cwd?: string;
    /** Seconds since the epoch; null when it cannot be read. */
    start?: number | null;
    stat?: string;
    alive?: boolean;
  }

  function ownerLines(seen: Record<number, Seen>, args: string[], realpath: Record<string, string> = {}): { code: number; lines: string[] } {
    const lines: string[] = [];
    const began = (pid: number): number | null => (seen[pid].start === undefined ? 1_700_000_000 : (seen[pid].start as number | null));
    const known = (pid: number): boolean => seen[pid] !== undefined && seen[pid].alive !== false;
    const io = {
      platform,
      run(command: string, argv: string[]): RunOutcome {
        const pids = argv[argv.indexOf('-p') + 1].split(',').map(Number).filter(known);
        if (command === 'ps') {
          const rows = pids.filter((pid) => began(pid) !== null).map((pid) => {
            const [day, month, date, year, time] = new Date(began(pid)! * 1000).toUTCString().replace(',', '').split(' ').map((w, i, all) => [all[0], all[2], all[1], all[3], all[4]][i]);
            return `  ${pid} ${seen[pid].stat ?? 'S'}    ${day} ${month} ${date} ${time} ${year}     `;
          });
          return outcome({ stdout: rows.join('\n'), status: rows.length > 0 ? 0 : 1 });
        }
        return outcome({ stdout: pids.filter((pid) => seen[pid].cwd).map((pid) => `p${pid}\nfcwd\nn${seen[pid].cwd}\n`).join('') });
      },
      readFile(file: string): string {
        if (file === '/proc/stat') return 'cpu 1 2\nbtime 1000\n';
        const pid = Number(/^\/proc\/(\d+)\/stat$/.exec(file)?.[1]);
        if (!known(pid) || began(pid) === null) throw errno('ENOENT');
        return `${pid} (a) b) ${seen[pid].stat ?? 'S'} ${Array.from({ length: 18 }, (_, i) => i).join(' ')} ${(began(pid)! - 1000) * 100} 5 6\n`;
      },
      readlink(file: string): string {
        const cwd = seen[Number(/^\/proc\/(\d+)\/cwd$/.exec(file)?.[1])]?.cwd;
        if (!cwd) throw errno('EACCES');
        return cwd;
      },
      realpath: (value: string): string => realpath[value] ?? value,
      kill(pid: number): void {
        if (!known(pid)) throw errno('ESRCH');
      },
      sleep: () => undefined,
      warn: (line: string) => void lines.push(line),
      print: (line: string) => void lines.push(line),
    };
    return { code: live().runOwner(['owner', ...args], io), lines };
  }

  const start = platform === 'linux' ? String((1_700_000_000 - 1000) * 100) : '1700000000';
  const answer = (seen: Seen, realpath?: Record<string, string>): string => {
    const { code, lines } = ownerLines({ 41: seen }, ['--checkout', HERE, '41'], realpath);
    expect(code).toBe(0);
    expect(lines).toHaveLength(1);
    return lines[0];
  };

  it('ours, with its start twice: to compare with a later look, and with a file', () => {
    expect(answer({ cwd: HERE })).toBe(`41\t${start}\t1700000000\town\t-`);
  });

  it.each([ELSEWHERE, `${HERE}-2`, `${HERE}/sub`, '/'])('another directory is not ours: %s', (cwd) => {
    expect(answer({ cwd })).toBe(`41\t${start}\t1700000000\tother\t${cwd}`);
  });

  it('compares real paths', () => {
    expect(answer({ cwd: '/link' }, { '/link': HERE })).toContain('\town\t');
  });

  it('a directory or a start that cannot be read is never ours', () => {
    expect(answer({})).toBe(`41\t${start}\t1700000000\tunreadable\tits working directory could not be read`);
    expect(answer({ cwd: HERE, start: null })).toBe('41\t-\t-\tunreadable\tits start time could not be read');
  });

  it('one that ended is gone, also while its parent has not collected it', () => {
    expect(answer({ alive: false })).toContain('\tgone\t-');
    expect(answer({ stat: 'Z' })).toContain('\tgone\t-');
  });

  it('answers for each PID, in order', () => {
    const { lines } = ownerLines({ 41: { cwd: ELSEWHERE }, 42: { cwd: HERE } }, ['--checkout', HERE, '42', '41']);
    expect(lines.map((line) => line.split('\t')[3])).toEqual(['own', 'other']);
  });

  it.each([[[]], [['--checkout', HERE]], [['0']], [['-1']], [['x']]])('usage: %j', (args) => {
    const { code, lines } = ownerLines({}, args);
    expect(code).toBe(2);
    expect(lines[0]).toMatch(/^usage: /);
  });
});
