/**
 * The judge of the table contract, as a pure function of one value `facts` (Issue #4664 PR-2b α;
 * r6.5 §1-1, T2).
 *
 * docs/orchestrate/team.md §6-2 says a change to one of five areas — the send path and relay,
 * locks, data (migrations, DB writes), the public API and CLI contract, the gate and verification
 * definitions — is written from the start as invariants + a table test of every combination,
 * red first. This module is the code's copy of that rule and its one judge:
 *
 * - `RISK_AREAS` (team.md's words; a docs test binds the two), `AREA_PATHS` (the five as scope
 *   globs), `AREA_EXCLUSIONS` (files that carry an area's marker but are outside it on purpose);
 * - `requireReason`, `areasOf`, `sidecarShapeProblem`;
 * - `judgeOnValues`: the steps on values (1, 2b〜6) — another item, a change with no contract, a
 *   waiver, the declared areas and the table;
 * - `actsOf` and `judgeFacts`: the front steps (the marker, the own commits, the root) and the steps
 *   on values. Nothing outside `judgeFacts` decides a verdict.
 *
 * `facts = { item, baseRef, head, marker, history, root, changes, sidecar }` is what table-read.mjs
 * readTableInput read (r6.5 §1-2). The judge reads nothing else: no fs, no process, no clock, no
 * child process; its only import is glob-path.mjs. table-contract.mjs re-exports the areas and the
 * checks for its callers.
 */
import { matchesPath } from './glob-path.mjs';

/** The five areas of team.md §6-2, in its order and its words (I7). */
export const RISK_AREAS = Object.freeze({
  send: '送信の経路と relay',
  lock: 'ロック',
  data: 'データ（migration・DB の書き込み）',
  'public-contract': '公開の API と CLI の契約',
  gate: 'ゲートと検証の定義',
});

/**
 * The five areas as scope globs (read as the scope gate reads them: `[` `]` literal). Wide on
 * purpose (human decision 12-01 Q1); a change that hits one by accident declares
 * `risk: { none: "<reason>" }`.
 */
export const AREA_PATHS = Object.freeze({
  send: [
    'src/lib/session/**',
    'src/lib/tmux/**',
    'src/lib/relay/**',
    'src/lib/send-outcome/**',
    'src/lib/cli-tools/**',
    'src/lib/polling/**',
    'src/lib/prompt-answer-sender.ts',
    'src/lib/session-key-sender.ts',
    'src/lib/timer-manager.ts',
    'src/app/api/worktrees/[id]/{send,direct-input,special-keys,interrupt,respond,prompt-response,terminal}/**',
    'src/hooks/{useSpecialKeys,useDirectInput}.ts',
    'src/types/{terminal-keys,cli-tool-contracts}.ts',
  ],
  lock: [
    '**/*-lock.{ts,tsx,mjs,sh}',
    '**/*-lock-*.{ts,mjs}',
    '**/machine-lock*',
    'src/lib/updates/**',
    'scripts/flow/flow.mjs',
  ],
  data: [
    'src/lib/db/**',
    'src/lib/job-executor.ts',
    'src/lib/mem/**',
    'src/lib/push/{delivery-health,prompt-card-state}.ts',
    'src/lib/schedule-manager.ts',
    'src/lib/skills/{installed-state,operation-audit}.ts',
    'src/lib/cron-parser.ts',
    'scripts/init-and-migrate.ts',
    'scripts/migrate-*.ts',
    'scripts/clean-duplicate-messages.ts',
    'scripts/cleanup-startup-banner-rows.mjs',
    'scripts/history/**',
  ],
  'public-contract': [
    'src/app/api/**',
    'src/cli/**',
    'bin/**',
    'src/types/**',
    'src/lib/ws-server.ts',
    'src/lib/realtime/**',
    'src/lib/tasks/contract-parser.ts',
  ],
  gate: [
    '.commandmate/verify.yaml',
    '.github/workflows/**',
    'src/lib/verification/**',
    'scripts/orchestrate/**',
    'scripts/{run-related-unit-tests,changelog-fragments,count-suppressions,run-lint-sh-if-changed,check-claudemd-size}.mjs',
    'tests/unit/guards/**',
    'tests/helpers/table-test.ts',
    'eslint.config.*',
    'tsconfig*.json',
    'vitest.config.*',
    'package.json',
    '.claude/commands/orchestrate.md',
  ],
});

/**
 * Files that carry an area's marker but are outside AREA_PATHS on purpose (I8). Read by the guard
 * tests/unit/guards/area-paths-markers-4664.test.ts only; a pattern here never removes a file
 * from an area.
 */
