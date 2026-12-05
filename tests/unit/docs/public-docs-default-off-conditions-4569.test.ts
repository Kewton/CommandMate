/**
 * Issue #4569: a feature that is off by default (or needs an approval) is never
 * shown on a public page without the condition that turns it on.
 *
 * Invariant: when a public document (README en / ja, concept en / ja,
 * how-it-works en / ja) names a feature or command listed in
 * docs/design/public-messaging.md §4 "既定で無効・承認の要る機能", the condition
 * that enables it (a mode, a setting, an approval) is written in the SAME
 * table row, the SAME list item or the SAME paragraph. A neighbouring row,
 * a sibling list item or the next paragraph does not count.
 *
 * This test only looks at the "mouths" registered in DEFAULT_OFF_FEATURES.
 * The registry must hold exactly the IDs of that §4 table, with the same
 * treatment ("条件を書く" = required here, "求めない" = exempt here); the
 * first describe block fails when the two drift apart. When a new default-off
 * feature reaches a public page, add a row to §4 first, then here.
 *
 * How a document is cut into units:
 * - every table row (a line starting with `|`) is its own unit, header rows too
 * - every list item (`- `, `* `, `+ `, `1. `) is its own unit, together with
 *   the non-blank lines that continue it (until the next item, a blank line,
 *   a table row, a fence or a heading)
 * - a paragraph is a run of other non-blank lines
 * - a fenced code block is joined to the paragraph or list item right before
 *   it (only blank lines between): a command example counts as part of the
 *   prose that introduces it, so the condition belongs in that prose or in
 *   the block itself. A block after a table row or a heading stands alone
 * - headings are not judged: a heading names a section, its body carries the
 *   condition
 * - EXCLUDED_SECTIONS are skipped: the Antigravity notice in the READMEs is
 *   itself the statement of the condition (and is pinned by
 *   antigravity-usage-notice-4438.test.ts), so its list of refused uses is not
 *   a mouth
 * A document in which no mouth appears passes.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CLI_TOOL_IDS } from '@/lib/cli-tools/types';
import { BOUNDARY_TOOLS } from '@/lib/session/session-boundary';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const MESSAGING_DOC = 'docs/design/public-messaging.md';
const REGISTRY_HEADING = '### 既定で無効・承認の要る機能';

/**
 * A mouth added by #4587 on top of the one c34b16a14 had. It is an alternative:
 * the feature is present when either the old `mouth` matches or any widened
 * mouth does. `notWhen` excludes only this widened alternative — it never
 * silences a unit the old `mouth` matches (Issue #4587 reinstruct I1).
 */
export interface WidenedMouth {
  /** Every pattern must match the unit (an AND-conjunction of its own). */
  mouth: RegExp[];
  /** When this matches, this widened mouth is not present. */
  notWhen?: RegExp;
  /**
   * Removed from the unit before this widened mouth is tested (a global regex).
   * Unlike `notWhen` it does not silence the unit: a `git push` is taken out,
   * and the rest of the unit is still read for a notification push.
   */
  strip?: RegExp;
}

export interface DefaultOffFeature {
  /** The ID of the row in public-messaging.md §4 (F1 …). */
  id: string;
  /** Name used in failure messages. */
  name: string;
  /** false when §4 says the public pages need not state a condition ("求めない"). */
  required: boolean;
  /**
   * The mouth exactly as c34b16a14 wrote it. Always checked; #4587 never
   * removes or edits an old pattern here (reinstruction I1).
   */
  mouth: RegExp[];
  /**
   * The c34b16a14 condition, verbatim, followed by any #4587 narrowing. Because
   * every pattern must match (AND), a narrowing can only make the condition
   * stricter: a unit the old condition rejected is still rejected (I2).
   */
  condition: RegExp[];
  /** Mouths added by #4587 (OR-alternatives, each with its own exclusion). */
  widened?: WidenedMouth[];
  /** A sentence that is a mouth without the condition (positive control). */
  sample: string;
  /** Text that, appended to `sample`, states the condition. */
  fix: string;
}

const MEM_CONDITION = [/\bmode\b|モード/i, /`on`/, /既定|default/i, /`off`/];

