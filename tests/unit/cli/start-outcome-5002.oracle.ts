/**
 * Expected startup outcomes for Issue #5002.
 *
 * Written from the required behavior alone; this module imports nothing and
 * never reads the product. The remote rows say what `commandmate remote` must
 * do: publish only a server that opened, and otherwise stop the server it
 * started exactly once and leave no pairing file. Only its `opens-now` row is a
 * control (the behavior before the fix already matches it).
 */

export type StartEntry = 'start-daemon' | 'quickstart' | 'update' | 'remote';
export type MainEntry = Exclude<StartEntry, 'remote'>;
export type StartScene =
  | 'opens-now'
  | 'opens-after-40s'
  | 'exits-before-open'
  | 'exits-after-40s'
  | 'other-process-answers'
  | 'stays-alive';

export const MAIN_ENTRIES: readonly MainEntry[] = ['start-daemon', 'quickstart', 'update'];

export const START_SCENES: readonly StartScene[] = [
  'opens-now',
  'opens-after-40s',
  'exits-before-open',
  'exits-after-40s',
  'other-process-answers',
  'stays-alive',
];

export interface StartOutcomeObservation {
  exitCode: number;
  saidSuccess: boolean;
  saidReady: boolean;
  saidStillStarting: boolean;
  saidNotConfirmed: boolean;
  gaveReason: boolean;
  publishCount: number;
  browserOpenCount: number;
  stopCount: number;
  pairingFileLeft: boolean;
}

interface Flags {
  success?: boolean;
  ready?: boolean;
  still?: boolean;
  notConfirmed?: boolean;
  reason?: boolean;
}

interface SideEffects {
  publish?: number;
  browser?: number;
  stop?: number;
  pairing?: boolean;
}

function o(exitCode: number, flags: Flags, side: SideEffects = {}): StartOutcomeObservation {
  return {
    exitCode,
    saidSuccess: flags.success ?? false,
    saidReady: flags.ready ?? false,
    saidStillStarting: flags.still ?? false,
    saidNotConfirmed: flags.notConfirmed ?? false,
    gaveReason: flags.reason ?? false,
    publishCount: side.publish ?? 0,
    browserOpenCount: side.browser ?? 0,
    stopCount: side.stop ?? 0,
    pairingFileLeft: side.pairing ?? false,
  };
}

const START_ROWS: Record<StartScene, StartOutcomeObservation> = {
  'opens-now': o(0, { success: true }),
  'opens-after-40s': o(0, { success: true, still: true }),
  'exits-before-open': o(3, { reason: true }),
  'exits-after-40s': o(3, { reason: true, still: true }),
  'other-process-answers': o(3, { reason: true }),
  'stays-alive': o(0, { still: true, notConfirmed: true }),
};

const QUICKSTART_ROWS: Record<StartScene, StartOutcomeObservation> = {
  'opens-now': o(0, { success: true, ready: true }, { browser: 1 }),
  'opens-after-40s': o(0, { success: true, ready: true, still: true }, { browser: 1 }),
  'exits-before-open': o(3, { reason: true }),
  'exits-after-40s': o(3, { reason: true, still: true }),
  'other-process-answers': o(3, { reason: true }),
  'stays-alive': o(0, { still: true, notConfirmed: true }, { browser: 1 }),
};

const UPDATE_ROWS: Record<StartScene, StartOutcomeObservation> = {
  'opens-now': o(0, { success: true, ready: true }, { stop: 1 }),
  'opens-after-40s': o(0, { success: true, ready: true, still: true }, { stop: 1 }),
  'exits-before-open': o(3, { reason: true }, { stop: 1 }),
  'exits-after-40s': o(3, { reason: true, still: true }, { stop: 1 }),
  'other-process-answers': o(3, { reason: true }, { stop: 1 }),
  'stays-alive': o(3, { still: true }, { stop: 1 }),
};

const REMOTE_ROWS: Record<StartScene, StartOutcomeObservation> = {
  'opens-now': o(0, { success: true }, { publish: 1, pairing: true }),
  'opens-after-40s': o(0, { success: true, still: true }, { publish: 1, pairing: true }),
  'exits-before-open': o(3, { reason: true }, { stop: 1 }),
  'exits-after-40s': o(3, { reason: true, still: true }, { stop: 1 }),
  'other-process-answers': o(3, { reason: true }, { stop: 1 }),
  'stays-alive': o(3, { still: true }, { stop: 1 }),
};

const MAIN_EXPECTATIONS: Record<MainEntry, Record<StartScene, StartOutcomeObservation>> = {
  'start-daemon': START_ROWS,
  quickstart: QUICKSTART_ROWS,
  update: UPDATE_ROWS,
};

export function expectedObservation(entry: StartEntry, scene: StartScene): StartOutcomeObservation {
  return entry === 'remote' ? REMOTE_ROWS[scene] : MAIN_EXPECTATIONS[entry][scene];
}

export function startOutcomeOracle(row: Record<string, unknown>): StartOutcomeObservation {
  return expectedObservation(row.entry as MainEntry, row.scene as StartScene);
}

export function remoteOutcomeOracle(row: Record<string, unknown>): StartOutcomeObservation {
  return expectedObservation('remote', row.scene as StartScene);
}
