/**
 * scripts/orchestrate/precheck.mjs — the fast check before a PR (Issue #3477).
 *
 * `git`, `npx` and `node` are replaced by a fake; the run record and the test
 * tree for findTestsNaming are under os.tmpdir().
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultRun as mergeToolsRun } from '../../../../scripts/orchestrate/pr-common.mjs';
import { appendRecord, readRecords } from '../../../../scripts/orchestrate/run-log.mjs';
import {
  ALWAYS_TESTS,
  STEPS,
  countRemovedTests,
  findTestsNaming,
  main,
  optionsFromNote,
  parseNote,
  passedGates,
  planSteps,
} from '../../../../scripts/orchestrate/precheck.mjs';

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

let tmp: string;
let runDir: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-orchestrate-precheck-'));
  runDir = path.join(tmp, 'runs', '2026-10-09');
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Call = { command: string; args: string[] };

/** A fake for git and the checks. `fail` names the checks (by the command's first args) that exit 1. */
function harness({
  head = HEAD_A,
  changed = ['scripts/orchestrate/precheck.mjs', 'tests/unit/scripts/orchestrate/precheck.test.ts'],
  deleted = [] as string[],
  status = '',
  testsDiff = '',
  fail = [] as string[],
  naming = [] as string[],
} = {}) {
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const deps = {
    run: (command: string, args: string[]) => {
      calls.push({ command, args });
      if (command === 'git') {
        const sub = args.slice(2);
        if (sub[0] === 'rev-parse') return { status: 0, stdout: `${head}\n`, stderr: '' };
        // dirty-tree reads `status --porcelain -z` (#4406): the fixture is written line by line and sent NUL-terminated.
        if (sub[0] === 'status') return { status: 0, stdout: sub.includes('-z') ? status.replace(/\n/g, '\0') : status, stderr: '' };
        if (sub.includes('--diff-filter=ACMR')) return { status: 0, stdout: changed.join('\n'), stderr: '' };
        if (sub.includes('--diff-filter=D')) return { status: 0, stdout: deleted.join('\n'), stderr: '' };
        if (sub.includes('--unified=0')) return { status: 0, stdout: testsDiff, stderr: '' };
        // workHeadOf (pr-common.mjs): HEAD is the worker's own commit.
        if (sub[0] === 'log' && sub.includes('--first-parent')) return { status: 0, stdout: `${head} ${'f'.repeat(40)}\n`, stderr: '' };
        if (sub[0] === 'diff-tree') return { status: 0, stdout: `${changed[0] ?? 'src/a.ts'}\n`, stderr: '' };
        // The table's read layer (#4664 PR-2b α): no marker in HEAD, the changes as NUL pairs, no history.
        if (sub[0] === 'ls-tree') return { status: 0, stdout: '', stderr: '' };
        if (sub.includes('-z') && sub.includes('--name-status')) return { status: 0, stdout: [...changed.map((file) => `M\0${file}\0`), ...deleted.map((file) => `D\0${file}\0`)].join(''), stderr: '' };
        if (sub[0] === 'rev-list' && sub.includes('--parents')) return { status: 0, stdout: '', stderr: '' };
        throw new Error(`unexpected git ${sub.join(' ')}`);
      }
      const name = `${command} ${args.slice(0, 2).join(' ')}`;
      const failed = fail.some((f) => name.includes(f));
      return { status: failed ? 1 : 0, stdout: `${name} output\n`, stderr: '' };
    },
    findTestsNaming: () => naming,
    now: () => new Date(Date.UTC(2026, 9, 9, 2, 0)),
    log: (line: string) => out.push(line),
    error: (line: string) => err.push(line),
  };
  const checks = () => calls.filter((c) => c.command !== 'git');
  return { deps, calls, checks, out, err };
}

const argv = (...extra: string[]) => ['--run-dir', runDir, '--issues', '3477', '--issue', '3477', '--worktree', '/wt', ...extra];

