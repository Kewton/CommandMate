/**
 * #4559 PR-3a (design §10 T5): the older versions of the machine lock kept as copies under
 * tests/fixtures/machine-lock-legacy/<sha>/ (`.txt`, so lint / tsc / shellcheck do not read them), their
 * pin.json, and the one way each is loaded: written out under a private directory at the path it had in
 * the repository (`source` in pin.json), its lock section loaded, and one acquisition + release taken under
 * a private HOME / CM_VERIFY_LOCK_ROOT / CM_RUN_LOCK_DIR / TMPDIR. Never the real /tmp lock, ~/.commandmate
 * or a tmux of the machine: a bash copy runs with an environment made here (no inherited CM_* key).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

export const LEGACY_ROOT = path.resolve(__dirname, '../../fixtures/machine-lock-legacy');

export interface PinFile {
  source: string;
  sha256: string;
}
export interface Pin {
  sha: string;
  files: Record<string, PinFile>;
}

export const versionDirs = (): string[] =>
  fs
    .readdirSync(LEGACY_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

export const pinPath = (version: string, legacyRoot: string = LEGACY_ROOT): string => path.join(legacyRoot, version, 'pin.json');
export const readPin = (version: string, legacyRoot: string = LEGACY_ROOT): Pin => JSON.parse(fs.readFileSync(pinPath(version, legacyRoot), 'utf8')) as Pin;
/** The entries of `dir` but the hidden ones (`.DS_Store` of the machine; S20 compares them with the table's versions). */
export const visibleEntries = (dir: string): string[] =>
  fs
    .readdirSync(dir)
    .filter((n) => !n.startsWith('.'))
    .sort();
/** The files of a version's directory other than pin.json. */
export const copyFiles = (version: string): string[] =>
  fs
    .readdirSync(path.join(LEGACY_ROOT, version))
    .filter((f) => f !== 'pin.json')
    .sort();
export const sha256Of = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/**
 * The bytes of a copy, after its sha256 is checked against pin.json (a changed copy is never loaded).
 * `legacyRoot`: the tree to read (the fixtures; a test's own directory to see the check on its own).
 */
export function pinnedBytes(version: string, file: string, legacyRoot: string = LEGACY_ROOT): Buffer {
  const entry = readPin(version, legacyRoot).files[file];
  if (!entry) throw new Error(`${version}/${file} is not in pin.json`);
  const bytes = fs.readFileSync(path.join(legacyRoot, version, file));
  const sum = crypto.createHash('sha256').update(bytes).digest('hex');
  if (sum !== entry.sha256) throw new Error(`legacy copy changed: ${version}/${file} ${sum}`);
  return bytes;
}

/** `source` under `dir`; throws when it leaves `dir` (`..`, an absolute path): a copy is never written outside. */
export function targetWithin(dir: string, source: string): string {
  const target = path.resolve(dir, source);
  const rel = path.relative(path.resolve(dir), target);
  if (path.isAbsolute(source) || rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`legacy copy source outside ${dir}: ${source}`);
  return target;
}

/** A version's copies written out under `dir` at their repository paths; the written paths by copy name. */
export function writeOut(dir: string, version: string, only?: string[]): Record<string, string> {
  const pin = readPin(version);
  const out: Record<string, string> = {};
  for (const [file, entry] of Object.entries(pin.files)) {
    if (only && !only.includes(file)) continue;
    out[file] = writeEntry(dir, entry.source, pinnedBytes(version, file));
  }
  return out;
}

/** One copy written at `source` under `dir` (never outside it: targetWithin); the path written. */
export function writeEntry(dir: string, source: string, bytes: Buffer): string {
  const target = targetWithin(dir, source);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
  return target;
}

/** The private places of one load (all under `base`, made here). */
export interface PrivateEnv {
  home: string;
  locks: string;
  runLock: string;
  tmp: string;
  env: Record<string, string>;
}

export function privateEnv(base: string): PrivateEnv {
  const home = path.join(base, 'home');
  const locks = path.join(base, 'locks');
  const tmp = path.join(base, 'tmp');
  const runLock = path.join(base, 'run', 'commandmate-run.lock');
  for (const d of [home, locks, tmp, path.dirname(runLock)]) fs.mkdirSync(d, { recursive: true });
  return {
    home,
    locks,
    runLock,
    tmp,
    // Made here, not copied from process.env: no CM_RUN_LOCK_TOKEN / CM_VERIFY_* of the caller reaches a copy.
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TMPDIR: tmp, CM_VERIFY_LOCK_ROOT: locks, CM_RUN_LOCK_DIR: runLock, LANG: 'C' },
  };
}

/** How a copy is loaded and its lock taken once (the kind is the file's name). */
export type LoadKind = 'verify-run.sh' | 'machine-lock.sh' | 'run-lock.sh' | 'lib.sh' | 'machine-lock.ts' | 'machine-lock-sync.mjs';
export const kindOf = (file: string): LoadKind => file.replace(/\.txt$/, '') as LoadKind;

