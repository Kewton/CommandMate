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