export const AREA_EXCLUSIONS = Object.freeze({
  'src/components/worktree/{NavigationButtons,UnsentComposerBar}.tsx':
    '画面が送信の API を呼ぶだけ。打鍵は API の側（src/app/api/worktrees/[id]/… と src/lib/session）で send に当たる',
  'src/config/cli-tool-timing-config.ts': '待ち時間の定数。send-keys の語はコメントの中だけ',
  'src/lib/hooks/**': '生成する hook の設定の文字列の中の語。tmux へは打たない',
  'src/lib/history/user-turn-recorder.ts': '記録の分類のコメントの中の語（tmux send-keys を打つ外のスクリプトの話）。打鍵はしない',
  'scripts/agent-health/**': '日次の確認の道具（隔離の tmux に打つ）。製品の送信の経路でない',
  'scripts/canary/**': 'canary の道具（隔離の tmux に打つ）。製品の送信の経路でない',
  'scripts/spike/**': '実験のスクリプト。製品の経路でない',
  'scripts/measure-tile-polling/**': '計測の道具（計測用の DB に行を入れる）。製品の DB の書き込みの経路でない',
});

/** The file whose presence turns the judge on: in the head, and at the branch's root (I4). */
export const TABLE_GATE_MARKER = 'scripts/orchestrate/table-gate.json';

/**
 * The one reason check: a non-blank string, returned trimmed. Anything else pushes `message`
 * once and returns null.
 *
 * @param {unknown} value
 * @param {string} message
 * @param {string[]} problems
 * @returns {string | null}
 */
export function requireReason(value, message, problems) {
  if (typeof value !== 'string' || value.trim() === '') {
    problems.push(message);
    return null;
  }
  return value.trim();
}

/**
 * The areas `files` hit, in RISK_AREAS order; only areas with a hit are keys.
 *
 * @param {string[]} files repository-relative POSIX paths
 * @returns {Map<string, string[]>}
 */
export function areasOf(files) {
  /** @type {Map<string, string[]>} */
  const areas = new Map();
  for (const area of Object.keys(RISK_AREAS)) {
    const hit = files.filter((file) => AREA_PATHS[area].some((pattern) => matchesPath(pattern, file)));
    if (hit.length > 0) areas.set(area, hit);
  }
  return areas;
}

const AREA_IDS = Object.keys(RISK_AREAS);
const SIDECAR_TEST = /^tests\/[^\s]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SIDECAR_ORACLE = /^tests\/[^\s]+\.oracle\.tsx?$/;
/** The longest `writers.grep` a sidecar may carry. */
const MAX_GREP_LENGTH = 200;
const isMapping = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const climbs = (file) => file.split('/').includes('..');

/**
 * Whether a regular expression has a repeated group whose body repeats or alternates (`(a+)+`,
 * `([a-z]*)*`, `(a|aa)+`): the shapes that backtrack exponentially on a near miss. Read from the
 * source text; a character class and an escape are skipped. Errs on the refusing side.
 *
 * @param {string} source
 */
function backtracksBadly(source) {
  /** @type {Array<{ risky: boolean }>} */
  const stack = [];
  let lastClosed = null;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') {
      i += 1;
      lastClosed = null;
      continue;
    }
    if (ch === '[') {
      for (i += 1; i < source.length && source[i] !== ']'; i++) if (source[i] === '\\') i += 1;
      lastClosed = null;
      continue;
    }
    if (ch === '(') {
      stack.push({ risky: false });
      lastClosed = null;
      continue;
    }
    if (ch === ')') {
      lastClosed = stack.pop() ?? null;
      continue;
    }
    const repeats = ch === '*' || ch === '+' || (ch === '{' && /^\{\d*,?\d*\}/.test(source.slice(i)));
    if (repeats && lastClosed?.risky) return true;
    if (repeats || ch === '|') {
      for (const group of stack) group.risky = true;
    }
    lastClosed = null;
  }
  return false;
}

/**
 * What is wrong with a sidecar's meaning — `risk` null, `{ areas }` or `{ none }`; `table` null or
 * `{ test, oracle, writers }` — or null when nothing is. A hand edit can put anything there; the
 * judge never runs a path or a pattern it has not checked here. table-read.mjs reads a sidecar with
 * a problem as malformed.
 *
 * @param {unknown} sidecar
 * @returns {string | null}
 */
