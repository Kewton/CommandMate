/**
 * body のスクロールのロックは「開いている持ち主の数」で決まる (Issue #4424)
 *
 * ## 事象と真因（K8-I1 の欠け）
 *
 * 閉じた状態の `Modal` が mount されると、effect の else が
 * `document.body.style.overflow = 'unset'` を書き、開いている別のモーダルの
 * ロックまで外していた。同じ形の書き手が `FullScreenModal` と
 * `FileViewer`（統一の画面）にもある。body の `overflow` という共有の状態を、
 * 持ち主の単位で数えず、各 mount の effect が直に書いていた。
 *
 * ## 何を見るか
 *
 * (a) 表の試験。持ち主 2 つ（X・Y。種類は Modal / FullScreenModal の 4 通りの
 *     組）を、8 つの操作の列（S1〜S8）と 2 つの初期値（`''`・`'scroll'`）で
 *     動かし、各段の後に body の `overflow` を断言する。
 *
 *     期待値は**この試験の中で独立に**決める: 列から「mount されていて開いて
 *     いる持ち主」の数を数え、1 以上なら `'hidden'`、0 なら初めの値。フックの
 *     実装も数えも呼ばない。
 *
 * (b) 同じ持ち主の開閉の繰り返し（S9）。開く→閉じるを 3 回、回ごとに初めの値を
 *     `'scroll'`・`'auto'`・`''` と替え、毎回その回の初めの値に戻ることを見る。
 *     覚えた値が「最初のロックの前の値」に固定されていないこと（毎回取り直す
 *     こと）を見る。
 *
 * (c) 3 つ重ね。Modal・FullScreenModal・Modal の 3 つを開き、上から 1 つずつ
 *     閉じる。最後の 1 つが去るまで `'hidden'` のまま。
 *
 * (d) StrictMode。effect が 2 回走っても数えは 1 つ分で、unmount で初めの値に
 *     戻る（数えを 2 回数えると、1 回の unmount では 0 に戻らない）。
 *
 * (e) 静的ガード。`src/` の下（フック自身を除く）に body の `overflow` を書く
 *     所が無い。陰性対照（代入を含む文字列は違反として見つける）を先に確かめる。
 *     同じ describe で、試験用の読みの口（`getBodyScrollLockOwnersForTest`）が
 *     フックのファイル以外に出てこないことも縛る（製品から呼べないこと）。
 *
 * (f) `FileViewer` の統一の画面が**振る舞いとして** 1 つの持ち主になること。
 *     Modal を開いたまま統合画面を開き、**Modal を先に閉じて** `'hidden'` が
 *     残ることを見る（統合画面がロックを取っていなければ、ここで外れる）。
 *
 * (g) `disableClose` の Modal も持ち主として数えること。
 *
 * ## 試験の間で数えを残さない
 *
 * 数えはモジュールの状態なので、`afterEach` で `cleanup()` の後に
 * `getBodyScrollLockOwnersForTest()` が 0 であることを断言する（body を書き
 * 戻す前に）。1 つでも残れば次の試験の初めの値の断言が外れる。
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, waitFor } from '@testing-library/react';
import { readFileSync, readdirSync, statSync } from 'fs';
import path from 'path';
import { Modal } from '@/components/ui/Modal';
import { FullScreenModal } from '@/components/common/FullScreenModal';
import { FileViewer } from '@/components/worktree/FileViewer';
import { getBodyScrollLockOwnersForTest } from '@/hooks/useBodyScrollLock';

// ---------------------------------------------------------------------------
// 持ち主の表 (a)
// ---------------------------------------------------------------------------

type OwnerKind = 'Modal' | 'FullScreenModal';

interface Slot {
  kind: OwnerKind;
  open: boolean;
  mounted: boolean;
}

interface Step {
  target: 'x' | 'y';
  patch: Partial<Slot>;
}

interface Scenario {
  name: string;
  initial: { x?: Partial<Slot>; y?: Partial<Slot> };
  steps: Step[];
}

const X_OPEN: Step = { target: 'x', patch: { open: true } };
const X_CLOSE: Step = { target: 'x', patch: { open: false } };
const Y_OPEN: Step = { target: 'y', patch: { open: true } };
const Y_CLOSE: Step = { target: 'y', patch: { open: false } };
const Y_MOUNT: Step = { target: 'y', patch: { mounted: true } };
const Y_UNMOUNT: Step = { target: 'y', patch: { mounted: false } };
const X_MOUNT: Step = { target: 'x', patch: { mounted: true } };
const X_UNMOUNT: Step = { target: 'x', patch: { mounted: false } };

const Y_STARTS_UNMOUNTED = { y: { mounted: false } };

const SCENARIOS: Scenario[] = [
  { name: 'S1 X を開く → X を閉じる', initial: {}, steps: [X_OPEN, X_CLOSE] },
  {
    name: 'S2 X を開く → 閉じた Y を mount',
    initial: Y_STARTS_UNMOUNTED,
    steps: [X_OPEN, Y_MOUNT],
  },
  {
    name: 'S3 X を開く → 閉じた Y を mount → Y を unmount',
    initial: Y_STARTS_UNMOUNTED,
    steps: [X_OPEN, Y_MOUNT, Y_UNMOUNT],
  },
  { name: 'S4 X を開く → Y を開く → Y を閉じる', initial: {}, steps: [X_OPEN, Y_OPEN, Y_CLOSE] },
  { name: 'S5 X を開く → Y を開く → X を閉じる', initial: {}, steps: [X_OPEN, Y_OPEN, X_CLOSE] },
  {
    name: 'S6 X を開く → Y を開く → X を閉じる → Y を閉じる',
    initial: {},
    steps: [X_OPEN, Y_OPEN, X_CLOSE, Y_CLOSE],
  },
  {
    name: 'S7 X を開く → Y を開く → Y を開いたまま unmount',
    initial: {},
    steps: [X_OPEN, Y_OPEN, Y_UNMOUNT],
  },
  {
    name: 'S8 閉じた X を mount → unmount（一度も開かない）',
    initial: { x: { mounted: false } },
    steps: [X_MOUNT, X_UNMOUNT],
  },
];

const PAIRS: Array<[OwnerKind, OwnerKind]> = [
  ['Modal', 'Modal'],
  ['Modal', 'FullScreenModal'],
  ['FullScreenModal', 'Modal'],
  ['FullScreenModal', 'FullScreenModal'],
];

/** 初めの body の値。'' は「inline の宣言が無い」、'scroll' は戻す先が見える値。 */
const INITIAL_VALUES = ['', 'scroll'] as const;

