/**
 * Reference reading of "which tests name a changed file, and which of the two list mouths puts them in"
 * (Issue #5076 ②). Written by hand from the plan; it imports one type and no code.
 *
 *   - a test whose own text holds the path of a changed file is in both lists
 *   - its own text holding only the parent directory: `--list-selfcheck` only (`--list-first` stays short)
 *   - a test that reaches, by imports inside tests/, a file whose text holds the path is in both lists
 *   - through helpers the path is the only word: a helper holding just the parent directory names nothing
 *   - a file nothing imports names nothing
 *   - a helper holding only the name of the file, without its directory, names nothing
 *   - edited, deleted, renamed (the old path and the new one) and added files are all "changed"
 */

import type { TableRow } from '../../helpers/table-test';

/** The one file the reach table changes. Its parent directory is `scripts/product`. */
export const TARGET = 'scripts/product/lib.sh';

/** How a test gets from its own file to the words `TARGET`, and the fixture test that does it. */
export const REACHES = {
  'own-path': 'tests/unit/reach/own-path.test.ts',
  'own-parent': 'tests/unit/reach/own-parent.test.ts',
  'one-hop': 'tests/unit/reach/one-hop.test.ts',
  'two-hops': 'tests/unit/reach/two-hops.test.ts',
  alias: 'tests/unit/reach/alias.test.ts',
  dynamic: 'tests/unit/reach/dynamic.test.ts',
  cycle: 'tests/unit/reach/cycle.test.ts',
  'helper-parent': 'tests/unit/reach/helper-parent.test.ts',
  'name-only': 'tests/unit/reach/name-only.test.ts',
  'not-imported': 'tests/unit/reach/not-imported.test.ts',
  nothing: 'tests/unit/reach/nothing.test.ts',
} as const;
export type Reach = keyof typeof REACHES;

/** `renamed`: TARGET is the old name of the rename. `renamed-to`: TARGET is the new one. */
export const CHANGES = ['untouched', 'edited', 'deleted', 'renamed', 'added', 'renamed-to'] as const;
export type Change = (typeof CHANGES)[number];

export const MOUTHS = ['first', 'selfcheck'] as const;
export type Mouth = (typeof MOUTHS)[number];

export interface Reached {
  exit: number;
  listed: boolean;
}

const THROUGH_HELPERS: readonly Reach[] = ['one-hop', 'two-hops', 'alias', 'dynamic', 'cycle'];

export function reachOracle(row: TableRow): Reached {
  const reach = row.reach as Reach;
  const listed =
    row.change !== 'untouched' &&
    (reach === 'own-path' || THROUGH_HELPERS.includes(reach) || (reach === 'own-parent' && row.mouth === 'selfcheck'));
  return { exit: 0, listed };
}

export const GUARD = 'tests/unit/guards/rule.test.ts';
export const WALKER = 'tests/unit/walk/walker.test.ts';
export const LAST_LINE = 'tests/unit/docs';

/** `--list-selfcheck` on the reach fixture with `TARGET` edited, as the tool answered before this change. */
export const OLD_SELFCHECK_LIST: readonly string[] = [GUARD, REACHES['own-parent'], REACHES['own-path'], WALKER];

/** What the change adds to that list: the tests that get to the path only through a helper. */
export const VIA_ADDED: readonly string[] = THROUGH_HELPERS.map((reach) => REACHES[reach]);

/** The gate's set on the same diff: its text-scan tests, and nothing that only a helper leads to. */
export const GATE_SET: readonly string[] = [REACHES['own-parent'], REACHES['own-path']];

/** The second diff of the fixture: one of everything `--list-first` is the union of. */
export const UNION = {
  file: 'scripts/union/thing.sh',
  /** Tests of the diff that are still there. The guard is one of them, and is listed once. */
  changed: ['tests/unit/union/changed.test.ts', 'tests/unit/union/changed-view.test.tsx', GUARD],
  /** Deleted by the diff: in no list. */
  gone: 'tests/unit/union/gone.test.ts',
  /** A changed test outside tests/unit: in no list. */
  outside: 'tests/integration/other.test.ts',
  /** Holds the path in its own text and reads nothing, so it is no text-scan test. */
  named: 'tests/unit/union/own.test.ts',
  via: 'tests/unit/union/via.test.ts',
} as const;

