/**
 * The New task dialog's reading of a send refused because tmux could not be
 * asked about the session (Issue #5027).
 *
 * The route's 503 for it is about an agent that is running: "could not be
 * started" is the wrong thing to say. A start that did fail is still said to be
 * one.
 *
 * @vitest-environment node
 */

import { describe, expect, it } from 'vitest';
import { interpretSendResponse } from '@/lib/new-task/send-new-task';
import { sessionStateUnreadableBody } from '@/lib/session/session-state-unreadable';
import { jsonResponse } from './new-task-fixtures';

describe('a 503 of the send route, as the dialog reads it (Issue #5027)', () => {
  it('[先に赤] a session whose state is not known was not sent to; it did not fail to start', async () => {
    const body = { ...sessionStateUnreadableBody(), sendOutcome: 'not_sent' };

    expect(await interpretSendResponse(jsonResponse(body, 503), { modelRequested: false })).toStrictEqual({
      ok: false,
      kind: 'failed',
      status: 503,
      detail: body.error,
    });
  });

  it('[対照] a session that did not come up failed to start', async () => {
    const body = { error: 'codex exited to the shell', code: 'SESSION_START_FAILED', sendOutcome: 'not_sent' };

    expect(await interpretSendResponse(jsonResponse(body, 503), { modelRequested: false })).toStrictEqual({
      ok: false,
      kind: 'start_failed',
      status: 503,
      detail: body.error,
    });
  });
});
