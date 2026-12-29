/**
 * The common dir remembered with its evidence (Issue #5025): the second reading starts
 * no git while nothing that decides the answer changed, and otherwise answers exactly
 * what git says now.
 *
 * Real repositories under `os.tmpdir()`, real git; the wrapper only counts the gits the
 * product starts (and, where a test says so, acts once right before one starts). A
 * directory closed by `chmod` is opened again before the sandbox is removed.
 *
 * @vitest-environment node
 */
import { execFileSync } from 'child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const git = vi.hoisted(() => ({
  /** Every git the product started (or would have, when `answerOnce` stands in). */
  calls: 0,
  /** Run once, right before the next git starts. */
  beforeStart: null as null | (() => void),
  /** The next git's outcome, once, with nothing changed on disk. */
  answerOnce: null as null | { ok: boolean; stdout: string; stderr: string; timedOut: boolean },
}));
vi.mock('@/lib/git/git-exec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/git/git-exec')>();
  return {
    ...actual,
    execGitCommandCapture: (...args: Parameters<typeof actual.execGitCommandCapture>) => {
      git.calls += 1;
      const once = git.answerOnce;
      git.answerOnce = null;
      if (once) return Promise.resolve(once);
      const before = git.beforeStart;
      git.beforeStart = null;
      before?.();
      return actual.execGitCommandCapture(...args);
    },
  };
});

import * as commonDirModule from '@/lib/git/git-common-dir';
import type { GitCommonDirProbe } from '@/lib/git/git-common-dir';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS } from '../../../helpers/real-shell-budget';
import { defineTableTest } from '../../../helpers/table-test';
import { makeTempDir, removeTempDir } from '../../../helpers/temp-dir';
import { CHANGES, commonDirMemoOracle, FORMS, type Change, type Form } from './git-common-dir-memo-5025.oracle';

type Probe = (repoPath: string) => Promise<GitCommonDirProbe>;
const product: { probeGitCommonDir: Probe; probeGitCommonDirRemembered?: Probe } = commonDirModule;
/** Without the remembered reading: the plain one, which asks git every time. */
const probe: Probe = (dir) => (product.probeGitCommonDirRemembered ?? product.probeGitCommonDir)(dir);

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

/** Whether the temp directory shows one entry under another spelling of its name (macOS does by default). */
const ignoresCase = ((): boolean => {
  const dir = makeTempDir('git-common-dir-case-5025-');
  try {
    mkdirSync(path.join(dir, 'spelling'));
    return existsSync(path.join(dir, 'SPELLING'));
  } finally {
    removeTempDir(dir);
  }
})();

let base = '';
/** Directories a test closed, opened again before the removal. */
let closed: string[] = [];

const at = (...parts: string[]): string => path.join(base, ...parts);

function run(dir: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], {
    cwd: dir,
    stdio: 'pipe',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
}

function makeRepository(dir: string): void {
  mkdirSync(dir, { recursive: true });
  run(dir, 'init', '-q', '-b', 'start');
  run(dir, 'commit', '-q', '--allow-empty', '-m', 'first');
}

beforeEach(() => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_AUTHOR_NAME', 'test');
  vi.stubEnv('GIT_AUTHOR_EMAIL', 'test@example.com');
  vi.stubEnv('GIT_COMMITTER_NAME', 'test');
  vi.stubEnv('GIT_COMMITTER_EMAIL', 'test@example.com');
  // A hook's environment would name another repository.
  vi.stubEnv('GIT_DIR', undefined);
  vi.stubEnv('GIT_WORK_TREE', undefined);
  vi.stubEnv('GIT_INDEX_FILE', undefined);

  git.calls = 0;
  git.beforeStart = null;
  git.answerOnce = null;
  closed = [];
  base = realpathSync(makeTempDir('git-common-dir-memo-5025-'));
  for (const name of ['other', 'plain', 'outer', path.join('outer', 'in')]) makeRepository(at(name));
  run(at('plain'), 'worktree', 'add', '-q', '-b', 'linked', at('lw'));
});