export function sidecarShapeProblem(sidecar) {
  if (!isMapping(sidecar)) return 'the sidecar is not a mapping';
  if (sidecar.item !== undefined && sidecar.item !== null && typeof sidecar.item !== 'string') return 'item is not a string';
  const { risk, table } = sidecar;
  if (risk !== undefined && risk !== null) {
    if (!isMapping(risk)) return 'risk is not { areas } nor { none }';
    const keys = Object.keys(risk);
    if (keys.length === 1 && keys[0] === 'none') {
      if (typeof risk.none !== 'string') return 'risk.none is not a string';
    } else if (keys.length === 1 && keys[0] === 'areas') {
      if (!Array.isArray(risk.areas) || risk.areas.length === 0) return 'risk.areas is not a non-empty list';
      const bad = risk.areas.filter((id) => typeof id !== 'string' || !AREA_IDS.includes(id));
      if (bad.length > 0) return `risk.areas names no area: ${bad.map(String).join(', ')}`;
    } else {
      return `risk has the keys ${keys.join(', ') || '(none)'}, not areas or none`;
    }
  }
  if (table !== undefined && table !== null) {
    if (!isMapping(table)) return 'table is not a mapping { test, oracle, writers }';
    if (typeof table.test !== 'string' || !SIDECAR_TEST.test(table.test) || climbs(table.test)) return `table.test is not a test file under tests/ (${String(table.test)})`;
    if (typeof table.oracle !== 'string' || !SIDECAR_ORACLE.test(table.oracle) || climbs(table.oracle)) {
      return `table.oracle is not a tests/…/*.oracle.ts file (${String(table.oracle)})`;
    }
    const writers = table.writers;
    if (writers !== undefined && writers !== null) {
      if (!isMapping(writers)) return 'table.writers is not a mapping { grep, under }';
      if (typeof writers.grep !== 'string' || writers.grep === '' || writers.grep.length > MAX_GREP_LENGTH) {
        return `table.writers.grep is not a regular expression of 1〜${MAX_GREP_LENGTH} characters`;
      }
      try {
        new RegExp(writers.grep);
      } catch (error) {
        return `table.writers.grep is not a JS regular expression (${error instanceof Error ? error.message : String(error)})`;
      }
      if (backtracksBadly(writers.grep)) return `table.writers.grep /${writers.grep}/ repeats a group that repeats or alternates (it can backtrack for ever)`;
      if (typeof writers.under !== 'string' || writers.under === '' || writers.under.startsWith('/') || climbs(writers.under)) {
        return `table.writers.under is not a directory relative to the worktree root (${String(writers.under)})`;
      }
    }
  }
  return null;
}

/**
 * The steps on values (1, 2b〜6): the verdict of a branch the front steps judge. Its reasons and
 * messages are PR-2a's (table-contract.mjs calls this for its steps 3〜6).
 *
 * @param {{ changed: string[], deleted: string[], item: string | null, sidecar: Record<string, any> | null }} input
 * @returns {{ verdict: 'not-applicable' | 'ok' | 'fail', reasons: Array<{ code: string, message: string }>, areas: string[], waived?: string }}
 */
export function judgeOnValues({ changed = [], deleted = [], item = null, sidecar = null }) {
  const areaMap = areasOf([...changed, ...deleted]);
  const areas = [...areaMap.keys()];
  /** @type {Array<{ code: string, message: string }>} */
  const reasons = [];
  const done = (verdict, extra = {}) => ({ verdict, reasons, areas, ...extra });
  const fail = (code, message) => reasons.push({ code, message });
  const risk = sidecar?.risk ?? null;
  const table = sidecar?.table ?? null;

  // 1. Nothing in the five areas and nothing declared.
  if (areas.length === 0 && !risk && !table) return done('not-applicable');

  // 3. A sidecar of another work item.
  if (sidecar && sidecar.item !== null && sidecar.item !== undefined && sidecar.item !== item) {
    fail('other-item', `別の work item の表の契約（sidecar の item ${sidecar.item}、--item ${item ?? '(無し)'}）`);
    return done('fail');
  }

  // 4. A change in an area with no table contract.
  if (areas.length > 0 && !risk) {
    for (const [area, files] of areaMap) {
      for (const file of files) {
        fail(
          'no-contract',
          `${file} は ${area}（${RISK_AREAS[area]}）。表の契約が無い。設定に risk と table（または risk.none と理由）を書いて --worktree つきで生成し直す`
        );
      }
    }
    return done('fail');
  }

  // 5. A waiver.
  if (risk && typeof risk === 'object' && 'none' in risk) {
    const problems = [];
    const reason = requireReason(risk.none, 'risk.none: 免除の理由が空', problems);
    if (reason === null) {
      fail('blank-waiver', problems[0]);
      return done('fail');
    }
    return done('ok', { waived: reason });
  }

  // 6. The declared areas cover the change, and there is a table.
  const declared = Array.isArray(risk?.areas) ? risk.areas : [];
  for (const area of areas) {
    if (!declared.includes(area)) fail('area-not-declared', `${areaMap.get(area).join(', ')} は ${area} に当たるが risk に無い`);
  }
  if (!table) fail('no-table', `risk [${declared.join(', ')}] requires table`);
  return done(reasons.length > 0 ? 'fail' : 'ok');
}

