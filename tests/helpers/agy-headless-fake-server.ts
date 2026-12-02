/**
 * The fake CommandMate server the headless `ask` is run against (Issue #4698), as a pure
 * function of a request: used by the in-process harness (`global.fetch` replaced) and by
 * the separate-process runner (`agy-headless-cli-runner.ts`) alike.
 *
 * It answers the reads a headless run may make, the way the real routes answer them:
 *
 *  - `GET /api/worktrees/:id/resolve-target?instance=` — the roster's row (`roster`), a
 *    tool-named primary (`primary`), an alias of a roster row (that row, `roster`), else the worktree's default tool with the id as
 *    given (`worktree-default`, the shape of rca-4698-ab §2 #8). With `with=path` (t5, rca-4698-r2 §1-3 (c)) the
 *    answer adds `worktreeId` (canonical) and `worktreePath`, unless {@link FakeServerConfig.oldServer};
 *    a worktree id in {@link FakeServerConfig.history} answers for its current id;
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
  /** An older server: `with=path` is not known, the answer has no `worktreeId` / `worktreePath`. */
  oldServer?: boolean;
  /** A worktree's earlier ids (`canonicalWorktreeId`): earlier id → this worktree. */
  history?: string[];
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

/**
 * The one read a headless run may make (I11-b, rca-4698-r2 §1-4): `resolve-target` with
 * `with=path`. t4's list without status is not one any more (it rewrites expired Auto-Yes).
 */
export function isAllowedHeadlessRead(request: FakeRequest, worktreeId: string): boolean {
  if (request.method !== 'GET') return false;
  if (request.path !== `/api/worktrees/${encodeURIComponent(worktreeId)}/resolve-target`) return false;
  return new URLSearchParams(request.search.replace(/^\?/, '')).get('with') === 'path';
}

/** The answer of the fake server to `method url`. */
export function answerFakeRequest(config: FakeServerConfig, method: string, url: URL): FakeAnswer {
  const id = config.worktreeId;
  if (method !== 'GET') return { status: 500, body: { error: 'the headless path writes nothing' } };
  if (url.pathname === '/api/capabilities') {
    return { status: 200, body: { serverVersion: '0.0.0-test', capabilities: ['resolve-session-target'] } };
  }
  const resolveFor = [id, ...(config.history ?? [])].find((known) => url.pathname === `/api/worktrees/${known}/resolve-target`);
  if (resolveFor !== undefined) {
    const withPath = !config.oldServer && url.searchParams.get('with') === 'path';
    const place = withPath ? { worktreeId: id, worktreePath: config.worktreePath } : {};
    const answer = (body: Record<string, unknown>): FakeAnswer => ({ status: 200, body: { ...body, conflict: null, ...place } });
    const instance = url.searchParams.get('instance') ?? config.defaultTool;
    const registered = config.roster[instance];
    if (registered) return answer({ cliToolId: registered, instanceId: instance, resolvedBy: 'roster' });
    if (TOOL_IDS.includes(instance)) return answer({ cliToolId: instance, instanceId: instance, resolvedBy: 'primary' });
    const aliased = config.aliases?.[instance];
    if (aliased && config.roster[aliased]) return answer({ cliToolId: config.roster[aliased], instanceId: aliased, resolvedBy: 'roster' });
    return answer({ cliToolId: config.defaultTool, instanceId: instance, resolvedBy: 'worktree-default' });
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