const noop = () => {};

function OwnerView({ slot, name }: { slot: Slot; name: string }) {
  const content = (
    <button type="button" data-testid={`content-${name}`}>
      {name}
    </button>
  );
  return slot.kind === 'Modal' ? (
    <Modal isOpen={slot.open} onClose={noop} title={name}>
      {content}
    </Modal>
  ) : (
    <FullScreenModal isOpen={slot.open} onClose={noop} title={name}>
      {content}
    </FullScreenModal>
  );
}

function Scene({ x, y }: { x: Slot; y: Slot }) {
  return (
    <>
      {x.mounted && <OwnerView slot={x} name="X" />}
      {y.mounted && <OwnerView slot={y} name="Y" />}
    </>
  );
}

/** 開いている持ち主の数 — 期待値はこの数だけから決める（実装を呼ばない）。 */
function openOwners(x: Slot, y: Slot): number {
  return [x, y].filter((slot) => slot.mounted && slot.open).length;
}

const rows = PAIRS.flatMap(([xKind, yKind]) =>
  SCENARIOS.flatMap((scenario) =>
    INITIAL_VALUES.map((initialValue) => ({
      label: `${scenario.name} / X=${xKind}・Y=${yKind} / 初めの値 ${JSON.stringify(initialValue)}`,
      scenario,
      xKind,
      yKind,
      initialValue,
    }))
  )
);

/** `it.each` は名前を切るので、行そのものを名前として渡す（重複も許さない）。 */
const tableRows: Array<readonly [string, (typeof rows)[number]]> = rows.map(
  (row) => [row.label, row] as const
);

