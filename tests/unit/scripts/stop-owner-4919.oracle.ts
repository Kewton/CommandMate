/**
 * What `stop.sh` and `stop-server.sh` must do in each situation (Issue #4919).
 *
 * Written by hand from the decision on the Issue: a stop reaches only the server of the checkout it was run
 * from, decides everything before the first signal, and when it cannot decide it changes nothing and fails.
 * It imports nothing and does not read the scripts.
 *
 * P is the port that was asked for, Q another one. "Ours" runs from the checkout of the script, "the
 * stranger" from another directory. The file is `logs/server.pid`; `parent` is the process it names (the
 * `npm start`), and a listener written as `child` is that parent's child.
 */

export type Situation =
  | '1 ours on P, named by the file'
  | '2 a stranger on P, no file'
  | '3 ours and a stranger on P'
  | '4 on P, a process whose directory cannot be read'
  | '5 nobody on P, ours on Q'
  | '6 ours on P, the file names ours on Q'
  | '7 a stranger on P, the file names ours on Q'
  | '7 a stranger on P, the file names ours on no port'
  | '8 nobody on P, the file names ours on no port'
  | '9 nobody on P, the file names an ended process'
  | '9 nobody on P, the number in the file was used again'
  | '10 nobody on P, the file names a stranger'
  | '10 nobody on P, the file names one that cannot be read'
  | '10 ours on P, the file names a stranger'
  | '11 nobody on P, no file'
  | '12 a stranger takes P after the stop';

export interface Answer {
  /** Who got a signal, by name, whatever the signal. */
  signalled: string[];
  /** Who is still running afterwards. */
  alive: string[];
  exit: number;
  pidFile: 'none' | 'kept' | 'removed';
  /** Whose PID is on the screen next to where it runs, or next to why that is not known. */
  named: string[];
  /** Whether Q is on the screen, with the command that stops the server there. */
  tellsQ: boolean;
}

const NOTHING: Answer = { signalled: [], alive: [], exit: 0, pidFile: 'none', named: [], tellsQ: false };

export const ANSWERS: Record<Situation, Answer> = {
  '1 ours on P, named by the file': { ...NOTHING, signalled: ['child', 'parent'], pidFile: 'removed' },
  '2 a stranger on P, no file': { ...NOTHING, alive: ['stranger'], exit: 1, named: ['stranger'] },
  '3 ours and a stranger on P': { ...NOTHING, alive: ['ours', 'stranger'], exit: 1, named: ['stranger'] },
  '4 on P, a process whose directory cannot be read': { ...NOTHING, alive: ['unknown'], exit: 1, named: ['unknown'] },
  '5 nobody on P, ours on Q': { ...NOTHING, alive: ['child', 'parent'], pidFile: 'kept', tellsQ: true },
  '6 ours on P, the file names ours on Q': { ...NOTHING, signalled: ['ours'], alive: ['child', 'parent'], pidFile: 'kept', tellsQ: true },
  '7 a stranger on P, the file names ours on Q': { ...NOTHING, alive: ['child', 'parent', 'stranger'], exit: 1, pidFile: 'kept', named: ['stranger'] },
  '7 a stranger on P, the file names ours on no port': { ...NOTHING, alive: ['parent', 'stranger'], exit: 1, pidFile: 'kept', named: ['stranger'] },
  '8 nobody on P, the file names ours on no port': { ...NOTHING, signalled: ['parent'], pidFile: 'removed' },
  '9 nobody on P, the file names an ended process': { ...NOTHING, pidFile: 'removed' },
  '9 nobody on P, the number in the file was used again': { ...NOTHING, alive: ['unrelated'], pidFile: 'removed' },
  '10 nobody on P, the file names a stranger': { ...NOTHING, alive: ['stranger'], exit: 1, pidFile: 'kept', named: ['stranger'] },
  '10 nobody on P, the file names one that cannot be read': { ...NOTHING, alive: ['unknown'], exit: 1, pidFile: 'kept', named: ['unknown'] },
  '10 ours on P, the file names a stranger': { ...NOTHING, alive: ['ours', 'stranger'], exit: 1, pidFile: 'kept', named: ['stranger'] },
  '11 nobody on P, no file': NOTHING,
  '12 a stranger takes P after the stop': { ...NOTHING, signalled: ['ours'], alive: ['stranger'], exit: 1, named: ['stranger'] },
};

/** The two scripts have one answer: that they once disagreed is what Issue #2488 was about. */
export function answerFor(row: Record<string, unknown>): Answer {
  return ANSWERS[row.situation as Situation];
}
