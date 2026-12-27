/**
 * Issue #4919: the server stop of `/worktree-cleanup` reaches the servers of that worktree, and nobody else's.
 *
 * It took a path that begins the same for the same path, read a failed look as "nobody", and on macOS did not
 * stop the worktree's own server. Every situation on the two ports it looks at is a row here, with real
 * processes; what must come of it is in worktree-cleanup-owner-4919.oracle.ts. Port 3000 is always made up:
 * see the fence in stop-owner-4919-helpers.ts, which has tests of its own (worktree-cleanup-owner-4919-fence).
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { VITEST_REGISTER, defineTableTest } from '@tests/helpers/table-test';
import {
  SKIP_CLEANUP,
  TIMEOUT,
  askedPorts,
  happensAfter,
  makeCleanupBox,
  mutate,
  observeCleanup,
  start,
  unreadable,
  withoutLsof,
  type CleanupBox,
  type CleanupScene,
  type ProcSpec,
} from './stop-owner-4919-helpers';
import { ANSWERS, IN_TWO_ORDERS, NOT_SAFE, SAYS, answerFor, type Situation } from './worktree-cleanup-owner-4919.oracle';

vi.setConfig({ testTimeout: TIMEOUT });

type Order = 'first to last' | 'last to first';

const NOT_READ = 'could not be read';
/** A second address of the same port, so that two processes can listen on it. */
const SECOND_HOST = process.platform === 'linux' ? '127.0.0.2' : '::1';
const QUICK = { CM_STOP_GRACE_SECONDS: '1' };

const ours = (box: CleanupBox, more: Partial<ProcSpec> = {}) => start(box, 'ours', { cwd: box.work, listen: box.port!, ...more });
const neighbour = (box: CleanupBox, more: Partial<ProcSpec> = {}) =>
  start(box, 'neighbour', { cwd: box.neighbour, listen: box.port!, ...more });
const unknown = (box: CleanupBox, more: Partial<ProcSpec> = {}) => start(box, 'unknown', { cwd: box.work, listen: box.port!, ...more });
/** Not on any port: only the made-up answer about 3000 names it. */
const idle = async (box: CleanupBox, name: string, cwd: string): Promise<number> => (await start(box, name, { cwd })).pid;

