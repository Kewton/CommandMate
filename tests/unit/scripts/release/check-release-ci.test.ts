/**
 * `scripts/check-release-ci.mjs` (Issue #3111): the publish workflow's gate in
 * place of re-running `npm run test:unit`. It may only let `npm publish` run
 * when CI's required checks passed on the tag commit.
 *
 * `gh` is injected, so every branch runs without the network. The four outcomes
 * that must NOT publish are asserted on the verdict AND on how many times `gh`
 * was asked, so a version that gives up early (or never gives up) is caught.
 * The CLI is also spawned once to pin the exit code the runner reads.
 *
 * @vitest-environment node
 */

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import { resolve } from 'path';

// tsc reads the JSDoc types off the .mjs directly (allowJs).
import {
  checkReleaseCi,
  classifyCheckRuns,
  DEFAULT_REQUIRED_CHECKS,
  GITHUB_ACTIONS_APP_ID,
  main,
} from '../../../../scripts/check-release-ci.mjs';

const SCRIPT = resolve(__dirname, '../../../../scripts/check-release-ci.mjs');
const REPO = 'Kewton/CommandMate';
const SHA = '496c67cc9f6404b9dda97322ad171d52ddcc7bae';

type Run = { id: number; name: string; status: string; conclusion: string | null };

/** Build a fake `gh` that answers per check name; `answer` may change per call. */
function fakeGh(answer: (name: string, call: number) => Run[] | Error) {
  const calls: string[][] = [];
  const runGh = (args: string[]): string => {
    calls.push(args);
    const url = new URL(`https://x/${args[1]}`);
    const name = url.searchParams.get('check_name') ?? '';
    const result = answer(name, calls.length);
    if (result instanceof Error) throw result;
    return JSON.stringify({ total_count: result.length, check_runs: result });
  };
  return { runGh, calls };
}

/** A clock that advances by the slept amount, so deadlines are deterministic. */
function fakeClock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
}

const ok = (name: string, id = 1): Run => ({ id, name, status: 'completed', conclusion: 'success' });

