/**
 * contract.mjs: a table sidecar of another item is not written over or removed (Issue #5076 item 5).
 *
 * The sidecar's name holds the Issue number alone, so two work items of one Issue share it. The
 * product is started as a child on a work tree under os.tmpdir() (no git is needed); every byte a
 * row compares is one this file put there. The expectations are the oracle's, written by hand.
 *
 * @vitest-environment node
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { defineTableTest } from '@tests/helpers/table-test';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';
import { contractYaml, normalizeConfig, syncTableSidecar } from '../../../../scripts/orchestrate/contract.mjs';
import {
  type ConfigCase,
  type ExistingContractCase,
  type GateFlagCase,
  type GateObservation,
  type GateOutputCase,
  type GateRow,
  type HolderCase,
  type SidecarCase,
  type SidecarObservation,
  type SidecarRow,
  ISSUE,
  NEXT_ITEM,
  PREVIOUS_ITEM,
  gateOracle,
  otherItems,
  replacedLine,
  sidecarOracle,
} from './contract-sidecar-item-5076.oracle';

const SCRIPT = path.resolve(__dirname, '../../../../scripts/orchestrate/contract.mjs');
const KEY = `${ISSUE}-next`;
const CHILD_TIMEOUT_MS = 60_000;
/** For a child that might hang on what is at the sidecar's path: killed, so the test is red. */
const HANG_TIMEOUT_MS = 20_000;
const FLAG = '--replace-sidecar';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeTempDir(dir);
});

function tempDir(): string {
  const dir = makeTempDir('cm-contract-sidecar-5076-');
  dirs.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// The bench
// ---------------------------------------------------------------------------

/** `item: null` stands for a config that writes no `item`. A config that "removes" declares nothing. */
function rawConfig(kind: ConfigCase, item: string | null): Record<string, unknown> {
  return {
    issue: ISSUE,
    key: KEY,
    ...(item === null ? {} : { item }),
    title: '控え',
    scope: ['docs/x/**'],
    ...(kind === 'writes' ? { risk: { none: 'a reason of this generation' } } : {}),
  };
}

/** The sidecar a generation of a "writes" config leaves, written out by hand. */
function newSidecar(item: string | null) {
  return { version: 1, issue: ISSUE, key: KEY, item, scopeAreas: [], risk: { none: 'a reason of this generation' }, table: null };
}

/** The text of a sidecar that was there before: it differs from {@link newSidecar} whatever the item. */
function oldSidecar(fields: Record<string, unknown>): string {
  return `${JSON.stringify({ version: 1, issue: ISSUE, key: KEY, scopeAreas: [], risk: { none: 'an earlier reason' }, table: null, ...fields })}\n`;
}

interface Tree {
  wt: string;
  sidecar: string;
  contract: string;
  /** The config file, outside the work tree. */
  config: string;
  cwd: string;
}

function tree(raw: Record<string, unknown>): Tree {
  const wt = tempDir();
  const cwd = tempDir();
  const config = path.join(cwd, 'config.json');
  fs.writeFileSync(config, JSON.stringify(raw));
  const tasks = path.join(wt, '.commandmate', 'tasks');
  fs.mkdirSync(tasks, { recursive: true });
  return { wt, cwd, config, sidecar: path.join(tasks, `table-${ISSUE}.json`), contract: path.join(tasks, `issue-${KEY}.yaml`) };
}

function generate(at: Tree, args: string[], timeout = CHILD_TIMEOUT_MS) {
  return spawnSync(process.execPath, [SCRIPT, 'generate', '--config', at.config, ...args], {
    cwd: at.cwd,
    encoding: 'utf8',
    timeout,
    killSignal: 'SIGKILL',
  });
}

/** What is at the sidecar's path, as one value: comparing two is the "byte for byte" of the rows. */
function snapshot(file: string): unknown {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink()) {
    const target = fs.readlinkSync(file);
    return { link: target, bytes: fs.existsSync(target) ? fs.readFileSync(target, 'base64') : null };
  }
  if (stat.isDirectory()) return { directory: fs.readdirSync(file) };
  // Not read: opening a FIFO with no writer does not return.
  if (stat.isFIFO()) return { fifo: true };
  return { bytes: (stat.mode & 0o400) === 0 ? `unreadable:${stat.size}` : fs.readFileSync(file, 'base64') };
}

