/**
 * Issue #4858 (the part for scripts/agent-health/product/lib.sh) — no `return` without an argument.
 *
 * From bash 4.4 a `return` without an argument inside an EXIT trap returns the status from before the trap
 * (K17: workspace/orchestration/bug-rca/k17-trap-bare-return.md), so a refusal of product_lock_* called from
 * the supervisor's EXIT could read as the trap's 0 or 1 instead of 2. The 11 refusals now return the status of
 * `product_lock_reject` explicitly.
 *
 * Invariant I-c: no function's status changes — a refusal is 2 with PRODUCT_LOCK_RESULT=rejected, called
 * plainly and from an EXIT trap, under the `bash` on PATH (3.2 on macOS; ≥4.4 on Linux runners).
 *
 *   R1 static: no argument-less `return` in lib.sh's code (comments stripped); controls on copies of it.
 *   R2 each of the 11 refusals called plainly: 2, rejected, PRODUCT_LOCK_ERROR starts with `<function>: `.
 *   R3 the same rows called inside `trap '…' EXIT`, entered by `exit 1` and by `exit 0`: still 2.
 *
 * @vitest-environment node
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const LIB_SH = path.join(REPO_ROOT, 'scripts/agent-health/product/lib.sh');
const BASH_VERSION = spawnSync('bash', ['--version'], { encoding: 'utf8' }).stdout.split('\n')[0];

/** K17 §4-1's condition: `return` not part of a longer word, followed by nothing but a terminator. */
const BARE_RETURN = /(?<![\w-])return\s*(;;|;|\)|\}|$)/g;

/** Argument-less returns in bash source: comment lines skipped, trailing ` # …` comments cut. */
function countBareReturns(source: string): number {
  let n = 0;
  for (const raw of source.split('\n')) {
    if (/^\s*#/.test(raw)) continue;
    const line = raw.replace(/\s#.*$/, '');
    n += (line.match(BARE_RETURN) ?? []).length;
  }
  return n;
}

const REJECT_RETURN = /(product_lock_reject [^;]*;) return "\$\?"; \}/g;

describe('#4858 R1: no argument-less return in product/lib.sh', () => {
  const lib = fs.readFileSync(LIB_SH, 'utf8');

  it('the real lib.sh has none', () => {
    expect(countBareReturns(lib)).toBe(0);
  });

  it('negative control: one refusal put back to `return; }` counts 1', () => {
    let done = false;
    const one = lib.replace(REJECT_RETURN, (m, head: string) => {
      if (done) return m;
      done = true;
      return `${head} return; }`;
    });
    expect(done).toBe(true);
    expect(countBareReturns(one)).toBe(1);
  });

  it('negative control: all refusals put back (the form before the fix) count 11', () => {
    const before = lib.replace(REJECT_RETURN, (_m, head: string) => `${head} return; }`);
    expect(countBareReturns(before)).toBe(11);
  });
});

/** One input that reaches a refusal. */
interface Case {
  /** Set before the call (may use single quotes). */
  setup: string;
  /** The call and its report; no single quotes (it is put inside trap '…'). */
  call: string;
}

/** One row per refusal line of lib.sh (`{ product_lock_reject …; return …; }`). */
interface Row {
  name: string;
  fn: 'product_lock_acquire' | 'product_lock_release' | 'product_lock_recover_only';
  /** Every input that reaches the line: the label line is reached by an empty label and by one with a newline. */
  cases: Case[];
}

const plain = (fn: string, args = ''): string => `${fn}${args ? ` ${args}` : ''}; report $?`;
const sub = (fn: string): string => `( ${fn}; report $? )`;
const one = (setup: string, call: string): Case[] => [{ setup, call }];

const ROWS: Row[] = [
  { name: 'acquire: two arguments', fn: 'product_lock_acquire', cases: one('', plain('product_lock_acquire', 'a b')) },
  { name: 'acquire: PRODUCT_BASE empty', fn: 'product_lock_acquire', cases: one('PRODUCT_BASE=', plain('product_lock_acquire', 'a')) },
  {
    name: 'acquire: label empty / with a newline',
    fn: 'product_lock_acquire',
    cases: [
      { setup: '', call: plain('product_lock_acquire', '""') },
      { setup: "LBL=$(printf 'a\\nb')", call: plain('product_lock_acquire', '"$LBL"') },
    ],
  },
  { name: 'acquire: LOCK_HELD_PATH set', fn: 'product_lock_acquire', cases: one('LOCK_HELD_PATH="$BASE/held"', plain('product_lock_acquire', 'a')) },
  { name: 'release: an argument', fn: 'product_lock_release', cases: one('', plain('product_lock_release', 'x')) },
  { name: 'release: PRODUCT_BASE empty', fn: 'product_lock_release', cases: one('PRODUCT_BASE=', plain('product_lock_release')) },
  { name: 'release: subshell', fn: 'product_lock_release', cases: one('', sub('product_lock_release')) },
  { name: 'recover_only: an argument', fn: 'product_lock_recover_only', cases: one('', plain('product_lock_recover_only', 'x')) },
  { name: 'recover_only: PRODUCT_BASE empty', fn: 'product_lock_recover_only', cases: one('PRODUCT_BASE=', plain('product_lock_recover_only')) },
  {
    name: 'recover_only: LOCK_HELD_PATH set',
    fn: 'product_lock_recover_only',
    cases: one('LOCK_HELD_PATH="$BASE/held"', plain('product_lock_recover_only')),
  },
  { name: 'recover_only: subshell', fn: 'product_lock_recover_only', cases: one('', sub('product_lock_recover_only')) },
];

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function run(row: Case, mode: Mode): { rc: string; result: string; error: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bare-return-4858-'));
  dirs.push(base);
  expect(row.call).not.toContain("'");
  const body =
    mode === 'plain'
      ? row.call
      : `trap '${row.call}' EXIT\nexit ${mode === 'trap-exit-1' ? 1 : 0}`;
  const script = [
    '. "$LIB"',
    'PRODUCT_BASE=$BASE',
    'report() { printf "rc=%s\\nresult=%s\\nerror=%s\\n" "$1" "$PRODUCT_LOCK_RESULT" "$PRODUCT_LOCK_ERROR"; }',
    row.setup,
    body,
  ].join('\n');
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, LIB: LIB_SH, BASE: base },
    timeout: 30_000,
  });
  const field = (k: string): string => (r.stdout.match(new RegExp(`^${k}=(.*)$`, 'm')) ?? [])[1] ?? `<no ${k}: ${r.stderr}>`;
  expect(fs.readdirSync(base)).toEqual([]);
  return { rc: field('rc'), result: field('result'), error: field('error') };
}