/** The registry. Same IDs and treatment as public-messaging.md §4. */
export const DEFAULT_OFF_FEATURES: DefaultOffFeature[] = [
  {
    id: 'F1',
    name: 'mem writes (mode `on` only; the default is `off`)',
    required: true,
    // Old mouth, verbatim from c34b16a14.
    mouth: [/commandmate mem\b|\bmem (?:now|add)\b|`mem`/],
    // #4587: 「型付きの mem」/「typed mem」 with no command name or backticks.
    // (A backticked `mem` is already the old mouth.)
    widened: [{ mouth: [/型付きの\s*mem\b|\btyped\s+mem\b/i] }],
    condition: MEM_CONDITION,
    sample: 'Keep the state with `commandmate mem now "x"`.',
    fix: ' Writes only on a branch whose mem mode is `on` (the default is `off`).',
  },
  {
    id: 'F2',
    name: 'commandmate brief (prints nothing while the mode is `off`)',
    required: true,
    // Old mouth, verbatim. A unit naming `commandmate brief` is always checked,
    // whatever else it says (reinstruction I1).
    mouth: [/commandmate brief\b|`brief`/],
    // #4587: a bare `brief` (no backticks, no command name). The exclusion lives
    // only on this widened alternative: a sentence about the automatic injection
    // is F3's mouth, so the bare word there is not read as the command here.
    widened: [
      {
        mouth: [/(?<![`\w-])brief(?![`\w-])/i],
        notWhen: /自動|automatic|inject|注入|評価|evaluat/i,
      },
    ],
    condition: [/\bmode\b|モード/i, /`off`|exit 50/],
    sample: 'After a restart, `commandmate brief` hands it back.',
    fix: ' It prints nothing while the mem mode is `off` (exit 50).',
  },
  {
    id: 'F3',
    name: 'automatic brief injection (mode derived/on AND injectOnStart)',
    required: true,
    mouth: [/brief/i, /注入|自動|inject|automatic/i],
    condition: [/injectOnStart/],
    sample: 'A brief is put in front of a send automatically.',
    fix: ' Only when `injectOnStart` is turned on.',
  },
  {
    id: 'F4',
    name: 'decisions applied on the screen (written only in mode `on`)',
    required: true,
    mouth: [/決定|decision|promote/i, /画面|screen/i],
    condition: [/\bmode\b|モード/i, /`on`/],
    sample: 'Decisions an agent records wait for you on the screen.',
    fix: ' They are recorded only on a branch whose mem mode is `on`.',
  },
  {
    id: 'F5',
    name: 'Auto Yes (off by default; a person turns it on)',
    required: true,
    mouth: [/auto[- ]?yes/i],
    condition: [/opt-in|既定で無効|off by default|オプショナル|optional|ask me before|私に確認|有効にする前/i],
    sample: 'Auto Yes answers the prompts for you.',
    fix: ' It is opt-in.',
  },
  {
    id: 'F6',
    name: 'commandmate remote public tunnel (needs approval)',
    required: true,
    // Old mouth, verbatim.
    mouth: [/commandmate remote|--provider cloudflare|Cloudflare Quick Tunnel/i],
    // #4587: a bare `Cloudflare` (no command name, no "--provider"). A unit that
    // recommends third-party tunneling services is not this feature, so the
    // exclusion lives on this widened alternative only.
    widened: [{ mouth: [/\bCloudflare\b/i], notWhen: /tunneling service|トンネリングサービス/i }],
    condition: [/承認|出す前に確認|asking before|asks? before|approv|--yes/i],
    sample: 'Run `commandmate remote` to pair your phone.',
    fix: ' A public tunnel starts only after you approve it.',
  },
  {
    id: 'F7',
    name: 'remote --auth remote-only (the local listener goes without auth)',
    required: true,
    mouth: [/remote-only/],
    // Old condition verbatim, AND a #4587 narrowing: the unit must actually say
    // the auth is dropped. Keeping the old regex (which alone matched the bare
    // word `token`) and ANDing means the old rejections survive (I2) while a
    // unit that only says "requires the token" is now rejected (P2-1).
    condition: [
      /認証なし|トークンなし|トークンを求め|without (?:a )?token|without auth|unauthenticated|asks? for the token|token/i,
      // #4587 narrowing, ANDed with the old: "does not require" must be followed by
      // the token or auth as a whole word (not "a restart", not "authorization
      // changes"), and "no auth/token" must be whole words (not "no authority").
      // Otherwise a unit that still asks for the token passes.
      /認証なし|トークンなし|トークンを求めず|without (?:a )?token|without auth|unauthenticated|does not require (?:a |the |any )?(?:tokens?|auth(?:entication)?)\b|\bno (?:auth(?:entication)?|tokens?)\b/i,
    ],
    sample: 'Use `--auth remote-only` for the phone.',
    fix: ' The local listener then goes without a token.',
  },
  {
    id: 'F8',
    name: 'push notifications (off until commandmate init sets them up)',
    required: true,
    // Old mouth, verbatim.
    mouth: [
      /プッシュ通知|push 通知|push notification|web push|通知/i,
      /届|arriv|waiting|入力待ち|待って|tells you|shows up/i,
    ],
    // #4587: a bare push / プッシュ, or a push sentence whose delivery signal is
    // not in the old list (e.g. "keep you posted", "sends a push", "included",
    // 「が来ます」) was missed; this alternative adds them. A `git push` is not about
    // notifications, so it is taken out of the unit before this alternative is
    // tested (`strip`); the rest of the unit is still read, and the old mouth is
    // never affected.
    widened: [
      {
        mouth: [
          /通知|\bpush\b|プッシュ/i,
          /届|arriv|waiting|入力待ち|待って|tells? you|shows? up|keeps? you posted|reach|知らせ|deliver|\bsends? (?:a |you )?push\b|your phone|\bincluded\b|[がも]来|受け取|使え/i,
        ],
        strip: /\bgit\s+push\b/gi,
      },
    ],
    condition: [/commandmate init|有効にしたとき|when web push is (?:enabled|on)|VAPID/i],
    sample: 'A waiting agent reaches you as a push notification.',
    fix: ' Push works once `commandmate init` has set it up.',
  },
  {
    id: 'F9',
    name: 'roles (not a default-off feature; exempt)',
    required: false,
    mouth: [/commandmate roles|--role/],
    condition: [],
    sample: 'Start it with `commandmate roles`.',
    fix: '',
  },
  {
    id: 'F10',
    name: 'Antigravity driven by an agent or automation (refused without CM_ANTIGRAVITY_USAGE)',
    required: true,
    mouth: [
      /Antigravity|\bagy\b/i,
      /レビュー|ワーカー|自動|送る|送り|\b(?:review(?:s|ed)?|REJECT|APPROVE|workers?|send|ask|automat\w*|Schedules?)\b/i,
    ],
    // Old condition verbatim, AND a #4587 narrowing: the unit must name the
    // declaration that lifts the refusal (`CM_ANTIGRAVITY_USAGE` = `api-key` or
    // `enterprise`), or the same refusal stated in the README/team-setup words.
    // Old alone matched `consumer`/`拒否`/`refus`, so "refused on a consumer
    // plan" passed; keeping the old regex and ANDing rejects it (I2, P2-1).
    condition: [
      /CM_ANTIGRAVITY_USAGE|個人向け|consumer|拒否|断ら|断る|refus|入れません|keeps Antigravity out/i,
      /CM_ANTIGRAVITY_USAGE[^\n]{0,90}(?:api-key|enterprise)|(?:api-key|enterprise)[^\n]{0,60}CM_ANTIGRAVITY_USAGE|keeps Antigravity out|どのロールにも入れません/i,
    ],
    sample: 'Antigravity reviews the work.',
    fix: ' Agents can send to it only when `CM_ANTIGRAVITY_USAGE` is `api-key` or `enterprise`.',
  },
  {
    id: 'F11',
    name: 'Schedules (run only what CMATE.md says; exempt)',
    required: false,
    mouth: [/Schedules?|スケジュール/],
    condition: [],
    sample: 'Schedules start the work.',
    fix: '',
  },
  {
    id: 'F12',
    name: 'confirmed CLI (skill install, update; exempt)',
    required: false,
    mouth: [/skill install|commandmate update/],
    condition: [],
    sample: 'Run `commandmate update`.',
    fix: '',
  },
];

export const PUBLIC_DOCS = [
  'README.md',
  'docs/ja/README.md',
  'docs/concept.md',
  'docs/en/concept.md',
  'docs/user-guide/how-it-works.md',
  'docs/en/user-guide/how-it-works.md',
];

/** Headings whose sections are not judged (see the header). */
export const EXCLUDED_SECTIONS = ['## Before you use Antigravity (agy)', '## Antigravity（agy）を使う前に'];

interface Unit {
  kind: 'row' | 'item' | 'paragraph' | 'code';
  text: string;
  /** 1-based line number where the unit starts. */
  line: number;
  /** Index (0-based) of the unit's last line. */
  end: number;
}

