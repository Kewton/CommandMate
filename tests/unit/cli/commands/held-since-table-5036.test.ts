/**
 * A status kept while tmux does not answer is told apart in `commandmate ls` and
 * `commandmate peers` (Issue #5036).
 *
 * The server keeps the last confirmed status for up to 60 seconds and sends when
 * it was confirmed. The screens show that time; the two listings printed the kept
 * status exactly as one that had just been read.
 *
 * The real commands run over a mocked response, and what they print is held to
 * tables written by hand (`held-since-table-5036.oracle.ts`): 80 rows of `ls`, 80
 * of `peers`, 6 whole tables, 10 named cases, the same 80 rows of `ls` beside the
 * sidebar, and 15 statements of the documents. Every row with nothing held passed
 * before the product was changed, and has to go on passing.
 *
 * Each entry that must not be read carries another status and a time older than
 * every other, so a reader of the wrong entry prints something else.
 *
 * @vitest-environment node
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLsCommand } from '@/cli/commands/ls';
import { createPeersCommand } from '@/cli/commands/peers';
import { AGENT_OPERATIONS_GUIDE } from '@/cli/docs/agent-operations';
import type { Worktree } from '@/types/models';
import { toBranchItem } from '@/types/sidebar';
import { mockFetchResponse, restoreFetch } from '@tests/helpers/mock-api';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  DECOY,
  DOC_TIME,
  GUIDES,
  LONG_ID_TABLE,
  LS_AXES,
  LS_EXAMPLE,
  LS_EXCLUDE,
  NEWER,
  NO_TIME,
  OLDER,
  PEERS_EXAMPLE,
  PEER_AXES,
  PEER_VALUES,
  PLAIN_TABLE,
  SCRIPTS_SENTENCE,
  STALE,
  TABLE_AXES,
  TOKYO,
  expectedLsRow,
  expectedPeer,
  expectedSurfaces,
  expectedTable,
  foldedState,
  seatTimes,
  type PeerValue,
  type State,
} from './held-since-table-5036.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const NOW = new Date(2027, 0, 1, 10, 22, 0).getTime();
const MINUTE = 60_000;
/**
 * Put back one by one: a plain object in the place of `process.env` would take a
 * `TZ` and leave the clock as it was.
 */
const ENV_KEYS = ['CM_LAUNCHED_BY', 'CM_WORKTREE_ID', 'CM_INSTANCE_ID', 'CM_CLI_TOOL', 'TZ'] as const;
const SAVED_ENV = ENV_KEYS.map((key) => [key, process.env[key]] as const);

const mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
const mockLog = vi.spyOn(console, 'log').mockImplementation(() => {});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  // What `peers` spells its `ask` lines with.
  process.env.CM_LAUNCHED_BY = 'commandmate-cli';
});

