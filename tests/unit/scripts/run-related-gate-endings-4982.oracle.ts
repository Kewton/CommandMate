/**
 * Reference reading of "when may the gate's `--base` ending be exit 0, and what
 * is left of it" (Issue #4982). Written by hand from the goal's §2 and §4; it
 * imports one type and no code.
 *
 *   - exit 0 only when `main` itself decided 0: every group ended, all exit 0,
 *     and each ran exactly its files; plus the two endings that were always 0
 *     (`mode=none`, nothing to run)
 *   - a 1 or 2 `main` decided is not turned into 0 later
 *   - ending before deciding is nonzero with one reason line on stderr; an exit
 *     that is already nonzero stays (an uncaught exception keeps 1, a signal
 *     stays the signal)
 *   - every normal ending keeps its choice, grouping, output and exit
 */

import type { TableRow } from '../../helpers/table-test';

/** The four related tests the fake `vitest/node` returns: one per group. */
export const RELATED_FILES = [
  'tests/unit/rel/a.test.ts',
  'tests/unit/rel/b.test.ts',
  'tests/unit/rel/c.test.ts',
  'tests/unit/rel/d.test.ts',
] as const;

/** Row names: the number first; R, U1 and U2 say `先に赤`, N and L say `対照`. */
export const ENDINGS = {
  R1: 'R1（先に赤）: createVitest の約束が決着しない',
  R2: 'R2（先に赤）: getRelevantTestSpecifications の約束が決着しない',
  R3: 'R3（先に赤）: close の約束が決着しない',
  R4: 'R4（先に赤）: 集めている途中の process.exit(0)',
  R5: 'R5（先に赤）: 集めている途中の引数なしの process.exit()',
  R6: 'R6（先に赤）: vitest/node を読み込んだ瞬間の process.exit(0)',
  R7: 'R7（先に赤）: 組が走っている途中の process.exit(0)',
  R8: 'R8（先に赤）: 例外を別の聞き手が飲み、待つ物が無くなる',
  R9: 'R9（先に赤）: 決着しない約束＋後から足した聞き手が exitCode = 0',
  R10: 'R10（先に赤）: 集合が取れず 2 と決めた後の exit(0)',
  R11: 'R11（先に赤）: 組が落ちて 1 と決めた後の exit(0)',
  R12: 'R12（先に赤）: 組が落ちて 1 と決めた後、聞き手が exitCode = 0',
  R13: 'R13（先に赤）: main が組の途中で投げ、2 と決めた後の exit(0)',
  R14: 'R14（先に赤）: 決める前の process.exit(256)',
  R15: 'R15（先に赤）: 組が落ちて 1 と決めた後、聞き手が exitCode = 256',
  U1: 'U1（先に赤）: 集めている途中の、拾われない例外',
  U2: 'U2（先に赤）: 集めている途中の SIGTERM（vitest と同じ聞き手つき）',
  N1: 'N1（対照）: 4 組とも合格',
  N2: 'N2（対照）: 1 組が不合格、後から足した聞き手が呼ばれる',
  N3: 'N3（対照）: 組は exit 0 だが、報告に 1 ファイル足りない',
  N4: 'N4（対照）: 組は exit 0 だが、報告が無い',
  N5: 'N5（対照）: mode=none（changelog.d だけの差分）',
  N6: 'N6（対照）: 関係する試験が 0 本',
  'N7-missing-base': 'N7（対照）: --base の値が無い',
  'N7-bad-ref': 'N7（対照）: 在りもしない ref',
  'N7-collect-throws': 'N7（対照）: 集める所が投げる',
  N8: 'N8（対照）: 集めている途中の SIGTERM（聞き手の無い時）',
  N9: 'N9（対照）: main が組の途中で投げ、そのまま終わる',
  'L1-listeners-removed': "L1（対照）: removeAllListeners('exit')",
  'L1-really-exit': 'L1（対照）: process.reallyExit(0)',
  'L1-symlink': 'L1（対照）: symlink 越しの絶対パス',
  'L1-listener-exits': 'L1（対照）: 決めた 1 の後、前に並ぶ聞き手の中の process.exit(0)',
} as const;

export type Ending = keyof typeof ENDINGS;

export const NEUTRAL_ENDING: Ending = 'N1';

/** `other` only exists in what the test observed; the oracle never expects it. */
export type ReasonKind = 'none' | 'before' | 'after' | 'other';

export interface Observed {
  /** The number, or the signal name when a signal ended the tool. */
  exit: number | string;
  /** None, before deciding (`ended before every group was judged`), or after deciding. */
  reason: ReasonKind;
  /** How many reason lines stderr got. */
  reasonLines: number;
  /** The `<n>` of `decided exit=<n>, then something else ended it with 0`, or null without that line. */
  decided: number | null;
  /** How many times the fake `.bin/vitest` was called. */
  calls: number;
  /** Every file handed to the fake `.bin/vitest`, sorted. */
  files: string[];
  /** The fake right wrote its mark on stderr (the row's target and the late listener's mark). */
  mark: boolean;
}

