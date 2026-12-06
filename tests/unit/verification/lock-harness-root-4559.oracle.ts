/**
 * #4559 PR-3a — the oracle of lock-harness-root-4559.test.ts (table 1 of the brief: implementation × the
 * env before the call × how the take ends). Written by hand from the design (C15 decision 5: the harness's
 * `take` sets the env's CM_VERIFY_LOCK_ROOT to its `root` for the JS / TS implementations too, as bash has
 * it in its child's env), never from the harness or the product: this file imports nothing.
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
 */
export type Exit = 'released' | 'refused' | 'unknown' | 'acquire-throw' | 'between-throw' | 'keep' | 'nested';

/** The place of the lock's generations after the take ('none': nothing named <name>.gen under <root>). */
export type GenPlace = '<root>/<name>.gen' | 'none';

export interface Expected {
  /** The result's shape (heldBy / unknown / error as text with placeholders; null for none). */
  result: { acquired: boolean; release: 'released' | 'kept' | null; heldBy: 'pid-of-this-process' | null; unknown: string | null; error: string | null };
  /** CM_VERIFY_LOCK_ROOT at every call of the fault seam during the acquisition ('n/a': bash, a child). */
  inFault: '<root>' | 'n/a';
  /** CM_VERIFY_LOCK_ROOT inside between.fn (after the acquisition, before the release); 'not-called' when it is not run. */
  inBetween: '<root>' | 'not-called' | 'n/a';
  /** Nested only: inside the inner take's between, then back in the outer between after the inner returned. */
  nested?: { inInner: '<inner>'; afterInner: '<root>' };
  /** After the take: the env as before ('<before>': the same value, or still absent when it was unset). */
  after: '<before>';
  /** The whole process.env after the take equals the one before (keys and values). */
  wholeEnvSame: true;
  /** Where the generations are (only for the ends that took the lock; null: not looked at). */
  gen: GenPlace | null;
  /** Entries added under <outer>/by-path by the take: none (the chain is the root's own). */
  outerByPathAdded: readonly [];
}

export interface Row {
  id: string;
  impl: OracleImpl;
  before: Before;
  exit: Exit;
  expect: Expected;
}

const BEFORES: Before[] = ['setup', 'unset', 'other'];

const released = { acquired: true, release: 'released', heldBy: null, unknown: null, error: null } as const;
const kept = { acquired: true, release: null, heldBy: null, unknown: null, error: null } as const;
const refused = { acquired: false, release: null, heldBy: 'pid-of-this-process', unknown: null, error: null } as const;

/** The JS / TS rows (ts and sync have the same rows: the harness's two in-process branches). */
const jsRows = (impl: 'ts' | 'sync', before: Before): Row[] => {
  const base = { after: '<before>', wholeEnvSame: true, outerByPathAdded: [] } as const;
  return [
    { id: `${impl}/${before}/released`, impl, before, exit: 'released', expect: { ...base, result: released, inFault: '<root>', inBetween: '<root>', gen: '<root>/<name>.gen' } },
    { id: `${impl}/${before}/refused`, impl, before, exit: 'refused', expect: { ...base, result: refused, inFault: '<root>', inBetween: 'not-called', gen: null } },
    {
      // fault gen-root-mkdir=EIO: the unknown names the machine-lock root the core resolved from the env.
      id: `${impl}/${before}/unknown`,
      impl,
      before,
      exit: 'unknown',
      expect: {
        ...base,
        result: { acquired: false, release: null, heldBy: null, unknown: 'point=gen-root-mkdir path=<root> errno=EIO', error: null },
        inFault: '<root>',
        inBetween: 'not-called',
        gen: null,
      },
    },
    {
      // fault mkdir-lock=EIO: the acquisition throws; take answers the error.
      id: `${impl}/${before}/acquire-throw`,
      impl,
      before,
      exit: 'acquire-throw',
      expect: {
        ...base,
        result: { acquired: false, release: null, heldBy: null, unknown: null, error: 'machine-lock-unknown point=mkdir-lock path=<root>/<name>.lock errno=EIO' },
        inFault: '<root>',
        inBetween: 'not-called',
        gen: null,
      },
    },
    {
      // between.fn throws after the acquisition: take's try answers it as `error` (the harness as it is).
      id: `${impl}/${before}/between-throw`,
      impl,
      before,
      exit: 'between-throw',
      expect: { ...base, result: { acquired: false, release: null, heldBy: null, unknown: null, error: 'between threw (4559)' }, inFault: '<root>', inBetween: '<root>', gen: '<root>/<name>.gen' },
    },
    { id: `${impl}/${before}/keep`, impl, before, exit: 'keep', expect: { ...base, result: kept, inFault: '<root>', inBetween: '<root>', gen: '<root>/<name>.gen' } },
    {
      id: `${impl}/${before}/nested`,
      impl,
      before,
      exit: 'nested',
      expect: { ...base, result: released, inFault: '<root>', inBetween: '<root>', nested: { inInner: '<inner>', afterInner: '<root>' }, gen: '<root>/<name>.gen' },
    },
  ];
};

/** bash: the env is the child's (verify-run.sh's section); the parent's process.env is not touched, no chain yet. */
const bashRows = (before: Before): Row[] => {
  const base = { inFault: 'n/a', inBetween: 'n/a', after: '<before>', wholeEnvSame: true, outerByPathAdded: [] } as const;
  return [
    { id: `bash/${before}/released`, impl: 'bash', before, exit: 'released', expect: { ...base, result: released, gen: 'none' } },
    { id: `bash/${before}/refused`, impl: 'bash', before, exit: 'refused', expect: { ...base, result: refused, gen: null } },
    { id: `bash/${before}/keep`, impl: 'bash', before, exit: 'keep', expect: { ...base, result: kept, gen: 'none' } },
  ];
};

export const ROWS: Row[] = [...BEFORES.flatMap((b) => jsRows('ts', b)), ...BEFORES.flatMap((b) => jsRows('sync', b)), ...BEFORES.flatMap(bashRows)];

/** Counted by hand: ts 3 × 7 + sync 3 × 7 + bash 3 × 3. */
export const ROW_COUNT = 51;
