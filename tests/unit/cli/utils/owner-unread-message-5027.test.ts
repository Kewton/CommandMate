/**
 * What the CLI prints for the 409 of a session whose owner the server could not
 * ask tmux about (Issue #5027).
 *
 * The bodies are written by hand: they are what goes over the wire, and an older
 * server sends them without the `unreadable` field. Only `unreadable: true`
 * counts, and only under the code of this refusal.
 *
 * @vitest-environment node
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleApiError } from '@/cli/utils/api-client';
import type { ApiErrorPayload } from '@/cli/utils/api-client';
import { classifySendAnswer } from '@/lib/send-outcome/classify-send-answer';
import { mockFetchResponse, restoreFetch } from '../../../helpers/mock-api';

const mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
const mockConsoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

afterEach(() => {
  restoreFetch();
  mockExit.mockClear();
  mockConsoleError.mockClear();
});

const CODE = 'session_owned_by_other_server';

/** The server's answer when tmux did not say whose session it is. */
const UNREADABLE: Record<string, unknown> = {
  error: 'Could not confirm which CommandMate server session "mcbd-claude-wt1" belongs to (no answer from tmux)',
  code: CODE,
  sessionName: 'mcbd-claude-wt1',
  sessionPath: null,
  unreadable: true,
};

/** The same refusal as a server without the field sends it. */
const WITHOUT_FIELD: Record<string, unknown> = {
  error: 'tmux session "mcbd-claude-wt1" belongs to another CommandMate server',
  code: CODE,
  sessionName: 'mcbd-claude-wt1',
  sessionPath: null,
};

const NOT_CONFIRMED =
  'There was no answer from tmux, so it could not be confirmed which CommandMate server the session ' +
  '"mcbd-claude-wt1" belongs to. This request was refused: it sent nothing to that session, read nothing from it ' +
  'and did not stop it. Try again in a moment.';

const NOT_CONFIRMED_WITHOUT_NAME =
  'There was no answer from tmux, so it could not be confirmed which CommandMate server the session ' +
  'belongs to. This request was refused: it sent nothing to that session, read nothing from it ' +
  'and did not stop it. Try again in a moment.';

const ANOTHER_SERVER =
  'The tmux session "mcbd-claude-wt1" belongs to another CommandMate server, ' +
  'so nothing was sent to it, read from it or stopped. ' +
  'Use the CommandMate server that started it, or stop that session there first.';

function read409(body: Record<string, unknown>): { message: string; exitCode: number } {
  return handleApiError(null, 409, body as ApiErrorPayload);
}

describe('the message for a 409 about the owner of a session (Issue #5027)', () => {
  it('[先に赤] says that the owner could not be confirmed when the server marks it so', () => {
    const { sessionName: _name, ...withoutName } = UNREADABLE;
    expect([read409(UNREADABLE), read409(withoutName)]).toStrictEqual([
      { message: NOT_CONFIRMED, exitCode: 99 },
      { message: NOT_CONFIRMED_WITHOUT_NAME, exitCode: 99 },
    ]);
  });

  it('[対照] names another server, as before, when the body has no such field', () => {
    expect([
      read409(WITHOUT_FIELD),
      read409({ ...WITHOUT_FIELD, sessionPath: '/other-server/wt1' }),
    ]).toStrictEqual([
      { message: ANOTHER_SERVER, exitCode: 99 },
      {
        message:
          'The tmux session "mcbd-claude-wt1" belongs to another CommandMate server ' +
          '(it was started in /other-server/wt1), so nothing was sent to it, read from it or stopped. ' +
          'Use the CommandMate server that started it, or stop that session there first.',
        exitCode: 99,
      },
    ]);
  });

  it('[対照] names another server, as before, when the field is anything but true', () => {
    expect([
      read409({ ...WITHOUT_FIELD, unreadable: false }),
      read409({ ...WITHOUT_FIELD, unreadable: 'true' }),
    ]).toStrictEqual([
      { message: ANOTHER_SERVER, exitCode: 99 },
      { message: ANOTHER_SERVER, exitCode: 99 },
    ]);
  });

  it('[対照] does not read the field under another code', () => {
    expect(read409({ ...UNREADABLE, code: 'PROMPT_WAITING' })).toStrictEqual({
      message: 'Unexpected HTTP status: 409',
      exitCode: 99,
    });
  });
});

describe('what goes by that 409 (Issue #5027)', () => {
  it('[先に赤] the strict respond exits as before, and gives the reason it was refused for', async () => {
    mockFetchResponse({ strictRespond: 1, ...UNREADABLE }, 409);
    const { createRespondCommand } = await import('@/cli/commands/respond');

    await createRespondCommand().parseAsync([
      'node',
      'respond',
      'wt1',
      'Yes',
      '--agent',
      'claude',
      '--expect-screen',
      'antigravity-trust',
      '--observation',
      'po1.abc.def',
    ]);

    expect({
      exits: mockExit.mock.calls.map((call) => call[0]),
      stderr: mockConsoleError.mock.calls.map((call) => String(call[0])),
    }).toStrictEqual({
      exits: [40],
      stderr: [
        `Error: Answer was not sent. Reason: session_conflict — Nothing was sent: ${NOT_CONFIRMED}`,
        'Observe the screen again with `commandmate prompt wt1 --instance claude` before answering.',
      ],
    });
  });

  it('[対照] a send refused with it is known not to have been sent, without the server saying so', () => {
    expect(
      classifySendAnswer({
        kind: 'response',
        status: 409,
        contentType: 'application/json',
        bodyText: JSON.stringify(UNREADABLE),
      })
    ).toStrictEqual({ fact: 'not_sent', row: 'N5', relayOwned: true, consultRelay: false });
  });
});