const ALL_FILES = [...RELATED_FILES].sort();

const noCalls = (mark: boolean): Pick<Observed, 'calls' | 'files' | 'mark'> => ({
  calls: 0,
  files: [],
  mark,
});

const fourCalls = (mark: boolean): Pick<Observed, 'calls' | 'files' | 'mark'> => ({
  calls: 4,
  files: [...ALL_FILES],
  mark,
});

export function endingOracle(row: TableRow): Observed {
  const ending = row.ending as Ending;
  switch (ending) {
    // Ended before deciding: nonzero and one `ended before` line.
    case 'R1':
    case 'R2':
    case 'R3':
    case 'R4':
    case 'R5':
    case 'R6':
    case 'R8':
    case 'R9':
      return { exit: 2, reason: 'before', reasonLines: 1, decided: null, ...noCalls(false) };
    // A group was running when it exited 0: the fake was called 4 times and marked stderr.
    case 'R7':
      return { exit: 2, reason: 'before', reasonLines: 1, decided: null, ...fourCalls(true) };
    // Decided 2 and then something else called exit(0): 2 stays and says why.
    case 'R10':
      return { exit: 2, reason: 'after', reasonLines: 1, decided: 2, ...noCalls(true) };
    // Decided 1 and then something else called exit(0): 1 stays and says why.
    case 'R11':
    case 'R12':
      return { exit: 1, reason: 'after', reasonLines: 1, decided: 1, ...fourCalls(true) };
    // Decided 2 after main threw midway, then something else called exit(0).
    case 'R13':
      return { exit: 2, reason: 'after', reasonLines: 1, decided: 2, ...fourCalls(true) };
    // process.exit(256) is truncated to 0 at the OS: before deciding it ends as 2 with the before line.
    case 'R14':
      return { exit: 2, reason: 'before', reasonLines: 1, decided: null, ...noCalls(false) };
    // Decided 1 and a listener set exitCode = 256 (also 0 at the OS): 1 stays with the after line.
    case 'R15':
      return { exit: 1, reason: 'after', reasonLines: 1, decided: 1, ...fourCalls(true) };
    // An uncaught exception keeps its 1 and gains one reason line.
    case 'U1':
      return { exit: 1, reason: 'before', reasonLines: 1, decided: null, ...noCalls(false) };
    // With vitest's cleanup listener a SIGTERM sets exitCode 143 and exits: 143 stays with one before line.
    case 'U2':
      return { exit: 143, reason: 'before', reasonLines: 1, decided: null, ...noCalls(false) };
    // Controls: every normal ending keeps its old exit and output.
    case 'N1':
      return { exit: 0, reason: 'none', reasonLines: 0, decided: null, ...fourCalls(false) };
    case 'N2':
      return { exit: 1, reason: 'none', reasonLines: 0, decided: null, ...fourCalls(true) };
    case 'N3':
    case 'N4':
      return { exit: 1, reason: 'none', reasonLines: 0, decided: null, ...fourCalls(false) };
    case 'N5':
    case 'N6':
      return { exit: 0, reason: 'none', reasonLines: 0, decided: null, ...noCalls(false) };
    case 'N7-missing-base':
    case 'N7-bad-ref':
    case 'N7-collect-throws':
      return { exit: 2, reason: 'none', reasonLines: 0, decided: null, ...noCalls(false) };
    // With no signal listener a signal stays the signal and no reason line is written.
    // Real vitest installs cleanup listeners, so its ending is U2 instead.
    case 'N8':
      return { exit: 'SIGTERM', reason: 'none', reasonLines: 0, decided: null, ...noCalls(false) };
    // main throws midway and ends as it did: 2, no reason line, the error printed.
    case 'N9':
      return { exit: 2, reason: 'none', reasonLines: 0, decided: null, ...fourCalls(true) };
    // Limits this issue does not close: still exit 0, no reason line, no call.
    case 'L1-listeners-removed':
    case 'L1-really-exit':
    case 'L1-symlink':
      return { exit: 0, reason: 'none', reasonLines: 0, decided: null, ...noCalls(false) };
    // An earlier exit listener calls process.exit(0) after the decided 1: it cuts the watch, still 0.
    case 'L1-listener-exits':
      return { exit: 0, reason: 'none', reasonLines: 0, decided: null, ...fourCalls(true) };
    default:
      throw new Error(`unknown ending: ${String(ending)}`);
  }
}
