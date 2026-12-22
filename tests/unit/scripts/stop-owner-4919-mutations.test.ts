/**
 * Issue #4919: the table's rows are red for a stop that forgets one of its looks. Each mutation is made in
 * the box's copy, and runs behind the same fence.
 *
 * @vitest-environment node
 */
import { describe, expect, it, vi } from 'vitest';

import { SCENES, SKIP, TIMEOUT, callsOf, makeBox, mutate, observe, runIn, sentTo, start, type Box } from './stop-owner-4919-helpers';
import { ANSWERS, type Situation } from './stop-owner-4919.oracle';

vi.setConfig({ testTimeout: TIMEOUT });

const STOPS = ['stop.sh', 'stop-server.sh'];
const OWNER = "realPathOf(io, cwd) === checkout ? answer('own')";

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
      mutate(box, script, 'decide_stop "$PORT" "$PROJECT_DIR" "" $REMAINING || exit 1', ':');
      mutate(box, script, 'REMAINING=$(confirm_targets "$PROJECT_DIR" $STOP_LISTENERS) || exit 1', ':');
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
const TERM_LOOK = 'PIDS=$(confirm_targets "$PROJECT_DIR" $STOP_LISTENERS) || exit 1';
const WAITED = 'REMAINING=$(wait_for_exit "$STOP_GRACE_SECONDS" $PIDS)';
const KILL_LOOK = 'REMAINING=$(confirm_targets "$PROJECT_DIR" $REMAINING $unsent) || exit 1';
/** The last look would meet the same process again, and is not what is asked about here. */
const LAST_LOOK = 'REMAINING=$(confirm_targets "$PROJECT_DIR" $STOP_LISTENERS) || exit 1';

describe.skipIf(SKIP).each(STOPS)('Issue #4919: a number used again right before the signal (%s)', (script) => {
  async function run(change: (box: Box) => void): Promise<string[]> {
    const box = makeBox();
    change(box);
    mutate(box, script, LAST_LOOK, 'REMAINING=""');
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
      mutate(box, script, TERM_LOOK, 'PIDS=$STOP_LISTENERS');
    });
    expect(sent).toContain('-TERM');
  });

  it('mutation: without the look before SIGKILL it gets one', async () => {
    const sent = await run((box) => {
      mutate(box, script, WAITED, `${WAITED}\n${USED_AGAIN}`);
      mutate(box, script, KILL_LOOK, ':');
    });
    expect(sent).toEqual(['-TERM', '-9']);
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