const FENCE = /^\s*```/;
const ROW = /^\s*\|/;
const ITEM = /^\s*(?:[-*+]|\d+\.)\s/;
const HEADING = /^#{1,6}\s/;

function headingLevel(line: string): number | null {
  const m = /^(#{1,6})\s/.exec(line);
  return m ? m[1].length : null;
}

/** Blank out the lines of EXCLUDED_SECTIONS (fence-aware), keeping line numbers. */
function dropExcluded(lines: string[]): string[] {
  const out = [...lines];
  let fenced = false;
  let skipLevel: number | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (FENCE.test(line)) fenced = !fenced;
    const level = fenced ? null : headingLevel(line);
    if (level !== null && skipLevel !== null && level <= skipLevel) skipLevel = null;
    if (level !== null && EXCLUDED_SECTIONS.includes(line.trim())) skipLevel = level;
    if (skipLevel !== null) out[i] = '';
  }
  return out;
}

export function splitUnits(lines: string[]): Unit[] {
  const units: Unit[] = [];
  let i = 0;
  const startsBlock = (l: string): boolean =>
    l.trim() === '' || ROW.test(l) || FENCE.test(l) || HEADING.test(l) || ITEM.test(l);
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    if (FENCE.test(line)) {
      let j = i + 1;
      while (j < lines.length && !FENCE.test(lines[j])) j += 1;
      const end = Math.min(j, lines.length - 1);
      const block = lines.slice(i, end + 1).join('\n');
      const prev = units[units.length - 1];
      const gapBlank = prev !== undefined && lines.slice(prev.end + 1, i).every((l) => l.trim() === '');
      if (prev && gapBlank && (prev.kind === 'paragraph' || prev.kind === 'item')) {
        prev.text = `${prev.text}\n${block}`;
        prev.end = end;
      } else {
        units.push({ kind: 'code', text: block, line: i + 1, end });
      }
      i = end + 1;
      continue;
    }
    if (HEADING.test(line)) {
      i += 1;
      continue;
    }
    if (ROW.test(line)) {
      units.push({ kind: 'row', text: line, line: i + 1, end: i });
      i += 1;
      continue;
    }
    const kind = ITEM.test(line) ? 'item' : 'paragraph';
    let j = i;
    while (j + 1 < lines.length && !startsBlock(lines[j + 1])) j += 1;
    units.push({ kind, text: lines.slice(i, j + 1).join('\n'), line: i + 1, end: j });
    i = j + 1;
  }
  return units;
}

export interface MissingCondition {
  id: string;
  mouth: string;
  line: number;
  excerpt: string;
}

/** Whether a feature's mouth is present in `text`: the old mouth, or a widened alternative. */
export function mouthPresent(f: DefaultOffFeature, text: string): boolean {
  if (f.mouth.every((re) => re.test(text))) return true;
  return (f.widened ?? []).some((w) => {
    const rest = w.strip ? text.replace(w.strip, ' ') : text;
    return w.mouth.every((re) => re.test(rest)) && !(w.notWhen && w.notWhen.test(rest));
  });
}

/** Returns every unit where a required, registered mouth appears without its condition in the same unit. */
export function findMissingConditions(
  markdown: string,
  features: DefaultOffFeature[] = DEFAULT_OFF_FEATURES,
): MissingCondition[] {
  const lines = dropExcluded(markdown.split(/\r?\n/));
  const missing: MissingCondition[] = [];
  for (const unit of splitUnits(lines)) {
    for (const f of features) {
      if (!f.required) continue;
      if (!mouthPresent(f, unit.text)) continue;
      if (f.condition.every((re) => re.test(unit.text))) continue;
      missing.push({ id: f.id, mouth: f.name, line: unit.line, excerpt: unit.text.split('\n')[0].slice(0, 120) });
    }
  }
  return missing;
}

/** The rows of the §4 registry table: ID → required ("条件を書く") or exempt ("求めない"). */
export function readCanonicalRegistry(markdown: string): Map<string, boolean> {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith(REGISTRY_HEADING));
  const rows = new Map<string, boolean>();
  if (start < 0) return rows;
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,3}\s/.test(line)) break;
    if (!ROW.test(line)) continue;
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (!/^F\d+$/.test(cells[0] ?? '')) continue;
    const treatment = cells[3] ?? '';
    rows.set(cells[0], treatment.startsWith('条件を書く'));
  }
  return rows;
}

describe('the registry matches public-messaging.md §4', () => {
  it('has the same IDs and the same treatment as the §4 table', () => {
    const canonical = readCanonicalRegistry(fs.readFileSync(path.join(REPO_ROOT, MESSAGING_DOC), 'utf8'));
    expect(canonical.size, `${MESSAGING_DOC} must have the "${REGISTRY_HEADING}" table`).toBeGreaterThan(0);
    const here = new Map(DEFAULT_OFF_FEATURES.map((f) => [f.id, f.required]));
    expect(Object.fromEntries(here)).toEqual(Object.fromEntries(canonical));
  });

  it('reads a drifted table as different (tmp control)', () => {
    const md = `${REGISTRY_HEADING}\n\n| ID | 機能 | 既定 | 公開面の扱い | 根拠 |\n|---|---|---|---|---|\n| F1 | mem | off | 求めない | x |\n`;
    expect(readCanonicalRegistry(md).get('F1')).toBe(false);
    expect(DEFAULT_OFF_FEATURES.find((f) => f.id === 'F1')?.required).toBe(true);
  });
});

describe('findMissingConditions (controls)', () => {
  it('passes a document that never names a registered mouth', () => {
    expect(findMissingConditions('# Title\n\nNothing about notes here.\n')).toEqual([]);
  });

  it('passes a table row that names mem now with the mode condition', () => {
    const md = '| `commandmate mem now "x"` | Record it. Writes only on a branch whose mem mode is `on` (default `off`) |\n';
    expect(findMissingConditions(md)).toEqual([]);
  });

  it('fails a table row that names mem now without the mode condition', () => {
    const md = '| `commandmate mem now "x"` | Record what a session is doing now |\n';
    const found = findMissingConditions(md);
    expect(found).toHaveLength(1);
    expect(found[0].id).toBe('F1');
  });

  it('fails a mem row that drops "the default is `off`"', () => {
    const md = '| `commandmate mem now "x"` | Writes only on a branch whose mem mode is `on` |\n';
    expect(findMissingConditions(md).map((m) => m.id)).toEqual(['F1']);
  });

  // Inverted by reinstruction 2 (#4569): the condition on the next row used
  // to count, which let one row hide the other's missing condition.
  it('does not accept the condition on the line right after the unit', () => {
    const md = '| `commandmate mem add --kind note --text x` | A typed item |\n| (mem mode `on` only, default `off`) | |\n';
    expect(findMissingConditions(md).map((m) => m.line)).toEqual([1]);
  });

  it('fails a list item whose sibling item carries the condition', () => {
    const md = '- `commandmate mem now "x"` records the state\n- **mode**: mem mode `on` only; the default is `off`\n';
    expect(findMissingConditions(md).map((m) => [m.id, m.line])).toEqual([['F1', 1]]);
  });

  it('keeps the continuation lines of a list item in that item', () => {
    const md = '- `commandmate mem now "x"` records the state\n  (mem mode `on` only; the default is `off`)\n- next\n';
    expect(findMissingConditions(md)).toEqual([]);
  });

  it('fails a paragraph whose next paragraph carries the condition', () => {
    const md = 'Keep the state with `commandmate mem now "x"`.\n\nWrites only in mem mode `on` (the default is `off`).\n';
    expect(findMissingConditions(md).map((m) => m.line)).toEqual([1]);
  });

  it('fails a paragraph about automatic brief without injectOnStart, and passes it with', () => {
    const bad = 'The brief is put in front of a send automatically when you turn it on.\n';
    const good = 'The brief is put in front of a send automatically only when `injectOnStart` is on.\n';
    expect(findMissingConditions(bad).map((m) => m.id)).toEqual(['F3']);
    expect(findMissingConditions(good)).toEqual([]);
  });

  it('joins a code block to the prose before it', () => {
    const bad = 'Keep the state in mem.\n\n```bash\ncommandmate mem now "x"\n```\n\n- unrelated\n';
    const good = 'Keep the state in mem (mode `on` only; the default is `off`).\n\n```bash\ncommandmate mem now "x"\n```\n';
    expect(findMissingConditions(bad).map((m) => m.id)).toEqual(['F1']);
    expect(findMissingConditions(good)).toEqual([]);
  });

  it('skips the excluded Antigravity notice section, and only that section', () => {
    const md = '## Before you use Antigravity (agy)\n\n- turn on Auto-Yes for agy\n\n## Next\n\n- turn on Auto-Yes\n';
    expect(findMissingConditions(md).map((m) => [m.id, m.line])).toEqual([['F5', 7]]);
  });

  it('ignores exempt rows of the registry', () => {
    expect(findMissingConditions('Run `commandmate update` and `commandmate roles list`.\n')).toEqual([]);
  });
});

/**
 * Issue #4587 (P2-1): the mouths and conditions the first version of the
 * registry left too narrow or too wide. Each case is a sentence the old
 * registry would have passed (narrow mouth) or failed to look at (a condition
 * word that passed on its own). The old text is written here, not read from the
 * repo, so the same function shows the hole closing.
 */
describe('the registry catches the phrasings #4587 widened it for', () => {
  it('F1: a bare "型付きの mem" (no command name, no backticks around mem)', () => {
    const bad = '再起動しても、状態は型付きの mem に残ります。\n';
    expect(findMissingConditions(bad).map((m) => m.id)).toEqual(['F1']);
    const good = '再起動しても、状態は型付きの mem に残ります（書けるのは mem の mode が `on` のブランチで、既定は `off`）。\n';
    expect(findMissingConditions(good)).toEqual([]);
  });

  it('F2: a bare `brief` with no command name and no backticks', () => {
    const bad = 'The brief works.\n';
    expect(findMissingConditions(bad).map((m) => m.id)).toEqual(['F2']);
    const good = 'The brief prints nothing while the mem mode is `off` (exit 50).\n';
    expect(findMissingConditions(good)).toEqual([]);
  });

  it('F2: a sentence about the automatic injection is left to F3, not read as F2', () => {
    const automatic = 'An automatic brief goes in front of the send.\n';
    expect(findMissingConditions(automatic).map((m) => m.id)).toEqual(['F3']);
  });

  it('F6: a bare "Cloudflare" with no command name and no "--provider"', () => {
    const bad = 'It publishes the server through Cloudflare.\n';
    expect(findMissingConditions(bad).map((m) => m.id)).toEqual(['F6']);
    const good = 'It publishes the server through Cloudflare only after you approve it.\n';
    expect(findMissingConditions(good)).toEqual([]);
  });

  it('F8: a push sentence without the old arrival verbs ("keep you posted")', () => {
    const bad = 'We will keep you posted by push.\n';
    expect(findMissingConditions(bad).map((m) => m.id)).toEqual(['F8']);
    const good = 'We will keep you posted by push, once `commandmate init` has set it up.\n';
    expect(findMissingConditions(good)).toEqual([]);
  });

  it.each([
    'CommandMate sends a push to your phone.',
    'Get a push on your phone.',
    'Push notifications are included.',
    'スマホにプッシュが来ます。',
    'プッシュで受け取れます。',
    'web push も使えます。',
  ])('F8: a lone push sentence is caught: %s', (bad) => {
    expect(findMissingConditions(`${bad}\n`).map((m) => m.id)).toEqual(['F8']);
  });

  it('F8: a `git push` sentence is not a notification mouth', () => {
    expect(findMissingConditions('Run `git push` to publish the branch.\n')).toEqual([]);
  });

  it('F7: "requires the token" used to pass on the word `token`; it no longer does', () => {
    const bad = 'Use `--auth remote-only`; that listener still requires the token.\n';
    expect(findMissingConditions(bad).map((m) => m.id)).toEqual(['F7']);
    const good = 'Use `--auth remote-only`; the original listener then goes without a token.\n';
    expect(findMissingConditions(good)).toEqual([]);
  });

  it.each([
    'Use `--auth remote-only`; it does not require a restart, and still asks for the token.',
    'Use `--auth remote-only`; the token is required, with no authority given to others.',
  ])('F7: a sentence that still asks for the token is caught: %s', (bad) => {
    expect(findMissingConditions(`${bad}\n`).map((m) => m.id)).toContain('F7');
  });

  it('F10: "refused" / "consumer plan" alone used to pass; the declaration must be named', () => {
    const bad = 'Antigravity reviews are refused on a consumer plan.\n';
    expect(findMissingConditions(bad).map((m) => m.id)).toEqual(['F10']);
    const good = 'Antigravity reviews are refused unless `CM_ANTIGRAVITY_USAGE` is `api-key` or `enterprise`.\n';
    expect(findMissingConditions(good)).toEqual([]);
  });
});

describe('every required row of the registry catches its own mouth (generated controls)', () => {
  const required = DEFAULT_OFF_FEATURES.filter((f) => f.required);
  const shapes: [string, (s: string) => string][] = [
    ['table row', (s) => `| cmd | ${s} |\n`],
    ['list item', (s) => `- ${s}\n`],
    ['paragraph', (s) => `${s}\n`],
  ];

  it.each(required.flatMap((f) => shapes.map(([shape, wrap]) => [f.id, shape, f, wrap] as const)))(
    '%s as a %s: red without the condition, green with it',
    (id, _shape, f, wrap) => {
      expect(findMissingConditions(wrap(f.sample), [f]).map((m) => m.id)).toEqual([id]);
      expect(findMissingConditions(wrap(`${f.sample}${f.fix}`), [f])).toEqual([]);
    },
  );
});

describe('findMissingConditions on a file (tmpdir controls)', () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('reads a document from disk the same way: red without, green with the condition', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'default-off-4569-'));
    const file = path.join(dir, 'README.md');
    fs.writeFileSync(file, '| `commandmate mem add --kind waiting` | A typed item |\n');
    expect(findMissingConditions(fs.readFileSync(file, 'utf8'))).toHaveLength(1);
    fs.writeFileSync(file, '| `commandmate mem add --kind waiting` | A typed item; mem mode `on` branches only (default `off`) |\n');
    expect(findMissingConditions(fs.readFileSync(file, 'utf8'))).toEqual([]);
  });
});

describe('public docs state the enabling condition of default-off features (#4569)', () => {
  it.each(PUBLIC_DOCS)('%s', (rel) => {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    expect(findMissingConditions(text)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Issue #4587 (P3-2): the automatic brief injection runs for three tools only.
// ---------------------------------------------------------------------------

/**
 * The unit that describes the automatic brief (`injectOnStart` is its condition,
 * so a unit that states the feature names it). Checking the set of tool ids that
 * unit names — not "somewhere in the document" — is what this Issue asks for.
 */
function autoBriefUnits(markdown: string): Unit[] {
  return splitUnits(dropExcluded(markdown.split(/\r?\n/))).filter((unit) => /injectOnStart/.test(unit.text));
}

/** The CLI tool ids written as exact backtick tokens in `text` (order-independent). */
export function cliToolIdsIn(text: string): Set<string> {
  const ids = new Set<string>();
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    if ((CLI_TOOL_IDS as readonly string[]).includes(match[1])) ids.add(match[1]);
  }
  return ids;
}

/** Split a table row into trimmed cells (a leading/trailing pipe is dropped). */
function splitCells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

/** Header labels of the column that describes the feature (not the evidence/source column). */
const DESCRIPTION_HEADERS = ['実装', '既定と、有効にする条件'];

/**
 * The description cell of the table row at `lines[idx]`, or null when it cannot
 * be read. The §4 tables keep the tool names in the 根拠 (evidence) column too, so
 * judging the whole row would pass even after the condition column lost them;
 * the P3-2 check looks at this description cell only (#4587 reinstruct 2, P1).
 */
export function descriptionCellForRow(lines: string[], idx: number): string | null {
  return cellForRow(lines, idx, DESCRIPTION_HEADERS);
}

/** Header labels of the evidence column. */
const EVIDENCE_HEADERS = ['根拠'];

/** The cell of the table row at `lines[idx]` under the first header in `headers`, or null. */
function cellForRow(lines: string[], idx: number, headers: string[]): string | null {
  if (!ROW.test(lines[idx] ?? '')) return null;
  let header = idx;
  while (header - 1 >= 0 && ROW.test(lines[header - 1])) header -= 1;
  const col = splitCells(lines[header]).findIndex((c) => headers.includes(c));
  if (col < 0) return null;
  return splitCells(lines[idx])[col] ?? null;
}

/** The unit text the P3-2 check compares: a table row's description cell, or the whole unit. */
export function autoBriefCompareText(lines: string[], unit: Unit): string | null {
  if (unit.kind !== 'row') return unit.text;
  return descriptionCellForRow(lines, unit.line - 1);
}

export interface AutoBriefFailure {
  line: number;
  expected: string[];
  got: string[] | null;
}

/**
 * Every automatic-brief unit whose description does not name exactly `boundary`.
 * A table row is judged on its description cell only: the §4 根拠 (evidence)
 * column also holds the tool names, so judging the whole row would stay green
 * even after the description lost them (#4587 reinstruct 2, P1). `got` is null
 * when the description cannot be read, which counts as a failure.
 */
export function autoBriefFailures(
  markdown: string,
  boundary: readonly string[] = [...BOUNDARY_TOOLS],
): AutoBriefFailure[] {
  const lines = dropExcluded(markdown.split(/\r?\n/));
  const expected = [...boundary].sort();
  const failures: AutoBriefFailure[] = [];
  for (const unit of autoBriefUnits(markdown)) {
    const text = autoBriefCompareText(lines, unit);
    const got = text === null ? null : [...cliToolIdsIn(text)].sort();
    const ok = got !== null && got.length === expected.length && got.every((id, i) => id === expected[i]);
    if (!ok) failures.push({ line: unit.line, expected, got });
  }
  return failures;
}

/** The §4 registry row and every public document (README / ja / concept / how-it-works). */
export const AUTO_BRIEF_DOCS = [MESSAGING_DOC, ...PUBLIC_DOCS];

/** The documents whose automatic-brief paragraph must exist (a deletion goes red). */
const AUTO_BRIEF_REQUIRED_DOCS = [
  MESSAGING_DOC,
  'docs/concept.md',
  'docs/en/concept.md',
  'docs/user-guide/how-it-works.md',
  'docs/en/user-guide/how-it-works.md',
];

describe('the automatic brief names the tools it works for (#4587 P3-2)', () => {
  const boundary = [...BOUNDARY_TOOLS].sort();

  it('finds an automatic-brief unit in every document that describes it', () => {
    const found = AUTO_BRIEF_DOCS.filter(
      (rel) => autoBriefUnits(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')).length > 0,
    );
    // Not an assertion that some phrase exists somewhere: the extractor must find
    // the paragraph in each document the Issue names, or it would pass vacuously.
    expect(found).toEqual(expect.arrayContaining(AUTO_BRIEF_REQUIRED_DOCS));
  });

  it.each(AUTO_BRIEF_DOCS)('%s: each automatic-brief unit names exactly BOUNDARY_TOOLS', (rel) => {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    expect(autoBriefFailures(text), rel).toEqual([]);
  });

  it('judges the two §4 table rows on their description cell, not the whole row', () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, MESSAGING_DOC), 'utf8');
    const lines = dropExcluded(text.split(/\r?\n/));
    const rows = autoBriefUnits(text).filter((u) => u.kind === 'row');
    expect(rows.length, `${MESSAGING_DOC}: the brief row and §4 F3 must both be rows`).toBeGreaterThanOrEqual(2);
    for (const unit of rows) {
      const cell = descriptionCellForRow(lines, unit.line - 1);
      expect(cell, `${MESSAGING_DOC}:${unit.line} must have a description cell`).not.toBeNull();
      expect([...cliToolIdsIn(cell!)].sort(), `${MESSAGING_DOC}:${unit.line}`).toEqual(boundary);
      // The evidence (根拠) column keeps all three too, so a whole-row check would
      // pass even if the description lost them — that is the hole this guards.
      // Read that column on its own (not the whole row) to confirm the note.
      const evidence = cellForRow(lines, unit.line - 1, EVIDENCE_HEADERS);
      expect(evidence, `${MESSAGING_DOC}:${unit.line} must have a 根拠 cell`).not.toBeNull();
      expect([...cliToolIdsIn(evidence!)].sort(), `${MESSAGING_DOC}:${unit.line} 根拠`).toEqual(boundary);
      expect(evidence, `${MESSAGING_DOC}:${unit.line}: description and 根拠 are different cells`).not.toBe(cell);
    }
  });

  describe('the description-column check (tmp controls)', () => {
    let dir: string | undefined;
    afterEach(() => {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    });

    // The two table shapes that carry an automatic brief: the §3 claim table
    // (description header 「実装」) and the §4 registry (「既定と、有効にする条件」).
    // The row builder puts the description in the right cell and keeps the
    // evidence cell that names all three tools.
    const TABLES: [string, (desc: string, evidence: string) => string][] = [
      [
        'claim table',
        (desc, evidence) => `| 主張 | 実装 | 根拠 |\n|---|---|---|\n| brief | ${desc} | ${evidence} |\n`,
      ],
      [
        'registry table',
        (desc, evidence) =>
          `| ID | 機能 | 既定と、有効にする条件 | 公開面の扱い | 根拠 |\n|---|---|---|---|---|\n` +
          `| F3 | brief の自動の注入 | ${desc} | 条件を書く | ${evidence} |\n`,
      ],
    ];

    it.each(TABLES)('%s: red when the description loses or changes a tool, with the evidence kept', (_name, row) => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-brief-4587-'));
      const file = path.join(dir, 'doc.md');
      const [a, b, c] = boundary;
      const three = `\`${a}\` ・ \`${b}\` ・ \`${c}\``;
      const evidence = three;
      const run = (desc: string): AutoBriefFailure[] => {
        fs.writeFileSync(file, row(desc, evidence));
        return autoBriefFailures(fs.readFileSync(file, 'utf8'));
      };

      const exact = `send への自動の注入は \`injectOnStart\` のときだけ。ツールは ${three}`;
      expect(run(exact)).toEqual([]);

      // A whole-row reading would pass on every broken row below, because the
      // evidence column still names all three tools: prove that, then the fix.
      const noTools = 'send への自動の注入は `injectOnStart` のときだけ。';
      expect([...cliToolIdsIn(row(noTools, evidence))].sort(), 'whole row keeps the three (the old hole)').toEqual(boundary);
      expect(run(noTools), 'removed from the description').not.toEqual([]);
      expect(run(`${noTools}ツールは \`${a}\` ・ \`${b}\``), 'one tool fewer').not.toEqual([]);
      expect(run(`${noTools}ツールは ${three} ・ \`${CLI_TOOL_IDS[2]}\``), 'one tool too many').not.toEqual([]);
    });

    it('counts an unreadable description cell as a failure', () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-brief-4587-'));
      const file = path.join(dir, 'doc.md');
      const [a, b, c] = boundary;
      // A table with no description column at all.
      fs.writeFileSync(file, `| 件名 | 根拠 |\n|---|---|\n| 自動の注入 \`injectOnStart\` | \`${a}\` ・ \`${b}\` ・ \`${c}\` |\n`);
      expect(autoBriefFailures(fs.readFileSync(file, 'utf8'))).not.toEqual([]);
    });

    it('reads the set from BOUNDARY_TOOLS, and catches one tool too few or too many', () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-brief-4587-'));
      const file = path.join(dir, 'doc.md');
      const [first, second, third] = boundary;

      const write = (tools: string): AutoBriefFailure[] => {
        fs.writeFileSync(file, `- Automatic brief: only when \`injectOnStart\` is on (${tools}).\n`);
        return autoBriefFailures(fs.readFileSync(file, 'utf8'));
      };
      expect(write(`\`${first}\` · \`${second}\``)).not.toEqual([]);
      expect(write(`\`${first}\` · \`${second}\` · \`${third}\``)).toEqual([]);
      expect(write(`\`${first}\` · \`${second}\` · \`${third}\` · \`${CLI_TOOL_IDS[2]}\``)).not.toEqual([]);
    });

    it('does not count an agent instruction file name as the tool id', () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-brief-4587-'));
      const file = path.join(dir, 'doc.md');
      fs.writeFileSync(file, '- Automatic brief with `injectOnStart`; see `CLAUDE.md`.\n');
      const [unit] = autoBriefUnits(fs.readFileSync(file, 'utf8'));
      expect([...cliToolIdsIn(unit.text)]).toEqual([]);
    });
  });
});

