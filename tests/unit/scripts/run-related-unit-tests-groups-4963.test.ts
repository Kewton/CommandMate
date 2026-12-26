/**
 * Issue #4963: unit-related is split into 8 groups instead of 4.
 *
 * Only the split may change with the number of groups. The invariants:
 *   I1 the set of files run is the same whatever the number of groups
 *   I2 how one group is run (serial under CI=true) and the verdict stay as they were
 *   I3 one red group makes the whole red, with the failing names and the exit of 4 groups
 *   I4 8 groups at once share no TMPDIR, report or log, and the duration of every
 *      file is kept (#4594)
 *   I5 fewer files than groups start one group per file: never an empty group
 *
 * The table runs `main` with a fake group (no vitest child): it writes the json
 * report vitest would. The expectation is `*.oracle.ts`, by letters.
 * Out of scope here: ports and tmux sockets are taken by the tests themselves
 * inside a group (each under its own TMPDIR); the measured run of 4 against 8
 * groups on the real suite shows those.
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MAX_GROUPS, main } from '../../../scripts/run-related-unit-tests.mjs';
import { defineTableTest } from '@tests/helpers/table-test';
import { removeTempDir } from '@tests/helpers/temp-dir';
import { groupsOracle, type GroupsObservation } from './run-related-unit-tests-groups-4963.oracle';

const STORE_REL = path.join('node_modules', '.cache', 'cm-related', 'durations.json');
const OUTPUT_FLAG = '--outputFile.json=';

interface GroupCall {
  args: string[];
  env: Record<string, string | undefined>;
  logPath: string;
}

interface RunOptions {
  files: string[];
  red?: string[];
  /** Recorded durations (ms), written into the script's own store before the run. */
  records?: Record<string, number>;
  /** Left out: the script's own default. */
  maxGroups?: number;
  /** The files a group reports as run (default: those it was handed). */
  reported?: (files: string[], index: number) => string[];
}

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-4963-'));
});
afterEach(() => {
  removeTempDir(root);
});

const names = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => `tests/unit/f${String(i + 1).padStart(2, '0')}.test.ts`);

function readKept(): Record<string, number> {
  const file = path.join(root, STORE_REL);
  if (!fs.existsSync(file)) return {};
  return (JSON.parse(fs.readFileSync(file, 'utf-8')) as { durations: Record<string, number> }).durations;
}

/** Runs `main` in the temp root with every outside effect faked, and reads what happened. */
async function observe(options: RunOptions): Promise<GroupsObservation> {
  const red = options.red ?? [];
  if (options.records) {
    fs.mkdirSync(path.dirname(path.join(root, STORE_REL)), { recursive: true });
    fs.writeFileSync(
      path.join(root, STORE_REL),
      JSON.stringify({ version: 1, vitestCache: null, durations: options.records })
    );
  }
  const logs: string[] = [];
  const groups: string[][] = [];
  const ran: string[] = [];
  const how = new Set<string>();
  const collisions: string[] = [];
  const places = new Set<string>();
  let running = 0;
  let together = 0;

  const runGroup = async (call: GroupCall) => {
    const index = groups.length;
    const flagsAt = call.args.findIndex((arg) => arg.startsWith('--'));
    const files = call.args.slice(1, flagsAt);
    const flags = call.args.slice(flagsAt);
    groups.push(files);
    ran.push(...files);
    how.add(
      [
        `CI=${call.env.CI}`,
        `NODE_ENV=${call.env.NODE_ENV}`,
        call.args[0],
        ...flags.map((flag) => (flag.startsWith(OUTPUT_FLAG) ? OUTPUT_FLAG.slice(0, -1) : flag)),
      ].join(' ')
    );
    running++;
    together = Math.max(together, running);

    // The places meant to be this group's own: found empty now, unchanged once every group has started.
    const report = (flags.find((flag) => flag.startsWith(OUTPUT_FLAG)) as string).slice(OUTPUT_FLAG.length);
    const tmp = call.env.TMPDIR as string;
    const own = [path.join(tmp, 'same-name-in-every-group'), report, call.logPath];
    places.add(tmp).add(report).add(call.logPath);
    for (const file of own) {
      if (fs.existsSync(file)) collisions.push(`taken: ${path.basename(file)}`);
      fs.writeFileSync(file, `group ${index}`);
    }
    await new Promise((resolve) => setImmediate(resolve));
    for (const file of own) {
      if (fs.readFileSync(file, 'utf-8') !== `group ${index}`) collisions.push(`overwritten: ${path.basename(file)}`);
    }

    const reported = options.reported ? options.reported(files, index) : files;
    fs.writeFileSync(
      report,
      JSON.stringify({
        testResults: reported.map((file) => {
          const status = red.includes(file) ? 'failed' : 'passed';
          return {
            name: path.join(root, file),
            status,
            message: '',
            startTime: 1_700_000_000_000,
            // 500 ms: no recorded duration (k seconds) equals it, so an old record kept as it was shows.
            endTime: 1_700_000_000_500,
            assertionResults: [{ fullName: `case of ${file}`, status }],
          };
        }),
      })
    );
    running--;
    return { code: files.some((file) => red.includes(file)) ? 1 : 0, signal: null };
  };

  const exit = await main(['--base', 'origin/develop'], {
    root,
    log: (message: string) => logs.push(message),
    out: () => undefined,
    baseEnv: { CI: 'true', PATH: process.env.PATH },
    maxGroups: options.maxGroups,
    tmpBase: path.join(root, 'g'),
    collectChangedFiles: () => ({ mergeBase: 'mb4963', files: ['src/x.ts'] }),
    findTextScanTests: () => [],
    collectSet: async () => options.files,
    readPeers: () => ({ status: 'ok', count: 0, peers: [] }),
    runGroup,
  });

  const FAILED = 'run-related-unit-tests: failed ';
  return {
    groups,
    together,
    ran: ran.sort(),
    exit,
    failed: logs.filter((line) => line.startsWith(FAILED)).map((line) => line.slice(FAILED.length)).sort(),
    redGroups: logs.flatMap((line) => {
      const match = /^run-related-unit-tests: group (\d+)\/\d+ .* exit=(\S+)/.exec(line);
      return match && match[2] !== '0' ? [Number(match[1])] : [];
    }),
    how: [...how],
    collisions,
    left: [...places].filter((place) => fs.existsSync(place)),
    kept: readKept(),
  };
}

