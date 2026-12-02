/**
 * RISK_AREAS is the five areas of docs/orchestrate/team.md §6-2 (Issue #4664 PR-2a, I7).
 *
 * team.md §6-2 is the owner of the five names ("この 5 つ（…）の変更に限る"); RISK_AREAS in
 * scripts/orchestrate/table-contract.mjs is the code's copy, and difficulty.md repeats the list
 * for the fast lane. All three must say the same five things in the same order. Renaming one in
 * any of them is red (positive control below).
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RISK_AREAS } from '../../../scripts/orchestrate/table-contract.mjs';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const TEAM = fs.readFileSync(path.join(REPO_ROOT, 'docs/orchestrate/team.md'), 'utf8');
const DIFFICULTY = fs.readFileSync(path.join(REPO_ROOT, 'docs/orchestrate/difficulty.md'), 'utf8');

/**
 * The names inside the full-width parentheses after `lead` ("この 5 つ（" …), split at `・` that are
 * not inside a nested pair (`データ（migration・DB の書き込み）` is one name). Null when absent or
 * unbalanced.
 */
function namesAfter(text: string, lead: string): string[] | null {
  const at = text.indexOf(lead);
  if (at === -1) return null;
  const names: string[] = [];
  let depth = 1;
  let current = '';
  for (const char of text.slice(at + lead.length)) {
    if (char === '（') depth += 1;
    if (char === '）' && --depth === 0) {
      names.push(current.trim());
      return names;
    }
    if (char === '・' && depth === 1) {
      names.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  return null;
}

const TEAM_LEAD = 'この 5 つ（';
const DIFFICULTY_LEAD = '2 の 5 つ（';

describe('I7: RISK_AREAS = team.md §6-2', () => {
  it('team.md names five areas', () => {
    expect(namesAfter(TEAM, TEAM_LEAD)).toHaveLength(5);
  });

  it('RISK_AREAS has the same five names in the same order, under the ids the contract uses', () => {
    expect(Object.keys(RISK_AREAS)).toEqual(['send', 'lock', 'data', 'public-contract', 'gate']);
    expect(Object.values(RISK_AREAS)).toEqual(namesAfter(TEAM, TEAM_LEAD));
  });

  it('difficulty.md repeats the same five', () => {
    expect(namesAfter(DIFFICULTY, DIFFICULTY_LEAD)).toEqual(namesAfter(TEAM, TEAM_LEAD));
  });

  it('positive control: renaming one area in team.md breaks the match', () => {
    const renamed = TEAM.replace(`${TEAM_LEAD}送信の経路と relay・`, `${TEAM_LEAD}送信の経路・`);
    expect(renamed).not.toBe(TEAM);
    expect(namesAfter(renamed, TEAM_LEAD)).not.toEqual(Object.values(RISK_AREAS));
  });
});
