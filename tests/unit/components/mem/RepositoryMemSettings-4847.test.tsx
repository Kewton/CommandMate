/**
 * Issue #4847: adding or removing a branch override (or a 409) no longer throws away the
 * rules and features being edited, and when the rules or features moved elsewhere the
 * screen says so in a band and lets the person choose (read the server's / keep the draft).
 *
 * The expectations come from the brief's table (S, A1–A7・C1–C5・F1–F2) through `oracle`
 * below, which reads only what the screen shows: the fields, the checkboxes, the override
 * list, the status line, the band, the writes sent (method, url and the whole body), the
 * onSaved count and the buttons' disabled state. It never reads the component's state.
 *
 * Words (the brief's §2): S = the latest settings received, B = the rules/features the
 * draft started from, D = the rules/features on the screen now. Clean = D equals B.
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RepositoryMemSettings } from '@/components/mem/RepositoryMemSettings';
import { RepositoryList } from '@/components/repository/RepositoryList';
import { MemItemsPanel } from '@/components/mem/MemItemsPanel';
import { repositoryApi, type RepositoryListItem } from '@/lib/api-client';
import { resetHandoffStoreForTests } from '@/lib/handoff/close-rule';
import type { MemBranchOverride, MemBranchRule, MemFeatures, MemRepositorySettings } from '@/types/mem';

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('ja');
});

// ---------------------------------------------------------------------------
// The texts (exact). Every 409 text and the band's text start with 「他で変更されていました」.
// ---------------------------------------------------------------------------
const TEXT = {
  saved: '保存しました。',
  /** 409 text 1: only something other than the rules/features (an override) moved. */
  conflictOverrides: '他で変更されていました（ブランチごとの上書きなど）。最新の上書きを表示しています。編集中の規則と機能はそのまま残しています。',
  /** 409 text 2: the rules/features moved and the draft was clean (no band). */
  conflictRules: '他で変更されていました（規則・機能）。最新の規則と機能を読み込みました。',
  /** 409 text 3: a 409 without settings. */
  conflictUnknown: '他で変更されていました。最新の設定を受け取れませんでした。設定を開き直してください。',
  band: '他で変更されていました（規則・機能）。編集中の下書きは残しています。サーバーの値を読み込むか、下書きで上書きするかを選んでください。',
  invalid: '保存できない値があります（パターン・ブランチ名を確かめてください）。',
  failed: '保存できませんでした。',
} as const;

const RID = 'repo-1';
const BASE_URL = `/api/repositories/${RID}/mem-settings`;
const FEATURE_KEYS = ['injectOnStart', 'promptOnEvents', 'popup'] as const;

interface RF {
  rules: MemBranchRule[];
  features: MemFeatures;
}

const override = (branch: string, mode: MemBranchOverride['mode']): MemBranchOverride => ({
  branch,
  mode,
  injectOnStart: null,
  promptOnEvents: null,
  popup: null,
});

const S0: MemRepositorySettings = {
  repositoryId: RID,
  version: 3,
  features: { injectOnStart: false, promptOnEvents: false, popup: false },
  rules: [
    { match: 'glob', pattern: 'main', mode: 'on' },
    { match: 'glob', pattern: 'dev/*', mode: 'derived' },
  ],
  overrides: [override('old', 'off')],
};

const rfOf = (s: MemRepositorySettings): RF => ({ rules: s.rules, features: s.features });
const sameRF = (a: RF, b: RF): boolean =>
  a.rules.length === b.rules.length &&
  a.rules.every((r, i) => r.match === b.rules[i].match && r.pattern === b.rules[i].pattern && r.mode === b.rules[i].mode) &&
  FEATURE_KEYS.every((k) => a.features[k] === b.features[k]);

// ---------------------------------------------------------------------------
// The fake server: a GET answers the settings; each write takes the next responder.
// ---------------------------------------------------------------------------
interface Write {
  method: string;
  url: string;
  body: unknown;
}
type Reply = { status: number; body: unknown } | 'network';
type Responder = () => Reply | Promise<Reply>;

let writes: Write[];
let responders: Responder[];
let modeGets: number;
let onSaved: ReturnType<typeof vi.fn<() => void>>;

