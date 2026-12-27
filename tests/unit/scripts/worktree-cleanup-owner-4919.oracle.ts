/**
 * What the server stop of `/worktree-cleanup` must do in each situation (Issue #4919).
 *
 * Written by hand from the decision on the Issue: it reaches only the servers whose working directory IS the
 * worktree of that Issue, decides about all of them before the first signal, sends nothing to port 3000, and
 * when it cannot decide it changes nothing, says who is there and fails. It imports nothing and does not
 * read the script.
 *
 * "Ours" runs from the worktree that is cleaned up, "the neighbour" from a worktree whose name is one character
 * longer, "the primary" from the checkout the cleanup is run from. The port is `3N` unless 3000 is named.
 */

export type Situation =
  | 'nobody on either port'
  | 'ours, shown as "node"'
  | 'ours, shown with the full path of node'
  | 'the primary'
  | 'the neighbour'
  | 'one that runs from no checkout'
  | 'ours and the neighbour'
  | 'ours and one that cannot be read'
  | 'ours and one below the worktree'
  | 'the neighbour and one that cannot be read'
  | 'the neighbour and one below the worktree'
  | 'one that cannot be read'
  | 'one below the worktree'
  | 'one whose directory was deleted'
  | 'one whose directory has a control character in its name'
  | 'ours, which ignores SIGTERM'
  | 'ours, which closes the port at once and ends a second later'
  | 'ours and a client of the port'
  | 'ours, and the neighbour takes the port after it'
  | 'ours, and another of ours takes the port after it'
  | 'ours, which closes the port and stays, and SIGKILL fails'
  | 'ours, which no signal reaches'
  | '3000: ours'
  | '3000: the primary'
  | '3000: ours and the primary'
  | '3000: one that cannot be read'
  | '3000: the primary, and ours on the port of the Issue'
  | '3000: ours, and ours on the port of the Issue'
  | '3000: the look at it fails'
  | 'ours, without lsof'
  | 'ours, and lsof fails without a word'
  | 'ours, and lsof answers with a warning'
  | 'ours, without node'
  | 'ours, and only the last look fails'
  | 'ours, without port-pids.sh'
  | 'the number is used again before SIGTERM'
  | 'ours leaves the worktree before SIGTERM'
  | 'the number is used again before SIGKILL'
  | 'ours leaves the worktree before SIGKILL';

export interface Answer {
  /** `TERM ours`: every signal that was sent, in order. */
  signals: string[];
  /** Every signal that was tried and failed. */
  refused: string[];
  /** Who is still running afterwards. */
  alive: string[];
  exit: number;
  /** Where `SAFE_TO_REMOVE issue=N` is: the last line of stdout, somewhere else, or nowhere. */
  safe: 'last' | 'elsewhere' | 'absent';
  /** Of those who have to be named: whose PID is on the screen, next to where it runs or why that is not known. */
  shown: string[];
  /** Words that would send the user to a stop that does not ask whose server it is. */
  advises: string[];
  /** The calls of the CLI. */
  called: string[];
  /** The PID file of the Issue. */
  record: 'none' | 'kept' | 'removed';
}

/** Nothing to stop: the worktree may go. */
export const SAFE: Answer = {
  signals: [], refused: [], alive: [], exit: 0, safe: 'last', shown: [], advises: [], called: [], record: 'none',
};
/** The worktree has to stay. */
export const NOT_SAFE: Answer = { ...SAFE, exit: 1, safe: 'absent' };

