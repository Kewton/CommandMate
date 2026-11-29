/**
 * The one maker of dead pids in tests (Issue #4544 PR-b).
 *
 * A test that writes a "dead holder" spawns a child, waits for it, and writes its pid. If that pid is
 * reused by another process before the lock reads it, a real kill(pid, 0) answers "alive" and the
 * assertion that assumed death wobbles (the kind of #4621). So the pid is checked to answer ESRCH every
 * time it is handed out, and a pid that reads alive (reused) is replaced by another reaped child's.
 *
 * D1–D4 pin the helper; reuse is staged by a spy on process.kill restored in afterEach (no real process
 * is ever made to take a pid). S1 pins that tests define deadPid in one place only.
 *
 * @vitest-environment node
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEAD_PID_TRIES, deadPid, keptDeadPid } from '@tests/helpers/dead-pid';

const REPO = path.resolve(__dirname, '../../..');
const SELF = path.relative(REPO, __filename);
const HELPER = 'tests/helpers/dead-pid.ts';

const realKill = process.kill.bind(process);

/** What a real kill(pid, 0) answers: the errno code, or 'alive' when it succeeds. */
function probe(pid: number): string {
  try {
    realKill(pid, 0);
    return 'alive';
  } catch (error) {
    return String((error as NodeJS.ErrnoException).code);
  }
}

/** Stage reuse: kill(pid, 0) succeeds for the pids `alive` names, everything else goes to the real kill. */
function stageAlive(alive: (pid: number) => boolean) {
  const probed: number[] = [];
  const spy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
    if (signal === 0) probed.push(pid);
    if (signal === 0 && alive(pid)) return true;
    return realKill(pid, signal);
  }) as typeof process.kill);
  return { spy, probed };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('deadPid() hands out a pid that answers ESRCH (#4544 PR-b)', () => {
  it('D1: the pid it returns answers kill -0 with ESRCH', () => {
    const pid = deadPid();
    expect(pid).toBeGreaterThan(0);
    expect(probe(pid)).toBe('ESRCH');
  });

  it('D2: a first candidate that reads alive (reused) is replaced by the next reaped child', () => {
    let first: number | null = null;
    const { probed } = stageAlive((pid) => {
      if (first === null) first = pid;
      return pid === first;
    });
    const pid = deadPid();
    expect(probed.length).toBe(2);
    expect(pid).not.toBe(first);
    expect(pid).toBe(probed[1]);
    expect(probe(pid)).toBe('ESRCH');
  });

  it('D3: every candidate reading alive is a failure of the test bench, named as such', () => {
    const { probed } = stageAlive(() => true);
    expect(() => deadPid()).toThrow(/test bench/);
    expect(probed.length).toBe(DEAD_PID_TRIES);
  });

  it('D4: a kept value is checked for ESRCH once, when first handed out, and never replaced after', () => {
    let first: number | null = null;
    const staged = stageAlive((pid) => {
      if (first === null) first = pid;
      return pid === first;
    });
    const kept = keptDeadPid();
    const a = kept();
    expect(staged.probed.length).toBe(2);
    expect(a).toBe(staged.probed[1]);
    expect(probe(a)).toBe('ESRCH');
    vi.restoreAllMocks();
    const later = stageAlive((pid) => pid === a);
    expect(kept()).toBe(a);
    expect(kept()).toBe(a);
    expect(later.probed).toEqual([]);
  });

  it('D4 (apart): two kept values are separate, as the two harnesses that keep one were', () => {
    const one = keptDeadPid();
    const two = keptDeadPid();
    const a = one();
    expect(two()).not.toBe(a);
    expect(one()).toBe(a);
  });
});

/**
 * The places that define deadPid: `function deadPid`; `const|let|var deadPid = (…) =>` / `= function`, with or
 * without a type (`const deadPid: () => number = () => …`); a method (`deadPid() {`, `static deadPid(): number {`);
 * a property or class field (`deadPid: () => …`, `deadPid = () => …`). A kept value (`= keptDeadPid()`), a
 * re-export, a call and a shorthand `{ deadPid }` are not definitions.
 */
const DEFINITION = new RegExp(
  [
    String.raw`\bfunction\s+deadPid\b`,
    String.raw`\bdeadPid\s*(?::(?:[^=;]|=>)*)?=(?!>)\s*(?:\(|function\b|async\b)`,
    String.raw`^\s*(?:(?:public|private|protected|static|async|readonly|override)\s+)*deadPid\s*\([^)]*\)\s*(?::[^{;]*)?\{`,
    String.raw`(?<!\b(?:const|let|var)\s+)\bdeadPid\s*:\s*(?:\(|function\b|async\b)`,
  ].join('|'),
);

function definitionsIn(files: Record<string, string>): string[] {
  const hits: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    text.split('\n').forEach((line, i) => {
      if (DEFINITION.test(line)) hits.push(`${file}:${i + 1}`);
    });
  }
  return hits;
}

/** The text of every file under tests/ (tracked or not) that names deadPid (this file is left out: it holds the patterns). */
function testsNamingDeadPid(): Record<string, string> {
  let listed = '';
  try {
    listed = execFileSync('git', ['grep', '-l', '--untracked', 'deadPid', '--', 'tests', `:!${SELF}`], { cwd: REPO, encoding: 'utf8' });
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error;
  }
  const files: Record<string, string> = {};
  for (const file of listed.split('\n').filter(Boolean)) {
    files[file] = fs.readFileSync(path.join(REPO, file), 'utf8');
  }
  return files;
}

describe('deadPid is defined in one place in tests (#4544 PR-b S1)', () => {
  it('S1 (negative control): an added definition is counted, a re-export and a call are not', () => {
    const files = {
      'a.ts': "export { deadPid } from '@tests/helpers/dead-pid';\nconst pid = deadPid();",
      'b.ts': "export const deadPid = keptDeadPid();\nimport { deadPid } from './h';",
    };
    expect(definitionsIn(files)).toEqual([]);
    expect(definitionsIn({ ...files, 'c.ts': 'function deadPid(): number {\n  return 1;\n}' })).toEqual(['c.ts:1']);
    expect(definitionsIn({ 'd.ts': 'const deadPid = (): number => 1;' })).toEqual(['d.ts:1']);
    expect(definitionsIn({ 'e.ts': 'const deadPid: () => number = () => 1;' })).toEqual(['e.ts:1']);
    expect(definitionsIn({ 'f.ts': 'const h = {\n  deadPid() {\n    return 1;\n  },\n};' })).toEqual(['f.ts:2']);
    expect(definitionsIn({ 'g.ts': 'class H {\n  static deadPid(): number {\n    return 1;\n  }\n}' })).toEqual(['g.ts:2']);
    expect(definitionsIn({ 'h.ts': 'const h = { deadPid: () => 1 };' })).toEqual(['h.ts:1']);
    expect(definitionsIn({ 'i.ts': 'class H {\n  deadPid = (): number => 1;\n}' })).toEqual(['i.ts:2']);
    expect(definitionsIn({ 'j.ts': 'const deadPid: () => number = keptDeadPid();\ndeadPid();\nconst h = { deadPid };\nif (x === deadPid()) {' })).toEqual([]);
  });

  it('S1: the only definition of deadPid under tests/ is the helper\'s', () => {
    const hits = definitionsIn(testsNamingDeadPid()).map((hit) => hit.replace(/:\d+$/, ''));
    expect(hits).toEqual([HELPER]);
  });
});
