/**
 * Expectations for Issue #5042, written by hand from the behaviour the issue asks for.
 * Nothing here reads the product.
 */

export const FAULTS = ['none', 'list', 'stat', 'read', 'write'] as const;
export type Fault = (typeof FAULTS)[number];

export const EDITS = ['touch', 'cron', 'disabled', 'row-removed', 'gone', 'outside'] as const;
export type Edit = (typeof EDITS)[number];

export const STARTS = ['running', 'boot'] as const;
export type Start = (typeof STARTS)[number];

export const OLD_CRON = '0 3 * * *';
export const NEW_CRON = '30 4 * * *';

export type TimerKind = 'same' | 'replaced' | 'none' | 'leaked';

export interface WorktreeState {
  timers: number;
  enabled: number | null;
  cron: string | null;
}

export interface Observation {
  first: { a: WorktreeState; b: WorktreeState };
  second: { a: WorktreeState; b: WorktreeState };
  after: { a: WorktreeState; b: WorktreeState };
  timer: TimerKind;
}

const RUNNING_A: WorktreeState = { timers: 1, enabled: 1, cron: OLD_CRON };
const BOOT_A: WorktreeState = { timers: 0, enabled: 1, cron: null };
const ALWAYS_B: WorktreeState = { timers: 1, enabled: 1, cron: OLD_CRON };

function afterA(edit: Edit): WorktreeState {
  if (edit === 'touch') return { timers: 1, enabled: 1, cron: OLD_CRON };
  if (edit === 'cron') return { timers: 1, enabled: 1, cron: NEW_CRON };
  return { timers: 0, enabled: 0, cron: null };
}

function isUnknown(fault: Fault, edit: Edit): boolean {
  if (fault === 'list' || fault === 'stat') return true;
  if (fault === 'read') return edit !== 'outside';
  if (fault === 'write') return edit === 'touch' || edit === 'cron' || edit === 'disabled';
  return false;
}

function copy(state: WorktreeState): WorktreeState {
  return { timers: state.timers, enabled: state.enabled, cron: state.cron };
}

export function scheduleReadFailureOracle(row: Readonly<Record<string, unknown>>): Observation {
  const fault = row.fault as Fault;
  const edit = row.edit as Edit;
  const start = row.start as Start;

  const after = afterA(edit);
  const firstA = isUnknown(fault, edit)
    ? copy(start === 'running' ? RUNNING_A : BOOT_A)
    : copy(fault === 'write' ? { ...after, enabled: 1 } : after);
  const firstB = start === 'boot' && (fault === 'list' || fault === 'write')
    ? copy(BOOT_A)
    : copy(ALWAYS_B);
  const timer: TimerKind = after.timers === 0
    ? 'none'
    : start === 'running' && edit === 'touch'
      ? 'same'
      : 'replaced';

  return {
    first: { a: firstA, b: firstB },
    second: { a: copy(firstA), b: copy(firstB) },
    after: { a: after, b: copy(ALWAYS_B) },
    timer,
  };
}
