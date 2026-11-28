/**
 * The environment a test gives an orchestrate tool it starts as a child (Issue #4544 PR-c).
 *
 * A tool started with `spawnSync` / `spawn` is its own `isMain`, so it takes the real wait of
 * `scripts/orchestrate/heavy-runs.mjs`. Inside vitest that wait counts the sibling workers
 * (`node …vitest…`) and any heavy run a test left in a temp directory, and it waits on them with
 * no ceiling: #4651's acceptance watched the real `heavy-runs.mjs wait` count a fake `next build`
 * a test had started and wait about 16 s. `CM_HEAVY_RUNS_NO_WAIT=1` makes the real entries skip
 * that wait (only `heavyWaiter()` and `heavy-runs.mjs`'s own `wait` read it); any other value, and
 * no value at all, waits as before.
 *
 * The mark is for a test's child only: a request or a person must never set it, or a child that is
 * not a test would walk into a heavy run beside the machine's. So every test that starts one of the
 * five tools passes through here, and a negative control that must prove the child still waits
 * says so with `noWait`: `null` removes the mark (a mark inherited from the shell that started the
 * suite would otherwise make that child skip too, and the control would pass for the wrong reason),
 * and any other string is set as it is (a value that is not exactly `1`).
 */

/** The one env the product reads. Named here so a test and the product cannot drift apart silently. */
export const NO_WAIT_ENV = 'CM_HEAVY_RUNS_NO_WAIT';

export interface ToolChildEnvOptions {
  /**
   * The value of {@link NO_WAIT_ENV}: `'1'` (the default) makes the child skip the wait, `null`
   * removes the mark so the child waits, and any other string is set as given.
   */
  noWait?: string | null;
  /** Other names to remove from the copy (`delete` on a local copy, not on the caller's object). */
  omit?: readonly string[];
}

/**
 * `env` marked so a tool child does not wait on heavy runs.
 *
 * @param env the environment to copy (defaults to this process's)
 * @param options see {@link ToolChildEnvOptions}
 * @returns a copy of `env`; the caller's object is never changed
 */
export function toolChildEnv(
  env: NodeJS.ProcessEnv = process.env,
  { noWait = '1', omit = [] }: ToolChildEnvOptions = {},
): NodeJS.ProcessEnv {
  const out = { ...env };
  if (noWait === null) delete out[NO_WAIT_ENV];
  else out[NO_WAIT_ENV] = noWait;
  for (const name of omit) delete out[name];
  return out;
}