export const ANSWERS: Record<Situation, Answer> = {
  'nobody on either port': SAFE,
  'ours, shown as "node"': { ...SAFE, signals: ['TERM ours'], shown: ['ours'] },
  'ours, shown with the full path of node': { ...SAFE, signals: ['TERM ours'], shown: ['ours'] },
  'the primary': { ...SAFE, alive: ['primary'], shown: ['primary'] },
  'the neighbour': { ...SAFE, alive: ['neighbour'], shown: ['neighbour'] },
  'one that runs from no checkout': { ...SAFE, alive: ['global'], shown: ['global'] },
  'ours and the neighbour': { ...NOT_SAFE, alive: ['neighbour', 'ours'], shown: ['neighbour'] },
  'ours and one that cannot be read': { ...NOT_SAFE, alive: ['ours', 'unknown'], shown: ['unknown'] },
  'ours and one below the worktree': { ...NOT_SAFE, alive: ['below', 'ours'], shown: ['below'] },
  'the neighbour and one that cannot be read': { ...NOT_SAFE, alive: ['neighbour', 'unknown'], shown: ['neighbour', 'unknown'] },
  'the neighbour and one below the worktree': { ...NOT_SAFE, alive: ['below', 'neighbour'], shown: ['neighbour', 'below'] },
  'one that cannot be read': { ...NOT_SAFE, alive: ['unknown'], shown: ['unknown'] },
  'one below the worktree': { ...NOT_SAFE, alive: ['below'], shown: ['below'] },
  'one whose directory was deleted': { ...NOT_SAFE, alive: ['lost'], shown: ['lost'] },
  'one whose directory has a control character in its name': { ...NOT_SAFE, alive: ['lost'], shown: ['lost'] },
  'ours, which ignores SIGTERM': { ...SAFE, signals: ['TERM ours', 'KILL ours'] },
  'ours, which closes the port at once and ends a second later': { ...SAFE, signals: ['TERM ours'] },
  'ours and a client of the port': { ...SAFE, signals: ['TERM ours'], alive: ['client'] },
  'ours, and the neighbour takes the port after it': { ...SAFE, signals: ['TERM ours'], alive: ['neighbour'], shown: ['neighbour'] },
  'ours, and another of ours takes the port after it': { ...NOT_SAFE, signals: ['TERM ours'], alive: ['late'], shown: ['late'] },
  'ours, which closes the port and stays, and SIGKILL fails': {
    ...NOT_SAFE, signals: ['TERM ours'], refused: ['KILL ours'], alive: ['ours'], shown: ['ours'],
  },
  'ours, which no signal reaches': { ...NOT_SAFE, refused: ['TERM ours', 'KILL ours'], alive: ['ours'], shown: ['ours'] },

  '3000: ours': { ...NOT_SAFE, alive: ['on3000'], shown: ['on3000'] },
  '3000: the primary': { ...SAFE, alive: ['primary'] },
  '3000: ours and the primary': { ...NOT_SAFE, alive: ['on3000', 'primary'] },
  '3000: one that cannot be read': { ...NOT_SAFE, alive: ['unknown'] },
  '3000: the primary, and ours on the port of the Issue': { ...SAFE, signals: ['TERM ours'], alive: ['primary'] },
  '3000: ours, and ours on the port of the Issue': { ...NOT_SAFE, signals: ['TERM ours'], alive: ['on3000'] },
  '3000: the look at it fails': NOT_SAFE,

  'ours, without lsof': { ...NOT_SAFE, alive: ['ours'] },
  'ours, and lsof fails without a word': { ...NOT_SAFE, alive: ['ours'] },
  'ours, and lsof answers with a warning': { ...NOT_SAFE, alive: ['ours'] },
  'ours, without node': { ...NOT_SAFE, alive: ['ours'], shown: ['ours'] },
  'ours, and only the last look fails': { ...NOT_SAFE, signals: ['TERM ours'] },
  'ours, without port-pids.sh': { ...NOT_SAFE, alive: ['ours'] },

  'the number is used again before SIGTERM': { ...SAFE, alive: ['ours'] },
  'ours leaves the worktree before SIGTERM': { ...NOT_SAFE, alive: ['ours'] },
  'the number is used again before SIGKILL': { ...SAFE, signals: ['TERM ours'], alive: ['ours'] },
  'ours leaves the worktree before SIGKILL': { ...NOT_SAFE, signals: ['TERM ours'], alive: ['ours'] },
};

/** The situations with two listeners. lsof answers by number, so each is made in both orders. */
export const IN_TWO_ORDERS: readonly Situation[] = [
  'ours and the neighbour',
  'ours and one that cannot be read',
  'ours and one below the worktree',
  'the neighbour and one that cannot be read',
  'the neighbour and one below the worktree',
];

/** Who was started first makes no difference. */
export function answerFor(row: Record<string, unknown>): Answer {
  return ANSWERS[row.situation as Situation];
}

/**
 * What the screen has to say. The words themselves are not decided on the Issue, so each is looked for in
 * Japanese and in English.
 */
export const SAYS = {
  /** No port but these was looked at. */
  otherPortsNotSeen: /ほかの\s*(?:port|ポート)|\bother ports?\b/i,
  aPersonChecks: /人が[^\n]*確かめ|\b(?:a person|someone|by hand|yourself)\b/i,
  /** The record, or its file: every refusal ends with the word that the worktree must not be removed. */
  removeTheRecord: /(?:ファイル|記録)を消し|\b(?:remove|delete)\b[^\n]*\b(?:file|record)\b/i,
  worktreeStays: /作業木を消してはいけない|\bworktree\b[^\n]*\bmust not be removed\b/i,
  /** The next run may find nobody, although the process has not ended. */
  safeNextTime: /流し直すと「消してよい」と出|\bagain\b[^\n]*\bsafe\b/i,
  noPortInTheRecord: /port の欄が無い|\bno port\b/i,
  runAgain: /流し直|\bagain\b/i,
  recordIsGone: /記録はもう\s*(?:無|な)い|\brecord\b[^\n]*\b(?:gone|no longer)\b/i,
  oldRecord: /古い記録|\b(?:old|stale)\b[^\n]*\brecord\b/i,
} as const;
