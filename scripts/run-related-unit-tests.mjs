#!/usr/bin/env node
/**
 * Runs unit tests related to changed files in the working tree / branch.
 *
 * Used by `/orchestrate` verify gate `unit-related` (Issue #2639).
 * Runs only tests affected by the diff plus tests that scan repository files:
 * their union once, split into at most 8 groups by recorded duration (LPT) and
 * run at the same time, each group a serial `vitest run <files>` (Issue #4577).
 * The durations come from this script's own store (every group's json report,
 * written after the run: #4594) and vitest's results cache of this worktree,
 * then of the other worktrees of the repository (read only: a new worktree has
 * none). vitest's results.json alone keeps only the group that ended last.
 * Changes outside src/ and tests/ do not switch to the whole unit suite
 * (Issue #4467): CI's Unit Tests runs it for every PR.
 * Excludes metadata files (.commandmate/tasks/, dev-reports/, changelog.d/,
 * CHANGELOG.md, docs/module-reference.md).
 *
 * Usage: node scripts/run-related-unit-tests.mjs --base <ref>
 *        node scripts/run-related-unit-tests.mjs --list-selfcheck --base <ref>
 *          prints the tests a worker's self-check runs, and runs none (Issue #4868)
 *        node scripts/run-related-unit-tests.mjs --list-first --base <ref>
 *          prints the short list of tests to run first, and runs none (Issue #5076)
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync, spawn } from 'child_process';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';

/**
 * Collects changed files against base ref using git.
 *
 * @param {{ cwd: string, base: string }} options
 * @returns {{ mergeBase: string, files: string[] }}
 */
export function collectChangedFiles({ cwd, base }) {
  try {
    const mergeBase = execFileSync('git', ['merge-base', base, 'HEAD'], {
      cwd,
      encoding: 'utf-8',
    }).trim();

    const diffMerge = execFileSync('git', ['diff', '--name-only', mergeBase, 'HEAD'], {
      cwd,
      encoding: 'utf-8',
    });

    const diffHead = execFileSync('git', ['diff', '--name-only', 'HEAD'], {
      cwd,
      encoding: 'utf-8',
    });

    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
      cwd,
      encoding: 'utf-8',
    });

    const set = new Set();
    for (const output of [diffMerge, diffHead, untracked]) {
      for (const line of output.split('\n')) {
        const trimmed = line.trim();
        if (trimmed) {
          set.add(trimmed);
        }
      }
    }

    const files = Array.from(set).sort();
    return { mergeBase, files };
  } catch (error) {
    const msg = error.stderr ? error.stderr.toString().trim() : error.message;
    throw new Error(`collectChangedFiles failed: ${msg}`);
  }
}

/**
 * Classifies file changes into 'none', 'related', or 'full'.
 * 'full' only marks "this used to run the whole suite" (#4467); main() does not run the whole suite.
 *
 * @param {string[]} files
 * @returns {{ mode: 'none' | 'related' | 'full', reason: string | null, considered: string[] }}
 */
export function classifyChanges(files) {
  const considered = [];
  for (const file of files) {
    if (
      file.startsWith('.commandmate/tasks/') ||
      file.startsWith('dev-reports/') ||
      file.startsWith('changelog.d/') ||
      file === 'CHANGELOG.md' ||
      file === 'docs/module-reference.md'
    ) {
      continue;
    }
    considered.push(file);
  }

  if (considered.length === 0) {
    return { mode: 'none', reason: null, considered: [] };
  }

  const srcPattern = /^src\/.+\.(ts|tsx|js|jsx|mjs|cjs)$/;
  const testPattern = /^tests\/(unit|helpers)\/.+\.(ts|tsx)$/;

  const unmatched = [];
  for (const file of considered) {
    if (!srcPattern.test(file) && !testPattern.test(file)) {
      unmatched.push(file);
    }
  }

  if (unmatched.length === 0) {
    return { mode: 'related', reason: null, considered };
  }

  const sortedUnmatched = unmatched.slice().sort();
  return { mode: 'full', reason: sortedUnmatched[0], considered };
}

/**
 * Finds unit tests in tests/unit/ that scan repo files.
 *
 * @param {{ root: string }} options
 * @returns {string[]} sorted relative paths
 */
export function findTextScanTests({ root }) {
  const unitDir = path.join(root, 'tests', 'unit');
  if (!fs.existsSync(unitDir)) {
    return [];
  }

  const regexA = /\b(readFileSync|readdirSync|globSync|execSync|execFileSync|spawnSync)\s*\(/;
  const regexB = /['"`](src|\.claude|\.github|\.commandmate|docs|locales|scripts|tests)\/|REPO_ROOT|repoRoot|process\.cwd\(\)|__dirname/;

  const results = [];

  function scan(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scan(fullPath);
      } else if (
        entry.isFile() &&
        (entry.name.endsWith('.test.ts') || entry.name.endsWith('.test.tsx'))
      ) {
        const content = fs.readFileSync(fullPath, 'utf-8');
        if (regexA.test(content) && regexB.test(content)) {
          const rel = path.relative(root, fullPath).split(path.sep).join('/');
          results.push(rel);
        }
      }
    }
  }

  scan(unitDir);
  return results.sort();
}

/**
 * Changed files `vitest related` can trace through the module graph (#4467).
 */
const TRACEABLE_PATTERN = /^(src|tests|scripts)\/.+\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

/**
 * Picks the changed files to hand to `vitest related`: traceable code that still
 * exists (a deleted file cannot be resolved).
 *
 * @param {string[]} files
 * @param {string} root
 * @returns {string[]}
 */
export function traceableFiles(files, root) {
  return files.filter((file) => TRACEABLE_PATTERN.test(file) && fs.existsSync(path.join(root, file)));
}

/*
 * Issue #4577: the union of the related set and the text-scan set, run once,
 * split into at most MAX_GROUPS groups by LPT over vitest's recorded file
 * durations. Each group is a plain `vitest run <files>` (serial under the gate's
 * CI=true), all groups at once, each in its own short TMPDIR.
 */

/** Groups run at once (#4963: 4 -> 8; the longest single file, about 5 minutes, bounds what more would save). CI runs its unit tests as 12 shards. */
export const MAX_GROUPS = 8;

/**
 * Base of each group's TMPDIR. Short on purpose: the real-tmux tests put a
 * unix socket about 50 bytes below their own mkdtemp, and macOS allows 104.
 */
export const SHARD_TMP_PREFIX = '/tmp/cms';

/**
 * The longest a signalled run waits for what it signalled to end before it
 * removes the temp dirs (#4669): a vitest that ends late makes the work dir
 * again to write its report. Shorter than the 5 s after which the gate SIGKILLs
 * the whole group (gate-runner.ts SIGKILL_GRACE_MS).
 */
export const SIGNAL_WAIT_MS = 3000;

/** How often that wait looks at the processes it waits for. */
const SIGNAL_POLL_MS = 20;

/** The longest one `ps` may take: the first is read before the wait, inside the gate's 5 s (#4669). */
const PS_TIMEOUT_MS = 1000;

/** @param {number} pid */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const LOG_PREFIX = 'run-related-unit-tests:';

/**
 * @param {string[]} related
 * @param {string[]} textscan
 * @returns {{ files: string[], related: number, textscan: number, overlap: number }}
 */
export function unionSets(related, textscan) {
  const r = new Set(related);
  const t = new Set(textscan);
  let overlap = 0;
  for (const f of t) {
    if (r.has(f)) overlap++;
  }
  const files = Array.from(new Set([...r, ...t])).sort();
  return { files, related: r.size, textscan: t.size, overlap };
}

/**
 * Reads vitest's own results cache (`node_modules/.vite/vitest/<hash>/results.json`)
 * for per-file durations. Never throws: a missing or unreadable cache only means
 * the split falls back to equal weights; it never changes which files run.
 *
 * @param {{ root: string }} options
 * @returns {{ status: 'ok' | 'missing' | 'corrupt', durations: Map<string, number>, mtimeMs: number }} mtimeMs: the newest results.json read (0 when none)
 */
export function readDurationCache({ root }) {
  /** @type {Map<string, number>} */
  const durations = new Map();
  const base = path.join(root, 'node_modules', '.vite', 'vitest');
  let files = [];
  try {
    files = fs
      .readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(base, e.name, 'results.json'))
      .filter((f) => fs.existsSync(f));
  } catch {
    files = [];
  }
  if (files.length === 0) {
    return { status: 'missing', durations, mtimeMs: 0 };
  }
  let mtimeMs = 0;
  try {
    for (const file of files) {
      mtimeMs = Math.max(mtimeMs, fs.statSync(file).mtimeMs);
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (!parsed || typeof parsed.version !== 'string' || !Array.isArray(parsed.results)) {
        throw new Error('unexpected shape');
      }
      for (const entry of parsed.results) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string') {
          throw new Error('unexpected entry');
        }
        const key = entry[0];
        const rel = key.slice(key.indexOf(':') + 1);
        const duration = entry[1] && entry[1].duration;
        if (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) {
          durations.set(rel, Math.max(durations.get(rel) ?? 0, duration));
        }
      }
    }
  } catch {
    return { status: 'corrupt', durations: new Map(), mtimeMs: 0 };
  }
  return { status: 'ok', durations, mtimeMs };
}

/**
 * What vitest's results cache of `root` holds now, as one hash of every
 * results.json (path and bytes); null when there is none (#4594). The store
 * records it when written: a different one later means vitest wrote its cache
 * after the store, whatever the file times say (their resolution and order
 * differ between file systems).
 *
 * @param {{ root: string }} options
 * @returns {string | null}
 */
export function vitestCacheSignature({ root }) {
  const base = path.join(root, 'node_modules', '.vite', 'vitest');
  try {
    const files = fs
      .readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(e.name, 'results.json'))
      .filter((f) => fs.existsSync(path.join(base, f)))
      .sort();
    if (files.length === 0) return null;
    const hash = createHash('sha256');
    for (const f of files) {
      hash.update(`${f}\0`);
      hash.update(fs.readFileSync(path.join(base, f)));
      hash.update('\0');
    }
    return hash.digest('hex');
  } catch {
    return null;
  }
}

