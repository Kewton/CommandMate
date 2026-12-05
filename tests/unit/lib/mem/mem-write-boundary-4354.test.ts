/**
 * The boundary of K1 (`db-diff-4354.ts`, #4354 PR1c re-instruction 2): the write paths of mem and
 * handoff open no connection of their own and defer no write, so the same connection's synchronous
 * writes are all a write leaves. `setTimeout` stays at its five clocks that write nothing.
 *
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';

const SOURCES = [
  ...['src/lib/mem', 'src/lib/handoff'].flatMap((dir) => readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((name) => path.join(dir, name))),
  ...readdirSync('src/lib/db').filter((name) => /^mem-.*\.ts$/.test(name)).map((name) => path.join('src/lib/db', name)),
].filter((file) => /\.tsx?$/.test(file));
const count = (pattern: RegExp) =>
  Object.fromEntries(SOURCES.map((file): [string, number] => [file, (readFileSync(file, 'utf8').match(pattern) ?? []).length]).filter(([, n]) => n > 0));

/** The `setTimeout`s, each a clock that writes nothing. */
const TIMEOUTS = {
  'src/lib/handoff/screen-client.ts': 2, // the screen's fetch: abort (request, start preview)
  'src/lib/mem/screen-client.ts': 2, // the screen's fetch: abort (settings, items)
  'src/lib/mem/eval-deadline.ts': 1, // the waiting side's deadline of an evaluation
};

/**
 * K1 by the whole database (S19, the enabler's plan A item 3): a test of #4354 holds the database after
 * a row through `expectDbAfter` only — it never reads the counter of changed rows itself, nor a
 * statement's count of changes, so no expectation can be written as a number of writes.
 */
const TESTS_4354 = readdirSync('tests', { recursive: true, encoding: 'utf8' })
  .filter((name) => /4354[^/]*\.test\.ts$/.test(name))
  .map((name) => path.join('tests', name))
  // This file names the words it looks for.
  .filter((file) => file !== path.join('tests', 'unit/lib/mem/mem-write-boundary-4354.test.ts'));

describe('[#4354 PR1c S19] the tests of #4354 read no count of writes', () => {
  it('no *4354*.test.ts names total_changes or .changes', () => {
    const readers = TESTS_4354.filter((file) => /total_changes|\.changes\b/.test(readFileSync(file, 'utf8')));
    expect({ files: TESTS_4354.length > 0, readers }).toEqual({ files: true, readers: [] });
  });
});

