/**
 * Issue #4466 PR0: the test side of the send-operation hooks (design §4.3, §6.1). Types and
 * the insertion point only — nothing in `src/` calls {@link runSendOperationHook} until PR1b
 * wires the points into the new route's stages (how is PR1b's call).
 *
 *  - `h-S1`  : right after S1 (the reads). Throwing {@link SendOperationStop} stops there (§6.1 「S1 の書き込み無し」).
 *  - `h-S2`  : right before S2 (the IMMEDIATE transaction). The policy inputs change here (I3c).
 *  - `h-S3`  : after the launch, before the keys (I2; its expectation partly waits on U7).
 *  - `h-S3b` : after the keys (the delivery stage, outside I1).
 */

export const SEND_OPERATION_HOOK_POINTS = ['h-S1', 'h-S2', 'h-S3', 'h-S3b'] as const;
export type SendOperationHookPoint = (typeof SEND_OPERATION_HOOK_POINTS)[number];

export interface SendOperationHookContext { point: SendOperationHookPoint; worktreeId: string }

/** A hook. `h-S2` must not leave work pending past its return (S2 has no await, I3). */
export type SendOperationHook = (context: SendOperationHookContext) => void | Promise<void>;

/** Thrown by an `h-S1` hook to stop the operation after S1. */
export class SendOperationStop extends Error {
  constructor(point: SendOperationHookPoint) {
    super(`send-operation stopped at ${point} (test hook)`);
    this.name = 'SendOperationStop';
  }
}

const hooks = new Map<SendOperationHookPoint, SendOperationHook>();
const [fired, stopped]: [SendOperationHookPoint[], SendOperationHookPoint[]] = [[], []];

export const setSendOperationHook = (point: SendOperationHookPoint, hook: SendOperationHook): void => void hooks.set(point, hook);

/** Forget every hook and the record of what fired (each test's afterEach). */
export function clearSendOperationHooks(): void {
  hooks.clear();
  fired.length = stopped.length = 0;
}

/** The insertion point: the route (PR1b) calls this at each point. No hook → nothing. */
export async function runSendOperationHook(point: SendOperationHookPoint, worktreeId: string): Promise<void> {
  fired.push(point);
  const hook = hooks.get(point);
  if (!hook) return;
  try {
    await hook({ point, worktreeId });
  } catch (error) {
    // Recorded here, so a route that turns every exception into a 5xx still shows where it stopped.
    if (error instanceof SendOperationStop) stopped.push(point);
    throw error;
  }
}

export const stoppedSendOperationHooks = (): readonly SendOperationHookPoint[] => [...stopped];
export const firedSendOperationHooks = (): readonly SendOperationHookPoint[] => [...fired];