describe('body のスクロールのロックは開いている持ち主の数で決まる (Issue #4424)', () => {
  afterEach(() => {
    cleanup();
    // 数えを残したまま次の試験へ行かない（body を書き戻す前に見る）。
    expect(getBodyScrollLockOwnersForTest()).toBe(0);
    document.body.style.overflow = '';
  });

  it('表の行の名前はすべて一意（切り詰めて同じ名前にならない）', () => {
    expect(new Set(rows.map((row) => row.label)).size).toBe(rows.length);
    expect(rows.length).toBeGreaterThan(0);
  });

  it.each(tableRows)('%s', (_label, row) => {
    const { scenario, xKind, yKind, initialValue } = row;
    document.body.style.overflow = initialValue;

    let x: Slot = { kind: xKind, open: false, mounted: true, ...scenario.initial.x };
    let y: Slot = { kind: yKind, open: false, mounted: true, ...scenario.initial.y };

    const view = render(<Scene x={x} y={y} />);

    // 誰も開いていないうちは body に触らない（閉じたまま mount しても同じ）。
    expect(document.body.style.overflow).toBe(initialValue);

    for (const step of scenario.steps) {
      x = step.target === 'x' ? { ...x, ...step.patch } : x;
      y = step.target === 'y' ? { ...y, ...step.patch } : y;
      view.rerender(<Scene x={x} y={y} />);

      const owners = openOwners(x, y);
      expect(document.body.style.overflow).toBe(owners > 0 ? 'hidden' : initialValue);
    }

    view.unmount();

    // 最後の持ち主が去ったら、最初のロックの前の値に戻る。
    expect(document.body.style.overflow).toBe(initialValue);
  });
});

// ---------------------------------------------------------------------------
// S9: 同じ持ち主の開閉を 3 回 (b)
// ---------------------------------------------------------------------------

const ROUND_INITIAL_VALUES = ['scroll', 'auto', ''] as const;

describe('同じ持ち主の開閉を繰り返しても、毎回その回の初めの値に戻る (Issue #4424)', () => {
  afterEach(() => {
    cleanup();
    expect(getBodyScrollLockOwnersForTest()).toBe(0);
    document.body.style.overflow = '';
  });

  function Owner({ kind, open }: { kind: OwnerKind; open: boolean }) {
    const content = <p>content</p>;
    return kind === 'Modal' ? (
      <Modal isOpen={open} onClose={noop} title="Reopen">
        {content}
      </Modal>
    ) : (
      <FullScreenModal isOpen={open} onClose={noop} title="Reopen">
        {content}
      </FullScreenModal>
    );
  }

  it.each([['Modal'], ['FullScreenModal']] as const)(
    'S9 %s を開く → 閉じる を 3 回（初めの値 scroll → auto → 空）',
    (kind) => {
      const view = render(<Owner kind={kind} open={false} />);

      for (const initialValue of ROUND_INITIAL_VALUES) {
        document.body.style.overflow = initialValue;
        // どの回も「誰も開いていない」状態から始まる。
        expect(document.body.style.overflow).toBe(initialValue);

        view.rerender(<Owner kind={kind} open />);
        expect(document.body.style.overflow).toBe('hidden');

        view.rerender(<Owner kind={kind} open={false} />);
        // 覚えた値が最初のロックの前の値に固定されていたら、ここで前の回の値になる。
        expect(document.body.style.overflow).toBe(initialValue);
      }

      view.unmount();
    }
  );

  it('S9 StrictMode: 開く → 閉じる を 3 回（初めの値 auto → 空 → scroll）', () => {
    const view = render(
      <React.StrictMode>
        <Owner kind="Modal" open={false} />
      </React.StrictMode>
    );

    for (const initialValue of ['auto', '', 'scroll'] as const) {
      document.body.style.overflow = initialValue;

      view.rerender(
        <React.StrictMode>
          <Owner kind="Modal" open />
        </React.StrictMode>
      );
      expect(document.body.style.overflow).toBe('hidden');

      view.rerender(
        <React.StrictMode>
          <Owner kind="Modal" open={false} />
        </React.StrictMode>
      );
      expect(document.body.style.overflow).toBe(initialValue);
    }

    view.unmount();
  });
});

// ---------------------------------------------------------------------------
// 3 つ重ね (c)
// ---------------------------------------------------------------------------

