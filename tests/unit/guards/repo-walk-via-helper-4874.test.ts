/**
 * Issue #4874 — a test does not walk `src/` or `scripts/` with code of its own.
 *
 * A test that reads the whole repository needs the budget `tests/setup.ts` gives
 * (tests/helpers/repo-read-budget.ts), and one shared walk is easier to keep right
 * than a copy per test. So a module under `tests/` that walks by hand is red here,
 * by name, unless it is a shared reader or one of the rows below. The judgement is
 * the one setup uses; what it sees and does not see is written in its header.
 *
 * ## The rows
 *
 * They are the walks that were there when the guard arrived; existing tests were
 * not rewritten to pass it. A row lifts the red only — the budget still applies.
 * Every row names the roots it walks, and a different set is red: a walk that
 * grows, and a row whose walk is gone. For a new test use `walkTree`
 * (tests/helpers/tolerant-walk.ts) instead of adding a row.
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { startsRealSubprocess } from '../../helpers/real-shell-budget';
import {
  findOwnWalks,
  reachedRepoReader,
  readsWholeRepo,
  REPO_READ_TEST_TIMEOUT_MS,
  SHARED_REPO_READERS,
  THIS_REPO,
  UNDECIDED,
  type RepoView,
} from '../../helpers/repo-read-budget';
import { removeTempDir } from '../../helpers/temp-dir';
import { walkTree } from '../../helpers/tolerant-walk';

/** This file reads all of `tests/`, so it states its own limit in every mode. */
const SCAN_TIMEOUT_MS = 60_000;

/**
 * R1. Starts real subprocesses, so #1950 already gives it 180 seconds.
 */
const REAL_SHELL: ReadonlyArray<readonly [file: string, roots: readonly string[]]> = [
  ['tests/unit/agent-roles/antigravity-role-enable-4385.test.ts', ['src']],
  ['tests/unit/build/next-build-tsconfig-4842.test.ts', ['src']],
  ['tests/unit/config/port-kill-listen-only-2473.test.ts', ['scripts']],
  ['tests/unit/config/remote-destructive-command-guard.test.ts', ['src/lib/remote']],
  ['tests/unit/docs/orchestrate-section-refs-4546.test.ts', ['.']],
  ['tests/unit/guards/area-paths-markers-4664.test.ts', ['.', 'scripts', 'src']],
  ['tests/unit/guards/cli-command-deadline-3983.test.ts', ['src/cli']],
  ['tests/unit/guards/lint-sh-scope.test.ts', ['.', 'scripts']],
  ['tests/unit/guards/mem-promote-no-git-write-4225.test.ts', ['src', 'src/app/api/repositories/[id]/mem/decisions', 'src/lib/brief', 'src/lib/mem', 'src/lib/promote']],
  ['tests/unit/guards/prompt-detector-single-entry-2368.test.ts', ['src']],
  ['tests/unit/guards/prompt-reading-sites-3881.test.ts', ['src']],
  ['tests/unit/guards/security-no-hooks-import.test.ts', ['src/lib/security']],
  ['tests/unit/guards/selection-list-single-decision-3305.test.ts', ['src']],
  ['tests/unit/guards/test-file-placement.test.ts', ['.']],
  ['tests/unit/guards/tool-id-comparisons-4703.test.ts', ['src/app', 'src/components', 'src/hooks']],
  ['tests/unit/guards/worktree-detail-single-mount-4680.test.ts', ['.', 'src']],
  ['tests/unit/lib/session/brief-injection-entrances-4224.test.ts', ['src/lib/brief']],
  ['tests/unit/lib/session/brief-receipt-4224.test.ts', ['src']],
  ['tests/unit/scripts/load-env-mismatch-4916.test.ts', ['scripts']],
  ['tests/unit/scripts/orchestrate/full-unit-reason-4875.test.ts', ['scripts', 'scripts/orchestrate']],
  ['tests/unit/scripts/orchestrate/heavy-runs-4631.test.ts', ['scripts', 'src']],
  ['tests/unit/scripts/orchestrate/table-contract-4664.test.ts', ['scripts', 'src']],
  ['tests/unit/security/no-agy-credentials-4439.test.ts', ['scripts', 'src']],
  ['tests/unit/skills/demo-video/record-scenes.test.ts', ['src']],
];

/**
 * R2. Walks only the parts of `src/` or `scripts/` written here. A wider root is red.
 */