export const UNION_LIST: readonly string[] = [
  GUARD,
  'tests/unit/union/changed-view.test.tsx',
  'tests/unit/union/changed.test.ts',
  UNION.named,
  UNION.via,
  WALKER,
];

/** The counts of the summary line for the union diff. `via`: listed only because of a helper. */
export const UNION_COUNTS = 'changed=3 guards=1 walk=1 named=1 via=1 files=6';

/** One way of writing an import, the file it should lead to, and whether the walk follows it. */
export interface ImportForm {
  label: string;
  statement: string;
  /** Path of the file that holds `TARGET`, from the root; null when nothing is written there. */
  holder: string | null;
  followed: boolean;
}

/** The test of each form lives in tests/unit/forms/. */
export const IMPORT_FORMS: readonly ImportForm[] = [
  { label: 'no extension', statement: "import { x } from './h/plain';", holder: 'tests/unit/forms/h/plain.ts', followed: true },
  { label: 'a .tsx with no extension', statement: "import { x } from './h/view';", holder: 'tests/unit/forms/h/view.tsx', followed: true },
  { label: '.js written for a .ts', statement: "import { x } from './h/named.js';", holder: 'tests/unit/forms/h/named.ts', followed: true },
  { label: 'a directory and its index', statement: "import { x } from './h/dir';", holder: 'tests/unit/forms/h/dir/index.ts', followed: true },
  { label: 'a side-effect import', statement: "import './h/side';", holder: 'tests/unit/forms/h/side.ts', followed: true },
  { label: 'require', statement: "const x = require('./h/required');", holder: 'tests/unit/forms/h/required.ts', followed: true },
  { label: 'vi.importActual', statement: "const x = await vi.importActual('./h/actual');", holder: 'tests/unit/forms/h/actual.ts', followed: true },
  { label: 'a type-only import', statement: "import type { T } from './h/types';", holder: 'tests/unit/forms/h/types.ts', followed: true },
  { label: 'export from', statement: "export { x } from './h/again';", holder: 'tests/unit/forms/h/again.ts', followed: true },
  { label: 'a json file by its name', statement: "import data from './h/data.json';", holder: 'tests/unit/forms/h/data.json', followed: true },
  { label: 'up and into tests/helpers', statement: "import { x } from '../../helpers/shared';", holder: 'tests/helpers/shared.ts', followed: true },
  { label: 'double quotes', statement: 'import { x } from "./h/double";', holder: 'tests/unit/forms/h/double.ts', followed: true },
  { label: 'braces over several lines', statement: "import {\n  x,\n  y,\n} from './h/lines';", holder: 'tests/unit/forms/h/lines.ts', followed: true },
  { label: 'out of tests/', statement: "import { x } from '../../../scripts/outside.mjs';", holder: 'scripts/outside.mjs', followed: false },
  { label: 'the @/ alias', statement: "import { x } from '@/outside';", holder: 'src/outside.ts', followed: false },
  { label: 'a file that is not there', statement: "import { x } from './h/nowhere';", holder: null, followed: false },
];

/** The list of a diff that names nothing and changes no test: what is there whatever the diff is. */
export const ALWAYS: readonly string[] = [GUARD, WALKER];
export const NO_DIFF_COUNTS = 'changed=0 guards=1 walk=1 named=0 via=0 files=2';

/** A test that holds the union diff's path in its own text and reaches it through a helper too: named, not via. */
export const BOTH = 'tests/unit/union/both.test.ts';
export const BOTH_COUNTS = 'changed=3 guards=1 walk=1 named=2 via=1 files=7';

/** The union fixture's helper: `UNION.via` imports it, and no file holds its path. */
export const UNNAMED_HELPER = 'tests/unit/union/h/thing.ts';

/** A test path xargs would split. */
export const SPLIT_PATH = 'tests/unit/guards/a b.test.ts';

/** #4923: these three read the script through a helper and do not name it themselves. */
export const REAL_TARGET = 'scripts/agent-health/product/lib.sh';
export const REAL_THREE: readonly string[] = [
  'tests/unit/verification/lock-bash-fault-gaps-4559.test.ts',
  'tests/unit/verification/lock-bash-fault-ticket-list-4559.test.ts',
  'tests/unit/verification/lock-bash-generation-items-4559.test.ts',
];