describe('planSteps', () => {
  const base = 'origin/develop';

  it('lints only the changed code, and tests the changed tests, the tests naming a changed path, the guards and docs', () => {
    const plan = planSteps(
      { changed: ['src/lib/a.ts', 'docs/x.md', 'tests/unit/a.test.ts', 'tests/integration/b.test.ts'], deleted: [] },
      { base, namingTests: ['tests/unit/docs-x.test.ts', 'tests/unit/a.test.ts'] }
    );
    expect(plan.eslint.command).toEqual(['npx', ['eslint', 'src/lib/a.ts', 'tests/unit/a.test.ts', 'tests/integration/b.test.ts']]);
    // --dir tests/unit: related picks unit tests only, like the unit gates (#3477 review 5).
    expect(plan.related.command).toEqual(['npx', ['vitest', 'related', '--run', '--dir', 'tests/unit', '--passWithNoTests', 'src/lib/a.ts']]);
    expect(plan.tests.command).toEqual([
      'npx',
      ['vitest', 'run', 'tests/unit/a.test.ts', 'tests/unit/docs-x.test.ts', ...ALWAYS_TESTS],
    ]);
    expect(ALWAYS_TESTS).toContain('tests/unit/guards');
    expect(plan.tsc.command).toEqual(['npx', ['tsc', '--noEmit']]);
    expect(plan.changelog.command).toEqual(['node', ['scripts/changelog-fragments.mjs', 'check']]);
  });

  it('skips ESLint and related when no code changed', () => {
    const plan = planSteps({ changed: ['.claude/commands/orchestrate.md'], deleted: [] }, { base });
    expect(plan.eslint.command).toBeNull();
    expect(plan.related.command).toBeNull();
    expect(plan.tests.command).not.toBeNull();
  });

  it('runs lint-sh only when a .sh changed — deleted ones count (#3478)', () => {
    expect(planSteps({ changed: ['src/a.ts'], deleted: [] }, { base })['lint-sh'].command).toBeNull();
    for (const changes of [
      { changed: ['scripts/x.sh'], deleted: [] },
      { changed: [], deleted: ['scripts/x.sh'] },
    ]) {
      expect(planSteps(changes, { base })['lint-sh'].command).toEqual([
        'node',
        ['scripts/run-lint-sh-if-changed.mjs', '--base', base],
      ]);
    }
  });

  it('counts suppressions for refactor and metrics Issues only (#3483)', () => {
    const changes = { changed: ['src/a.ts'], deleted: [] };
    const command = ['node', ['scripts/count-suppressions.mjs', '--base', base]];
    expect(planSteps(changes, { base, kind: 'refactor' }).suppressions.command).toEqual(command);
    expect(planSteps(changes, { base, kind: 'feature', metrics: true }).suppressions.command).toEqual(command);
    expect(planSteps(changes, { base, kind: 'feature' }).suppressions.command).toBeNull();
    expect(planSteps(changes, { base }).suppressions.command).toBeNull();
  });

  it('plans every step in STEPS', () => {
    expect(Object.keys(planSteps({ changed: [], deleted: [] }, { base })).sort()).toEqual([...STEPS].sort());
  });
});

describe('countRemovedTests', () => {
  it('counts removed it / test / describe lines', () => {
    const diff = [
      '--- a/tests/unit/a.test.ts',
      '+++ b/tests/unit/a.test.ts',
      "-  it('keeps the old behaviour', () => {",
      "-describe('group', () => {",
      "-  it.each([1, 2])('case %i', (n) => {",
      '-  const x = 1;',
    ].join('\n');
    expect(countRemovedTests(diff)).toEqual([
      "it('keeps the old behaviour', () => {",
      "describe('group', () => {",
      "it.each([1, 2])('case %i', (n) => {",
    ]);
  });

  it('does not count a test moved verbatim, and counts a renamed one', () => {
    const diff = [
      "-  it('moved', () => {",
      "+    it('moved', () => {",
      "-  it('old name', () => {",
      "+  it('new name', () => {",
    ].join('\n');
    expect(countRemovedTests(diff)).toEqual(["it('old name', () => {"]);
  });

  it('counts nothing for an added test', () => {
    expect(countRemovedTests("+  it('new', () => {")).toEqual([]);
  });
});

