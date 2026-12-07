/**
 * #4559 PR-3a2 B — a ticket not taken because the queue's listing failed is named (design
 * docs/design/verify-lock-holder-group-4288.md §: "予算が尽きたら … 何が不明だったかを出す", the `list-queue` row:
 * 札が無いと読まない). Before the fix the poll that took no ticket listed the queue again only to say why
 * (`readQueue` after `takeTicket` returned null): a failure that was there once (EIO on the first listing only) was
 * gone by the second listing, and the answer named nothing — the acquisition (and D5 / D6 as the head) ended without
 * its unknown. A failure that stays (every listing) was named before and is named after: only the transient one was
 * lost.
 *
 * Rows: { acquireMachineLockSync, recoverIfDead (asHead's own takeTicket caller) } × { transient: list-queue#1=EIO,
 * lasting: list-queue=EIO on every reach }. Each row on an empty root under os.tmpdir(), the budget 0 (one poll).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import * as lockSync from '../../../scripts/orchestrate/machine-lock-sync.mjs';

const CORE = path.resolve(__dirname, '../../../scripts/orchestrate/machine-lock-sync.mjs');

const ENV_KEY = 'CM_VERIFY_LOCK_ROOT';
const roots: string[] = [];

afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function withRoot<T>(root: string, fn: () => T): T {
  const was = process.env[ENV_KEY];
  process.env[ENV_KEY] = root;
  try {
    return fn();
  } finally {
    if (was === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = was;
  }
}

type Fn = 'acquireMachineLockSync' | 'recoverIfDead';
type Kind = 'transient' | 'lasting';

const ROWS: { fn: Fn; kind: Kind }[] = (['acquireMachineLockSync', 'recoverIfDead'] as Fn[]).flatMap((fn) => (['transient', 'lasting'] as Kind[]).map((kind) => ({ fn, kind })));

describe('#4559 PR-3a2 B: the queue listing that kept the ticket is named, never listed again to say why', () => {
  it.each(ROWS)('$fn, list-queue EIO $kind: not taken, unknown list-queue EIO, warned with the point and errno', ({ fn, kind }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-list-unknown-4559-'));
    roots.push(root);
    const lockPath = path.join(root, 'x.lock');
    const queue = lockSync.queueDirOfPath(lockPath);
    const reached: number[] = [];
    const fault = (point: string, _target: string, count: number): string | undefined => {
      if (point !== 'list-queue') return undefined;
      reached.push(count);
      return kind === 'lasting' || count === 1 ? 'EIO' : undefined;
    };
    const warnings: string[] = [];
    const warn = (line: string): void => {
      warnings.push(line);
    };
    const r = withRoot(root, () =>
      fn === 'acquireMachineLockSync'
        ? lockSync.acquireMachineLockSync('x', { root, timeoutMs: 0, warn, hooks: { fault } })
        : lockSync.recoverIfDead(lockPath, { timeoutMs: 0, warn, hooks: { fault } }),
    ) as { acquired?: boolean; result?: string; unknown?: { point: string; path: string; code: string } };
    expect(reached[0], 'the first listing is the one that failed').toBe(1);
    if (fn === 'acquireMachineLockSync') expect(r.acquired).toBe(false);
    else expect(r.result).toBe('not-head');
    expect(r.unknown ?? null).toEqual({ point: 'list-queue', path: queue, code: 'EIO' });
    if (fn === 'acquireMachineLockSync') expect(warnings).toContain(`machine-lock-unknown point=list-queue path=${queue} errno=EIO`);
    expect(fs.existsSync(lockPath), 'nothing taken').toBe(false);
  });
});

/**
 * #4559 PR-3a2 依頼 3 (the leader's diff mutants, M14): the listing AFTER the link (the check that the ticket is not
 * late) is the one that failed — every try's first listing passes, every try's listing after its link fails (EIO), so
 * every ticket is withdrawn and none is taken this poll. That failure is the reason the ticket was not taken and is
 * named like the first listing's. The self-test runs the same row on a copy of the core with M14 applied (the
 * after-link listing's `why` dropped): it names nothing there — the row is red on that copy.
 */
type Core = typeof lockSync;
type Answer = { acquired?: boolean; result?: string; unknown?: { point: string; path: string; code: string } };

/** A copy of the core with `from` (there once) replaced by `to`, under a fresh directory of os.tmpdir(). */
async function mutated(from: string, to: string): Promise<Core> {
  const source = fs.readFileSync(CORE, 'utf8');
  expect(source.split(from).length - 1, `the mutant's line is in the core once: ${from}`).toBe(1);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-list-unknown-4559-copy-'));
  roots.push(dir);
  const file = path.join(dir, 'machine-lock-sync.mjs');
  fs.writeFileSync(file, source.replace(from, to));
  return (await import(/* @vite-ignore */ pathToFileURL(file).href)) as Core;
}

const M14: [string, string] = ['const after = ticketNumbers(queueDir, env.obs, why);', 'const after = ticketNumbers(queueDir, env.obs);'];

/** One poll whose every listing after a link fails (the even reaches of list-queue: each try lists, links, lists). */
function afterLinkFails(m: Core, fn: Fn): { r: Answer; queue: string; warnings: string[]; lockPath: string; failed: number } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-list-unknown-4559-'));
  roots.push(root);
  const lockPath = path.join(root, 'x.lock');
  const queue = m.queueDirOfPath(lockPath);
  let reach = 0;
  let failed = 0;
  const fault = (point: string): string | undefined => {
    if (point !== 'list-queue') return undefined;
    reach += 1;
    if (reach % 2 === 1) return undefined;
    failed += 1;
    return 'EIO';
  };
  const warnings: string[] = [];
  const warn = (line: string): void => {
    warnings.push(line);
  };
  const r = withRoot(root, () =>
    fn === 'acquireMachineLockSync'
      ? m.acquireMachineLockSync('x', { root, timeoutMs: 0, warn, hooks: { fault } })
      : m.recoverIfDead(lockPath, { timeoutMs: 0, warn, hooks: { fault } }),
  ) as Answer;
  return { r, queue, warnings, lockPath, failed };
}

describe('#4559 PR-3a2 (M14): the listing after the link that failed is named too', () => {
  it.each(['acquireMachineLockSync', 'recoverIfDead'] as Fn[])('%s, every listing after a link EIO: not taken, unknown list-queue EIO, warned', (fn) => {
    const { r, queue, warnings, lockPath, failed } = afterLinkFails(lockSync, fn);
    expect(failed, 'the after-link listing was reached and failed').toBeGreaterThan(0);
    if (fn === 'acquireMachineLockSync') expect(r.acquired).toBe(false);
    else expect(r.result).toBe('not-head');
    expect(r.unknown ?? null).toEqual({ point: 'list-queue', path: queue, code: 'EIO' });
    if (fn === 'acquireMachineLockSync') expect(warnings).toContain(`machine-lock-unknown point=list-queue path=${queue} errno=EIO`);
    expect(fs.existsSync(lockPath), 'nothing taken').toBe(false);
  });

  it.each(['acquireMachineLockSync', 'recoverIfDead'] as Fn[])('self-test: %s on a copy with M14 (the after-link listing\'s why dropped) names nothing — the row above is red there', async (fn) => {
    const m = await mutated(...M14);
    const { r, failed } = afterLinkFails(m, fn);
    expect(failed).toBeGreaterThan(0);
    expect(r.unknown ?? null).toBeNull();
  });
});
