/**
 * `--model` for OpenCode V2 (Issue #4775 PR2): the model of a NEW launch of a
 * stopped instance, picked through the server instead of raced on the screen.
 *
 * Right after a launch the TUI shows a fallback model and swaps in the user's
 * default once its list has loaded; a body typed in between started the
 * conversation on the fallback (PR1 waits that out by time). With `--model`
 * the launch does not wait for the screen: once the instance's own server lists
 * the model (`GET /api/model`), it creates the conversation with that model
 * (`POST /api/session`, ONCE) and the wrapper opens the TUI on that
 * conversation (`--session <id>`), only when the server answered that model.
 * Every send to that pane reads the conversation's model again
 * (`GET /api/session/{id}`) right before its first key and after the body.
 *
 * The API is OpenCode's internal one, and only the shapes observed on the real
 * machine are accepted (v2.4.4, `s19/l3/realsend-4775`): anything else refuses
 * — nothing typed — rather than guessing. Not done here, on purpose: retrying
 * the POST, deleting a conversation a refused launch left, switching a running
 * conversation's model, a model without its variant.
 *
 * @module lib/cli-tools/opencode-v2-model
 */

import { randomBytes } from 'crypto';
import { renameSync, writeFileSync } from 'fs';
import {
  opencodeV2AuthorizationHeader,
  opencodeV2BaseUrl,
  opencodeV2LocationQuery,
} from '@/lib/hooks/sources/opencode-v2/client';
import {
  OPENCODE_V2_MODEL_LIST_MAX_MS,
  OPENCODE_V2_MODEL_LIST_POLL_MS,
  OPENCODE_V2_SESSION_API_TIMEOUT_MS,
} from '@/config/cli-tool-timing-config';

/** A model as OpenCode V2's session API names it. */
export interface OpencodeV2ModelRef {
  providerID: string;
  id: string;
  variant: string;
}

/**
 * `providerID/modelID#variant`. The provider is one segment; the model ID may
 * hold `/` (`openrouter/anthropic/claude-x#high` names provider `openrouter`).
 * The variant is required: a conversation created without one was never
 * observed, so it is not offered (Issue #4775 PR2).
 */
export const OPENCODE_V2_MODEL_PATTERN = /^([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._:/@+-]*)#([A-Za-z0-9][A-Za-z0-9._-]*)$/;

/** Maximum length of an OpenCode V2 `--model` value. */
export const MAX_OPENCODE_V2_MODEL_NAME_LENGTH = 128;

/** The `providerID/modelID#variant` form, as the refusals name it. */
export const OPENCODE_V2_MODEL_FORM = '<providerID>/<modelID>#<variant>';

/**
 * Validate an OpenCode V2 `--model` value (the CLI keeps a copy in
 * `src/cli/config/model-validation.ts`).
 */
export function validateOpencodeV2ModelName(modelName: string): { valid: boolean; reason?: string } {
  if (/[\x00-\x1f\x7f]/.test(modelName)) {
    return { valid: false, reason: 'Model name contains control characters' };
  }
  if (modelName.length > MAX_OPENCODE_V2_MODEL_NAME_LENGTH) {
    return { valid: false, reason: `Model name exceeds ${MAX_OPENCODE_V2_MODEL_NAME_LENGTH} characters` };
  }
  if (!OPENCODE_V2_MODEL_PATTERN.test(modelName)) {
    return {
      valid: false,
      reason: `OpenCode V2 model must be ${OPENCODE_V2_MODEL_FORM} (for example opencode-go/deepseek-v4.1-flash#max; the variant is required)`,
    };
  }
  return { valid: true };
}

/** The value as a model, or null when it does not validate. */
export function parseOpencodeV2Model(modelName: string): OpencodeV2ModelRef | null {
  if (!validateOpencodeV2ModelName(modelName).valid) return null;
  const match = OPENCODE_V2_MODEL_PATTERN.exec(modelName);
  return match ? { providerID: match[1], id: match[2], variant: match[3] } : null;
}

/** The key list of the model objects observed (create.json, session-before.json). */
const OBSERVED_MODEL_KEYS = ['id', 'providerID', 'variant'];

/**
 * Whether `value` is `want`, in the observed shape: an object with exactly
 * `id`, `providerID` and `variant`, each equal.
 */
export function isSameOpencodeV2Model(value: unknown, want: OpencodeV2ModelRef): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  if (keys.join(',') !== OBSERVED_MODEL_KEYS.join(',')) return false;
  const model = value as Record<string, unknown>;
  return model.id === want.id && model.providerID === want.providerID && model.variant === want.variant;
}

/** A session ID as the server hands them out (`ses_…`): the only thing passed to `--session`. */
export const OPENCODE_V2_SESSION_ID_PATTERN = /^ses[A-Za-z0-9_]+$/;

/** Where one instance's server is: its port, its password, the worktree. */
export interface OpencodeV2ServerRef {
  port: number;
  password: string;
  directory: string;
}