/** What one load answered: `loaded` is set only by the copy's own functions having run (not by the driver). */
export interface LoadResult {
  version: string;
  file: string;
  loaded: boolean;
  acquired: boolean;
  /** The lock's owner record was there between the acquisition and the release (seen from the place, not the copy's word). */
  held: boolean;
  released: boolean;
  /** The lock's place is gone after the release. */
  gone: boolean;
  stderr: string;
}

/**
 * The bash driver of each kind: the copy's lock functions must be defined after the load (`type -t`), then
 * one acquisition and one release. Prints `loaded` / `acquired` / `held` (the owner record is at the lock's place,
 * `$2`, between the two) / `released` one per line.
 * `released` is the release's answer where it has one (LRH_RESULT, RUN_LOCK_RESULT, PRODUCT_LOCK_RESULT, the
 * mjs's string). The older ones have none, and there `released` still means exit 0 (no answer about the lock):
 * ffcb54d05's run-lock.sh, 5507b811e's lib.sh, the four verify-run.sh copies, and the three TS copies (release(): void).
 * For those S25 sees the lock's place `gone` together with it.
 */
const BASH_DRIVERS: Record<'verify-run.sh' | 'machine-lock.sh' | 'run-lock.sh' | 'lib.sh', string> = {
  // The section cut the way machine-lock.sh / the #4288 harness cut it.
  'verify-run.sh': `
script=$1 cm_legacy_place=$2
eval "$(sed -n '/^# --- machine-wide gate lock/,/^# --- gate execution/p' "$script")"
[ "$(type -t lock_acquire)" = function ] && [ "$(type -t lock_release)" = function ] || exit 3
printf 'loaded\\n'
lock_acquire legacy 0 || exit 4
printf 'acquired\\n'
[ -e "$cm_legacy_place/owner" ] && printf 'held\\n'
eval "\${CM_LEGACY_BETWEEN:-}"
lock_release "$LOCK_PATH" "$LOCK_TOKEN" && printf 'released\\n'
`,
  'machine-lock.sh': `
cm_legacy_place=$2
. "$1" || exit 3
[ -n "\${MACHINE_LOCK_LOADED:-}" ] && [ "$(type -t lock_acquire_path)" = function ] && [ "$(type -t lock_release_held)" = function ] || exit 3
printf 'loaded\\n'
lock_acquire_path "$CM_VERIFY_LOCK_ROOT/legacy.lock" "$CM_VERIFY_LOCK_ROOT/legacy.queue" 0 || exit 4
printf 'acquired\\n'
[ -e "$cm_legacy_place/owner" ] && printf 'held\\n'
eval "\${CM_LEGACY_BETWEEN:-}"
lock_release_held "$CM_VERIFY_LOCK_ROOT/legacy.lock" && [ "\${LRH_RESULT-}" = released ] && printf 'released\\n'
`,
  'run-lock.sh': `
cm_legacy_place=$2
. "$1" || exit 3
[ "$(type -t run_lock_acquire)" = function ] && [ "$(type -t run_lock_release)" = function ] || exit 3
printf 'loaded\\n'
run_lock_acquire legacy $$ legacy-token || exit 4
printf 'acquired\\n'
[ -e "$cm_legacy_place/owner" ] && printf 'held\\n'
eval "\${CM_LEGACY_BETWEEN:-}"
# RUN_LOCK_RESULT: released (kept / missing / deferred are not). The old run-lock (ffcb54d05) sets none, and its
# run_lock_release answers 0 also with no dir or another token: its 0 is not a release, so S25 sees gone as well.
run_lock_release legacy-token && case "\${RUN_LOCK_RESULT-}" in ''|released) printf 'released\\n';; esac
`,
  'lib.sh': `
cm_legacy_place=$2
. "$1"
[ "$(type -t product_lock_acquire)" = function ] && [ "$(type -t product_lock_release)" = function ] || exit 3
printf 'loaded\\n'
product_lock_acquire legacy || exit 4
printf 'acquired\\n'
[ -e "$cm_legacy_place/owner" ] && printf 'held\\n'
eval "\${CM_LEGACY_BETWEEN:-}"
# PRODUCT_LOCK_RESULT: released (kept / needs-head are not). The old lib.sh (5507b811e) sets none and its
# product_lock_release always answers 0: its 0 is not a release, so S25 sees gone as well.
product_lock_release && case "\${PRODUCT_LOCK_RESULT-}" in ''|released) printf 'released\\n';; esac
`,
};

/**
 * Where each kind's lock is (to see it gone after the release). lib.sh's supervisor lock is under PRODUCT_BASE.
 */
const lockPlace = (kind: LoadKind, p: PrivateEnv, base: string): string => {
  switch (kind) {
    case 'run-lock.sh':
      return p.runLock;
    case 'lib.sh':
      return path.join(base, 'product', 'supervisor.lock');
    default:
      return path.join(p.locks, 'legacy.lock');
  }
};

