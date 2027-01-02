[English](../en/features/sidebar-status-indicator.md)

# サイドバー ステータスインジケーター

> Issue #31「サイドバーのUX改善」で実装されたリアルタイムステータス検出機能

## 概要

サイドバーの各ブランチにリアルタイムでClaude CLIのステータスを表示する機能です。
ターミナル出力を直接解析し、Claudeの状態（入力待ち・処理中・回答待ち）を正確に検出します。

## ステータス一覧

**サイドバー / Home / Sessions** の表示は共通プリミティブ `StatusDot`
（`src/components/ui/StatusDot.tsx`, Issue #1051）が担う。
`running` / `generating` は発光ドット + ゆっくりしたパルス（+ モーション凍結時も残る
リングで `ready` と区別）、`waiting` は **amber の強いアテンションパルス + amber リング**
（Issue #1787）、その他は静的ドット。

> **Issue #1787 で解消した逆転**: 以前の `waiting` は opacity 1→0.45 だけの弱い点滅
> （`animate-status-blink`）で、放置してよい `running` の発光より目立たなかった。
> 「要対応」が最も目立つよう `animate-status-attention`（1.4s・box-shadow 12px/4px）へ
> 置き換え、`animate-status-blink` は他に利用箇所が無かったため削除した。

下表は **StatusDot（サイドバー / Home / Sessions）** の表示を示す。

| ステータス | 表示 | 色 | 説明 |
|-----------|------|-----|------|
| `idle` | ● | グレー | セッション未起動 |
| `ready` | ● | 緑 | 入力プロンプト表示中（新しいメッセージ入力可能） |
| `running` | ● 発光・パルス（リング） | 緑グロー | Claude処理中（思考インジケータ表示中） |
| `waiting`（`waitingKind='prompt'` / 不明） | ● 強アテンションパルス（`ring-4`） | amber グロー | アプリから答えられる入力待ち（yes/no・番号選択など） |
| `waiting`（`waitingKind='menu'` / `'unclassified'`） | ● パルス（`ring-2`） | amber グロー | 端末操作が必要な待ち（選択リスト・pager など） |
| `generating` | ● 発光・パルス（リング） | 緑グロー | レスポンス生成中 |

### `waitingKind` による強弱（Issue #1786 / #1787）

`waitingKind`（`'prompt'｜'menu'｜'unclassified'｜null`）は #1786 が
`sessionStatusByCli` / `sessionStatusByInstance` に載せる。UI 側は
`deriveWorktreeWaitingDetail()`（`src/types/sidebar.ts`）で worktree 単位に畳み
（`prompt > menu > unclassified` の優先度・`awaitingInstruction` は OR）、
`StatusDot` の `waitingKind` prop に渡す。

- **`prompt`**: 今すぐアプリから答えられる → 最強調（`animate-status-attention` + `ring-4`）
- **`menu` / `unclassified`**: 端末を触る必要がある → 中強調（`animate-status-glow` + `ring-2`）
- **フィールド欠落 / null**（#1786 以前のサーバ応答）: **一律で最強調にフォールバック**する。
  「人間が要る」状態の安全側は過剰強調であって過小強調ではない

> **モーション**: パルスは CSS の infinite アニメーション（`animate-status-glow` /
> `animate-status-attention`, `globals.css` の `@theme`）で実装し、ポーリング再描画でリセットされない。
> OS の「視差効果を減らす」設定時は `globals.css`（Issue #1050）が全アニメを無効化し、
> 静的ドットへフォールバックする。このとき `running` は緑リング、**`waiting` は amber リング**
> （Issue #1787。以前は無地 amber に退化していた）で `ready` と識別できる。

### 入力待ちの優先ソートと次アクション（Issue #1787）

- **二段ソート**: `sortBranches()`（`src/lib/sidebar-utils.ts`）が `waiting` のブランチを
  先頭グループへ固定し、グループ内は選択中のソート順（既定 `updatedAt`）を維持する。
  判定は集約ステータス（`isWaitingBranch()` → `aggregateCliStatus`）なので、alias インスタンス
  だけが待っているブランチも浮上する。**「ステータス」ソート選択時は前段を掛けない**
  （`STATUS_PRIORITY` が既に `waiting` を先頭に置いており、降順＝「idle を先に」が
  表現できなくなるため）。グループ表示ではリポジトリ単位のグルーピングを保ったまま
  各グループ内で適用する
