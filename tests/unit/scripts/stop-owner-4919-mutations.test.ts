/**
 * Issue #4919: the table's rows are red for a stop that forgets one of its looks. Each mutation is made in
 * the box's copy, and runs behind the same fence.
 *
 * @vitest-environment node
 */
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  SCENES,
  SKIP,
  TIMEOUT,
  callsOf,
  freePort,
  makeBox,
  mutate,
  observe,
  runIn,
  sentTo,
  start,
  writePidFile,
  type Box,
} from './stop-owner-4919-helpers';
import { ANSWERS, type Situation } from './stop-owner-4919.oracle';

vi.setConfig({ testTimeout: TIMEOUT });

const STOPS = ['stop.sh', 'stop-server.sh'];
const OWNER = "realPathOf(io, cwd) === checkout ? answer('own')";
/** Step 3, the last look at the port. */
const LAST_LOOK = 'LEFTOVER=$STOP_LISTENERS';
const LAST_SEND = 'signal_targets "$PROJECT_DIR" KILL $LEFTOVER || exit 1';

const MUTATIONS: { name: string; situation: Situation; change: (box: Box, script: string) => void }[] = [
  {
    name: 'the directory is not looked at',
    situation: '2 a stranger on P, no file',
    change: (box) => mutate(box, 'lib/live-checkout.cjs', OWNER, "checkout ? answer('own')"),
  },
  {
    name: 'a path that begins the same is taken for the same',
    situation: '2 a stranger on P, no file',
    change: (box) => mutate(box, 'lib/live-checkout.cjs', OWNER, "realPathOf(io, cwd).startsWith(checkout) ? answer('own')"),
  },
  {
    name: 'one that cannot be read is taken for ours',
    situation: '4 on P, a process whose directory cannot be read',
    change: (box) =>
      mutate(box, 'lib/live-checkout.cjs', "answer('unreadable', 'its working directory could not be read')", "answer('own')"),
  },
  {
    name: 'each is signalled as soon as it is decided',
    situation: '3 ours and a stranger on P',
    change: (box) => mutate(box, 'lib/port-pids.sh', 'own) STOP_LISTENERS=', 'own) kill "$pid"; STOP_LISTENERS='),
  },
  {
    name: 'the start is not compared with the file',
    situation: '9 nobody on P, the number in the file was used again',
    change: (box) => mutate(box, 'lib/port-pids.sh', '-gt $(( written + 2 ))', '-lt 0'),
  },
  {
    name: 'the last look does not judge',
    situation: '12 a stranger takes P after the stop',
    change: (box, script) => {
      mutate(box, script, 'decide_stop "$PORT" "$PROJECT_DIR" "" $LEFTOVER || exit 1', ':');
      mutate(box, script, LAST_LOOK, ':');
      mutate(box, script, LAST_SEND, 'kill -9 $LEFTOVER');
    },
  },
];

describe.skipIf(SKIP)('Issue #4919: a stop that forgets a look is red in the table', () => {
  for (const { name, situation, change } of MUTATIONS) {
    it.each(STOPS)(`${name}: %s`, async (script) => {
      const box = makeBox();
      change(box, script);
      expect(await observe(box, script, await SCENES[situation](box))).not.toEqual(ANSWERS[situation]);
    });
  }
});

/**
 * Between the decision and the signal the process ends and its number goes to another one. The kernel does
 * not do that on demand, so the decision is made to be about a process that began at another time.
 */
const USED_AGAIN = 'STOP_JUDGED=$(printf \'%s\' "$STOP_JUDGED" | sed \'s/ .*/ 1/\')';
const DECIDED = 'decide_stop "$PORT" "$PROJECT_DIR" "$PID_FILE" $PIDS || exit 1';
const TERM_SEND = 'signal_targets "$PROJECT_DIR" TERM $PIDS || exit 1';
const WAITED = 'REMAINING=$(wait_for_exit "$STOP_GRACE_SECONDS" $PIDS)';
const KILL_LOOK = 'REMAINING=$(confirm_targets "$PROJECT_DIR" $REMAINING $STOP_UNSENT) || exit 1';
const KILL_SEND = 'signal_targets "$PROJECT_DIR" KILL $REMAINING || exit 1';

