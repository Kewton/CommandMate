/**
 * #4559 PR-3a2 — D5 (`releaseAsHead`) judges the caller's own record by D12's rule in the <lock>'s judgement too
 * (docs/design/machine-lock-generation-4559.md §4.2: the <lock>'s judgement and the `end`'s are one). Before the
 * fix the <lock>'s record was judged by holderState alone (kill -0 of the caller's own pid: alive), so a D5 by the
 * holder itself stayed `deferred` for ever while the generation's judgement (genHolderState) read the same record
 * as the caller's own.
 *
 * The table is the oracle (release-as-head-self-4559.oracle.ts): holder × pgid × generation, 50 rows. Each row
 * writes the <lock> (and, for `gen`, generation 1 with the same record) under a fresh root in os.tmpdir(), calls
 * the JS `releaseAsHead` synchronously in this process (so `process.pid` is the caller), and compares the answer and
 * the disk before and after (the queue excepted: the head's own ticket).
 *
 * Invariants:
 *   I1 another's live holder (and an unknown) is never broken: the <lock> and the chain are unchanged, byte for byte
 *   I2 the caller's own lock is released by D5: released, the <lock> gone, the generation's `end` written
 *   I3 self is the pid and the host both: the caller's pid on another host is not the caller's (deferred)
 *   I4 the generation's judgement (genHolderState) answers as before: the machine-lock-generation-*-4559 tests
 *
 * Life is real (sleepers that lead their own groups, a reaped pid); an unknown kill -0 is the `fault` seam's errno at
 * the pid / group points of the <lock> and the generation alike. bash's column: develop's verify-run.sh has no D5
 * self rule and no chain (lock_release_as_head judges the <lock> by lock_record_state alone), so the bash agreement
 * of these rows is checked by PR-3b's difference table, not here.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as lockSync from '../../../scripts/orchestrate/machine-lock-sync.mjs';
import { deadPid } from '@tests/helpers/dead-pid';
import {
  GROUP_UNKNOWN_CODE,
  PID_UNKNOWN_CODE,
  ROWS,
  ROW_COUNT,
  expected,
  type Gen,
  type Holder,
  type Pgid,
  type Row,
  type World,
} from './release-as-head-self-4559.oracle';

const HOST = os.hostname();
const ENV_KEY = 'CM_VERIFY_LOCK_ROOT';

const sleepers: ChildProcess[] = [];
const roots: string[] = [];

/** A live process leading its own group (pid = pgid). */
function sleeper(): number {
  const child = spawn('sleep', ['60'], { stdio: 'ignore', detached: true });
  sleepers.push(child);
  return child.pid as number;
}

function groupLive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

let live: { holder: number; group: number; unknownPid: number; unknownGroup: number };
let world: World;

beforeAll(() => {
  live = { holder: sleeper(), group: sleeper(), unknownPid: sleeper(), unknownGroup: sleeper() };
  world = { ownGroupLive: groupLive(process.pid) };
});

afterAll(() => {
  for (const c of sleepers.splice(0)) {
    try {
      process.kill(-(c.pid as number), 'SIGKILL');
    } catch {
      // gone
    }
  }
});

afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function pidOf(holder: Holder): number {
  if (holder === 'self' || holder === 'self-pid-other-host') return process.pid;
  if (holder === 'other-alive') return live.holder;
  if (holder === 'other-unknown') return live.unknownPid;
  return deadPid();
}

function pgidOf(pgid: Pgid): number | null {
  if (pgid === 'none') return null;
  if (pgid === 'own') return process.pid;
  if (pgid === 'other-alive') return live.group;
  if (pgid === 'other-unknown') return live.unknownGroup;
  return deadPid();
}

