/**
 * contract.mjs: the `risk` / `table` fields of a config, the goal's table section and the sidecar
 * (Issue #4664 PR-2a, design-4664-pr2.md r2 §3-2 and §4-4 G1〜G10).
 *
 * - Only a config that writes `risk` or `table` is checked; one without them generates what it
 *   generated before (I1), and the contract keeps the six keys of v1 (I5).
 * - The sidecar `<worktree>/.commandmate/tasks/table-<issue>.json` is written or removed only by a
 *   generation that was given `--worktree` — with `--stdout` and `--out` too. Without
 *   `--worktree` nothing is touched and a note says so.
 * - The scope × AREA_PATHS overlap is a note on stderr only; it never stops a generation. Its
 *   lines start `contract: table: #<N>:`, never `contract: note:` — the runbook puts an item whose
 *   generation prints `note:` in series, two to a wave (orchestrate.md, plan-check.md 1-4), for a
 *   suite that widens; a table line does not widen the tests.
 *
 * precheck reads the sidecar from PR-2b. F9 (PR-2b): the sidecar is synced before anything is
 * written out, so a sync that fails (a --worktree that does not exist, a tasks directory that
 * cannot be made) exits 1 with nothing on stdout and no contract file — never a contract printed
 * and then exit 1. Every directory is under os.tmpdir().
 *
 * @vitest-environment node
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ContractConfigError,
  GOAL_TEMPLATE,
  MAX_GOAL_LENGTH,
  buildContract,
  contractYaml,
  normalizeConfig,
  renderGoal,
} from '../../../../scripts/orchestrate/contract.mjs';
import { parseTaskContract } from '@/lib/tasks/contract-parser';

const SCRIPT = path.resolve(__dirname, '../../../../scripts/orchestrate/contract.mjs');
const TEST = 'tests/unit/scripts/orchestrate/x-4664.test.ts';
const ORACLE = 'tests/unit/scripts/orchestrate/x-4664.oracle.ts';

const base = {
  issue: 4664,
  key: '4664-pr2',
  title: '表の契約',
  scope: ['scripts/orchestrate/**', 'tests/unit/scripts/orchestrate/**'],
  decisions: ['決定の 1 行'],
  issueBody: '本文',
};
const withTable = { ...base, risk: ['gate'], table: { test: TEST, oracle: ORACLE } };
const waived = { ...base, risk: { none: 'docs の語だけで、ゲートの判定は変えない' } };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-contract-table-4664-'));
  dirs.push(dir);
  return dir;
}

function problems(raw: Record<string, unknown>, options: Record<string, unknown> = {}): string[] {
  try {
    normalizeConfig(raw, options);
  } catch (error) {
    if (error instanceof ContractConfigError) return (error as ContractConfigError & { problems: string[] }).problems;
    throw error;
  }
  return [];
}

/** The lines of the goal's table section: its heading and the lines up to the next blank one. */
function tableSection(goal: string): string[] {
  const lines = goal.split('\n');
  const start = lines.findIndex((line) => line.startsWith('## 表の契約'));
  if (start === -1) return [];
  const rest = lines.slice(start);
  const end = rest.findIndex((line, i) => i > 0 && (line.trim() === '' || line.startsWith('## ')));
  return end === -1 ? rest : rest.slice(0, end);
}

interface Generated {
  status: number | null;
  stdout: string;
  stderr: string;
  sidecar: string;
}