afterEach(() => {
  for (const dir of closed) if (existsSync(dir)) chmodSync(dir, 0o755);
  removeTempDir(base);
  vi.unstubAllEnvs();
});

/** An answer in words: `same` is the common dir `start`. Anything unforeseen is itself. */
function inWords(answer: GitCommonDirProbe, start: string): string {
  if (answer.kind !== 'repository') return answer.kind;
  if (answer.commonDir === start) return 'same';
  if (answer.commonDir === at('other', '.git')) return 'other';
  if (answer.commonDir === at('outer', '.git')) return 'outer';
  return answer.commonDir;
}

/** One reading: its answer in words and the gits it started. */
async function read(dir: string, start: string): Promise<{ answer: string; asked: number }> {
  const before = git.calls;
  const answer = inWords(await probe(dir), start);
  return { answer, asked: git.calls - before };
}

interface Place {
  dir: string;
  gitDir: string;
  commonDir: string;
}

function placeOf(form: Form): Place {
  if (form === 'linked') {
    const gitDir = readFileSync(at('lw', '.git'), 'utf8').slice('gitdir: '.length).trim();
    return { dir: at('lw'), gitDir, commonDir: at('plain', '.git') };
  }
  const dir = form === 'nested' ? at('outer', 'in') : at('plain');
  return { dir, gitDir: path.join(dir, '.git'), commonDir: path.join(dir, '.git') };
}

const APPLY: Readonly<Record<Change, (place: Place) => void>> = {
  none: () => undefined,
  'branch-switch': ({ dir }) => run(dir, 'checkout', '-q', '-b', 'side'),
  'new-commit': ({ dir }) => run(dir, 'commit', '-q', '--allow-empty', '-m', 'second'),
  'head-gone': ({ gitDir }) => rmSync(path.join(gitDir, 'HEAD')),
  'head-garbage': ({ gitDir }) => writeFileSync(path.join(gitDir, 'HEAD'), 'garbage\n'),
  'refs-gone': ({ commonDir }) => rmSync(path.join(commonDir, 'refs'), { recursive: true }),
  'objects-gone': ({ commonDir }) => rmSync(path.join(commonDir, 'objects'), { recursive: true }),
  'objects-noaccess': ({ commonDir }) => {
    const objects = path.join(commonDir, 'objects');
    closed.push(objects);
    chmodSync(objects, 0);
  },
  'config-broken': ({ commonDir }) => writeFileSync(path.join(commonDir, 'config'), '[core\n'),
  'config-worktree-broken': ({ gitDir }) => writeFileSync(path.join(gitDir, 'config.worktree'), '[core\n'),
  'path-replaced': ({ dir }) => {
    rmSync(dir, { recursive: true });
    run(at('other'), 'worktree', 'add', '-q', '-b', 'replacement', dir);
  },
  'dotgit-gone': ({ dir }) => rmSync(path.join(dir, '.git'), { recursive: true }),
  'dotgit-repointed': ({ dir }) => {
    rmSync(path.join(dir, '.git'), { recursive: true });
    writeFileSync(path.join(dir, '.git'), `gitdir: ${at('other', '.git')}\n`);
  },
  'commondir-changed': ({ gitDir }) => writeFileSync(path.join(gitDir, 'commondir'), `${at('other', '.git')}\n`),
};

defineTableTest({
  name: 'Issue #5025: the second reading of a common dir, after a change',
  axes: {
    form: { values: FORMS, neutral: 'main' },
    change: {
      // Root enters a directory of mode 0, so there the change is none; the table refuses a value with every row excluded.
      values: isRoot ? CHANGES.filter((change) => change !== 'objects-noaccess') : CHANGES,
      neutral: 'none',
      alike: [{ value: 'new-commit', reason: 'コミットは所属を変えないので、覚えたまま使う' }],
    },
  },
  oracle: commonDirMemoOracle,
  run: async (row) => {
    const change = row.change as Change;
    const place = placeOf(row.form as Form);
    if (change === 'config-worktree-broken') {
      run(place.dir, 'config', 'core.repositoryformatversion', '1');
      run(place.dir, 'config', 'extensions.worktreeConfig', 'true');
    }
    const first = await read(place.dir, place.commonDir);
    APPLY[change](place);
    const second = await read(place.dir, place.commonDir);
    return { first: first.answer, answer: second.answer, asked: second.asked };
  },
});

