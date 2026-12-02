/**
 * `ask --headless` after the three reviews (Issue #4698 t4, brief-4698-s15-t4 / rca-4698-ab /
 * review-rca-4698-ab-c12 / disposition 採用): in this process against the fake server and the
 * fake agy of the harness.
 *
 *  - the target (rca §2 #8): an id not on the roster is exit 2 and agy runs 0 times; a roster
 *    antigravity instance, its alias and the primary `antigravity` run (the negative controls);
 *    every read is one that observes no session (rca §2 #3, the allow-list);
 *  - the notice: a refusal (2・33・35) does not record it, first time or already shown;
 *  - the policy refuses before the seat: no lock directory, ticket or owner after 33;
 *  - the state file (c12 P2-4): `{}`, a record without `startedAt`, an earlier version's
 *    record (`childPid`) and a time over 60 s in the future are a person's to clear (35, the
 *    file named with `rm`, no "wait"); a start without an end counts as running;
 *  - the arguments under --headless are exit 2 (a known flag in the message's place, an
 *    unknown flag's name kept, no message and an unknown flag not taken for a message);
 *  - once agy runs, stderr line 1 names its process group; --timeout is its own exit (124)
 *    even when agy exits 0 on the stop; --json's shapes.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AGY_HEADLESS_SESSION_IDENTITY_ENV } from '@/lib/antigravity/headless-run';
import { AGENT_CORRELATION_ENV_KEYS } from '@/lib/security/env-sanitizer';
import { agyHeadlessSeams } from '@/lib/antigravity/headless-lock';
import {
  launchesOf,
  lockTracesOf,
  setFakeMode,
  statePathOf,
  writeState,
} from '../../../helpers/agy-headless-fake';
import { isAllowedHeadlessRead } from '../../../helpers/agy-headless-fake-server';
import {
  env,
  headCode,
  headlessArgs,
  installHeadlessHarness,
  runAsk,
  server,
  setOrigin,
  WT,
} from './ask-headless-harness-4698';

installHeadlessHarness();

const MESSAGE = 'summarize README.md';
const argsFor = (instance: string, extra: string[] = []): string[] => [WT, MESSAGE, '--instance', instance, '--headless', ...extra];

/** Every file under the notice's directory with its text. */
function noticeSnapshot(): Record<string, string> {
  const dir = process.env.CM_ANTIGRAVITY_NOTICE_DIR as string;
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(dir)) out[name] = fs.readFileSync(path.join(dir, name), 'utf8');
  return out;
}

describe('the target is read without observing a session (rca §2 #3・#8)', () => {
  it('#8: an instance id not on the roster (resolved by the worktree default) is exit 2; agy 0 times', async () => {
    const result = await runAsk(argsFor('no-such-instance-xyz'));
    expect(result.exit).toBe(2);
    expect(result.head).toBe(
      "Error: --headless: instance 'no-such-instance-xyz' is not on the roster of worktree 'wt1' (the server resolved it by worktree-default). "
        + "Name an antigravity instance from `commandmate instances wt1`, or 'antigravity'. Nothing was started.",
    );
    expect(launchesOf(env.ctrl)).toHaveLength(0);
  });

  it.each([
    ['a roster antigravity instance', 'agy'],
    ['its alias', 'agy-main'],
    ['the primary antigravity', 'antigravity'],
  ])('#8 negative control: %s runs', async (_name, instance) => {
    server.aliases = { 'agy-main': 'agy' };
    const result = await runAsk(argsFor(instance));
    expect(result.exit).toBe(0);
    expect(launchesOf(env.ctrl)).toHaveLength(1);
  });

  it('an instance of another tool is exit 2 naming the tool', async () => {
    server.roster = { cl: 'claude' };
    const result = await runAsk(argsFor('cl'));
    expect({ exit: result.exit, head: result.head }).toEqual({
      exit: 2,
      head: "Error: --headless drives antigravity only; instance 'cl' is claude. Nothing was started.",
    });
  });

  it('#3: every request is an allowed read; GET /api/worktrees/wt1 is never made (a run, a refusal)', async () => {
    await runAsk(argsFor('agy'));
    setOrigin('schedule');
    await runAsk(argsFor('agy'));
    expect(server.requests.length).toBeGreaterThan(0);
    expect(server.requests.filter((request) => !isAllowedHeadlessRead(request, WT))).toEqual([]);
    expect(server.requests.some((request) => request.path === `/api/worktrees/${WT}`)).toBe(false);
  });

  it('#3 negative control: the allow-list refuses the status read and the list with status', () => {
    expect(isAllowedHeadlessRead({ method: 'GET', path: `/api/worktrees/${WT}`, search: '' }, WT)).toBe(false);
    expect(isAllowedHeadlessRead({ method: 'GET', path: '/api/worktrees', search: '' }, WT)).toBe(false);
    // #4698 t5 (I11-b, rca-4698-r2 §1-4): the list without status rewrites expired Auto-Yes; only resolve-target with=path is allowed.
    expect(isAllowedHeadlessRead({ method: 'GET', path: '/api/worktrees', search: '?includeStatus=0' }, WT)).toBe(false);
    expect(isAllowedHeadlessRead({ method: 'GET', path: `/api/worktrees/${WT}/resolve-target`, search: '?instance=agy' }, WT)).toBe(false);
    expect(isAllowedHeadlessRead({ method: 'GET', path: `/api/worktrees/${WT}/resolve-target`, search: '?instance=agy&with=path' }, WT)).toBe(true);
  });
});