describe('[#4354 PR1c] mem・handoff write on the caller’s connection, synchronously', () => {
  it('no new Database(, no setImmediate(, and setTimeout( only at its five clocks', () => {
    expect({ newDatabase: count(/\bnew\s+Database\s*\(/g), setImmediate: count(/\bsetImmediate\s*\(/g), setTimeout: count(/\bsetTimeout\s*\(/g) }).toEqual({
      newDatabase: {},
      setImmediate: {},
      setTimeout: TIMEOUTS,
    });
  });
});

/**
 * S19-1 (r4 P2-1, the enabler's (4)): the three files K1 owns hold every row that opens a database
 * through one held window, but the exclusion list's. By structure:
 *   - H1: they import no entrance of mem or of a hand-off from the product — only `entrances-4354.ts`'s
 *     wrapped ones (an entrance outside the window throws, a fixture inside it throws);
 *   - H4: a table whose `run` is not `held(…)`, or a plain `it`, is the exclusion list's only; every
 *     other table's run is held, every other `it` a `heldIt` (one window, compared, nothing after it:
 *     H3). The tables stay `defineTableTest` with their `*.oracle` import (table-oracle-independence).
 */
const K1_FILES = {
  'tests/unit/lib/mem/destination-rule-4354.test.ts': {
    // Rule・Transition: no database. Suggest・Grant: `judgeSuggestions` is pure; the count's rows are Expire's and Epoch's.
    tables: [
      '[#4354 PR1c] checkDecisionDestinationRule: the rows of design §3.1 and §5',
      '[#4354 PR1c] memTransition(kind, state, expire, facts): a decision, open, no destination, a marked expiry only (design §5, codex P2-8)',
      '[#4354 PR1c] decision_no_destination holds without a destination or a marked expiry; decision_grant_expired and the count read the expired grant',
      '[#4354 PR1c] decision_grant_expired: one’s own open grant past its expiry, in the full list only (codex P2-11, claude P2-2)',
    ],
    its: [] as string[],
  },
  'tests/unit/lib/mem/update-fields-4354.test.ts': { tables: [] as string[], its: [] as string[] },
  'tests/unit/lib/mem-suggest/suggest-grant-4354.test.ts': {
    tables: [] as string[],
    // The pure two, and quiet's three (it evaluates and closes nothing).
    its: [
      'quiet’s codes are the seven it had; decision_grant_expired is not one of them',
      'every quiet code at once, 999+ items: the line is within 280 bytes',
      'quiet names none (it keeps its seven codes)',
      'grants past their expiry on the request’s clock are not counted (no open_count)',
      '(control) the same grants before their expiry are counted (open_count at the warning)',
    ],
  },
} as const;

/** The entrances, by the module they come from (`*` any value import of it). */
const ENTRANCES: Record<string, readonly string[]> = {
  '@/lib/mem/service': ['memAddItem', 'memWriteNow', 'memUpdateItem', 'memCloseItem', 'memCheck', 'memList', 'memPurge', 'memWriteFromScreen'],
  '@/lib/brief/sources': ['readMemSource'],
  '@/lib/db/mem-db': ['closeMemItemByCondition', 'countOpenItems'],
  '@/lib/mem/present': ['presentMemItem'],
  '@/lib/mem-suggest/service': ['memSuggest'],
  '@/cli/commands/mem': ['createMemCommand'],
  '@/lib/handoff/request': ['*'],
  '@/lib/handoff/proposals': ['*'],
  '@/lib/handoff/decide': ['*'],
  '@/app/api/worktrees/[id]/mem/items/route': ['*'],
  '@/app/api/worktrees/[id]/mem/items/[itemId]/route': ['*'],
};

function directEntrances(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s+from\s+'([^']+)'/g)) {
    if (match[1]) continue;
    const names = ENTRANCES[match[3]];
    if (!names) continue;
    for (const raw of match[2].split(',').map((entry) => entry.trim()).filter(Boolean)) {
      if (raw.startsWith('type ')) continue;
      const name = raw.split(/\s+as\s+/)[0];
      if (names.includes('*') || names.includes(name)) found.push(`${match[3]}:${name}`);
    }
  }
  return found;
}

describe('[#4354 PR1c S19-1] the K1 files hold every row through one held window, but the exclusion list', () => {
  for (const [file, allowed] of Object.entries(K1_FILES)) {
    it(`${file}: no entrance imported from the product (H1)`, () => {
      const source = readFileSync(file, 'utf8');
      expect(directEntrances(source)).toEqual([]);
      // The raw read the exclusion list may use, by its one table.
      expect((source.match(/forExcludedTable\.\w+/g) ?? []).sort()).toEqual(file.endsWith('destination-rule-4354.test.ts') ? ['forExcludedTable.suggestCount'] : []);
    });

    it(`${file}: a raw table or it is the exclusion list’s only (H4)`, () => {
      const source = readFileSync(file, 'utf8');
      // Every call of defineTableTest, its name and whether its run is held.
      const calls = source.split(/\bdefineTableTest(?:<[^>]*>)?\(/).slice(1);
      const named = calls.map((body) => ({ name: /^\{\s*name:\s*'([^']*)'/.exec(body)?.[1] ?? null, held: /\n  run: held\(/.test(body.split(/\n\}\);/)[0]) }));
      const tables = named.filter((call) => !call.held).map((call) => call.name);
      const its = [...source.matchAll(/(?<![\w.])it\(\s*'([^']*)'/g)].map((match) => match[1]);
      expect({ tables: tables.sort(), unnamed: named.filter((call) => call.name === null).length, its: its.sort() }).toEqual({
        tables: [...allowed.tables].sort(),
        unnamed: 0,
        its: [...allowed.its].sort(),
      });
    });
  }
});
