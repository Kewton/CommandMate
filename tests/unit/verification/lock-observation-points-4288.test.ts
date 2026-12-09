/**
 * Issue #4288 §2.8 — every observation the lock decisions read answers alive / gone / unknown, and
 * unknown never takes, deletes or releases (the PM's invariant, workspace pm-decision-4288-prereview).
 *
 *   1. The table (lock-observation-points-4288.ts) is the design document's table, row for row.
 *   2. The points the three implementations name are exactly the table's — collected from the source
 *      text — and every raw kill -0 / mkdir / mv / listing / owner read sits in an observer or in a
 *      listed exemption. A seeded new observation that bypasses the observers makes the scan fail
 *      (self-test).
 *   3. Every reader row (point × bash / TS / sync JS) gets an injected failure (EPERM / EACCES / EIO /
 *      a listing that failed) and must not take, delete or release — while the same state without the
 *      injection does the opposite (each row is its own control: the injection is what changes the
 *      verdict). Waits end at their budget and name what was unknown: point, path, errno.
 *   4. Positive controls: the fix taken out (the reader that reads a failed listing as "nothing there",
 *      the group check that reads only kill -0's success) takes or releases under the same failure.
 *
 * The writer rows (handoff-*) are injected in tests/unit/skills/cmate-verify/verify-run-holder-group-4288.test.ts.
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { OBSERVATION_POINTS, RAW_CALL_ALLOWANCES } from './lock-observation-points-4288';
import { scanObservationPoints, scanRawCalls, type Impl } from './lock-observation-scan-4288';
import {
  HOST,
  IMPLS,
  REPO,
  VERIFY_RUN,
  deadPid,
  goneEntries,
  isRoot,
  killStarted,
  lastFaultCalls,
  lockOf,
  mutatedBash,
  mutatedSync,
  readOwnerToken,
  removeRoot,
  take,
  takeDefaults,
  writeOwner,
  type TakeResult,
} from './lock-4288-harness';
import { guardTmpDirCount } from './tmp-leak-guard-4288';
import * as lockSync from '../../../scripts/orchestrate/machine-lock-sync.mjs';
import { writeGen } from './lock-generation-4559-harness';

// Every temp directory this file makes is removed (counted before and after: pr1af-impl-9).
guardTmpDirCount(["lock-obs-4288-"]);

const SOURCES: Record<Impl, string> = {
  bash: '.claude/skills/cmate-verify/scripts/verify-run.sh',
  // #4559 PR-2 (the human's answer, #4559 comment 7180525760): TS's observations are the core's byte copy,
  // which machine-lock.ts imports (machine-lock-sync-core-copy-4559.test.ts pins it to the core).
  ts: 'src/lib/verification/machine-lock-sync-core.generated.ts',
  sync: 'scripts/orchestrate/machine-lock-sync.mjs',
};
const DESIGN = path.join(REPO, 'docs/design/verify-lock-holder-group-4288.md');
const read = (file: string) => fs.readFileSync(path.join(REPO, file), 'utf8');

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-obs-4288-'));
});
afterEach(() => {
  killStarted();
  removeRoot(root);
  delete takeDefaults.ownerlessGraceMs;
});

describe('the observation-point table (§2.8)', () => {
  it('is the design document\'s table, row for row (point and implementations)', () => {
    const doc = fs.readFileSync(DESIGN, 'utf8');
    const section = doc.slice(doc.indexOf('### 2.8'), doc.indexOf('## 3.'));
    const rows = [...section.matchAll(/^\| `([a-z-]+)` \| ([^|]+) \|/gm)].map((m) => ({
      point: m[1],
      impls: m[2].trim().split(/[・、,]\s*/).map((s) => ({ bash: 'bash', TS: 'ts', '同期 JS': 'sync' })[s.trim()] ?? s.trim()).sort(),
    }));
    expect(rows.length).toBeGreaterThan(20);
    expect(rows).toEqual(OBSERVATION_POINTS.map((p) => ({ point: p.point, impls: [...p.impls].sort() })));
  });

  it.each(IMPLS)('%s: the points the code names are exactly the table\'s', (impl) => {
    const named = [...scanObservationPoints(impl, read(SOURCES[impl]))].sort();
    expect(named).toEqual(OBSERVATION_POINTS.filter((p) => p.impls.includes(impl)).map((p) => p.point).sort());
  });

  it.each(IMPLS)('%s: every raw kill -0 / mkdir / mv / listing / owner read is in an observer or listed with its reason', (impl) => {
    const found = Object.fromEntries(scanRawCalls(impl, read(SOURCES[impl])));
    const allowed = Object.fromEntries(RAW_CALL_ALLOWANCES.filter((a) => a.impl === impl).map((a) => [`${a.fn}|${a.primitive}`, a.count]));
    expect(found).toEqual(allowed);
  });

  describe('self-test: the scan is not vacuous', () => {
    it('a new raw kill -0 / readdirSync in a new function is found and is not in the list', () => {
      const bash = `${read(SOURCES.bash)}\nnew_probe() {\n  kill -0 "$1" 2>/dev/null || return 0\n  for g in "$LOCK_PATH".gone-*; do :; done\n}\n`;
      const found = scanRawCalls('bash', bash);
      expect(found.get('new_probe|kill -0')).toBe(1);
      expect(found.get('new_probe|glob .gone-*')).toBe(1);
      expect(RAW_CALL_ALLOWANCES.some((a) => a.fn === 'new_probe')).toBe(false);
      // #4559 (the human's answer, #4559 comment 7180525760): the ts source read has an observer — the seed
      // is not found in an empty target.
      expect([...read(SOURCES.ts).matchAll(/^export function makeObserver\(/gm)].length).toBeGreaterThanOrEqual(1);
      const ts = `${read(SOURCES.ts)}\nfunction newProbe(dir: string): boolean {\n  return readdirSync(dir).length === 0;\n}\n`;
      expect(scanRawCalls('ts', ts).get('newProbe|readdirSync')).toBe(1);
    });

    it('a second raw call in an exempted function changes its count', () => {
      const sync = read(SOURCES.sync).replace('function collectGarbage(queueDir, now, warn = () => {}) {', 'function collectGarbage(queueDir, now, warn = () => {}) {\n  fs.readdirSync(queueDir);');
      expect(scanRawCalls('sync', sync).get('collectGarbage|readdirSync')).toBe(2);
    });

    // Codex 5-2b P1 / PM review P2-2: the scan saw only kill -0 / mkdir / mv / ls / cat / ps / glob /
    // lock_owner_field (TS: 7 APIs). A second read of the owner through lock_json_field, a test
    // operator, awk, a redirection, an rmdir — and TS existsSync / statSync / readJson / rmSync /
    // fs.promises.readdir — went unseen. Each form, seeded in a new function, is now found and fails
    // the comparison with the list; the primitives before the widening found none of them.
    const BASH_FORMS: [string, string][] = [
      ['json field', 'lock_json_field "$LOCK_PATH/owner" pgid'],
      ['json text field', 'lock_json_text_field "$lnd_text" pgid'],
      ['test -d/-e/-f/-r/-x', '[ -d "$LOCK_PATH" ] && return 0'],
      ['test -d/-e/-f/-r/-x', '[ ! -e "$LOCK_PATH/owner" ] && return 0'],
      ['awk', "lnd_pgid=$(awk -F: '{print $2}' \"$LOCK_PATH/owner\")"],
      ['read <', 'read -r lnd_t < "$LOCK_PATH/owner"'],
      ['read <', 'lnd_t=$(< "$LOCK_PATH/owner")'],
      ['rmdir', 'rmdir "$LOCK_PATH" 2>/dev/null'],
    ];
    const TS_FORMS: [string, string][] = [
      ['existsSync', 'if (!existsSync(lockPath)) return true;'],
      ['statSync', 'if (statSync(lockPath).isDirectory()) return false;'],
      ['readJson', "const o = readJson(join(lockPath, 'owner'));"],
      ['rmdirSync', 'rmdirSync(lockPath);'],
      ['rmSync', 'rmSync(lockPath, { recursive: true, force: true });'],
      ['readdir (async)', 'await fs.promises.readdir(lockPath);'],
    ];
    const BEFORE_WIDENING = { bash: ['kill -0', 'mkdir', 'mv', 'ls', 'cat', 'ps -o', 'glob .gone-*', 'owner field'], ts: ['process.kill', 'readdirSync', 'mkdirSync', 'renameSync', 'readFileSync', 'lstatSync', 'readOwner'] };

    it.each(BASH_FORMS)('bash: %s in a new function (%s) is found and fails the comparison', (name, line) => {
      const source = `${read(SOURCES.bash)}\nlock_new_decision() {\n  ${line}\n}\n`;
      const found = scanRawCalls('bash', source);
      expect(found.get(`lock_new_decision|${name}`)).toBe(1);
      const allowed = Object.fromEntries(RAW_CALL_ALLOWANCES.filter((a) => a.impl === 'bash').map((a) => [`${a.fn}|${a.primitive}`, a.count]));
      expect(Object.fromEntries(found)).not.toEqual(allowed);
      expect([...found.keys()].filter((k) => k.startsWith('lock_new_decision|')).every((k) => BEFORE_WIDENING.bash.includes(k.split('|')[1]))).toBe(false);
    });

    it.each(IMPLS.filter((i) => i !== 'bash').flatMap((impl) => TS_FORMS.map(([name, line]) => [impl, name, line] as const)))('%s: %s in a new function (%s) is found and fails the comparison', (impl, name, line) => {
      // #4559 (#4559 comment 7180525760): the source read has an observer (not an empty target).
      expect([...read(SOURCES[impl]).matchAll(/^export function makeObserver\(/gm)].length).toBeGreaterThanOrEqual(1);
      const source = `${read(SOURCES[impl])}\nasync function newDecision(lockPath) {\n  ${line}\n}\n`;
      const found = scanRawCalls(impl, source);
      expect(found.get(`newDecision|${name}`)).toBe(1);
      const allowed = Object.fromEntries(RAW_CALL_ALLOWANCES.filter((a) => a.impl === impl).map((a) => [`${a.fn}|${a.primitive}`, a.count]));
      expect(Object.fromEntries(found)).not.toEqual(allowed);
      expect(BEFORE_WIDENING.ts.includes(name)).toBe(false);
    });

    it('bash: the second read of the pgid the first implementation made (lock_record_state) would be found today', () => {
      const legacy = read(SOURCES.bash).replace(
        'lock_record_state() { # (reads LOB_PID LOB_HOST LOB_PGID)\n  lock_holder_state "$LOB_PID" "$LOB_HOST" "$LOB_PGID"\n}',
        'lock_record_state() { # <file>\n  lrs_pid=$(lock_json_field "$1" pid)\n  lock_group_state "$(lock_json_field "$1" pgid)"\n}',
      );
      expect(legacy).not.toBe(read(SOURCES.bash));
      expect(scanRawCalls('bash', legacy).get('lock_record_state|json field')).toBe(2);
      expect(RAW_CALL_ALLOWANCES.some((a) => a.fn === 'lock_record_state')).toBe(false);
    });

    it('a new observation point is found, and one the table lacks fails the comparison', () => {
      const ts = read(SOURCES.ts).replace("obs.list('list-queue', queueDir);", "obs.list('list-queue-2', queueDir);");
      const named = scanObservationPoints('ts', ts);
      expect(named.has('list-queue-2')).toBe(true);
      expect(OBSERVATION_POINTS.some((p) => p.point === 'list-queue-2')).toBe(false);
      const bash = read(SOURCES.bash).replace('lock_obs_list list-queue "$la_queue"', 'lock_obs_list list-queue-x "$la_queue"');
      expect(scanObservationPoints('bash', bash).has('list-queue-x')).toBe(true);
    });

    // Codex 2nd re-review P2: the errno-keeping rmdir (TS / sync JS `obs.rmdir`, bash
    // `lock_rmdir_errno`) decides whether a poll may take the lock (a failure keeps the moved-aside
    // record and the poll does not mkdir), so its points are collected and compared with the table too.
    // The patterns before this (no rmdir) collected none of them: a new rmdir point went unseen.
    const BEFORE_RMDIR: Record<Impl, RegExp> = {
      bash: /\block_obs_(?:kill0|list|lstat|owner|mkdir|mv|pgid) ([a-z][a-z0-9-]*)\b/g,
      ts: /\bobs\.(?:pid|group|list|lstat|owner|mkdir|rename)\('([a-z][a-z0-9-]*)'/g,
      sync: /\bobs\.(?:pid|group|list|lstat|owner|mkdir|rename)\('([a-z][a-z0-9-]*)'/g,
    };
    const RMDIR_SEEDS: Record<Impl, { rename: [string, string]; fn: string }> = {
      bash: {
        rename: ['$(lock_rmdir_errno reclaim-rmdir "$1")', '$(lock_rmdir_errno reclaim-rmdir-x "$1")'],
        fn: 'lock_new_rmdir() {\n  lnr_err=$(lock_rmdir_errno new-rmdir "$1")\n  [ -z "$lnr_err" ]\n}',
      },
      ts: {
        rename: ["ctx.obs.rmdir('reclaim-rmdir', ctx.lockPath)", "ctx.obs.rmdir('reclaim-rmdir-x', ctx.lockPath)"],
        fn: "function newRmdir(ctx) {\n  return ctx.obs.rmdir('new-rmdir', ctx.lockPath);\n}",
      },
      sync: {
        rename: ["ctx.obs.rmdir('reclaim-rmdir', ctx.lockPath)", "ctx.obs.rmdir('reclaim-rmdir-x', ctx.lockPath)"],
        fn: "function newRmdir(ctx) {\n  return ctx.obs.rmdir('new-rmdir', ctx.lockPath);\n}",
      },
    };
    const tablePoints = (impl: Impl) => OBSERVATION_POINTS.filter((p) => p.impls.includes(impl)).map((p) => p.point).sort();

    it.each(IMPLS)('%s: the rmdir point is collected, and an rmdir point the table lacks fails the comparison', (impl) => {
      const source = read(SOURCES[impl]);
      expect(scanObservationPoints(impl, source).has('reclaim-rmdir')).toBe(true);
      const [from, to] = RMDIR_SEEDS[impl].rename;
      const renamed = source.replace(from, to);
      expect(renamed, 'the seed applies to today\'s source').not.toBe(source);
      const named = scanObservationPoints(impl, renamed);
      expect(named.has('reclaim-rmdir-x')).toBe(true);
      expect([...named].sort()).not.toEqual(tablePoints(impl));
      const added = scanObservationPoints(impl, `${source}\n${RMDIR_SEEDS[impl].fn}\n`);
      expect(added.has('new-rmdir')).toBe(true);
      expect([...added].sort()).not.toEqual(tablePoints(impl));
      // Positive control: the collection before this change did not see the rmdir points at all.
      expect([...`${renamed}\n${RMDIR_SEEDS[impl].fn}`.matchAll(BEFORE_RMDIR[impl])].map((m) => m[1]).filter((p) => /rmdir/.test(p))).toEqual([]);
    });
  });
});

/** A moved-aside lock: `<name>.lock.gone-<S>/owner`. */
const writeGone = (name: string, suffix: string, owner: Record<string, unknown>) => writeOwner(path.join(root, `${name}.lock.gone-${suffix}`), owner);

interface Scenario {
  /** errno injected */
  code: string;
  setup: (name: string) => void;
  /** The verdict with the injection: nothing taken, deleted or released. */
  injected: (r: TakeResult, name: string, impl: Impl) => void;
  /** The same state without the injection: the opposite happens (the injection is what kept it). */
  control: (r: TakeResult, name: string, impl: Impl) => void;
  /** The wait ends at its budget naming the unknown (point, path, errno). */
  reported?: boolean;
  between?: (name: string) => { fn: () => void; sh: string };
  /** #4288 PR1a-f: a fault injected in both runs (the failure that leads to this point, e.g. the read-back for the undo). */
  alsoFault?: string;
  /** #4559 PR-3b: bash's env root, other than `root` (a lock outside it: the by-path chain), in both runs. */
  bashEnvRoot?: boolean;
}

/** An owner-less, empty <lock> made `ageMs` ago, read with the 60 s grace of run-lock (#4288 PR1a D3). */
const ownerlessLock = (name: string, ageMs: number) => {
  const dir = lockOf(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const t = (Date.now() - ageMs) / 1000;
  fs.utimesSync(dir, t, t);
  takeDefaults.ownerlessGraceMs = 60_000;
};
/** #4288 PR1a-f: an owner-less <lock> holding `names` (each a file), all `ageMs` old, read with run-lock's production grace (10 min). */
const ownerlessWith = (name: string, names: string[], ageMs: number, ownerText?: string) => {
  const dir = lockOf(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const t = (Date.now() - ageMs) / 1000;
  for (const n of names) {
    fs.writeFileSync(path.join(dir, n), 'x');
    fs.utimesSync(path.join(dir, n), t, t);
  }
  if (ownerText !== undefined) {
    fs.writeFileSync(path.join(dir, 'owner'), ownerText);
    fs.utimesSync(path.join(dir, 'owner'), t, t);
  }
  fs.utimesSync(dir, t, t);
  takeDefaults.ownerlessGraceMs = 600_000;
};
/** What the lock directory held while it was held (`between`), for the rows whose difference is a temporary. */
const seen = (name: string) => {
  const file = path.join(root, `${name}.seen`);
  const lock = lockOf(root, name);
  return { fn: () => fs.writeFileSync(file, fs.readdirSync(lock).join('\n')), sh: `ls -A "${lock}" > "${file}"` };
};
const seenText = (name: string) => fs.readFileSync(path.join(root, `${name}.seen`), 'utf8');
const lockNames = (name: string) => (fs.existsSync(lockOf(root, name)) ? fs.readdirSync(lockOf(root, name)) : null);
const deadOwner = (token: string, extra: Record<string, unknown> = {}) => ({ pid: deadPid(), host: HOST, token, acquiredAt: 0, ...extra });
const liveOwner = (token: string) => ({ pid: process.pid, host: HOST, token, acquiredAt: 0 });
const notTaken = (r: TakeResult, impl: Impl) => {
  expect(r.acquired, `${impl} took the lock`).toBe(false);
};

// #4559 PR-2 (T6, design §8.1: the generation's points added to this table of injections). The lock's
// generations are where the core puts them (genDirOf: by-path for a lock outside the machine-lock root).
// #4559 PR-3b: bash's child has CM_VERIFY_LOCK_ROOT=root (lock-4288-harness), so bash's chain is the named one in `root`
// (<root>/<name>.gen, C7) — computed by the same genDirOf with that env root. `rowImpl` is the row being run.
let rowImpl: Impl | null = null;
/** #4559 PR-3b: the env root of a bash row with `bashEnvRoot` (a lock outside it), and the script that sets it. */
let rowEnvRoot: { dir: string; envRoot: string; script: string } | null = null;
const SECTION_MARK = /^# --- machine-wide gate lock.*$/m;
const SECTION_END = /^# --- gate execution.*$/m;
const bashWithEnvRoot = (): { dir: string; envRoot: string; script: string } => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-obs-4288-'));
  // The lock stays where the driver names it (<root>/<name>.lock, taken by its path as run-lock and machine-lock.sh
  // do) while the env root is elsewhere: the by-path chain, whose name bash hashes. The lock code is the file's own.
  const script = mutatedBash(dir, (src) =>
    src
      .replace(SECTION_MARK, (m) => `${m}\nCM_T_LOCK_DIR=$CM_VERIFY_LOCK_ROOT\nexport CM_VERIFY_LOCK_ROOT="$CM_T_ENV_ROOT"`)
      .replace(SECTION_END, (m) => `lock_acquire() { lock_acquire_path "$CM_T_LOCK_DIR/$1.lock" "$CM_T_LOCK_DIR/$1.queue" "$2"; }\n${m}`),
  );
  return { dir, envRoot: path.join(dir, 'locks'), script };
};
const genDirWithRoot = (lock: string, envRoot: string): string => {
  const before = process.env.CM_VERIFY_LOCK_ROOT;
  process.env.CM_VERIFY_LOCK_ROOT = envRoot;
  try {
    return lockSync.genDirOf(lock);
  } finally {
    if (before === undefined) delete process.env.CM_VERIFY_LOCK_ROOT;
    else process.env.CM_VERIFY_LOCK_ROOT = before;
  }
};
const genOf = (name: string) =>
  rowImpl === 'bash' ? genDirWithRoot(lockOf(root, name), rowEnvRoot?.envRoot ?? root) : lockSync.genDirOf(lockOf(root, name));
const genState = (name: string) => {
  const g = path.join(genOf(name), lockSync.genName(1));
  return { owner: fs.existsSync(path.join(g, 'owner')), end: fs.existsSync(path.join(g, 'end')) };
};
const OLD_GEN_MS = 20 * 60_000;
const deadGen = (name: string, extra: Record<string, unknown> = {}) => writeGen(genOf(name), 1, { owner: { pid: deadPid(), token: 'D', ...extra } });
const oldGenTmp = (name: string) => {
  fs.mkdirSync(`${genOf(name)}.tmp`, { recursive: true });
  const tmp = path.join(`${genOf(name)}.tmp`, 'W.g000000000009.owner');
  fs.writeFileSync(tmp, '{}');
  const t = new Date(Date.now() - OLD_GEN_MS);
  fs.utimesSync(tmp, t, t);
  return tmp;
};
/** Not taken, nothing ended (the injection kept the poll from the generation's step), and named. */
const genNotTaken = (end: boolean | null = null): Pick<Scenario, 'injected' | 'control' | 'reported'> => ({
  reported: true,
  injected: (r, name, impl) => {
    notTaken(r, impl);
    expect(fs.existsSync(lockOf(root, name))).toBe(false);
    if (end !== null) expect(genState(name).end, 'the judged generation is not ended').toBe(end);
  },
  control: (r) => expect(r.acquired).toBe(true),
});
const GEN_SCENARIOS: Record<string, Scenario> = {
  'gen-realpath': { code: 'EIO', setup: () => {}, ...genNotTaken() },
  // #4559 PR-3b: bash's by-path hash (a command) fails: the chain is not chosen, nothing taken, named.
  'gen-hash': { code: 'EIO', setup: () => {}, bashEnvRoot: true, ...genNotTaken() },
  // #4559 r7 (PM's disposition 4, a2 P3-6): the root's mkdir -p and the parent of .gen, observed
  'gen-root-mkdir': { code: 'EIO', setup: () => {}, ...genNotTaken() },
  'gen-parent-mkdir': { code: 'EIO', setup: () => {}, ...genNotTaken() },
  'gen-list': { code: 'EIO', setup: () => {}, ...genNotTaken() },
  'gen-dir-mkdir': { code: 'EIO', setup: () => {}, ...genNotTaken() },
  'gen-mkdir': { code: 'EIO', setup: () => {}, ...genNotTaken() },
  'gen-tmp-mkdir': { code: 'EIO', setup: () => {}, ...genNotTaken() },
  // #4559 r6: the write of every generation tmp fails (the owner's, then the own tomb's): nothing taken.
  'gen-tmp-write': { code: 'EIO', setup: () => {}, ...genNotTaken() },
  // #4559 r6 (review a P1-1): the dead holding's fields cannot be read: not recovered (its write is not read as idle).
  'gen-fields-read': { code: 'EIO', setup: (name) => deadGen(name), ...genNotTaken(false) },
  'gen-owner-tmp': { code: 'EIO', setup: () => {}, ...genNotTaken() },
  'gen-owner-link': { code: 'EIO', setup: () => {}, ...genNotTaken() },
  'gen-postlist': { code: 'EIO', setup: () => {}, ...genNotTaken() },
  'gen-verify-end': { code: 'EIO', setup: () => {}, ...genNotTaken() },
  'gen-verify-owner': { code: 'EIO', setup: () => {}, ...genNotTaken() },
  'gen-end-read': { code: 'EIO', setup: (name) => writeGen(genOf(name), 1, { owner: { pid: deadPid(), token: 'Z' }, end: 'released Z' }), ...genNotTaken() },
  'holder-read': { code: 'EIO', setup: (name) => deadGen(name), ...genNotTaken(false) },
  'holder-pid': { code: 'EPERM', setup: (name) => deadGen(name), ...genNotTaken(false) },
  'holder-group': { code: 'EPERM', setup: (name) => deadGen(name, { pgid: deadPid() }), ...genNotTaken(false) },
  'holder-relist': { code: 'EIO', setup: (name) => deadGen(name), ...genNotTaken(false) },
  'end-tmp': { code: 'EIO', setup: (name) => deadGen(name), ...genNotTaken(false) },
  'end-link': { code: 'EIO', setup: (name) => deadGen(name), ...genNotTaken(false) },
  'ownerless-gen-mtime': { code: 'EIO', setup: (name) => writeGen(genOf(name), 1, { owner: null, mtimeAgoMs: OLD_GEN_MS }), ...genNotTaken(false) },
  'tomb-tmp': { code: 'EIO', setup: (name) => writeGen(genOf(name), 1, { owner: null, mtimeAgoMs: OLD_GEN_MS }), ...genNotTaken(false) },
  'tomb-link': { code: 'EIO', setup: (name) => writeGen(genOf(name), 1, { owner: null, mtimeAgoMs: OLD_GEN_MS }), ...genNotTaken(false) },
  'beacon-gen-end': {
    code: 'EIO',
    reported: true,
    setup: (name) => {
      writeGen(genOf(name), 1, { owner: { pid: deadPid(), token: 'D' }, end: 'dead R' });
      writeOwner(lockOf(root, name), { ...deadOwner('D'), v: 1, g: 1 });
    },
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(readOwnerToken(lockOf(root, name))).toBe('D');
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  // The clean-up's points: a failure leaves the old tmp, and the take goes on.
  'gen-tmp-list': {
    code: 'EIO',
    setup: (name) => void oldGenTmp(name),
    injected: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(fs.readdirSync(`${genOf(name)}.tmp`)).toContain('W.g000000000009.owner');
    },
    control: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(fs.readdirSync(`${genOf(name)}.tmp`)).not.toContain('W.g000000000009.owner');
    },
  },
  'gen-tmp-lstat': {
    code: 'EIO',
    setup: (name) => void oldGenTmp(name),
    injected: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(fs.readdirSync(`${genOf(name)}.tmp`)).toContain('W.g000000000009.owner');
    },
    control: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(fs.readdirSync(`${genOf(name)}.tmp`)).not.toContain('W.g000000000009.owner');
    },
  },
  'gen-tmp-unlink': {
    code: 'EIO',
    setup: () => {},
    injected: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(fs.readdirSync(`${genOf(name)}.tmp`).length, 'the own tmp is left (C8: by age only)').toBeGreaterThan(0);
    },
    control: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(fs.readdirSync(`${genOf(name)}.tmp`)).toEqual([]);
    },
  },
};