/** Run `generate` with `args`; the worktree (if any) is `wt`, the cwd is a fresh directory. */
function generate(config: Record<string, unknown>, args: string[], wt: string): Generated {
  const cwd = tempDir();
  const configFile = path.join(cwd, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify(config));
  const run = spawnSync(process.execPath, [SCRIPT, 'generate', '--config', configFile, ...args], { cwd, encoding: 'utf8' });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, sidecar: path.join(wt, '.commandmate', 'tasks', 'table-4664.json') };
}

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const tableNotes = (stderr: string) => stderr.split('\n').filter((line) => /^contract: table: #4664: /.test(line));
const noteLines = (stderr: string) => stderr.split('\n').filter((line) => /^contract: note:/.test(line));

/**
 * sha256 of `contractYaml(normalizeConfig(base))` and of the same with scope ['docs/x/**'], taken
 * from develop (b63301a33, before PR-2a) — I1: a config without risk / table generates what it did.
 */
const DEVELOP_YAML_SHA = {
  base: 'b5d9850a1f0a3ad0baf2dd541761b5eca3bde93d2c32e62a94d533065531d4b3',
  docs: '6b41334f5b92656a00f3fb94ce88d841352096fcc2d678149b53b284927b0404',
};
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

describe('G1 / I1 / I5: a config with no risk and no table', () => {
  it('normalizes to risk: null, table: null', () => {
    expect(normalizeConfig(base)).toMatchObject({ risk: null, table: null });
  });

  it('generates the YAML develop generated, character for character (the golden of develop)', () => {
    expect(sha256(contractYaml(normalizeConfig(base)))).toBe(DEVELOP_YAML_SHA.base);
    expect(sha256(contractYaml(normalizeConfig({ ...base, scope: ['docs/x/**'] })))).toBe(DEVELOP_YAML_SHA.docs);
  });

  it('has no table section and no gap where the placeholder was', () => {
    const goal = renderGoal(normalizeConfig(base));
    expect(tableSection(goal)).toEqual([]);
    expect(goal).toContain('## Issue 本文\n本文\n\n## 実装の進め方\n');
    expect(goal).not.toMatch(/\n\n\n/);
  });

  it('the {{TABLE}} line is in the template once, right after {{ROUTES}}', () => {
    const template = fs.readFileSync(GOAL_TEMPLATE, 'utf8').split('\n');
    expect(template.filter((line) => line === '{{TABLE}}')).toHaveLength(1);
    expect(template[template.indexOf('{{TABLE}}') - 1]).toBe('{{ROUTES}}');
  });

  it('with --worktree and a scope in no area: no note, no sidecar, and an old sidecar of the issue is removed', () => {
    const wt = tempDir();
    const old = path.join(wt, '.commandmate', 'tasks', 'table-4664.json');
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, '{"version":1,"issue":4664}');
    const run = generate({ ...base, scope: ['docs/x/**'] }, ['--worktree', wt, '--stdout'], wt);
    expect(run.status).toBe(0);
    expect(tableNotes(run.stderr)).toEqual([]);
    expect(fs.existsSync(old)).toBe(false);
  });
});

describe('G2: a scope that reaches an area is a note, never a stop', () => {
  it('exit 0, the same YAML, a note naming the area and the pattern, scopeAreas in the sidecar', () => {
    const wt = tempDir();
    const config = { ...base, scope: ['scripts/orchestrate/**'] };
    const run = generate(config, ['--worktree', wt, '--stdout'], wt);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(contractYaml(normalizeConfig(config)));
    const notes = tableNotes(run.stderr);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('gate');
    expect(notes[0]).toContain('scripts/orchestrate/**');
    expect(readJson(run.sidecar)).toMatchObject({
      version: 1,
      issue: 4664,
      key: '4664-pr2',
      item: null,
      scopeAreas: [{ area: 'gate', pattern: 'scripts/orchestrate/**' }],
      risk: null,
      table: null,
    });
  });

  it('the table lines are not `contract: note:` lines (they do not put the item in series)', () => {
    const run = generate({ ...withTable, scope: ['src/lib/db/**', 'tests/unit/scripts/orchestrate/**'] }, ['--stdout'], tempDir());
    expect(run.status).toBe(0);
    expect(tableNotes(run.stderr).length).toBeGreaterThan(0);
    expect(noteLines(run.stderr)).toEqual([]);
    const noRisk = generate({ ...base, scope: ['src/lib/db/**'] }, ['--stdout'], tempDir());
    expect(noRisk.status).toBe(0);
    expect(tableNotes(noRisk.stderr).some((line) => line.includes('data ← "src/lib/db/**"'))).toBe(true);
    expect(noteLines(noRisk.stderr)).toEqual([]);
    expect(noRisk.stderr.split('\n').filter((line) => /^contract: note:.*table/.test(line))).toEqual([]);
  });
});