/** One call to the server, bounded; null when it did not answer (a network error, a timeout). */
async function call(server: OpencodeV2ServerRef, path: string, init: RequestInit = {}): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OPENCODE_V2_SESSION_API_TIMEOUT_MS);
  try {
    return await fetch(`${opencodeV2BaseUrl(server.port)}${path}`, {
      ...init,
      headers: {
        Authorization: opencodeV2AuthorizationHeader(server.password),
        Accept: 'application/json',
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      signal: controller.signal,
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The JSON of a 200, or null. */
async function okJson(response: Response | null): Promise<unknown> {
  if (response === null || response.status !== 200) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * The id a `variants` element names: the real server answers `{id, settings}`
 * objects (v2.4.4 and v2.3.2, B3-16); a string element is taken as the id too.
 * Anything else (no `id`, an `id` that is not a string, a number, null) names
 * none, so it never matches.
 */
function variantId(element: unknown): string | null {
  if (typeof element === 'string') return element;
  if (typeof element !== 'object' || element === null || Array.isArray(element)) return null;
  const id = (element as { id?: unknown }).id;
  return typeof id === 'string' ? id : null;
}

/** Whether `GET /api/model`'s `data` lists the model with its variant (matched by the variant's id). */
function listsModel(body: unknown, want: OpencodeV2ModelRef): boolean {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return false;
  return data.some((entry: unknown) => {
    const e = entry as { id?: unknown; providerID?: unknown; variants?: unknown } | null;
    return (
      e?.id === want.id &&
      e.providerID === want.providerID &&
      Array.isArray(e.variants) &&
      e.variants.some((element: unknown) => variantId(element) === want.variant)
    );
  });
}

/**
 * Wait until the server lists the model (with its variant), reading every
 * {@link OPENCODE_V2_MODEL_LIST_POLL_MS} until {@link OPENCODE_V2_MODEL_LIST_MAX_MS}
 * after `since`. A server that does not answer yet is "not yet".
 */
export async function waitForOpencodeV2ModelListed(
  server: OpencodeV2ServerRef,
  want: OpencodeV2ModelRef,
  since: number
): Promise<boolean> {
  const deadline = since + OPENCODE_V2_MODEL_LIST_MAX_MS;
  for (;;) {
    const body = await okJson(await call(server, `/api/model?${opencodeV2LocationQuery(server.directory)}`));
    if (listsModel(body, want)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, OPENCODE_V2_MODEL_LIST_POLL_MS));
  }
}

/**
 * `POST /api/session` with the model and the worktree — ONCE: the caller never
 * calls it again for this launch. The created ID, or why there is none.
 * The answer is read inside its `data` envelope (`{data: Session.Info}`, as the
 * real server answers and its openapi declares, like `GET /api/session/{id}`);
 * an `id` / `model` at the top level is not read (that shape is not the real
 * server's, and taking it would loosen the refusal).
 */
export async function createOpencodeV2Session(
  server: OpencodeV2ServerRef,
  want: OpencodeV2ModelRef
): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
  const response = await call(server, '/api/session', {
    method: 'POST',
    body: JSON.stringify({
      model: { id: want.id, providerID: want.providerID, variant: want.variant },
      location: { directory: server.directory },
    }),
  });
  if (response === null) return { ok: false, reason: 'the server did not answer POST /api/session' };
  if (response.status !== 200) return { ok: false, reason: `POST /api/session answered ${response.status}` };
  const body = (await okJson(response)) as { data?: { id?: unknown; model?: unknown } | null } | null;
  const data = body?.data;
  if (typeof data?.id !== 'string' || !OPENCODE_V2_SESSION_ID_PATTERN.test(data.id)) {
    return { ok: false, reason: 'POST /api/session answered no session ID of the observed form' };
  }
  if (!isSameOpencodeV2Model(data.model, want)) {
    return { ok: false, reason: 'POST /api/session answered another model (or another shape of it)' };
  }
  return { ok: true, id: data.id };
}

/**
 * Whether `GET /api/session/{id}` reads the model now (its `data.id` the same
 * session, its `data.model` the model). A failure or another shape is "no".
 */
export async function confirmOpencodeV2SessionModel(
  server: OpencodeV2ServerRef,
  sessionId: string,
  want: OpencodeV2ModelRef
): Promise<boolean> {
  const body = (await okJson(await call(server, `/api/session/${encodeURIComponent(sessionId)}`))) as {
    data?: { id?: unknown; model?: unknown };
  } | null;
  return body?.data?.id === sessionId && isSameOpencodeV2Model(body.data.model, want);
}

/**
 * The file the wrapper (`scripts/opencode-v2/launch.sh --session-file`) waits
 * for: next to the instance's password file, private to the user, and one of
 * its own per launch (review r1-b F2). A launch that was killed keeps running
 * to its end (#3195) and hands `refused` at that end; in a file of its own,
 * the next launch's wrapper never reads it, and the two never share a `.tmp`.
 */
export function opencodeV2SessionFilePath(passwordFile: string): string {
  return `${passwordFile}.${randomBytes(8).toString('hex')}.session`;
}

/**
 * Hand the wrapper its answer in one rename: a session ID opens the TUI on it,
 * anything else (`refused`) makes it exit without opening the TUI.
 */
export function writeOpencodeV2SessionFile(file: string, content: string): void {
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, `${content}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

/** What the wrapper is told when the launch is refused. */
export const OPENCODE_V2_SESSION_FILE_REFUSED = 'refused';
