/**
 * #4559 PR-3a (design §10 T5; S20–S27 of the brief's table): the older versions of the machine lock kept under
 * tests/fixtures/machine-lock-legacy/<sha>/. Each copy is pinned (pin.json: the commit, the repository path it
 * was taken from, its sha256) — the bytes are `git show <sha>:<source>`'s, checked by hand when the copy was
 * made (CI clones at depth 1 and cannot run git show); here the sha256 is compared with the pin and with the
 * table below, written by hand independently of pin.json. Each copy is loaded (bash: its lock functions
 * sourced or its lock section cut out and evaluated; TS / MJS: imported) and takes and releases its lock once
 * under a private HOME / CM_VERIFY_LOCK_ROOT / CM_RUN_LOCK_DIR / TMPDIR — counted at run time.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '@tests/helpers/real-shell-budget';
import * as legacy from './lock-legacy-copies-4559-harness';
import {
  LEGACY_ROOT,
  copyFiles,
  generationMarksIn,
  loadAndTake,
  readPin,
  sha256Of,
  versionDirs,
} from './lock-legacy-copies-4559-harness';

/** Table 2 (version × file → the commit, the source, the sha256). Written by hand; pin.json must agree. */
const TABLE: { version: string; sha: string; what: string; files: Record<string, { source: string; sha256: string }> }[] = [
  {
    version: '7c8f5aa9b',
    sha: '7c8f5aa9befeaada36c147396238a380eabdd386',
    what: 'the bash before PR-3 (develop when PR-3a was cut)',
    files: {
      'verify-run.sh.txt': { source: '.claude/skills/cmate-verify/scripts/verify-run.sh', sha256: 'a8dbbd1dbe2af154ae6e9acb9794b447cbd246ab2eb1f3e556f2b82a62145210' },
      'machine-lock.sh.txt': { source: 'scripts/lib/machine-lock.sh', sha256: 'af67a16d87d8557335a71d1f242c40c21dd6ec138f5360e6c687996aa2d44f5d' },
      'run-lock.sh.txt': { source: 'scripts/uat/run-lock.sh', sha256: '8ac7d75d2799553a4924c82fd07b8d3250f0a4c3235221412d603576a0d4865f' },
      'lib.sh.txt': { source: 'scripts/agent-health/product/lib.sh', sha256: 'e3fe6e8bba5945e544943ab885c3def927a962a1c652a28fa9eda8504e8ce328' },
    },
  },
  {
    version: '2288ff855',
    sha: '2288ff8553b6dec2b01ed52bb86cd4ded73003c5',
    what: 'cmate-verify <= 0.6.0',
    files: { 'verify-run.sh.txt': { source: '.claude/skills/cmate-verify/scripts/verify-run.sh', sha256: 'ec4dceeb333d91ceb886c3ab4712e2022d2add9c1c500b987f773cd5ca0e0c2f' } },
  },
  {
    version: '85352db6f',
    sha: '85352db6fee28dc692be116eee3a01cfeb440bb9',
    what: 'cmate-verify 0.7.0',
    files: { 'verify-run.sh.txt': { source: '.claude/skills/cmate-verify/scripts/verify-run.sh', sha256: '17091de9524659b0937925e4b7097ce2b8b5af35243510c38cc22be87947e8c0' } },
  },
  {
    version: 'cfffb31c9',
    sha: 'cfffb31c954c38977177d7d8b5c402b4c4785026',
    what: 'cmate-verify 0.8.0',
    files: { 'verify-run.sh.txt': { source: '.claude/skills/cmate-verify/scripts/verify-run.sh', sha256: '5b221a5b62158a2ffc0bfdbddfb8c79151bb08e4e514459011a6aa805eea5a84' } },
  },
  {
    version: '44dcf038f',
    sha: '44dcf038f35251d2208703cd99b3052a8b923429',
    what: 'npm TS v0.51.0 – v0.55.1',
    files: { 'machine-lock.ts.txt': { source: 'src/lib/verification/machine-lock.ts', sha256: 'dbf8c285e66f767346a86d61113e97b5c920707156728a54bffe69effa33a2d2' } },
  },
  {
    version: '46c49efc2',
    sha: '46c49efc2fd4a79b0153e25ba75e662c55a30866',
    what: 'npm TS v0.50.0 and before (the commit of the tag v0.50.0)',
    files: { 'machine-lock.ts.txt': { source: 'src/lib/verification/machine-lock.ts', sha256: 'c1dd4e4d039e923c612e2a2d11c961ebc809ba3409588dadbb9beb9f6f0dfdea' } },
  },
  {
    version: 'ffcb54d05',
    sha: 'ffcb54d05a8e86a0474fc757569ef7fe6684ed8b',
    what: 'the old run-lock.sh',
    files: { 'run-lock.sh.txt': { source: 'scripts/uat/run-lock.sh', sha256: 'd0dc83853cca175283ee0cfe0469e42b99ffdad4fd112d5d32486249d2e37a51' } },
  },
  {
    version: '5507b811e',
    sha: '5507b811eefb6ffbd57508a7af49bd7118a42058',
    what: 'the old lib.sh',
    files: { 'lib.sh.txt': { source: 'scripts/agent-health/product/lib.sh', sha256: 'd83e854fe3d3d17d34c799eb85ad9bfc7de0d7462aa9a1a3b6cd6816417a2373' } },
  },
  {
    version: '690caa46a',
    sha: '690caa46a29ee546c9cd0968041500a24287851e',
    what: 'develop before #4559 PR-2 (pinned by PR-2)',
    files: {
      'machine-lock-sync.mjs.txt': { source: 'scripts/orchestrate/machine-lock-sync.mjs', sha256: '1557be494734026dd8d42fb0e8e26833479517dfaf2a05ddc2612feeb186566d' },
      'machine-lock.ts.txt': { source: 'src/lib/verification/machine-lock.ts', sha256: '3f23aa15569a40794c1b85bdcc783474223772fac95cb6a6e92cd7f79798d1df' },
    },
  },
];