describe('G3〜G6: the fields are checked only when written', () => {
  it('G3: risk with no table', () => {
    expect(problems({ ...base, risk: ['gate'] }).join('\n')).toContain('requires table');
  });

  it('G4: an unknown area, an empty list, a blank waiver', () => {
    expect(problems({ ...withTable, risk: ['nope'] }).join('\n')).toMatch(/risk.*nope/);
    expect(problems({ ...withTable, risk: [] }).some((p) => p.startsWith('risk'))).toBe(true);
    expect(problems({ ...base, risk: { none: '' } }).join('\n')).toContain('risk.none');
    expect(problems({ ...base, risk: { none: '   ' } }).join('\n')).toContain('risk.none');
    expect(problems({ ...base, risk: 'gate' }).some((p) => p.startsWith('risk'))).toBe(true);
  });

  it('G5: a test outside the scope, an oracle that is not *.oracle.ts, a test that is not a test file', () => {
    expect(problems({ ...withTable, table: { test: 'tests/unit/other/x-4664.test.ts', oracle: ORACLE } }).join('\n')).toMatch(/table\.test.*scope/);
    expect(problems({ ...withTable, table: { test: TEST, oracle: 'tests/unit/scripts/orchestrate/x-4664.ts' } }).join('\n')).toContain('table.oracle');
    expect(problems({ ...withTable, table: { test: 'tests/unit/scripts/orchestrate/x-4664.ts', oracle: ORACLE } }).join('\n')).toContain('table.test');
    expect(problems({ ...withTable, table: { oracle: ORACLE } }).join('\n')).toContain('table.test');
  });

  it('G5: a test or an oracle path with ".." is refused with its reason, even inside a tests/** scope', () => {
    const scope = ['tests/**'];
    const up = problems({ ...withTable, scope, table: { test: 'tests/../src/lib/x-4664.test.ts', oracle: 'tests/unit/x-4664.oracle.ts' } });
    expect(up).toEqual(['table.test: must not escape the worktree root with ".." (got "tests/../src/lib/x-4664.test.ts")']);
    const upOracle = problems({ ...withTable, scope, table: { test: 'tests/unit/x-4664.test.ts', oracle: 'tests/unit/../../x-4664.oracle.ts' } });
    expect(upOracle).toEqual(['table.oracle: must not escape the worktree root with ".." (got "tests/unit/../../x-4664.oracle.ts")']);
    expect(problems({ ...withTable, scope, table: { test: 'tests/unit/x-4664.test.ts', oracle: 'tests/unit/x-4664.oracle.ts' } })).toEqual([]);
    expect(problems({ ...withTable, scope, table: { test: 'tests/unit/a..b-4664.test.ts', oracle: 'tests/unit/x-4664.oracle.ts' } })).toEqual([]);
  });

  it('G5: writers.grep must be a JS regular expression of at most 200 characters', () => {
    expect(problems({ ...withTable, table: { test: TEST, oracle: ORACLE, writers: { grep: '(', under: 'src' } } }).join('\n')).toContain('table.writers.grep');
    expect(problems({ ...withTable, table: { test: TEST, oracle: ORACLE, writers: { grep: 'a'.repeat(201), under: 'src' } } }).join('\n')).toContain('table.writers.grep');
  });

  it('G6: with --worktree, writers that hit nothing is a problem; one that hits is not', () => {
    const wt = tempDir();
    fs.mkdirSync(path.join(wt, 'src', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'src', 'lib', 'store.ts'), 'fs.writeFileSync(file, data);\n');
    const writers = (grep: string) => ({ ...withTable, table: { test: TEST, oracle: ORACLE, writers: { grep, under: 'src' } } });
    expect(problems(writers('appendFileSync\\('), { worktree: wt }).join('\n')).toContain('table.writers');
    expect(problems(writers('writeFileSync\\('), { worktree: wt })).toEqual([]);
  });

  it('G6: without --worktree, writers are not looked up and a note says so', () => {
    const run = generate({ ...withTable, table: { test: TEST, oracle: ORACLE, writers: { grep: 'appendFileSync\\(', under: 'src' } } }, ['--stdout'], tempDir());
    expect(run.status).toBe(0);
    expect(run.stderr).toMatch(/writers/);
  });
});