/**
 * Where this script keeps every file's duration (#4594), apart from vitest's
 * own results cache: the groups write that one at the same time and only the
 * last group's files survive there.
 */
export const DURATION_STORE = path.join('node_modules', '.cache', 'cm-related', 'durations.json');

const DURATION_STORE_VERSION = 1;

/**
 * Reads this script's own duration store (#4594). Never throws: a missing or
 * broken store only means the split uses the other records.
 *
 * @param {{ root: string }} options
 * @returns {{ status: 'ok' | 'missing' | 'corrupt', durations: Map<string, number>, mtimeMs: number, vitestCache: string | null, error?: string }}
 *   vitestCache: the signature of vitest's results cache when the store was written
 */
export function readDurationStore({ root }) {
  /** @type {Map<string, number>} */
  const durations = new Map();
  const file = path.join(root, DURATION_STORE);
  let text;
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
    text = fs.readFileSync(file, 'utf-8');
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { status: 'missing', durations, mtimeMs: 0, vitestCache: null };
    }
    return { status: 'corrupt', durations, mtimeMs: 0, vitestCache: null, error: /** @type {Error} */ (error).message };
  }
  let vitestCache = null;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || parsed.version !== DURATION_STORE_VERSION || !parsed.durations || typeof parsed.durations !== 'object' || Array.isArray(parsed.durations)) {
      throw new Error('unexpected shape');
    }
    for (const [rel, duration] of Object.entries(parsed.durations)) {
      if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) {
        throw new Error(`unexpected duration for ${rel}`);
      }
      durations.set(rel, duration);
    }
    if (typeof parsed.vitestCache === 'string') vitestCache = parsed.vitestCache;
  } catch (error) {
    return { status: 'corrupt', durations: new Map(), mtimeMs: 0, vitestCache: null, error: /** @type {Error} */ (error).message };
  }
  return { status: 'ok', durations, mtimeMs, vitestCache };
}

/**
 * Writes `durations` into the own store (#4594), over what it already holds:
 * a file of this run takes this run's value, a file not run keeps its record.
 * A temp file then a rename, so a reader never sees half a file. Never throws:
 * a store that cannot be written only means the next split knows less.
 *
 * @param {{ root: string, durations: Map<string, number> }} options
 * @returns {{ status: 'written', count: number } | { status: 'failed', error: string }}
 */
export function writeDurationStore({ root, durations }) {
  const file = path.join(root, DURATION_STORE);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    const prev = readDurationStore({ root });
    /** @type {Record<string, number>} */
    const all = {};
    for (const [rel, d] of prev.durations) all[rel] = d;
    for (const [rel, d] of durations) all[rel] = d;
    const sorted = Object.fromEntries(Object.keys(all).sort().map((k) => [k, all[k]]));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // What vitest's cache holds now, after the groups wrote it: a later change is newer than the store.
    const vitestCache = vitestCacheSignature({ root });
    fs.writeFileSync(tmp, `${JSON.stringify({ version: DURATION_STORE_VERSION, vitestCache, durations: sorted })}\n`);
    fs.renameSync(tmp, file);
    return { status: 'written', count: Object.keys(sorted).length };
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
    return { status: 'failed', error: /** @type {Error} */ (error).message || String(error) };
  }
}

/**
 * This worktree's durations (#4594): the own store first, then vitest's
 * results cache for the files the store does not hold. A results.json changed
 * since the store was written (vitest run by hand after the gate) is newer than
 * the store: then its files take its values. Newer means a signature other than
 * the one the store recorded, never the file times.
 *
 * @param {{ durations: Map<string, number>, vitestCache: string | null }} store
 * @param {{ durations: Map<string, number>, signature: string | null }} cache
 * @returns {Map<string, number>}
 */
export function ownDurations(store, cache) {
  const cacheIsNewer = cache.signature !== null && cache.signature !== store.vitestCache;
  const [older, newer] = cacheIsNewer ? [store, cache] : [cache, store];
  const out = new Map(older.durations);
  for (const [rel, d] of newer.durations) out.set(rel, d);
  return out;
}

/**
 * A worktree's durations as another worktree reads them (#4594): its own store
 * first, then its vitest results cache. Same result shape as readDurationCache.
 *
 * @param {{ root: string }} options
 * @returns {{ status: 'ok' | 'missing' | 'corrupt', durations: Map<string, number>, mtimeMs: number }}
 */
export function readWorktreeDurations({ root }) {
  const store = readDurationStore({ root });
  const cache = readDurationCache({ root });
  const durations = ownDurations(store, { durations: cache.durations, signature: vitestCacheSignature({ root }) });
  if (durations.size === 0) {
    return { status: cache.status, durations, mtimeMs: 0 };
  }
  return { status: 'ok', durations, mtimeMs: Math.max(store.mtimeMs, cache.mtimeMs) };
}

/**
 * The other worktrees of the repository `root` belongs to, from
 * `git worktree list --porcelain` (the main checkout included, `root` itself
 * excluded). Throws when git cannot list them.
 *
 * @param {{ root: string }} options
 * @returns {string[]} absolute paths
 */
export function listOtherWorktrees({ root }) {
  const outText = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: root,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 30_000,
  });
  const real = (/** @type {string} */ p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const self = real(root);
  return outText
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
    .filter((p) => p && real(p) !== self);
}

/**
 * Reads vitest's results cache of every other worktree, READ ONLY (#4577 段 2):
 * a new worktree's first run has no cache of its own. Never throws: a worktree
 * whose cache is missing or broken is skipped, and a failing `git worktree list`
 * means no peers (the split falls back to today's weights).
 *
 * @param {{ root: string, listWorktrees?: typeof listOtherWorktrees, readCache?: typeof readDurationCache }} options
 * @returns {{ status: 'ok' | 'unavailable', count: number, peers: { name: string, durations: Map<string, number>, mtimeMs: number }[] }}
 *   peers: the readable caches, newest results.json first; count: the other worktrees found
 */
export function readPeerDurationCaches({ root, listWorktrees = listOtherWorktrees, readCache = readWorktreeDurations }) {
  let others;
  try {
    others = listWorktrees({ root });
  } catch {
    return { status: 'unavailable', count: 0, peers: [] };
  }
  /** @type {{ name: string, durations: Map<string, number>, mtimeMs: number }[]} */
  const peers = [];
  for (const other of others) {
    try {
      const c = readCache({ root: other });
      if (c.status === 'ok' && c.durations.size > 0) {
        peers.push({ name: path.basename(other), durations: c.durations, mtimeMs: c.mtimeMs ?? 0 });
      }
    } catch {
      // skipped: only the split could change
    }
  }
  peers.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { status: 'ok', count: others.length, peers };
}

/**
 * The durations baseline kept in the repository (#4594, 受入 3): the files of
 * 5 s or more, measured once by hand (`--write-baseline --source`). A worktree
 * with no record at all (a fresh clone) weighed every file 1, so LPT dealt the
 * files out by path and the heavy ones piled up in 2 groups (917 s).
 */
export const BASELINE_FILE = path.join('scripts', 'related-durations-baseline.json');

const BASELINE_VERSION = 1;

/** The baseline keeps only the files at least this long: the light ones split fine by the median. */
export const BASELINE_MIN_MS = 5000;

/**
 * Reads the repository's durations baseline (#4594). Never throws: a missing,
 * broken or other-version file is an empty baseline, and the split is then the
 * split without one.
 *
 * @param {{ root: string }} options
 * @returns {{ status: 'ok' | 'missing' | 'corrupt', durations: Map<string, number>, error?: string }}
 */
export function readBaselineDurations({ root }) {
  /** @type {Map<string, number>} */
  const durations = new Map();
  let text;
  try {
    text = fs.readFileSync(path.join(root, BASELINE_FILE), 'utf-8');
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'missing', durations };
    return { status: 'corrupt', durations, error: /** @type {Error} */ (error).message };
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || parsed.version !== BASELINE_VERSION || !parsed.durations || typeof parsed.durations !== 'object' || Array.isArray(parsed.durations)) {
      throw new Error('unexpected shape');
    }
    for (const [rel, duration] of Object.entries(parsed.durations)) {
      if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) {
        throw new Error(`unexpected duration for ${rel}`);
      }
      durations.set(rel, duration);
    }
  } catch (error) {
    return { status: 'corrupt', durations: new Map(), error: /** @type {Error} */ (error).message };
  }
  return { status: 'ok', durations };
}

/**
 * The duration of each file of `files`: the own cache first, then the other
 * worktrees in the order given (newest first), then the repository's baseline
 * (#4594). Files found nowhere are left out (splitLpt weighs them by the
 * median, or equally).
 *
 * @param {string[]} files
 * @param {Map<string, number>} own
 * @param {{ name: string, durations: Map<string, number> }[]} peers
 * @param {Map<string, number>} [baseline]
 * @returns {{ durations: Map<string, number>, own: number, peer: number, byPeer: [string, number][], none: number, baseline: number }}
 */
export function mergeDurations(files, own, peers, baseline = new Map()) {
  /** @type {Map<string, number>} */
  const durations = new Map();
  /** @type {Map<string, number>} */
  const byPeer = new Map();
  let ownCount = 0;
  let peerCount = 0;
  let baselineCount = 0;
  for (const f of files) {
    if (own.has(f)) {
      durations.set(f, /** @type {number} */ (own.get(f)));
      ownCount++;
      continue;
    }
    const hit = peers.find((p) => p.durations.has(f));
    if (hit) {
      durations.set(f, /** @type {number} */ (hit.durations.get(f)));
      byPeer.set(hit.name, (byPeer.get(hit.name) ?? 0) + 1);
      peerCount++;
      continue;
    }
    if (baseline.has(f)) {
      durations.set(f, /** @type {number} */ (baseline.get(f)));
      baselineCount++;
    }
  }
  const order = peers.map((p) => p.name);
  const list = /** @type {[string, number][]} */ ([...byPeer.entries()]).sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
  return {
    durations,
    own: ownCount,
    peer: peerCount,
    byPeer: list,
    none: files.length - ownCount - peerCount - baselineCount,
    baseline: baselineCount,
  };
}