/**
 * A copy that sources another file by its repository path, and the copy given for it: 5507b811e's lib.sh sources
 * scripts/uat/run-lock.sh, whose content at 5507b811e is ffcb54d05's (`git diff 5507b811e ffcb54d05 --
 * scripts/uat/run-lock.sh` is empty). Its scripts/lib/port-pids.sh is in no copy: the lock functions do not use
 * it (the port functions only), so its source fails and the load goes on (bash outside POSIX mode).
 */
const COMPANIONS: Record<string, { version: string; file: string }[]> = {
  '5507b811e/lib.sh.txt': [{ version: 'ffcb54d05', file: 'run-lock.sh.txt' }],
};
/** The one line a load of lib.sh (only) may print on stderr: the source of port-pids.sh, which no copy has. */
const ALLOWED_STDERR: Record<string, RegExp> = {
  'lib.sh.txt': /^(bash: line \d+: |.*: line \d+: )?.*scripts\/lib\/port-pids\.sh: No such file or directory$/,
};
const NOTHING = /$^/;

const FILE_COUNT = TABLE.reduce((n, v) => n + Object.keys(v.files).length, 0);

let base = '';
let loads = 0;
const loaded: string[] = [];

afterEach(() => {
  if (base) {
    fs.chmodSync(base, 0o755);
    fs.rmSync(base, { recursive: true, force: true });
  }
  base = '';
});

afterAll(() => {
  // S25: counted at run time — every copy of the table was loaded and took its lock once (never green on 0).
  expect(loads).toBe(FILE_COUNT);
  expect([...loaded].sort()).toEqual(TABLE.flatMap((v) => Object.keys(v.files).map((f) => `${v.version}/${f}`)).sort());
});

