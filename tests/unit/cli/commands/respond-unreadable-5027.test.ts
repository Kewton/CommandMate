/**
 * `commandmate respond <worktree> <n>` when the server could not ask tmux about
 * the session (Issue #5027).
 *
 * The command reads `current-output` first, to learn whether the agent takes an
 * answer by decision id. For such an agent the other endpoint presses on the
 * oldest open approval, which the operator may not have seen — so a read that
 * says "not known" must not choose that endpoint. Every other failed read goes
 * on choosing it, as it always has.
 *
 * The command is the product; only `fetch` is replaced.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRespondCommand } from '@/cli/commands/respond';
import { sessionStateUnreadableBody } from '@/lib/session/session-state-unreadable';
import { restoreFetch } from '../../../helpers/mock-api';
import { pinSendOriginEnv } from './send-origin-env-4437';

pinSendOriginEnv();

const WORKTREE_ID = 'wt-5027-respond';
const BY_DECISION = `/api/worktrees/${WORKTREE_ID}/respond`;
const BY_KEYS = `/api/worktrees/${WORKTREE_ID}/prompt-response`;

interface Answer {
  status: number;
  body: unknown;
}

function responseOf({ status, body }: Answer): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** What `process.exit` does here: like the real one, it does not return to its caller. */
class Exited extends Error {}

const exits: Array<string | number | null | undefined> = [];
const stderr: string[] = [];

/**
 * Run `respond <worktree> 1` against a server whose first read answers `probe`
 * and which takes any answer. Returns the paths that were posted to.
 */
async function respondAfter(probe: Answer): Promise<string[]> {
  const posts: string[] = [];
  let probes = 0;
  global.fetch = vi.fn(async (input: unknown, init?: { method?: string }) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, '');
    if (init?.method === 'POST') {
      posts.push(path);
      return responseOf({ status: 200, body: { success: true, answer: '1' } });
    }
    if (path.includes('/current-output')) {
      probes += 1;
      return responseOf(probe);
    }
    return responseOf({ status: 200, body: {} });
  }) as unknown as typeof fetch;

  await createRespondCommand()
    .parseAsync(['node', 'respond', WORKTREE_ID, '1', '--agent', 'opencode'])
    .catch((error: unknown) => {
      if (!(error instanceof Exited)) throw error;
    });

  if (probes !== 1) throw new Error(`前提: current-output was read ${probes} times, not once`);
  return posts;
}

beforeEach(() => {
  exits.length = 0;
  stderr.length = 0;
  vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
    exits.push(code);
    throw new Exited(`exit ${code}`);
  }) as never);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    stderr.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  restoreFetch();
  vi.restoreAllMocks();
});

describe('respond, after a first read that failed or not (Issue #5027)', () => {
  it('[先に赤] sends nothing, says why and exits 99 when tmux could not be asked', async () => {
    const body = sessionStateUnreadableBody();

    const posts = await respondAfter({ status: 503, body });

    expect({ posts, exits, saysWhy: stderr.join('\n').includes(body.error) }).toStrictEqual({
      posts: [],
      exits: [99],
      saysWhy: true,
    });
  });

  it('[対照] answers by decision id when the read says the agent takes one', async () => {
    const posts = await respondAfter({
      status: 200,
      body: {
        isRunning: true,
        structuredEvents: {
          source: { cliToolId: 'opencode', capabilities: { eventIdentity: 'permission-id' } },
        },
      },
    });

    expect({ posts, exits }).toStrictEqual({ posts: [BY_DECISION], exits: [] });
  });

  it.each([
    { what: '503 with another code', status: 503, body: { error: 'still coming up', code: 'SESSION_STARTING' } },
    {
      what: '409 session_owned_by_other_server',
      status: 409,
      body: { error: 'not this server', code: 'session_owned_by_other_server' },
    },
    { what: '500', status: 500, body: { error: 'Failed to get current output' } },
  ])('[対照] goes to the endpoint it always went to after a $what', async ({ status, body }) => {
    const posts = await respondAfter({ status, body });

    expect({ posts, exits }).toStrictEqual({ posts: [BY_KEYS], exits: [] });
  });
});
