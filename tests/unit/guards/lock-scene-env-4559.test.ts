/**
 * #4559 PR-3c-1 (I-E3, I-E4): the lock's scenes take the environment's values from the harness's mouth only.
 *
 * PR-3b's tests went red twice on a machine whose environment chose another branch: a scene read its own process
 * group (in a container every process is in group 1) and the machine's clock (BSD date has no milliseconds). So in
 * every file of tests/unit/verification/*4559*, outside comments, these forms are refused:
 *   ps-pgid       a real `ps -o pgid=` (the group is the env harness's fake ps, lock-env-axes-4559-harness.ts)
 *   pid-as-group  process.pid used as a group (`pgid: process.pid`, `-process.pid`): the test process leads no group
 *   os-hostname   os.hostname() — but the harness's one `HOST` (lock-env-axes-4559-harness.ts)
 *   lock-now-ms   a record with another lstart written by a file that runs the real lock_now_ms (neither redefines it
 *                 nor takes the env harness's fake date): the identity's etime branch then reads the machine's clock
 *   getuid        process.getuid / geteuid (a row skipped as root is a row that never runs)
 *   git-object    a test reading git's objects or running git (`execFileSync('git', …)`, `git show|cat-file|ls-tree|
 *                 log`): CI clones at depth 1, and the repository's state is not the scene's
 * The hits there were when this guard came are the ALLOWED list, each with its reason; its size is fixed (a new hit is
 * red, and so is an entry no longer hit). Controls: a copy with each refused form added is red; the same form in a
 * comment is not a hit.
 *
 * Out of scope: a form built from strings at run time (a static guard reads the text).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

const REPO = path.resolve(__dirname, '../../..');
const DIR = 'tests/unit/verification';
const HARNESS = `${DIR}/lock-env-axes-4559-harness.ts`;

type Kind = 'ps-pgid' | 'pid-as-group' | 'os-hostname' | 'lock-now-ms' | 'getuid' | 'git-object';

const LSTART_WRITTEN = /lstart=(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b|lstart:\s*['"`](?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/;
const FIXED_CLOCK = /lock_now_ms\(\)\s*\{|\benvFor\s*\(/;

const LINE_RULES: { kind: Kind; re: RegExp }[] = [
  { kind: 'ps-pgid', re: /\bps\s+(?:-\S+\s+)*-o\s*pgid=|['"`]-o['"`]\s*,\s*['"`]pgid=/ },
  { kind: 'pid-as-group', re: /\b(?:pgid|pgrp|group)\b['"]?\s*[:=]\s*process\.pid\b|-\s*process\.pid\b/ },
  { kind: 'os-hostname', re: /\bos\.hostname\s*\(|(?<![.\w])hostname\s*\(\s*\)/ },
  { kind: 'getuid', re: /\bprocess\.gete?uid\b/ },
  { kind: 'git-object', re: /\b(?:execFileSync|execFile|spawnSync|spawn|execSync|exec)\s*\(\s*['"`]git['"`\s]|\bgit\s+(?:show|cat-file|ls-tree|log)\b/ },
];

/** The ALLOWED hits: file, kind, the line's text (trimmed) and why it stays. */
export const ALLOWED: readonly { file: string; kind: Kind; text: string; reason: string }[] = [
  {
    file: 'lock-bash-fault-enum-4559.ts',
    kind: 'git-object',
    text: "out = execFileSync('git', ['grep', '-l', '-w', n, '--', 'scripts', '.claude/skills'], { cwd: repo, encoding: 'utf8' });",
    reason: "the enumeration's `git grep` of the functions' other users: PR-3c-2's to replace (the contract of 3c-1 leaves it)",
  },
  {
    file: 'lock-bash-fault-kv-4559.test.ts',
    kind: 'os-hostname',
    text: "host: { bashVar: 'LPO_HOST', ts: (r) => (r.host === os.hostname() ? '<self>' : r.host), bash: (v) => v },",
    reason: "the kv codec's field table (the TS side names this host <self>); a codec round trip, no lock is judged — moved to the harness's HOST with the codec's tests (outside 3c-1's scope)",
  },
  {
    file: 'lock-bash-fault-kv-4559.test.ts',
    kind: 'lock-now-ms',
    text: "for (const tomb of ['', '1']) for (const extra of ['', 'label=uat\\nlstart=Mon Dec  7 10:00:00 2026\\nrun_dir=/r']) combos.push({ pgid, g, tomb, extra });",
    reason: 'the kv codec round trip writes an lstart and parses it back: no identity is judged, no clock is read',
  },
  {
    file: 'lock-bash-fault-kv-4559.test.ts',
    kind: 'lock-now-ms',
    text: "if (c.extra) Object.assign(record, { label: 'uat', runDir: '/r', lstart: 'Mon Dec  7 10:00:00 2026' });",
    reason: 'the same round trip on the TS side: formatted and parsed, no clock is read',
  },
  {
    file: 'lock-generation-4559-harness.ts',
    kind: 'os-hostname',
    text: 'export const HOST = os.hostname();',
    reason: "PR-2's JS / TS generation harness (its records' host, the machine's: the JS reads os.hostname() itself); outside 3c-1's scope",
  },
  {
    file: 'machine-lock-generation-bash-4559.rows.ts',
    kind: 'os-hostname',
    text: "mkBeacon(path.join(p.root, 'x.lock'), `${JSON.stringify({ pid: ALIVE, host: os.hostname(), token: 'B', acquiredAt: 0, v: 1, g: 'x' })}\\n`);",
    reason: "a T row's beacon with a malformed g, on the machine's own hostname (the bash's real hostname); outside 3c-1's scope",
  },
  {
    file: 'release-as-head-self-4559.test.ts',
    kind: 'os-hostname',
    text: 'const HOST = os.hostname();',
    reason: "the self rows' host (the JS core reads os.hostname() itself: the record must be this host's); outside 3c-1's scope",
  },
  {
    file: 'release-as-head-self-4559.test.ts',
    kind: 'os-hostname',
    text: "const record = { pid: process.pid, pgid: process.pid, host: os.hostname(), token: 'T', acquiredAt: 0, v: 1, ...(gen === 'gen' ? { g: 1 } : {}) };",
    reason: "the child's own record (a node child spawned detached), its host read by the child as the core reads it",
  },
  {
    file: 'release-as-head-self-4559.test.ts',
    kind: 'pid-as-group',
    text: "const record = { pid: process.pid, pgid: process.pid, host: os.hostname(), token: 'T', acquiredAt: 0, v: 1, ...(gen === 'gen' ? { g: 1 } : {}) };",
    reason: "the child's process.pid: the child is spawned detached and leads its own group (it checks kill -0 -pid), so pid = pgid is true there",
  },
  {
    file: 'release-as-head-self-4559.test.ts',
    kind: 'pid-as-group',
    text: 'try { process.kill(-process.pid, 0); groupLed = true; } catch {}',
    reason: "the child's check that it leads its own group (kill -0 -pid): the row reads that answer, it does not assume it",
  },
  {
    file: 'lock-harness-root-4559.test.ts',
    kind: 'pid-as-group',
    text: "writeOwner(lockOf(root, name), { pid: process.pid, pgid: process.pid, host: HOST, token: 'HELD-4559', acquiredAt: Date.now() });",
    reason: "PR-3a's refused row: a live holder by hand, answered `held by` on its pid; the group's value is not what the row reads (outside 3c-1's scope)",
  },
  {
    file: 'machine-lock-generation-4559.test.ts',
    kind: 'getuid',
    text: "it.skipIf(process.getuid?.() === 0)('on the real filesystem: a CM_VERIFY_LOCK_ROOT that does not exist (and cannot be made) — not taken, named, no chain made', () => {",
    reason: '人の承認待ち。承認が出たら最後のコミットで skipIf を root なら赤に変え、この行を外す',
  },
];
export const ALLOWED_COUNT = 12;