describe.skipIf(SKIP).each(STOPS)('Issue #4919: a number used again right before the signal (%s)', (script) => {
  async function run(change: (box: Box) => void): Promise<string[]> {
    const box = makeBox();
    change(box);
    // The last look would meet the same process again, and is not what is asked about here.
    mutate(box, script, LAST_LOOK, 'LEFTOVER=""');
    const { port } = await start(box, 'ours', { cwd: box.here, listen: 0, ignoreTerm: true });
    await runIn(box, `./scripts/${script}`, { port, env: { CM_STOP_GRACE_SECONDS: '1' } });
    return sentTo(box).map((line) => line.split(' ')[0]);
  }

  it('gets no SIGTERM', async () => {
    expect(await run((box) => mutate(box, script, DECIDED, `${DECIDED}\n${USED_AGAIN}`))).toEqual([]);
  });

  it('gets no SIGKILL', async () => {
    expect(await run((box) => mutate(box, script, WAITED, `${WAITED}\n${USED_AGAIN}`))).toEqual(['-TERM']);
  });

  it('mutation: without the look before SIGTERM it gets one', async () => {
    const sent = await run((box) => {
      mutate(box, script, DECIDED, `${DECIDED}\n${USED_AGAIN}`);
      mutate(box, script, TERM_SEND, 'kill $PIDS');
    });
    expect(sent).toContain('-TERM');
  });

  it('mutation: without the look before SIGKILL it gets one', async () => {
    const sent = await run((box) => {
      mutate(box, script, WAITED, `${WAITED}\n${USED_AGAIN}`);
      mutate(box, script, KILL_LOOK, ':');
      mutate(box, script, KILL_SEND, 'kill -9 $REMAINING');
    });
    expect(sent).toEqual(['-TERM', '-9']);
  });
});

/** Step 2: the process of logs/server.pid and what belongs to it. */
const GROUP_LOOK = 'GROUP=$(confirm_targets "$PROJECT_DIR" $STOP_GROUP) || exit 1';
const GROUP_TERM = 'signal_targets "$PROJECT_DIR" TERM $GROUP || exit 1';
const GROUP_WAITED = 'GROUP=$(wait_for_exit "$STOP_GRACE_SECONDS" $GROUP)';
const GROUP_KILL_LOOK = 'GROUP=$(confirm_targets "$PROJECT_DIR" $GROUP $STOP_UNSENT) || exit 1';
const GROUP_KILL = 'signal_targets "$PROJECT_DIR" KILL $GROUP || exit 1';

describe.skipIf(SKIP).each(STOPS)('Issue #4919: the same for the process of the PID file (%s)', (script) => {
  async function run(change: (box: Box) => void): Promise<string[]> {
    const box = makeBox();
    change(box);
    writePidFile(box, (await start(box, 'parent', { cwd: box.here, ignoreTerm: true })).pid);
    await runIn(box, `./scripts/${script}`, { port: await freePort(), env: { CM_STOP_GRACE_SECONDS: '1' } });
    return sentTo(box).map((line) => line.split(' ')[0]);
  }

  it('gets no SIGTERM', async () => {
    expect(await run((box) => mutate(box, script, DECIDED, `${DECIDED}\n${USED_AGAIN}`))).toEqual([]);
  });

  it('gets no SIGKILL', async () => {
    expect(await run((box) => mutate(box, script, GROUP_WAITED, `${GROUP_WAITED}\n${USED_AGAIN}`))).toEqual(['-TERM']);
  });

  it('mutation: without the look before SIGTERM it gets one', async () => {
    const sent = await run((box) => {
      mutate(box, script, DECIDED, `${DECIDED}\n${USED_AGAIN}`);
      mutate(box, script, GROUP_LOOK, 'GROUP=$STOP_GROUP');
      mutate(box, script, GROUP_TERM, 'kill $GROUP');
    });
    expect(sent).toContain('-TERM');
  });

  it('mutation: without the look before SIGKILL it gets one', async () => {
    const sent = await run((box) => {
      mutate(box, script, GROUP_WAITED, `${GROUP_WAITED}\n${USED_AGAIN}`);
      mutate(box, script, GROUP_KILL_LOOK, ':');
      mutate(box, script, GROUP_KILL, 'kill -9 $GROUP');
    });
    expect(sent).toEqual(['-TERM', '-9']);
  });
});