/**
 * What a file with no record weighs when the only records of the set are the
 * repository's baseline (#4640): the baseline keeps the files of 5 s or more, so
 * its median is 9,695 ms and the 1,351 light files were estimated 5.4 times
 * their true duration (every group read `expected=3722.7s`; the truth was about
 * 690 s). The value is the mean duration of the 1,351 files under 5 s in the
 * judge's C1 measure (1430 files, no cache, 2026-11-27): 295.7 ms, rounded.
 */
export const NO_RECORD_DEFAULT_MS = 300;

/**
 * The options `splitLpt` takes for a merged set (#4640): the no-record default
 * only when the baseline is the sole source of weights (own 0, peer 0, baseline
 * 1 or more). With any own or peer record the median of the recorded files stays
 * the default, as before (I1).
 *
 * @param {{ own: number, peer: number, baseline?: number }} merged
 * @returns {{ defaultWeight: number } | undefined}
 */
export function splitOptionsFor(merged) {
  if (merged.own === 0 && merged.peer === 0 && (merged.baseline ?? 0) >= 1) {
    return { defaultWeight: NO_RECORD_DEFAULT_MS };
  }
  return undefined;
}

/**
 * Longest-processing-time-first: each file, heaviest first, goes to the group
 * with the smallest load so far; between equal loads, to the one with fewer
 * files. A file without a record weighs `options.defaultWeight` when it is
 * given, else the median of the recorded files in the set (1 if none is
 * recorded). No group is left empty: an empty group has load 0 and 0 files, so
 * it is always a minimum while it exists (weights are >= 0).
 *
 * @param {string[]} files
 * @param {Map<string, number>} durations
 * @param {number} [maxGroups]
 * @param {{ defaultWeight?: number }} [options] the weight of a file with no record (#4640)
 * @returns {{ groups: string[][], expectedMs: number[], defaultWeight: number, known: number }}
 */
export function splitLpt(files, durations, maxGroups = MAX_GROUPS, options = {}) {
  const recorded = files
    .filter((f) => durations.has(f))
    .map((f) => /** @type {number} */ (durations.get(f)))
    .sort((a, b) => a - b);
  let defaultWeight = 1;
  if (recorded.length > 0) {
    const mid = Math.floor(recorded.length / 2);
    defaultWeight = recorded.length % 2 === 1 ? recorded[mid] : (recorded[mid - 1] + recorded[mid]) / 2;
  }
  if (typeof options.defaultWeight === 'number') defaultWeight = options.defaultWeight;
  const n = Math.min(Math.max(1, maxGroups), files.length);
  /** @type {string[][]} */
  const groups = Array.from({ length: n }, () => []);
  const expectedMs = Array.from({ length: n }, () => 0);
  const weighted = files
    .map((f) => ({ f, w: durations.has(f) ? /** @type {number} */ (durations.get(f)) : defaultWeight }))
    .sort((a, b) => b.w - a.w || (a.f < b.f ? -1 : a.f > b.f ? 1 : 0));
  for (const { f, w } of weighted) {
    let best = 0;
    for (let i = 1; i < n; i++) {
      if (
        expectedMs[i] < expectedMs[best] ||
        (expectedMs[i] === expectedMs[best] && groups[i].length < groups[best].length)
      ) {
        best = i;
      }
    }
    groups[best].push(f);
    expectedMs[best] += w;
  }
  for (const g of groups) g.sort();
  return { groups, expectedMs, defaultWeight, known: recorded.length };
}

/**
 * A path vitest reports, relative to root with '/' separators. vitest reports
 * real paths (/private/var/... on macOS for a root under /var/...).
 *
 * @param {string} root
 * @param {string} abs
 * @returns {string}
 */
function toRootRelative(root, abs) {
  let base = root;
  try {
    const real = fs.realpathSync(root);
    if (abs.startsWith(real + path.sep)) base = real;
  } catch {
    base = root;
  }
  return path.relative(base, abs).split(path.sep).join('/');
}

/**
 * The related set, resolved the way `vitest run --changed` / `vitest related`
 * resolve it, through vitest's Node API (`vitest list` has no `--related`).
 *
 * @param {{
 *   root: string,
 *   mode: 'related' | 'full',
 *   mergeBase: string,
 *   traced: string[],
 *   loadVitest?: () => Promise<any>,
 * }} options
 * @returns {Promise<string[]>} sorted paths relative to root
 */
export async function collectRelatedSet({ root, mode, mergeBase, traced, loadVitest }) {
  if (mode === 'full' && traced.length === 0) {
    return [];
  }
  const { createVitest } = await (loadVitest ?? (() => import('vitest/node')))();
  const options =
    mode === 'related'
      ? { changed: mergeBase }
      : { related: traced.map((f) => path.resolve(root, f)), dir: 'tests/unit' };
  const filters = mode === 'related' ? ['tests/unit'] : [];
  const ctx = await createVitest('test', { root, watch: false, run: true, passWithNoTests: true, ...options });
  try {
    const specs = await ctx.getRelevantTestSpecifications(filters);
    const rel = specs.map((/** @type {{ moduleId: string }} */ s) => toRootRelative(root, s.moduleId));
    return Array.from(new Set(rel)).sort();
  } finally {
    await ctx.close();
  }
}

/**
 * Runs one group, its stdout and stderr into `logPath`.
 *
 * @param {{
 *   cmd: string,
 *   args: string[],
 *   cwd: string,
 *   env: Record<string, string | undefined>,
 *   logPath: string,
 *   onChild?: (child: import('child_process').ChildProcess | null) => void,
 * }} call
 * @returns {Promise<{ code: number | null, signal: string | null, error?: Error }>}
 */
export function runGroupProcess({ cmd, args, cwd, env, logPath, onChild }) {
  return new Promise((resolve) => {
    let fd;
    try {
      fd = fs.openSync(logPath, 'w');
    } catch (error) {
      resolve({ code: null, signal: null, error: /** @type {Error} */ (error) });
      return;
    }
    let settled = false;
    /** @param {{ code: number | null, signal: string | null, error?: Error }} r */
    const done = (r) => {
      if (settled) return;
      settled = true;
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
      if (onChild) onChild(null);
      resolve(r);
    };
    try {
      // Not detached: the group's vitest and its pool workers stay in this
      // script's process group, which is the group the gate signals (SIGTERM,
      // then SIGKILL after 5 s), so the gate stops them directly (#4577 r3).
      const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', fd, fd] });
      if (onChild) onChild(child);
      child.on('error', (error) => done({ code: null, signal: null, error }));
      child.on('close', (code, signal) => done({ code, signal }));
    } catch (error) {
      done({ code: null, signal: null, error: /** @type {Error} */ (error) });
    }
  });
}

/**
 * Reads a group's vitest json report: the files it ran and the failed tests.
 *
 * @param {string} reportPath
 * @param {string} root
 * @returns {{ ran: string[], failed: string[], durations: Map<string, number> } | null} null when unreadable
 */
function readGroupReport(reportPath, root) {
  try {
    const json = JSON.parse(fs.readFileSync(reportPath, 'utf-8'));
    if (!json || !Array.isArray(json.testResults)) return null;
    const ran = [];
    const failed = [];
    /** @type {Map<string, number>} */
    const durations = new Map();
    for (const file of json.testResults) {
      const rel = toRootRelative(root, String(file.name));
      ran.push(rel);
      // #4594: vitest's json report gives each file startTime / endTime (ms).
      const ms = Number(file.endTime) - Number(file.startTime);
      if (Number.isFinite(ms) && ms >= 0) durations.set(rel, ms);
      const failedCases = (Array.isArray(file.assertionResults) ? file.assertionResults : []).filter(
        (/** @type {{ status: string }} */ a) => a.status === 'failed'
      );
      for (const a of failedCases) {
        failed.push(`${rel} > ${a.fullName}`);
      }
      if (file.status === 'failed' && failedCases.length === 0) {
        const first = String(file.message ?? '').split('\n')[0];
        failed.push(`${rel} > (file failed${first ? `: ${first}` : ''})`);
      }
    }
    return { ran, failed, durations };
  } catch {
    return null;
  }
}

/**
 * Picks a base for the groups' TMPDIRs: the short SHARD_TMP_PREFIX where /tmp exists.
 *
 * @returns {string}
 */
function defaultTmpBase() {
  return fs.existsSync(path.dirname(SHARD_TMP_PREFIX)) ? SHARD_TMP_PREFIX : path.join(os.tmpdir(), 'cms');
}

/**
 * `--write-baseline --source <text> [--allow-drop]` (#4594, #4640): writes this
 * worktree's own records (the own store, then vitest's cache) of BASELINE_MIN_MS
 * or more into the repository's baseline, rounded, in path order. Updated by
 * hand only: whoever updates it says where the measure came from. Runs no test.
 *
 * #4640: the own records of a worktree that ran part of the suite would drop the
 * heavy files it did not run from the baseline, silently. So when a path of the
 * current baseline is not in the new content and its file is still in the
 * repository, nothing is written: exit 1 and the paths on stderr. `--allow-drop`
 * writes such a drop; a path whose file has left the repository is dropped
 * without the flag.
 *
 * #4640 P3-1: a current baseline that reads neither `ok` nor `missing` (corrupt)
 * has no paths to compare against, so it too stops the write without
 * `--allow-drop` (one line on stderr says why).
 *
 * exit 0 written; exit 1 no own record long enough, a path would be dropped, the
 * current baseline is corrupt, or the file could not be written (the existing
 * baseline is kept); exit 2 no `--source`, a `--source` value that begins with
 * `--`, or an argument other than `--source <text>` / `--allow-drop`.
 *
 * @param {string[]} argv the arguments after `--write-baseline`
 * @param {{ root: string, log: (msg: string) => void, now: () => Date, readCache: typeof readDurationCache, readStore: typeof readDurationStore, readBaseline: typeof readBaselineDurations }} deps
 * @returns {number}
 */
