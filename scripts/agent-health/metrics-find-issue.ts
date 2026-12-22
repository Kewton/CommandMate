/**
 * `npx tsx scripts/agent-health/metrics-find-issue.ts --key <key> --date <YYYY-MM-DD>` (Issue #4578)
 *
 * Finds the open `metrics` Issue that already tracks a key, for the scheduled AI
 * (docs/agent-health/metrics-prompt.md). Read only: the only gh commands are `issue list` and `issue view`;
 * filing and commenting stay in the prompt. The rules are in src/lib/agent-health/metrics-issue-match.ts.
 *
 * Prints one line and exits 0:
 *   found=<n> matched=<first-line|later-line> commented_today=<0|1> [others=<n,…>]
 *   found=none
 * Exits 2 with nothing on stdout when the arguments are wrong or gh did not answer: "could not look" must
 * never read as "not found", which files a new Issue.
 */

import { spawnSync } from 'child_process';
import {
  commentedToday,
  findMetricsIssue,
  type MetricsIssue,
} from '../../src/lib/agent-health/metrics-issue-match';

const REPO = 'Kewton/CommandMate';
const USAGE = 'Usage: npx tsx scripts/agent-health/metrics-find-issue.ts --key <metrics:…> --date <YYYY-MM-DD>';

export interface ExecResult {
  status: number | null;
  stdout: string;
}

export interface MetricsFindIssueDeps {
  /** Runs a command without a shell; never throws (a missing binary is status null). */
  exec: (command: string, args: readonly string[]) => ExecResult;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const defaultDeps: MetricsFindIssueDeps = {
  exec: (command, args) => {
    const result = spawnSync(command, [...args], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: 120_000,
    });
    return { status: result.error ? null : result.status, stdout: result.stdout ?? '' };
  },
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`[metrics-find-issue] ${line}\n`),
};

function parseArgs(argv: readonly string[]): { key: string; date: string } | null {
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] !== '--key' && argv[i] !== '--date') return null;
    values[argv[i]] = argv[i + 1] ?? '';
  }
  const key = values['--key'] ?? '';
  const date = values['--date'] ?? '';
  return /^metrics:.+$/.test(key) && /^\d{4}-\d{2}-\d{2}$/.test(date) ? { key, date } : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isIssue(value: unknown): value is MetricsIssue {
  const issue = value as Partial<MetricsIssue> | null;
  return typeof issue?.number === 'number' && typeof issue.body === 'string';
}

function isComment(value: unknown): value is { body: string } {
  return typeof (value as { body?: unknown } | null)?.body === 'string';
}

export function main(argv: readonly string[], overrides: Partial<MetricsFindIssueDeps> = {}): number {
  const deps = { ...defaultDeps, ...overrides };
  const args = parseArgs(argv);
  if (!args) {
    deps.stderr(USAGE);
    return 2;
  }

  const listed = deps.exec('gh', [
    'issue', 'list', '--repo', REPO, '--label', 'metrics', '--state', 'open', '--limit', '200', '--json', 'number,body',
  ]);
  const issues = listed.status === 0 ? parseJson(listed.stdout) : undefined;
  if (!Array.isArray(issues) || !issues.every(isIssue)) {
    deps.stderr('open な metrics の Issue を gh から取得できなかった');
    return 2;
  }

  const match = findMetricsIssue(args.key, issues);
  if (!match) {
    deps.stdout('found=none');
    return 0;
  }

  const viewed = deps.exec('gh', ['issue', 'view', String(match.number), '--repo', REPO, '--json', 'comments']);
  const comments =
    viewed.status === 0 ? (parseJson(viewed.stdout) as { comments?: unknown } | null | undefined)?.comments : undefined;
  if (!Array.isArray(comments) || !comments.every(isComment)) {
    deps.stderr(`#${match.number} のコメントを gh から取得できなかった`);
    return 2;
  }

  const today = commentedToday(args.key, args.date, comments.map((comment) => comment.body), match.matchedOn);
  const others = match.others.length > 0 ? ` others=${match.others.join(',')}` : '';
  deps.stdout(`found=${match.number} matched=${match.matchedOn} commented_today=${today ? 1 : 0}${others}`);
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