const NARROW: ReadonlyArray<readonly [file: string, roots: readonly string[]]> = [
  ['tests/unit/components/skills/skills-i18n-keys.test.ts', ['src/app/skills', 'src/components/skills']],
  ['tests/unit/components/worktree/opencode-page-gate-4398.test.tsx', ['src/components/worktree']],
  ['tests/unit/components/worktree/timer-notes-page-gate-4398.test.tsx', ['src/components/worktree']],
  ['tests/unit/guards/handoff-no-kill-4227.test.ts', ['src/app/api/worktrees/[id]/mem/handoff', 'src/lib/handoff']],
  ['tests/unit/guards/handoff-no-resident-4227.test.ts', ['src/app/api/worktrees/[id]/mem/handoff', 'src/lib/handoff']],
  ['tests/unit/guards/handoff-page-write-gate-4345.test.ts', ['src/components/mem', 'src/components/worktree', 'src/hooks']],
  ['tests/unit/guards/hook-no-brief-output-4224.test.ts', ['scripts/hooks', 'src/lib/hooks']],
  ['tests/unit/guards/mem-mode-write-screen-only.test.ts', ['src/cli']],
  ['tests/unit/guards/mem-no-resident-4222.test.ts', ['src/app/api', 'src/cli/commands', 'src/lib/mem', 'src/lib/server']],
  ['tests/unit/guards/mem-promote-screen-only-4225.test.ts', ['src/cli']],
  ['tests/unit/guards/mem-suggest-await-table-4226.test.ts', ['src/lib/mem-suggest']],
  ['tests/unit/guards/mem-suggest-no-resident-4226.test.ts', ['src/lib/mem-suggest', 'src/lib/server']],
  ['tests/unit/guards/no-claude-fallback.test.ts', ['src/app/api', 'src/cli/commands', 'src/lib/session']],
  ['tests/unit/guards/route-json-body-guard-3295.test.ts', ['src/app/api']],
  ['tests/unit/guards/send-fence-driver-catch-4534.test.ts', ['src/lib']],
  ['tests/unit/lib/mem/mem-write-boundary-4354.test.ts', ['src/lib/handoff', 'src/lib/mem']],
  ['tests/unit/session/prompt-view-usage-guard-3184.test.ts', ['src/cli', 'src/components', 'src/hooks']],
];

/**
 * R4. Walks all of `src/` or `scripts/` with its own code. Not rewritten: the budget reaches it through mark (B).
 */
const WHOLE: ReadonlyArray<readonly [file: string, roots: readonly string[]]> = [
  ['tests/integration/api-send-prompt-waiting-1708.test.ts', ['src']],
  ['tests/unit/components/send-choke-point-static-4604.test.ts', ['src']],
  ['tests/unit/components/ui/body-scroll-lock-4424.test.tsx', ['src']],
  ['tests/unit/config/design-tokens.test.ts', ['src']],
  ['tests/unit/db/worktree-history-4490-readers.test.ts', ['src']],
  ['tests/unit/detection/tools/detector-contract.test.ts', ['src']],
  ['tests/unit/guards/handoff-approval-not-from-auto-yes-4227.test.ts', ['src', 'src/app/api/worktrees/[id]/prompt-response', 'src/app/api/worktrees/[id]/respond', 'src/app/api/worktrees/[id]/special-keys', 'src/lib/polling']],
  ['tests/unit/guards/handoff-close-paths-4227.test.ts', ['src']],
  ['tests/unit/guards/handoff-screen-only-4227.test.ts', ['src', 'src/app/api/worktrees/[id]/mem/handoff']],
  ['tests/unit/guards/mem-screen-write-4227.test.ts', ['src', 'src/app/api/worktrees/[id]/mem/screen', 'src/cli']],
  ['tests/unit/guards/no-unguarded-localstorage-4257.test.ts', ['src']],
  ['tests/unit/guards/no-ws-server-manager-cycle-1984.test.ts', ['src']],
  ['tests/unit/guards/session-brief-send-callers-4274.test.ts', ['src']],
  ['tests/unit/guards/waiting-episode-binding-import-3798.test.ts', ['src']],
  ['tests/unit/hooks/sources/opencode-config-scope-2053.test.ts', ['src']],
  ['tests/unit/hooks/usePendingMessages-held-unknown-4622.test.tsx', ['src']],
  ['tests/unit/hooks/useSessionsDefaultFilter-4388.test.ts', ['src']],
  ['tests/unit/i18n/login-auth-keys-1937r7.test.ts', ['src']],
  ['tests/unit/lib/auto-yes-lifecycle-usage-guard-3184.test.ts', ['src']],
  ['tests/unit/lib/brief/brief-call-chain-forms-4224.test.ts', ['src']],
  ['tests/unit/lib/chat/chat-markdown-body-copy-2544.test.tsx', ['src']],
  ['tests/unit/lib/detection/composer-text-codex-footer-4839.test.ts', ['.', 'src']],
  ['tests/unit/lib/drafts/retarget-writers-4604.test.ts', ['src']],
  ['tests/unit/lib/mem/close-entrances-4222.test.ts', ['src']],
  ['tests/unit/lib/mem/write-entrances-recreate-4221.test.ts', ['src']],
  ['tests/unit/lib/test-run-detection-4097.test.ts', ['src']],
  ['tests/unit/session/send-guard-structured-1737.test.ts', ['src']],
  ['tests/unit/verification/machine-lock-generation-seams-4559.test.ts', ['scripts', 'src']],
  ['tests/unit/verification/machine-lock-sync-core-copy-4559.test.ts', ['src']],
];