afterEach(() => {
  vi.useRealTimers();
  restoreFetch();
  mockExit.mockClear();
  mockLog.mockClear();
  for (const [key, value] of SAVED_ENV) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// --- what the server sends -----------------------------------------------------------

const FLAGS = {
  waiting: { isRunning: true, isWaitingForResponse: true, isProcessing: false },
  running: { isRunning: true, isWaitingForResponse: false, isProcessing: true },
  ready: { isRunning: true, isWaitingForResponse: false, isProcessing: false },
  idle: { isRunning: false, isWaitingForResponse: false, isProcessing: false },
} as const;

/** One session's entry; `held` is what it carries as `heldSince`, and no key without it. */
function entry(state: State, held?: { value: unknown } | null, reason?: string): Record<string, unknown> {
  return {
    ...FLAGS[state],
    ...(reason ? { sessionStatusReason: reason, statusEvidence: 'positive' } : {}),
    ...(held ? { heldSince: held.value } : {}),
  };
}

/** The worktree-level flags for a STATUS. */
function rowFlags(state: State): Record<string, boolean> {
  const { isRunning, ...rest } = FLAGS[state];
  return { isSessionRunning: isRunning, ...rest };
}

/** A status that is neither idle nor one of `used`. */
function otherState(...used: State[]): State {
  return (['waiting', 'running', 'ready'] as const).find((state) => !used.includes(state)) as State;
}

/** Through JSON, as over the wire: a key with no value is not sent. */
function wire<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// --- the commands -----------------------------------------------------------------------

async function run(command: 'ls' | 'peers', worktrees: unknown[], args: string[] = []): Promise<string> {
  mockLog.mockClear();
  mockFetchResponse(wire({ worktrees, repositories: [] }));
  const cmd = command === 'ls' ? createLsCommand() : createPeersCommand();
  await cmd.parseAsync(['node', command, ...args]);
  expect(mockExit).not.toHaveBeenCalled();
  expect(mockLog).toHaveBeenCalledTimes(1);
  return mockLog.mock.calls[0][0] as string;
}

const cellsOf = (line: string): string[] => line.trimEnd().split(/ {2,}/);

// --- T1 and T5 --------------------------------------------------------------------------

/**
 * One worktree with two sessions. The second is not in the roster: a session
 * started by hand counts too. The map per tool is the decoy.
 */
function twoSessions(row: TableRow): Record<string, unknown> {
  const state1 = row.state1 as State;
  const state2 = row.state2 as State;
  const { first, second } = seatTimes(row);
  const decoy = entry(otherState(state1, state2), { value: DECOY.at });
  return {
    id: 'wt-one',
    name: 'feature/one',
    cliToolId: 'claude',
    selectedAgents: ['claude'],
    agentInstances: [{ id: 'claude', cliTool: 'claude', alias: 'Claude', order: 0 }],
    ...rowFlags(foldedState(row)),
    sessionStatusByCli: { claude: decoy, codex: decoy },
    sessionStatusByInstance: {
      claude: entry(state1, first && { value: first.at }),
      'codex-2': entry(state2, second && { value: second.at }),
    },
  };
}

const lsRows = defineTableTest({
  name: 'T1 one row of ls: the oldest time among the sessions that are not idle',
  axes: LS_AXES,
  exclude: LS_EXCLUDE,
  oracle: expectedLsRow,
  run: async (row) => {
    const lines = (await run('ls', [twoSessions(row)])).split('\n');
    expect(lines).toHaveLength(3);
    return { headers: cellsOf(lines[0]), cells: cellsOf(lines[2]) };
  },
});

const surfaceRows = defineTableTest({
  name: 'T5 ls and the row of the sidebar say the same time',
  axes: LS_AXES,
  exclude: LS_EXCLUDE,
  oracle: expectedSurfaces,
  run: async (row) => {
    const worktree = wire(twoSessions(row));
    const lines = (await run('ls', [worktree])).split('\n');
    const column = cellsOf(lines[0]).indexOf('HELD_SINCE');
    const { heldSince } = toBranchItem(worktree as unknown as Worktree);
    const known = [DECOY, OLDER, NEWER].find(({ at }) => at === heldSince);
    return {
      ls: column === -1 ? null : cellsOf(lines[2])[column],
      sidebar: heldSince === undefined ? null : (known?.text ?? String(heldSince)),
    };
  },
});

// --- T2 ---------------------------------------------------------------------------------

function callAs(worktreeId: string, instanceId: string, tool: string): void {
  process.env.CM_WORKTREE_ID = worktreeId;
  process.env.CM_INSTANCE_ID = instanceId;
  process.env.CM_CLI_TOOL = tool;
}

function peerWorktree(id: string, instance: { id: string; cliTool: string; alias: string }): Record<string, unknown> {
  return {
    id,
    name: id,
    cliToolId: instance.cliTool,
    repositoryPath: '/repos/anvil',
    repositoryName: 'anvil',
    ...rowFlags('idle'),
    agentInstances: [{ ...instance, order: 0 }],
  };
}

const peerRows = defineTableTest({
  name: 'T2 one row of peers: the time of the entry its status came from',
  axes: PEER_AXES,
  oracle: expectedPeer,
  run: async (row) => {
    const state = row.state as State;
    const value = row.value as PeerValue;
    const decides = entry(state, value === 'absent' ? null : { value: PEER_VALUES[value] });
    const decoy = entry(otherState(state), { value: DECOY.at });
    const target = {
      ...peerWorktree('wt-target', { id: 'codex-2', cliTool: 'codex', alias: 'Codex 2' }),
      ...(row.source === 'instance'
        ? { sessionStatusByInstance: { 'codex-2': decides }, sessionStatusByCli: { codex: decoy } }
        : { sessionStatusByInstance: { codex: decoy }, sessionStatusByCli: { codex: decides } }),
    };
    const caller = peerWorktree('wt-caller', { id: 'claude', cliTool: 'claude', alias: 'Claude' });
    if (row.who === 'self') callAs('wt-target', 'codex-2', 'codex');
    else callAs('wt-caller', 'claude', 'claude');

    const listed = JSON.parse(await run('peers', [caller, target], ['--json'])) as {
      peers: Record<string, unknown>[];
    };
    const json = listed.peers.find(({ worktreeId }) => worktreeId === 'wt-target');
    const text = (await run('peers', [caller, target])).split('\n');
    return { json: json ?? {}, text: text.slice(text.findIndex((line) => line.startsWith('wt-target'))) };
  },
});

// --- T3 ---------------------------------------------------------------------------------

/** Three worktrees of one session each, with the time each one carries, if any. */
function threeWorktrees(held: unknown): Record<string, unknown>[] {
  const timeOf = (index: number): { value: number } | null => {
    if (held === 'all') return { value: index === 0 ? OLDER.at : NEWER.at };
    return held === 'one' && index === 0 ? { value: OLDER.at } : null;
  };
  const worktree = (
    index: number,
    [id, name, state, reason]: [string, string, State, string],
    [tool, instance]: [string, string],
    autoYesByInstance: Record<string, unknown>
  ): Record<string, unknown> => ({
    id,
    name,
    cliToolId: 'claude',
    ...rowFlags(state),
    sessionStatusByCli: { [tool]: entry(state, timeOf(index), reason) },
    sessionStatusByInstance: { [instance]: entry(state, timeOf(index), reason) },
    autoYesByInstance,
  });
  return [
    worktree(0, ['alpha-1', 'main', 'running', 'thinking_indicator'], ['claude', 'claude'], {}),
    worktree(1, ['beta-1', 'develop', 'ready', 'input_prompt'], ['claude', 'claude'], {
      claude: { enabled: true, expiresAt: NOW + 42 * MINUTE + 10_000 },
    }),
    worktree(2, ['beta-2', 'feature/x', 'waiting', 'prompt_detected'], ['codex', 'codex-2'], {}),
  ];
}

const tables = defineTableTest({
  name: 'T3 the whole table of ls: the column is there only with a held row in it',
  axes: TABLE_AXES,
  oracle: expectedTable,
  run: async (row) => {
    const args = row.filter === 'beta' ? ['--id', 'beta-'] : [];
    const lines = (await run('ls', threeWorktrees(row.held), args)).split('\n');
    const columns = ['ID', 'NAME', 'STATUS', 'REASON', 'DEFAULT', 'AUTO_YES'];
    return {
      lines,
      trailing: lines.filter((line) => /\s$/.test(line)).length,
      starts: columns.map((name) => lines[0].indexOf(name)),
    };
  },
});

// --- T4 ---------------------------------------------------------------------------------

/** One worktree whose claude is ready, with the maps given. */
function readyWorktree(maps: Record<string, unknown>): Record<string, unknown> {
  return { id: 'wt-one', name: 'main', cliToolId: 'claude', ...rowFlags('ready'), ...maps };
}

describe('T4 named cases', () => {
  it('ls: a response with neither map has no column', async () => {
    expect((await run('ls', [readyWorktree({})])).split('\n')).toStrictEqual(PLAIN_TABLE);
  });

  it('ls: with no map per session, the time of the map per tool is not read', async () => {
    const worktree = readyWorktree({ sessionStatusByCli: { claude: entry('ready', { value: DECOY.at }) } });
    expect((await run('ls', [worktree])).split('\n')).toStrictEqual(PLAIN_TABLE);
  });

  it.each(['string', 'null', 'not-a-date'] as const)('ls: a time that is no time (%s) has no column', async (value) => {
    const worktree = readyWorktree({
      sessionStatusByInstance: { claude: entry('ready', { value: PEER_VALUES[value] }) },
    });
    expect((await run('ls', [worktree])).split('\n')).toStrictEqual(PLAIN_TABLE);
  });

  it('ls: AUTO_YES with a long id is padded, and no line ends in a space', async () => {
    const long = 'codex-a-rather-long-instance-id';
    const rows = [
      readyWorktree({
        sessionStatusByInstance: { [long]: entry('ready', { value: OLDER.at }) },
        autoYesByInstance: {},
      }),
      { id: 'wt-two', name: 'develop', cliToolId: 'claude', ...rowFlags('idle'), autoYesByInstance: {} },
    ];
    expect((await run('ls', rows)).split('\n')).toStrictEqual(LONG_ID_TABLE);
  });

  it('ls --json: the rows of the server and the tmux name, with held rows too', async () => {
    const rows = threeWorktrees('all');
    const expected = rows.map((row) => ({ ...row, tmuxSession: `mcbd-claude-${row.id as string}` }));
    expect(await run('ls', rows, ['--json'])).toBe(JSON.stringify(expected, null, 2));
  });

  it('ls --quiet: the ids and nothing else, with held rows too', async () => {
    expect(await run('ls', threeWorktrees('all'), ['--quiet'])).toBe('alpha-1\nbeta-1\nbeta-2');
  });

  it('ls: the time is that of the machine the command runs on', async () => {
    process.env.TZ = 'Asia/Tokyo';
    expect(new Date(TOKYO.at).getTimezoneOffset()).toBe(-540);
    const worktree = readyWorktree({
      sessionStatusByInstance: { claude: entry('ready', { value: TOKYO.at }) },
    });
    const lines = (await run('ls', [worktree])).split('\n');
    expect(cellsOf(lines[2])).toStrictEqual(['wt-one', 'main', 'ready', '-', 'claude', '-', TOKYO.text]);
  });

  it('peers: a row that only the worktree as a whole describes has no time', async () => {
    callAs('wt-target', 'codex-2', 'codex');
    const worktree = {
      ...peerWorktree('wt-target', { id: 'codex-2', cliTool: 'codex', alias: 'Codex 2' }),
      ...rowFlags('ready'),
      sessionStatusByInstance: { claude: entry('running', { value: DECOY.at }) },
      sessionStatusByCli: { claude: entry('running', { value: DECOY.at }) },
    };
    const { peers } = JSON.parse(await run('peers', [worktree], ['--json'])) as { peers: unknown[] };
    const text = (await run('peers', [worktree])).split('\n');
    const expected = expectedPeer({ state: 'ready', value: 'absent', source: 'instance', who: 'self' });
    expect({ json: peers[0], text }).toStrictEqual(expected);
  });
});

// --- T6 ---------------------------------------------------------------------------------

const read = (file: string): string => readFileSync(path.join(REPO_ROOT, file), 'utf8');

/** From the line that is `heading` to the next one that begins as `next` does. */
function sectionOf(text: string, heading: RegExp, next: RegExp): string {
  const lines = text.split('\n');
  const from = lines.findIndex((line) => heading.test(line));
  if (from === -1) throw new Error(`no section ${heading}`);
  const length = lines.slice(from + 1).findIndex((line) => next.test(line));
  return lines.slice(from, length === -1 ? undefined : from + 1 + length).join('\n');
}

/** On one line: a sentence may be broken anywhere. Japanese has no space at a break. */
const flat = (text: string, language: 'ja' | 'en'): string =>
  text.replace(/\s*\n[\s>]*/g, language === 'ja' ? '' : ' ').replace(/ {2,}/g, ' ');

const guideSection = (language: 'ja' | 'en', command: 'ls' | 'peers'): string =>
  sectionOf(read(GUIDES[language]), new RegExp(`^## commandmate ${command}$`), /^## /);

const embeddedSection = (command: 'ls' | 'peers'): string =>
  sectionOf(AGENT_OPERATIONS_GUIDE, new RegExp(`^### commandmate ${command}\\b`), /^### /);

function helpOfLs(): string {
  let help = '';
  const cmd = createLsCommand().configureOutput({ writeOut: (text) => void (help += text) });
  cmd.outputHelp();
  return help;
}

const NO_TIME_PLACES: readonly (readonly [string, 'ja' | 'en', () => string])[] = [
  ['ls --help', 'en', helpOfLs],
  ['the embedded guide, ls', 'en', () => embeddedSection('ls')],
  ['the embedded guide, peers', 'en', () => embeddedSection('peers')],
  ['the Japanese guide, ls', 'ja', () => guideSection('ja', 'ls')],
  ['the Japanese guide, peers', 'ja', () => guideSection('ja', 'peers')],
  ['the English guide, ls', 'en', () => guideSection('en', 'ls')],
  ['the English guide, peers', 'en', () => guideSection('en', 'peers')],
];

describe('T6 the documents', () => {
  it.each(['ja', 'en'] as const)('the %s guide has the two examples as the commands print them', async (language) => {
    const held = { value: DOC_TIME.at };
    const ls = await run('ls', [
      {
        id: 'commandmate',
        name: 'develop',
        cliToolId: 'claude',
        ...rowFlags('running'),
        sessionStatusByCli: { claude: entry('running', held, 'thinking_indicator') },
        sessionStatusByInstance: { claude: entry('running', held, 'thinking_indicator') },
        autoYesByInstance: { claude: { enabled: true, expiresAt: NOW + 65 * MINUTE + 33_000 } },
      },
      { id: 'localllm', name: 'main', cliToolId: 'claude', ...rowFlags('idle'), autoYesByInstance: {} },
    ]);
    callAs('wt-caller', 'claude', 'claude');
    const peers = await run('peers', [
      {
        ...peerWorktree('commandmate-issue-102', { id: 'codex', cliTool: 'codex', alias: 'Codex' }),
        sessionStatusByInstance: { codex: entry('ready', held) },
      },
      peerWorktree('wt-caller', { id: 'claude', cliTool: 'claude', alias: 'Claude' }),
    ]);

    expect(ls).toBe(LS_EXAMPLE);
    expect(peers.split('\n').slice(0, 3).join('\n')).toBe(PEERS_EXAMPLE);
    expect(guideSection(language, 'ls')).toContain(LS_EXAMPLE);
    expect(guideSection(language, 'peers')).toContain(PEERS_EXAMPLE);
  });

  it.each(Object.entries(STALE))('%s no longer says that the listings have no mark', (file, stale) => {
    expect(flat(read(file), file.startsWith('docs/en/') ? 'en' : 'ja')).not.toMatch(stale);
  });

  it.each(['ja', 'en'] as const)('the %s guide tells scripts to use --json or --quiet', (language) => {
    expect(flat(guideSection(language, 'ls'), language)).toContain(SCRIPTS_SENTENCE[language]);
  });

  it.each(NO_TIME_PLACES)('%s says what no time means', (_place, language, text) => {
    const words = flat(text(), language);
    expect(NO_TIME[language].filter((phrase) => !words.includes(phrase))).toStrictEqual([]);
  });
});

describe('the size of the tables', () => {
  it('has every combination, and no other', () => {
    expect({
      T1: lsRows.rows.length,
      T2: peerRows.rows.length,
      T3: tables.rows.length,
      T5: surfaceRows.rows.length,
      noTimePlaces: NO_TIME_PLACES.length,
      stale: Object.keys(STALE).length,
    }).toStrictEqual({ T1: 80, T2: 80, T3: 6, T5: 80, noTimePlaces: 7, stale: 4 });
  });
});
