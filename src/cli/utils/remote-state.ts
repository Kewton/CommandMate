/**
 * Persisted state of one `commandmate remote` session (Issue #1937, R9).
 *
 * Design: `docs/design/remote-qr-pairing-1937.md` §6.3.
 *
 * ## Why this file exists at all
 *
 * `remote stop` must undo exactly what `remote up` created and nothing else.
 * The Provider interface enforces that structurally — `stop()` takes a
 * `RemoteHandle` and there is no `reset()` / `cleanupAll()` to reach for — but
 * the two commands are separate processes, so the handle has to survive on
 * disk between them. This module is that hop, and nothing more: it stores, it
 * does not interpret.
 *
 * ## Why "unreadable" is not "guess"
 *
 * `readRemoteState()` answers `null` for absent, unparseable and structurally
 * wrong alike, and `remote stop` turns all three into "I do not know what to
 * clean up" and exits SUCCESS (§6.3-4). That is deliberate and is the whole
 * reason the reader validates rather than casts: a half-read state file must
 * never become a Provider teardown aimed at configuration the user created.
 * `stop.ts` treats a stale PID file the same way.
 *
 * ## Format
 *
 * Plain JSON with a `schemaVersion`, not `PidManager`'s hybrid
 * "bare PID line + JSON line" shape. That format exists so a CLI predating
 * #1354 can still `parseInt()` the first line; nothing has ever read this file,
 * so there is no such reader to stay compatible with, and a PID is not what
 * this record is about.
 *
 * The file is written 0600 like the pairing handoff. It holds no secret — the
 * pairing code and the session token are never in it — but it names a public
 * URL that reaches this machine, and that is not something to leave
 * world-readable.
 *
 * ## Whose record it is (Issue #5020)
 *
 * The path is shared by every `commandmate remote` on this machine, and closing
 * a session takes long enough for another terminal to write its own record
 * there. So a caller that already wrote one changes the file only through the
 * functions below that read it back first. Each of them is synchronous: an
 * `await` between the comparison and the change would make it worthless.
 *
 * ## Looking before a server is started (Issue #5021)
 *
 * `readRemoteState()` answers null for "none" and "unreadable" alike, which is
 * right for closing and wrong for opening: a server without authentication must
 * not start on the strength of a record nobody could read. `inspectRemoteState()`
 * and `inspectRemoteRecords()` tell the two apart. The second also looks at the
 * places other installations on this machine record their sessions in.
 */

import { createHash } from 'crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { homedir, tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'path';
import { isDeepStrictEqual } from 'util';

import { ensureConfigDir, getConfigDir, isGlobalInstall } from './install-context';
import type { RemoteHandle, RemoteProviderId } from '../../lib/remote';
import type { RecordPlace, RemoteReading } from '../../lib/server/remote-exposure';
import { isInsideVitestWorker } from '../../lib/test-run-detection';

/** File name inside the config directory (`~/.commandmate` for global installs). */
export const REMOTE_STATE_FILE_NAME = 'remote.json';

/** Owner read/write only. Asserted by tests, not merely intended. */
export const REMOTE_STATE_FILE_MODE = 0o600;

/**
 * Bumped when a field changes meaning. A reader that does not recognise the
 * version returns null, which routes to "nothing to clean up" rather than to a
 * teardown driven by a record it does not understand.
 */
export const REMOTE_STATE_SCHEMA_VERSION = 1;

/**
 * How far authentication reached for one remote session (Issue #2489).
 *
 *  - `all` — every listener authenticates. The pre-#2489 behaviour and the
 *    default, and what an older state file (which has no such field) means.
 *  - `remote-only` — the Provider's listener authenticates; the loopback
 *    listener the user's own browser and CLI talk to does not.
 */
export type RemoteAuthScope = 'all' | 'remote-only';