/** The one sanctioned os.hostname(): the env harness's HOST. */
const SANCTIONED = { file: path.basename(HARNESS), kind: 'os-hostname' as Kind, text: 'export const HOST = os.hostname();' };

/** A TS text with its comments blanked (newlines kept), read by TypeScript's parser (strings and templates intact). */
export function blankComments(text: string, fileName = 'x.ts'): string {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const ranges = new Map<number, number>();
  const take = (rs: ts.CommentRange[] | undefined): void => {
    for (const r of rs ?? []) ranges.set(r.pos, r.end);
  };
  const visit = (n: ts.Node): void => {
    take(ts.getLeadingCommentRanges(text, n.pos));
    take(ts.getTrailingCommentRanges(text, n.end));
    for (const c of n.getChildren(sf)) visit(c);
  };
  visit(sf);
  const chars = text.split('');
  for (const [a, b] of ranges) for (let i = a; i < b; i++) if (chars[i] !== '\n') chars[i] = ' ';
  return chars.join('');
}

export interface Hit {
  file: string;
  kind: Kind;
  line: number;
  text: string;
}

/** The refused forms in the *4559* files of `dir` (outside comments). */
export function scan(dir: string): Hit[] {
  const hits: Hit[] = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.includes('4559')).sort()) {
    const full = path.join(dir, file);
    if (!fs.statSync(full).isFile()) continue;
    const raw = fs.readFileSync(full, 'utf8');
    const code = /\.[cm]?tsx?$/.test(file) ? blankComments(raw, file) : raw;
    const rawLines = raw.split('\n');
    const fixedClock = FIXED_CLOCK.test(code);
    code.split('\n').forEach((l, i) => {
      const text = rawLines[i].trim();
      for (const r of LINE_RULES) if (r.re.test(l)) hits.push({ file, kind: r.kind, line: i + 1, text });
      if (!fixedClock && LSTART_WRITTEN.test(l)) hits.push({ file, kind: 'lock-now-ms', line: i + 1, text });
    });
  }
  return hits;
}

const key = (h: { file: string; kind: Kind; text: string }): string => `${h.file} ${h.kind} ${h.text}`;