/**
 * Load one copy (`file` of `version`) and take its lock once. `companions`: other copies written into the
 * same tree first (a run-lock.sh of the same content for an older lib.sh, which sources it by path).
 */
export async function loadAndTake(
  base: string,
  version: string,
  file: string,
  companions: { version: string; file: string }[] = [],
  /** Run between the acquisition and the release (bash: a snippet with $cm_legacy_place; JS: a function of the place). */
  between?: { sh: string; fn: (place: string) => void },
): Promise<LoadResult> {
  const kind = kindOf(file);
  const tree = path.join(base, 'tree');
  const p = privateEnv(base);
  for (const c of companions) writeOut(tree, c.version, [c.file]);
  const written = writeOut(tree, version, [file]);
  // The rest of the same version (its verify-run.sh for machine-lock.sh, its run-lock.sh for lib.sh …).
  writeOut(tree, version, Object.keys(readPin(version).files).filter((f) => f !== file));
  const target = written[file];
  const place = lockPlace(kind, p, base);
  if (kind === 'machine-lock.ts' || kind === 'machine-lock-sync.mjs') {
    // Loaded as its own module (a copy's `.ts` / `.mjs` beside nothing of the repository's).
    const prev = { root: process.env.CM_VERIFY_LOCK_ROOT, has: 'CM_VERIFY_LOCK_ROOT' in process.env };
    process.env.CM_VERIFY_LOCK_ROOT = p.locks;
    try {
      const mod = (await import(/* @vite-ignore */ pathToFileURL(target).href)) as Record<string, unknown>;
      const loaded = typeof mod.acquireMachineLock === 'function' || typeof mod.acquireMachineLockSync === 'function';
      let acquired = false;
      let held = false;
      let released = false;
      if (kind === 'machine-lock.ts') {
        const acquire = mod.acquireMachineLock as (n: string, o: { root: string; timeoutMs: number }) => Promise<{ acquired: boolean; handle?: { release(): void } }>;
        const r = await acquire('legacy', { root: p.locks, timeoutMs: 0 });
        acquired = r.acquired;
        if (r.acquired && r.handle) {
          held = fs.existsSync(path.join(place, 'owner'));
          between?.fn(place);
          // release(): void — its answer is that it returned (the lock's place gone is `gone`).
          r.handle.release();
          released = true;
        }
      } else {
        const acquire = mod.acquireMachineLockSync as (n: string, o: { root: string; timeoutMs: number }) => { acquired: boolean; release?: () => string };
        const r = acquire('legacy', { root: p.locks, timeoutMs: 0 });
        acquired = r.acquired;
        if (r.acquired && r.release) {
          held = fs.existsSync(path.join(place, 'owner'));
          between?.fn(place);
          // 'released' only ('deferred' / 'needs-head' / 'kept' / 'none' are not).
          released = r.release() === 'released';
        }
      }
      return { version, file, loaded, acquired, held, released, gone: !fs.existsSync(place), stderr: '' };
    } finally {
      if (prev.has) process.env.CM_VERIFY_LOCK_ROOT = prev.root;
      else delete process.env.CM_VERIFY_LOCK_ROOT;
    }
  }
  const env: NodeJS.ProcessEnv = { ...p.env, PRODUCT_BASE: path.join(base, 'product'), CM_LEGACY_BETWEEN: between?.sh ?? '' } as unknown as NodeJS.ProcessEnv;
  fs.mkdirSync(path.join(base, 'product'), { recursive: true });
  const r = spawnSync('bash', ['-c', BASH_DRIVERS[kind], 'bash', target, place], { encoding: 'utf8', timeout: 30000, env, cwd: p.tmp });
  if (r.error) throw new Error(`LIMIT or spawn failure: ${version}/${file}: ${String(r.error)}`);
  const lines = (r.stdout ?? '').split('\n').filter(Boolean);
  return {
    version,
    file,
    loaded: lines.includes('loaded'),
    acquired: lines.includes('acquired'),
    held: lines.includes('held'),
    released: lines.includes('released'),
    gone: !fs.existsSync(place),
    stderr: r.stderr ?? '',
  };
}

/** The marks of the generation chain (#4559 PR-2): a copy that has one is a copy of a newer version. */
// #4559 PR-3a (review B-P2-2): with bash's spellings too (`"…/$name.gen"`, `${…}.gen}`, machine_lock_gen_*).
export const GENERATION_MARKS = ['gen-dir-mkdir', '.gen/', ".gen'", '.gen`', '.gen"', '.gen}', 'genDirOf', 'lock_gen_', 'machine_lock_gen_'];
export const generationMarksInText = (text: string): string[] => GENERATION_MARKS.filter((m) => text.includes(m));
export const generationMarksIn = (version: string, file: string): string[] =>
  generationMarksInText(fs.readFileSync(path.join(LEGACY_ROOT, version, file), 'utf8'));