/** What one remote session recorded for the commands that come after it. */
export interface RemoteState {
  schemaVersion: number;
  /**
   * Issue #5020: the session was still being opened when this was written.
   *
   * Absent once it is published, and in every file written before #5020. It is
   * what lets `remote stop` close a session whose `remote up` never finished.
   */
  opening?: true;
  /** Which Provider is holding the door open. */
  provider: RemoteProviderId;
  /**
   * Public URL the Provider published. Not a secret; the pairing code is.
   * Empty only while `opening`, when the Provider does not know it yet.
   */
  url: string;
  /** ISO timestamp of when `remote up` finished. */
  startedAt: string;
  /**
   * Epoch ms at which the outside door closes (`--expires`).
   *
   * This is the Provider's deadline only. The server's own token expiry is
   * fixed independently at startup by `CM_AUTH_EXPIRE` -> `computeExpireAt()`,
   * and the server is NOT stopped when this passes: killing it would take the
   * user's local session down with the remote one (§5.3).
   */
  expiresAt: number;
  /** Where the pairing handoff went, and when the code dies. */
  pairing: {
    /** Absolute path passed to the server as `CM_REMOTE_PAIRING_FILE`. */
    filePath: string;
    /** Epoch ms after which the pairing code is refused (`--pairing-expires`). */
    expiresAt: number;
  };
  /** The Provider's own receipt. The only thing `stop()` is allowed to act on. */
  handle: RemoteHandle;
  /** The server this session exposed, for `remote status`. */
  server: {
    pid: number | null;
    port: number;
    /**
     * Issue #2489: the extra loopback port the Provider was pointed at, when
     * `--auth remote-only` was used. Null (or absent, in a file written before
     * #2489) when the Provider fronts `port` itself.
     *
     * Recorded for `remote status` only. `remote stop` does not close it: the
     * listener lives in the server process and there is no way to retract one
     * socket without restarting the server, which §5.3 forbids — stopping the
     * server would take the local session down with the remote one. Closing the
     * Provider is what makes it unreachable, and the listener itself is
     * loopback-only and authenticates every request, so what is left behind is a
     * socket no less protected than the main port under `--auth all`.
     */
    remoteIngressPort?: number | null;
  };
  /**
   * Issue #2489: the `--auth` value this session ran with.
   *
   * Optional so a state file written before #2489 still validates — `remote
   * stop` reading `null` for an unrecognised record would orphan a live tunnel,
   * which is a far worse failure than a missing display field. Absent reads as
   * `all`, which is what those sessions were.
   */
  authScope?: RemoteAuthScope;
}

/** The place every installation on this machine can find, below the home directory. */
const SHARED_DIR_NAME = '.commandmate';

/** Holds one marker per other place a session was recorded in, below the shared place. */
const MARKERS_DIR_NAME = 'remote-records';

const MARKER_SCHEMA_VERSION = 1;

/**
 * The only names read as markers. A temporary file left by a killed process, or
 * a `.DS_Store`, must not keep every server on the machine from starting.
 */
const MARKER_FILE_NAME = /^[0-9a-f]{16}\.json$/;

/**
 * A test reached for a record outside the temporary directory (Issue #5021).
 *
 * Its own type so that no `catch` turns it into "unreadable", a refusal or an
 * exit code: the test has to fail, before it touches a session that is really
 * open on the machine that runs it.
 */
export class RemoteTestPathError extends Error {
  constructor(target: string) {
    super(
      `[Issue #5021] Refusing to touch ${target} under test: it is outside the temp directory. ` +
        'A test that reaches remote session records must keep them under os.tmpdir().'
    );
    this.name = 'RemoteTestPathError';
  }
}

/**
 * The real path, also of something that does not exist yet: that of its nearest
 * existing ancestor, with the rest joined on.
 *
 * For comparing places only. What is shown to the user is the path as it was
 * put together.
 */
function physicalPath(target: string): string {
  const absolute = resolve(target);
  let existing = absolute;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    rest.unshift(basename(existing));
    existing = parent;
  }
  try {
    return join(realpathSync(existing), ...rest);
  } catch {
    // Not resolvable, so it can only be compared as it is written.
    return absolute;
  }
}

/**
 * Inside a Vitest worker, refuse any path outside the temporary directory. Does
 * nothing anywhere else.
 *
 * @param target - The path about to be read, written or removed
 * @throws {RemoteTestPathError} Before anything was touched
 */
function assertTestRecordPath(target: string): void {
  if (!isInsideVitestWorker()) return;
  const root = physicalPath(tmpdir());
  if (!physicalPath(target).startsWith(root + sep)) throw new RemoteTestPathError(target);
}

/**
 * Absolute path of the state file.
 *
 * @returns `<configDir>/remote.json`
 */
export function getRemoteStatePath(): string {
  return join(getConfigDir(), REMOTE_STATE_FILE_NAME);
}