/** Every file and directory under the root (the queue excepted), with the files' bytes. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      const rel = path.relative(root, p);
      if (rel === 'x.queue') continue;
      if (e.isDirectory()) {
        out[`${rel}/`] = '<dir>';
        walk(p);
      } else {
        out[rel] = fs.readFileSync(p, 'utf8');
      }
    }
  };
  walk(root);
  return out;
}

interface Scene {
  root: string;
  lockPath: string;
  genDir: string;
  record: Record<string, unknown>;
}

function scene(holder: Holder, pgid: Pgid, gen: Gen): Scene {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrah-self-4559-'));
  roots.push(root);
  const lockPath = path.join(root, 'x.lock');
  const genDir = path.join(root, 'x.gen');
  const g = pgidOf(pgid);
  const record: Record<string, unknown> = {
    pid: pidOf(holder),
    host: holder === 'self-pid-other-host' ? `${HOST}-other` : HOST,
    token: 'T',
    acquiredAt: 0,
    v: 1,
    ...(g !== null ? { pgid: g } : {}),
    ...(gen === 'gen' ? { g: 1 } : {}),
  };
  fs.mkdirSync(lockPath);
  fs.writeFileSync(path.join(lockPath, 'owner'), JSON.stringify(record));
  if (gen === 'gen') {
    const dir = path.join(genDir, lockSync.genName(1));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'owner'), JSON.stringify(record));
  }
  return { root, lockPath, genDir, record };
}

/** The `fault` seam: an unknown kill -0 at the pid / group points of the <lock> and of the generation alike. */
function faultFor(s: Scene, holder: Holder, pgid: Pgid) {
  return (point: string, target: string): string | undefined => {
    if (holder === 'other-unknown' && (point === 'pid' || point === 'holder-pid') && target === String(s.record.pid)) return PID_UNKNOWN_CODE;
    if (pgid === 'other-unknown' && (point === 'group' || point === 'holder-group') && target === String(-(s.record.pgid as number))) return GROUP_UNKNOWN_CODE;
    return undefined;
  };
}