const table = defineTableTest<GroupsObservation>({
  name: '#4963 groups x files x red x records: only the split changes with the number of groups',
  axes: {
    groups: { values: [1, 4, 8], neutral: 8 },
    files: { values: [0, 1, 7, 8, 9, 20], neutral: 8 },
    red: { values: ['none', 'one', 'two'], neutral: 'none' },
    records: { values: ['none', 'recorded'], neutral: 'none' },
  },
  exclude: [
    { when: (row) => row.files === 0 && row.red !== 'none', reason: 'no file: none can be red' },
    { when: (row) => row.files === 1 && row.red === 'two', reason: 'one file: two cannot be red' },
    { when: (row) => row.groups === 1 && row.red === 'two', reason: 'one group: two red files cannot be in two groups' },
  ],
  oracle: groupsOracle,
  run: (row) => {
    const files = names(row.files as number);
    const red = row.red === 'one' ? files.slice(-1) : row.red === 'two' ? files.slice(1, 3) : [];
    return observe({
      files,
      red,
      records:
        row.records === 'recorded' ? Object.fromEntries(files.map((file, i) => [file, (i + 1) * 1000])) : undefined,
      maxGroups: row.groups as number,
    });
  },
});

describe('#4963 outside the table', () => {
  it('the script splits into at most 8 groups', () => {
    expect(MAX_GROUPS).toBe(8);
  });

  it('the table holds these rows: 108 of the direct product, 26 excluded', () => {
    const values = (axis: string) => [...new Set(table.rows.map((row) => row[axis]))];
    expect(values('groups')).toEqual([1, 4, 8]);
    expect(values('files')).toEqual([0, 1, 7, 8, 9, 20]);
    expect(values('red')).toEqual(['none', 'one', 'two']);
    expect(values('records')).toEqual(['none', 'recorded']);
    expect([table.total, table.excluded, table.rows.length]).toEqual([108, 26, 82]);
  });

  it('every row with two red files has them in two different groups', () => {
    const rows = table.rows.filter((row) => row.red === 'two');
    expect(rows).toHaveLength(16);
    for (const row of rows) expect(groupsOracle(row).redGroups, JSON.stringify(row)).toHaveLength(2);
  });

  it('main uses that default when no number is given: 9 files start 8 groups', async () => {
    const nine = await observe({ files: names(9), red: names(9).slice(-1) });
    expect(nine).toStrictEqual(groupsOracle({ groups: 8, files: 9, red: 'one', records: 'none' }));
  });

  it('main uses that default when no number is given: 7 files start 7 groups', async () => {
    const seven = await observe({ files: names(7) });
    expect(seven).toStrictEqual(groupsOracle({ groups: 8, files: 7, red: 'none', records: 'none' }));
  });

  it('I3: with 2 files in each of 8 groups, one group that ran only 1 of its 2 fails the gate', async () => {
    const seen = await observe({
      files: names(16),
      maxGroups: 8,
      reported: (files, index) => (index === 5 ? files.slice(1) : files),
    });
    expect(seen.groups.map((group) => group.length)).toEqual([2, 2, 2, 2, 2, 2, 2, 2]);
    expect(seen.exit).toBe(1);
  });
});