const SCENARIOS: Record<string, Scenario> = {
  ...GEN_SCENARIOS,
  pid: {
    code: 'EPERM',
    reported: true,
    setup: (name) => writeOwner(lockOf(root, name), deadOwner('dead')),
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(readOwnerToken(lockOf(root, name))).toBe('dead');
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  group: {
    code: 'EPERM',
    reported: true,
    setup: (name) => writeOwner(lockOf(root, name), deadOwner('dead-group', { pgid: deadPid() })),
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(readOwnerToken(lockOf(root, name))).toBe('dead-group');
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  'list-queue': {
    code: 'EIO',
    reported: true,
    setup: () => {},
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  'list-root': {
    code: 'EACCES',
    reported: true,
    setup: () => {},
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  'gone-lstat': {
    code: 'EIO',
    reported: true,
    setup: (name) => writeGone(name, '111-1', deadOwner('dead-gone')),
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(goneEntries(root, name)).toEqual([`${name}.lock.gone-111-1`]);
    },
    control: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(goneEntries(root, name)).toEqual([]);
    },
  },
  'gone-owner': {
    code: 'EACCES',
    reported: true,
    setup: (name) => writeGone(name, '111-1', deadOwner('dead-gone')),
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(goneEntries(root, name)).toEqual([`${name}.lock.gone-111-1`]);
    },
    control: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(goneEntries(root, name)).toEqual([]);
    },
  },
  'lock-owner': {
    code: 'EACCES',
    reported: true,
    setup: (name) => writeOwner(lockOf(root, name), deadOwner('dead')),
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(readOwnerToken(lockOf(root, name))).toBe('dead');
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  'lock-list': {
    code: 'EIO',
    // A put-back that stopped after its mkdir (§2.7 A) whose record is gone: the empty <lock> is removed first.
    setup: (name) => {
      fs.mkdirSync(lockOf(root, name));
      writeGone(name, '111-1', deadOwner('dead-gone'));
    },
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(true);
    },
    control: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(goneEntries(root, name)).toEqual([]);
    },
  },
  'mkdir-lock': {
    code: 'EACCES',
    setup: () => {},
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
      // TS / sync JS end the acquisition with the errno; bash waits out its budget and names it.
      const said = impl === 'bash' ? r.unknown : r.error;
      expect(said).toMatch(/point=mkdir-lock path=\S+ errno=EACCES/);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  'rename-aside': {
    code: 'EIO',
    setup: (name) => writeOwner(lockOf(root, name), deadOwner('dead')),
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(readOwnerToken(lockOf(root, name))).toBe('dead');
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  'recover-owner': {
    code: 'EIO',
    setup: (name) => writeOwner(lockOf(root, name), deadOwner('dead')),
    injected: (r, name, impl) => {
      notTaken(r, impl);
      // Not known to be the record judged: put back, not deleted.
      expect(readOwnerToken(lockOf(root, name))).toBe('dead');
      expect(goneEntries(root, name)).toEqual([]);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  'restore-mkdir': {
    code: 'EACCES',
    // A put-back that failed earlier: the moved-aside record is alive (§2.7 row 2).
    setup: (name) => writeGone(name, '222-1', liveOwner('live-T1')),
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
      expect(goneEntries(root, name)).toEqual([`${name}.lock.gone-222-1`]);
    },
    control: (r, name, impl) => {
      notTaken(r, impl);
      expect(readOwnerToken(lockOf(root, name))).toBe('live-T1');
      expect(goneEntries(root, name)).toEqual([]);
    },
  },
  'restore-rename': {
    code: 'EIO',
    setup: (name) => writeGone(name, '222-1', liveOwner('live-T1')),
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
      expect(readOwnerToken(path.join(root, `${name}.lock.gone-222-1`))).toBe('live-T1');
    },
    control: (r, name, impl) => {
      notTaken(r, impl);
      expect(readOwnerToken(lockOf(root, name))).toBe('live-T1');
    },
  },
  'reclaim-rename': {
    code: 'EIO',
    setup: (name) => writeGone(name, '111-1', deadOwner('dead-gone')),
    injected: (r, name) => {
      // The record is positively gone, so the lock may be taken — but the moved-aside one is not deleted.
      expect(r.acquired).toBe(true);
      expect(goneEntries(root, name)).toEqual([`${name}.lock.gone-111-1`]);
    },
    control: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(goneEntries(root, name)).toEqual([]);
    },
  },
  'reclaim-owner': {
    code: 'EIO',
    setup: (name) => writeGone(name, '111-1', deadOwner('dead-gone')),
    injected: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(goneEntries(root, name)).toHaveLength(1);
    },
    control: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(goneEntries(root, name)).toEqual([]);
    },
  },
  // Codex 2nd re-review P2: the errno-keeping rmdir of a put-back's empty <lock> (§2.7 A) is a row too.
  'reclaim-rmdir': {
    code: 'EIO',
    reported: true,
    setup: (name) => {
      fs.mkdirSync(lockOf(root, name));
      writeGone(name, '111-1', deadOwner('dead-gone'));
    },
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(true);
      expect(goneEntries(root, name)).toEqual([`${name}.lock.gone-111-1`]);
    },
    control: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(goneEntries(root, name)).toEqual([]);
    },
  },
  'release-owner': {
    code: 'EIO',
    setup: () => {},
    injected: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(r.release).toBe('kept');
      expect(fs.existsSync(lockOf(root, name))).toBe(true);
    },
    control: (r, name) => {
      expect(r.release).toBe('released');
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
    },
  },
  'release-list': {
    code: 'EACCES',
    setup: () => {},
    // While held, someone moved this holder's lock aside (and its put-back failed): §2.7 row 7.
    between: (name) => {
      const from = lockOf(root, name);
      const to = path.join(root, `${name}.lock.gone-999-1`);
      return { fn: () => fs.renameSync(from, to), sh: `mv "${from}" "${to}"` };
    },
    injected: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(goneEntries(root, name)).toEqual([`${name}.lock.gone-999-1`]);
    },
    control: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(goneEntries(root, name)).toEqual([]);
    },
  },
  // #4288 PR1a (D3): the owner's exclusive create and its read-back — a failure there is not a lock
  // taken, and the <lock> this acquisition made is taken out again (no owner-less <lock> is left).
  'owner-create': {
    code: 'EACCES',
    setup: () => {},
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
      const said = impl === 'bash' ? r.unknown : r.error;
      expect(said).toMatch(/point=owner-create path=\S+ errno=EACCES/);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  'owner-readback': {
    code: 'EIO',
    setup: () => {},
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
      const said = impl === 'bash' ? r.unknown : r.error;
      expect(said).toMatch(/point=owner-readback path=\S+ errno=EIO/);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  // D3 with ownerlessGraceMs (run-lock / supervisor.lock's 60 s): an owner-less, empty <lock> 120 s old.
  'ownerless-mtime': {
    code: 'EIO',
    reported: true,
    setup: (name) => ownerlessLock(name, 120_000),
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(true);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  'ownerless-rmdir': {
    code: 'EACCES',
    reported: true,
    setup: (name) => ownerlessLock(name, 120_000),
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(true);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  // #4288 PR1a-f (docs/design/machine-lock-owner-atomic-4288.md): the owner published whole — a failure
  // of the tmp's write, of its close or of the publish's link leaves nothing taken and the <lock> this
  // acquisition made taken out again.
  'owner-write': {
    code: 'EIO',
    setup: () => {},
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  'owner-write-short': {
    code: 'EIO',
    setup: () => {},
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  'owner-close': {
    code: 'EIO',
    setup: () => {},
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  'owner-publish': {
    code: 'EIO',
    setup: () => {},
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  // The tmp's unlink after the publish (F16): taken all the same, the tmp left beside the owner.
  'owner-unlink': {
    code: 'EIO',
    setup: () => {},
    between: (name) => seen(name),
    injected: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(seenText(name)).toMatch(/^\.owner-/m);
    },
    control: (r, name) => {
      expect(r.acquired).toBe(true);
      expect(seenText(name)).not.toMatch(/^\.owner-/m);
    },
  },
  // The undo's rmdir of its own empty <lock> (F18): the write failed, the <lock> is left.
  'lock-rmdir': {
    code: 'EIO',
    alsoFault: 'owner-write=EIO',
    setup: () => {},
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(lockNames(name)).toEqual([]);
    },
    control: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
    },
  },
  // The undo after a read-back that cannot be judged (I2-b): the rename to the own name, the inode check, the link back.
  'owner-undo-rename': {
    code: 'EIO',
    alsoFault: 'owner-readback=EIO',
    setup: () => {},
    injected: (r, name, impl) => {
      notTaken(r, impl);
      // The owner is not removed (F60): only the own tmp goes, no rmdir.
      expect(lockNames(name)).toEqual(['owner']);
    },
    control: (r, name, impl) => {
      notTaken(r, impl);
      // Its own inode (F13): undone and the <lock> taken out.
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
    },
  },
  'owner-undo-lstat': {
    code: 'EIO',
    alsoFault: 'owner-readback=EIO',
    setup: () => {},
    injected: (r, name, impl) => {
      notTaken(r, impl);
      // Not shown to be its own (F14): linked back to <lock>/owner, the own names removed.
      expect(lockNames(name)).toEqual(['owner']);
    },
    control: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
    },
  },
  'owner-undo-link': {
    code: 'EIO',
    alsoFault: 'owner-readback=EIO owner-undo-lstat=EIO',
    setup: () => {},
    injected: (r, name, impl) => {
      notTaken(r, impl);
      // Not linked back (F58's form): .undo-<token> is kept, never removed by a check.
      expect(lockNames(name)?.filter((n) => n !== 'owner').map((n) => n.replace(/-.*/, ''))).toEqual(['.undo']);
    },
    control: (r, name, impl) => {
      notTaken(r, impl);
      expect(lockNames(name)).toEqual(['owner']);
    },
  },
  // I3: an owner-less <lock> of temporaries only, past the production grace (10 min).
  'ownerless-tmp-lstat': {
    code: 'EIO',
    reported: true,
    setup: (name) => ownerlessWith(name, ['.owner-abc'], 700_000),
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(lockNames(name)).toEqual(['.owner-abc']);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  'owner-tmp-pid': {
    code: 'EPERM',
    reported: true,
    setup: (name) => ownerlessWith(name, [`owner.tmp.${deadPid()}`], 700_000),
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(lockNames(name)).toHaveLength(1);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  'ownerless-tmp-unlink': {
    code: 'EIO',
    reported: true,
    setup: (name) => ownerlessWith(name, ['.owner-abc'], 700_000),
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(lockNames(name)).toEqual(['.owner-abc']);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  // I4: an owner of 0 bytes past the fixed grace (10 min) — every head, no grace option needed.
  'empty-owner-move': {
    code: 'EIO',
    reported: true,
    setup: (name) => {
      ownerlessWith(name, [], 700_000, '');
      delete takeDefaults.ownerlessGraceMs;
    },
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(lockNames(name)).toEqual(['owner']);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  // I1-b / I1-c: the option checks of the first acquisition (an injection answers the same refusal).
  'owner-pid': {
    code: 'EINVAL',
    reported: true,
    setup: () => {},
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
  'owner-fields': {
    code: 'EINVAL',
    reported: true,
    setup: () => {},
    injected: (r, name, impl) => {
      notTaken(r, impl);
      expect(fs.existsSync(lockOf(root, name))).toBe(false);
    },
    control: (r) => expect(r.acquired).toBe(true),
  },
};

/**
 * #4559 PR-2: TS's column is the sync JS's (the copy), but these points are reached only with options TS's
 * acquireMachineLock does not take (`ownerlessGraceMs`, D3 / I3: run-lock's and supervisor.lock's) — their
 * rows stay the sync JS's and bash's. Counted: the list is exactly these.
 */
const TS_NOT_REACHED = ['owner-tmp-pid', 'ownerless-mtime', 'ownerless-rmdir', 'ownerless-tmp-lstat', 'ownerless-tmp-unlink'];
const READER_ROWS = OBSERVATION_POINTS.filter((p) => !p.point.startsWith('handoff-')).flatMap((p) =>
  p.impls.filter((impl) => !(impl === 'ts' && TS_NOT_REACHED.includes(p.point))).map((impl) => ({ point: p.point, impl, unknown: p.unknown })),
);

describe('every reader row: an injected failure is unknown, and unknown takes, deletes and releases nothing', () => {
  it('TS_NOT_REACHED names points of both columns whose scenarios need ownerlessGraceMs', () => {
    expect(TS_NOT_REACHED.every((p) => OBSERVATION_POINTS.find((o) => o.point === p)?.impls.includes('ts'))).toBe(true);
    expect(TS_NOT_REACHED.length).toBe(5);
  });

  // #4559 PR-2 (P3, #4559 comment 7183455133): the 5 points are not reached by the published TS (0 calls) and are by
  // the sync JS that passes the grace, from the same setup (1 or more).
  it.each(TS_NOT_REACHED)('%s: 0 calls from TS, 1 or more from the sync JS with the grace (the same setup)', async (point) => {
    const s = SCENARIOS[point];
    const name = `obs-nr-${point}`;
    s.setup(name);
    await take('ts', root, name, { fault: `${point}=${s.code}` });
    expect(lastFaultCalls.get(point) ?? 0).toBe(0);
    removeRoot(root);
    fs.mkdirSync(root);
    s.setup(name);
    await take('sync', root, name, { fault: `${point}=${s.code}` });
    expect(lastFaultCalls.get(point) ?? 0).toBeGreaterThanOrEqual(1);
  }, 30000);

  it('has a scenario for every reader point of the table', () => {
    expect(Object.keys(SCENARIOS).sort()).toEqual([...new Set(READER_ROWS.map((r) => r.point))].sort());
  });

  afterEach(() => {
    rowImpl = null;
    if (rowEnvRoot) fs.rmSync(rowEnvRoot.dir, { recursive: true, force: true });
    rowEnvRoot = null;
  });

  it.each(READER_ROWS)('$impl $point → $unknown', async ({ point, impl }) => {
    const s = SCENARIOS[point];
    const name = `obs-${point}`;
    rowImpl = impl;
    if (impl === 'bash' && s.bashEnvRoot) rowEnvRoot = bashWithEnvRoot();
    const envRoot = rowEnvRoot ? { bashScript: rowEnvRoot.script, env: { CM_T_ENV_ROOT: rowEnvRoot.envRoot } } : {};
    s.setup(name);
    const injected = await take(impl, root, name, { fault: `${point}=${s.code}${s.alsoFault ? ` ${s.alsoFault}` : ''}`, between: s.between?.(name), ...envRoot });
    // #4559 PR-2 (P3, #4559 comment 7183455133): the row ran through TS's seam of this point (not green by not reaching it)
    if (impl === 'ts') expect(lastFaultCalls.get(point) ?? 0, `ts reached ${point}`).toBeGreaterThanOrEqual(1);
    s.injected(injected, name, impl);
    if (s.reported) {
      // fail-closed does not wedge: the wait ended at its budget, naming what it could not observe.
      expect(injected.unknown, `${impl} named the unknown`).toMatch(new RegExp(`^point=${point} path=\\S.* errno=${s.code}$`));
    }

    // The control: the same state, nothing injected.
    removeRoot(root);
    fs.mkdirSync(root);
    s.setup(name);
    s.control(await take(impl, root, name, { fault: s.alsoFault, between: s.between?.(name), ...envRoot }), name, impl);
  }, 30000);
});

describe('real failures, not injected ones', () => {
  it.skipIf(isRoot).each(IMPLS)('%s: a lock root that can be written and searched but not listed (0333) is not read as "nothing moved aside"', async (impl) => {
    const name = 'obs-0333';
    fs.chmodSync(root, 0o333);
    const r = await take(impl, root, name);
    fs.chmodSync(root, 0o755);
    expect(r.acquired).toBe(false);
    expect(r.unknown).toMatch(/^point=list-root path=\S.* errno=EACCES$/);
    // Readable again: taken.
    expect((await take(impl, root, name)).acquired).toBe(true);
  }, 30000);
});

describe('positive controls: the fix taken out takes under the same failure', () => {
  it.skipIf(isRoot)('bash: a reader that globs the root (an unexpanded pattern read as "none") takes past a live moved-aside record when the root cannot be listed', async () => {
    const name = 'obs-glob';
    const legacy = mutatedBash(root, (s) =>
      s.replace(/lock_gone_candidates\(\) \{ # <point> <lock-path>\n/, `lock_gone_candidates() { # <point> <lock-path>
  LGC_LIST=""
  for lgc_g in "$2".gone-*; do [ -d "$lgc_g" ] && LGC_LIST="$LGC_LIST$lgc_g
"; done
  return 0
`),
    );
    writeGone(name, '222-1', liveOwner('live-T1'));
    fs.chmodSync(root, 0o333);
    const legacyResult = await take('bash', root, name, { bashScript: legacy, keep: true });
    const fixed = await (async () => {
      fs.rmSync(lockOf(root, name), { recursive: true, force: true });
      return take('bash', root, name, { keep: true });
    })();
    fs.chmodSync(root, 0o755);
    expect(legacyResult.acquired, 'the glob form took the lock over a live record it could not see').toBe(true);
    expect(fixed.acquired).toBe(false);
  }, 30000);

  it.skipIf(isRoot)('sync JS: a reader that reads a failed root listing as empty takes past a live moved-aside record', async () => {
    const name = 'obs-empty';
    const legacy = await mutatedSync(root, (s) =>
      s.replace("if (listed.state === 'unknown') return { unknown: { point, path: ctx.root, code: listed.code } };", 'if (listed.state === \'unknown\') return { list: [] };'),
    );
    writeGone(name, '222-1', liveOwner('live-T1'));
    fs.chmodSync(root, 0o333);
    const legacyResult = await take('sync', root, name, { syncModule: legacy, keep: true });
    const fixed = await (async () => {
      fs.rmSync(lockOf(root, name), { recursive: true, force: true });
      return take('sync', root, name, { keep: true });
    })();
    fs.chmodSync(root, 0o755);
    expect(legacyResult.acquired).toBe(true);
    expect(fixed.acquired).toBe(false);
  }, 30000);

  it('bash (5th review P2): the same EPERM to the old and the new group check — only the formula differs', () => {
    // The old check (4th version): "someone is there" only when kill -0 succeeds, so any failure read
    // as empty. Both read lock_kill0_raw, where the EPERM is injected, so the comparison is the formula.
    const script = `
eval "$(sed -n '/^# --- machine-wide gate lock/,/^# --- gate execution/p' "$1")"
old_group_is_empty() { lock_kill0_raw group "-$1"; [ "$LKR_RC" -ne 0 ]; }
g=$2
if old_group_is_empty "$g"; then echo "old=empty"; else echo "old=occupied"; fi
if lock_group_is_empty "$g"; then echo "new=empty"; else echo "new=occupied"; fi
`;
    const dead = deadPid();
    const run = (fault: string) =>
      spawnSync('bash', ['-c', script, 'bash', VERIFY_RUN, String(dead)], {
        encoding: 'utf8',
        env: { ...process.env, CM_VERIFY_LOCK_ROOT: root, CM_VERIFY_TEST_OBS_FAULT: fault },
      }).stdout.trim().split('\n');
    expect(run('group=EPERM')).toEqual(['old=empty', 'new=occupied']);
    // Without the injection the group is really empty (ESRCH): both say so.
    expect(run('')).toEqual(['old=empty', 'new=empty']);
  });
});