/**
 * The registry exactly as c34b16a14 wrote it, as a fixed value (#4587
 * reinstruct, step 1). The live registry may widen a mouth and narrow a
 * condition on top of this, but it must never lose an old mouth or accept a
 * unit the old condition rejected.
 */
const OLD_MEM_CONDITION = [/\bmode\b|モード/i, /`on`/, /既定|default/i, /`off`/];

interface OldFeature {
  id: string;
  required: boolean;
  mouth: RegExp[];
  condition: RegExp[];
  sample: string;
  fix: string;
}

const OLD_REGISTRY_AT_c34b16a14: OldFeature[] = [
  {
    id: 'F1',
    required: true,
    mouth: [/commandmate mem\b|\bmem (?:now|add)\b|`mem`/],
    condition: OLD_MEM_CONDITION,
    sample: 'Keep the state with `commandmate mem now "x"`.',
    fix: ' Writes only on a branch whose mem mode is `on` (the default is `off`).',
  },
  {
    id: 'F2',
    required: true,
    mouth: [/commandmate brief\b|`brief`/],
    condition: [/\bmode\b|モード/i, /`off`|exit 50/],
    sample: 'After a restart, `commandmate brief` hands it back.',
    fix: ' It prints nothing while the mem mode is `off` (exit 50).',
  },
  {
    id: 'F3',
    required: true,
    mouth: [/brief/i, /注入|自動|inject|automatic/i],
    condition: [/injectOnStart/],
    sample: 'A brief is put in front of a send automatically.',
    fix: ' Only when `injectOnStart` is turned on.',
  },
  {
    id: 'F4',
    required: true,
    mouth: [/決定|decision|promote/i, /画面|screen/i],
    condition: [/\bmode\b|モード/i, /`on`/],
    sample: 'Decisions an agent records wait for you on the screen.',
    fix: ' They are recorded only on a branch whose mem mode is `on`.',
  },
  {
    id: 'F5',
    required: true,
    mouth: [/auto[- ]?yes/i],
    condition: [/opt-in|既定で無効|off by default|オプショナル|optional|ask me before|私に確認|有効にする前/i],
    sample: 'Auto Yes answers the prompts for you.',
    fix: ' It is opt-in.',
  },
  {
    id: 'F6',
    required: true,
    mouth: [/commandmate remote|--provider cloudflare|Cloudflare Quick Tunnel/i],
    condition: [/承認|出す前に確認|asking before|asks? before|approv|--yes/i],
    sample: 'Run `commandmate remote` to pair your phone.',
    fix: ' A public tunnel starts only after you approve it.',
  },
  {
    id: 'F7',
    required: true,
    mouth: [/remote-only/],
    condition: [/認証なし|トークンなし|トークンを求め|without (?:a )?token|without auth|unauthenticated|asks? for the token|token/i],
    sample: 'Use `--auth remote-only` for the phone.',
    fix: ' The local listener then goes without a token.',
  },
  {
    id: 'F8',
    required: true,
    mouth: [/プッシュ通知|push 通知|push notification|web push|通知/i, /届|arriv|waiting|入力待ち|待って|tells you|shows up/i],
    condition: [/commandmate init|有効にしたとき|when web push is (?:enabled|on)|VAPID/i],
    sample: 'A waiting agent reaches you as a push notification.',
    fix: ' Push works once `commandmate init` has set it up.',
  },
  {
    id: 'F9',
    required: false,
    mouth: [/commandmate roles|--role/],
    condition: [],
    sample: 'Start it with `commandmate roles`.',
    fix: '',
  },
  {
    id: 'F10',
    required: true,
    mouth: [
      /Antigravity|\bagy\b/i,
      /レビュー|ワーカー|自動|送る|送り|\b(?:review(?:s|ed)?|REJECT|APPROVE|workers?|send|ask|automat\w*|Schedules?)\b/i,
    ],
    condition: [/CM_ANTIGRAVITY_USAGE|個人向け|consumer|拒否|断ら|断る|refus|入れません|keeps Antigravity out/i],
    sample: 'Antigravity reviews the work.',
    fix: ' Agents can send to it only when `CM_ANTIGRAVITY_USAGE` is `api-key` or `enterprise`.',
  },
  {
    id: 'F11',
    required: false,
    mouth: [/Schedules?|スケジュール/],
    condition: [],
    sample: 'Schedules start the work.',
    fix: '',
  },
  {
    id: 'F12',
    required: false,
    mouth: [/skill install|commandmate update/],
    condition: [],
    sample: 'Run `commandmate update`.',
    fix: '',
  },
];