function writeBaseline(argv, { root, log, now, readCache, readStore, readBaseline }) {
  const usage = 'Usage: node scripts/run-related-unit-tests.mjs --write-baseline --source "<where the measure came from>" [--allow-drop]';
  /** @type {string | null} */
  let source = null;
  let allowDrop = false;
  for (let i = 0; i < argv.length; i++) {
    // #4640 P3-2: a value that begins with `--` is another flag, not the source
    // (`--source --allow-drop` used to record the source as "--allow-drop").
    if (
      argv[i] === '--source' &&
      source === null &&
      i + 1 < argv.length &&
      argv[i + 1].trim() &&
      !argv[i + 1].startsWith('--')
    ) {
      source = argv[i + 1];
      i++;
    } else if (argv[i] === '--allow-drop' && !allowDrop) {
      allowDrop = true;
    } else {
      console.error(usage);
      return 2;
    }
  }
  if (source === null) {
    console.error(usage);
    return 2;
  }
  const cache = readCache({ root });
  const own = ownDurations(readStore({ root }), { durations: cache.durations, signature: vitestCacheSignature({ root }) });
  const keys = [...own.keys()].filter((rel) => /** @type {number} */ (own.get(rel)) >= BASELINE_MIN_MS).sort();
  if (keys.length === 0) {
    console.error(`${LOG_PREFIX} write-baseline: no own record of ${BASELINE_MIN_MS} ms or more; ${BASELINE_FILE} not written`);
    return 1;
  }
  const current = readBaseline({ root });
  // #4640 P3-1: a baseline that reads neither ok nor missing has no paths to
  // compare against (a corrupt file is an empty Map), so the count of dropped
  // paths would be 0 and a partial worktree would overwrite it silently.
  if (current.status !== 'ok' && current.status !== 'missing' && !allowDrop) {
    console.error(
      `${LOG_PREFIX} write-baseline: the current ${BASELINE_FILE} is ${current.status}${current.error ? ` (${current.error})` : ''}; not written (--allow-drop writes it)`
    );
    return 1;
  }
  // #4640: a baseline path this write would lose, whose file is still there.
  const written = new Set(keys);
  const dropped = [...current.durations.keys()]
    .filter((rel) => !written.has(rel) && fs.existsSync(path.join(root, rel)))
    .sort();
  if (dropped.length > 0 && !allowDrop) {
    for (const rel of dropped) {
      console.error(`${LOG_PREFIX} write-baseline: would drop ${rel}, still in the repository`);
    }
    console.error(
      `${LOG_PREFIX} write-baseline: ${dropped.length} path(s) would be dropped; ${BASELINE_FILE} not written (--allow-drop writes it)`
    );
    return 1;
  }
  const d = now();
  const measuredAt = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const body = {
    version: BASELINE_VERSION,
    measuredAt,
    source,
    durations: Object.fromEntries(keys.map((rel) => [rel, Math.round(/** @type {number} */ (own.get(rel)))])),
  };
  const file = path.join(root, BASELINE_FILE);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
    console.error(`${LOG_PREFIX} write-baseline: ${BASELINE_FILE} not written: ${/** @type {Error} */ (error).message || String(error)}`);
    return 1;
  }
  log(`${LOG_PREFIX} write-baseline files=${keys.length} measuredAt=${measuredAt} -> ${BASELINE_FILE}`);
  return 0;
}

/*
 * Issue #4868: `--list-selfcheck --base <ref>` prints the tests a worker's
 * self-check should run, one path a line, and runs nothing. The list is the
 * union of four sets: the gate's related set, every guard, the text-scan tests
 * whose text names something the diff touched, and the tests that walk the tree.
 * The gate (`--base <ref>`) shares the functions above and is not changed by it.
 *
 * Issue #5076: `--list-first --base <ref>` prints a short list from the same parts
 * (changed tests, guards, tree walkers, the tests naming a changed file's path),
 * without vitest's API. Both mouths also follow a test's imports inside tests/ to
 * the file that names the path: choosing by the test's own text missed tests that
 * read a script through a helper (#4923).
 */

/** Where an untracked, uncommitted or ignored file changes what the self-check reads. */
const SELFCHECK_WATCHED = ['src', 'tests', 'scripts'];

/** Where a worker keeps its contract and notes. An untracked file here is not of the diff and not news; a tracked one is both. */
const SELFCHECK_OWN_NOTES = /^(\.commandmate\/tasks|dev-reports)\//;

const SELFCHECK_CODE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const SELFCHECK_GUARDS = 'tests/unit/guards/';
const SELFCHECK_DOCS = 'tests/unit/docs/';
/** The last line of the list. Whoever runs the list looks for it: a list without it is cut short. */
const SELFCHECK_LAST_LINE = 'tests/unit/docs';

/** Every route exports some of these; a route is matched by its path and its directory. */
const HTTP_METHOD_EXPORTS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/** A test that walks the tree: a walking call, and the text of a root it could walk. Both. */
const WALK_CALL = /\breaddirSync\b|\breaddir\(|\bwalkTree\b|globSync|ls-files|['"]grep['"]/;
const WALK_ROOT = /['"`](?:\.\.?\/)*(src|tests|scripts)(\/(unit|lib|app|components|cli))?\/?['"`]/;

/** Why there is no list: `code` 2 (it could not be made) or 3 (commit first). */
class SelfcheckStop extends Error {
  /**
   * @param {number} code
   * @param {string[]} lines
   */
  constructor(code, lines) {
    super(lines.join('\n'));
    this.code = code;
    this.lines = lines;
  }
}

/**
 * @param {string} root
 * @param {string[]} args
 * @returns {string}
 */
function selfcheckGit(root, args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf-8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const e = /** @type {Error & { stderr?: string }} */ (error);
    const why = (e.stderr ? String(e.stderr).trim() : '') || e.message;
    throw new SelfcheckStop(2, [`git ${args[0]} failed: ${why}`]);
  }
}

/** @param {string} text */
const splitNul = (text) => text.split('\0').filter(Boolean);

/**
 * The paths of `git status --porcelain=v1 -z`: a rename or copy record is
 * followed by its old path, and both count.
 *
 * @param {string} text
 * @returns {{ file: string, untracked: boolean }[]}
 */
function statusPaths(text) {
  const fields = splitNul(text);
  const paths = [];
  for (let i = 0; i < fields.length; i++) {
    const code = fields[i].slice(0, 2);
    paths.push({ file: fields[i].slice(3), untracked: code === '??' });
    if (/[RC]/.test(code) && i + 1 < fields.length) paths.push({ file: fields[++i], untracked: false });
  }
  return paths;
}

/**
 * What git says about the worktree now.
 *
 * @param {string} root
 * @returns {{ head: string, uncommitted: string[], ignored: string[], outside: string[], key: string }}
 *   uncommitted / ignored: under SELFCHECK_WATCHED; outside: uncommitted elsewhere; key: equal only when nothing changed
 */
function selfcheckState(root) {
  const head = selfcheckGit(root, ['rev-parse', 'HEAD']).trim();
  // --untracked-files=all also overrides status.showUntrackedFiles=no.
  const status = ['status', '--porcelain=v1', '-z', '--untracked-files=all'];
  const watched = selfcheckGit(root, [...status, '--', ...SELFCHECK_WATCHED]);
  const ignored = splitNul(
    selfcheckGit(root, ['ls-files', '-o', '-i', '--exclude-standard', '-z', '--', ...SELFCHECK_WATCHED])
  ).filter((file) => SELFCHECK_CODE.test(file));
  const outside = statusPaths(selfcheckGit(root, status))
    .filter(({ file, untracked }) => !SELFCHECK_WATCHED.includes(file.split('/')[0]) && !(untracked && SELFCHECK_OWN_NOTES.test(file)))
    .map(({ file }) => file);
  const uncommitted = statusPaths(watched).map(({ file }) => file);
  return { head, uncommitted, ignored, outside, key: JSON.stringify([head, watched, ignored, outside]) };
}

/** @param {string[]} files */
const firstFew = (files) => `${files.slice(0, 5).join(', ')}${files.length > 5 ? ', …' : ''}`;

/**
 * Every test file under tests/unit with its text.
 *
 * @param {string} root
 * @returns {Map<string, string>} path relative to root → text
 */
function readUnitTests(root) {
  /** @type {Map<string, string>} */
  const texts = new Map();
  /** @param {string} rel */
  const scan = (rel) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const file = `${rel}/${entry.name}`;
      if (entry.isDirectory()) scan(file);
      else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) {
        texts.set(file, fs.readFileSync(path.join(root, file), 'utf-8'));
      }
    }
  };
  scan('tests/unit');
  return texts;
}

/**
 * The tests that walk the tree, whatever the diff is (#4868 ④).
 *
 * @param {{ root: string, texts?: Map<string, string> }} options
 * @returns {string[]}
 */
export function findTreeWalkTests({ root, texts = readUnitTests(root) }) {
  return [...texts].filter(([, text]) => WALK_CALL.test(text) && WALK_ROOT.test(text)).map(([file]) => file).sort();
}

/**
 * The imports the walk through tests/ follows (#5076): `from`, a side-effect
 * `import`, `import()`, `require()` and `vi.importActual()` of a `./`, `../` or
 * `@tests/` specifier, type-only ones included. Read from the text, so one written
 * in a string counts too: following too much only lengthens the list.
 */
