/**
 * #4716: the oracle of the kill-session body-target table
 * (kill-session-body-target-4716.test.ts).
 *
 * Written from the PM disposition (pm-ok-l2-4716-plan.md: D1 four keys
 * instanceId / instance / cliTool / cliToolId; D2 a non-empty body that is not
 * JSON or not an object is 400; a body with a target key is 400 even when the
 * query names the same target). It imports nothing of src/.
 *
 * Rows:
 *   - no body / empty body (Content-Type: application/json) / whitespace-only /
 *     `{}` / an object without target keys / BOM + `{}` / exactly 64 KiB
 *     (65536 bytes, ASCII and multibyte): unchanged (same killed set as the
 *     query alone)
 *   - each of the four target keys (including a null or empty-string value),
 *     malformed JSON, array, string, number, null, invalid UTF-8, 65537 bytes
 *     (ASCII and multibyte), and a Content-Length declaration over 64 KiB:
 *     400 `{ error }`, with no ownership check, no isRunning, no kill, no
 *     releaseAutoYes, no starting clear, no ledger write, no message delete
 *     and no broadcast. The Content-Length over row also reads no body bytes.
 */

export const TARGET_KEYS = ['instanceId', 'instance', 'cliTool', 'cliToolId'] as const;

export type QueryAxis = 'none' | 'instance' | 'cliTool' | 'both';

export const QUERIES: readonly QueryAxis[] = ['none', 'instance', 'cliTool', 'both'];

/** The killed (tool:instance) set each query stops with the running fixture. */
const KILLED_BY_QUERY: Record<QueryAxis, string[]> = {
  none: ['claude:claude', 'codex:codex'],
  instance: ['codex:codex'],
  cliTool: ['claude:claude'],
  both: ['codex:codex'],
};

const REJECTED_BODIES = new Set([
  'target-key-null',
  'target-key-empty-string',
  'malformed-json',
  'array',
  'string',
  'number',
  'null',
  'invalid-utf8',
  'boundary-65537',
  'boundary-multibyte-65537',
  'content-length-over',
]);

export const ZERO_EFFECTS: Record<string, number> = {
  ownership: 0,
  isRunning: 0,
  killSession: 0,
  releaseAutoYes: 0,
  forgetLaunchRoleEvidence: 0,
  clearSessionStarting: 0,
  ledger: 0,
  messageDeletes: 0,
  deleteSessionState: 0,
  recomputeLastUserMessage: 0,
  broadcast: 0,
  stopPollers: 0,
};

export interface Observation {
  status: number;
  killed: string[];
  errorShape: 'error-only' | 'unexpected' | null;
  zeroChecks: Record<string, number> | null;
  /** `request.arrayBuffer` calls observed only on the Content-Length over row; null elsewhere. */
  bodyRead: number | null;
}

function rejectsBody(body: unknown): boolean {
  return (
    typeof body === 'string' &&
    (body.startsWith('target-key:') || REJECTED_BODIES.has(body))
  );
}

/** The expectation of one row (body id × query axis). */
export function bodyTargetObservation(row: Record<string, unknown>): Observation {
  const body = row.body;
  const query = row.query as QueryAxis;
  if (rejectsBody(body)) {
    return {
      status: 400,
      killed: [],
      errorShape: 'error-only',
      zeroChecks: { ...ZERO_EFFECTS },
      bodyRead: body === 'content-length-over' ? 0 : null,
    };
  }
  return {
    status: 200,
    killed: [...KILLED_BY_QUERY[query]].sort(),
    errorShape: null,
    zeroChecks: null,
    bodyRead: null,
  };
}