/**
 * R3 and the like. The walk is the test's own subject, or its root is a value of the run, so the syntax
 * cannot decide it. The third column says where it really goes. The budget applies all the same.
 */
const ELSEWHERE: ReadonlyArray<readonly [file: string, roots: readonly string[], walks: string]> = [
  ['tests/helpers/progress-wait.ts', [UNDECIDED], 'the temp root a supervisor or lock run is given (3312, 4288, 4559)'],
  ['tests/helpers/write-diff-snapshot.ts', [UNDECIDED], 'the temp worktree of a row (send-refusal-write-diff-4466)'],
  ['tests/integration/send-operation-table-4466.test.ts', [UNDECIDED], 'the temp worktree of a row'],
  ['tests/integration/skills/mvp-harness.ts', [UNDECIDED], 'the temp worktree a skill is installed into'],
  ['tests/unit/guards/handoff-auth-gateway-4345.test.ts', [UNDECIDED, 'src'], 'src/ of the root handed in: the repository, or a temp copy in the control'],
  ['tests/unit/guards/lint-repo-scope.test.ts', [UNDECIDED], 'the whole tree, by the extensions eslint is asked about'],
  ['tests/unit/guards/no-procfs-env-fixtures.test.ts', [UNDECIDED], 'tests/, or a temp tree in the controls'],
  ['tests/unit/lib/brief/brief-side-effects.test.ts', [UNDECIDED], "the test world's temp directory"],
  ['tests/unit/lib/detection/claude-picker-footer-4556.test.ts', [UNDECIDED], 'the fixtures directories under tests/'],
  ['tests/unit/lib/relay/relay-requester-tool-4538.test.ts', [UNDECIDED, 'src'], 'src/, or a temp tree in the control'],
  ['tests/unit/scripts/agent-health/opencode-v2-model-seed-3428.test.ts', [UNDECIDED], "the probe's temp state directories"],
  ['tests/unit/scripts/agent-health/supervisor-lock-machine-lock-4288.test.ts', [UNDECIDED], "the lock's temp base"],
  ['tests/unit/scripts/check-live-checkout-4572-helpers.ts', [UNDECIDED], 'the temp project of a sandbox'],
  ['tests/unit/skills/dev-skills/generated.test.ts', [UNDECIDED], 'one generated skill under .claude/skills or .agents/skills'],
  ['tests/unit/skills/sync-map.test.ts', [UNDECIDED], 'the directory of each mapped skill package'],
  ['tests/unit/verification/lock-bash-fault-rows-4559.ts', [UNDECIDED], "the temp base of a lock's run"],
  ['tests/unit/verification/release-as-head-self-4559.test.ts', [UNDECIDED], "the lock's temp root"],
];

const ALLOWED = new Map<string, readonly string[]>(
  [...REAL_SHELL, ...NARROW, ...WHOLE, ...ELSEWHERE].map(([file, roots]) => [file, roots])
);

/** `judge()`, its fault naming the file: setup falls back to the budget and says nothing. */
function judged<T>(file: string, judge: () => T): T {
  try {
    return judge();
  } catch (cause) {
    throw new Error(`${file}: the judgement threw`, { cause });
  }
}