type Mode = 'plain' | 'trap-exit-1' | 'trap-exit-0';

function expectRefused(row: Row, mode: Mode): void {
  for (const c of row.cases) {
    const r = run(c, mode);
    expect(r.rc).toBe('2');
    expect(r.result).toBe('rejected');
    expect(r.error.startsWith(`${row.fn}: `)).toBe(true);
  }
}

/** Refusal lines in bash source: `product_lock_reject <function> …; return` (comments as in countBareReturns). */
function countRefusalLines(source: string): number {
  let n = 0;
  for (const raw of source.split('\n')) {
    if (/^\s*#/.test(raw)) continue;
    const line = raw.replace(/\s#.*$/, '');
    if (/(?<![\w-])product_lock_reject\s+product_lock_\w+\s[^;]*;\s*return(?![\w-])/.test(line)) n += 1;
  }
  return n;
}

describe(`#4858 the 11 refusals of product_lock_* (bash: ${BASH_VERSION})`, () => {
  it('the table has one row for each of the 11 refusal lines', () => {
    expect(ROWS).toHaveLength(11);
  });

  it('the table has as many rows as lib.sh has refusal lines', () => {
    expect(countRefusalLines(fs.readFileSync(LIB_SH, 'utf8'))).toBe(ROWS.length);
  });

  it('negative control: a copy of lib.sh with one more refusal line does not match the table', () => {
    const lib = fs.readFileSync(LIB_SH, 'utf8');
    const added = lib.replace(
      /^(\s*)\[ \$# -eq 0 \] \|\| \{ product_lock_reject product_lock_release [^\n]*\n/m,
      (m, indent: string) =>
        `${m}${indent}[ -n "\${X:-}" ] || { product_lock_reject product_lock_release "a new refusal"; return "$?"; }\n`,
    );
    expect(added).not.toBe(lib);
    expect(countRefusalLines(added)).toBe(ROWS.length + 1);
    expect(countRefusalLines(added)).not.toBe(ROWS.length);
  });

  it.each(ROWS)('R2 $name: 2, rejected, error names the function', (row) => {
    expectRefused(row, 'plain');
  });

  it.each(ROWS.flatMap((row) => (['trap-exit-1', 'trap-exit-0'] as const).map((mode) => ({ ...row, mode }))))(
    'R3 $name inside an EXIT trap ($mode): still 2',
    (row) => {
      expectRefused(row, row.mode);
    },
  );
});
