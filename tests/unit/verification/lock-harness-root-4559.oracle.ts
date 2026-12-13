/**
 * #4559 PR-3a — the oracle of lock-harness-root-4559.test.ts (table 1 of the brief: the option × implementation ×
 * the env before the call × how the take ends). Written by hand from the design (C15 decision 5, with the PM's
 * disposition of 12-07: an option `rootEnv` of the harness's `take` sets the env's CM_VERIFY_LOCK_ROOT to its
 * `root` for the JS / TS implementations, as bash has it in its child's env; without the option `take` is as it
 * was), never from the harness or the product: this file imports nothing.
 *
 * Every value is a shape with placeholders the test fills in, compared as text:
 *   <root>    the `root` passed to take          <inner>  the root of the nested take
 *   <name>    the lock's name                    <before> the env's value before the call ('<unset>' for none)
 *   <outer>   the machine-lock root the env named before the call (the setup's pid root, another
 *             directory, or <HOME>/.commandmate/locks of the private HOME when it was unset)
 */

export type OracleImpl = 'bash' | 'ts' | 'sync';
/** The env's CM_VERIFY_LOCK_ROOT before the call: tests/setup.ts's pid root, unset, another directory. */
export type Before = 'setup' | 'unset' | 'other';
/**
 * How the take ends — counted from take's branches: (bash) the child's answer; (ts / sync) acquired and
 * released, not acquired (held by another / an unknown), the acquisition's throw (caught: `error`),
 * between's throw (inside the same try: `error`), keep's early return, and a take nested in between.
 * `eacces`: a root that cannot be written (the case of lock-extract-rmdir-4288's REAL failure row).
 */
export type Exit = 'released' | 'refused' | 'unknown' | 'acquire-throw' | 'between-throw' | 'keep' | 'nested' | 'eacces';

/** The place of the lock's generations after the take ('none': nothing named *.gen under <root>). */
export type GenPlace = '<root>/<name>.gen' | 'none';

export interface Expected {
  /** The result's shape (heldBy / unknown / error as text with placeholders; null for none). */
  result: { acquired: boolean; release: 'released' | 'kept' | null; heldBy: string | null; unknown: string | null; error: string | null };
  /** CM_VERIFY_LOCK_ROOT at every call of the fault seam during the acquisition ('n/a': bash, a child). */
  inFault: '<root>' | '<before>' | 'n/a';
  /** CM_VERIFY_LOCK_ROOT inside between.fn (after the acquisition, before the release); 'not-called' when it is not run. */
  inBetween: '<root>' | '<before>' | 'not-called' | 'n/a';
  /** Nested only: inside the inner take's between, then back in the outer between after the inner returned. */
  nested?: { inInner: '<inner>'; afterInner: '<root>' };
  /** After the take: the env as before ('<before>': the same value, or still absent when it was unset). */
  after: '<before>';
  /** The whole process.env after the take equals the one before (keys and values). */
  wholeEnvSame: true;
  /** Where the generations are (only for the ends that took the lock; null: not looked at). */
  gen: GenPlace | null;
  /**
   * Entries added under <outer>/by-path by the take: 'none' (the chain is the root's own), 'one-chain' (the
   * lock's chain is there, as without the option: `<32 hex>.gen` and its `.gen.tmp`), null: not looked at.
   */
  outerByPath: 'none' | 'one-chain' | null;
}

export interface Row {
  id: string;
  /** The harness option under test: true (`rootEnv: true`), false (not passed: the default). */
  rootEnv: boolean;
  /** With rootEnv false: pass `rootEnv: false` explicitly (the same answer as not passing it). */
  passFalse?: true;
  impl: OracleImpl;
  before: Before;
  exit: Exit;
  expect: Expected;
}

const BEFORES: Before[] = ['setup', 'unset', 'other'];

const released = { acquired: true, release: 'released', heldBy: null, unknown: null, error: null } as const;
const kept = { acquired: true, release: null, heldBy: null, unknown: null, error: null } as const;
const refused = { acquired: false, release: null, heldBy: 'pid-of-this-process', unknown: null, error: null } as const;