/** The roots each module under `root/tests` walks by hand; the shared readers excepted. */
function ownWalksUnder(view: RepoView): Map<string, string[]> {
  const found = new Map<string, string[]>();
  walkTree(path.join(view.root, 'tests'), (full, name, stat) => {
    if (stat.isDirectory()) return name !== 'node_modules';
    if (!/\.[cm]?tsx?$/.test(name)) return undefined;
    const file = path.relative(view.root, full).split(path.sep).join('/');
    if (SHARED_REPO_READERS.includes(file)) return undefined;
    const roots = judged(file, () => {
      const source = view.read(full) ?? '';
      reachedRepoReader(full, source, view); // for its fault only: setup swallows it
      return findOwnWalks(full, source, view).flatMap((walk) => walk.roots);
    });
    if (roots.length > 0) found.set(file, [...new Set(roots)].sort());
    return undefined;
  });
  return found;
}

/** What is wrong, one line per file, each naming the file. */
function problems(found: ReadonlyMap<string, readonly string[]>, allowed: ReadonlyMap<string, readonly string[]>): string[] {
  const out: string[] = [];
  for (const [file, roots] of found) {
    const row = allowed.get(file);
    if (!row) out.push(`${file}: walks ${roots.join(', ')} by hand; use walkTree (tests/helpers/tolerant-walk.ts)`);
    else if ([...row].sort().join() !== roots.join()) out.push(`${file}: walks ${roots.join(', ')}, its row says ${row.join(', ')}`);
  }
  for (const file of allowed.keys()) if (!found.has(file)) out.push(`${file}: no walk left; remove its row`);
  return out.sort();
}

describe('a whole-repository walk goes through a shared reader (#4874)', () => {
  it('no module under tests/ walks src/ or scripts/ by hand, the listed ones excepted', () => {
    const found = ownWalksUnder(THIS_REPO);
    // A scan that found nothing would pass everything below.
    expect(found.size).toBeGreaterThan(0);
    expect(problems(found, ALLOWED)).toEqual([]);
  }, SCAN_TIMEOUT_MS);

  it('lists each file once, under a reason that holds', () => {
    const rows = [...REAL_SHELL, ...NARROW, ...WHOLE, ...ELSEWHERE];
    expect(rows.length).toBe(ALLOWED.size);
    const source = (file: string): string => readFileSync(path.join(THIS_REPO.root, file), 'utf8');
    expect(REAL_SHELL.filter(([file]) => !startsRealSubprocess(source(file)))).toEqual([]);
    // `*` is a segment the syntax does not decide: `src/*` may be any part of src/.
    expect(NARROW.filter(([, roots]) => !roots.every((root) => /^(?:src|scripts)\/[^*]+$/.test(root)))).toEqual([]);
    expect(WHOLE.filter(([, roots]) => !roots.some((root) => ['.', 'src', 'scripts'].includes(root)))).toEqual([]);
    expect(ELSEWHERE.filter(([, roots, walks]) => !roots.includes(UNDECIDED) || walks.trim() === '')).toEqual([]);
    // A helper's own walk gives its importers no budget. One that reads src/ or
    // scripts/ belongs in SHARED_REPO_READERS, not here.
    expect([...REAL_SHELL, ...NARROW, ...WHOLE].filter(([file]) => !file.includes('.test.'))).toEqual([]);
  });

  it('gives a listed file the budget all the same', () => {
    const without = [...ALLOWED.keys()].filter((file) => {
      const full = path.join(THIS_REPO.root, file);
      return !readsWholeRepo(full, readFileSync(full, 'utf8'));
    });
    expect(without).toEqual([]);
  }, SCAN_TIMEOUT_MS);

  it('names shared readers that exist', () => {
    expect(SHARED_REPO_READERS.filter((file) => THIS_REPO.read(path.join(THIS_REPO.root, file)) === undefined)).toEqual([]);
  });
});

describe('the budget reaches a running test (#4874)', () => {
  // No subprocess starter is named in this file, so #1950's budget does not apply.
  it('gives this file, which imports a shared reader, 20 seconds', (ctx) => {
    expect(startsRealSubprocess(readFileSync(__filename, 'utf8'))).toBe(false);
    expect(REPO_READ_TEST_TIMEOUT_MS).toBe(20_000);
    expect(ctx.task.timeout).toBe(REPO_READ_TEST_TIMEOUT_MS);
  });

  it('is wired into tests/setup.ts, whatever the mode', () => {
    // Under CI=true the default already is 20 seconds, so the two checks around
    // this one stay green with the wiring gone. Read off the text, as #1950 does.
    const setup = readFileSync(path.join(THIS_REPO.root, 'tests/setup.ts'), 'utf8');
    expect(setup).toMatch(
      /^ *const budget = repoReadBudgetMs\(currentTestPath, source, process\.env\.CI === 'true'\);\n *if \(budget !== undefined\) vi\.setConfig\(\{ testTimeout: budget, hookTimeout: budget \}\);$/m
    );
  });

  it('gives its hooks the same', () => {
    const worker = (globalThis as { __vitest_worker__?: { config: { hookTimeout: number } } }).__vitest_worker__;
    expect(worker?.config.hookTimeout).toBe(REPO_READ_TEST_TIMEOUT_MS);
  });
});