function sameRegExp(a: RegExp, b: RegExp): boolean {
  return a.source === b.source && a.flags === b.flags;
}

/**
 * Whether `next.mouth` is exactly the old `mouth`: same count, same order, same
 * source and flags. `mouth` is an AND, so an added pattern narrows it; a
 * containment check would not notice that (#4587 reinstruct 2, finding 2).
 */
export function mouthKeepsOld(old: OldFeature, next: DefaultOffFeature): boolean {
  if (next.mouth.length !== old.mouth.length) return false;
  return old.mouth.every((re, i) => sameRegExp(next.mouth[i], re));
}

function oldMouthPresent(f: OldFeature, text: string): boolean {
  return f.mouth.every((re) => re.test(text));
}

function oldConditionHolds(f: OldFeature, text: string): boolean {
  return f.condition.every((re) => re.test(text));
}

function oldFlags(f: OldFeature, text: string): boolean {
  return f.required && oldMouthPresent(f, text) && !oldConditionHolds(f, text);
}

/** The sentences the reinstruct names: old flagged them (or its condition rejected) and da8f396fb did not. */
const REGRESSED_SENTENCES: { id: string; text: string }[] = [
  { id: 'F2', text: 'After a restart, `commandmate brief` automatically hands the state back.' },
  { id: 'F2', text: '再起動の後は、`commandmate brief` が自動で続きを返します。' },
  { id: 'F2', text: 'Run `commandmate brief` to evaluate what is left.' },
  { id: 'F6', text: 'Run `commandmate remote` instead of a third-party tunneling service.' },
  { id: 'F7', text: 'The listener then runs without one.' },
  { id: 'F7', text: 'There is no auth on it.' },
  { id: 'F7', text: 'ローカルはトークンを要求しない。' },
  { id: 'F8', text: 'It works once you turn on web push.' },
  { id: 'F8', text: '通知を設定したとき届きます。' },
];

