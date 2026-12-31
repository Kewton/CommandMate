/**
 * Would a server started now be reachable from outside without a token
 * (Issue #5021)?
 *
 * `commandmate remote` publishes a loopback port, and what it published can
 * outlive the server that was behind it. The next server on that port is then
 * published too, whether or not it asks for a token.
 *
 * This is the decision only. It reads and writes nothing, so that the CLI and
 * the server give the same answer; the records are read by
 * `src/cli/utils/remote-state.ts`. The CLI build has no path aliases, so an
 * import added here has to be a relative one.
 *
 * @module lib/server/remote-exposure
 */

/**
 * Whose record it is: the place this installation records its own sessions in,
 * or another one. Only the first may be closed from here.
 */
export type RecordPlace = 'own' | 'other';

/** What could not be read. Each needs a different thing from the user. */
export type UnreadableKind = 'record' | 'marker' | 'marker-list';

/** One place that was looked at and was not empty. */
export type RemoteReading =
  | {
      kind: 'record';
      place: RecordPlace;
      path: string;
      /** The process that held the session open is known to be gone. */
      gone: boolean;
      /** Only what the decision needs. The URL and the handle stay with the record. */
      state: {
        provider: string;
        expiresAt: number;
        opening?: true;
        server: { port: number; remoteIngressPort: number | null };
      };
    }
  | { kind: 'unreadable'; place: RecordPlace; what: UnreadableKind; path: string };

export type ExposureVerdict =
  | { kind: 'safe' }
  | { kind: 'exposed'; place: RecordPlace; path: string; provider: string; port: number }
  | { kind: 'unknown'; place: RecordPlace; what: UnreadableKind; path: string };

/** What decides whether the main port asks for a token. */
export interface MainPortAuth {
  /** The token hash is one the server accepts, not merely present. */
  tokenValid: boolean;
  /** `CM_AUTH_SCOPE` */
  scope: string | undefined;
}

/**
 * Whether the main port asks every request for a token.
 *
 * Under `remote-only` it does not: only the listener made for the Provider
 * does. A caller that gets true needs no records, and need not read any.
 *
 * @param auth - The authentication the server will run with
 */
export function isMainPortProtected({ tokenValid, scope }: MainPortAuth): boolean {
  return tokenValid && scope !== 'remote-only';
}

/**
 * Decide whether the main port may be opened.
 *
 * An expired session and one that was still being opened count like any other:
 * nothing closes a session when its time is up, and a half-opened one may
 * already be reachable.
 *
 * With several findings, the one the caller can do least about is the answer.
 * Closing its own session would not help while another reason remains, and it
 * would cost the user that session for nothing.
 *
 * @param input - The port and authentication of the server, and what was found
 */
export function judgeExposure(
  input: MainPortAuth & { mainPort: number; records: readonly RemoteReading[] }
): ExposureVerdict {
  if (isMainPortProtected(input)) return { kind: 'safe' };

  let exposed: Extract<ExposureVerdict, { kind: 'exposed' }> | null = null;
  for (const reading of input.records) {
    if (reading.kind === 'unreadable') {
      // It may name any port.
      return { kind: 'unknown', place: reading.place, what: reading.what, path: reading.path };
    }
    if (reading.gone) continue;

    const { place, path, state } = reading;
    const port = state.server.remoteIngressPort ?? state.server.port;
    if (port !== input.mainPort) continue;
    if (exposed === null || (exposed.place === 'own' && place === 'other')) {
      exposed = { kind: 'exposed', place, path, provider: state.provider, port };
    }
  }
  return exposed ?? { kind: 'safe' };
}
