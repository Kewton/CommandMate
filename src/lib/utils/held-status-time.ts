/**
 * The clock time shown beside a status that tmux has not re-confirmed
 * (Issue #5027).
 *
 * @module lib/utils/held-status-time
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