function sidecarAfter(file: string, before: unknown, item: string | null): string {
  const after = snapshot(file);
  if (after === null) return 'absent';
  if (isDeepStrictEqual(after, before)) return 'before';
  const text = fs.readFileSync(file, 'utf8');
  return text === `${JSON.stringify(newSidecar(item), null, 2)}\n` ? 'new' : `other: ${text}`;
}

/** stderr without the lines any generation may print. */
function ownLines(stderr: string): string[] {
  return stderr.split('\n').filter((line) => line !== '' && !/^contract: (note|pins):/.test(line));
}

/**
 * The kind of stderr. A refusal is one line: the one of another item names both items (the one in the
 * tree before this generation's), the sidecar's path and the flag; the one of an unreadable sidecar names the path and says to remove it by hand,
 * and never calls it another item's. Anything short of that stays as the text, so a row shows it.
 */
function stderrKind(stderr: string, sidecar: string, items: { previous: string; next: string } | null): string {
  const lines = ownLines(stderr);
  if (lines.length === 0) return 'nothing';
  const text = lines.join('\n');
  if (lines.length > 1) return text;
  const rest = text.split(sidecar).join('');
  const named = text.includes(sidecar);
  if (text.includes('別の item') && !text.includes('読めない')) {
    const whole =
      named &&
      items !== null &&
      rest.includes(items.previous) &&
      rest.includes(items.next) &&
      rest.indexOf(items.previous) < rest.indexOf(items.next) &&
      rest.includes(FLAG);
    return whole ? 'other-item' : text;
  }
  if (text.includes('読めない') && !text.includes('別の item')) {
    return named && text.includes('中を見てから手で消す') ? 'unreadable' : text;
  }
  return text;
}

const configItem = (sidecar: SidecarCase): string | null => (sidecar === 'config-itemless' ? null : NEXT_ITEM);

/** Put the sidecar of the axis value into the tree. */
function place(at: Tree, sidecar: SidecarCase): void {
  const write = (text: string) => fs.writeFileSync(at.sidecar, text);
  switch (sidecar) {
    case 'none':
      return;
    case 'same':
      return write(oldSidecar({ item: NEXT_ITEM }));
    case 'same-other-key':
      return write(oldSidecar({ item: NEXT_ITEM, key: `${ISSUE}-next-r1` }));
    case 'other-name':
    case 'config-itemless':
      return write(oldSidecar({ item: PREVIOUS_ITEM }));
    case 'tree-itemless':
      return write(oldSidecar({ item: null }));
    case 'not-json':
      return write('{ "version": 1, "issue": 5076, ');
    case 'item-number':
      return write(oldSidecar({ item: 2 }));
    case 'other-issue':
      return write(oldSidecar({ item: NEXT_ITEM, issue: 4664 }));
    case 'link': {
      const target = path.join(at.cwd, 'elsewhere.json');
      fs.writeFileSync(target, oldSidecar({ item: NEXT_ITEM }));
      return fs.symlinkSync(target, at.sidecar);
    }
  }
}

function observe(row: SidecarRow): SidecarObservation {
  const item = configItem(row.sidecar);
  const at = tree(rawConfig(row.config, item));
  place(at, row.sidecar);
  const before = snapshot(at.sidecar);
  const args = ['--worktree', at.wt];
  if (row.output === 'stdout') args.push('--stdout');
  if (row.flag === 'replace') args.push(FLAG);
  const run = generate(at, args);

  const file = fs.existsSync(at.contract);
  const printed = run.stdout.startsWith('version: 1\n');
  let contract = 'none';
  if (file && run.stdout === `contract written: ${at.contract}\n`) contract = 'file';
  else if (!file && printed) contract = 'stdout';
  else if (file || run.stdout !== '') contract = `file=${file} stdout=${JSON.stringify(run.stdout.slice(0, 80))}`;

  return {
    exit: run.status,
    contract,
    sidecar: sidecarAfter(at.sidecar, before, item),
    stderr: stderrKind(run.stderr, at.sidecar, otherItems(row.sidecar)),
  };
}

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