- **セッション表示（Issue #2656）**: エージェント（インスタンス）1 つを 1 行で並べる表示。
  行は `buildSessionRows()` がブランチの `cliStatus` から作り、ドットはそのインスタンス自身の
  状態を出す。並びは `sortSessionRows()` が状態（`STATUS_PRIORITY` 昇順＝要対応が先）を常に先にし、
  次に選んだ並び順を使う。エージェントごとの最終活動時刻は無いので「更新日時」はブランチの
  `updatedAt`。並び順が「ステータス」のときだけ、状態の段が向き（要対応が先／後）に従う
- **次アクション**: `getNextAction()`（`src/lib/session/next-action-helper.ts`）は
  辞書キー（`nextAction.*`）を返す。サイドバーの行は 1 行なので、次アクションは**選択中の行**に
  2 行目として出し、選択していない行ではツールチップにのみ出す。hover できない端末
  （`hover: none`。ツールチップが開かない）に限り、`waiting` と `awaitingInstruction` の
  2 状態だけは選択の有無によらず行に出す（`branchNextActionClass()`）
- **`awaitingInstruction`**: タスク完了・次の指示待ちは amber ではなく緑で出す。サイドバー行では
  行の右の**緑のチェック印**（文言 `awaitingInstruction.badge` はスクリーンリーダーと title）、
  PC の worktree 詳細ヘッダーでは現在のセッションの札の右に**緑のバッジ**。
  「待たせている」と「待っている」を色で取り違えさせない

### 表示の適用範囲（Issue #1078 で統一済み）

Issue #1051 の StatusDot 化は当初 **サイドバー / Home / Sessions のみ**で、worktree詳細と
`MobileHeader` は独自の色設定（青スピナー / `bg-yellow-500`）のまま併存していた。
Issue #1078 で両者とも `<StatusDot>` へ移行し、この不整合は解消済み。

`src/config/status-colors.ts` に残るのは以下の2つ:

| export | 用途 |
|--------|------|
| `SIDEBAR_STATUS_CONFIG` | `ReviewTab` / Sessions のエージェント status dot（色・dot/spinner・`labelKey`） |
| `DESKTOP_STATUS_LABEL_KEYS` | worktree詳細 DesktopHeader の長文ラベル（`worktree.detailStatus.*`）のみ |

- **ラベルは辞書キー**: モジュールスコープでは `t()` を呼べないため、config はキーだけを持ち
  描画側が解決する（Issue #1271 / #1304）。汎用6語は `common.status.*`（Issue #1273）を再利用する。
- **`waiting` の色**: `src/components/Terminal.tsx` の `bg-yellow-500`（接続中ドット）は
  Issue #1787 でトークン `bg-warning` へ統一済み（`MobileTabBar.tsx` も解消済み）。
  同ファイルに残る `bg-amber-500` / `bg-green-500` / `bg-red-500`（disabled / connected /
  disconnected の接続ステータス）は**ターミナル面の常時ダーク島**として現状維持で、
  Token discipline ガード（`scripts/check-token-discipline.mjs`。CI と verify ゲートの双方が呼ぶ）も
  `*Terminal*` を除外している。

## ブランチ左の集約ステータスアイコン（Issue #867）

サイドバーの各ブランチ左には、選択中エージェントごとのステータスを**1つのアイコンに集約**して表示します（以前は最大5個のドットを並べて描画していました）。

### 集約ロジック

`aggregateCliStatus(cliStatus)`（`src/types/sidebar.ts`）が、各エージェントのステータスから最も重要な1つを選びます。優先度は以下の通りです（ソート用の `STATUS_PRIORITY` とは別物）。

```
waiting > running / generating > ready > idle
```

- いずれかのエージェントが `waiting` なら `waiting`（amber ドット・アテンションパルス）。
- `waiting` がなく `running` または `generating` があれば発光ドット（`running` を優先）。
- 上記がなく `ready` があれば `ready`（緑ドット）。
- それ以外は `idle`（グレードット）。

### エージェント別内訳の表示

集約後も各エージェントのステータスは失われません。アイコンの `title` / `aria-label` に
`formatCliStatusBreakdown(cliStatus)` が生成する内訳（例: `Claude: running, Codex: idle`）を設定し、
ホバー／フォーカスで確認できます。

> ソート（`STATUS_PRIORITY`、`waiting` 優先）はブランチ単位の `status` を基準としており、
> この集約アイコンの導入によって既存のソート挙動は変わりません。
> **Issue #1787 の二段ソート**（`waiting` 先頭固定）だけは集約ステータスを見るので、
> alias インスタンスだけが待っているブランチもドットと同じ基準で浮上します。