/** The JS / TS rows with `rootEnv: true` (ts and sync have the same rows: the harness's two in-process branches). */
const jsRows = (impl: 'ts' | 'sync', before: Before): Row[] => {
  const base = { after: '<before>', wholeEnvSame: true, outerByPath: 'none' } as const;
  const row = (exit: Exit, expect: Expected): Row => ({ id: `rootEnv/${impl}/${before}/${exit}`, rootEnv: true, impl, before, exit, expect });
  return [
    row('released', { ...base, result: released, inFault: '<root>', inBetween: '<root>', gen: '<root>/<name>.gen' }),
    row('refused', { ...base, result: refused, inFault: '<root>', inBetween: 'not-called', gen: null }),
    // fault gen-root-mkdir=EIO: the unknown names the machine-lock root the core resolved from the env.
    row('unknown', {
      ...base,
      result: { acquired: false, release: null, heldBy: 'unknown gen-root-mkdir <root> EIO', unknown: 'point=gen-root-mkdir path=<root> errno=EIO', error: null },
      inFault: '<root>',
      inBetween: 'not-called',
      gen: null,
    }),
    // fault mkdir-lock=EIO: the acquisition throws; take answers the error.
    row('acquire-throw', {
      ...base,
      result: { acquired: false, release: null, heldBy: null, unknown: null, error: 'machine-lock-unknown point=mkdir-lock path=<root>/<name>.lock errno=EIO' },
      inFault: '<root>',
      inBetween: 'not-called',
      gen: null,
    }),
    // between.fn throws after the acquisition: take's try answers it as `error` (the harness as it is).
    row('between-throw', {
      ...base,
      result: { acquired: false, release: null, heldBy: null, unknown: null, error: 'between threw (4559)' },
      inFault: '<root>',
      inBetween: '<root>',
      gen: '<root>/<name>.gen',
    }),
    row('keep', { ...base, result: kept, inFault: '<root>', inBetween: '<root>', gen: '<root>/<name>.gen' }),
    row('nested', { ...base, result: released, inFault: '<root>', inBetween: '<root>', nested: { inInner: '<inner>', afterInner: '<root>' }, gen: '<root>/<name>.gen' }),
  ];
};

/**
 * The default (no `rootEnv`, S12): take as before the option — the env untouched during the take, the chain
 * of a lock under <root> in <outer>/by-path, and a root that cannot be written answers reclaim-rmdir EACCES
 * (lock-extract-rmdir-4288's row), not the generation's mkdir.
 */
const defaultRows = (impl: 'ts' | 'sync', before: Before): Row[] => {
  const base = { after: '<before>', wholeEnvSame: true } as const;
  const row = (exit: Exit, expect: Expected): Row => ({ id: `default/${impl}/${before}/${exit}`, rootEnv: false, impl, before, exit, expect });
  return [
    row('released', { ...base, result: released, inFault: '<before>', inBetween: '<before>', gen: 'none', outerByPath: 'one-chain' }),
    row('eacces', {
      ...base,
      result: { acquired: false, release: null, heldBy: 'restore pending: <root>/<name>.lock.gone-111-1', unknown: 'point=reclaim-rmdir path=<root>/<name>.lock errno=EACCES', error: null },
      inFault: '<before>',
      inBetween: 'not-called',
      gen: null,
      outerByPath: null,
    }),
  ];
};

/** bash: the env is the child's (verify-run.sh's section); the parent's process.env is not touched. Since #4559 PR-3b bash
 * takes its generation in the env's root: <root>/<name>.gen after a take that acquired (released or kept). */
const bashRows = (before: Before): Row[] => {
  const base = { inFault: 'n/a', inBetween: 'n/a', after: '<before>', wholeEnvSame: true, outerByPath: 'none' } as const;
  const row = (exit: Exit, expect: Expected): Row => ({ id: `rootEnv/bash/${before}/${exit}`, rootEnv: true, impl: 'bash', before, exit, expect });
  return [row('released', { ...base, result: released, gen: '<root>/<name>.gen' }), row('refused', { ...base, result: refused, gen: null }), row('keep', { ...base, result: kept, gen: '<root>/<name>.gen' })];
};

const DEFAULT_BEFORES: Before[] = ['setup', 'other'];

/** `rootEnv: false` passed explicitly (review A-P3-1): the default's rows, the same answer. */
const explicitFalseRows = (impl: 'ts' | 'sync'): Row[] =>
  defaultRows(impl, 'setup').map((r) => ({ ...r, id: r.id.replace(/^default\//, 'explicit-false/'), passFalse: true }));

export const ROWS: Row[] = [
  ...BEFORES.flatMap((b) => jsRows('ts', b)),
  ...BEFORES.flatMap((b) => jsRows('sync', b)),
  ...BEFORES.flatMap(bashRows),
  ...DEFAULT_BEFORES.flatMap((b) => defaultRows('ts', b)),
  ...DEFAULT_BEFORES.flatMap((b) => defaultRows('sync', b)),
  ...explicitFalseRows('ts'),
  ...explicitFalseRows('sync'),
];

/** Counted by hand: rootEnv ts 3 × 7 + sync 3 × 7 + bash 3 × 3, default ts 2 × 2 + sync 2 × 2, explicit false 2 × 2. */
export const ROW_COUNT = 63;
