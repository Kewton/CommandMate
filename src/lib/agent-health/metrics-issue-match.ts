/**
 * Which open Issue already tracks a metrics key, and was the key commented there today (Issue #4578).
 *
 * Pure. `scripts/agent-health/metrics-find-issue.ts` feeds it from gh; the scheduled AI
 * (docs/agent-health/metrics-prompt.md) acts on the answer. An Issue tracks a key when a line of its body is
 * exactly `<!-- <key> -->`: the first line of an Issue filed for that key alone, a later line of a parent
 * that several were folded into.
 */

export interface MetricsIssue {
  number: number;
  body: string;
}

export type MetricsMatchedOn = 'first-line' | 'later-line';

export interface MetricsIssueMatch {
  number: number;
  matchedOn: MetricsMatchedOn;
  /** The other Issues that track the same key, smallest number first. */
  others: number[];
}

/** Any key's identifier line (`metricKey` in metrics-rules.ts always starts with `metrics:`). */
const KEY_LINE = /^<!-- metrics:.* -->$/;

/**
 * Three or more backticks or tildes, then the info string. After backticks it holds no backtick
 * (```` ```x``` ```` is inline code, not a fence).
 */
const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})(.*)$/;

/**
 * The lines of a text without a trailing CR; null for a line that belongs to a ``` or ~~~ fence, where a key is an
 * example and not an identifier. As on GitHub, a fence is closed by its own
 * character, at least as many of them, and one that never closes runs to the end.
 */
function linesOutsideFences(text: string): (string | null)[] {
  let fence: string | null = null;
  return text.split('\n').map((raw) => {
    const line = raw.replace(/\r$/, '');
    const marker = FENCE.exec(line);
    if (fence === null) {
      if (!marker) return line;
      fence = marker[1];
    } else if (marker && marker[1].startsWith(fence) && marker[2].trim() === '') {
      fence = null;
    }
    return null;
  });
}

function keyLine(key: string): string {
  return `<!-- ${key} -->`;
}

/** An Issue with the key on its first line wins, then the smallest number. null when none has it. */
export function findMetricsIssue(key: string, issues: readonly MetricsIssue[]): MetricsIssueMatch | null {
  const matches = issues
    .map((issue) => ({ number: issue.number, line: linesOutsideFences(issue.body).indexOf(keyLine(key)) }))
    .filter((match) => match.line !== -1)
    .sort((a, b) => Number(a.line !== 0) - Number(b.line !== 0) || a.number - b.number);
  const [chosen, ...rest] = matches;
  if (!chosen) return null;
  return {
    number: chosen.number,
    matchedOn: chosen.line === 0 ? 'first-line' : 'later-line',
    others: rest.map((match) => match.number).sort((a, b) => a - b),
  };
}

/**
 * True when one comment carries both the day's `metrics-date` line and the key's line.
 *
 * Comments written before #4578 have the date only. On an Issue matched on its first line such a comment
 * counts too (the rule it always had); a comment that names another key does not, because a parent's first
 * key is matched on the first line as well.
 */
export function commentedToday(
  key: string,
  date: string,
  comments: readonly string[],
  matchedOn: MetricsMatchedOn
): boolean {
  return comments.some((comment) => {
    const lines = linesOutsideFences(comment);
    if (!lines.includes(`<!-- metrics-date:${date} -->`)) return false;
    if (lines.includes(keyLine(key))) return true;
    return matchedOn === 'first-line' && !lines.some((line) => line !== null && KEY_LINE.test(line));
  });
}
