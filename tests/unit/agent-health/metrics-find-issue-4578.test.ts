/**
 * Issue #4578: `scripts/agent-health/metrics-find-issue.ts`, the read-only look-up the daily metrics prompt runs
 * before it files or comments.
 *
 * The real gh is never reached: the script is started as the prompt starts it, with a fake `gh` first on PATH
 * that logs its argv and answers from files. Everything is under a `fs.mkdtempSync` dir of `os.tmpdir()`,
 * removed in `afterEach`.
 *
 * @vitest-environment node
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS, assertSubprocessCompleted } from '../../helpers/real-shell-budget';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const TSX = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'agent-health', 'metrics-find-issue.ts');

const KEY = 'metrics:complexity:src/app/api/worktrees/[id]/send/route.ts';
const DATE = '2026-12-22';
const LIST = 'issue list --repo Kewton/CommandMate --label metrics --state open --limit 200 --json number,body';
const view = (number: number): string => `issue view ${number} --repo Kewton/CommandMate --json comments`;

/** The shape of the parent #4579: one key per line, the wanted one on line 5. */
const PARENT = {
  number: 4579,
  body: [
    '<!-- metrics:api-latency:api/worktrees:list:slow -->',
    '<!-- metrics:log-volume:response-poller:duplicate-response-skipped -->',
    '<!-- metrics:file-size:src/a.ts -->',
    '<!-- metrics:complexity:src/b.ts -->',
    `<!-- ${KEY} -->`,
    '# 親',
  ].join('\r\n'),
};
const INDIVIDUAL = { number: 4129, body: `<!-- ${KEY} -->\n**種別**: 保守性の悪化\n` };

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metrics-find-4578-'));
  // One line per call: the arguments joined by a space (none of them holds one).
  fs.writeFileSync(
    path.join(dir, 'gh'),
    [
      '#!/bin/sh',
      `echo "$*" >> '${dir}/argv.log'`,
      `if [ -f '${dir}/'"$2.exit" ]; then echo 'gh: boom' >&2; exit "$(cat '${dir}/'"$2.exit")"; fi`,
      `cat '${dir}/'"$2.json"`,
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function answer(call: 'list' | 'view', value: unknown): void {
  fs.writeFileSync(path.join(dir, `${call}.json`), typeof value === 'string' ? value : JSON.stringify(value));
}

function comments(...bodies: string[]): { comments: { body: string }[] } {
  return { comments: bodies.map((body) => ({ body })) };
}

function withoutKey(count: number): { number: number; body: string }[] {
  return Array.from({ length: count }, (_, i) => ({ number: i + 1, body: '<!-- metrics:complexity:src/b.ts -->' }));
}

function find(args: readonly string[] = ['--key', KEY, '--date', DATE]): {
  status: number | null;
  stdout: string;
  stderr: string;
  calls: string[];
} {
  const result = spawnSync(TSX, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH ?? ''}` },
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(result, 'metrics-find-issue');
  const log = path.join(dir, 'argv.log');
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    // The whole log: a create, comment, edit or label call would be one more line here (I5).
    calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [],
  };
}

describe('metrics-find-issue (#4578)', () => {
  it('finds the parent whose fifth line is the key', () => {
    answer('list', [PARENT]);
    answer('view', comments());
    const run = find();
    expect(run.stdout).toBe('found=4579 matched=later-line commented_today=0\n');
    expect(run.status).toBe(0);
    expect(run.calls).toEqual([LIST, view(4579)]);
  });

  it('finds the individual Issue whose first line is the key, and still counts a dated comment without a key', () => {
    answer('list', [INDIVIDUAL]);
    answer('view', comments(`<!-- metrics-date:${DATE} -->\n複雑度 51`));
    const run = find();
    expect(run.stdout).toBe('found=4129 matched=first-line commented_today=1\n');
    expect(run.status).toBe(0);
    expect(run.calls).toEqual([LIST, view(4129)]);
  });

  it('does not take another key commented on the parent today for this one', () => {
    answer('list', [PARENT]);
    const other = `<!-- metrics-date:${DATE} -->\n<!-- metrics:complexity:src/b.ts -->\n複雑度 30`;
    answer('view', comments(other));
    expect(find().stdout).toBe('found=4579 matched=later-line commented_today=0\n');
    answer('view', comments(other, `<!-- metrics-date:${DATE} -->\n<!-- ${KEY} -->\n複雑度 51`));
    expect(find().stdout).toBe('found=4579 matched=later-line commented_today=1\n');
  });

  it('names the other Issues that match, and looks only at the chosen one', () => {
    answer('list', [{ ...PARENT, number: 5001 }, PARENT, INDIVIDUAL]);
    answer('view', comments());
    const run = find();
    expect(run.stdout).toBe('found=4129 matched=first-line commented_today=0 others=4579,5001\n');
    expect(run.calls).toEqual([LIST, view(4129)]);
  });

  it('says found=none when no open Issue has the key, without reading comments', () => {
    answer('list', [{ number: 1, body: '<!-- metrics:complexity:src/b.ts -->' }]);
    const run = find();
    expect(run.stdout).toBe('found=none\n');
    expect(run.status).toBe(0);
    expect(run.calls).toEqual([LIST]);
  });

  it('says found=none for 199 Issues without the key: the list is complete', () => {
    answer('list', withoutKey(199));
    expect(find()).toMatchObject({ status: 0, stdout: 'found=none\n', calls: [LIST] });
  });

  it('exits 2, not found=none, when the list is as long as its limit: the rest was not seen', () => {
    answer('list', withoutKey(200));
    const run = find();
    expect(run.status).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('[metrics-find-issue]');
    expect(run.calls).toEqual([LIST]);
  });

  it('still answers with an Issue it saw in a list as long as its limit', () => {
    answer('list', [...withoutKey(199), PARENT]);
    answer('view', comments());
    expect(find()).toMatchObject({ status: 0, stdout: 'found=4579 matched=later-line commented_today=0\n' });
  });

  it('answers for an Issue with 99 comments', () => {
    answer('list', [PARENT]);
    answer('view', comments(...Array.from({ length: 99 }, () => 'x')));
    expect(find()).toMatchObject({ status: 0, stdout: 'found=4579 matched=later-line commented_today=0\n' });
  });

  it('exits 2 without a found= line for an Issue with 100 comments: there may be more', () => {
    answer('list', [PARENT]);
    answer('view', comments(...Array.from({ length: 100 }, () => 'x')));
    const run = find();
    expect(run.status).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('[metrics-find-issue]');
    expect(run.calls).toEqual([LIST, view(4579)]);
  });

  it.each([
    ['gh issue list fails', () => fs.writeFileSync(path.join(dir, 'list.exit'), '1')],
    ['gh issue list prints no JSON', () => answer('list', 'not json')],
    ['gh issue list prints something else', () => answer('list', [{ number: '1' }])],
    [
      'gh issue view fails',
      () => {
        answer('list', [PARENT]);
        fs.writeFileSync(path.join(dir, 'view.exit'), '1');
      },
    ],
    [
      'gh issue view prints something else',
      () => {
        answer('list', [PARENT]);
        answer('view', {});
      },
    ],
  ])('exits 2 and prints no verdict when %s', (_name, arrange) => {
    arrange();
    const run = find();
    expect(run.status).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('[metrics-find-issue]');
  });

  it.each([
    ['no key', ['--date', DATE]],
    ['no date', ['--key', KEY]],
    ['a key that is not a metrics key', ['--key', '<key>', '--date', DATE]],
    ['a date of another shape', ['--key', KEY, '--date', '2026/12/22']],
    ['an unknown option', ['--key', KEY, '--date', DATE, '--search', 'x']],
  ])('exits 2 without calling gh for %s', (_name, args) => {
    const run = find(args);
    expect(run.status).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.calls).toEqual([]);
  });
});