describe('findTestsNaming', () => {
  it('finds the unit tests whose text names a changed path', () => {
    const unit = path.join(tmp, 'wt', 'tests', 'unit', 'tasks');
    fs.mkdirSync(unit, { recursive: true });
    fs.writeFileSync(path.join(unit, 'a.test.ts'), "readFileSync('.claude/commands/orchestrate.md')");
    fs.writeFileSync(path.join(unit, 'b.test.ts'), "readFileSync('docs/other.md')");
    fs.writeFileSync(path.join(unit, 'helper.ts'), "'.claude/commands/orchestrate.md'");
    expect(findTestsNaming(path.join(tmp, 'wt'), ['.claude/commands/orchestrate.md'])).toEqual(['tests/unit/tasks/a.test.ts']);
    expect(findTestsNaming(path.join(tmp, 'wt'), [])).toEqual([]);
  });
});

describe('notes', () => {
  it('parses step=status pairs', () => {
    expect(parseNote('changelog=ok removed-tests=fail eslint=skip')).toEqual({ changelog: 'ok', 'removed-tests': 'fail', eslint: 'skip' });
  });

  it('reads the gates a passed verify record lists, and none from a failed one', () => {
    expect(passedGates({ result: 'ok', note: 'exit=0(passed) result=passed basis=hook_stop passed=lint,typecheck failed=-' })).toEqual(['lint', 'typecheck']);
    expect(passedGates({ result: 'fail', note: 'passed=lint failed=scope:FAIL' })).toEqual([]);
    expect(passedGates(null)).toEqual([]);
  });
});

describe('main: run and record', () => {
  it('runs the planned checks in the worktree and records precheck=ok with the HEAD', () => {
    const h = harness();
    expect(main(argv(), h.deps)).toBe(0);
    expect(h.checks().map((c) => `${c.command} ${c.args[0]} ${c.args[1] ?? ''}`.trim())).toEqual([
      'node scripts/changelog-fragments.mjs check',
      'npx eslint scripts/orchestrate/precheck.mjs',
      'npx tsc --noEmit',
      'npx vitest related',
      'npx vitest run',
    ]);
    const { records } = readRecords(runDir, '3477');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ issue: 3477, stage: 'precheck', result: 'ok', head: HEAD_A });
    expect(parseNote(records[0].note)).toEqual({
      changelog: 'ok',
      'removed-tests': 'ok',
      eslint: 'ok',
      'lint-sh': 'skip',
      suppressions: 'skip',
      tsc: 'ok',
      related: 'ok',
      tests: 'ok',
    });
    expect(fs.existsSync(path.join(runDir, 'precheck-3477-aaaaaaa.log'))).toBe(true);
  });

  it('runs every check even after one fails, and records fail', () => {
    const h = harness({ fail: ['tsc'] });
    expect(main(argv(), h.deps)).toBe(1);
    expect(h.checks().map((c) => c.args[0])).toContain('vitest');
    const [record] = readRecords(runDir, '3477').records;
    expect(record.result).toBe('fail');
    expect(parseNote(record.note).tsc).toBe('fail');
  });

  it('fails on a removed test unless --allow-removed-tests', () => {
    const testsDiff = "-  it('was here', () => {\n";
    expect(main(argv(), harness({ testsDiff }).deps)).toBe(1);
    expect(main(argv('--allow-removed-tests', '--force'), harness({ testsDiff }).deps)).toBe(0);
    expect(fs.readFileSync(path.join(runDir, 'precheck-3477-aaaaaaa.log'), 'utf8')).toContain("it('was here', () => {");
  });

  it('refuses a dirty tree (exit 2) but ignores the contract and dev-reports', () => {
    const dirty = harness({ status: ' M src/a.ts\n?? .commandmate/tasks/issue-3477.yaml\n' });
    expect(main(argv(), dirty.deps)).toBe(2);
    expect(dirty.err.join('\n')).toMatch(/uncommitted changes .*\n {2}src\/a\.ts$/);
    expect(dirty.checks()).toEqual([]);
    expect(readRecords(runDir, '3477').records).toEqual([]);

    const clean = harness({ status: '?? .commandmate/tasks/issue-3477.yaml\n?? dev-reports/module-reference/issue-3477.md\n' });
    expect(main(argv(), clean.deps)).toBe(0);
  });

  it('exits 2 on a usage error', () => {
    const h = harness();
    expect(main(['--issues', '3477'], h.deps)).toBe(2);
    expect(h.calls).toEqual([]);
  });
});