function run(s: Scene, holder: Holder, pgid: Pgid): { result: string; unknown?: { point: string; code: string } } {
  const was = process.env[ENV_KEY];
  process.env[ENV_KEY] = s.root;
  try {
    return lockSync.releaseAsHead(s.lockPath, ['T'], { timeoutMs: 0, hooks: { fault: faultFor(s, holder, pgid) } });
  } finally {
    if (was === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = was;
  }
}

const endOf = (s: Scene): string | null => {
  try {
    return fs.readFileSync(path.join(s.genDir, lockSync.genName(1), 'end'), 'utf8');
  } catch {
    return null;
  }
};

describe('#4559 PR-3a2: releaseAsHead reads the caller\'s own record by D12\'s rule in the <lock>\'s judgement too (§4.2)', () => {
  it('the table has every row of holder × pgid × generation', () => {
    expect(ROWS).toHaveLength(ROW_COUNT);
    expect(ROW_COUNT).toBe(50);
    // I2: the caller's own record with no group or its own group is released, in both generations' forms
    const w: World = { ownGroupLive: false };
    expect(ROWS.filter((r) => r.holder === 'self' && expected(r.holder, r.pgid, r.gen, w).result === 'released').map((r) => `${r.pgid}/${r.gen}`)).toEqual([
      'none/legacy',
      'none/gen',
      'own/legacy',
      'own/gen',
      'other-empty/legacy',
      'other-empty/gen',
    ]);
    // I3: the caller's pid on another host is never released
    expect(ROWS.filter((r) => r.holder === 'self-pid-other-host').every((r) => expected(r.holder, r.pgid, r.gen, w).result === 'deferred')).toBe(true);
  });

  it.each(ROWS)('holder $holder, pgid $pgid, $gen', ({ holder, pgid, gen }: Row) => {
    const want = expected(holder, pgid, gen, world);
    const s = scene(holder, pgid, gen);
    const before = snapshot(s.root);
    const r = run(s, holder, pgid);
    expect({ result: r.result, unknown: r.unknown ? { point: r.unknown.point, code: r.unknown.code } : null }).toEqual({ result: want.result, unknown: want.unknown });
    if (want.disk === 'unchanged') {
      // I1: nothing of the <lock> or of the chain moved
      expect(snapshot(s.root)).toEqual(before);
    } else {
      // I2: the <lock> is off; the holding's generation is over
      expect(fs.existsSync(s.lockPath)).toBe(false);
      if (gen === 'gen') expect(endOf(s)).toMatch(/^(released|dead)\b/);
      else expect(fs.existsSync(path.join(s.genDir, lockSync.genName(1)))).toBe(false);
    }
  });
});

/**
 * #4559 PR-3a2 依頼 3 (the leader's diff mutants, M4): a caller that leads its own process group (merge-pr's record:
 * `pgid: process.pid`). This test's own process leads no group (kill -0 -<process.pid> is ESRCH), so its `own` rows
 * cannot tell "its own pgid is gone by D12's rule" from "its own pgid judged as a group and found empty". Here the
 * caller is a child node that leads its own group (spawn detached): it writes its own record (pid = pgid = itself,
 * its host) to the <lock> (and, for `gen`, generation 1) and calls releaseAsHead → released, `end` written, the
 * <lock> gone — its own live group is itself (D12's rule). The self-test runs the same child on a copy of the core
 * with M4 applied (the `record.pgid === process.pid` term dropped): the group is judged, it is alive (the caller), so
 * deferred — the row is red there.
 */
const CORE = path.resolve(__dirname, '../../../scripts/orchestrate/machine-lock-sync.mjs');
const M4: [string, string] = [
  "if (!validPgid(record.pgid) || record.pgid === process.pid) return { state: 'gone' };\n  const group = ctx.obs",
  "if (!validPgid(record.pgid)) return { state: 'gone' };\n  const group = ctx.obs",
];

const CHILD = `
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const [core, root, gen] = process.argv.slice(2);
const m = await import(core);
let groupLed = false;
try { process.kill(-process.pid, 0); groupLed = true; } catch {}
const record = { pid: process.pid, pgid: process.pid, host: os.hostname(), token: 'T', acquiredAt: 0, v: 1, ...(gen === 'gen' ? { g: 1 } : {}) };
const lockPath = path.join(root, 'x.lock');
fs.mkdirSync(lockPath);
fs.writeFileSync(path.join(lockPath, 'owner'), JSON.stringify(record));
if (gen === 'gen') {
  const dir = path.join(root, 'x.gen', m.genName(1));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'owner'), JSON.stringify(record));
}
const r = m.releaseAsHead(lockPath, ['T'], { timeoutMs: 0 });
process.stdout.write(JSON.stringify({ groupLed, result: r.result, unknown: r.unknown ?? null }));
`;

/** Run the child caller (leading its own group) on `corePath` under a fresh root; its answer and the root. */
async function groupLeaderCaller(corePath: string, gen: Gen): Promise<{ out: { groupLed: boolean; result: string; unknown: unknown }; root: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrah-self-4559-leader-'));
  roots.push(root);
  const script = path.join(root, 'caller.mjs');
  fs.writeFileSync(script, CHILD);
  const child = spawn(process.execPath, [script, pathToFileURL(corePath).href, root, gen], {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, [ENV_KEY]: root },
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (d) => (stdout += String(d)));
  child.stderr?.on('data', (d) => (stderr += String(d)));
  const code = await new Promise<number | null>((resolve) => child.on('close', (c) => resolve(c)));
  expect(code, stderr).toBe(0);
  return { out: JSON.parse(stdout), root };
}

async function mutatedCore(from: string, to: string): Promise<string> {
  const source = fs.readFileSync(CORE, 'utf8');
  expect(source.split(from).length - 1, `the mutant's line is in the core once: ${from}`).toBe(1);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lrah-self-4559-copy-'));
  roots.push(dir);
  const file = path.join(dir, 'machine-lock-sync.mjs');
  fs.writeFileSync(file, source.replace(from, to));
  return file;
}

describe('#4559 PR-3a2 (M4): a caller that leads its own group — its own pgid is its own record (D12\'s rule)', () => {
  it.each(['legacy', 'gen'] as Gen[])('own pid = own pgid, the group led by the caller, %s: released, the end written, the <lock> gone', async (gen) => {
    const { out, root } = await groupLeaderCaller(CORE, gen);
    expect(out.groupLed, 'the caller leads its own group (kill -0 -<pid> answers)').toBe(true);
    expect({ result: out.result, unknown: out.unknown }).toEqual({ result: 'released', unknown: null });
    expect(fs.existsSync(path.join(root, 'x.lock'))).toBe(false);
    if (gen === 'gen') expect(fs.readFileSync(path.join(root, 'x.gen', lockSync.genName(1), 'end'), 'utf8')).toMatch(/^(released|dead)\b/);
  }, 20000);

  it.each(['legacy', 'gen'] as Gen[])('self-test: %s on a copy with M4 (the own-pgid term dropped) is deferred — the row above is red there', async (gen) => {
    const { out, root } = await groupLeaderCaller(await mutatedCore(...M4), gen);
    expect(out.groupLed).toBe(true);
    expect(out.result).toBe('deferred');
    expect(fs.existsSync(path.join(root, 'x.lock', 'owner'))).toBe(true);
  }, 20000);
});