describe('a refusal does not record the notice (disposition 採用)', () => {
  const refusals: Array<[string, () => Promise<string[]>]> = [
    ['exit 2 (message starting with -)', async () => headlessArgs('-v')],
    ['exit 2 (not on the roster)', async () => argsFor('nope')],
    [
      'exit 33',
      async () => {
        setOrigin('schedule');
        return headlessArgs(MESSAGE);
      },
    ],
    [
      'exit 35',
      async () => {
        writeState(env.lockRoot, { startedAt: Date.now() - 10_000, endedAt: Date.now() - 10_000 });
        return headlessArgs(MESSAGE);
      },
    ],
  ];

  it.each(refusals)('first time: %s leaves the record as it was (none)', async (_name, prepare) => {
    const args = await prepare();
    expect(noticeSnapshot()).toEqual({});
    const result = await runAsk(args);
    expect([2, 33, 35]).toContain(result.exit);
    expect(noticeSnapshot()).toEqual({});
  });

  it.each(refusals)('already shown: %s leaves the record as it was', async (_name, prepare) => {
    const first = await runAsk(headlessArgs(MESSAGE));
    expect(first.exit).toBe(0);
    const shown = noticeSnapshot();
    expect(Object.keys(shown)).toHaveLength(1);
    fs.rmSync(statePathOf(env.lockRoot), { force: true });
    const args = await prepare();
    await runAsk(args);
    expect(noticeSnapshot()).toEqual(shown);
  });

  it('positive control: a run records it', async () => {
    expect(noticeSnapshot()).toEqual({});
    expect((await runAsk(headlessArgs(MESSAGE))).exit).toBe(0);
    expect(Object.keys(noticeSnapshot())).toHaveLength(1);
  });
});

describe('33 comes before the seat (disposition 採用: seat 表の deny 行)', () => {
  it('a refusal by the policy leaves no lock directory, ticket or owner', async () => {
    setOrigin('schedule');
    const result = await runAsk(headlessArgs(MESSAGE));
    expect(result.exit).toBe(33);
    expect(lockTracesOf(env.lockRoot)).toEqual({ lockDir: false, tickets: 0, owner: false });
  });
});

