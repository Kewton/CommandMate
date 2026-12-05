/**
 * contract.mjs does not write a sidecar the table stage would read as malformed (Issue #4664 PR-2b α,
 * review P3-3): tableSidecar holds what it writes to table-shape.mjs SIDECAR_SHAPE and to
 * table-judge.mjs sidecarShapeProblem, so a writers.grep that backtracks badly fails the generation,
 * not the precheck later.
 *
 * Every directory is under os.tmpdir() and removed after each test.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeConfig, tableSidecar } from '../../../../scripts/orchestrate/contract.mjs';
import { sidecarShapeProblem } from '../../../../scripts/orchestrate/table-judge.mjs';

const SCRIPT = path.resolve(__dirname, '../../../../scripts/orchestrate/contract.mjs');
const TEST = 'tests/unit/scripts/orchestrate/x-4664.test.ts';
const ORACLE = 'tests/unit/scripts/orchestrate/x-4664.oracle.ts';
const BACKTRACKS = '(a+)+';
const FINE = '(ab)+';

const config = (grep: string) => ({
  issue: 4664,
  key: '4664-pr2',
  title: '表の契約',
  scope: ['scripts/orchestrate/**', 'tests/unit/scripts/orchestrate/**'],
  decisions: ['決定の 1 行'],
  issueBody: '本文',
  risk: ['gate'],
  table: { test: TEST, oracle: ORACLE, writers: { grep, under: 'src' } },
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-contract-sidecar-judge-4664-'));
  dirs.push(dir);
  return dir;
}

describe('P3-3: tableSidecar fails where the table stage would read malformed', () => {
  it('the table stage reads a sidecar with a backtracking writers.grep as malformed (the premise)', () => {
    const sidecar = { version: 1, issue: 4664, key: '4664-pr2', item: null, scopeAreas: ['gate'], risk: { areas: ['gate'] }, table: { test: TEST, oracle: ORACLE, writers: { grep: BACKTRACKS, under: 'src' } } };
    expect(sidecarShapeProblem(sidecar)).toMatch(/backtrack/);
  });

  it('tableSidecar throws on a backtracking writers.grep, and returns the sidecar on one that does not', () => {
    expect(() => tableSidecar(normalizeConfig(config(BACKTRACKS)))).toThrow(/table-judge\.mjs.*backtrack/);
    const sidecar = tableSidecar(normalizeConfig(config(FINE)));
    expect(sidecar).not.toBeNull();
    expect(sidecarShapeProblem(sidecar)).toBeNull();
  });

  it('generate --worktree exits non-zero and leaves no sidecar for a backtracking writers.grep; the fine one writes it', () => {
    const run = (grep: string) => {
      const wt = tempDir();
      fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
      fs.writeFileSync(path.join(wt, 'src', 'w.ts'), 'aaab abab\n');
      const cwd = tempDir();
      const file = path.join(cwd, 'config.json');
      fs.writeFileSync(file, JSON.stringify(config(grep)));
      const result = spawnSync(process.execPath, [SCRIPT, 'generate', '--config', file, '--worktree', wt, '--stdout'], { cwd, encoding: 'utf8' });
      return { status: result.status, stderr: result.stderr, sidecar: path.join(wt, '.commandmate', 'tasks', 'table-4664.json') };
    };
    const bad = run(BACKTRACKS);
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toMatch(/backtrack/);
    expect(fs.existsSync(bad.sidecar)).toBe(false);
    const good = run(FINE);
    expect(good.status).toBe(0);
    expect(fs.existsSync(good.sidecar)).toBe(true);
  });
});