describe('main: the same HEAD is not checked twice', () => {
  it('reuses an ok precheck for the same HEAD without running anything', () => {
    expect(main(argv(), harness().deps)).toBe(0);
    const again = harness();
    expect(main(argv(), again.deps)).toBe(0);
    expect(again.checks()).toEqual([]);
    expect(again.out.join('\n')).toMatch(/reused: ok at aaaaaaa/);
    expect(readRecords(runDir, '3477').records).toHaveLength(1);
  });

  it('runs again for a new HEAD', () => {
    main(argv(), harness().deps);
    const moved = harness({ head: HEAD_B });
    main(argv(), moved.deps);
    expect(moved.checks().length).toBeGreaterThan(0);
    expect(readRecords(runDir, '3477').records.map((r: { head: string }) => r.head)).toEqual([HEAD_A, HEAD_B]);
  });

  it('runs again after a fail on the same HEAD', () => {
    main(argv(), harness({ fail: ['eslint'] }).deps);
    const again = harness();
    expect(main(argv(), again.deps)).toBe(0);
    expect(again.checks().length).toBeGreaterThan(0);
  });

  it('runs again when the ok record lacks a step this run needs (refactor adds suppressions)', () => {
    main(argv(), harness().deps);
    const refactor = harness();
    expect(main(argv('--kind', 'refactor'), refactor.deps)).toBe(0);
    expect(refactor.checks().map((c) => c.args[0])).toContain('scripts/count-suppressions.mjs');
  });

  it('runs again with --force', () => {
    main(argv(), harness().deps);
    const forced = harness();
    main(argv('--force'), forced.deps);
    expect(forced.checks().length).toBeGreaterThan(0);
  });

  it('does not repeat what verify already passed on the same HEAD', () => {
    appendRecord(runDir, '3477', {
      issue: 3477,
      stage: 'verify',
      result: 'ok',
      head: HEAD_A,
      note: 'exit=0(passed) result=passed basis=hook_stop passed=work-evidence,scope,lint,typecheck,unit-related failed=-',
    });
    const h = harness();
    expect(main(argv(), h.deps)).toBe(0);
    // lint / typecheck cover eslint / tsc; unit-related covers no test step (#3477 review 5).
    expect(h.checks().map((c) => c.args[0])).toEqual(['scripts/changelog-fragments.mjs', 'vitest', 'vitest']);
    expect(h.out.join('\n')).toMatch(/tsc ok \(verify passed typecheck at aaaaaaa\)/);
  });

  it('repeats them when verify passed on another HEAD', () => {
    appendRecord(runDir, '3477', { issue: 3477, stage: 'verify', result: 'ok', head: HEAD_B, note: 'passed=lint,typecheck,unit' });
    const h = harness();
    main(argv(), h.deps);
    expect(h.checks().map((c) => c.args[0])).toContain('tsc');
  });
});

describe('review fixes (#3477 PR 2)', () => {
  it('a unit / unit-related pass does not stand in for the test steps', () => {
    appendRecord(runDir, '3477', { issue: 3477, stage: 'verify', result: 'ok', head: HEAD_A, note: 'passed=lint,typecheck,unit,unit-related failed=-' });
    const h = harness();
    main(argv(), h.deps);
    expect(h.checks().filter((c) => c.args[0] === 'vitest').map((c) => c.args[1])).toEqual(['related', 'run']);
  });

  it('a gate the contract defined covers nothing', () => {
    appendRecord(runDir, '3477', { issue: 3477, stage: 'verify', result: 'ok', head: HEAD_A, note: 'passed=lint@contract,typecheck@contract failed=-' });
    expect(passedGates(readRecords(runDir, '3477').records[0])).toEqual(['lint@contract', 'typecheck@contract']);
    const h = harness();
    main(argv(), h.deps);
    expect(h.checks().map((c) => c.args[0])).toEqual(expect.arrayContaining(['eslint', 'tsc']));
  });

  it('an ok record taken with other options is not reused', () => {
    main(argv('--allow-removed-tests'), harness().deps);
    const strict = harness();
    main(argv(), strict.deps);
    expect(strict.checks().length).toBeGreaterThan(0);
    expect(strict.out.join('\n')).toMatch(/was taken with other options/);
    // …and the same options reuse it.
    const same = harness();
    main(argv(), same.deps);
    expect(same.checks()).toEqual([]);
  });

  it('--build adds npm run build and records it; without it there is no build step', () => {
    const h = harness();
    expect(main(argv('--build'), h.deps)).toBe(0);
    expect(h.checks().map((c) => `${c.command} ${c.args.join(' ')}`)).toContain('npm run build');
    expect(parseNote(readRecords(runDir, '3477').records[0].note).build).toBe('ok');
    expect(readRecords(runDir, '3477').records[0].note).toContain('build:true');
    expect(planSteps({ changed: [], deleted: [] }, { base: 'origin/develop' }).build).toBeUndefined();
  });

  it('a failed build fails the precheck', () => {
    expect(main(argv('--build'), harness({ fail: ['npm run'] }).deps)).toBe(1);
  });
});