describe('the state file (c12 P2-4, S6)', () => {
  const human = (lines: string[]): boolean => lines.some((line) => line.includes('Waiting does not clear this: do not retry; tell a person.'));
  const raw = (text: string): void => {
    fs.mkdirSync(path.dirname(statePathOf(env.lockRoot)), { recursive: true });
    fs.writeFileSync(statePathOf(env.lockRoot), text);
  };

  it.each([
    ['{}', '{}'],
    ['a record without startedAt', JSON.stringify({ endedAt: Date.now() - 600_000 })],
    ['an earlier version\'s record (childPid)', JSON.stringify({ childPid: 12345, childStartedAt: Date.now() - 600_000, startedAt: Date.now() - 600_000 })],
    ['not JSON', 'not json'],
  ])('%s: 35 HEADLESS_BUSY, a person removes the file (rm <path>); agy 0 times', async (_name, text) => {
    raw(text);
    const result = await runAsk(headlessArgs(MESSAGE));
    expect({ exit: result.exit, head: headCode(result.head) }).toEqual({ exit: 35, head: 'HEADLESS_BUSY' });
    expect(result.head).toContain(`rm ${statePathOf(env.lockRoot)}`);
    expect(human(result.stderrLines)).toBe(true);
    expect(launchesOf(env.ctrl)).toHaveLength(0);
  });

  it('a time over 60 s in the future: 35 HEADLESS_COOLDOWN, a person\'s to clear', async () => {
    writeState(env.lockRoot, { startedAt: Date.now() + 120_000, endedAt: Date.now() + 120_000 });
    const result = await runAsk(headlessArgs(MESSAGE));
    expect({ exit: result.exit, head: headCode(result.head) }).toEqual({ exit: 35, head: 'HEADLESS_COOLDOWN' });
    expect(result.head).toContain('in the future');
    expect(human(result.stderrLines)).toBe(true);
  });

  it('a start without an end, before its limit: 35 HEADLESS_COOLDOWN "no recorded end"; not a person\'s (it clears)', async () => {
    writeState(env.lockRoot, { startedAt: Date.now() - 600_000, limitAt: Date.now() + 600_000 });
    const result = await runAsk(headlessArgs(MESSAGE));
    expect({ exit: result.exit, head: headCode(result.head) }).toEqual({ exit: 35, head: 'HEADLESS_COOLDOWN' });
    expect(result.head).toContain('has no recorded end');
    expect(human(result.stderrLines)).toBe(false);
  });

  it('positive control: start and end 10 minutes back runs, and the record is start, limit and end only', async () => {
    writeState(env.lockRoot, { startedAt: Date.now() - 600_000, endedAt: Date.now() - 600_000 });
    expect((await runAsk(headlessArgs(MESSAGE))).exit).toBe(0);
    const state = JSON.parse(fs.readFileSync(statePathOf(env.lockRoot), 'utf8')) as Record<string, number>;
    expect(Object.keys(state).sort()).toEqual(['endedAt', 'limitAt', 'startedAt']);
    expect(state.limitAt - state.startedAt).toBe((3600 + 3 + 5) * 1000);
  });
});

describe('arguments under --headless are exit 2 (disposition 採用)', () => {
  it('a known flag in the message\'s place (`--json`): exit 2, not 1; agy 0 times; the line says to use --', async () => {
    const result = await runAsk([WT, '--json', '--instance', 'agy', '--headless']);
    expect(result.exit).toBe(2);
    expect(result.head).toMatch(/^Error: --headless: .*`--`.*Nothing was started\.$/);
    expect(launchesOf(env.ctrl)).toHaveLength(0);
  });

  it('an unknown flag keeps its name', async () => {
    const result = await runAsk([WT, MESSAGE, '--bogus', '--instance', 'agy', '--headless']);
    expect(result.exit).toBe(2);
    expect(result.head).toContain("unknown option '--bogus'");
    expect(launchesOf(env.ctrl)).toHaveLength(0);
  });

  it('no message and an unknown flag: the flag is named, the line does not say the message starts with "-"', async () => {
    const result = await runAsk([WT, '--instance', 'agy', '--headless', '--bogus']);
    expect(result.exit).toBe(2);
    expect(result.head).toContain("'--bogus'");
    expect(result.head).not.toContain('must not start with');
  });

  it('an unknown flag in the message\'s place (right after the worktree id): named, and the "-" rule said', async () => {
    const result = await runAsk([WT, '-v', '--instance', 'agy', '--headless']);
    expect(result.exit).toBe(2);
    expect(result.head).toBe(
      'Error: --headless: unknown option \'-v\'. If it was meant as the message: a message must not start with "-" (agy would read it as an option). Nothing was started.',
    );
  });

  it('`--` before a message that starts with -: still refused as a message starting with - (exit 2)', async () => {
    const result = await runAsk([WT, '--instance', 'agy', '--headless', '--', '-v']);
    expect(result.exit).toBe(2);
    expect(result.head).toBe('Error: --headless: the message must not start with "-" (agy would read it as an option). Nothing was started.');
  });

  it('`--timeout` over 3600: exit 2', async () => {
    const result = await runAsk(argsFor('agy', ['--timeout', '3601']));
    expect(result.exit).toBe(2);
    expect(result.head).toBe('Error: --headless: --timeout is at most 3600 seconds. Nothing was started.');
  });
});