const REPO: RepositoryListItem = { id: RID, name: 'app', displayName: null, path: '/repos/app', enabled: true, visible: true, worktreeCount: 1 };
const json = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body }) as Response;

beforeEach(() => {
  writes = [];
  responders = [];
  modeGets = 0;
  onSaved = vi.fn<() => void>();
  vi.spyOn(repositoryApi, 'list').mockResolvedValue({ success: true, repositories: [REPO] } as never);
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      if (url === BASE_URL) return json(200, { ok: true, settings: S0 });
      // The items screen's reads (I8).
      if (url.startsWith('/api/worktrees?')) return json(200, { repositories: [{ id: RID, path: '/repos/app', name: 'app' }], worktrees: [] });
      if (url.includes('/mem/mode')) {
        modeGets += 1;
        return json(200, { ok: true, mode: 'on', source: { level: 'rule', repositoryId: RID, branch: null, rulePosition: 0, pattern: 'feat/*' } });
      }
      if (url.includes('/mem/notices')) return json(200, { ok: true, notices: [] });
      if (url.includes('/mem?')) return json(200, { ok: true, mode: 'on', branch: 'feat/x', items: [], now: [], warnings: [] });
      return json(404, { ok: false, code: 'not_found' });
    }
    writes.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
    const responder = responders.shift();
    if (!responder) return json(500, { ok: false, code: 'no_responder_in_test' });
    const reply = await responder();
    if (reply === 'network') throw new TypeError('network down');
    return json(reply.status, reply.body);
  }) as unknown as typeof fetch;
});
afterEach(() => {
  resetHandoffStoreForTests();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// The answers (A1–A7) as the server would build them from S and what was sent.
// ---------------------------------------------------------------------------
type WriteKind = 'save' | 'add' | 'remove';
type AnswerKind = 'ok' | 'conflictSame' | 'conflictMoved' | 'conflictBare' | 'invalid' | 'network';
type DirtyKind = 'clean' | 'rules' | 'features' | 'reorder';

const NEW_MODE = 'derived';
const OTHER = override('other', 'on');

/** A rules/features that differs from S's (and from any draft these rows make). */
const movedFrom = (s: MemRepositorySettings): RF => ({
  rules: [{ match: 'glob', pattern: `release-${s.version}/*`, mode: 'derived' }],
  features: { ...s.features, promptOnEvents: !s.features.promptOnEvents },
});

/** The settings an answer carries (null when it carries none). */
function answerSettings(
  kind: AnswerKind,
  write: WriteKind,
  s: MemRepositorySettings,
  sent: RF | null,
  branch: string,
  moved: RF = movedFrom(s)
): MemRepositorySettings | null {
  switch (kind) {
    case 'ok':
      if (write === 'save') return { ...s, version: s.version + 1, rules: sent!.rules, features: sent!.features };
      if (write === 'add') return { ...s, version: s.version + 1, overrides: [...s.overrides, override(branch, NEW_MODE)] };
      return { ...s, version: s.version + 1, overrides: s.overrides.filter((o) => o.branch !== 'old') };
    case 'conflictSame':
      return { ...s, version: s.version + 5, overrides: [...s.overrides, OTHER] };
    case 'conflictMoved':
      return { ...s, version: s.version + 5, rules: moved.rules, features: moved.features, overrides: [...s.overrides, OTHER] };
    case 'invalid':
      // Settings in a 400 are not used (the screen keeps what it had).
      return { ...s, version: 99, overrides: [override('bogus', 'on')] };
    default:
      return null;
  }
}

function replyFor(kind: AnswerKind, settings: MemRepositorySettings | null): Reply {
  switch (kind) {
    case 'ok':
      return { status: 200, body: { ok: true, settings } };
    case 'conflictSame':
    case 'conflictMoved':
      return { status: 409, body: { ok: false, code: 'version_conflict', settings } };
    case 'conflictBare':
      return { status: 409, body: { ok: false, code: 'version_conflict' } };
    case 'invalid':
      return { status: 400, body: { ok: false, code: 'invalid_settings', settings } };
    case 'network':
      return 'network';
  }
}

// ---------------------------------------------------------------------------
// The model and the oracle (the table S).
// ---------------------------------------------------------------------------
interface Model {
  S: MemRepositorySettings;
  B: RF;
  D: RF;
  band: boolean;
  status: string | null;
  onSaved: number;
  branchInput: string;
  branchMode: string;
}

const initialModel = (branchInput: string): Model => ({
  S: S0,
  B: rfOf(S0),
  D: rfOf(S0),
  band: false,
  status: null,
  onSaved: 0,
  branchInput,
  branchMode: NEW_MODE,
});

/** The table's rows A1–A7: the model after an answer, from the model when it arrived. */
function oracle(m: Model, write: WriteKind, sent: RF | null, kind: AnswerKind, answer: MemRepositorySettings | null): Model {
  const clean = sameRF(m.D, m.B);
  if (kind === 'ok') {
    const next = rfOf(answer!);
    // A1 (save): the draft follows when it is what was sent; A2 (add/remove): when clean.
    const follow = clean || (write === 'save' && sentEquals(m.D, sent));
    return {
      ...m,
      S: answer!,
      B: next,
      D: follow ? next : m.D,
      band: false,
      status: TEXT.saved,
      onSaved: m.onSaved + 1,
      branchInput: write === 'add' ? '' : m.branchInput,
    };
  }
  if (kind === 'conflictSame' || kind === 'conflictMoved') {
    const next = rfOf(answer!);
    if (sameRF(next, m.B)) return { ...m, S: answer!, status: TEXT.conflictOverrides }; // A3
    if (clean) return { ...m, S: answer!, B: next, D: next, status: TEXT.conflictRules }; // A4 clean: no band
    return { ...m, S: answer!, band: true, status: null }; // A4 dirty: the band
  }
  if (kind === 'conflictBare') return { ...m, status: TEXT.conflictUnknown }; // A5
  if (kind === 'invalid') return { ...m, status: TEXT.invalid }; // A6
  return { ...m, status: TEXT.failed }; // A7
}
const sentEquals = (d: RF, sent: RF | null) => sent !== null && sameRF(d, sent);

// ---------------------------------------------------------------------------
// Reading and driving the screen.
// ---------------------------------------------------------------------------
const byId = (id: string) => screen.getByTestId(id);
const saveButton = () => byId(`repository-mem-save-${RID}`) as HTMLButtonElement;
const addButton = () => byId(`repository-mem-override-add-${RID}`) as HTMLButtonElement;
const branchInput = () => byId(`repository-mem-override-branch-${RID}`) as HTMLInputElement;
const branchMode = () => byId(`repository-mem-override-mode-${RID}`) as HTMLSelectElement;
const removeButtons = () => screen.queryAllByRole('button', { name: /^.+ の上書きを削除$/ }) as HTMLButtonElement[];
const removeButton = (branch: string) => screen.getByRole('button', { name: `${branch} の上書きを削除` }) as HTMLButtonElement;
const band = () => screen.queryByTestId(`repository-mem-conflict-${RID}`);

function readDraft(): RF {
  const rules: MemBranchRule[] = [];
  for (let i = 0; ; i += 1) {
    const row = screen.queryByTestId(`repository-mem-rule-${RID}-${i}`);
    if (!row) break;
    const match = (within(row).getByRole('combobox', { name: '当て方' }) as HTMLSelectElement).value as MemBranchRule['match'];
    const pattern = screen.queryByTestId(`repository-mem-rule-pattern-${RID}-${i}`) as HTMLInputElement | null;
    const mode = (byId(`repository-mem-rule-mode-${RID}-${i}`) as HTMLSelectElement).value as MemBranchRule['mode'];
    rules.push({ match, pattern: pattern ? pattern.value : null, mode });
  }
  const features = Object.fromEntries(
    FEATURE_KEYS.map((k) => [k, (byId(`repository-mem-feature-${RID}-${k}`) as HTMLInputElement).checked])
  ) as unknown as MemFeatures;
  return { rules, features };
}

const overrideBranches = () => removeButtons().map((b) => b.getAttribute('aria-label')!.replace(/ の上書きを削除$/, ''));

function expectButtons(enabled: boolean) {
  const all = [saveButton(), addButton(), ...removeButtons()];
  expect(all.length).toBeGreaterThanOrEqual(2);
  expect(all.map((b) => b.disabled)).toEqual(all.map(() => !enabled));
}

/** Everything the table names, against the screen. */
function expectScreen(m: Model, opts: { onSaved?: boolean } = {}) {
  const statusEl = screen.queryByTestId(`repository-mem-status-${RID}`);
  expect(statusEl?.textContent ?? null).toBe(m.status);
  const bandEl = band();
  if (m.band) {
    expect(bandEl).not.toBeNull();
    expect(within(bandEl!).getByText(TEXT.band)).toBeInTheDocument();
  } else {
    expect(bandEl).toBeNull();
  }
  expect(readDraft()).toEqual(m.D);
  expect(overrideBranches()).toEqual(m.S.overrides.map((o) => o.branch));
  expect(branchInput().value).toBe(m.branchInput);
  expect(branchMode().value).toBe(m.branchMode);
  if (opts.onSaved !== false) expect(onSaved).toHaveBeenCalledTimes(m.onSaved);
}

function applyDirty(d: RF, kind: DirtyKind): RF {
  if (kind === 'rules') return { ...d, rules: [...d.rules, { match: 'glob', pattern: 'feat/*', mode: 'off' }] };
  if (kind === 'features') return { ...d, features: { ...d.features, injectOnStart: !d.features.injectOnStart } };
  if (kind === 'reorder') return { ...d, rules: [d.rules[1], d.rules[0], ...d.rules.slice(2)] };
  return d;
}

function dirtyScreen(kind: DirtyKind) {
  if (kind === 'rules') {
    const index = readDraft().rules.length;
    fireEvent.click(byId(`repository-mem-rule-add-${RID}`));
    fireEvent.change(byId(`repository-mem-rule-pattern-${RID}-${index}`), { target: { value: 'feat/*' } });
  } else if (kind === 'features') {
    fireEvent.click(byId(`repository-mem-feature-${RID}-injectOnStart`));
  } else if (kind === 'reorder') {
    fireEvent.click(within(byId(`repository-mem-rule-${RID}-0`)).getByRole('button', { name: '下へ' }));
  }
}

function press(write: WriteKind) {
  if (write === 'save') fireEvent.click(saveButton());
  else if (write === 'add') fireEvent.click(addButton());
  else fireEvent.click(removeButton('old'));
}

function expectedRequest(write: WriteKind, m: Model): Write {
  if (write === 'save') return { method: 'PUT', url: BASE_URL, body: { version: m.S.version, features: m.D.features, rules: m.D.rules } };
  if (write === 'add') {
    return {
      method: 'PUT',
      url: `${BASE_URL}/branches`,
      body: { version: m.S.version, branch: m.branchInput, mode: NEW_MODE, injectOnStart: null, promptOnEvents: null, popup: null },
    };
  }
  return { method: 'DELETE', url: `${BASE_URL}/branches?branch=old&version=${m.S.version}`, body: null };
}

type MountKind = 'direct' | 'list' | 'items';

async function mount(kind: MountKind = 'direct'): Promise<Model> {
  if (kind === 'direct') {
    render(<RepositoryMemSettings repositoryId={RID} onSaved={onSaved} />);
  } else if (kind === 'list') {
    render(<RepositoryList refreshKey={0} />);
    fireEvent.click(await screen.findByTestId(`repository-mem-toggle-${RID}`));
  } else {
    render(<MemItemsPanel repositoryId={RID} branch="feat/x" worktreeId={null} />);
    await waitFor(() => expect(modeGets).toBeGreaterThanOrEqual(1));
    fireEvent.click(await screen.findByTestId('mem-items-settings-toggle'));
  }
  await screen.findByTestId(`repository-mem-${RID}`);
  // The new override's fields are set in every row, so a failed answer can be seen to keep them.
  if (kind !== 'items') fireEvent.change(branchInput(), { target: { value: 'feat/new' } });
  fireEvent.change(branchMode(), { target: { value: NEW_MODE } });
  const m = initialModel(kind === 'items' ? 'feat/x' : 'feat/new');
  expectScreen(m, { onSaved: kind === 'direct' });
  return m;
}

/** Sends one write answered with `kind`; returns the model after the answer. */
async function writeAndAnswer(m: Model, write: WriteKind, kind: AnswerKind, opts: { moved?: RF; onSaved?: boolean } = {}): Promise<Model> {
  const sent = write === 'save' ? m.D : null;
  const answer = answerSettings(kind, write, m.S, sent, m.branchInput, opts.moved);
  responders.push(() => replyFor(kind, answer));
  const before = writes.length;
  press(write);
  await waitFor(() => expect(writes).toHaveLength(before + 1));
  expect(writes[before]).toEqual(expectedRequest(write, m));
  const next = oracle(m, write, sent, kind, answer);
  await waitFor(() => expectScreen(next, { onSaved: opts.onSaved }));
  return next;
}

/** The next write's version and values: one more save, its whole body. */
async function expectNextSave(m: Model) {
  expectButtons(true);
  responders.push(() => replyFor('ok', answerSettings('ok', 'save', m.S, m.D, '')));
  const before = writes.length;
  fireEvent.click(saveButton());
  await waitFor(() => expect(writes).toHaveLength(before + 1));
  expect(writes[before]).toEqual({ method: 'PUT', url: BASE_URL, body: { version: m.S.version, features: m.D.features, rules: m.D.rules } });
}

/** A responder held by hand (no timers). */
function held(): { responder: Responder; release: (reply: Reply) => void } {
  let release!: (reply: Reply) => void;
  const promise = new Promise<Reply>((resolve) => {
    release = resolve;
  });
  return { responder: () => promise, release };
}

const ANSWER_ROW: Record<AnswerKind, string> = {
  ok: 'A1/A2 成功',
  conflictSame: 'A3 409・規則と機能は同じ',
  conflictMoved: 'A4 409・規則と機能が違う',
  conflictBare: 'A5 409・settings 無し',
  invalid: 'A6 400',
  network: 'A7 ネットワークの失敗',
};

// ---------------------------------------------------------------------------
// The rows.
// ---------------------------------------------------------------------------
const WRITES: WriteKind[] = ['save', 'add', 'remove'];
const ANSWERS: AnswerKind[] = ['ok', 'conflictSame', 'conflictMoved', 'conflictBare', 'invalid', 'network'];
const DIRTIES: DirtyKind[] = ['clean', 'rules', 'features'];

describe('[#4847] 表 S: 書き込み × 答え × 下書き (A1–A7)', () => {
  for (const write of WRITES) {
    for (const answer of ANSWERS) {
      for (const dirty of DIRTIES) {
        const note = answer === 'conflictMoved' && dirty === 'clean' ? '（清い下書きの 409 は帯なし）' : '';
        it(`${write} → ${ANSWER_ROW[answer]} / 下書き ${dirty}${note}`, async () => {
          let m = await mount();
          dirtyScreen(dirty);
          m = { ...m, D: applyDirty(m.D, dirty) };
          expectScreen(m);
          m = await writeAndAnswer(m, write, answer);
          if (m.band) {
            expectButtons(false);
            return;
          }
          await expectNextSave(m);
        });
      }
    }
  }
});

describe('[#4847] 並べ替えだけで汚い下書き', () => {
  for (const answer of ['ok', 'conflictMoved'] as const) {
    it(`add → ${ANSWER_ROW[answer]} / 下書き reorder`, async () => {
      let m = await mount();
      dirtyScreen('reorder');
      m = { ...m, D: applyDirty(m.D, 'reorder') };
      expectScreen(m);
      m = await writeAndAnswer(m, 'add', answer);
      if (m.band) {
        expectButtons(false);
        return;
      }
      await expectNextSave(m);
    });
  }
});

describe("[#4847] A4': 答えが B と違い、たまたま D と同じでも、汚ければ帯", () => {
  it('save → 409 の答えが今の下書きと同じ / 下書き rules', async () => {
    let m = await mount();
    dirtyScreen('rules');
    m = { ...m, D: applyDirty(m.D, 'rules') };
    // The answer is the draft itself (but not B).
    responders.push(() => replyFor('conflictMoved', { ...m.S, version: m.S.version + 5, rules: m.D.rules, features: m.D.features }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(band()).not.toBeNull());
    const answer = { ...m.S, version: m.S.version + 5, rules: m.D.rules, features: m.D.features };
    m = oracle(m, 'save', m.D, 'conflictMoved', answer);
    expect(m.band).toBe(true);
    expectScreen(m);
    expectButtons(false);
  });
});

/** A4 with a dirty draft, through a save: the band. */
async function toBand(dirty: 'rules' | 'features'): Promise<Model> {
  let m = await mount();
  dirtyScreen(dirty);
  m = { ...m, D: applyDirty(m.D, dirty) };
  m = await writeAndAnswer(m, 'save', 'conflictMoved');
  expect(m.band).toBe(true);
  return m;
}

describe('[#4847] 帯の間 (C1–C5)', () => {
  for (const write of WRITES) {
    it(`C1: 帯の間は ${write} を押しても送らない（ボタンは全部 disabled）`, async () => {
      const m = await toBand('rules');
      const before = writes.length;
      expectButtons(false);
      press(write);
      await Promise.resolve();
      expect(writes).toHaveLength(before);
      expectScreen(m);
    });
  }

  for (const dirty of ['rules', 'features'] as const) {
    it(`C2+C3: 帯の間も下書きを触れ、「サーバーの値を読み込む」で D = B = S、帯と状態の文が消える / 下書き ${dirty}`, async () => {
      let m = await toBand(dirty);
      // C2: the draft can still be touched; the band stays.
      fireEvent.click(byId(`repository-mem-feature-${RID}-popup`));
      m = { ...m, D: { ...m.D, features: { ...m.D.features, popup: !m.D.features.popup } } };
      expectScreen(m);
      // C3
      const before = writes.length;
      fireEvent.click(byId(`repository-mem-conflict-load-${RID}`));
      m = { ...m, B: rfOf(m.S), D: rfOf(m.S), band: false, status: null };
      await waitFor(() => expectScreen(m));
      expect(writes).toHaveLength(before);
      await expectNextSave(m);
    });

    it(`C4: 「下書きで上書きする」で S の版で D を 1 回送り、帯が消える / 下書き ${dirty}`, async () => {
      let m = await toBand(dirty);
      const before = writes.length;
      const sent = m.D;
      const answer = answerSettings('ok', 'save', m.S, sent, '');
      const hold = held();
      responders.push(hold.responder);
      fireEvent.click(byId(`repository-mem-conflict-keep-${RID}`));
      await waitFor(() => expect(writes).toHaveLength(before + 1));
      expect(writes[before]).toEqual({ method: 'PUT', url: BASE_URL, body: { version: m.S.version, features: sent.features, rules: sent.rules } });
      // The band is gone and, while it is sent, the three buttons are disabled (F1).
      expect(band()).toBeNull();
      expectButtons(false);
      m = { ...m, B: rfOf(m.S), band: false };
      hold.release(replyFor('ok', answer));
      m = oracle(m, 'save', sent, 'ok', answer);
      await waitFor(() => expectScreen(m));
      await expectNextSave(m);
    });
  }

  it('C5: 上書きの送信がまた 409 で規則・機能が違えば、再び帯（帯の間は送らない）', async () => {
    let m = await toBand('rules');
    const sent = m.D;
    const answer = answerSettings('conflictMoved', 'save', m.S, sent, '');
    responders.push(() => replyFor('conflictMoved', answer));
    const before = writes.length;
    fireEvent.click(byId(`repository-mem-conflict-keep-${RID}`));
    await waitFor(() => expect(writes).toHaveLength(before + 1));
    expect(writes[before]).toEqual({ method: 'PUT', url: BASE_URL, body: { version: m.S.version, features: sent.features, rules: sent.rules } });
    m = oracle({ ...m, B: rfOf(m.S), band: false }, 'save', sent, 'conflictMoved', answer);
    expect(m.band).toBe(true);
    await waitFor(() => expectScreen(m));
    expectButtons(false);
    fireEvent.click(saveButton());
    await Promise.resolve();
    expect(writes).toHaveLength(before + 1);
  });
});

describe('[#4847] 送信中 (F1): 書き込みは 1 本ずつ', () => {
  for (const first of WRITES) {
    for (const second of WRITES) {
      it(`F1: ${first} の送信中に ${second} を押しても送らない（3 種のボタンは disabled）`, async () => {
        const m = await mount();
        const hold = held();
        responders.push(hold.responder);
        press(first);
        await waitFor(() => expect(writes).toHaveLength(1));
        expectButtons(false);
        press(second);
        await Promise.resolve();
        expect(writes).toHaveLength(1);
        const answer = answerSettings('ok', first, m.S, first === 'save' ? m.D : null, m.branchInput);
        hold.release(replyFor('ok', answer));
        await waitFor(() => expectScreen(oracle(m, first, first === 'save' ? m.D : null, 'ok', answer)));
        expect(writes).toHaveLength(1);
      });
    }
  }
});

describe('[#4847] 送信中に触った下書き (F2): 清い・汚いは答えの時点で判定する', () => {
  for (const write of WRITES) {
    for (const answer of ['ok', 'conflictSame', 'conflictMoved'] as const) {
      for (const dirty of ['rules', 'features'] as const) {
        it(`F2: ${write} の送信中に ${dirty} を触る → ${ANSWER_ROW[answer]}`, async () => {
          let m = await mount();
          const sent = write === 'save' ? m.D : null;
          const settings = answerSettings(answer, write, m.S, sent, m.branchInput);
          const hold = held();
          responders.push(hold.responder);
          press(write);
          await waitFor(() => expect(writes).toHaveLength(1));
          expect(writes[0]).toEqual(expectedRequest(write, m));
          dirtyScreen(dirty);
          m = { ...m, D: applyDirty(m.D, dirty) };
          hold.release(replyFor(answer, settings));
          m = oracle(m, write, sent, answer, settings);
          await waitFor(() => expectScreen(m));
          if (m.band) {
            expectButtons(false);
            return;
          }
          await expectNextSave(m);
        });
      }
    }
  }
});

describe('[#4847] I8: PC（RepositoryList）とスマホ（MemItemsPanel）で同じ', () => {
  it('PC: 上書きの追加の成功で、編集中の規則が残る (A2・汚い)', async () => {
    let m = await mount('list');
    dirtyScreen('rules');
    m = { ...m, D: applyDirty(m.D, 'rules') };
    m = await writeAndAnswer(m, 'add', 'ok', { onSaved: false });
    await expectNextSave(m);
  });

  it('PC: 上書きの追加が 409 で規則・機能が違えば帯 (A4・汚い)', async () => {
    let m = await mount('list');
    dirtyScreen('rules');
    m = { ...m, D: applyDirty(m.D, 'rules') };
    m = await writeAndAnswer(m, 'add', 'conflictMoved', { onSaved: false });
    expect(m.band).toBe(true);
    expectButtons(false);
  });

  it('スマホ: 上書きの追加の成功で、読み直しの後も編集中の規則が残り、ブランチ名の欄が空になる (A2・汚い)', async () => {
    let m = await mount('items');
    expect(branchInput().value).toBe('feat/x');
    dirtyScreen('rules');
    m = { ...m, D: applyDirty(m.D, 'rules') };
    const gets = modeGets;
    m = await writeAndAnswer(m, 'add', 'ok', { onSaved: false });
    // onSaved reads the items screen again; the draft is looked at after it has redrawn.
    await waitFor(() => expect(modeGets).toBeGreaterThan(gets));
    await waitFor(() => expect(screen.getByTestId('mem-items-mode').textContent).not.toBe('読み込み中…'));
    expectScreen(m, { onSaved: false });
    expect(branchInput().value).toBe('');
    await expectNextSave(m);
  });

  it('スマホ: 上書きの追加が 409 で規則・機能が違えば帯 (A4・汚い)', async () => {
    let m = await mount('items');
    dirtyScreen('rules');
    m = { ...m, D: applyDirty(m.D, 'rules') };
    m = await writeAndAnswer(m, 'add', 'conflictMoved', { onSaved: false });
    expect(m.band).toBe(true);
    expectButtons(false);
    expect(writes.every((w) => w.method !== 'GET')).toBe(true);
  });
});