/** The rows of `facts.history` with exactly one parent: the branch's own commits, oldest first. */
const ownRows = (history) => history.filter((row) => row.length === 2);

const deletesMarker = (changes) =>
  changes.some((change) => change.path === TABLE_GATE_MARKER && (change.status === 'D' || change.status === 'T'));

/**
 * Whether the table's stage acts on a branch (r6.5 §1-2), in this order:
 *   ① 'unknown' ⇔ a row of the history has no parent (a root commit, a shallow boundary) ∨ (no own
 *     commit ∧ the history has a row);
 *   ② false ⇔ the marker absent in the head ∧ no D / T of it ∧ no sidecar ∧ (no history ∨ the root's
 *     marker absent);
 *   ③ true otherwise.
 *
 * @param {Record<string, any>} facts
 * @returns {true | false | 'unknown'}
 */
export function actsOf(facts) {
  const { history, marker, changes, sidecar, root } = facts;
  const own = ownRows(history);
  if (history.some((row) => row.length === 1) || (own.length === 0 && history.length > 0)) return 'unknown';
  if (marker === 'absent' && !deletesMarker(changes) && sidecar.state === 'absent' && (history.length === 0 || root === 'absent')) return false;
  return true;
}

/**
 * The verdict of the table contract on `facts` (r6.5 §1-1). The front steps, in order:
 * marker-deleted (the marker absent and a D / T of it) → the marker absent: not-applicable → no
 * change in an area and nothing declared: not-applicable → no own commit: no-own-commit → the
 * root's marker absent (a branch from before the gate): not-applicable → judgeOnValues. A result
 * that is not a fail where acts is unknown is the fail `acts-unknown`.
 *
 * @param {{ item: string | null, baseRef: string, head: string, marker: 'present' | 'absent',
 *   history: string[][], root: 'present' | 'absent' | null, changes: Array<{ path: string, status: string }>,
 *   sidecar: { state: 'absent' | 'read', value: Record<string, any> | null } }} facts
 * @returns {{ verdict: 'not-applicable' | 'ok' | 'fail', acts: true | false | 'unknown',
 *   reasons: Array<{ code: string, message: string }>, areas: string[], waived?: string }}
 */
export function judgeFacts(facts) {
  const acts = actsOf(facts);
  const changed = facts.changes.filter((change) => change.status !== 'D').map((change) => change.path);
  const deleted = facts.changes.filter((change) => change.status === 'D').map((change) => change.path);
  const areas = [...areasOf([...changed, ...deleted]).keys()];
  const sidecar = facts.sidecar.state === 'read' ? facts.sidecar.value : null;
  const front = (verdict, reasons = []) => ({ verdict, reasons, areas });

  const judged = (() => {
    if (facts.marker === 'absent' && deletesMarker(facts.changes)) {
      return front('fail', [{ code: 'marker-deleted', message: `${TABLE_GATE_MARKER} を消している（表の契約の照合の印。ゲートの定義の変更）` }]);
    }
    if (facts.marker === 'absent') return front('not-applicable');
    if (areas.length === 0 && !(sidecar && (sidecar.risk || sidecar.table))) return front('not-applicable');
    if (ownRows(facts.history).length === 0) {
      return front('fail', [
        {
          code: 'no-own-commit',
          message: `${facts.baseRef}..${String(facts.head).slice(0, 7)} に first-parent の merge でないコミットが無い（枝の根を決められない）。作業は枝に直にコミットする`,
        },
      ]);
    }
    if (facts.root === 'absent') return front('not-applicable');
    return judgeOnValues({ changed, deleted, item: facts.item, sidecar });
  })();

  if (judged.verdict !== 'fail' && acts === 'unknown') {
    return {
      verdict: 'fail',
      acts,
      reasons: [
        ...judged.reasons,
        { code: 'acts-unknown', message: `${facts.baseRef}..${String(facts.head).slice(0, 7)} の履歴に親の無いコミット（根・shallow の境目）か merge だけがあり、表の段が効くかを決められない` },
      ],
      areas: judged.areas,
    };
  }
  return { ...judged, acts };
}