describe('a run (rca §1-2, c12 P2-5)', () => {
  it('stderr line 1 names agy\'s process group and how to stop it', async () => {
    const result = await runAsk(headlessArgs(MESSAGE));
    const pgid = launchesOf(env.ctrl)[0]?.pgid;
    expect(result.exit).toBe(0);
    expect(result.head).toBe(`agy started: process group ${pgid} (its sentry, pid ${pgid}, holds the seat). To stop it and everything it started: kill -TERM -${pgid}; if anything is left: kill -KILL -${pgid}`);
  });

  it('--timeout is its own exit: agy exiting 0 on the stop\'s SIGTERM is still 124 (JSON code TIMEOUT)', async () => {
    const saved = { ...agyHeadlessSeams.timing };
    agyHeadlessSeams.timing.graceMs = 300;
    try {
      setFakeMode(env.ctrl, { end: 'exit-0-on-TERM', stdout: 'partial\n' });
      const result = await runAsk(argsFor('agy', ['--timeout', '1', '--json']));
      expect(result.exit).toBe(124);
      expect(JSON.parse(result.stdout)).toEqual({
        worktreeId: WT,
        instanceId: 'agy',
        cliToolId: 'antigravity',
        headless: true,
        output: 'partial\n',
        exitCode: 0,
        code: 'TIMEOUT',
      });
    } finally {
      Object.assign(agyHeadlessSeams.timing, saved);
    }
  });

  it('--json: success, 36, 35 and 33 shapes', async () => {
    setFakeMode(env.ctrl, { stdout: 'answer\n' });
    const ok = await runAsk(argsFor('agy', ['--json']));
    expect(JSON.parse(ok.stdout)).toEqual({ worktreeId: WT, instanceId: 'agy', cliToolId: 'antigravity', headless: true, output: 'answer\n', exitCode: 0 });

    fs.rmSync(statePathOf(env.lockRoot), { force: true });
    setFakeMode(env.ctrl, { exit: 3, stdout: 'half\n' });
    const failed = await runAsk(argsFor('agy', ['--json']));
    expect(failed.exit).toBe(36);
    expect(JSON.parse(failed.stdout)).toEqual({
      worktreeId: WT,
      instanceId: 'agy',
      cliToolId: 'antigravity',
      headless: true,
      output: 'half\n',
      exitCode: 3,
      code: 'HEADLESS_FAILED',
    });

    const cooled = await runAsk(argsFor('agy', ['--json']));
    expect(cooled.exit).toBe(35);
    expect(JSON.parse(cooled.stdout)).toEqual({ worktreeId: WT, instanceId: 'agy', cliToolId: 'antigravity', headless: true, started: false, code: 'HEADLESS_COOLDOWN' });

    setOrigin('schedule');
    const denied = await runAsk(argsFor('agy', ['--json']));
    expect(denied.exit).toBe(33);
    const body = JSON.parse(denied.stdout) as Record<string, unknown>;
    expect({ started: body.started, headless: body.headless, code: (body.refusal as { code?: string }).code }).toEqual({
      started: false,
      headless: true,
      code: 'TOOL_POLICY_DENIED',
    });
  });
});

describe('I13: the keys dropped from agy\'s environment come from the constants (disposition 採用)', () => {
  const DROPPED = [...AGY_HEADLESS_SESSION_IDENTITY_ENV, ...AGENT_CORRELATION_ENV_KEYS];

  it('every one of them, set in the CLI, is absent in agy; CM_PORT (kept) arrives by value; CM_RUN_ORIGIN=schedule', async () => {
    expect(DROPPED.length).toBeGreaterThanOrEqual(10);
    for (const key of DROPPED) vi.stubEnv(key, key === 'TMUX' ? '/tmp/tmux-fake/default,1,0' : `value-of-${key}`);
    expect((await runAsk(headlessArgs(MESSAGE))).exit).toBe(0);
    const childEnv = launchesOf(env.ctrl)[0].env;
    expect(DROPPED.filter((key) => key in childEnv)).toEqual([]);
    expect(childEnv.CM_PORT).toBe('3999');
    expect(childEnv.CM_RUN_ORIGIN).toBe('schedule');
  });
});
