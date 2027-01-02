/**
 * The clock time shown beside a status that tmux has not re-confirmed
 * (Issue #5027), for the screens and the CLI alike (Issue #5036).
 *
 * Nothing is imported here: `commandmate ls` and `commandmate peers` read this
 * file, and the CLI build has neither React nor the `@/` paths.
 *
 * @module lib/utils/confirmed-time
 */

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Epoch milliseconds → `HH:MM:SS` in the viewer's own time zone, 24-hour.
 *
 * Built from the local parts rather than `toLocaleTimeString`: some engines
 * answer `24:05:09` for five past midnight when asked for a 24-hour clock, and
 * the result must not change with the display language.
 */
export function formatConfirmedTime(epochMs: number): string {
  const date = new Date(epochMs);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map(twoDigits).join(':');
}

/**
 * Whether a value read off the wire is a moment {@link formatConfirmedTime} can
 * write. A finite number is not enough: `1e16` is past the last moment a `Date`
 * holds, and would be written `NaN:NaN:NaN`.
 */
export function isConfirmedTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(new Date(value).getTime());
}