// ---------------------------------------------------------------------------
// Controls: a tree of its own under the OS temp directory
// ---------------------------------------------------------------------------

/** Spelled in two halves: the whole word would put this file in the real-shell family. */
const RUN = `execFile${'Sync'}`;

const WALKS: ReadonlyArray<readonly [name: string, source: string, roots: string]> = [
  ['a recursive listing', `readdirSync('src', { recursive: true });`, 'src'],
  ['a function that calls itself', `const down = (dir) => readdirSync(dir).flatMap((n) => down(join(dir, n)));\ndown(join(process.cwd(), 'scripts'));`, 'scripts'],
  ['a worklist', `const todo = ['src/lib'];\nwhile (todo.length) { const d = todo.shift(); for (const n of readdirSync(d)) todo.push(join(d, n)); }`, 'src/lib'],
  ['a glob', `globSync('src/**/*.ts');`, 'src'],
  ['a glob over both trees', `globSync('{src,scripts}/**/*.ts');`, '.'],
  ['import.meta.glob', `import.meta.glob('../../../src/**/*.ts');`, 'src'],
  ['import.meta.glob from the root', `import.meta.glob('/scripts/**/*.mjs');`, 'scripts'],
  ['git with a pathspec', `${RUN}('git', ['ls-files', '-z', '--', ':(glob)src/**/*.ts', ':!src/x.ts']);`, 'src'],
  ['git grep over two trees', `${RUN}('git', ['grep', '-l', 'needle', '--', 'src', 'scripts']);`, 'scripts, src'],
  ['a root that is not decided', `readdirSync(process.env.WHERE, { recursive: true });`, UNDECIDED],
];

const NOT_WALKS: ReadonlyArray<readonly [name: string, source: string]> = [
  ['one level', `readdirSync('src/lib');`],
  ['one-level glob', `globSync('src/lib/*.ts');`],
  ['another tree', `readdirSync('tests', { recursive: true });`],
  ['a temp directory', `const box = mkdtempSync(join(tmpdir(), 'x-'));\nreaddirSync(box, { recursive: true });`],
  ['git over tests/', `${RUN}('git', ['ls-files', '--', ':(glob)tests/**/*.ts']);`],
  ['git asked about one file', `${RUN}('git', ['ls-files', '--', 'scripts/a.sh']);`],
  ['the shared walk', `import { walkTree } from '@tests/helpers/tolerant-walk';\nwalkTree('src', () => undefined);`],
];

describe('controls in a temp tree (#4874)', () => {
  let root: string | undefined;
  afterEach(() => {
    if (root) removeTempDir(root);
    root = undefined;
  });

  /** A tree with one test file, scanned by the guard. */
  function scan(source: string, allowed: ReadonlyMap<string, readonly string[]> = new Map()): string[] {
    root = mkdtempSync(path.join(tmpdir(), 'cm-repo-walk-4874-'));
    const dir = path.join(root, 'tests/unit/sample');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'own-walk.test.ts'), `${source}\n`);
    return problems(ownWalksUnder({ root, read: THIS_REPO.read }), allowed);
  }
  const FILE = 'tests/unit/sample/own-walk.test.ts';

  it.each(WALKS)('red, naming the file: %s', (_name, source, roots) => {
    expect(scan(source)).toEqual([`${FILE}: walks ${roots} by hand; use walkTree (tests/helpers/tolerant-walk.ts)`]);
  });

  it.each(NOT_WALKS)('not red: %s', (_name, source) => {
    expect(scan(source)).toEqual([]);
  });

  it('a row lifts the red, and only for the roots it names', () => {
    const row = new Map([[FILE, ['src/lib']]]);
    expect(scan(`readdirSync('src/lib', { recursive: true });`, row)).toEqual([]);
    removeTempDir(root!);
    expect(scan(`readdirSync('src', { recursive: true });`, row)).toEqual([`${FILE}: walks src, its row says src/lib`]);
    removeTempDir(root!);
    expect(scan(`readdirSync('src/lib');`, row)).toEqual([`${FILE}: no walk left; remove its row`]);
  });
});