const HELPER_SPECIFIER = /\b(?:from|import|require|importActual)\s*(?:<[^()\n]*>)?\s*\(?\s*(['"`])((?:\.{1,2}\/|@tests\/)[^'"`\n]*)\1/g;

const HELPER_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];

/** What `stat` answers for a specifier that leads to no file. */
const NO_SUCH_FILE = new Set(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ERR_INVALID_ARG_VALUE']);

/** @param {string[]} paths @returns {(text: string) => boolean} does the text hold one of them? */
const pathNamer = (paths) => (text) => paths.some((file) => text.includes(file));

/**
 * The file under tests/ that `specifier`, written in `from`, leads to; null when
 * it leaves tests/ or there is none.
 *
 * @param {string} root
 * @param {string} from path relative to root
 * @param {string} specifier
 * @returns {string | null}
 */
function resolveHelper(root, from, specifier) {
  const spec = specifier.replace(/[?#].*$/, '');
  const target = (spec.startsWith('@tests/') ? `tests/${spec.slice('@tests/'.length)}` : path.posix.join(path.posix.dirname(from), spec)).replace(/\/+$/, '');
  if (target !== 'tests' && !target.startsWith('tests/')) return null;
  // `./x.js` written for x.ts.
  const stem = target.replace(/\.[cm]?jsx?$/, '');
  const candidates = [
    target,
    ...HELPER_EXTENSIONS.map((ext) => `${target}${ext}`),
    ...(stem === target ? [] : HELPER_EXTENSIONS.map((ext) => `${stem}${ext}`)),
    ...HELPER_EXTENSIONS.map((ext) => `${target}/index${ext}`),
  ];
  for (const file of candidates) {
    try {
      if (fs.statSync(path.join(root, file)).isFile()) return file;
    } catch (error) {
      const e = /** @type {NodeJS.ErrnoException} */ (error);
      if (!NO_SUCH_FILE.has(e.code ?? '')) throw new SelfcheckStop(2, [`cannot read ${file}: ${e.message}`]);
    }
  }
  return null;
}

/**
 * The tests that reach, by imports inside tests/ as far as they go, a file whose
 * text holds one of `paths` (#5076). The test's own text is not asked here, and
 * neither its parent directory nor an export name is a word: only the path.
 * Every file is read once a call. A file that is there and cannot be read stops
 * the list: skipping it would pass a short list for a whole one.
 *
 * @param {{ root: string, paths: string[], texts?: Map<string, string> }} options
 * @returns {string[]} sorted paths relative to root
 */
export function findTestsNamingViaHelpers({ root, paths, texts = readUnitTests(root) }) {
  const names = pathNamer(paths);
  /** @type {Map<string, { named: boolean, imports: string[] }>} */
  const seenFiles = new Map();
  /** @param {string} file */
  const look = (file) => {
    const known = seenFiles.get(file);
    if (known) return known;
    let text = texts.get(file);
    if (text === undefined) {
      try {
        text = fs.readFileSync(path.join(root, file), 'utf-8');
      } catch (error) {
        throw new SelfcheckStop(2, [`cannot read ${file}: ${/** @type {Error} */ (error).message}`]);
      }
    }
    /** @type {Set<string>} */
    const imports = new Set();
    for (const match of text.matchAll(HELPER_SPECIFIER)) {
      const target = resolveHelper(root, file, match[2]);
      if (target !== null) imports.add(target);
    }
    const found = { named: names(text), imports: [...imports] };
    seenFiles.set(file, found);
    return found;
  };
  /** @param {string} test */
  const reaches = (test) => {
    // A file is queued once: a cycle of imports ends.
    const queued = new Set([test]);
    const queue = [test];
    for (let i = 0; i < queue.length; i++) {
      for (const next of look(queue[i]).imports) {
        if (queued.has(next)) continue;
        if (look(next).named) return true;
        queued.add(next);
        queue.push(next);
      }
    }
    return false;
  };
  return [...texts.keys()].filter(reaches).sort();
}

/**
 * The names a module exports, read from its syntax. `export *` and the default
 * export have no name of their own and are left out.
 *
 * @param {typeof import('typescript')} ts
 * @param {string} file
 * @param {string} source
 * @returns {Set<string>}
 */
function exportedNames(ts, file, source) {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JSX;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, kind);
  /** @type {Set<string>} */
  const names = new Set();
  /** @param {import('typescript').BindingName} name */
  const addBinding = (name) => {
    if (ts.isIdentifier(name)) names.add(name.text);
    else for (const element of name.elements) if (ts.isBindingElement(element)) addBinding(element.name);
  };
  for (const statement of sf.statements) {
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (clause && ts.isNamedExports(clause)) for (const element of clause.elements) names.add(element.name.text);
      else if (clause && ts.isNamespaceExport(clause)) names.add(clause.name.text);
      continue;
    }
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) ?? [] : [];
    if (!modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) continue;
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) addBinding(declaration.name);
    } else {
      const name = /** @type {{ name?: { text?: string } }} */ (/** @type {unknown} */ (statement)).name;
      if (name && typeof name.text === 'string') names.add(name.text);
    }
  }
  names.delete('default');
  return names;
}

/**
 * The export names of `src/` and `scripts/` that are there now and were not at
 * the merge base.
 *
 * @param {{ root: string, mergeBase: string, files: string[] }} options
 * @returns {Promise<string[]>}
 */
async function addedExportNames({ root, mergeBase, files }) {
  const code = files.filter(
    (file) => /^(src|scripts)\//.test(file) && SELFCHECK_CODE.test(file) && fs.existsSync(path.join(root, file))
  );
  if (code.length === 0) return [];
  // Loaded here only: the gate and contract.mjs import this module and must not pay for it.
  const loaded = await import('typescript');
  const ts = loaded.default ?? loaded;
  const before = new Set(splitNul(selfcheckGit(root, ['ls-tree', '-r', '-z', '--name-only', mergeBase, '--', 'src', 'scripts'])));
  /** @type {Set<string>} */
  const added = new Set();
  for (const file of code) {
    const old = before.has(file) ? exportedNames(ts, file, selfcheckGit(root, ['show', `${mergeBase}:${file}`])) : new Set();
    for (const name of exportedNames(ts, file, fs.readFileSync(path.join(root, file), 'utf-8'))) {
      if (!old.has(name) && !HTTP_METHOD_EXPORTS.has(name)) added.add(name);
    }
  }
  return [...added].sort();
}

/**
 * Every path the diff touched, a rename as its old and its new path.
 *
 * @param {string} root
 * @param {string} mergeBase
 * @returns {string[]}
 */
function selfcheckDiffPaths(root, mergeBase) {
  const diff = ['diff', '--name-only', '--no-renames', '-z'];
  const untracked = splitNul(selfcheckGit(root, ['ls-files', '-o', '--exclude-standard', '-z']));
  return [
    ...new Set([
      ...splitNul(selfcheckGit(root, [...diff, mergeBase, 'HEAD'])),
      ...splitNul(selfcheckGit(root, [...diff, 'HEAD'])),
      ...untracked.filter((file) => !SELFCHECK_OWN_NOTES.test(file)),
    ]),
  ].sort();
}

/**
 * Does a test's text name something of the diff: a path, its directory, or an
 * added export (as a whole identifier)? A directory without a `/` (`src`,
 * `scripts`, `.`) names nothing: hundreds of tests hold those words.
 *
 * @param {string[]} paths
 * @param {string[]} names
 * @returns {(text: string) => boolean}
 */
function diffNamer(paths, names) {
  const parents = paths.map((file) => path.posix.dirname(file)).filter((dir) => dir.includes('/'));
  const words = [...new Set([...paths, ...parents])];
  const identifiers =
    names.length === 0
      ? null
      : new RegExp(`(?<![\\w$])(?:${names.map((name) => name.replace(/[^\w]/g, '\\$&')).join('|')})(?![\\w$])`);
  return (text) => words.some((word) => text.includes(word)) || (identifiers !== null && identifiers.test(text));
}

/**
 * Writes all of `text` to stdout before it returns, or throws. exitAfterFlush
 * does not look at a failed write, so a list cut short by a full disk would end
 * with exit 0 there.
 *
 * @param {string} text
 */
