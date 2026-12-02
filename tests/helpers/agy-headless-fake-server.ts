/**
 * The fake CommandMate server the headless `ask` is run against (Issue #4698), as a pure
 * function of a request: used by the in-process harness (`global.fetch` replaced) and by
 * the separate-process runner (`agy-headless-cli-runner.ts`) alike.
 *
 * It answers the reads a headless run may make, the way the real routes answer them:
 *
 *  - `GET /api/worktrees/:id/resolve-target?instance=` — the roster's row (`roster`), a
 *    tool-named primary (`primary`), an alias of a roster row (that row, `roster`), else the worktree's default tool with the id as
 *    given (`worktree-default`, the shape of rca-4698-ab §2 #8);
 *  - `GET /api/worktrees?includeStatus=0` — the list without the status pass;
 *  - `GET /api/worktrees/:id` — the single worktree (on the real server it probes every
 *    instance and may mark a pending prompt answered, rca §2 #3: a headless run must not
 *    make it, {@link isAllowedHeadlessRead});
 *  - `GET /api/capabilities`, `GET /api/asks/capabilities`.
 *
 * Any other method is answered 500 (the headless path writes nothing).
 */

/** The CLI tool ids a primary instance may be named by. */
const TOOL_IDS = ['claude', 'codex', 'gemini', 'vibe-local', 'opencode', 'copilot', 'antigravity', 'command-code', 'opencode-v2'];

export interface FakeServerConfig {
  worktreeId: string;
  worktreePath: string;
  /** instance id → tool. */
  roster: Record<string, string>;
  /** The worktree's default tool (`worktree-default`). */
  defaultTool: string;
  /** alias → a roster instance id (the route's alias stage, #2376: the row's id, resolved by the roster). */
  aliases?: Record<string, string>;
}

export interface FakeAnswer {
  status: number;
  body: unknown;
}

/** One request as recorded. */
export interface FakeRequest {
  method: string;
  path: string;
  search: string;
}

/** The reads a headless run may make: none of them observes a session. */
export function isAllowedHeadlessRead(request: FakeRequest, worktreeId: string): boolean {
  if (request.method !== 'GET') return false;
  if (request.path === `/api/worktrees/${worktreeId}/resolve-target`) return true;
  if (request.path === '/api/worktrees' && /(^|[?&])includeStatus=0(&|$)/.test(request.search.replace(/^\?/, ''))) return true;
  return request.path === '/api/capabilities';
}

/** The answer of the fake server to `method url`. */
export function answerFakeRequest(config: FakeServerConfig, method: string, url: URL): FakeAnswer {
  const id = config.worktreeId;
  if (method !== 'GET') return { status: 500, body: { error: 'the headless path writes nothing' } };
  if (url.pathname === '/api/capabilities') {
    return { status: 200, body: { serverVersion: '0.0.0-test', capabilities: ['resolve-session-target'] } };
  }
  if (url.pathname === `/api/worktrees/${id}/resolve-target`) {
    const instance = url.searchParams.get('instance') ?? config.defaultTool;
    const registered = config.roster[instance];
    if (registered) return { status: 200, body: { cliToolId: registered, instanceId: instance, resolvedBy: 'roster', conflict: null } };
    if (TOOL_IDS.includes(instance)) return { status: 200, body: { cliToolId: instance, instanceId: instance, resolvedBy: 'primary', conflict: null } };
    const aliased = config.aliases?.[instance];
    if (aliased && config.roster[aliased]) {
      return { status: 200, body: { cliToolId: config.roster[aliased], instanceId: aliased, resolvedBy: 'roster', conflict: null } };
    }
    return { status: 200, body: { cliToolId: config.defaultTool, instanceId: instance, resolvedBy: 'worktree-default', conflict: null } };
  }
  const row = { id, name: id, path: config.worktreePath, cliToolId: config.defaultTool };
  if (url.pathname === `/api/worktrees/${id}`) return { status: 200, body: row };
  if (url.pathname === '/api/worktrees') return { status: 200, body: { worktrees: [row], repositories: [] } };
  if (url.pathname === '/api/asks/capabilities') return { status: 200, body: { protocol: 1, tools: { antigravity: false } } };
  return { status: 404, body: { error: `not faked: ${url.pathname}` } };
}

/** A `fetch` Response of `answer`. */
export function fakeResponse(answer: FakeAnswer): Response {
  return {
    ok: answer.status >= 200 && answer.status < 300,
    status: answer.status,
    redirected: false,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(answer.body),
    text: () => Promise.resolve(JSON.stringify(answer.body)),
  } as unknown as Response;
}