describe('#4559 PR-3a: the legacy copies of the machine lock (table 2)', () => {
  it('S20: the version directories are the table\'s, no more and no fewer', () => {
    expect(versionDirs()).toEqual(TABLE.map((v) => v.version).sort());
    // Nothing else beside the version directories (review B-P3-6: a stray file is not a version, and is not read).
    // Hidden entries (a `.DS_Store` of the machine, review r3) are not looked at; the rows below see it holds.
    expect(legacy.visibleEntries(LEGACY_ROOT)).toEqual(TABLE.map((v) => v.version).sort());
    expect(TABLE.length).toBe(9);
    expect(FILE_COUNT).toBe(13);
  });

  describe.each(TABLE.map((v) => [v.version, v] as const))('%s', (version, row) => {
    it('S21/S27: pin.json names the commit, and each file\'s source and sha256 as the table does', () => {
      expect(fs.existsSync(path.join(LEGACY_ROOT, version, 'pin.json'))).toBe(true);
      const pin = readPin(version);
      expect(pin.sha).toBe(row.sha);
      expect(pin.sha.startsWith(version)).toBe(true);
      expect(pin.files).toEqual(row.files);
    });

    it('S22/S23/S24: every file is in the pin with its sha256, every pinned file is there, each kept as .txt', () => {
      const files = copyFiles(version);
      expect(files).toEqual(Object.keys(readPin(version).files).sort());
      for (const f of files) {
        expect(f.endsWith('.txt'), f).toBe(true);
        expect(path.basename(readPin(version).files[f].source) + '.txt').toBe(f);
        expect(sha256Of(path.join(LEGACY_ROOT, version, f)), f).toBe(row.files[f].sha256);
      }
    });

    it('S26: no copy has the generation chain (a copy of a newer version would)', () => {
      for (const f of copyFiles(version)) expect(generationMarksIn(version, f), f).toEqual([]);
    });

    it.each(Object.keys(row.files))('S25: %s is loaded and takes and releases its lock once (private env)', async (file) => {
      base = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-legacy-4559-'));
      const r = await loadAndTake(base, version, file, COMPANIONS[`${version}/${file}`]);
      expect({ loaded: r.loaded, acquired: r.acquired, held: r.held, released: r.released, gone: r.gone }, r.stderr).toEqual({ loaded: true, acquired: true, held: true, released: true, gone: true });
      const allowed = ALLOWED_STDERR[file] ?? NOTHING;
      const stray = r.stderr.split('\n').filter((l) => l.trim() !== '' && !allowed.test(l));
      expect(stray, r.stderr).toEqual([]);
      loads += 1;
      loaded.push(`${version}/${file}`);
    }, REAL_SHELL_TEST_TIMEOUT_MS);
  });

  it('S26 positive control: the marks find the generation chain where it is (HEAD\'s sync JS and TS, and bash spellings)', () => {
    const repo = path.resolve(__dirname, '../../..');
    for (const f of ['scripts/orchestrate/machine-lock-sync.mjs', 'src/lib/verification/machine-lock.ts']) {
      expect(legacy.generationMarksInText(fs.readFileSync(path.join(repo, f), 'utf8')), f).not.toEqual([]);
    }
    // How a bash chain would spell it (review B-P2-2): each alone is found.
    for (const text of ['mkdir "$LOCK_ROOT/$name.gen"', 'gen_dir=${lock%.lock}.gen}', 'machine_lock_gen_next "$lock"']) {
      expect(legacy.generationMarksInText(text), text).not.toEqual([]);
    }
  });

  it('S25 budget: every load runs with the family budget (REAL_SHELL_TEST_TIMEOUT_MS), not the 5 s default', (ctx) => {
    const tests: { name: string; timeout?: number }[] = [];
    const walk = (t: { type: string; name: string; tasks?: unknown[]; timeout?: number }): void => {
      if (t.type === 'test') tests.push(t);
      for (const c of (t.tasks ?? []) as (typeof t)[]) walk(c);
    };
    walk(ctx.task.suite as unknown as { type: string; name: string; tasks?: unknown[] });
    const loadsOf = tests.filter((t) => t.name.startsWith('S25: ') && t.name.includes(' is loaded'));
    expect(loadsOf.length).toBe(FILE_COUNT);
    expect([...new Set(loadsOf.map((t) => t.timeout))]).toEqual([REAL_SHELL_TEST_TIMEOUT_MS]);
  });

  it('writeOut never writes outside its directory (review B-P3-5): a source that leaves it throws', () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-legacy-4559-'));
    expect(() => legacy.targetWithin(base, '../escape.sh')).toThrow(/outside/);
    expect(() => legacy.targetWithin(base, '/etc/escape.sh')).toThrow(/outside/);
    expect(() => legacy.targetWithin(base, '.')).toThrow(/outside/);
    // An absolute source is never a repository path, even one that names a place under the directory.
    expect(() => legacy.targetWithin(base, path.join(base, 'inside.sh'))).toThrow(/outside/);
    // writeOut's own write goes through it: nothing is written outside.
    const dir = fs.mkdtempSync(path.join(base, 'tree-'));
    expect(() => legacy.writeEntry(dir, '../escape.sh', Buffer.from('x'))).toThrow(/outside/);
    expect(fs.existsSync(path.join(base, 'escape.sh'))).toBe(false);
    expect(fs.readFileSync(legacy.writeEntry(dir, 'scripts/uat/run-lock.sh', Buffer.from('x')), 'utf8')).toBe('x');
    expect(legacy.targetWithin(base, 'scripts/uat/run-lock.sh')).toBe(path.join(base, 'scripts/uat/run-lock.sh'));
  });

  /** Review r3: S20's comparison passes over a hidden file, never over a stray ordinary one. */
  it('S20 (r3): a .DS_Store beside the versions is not an entry; a stray ordinary file is', () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-legacy-4559-'));
    fs.mkdirSync(path.join(base, 'v1'));
    fs.writeFileSync(path.join(base, '.DS_Store'), 'x');
    expect(legacy.visibleEntries(base)).toEqual(['v1']);
    fs.writeFileSync(path.join(base, 'notes.txt'), 'x');
    expect(legacy.visibleEntries(base)).toEqual(['notes.txt', 'v1']);
  });

  /** Review r3 (L1): pinnedBytes on its own — a copy whose bytes are not the pin's is never answered (a tree of the test's). */
  it('L1 (r3): pinnedBytes throws on a copy that differs from its pin, answers the bytes that match it', () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-legacy-4559-'));
    const v = path.join(base, 'v1');
    fs.mkdirSync(v);
    const pinned = Buffer.from('pinned\n');
    const sum = crypto.createHash('sha256').update(pinned).digest('hex');
    fs.writeFileSync(path.join(v, 'pin.json'), JSON.stringify({ sha: 'v1', files: { 'a.sh.txt': { source: 'a.sh', sha256: sum }, 'b.sh.txt': { source: 'b.sh', sha256: sum } } }));
    fs.writeFileSync(path.join(v, 'a.sh.txt'), pinned);
    fs.writeFileSync(path.join(v, 'b.sh.txt'), 'changed\n');
    expect(legacy.pinnedBytes('v1', 'a.sh.txt', base).equals(pinned)).toBe(true);
    expect(() => legacy.pinnedBytes('v1', 'b.sh.txt', base)).toThrow(/legacy copy changed: v1\/b\.sh\.txt/);
    expect(() => legacy.pinnedBytes('v1', 'c.sh.txt', base)).toThrow(/not in pin\.json/);
  });

  /**
   * Review B-P3-2: `released` is the release's own answer — a lock taken out from under the holder before its
   * release (between) is not released by it: the answer says missing / none, never released.
   */
  it.each([
    ['7c8f5aa9b', 'machine-lock.sh.txt'],
    ['7c8f5aa9b', 'run-lock.sh.txt'],
    ['7c8f5aa9b', 'lib.sh.txt'],
    ['690caa46a', 'machine-lock-sync.mjs.txt'],
  ] as const)('B-P3-2: %s %s — a lock removed before its release is not answered released', async (version, file) => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-legacy-4559-'));
    const r = await loadAndTake(base, version, file, [], { sh: 'rm -rf "$cm_legacy_place"', fn: (place) => fs.rmSync(place, { recursive: true, force: true }) });
    expect({ loaded: r.loaded, acquired: r.acquired, held: r.held, released: r.released, gone: r.gone }, r.stderr).toEqual({ loaded: true, acquired: true, held: true, released: false, gone: true });
  }, REAL_SHELL_TEST_TIMEOUT_MS);
});