## tmux が答えない間の表示（Issue #5027）

tmux が時間内に答えない間は、**最後に確かめた状態を最長 60 秒**表示し続けます。
そのときは「10:21:33 に確認」のように、確かめた時刻が付きます（見ている端末の時刻・24 時間表記）。
時刻が出る所で、時刻が付いていなければ、いま読めた状態か、tmux が答えず、出せる「確かめた状態」も無い時の表示です
（60 秒を過ぎた時や、サーバーの起動の直後など）。

- **時刻が出る所**: サイドバーのブランチの行・セッションの行、PC の worktree 詳細のヘッダー、
  スマホの worktree 詳細のヘッダー、Sessions の一覧とタイル、Review の一覧、コマンドパレットの行、
  リポジトリのタブの「…」の一覧。
- **説明や読み上げだけに付く所**: PC の分割の枠は、幅に依らず、エージェント名の説明（ツールチップ）だけに出ます。
  スマホのエージェントのタブは、読み上げの字だけに付きます。リポジトリのタブと、PC のヘッダーの左端の大きい点は、
  説明と読み上げに付きます。
- **ブランチの行**は、動いているエージェントの中で一番古い時刻を出します。エージェントごとの時刻は、点の説明に出ます。
  コマンドパレットの行・リポジトリのタブ・Sessions の「+N」も、一番古い時刻です。
- 点の説明には「tmux が答えないため、最後に確かめた状態です」も付きます。
- 狭い所では、時刻を途中で切らず、短くするか、描きません。
  - サイドバーのブランチの行とセッションの行: 「10:21:33」だけになります。
  - PC のヘッダー（860px 未満。表示サイズが「大」なら約 968px 未満）: 現在のセッションの札には出ず、札の説明と
    セッションの一覧に出ます。
  - スマホなどの狭いタイル: 点の説明だけに出ます。

**時刻が消える時**:

- tmux が答えた時。新しい状態に替わります。
- 最後の確認から 60 秒を過ぎた時。「動いていない」に戻るのは、セッションの一覧を tmux に聞けない時だけです。
  一覧は聞けて、エージェントが動いているかを聞けない時は、時刻の無い「不明」になります。画面だけが読めない時は、
  時刻の無い「実行中」か「不明」になります。
- セッションを止めた・作り直した・名前を替えた時、エージェントを起動し直した時や、tmux が「そのセッションは無い」と答えた時。古い状態は出しません。

**残っている限界**:

- 一覧と開いた端末が食い違って見える事が在ります。開いた端末は、tmux が答えない間、最後に読めた画面のままです。
  60 秒を過ぎて一覧が「動いていない」に戻っても、端末の画面は消えません。開いた端末には、いまの画面ではない事と、
  その端末の画面を最後に読めた時刻（ブラウザの時計）が 1 行で出ます（例: `10:21:33 に確認 · …`）。
  その端末を開いてから一度も読めていない時は、時刻は出ず、まだ読めていない事だけが出ます。この行は、次に読めた時に消えます。
  この行が出るまで 10 秒ほど掛かる事が在り、その間は印の無い前の画面が見えます。Sessions の画面のタイルには出ません。
  スマホで質問のシートが開いている間は、質問のシートの中にも同じ行が出ます。時刻には日付が在りません。
- CommandMate の外で止めた、または自分で終わったセッションの点は、tmux が答えない間、最後の確認から 60 秒まで残ります。
  画面の更新の間隔を足すと、見た目では最長で約 85 秒です。
- 表示しているのは最後に確かめた時の状態です。その間に質問に答えても、tmux が答えるまで「待ち」のままです。
- 新しい待ちが来ても、tmux が答えるまで出ない事が在ります。
- サーバーの起動の直後は、確かめた状態がまだ無いので、60 秒を過ぎた時と同じ表示になります。
- 終わったエージェントが、tmux が答えていても、画面の控えの分だけ「動作中」に残る事が在ります。5 秒までです。画面の取得が
  遅い時は、その時間（最長 5 秒）が足されます。画面では、これに更新の間隔が足されます。`commandmate wait`・
  `commandmate send`・停止などの判定は、その場で読むので遅れません。
- 時計が大きく戻った時は、実際より新しい時刻が付く事が在ります。
- スマホのヘッダーは、道具ごとの一番古い時刻を出します。同じ道具の別名のエージェントが在ると、タブの読み上げと違う事が
  在ります。