describe('G7 / G9 / G10: the goal', () => {
  it('G7: a correct risk + table normalizes, and the contract keeps the six keys v1 parses (I5)', () => {
    const config = normalizeConfig(withTable);
    expect(config.risk).toEqual({ areas: ['gate'] });
    expect(config.table).toEqual({ test: TEST, oracle: ORACLE, writers: null });
    const contract = buildContract(config);
    expect(Object.keys(contract)).toEqual(['version', 'title', 'goal', 'scope', 'verify', 'success']);
    expect(() => parseTaskContract(contractYaml(config), 'generated')).not.toThrow();
  });

  it('G7: the goal has a table section of at most 3 lines under its heading, naming the files, table-change: and contract.md', () => {
    const section = tableSection(renderGoal(normalizeConfig(withTable)));
    expect(section.length).toBeGreaterThan(1);
    expect(section.length - 1).toBeLessThanOrEqual(3);
    const text = section.join('\n');
    for (const word of [TEST, ORACLE, 'table-change:', 'docs/orchestrate/contract.md']) expect(text).toContain(word);
  });

  it('G7: with writers, the section names the regular expression and the directory, still at most 3 lines', () => {
    const config = normalizeConfig({ ...withTable, table: { test: TEST, oracle: ORACLE, writers: { grep: 'writeFileSync\\(', under: 'src/lib' } } });
    const section = tableSection(renderGoal(config));
    expect(section.length - 1).toBeLessThanOrEqual(3);
    const line = section.find((l) => l.includes('/writeFileSync\\(/'));
    expect(line).toBeDefined();
    expect(line).toContain('`src/lib`');
    expect(line).toMatch(/名前.*試験か oracle に書く/);
    expect(tableSection(renderGoal(normalizeConfig(withTable))).some((l) => l.includes('試験か oracle に書く'))).toBe(false);
  });

  it('G9: a waiver puts its reason in the section', () => {
    const config = normalizeConfig(waived);
    expect(config.risk).toEqual({ none: 'docs の語だけで、ゲートの判定は変えない' });
    expect(config.table).toBeNull();
    const section = tableSection(renderGoal(config));
    expect(section.length - 1).toBeLessThanOrEqual(3);
    expect(section.join('\n')).toContain('docs の語だけで、ゲートの判定は変えない');
  });

  it('G10: the section is short, and a goal it pushes past the limit fails with the message of today', () => {
    const plain = renderGoal(normalizeConfig(base)).length;
    const table = renderGoal(normalizeConfig(withTable)).length;
    expect(table - plain).toBeLessThanOrEqual(600);
    const room = MAX_GOAL_LENGTH - plain;
    const full = { ...base, issueBody: `本文${'あ'.repeat(room - 5)}` };
    expect(renderGoal(normalizeConfig(full)).length).toBeLessThanOrEqual(MAX_GOAL_LENGTH);
    expect(() => renderGoal(normalizeConfig({ ...full, risk: withTable.risk, table: withTable.table }))).toThrow(
      new RegExp(`goal: \\d+ characters exceeds ${MAX_GOAL_LENGTH} — shorten issueBody or decisions`)
    );
  });
});

