/**
 * #4559 PR-3b (re-instruction 2): a UAT `up` whose hand-off failed after the child's record went into the generation
 * (stage tmp / mv: owner.h<k> linked, the <lock> not rewritten) must release the lock — run-server.sh's
 * up_handoff_fail stops the waiting child by its pid (before the publish), and up_on_exit then calls run_lock_release.
 *
 * The cause found (run-lock-machine-lock-4288 'uat/tmp' · 'uat/mv' → failed-lock-left, timing-dependent): the child
 * polls `go` with `sleep 0.05`; KILL to the child's pid leaves that sleep in the child's group, and the release's D12
 * over the generation's records reads the group of owner.h<k> as not empty → deferred → the lock is left.
 * Here the member is a long `sleep` (the same shape, made deterministic): the group is never empty unless the release
 * empties it. The gate never got `go`, so the group is this run's alone to empty.
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO = path.resolve(__dirname, '../../..');
const RUN_LOCK_SH = path.join(REPO, 'scripts/uat/run-lock.sh');

let dir: string;
const members: number[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-drain-4559-'));
});
afterEach(() => {
  for (const pid of members.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** up's order: take, start the waiting child in a group of its own (with a member), hand off with a fault, KILL the pid, release. */
const run = (stage: 'tmp' | 'mv') => {
  const fault = stage === 'tmp' ? { CM_VERIFY_TEST_HANDOFF: 'fault:tmp' } : { CM_VERIFY_TEST_OBS_FAULT: 'handoff-publish=EIO' };
  const body = `
set -u
. '${RUN_LOCK_SH}'
run_lock_acquire uat $$ T0 || { echo "acquire-failed $RUN_LOCK_ERROR"; exit 9; }
set -m
bash -c 'sleep 30 & echo $! > "$D/member"; while :; do sleep 0.05; done' &
child=$!
set +m
while [ ! -s "$D/member" ]; do sleep 0.02; done
run_lock_set_pid T0 "$child" "$child" "$D/go"
echo "set-pid=$? stage=$RUN_LOCK_STAGE"
kill -s KILL "$child" 2>/dev/null
wait "$child" 2>/dev/null
run_lock_release T0
echo "release=$? result=$RUN_LOCK_RESULT"
`;
  const env = { ...process.env, D: dir, CM_RUN_LOCK_DIR: path.join(dir, 'lock'), HOME: path.join(dir, 'home'), ...fault };
  delete (env as Record<string, string | undefined>).CM_RUN_LOCK_TOKEN;
  if (stage === 'tmp') delete (env as Record<string, string | undefined>).CM_VERIFY_TEST_OBS_FAULT;
  else delete (env as Record<string, string | undefined>).CM_VERIFY_TEST_HANDOFF;
  const r = spawnSync('bash', ['-c', body], { env, encoding: 'utf8', timeout: 60_000 });
  const member = Number(fs.existsSync(path.join(dir, 'member')) ? fs.readFileSync(path.join(dir, 'member'), 'utf8').trim() : 0);
  if (member > 0) members.push(member);
  return { ...r, member };
};

describe('#4559 PR-3b: up\'s failed hand-off after the link (tmp / mv) — the release empties the never-signalled group', () => {
  it.each(['tmp', 'mv'] as const)('%s: the lock is released, the group emptied, nothing left', (stage) => {
    const r = run(stage);
    expect(r.stdout, r.stderr).toContain(`set-pid=1 stage=${stage}`);
    expect(r.stdout, r.stderr).toContain('release=0 result=released');
    expect(fs.existsSync(path.join(dir, 'lock'))).toBe(false);
    expect(r.member).toBeGreaterThan(0);
    expect(alive(r.member), 'the member of the never-signalled group').toBe(false);
  }, 60_000);
});
