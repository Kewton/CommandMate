/**
 * The lengths the CLI's help states (Issue #4421): a copy of `MEM_LIMITS` (`src/lib/mem/validate.ts`),
 * which the CLI build cannot import (it uses path aliases and `fs`). The server is the judge; a unit
 * test (`tests/unit/cli/commands/mem-refusal-hints-4421.test.ts`) fails when the two differ.
 */
export const MEM_HELP_LIMITS = {
  /** `mem now <text>`, in characters (code points). */
  nowText: 100,
  /** `mem add --text` / `--stdin` (and update of an item other than now), in characters. */
  text: 1000,
} as const;