describe('#3477 review of PR 3: precheck of another HEAD', () => {
  it('--build runs the three steps of CI Build (build, build:cli, build:server) and records each (3c-2)', () => {
    const h = harness();
    expect(main(argv('--build'), h.deps)).toBe(0);
    const commands = h.checks().map((c) => `${c.command} ${c.args.join(' ')}`);
    expect(commands).toEqual(expect.arrayContaining(['npm run build', 'npm run build:cli', 'npm run build:server']));
    const steps = parseNote(readRecords(runDir, '3477').records[0].note);
    expect(steps).toMatchObject({ build: 'ok', 'build-cli': 'ok', 'build-server': 'ok' });
  });

  it('a failed server build fails the precheck', () => {
    expect(main(argv('--build'), harness({ fail: ['npm run build:server'] }).deps)).toBe(1);
    expect(parseNote(readRecords(runDir, '3477').records[0].note)['build-server']).toBe('fail');
  });

  it('records the work HEAD under a HEAD that merged develop (3c-5)', () => {
    const h = harness();
    const deps = {
      ...h.deps,
      run: (command: string, args: string[]) => {
        const sub = args.slice(2);
        if (command === 'git' && sub[0] === 'log') return { status: 0, stdout: `${HEAD_A} ${HEAD_B} ${'d'.repeat(40)}\n${HEAD_B} ${'d'.repeat(40)}\n`, stderr: '' };
        // A clean refresh (#4076): the automatic merge of its parents is its own tree, so it changed nothing itself.
        if (command === 'git' && sub[0] === 'merge-tree') return { status: 0, stdout: `${'9'.repeat(40)}\n`, stderr: '' };
        if (command === 'git' && sub[0] === 'diff-tree' && sub.includes('9'.repeat(40))) return { status: 0, stdout: '', stderr: '' };
        return h.deps.run(command, args);
      },
    };
    expect(main(argv(), deps)).toBe(0);
    expect(readRecords(runDir, '3477').records[0]).toMatchObject({ head: HEAD_A, workHead: HEAD_B });
  });

  it('reads the options back from a note for the same precheck on another HEAD', () => {
    expect(optionsFromNote('tsc=ok opts=base:origin/develop,kind:refactor,metrics:true,allow-removed:true,build:true')).toEqual([
      '--base', 'origin/develop', '--kind', 'refactor', '--metrics', '--allow-removed-tests', '--build',
    ]);
    expect(optionsFromNote('opts=base:origin/main,kind:-,metrics:false,allow-removed:false,build:false')).toEqual(['--base', 'origin/main']);
    expect(optionsFromNote(undefined, 'origin/develop')).toEqual(['--base', 'origin/develop']);
  });
});