defineTableTest<SidecarObservation>({
  name: 'contract.mjs generate --worktree: the sidecar that is there (#5076)',
  axes: {
    sidecar: {
      values: [
        'none',
        'same',
        'same-other-key',
        'other-name',
        'tree-itemless',
        'config-itemless',
        'not-json',
        'item-number',
        'other-issue',
        'link',
      ] satisfies SidecarCase[],
      neutral: 'none',
      alike: [
        { value: 'same', reason: 'a re-generation of the same item behaves as with no sidecar' },
        { value: 'same-other-key', reason: '`key` is not compared: the same item, as with no sidecar' },
      ],
    },
    config: { values: ['writes', 'removes'] satisfies ConfigCase[], neutral: 'writes' },
    output: { values: ['default', 'stdout'], neutral: 'default' },
    flag: { values: ['none', 'replace'], neutral: 'none' },
  },
  oracle: sidecarOracle,
  run: (row) => observe(row as unknown as SidecarRow),
});

// ---------------------------------------------------------------------------
// The second table: the sidecar and the contract's target
// ---------------------------------------------------------------------------

const GATE_FLAGS: Record<GateFlagCase, string[]> = {
  none: [],
  replace: [FLAG],
  force: ['--force'],
  both: [FLAG, '--force'],
};
const SENT_CONTRACT = 'a contract that was sent\n';

function observeGate(row: GateRow): GateObservation {
  const raw = rawConfig(row.config, NEXT_ITEM);
  const at = tree(raw);
  place(at, row.sidecar);
  const before = snapshot(at.sidecar);
  const out = path.join(at.cwd, 'out.yaml');
  const target = row.output === 'out' ? out : at.contract;
  const generated = contractYaml(normalizeConfig(raw, { worktree: at.wt }));
  const existing = { absent: null, same: generated, different: SENT_CONTRACT }[row.contract];
  if (existing !== null) fs.writeFileSync(target, existing);
  const output = { default: [], stdout: ['--stdout'], out: ['--out', out] }[row.output];
  const run = generate(at, ['--worktree', at.wt, ...output, ...GATE_FLAGS[row.flag]]);

  const bytes = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
  let contract = `other: ${bytes?.slice(0, 80)}`;
  if (bytes === null) contract = 'absent';
  else if (bytes === existing) contract = 'before';
  else if (bytes === generated) contract = 'new';

  let stdout = `other: ${run.stdout.slice(0, 80)}`;
  if (run.stdout === '') stdout = 'empty';
  else if (run.stdout === generated) stdout = 'contract';
  else if (run.stdout === `contract written: ${target}\n`) stdout = 'written';
  else if (run.stdout === `contract unchanged: ${target}\n`) stdout = 'unchanged';

  const notTarget = row.output === 'out' ? at.contract : out;
  const needsForce = `${target} already exists with a different contract (pass --force to replace it)`;
  const items = row.sidecar === 'other-name' ? { previous: PREVIOUS_ITEM, next: NEXT_ITEM } : null;
  return {
    exit: run.status,
    contract,
    stdout,
    elsewhere: fs.existsSync(notTarget) ? notTarget : 'nothing',
    sidecar: sidecarAfter(at.sidecar, before, NEXT_ITEM),
    stderr: ownLines(run.stderr).join('\n') === needsForce ? 'needs-force' : stderrKind(run.stderr, at.sidecar, items),
  };
}

defineTableTest<GateObservation>({
  name: 'contract.mjs generate --worktree: the sidecar and a contract that is there (#5076)',
  axes: {
    contract: { values: ['absent', 'same', 'different'] satisfies ExistingContractCase[], neutral: 'absent' },
    sidecar: {
      values: ['none', 'same', 'other-name', 'not-json'] satisfies HolderCase[],
      neutral: 'none',
      alike: [{ value: 'same', reason: 'a re-generation of the same item behaves as with no sidecar' }],
    },
    config: { values: ['writes', 'removes'] satisfies ConfigCase[], neutral: 'writes' },
    flag: { values: ['none', 'replace', 'force', 'both'] satisfies GateFlagCase[], neutral: 'none' },
    output: {
      values: ['default', 'stdout', 'out'] satisfies GateOutputCase[],
      neutral: 'default',
      alike: [{ value: 'out', reason: '`--out` answers as the default path does; only the target is another' }],
    },
  },
  exclude: [
    {
      when: (row) => row.output !== 'default' && !(row.contract === 'different' && row.config === 'writes'),
      reason:
        'the sidecar is asked once, before the outputs part, so --stdout and --out are crossed with a differing contract ' +
        'and a config that writes only; --stdout with no contract there and a config that removes is in the first table',
    },
  ],
  oracle: gateOracle,
  run: (row) => observeGate(row as unknown as GateRow),
});

// ---------------------------------------------------------------------------
// Outside the tables
// ---------------------------------------------------------------------------

