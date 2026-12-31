/** Stopping the stub server a demo-video test booted, shared by the two files that boot one (#4925). */

export interface StopTarget {
  pid: number;
  port: number;
}

export interface StopOps {
  kill: (pid: number) => void;
  alive: (pid: number) => boolean;
  listening: (port: number) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
}

/** How long the port may stay held after the kill before the cleanup fails. */
const FREE_LIMIT_MS = 5_000;
const POLL_MS = 50;

/**
 * Waits until nothing listens on `port`. Throws at the limit: a test must not hand a held port to the next one. The
 * limit is counted in the sleeps asked for, so a fake `sleep` is a fake clock.
 */
export async function waitPortFree(
  { pid, port }: { pid?: number; port: number },
  ops: Pick<StopOps, 'listening' | 'sleep'>,
): Promise<void> {
  for (let waited = 0; await ops.listening(port); waited += POLL_MS) {
    if (waited >= FREE_LIMIT_MS) {
      const after = pid === undefined ? '' : ` after stopping pid ${pid}`;
      throw new Error(`port ${port} is still listening ${FREE_LIMIT_MS} ms${after}`);
    }
    await ops.sleep(POLL_MS);
  }
}

/**
 * SIGKILL `pid` if it lives, then wait for the port — not for the pid: a child of the server can hold the port after
 * the server is gone. Nothing is looked up by port, so nothing but what `kill` is told about is ever signalled.
 */
export async function stopDemoServer(target: StopTarget, ops: StopOps): Promise<void> {
  if (ops.alive(target.pid)) ops.kill(target.pid);
  await waitPortFree(target, ops);
}