describe('Issue #5025: what the memory must not hide', () => {
  it('[対照] symlink の先が別のリポジトリへ替わると、git に聞き直して別のリポジトリと答える', async () => {
    const link = at('link');
    symlinkSync(at('plain'), link);
    const first = await read(link, at('plain', '.git'));
    unlinkSync(link);
    symlinkSync(at('other'), link);
    const second = await read(link, at('plain', '.git'));
    expect({ first: first.answer, second }).toEqual({ first: 'same', second: { answer: 'other', asked: 1 } });
  });

  it('[対照] include を持つ設定は覚えず、毎回 git に聞く。include の先が壊れたら failed', async () => {
    const included = at('plain', '.git', 'extra.inc');
    writeFileSync(included, '[user]\n\tname = included\n');
    appendFileSync(at('plain', '.git', 'config'), '[include]\n\tpath = extra.inc\n');
    const first = await read(at('plain'), at('plain', '.git'));
    const second = await read(at('plain'), at('plain', '.git'));
    writeFileSync(included, '[core\n');
    const broken = await read(at('plain'), at('plain', '.git'));
    expect({ first: first.answer, second, broken }).toEqual({
      first: 'same',
      second: { answer: 'same', asked: 1 },
      broken: { answer: 'failed', asked: 1 },
    });
  });

  it('[対照] git が動く直前に中身が別のリポジトリへ替わり、後で戻っても、その答えを覚えない', async () => {
    // A linked worktree of `other`, so that the swapped answer is told from the starting one.
    run(at('other'), 'worktree', 'add', '-q', '-b', 'swap', at('swap'));
    git.beforeStart = () => {
      renameSync(at('plain'), at('kept'));
      renameSync(at('swap'), at('plain'));
    };
    const first = await read(at('plain'), at('plain', '.git'));
    renameSync(at('plain'), at('swap'));
    renameSync(at('kept'), at('plain'));
    const second = await read(at('plain'), at('plain', '.git'));
    expect({ first: first.answer, second }).toEqual({ first: 'other', second: { answer: 'same', asked: 1 } });
  });

  it('[対照] 1 回だけの git の失敗は覚えない（中身は変わらない）', async () => {
    git.answerOnce = { ok: false, stdout: '', stderr: 'fatal: something else went wrong', timedOut: false };
    const first = await read(at('plain'), at('plain', '.git'));
    const second = await read(at('plain'), at('plain', '.git'));
    expect({ first: first.answer, second }).toEqual({ first: 'failed', second: { answer: 'same', asked: 1 } });
  });

  it('[対照] 1 回だけの git の時間切れは覚えない（中身は変わらない）', async () => {
    git.answerOnce = { ok: false, stdout: '', stderr: '', timedOut: true };
    const first = await read(at('plain'), at('plain', '.git'));
    const second = await read(at('plain'), at('plain', '.git'));
    expect({ first: first.answer, second }).toEqual({ first: 'failed', second: { answer: 'same', asked: 1 } });
  });

  it('[対照] 「リポジトリでない」は覚えず、git init の後は次の 1 回で正しく答える', async () => {
    const fresh = at('fresh');
    mkdirSync(fresh);
    const first = await read(fresh, path.join(fresh, '.git'));
    run(fresh, 'init', '-q', '-b', 'start');
    const second = await read(fresh, path.join(fresh, '.git'));
    expect({ first: first.answer, second }).toEqual({ first: 'not-repository', second: { answer: 'same', asked: 1 } });
  });

  it('無い path は、git を起こさずに failed', async () => {
    expect(await read(at('missing'), at('missing', '.git'))).toEqual({ answer: 'failed', asked: 0 });
  });

  it.each([
    { how: '消える', then: 'not-repository', change: () => undefined },
    {
      how: '別のリポジトリを指す file に替わる',
      then: 'other',
      change: () => writeFileSync(at('outer', '.git'), `gitdir: ${at('other', '.git')}\n`),
    },
  ])('[先に赤] 内側が始めから壊れている時、外側のリポジトリの答えは覚えない。外側の .git が$howと今の答えになる', async ({ then, change }) => {
    const inner = at('outer', 'in');
    const start = at('outer', 'in', '.git');
    writeFileSync(path.join(start, 'HEAD'), 'garbage\n');
    const first = await read(inner, start);
    const second = await read(inner, start);
    // Only the outer repository changes: nothing under the inner directory does.
    rmSync(at('outer', '.git'), { recursive: true });
    change();
    const third = await read(inner, start);
    expect({ first, second, third }).toEqual({
      first: { answer: 'outer', asked: 1 },
      second: { answer: 'outer', asked: 1 },
      third: { answer: then, asked: 1 },
    });
  });

  it.skipIf(!ignoresCase)('[対照] 大小違いの綴りの path でも、2 回目は覚えた答えを使う（大小を区別しない置き場だけ）', async () => {
    const first = await read(at('PLAIN'), at('plain', '.git'));
    const second = await read(at('PLAIN'), at('plain', '.git'));
    expect({ first: first.answer, second }).toEqual({ first: 'same', second: { answer: 'same', asked: 0 } });
  });

  it('[対照] config が同じ大きさのまま壊れても、git に聞き直して failed', async () => {
    const config = at('plain', '.git', 'config');
    const first = await read(at('plain'), at('plain', '.git'));
    const sizeBefore = statSync(config).size;
    writeFileSync(config, readFileSync(config, 'utf8').replace('repositoryformatversion = 0', 'repositoryformatversion = 9'));
    const second = await read(at('plain'), at('plain', '.git'));
    expect({ first: first.answer, sameSize: statSync(config).size === sizeBefore, second }).toEqual({
      first: 'same',
      sameSize: true,
      second: { answer: 'failed', asked: 1 },
    });
  });

  it('[対照] config.worktree の include でも覚えず、毎回 git に聞く。include の先が壊れたら failed', async () => {
    run(at('plain'), 'config', 'core.repositoryformatversion', '1');
    run(at('plain'), 'config', 'extensions.worktreeConfig', 'true');
    const included = at('plain', '.git', 'extra.inc');
    writeFileSync(included, '[user]\n\tname = included\n');
    writeFileSync(at('plain', '.git', 'config.worktree'), '[include]\n\tpath = extra.inc\n');
    const first = await read(at('plain'), at('plain', '.git'));
    const second = await read(at('plain'), at('plain', '.git'));
    writeFileSync(included, '[core\n');
    const broken = await read(at('plain'), at('plain', '.git'));
    expect({ first: first.answer, second, broken }).toEqual({
      first: 'same',
      second: { answer: 'same', asked: 1 },
      broken: { answer: 'failed', asked: 1 },
    });
  });

  it('[対照] 当てはまる includeIf でも覚えず、毎回 git に聞く。その先が壊れたら failed', async () => {
    const included = at('plain', '.git', 'extra.inc');
    writeFileSync(included, '[user]\n\tname = included\n');
    appendFileSync(at('plain', '.git', 'config'), `[includeIf "gitdir:${at('plain')}/"]\n\tpath = extra.inc\n`);
    const first = await read(at('plain'), at('plain', '.git'));
    const second = await read(at('plain'), at('plain', '.git'));
    writeFileSync(included, '[core\n');
    const broken = await read(at('plain'), at('plain', '.git'));
    expect({ first: first.answer, second, broken }).toEqual({
      first: 'same',
      second: { answer: 'same', asked: 1 },
      broken: { answer: 'failed', asked: 1 },
    });
  });
});