describe('check-release-ci (Issue #3111)', () => {
  it('requires the checks main\'s branch protection requires, from github-actions', () => {
    expect(DEFAULT_REQUIRED_CHECKS).toEqual(['Unit Tests', 'Build']);
    expect(GITHUB_ACTIONS_APP_ID).toBe(15368);
  });

  it('publishes when every required check completed with success', async () => {
    const { runGh, calls } = fakeGh((name) => [ok(name)]);
    const verdict = await checkReleaseCi({ repo: REPO, sha: SHA, runGh, ...fakeClock() });
    expect(verdict.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0][1]).toContain(`repos/${REPO}/commits/${SHA}/check-runs?`);
    expect(calls[0][1]).toContain('check_name=Unit+Tests');
    expect(calls[0][1]).toContain(`app_id=${GITHUB_ACTIONS_APP_ID}`);
  });

  it('waits while a check is still running, then publishes once it passes', async () => {
    const { runGh, calls } = fakeGh((name, call) =>
      name === 'Unit Tests' && call < 5
        ? [{ id: 1, name, status: 'in_progress', conclusion: null }]
        : [ok(name)]
    );
    const verdict = await checkReleaseCi({ repo: REPO, sha: SHA, runGh, intervalMs: 1000, ...fakeClock() });
    expect(verdict.ok).toBe(true);
    expect(calls.length).toBeGreaterThan(2);
  });

  it('does not publish when a required check failed, and stops at once', async () => {
    const { runGh, calls } = fakeGh((name) =>
      name === 'Unit Tests' ? [{ id: 1, name, status: 'completed', conclusion: 'failure' }] : [ok(name)]
    );
    const verdict = await checkReleaseCi({ repo: REPO, sha: SHA, runGh, ...fakeClock() });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('Unit Tests conclusion=failure');
    expect(calls).toHaveLength(2);
  });

  it('does not publish when a required check run never appears before the deadline', async () => {
    const { runGh, calls } = fakeGh((name) => (name === 'Build' ? [] : [ok(name)]));
    const verdict = await checkReleaseCi({
      repo: REPO, sha: SHA, runGh, timeoutMs: 60_000, intervalMs: 30_000, ...fakeClock(),
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('Build no check run found');
    // t=0, 30s, 60s → three polls, then gives up instead of looping forever.
    expect(calls).toHaveLength(6);
  });

  it('does not publish when gh itself fails', async () => {
    const { runGh, calls } = fakeGh(() => new Error('HTTP 502'));
    const verdict = await checkReleaseCi({ repo: REPO, sha: SHA, runGh, ...fakeClock() });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('HTTP 502');
    expect(calls).toHaveLength(1);
  });

  it('does not publish when gh answers something that is not a check-runs payload', async () => {
    const verdict = await checkReleaseCi({
      repo: REPO, sha: SHA, runGh: () => '{"message":"Not Found"}', ...fakeClock(),
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('no check_runs array');
  });

  it('judges a re-run by its latest run, not the first one', () => {
    expect(
      classifyCheckRuns([
        { id: 1, name: 'Unit Tests', status: 'completed', conclusion: 'failure' },
        { id: 2, name: 'Unit Tests', status: 'completed', conclusion: 'success' },
      ]).state
    ).toBe('success');
    expect(classifyCheckRuns([{ id: 3, name: 'Build', status: 'completed', conclusion: 'cancelled' }]).state).toBe(
      'failure'
    );
  });

  it('exits non-zero from the CLI when arguments are missing', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--repo', REPO], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain('::error::');
  });
});

/**
 * [Issue #4926] A green aggregate does not say that every shard ran: one cancelled before it got a
 * runner can leave it green. The names and the answers are written by hand from that rule, not read
 * from the script or from merge-pr's list.
 */
describe('every shard must have passed, not only the aggregate (Issue #4926)', () => {
  const SHARDS = [
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => `Unit Tests (shard ${n}/12)`),
    ...[1, 2, 3].map((n) => `E2E Tests (shard ${n}/3)`),
  ];
  const done = (name: string, conclusion: string, id = 1): Run => ({ id, name, status: 'completed', conclusion });
  // The arguments publish.yml passes: its `--checks` names the aggregates only.
  const ARGS = ['--repo', REPO, '--sha', SHA, '--checks', 'Unit Tests,Build', '--timeout-minutes', '1', '--interval-seconds', '30'];

  /** The CLI's `main` over a green CI in which `odd` says what the named check's runs are. */
  async function release(odd: Record<string, Run[]>, args = ARGS) {
    const { runGh, calls } = fakeGh((name) => odd[name] ?? [ok(name)]);
    const out: string[] = [];
    const code = await main(args, { runGh, ...fakeClock(), log: (line) => out.push(line) });
    const asked = calls.map((call) => new URL(`https://x/${call[1]}`).searchParams.get('check_name'));
    return { code, out: out.join('\n'), asked };
  }

  it('publishes when the aggregates and all fifteen shards passed, having asked for each', async () => {
    const { code, asked } = await release({});
    expect(code).toBe(0);
    expect(asked).toEqual(['Unit Tests', 'Build', ...SHARDS]);
  });

  it('reads the shards when --checks is not given too', async () => {
    const { code, asked } = await release({ 'Unit Tests (shard 5/12)': [done('Unit Tests (shard 5/12)', 'cancelled')] }, ARGS.slice(0, 4));
    expect(code).toBe(1);
    expect(asked).toEqual(['Unit Tests', 'Build', ...SHARDS]);
  });

  it.each(SHARDS)('does not publish when %s was cancelled under a green aggregate', async (shard) => {
    const { code, out } = await release({ [shard]: [done(shard, 'cancelled')] });
    expect(code).toBe(1);
    expect(out).toContain(`${shard} conclusion=cancelled`);
  });

  const SHARD = 'Unit Tests (shard 7/12)';
  it.each([
    { what: 'skipped', runs: [done(SHARD, 'skipped')], code: 1, says: 'conclusion=skipped' },
    { what: 'neutral', runs: [done(SHARD, 'neutral')], code: 1, says: 'conclusion=neutral' },
    { what: 'failed', runs: [done(SHARD, 'failure')], code: 1, says: 'conclusion=failure' },
    { what: 'timed out', runs: [done(SHARD, 'timed_out')], code: 1, says: 'conclusion=timed_out' },
    { what: 'not there', runs: [], code: 1, says: 'no check run found' },
    { what: 'still running at the deadline', runs: [{ id: 1, name: SHARD, status: 'in_progress', conclusion: null }], code: 1, says: 'status=in_progress' },
    { what: 'cancelled, then re-run to success', runs: [done(SHARD, 'cancelled', 1), done(SHARD, 'success', 2)], code: 0, says: 'CI passed' },
    { what: 'passed, then re-run and cancelled', runs: [done(SHARD, 'success', 1), done(SHARD, 'cancelled', 2)], code: 1, says: 'conclusion=cancelled' },
    { what: 're-run to success, the latest listed first', runs: [done(SHARD, 'success', 2), done(SHARD, 'cancelled', 1)], code: 0, says: 'CI passed' },
  ])('a shard that is $what: exit $code', async ({ runs, code, says }) => {
    const verdict = await release({ [SHARD]: runs });
    expect(verdict.code).toBe(code);
    expect(verdict.out).toContain(says);
  });

  it('waits for a shard still running, and publishes once it passed', async () => {
    let looks = 0;
    const { runGh } = fakeGh((name) =>
      name === SHARD && ++looks === 1 ? [{ id: 1, name, status: 'in_progress', conclusion: null }] : [ok(name)]
    );
    expect(await main(ARGS, { runGh, ...fakeClock(), log: () => {} })).toBe(0);
    expect(looks).toBe(2);
  });

  it('does not ask for the shards while an aggregate is undecided', async () => {
    const { code, asked } = await release({ 'Unit Tests': [{ id: 1, name: 'Unit Tests', status: 'in_progress', conclusion: null }] });
    expect(code).toBe(1);
    expect(new Set(asked)).toEqual(new Set(['Unit Tests', 'Build']));
  });
});