const KINDS = ['writes', 'removes'] as const;

/** A tree whose sidecar is item-prev's, and a config of item-next. */
function otherTree(kind: ConfigCase): Tree {
  const at = tree(rawConfig(kind, NEXT_ITEM));
  fs.writeFileSync(at.sidecar, oldSidecar({ item: PREVIOUS_ITEM }));
  return at;
}

const ITEMS = { previous: PREVIOUS_ITEM, next: NEXT_ITEM };

describe('the other ways out for the contract', () => {
  it.each(KINDS)('--out (%s): no file at the target, the sidecar as it was', (kind) => {
    const at = otherTree(kind);
    const before = snapshot(at.sidecar);
    const out = path.join(at.cwd, 'sub', 'out.yaml');
    const run = generate(at, ['--worktree', at.wt, '--out', out]);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(fs.existsSync(path.dirname(out))).toBe(false);
    expect(snapshot(at.sidecar)).toStrictEqual(before);
    expect(stderrKind(run.stderr, at.sidecar, ITEMS)).toBe('other-item');
  });

  it.each(KINDS)('--force (%s): the contract that is there keeps its bytes, the sidecar too', (kind) => {
    const at = otherTree(kind);
    fs.writeFileSync(at.contract, 'a contract that was sent\n');
    const before = snapshot(at.sidecar);
    const run = generate(at, ['--worktree', at.wt, '--force']);
    expect(run.status).toBe(1);
    expect(fs.readFileSync(at.contract, 'utf8')).toBe('a contract that was sent\n');
    expect(snapshot(at.sidecar)).toStrictEqual(before);
    expect(stderrKind(run.stderr, at.sidecar, ITEMS)).toBe('other-item');
  });

  it.each(KINDS)('--out with --replace-sidecar (%s): the file at the target, the sidecar of this item', (kind) => {
    const at = otherTree(kind);
    const before = snapshot(at.sidecar);
    const out = path.join(at.cwd, 'sub', 'out.yaml');
    const run = generate(at, ['--worktree', at.wt, '--out', out, FLAG]);
    expect(run.status).toBe(0);
    expect(fs.readFileSync(out, 'utf8')).toBe(contractYaml(normalizeConfig(rawConfig(kind, NEXT_ITEM), { worktree: at.wt })));
    expect(sidecarAfter(at.sidecar, before, NEXT_ITEM)).toBe(kind === 'writes' ? 'new' : 'absent');
    expect(ownLines(run.stderr)).toEqual([replacedLine(PREVIOUS_ITEM, NEXT_ITEM, kind === 'removes')]);
  });

  it.each(KINDS)('without --worktree the sidecar of another item under cwd is not asked (%s)', (kind) => {
    for (const output of [[], ['--stdout']]) {
      const at = tree(rawConfig(kind, NEXT_ITEM));
      const underCwd = path.join(at.cwd, '.commandmate', 'tasks', `table-${ISSUE}.json`);
      fs.mkdirSync(path.dirname(underCwd), { recursive: true });
      fs.writeFileSync(underCwd, oldSidecar({ item: PREVIOUS_ITEM }));
      const before = snapshot(underCwd);
      const run = generate(at, output);
      expect(run.status).toBe(0);
      expect(snapshot(underCwd)).toStrictEqual(before);
    }
  });

  it('--replace-sidecar without --worktree is a usage error and writes nothing', () => {
    const at = otherTree('writes');
    const out = path.join(at.cwd, 'out.yaml');
    for (const output of [['--stdout'], ['--out', out], [], ['--force']]) {
      const run = generate(at, [...output, FLAG]);
      expect(run.status).toBe(2);
      expect(run.stdout).toBe('');
      expect(run.stderr).toContain('Usage:');
      expect(run.stderr).toContain(`[${FLAG}]`);
    }
    expect(fs.existsSync(out)).toBe(false);
    expect(fs.existsSync(path.join(at.cwd, '.commandmate'))).toBe(false);
  });

  it.each(KINDS)('the "--force is needed" stop of the same item leaves the sidecar as it was (%s)', (kind) => {
    const at = tree(rawConfig(kind, NEXT_ITEM));
    fs.writeFileSync(at.sidecar, oldSidecar({ item: NEXT_ITEM }));
    fs.writeFileSync(at.contract, 'a contract that was sent\n');
    const before = snapshot(at.sidecar);
    const run = generate(at, ['--worktree', at.wt]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('already exists with a different contract');
    expect(fs.readFileSync(at.contract, 'utf8')).toBe('a contract that was sent\n');
    expect(snapshot(at.sidecar)).toStrictEqual(before);
  });
});

// Root writes whatever the mode says, so the failure cannot be made then.
describe.skipIf(process.getuid?.() === 0)('--replace-sidecar when the sidecar cannot be written or removed', () => {
  it.each(KINDS)('exit 1, no line of a replacement, the sidecar as it was (%s)', (kind) => {
    const at = otherTree(kind);
    const before = snapshot(at.sidecar);
    const tasks = path.dirname(at.sidecar);
    // The file stops the write, the directory stops the removal. The contract goes to stdout.
    fs.chmodSync(at.sidecar, 0o400);
    fs.chmodSync(tasks, 0o500);
    let run: ReturnType<typeof generate>;
    try {
      run = generate(at, ['--worktree', at.wt, '--stdout', FLAG]);
    } finally {
      fs.chmodSync(tasks, 0o700);
    }
    expect(run.status).toBe(1);
    expect(run.stderr).not.toContain(`${FLAG}: item`);
    expect(run.stderr).toMatch(/EACCES|EPERM/);
    expect(snapshot(at.sidecar)).toStrictEqual(before);
  });
});

describe('syncTableSidecar called directly', () => {
  it.each(KINDS)('throws on the sidecar of another item and leaves it (%s)', (kind) => {
    const at = otherTree(kind);
    const before = snapshot(at.sidecar);
    expect(() => syncTableSidecar(normalizeConfig(rawConfig(kind, NEXT_ITEM)), at.wt)).toThrow(/別の item/);
    expect(snapshot(at.sidecar)).toStrictEqual(before);
  });

  it.each(KINDS)('{ replaceSidecar: true } as the third argument replaces or removes it (%s)', (kind) => {
    const at = otherTree(kind);
    const before = snapshot(at.sidecar);
    syncTableSidecar(normalizeConfig(rawConfig(kind, NEXT_ITEM)), at.wt, { replaceSidecar: true });
    expect(sidecarAfter(at.sidecar, before, NEXT_ITEM)).toBe(kind === 'writes' ? 'new' : 'absent');
  });

  it.each(KINDS)('throws on an unreadable sidecar with the third argument too (%s)', (kind) => {
    const at = tree(rawConfig(kind, NEXT_ITEM));
    fs.writeFileSync(at.sidecar, 'not json');
    const before = snapshot(at.sidecar);
    expect(() => syncTableSidecar(normalizeConfig(rawConfig(kind, NEXT_ITEM)), at.wt, { replaceSidecar: true })).toThrow(
      /読めない/
    );
    expect(snapshot(at.sidecar)).toStrictEqual(before);
  });

  it.each(KINDS)('writes or removes the sidecar of the same item with two arguments (%s)', (kind) => {
    const at = tree(rawConfig(kind, NEXT_ITEM));
    fs.writeFileSync(at.sidecar, oldSidecar({ item: NEXT_ITEM }));
    const before = snapshot(at.sidecar);
    syncTableSidecar(normalizeConfig(rawConfig(kind, NEXT_ITEM)), at.wt);
    expect(sidecarAfter(at.sidecar, before, NEXT_ITEM)).toBe(kind === 'writes' ? 'new' : 'absent');
  });
});

describe('a sidecar with no `item` key reads as `item: null`', () => {
  const BARE = '{"version":1,"issue":5076}';

  it.each(KINDS)('a config with no item goes on, with no line (%s)', (kind) => {
    const at = tree(rawConfig(kind, null));
    fs.writeFileSync(at.sidecar, BARE);
    const before = snapshot(at.sidecar);
    const run = generate(at, ['--worktree', at.wt, FLAG]);
    expect(run.status).toBe(0);
    expect(ownLines(run.stderr)).toEqual([]);
    expect(sidecarAfter(at.sidecar, before, null)).toBe(kind === 'writes' ? 'new' : 'absent');
  });

  it.each(KINDS)('a config with a named item is refused (%s)', (kind) => {
    const at = tree(rawConfig(kind, NEXT_ITEM));
    fs.writeFileSync(at.sidecar, BARE);
    const before = snapshot(at.sidecar);
    const run = generate(at, ['--worktree', at.wt]);
    expect(run.status).toBe(1);
    expect(snapshot(at.sidecar)).toStrictEqual(before);
    expect(stderrKind(run.stderr, at.sidecar, { previous: '(none)', next: NEXT_ITEM })).toBe('other-item');
  });
});

describe('items are compared whole', () => {
  it.each([
    ['d20', 'd2'],
    ['d2', 'd20'],
  ])('an item that only starts like this one is another item (sidecar %s, config %s)', (inTree, ofConfig) => {
    const at = tree(rawConfig('writes', ofConfig));
    fs.writeFileSync(at.sidecar, oldSidecar({ item: inTree }));
    const before = snapshot(at.sidecar);
    const run = generate(at, ['--worktree', at.wt]);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(fs.existsSync(at.contract)).toBe(false);
    expect(snapshot(at.sidecar)).toStrictEqual(before);
    const lines = ownLines(run.stderr).map((line) => line.split(at.sidecar).join(''));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('別の item');
    expect(lines[0]).toContain(inTree);
  });
});

describe('other things that cannot be read', () => {
  const THINGS: Array<[string, (at: Tree) => void]> = [
    ['a link to nothing', (at) => fs.symlinkSync(path.join(at.cwd, 'nowhere.json'), at.sidecar)],
    ['a directory', (at) => fs.mkdirSync(at.sidecar)],
    ['a JSON array', (at) => fs.writeFileSync(at.sidecar, '[]')],
    ['a JSON null', (at) => fs.writeFileSync(at.sidecar, 'null')],
    ['a JSON string', (at) => fs.writeFileSync(at.sidecar, '"item-next"')],
    ['an `item` of 0', (at) => fs.writeFileSync(at.sidecar, oldSidecar({ item: 0 }))],
    ['an `item` of false', (at) => fs.writeFileSync(at.sidecar, oldSidecar({ item: false }))],
    ['an `issue` that is a string', (at) => fs.writeFileSync(at.sidecar, oldSidecar({ item: NEXT_ITEM, issue: '5076' }))],
    ['an `issue` that is null', (at) => fs.writeFileSync(at.sidecar, oldSidecar({ item: NEXT_ITEM, issue: null }))],
    ['an `item` that is a number', (at) => fs.writeFileSync(at.sidecar, oldSidecar({ item: 2 }))],
    ['an `issue` of another Issue', (at) => fs.writeFileSync(at.sidecar, oldSidecar({ item: NEXT_ITEM, issue: 4664 }))],
    [
      'a link to a sidecar of this item',
      (at) => {
        const target = path.join(at.cwd, 'elsewhere.json');
        fs.writeFileSync(target, oldSidecar({ item: NEXT_ITEM }));
        fs.symlinkSync(target, at.sidecar);
      },
    ],
    [
      'a FIFO',
      (at) => {
        const made = spawnSync('mkfifo', [at.sidecar], { encoding: 'utf8' });
        if (made.status !== 0) throw new Error(`mkfifo: ${made.status} ${made.stderr}`);
      },
    ],
    // Root reads a file of mode 0, so the thing is not there to be tested then.
    ...(process.getuid?.() === 0
      ? []
      : ([
          [
            'a file that cannot be opened',
            (at) => {
              fs.writeFileSync(at.sidecar, oldSidecar({ item: NEXT_ITEM }));
              fs.chmodSync(at.sidecar, 0o000);
            },
          ],
        ] as Array<[string, (at: Tree) => void]>)),
  ];
  const CASES = THINGS.flatMap(([name, put]) => KINDS.map((kind) => [name, kind, put] as const));

  it.each(CASES)('%s (%s): exit 1 with and without the flag, nothing written', (_name, kind, put) => {
    const at = tree(rawConfig(kind, NEXT_ITEM));
    put(at);
    const before = snapshot(at.sidecar);
    // The second time with both flags, and a differing contract there to be written over.
    for (const flags of [[], [FLAG, '--force']]) {
      if (flags.length > 0) fs.writeFileSync(at.contract, SENT_CONTRACT);
      const run = generate(at, ['--worktree', at.wt, ...flags], HANG_TIMEOUT_MS);
      expect(run.status).toBe(1);
      expect(run.stdout).toBe('');
      expect(stderrKind(run.stderr, at.sidecar, null)).toBe('unreadable');
      expect(snapshot(at.sidecar)).toStrictEqual(before);
      if (flags.length > 0) expect(fs.readFileSync(at.contract, 'utf8')).toBe(SENT_CONTRACT);
      else expect(fs.existsSync(at.contract)).toBe(false);
    }
  });
});