describe.skipIf(SKIP).each(STOPS)('Issue #4919: the same for one of ours that takes the port after the stop (%s)', (script) => {
  async function run(change: (box: Box) => void): Promise<string[]> {
    const box = makeBox();
    change(box);
    const { port } = await start(box, 'ours', { cwd: box.here, listen: 0, exitAfterTermMs: 1000 });
    await start(box, 'late', { cwd: box.here, takes: port });
    await runIn(box, `./scripts/${script}`, { port });
    return sentTo(box).filter((line) => line.endsWith(` ${box.procs.get('late')}`)).map((line) => line.split(' ')[0]);
  }

  it('control: it is cleaned up', async () => {
    expect(await run(() => {})).toEqual(['-9']);
  });

  it('gets no SIGKILL when its number is used again', async () => {
    expect(await run((box) => mutate(box, script, LAST_LOOK, `${LAST_LOOK}\n${USED_AGAIN}`))).toEqual([]);
  });

  it('mutation: without the look before SIGKILL it gets one', async () => {
    const sent = await run((box) => {
      mutate(box, script, LAST_LOOK, `${LAST_LOOK}\n${USED_AGAIN}`);
      mutate(box, script, LAST_SEND, 'kill -9 $LEFTOVER');
    });
    expect(sent).toEqual(['-9']);
  });
});

/** Not a value put into the script this time: the process really goes to another directory. */
describe.skipIf(SKIP).each(STOPS)('Issue #4919: one that leaves the checkout while the targets are shown (%s)', (script) => {
  /** `shown`: at which line about a process it leaves. */
  async function run(shown: number, who: 'ours' | 'late' | 'parent', change: (box: Box) => void = () => {}) {
    const box = makeBox();
    change(box);
    const cue = path.join(box.root, 'cue');
    const movesTo = { cue, dir: box.there };
    let port: number;
    if (who === 'parent') {
      writePidFile(box, (await start(box, 'parent', { cwd: box.here, movesTo })).pid);
      port = await freePort();
    } else if (who === 'ours') {
      ({ port } = await start(box, 'ours', { cwd: box.here, listen: 0, ignoreTerm: true, movesTo }));
    } else {
      ({ port } = await start(box, 'ours', { cwd: box.here, listen: 0, exitAfterTermMs: 1000 }));
      await start(box, 'late', { cwd: box.here, takes: port, movesTo });
    }
    const { code } = await runIn(box, `./scripts/${script}`, {
      port,
      env: {
        CM_STOP_GRACE_SECONDS: who === 'late' ? '5' : '1',
        SHOW_NUMBER: String(shown),
        ON_SHOW: `touch '${cue}'; while [ ! -e '${cue}.done' ]; do /bin/sleep 0.05; done`,
      },
    });
    const pid = box.procs.get(who);
    return { code, sent: sentTo(box).filter((line) => line.endsWith(` ${pid}`)).map((line) => line.split(' ')[0]) };
  }

  it.each([
    ['SIGTERM to a listener', 1, 'ours', []],
    ['SIGKILL to a listener', 2, 'ours', ['-TERM']],
    ['SIGTERM to the process of the PID file', 1, 'parent', []],
    ['the last SIGKILL', 2, 'late', []],
  ] as const)('is not sent %s', async (_label, shown, who, sent) => {
    expect(await run(shown, who)).toEqual({ code: 1, sent: [...sent] });
  });

  it('mutation: with a line shown between the look and the signal it gets one', async () => {
    const look = 'pid=$(confirm_targets "$checkout" "$target") || return 1';
    const { sent } = await run(2, 'ours', (box) => mutate(box, 'lib/port-pids.sh', look, `${look}\nprint_port_targets again "$pid"`));
    expect(sent).toContain('-TERM');
  });
});

describe.skipIf(SKIP)('Issue #4919: a restart that forgets the answer of the stop is red', () => {
  it.each([
    ['restart.sh', '"$SCRIPT_DIR/stop.sh" || exit 1', '"$SCRIPT_DIR/stop.sh"'],
    ['restart-nobuild.sh', '"$SCRIPT_DIR/stop-server.sh" || exit 1', '"$SCRIPT_DIR/stop-server.sh" || true'],
  ])('%s', async (script, from, to) => {
    const box = makeBox();
    mutate(box, script, from, to);
    const { port } = await SCENES['2 a stranger on P, no file'](box);
    const { stdout } = await runIn(box, `./scripts/${script}`, { port });
    expect(stdout).toContain('Starting CommandMate...');
    // start.sh in the foreground asks nobody; with --daemon its own check of the port is left.
    expect(callsOf(box)).toEqual(script === 'restart.sh' ? ['npm start'] : []);
  });
});