describe('3 つ重ねても、最後の 1 つが去るまでロックは残る (Issue #4424)', () => {
  afterEach(() => {
    cleanup();
    expect(getBodyScrollLockOwnersForTest()).toBe(0);
    document.body.style.overflow = '';
  });

  it('Modal・FullScreenModal・Modal を開き、上から 1 つずつ閉じる', () => {
    document.body.style.overflow = 'scroll';

    function Stack({ opened }: { opened: number }) {
      return (
        <>
          <Modal isOpen={opened >= 1} onClose={noop} title="First">
            <p>first</p>
          </Modal>
          <FullScreenModal isOpen={opened >= 2} onClose={noop} title="Second">
            <p>second</p>
          </FullScreenModal>
          <Modal isOpen={opened >= 3} onClose={noop} title="Third">
            <p>third</p>
          </Modal>
        </>
      );
    }

    const view = render(<Stack opened={0} />);
    expect(document.body.style.overflow).toBe('scroll');

    view.rerender(<Stack opened={3} />);
    expect(document.body.style.overflow).toBe('hidden');

    view.rerender(<Stack opened={2} />);
    expect(document.body.style.overflow).toBe('hidden');

    view.rerender(<Stack opened={1} />);
    expect(document.body.style.overflow).toBe('hidden');

    view.rerender(<Stack opened={0} />);
    expect(document.body.style.overflow).toBe('scroll');

    view.unmount();
  });
});

// ---------------------------------------------------------------------------
// StrictMode (d)
// ---------------------------------------------------------------------------

