/**
 * Issue #4578: the daily metrics run takes an open Issue for the same Issue when ANY line of its body is
 * `<!-- key -->`, not only the first one — so the parent that 13 Issues were folded into is found.
 *
 * Two tables over the pure functions; the expectations are the oracle's, which does not import src/.
 *
 * @vitest-environment node
 */

import { describe, expect, it } from 'vitest';
import { commentedToday, findMetricsIssue, type MetricsIssue } from '@/lib/agent-health/metrics-issue-match';
import { defineTableTest } from '../../helpers/table-test';
import {
  COMMENTS,
  ISSUE_SETS,
  NEWER_FIRST,
  OLDER_FIRST,
  OLDER_LATER,
  OLDEST_LATER,
  PLACES,
  TARGET,
  commentedTodayOracle,
  findOracle,
  type Comments,
  type IssueSet,
  type MatchedOn,
  type Place,
} from './metrics-issue-match-4578.oracle';

/** A real key: `[id]` and `.` mean something to a regular expression. */
const KEY = 'metrics:complexity:src/app/api/worktrees/[id]/send/route.ts';
const LINE = '<!-- metrics:complexity:src/app/api/worktrees/[id]/send/route.ts -->';
const OTHER_LINE = '<!-- metrics:api-latency:api/worktrees:list:slow -->';

const BODIES: Record<Place, string> = {
  'first line': `${LINE}\n**種別**: x\n`,
  'first line, CRLF body': `${LINE}\r\n**種別**: x\r\n`,
  'third line': `${OTHER_LINE}\n<!-- metrics:file-size:src/a.ts -->\n${LINE}\n# 親\n`,
  'third line, CRLF body': `${OTHER_LINE}\r\n<!-- metrics:file-size:src/a.ts -->\r\n${LINE}\r\n# 親\r\n`,
  'last line, no newline after it': `${OTHER_LINE}\n# 親\n${LINE}`,
  'after a closed fence': `${OTHER_LINE}\n\`\`\`\nx\n\`\`\`\n${LINE}\n`,
  'after a closed tilde fence': `${OTHER_LINE}\n~~~\nx\n~~~\n${LINE}\n`,
  'after a line that only looks like a fence': `${OTHER_LINE}\n\`\`\`x\`\`\` は例\n${LINE}\n`,
  absent: `${OTHER_LINE}\n# 親\n`,
  'trailing space': `${OTHER_LINE}\n${LINE} \n`,
  'leading space': `${OTHER_LINE}\n ${LINE}\n`,
  'middle of a sentence': `${OTHER_LINE}\n見よ ${LINE}\n`,
  'quoted with >': `${OTHER_LINE}\n> ${LINE}\n`,
  'inside a fence': `${OTHER_LINE}\n\`\`\`\n${LINE}\n\`\`\`\n`,
  'inside a fence with a language': `${OTHER_LINE}\n\`\`\`markdown\n${LINE}\n\`\`\`\n`,
  'inside a long fence that holds a short one': `${OTHER_LINE}\n\`\`\`\`\n\`\`\`\nx\n\`\`\`\n${LINE}\n\`\`\`\`\n`,
  'inside a fence that never closes': `${OTHER_LINE}\n\`\`\`\n${LINE}\n`,
  'inside a tilde fence': `${OTHER_LINE}\n~~~\n${LINE}\n~~~\n`,
  'inside a tilde fence, after a line of backticks': `${OTHER_LINE}\n~~~\n\`\`\`\n${LINE}\n~~~\n`,
  'inside a fence, after a line of tildes': `${OTHER_LINE}\n\`\`\`\n~~~\n${LINE}\n\`\`\`\n`,
  'only a longer key that starts with it': `${OTHER_LINE}\n<!-- ${KEY}.bak -->\n`,
  'only a shorter key it starts with': `${OTHER_LINE}\n<!-- metrics:complexity:src/app/api/worktrees/[id]/send -->\n`,
};

function issuesOf(set: IssueSet, place: Place): MetricsIssue[] {
  const target = { number: TARGET, body: BODIES[place] };
  switch (set) {
    case 'no issue':
      return [];
    case 'target only':
      return [target];
    case 'target, and a newer one matching on its first line':
      return [target, { number: NEWER_FIRST, body: `${LINE}\n` }];
    case 'target, and an older one matching on its first line':
      return [target, { number: OLDER_FIRST, body: `${LINE}\n` }];
    case 'target, and two older ones matching on a later line':
      // The smallest number is neither the first nor the last of the list.
      return [
        target,
        { number: OLDEST_LATER, body: `${OTHER_LINE}\n${LINE}\n` },
        { number: OLDER_LATER, body: `${OTHER_LINE}\n${LINE}\n` },
      ];
  }
}

defineTableTest({
  name: 'findMetricsIssue (#4578)',
  axes: {
    place: {
      values: Object.keys(PLACES),
      neutral: 'first line',
      alike: [{ value: 'first line, CRLF body', reason: 'a trailing CR is not part of the line' }],
    },
    issues: { values: ISSUE_SETS, neutral: 'target only' },
  },
  oracle: findOracle,
  run: (row) => findMetricsIssue(KEY, issuesOf(row.issues as IssueSet, row.place as Place)),
});

const DATE = '2026-12-22';
const TODAY = '<!-- metrics-date:2026-12-22 -->';
const YESTERDAY = '<!-- metrics-date:2026-12-21 -->';

const COMMENT_BODIES: Record<Comments, string[]> = {
  'today, this key': [`${TODAY}\n${LINE}\n複雑度 51`],
  'today, this key, CRLF': [`${TODAY}\r\n${LINE}\r\n複雑度 51`],
  'today, another key, then today, this key': [`${TODAY}\n${OTHER_LINE}\n遅い`, `${TODAY}\n${LINE}\n複雑度 51`],
  'today, no key': [`${TODAY}\n複雑度 51`],
  'today, no key, and yesterday, this key': [`${TODAY}\n複雑度 51`, `${YESTERDAY}\n${LINE}\n複雑度 50`],
  none: [],
  'today, another key': [`${TODAY}\n${OTHER_LINE}\n遅い`],
  'yesterday, this key': [`${YESTERDAY}\n${LINE}\n複雑度 50`],
  'today quoted with >, this key': [`> ${TODAY}\n${LINE}\nこれは何？`],
};

defineTableTest({
  name: 'commentedToday (#4578)',
  axes: {
    matchedOn: { values: ['first-line', 'later-line'], neutral: 'first-line' },
    comments: {
      values: Object.keys(COMMENTS),
      neutral: 'today, this key',
      alike: [
        { value: 'today, this key, CRLF', reason: 'a trailing CR is not part of the line' },
        { value: 'today, another key, then today, this key', reason: 'the other key does not hide this one' },
      ],
    },
  },
  oracle: commentedTodayOracle,
  run: (row) =>
    commentedToday(KEY, DATE, COMMENT_BODIES[row.comments as Comments], row.matchedOn as MatchedOn),
});

describe('the size of the tables (#4578)', () => {
  it('has 22 places, 5 issue sets and 9 comment sets', () => {
    expect([Object.keys(PLACES).length, ISSUE_SETS.length, Object.keys(COMMENTS).length]).toEqual([22, 5, 9]);
  });
});