function writeAllToStdout(text) {
  const bytes = Buffer.from(text, 'utf-8');
  let done = 0;
  while (done < bytes.length) {
    try {
      const wrote = fs.writeSync(1, bytes, done, bytes.length - done);
      if (wrote === 0) throw new Error('nothing was written');
      done += wrote;
    } catch (error) {
      // A slow reader's full pipe, not a failure: wait and write the rest.
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EAGAIN') throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

/**
 * The recorded seconds of `files` one after another, for the summary line only:
 * `-` when nothing is recorded or the records cannot be read.
 *
 * @param {string} root
 * @param {string[]} files
 * @returns {string}
 */
function recordedSeconds(root, files) {
  try {
    const cache = readDurationCache({ root });
    const own = ownDurations(readDurationStore({ root }), { durations: cache.durations, signature: vitestCacheSignature({ root }) });
    const { durations } = mergeDurations(files, own, readPeerDurationCaches({ root }).peers, readBaselineDurations({ root }).durations);
    if (durations.size === 0) return '-';
    const ms = [...durations.values()].reduce((sum, d) => sum + d, 0);
    return `${Math.round(ms / 1000)}s(known=${durations.size}/${files.length})`;
  } catch {
    return '-';
  }
}

/**
 * What both list mouths ask before they read a thing: at the root, and nothing
 * under SELFCHECK_WATCHED that the diff would not show.
 *
 * @param {string} root
 * @returns {ReturnType<typeof selfcheckState>}
 */
function committedState(root) {
  const top = selfcheckGit(root, ['rev-parse', '--show-toplevel']).replace(/\n$/, '');
  if (fs.realpathSync(top) !== fs.realpathSync(root)) {
    throw new SelfcheckStop(2, [`run it at the root of the repository (${top})`]);
  }
  const state = selfcheckState(root);
  /** @type {string[]} */
  const stops = [];
  if (state.uncommitted.length > 0) {
    stops.push(
      `${state.uncommitted.length} untracked or uncommitted path(s) under src/, tests/, scripts/: ${firstFew(state.uncommitted)} — コミットしてから流し直す`
    );
  }
  if (state.ignored.length > 0) {
    stops.push(
      `${state.ignored.length} code file(s) under src/, tests/, scripts/ are ignored by .gitignore: ${firstFew(state.ignored)} — 無視されている。\`git add -f\` が要る`
    );
  }
  if (stops.length > 0) throw new SelfcheckStop(3, stops);
  return state;
}

/**
 * The sets no diff leaves empty: an empty one means it was not read.
 *
 * @param {[string, string[]][]} sets
 */
function requireSets(sets) {
  for (const [what, set] of sets) {
    if (set.length === 0) throw new SelfcheckStop(2, [`found no ${what} under tests/unit`]);
  }
}

/**
 * The end of both builds: paths a list can hand on, what stderr says besides the
 * summary, and a worktree that did not change while it was read.
 *
 * @param {string} root
 * @param {ReturnType<typeof selfcheckState>} state what committedState answered
 * @param {string[]} files
 * @param {string} summary
 * @returns {string[]} the lines for stderr
 */
function closeList(root, state, files, summary) {
  // The caller hands the list to xargs, which splits on these.
  const unsafe = files.filter((file) => /[\s'"\\]/.test(file));
  if (unsafe.length > 0) throw new SelfcheckStop(2, [`a path xargs would split: ${firstFew(unsafe)}`]);
  const notes = [];
  if (state.outside.length > 0) {
    notes.push(`note: ${state.outside.length} uncommitted path(s) outside src/, tests/, scripts/: ${firstFew(state.outside)}`);
  }
  notes.push(summary);
  if (selfcheckState(root).key !== state.key) {
    throw new SelfcheckStop(3, ['HEAD or the uncommitted files changed while the list was made — コミットしてから流し直す']);
  }
  return notes;
}

/**
 * @param {string} root
 * @param {string} base
 * @param {ListDeps} deps
 * @returns {Promise<{ lines: string[], notes: string[] }>}
 */
async function buildSelfcheckList(root, base, deps) {
  const state = committedState(root);
  // Resolved once: another worktree's fetch can move `base` while this runs.
  const { mergeBase, files: changed } = collectChangedFiles({ cwd: root, base });
  const { mode, considered } = classifyChanges(changed);
  const related =
    mode === 'none'
      ? []
      : await (deps.collectSet ?? collectRelatedSet)({ root, mode, mergeBase, traced: mode === 'full' ? traceableFiles(considered, root) : [] });

  const texts = readUnitTests(root);
  const guards = [...texts.keys()].filter((file) => file.startsWith(SELFCHECK_GUARDS));
  const scanners = (deps.findTextScanTests ?? findTextScanTests)({ root });
  const walkers = findTreeWalkTests({ root, texts });
  requireSets([['guards', guards], ['text-scan tests', scanners], ['tree-walking tests', walkers]]);

  const paths = selfcheckDiffPaths(root, mergeBase);
  const names = diffNamer(paths, await addedExportNames({ root, mergeBase, files: paths }));
  const named = scanners.filter((file) => names(texts.get(file) ?? ''));
  const chosen = new Set([...related, ...guards, ...named, ...walkers]);
  // #5076: only what a helper leads to and nothing above chose.
  const via = (deps.findTestsNamingViaHelpers ?? findTestsNamingViaHelpers)({ root, paths, texts }).filter((file) => !chosen.has(file));

  const others = new Set([...related, ...guards, ...named, ...via]);
  const files = [...new Set([...others, ...walkers])].sort();

  const inList = new Set(files);
  const docs = [...texts.keys()].filter((file) => file.startsWith(SELFCHECK_DOCS) && !inList.has(file)).length;
  const summary = `selfcheck base=${base} merge-base=${mergeBase.slice(0, 12)} head=${state.head.slice(0, 12)} related=${related.length} guards=${guards.length} named=${named.length} walk=${walkers.length} walk-only=${walkers.filter((file) => !others.has(file)).length} union=${files.length} docs-extra=${docs} test-files=${files.length + docs} serial=${recordedSeconds(root, files)} via=${via.length}`;
  return { lines: [...files, SELFCHECK_LAST_LINE], notes: closeList(root, state, files, summary) };
}

/**
 * The short list (#5076): the tests of the diff that are still there, every
 * guard, the tree walkers, and the tests that name a changed path in their own
 * text or through a helper. No vitest API and no related set, so it takes
 * seconds; no parent directory and no export name, so it stays short.
 *
 * @param {string} root
 * @param {string} base
 * @param {ListDeps} deps
 * @returns {Promise<{ lines: string[], notes: string[] }>}
 */
async function buildFirstList(root, base, deps) {
  const state = committedState(root);
  const { mergeBase } = collectChangedFiles({ cwd: root, base });
  const texts = readUnitTests(root);
  const guards = [...texts.keys()].filter((file) => file.startsWith(SELFCHECK_GUARDS));
  const walkers = findTreeWalkTests({ root, texts });
  requireSets([['guards', guards], ['tree-walking tests', walkers]]);

  const paths = selfcheckDiffPaths(root, mergeBase);
  const changed = paths.filter((file) => texts.has(file));
  const names = pathNamer(paths);
  const named = [...texts].filter(([, text]) => names(text)).map(([file]) => file);
  const chosen = new Set([...changed, ...guards, ...walkers, ...named]);
  const via = (deps.findTestsNamingViaHelpers ?? findTestsNamingViaHelpers)({ root, paths, texts }).filter((file) => !chosen.has(file));
  const files = [...new Set([...chosen, ...via])].sort();

  const summary = `first base=${base} merge-base=${mergeBase.slice(0, 12)} head=${state.head.slice(0, 12)} changed=${changed.length} guards=${guards.length} walk=${walkers.length} named=${named.length} via=${via.length} files=${files.length}`;
  return { lines: files, notes: closeList(root, state, files, summary) };
}

/** The list mouths, by their argument without the dashes. */
const LIST_BUILDERS = { 'list-selfcheck': buildSelfcheckList, 'list-first': buildFirstList };

/**
 * From here on this process fails unless the returned function was called. node
 * ends with exit 0 when nothing said otherwise: a promise of vitest's API that
 * never settles, or a `process.exit(0)` in what it loads, would pass for a list.
 *
 * Never removed: between a failure and the end, something else can still exit 0.
 * It ends the process itself, so a later `exit` listener cannot set 0 again, and
 * keeps a code that is not 0 (3 stays 3).
 *
 * @param {string} mouth the list mouth that was called, for the line it writes
 * @returns {() => void}
 */
function failUnlessListed(mouth) {
  let listed = false;
  process.once('exit', () => {
    if (listed) return;
    if (!process.exitCode) {
      try {
        fs.writeSync(2, `${LOG_PREFIX} ${mouth}: ended before the list was written\n`);
      } catch {
        // stderr is gone: the exit code still says it
      }
    }
    process.exit(process.exitCode || 2);
  });
  return () => {
    listed = true;
  };
}

/**
 * `--list-selfcheck --base <ref>` (#4868) and `--list-first --base <ref>` (#5076):
 * the mouth's test files on stdout, one a line, everything else on stderr. Runs
 * no test and writes no record.
 *
 * exit 0: the whole list was written, every guard in it. The last line of
 *   `--list-selfcheck` is SELFCHECK_LAST_LINE; `--list-first` has none.
 * exit 2: usage, not at the root, git or the related set failed, an empty set, a
 *   file that cannot be read, or the write failed (only then can a part of the
 *   list be on stdout).
 * exit 3: something under src/, tests/, scripts/ is not committed, or the
 *   worktree changed while the list was made.
 *
 * @typedef {{
 *   root?: string,
 *   collectSet?: typeof collectRelatedSet,
 *   findTextScanTests?: typeof findTextScanTests,
 *   findTestsNamingViaHelpers?: typeof findTestsNamingViaHelpers,
 *   writeList?: (text: string) => void,
 *   watchExit?: typeof failUnlessListed,
 * }} ListDeps
 *
 * @param {string[]} argv
 * @param {ListDeps} deps
 * @returns {Promise<number>}
 */
async function listTests(argv, deps) {
  const name = /** @type {keyof typeof LIST_BUILDERS} */ (argv[0].slice(2));
  const listed = (deps.watchExit ?? failUnlessListed)(name);
  if (argv.length !== 3 || argv[1] !== '--base' || !argv[2] || argv[2].startsWith('-')) {
    console.error(`Usage: node scripts/run-related-unit-tests.mjs ${argv[0]} --base <ref>`);
    return 2;
  }
  // vitest's API may print while it loads the config; stdout is the list alone.
  const stdoutWrite = process.stdout.write;
  process.stdout.write = /** @type {typeof process.stdout.write} */ (
    (/** @type {any[]} */ ...args) => /** @type {any} */ (process.stderr).write(...args)
  );
  try {
    const { lines, notes } = await LIST_BUILDERS[name](deps.root ?? process.cwd(), argv[2], deps);
    try {
      (deps.writeList ?? writeAllToStdout)(`${lines.join('\n')}\n`);
    } catch (error) {
      throw new SelfcheckStop(2, [`could not write the list: ${/** @type {Error} */ (error).message}`]);
    }
    listed();
    // After the list: the `base=` line in a worker's return stands for a list that was written.
    for (const note of notes) console.error(`${LOG_PREFIX} ${note}`);
    return 0;
  } catch (error) {
    const said = error instanceof SelfcheckStop ? error.lines : [/** @type {Error} */ (error).message || String(error)];
    for (const line of said) console.error(`${LOG_PREFIX} ${name}: ${line}`);
    return error instanceof SelfcheckStop ? error.code : 2;
  } finally {
    process.stdout.write = stdoutWrite;
  }
}

/**
 * Entry point for run-related-unit-tests (sharded since Issue #4577).
 *
 * exit 0: every group exited 0 and ran exactly the files it was given.
 * exit 1: any group non-zero, signalled, unspawnable, or ran a different set.
 * exit 2: usage error, or the changed files / the related set could not be collected.
 * `--write-baseline --source <text> [--allow-drop]` writes the durations baseline instead (see writeBaseline).
 *
 * @param {string[]} argv
 * @param {{
 *   log?: (msg: string) => void,
 *   out?: (text: string) => void,
 *   root?: string,
 *   baseEnv?: Record<string, string | undefined>,
 *   maxGroups?: number,
 *   tmpBase?: string,
 *   collectChangedFiles?: typeof collectChangedFiles,
 *   findTextScanTests?: typeof findTextScanTests,
 *   findTestsNamingViaHelpers?: typeof findTestsNamingViaHelpers,
 *   collectSet?: typeof collectRelatedSet,
 *   runGroup?: typeof runGroupProcess,
 *   readCache?: typeof readDurationCache,
 *   readPeers?: typeof readPeerDurationCaches,
 *   readStore?: typeof readDurationStore,
 *   readBaseline?: typeof readBaselineDurations,
 *   now?: () => Date,
 *   writeStore?: typeof writeDurationStore,
 *   listWorktrees?: typeof listOtherWorktrees,
 *   split?: typeof splitLpt,
 *   mkdtemp?: (prefix: string) => string,
 *   signalWaitMs?: number,
 * }} [deps]
 * @returns {Promise<number>} exit code
 */
export async function main(argv, deps = {}) {
  const log = deps.log ?? console.log;
  const out = deps.out ?? ((/** @type {string} */ text) => process.stdout.write(text));
  const root = deps.root ?? process.cwd();
  // A copy taken now: createVitest (collectRelatedSet) writes NODE_ENV, MODE,
  // PROD, ... into this process's env, and the groups must not inherit that.
  const baseEnv = { ...(deps.baseEnv ?? process.env) };
  const maxGroups = deps.maxGroups ?? MAX_GROUPS;
  const tmpBase = deps.tmpBase ?? defaultTmpBase();
  const collect = deps.collectChangedFiles ?? collectChangedFiles;
  const findScan = deps.findTextScanTests ?? findTextScanTests;
  const collectSet = deps.collectSet ?? collectRelatedSet;
  const runGroup = deps.runGroup ?? runGroupProcess;
  const readCache = deps.readCache ?? readDurationCache;
  const readPeers = deps.readPeers ?? readPeerDurationCaches;
  const readStore = deps.readStore ?? readDurationStore;
  const writeStore = deps.writeStore ?? writeDurationStore;
  const readBaseline = deps.readBaseline ?? readBaselineDurations;
  const listWorktrees = deps.listWorktrees ?? listOtherWorktrees;
  const split = deps.split ?? splitLpt;
  const mkdtemp = deps.mkdtemp ?? ((/** @type {string} */ prefix) => fs.mkdtempSync(prefix));
  const signalWaitMs = deps.signalWaitMs ?? SIGNAL_WAIT_MS;

  if (Array.isArray(argv) && argv[0] === '--write-baseline') {
    return writeBaseline(argv.slice(1), { root, log, now: deps.now ?? (() => new Date()), readCache, readStore, readBaseline });
  }

  if (Array.isArray(argv) && (argv[0] === '--list-selfcheck' || argv[0] === '--list-first')) {
    return listTests(argv, deps);
  }

  if (!(Array.isArray(argv) && argv.length === 2 && argv[0] === '--base' && argv[1])) {
    console.error('Usage: node scripts/run-related-unit-tests.mjs --base <ref>');
    return 2;
  }

  let changed;
  try {
    changed = collect({ cwd: root, base: argv[1] });
  } catch (error) {
    console.error(/** @type {Error} */ (error).message || String(error));
    return 2;
  }

  const { mode, reason, considered } = classifyChanges(changed.files);
  if (mode === 'none') {
    log(`${LOG_PREFIX} mode=none`);
    return 0;
  }

  const textScanTests = findScan({ root });
  const traced = mode === 'full' ? traceableFiles(considered, root) : [];
  if (mode === 'full') {
    log(
      `${LOG_PREFIX} mode=related reason=non-source:${reason} changed=${considered.length} traced=${traced.length} textscan=${textScanTests.length}`
    );
  } else {
    log(`${LOG_PREFIX} mode=related changed=${considered.length} textscan=${textScanTests.length}`);
  }

  let related;
  try {
    related = await collectSet({ root, mode, mergeBase: changed.mergeBase, traced });
  } catch (error) {
    console.error(`${LOG_PREFIX} could not collect the related set: ${/** @type {Error} */ (error).message || String(error)}`);
    return 2;
  }

  const union = unionSets(related, textScanTests);
  log(
    `${LOG_PREFIX} set related=${union.related} textscan=${union.textscan} overlap=${union.overlap} union=${union.files.length}`
  );
  if (union.files.length === 0) {
    log(`${LOG_PREFIX} result exit=0 (nothing to run)`);
    return 0;
  }

  const cache = readCache({ root });
  // #4594: the own store holds every file of the last runs; vitest's cache only the last group's.
  const store = readStore({ root });
  // #4577 段 2: the other worktrees' caches, read only. Only the split can change.
  /** @type {ReturnType<typeof readPeerDurationCaches>} */
  let peers;
  try {
    peers = readPeers({ root, listWorktrees });
  } catch {
    peers = { status: 'unavailable', count: 0, peers: [] };
  }
  // #4594 受入 3: the repository's baseline, after own and peers, before the median.
  /** @type {ReturnType<typeof readBaselineDurations>} */
  let baseline;
  try {
    baseline = readBaseline({ root });
  } catch {
    baseline = { status: 'corrupt', durations: new Map() };
  }
  const merged = mergeDurations(
    union.files,
    ownDurations(store, { durations: cache.durations, signature: vitestCacheSignature({ root }) }),
    peers.peers,
    baseline.durations
  );
  // #4640: with only the baseline to weigh by, the light files weigh
  // NO_RECORD_DEFAULT_MS instead of the baseline's median (see splitOptionsFor).
  const plan = split(union.files, merged.durations, maxGroups, splitOptionsFor(merged));
  const n = plan.groups.length;
  log(
    `${LOG_PREFIX} split=lpt groups=${n} cache=${cache.status} known=${plan.known}/${union.files.length} default-weight=${Math.round(plan.defaultWeight)}ms`
  );
  const peerDetail = merged.byPeer.length > 0 ? `(${merged.byPeer.map(([name, c]) => `${name}:${c}`).join(',')})` : '';
  // #4594: the baseline count last; no baseline file, no field (the line as it was).
  const baselineDetail =
    baseline.status === 'missing' ? '' : ` baseline:${merged.baseline}${baseline.status === 'ok' ? '' : `(${baseline.status})`}`;
  log(
    `${LOG_PREFIX} durations=own:${merged.own} peer:${merged.peer}${peerDetail} default:${merged.none} peers=${peers.status === 'ok' ? peers.count : peers.status}${baselineDetail}`
  );

  const vitestBin = path.join(root, 'node_modules', '.bin', 'vitest');
  /** @type {string[]} */
  const tempDirs = [];
  /** @type {Set<import('child_process').ChildProcess>} */
  const children = new Set();
  const cleanup = () => {
    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  };
  // A gate that times out or is cancelled sends SIGTERM to the process group
  // (then SIGKILL). Node's default SIGTERM skips `finally`: pass it on to the
  // groups (they got it too when the whole group was signalled; this covers a
  // signal sent to this process alone), wait at most SIGNAL_WAIT_MS for what was
  // signalled, and for the orphans of this process group and what is under them,
  // to end (#4669), remove the temp dirs, then die of it. A second signal stops
  // the wait; under `npm run`, the signal npm passes on reads as one.
  // Not covered, and left behind or cut short:
  // - a process that moved to another group and lost its parents before a look;
  // - a first `ps` that fails or is over PS_TIMEOUT_MS (1 s), with the signal to
  //   this process alone (the gate's, to the whole group, reaches the workers
  //   itself): the descendants are unknown, so the workers get no SIGTERM and may
  //   live on; the groups' vitest get it and are waited for. The limit was 5 s, so
  //   a `ps` answering in 1-5 s did reach them: 1 s is to clean up before the
  //   gate's SIGKILL, 5 s after its signal. A later read that fails ends the wait;
  // - a `ps` that does not end on SIGTERM (the gate SIGKILLs the run: every dir stays);
  // - orphans that are not pid 1's (a subreaper), so they are not seen as orphans;
  // - what is still written when the limit passes, and a removal that outlasts the
  //   gate's 5 s after it.
  /** The signal this run is ending of; null while none came. @type {NodeJS.Signals | null} */
  let dying = null;
  /** A group has been started: before that there is nothing to wait for. */
  let groupStarted = false;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let waiting;
  const die = () => {
    clearInterval(waiting);
    cleanup();
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
    process.kill(process.pid, /** @type {NodeJS.Signals} */ (dying));
  };
  /** @param {NodeJS.Signals} signal */
  const onSignal = (signal) => {
    if (dying !== null) {
      die();
      return;
    }
    dying = signal;
    const deadline = Date.now() + signalWaitMs;
    const roots = /** @type {number[]} */ ([...children].map((c) => c.pid).filter((p) => typeof p === 'number'));
    // The workers too: a vitest killed alone can leave its pool worker behind
    // (seen 1 run in 5). Listed before anything is signalled, while the
    // workers are still the children of the groups' vitest.
    const table = processTable();
    const pids = descendantPids(roots, table);
    for (const child of children) {
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
    }
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already gone
      }
    }
    // A signal to the whole group (the gate's) can end a vitest before `ps` is
    // read: its children are then pid 1's and no longer its descendants. They are
    // waited for, not signalled.
    let awaited = [...new Set([...roots, ...pids, ...orphansOfOwnGroup(table)])];
    if (!groupStarted || awaited.length === 0) {
      die();
      return;
    }
    waiting = setInterval(() => {
      const left = deadline - Date.now();
      if (left > 0) {
        if (awaited.some(isAlive)) return;
        // All that was known is gone: one born or orphaned since is pid 1's now. A
        // process of this group only comes from a live one of it, so none found is none left.
        awaited = orphansOfOwnGroup(processTable(Math.min(PS_TIMEOUT_MS, left)));
        if (awaited.length > 0) return;
      }
      die();
    }, SIGNAL_POLL_MS);
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  try {
    // Every temp dir exists before any group starts: a failure here starts none.
    let workDir;
    /** @type {(string | null)[]} */
    const groupTmps = [];
    try {
      workDir = mkdtemp(path.join(os.tmpdir(), 'cm-related-shards-'));
      tempDirs.push(workDir);
      for (const files of plan.groups) {
        if (files.length === 0) {
          groupTmps.push(null);
          continue;
        }
        const tmp = mkdtemp(tmpBase);
        tempDirs.push(tmp);
        groupTmps.push(tmp);
      }
    } catch (error) {
      console.error(`${LOG_PREFIX} could not create the temp dirs: ${/** @type {Error} */ (error).message || String(error)}`);
      return 2;
    }
    const work = /** @type {string} */ (workDir);

    const runs = plan.groups.map(async (files, i) => {
      const reportPath = path.join(work, `group-${i + 1}.json`);
      const logPath = path.join(work, `group-${i + 1}.log`);
      const tmp = groupTmps[i];
      if (tmp === null) {
        // An empty group would be `vitest run` with no files: the whole suite.
        return { files, reportPath, logPath, outcome: null, seconds: 0 };
      }
      const args = ['run', ...files, '--passWithNoTests', '--reporter=default', '--reporter=json', `--outputFile.json=${reportPath}`];
      const env = { ...baseEnv, NODE_ENV: 'test', TMPDIR: tmp };
      const started = Date.now();
      /** @type {import('child_process').ChildProcess | null} */
      let mine = null;
      const onChild = (/** @type {import('child_process').ChildProcess | null} */ child) => {
        if (child) {
          mine = child;
          groupStarted = true;
          children.add(child);
        } else if (mine) {
          children.delete(mine);
        }
      };
      const outcome = await runGroup({ cmd: vitestBin, args, cwd: root, env, logPath, onChild });
      return { files, reportPath, logPath, outcome, seconds: (Date.now() - started) / 1000 };
    });
    let results;
    try {
      results = await Promise.all(runs);
    } finally {
      // Signalled: the groups ending is not a result. No summary, no record and no
      // return (whose `finally` would take the listeners off): die() ends the process.
      if (dying !== null) await new Promise(() => {});
    }

    let failedAny = false;
    /** @type {string[]} */
    const failedTests = [];
    /** @type {Map<string, number>} */
    const ranDurations = new Map();
    /** @type {string[]} */
    const groupLines = [];
    results.forEach((r, i) => {
      if (r.outcome === null) {
        groupLines.push(`${LOG_PREFIX} group ${i + 1}/${n} files=0 skipped`);
        return;
      }
      let text = '';
      try {
        text = fs.readFileSync(r.logPath, 'utf-8');
      } catch {
        text = '(no output)\n';
      }
      out(`--- ${LOG_PREFIX} group ${i + 1}/${n} ---\n${text}${text.endsWith('\n') ? '' : '\n'}`);

      const report = readGroupReport(r.reportPath, root);
      const ran = report ? report.ran : [];
      const expected = new Set(r.files);
      const ranSet = new Set(ran);
      const missing = r.files.filter((f) => !ranSet.has(f));
      const extra = ran.filter((f) => !expected.has(f));
      const { code, signal, error } = r.outcome;
      const exitStr = error ? `spawn-error(${error.message})` : signal ? `signal(${signal})` : String(code);
      const ok = !error && !signal && code === 0 && report !== null && missing.length === 0 && extra.length === 0;
      if (!ok) failedAny = true;
      const expectedStr = plan.known > 0 ? `${(plan.expectedMs[i] / 1000).toFixed(1)}s` : '-';
      let line = `${LOG_PREFIX} group ${i + 1}/${n} files=${r.files.length} expected=${expectedStr} actual=${r.seconds.toFixed(1)}s ran=${report ? ran.length : 'no-report'} exit=${exitStr}`;
      if (missing.length > 0) line += ` missing=${missing.length}(${missing.slice(0, 3).join(',')})`;
      if (extra.length > 0) line += ` extra=${extra.length}(${extra.slice(0, 3).join(',')})`;
      groupLines.push(line);
      if (report) failedTests.push(...report.failed);
      if (report) for (const [rel, d] of report.durations) ranDurations.set(rel, d);
    });

    for (const line of groupLines) log(line);
    for (const name of failedTests) log(`${LOG_PREFIX} failed ${name}`);
    // #4594: every group's durations in one place. Only the next split can change.
    if (store.status === 'corrupt') {
      log(`${LOG_PREFIX} durations-store unreadable (${store.error ?? 'corrupt'}): rewritten from this run`);
    }
    if (ranDurations.size > 0) {
      const written = writeStore({ root, durations: ranDurations });
      if (written.status === 'failed') log(`${LOG_PREFIX} durations-store not written: ${written.error}`);
    }
    const code = failedAny ? 1 : 0;
    log(`${LOG_PREFIX} result exit=${code} groups=${n} union=${union.files.length}`);
    return code;
  } finally {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
    cleanup();
  }
}

/**
 * One `ps` snapshot of every process. Empty when `ps` cannot be run: the gate
 * signals the whole process group anyway.
 *
 * @param {number} [timeout] ms
 * @returns {{ pid: number, ppid: number, pgid: number }[]}
 */
function processTable(timeout = PS_TIMEOUT_MS) {
  try {
    const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf-8', timeout });
    return out
      .split('\n')
      .map((line) => {
        const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
        return { pid, ppid, pgid };
      })
      .filter(({ pid, ppid }) => Number.isInteger(pid) && Number.isInteger(ppid));
  } catch {
    return [];
  }
}

/**
 * The processes of this process's group whose parent is gone (pid 1's), and all
 * that is under them, in whatever group. This process and its ancestors are left
 * out: a shell around the run may be pid 1's too, and it waits for the run.
 *
 * @param {ReturnType<typeof processTable>} table
 * @returns {number[]}
 */
function orphansOfOwnGroup(table) {
  const byPid = new Map(table.map((entry) => [entry.pid, entry]));
  const self = byPid.get(process.pid);
  if (!self) return [];
  /** @type {Set<number>} */
  const lineage = new Set();
  for (let next = byPid.get(self.pid); next && !lineage.has(next.pid); next = byPid.get(next.ppid)) lineage.add(next.pid);
  const orphans = table.filter(({ pid, ppid, pgid }) => pgid === self.pgid && ppid === 1 && !lineage.has(pid)).map(({ pid }) => pid);
  return [...orphans, ...descendantPids(orphans, table)];
}

/**
 * Every descendant of `roots` (not the roots), from one `ps` snapshot.
 *
 * @param {number[]} roots
 * @param {ReturnType<typeof processTable>} [table]
 * @returns {number[]}
 */
export function descendantPids(roots, table = processTable()) {
  /** @type {Map<number, number[]>} */
  const kids = new Map();
  for (const { pid, ppid } of table) {
    const list = kids.get(ppid) ?? [];
    list.push(pid);
    kids.set(ppid, list);
  }
  /** @type {number[]} */
  const found = [];
  const queue = [...roots];
  while (queue.length > 0) {
    const next = /** @type {number} */ (queue.shift());
    for (const kid of kids.get(next) ?? []) {
      if (!found.includes(kid) && !roots.includes(kid)) {
        found.push(kid);
        queue.push(kid);
      }
    }
  }
  return found;
}

/**
 * Ends the process once stdout and stderr have handed everything to the OS. A
 * bare process.exit right after large writes to a pipe drops what is past the
 * pipe's 64 KB on macOS (stdout to a pipe is asynchronous there).
 *
 * @param {number} code
 */
function exitAfterFlush(code) {
  process.exitCode = code;
  process.stdout.write('', () => {
    process.stderr.write('', () => process.exit(code));
  });
}

/**
 * From here on this process fails unless the returned function was called with
 * the code main decided. node ends with exit 0 when nothing said otherwise: a
 * promise of vitest's API that never settles, or a `process.exit(0)` in what it
 * loads, would pass for a green gate.
 *
 * A decided 1 or 2 is moved behind the other exit listeners, so they still run,
 * and the end forces the decided code even if a later listener set 0. Exit
 * listeners added after a decided 1 or 2 are not called. Not closed:
 * `process.reallyExit(0)` and `process.execve`; removing every `exit` listener or
 * adding one before this watch (`prependListener`); an exit listener ahead of the
 * watch that calls `process.exit` after a decided 1 or 2 while the code reaching
 * the OS is 0 (vitest 4.1.2's listener calls it only in a timer); and an absolute
 * path through a symlink (`main` is not called there).
 *
 * @returns {(code: number) => void}
 */
function failUnlessDecided() {
  let decided = null;
  const end = () => {
    if (decided === 0) return;
    // Only the low 8 bits of an exit code reach the OS: 256 is the same as 0.
    const now = (Number(process.exitCode) || 0) & 0xff;
    if (decided === null || !now) {
      try {
        fs.writeSync(
          2,
          decided === null
            ? `${LOG_PREFIX} ended before every group was judged\n`
            : `${LOG_PREFIX} decided exit=${decided}, then something else ended it with 0\n`
        );
      } catch {
        // stderr is gone: the exit code still says it
      }
    }
    process.exit(now || decided || 2);
  };
  process.once('exit', end);
  return (code) => {
    decided = code;
    process.removeListener('exit', end);
    process.once('exit', end);
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  // Only the gate's `--base` ending: the other mouths keep their own watch.
  const decide = argv[0] === '--base' ? failUnlessDecided() : null;
  main(argv).then(
    (exitCode) => {
      if (decide) decide(exitCode);
      exitAfterFlush(exitCode);
    },
    (error) => {
      if (decide) decide(2);
      console.error(error);
      exitAfterFlush(2);
    }
  );
}
