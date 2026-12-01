/**
 * AREA_PATHS does not go stale (Issue #4664 PR-2a, I8; design-4664-pr2.md r2 §3-6).
 *
 * ## Threat model
 *
 * AREA_PATHS (scripts/orchestrate/table-contract.mjs) writes the five high-risk areas of
 * docs/orchestrate/team.md §6-2 as paths. A file that does the risky thing but sits outside every
 * pattern makes a change to it look like a change in no area, and the table contract is never
 * asked for. This guard catches the accident "a new file sends keys / writes the DB / takes a lock
 * somewhere AREA_PATHS does not name".
 *
 * ## What is checked
 *
 * Every file git tracks under `src/` and `scripts/` with a code extension is read. A file whose
 * text carries a marker —
 *
 *   - send: `send-keys` or `sendKeys(`;
 *   - data: `.prepare(` of an `INSERT` / `UPDATE` / `DELETE` / `REPLACE`, or `db.exec(`;
 *   - lock: `acquire…Lock`
 *
 * — must either hit an area of AREA_PATHS (`areasOf`), or be listed in AREA_EXCLUSIONS (a pattern →
 * a reason, the reason checked by `requireReason`). An exclusion that matches no tracked file is
 * stale and red as well.
 *
 * ## Out of scope
 *
 * A five-area file with no marker (a new API route, a type, a setting) is not bound here (design
 * §7). Markers are text: a file that hides the call (a name built from strings, an alias) is not
 * chased, and a marker inside a comment or a string counts as one (exclude it with a reason).
 *
 * @vitest-environment node
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AREA_EXCLUSIONS, areasOf, requireReason } from '../../../scripts/orchestrate/table-contract.mjs';
import { matchesPath } from '../../../scripts/orchestrate/glob-path.mjs';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const CODE = /\.(?:[cm]?[jt]sx?|sh)$/;

const MARKERS: Array<{ area: string; pattern: RegExp }> = [
  { area: 'send', pattern: /send-keys|sendKeys\(/ },
  { area: 'data', pattern: /prepare\(\s*['"`](?:INSERT|UPDATE|DELETE|REPLACE)/ },
  { area: 'data', pattern: /\bdb\.exec\(/ },
  { area: 'lock', pattern: /acquire[A-Za-z]*Lock/ },
];

interface SourceFile {
  path: string;
  text: string;
}

/** Each file with a marker that neither hits an area nor is excluded with a reason: `<path> (<marker area>)`. */
function uncovered(files: SourceFile[], exclusions: Record<string, unknown>): string[] {
  const found: string[] = [];
  for (const file of files) {
    const marks = MARKERS.filter((marker) => marker.pattern.test(file.text)).map((marker) => marker.area);
    if (marks.length === 0) continue;
    if ((areasOf([file.path]) as Map<string, string[]>).size > 0) continue;
    const excludedWithReason = Object.entries(exclusions).some(
      ([pattern, reason]) => matchesPath(pattern, file.path) && requireReason(reason, 'reason', []) !== null
    );
    if (!excludedWithReason) found.push(`${file.path} (${[...new Set(marks)].join(', ')})`);
  }
  return found;
}

function trackedSources(): SourceFile[] {
  const listed = execFileSync('git', ['ls-files', '-z', '--', 'src', 'scripts'], { cwd: REPO_ROOT, encoding: 'utf8' });
  return listed
    .split('\0')
    .filter((file) => CODE.test(file))
    .filter((file) => fs.existsSync(path.join(REPO_ROOT, file)))
    .map((file) => ({ path: file, text: fs.readFileSync(path.join(REPO_ROOT, file), 'utf8') }));
}

function walk(root: string, dir = ''): SourceFile[] {
  const files: SourceFile[] = [];
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...walk(root, rel));
    else if (CODE.test(rel)) files.push({ path: rel, text: fs.readFileSync(path.join(root, rel), 'utf8') });
  }
  return files;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-area-paths-4664-'));
  dirs.push(root);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

describe('A1: every tracked file with a marker is in an area or excluded with a reason', () => {
  const sources = trackedSources();

  it('the scan read files, and some of them carry markers (G3: an empty scan proves nothing)', () => {
    expect(sources.length).toBeGreaterThan(100);
    expect(sources.filter((file) => MARKERS.some((marker) => marker.pattern.test(file.text))).length).toBeGreaterThan(10);
  });

  it('none is left out', () => {
    expect(uncovered(sources, AREA_EXCLUSIONS)).toEqual([]);
  });

  it('every exclusion has a reason and still matches a tracked file', () => {
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
    for (const [pattern, reason] of Object.entries(AREA_EXCLUSIONS)) {
      const problems: string[] = [];
      requireReason(reason, `AREA_EXCLUSIONS["${pattern}"] needs a reason`, problems);
      expect(problems).toEqual([]);
      expect(tracked.some((file) => matchesPath(pattern, file)), `${pattern} matches no tracked file`).toBe(true);
    }
  });
});

describe('controls on a tree under os.tmpdir()', () => {
  it('A2: a new file that sends keys outside every area is red', () => {
    const root = tree({ 'src/lib/new-sender.ts': 'await tmux.sendKeys(session, "y");\n', 'src/lib/plain.ts': 'export const a = 1;\n' });
    expect(uncovered(walk(root), {})).toEqual(['src/lib/new-sender.ts (send)']);
  });

  it('A2: each marker counts; a marker inside an area is green', () => {
    const root = tree({
      'src/lib/w.ts': "db.prepare(\n  `UPDATE t SET a = 1`\n).run();\n",
      'src/lib/e.ts': 'db.exec("DELETE FROM t");\n',
      'src/lib/l.ts': 'const lock = acquireUpdateLock();\n',
      'src/lib/db/inside.ts': 'db.exec("VACUUM");\n',
      'src/lib/r.ts': "db.prepare('SELECT 1').get();\n",
    });
    expect(uncovered(walk(root), {}).sort()).toEqual(['src/lib/e.ts (data)', 'src/lib/l.ts (lock)', 'src/lib/w.ts (data)']);
  });

  it('A3: an exclusion without a reason does not exclude; one with a reason does', () => {
    const root = tree({ 'src/lib/new-sender.ts': 'run("tmux send-keys -t x y");\n' });
    expect(uncovered(walk(root), { 'src/lib/new-sender.ts': '  ' })).toEqual(['src/lib/new-sender.ts (send)']);
    expect(uncovered(walk(root), { 'src/lib/new-sender.ts': '' })).toEqual(['src/lib/new-sender.ts (send)']);
    expect(uncovered(walk(root), { 'src/lib/*.ts': '試験の道具で、製品の経路でない' })).toEqual([]);
  });
});