/**
 * Inside a Vitest worker, refuse to close a session whose record or pairing
 * file is outside the temporary directory. Does nothing anywhere else.
 *
 * The pairing file is looked at by itself: closing removes it first, and its
 * path comes from the record.
 *
 * @param state - The session about to be closed
 * @throws {RemoteTestPathError} Before anything was touched
 */
export function assertTestSessionPaths(state: RemoteState): void {
  if (!isInsideVitestWorker()) return;
  assertTestRecordPath(getRemoteStatePath());
  assertTestRecordPath(state.pairing.filePath);
}

/**
 * Put `content` at `target` in one step, with mode 0600.
 *
 * Written beside the target and renamed over it, so a failure or a kill at any
 * point leaves either the old record or the new one: the record may be the only
 * way to find a session that is still reachable (Issue #5020). The new file is
 * always a fresh one, because `writeFileSync`'s `mode` is only honoured on
 * creation.
 *
 * @param target - Absolute path of the record
 * @param content - Exact contents
 * @throws When it could not be replaced; the previous record is untouched
 */
function replaceRecordFile(target: string, content: string | Buffer): void {
  assertTestRecordPath(target);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${process.pid}.tmp`;
  // Left by a killed process that had the same PID.
  rmSync(temporary, { force: true });
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode: REMOTE_STATE_FILE_MODE });
    chmodSync(temporary, REMOTE_STATE_FILE_MODE);
    renameSync(temporary, target);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // The failure being thrown below is the one that explains what happened.
    }
    throw error;
  }
}

/**
 * Leave a marker in the shared place, so that other installations on this
 * machine find the record written at `recordPath` (Issue #5021).
 *
 * It says only that a session was once recorded there, so it is never removed
 * and is right whether or not the record still exists. One that already says so
 * is not written again: finishing a session must not fail for its marker.
 *
 * @param recordPath - Absolute path of the record about to be written
 * @throws When it could not be written
 */
function leaveMarker(recordPath: string): void {
  const sharedDir = getSharedRemoteDir();
  if (sharedDir === null) return;
  const place = physicalPath(dirname(recordPath));
  // Every installation looks there anyway.
  if (place === physicalPath(sharedDir)) return;

  const name = `${createHash('sha256').update(place).digest('hex').slice(0, 16)}.json`;
  const markerPath = join(sharedDir, MARKERS_DIR_NAME, name);
  const present = readMarker(markerPath);
  if (present !== null && present !== 'none' && present.recordPath === recordPath) return;
  replaceRecordFile(
    markerPath,
    JSON.stringify({ schemaVersion: MARKER_SCHEMA_VERSION, recordPath }, null, 2)
  );
}

/**
 * Write the state file with mode 0600, whatever was there before.
 *
 * @param state - The session record to persist
 * @param filePath - Override for the destination, for tests
 * @throws When it, or the marker that leads to it, could not be written
 */
export function writeRemoteState(state: RemoteState, filePath?: string): void {
  const target = filePath ?? join(ensureConfigDir(), REMOTE_STATE_FILE_NAME);
  // The marker first: a session that other installations cannot find must not
  // be recorded, and so not opened either.
  if (filePath === undefined) leaveMarker(target);
  replaceRecordFile(target, JSON.stringify(state, null, 2));
}

/**
 * @param target - Absolute path of the record
 * @returns Its exact bytes, or null when there is no file
 * @throws When there is something at the path that cannot be read; the message
 *   names the path
 */
function readRecordBytes(target: string): Buffer | null {
  assertTestRecordPath(target);
  try {
    return readFileSync(target);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    if (failure.code === 'ENOENT') return null;
    // Node leaves the path out once the file is open, as it is for a directory.
    // The user has to know what to look at (Issue #5020).
    if (!failure.message.includes(target)) failure.message += ` '${target}'`;
    throw failure;
  }
}

/**
 * Whether the record on disk is the given one, compared as a whole.
 *
 * @param own - The record the caller wrote or read earlier
 * @returns `own`, `missing`, or `other` for anything not shown to be the same
 */
function matchRecordOnDisk(own: RemoteState): 'own' | 'missing' | 'other' {
  let onDisk: unknown;
  try {
    const bytes = readRecordBytes(getRemoteStatePath());
    if (bytes === null) return 'missing';
    onDisk = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    if (error instanceof RemoteTestPathError) throw error;
    // Unreadable or not JSON, so it cannot be the record that was written.
    return 'other';
  }
  // Through JSON as well, so both sides have lost the same things.
  return isDeepStrictEqual(onDisk, JSON.parse(JSON.stringify(own))) ? 'own' : 'other';
}

/**
 * @param own - The record the caller wrote earlier
 * @returns true when that record is still the one on disk
 */
export function isRemoteStateOnDisk(own: RemoteState): boolean {
  return matchRecordOnDisk(own) === 'own';
}

/**
 * Record a session that is about to be opened, keeping what it replaces.
 *
 * @param opening - The record, with `opening` set
 * @returns The exact bytes that were there, readable as a record or not; null
 *   when there was nothing
 * @throws When it could not be written, or when what is there could not be kept;
 *   the previous record is untouched
 */
export function openRemoteState(opening: RemoteState): Buffer | null {
  const earlier = readRecordBytes(getRemoteStatePath());
  writeRemoteState(opening);
  return earlier;
}

/**
 * Replace the caller's own opening record with the finished one.
 *
 * @param opening - The record {@link openRemoteState} wrote
 * @param state - The finished record
 * @returns false, having written nothing, when that record is no longer there
 * @throws When it could not be written; the opening record is untouched
 */
export function completeRemoteState(opening: RemoteState, state: RemoteState): boolean {
  if (matchRecordOnDisk(opening) !== 'own') return false;
  writeRemoteState(state);
  return true;
}

/**
 * Put back what {@link openRemoteState} replaced, once the caller's own session
 * is known to be closed.
 *
 * Also when there is no record at all: another command may have removed the
 * caller's, and the earlier session still needs one. A record someone else wrote
 * is left alone.
 *
 * @param own - The record being given up
 * @param earlier - The bytes to put back
 * @throws When they could not be written. The caller's own record is gone by
 *   then: it names a session that no longer exists.
 */
export function restoreRemoteState(own: RemoteState, earlier: Buffer): void {
  const match = matchRecordOnDisk(own);
  if (match === 'other') return;
  try {
    replaceRecordFile(getRemoteStatePath(), earlier);
  } catch (error) {
    if (match === 'own') removeRemoteState();
    throw error;
  }
}

/**
 * Delete the record if it is still the given one.
 *
 * @param own - The record the caller wrote or read earlier
 */
export function removeOwnRemoteState(own: RemoteState): void {
  if (matchRecordOnDisk(own) === 'own') removeRemoteState();
}

/**
 * Read and validate the state file.
 *
 * @param filePath - Override for the source, for tests
 * @returns The state, or null when it is absent, unreadable or not this schema
 */
export function readRemoteState(filePath?: string): RemoteState | null {
  const target = filePath ?? getRemoteStatePath();
  assertTestRecordPath(target);

  let raw: string;
  try {
    raw = readFileSync(target, 'utf8');
  } catch {
    return null;
  }

  return parseRemoteState(raw);
}

/**
 * @param text - Contents of a state file
 * @returns The state, or null when it is unparseable or not this schema
 */
export function parseRemoteState(text: string): RemoteState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  return isRemoteState(parsed) ? parsed : null;
}

/** What is at one place a record can be. */
export type RemoteStateInspection =
  | { kind: 'none' }
  | { kind: 'record'; state: RemoteState; gone: boolean }
  | { kind: 'unreadable' };

/**
 * Whether the failure says that there is nothing at the path. A file where a
 * directory should be says so too: nothing can be below it.
 */
function saysAbsent(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Whether the process behind a session is known to be gone, and the session
 * with it.
 *
 * Only a Tunnel is a process; what Tailscale serves outlives every process
 * here. Any answer but "no such process" leaves the session standing, and so
 * does a number that was given to another process since.
 */
function isKnownGone({ provider, handle }: RemoteState): boolean {
  if (provider !== 'cloudflare-quick') return false;
  const { pid } = handle.owned;
  // 0 and negative numbers address process groups, and 1 is never a Tunnel.
  if (pid === null || !Number.isInteger(pid) || pid < 2) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * Look at one record, telling "there is none" from "it cannot be read".
 *
 * @param filePath - Absolute path of the record
 * @returns `none` only when nothing can be there; everything else that is not a
 *   record of this schema is `unreadable`
 */
export function inspectRemoteState(filePath: string): RemoteStateInspection {
  assertTestRecordPath(filePath);

  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    return saysAbsent(error) ? { kind: 'none' } : { kind: 'unreadable' };
  }

  const state = parseRemoteState(text);
  if (state === null) return { kind: 'unreadable' };
  return { kind: 'record', state, gone: isKnownGone(state) };
}

/**
 * The place shared by every installation on this machine.
 *
 * Not `getConfigDir()`: from a checkout that is the checkout.
 *
 * @param insideWorker - defaults to {@link isInsideVitestWorker}; a test passes
 *   `false` to ask how a process outside Vitest would answer
 * @returns Its path, or null when this user has no home directory: then no
 *   session was recorded there either
 */
export function getSharedRemoteDir(insideWorker: boolean = isInsideVitestWorker()): string | null {
  const replacement = insideWorker ? process.env.CM_REMOTE_SHARED_DIR : undefined;
  if (replacement) return replacement;
  try {
    return join(homedir(), SHARED_DIR_NAME);
  } catch {
    // Neither HOME nor an entry for the user. See `@returns`.
    return null;
  }
}

/**
 * Path of the record this installation writes, for looking at it.
 *
 * @param sharedDir - Answer of {@link getSharedRemoteDir}
 * @returns The path, with `known` false when the directory could not be
 *   determined and may hold a record; null when there can be none
 */
function locateOwnRecord(sharedDir: string | null): { path: string; known: boolean } | null {
  try {
    return { path: getRemoteStatePath(), known: true };
  } catch {
    // Not dropped: the caller reports the place as unreadable. The exception is
    // a global installation without a home directory, which has no place at all.
    if (!isGlobalInstall()) return { path: REMOTE_STATE_FILE_NAME, known: false };
    if (sharedDir === null) return null;
    return { path: join(sharedDir, REMOTE_STATE_FILE_NAME), known: false };
  }
}

/** Where a marker says a record is, `none` when the marker is gone, or null when it cannot be read. */
function readMarker(markerPath: string): { recordPath: string } | 'none' | null {
  assertTestRecordPath(markerPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(markerPath, 'utf8'));
  } catch (error) {
    return saysAbsent(error) ? 'none' : null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { schemaVersion, recordPath } = parsed as Record<string, unknown>;
  if (schemaVersion !== MARKER_SCHEMA_VERSION) return null;
  if (typeof recordPath !== 'string' || !isAbsolute(recordPath)) return null;
  return { recordPath };
}

/** Names of the markers below `dir`, or null when it cannot be listed. */
function listMarkers(dir: string): string[] | null {
  assertTestRecordPath(dir);
  try {
    return readdirSync(dir).filter((name) => MARKER_FILE_NAME.test(name)).sort();
  } catch (error) {
    return saysAbsent(error) ? [] : null;
  }
}

/**
 * Look at every place a session of this machine may be recorded in
 * (Issue #5021): this installation's own, the shared one, and those the markers
 * in the shared one point at.
 *
 * Reads only. A place that holds nothing is not listed, and one that is reached
 * in two ways is listed once, as the caller's own if it is that.
 *
 * @param insideWorker - See {@link getSharedRemoteDir}
 * @returns What was found, and what could not be read
 */
export function inspectRemoteRecords(
  insideWorker: boolean = isInsideVitestWorker()
): RemoteReading[] {
  const readings: RemoteReading[] = [];
  const seen = new Set<string>();

  const look = (place: RecordPlace, path: string): void => {
    const physical = physicalPath(path);
    if (seen.has(physical)) return;
    seen.add(physical);

    const found = inspectRemoteState(path);
    if (found.kind === 'none') return;
    if (found.kind === 'unreadable') {
      readings.push({ kind: 'unreadable', place, what: 'record', path });
      return;
    }
    const { provider, expiresAt, opening, server } = found.state;
    readings.push({
      kind: 'record',
      place,
      path,
      gone: found.gone,
      state: {
        provider,
        expiresAt,
        ...(opening ? { opening } : {}),
        server: { port: server.port, remoteIngressPort: server.remoteIngressPort ?? null },
      },
    });
  };

  const sharedDir = getSharedRemoteDir(insideWorker);

  const own = locateOwnRecord(sharedDir);
  if (own?.known) look('own', own.path);
  else if (own) readings.push({ kind: 'unreadable', place: 'own', what: 'record', path: own.path });

  if (sharedDir === null) return readings;
  look('other', join(sharedDir, REMOTE_STATE_FILE_NAME));

  const markersDir = join(sharedDir, MARKERS_DIR_NAME);
  const names = listMarkers(markersDir);
  if (names === null) {
    readings.push({ kind: 'unreadable', place: 'other', what: 'marker-list', path: markersDir });
    return readings;
  }
  for (const name of names) {
    const markerPath = join(markersDir, name);
    const marker = readMarker(markerPath);
    if (marker === null) {
      readings.push({ kind: 'unreadable', place: 'other', what: 'marker', path: markerPath });
    } else if (marker !== 'none') {
      look('other', marker.recordPath);
    }
  }
  return readings;
}

/**
 * Delete the state file. Idempotent — a missing file is success.
 *
 * @param filePath - Override for the target, for tests
 */
export function removeRemoteState(filePath?: string): void {
  try {
    const target = filePath ?? getRemoteStatePath();
    assertTestRecordPath(target);
    unlinkSync(target);
  } catch (error) {
    if (error instanceof RemoteTestPathError) throw error;
    // Already gone: the state we wanted.
  }
}

/**
 * Structural check for a parsed state file.
 *
 * Every field `remote stop` and `remote status` read is checked, because the
 * cost of being wrong is asymmetric: a rejected record costs the user one
 * "nothing to clean up" message, an accepted-but-wrong one aims a Provider
 * teardown at a handle nobody wrote.
 *
 * @param value - Parsed JSON
 * @returns true when the value is a state record of the current schema
 */
export function isRemoteState(value: unknown): value is RemoteState {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;

  if (record.schemaVersion !== REMOTE_STATE_SCHEMA_VERSION) return false;
  if (record.provider !== 'tailscale-serve' && record.provider !== 'cloudflare-quick') return false;
  if (record.opening !== undefined && record.opening !== true) return false;
  const opening = record.opening === true;
  if (typeof record.url !== 'string' || (record.url.length === 0 && !opening)) return false;
  if (typeof record.startedAt !== 'string') return false;
  if (typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt)) return false;

  const pairing = record.pairing as Record<string, unknown> | undefined;
  if (typeof pairing !== 'object' || pairing === null) return false;
  if (typeof pairing.filePath !== 'string' || pairing.filePath.length === 0) return false;
  if (typeof pairing.expiresAt !== 'number' || !Number.isFinite(pairing.expiresAt)) return false;

  const server = record.server as Record<string, unknown> | undefined;
  if (typeof server !== 'object' || server === null) return false;
  if (server.pid !== null && typeof server.pid !== 'number') return false;
  if (typeof server.port !== 'number') return false;
  // Issue #2489: present-and-wrong is rejected; absent is accepted and reads as
  // "this session predates --auth", which is the compatibility this field needs.
  if (
    server.remoteIngressPort !== undefined &&
    server.remoteIngressPort !== null &&
    typeof server.remoteIngressPort !== 'number'
  ) {
    return false;
  }
  if (
    record.authScope !== undefined &&
    record.authScope !== 'all' &&
    record.authScope !== 'remote-only'
  ) {
    return false;
  }

  const { handle } = record;
  if (!isRemoteHandle(handle)) return false;
  // Issue #5020: an opening record exists only so that the session can be
  // closed. One that names nothing to close would be reported as closed.
  return opening ? namesSomethingToClose(handle) : handle.url.length > 0;
}

/**
 * @param handle - A structurally valid handle
 * @returns true when it names a process or a configuration entry
 */
function namesSomethingToClose({ owned }: RemoteHandle): boolean {
  return owned.pid !== null || Object.keys(owned.revert ?? {}).length > 0;
}

/**
 * @param value - Candidate handle from a parsed state file
 * @returns true when the value carries everything `stop()` needs
 */
function isRemoteHandle(value: unknown): value is RemoteHandle {
  if (typeof value !== 'object' || value === null) return false;
  const handle = value as Record<string, unknown>;

  if (handle.provider !== 'tailscale-serve' && handle.provider !== 'cloudflare-quick') return false;
  if (typeof handle.url !== 'string') return false;

  const owned = handle.owned as Record<string, unknown> | undefined;
  if (typeof owned !== 'object' || owned === null) return false;
  if (owned.pid !== null && typeof owned.pid !== 'number') return false;
  if (owned.revert !== null && (typeof owned.revert !== 'object' || owned.revert === undefined)) {
    return false;
  }

  // `preexisting` is deliberately `unknown` in the interface: its shape is the
  // Provider's business, and `planStop()` narrows it itself. Requiring the key
  // to be present is as far as this reader can honestly go.
  return 'preexisting' in handle;
}