describe('the heap cap of the tsc step (#4981)', () => {
  // The value itself is held to CI's by tests/unit/guards/ci-steps-local-coverage-3478.test.ts.
  const planned = () => planSteps({ changed: ['src/a.ts', 'scripts/x.sh'], deleted: [] }, { base: 'origin/develop', kind: 'refactor', build: true });

  it('only the tsc step is planned with an env, one NODE_OPTIONS', () => {
    const plan = planned();
    expect(Object.keys(plan).filter((step) => plan[step].env !== undefined)).toEqual(['tsc']);
    expect(plan.tsc.env).toEqual({ NODE_OPTIONS: expect.stringMatching(/^--max-old-space-size=\d+$/) });
  });

  it('main gives that env to the run of tsc, and the options of every other run stay { cwd }', () => {
    const h = harness({ changed: ['src/a.ts', 'scripts/x.sh'] });
    const seen: Array<{ name: string; options: unknown }> = [];
    const deps = {
      ...h.deps,
      run: (command: string, args: string[], options?: unknown) => {
        if (command !== 'git') seen.push({ name: `${command} ${args.slice(0, 2).join(' ')}`, options });
        return h.deps.run(command, args);
      },
      acquireHeavyLock: () => ({ acquired: true, waitedMs: 0, heldBy: null, release: () => {} }),
    };
    expect(main(argv('--build', '--kind', 'refactor'), deps)).toBe(0);
    // toEqual takes a missing env for an undefined one: without this line, no env at all would pass.
    expect(planned().tsc.env).toBeDefined();
    expect(seen.filter(({ name }) => name === 'npx tsc --noEmit').map(({ options }) => options)).toEqual([{ cwd: '/wt', env: planned().tsc.env }]);
    const others = seen.filter(({ name }) => name !== 'npx tsc --noEmit');
    // changelog, eslint, lint-sh, suppressions, the three builds, related, tests
    expect(others).toHaveLength(9);
    for (const { name, options } of others) expect(options, name).toEqual({ cwd: '/wt' });
  });

  describe('what the children see, with real processes', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    /** A repository with one change on `base`, and npx / npm / node replaced on PATH by a script that writes what it was given. */
    function children(run?: typeof mergeToolsRun) {
      const repo = path.join(tmp, 'repo');
      const bin = path.join(tmp, 'bin');
      const seenFile = path.join(tmp, 'seen.txt');
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.mkdirSync(bin);
      const git = (...args: string[]) => {
        const out = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8' });
        expect(out.status, out.stderr).toBe(0);
      };
      git('init', '-q');
      git('commit', '-q', '--allow-empty', '-m', 'base');
      git('branch', 'base');
      fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export {};\n');
      git('add', '.');
      git('commit', '-q', '-m', 'change');
      for (const name of ['npx', 'npm', 'node']) {
        fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $1 $2|$NODE_OPTIONS|$CM_TEST_4981" >> '${seenFile}'\n`, { mode: 0o755 });
      }
      vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
      vi.stubEnv('NODE_OPTIONS', '--max-http-header-size=16384');
      vi.stubEnv('CM_TEST_4981', 'inherited');
      const err: string[] = [];
      const code = main(['--run-dir', runDir, '--issues', '3477', '--issue', '3477', '--worktree', repo, '--base', 'base', '--build'], {
        ...(run ? { run } : {}),
        home: path.join(tmp, 'home'),
        table: false,
        findTestsNaming: () => [],
        estimateRelatedTests: () => 0,
        acquireHeavyLock: () => ({ acquired: true, waitedMs: 0, heldBy: null, release: () => {} }),
        log: () => {},
        error: (line: string) => err.push(line),
      });
      expect(code, err.join('\n')).toBe(0);
      return fs.readFileSync(seenFile, 'utf8').trim().split('\n');
    }

    it.each([
      ["precheck.mjs's own run", undefined],
      ['the run merge-pr and merge-train give', mergeToolsRun],
    ])('%s: tsc gets the cap over the inherited environment, the other steps the inherited one', (_name, run) => {
      const cap = planned().tsc.env?.NODE_OPTIONS;
      expect(cap).toBeTruthy();
      const inherited = '--max-http-header-size=16384|inherited';
      expect(children(run)).toEqual([
        `node scripts/changelog-fragments.mjs check|${inherited}`,
        `npx eslint src/a.ts|${inherited}`,
        `npx tsc --noEmit|${cap}|inherited`,
        `npx vitest related|${inherited}`,
        `npx vitest run|${inherited}`,
        `npm run build|${inherited}`,
        `npm run build:cli|${inherited}`,
        `npm run build:server|${inherited}`,
      ]);
    });
  });
});