describe('G8: only --worktree touches the sidecar, whatever the output', () => {
  for (const output of ['--stdout', '--out']) {
    it(`--worktree with ${output}: the sidecar is (re)written with item, key, risk and table`, () => {
      const wt = tempDir();
      const args = output === '--stdout' ? ['--stdout'] : ['--out', path.join(tempDir(), 'c.yaml')];
      const run = generate({ ...withTable, item: 'pr2' }, ['--worktree', wt, ...args], wt);
      expect(run.status).toBe(0);
      expect(readJson(run.sidecar)).toMatchObject({
        version: 1,
        issue: 4664,
        key: '4664-pr2',
        item: 'pr2',
        risk: { areas: ['gate'] },
        table: { test: TEST, oracle: ORACLE, writers: null },
      });
    });
  }

  it('the sidecar of a waiver carries the reason', () => {
    const wt = tempDir();
    const run = generate(waived, ['--worktree', wt, '--stdout'], wt);
    expect(run.status).toBe(0);
    expect(readJson(run.sidecar)).toMatchObject({ risk: { none: 'docs の語だけで、ゲートの判定は変えない' }, table: null });
  });

  it('without --worktree: no sidecar in the cwd, and a note says it was not updated', () => {
    const cwd = tempDir();
    const configFile = path.join(cwd, 'config.json');
    fs.writeFileSync(configFile, JSON.stringify(withTable));
    const run = spawnSync(process.execPath, [SCRIPT, 'generate', '--config', configFile, '--stdout'], { cwd, encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(fs.existsSync(path.join(cwd, '.commandmate', 'tasks', 'table-4664.json'))).toBe(false);
    expect(run.stderr).toMatch(/sidecar/);
    expect(run.stderr).toMatch(/--worktree/);
  });
});

describe('F9: the sidecar is synced before the contract is written out', () => {
  /** A worktree whose `.commandmate/tasks` cannot be a directory (a file is in the way). */
  function blocked(): string {
    const wt = tempDir();
    fs.mkdirSync(path.join(wt, '.commandmate'), { recursive: true });
    fs.writeFileSync(path.join(wt, '.commandmate', 'tasks'), 'not a directory\n');
    return wt;
  }

  it('positive: --stdout --worktree whose sidecar cannot be written — exit 1, nothing on stdout, the reason on stderr', () => {
    const wt = blocked();
    const run = generate(withTable, ['--worktree', wt, '--stdout'], wt);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toMatch(/sidecar/);
  });

  it('positive: --out --worktree whose sidecar cannot be written — exit 1, no contract file', () => {
    const wt = blocked();
    const out = path.join(tempDir(), 'c.yaml');
    const run = generate(withTable, ['--worktree', wt, '--out', out], wt);
    expect(run.status).toBe(1);
    expect(fs.existsSync(out)).toBe(false);
    expect(run.stdout).not.toMatch(/contract written/);
  });

  it('positive: --stdout --worktree that does not exist — exit 1, nothing on stdout, and the directory is not made', () => {
    const missing = path.join(tempDir(), 'no-such-worktree');
    const run = generate(withTable, ['--worktree', missing, '--stdout'], missing);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(fs.existsSync(missing)).toBe(false);
  });

  it('negative: a worktree that can hold the sidecar — exit 0, the YAML on stdout, the sidecar written', () => {
    const wt = tempDir();
    const run = generate(withTable, ['--worktree', wt, '--stdout'], wt);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(contractYaml(normalizeConfig(withTable)));
    expect(fs.existsSync(run.sidecar)).toBe(true);
  });

  it('negative: a config with no sidecar to write and a --worktree that does not exist — exit 0 as today, nothing made', () => {
    const missing = path.join(tempDir(), 'no-such-worktree');
    const run = generate({ ...base, scope: ['docs/x/**'] }, ['--worktree', missing, '--stdout'], missing);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(contractYaml(normalizeConfig({ ...base, scope: ['docs/x/**'] })));
    expect(fs.existsSync(missing)).toBe(false);
  });
});

describe('P2-5 (a2, r3.1): a contract that cannot be written out puts the sidecar back', () => {
  /** An --out whose directory cannot be made (a file is in the way): planContract passes, the write fails. */
  function unwritableOut(): string {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'blocker'), 'a file, not a directory\n');
    return path.join(dir, 'blocker', 'c.yaml');
  }

  it('positive: an old sidecar, a generation whose --out fails — exit 1, the old sidecar byte for byte', () => {
    const wt = tempDir();
    expect(generate(waived, ['--worktree', wt, '--stdout'], wt).status).toBe(0);
    const sidecar = path.join(wt, '.commandmate', 'tasks', 'table-4664.json');
    const before = fs.readFileSync(sidecar, 'utf8');
    const run = generate(withTable, ['--worktree', wt, '--out', unwritableOut()], wt);
    expect(run.status).toBe(1);
    expect(fs.readFileSync(sidecar, 'utf8')).toBe(before);
  });

  it('positive: no sidecar before, a generation whose --out fails — exit 1, still no sidecar', () => {
    const wt = tempDir();
    const run = generate(withTable, ['--worktree', wt, '--out', unwritableOut()], wt);
    expect(run.status).toBe(1);
    expect(fs.existsSync(run.sidecar)).toBe(false);
  });

  it('positive: an old sidecar, a config with no table (the sync removes it), --out fails — exit 1, the old sidecar is back', () => {
    const wt = tempDir();
    expect(generate(withTable, ['--worktree', wt, '--stdout'], wt).status).toBe(0);
    const sidecar = path.join(wt, '.commandmate', 'tasks', 'table-4664.json');
    const before = fs.readFileSync(sidecar, 'utf8');
    const run = generate({ ...base, scope: ['docs/x/**'] }, ['--worktree', wt, '--out', unwritableOut()], wt);
    expect(run.status).toBe(1);
    expect(fs.readFileSync(sidecar, 'utf8')).toBe(before);
  });

  it('negative: an --out that can be written — exit 0, the new sidecar', () => {
    const wt = tempDir();
    expect(generate(waived, ['--worktree', wt, '--stdout'], wt).status).toBe(0);
    const run = generate(withTable, ['--worktree', wt, '--out', path.join(tempDir(), 'c.yaml')], wt);
    expect(run.status).toBe(0);
    expect(readJson(run.sidecar)).toMatchObject({ risk: { areas: ['gate'] }, table: { test: TEST, oracle: ORACLE } });
  });
});
