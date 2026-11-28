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
 * (b) StrictMode。effect が 2 回走っても数えは 1 つ分で、unmount で初めの値に
 *     戻る（数えを 2 回数えると、1 回の unmount では 0 に戻らない）。
 *
 * (c) 静的ガード。`src/` の下（フック自身を除く）に body の `overflow` を書く
 *     所が無い。陰性対照（代入を含む文字列は違反として見つける）を先に確かめる。
 *
 * (d) `FileViewer` は統一の画面のとき `isUnifiedEditable && isOpen` でフックを
 *     呼ぶ（統一の画面は Modal に代わる自前の全画面面なので、ロックも自前で
 *     取る）。
 *
 * ## フックのモジュールを import しない理由
 *
 * 直す前の製品には `src/hooks/useBodyScrollLock.ts` が無い。import すると
 * vite が transform の時点でファイルごと落とし、「どの行が赤か」が見えなく
 * なる（この試験の赤は行の単位で読む）。だから挙動は製品の部品（Modal /
 * FullScreenModal）越しにだけ見て、数えは製品の振る舞いとして見る。
 *
 * ## 直す前の赤
 *
 * 表の全行（4 組 × 8 列 × 2 初期値 = 64）、StrictMode の 2 行、静的ガードの
 * 2 行（src の走査・FileViewer の読み）、FileViewer の統合画面の 1 行で、
 * 計 69。旧実装は閉じる時に「初めの値」ではなく文字列 `'unset'` を書くので、
 * 初期値 `''` の行も `'scroll'` の行も同じように外れる。陰性対照（静的ガード
 * が代入を見つけること）だけが直す前から緑で、これは道具の効き目を見る行。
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

describe('body のスクロールのロックは開いている持ち主の数で決まる (Issue #4424)', () => {
  afterEach(() => {
    cleanup();
    document.body.style.overflow = '';
  });

  it.each(rows)('$label', ({ scenario, xKind, yKind, initialValue }) => {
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
// StrictMode (b)
// ---------------------------------------------------------------------------

describe('StrictMode の下でも数えは 1 つ分 (Issue #4424)', () => {
  afterEach(() => {
    cleanup();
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
  });
});

// ---------------------------------------------------------------------------
// 静的ガード (c)
// ---------------------------------------------------------------------------

const SRC = path.join(process.cwd(), 'src');
const HOOK_FILE = path.join(SRC, 'hooks', 'useBodyScrollLock.ts');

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

const OVERFLOW_WRITES = [
  /\b(?:body|document\.body|document\.documentElement)\s*\.\s*style\s*\.\s*overflow\s*=(?!=)/,
  /\.\s*setProperty\s*\(\s*['"`]overflow['"`]/,
  /\.\s*removeProperty\s*\(\s*['"`]overflow['"`]/,
];

/** `source` で body の overflow を書いている行（1 始まり）。 */
export function overflowWrites(source: string): number[] {
  const code = stripComments(source);
  return code
    .split('\n')
    .flatMap((line, index) =>
      OVERFLOW_WRITES.some((pattern) => pattern.test(line)) ? [index + 1] : []
    );
}

describe('body の overflow を書く所はフックの中だけ (Issue #4424)', () => {
  it('(陰性対照) 代入・setProperty・removeProperty を見つけ、読むだけとコメントは見つけない', () => {
    expect(overflowWrites("document.body.style.overflow = 'hidden';")).toEqual([1]);
    expect(overflowWrites("document.body.style.setProperty('overflow', 'hidden');")).toEqual([1]);
    expect(overflowWrites("document.body.style.removeProperty('overflow');")).toEqual([1]);
    expect(overflowWrites('document.body.style.overflow')).toEqual([]);
    expect(overflowWrites('const saved = document.body.style.overflow;')).toEqual([]);
    expect(overflowWrites("// document.body.style.overflow = 'hidden';")).toEqual([]);
    expect(overflowWrites("/* document.body.style.overflow = 'hidden'; */")).toEqual([]);
    expect(overflowWrites("if (document.body.style.overflow === 'hidden') {}")).toEqual([]);
  });

  it('src の下（フック自身を除く）に body の overflow を書く所が無い', () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => file !== HOOK_FILE)
      .flatMap((file) =>
        overflowWrites(readFileSync(file, 'utf8')).map(
          (line) => `${path.relative(process.cwd(), file)}:${line}`
        )
      );

    expect(offenders).toEqual([]);
  });

  it('FileViewer は統一の画面のとき、フックに isUnifiedEditable && isOpen を渡す', () => {
    const source = readFileSync(
      path.join(SRC, 'components', 'worktree', 'FileViewer.tsx'),
      'utf8'
    );

    expect(source).toContain('useBodyScrollLock(isUnifiedEditable && isOpen)');
  });
});

// ---------------------------------------------------------------------------
// FileViewer の統合画面 (d) — 既存の全画面面が Modal のロックを引き取る形
// ---------------------------------------------------------------------------

describe('FileViewer の統合画面も 1 つの持ち主として数える (Issue #4424)', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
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

  it('Modal を開いたまま統合画面を開いて閉じても、Modal のロックは残る', async () => {
    stubMarkdownFile();
    document.body.style.overflow = 'scroll';

    function Host({ fileOpen }: { fileOpen: boolean }) {
      return (
        <>
          <Modal isOpen onClose={noop} title="Outer">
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

    const view = render(<Host fileOpen={false} />);
    expect(document.body.style.overflow).toBe('hidden');

    view.rerender(<Host fileOpen />);
    await screen.findByTestId('markdown-file-screen');
    expect(document.body.style.overflow).toBe('hidden');

    view.rerender(<Host fileOpen={false} />);
    await waitFor(() => expect(screen.queryByTestId('markdown-file-screen')).toBeNull());

    // Modal は開いたままなので、閉じたのは統合画面の 1 つ分だけ。
    expect(document.body.style.overflow).toBe('hidden');

    cleanup();
    expect(document.body.style.overflow).toBe('scroll');
  });
});