describe('StrictMode の下でも数えは 1 つ分 (Issue #4424)', () => {
  afterEach(() => {
    cleanup();
    expect(getBodyScrollLockOwnersForTest()).toBe(0);
    document.body.style.overflow = '';
  });

  it('effect が 2 回走っても、1 回の unmount で初めの値に戻る', () => {
    document.body.style.overflow = 'scroll';

    const view = render(
      <React.StrictMode>
        <Modal isOpen onClose={noop} title="Strict">
          <p>content</p>
        </Modal>
      </React.StrictMode>
    );

    expect(document.body.style.overflow).toBe('hidden');
    expect(getBodyScrollLockOwnersForTest()).toBe(1);

    view.unmount();

    // 数えを 2 回数えていたら、ここで 'hidden' のまま残る。
    expect(document.body.style.overflow).toBe('scroll');
  });

  it('閉じた Modal を StrictMode で mount しても body に触らない', () => {
    document.body.style.overflow = 'scroll';

    render(
      <React.StrictMode>
        <Modal isOpen={false} onClose={noop} title="Strict closed">
          <p>content</p>
        </Modal>
      </React.StrictMode>
    );

    expect(document.body.style.overflow).toBe('scroll');
    expect(getBodyScrollLockOwnersForTest()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// disableClose (g)
// ---------------------------------------------------------------------------

describe('disableClose の Modal も持ち主として数える (Issue #4424)', () => {
  afterEach(() => {
    cleanup();
    expect(getBodyScrollLockOwnersForTest()).toBe(0);
    document.body.style.overflow = '';
  });

  it('開いている間は hidden、閉じたら初めの値に戻る', () => {
    document.body.style.overflow = 'auto';

    function LocklessModal({ open }: { open: boolean }) {
      return (
        <Modal isOpen={open} onClose={noop} title="No close" disableClose>
          <p>content</p>
        </Modal>
      );
    }

    const view = render(<LocklessModal open={false} />);
    expect(document.body.style.overflow).toBe('auto');

    view.rerender(<LocklessModal open />);
    expect(document.body.style.overflow).toBe('hidden');

    view.rerender(<LocklessModal open={false} />);
    expect(document.body.style.overflow).toBe('auto');

    view.unmount();
  });
});

// ---------------------------------------------------------------------------
// 静的ガード (e)
// ---------------------------------------------------------------------------

const SRC = path.join(process.cwd(), 'src');
const HOOK_FILE = path.join(SRC, 'hooks', 'useBodyScrollLock.ts');
const MODAL_FILE = path.join(SRC, 'components', 'ui', 'Modal.tsx');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

/** コメントを落とす（文字列は残す。代入はコードとして書かれる）。 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

/**
 * body の `overflow`（とその軸）を書く形。
 *
 * 範囲の外（文字列の照合では拾えないので、ここでは見ない）:
 * - 別名 `const s = document.body.style; s.overflow = …`
 * - 分割代入 `const { overflow } = document.body.style; …`
 */
const OVERFLOW_WRITES = [
  // body.style.overflow = / overflowX = / overflowY = / ||= / &&= / ??=
  /\b(?:body|document\.body|document\.documentElement)\s*\.\s*style\s*\.\s*overflow(?:X|Y)?\s*(?:=(?!=)|\|\|=|&&=|\?\?=)/,
  // body.style['overflow'] = / style["overflowY"] ||= など
  /\.\s*style\s*\[\s*['"`]overflow(?:X|Y)?['"`]\s*\]\s*(?:=(?!=)|\|\|=|&&=|\?\?=)/,
  /\.\s*setProperty\s*\(\s*['"`]overflow(?:X|Y)?['"`]/,
  /\.\s*removeProperty\s*\(\s*['"`]overflow(?:X|Y)?['"`]/,
  // style.cssText = '…'
  /\.\s*cssText\s*(?:=(?!=)|\|\|=|&&=|\?\?=)/,
  // Object.assign(document.body.style, { overflow: … })
  /Object\s*\.\s*assign\s*\(\s*(?:document\s*\.\s*)?body\s*\.\s*style\b/,
];

/** `source` で body の overflow を書いている行（1 始まり）。 */
function overflowWrites(source: string): number[] {
  const code = stripComments(source);
  return code
    .split('\n')
    .flatMap((line, index) =>
      OVERFLOW_WRITES.some((pattern) => pattern.test(line)) ? [index + 1] : []
    );
}

/**
 * The test-only reader the hook exports. 製品のコードから呼んではいけないので、
 * フックのファイル以外にこの名前が出てきたら赤にする（下の 2 行）。
 */
const TEST_ONLY_READER = 'getBodyScrollLockOwnersForTest';

/** `source` で `name`（識別子として）が出てくる行（1 始まり）。 */
function nameUses(source: string, name: string): number[] {
  const code = stripComments(source);
  return code
    .split('\n')
    .flatMap((line, index) => (new RegExp(`\\b${name}\\b`).test(line) ? [index + 1] : []));
}

describe('body の overflow を書く所はフックの中だけ (Issue #4424)', () => {
  it('(陰性対照) 代入の各形を見つけ、読むだけとコメントは見つけない', () => {
    // 見つける形
    expect(overflowWrites("document.body.style.overflow = 'hidden';")).toEqual([1]);
    expect(overflowWrites("document.body.style.overflowX = 'hidden';")).toEqual([1]);
    expect(overflowWrites("document.body.style.overflowY ??= 'hidden';")).toEqual([1]);
    expect(overflowWrites("document.body.style.overflow ||= 'hidden';")).toEqual([1]);
    expect(overflowWrites("document.body.style.overflow &&= 'hidden';")).toEqual([1]);
    expect(overflowWrites("document.body.style['overflow'] = 'hidden';")).toEqual([1]);
    expect(overflowWrites('document.body.style["overflowY"] = "hidden";')).toEqual([1]);
    expect(overflowWrites("document.body.style.setProperty('overflow', 'hidden');")).toEqual([1]);
    expect(overflowWrites("document.body.style.removeProperty('overflow');")).toEqual([1]);
    expect(overflowWrites("document.body.style.cssText = 'overflow: hidden';")).toEqual([1]);
    expect(
      overflowWrites('Object.assign(document.body.style, { overflow: "hidden" });')
    ).toEqual([1]);

    // 見つけない形（読むだけ・比較・コメント）
    expect(overflowWrites('document.body.style.overflow')).toEqual([]);
    expect(overflowWrites('const saved = document.body.style.overflow;')).toEqual([]);
    expect(overflowWrites("if (document.body.style.overflow === 'hidden') {}")).toEqual([]);
    expect(overflowWrites("if (document.body.style.overflow !== 'hidden') {}")).toEqual([]);
    expect(overflowWrites('const { overflowX } = style;')).toEqual([]);
    expect(overflowWrites("if (getComputedStyle(el).overflowX !== 'visible') continue;")).toEqual([]);
    expect(overflowWrites("// document.body.style.overflow = 'hidden';")).toEqual([]);
    expect(overflowWrites("/* document.body.style.overflow = 'hidden'; */")).toEqual([]);
  });

  it('src の下（フック自身を除く）に body の overflow を書く所が無い', () => {
    const files = sourceFiles(SRC);

    // 走査が空でないこと（パスや読み取りが壊れたら「違反 0」で緑になる）。
    expect(files).toContain(MODAL_FILE);
    expect(files).toContain(HOOK_FILE);

    const offenders = files
      .filter((file) => file !== HOOK_FILE)
      .flatMap((file) =>
        overflowWrites(readFileSync(file, 'utf8')).map(
          (line) => `${path.relative(process.cwd(), file)}:${line}`
        )
      );

    expect(offenders).toEqual([]);
  });

  it('FileViewer は統一の画面のとき、フックに isUnifiedEditable && isOpen を渡す', () => {
    const source = stripComments(
      readFileSync(path.join(SRC, 'components', 'worktree', 'FileViewer.tsx'), 'utf8')
    );

    expect(source).toMatch(
      /useBodyScrollLock\s*\(\s*isUnifiedEditable\s*&&\s*isOpen\s*\)/
    );
  });

  it('試験用の読みの口はフックの外から呼ばれない', () => {
    // (陰性対照) 名前の出現は見つけ、部分一致とコメントは見つけない。
    expect(nameUses(`const n = ${TEST_ONLY_READER}();`, TEST_ONLY_READER)).toEqual([1]);
    expect(
      nameUses(`import { ${TEST_ONLY_READER} } from '@/hooks/useBodyScrollLock';`, TEST_ONLY_READER)
    ).toEqual([1]);
    expect(nameUses(`// ${TEST_ONLY_READER}()`, TEST_ONLY_READER)).toEqual([]);
    expect(nameUses(`${TEST_ONLY_READER}Alias()`, TEST_ONLY_READER)).toEqual([]);

    const hookSource = readFileSync(HOOK_FILE, 'utf8');
    // 口はフックに在る（読み取りが壊れたら「出現 0」で緑になる）。
    expect(nameUses(hookSource, TEST_ONLY_READER).length).toBeGreaterThan(0);

    const offenders = sourceFiles(SRC)
      .filter((file) => file !== HOOK_FILE)
      .flatMap((file) =>
        nameUses(readFileSync(file, 'utf8'), TEST_ONLY_READER).map(
          (line) => `${path.relative(process.cwd(), file)}:${line}`
        )
      );

    expect(offenders).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// FileViewer の統合画面 (f) — 振る舞いとして 1 つの持ち主になる
// ---------------------------------------------------------------------------

describe('FileViewer の統合画面も 1 つの持ち主として数える (Issue #4424)', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    expect(getBodyScrollLockOwnersForTest()).toBe(0);
    document.body.style.overflow = '';
  });

  function stubMarkdownFile(): void {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        path: 'docs/readme.md',
        content: '# Heading\n\nBody.\n',
        extension: 'md',
        worktreePath: '/wt',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
  }

  it('Modal を先に閉じても、統合画面が開いている間は hidden のまま', async () => {
    stubMarkdownFile();
    document.body.style.overflow = 'scroll';

    function Host({ modalOpen, fileOpen }: { modalOpen: boolean; fileOpen: boolean }) {
      return (
        <>
          <Modal isOpen={modalOpen} onClose={noop} title="Outer">
            <p>outer</p>
          </Modal>
          <FileViewer
            isOpen={fileOpen}
            onClose={noop}
            worktreeId="wt"
            filePath="docs/readme.md"
          />
        </>
      );
    }

    // Modal を開く → 統合画面を開く → Modal を閉じる（ここで hidden）→ 統合画面を閉じる。
    const view = render(<Host modalOpen fileOpen={false} />);
    expect(document.body.style.overflow).toBe('hidden');

    view.rerender(<Host modalOpen fileOpen />);
    await screen.findByTestId('markdown-file-screen');

    view.rerender(<Host modalOpen={false} fileOpen />);
    // 統合画面がロックを取っていなければ、Modal の closed で 'scroll' に戻る。
    expect(document.body.style.overflow).toBe('hidden');

    view.rerender(<Host modalOpen={false} fileOpen={false} />);
    await waitFor(() => expect(screen.queryByTestId('markdown-file-screen')).toBeNull());
    expect(document.body.style.overflow).toBe('scroll');

    view.unmount();
  });
});
