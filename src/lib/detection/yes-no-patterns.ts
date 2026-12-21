/**
 * The five spellings a yes/no confirmation is recognised by.
 *
 * One table with two readers: `prompt-detector.ts` finds the question with it,
 * and `tools/live-region.ts` asks whether one is drawn under the input box
 * (Issue #4921). A leaf on purpose — it imports nothing, so both can read it
 * without an import cycle.
 */

/** One spelling: how a row ending in it is matched, and what it defaults to. */
export interface YesNoSpelling {
  /** Capture group 1 is the question text. */
  readonly regex: RegExp;
  /** 'yes', 'no', or undefined (no default). */
  readonly defaultOption?: 'yes' | 'no';
  /** `Approve?` builds its question differently (Issue #3881, review N1). */
  readonly approve: boolean;
}

/** In tie-break order; see `findYesNoCandidates` in `prompt-detector.ts`. */
export const YES_NO_SPELLINGS: readonly YesNoSpelling[] = [
  // (y/n) - no default
  { regex: /^(.+)\s+\(y\/n\)\s*$/m, approve: false },
  // [y/N] - default no
  { regex: /^(.+)\s+\[y\/N\]\s*$/m, defaultOption: 'no', approve: false },
  // [Y/n] - default yes
  { regex: /^(.+)\s+\[Y\/n\]\s*$/m, defaultOption: 'yes', approve: false },
  // (yes/no) - no default
  { regex: /^(.+)\s+\(yes\/no\)\s*$/m, approve: false },
  // `Approve?` on its own line or at the end of one
  { regex: /^(.*?)Approve\?\s*$/m, approve: true },
];

/**
 * Every match of every spelling in `text`, spelling by spelling.
 *
 * `\s` crosses rows, so a match can start a row above its spelling and end on
 * the blank rows under it.
 */
export function matchYesNoSpellings(text: string): { spelling: YesNoSpelling; order: number; match: RegExpMatchArray }[] {
  return YES_NO_SPELLINGS.flatMap((spelling, order) =>
    [...text.matchAll(new RegExp(spelling.regex.source, `${spelling.regex.flags}g`))]
      .map(match => ({ spelling, order, match })),
  );
}