/** Whether every old condition pattern is kept verbatim in `next.condition`. */
export function conditionKeepsOld(old: OldFeature, next: DefaultOffFeature): boolean {
  return old.condition.every((re) => next.condition.some((r) => sameRegExp(r, re)));
}

/** The comparison rows: the reinstruct's sentences and every old sample. */
const OLD_COMPARISON_ROWS: { id: string; text: string }[] = [
  ...REGRESSED_SENTENCES,
  ...OLD_REGISTRY_AT_c34b16a14.filter((f) => f.required).map((f) => ({ id: f.id, text: f.sample })),
];

/** Rows the old registry flagged that `registry` no longer flags with the same ID. */
export function lostFlags(registry: DefaultOffFeature[], rows = OLD_COMPARISON_ROWS): string[] {
  const lost: string[] = [];
  for (const { id, text } of rows) {
    const old = OLD_REGISTRY_AT_c34b16a14.find((f) => f.id === id)!;
    if (!oldFlags(old, text)) continue;
    if (!findMissingConditions(text, registry).some((m) => m.id === id)) lost.push(`${id}: ${text}`);
  }
  return lost;
}

/** Rows the old condition rejected that the condition in `registry` accepts. */
export function loosenedConditions(registry: DefaultOffFeature[], rows = OLD_COMPARISON_ROWS): string[] {
  const loose: string[] = [];
  for (const { id, text } of rows) {
    const old = OLD_REGISTRY_AT_c34b16a14.find((f) => f.id === id)!;
    if (oldConditionHolds(old, text)) continue;
    const next = registry.find((f) => f.id === id)!;
    if (next.condition.every((re) => re.test(text))) loose.push(`${id}: ${text}`);
  }
  return loose;
}