/** The hits neither allowed nor sanctioned, and the allowed entries no longer hit. */
export function judge(hits: Hit[]): { refused: string[]; stale: string[] } {
  const allowed = new Set(ALLOWED.map(key));
  const seen = new Set(hits.map(key));
  return {
    refused: hits.filter((h) => !allowed.has(key(h)) && key(h) !== key(SANCTIONED)).map((h) => `${h.file}:${h.line} ${h.kind}: ${h.text}`),
    stale: ALLOWED.filter((a) => !seen.has(key(a))).map(key),
  };
}

let tmp = '';
afterEach(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = '';
});

/** The *4559* files copied under a private directory (the controls change the copy, never the repository). */
function copyDir(): string {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-scene-env-4559-'));
  for (const f of fs.readdirSync(path.join(REPO, DIR)).filter((n) => n.includes('4559'))) fs.copyFileSync(path.join(REPO, DIR, f), path.join(tmp, f));
  return tmp;
}

describe('#4559 PR-3c-1 (I-E3, I-E4): the lock’s scenes take the environment’s values from the harness only', () => {
  it('no refused form outside the ALLOWED list, every entry still hit, and the list’s size is fixed', () => {
    expect(ALLOWED.length).toBe(ALLOWED_COUNT);
    expect(ALLOWED.every((a) => a.reason.trim().length > 0)).toBe(true);
    const { refused, stale } = judge(scan(path.join(REPO, DIR)));
    expect(refused).toEqual([]);
    expect(stale).toEqual([]);
  });

  it('the harness’s HOST is the one sanctioned os.hostname(), and it is there', () => {
    const hits = scan(path.join(REPO, DIR)).filter((h) => key(h) === key(SANCTIONED));
    expect(hits.length).toBe(1);
  });

  const ADDED: { kind: Kind; file: string; line: string }[] = [
    { kind: 'ps-pgid', file: 'lock-bash-fault-rows-4559.ts', line: "export const ownGroup4559 = (): string => require('node:child_process').execSync('ps -o pgid= -p $$', { encoding: 'utf8' });" },
    { kind: 'ps-pgid', file: 'lock-bash-fault-rows-4559.ts', line: "export const ownGroupArgs4559 = ['-o', 'pgid=', '-p', '1'];" },
    { kind: 'pid-as-group', file: 'lock-bash-generation-bench-4559.ts', line: 'export const ownRecord4559 = { pid: 1, pgid: process.pid };' },
    { kind: 'pid-as-group', file: 'lock-bash-generation-bench-4559.ts', line: 'export const killOwn4559 = (): void => process.kill(-process.pid, 0);' },
    { kind: 'os-hostname', file: 'lock-bash-fault-rows-4559.ts', line: "export const host4559 = require('node:os').hostname() + os.hostname();" },
    { kind: 'lock-now-ms', file: 'lock-bash-fault-rows-4559.ts', line: "export const reused4559 = 'pid=1\\nlstart=Thu Jan  1 00:00:00 1970\\n';" },
    { kind: 'getuid', file: 'lock-bash-fault-rows-4559.ts', line: 'export const root4559 = process.getuid?.() === 0;' },
    { kind: 'git-object', file: 'lock-bash-fault-rows-4559.ts', line: "export const show4559 = (): string => execFileSync('git', ['show', 'HEAD:x'], { encoding: 'utf8' });" },
    { kind: 'git-object', file: 'lock-bash-fault-rows-4559.ts', line: "export const log4559 = 'git log --oneline -1';" },
  ];
  for (const a of ADDED) {
    it(`control: a copy with ${a.kind} added (${a.line.slice(0, 48)}…) is red`, () => {
      const dir = copyDir();
      fs.appendFileSync(path.join(dir, a.file), `\n${a.line}\n`);
      const { refused } = judge(scan(dir));
      expect(refused.length).toBeGreaterThan(0);
      expect(refused.every((r) => r.startsWith(`${a.file}:`) && r.includes(` ${a.kind}: `))).toBe(true);
    });
  }

  it('control: the same forms in comments are not hits', () => {
    const dir = copyDir();
    const commented = ADDED.map((a) => `// ${a.line}\n/* ${a.line} */`).join('\n');
    fs.appendFileSync(path.join(dir, 'lock-bash-fault-rows-4559.ts'), `\n${commented}\n`);
    expect(judge(scan(dir))).toEqual({ refused: [], stale: [] });
  });

  it('control: an allowed line added a second time elsewhere is red (the list is per line, not per kind)', () => {
    const dir = copyDir();
    fs.appendFileSync(path.join(dir, 'lock-bash-fault-rows-4559.ts'), '\nexport const HOST2 = os.hostname();\n');
    expect(judge(scan(dir)).refused).toEqual([expect.stringMatching(/^lock-bash-fault-rows-4559\.ts:\d+ os-hostname: /)]);
  });

  it('control: a copy where an allowed hit is gone reports the entry as stale', () => {
    const dir = copyDir();
    const f = path.join(dir, 'machine-lock-generation-4559.test.ts');
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('it.skipIf(process.getuid?.() === 0)(', 'it('));
    expect(judge(scan(dir)).stale).toEqual([expect.stringContaining('machine-lock-generation-4559.test.ts getuid')]);
  });
});