function directory(box: CleanupBox, ...names: string[]): string {
  const dir = path.join(...(names.length > 0 ? names : [box.root]));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
const below = (box: CleanupBox, more: Partial<ProcSpec> = {}) =>
  start(box, 'below', { cwd: directory(box, box.work, 'packages'), listen: box.port!, ...more });

type Starter = (more: Partial<ProcSpec>) => Promise<unknown>;

async function inOrder(order: Order, one: Starter, other: Starter): Promise<void> {
  const both = [() => one({}), () => other({ host: SECOND_HOST })];
  for (const begin of order === 'first to last' ? both : both.reverse()) await begin();
}

const nobody3000 = { on3000: 'nobody' } as const;

const SCENES: Record<Situation, (box: CleanupBox, order: Order) => Promise<CleanupScene>> = {
  async 'nobody on either port'() {
    return nobody3000;
  },
  async 'ours, shown as "node"'(box) {
    await ours(box, { argv0: 'node' });
    return { ...nobody3000, asks: [{ name: 'ours', beside: box.work }] };
  },
  async 'ours, shown with the full path of node'(box) {
    await ours(box);
    return { ...nobody3000, asks: [{ name: 'ours', beside: box.work }] };
  },
  async 'the primary'(box) {
    await start(box, 'primary', { cwd: box.here, listen: box.port! });
    return { ...nobody3000, asks: [{ name: 'primary', beside: box.here }] };
  },
  async 'the neighbour'(box) {
    await neighbour(box);
    return { ...nobody3000, asks: [{ name: 'neighbour', beside: box.neighbour }] };
  },
  async 'one that runs from no checkout'(box) {
    const cwd = directory(box, box.root, 'global/lib/node_modules/commandmate');
    await start(box, 'global', { cwd, listen: box.port! });
    return { ...nobody3000, asks: [{ name: 'global', beside: cwd }] };
  },
  async 'ours and the neighbour'(box, order) {
    await inOrder(order, (more) => ours(box, more), (more) => neighbour(box, more));
    return { ...nobody3000, asks: [{ name: 'neighbour', beside: box.neighbour }] };
  },
  async 'ours and one that cannot be read'(box, order) {
    await inOrder(order, (more) => ours(box, more), (more) => unknown(box, more));
    return { ...nobody3000, env: unreadable(box, box.procs.get('unknown')!), asks: [{ name: 'unknown', beside: NOT_READ }] };
  },
  async 'ours and one below the worktree'(box, order) {
    await inOrder(order, (more) => ours(box, more), (more) => below(box, more));
    return { ...nobody3000, asks: [{ name: 'below', beside: path.join(box.work, 'packages') }] };
  },
  async 'the neighbour and one that cannot be read'(box, order) {
    await inOrder(order, (more) => neighbour(box, more), (more) => unknown(box, more));
    return {
      ...nobody3000,
      env: unreadable(box, box.procs.get('unknown')!),
      asks: [{ name: 'neighbour', beside: box.neighbour }, { name: 'unknown', beside: NOT_READ }],
    };
  },
  async 'the neighbour and one below the worktree'(box, order) {
    await inOrder(order, (more) => neighbour(box, more), (more) => below(box, more));
    return {
      ...nobody3000,
      asks: [{ name: 'neighbour', beside: box.neighbour }, { name: 'below', beside: path.join(box.work, 'packages') }],
    };
  },
  async 'one that cannot be read'(box) {
    const { pid } = await unknown(box);
    return { ...nobody3000, env: unreadable(box, pid), asks: [{ name: 'unknown', beside: NOT_READ }] };
  },
  async 'one below the worktree'(box) {
    await below(box);
    return { ...nobody3000, asks: [{ name: 'below', beside: path.join(box.work, 'packages') }] };
  },
  async 'one whose directory was deleted'(box) {
    const cwd = directory(box, box.root, 'deleted');
    await start(box, 'lost', { cwd, listen: box.port! });
    fs.rmSync(cwd, { recursive: true });
    return { ...nobody3000, asks: [{ name: 'lost' }] };
  },
  async 'one whose directory has a control character in its name'(box) {
    await start(box, 'lost', { cwd: directory(box, box.root, 'control-\u0001-name'), listen: box.port! });
    return { ...nobody3000, asks: [{ name: 'lost' }] };
  },
  async 'ours, which ignores SIGTERM'(box) {
    await ours(box, { ignoreTerm: true });
    return { ...nobody3000, env: QUICK };
  },
  async 'ours, which closes the port at once and ends a second later'(box) {
    await ours(box, { exitAfterTermMs: 1000 });
    return nobody3000;
  },
  async 'ours and a client of the port'(box) {
    const { port } = await ours(box);
    await start(box, 'client', { cwd: box.there, connects: port });
    return nobody3000;
  },
  async 'ours, and the neighbour takes the port after it'(box) {
    const { port } = await ours(box, { exitAfterTermMs: 1000 });
    await start(box, 'neighbour', { cwd: box.neighbour, takes: port });
    return { ...nobody3000, asks: [{ name: 'neighbour' }] };
  },
  async 'ours, and another of ours takes the port after it'(box) {
    const { port } = await ours(box, { exitAfterTermMs: 1000 });
    await start(box, 'late', { cwd: box.work, takes: port });
    return { ...nobody3000, asks: [{ name: 'late' }] };
  },
  async 'ours, which closes the port and stays, and SIGKILL fails'(box) {
    const { pid } = await ours(box, { exitAfterTermMs: 50_000 });
    return { ...nobody3000, env: QUICK, refuse: [`KILL ${pid}`], asks: [{ name: 'ours' }] };
  },
  async 'ours, which no signal reaches'(box) {
    // What a process that one has no right to answers: `kill -0` fails too, as if it were gone.
    const { pid } = await ours(box);
    return { ...nobody3000, env: QUICK, refuse: [`TERM ${pid}`, `KILL ${pid}`, `0 ${pid}`], asks: [{ name: 'ours' }] };
  },

  async '3000: ours'(box) {
    return { on3000: [await idle(box, 'on3000', box.work)], asks: [{ name: 'on3000' }] };
  },
  async '3000: the primary'(box) {
    return { on3000: [await idle(box, 'primary', box.here)] };
  },
  async '3000: ours and the primary'(box) {
    return { on3000: [await idle(box, 'on3000', box.work), await idle(box, 'primary', box.here)] };
  },
  async '3000: one that cannot be read'(box) {
    const pid = await idle(box, 'unknown', box.here);
    return { on3000: [pid], env: unreadable(box, pid) };
  },
  async '3000: the primary, and ours on the port of the Issue'(box) {
    await ours(box);
    return { on3000: [await idle(box, 'primary', box.here)] };
  },
  async '3000: ours, and ours on the port of the Issue'(box) {
    await ours(box);
    return { on3000: [await idle(box, 'on3000', box.work)] };
  },
  async '3000: the look at it fails'() {
    return { on3000: 'fails' };
  },

  async 'ours, without lsof'(box) {
    withoutLsof(box);
    await ours(box);
    return nobody3000;
  },
  async 'ours, and lsof fails without a word'(box) {
    await ours(box);
    return { ...nobody3000, env: { FAIL_PORTS: 'port/silent' } };
  },
  async 'ours, and lsof answers with a warning'(box) {
    await ours(box);
    return { ...nobody3000, env: { FAIL_PORTS: 'port/warning' } };
  },
  async 'ours, without node'(box) {
    fs.rmSync(path.join(box.bin, 'node'));
    mutate(box, 'lib/port-pids.sh', 'command -v node ', 'command -v node-is-not-here ');
    await ours(box);
    return { ...nobody3000, asks: [{ name: 'ours', beside: 'node not found on PATH' }] };
  },
  async 'ours, and only the last look fails'(box) {
    await ours(box);
    return { ...nobody3000, env: { FAIL_PORTS: 'port/silent', FAIL_FROM: '2' } };
  },
  async 'ours, without port-pids.sh'(box) {
    fs.rmSync(path.join(box.here, 'scripts/lib/port-pids.sh'));
    await ours(box);
    return nobody3000;
  },

  async 'the number is used again before SIGTERM'(box) {
    happensAfter(box, 'decide_stop', 'used again');
    await ours(box, { ignoreTerm: true });
    return { ...nobody3000, env: QUICK };
  },
  async 'ours leaves the worktree before SIGTERM'(box) {
    const cue = path.join(box.root, 'cue');
    happensAfter(box, 'decide_stop', { cue });
    await ours(box, { ignoreTerm: true, movesTo: { cue, dir: box.there } });
    return { ...nobody3000, env: QUICK };
  },
  async 'the number is used again before SIGKILL'(box) {
    happensAfter(box, 'signal_targets', 'used again');
    await ours(box, { ignoreTerm: true });
    return { ...nobody3000, env: QUICK };
  },
  async 'ours leaves the worktree before SIGKILL'(box) {
    const cue = path.join(box.root, 'cue');
    happensAfter(box, 'signal_targets', { cue });
    await ours(box, { ignoreTerm: true, movesTo: { cue, dir: box.there } });
    return { ...nobody3000, env: QUICK };
  },
};

defineTableTest(
  {
    name: 'Issue #4919: what a worktree cleanup does to who is on its ports',
    axes: {
      situation: { values: Object.keys(ANSWERS), neutral: 'nobody on either port', label: String },
      order: {
        values: ['first to last', 'last to first'],
        neutral: 'first to last',
        label: String,
        alike: [{ value: 'last to first', reason: 'the answer must not depend on which of the two lsof names first' }],
      },
    },
    exclude: [
      {
        when: (row) => row.order === 'last to first' && !IN_TWO_ORDERS.includes(row.situation as Situation),
        reason: 'there are not two listeners to put into another order',
      },
    ],
    oracle: answerFor,
    run: async (row) => {
      const box = await makeCleanupBox();
      return (await observeCleanup(box, await SCENES[row.situation as Situation](box, row.order as Order))).answer;
    },
  },
  { ...VITEST_REGISTER, describe: (name, body) => describe.skipIf(SKIP_CLEANUP)(name, body) },
);

describe.skipIf(SKIP_CLEANUP)('Issue #4919: a cleanup that found nobody', () => {
  it('names the two ports it looked at, and says that it looked at no other', async () => {
    const box = await makeCleanupBox();
    const { screen } = await observeCleanup(box, nobody3000);
    expect({
      port3000: /\b3000\b/.test(screen),
      portOfTheIssue: new RegExp(`\\b${box.port}\\b`).test(screen),
      noOther: SAYS.otherPortsNotSeen.test(screen),
    }).toEqual({ port3000: true, portOfTheIssue: true, noOther: true });
  });
});

/** Runs one situation of the table once more, for what its screen says. */
async function screenOf(box: CleanupBox, situation: Situation): Promise<string[]> {
  return (await observeCleanup(box, await SCENES[situation](box, 'first to last'))).screen.split('\n');
}

describe.skipIf(SKIP_CLEANUP)('Issue #4919: a cleanup that failed says why', () => {
  // The port may be free by then, and the next run would call the worktree safe.
  it.each<Situation>(['ours, which closes the port and stays, and SIGKILL fails', 'ours, which no signal reaches'])(
    'it warns of a second run, and has a person look for the process first: %s',
    async (situation) => {
      const box = await makeCleanupBox();
      const lines = await screenOf(box, situation);
      const pid = new RegExp(`\\b${box.procs.get('ours')}\\b`);
      expect({
        safeNextTime: lines.some((line) => SAYS.safeNextTime.test(line)),
        aPersonLooksForIt: lines.some((line) => SAYS.runAgain.test(line) && SAYS.aPersonChecks.test(line) && pid.test(line)),
      }).toEqual({ safeNextTime: true, aPersonLooksForIt: true });
    },
  );

  it.each<Situation>(['ours, without lsof', 'ours, and lsof fails without a word', 'ours, and lsof answers with a warning'])(
    'it names the port it could not look at: %s',
    async (situation) => {
      const box = await makeCleanupBox();
      const errors = (await screenOf(box, situation)).filter((line) => line.startsWith('ERROR'));
      expect(errors.filter((line) => new RegExp(`\\b${box.port}\\b`).test(line))).not.toEqual([]);
    },
  );
});

describe.skipIf(SKIP_CLEANUP)('Issue #4919: the time a server gets to end', () => {
  it.each(['0', '08', '601', '99999999999999999999'])('CM_STOP_GRACE_SECONDS=%s is refused before anything is looked at', async (seconds) => {
    const box = await makeCleanupBox();
    await ours(box);
    const { answer } = await observeCleanup(box, { ...nobody3000, env: { CM_STOP_GRACE_SECONDS: seconds } });
    expect({ ...answer, asked: askedPorts(box) }).toEqual({ ...NOT_SAFE, alive: ['ours'], asked: [] });
  });
});

describe.skipIf(SKIP_CLEANUP)('Issue #4919: the security log', () => {
  it('has who is to be stopped before the signal, and after it what came of it', async () => {
    const box = await makeCleanupBox();
    const { pid } = await ours(box);
    // The log as it is when the signal is about to be sent is kept aside.
    fs.appendFileSync(
      path.join(box.here, 'scripts/lib/port-pids.sh'),
      `
eval "$(declare -f signal_targets | sed '1s/^signal_targets/signal_targets_as_it_is/')"
signal_targets() {
  cp "$SECURITY_LOG_FILE" "$FENCE_DIR/log-before"
  signal_targets_as_it_is "$@"
}
`,
    );
    const { answer } = await observeCleanup(box, nobody3000);
    expect(answer.signals).toEqual(['TERM ours']);
    const eventsIn = (file: string): string[] =>
      fs.readFileSync(file, 'utf8').trimEnd().split('\n').map((line) => line.replace(/^\[[^\]]*\] /, ''));
    const who = `issue=${box.issue} port=${box.port} pids=${pid} cwd=${box.work}`;
    expect({
      before: eventsIn(path.join(box.fence, 'log-before')),
      after: eventsIn(path.join(box.root, 'home/.commandmate/logs/security.log')),
    }).toEqual({ before: [`CLEANUP_STOP_START ${who}`], after: [`CLEANUP_STOP_START ${who}`, `CLEANUP_STOP ${who} result=stopped`] });
  });
});