describe('the registry is never looser than c34b16a14 (#4587 reinstruct)', () => {
  const newById = new Map(DEFAULT_OFF_FEATURES.map((f) => [f.id, f]));

  it('keeps every old mouth exactly: same count, order, source and flags', () => {
    // `mouth` is an AND, so adding one pattern narrows the mouth (a unit the old
    // registry caught would be missed). Containment would miss that; compare the
    // whole array position by position (#4587 reinstruct 2, finding 2).
    for (const old of OLD_REGISTRY_AT_c34b16a14) {
      const next = newById.get(old.id);
      expect(next, `missing ${old.id}`).toBeDefined();
      expect(mouthKeepsOld(old, next!), `${old.id}: mouth must keep the old array exactly`).toBe(true);
    }
  });

  it('catches an extra narrowing pattern in `mouth` (the F5 /^(?!.*agy)/ break)', () => {
    // The break: an added lookahead narrows F5's mouth, so a unit the old
    // registry flagged is missed. A containment comparison would still pass, so
    // this guards the comparator itself, not just the live data.
    const broken: DefaultOffFeature[] = DEFAULT_OFF_FEATURES.map((f) =>
      f.id === 'F5' ? { ...f, mouth: [...f.mouth, /^(?!.*agy)/] } : f,
    );
    const old = OLD_REGISTRY_AT_c34b16a14.find((f) => f.id === 'F5')!;
    const next = broken.find((f) => f.id === 'F5')!;
    expect(mouthKeepsOld(old, next), 'the loose comparator must reject the break').toBe(false);
    const unit = 'Auto Yes answers the prompts for agy.';
    expect(oldMouthPresent(old, unit)).toBe(true);
    expect(findMissingConditions(unit).map((m) => m.id), 'old registry catches it').toContain('F5');
    expect(findMissingConditions(unit, broken).map((m) => m.id), 'narrowed away').not.toContain('F5');
  });

  it('keeps every old condition pattern verbatim, adding narrowing only (AND)', () => {
    for (const old of OLD_REGISTRY_AT_c34b16a14) {
      const next = newById.get(old.id);
      expect(next, `missing ${old.id}`).toBeDefined();
      expect(conditionKeepsOld(old, next!), `${old.id}: condition must keep the old patterns verbatim`).toBe(true);
    }
  });

  it('catches a condition that lost its old pattern (break control)', () => {
    const old = OLD_REGISTRY_AT_c34b16a14.find((f) => f.id === 'F7')!;
    const live = newById.get('F7')!;
    // Keep only the #4587 narrowing: the old regex is gone.
    const broken = { ...live, condition: live.condition.slice(old.condition.length) };
    expect(broken.condition.length).toBeGreaterThan(0);
    expect(conditionKeepsOld(old, broken)).toBe(false);
  });

  it('still flags every sentence the old registry flagged, with the same ID', () => {
    const checked = OLD_COMPARISON_ROWS.filter(({ id, text }) =>
      oldFlags(OLD_REGISTRY_AT_c34b16a14.find((f) => f.id === id)!, text),
    );
    // Not vacuous: the reinstruct's F2/F6 sentences and every old sample are flagged by the old registry.
    expect(checked.length).toBeGreaterThanOrEqual(4 + OLD_REGISTRY_AT_c34b16a14.filter((f) => f.required).length);
    expect(lostFlags(DEFAULT_OFF_FEATURES)).toEqual([]);
  });

  it('reports a registry that lost an old flag (the da8f396fb shape: old mouth gone, widened only)', () => {
    const broken = DEFAULT_OFF_FEATURES.map((f) =>
      f.id === 'F2' ? { ...f, mouth: f.widened![0].mouth, widened: f.widened } : f,
    );
    expect(lostFlags(broken)).toEqual(
      expect.arrayContaining(['F2: After a restart, `commandmate brief` automatically hands the state back.']),
    );
  });

  it('still rejects every unit the old condition rejected', () => {
    const checked = OLD_COMPARISON_ROWS.filter(
      ({ id, text }) => !oldConditionHolds(OLD_REGISTRY_AT_c34b16a14.find((f) => f.id === id)!, text),
    );
    expect(checked.length).toBeGreaterThan(0);
    expect(loosenedConditions(DEFAULT_OFF_FEATURES)).toEqual([]);
  });

  it('reports a condition looser than the old one (break control)', () => {
    const broken = DEFAULT_OFF_FEATURES.map((f) => (f.id === 'F7' ? { ...f, condition: [/token|one|auth/i] } : f));
    expect(loosenedConditions(broken)).toEqual(
      expect.arrayContaining(['F7: The listener then runs without one.', 'F7: There is no auth on it.']),
    );
  });

  it('keeps both invariants over every unit of the six public documents', () => {
    let mouths = 0;
    for (const rel of PUBLIC_DOCS) {
      const units = splitUnits(dropExcluded(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').split(/\r?\n/)));
      for (const unit of units) {
        for (const old of OLD_REGISTRY_AT_c34b16a14) {
          const next = newById.get(old.id)!;
          const where = `${rel}:${unit.line} (${old.id})`;
          if (oldMouthPresent(old, unit.text)) {
            mouths += 1;
            expect(mouthPresent(next, unit.text), `mouth widened away: ${where}`).toBe(true);
          }
          if (next.condition.every((re) => re.test(unit.text))) {
            expect(oldConditionHolds(old, unit.text), `condition loosened: ${where}`).toBe(true);
          }
          if (oldFlags(old, unit.text)) {
            expect(
              findMissingConditions(unit.text).map((m) => m.id),
              `no longer flagged: ${where}`,
            ).toContain(old.id);
          }
        }
      }
    }
    // Not vacuous: the public documents do name registered features.
    expect(mouths).toBeGreaterThan(10);
  });
});

// ---------------------------------------------------------------------------
// Issue #4587 (opus): the remaining holes, and a mutation check that every
// pattern branch #4587 added is load-bearing.
// ---------------------------------------------------------------------------

describe('F8: a `git push` is taken out, the rest of the unit is still read', () => {
  it.each([
    'After `git push`, we keep you posted by push.',
    'Run `git push`. You also get a push on your phone.',
  ])('flags the notification push next to a git push: %s', (bad) => {
    expect(findMissingConditions(`${bad}\n`).map((m) => m.id)).toEqual(['F8']);
  });

  it('does not read a lone `git push` as a notification, and the strip is what keeps it out', () => {
    const unit = 'Run `git push` and it reaches the remote.\n';
    expect(findMissingConditions(unit)).toEqual([]);
    const broken = DEFAULT_OFF_FEATURES.map((f) =>
      f.id === 'F8' ? { ...f, widened: f.widened!.map((w) => ({ ...w, strip: undefined })) } : f,
    );
    expect(findMissingConditions(unit, broken).map((m) => m.id)).toEqual(['F8']);
  });

  it.each(['通知は出来ません。', '将来、通知の形式を変えます。'])('does not read 来 inside another word: %s', (ok) => {
    expect(findMissingConditions(`${ok}\n`)).toEqual([]);
  });
});

describe('F7: the narrowing accepts the right sentences and rejects the near misses', () => {
  it.each([
    'With `--auth remote-only`, the local listener does not require the token.',
    'With `--auth remote-only`, it needs no tokens.',
  ])('accepts: %s', (ok) => {
    expect(findMissingConditions(`${ok}\n`)).toEqual([]);
  });

  it('rejects "does not require authorization changes" that still asks for the token', () => {
    const bad = 'Use `--auth remote-only`; it does not require authorization changes but still asks for the token.\n';
    expect(findMissingConditions(bad).map((m) => m.id)).toEqual(['F7']);
  });
});

/**
 * Control sentences and the IDs the live registry must report for each. Every
 * branch #4587 added (widened mouths, their exclusions and strips, and the
 * condition narrowings) is mutated below; each mutant must change the result of
 * at least one control or one public document.
 */
const MUTATION_CONTROLS: [string, string[]][] = [
  // F1 widened
  ['再起動しても、状態は型付きの mem に残ります。', ['F1']],
  ['The state stays in typed mem.', ['F1']],
  // F2 widened and its exclusion
  ['The brief works.', ['F2']],
  ['An automatic brief goes in front of the send.', ['F3']],
  ['The brief is injected before a send.', ['F3']],
  ['注入された brief を読みます。', ['F3']],
  ['自動の brief を読みます。', ['F3']],
  ['mem list と brief が呼ばれたときにその場で評価します。', []],
  ['It is evaluated when the brief is read.', []],
  // F6 widened and its exclusion
  ['It publishes the server through Cloudflare.', ['F6']],
  ['Use a tunneling service such as Cloudflare Tunnel.', []],
  ['Cloudflare Tunnel などのトンネリングサービスを推奨します。', []],
  // F7 narrowing: each accepted wording, and the near misses
  ['`--auth remote-only` でローカルは認証なしになります。', []],
  ['`--auth remote-only` でローカルはトークンなしで開きます。', []],
  ['`--auth remote-only` でローカルはトークンを求めずに開きます。', []],
  ['With `--auth remote-only` the local listener goes without a token.', []],
  ['With `--auth remote-only` the local listener runs without auth.', []],
  ['With `--auth remote-only` the local listener is unauthenticated.', []],
  ['With `--auth remote-only`, the local listener does not require the token.', []],
  ['With `--auth remote-only`, it needs no tokens.', []],
  ['Use `--auth remote-only`; that listener still requires the token.', ['F7']],
  ['Use `--auth remote-only`; it does not require a restart, and still asks for the token.', ['F7']],
  ['Use `--auth remote-only`; the token is required, with no authority given to others.', ['F7']],
  ['Use `--auth remote-only`; it does not require authorization changes but still asks for the token.', ['F7']],
  // F8 widened: each delivery word with a bare push, the strip, and the near misses
  ['通知を受け取れます。', ['F8']],
  ['スマホにプッシュが届きます。', ['F8']],
  ['A push arrives.', ['F8']],
  ['A push says an agent is waiting.', ['F8']],
  ['プッシュで入力待ちがわかります。', ['F8']],
  ['エージェントが待っているとプッシュします。', ['F8']],
  ['A push tells you.', ['F8']],
  ['A push shows up.', ['F8']],
  ['We will keep you posted by push.', ['F8']],
  ['A push reaches you.', ['F8']],
  ['プッシュで知らせます。', ['F8']],
  ['A push is delivered.', ['F8']],
  ['CommandMate sends a push.', ['F8']],
  ['Get a push on your phone.', ['F8']],
  ['Push notifications are included.', ['F8']],
  ['スマホにプッシュが来ます。', ['F8']],
  ['プッシュで受け取れます。', ['F8']],
  ['web push も使えます。', ['F8']],
  ['Run `git push` and it reaches the remote.', []],
  ['The push button is grey.', []],
  ['通知は出来ません。', []],
  // F10 narrowing: each accepted wording, and the near miss
  ['Antigravity reviews are refused unless `CM_ANTIGRAVITY_USAGE` is `api-key` or `enterprise`.', []],
  ['Antigravity reviews need `api-key` or `enterprise` in `CM_ANTIGRAVITY_USAGE`; others are refused.', []],
  ['The guide keeps Antigravity out of every role, so no worker sends to it.', []],
  ['Antigravity はエージェントが動かすどのロールにも入れません（ワーカーにしない）。', []],
  ['Antigravity reviews are refused on a consumer plan.', ['F10']],
];

/** Split a regex source at its top-level `|` (outside groups, classes and escapes). */
export function topLevelAlternatives(source: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') inClass = true;
    else if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === '|' && depth === 0) {
      parts.push(source.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(source.slice(start));
  return parts;
}

interface Mutant {
  label: string;
  registry: DefaultOffFeature[];
}

/** Variants of `re` with one top-level alternative dropped (null = the whole pattern dropped). */
function dropEach(re: RegExp): { label: string; re: RegExp | null }[] {
  const alts = topLevelAlternatives(re.source);
  const out: { label: string; re: RegExp | null }[] = [{ label: 'whole pattern', re: null }];
  if (alts.length > 1) {
    alts.forEach((alt, k) => {
      out.push({ label: `alternative ${alt}`, re: new RegExp(alts.filter((_, j) => j !== k).join('|'), re.flags) });
    });
  }
  return out;
}

/** Every mutant of the parts #4587 added to the registry (old patterns are not touched). */
export function addedBranchMutants(): Mutant[] {
  const mutants: Mutant[] = [];
  const replace = (id: string, next: DefaultOffFeature): DefaultOffFeature[] =>
    DEFAULT_OFF_FEATURES.map((f) => (f.id === id ? next : f));
  for (const f of DEFAULT_OFF_FEATURES) {
    const old = OLD_REGISTRY_AT_c34b16a14.find((o) => o.id === f.id)!;
    (f.widened ?? []).forEach((w, wi) => {
      const setW = (nw: WidenedMouth | null): DefaultOffFeature => ({
        ...f,
        widened: (f.widened ?? []).flatMap((x, k) => (k !== wi ? [x] : nw ? [nw] : [])),
      });
      mutants.push({ label: `${f.id} widened[${wi}] removed`, registry: replace(f.id, setW(null)) });
      w.mouth.forEach((re, mi) => {
        for (const d of dropEach(re)) {
          const mouth = d.re ? w.mouth.map((r, k) => (k === mi ? d.re! : r)) : w.mouth.filter((_, k) => k !== mi);
          mutants.push({ label: `${f.id} widened[${wi}].mouth[${mi}] ${d.label}`, registry: replace(f.id, setW({ ...w, mouth })) });
        }
      });
      for (const key of ['notWhen', 'strip'] as const) {
        const re = w[key];
        if (!re) continue;
        for (const d of dropEach(re)) {
          mutants.push({
            label: `${f.id} widened[${wi}].${key} ${d.label}`,
            registry: replace(f.id, setW({ ...w, [key]: d.re ?? undefined })),
          });
        }
      }
    });
    f.condition.forEach((re, ci) => {
      if (ci < old.condition.length) return; // the c34b16a14 pattern stays as it is
      for (const d of dropEach(re)) {
        const condition = d.re ? f.condition.map((r, k) => (k === ci ? d.re! : r)) : f.condition.filter((_, k) => k !== ci);
        mutants.push({ label: `${f.id} condition[${ci}] ${d.label}`, registry: replace(f.id, { ...f, condition }) });
      }
    });
  }
  return mutants;
}

function outcome(registry: DefaultOffFeature[], docs: string[]): string {
  const controls = MUTATION_CONTROLS.map(([text]) => findMissingConditions(`${text}\n`, registry).map((m) => m.id));
  const onDocs = docs.map((d) => findMissingConditions(d, registry).map((m) => `${m.id}@${m.line}`));
  return JSON.stringify([controls, onDocs]);
}

describe('every branch #4587 added is load-bearing (mutation check)', () => {
  it.each(MUTATION_CONTROLS)('control: %s', (text, ids) => {
    expect(findMissingConditions(`${text}\n`).map((m) => m.id)).toEqual(ids);
  });

  it('splits a source only at its top-level |', () => {
    expect(topLevelAlternatives('a|b(?:c|d)|[|]|\\|e')).toEqual(['a', 'b(?:c|d)', '[|]', '\\|e']);
  });

  it('no mutant of an added branch leaves every control and public document unchanged', () => {
    const docs = PUBLIC_DOCS.map((rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
    const live = outcome(DEFAULT_OFF_FEATURES, docs);
    const mutants = addedBranchMutants();
    // Not vacuous: F1, F2, F6, F8 widen and F7, F10 narrow.
    expect(mutants.length).toBeGreaterThan(40);
    const survivors = mutants.filter((m) => outcome(m.registry, docs) === live).map((m) => m.label);
    expect(survivors).toEqual([]);
  });
});
