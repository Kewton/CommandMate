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

export async function stopDemoServer({ pid }: StopTarget, ops: StopOps): Promise<void> {
  if (ops.alive(pid)) ops.kill(pid);
}