- `commandmate ls`・`commandmate peers` にも、確かめた時刻が出ます（`HELD_SINCE` の列と `held since:`。`--json` では
  `heldSince`）。表の時刻は、コマンドを打った機械の時間帯です。
  「不明」は、どちらの表でも `ready` と出ます。`commandmate ls` は理由の欄に、
  `default (no evidence)` のように、`(no evidence)` の付いた理由が出ます（同じ道具のエージェントが 2 つ以上在ると `-`）。
  `commandmate peers` には理由の欄が在りません。
- Sessions の一覧の「+N」には、畳まれた中の一番古い時刻だけが出ます。
- 待ちの知らせが届いた直後は、次の更新（最長 20 秒）まで、前の時刻が付いたままの事が在ります。
- UTF-8 でない環境で、フォルダの名前に日本語などが在ると、動いているセッションも「動いていない」と出ます。

送信・キーの操作・停止は、この表示では決めません。持ち主を tmux に聞けない間は、時刻が付いていても断ります。

## 検出ロジック

### 思考インジケータの検出

Claudeが処理中の場合、以下のパターンがターミナルに表示されます：

```
✻ Philosophising… (ctrl+c to interrupt · thinking)
· Contemplating… (ctrl+c to interrupt)
✽ Wibbling… (ctrl+c to interrupt · thought for 1s)
```

検出パターン（正規表現）:
```typescript
const CLAUDE_SPINNER_CHARS = [
  '✻', '✽', '⏺', '·', '∴', '✢', '✳', '✶',
  '⦿', '◉', '●', '○', '◌', '◎', '⊙', '⊚',
  '⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏',
];

const CLAUDE_THINKING_PATTERN = new RegExp(
  `[${CLAUDE_SPINNER_CHARS.join('')}]\\s+.+…|to interrupt\\)`,
  'm'
);
```

### 入力プロンプトの検出

Claudeが新しいメッセージを受け付ける状態の場合：

```
❯
```

または、推奨コマンドがプリセットされている場合：

```
❯ /work-plan
```

検出パターン:
```typescript
// Issue #132: 空のプロンプト行と推奨コマンド付きプロンプト行の両方をマッチ
const CLAUDE_PROMPT_PATTERN = /^[>❯](\s*$|\s+\S)/m;
```

このパターンは以下のケースにマッチします：
- 空のプロンプト: `❯ ` または `> `
- 推奨コマンド付きプロンプト: `❯ /work-plan` または `> npm install`

### インタラクティブプロンプトの検出

yes/no確認や選択肢を表示している場合：

```
? Do you want to proceed? (y/N)
? Select an option:
  1. Option A
  2. Option B
```

## 検出優先順位

1. **インタラクティブプロンプト** → `waiting` (黄・弱点滅)
2. **思考インジケータ** → `running` (緑・発光パルス)
3. **入力プロンプトのみ** → `ready` (緑)
4. **それ以外** → `running` (緑・発光パルス) - 処理中と推定

## ポーリング間隔

| 対象 | 間隔 |
|------|------|
| サイドバーステータス更新 | 2秒 |
| Worktree詳細（アクティブ時） | 2秒 |
| Worktree詳細（アイドル時） | 5秒 |

## 実装ファイル

### 設定
- `src/config/status-colors.ts` - ステータス色の一元管理

### 検出ロジック
- `src/lib/cli-patterns.ts` - CLIツール別のパターン定義
- `src/lib/prompt-detector.ts` - プロンプト検出ロジック

### API
- `src/app/api/worktrees/route.ts` - ワークツリー一覧のステータス取得
- `src/app/api/worktrees/[id]/route.ts` - 個別ワークツリーのステータス取得
- `src/app/api/worktrees/[id]/current-output/route.ts` - リアルタイム出力取得

### フロントエンド
- `src/components/ui/StatusDot.tsx` - 共通ステータスドット（発光・パルス・点滅、Issue #1051）
- `src/components/sidebar/BranchStatusIndicator.tsx` - StatusDot を用いたインジケーター
- `src/types/sidebar.ts` - ステータス判定ロジック
- `src/contexts/WorktreeSelectionContext.tsx` - ポーリング管理

## CLIツール別対応

| CLIツール | 思考パターン | プロンプトパターン |
|-----------|-------------|-------------------|
| Claude | `✻ Thinking…` | `❯` |

## 注意事項

- 空行はフィルタリングしてからパターンマッチングを行う
- ターミナルの最後15行（空行除く）を検査対象とする
- ANSIエスケープコードは除去してから検出
