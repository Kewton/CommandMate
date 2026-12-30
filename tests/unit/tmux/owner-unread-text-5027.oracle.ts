/**
 * What every route that refuses another server's session has to answer when tmux
 * did not say whose session it is (Issue #5027): the axes and the expectations
 * of the table.
 *
 * Written by hand from the decided specification. Nothing here is computed from
 * the product, and nothing under `src/` is imported.
 *
 * The rule the table states: the refusal is the same one (409, the same `code`,
 * nothing done), but it names another server only when tmux named one. A refusal
 * that comes from no answer says so, and carries `unreadable: true`.
 */

import type { AxisSpec, TableRow } from '@tests/helpers/table-test';

export type Route =
  | 'send'
  | 'special-keys'
  | 'kill-session'
  | 'interrupt'
  | 'capture'
  | 'terminal'
  | 'auto-yes'
  | 'timers'
  | 'direct-input'
  | 'prompt-response'
  | 'prompt-response/strict'
  | 'respond'
  | 'clear-composer';

/** How tmux does not say who owns the session, or that it is another server's. */
export type Owner = 'exit 0 and killed' | 'SIGTERM' | 'another server';

/** The body's fields are `unknown`: they are compared as they came. */
export interface Observed {
  status: number;
  code: unknown;
  error: unknown;
  sessionName: unknown;
  sessionPath: unknown;
  /** The field's value, or `absent` when the body has no such field. */
  unreadable: unknown;
  /** The rest of the body. */
  extra: Record<string, unknown>;
  /** What was done to sessions. */
  done: { kills: number; keys: number; creates: number };
}

const SESSION_NAME = 'mcbd-claude-wt-5027';

/** Where the session of the other server was started. */
export const OTHER_SERVER_PATH = '/nonexistent-5027/other-server/wt-5027';

export const ROUTES: readonly Route[] = [
  'send',
  'special-keys',
  'kill-session',
  'interrupt',
  'capture',
  'terminal',
  'auto-yes',
  'timers',
  'direct-input',
  'prompt-response',
  'prompt-response/strict',
  'respond',
  'clear-composer',
];

export const OWNERS: readonly Owner[] = ['exit 0 and killed', 'SIGTERM', 'another server'];

/** Routes that answer with the shared body and add no field of their own. */
const PLAIN_ROUTES: readonly Route[] = [
  'capture',
  'terminal',
  'auto-yes',
  'timers',
  'direct-input',
  'prompt-response',
  'respond',
  'clear-composer',
];

export const AXES: Record<string, AxisSpec> = {
  route: {
    values: ROUTES,
    neutral: 'special-keys',
    alike: PLAIN_ROUTES.map((route) => ({
      value: route,
      reason:
        `${route} answers with the shared body and adds nothing to it, as special-keys does. It has a call of its ` +
        'own to the function that builds the body, so it can forget to pass the mark on its own.',
    })),
  },
  owner: { values: OWNERS, neutral: 'another server' },
};

/** The fields a route adds to the shared body. The others add none. */
const EXTRA: Partial<Record<Route, Record<string, unknown>>> = {
  send: { sendOutcome: 'not_sent' },
  'kill-session': { skippedForeignSessions: [SESSION_NAME] },
  interrupt: { skippedForeignSessions: [SESSION_NAME] },
  'prompt-response/strict': { strictRespond: 1 },
};

const NOTHING_DONE = { kills: 0, keys: 0, creates: 0 };

export function expectedFor(row: TableRow): Observed {
  const extra = EXTRA[row.route as Route] ?? {};
  if ((row.owner as Owner) === 'another server') {
    return {
      status: 409,
      code: 'session_owned_by_other_server',
      error: 'tmux session "mcbd-claude-wt-5027" belongs to another CommandMate server',
      sessionName: SESSION_NAME,
      sessionPath: OTHER_SERVER_PATH,
      unreadable: 'absent',
      extra,
      done: NOTHING_DONE,
    };
  }
  return {
    status: 409,
    code: 'session_owned_by_other_server',
    error:
      'Could not confirm which CommandMate server session "mcbd-claude-wt-5027" belongs to (no answer from tmux)',
    sessionName: SESSION_NAME,
    sessionPath: null,
    unreadable: true,
    extra,
    done: NOTHING_DONE,
  };
}
