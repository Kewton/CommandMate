[English](./en/architecture.md)

# docs/architecture.md

# CommandMate Architecture

> git worktree ごとに Claude Code / tmux セッションを張り、スマホブラウザからチャット操作できる開発コンパニオンツールのアーキテクチャ設計書。

このドキュメントは **CommandMate** の技術アーキテクチャを定義します。

- どのようなプロセス／コンポーネントで構成されるか
- どのように Claude CLI / tmux / Web UI が連携するか
- どのレイヤにどの責務を持たせるか

を、実装時の指針としてまとめています。

---

## 0. Scope & Notation

- 対象: `CommandMate` アプリケーション全体
  - Next.js (App Router) ベースの Web UI
  - Node.js API / WebSocket サーバ
  - tmux + Claude CLI セッション管理
  - SQLite / ローカル FS での永続化
- 対象外:
  - Claude 側のモデル挙動
  - 他ツール（mySwiftAgent / myAgentDesk など）との具体的な統合実装

命名・用語:

- **worktree**: git worktree として管理されるブランチディレクトリ
- **worktreeId**: URL セーフな識別子（例: `feature-foo`）
- **tmux session**: `mcbd-{ns}-{cliToolId}-{worktreeId}`（名前空間導入前から動いていたものは `mcbd-{cliToolId}-{worktreeId}`）という名前の tmux セッション（§6.1。`cw_{worktreeId}` は Issue #4 以前の旧名）
- **Stop フック**: Claude CLI の `CLAUDE_HOOKS_STOP` に設定する完了フック

---

## 1. System Goals

### 1.1 ゴール

- git worktree ごとに **独立した CLI エージェントセッション**を管理する
- スマホや PC のブラウザから、**ブランチ別の作業画面**として利用できる
  - 出力面はセッションごとに **ターミナル（tmux の画面そのまま）／チャット（会話の履歴）**を
    切り替えられる（Issue #2193 / #2194、既定値は Issue #2201）。入力面は両モード共通で、
    コンポーザ＋`PromptPanel` が常に出ている
- エージェントの **hooks による構造化イベント**を第一の完了シグナルとし、
  hooks を出さないツール／未設定のセッションでは **tmux ペインのポーリング**で補う
  （`src/lib/polling/`、`src/lib/hooks/sources/`）
- 対話の履歴／詳細ログをローカルに安全に保存する

### 1.2 Non-goals

- マルチユーザー SaaS としての動作（あくまでローカル開発者向け）
- セキュリティ境界を超えたネット越しの公開・マルチテナント運用

### 1.3 実装済み機能

- **CLI ツールのサポート** (Issue #4で実装完了、Issue #368/#379/#545/#988 で拡張)
  - Claude Code, Codex CLI, Gemini CLI, Vibe-Local (Ollama), OpenCode, GitHub Copilot, Antigravity, Command Code の 8 ツール対応（正本は `src/lib/cli-tools/types.ts` の `CLI_TOOL_IDS`）
  - Strategy パターンによる拡張可能な設計
  - worktree毎に2〜4エージェントを選択可能（`selected_agents`カラム）
  - Vibe-LocalはOllamaモデルを指定可能（`vibe_local_model`カラム）

---

## 2. Context & Assumptions

### 2.1 前提環境

- 開発者のローカルマシン上で動作
  - macOS / Linux を想定（tmux / Claude CLI が利用可能）
- Claude CLI がインストール済みであり、
  - `claude` コマンドで起動できる
  - `CLAUDE_HOOKS_STOP` を設定できるバージョンである
- git worktree により、複数のブランチディレクトリが管理されている

### 2.2 実行モード

- **ローカルモード（デフォルト）**
  - `CM_BIND = 127.0.0.1`
  - 接続元は同一マシンのみ
- **LAN アクセスモード（任意）**
  - `CM_BIND = 0.0.0.0`
  - リバースプロキシでの認証を推奨（詳細: `docs/security-guide.md`）
  - 同一ネットワーク上のスマホからアクセス可能

---

## 3. High-level Architecture

### 3.1 コンポーネント図

画面構成の正本は §11（URL設計・画面遷移）。ここでは worktree 詳細画面と
バックエンドの関係だけを示す。

```mermaid
graph TD
    subgraph Browser["スマホ/PCブラウザ"]
        UI_Nav["Home / Sessions / Repositories / Review / More"]
        subgraph UI_WT["Worktree 詳細 /worktrees/:id"]
            UI_Out["出力面（切替: ターミナル / チャット）"]
            UI_In["入力面（コンポーザ + PromptPanel）"]
        end
        UI_WS[WebSocketクライアント]
    end

    subgraph Next["Next.js / Node.js Application"]
        App["Next.js UI (App Router)"]
        API_Send[/"POST /api/worktrees/:id/send"/]
        API_Out[/"GET /api/worktrees/:id/current-output"/]
        API_Answer[/"POST /api/worktrees/:id/prompt-response ・ /respond"/]
        API_WT[/"GET /api/worktrees/ ..."/]
        API_Hook[/"POST /api/hooks/agent-event ・ /claude-done ・ /permission-request"/]
        API_Logs[/"GET /api/worktrees/:id/logs/ ..."/]
        Poll["ポーリング層 (lib/polling)"]
        WS_Server[WebSocket サーバ]
        DB[(SQLite db.sqlite)]
    end

    subgraph TmuxAgents["tmux / CLI エージェント"]
        T[(tmux server)]
        S1["tmux session: mcbd-claude-main"]
        S2["tmux session: mcbd-codex-feature-foo"]
        CL1["CLI エージェントプロセス"]
    end

    subgraph FS["Local Filesystem"]
        Logs[".claude_logs/ (Markdownログ)"]
        Trans["エージェント転写 JSONL<br/>($CODEX_HOME/sessions/.../rollout-*.jsonl<br/>~/.gemini/antigravity-cli/brain/.../transcript_full.jsonl)"]
    end

    UI_Nav --> App
    UI_Out --> App
    UI_In --> App
    UI_WS <---> WS_Server

    App --> API_WT
    App --> API_Send
    App --> API_Out
    App --> API_Answer
    App --> API_Logs

    API_Send --> T
    API_Answer --> T
    API_Out --> T
    API_Send --> Poll
    Poll --> T
    Poll --> DB
    Poll --> WS_Server

    API_WT --> DB
    API_Logs --> Logs
    API_Hook --> DB
    API_Hook --> Logs
    API_Hook --> WS_Server
    Poll --> Trans

    T --> S1
    T --> S2
    S1 --> CL1
    S2 --> CL1

    CL1 -->|"hooks (Stop / UserPromptSubmit ほか)"| API_Hook
```

- **出力面**は split（PC）／タブ（スマホ）ごとに `terminal` / `chat` を切り替えられる
  （Issue #2193）。`chat` は `ChatSurface` → `ChatTranscript` → `ChatMessageBubble`
  （生成中の本文は列末尾の `ChatLiveTurnBubble`、Issue #2233）、`terminal` は
  `TerminalDisplay`。**入力面は両モード共通**で、待機中は同じ `PromptPanel` が
  出る（Issue #2194 が出力面に応答 UI を置いていないのはこのため）
- **「TUI 外ダイアログ・選択リスト・pager はチャット面で操作しない」という Epic #2192 の
  決定 5 は Issue #2254 で撤回された**。チャット面は `resolveBlockedReason` が非 null の
  4 状態（pager / selectionList / unclassified / promptUnreadable）で、live 領域に
  **ペイン末尾を描いた `ChatDialogCard`**（切り出しは `lib/chat/dialog-frame.ts`）と
  状態別の操作（選択リストは `SelectionListKeys`、pager は `NavigationButtons`、ほかは
  `TerminalEscapeHatch` / `PromptAnswerKeys`）を出す。
  切り出しは**空行圧縮 → 末尾 12〜20 行**の順で、逆順にすると codex のように内容がペイン
  上端に来るツールでカードが空になる（`capture-pane` は `TUI_PANE_HEIGHT` = 1000 行を
  そのまま返す。実測は `tests/fixtures/chat-dialog-card-2254/README.md`）。
  `frame` に渡すのは `PaneTerminalState.output` で、`realtimeSnippet`（末尾 100 行）は
  同じ理由で使えない。上端か下端かは alternate screen の有無で決まる: `ALTERNATE_SCREEN_CLI_TOOLS`
  （`src/lib/cli-tools/types.ts`。claude / opencode / copilot / opencode-v2）は画面下端に描き、
  使わない codex / gemini / vibe-local / antigravity / command-code は上から書くので、1000 行を
  埋めていないペインでは内容の下に空行が残る
- **答えが「方向」でなく「文字」の待ちのために `NAVIGATION_KEY_VALUES` へ `1`〜`9` / `y` / `n`
  を追加**（Issue #2254、`ANSWER_KEY_VALUES`）。`/special-keys` は宣言したツールの語彙で
  検証するので（Issue #2046）全ツールが受け付ける。自由文字列は通さず、`/send` の
  `prompt_waiting` ガードも触っていない
- **同じ操作 UI を 2 か所に出さない**。チャット面表示中は PC footer の `showNav` /
  `showEscapeHatch`（`TerminalSplitPaneContent`）と、スマホの docked の選択リストの操作
  （`WorktreeDetailRefactored`）を落としてカード側へ寄せる。後者はタブ外にあるため
  `MobileTerminalTab` が `onSurfaceModeChange` で mount 時にもモードを上へ報告する。
  `PromptPanel` / `MobilePromptSheet` は対象外（答えられる待ちにカードを出さないため）
- **寄せる先と寄せる元は、同じ操作を出す**（Issue #3305）。上の「2 か所に出さない」は、
  2 つの面の操作が同じであることを前提にしている。#2297 が番号キーと Claude `/model` の
  「このセッションのみ（`s`）」「既定に設定（Enter）」をカードにだけ足したため、ターミナル面で
  押せる確定は既定のモデル（`~/.claude/settings.json`）を書き換える Enter だけになっていた。
  いまは選択リストの操作を `SelectionListKeys` 1 つが描き、何を出すかは
  `lib/session/selection-list-ops.ts`（`readSelectionListFrame` でフレームを読み、
  `resolveSelectionListOps` で決める）だけが決める。カード・PC footer・スマホの docked・
  `/sessions` タイルのターミナル面（`SessionTile`、#3336）の 4 か所が同じ部品を、同じフレーム
  （`PaneTerminalState.output` / poll の `fullOutput`）の読み取りで載せる。番号キーの数は、
  末尾 40 行の数と、カードが描く範囲（`extractDialogFrameTail(frame, { selectionList: true })`）
  の数の小さいほう（#3336。番号の無いダイアログの上の番号つき本文を数えない）。**選択リストの操作を足すときは、このモジュールと部品に足す**（面ごとの
  分岐に足さない）。
  面で違う点は 2 つだけ: ターミナル面は「既定に設定」が出る間ラベルの無い Enter を
  出さない／opencode のモデルのキーはカードだけ（Plan review の操作（#3139）は #3999 から両面）。footer はチャット面でも出たままなので、カードが選択リストを開いている間
  （`isChatCardSelectionListOpen`）は PC・スマホとも footer の `OpencodeQuickKeys` を出さない
  （モデルのキーを 2 か所に出さない、#3336）。ターミナル面の footer は変えない
- **スマホの docked はフレームを持たない**（画面の poll はペインの文字列を持たない、#736）。
  しかも docked はターミナル以外のタブ（History / Files / Tools / Info）でも出たままで、そこにはフレームを持つ
  `MobileTerminalTab` が居ない。そこで、タブに関係なく走っている `useWorktreeDetailController` の
  `/current-output` poll が、`isSelectionListActive` を受け取ったのと**同じ応答**のフレーム
  （`fullOutput`。pane hook が `terminal.output` として出すもの）を `readSelectionListFrame` で
  読み、読み取り 4 欄（`SelectionListReading`: 番号キーの数／セッションだけの確定があるか／
  Enter が既定を書くか／Plan review か）だけを `selectionListReading` として持つ。docked は
  それを `SelectionListKeys` の `reading` に渡す（フレームを持つ面は `frame` を渡し、部品が同じ
  関数で読む）。フラグと読み取りが同じ応答から同時に届くので、「フラグは立ったが読み取りは前の
  画面」という描画は無い。読み取りは前と同じなら同じ object のままにする（フレームそのものを
  持つと、ハイライトが動くたびに画面全体を描き直す）。選択リストでない応答のフレームは読まない
  （本文の番号つきの行を番号キーにしないため）
- **「チャット面の本体は `HistoryPane` をそのまま使う」という Epic #2192 の決定 1 は
  Issue #2232 で撤回された**。履歴ブラウザは 1 画面に多くのターンを俯瞰させたい、会話面は
  返信そのものを読ませたい、と必要な情報密度が正反対で 1 実装では両立しないため
  （`ConversationPairCard` の `COLLAPSED_MAX_CHARS = 100` により、本リポジトリの直近 26 件の
  assistant 行のうち 25 件が本文の約 4% しか出ていなかった）。以後チャット面は専用実装で、
  `HistoryPane` / `ConversationPairCard` を経由しない
- **その二重実装の代償として次の規律が課される**: `HistoryPane` / `ConversationPairCard` /
  `lib/history-virtualization` は変更しない（History カラムとスマホの History タブの描画を
  変えないため）。Markdown は History / `/chat` と共有の `.assistant-md` ではなくチャット専用の
  `.chat-md` で名前空間を分ける。仮想化定数と検索ハイライト namespace も同じ理由で
  `src/lib/chat/{chat-transcript-view,chat-search-namespace}.ts` にチャット専用のものを持つ
- **チャット面の「生成中」判定は `sessionStatus === 'running'` のみ**（Issue #2238）。
  `isRunning` は「健全な tmux セッションが在るか」であって生成中ではなく、これを生成中と
  読んだためにアイドルのペインが「応答中…」を出し続けていた
- **完了シグナルは 2 系統**: エージェントの hooks（`/api/hooks/agent-event` ほか、構造化）と、
  tmux ペインのポーリング（`lib/polling`、スクレイピング）。前者があればそちらが優先される
  （`src/lib/session/agent-event-state.ts`）
- **転写 JSONL** は codex / antigravity など、エージェント自身が Markdown 本文を書き出す
  ツールの履歴取り込み元。リーダーは `src/lib/hooks/sources/{codex,antigravity}/history.ts` に
  あるが、呼ぶのは hooks ルートではなく**ポーリング層の
  `src/lib/polling/structured-history-gate.ts`**（Issue #2197 / #2198）

### 3.2 プロセス & ポート
	•	Next.js / Node.js プロセス
	•	ポート: CM_PORT（例: 3000）
	•	バインド: CM_BIND（127.0.0.1 or 0.0.0.0）
	•	機能:
	•	HTTP サーバ（UI, API Routes）
	•	WebSocket サーバ
	•	SQLite への接続
	•	tmux server
	•	システム上に既存の tmux サーバを利用
	•	mcbd-{ns}-{cliToolId}-{worktreeId} というセッション名で CLI ツールを起動
	•	CLI ツールプロセス（Claude Code / Codex CLI）
	•	各 tmux セッション内で選択された CLI ツールが起動
	•	CLAUDE_HOOKS_STOP に設定されたコマンドで完了通知（Claude Code の場合）

⸻

## 4. Data Model

### 4.1 Worktree

```
interface Worktree {
  id: string;              // URLセーフなID ("main", "feature-foo" など)
  name: string;            // 表示名 ("main", "feature/foo" など)
  path: string;            // 絶対パス "/path/to/root/feature/foo"
  lastMessageSummary?: string; // 最後のメッセージ要約
  updatedAt?: Date;        // 最終メッセージの timestamp
}
```

- id
- URL パラメータに使用可能な形式へ正規化した識別子
- 例: feature/foo → feature-foo
- path
- CM_ROOT_DIR を起点とした絶対パス
- updatedAt
- Worktree 一覧を最終更新日時順に並べるために利用

### 4.2 ChatMessage

正本は `src/types/models.ts`。要点のみ:

```
type ChatRole = "user" | "assistant";

interface ChatMessage {
  id: string;                  // UUID
  worktreeId: string;          // Worktree.id
  role: ChatRole;
  content: string;             // UI表示用の全文
  summary?: string;            // 任意の短い要約
  timestamp: Date;
  logFileName?: string;        // 対応する Markdown ログファイル名
  requestId?: string;          // 1送信=1 UUID
  messageType: MessageType;    // 'normal' | 'prompt' ほか
  promptData?: StoredPromptData; // prompt 行のみ。読む前に isAnswerablePromptData() で絞る
  cliToolId?: CLIToolType;     // どのエージェントの行か
  instanceId?: string;         // どのインスタンスの行か（既定は primary === cliToolId）
  archived: boolean;           // 過去セッションの行か
  optimisticState?: OptimisticSendState; // 送信確定前のクライアント側 pending 行のみ
}
```

- role:
`"claude"` ではなく **`"assistant"`**。ツール名は `cliToolId` が持つ。
- content:
チャット面にそのまま表示するテキスト（プロンプト／応答）。
**ANSI は保存前に落ちている**（`lib/response-cleaner` / `lib/response-extractor` が
`stripAnsi()` を通す）ので、表示側は ANSI 変換を持たない。
- promptData:
`PromptData`（応答可能）と、#1708 / #1725 の劣化行（`type: 'unclassified'`）が
同じカラムに同居する。`isAnswerablePromptData()` で絞ってから `options` / `answer` に触ること。
- archived / optimisticState:
`archived` は過去セッションの行（`HistoryPane` の「アーカイブも表示」で出る）。
`optimisticState` はサーバ確定前の pending 行（Issue #1121）で、API が返す行には決して付かない。
- logFileName:
.claude_logs/ 内の詳細ログファイルへのリンク。

### 4.3 WorktreeSessionState

```
interface WorktreeSessionState {
  worktreeId: string;
  lastCapturedLine: number; // tmux capture-pane で最後に取得した行数
}
```

- Stop フック時に tmux capture-pane で scrollback 全体を取得し、
- lastCapturedLine 以降を「今回の新規出力」として扱う差分抽出方式を前提とします。

⸻

## 5. Core Flows

### 5.1 起動 & Worktree スキャン
1. アプリ起動時、CM_ROOT_DIR を基準として git worktree をスキャン。
1. 取得した worktree 情報を基に Worktree レコードを DB に格納／更新。
1. 既存の mcbd-{cliToolId}-{worktreeId} tmux セッションがあれば、Worktree と突き合わせて整合性をとる（任意）。

### 5.2 メッセージ送信フロー（UI → エージェント）

概要

```mermaid
sequenceDiagram
    participant UI as UI (コンポーザ)
    participant API as POST /api/worktrees/:id/send
    participant SVC as sendUserMessage()
    participant T as tmux
    participant CL as CLI エージェント
    participant WS as WebSocket

    UI->>UI: pending 行を先に描く (Issue #1121)
    UI->>API: POST { content, cliToolId?, instanceId? }
    API->>API: 入力検証 / (tool, instance) 解決 / 待機ガード
    API->>T: ICLITool.isRunning() で存在チェック
    alt セッション無し
        API->>T: startSession() → mcbd-{cliToolId}-{worktreeId}
    end
    API->>SVC: 検証済み入力を委譲
    SVC->>T: ICLITool.sendMessage()
    SVC->>SVC: chat_messages に user 行を INSERT
    SVC->>WS: broadcastMessage('message') (Issue #2195)
    SVC->>SVC: startPolling() で応答待ちに入る
    API-->>UI: 201 Created (作成された user 行)
    WS-->>UI: pending 行を確定行に差し替え
```

詳細ステップ
1. UI（コンポーザ）が `POST /api/worktrees/:id/send` に `{ content, cliToolId?, instanceId? }`
   を送る（`src/lib/api-client.ts`）。**キーは `message` ではなく `content`**。
   送信前に楽観的な pending 行がその場に描かれる（Issue #1121）。
1. ルート（HTTP 層）: 本文検証・サイズ上限・`imagePath` 検証・(tool, instance) 解決
   （`resolve-session-target`）・CLI ツールの可用性確認・セッション起動。
   ダイアログ待機中は **409 ＋ `code: PROMPT_WAITING`** で断る。
1. 送信の操作の鍵（Issue #4673）: 画面の 3 つの入口（入力欄の `worktreeApi.sendMessage`・新しいタスクの
   `sendNewTask`・引き継ぎの `handoffApi.sendText`）は、呼び出しごとに本文の任意の欄 `operationKey`
   （`/^[A-Za-z0-9_-]{16,128}$/`、`src/types/send-operation-key.ts`）を 1 つ付ける。ブラウザの網の層が
   同じ本文で送り直した 2 本目は打たれない。ルートは本文の検証と宛先の解決の直後に、`await` を挟まず
   `(worktreeId, operationKey)` で鍵を取る（`src/lib/session/send-operation-keys.ts`）。2 本目の答えは:
   1 回目が済んでいれば 1 回目の答えに `replayed: true`（2xx は 200）、処理中なら 1 回目を待って同じ形
   （上限は `getSendTimeoutMs()`。超えたら 409 `code: SEND_OPERATION_IN_PROGRESS`・`sendOutcome: unknown`）、
   本文・宛先が違えば 409 `code: SEND_OPERATION_KEY_CONFLICT`・`sendOutcome: not_sent`（打たない）。
   1 回目が打っていない答え（`not_sent`）で終われば、その後の同じ鍵は新しい 1 回目になる。形の違う鍵は 400。
   鍵の無い要求（CLI・relay の通知・Timer）は今までどおり。覚えはプロセスのメモリだけ（済みから 10 分・
   1000 件）で、**サーバーを再起動すると消える**（既知の制限）。
1. 打鍵の 3 route への広げ（Issue #4684）: `POST /api/worktrees/:id/direct-input`・`/special-keys`・`/interrupt`
   の本文にも任意の欄 `operationKey`（同じ型・形・作り方 `newSendOperationKey()`）がある。画面の入口
   （`useDirectInput` の `run()`・`useSpecialKeys` が返す関数・`InterruptButton` の `handleInterrupt`）は呼び出し
   ごとに鍵を 1 つ作るので、人が 2 回押せば 2 回届く（`Ctrl-C` の 2 回・Enter の連打は今どおり）。覚えは `/send`
   と同じ 1 つ（上限 1000・期限 10 分を共有）で、指紋に route の名を入れる（`src/lib/session/send-operation-route.ts`
   の `routeOperationFingerprint`。`/send` も `'send'` で呼ぶ）ので、別の route の同じ鍵は 409
   `SEND_OPERATION_KEY_CONFLICT`（`not_sent`、打たない）。鍵は本文と宛先の確かめの直後、方針・ownership・打鍵より
   前に取り、2 本目の答えは `/send` と同じ形（`replayed: true`・409 `SEND_OPERATION_IN_PROGRESS`）。**`/send` と
   違い、1 回目が打っていない答え（409 foreign・409 方針・404）でも鍵を手放さない**（`keepWhenNotSent`）ので、
   2 本目はその答えの再掲になる。1 回目が答えを作れずに終わっても、鍵は POST の `finally` で 500
   `sendOutcome: unknown` として終える（処理中に残さない）。`/interrupt` は宛先を解決した後・宛先ごとの `isRunning` より前に取り、2 本目は
   `isRunning` を読まない。指紋は本文と route だけ（解決した宛先は入れない）。鍵の無い要求（CLI の
   `commandmate interrupt`・古い画面）は今までどおり。打鍵が続くと、`/send` の済みの鍵が 10 分より早く古い順に
   消えうる（既知の制限）。
1. プロンプトの答えの 2 route への広げ（Issue #4684 PR2）: `POST /api/worktrees/:id/prompt-response`・`/respond`
   の本文にも任意の欄 `operationKey`（同じ型・形・`newSendOperationKey()`）がある。画面の 4 つの送る関数
   （`useWorktreeDetailController` と `TerminalSplitPaneContent` の `handlePromptRespond`・`WorktreeDetailRefactored`
   の `handleMobilePromptRespond`・`PlanReviewControls` の `post`）は呼び出しごとに鍵を 1 つ作る。指紋は route の名
   （`'prompt-response'`・`'respond'`）と `operationKey` を抜いた本文だけ（解決した宛先は入れない）で、覚えは
   `/send` と同じ 1 つ。鍵は `/prompt-response` では worktree の行の確かめの後、`/respond` では `answer`・`origin` の
   確かめの後で 3 つの形（`messageId`・`decisionId`・id なし）に分かれる前に、`await` を挟まず取る。だから同じ鍵の
   2 本目は方針・ownership・`isRunning`・帳簿（#3820）・Auto-Yes の印（#3821）・画面の確かめ・`answered`・
   `answersInFlight`（#3975）のどれにも触らず、1 回目の答えの再掲（`replayed: true`）か 409 になる。打鍵の 3 route
   と同じく 1 回目が打っていない答えでも鍵を手放さない（`keepWhenNotSent`）。POST の本体は共有の口
   `answerWithRouteOperation`（`send-operation-route.ts`）に渡し、その `finally` で鍵を終える。`/respond` は worktree id
   の形を確かめないので、形の違う id では鍵を取らず今の流れにする。画面の読み手（`readPromptResponseReply`）は
   409 `SEND_OPERATION_IN_PROGRESS` を「途中まで届いたかも」（`partial`）と読む（Issue #4684）。`code` の無い 500 `sendOutcome: 'unknown'` と、本文が JSON の object でない 5xx も同じに読む（Issue #4794）。判定は `isUnknownDeliveryReply()` の 1 つで、打鍵の 3 route の画面の読み手（直接入力・特殊キー・中断）も同じ物を使う。応答なし（`fetch` の拒否。ページの門が止めたものを除く）も同じに読む（Issue #4714。ヘッダー前に切れて打たれたのと、つながらず打たれていないのはブラウザで区別できないため。共通の `noReplyPromptResponse()`）。鍵の無い要求（CLI の
   `commandmate respond`・古い画面）と `/prompt-response/strict`（CLI だけが呼び、自分の `operationId` で重複を
   止める）は今までどおり。
   既知の限界（Issue #4714）: worktree の行が消えた後の同じ鍵の再送は 404 で、先の答えは再掲されない（`/respond` を除く各 route は worktree の確認の後で鍵を取るため。存在しない id が鍵の枠を食わないための並び）。`/send` を除く 5 route（`/prompt-response`・`/respond`・`/direct-input`・`/special-keys`・`/interrupt`）が答えを返さずに終わった場合、鍵は 500・`sendOutcome: unknown`（本文『The request ended with no answer』）で最長 10 分（鍵は合わせて 1000 件まで）残り、同じ鍵の再送には同じ答えが `replayed: true` で返る。届いたかは分からないものとして読まれる（#4673 の E3 の設計）。`/send` は送信の処理に入った後に答えなしで終わると 500 `Failed to send message`・`sendOutcome: unknown` で同じく最長 10 分（1000 件まで）残り、入る前なら `sendOutcome: not_sent` で鍵が解放される。
1. `sendUserMessage()`（`src/lib/session/send-user-message.ts`）が
   前回応答の確定 → 重複ガード → `ICLITool.sendMessage()` → `chat_messages` への
   user 行 INSERT → `broadcastMessage('message')` → `startPolling()` を順に行う。
   **タイマー実行（`lib/timer-manager.ts`）も同じ関数を通る**ので、履歴の作られ方は一つ。
1. ルートは **201 Created** と作成された `ChatMessage` を返す。UI は WebSocket の
   `message` イベントで pending 行を確定行に差し替える。

### 5.3 Stop フック処理フロー（Claude → API → ログ/DB）

```mermaid
sequenceDiagram
    participant CL as Claude CLI
    participant Hook as CLAUDE_HOOKS_STOP
    participant API as API_Hook
    participant T as tmux
    participant DB as SQLite
    participant FS as .claude_logs
    participant WS as WebSocket

    CL-->>Hook: 完了時フック呼び出し
    Hook->>API: POST /api/hooks/claude-done { worktreeId }
    API->>T: tmux capture-pane (全scrollback取得)
    API->>API: 差分抽出 (lastCapturedLine 以降)
    API->>FS: Markdownログとして保存
    API->>DB: ChatMessage と Worktree.updatedAt 更新
    API->>WS: 新しい ChatMessage を publish
```

詳細ステップ
1. Claude CLI が処理完了時、CLAUDE_HOOKS_STOP に設定されたコマンドを実行。
- 例:
```
HOOK_COMMAND="curl -X POST http://localhost:3000/api/hooks/claude-done \
  -H 'Content-Type: application/json' \
  -d '{\"worktreeId\":\"{worktreeId}\"}'"
export CLAUDE_HOOKS_STOP="${HOOK_COMMAND}"
```
1. POST /api/hooks/claude-done を受け取った API_Hook は、
    - WorktreeSessionState.lastCapturedLine を読み込む（デフォルト 0）。
    - tmux capture-pane -p -S -10000 -t mcbd-{cliToolId}-{worktreeId} などで scrollback を取得。
1. 取得したテキストの行数をカウントし、
    - lastCapturedLine 以降の行だけを「新規出力」として抽出。
    - 将来的にマーカー (### REQUEST {id} START/END) が導入される場合は、その範囲のみ抽出する拡張も可能。
1. 抽出した差分を Markdown として .claude_logs/ 以下に保存。
1. ChatMessage のレコードを作成（role = "claude"）し、logFileName を紐付け。
1. Worktree の lastMessageSummary, updatedAt を更新。
1. 新しい ChatMessage を WebSocket 経由で publish し、該当 worktree を閲覧中のクライアントすべてに配信。

### 5.4 WebSocket フロー
- クライアントは接続時に worktreeId を指定して subscribe。
- サーバ側では worktreeId ごとに room / channel を管理。
- サーバは room 宛のフレームを `{ type: 'broadcast', worktreeId, data: {...} }` の
  封筒で送り、クライアントは `parseRealtimeEvent()` で中身を取り出す
  （封筒なしの生フレームも防御的に受ける）。

**イベント一覧の正本は `src/lib/realtime/types.ts` の `RealtimeEvent`。**
現在の内訳:

| `type` | いつ出るか | 主なフィールド |
|--------|-----------|---------------|
| `session_status_changed` | セッションの起動／停止、および**待機の開始／終了エッジ**（Issue #1788） | `isRunning?` / `isWaitingForResponse?` / `waitingKind?` / `waitingSince?` / `cliTool?` / `instance?` |
| `message` | user 行の INSERT（Issue #2195）、および応答が確定したとき | `message: ChatMessage` |
| `message_updated` | 既存行の更新（プロンプトへの回答が入ったときなど） | `message: ChatMessage` |
| `terminal_snapshot` | 生成中にポーラーが送るターミナル出力のスナップショット（`/current-output` と同じ形） | `output` / `isRunning` / `thinking` / `isPromptWaiting` / `promptData?` / `isSelectionListActive` / `isPagerActive` / `isUnclassifiedActive` / `version` |
| `chat_turn_progress` | **生成中のアシスタント本文**をチャット面に逐次表示する（Issue #2199） | `turnKey` / `body`（エージェントが書いた Markdown） / `partial` / `version` / `done: false` |
| `repository_deleted` | リポジトリが削除されたとき | `repositoryPath?` |
| `version_mismatch` | サーバとクライアントの版が食い違ったとき | `serverVersion` / `clientVersion` |

- `terminal_snapshot` と `chat_turn_progress` は `(worktreeId, cliToolId, instanceId)` ごとに
  **単調増加する `version`** を持つ。順序が入れ替わって届いた古いフレームはクライアントが捨てる。
- `chat_turn_progress` の `done` は**常に `false`**。ターンを確定させるのは `message` の方で、
  履歴の書き手を二つにしないための取り決め。

フレームの例:
```
{
  "type": "broadcast",
  "worktreeId": "feature-foo",
  "data": {
    "type": "message",
    "worktreeId": "feature-foo",
    "message": {
      "id": "uuid",
      "role": "assistant",
      "content": "エージェントの応答...",
      "timestamp": "2026-09-01T03:00:00.000Z",
      "messageType": "normal",
      "cliToolId": "codex",
      "instanceId": "codex",
      "archived": false,
      "logFileName": "20260901-030000-feature-foo-bd2f8c3d.md"
    }
  }
}
```

### 5.5 エラー時 / 復旧フロー

Stop フックが届かない場合
- UI 側:
- 「送信中…」が一定時間（例: 120 秒）経過しても差し替わらない場合、警告バブルを表示。
- サーバ側:
- Hook API 側でタイムアウトログを残す（実装依存）。
- 手動で .claude_logs/ や tmux の状態を確認することを想定。

tmux セッション / Claude プロセスが落ちた場合
- API_Send 実行時に tmux has-session／プロセス状態をチェック。
- セッションが無い／Claude がいないと判定された場合は UC-2 で再起動。
- Claude CLI の再起動時にも CLAUDE_HOOKS_STOP を再セットする。

⸻

## 6. tmux & CLI Tool Integration

### 6.1 セッション命名規則
- セッション名: `mcbd-{ns}-{cliToolId}-{worktreeId}[-{suffix}]`（Issue #2866）
  - `{ns}` はサーバごとの名前空間（16 進 8 桁、DB に保存）。worktree ID が同じ別サーバとセッション名が重ならないようにする
  - 旧形式 `mcbd-{cliToolId}-{worktreeId}[-{suffix}]` のセッションは、サーバが採用して旧名のまま使い続ける
  - 名前の組み立て・分解は `src/lib/cli-tools/session-name.ts` の 1 箇所（`resolveSessionName` / `parseSessionName`）
  - ns はサーバの DB にあるため CLI は自分で計算できない。サーバは `GET /api/worktrees` のトップレベルに `tmuxSessionNamespace`、`GET /api/worktrees/[id]` の `agentInstances[].sessionName` に実際の名前を公開する（Issue #2867）
- 例:
  - Claude: `mcbd-0a1b2c3d-claude-feature-foo`（旧形式: `mcbd-claude-feature-foo`）
- 1 worktree に対して 1 セッションを維持する。
- ※ 旧命名規則 `cw_{worktreeId}` からの移行: Issue #4で実装
- `cliToolId` / instance の解決は `src/lib/session/resolve-session-target.ts` 1 箇所で行う（Issue #1925 / 設計 §4 D5）。CLI は `GET /api/capabilities` で版を確かめてから `GET /api/worktrees/:id/resolve-target` へ委譲する薄いクライアント。

### 6.1.5 CLI Tool Abstraction Layer (Issue #4で実装)

**設計パターン:**
- Strategy パターンによるCLI tool の抽象化
- `BaseCLITool` 抽象クラスが共通インターフェースを定義:
  ```typescript
  abstract class BaseCLITool {
    abstract id: CLIToolType;
    abstract name: string;
    abstract command: string;

    abstract isInstalled(): Promise<boolean>;
    abstract isRunning(worktreeId: string): Promise<boolean>;
    abstract startSession(worktreeId: string, worktreePath: string): Promise<void>;
    abstract sendMessage(worktreeId: string, message: string): Promise<void>;
    abstract killSession(worktreeId: string): Promise<boolean>;
    getSessionName(worktreeId: string): string;
  }
  ```

**実装クラス:**
- `ClaudeTool` - Claude Code CLI
- `CodexTool` - Codex CLI
- `GeminiTool` - Gemini CLI (Issue #368)
- `VibeLocalTool` - Vibe-Local / Ollama (Issue #368)
- `OpenCodeTool` - OpenCode (Issue #379)
- `CopilotTool` - GitHub Copilot CLI (Issue #545)
- `AntigravityTool` - Antigravity CLI / `agy` (Issue #988)
- `CommandCodeTool` - Command Code CLI / `commandcode` (Issue #2250)

**管理:**
- `CLIToolManager` シングルトンクラスで各ツールインスタンスを管理
- ワークツリーの `cliToolId` に基づいて適切なツールを取得

**利点:**
- 新しいCLI toolの追加が容易（`BaseCLITool`を継承するだけ）
- API層は抽象インターフェースのみに依存、具体的な実装に依存しない
- 各ツール固有のロジックをカプセル化

### 6.2 UC-2: 遅延セッション起動フロー

```
# {sessionName}   = mcbd-{ns}-{cliToolId}-{worktreeId}（旧形式は mcbd-{cliToolId}-{worktreeId}、§6.1）
# {worktreePath}  = /path/to/root/feature/foo
tmux new-session -d -s "{sessionName}" -c "{worktreePath}"

HOOK_COMMAND="curl -X POST http://localhost:3000/api/hooks/claude-done \
  -H 'Content-Type: application/json' \
  -d '{\"worktreeId\":\"{worktreeId}\"}'"

tmux send-keys -t "{sessionName}" "export CLAUDE_HOOKS_STOP='${HOOK_COMMAND}'" C-m
tmux send-keys -t "{sessionName}" "claude" C-m
```
- API から直接 tmux コマンドを叩くラッパーは src/lib/tmux/tmux.ts にまとめる。

### 6.3 死活監視（任意強度）
- シンプルな実装では「セッションの存在」のみチェック。
- より堅牢にする場合:
- tmux list-panes -F "#{pane_pid}" → ps で該当 PID が claude か確認。
- プロンプト状態（claude が終了）になっていた場合、CLAUDE_HOOKS_STOP 再設定 + claude 再起動。

⸻

## 7. Persistence

### 7.1 SQLite (db.sqlite)
- 保存場所の例: ~/.mycodebranchdesk/db.sqlite
- テーブル（イメージ）:
- worktrees:
- id, name, path, last_message_summary, updated_at
- **cli_tool_id** (追加: Issue #4、#379/#545/#988/#2250 で拡張) - 使用するCLI tool ('claude' | 'codex' | 'gemini' | 'vibe-local' | 'opencode' | 'copilot' | 'antigravity' | 'command-code')
- **selected_agents** (追加: Issue #368) - 選択中の2〜4エージェント (JSON配列, 例: '["claude","vibe-local"]')
- **vibe_local_model** (追加: Issue #368) - Vibe-Local用Ollamaモデル名 (nullable)
- repository_path, repository_name, description
- last_user_message, last_user_message_at
- favorite, status, link
- chat_messages:
- id, worktree_id, role, content, summary, timestamp, log_file_name, request_id
- message_type, prompt_data
- session_states:
- worktree_id, last_captured_line

### 7.2 Markdown Logs (.claude_logs/)
- 各 worktree ディレクトリ直下に .claude_logs/ ディレクトリを作成。
- ファイル命名規則:

{YYYYMMDD}-{HHmmss}-{worktreeId}-{uuid}.md


- 中身イメージ:
```
# CommandMate Log

## Worktree
feature/foo

## Timestamp
2025-11-16T03:00:00Z

## User

<ユーザーのプロンプト>

## Claude

<Claudeの応答全文>
```

- 削除ポリシー:
- v1 では自動削除は行わず、将来 CLI などでのクリーンアップを検討。

⸻

## 8. Configuration

### 8.1 環境変数一覧（予定）
- CM_ROOT_DIR (必須)
- git worktree 管理のルートディレクトリ
- CM_PORT (任意, デフォルト: 3000)
- CM_BIND (任意, デフォルト: 127.0.0.1)
- 将来的に追加される可能性のあるもの:
- CM_DB_PATH（db.sqlite の保存先）
- CM_LOG_LEVEL（ログ出力レベル）

> **レガシー fallback について**: 旧プレフィックス `MCBD_*`（`MCBD_ROOT_DIR` / `MCBD_PORT` / `MCBD_BIND` / `MCBD_DB_PATH` / `MCBD_LOG_LEVEL` 等）は後方互換のため引き続き参照される。`CM_*` が未設定の場合のみ対応する `MCBD_*` の値に fallback し、その際は deprecation 警告を出力する（実装: `src/lib/env.ts` の `ENV_MAPPING` / `getEnvWithFallback`）。新規設定では `CM_*` を使用すること。

.env.example としてリポジトリに同梱することを想定。

⸻

## 9. Security Model

### 9.1 ローカルモード
- デフォルトは CM_BIND=127.0.0.1
- 同一マシンからのアクセスに限定。
- セキュリティリスクはほぼ OS ユーザーに依存。

### 9.2 LAN アクセスモード
- CM_BIND=0.0.0.0 の場合、同一 LAN 上の任意端末からのアクセスが可能になる
- リバースプロキシ（Nginx / Caddy 等）での認証を推奨（詳細: `docs/security-guide.md`）
- HTTPS / TLS 終端はリバースプロキシに委譲する

⸻

## 10. Extensibility & Future Work

### 10.1 Stop フック拡張
- 将来的に、Stop フックの payload に requestId も含める設計余地を残す:

```
-d '{\"worktreeId\":\"{worktreeId}\", \"requestId\":\"{requestId}\"}'
```

- ChatMessage.requestId とログ名に埋め込むことで、「どのリクエストの応答か」をより厳密にトレース可能。

### 10.2 マルチ LLM / マルチセッション ✅ 実装済み (Issue #4、#368/#379/#545/#988/#2250 で拡張)

**実装内容:**
- Claude Code / Codex / Gemini / Vibe-Local / OpenCode / GitHub Copilot / Antigravity / Command Code の 8 ツールに対応
- ワークツリーごとに `cliToolId` フィールドで使用するCLIツールを管理
- Strategy パターンによる抽象化:
  - `BaseCLITool` 抽象クラス
  - `ClaudeTool` / `CodexTool` / `GeminiTool` / `VibeLocalTool` / `OpenCodeTool` / `CopilotTool` / `AntigravityTool` / `CommandCodeTool` 実装クラス
  - `CLIToolManager` シングルトンでツールインスタンスを管理
- データベーススキーマ: `worktrees.cli_tool_id` カラム（デフォルト: 'claude'）
- 対応API:
  - `POST /api/worktrees/:id/send` - メッセージ送信
  - `POST /api/worktrees/:id/respond` - プロンプト応答
  - `POST /api/worktrees/:id/kill-session` - セッション終了（宛先はクエリ `?instance` / `?cliTool` で指定し、本文は空（長さ 0 か空白だけ）なら従来どおり、宛先の鍵がある場合や空でない本文が UTF-8 の JSON オブジェクトとして読めない場合、64 KiB を超える場合は 400。Issue #4716）
  - `GET /api/worktrees` - ワークツリー一覧（セッション状態含む）

**将来拡張:**
- その他のCLIを追加する場合は、`BaseCLITool`を継承して実装
- Stop フックの仕様が異なる場合は各ツールクラス内で対応

### 10.3 リアルタイムステータス検出 ✅ 実装済み (Issue #31)

**実装内容:**
- ターミナル出力を直接解析してCLIツールの状態をリアルタイム検出
- サイドバーに視覚的なステータスインジケーターを表示
- 2秒間隔でポーリング更新

**ステータス種別:**
| ステータス | 表示 | 検出条件 |
|-----------|------|----------|
| `idle` | グレー● | セッション未起動 |
| `ready` | 緑● | 入力プロンプト `❯` 表示中 |
| `running` | 青スピナー | 思考インジケータ検出 |
| `waiting` | 黄● | インタラクティブプロンプト検出 |

**検出ロジック:**
1. `captureSessionOutput()` でターミナル出力を取得
2. ANSIエスケープコードを除去
3. 空行をフィルタリングして最後15行を抽出
4. 優先順位に従ってパターンマッチング:
   - インタラクティブプロンプト → `waiting`
   - 思考インジケータ (`✻ Thinking…`) → `running`
   - 入力プロンプト (`❯`) → `ready`
   - それ以外 → `running` (処理中と推定)

**証拠層（Issue #1926、方針書 §4 D1 / §7）:** 上の 4 値とは別に、判定が**肯定的証拠**に基づくか「否定パターンに一致しなかっただけ」かを `statusEvidence: 'positive' | 'none'` として `current-output`（`capture --json`）と `GET /api/worktrees` の `sessionStatusByCli` に additive 公開する（`src/lib/session/status-evidence.ts` が唯一の導出元で、`lastKnownStatus` の server 側 latch も持つ）。`SessionStatus` の値域は 4 値のまま変わらない。

**関連ファイル:**
- `src/config/status-colors.ts` - ステータス色の一元管理
- `src/lib/detection/cli-patterns.ts` - CLIツール別パターン定義
- `src/lib/detection/prompt-detector.ts` - プロンプト検出
- `src/lib/session/status-evidence.ts` - 証拠（`statusEvidence`）と直前の確定状態の latch（Issue #1926）
- `src/lib/session/provisional-turn.ts` - `structuredEvents` の turn フィールド暫定導出（Issue #1926、Phase 4 で本実装に置換）
- `src/types/sidebar.ts` - ステータス判定ロジック

詳細は [ステータスインジケーター](./features/sidebar-status-indicator.md) を参照。

### 10.4 リポジトリ削除機能 ✅ 実装済み (Issue #69)

**実装内容:**
- 登録済みリポジトリを削除するAPIエンドポイントとUI
- 関連するworktree、セッション、ポーリングを一括クリーンアップ
- Facadeパターンによるセッション停止処理の一元化

**対応API:**
- `DELETE /api/repositories` - リポジトリ削除（リクエストボディで `repositoryPath` を指定）

**リクエスト/レスポンス:**
```json
// Request
{ "repositoryPath": "/path/to/repository" }

// Response (200 OK)
{
  "success": true,
  "deletedWorktreeCount": 3,
  "warnings": []
}
```

**エラーレスポンス:**
| ステータス | 条件 |
|-----------|------|
| 400 | `repositoryPath` 未指定 |
| 404 | リポジトリが存在しない |

**削除処理フロー:**
1. リポジトリに属する全worktree IDを取得
2. 各worktreeのtmuxセッションをkill（失敗してもwarningsに記録して続行）
3. response-pollerを停止
4. WebSocket購読状態をクリーンアップ
5. DBからworktreeレコードをCASCADE削除
6. `repository_deleted` イベントをbroadcast

**段階的エラーハンドリング:**
- セッションkill失敗時もDB削除は継続
- 失敗情報は `warnings` 配列で返却

**UI実装:**
- リポジトリフィルターチップにホバー時削除ボタン（×）表示
- 確認ダイアログで「delete」入力必須
- `WORKTREE_REPOS` 環境変数設定リポジトリに警告アイコン（⚠️）表示

**関連ファイル:**
- `src/lib/session-cleanup.ts` - セッション/ポーラー停止のFacade
- `src/app/api/repositories/route.ts` - DELETEエンドポイント
- `src/lib/db.ts` - `getWorktreeIdsByRepository()`, `deleteRepositoryWorktrees()`
- `src/lib/ws-server.ts` - `cleanupRooms()`

### 10.5 Observability
- 将来的に:
- 応答時間（latency）の計測
- エラー率
- セッションごとの履歴メトリクス
- などを可視化するため、ChatMessage や Worktree にメタ情報フィールドを拡張する余地を残す。

---

## 11. URL設計・画面遷移 (Issue #600)

### 11.1 URL一覧

| パス | 画面名 | 説明 |
|------|--------|------|
| `/` | Home | ダッシュボード。セッションサマリー・ショートカットカード |
| `/sessions` | Sessions | Worktree一覧。フィルタ・ソート・グループ化 |
| `/repositories` | Repositories | リポジトリ管理。追加・同期・削除 |
| `/review` | Review | レビュー待ちWorktree一覧。Done/Approval/Stalledフィルタ |
| `/more` | More | 設定・外部アプリ・バージョン情報 |
| `/worktrees/[id]` | Worktree Detail | Worktree詳細。ターミナル・履歴・ファイル・メモ |
| `/worktrees/[id]?pane=<DeepLinkPane>` | Worktree Detail (deep link) | 特定ペインを直接表示 |

### 11.2 DeepLinkPane 値

`?pane=` クエリパラメータで指定可能な値:

| pane値 | デスクトップ左ペイン | モバイルタブ | 説明 |
|--------|---------------------|-------------|------|
| `terminal` | history | Terminal | ターミナル表示（デフォルト） |
| `history` | history | History | 会話履歴 |
| `git` | history | History | Gitコミット履歴 |
| `files` | files | Files | ファイルツリー・エディタ |
| `notes` | memo | CMATE | メモ・ノート |
| `logs` | memo | CMATE | 実行ログ |
| `agent` | memo | CMATE | エージェント設定 |
| `timer` | memo | CMATE | タイマー |
| `info` | history | Info | Worktree情報 |

### 11.3 画面遷移図

```
Home (/)
  |-- Sessions (/sessions) --> Worktree Detail (/worktrees/[id])
  |-- Repositories (/repositories)
  |-- Review (/review) --> Worktree Detail (/worktrees/[id]?pane=terminal)
  |-- More (/more)

Worktree Detail (/worktrees/[id])
  |-- ?pane=terminal (default)
  |-- ?pane=history
  |-- ?pane=git
  |-- ?pane=files
  |-- ?pane=notes / logs / agent / timer
  |-- ?pane=info
```

### 11.4 ナビゲーション構造

**PC（デスクトップ）:**
- Header: 5画面ナビゲーションリンク（Home / Sessions / Repositories / Review / More）
- Sidebar: Worktree一覧（ソート・グループ化・検索）
- メインエリア: 選択中のページコンテンツ

**モバイル:**
- GlobalMobileNav: 下部固定5タブ（Home / Sessions / Review / Repositories / More）
- Worktree Detail内: MobileTabBar（Terminal / History / Files / CMATE / Info）
  - MobileTabBarは`onSearchParamsChange`コールバックで`?pane=`を更新

### 11.5 データフロー

```
useWorktreesCache() ── 唯一のworktree一覧取得元
  |
  +-- WorktreesCacheProvider
  |     |
  |     +-- WorktreeSelectionProvider (externalWorktrees)
  |           |-- 選択中worktree ID管理
  |           |-- 詳細取得 (GET /api/worktrees/:id)
  |           |-- markAsViewed
  |
  +-- useWorktreeList() ── ソート・フィルタ・グループ化
        |-- Sidebar
        |-- Sessions画面
```

⸻

## 12. UI Layout Architecture (PC, Issue #727 / #730 / #747)

> **注**: 既存 §11.2 DeepLinkPane 表・§11.4 ナビゲーション構造は #600 時点の旧デスクトップ左ペインモデル（history / files / memo, MobileTabBar）を前提とした記述であり、現行 PC UI は本章の Activity モデル（Issue #3591 以降はヘッダーの道具 + ActivityPane）へ置き換わっている（旧 §11.2 / §11.4 の整理は本章のスコープ外）。

本章は PC 版 UI 最上位レイアウトの **責務境界・状態所有・データフロー**（なぜその構造か / 状態の所有者は誰か）を扱う。視覚的なレイアウト・操作（キーボード / Tooltip）・コンポーネントカタログの詳細は [docs/UI_UX_GUIDE.md](./UI_UX_GUIDE.md) を正（SSOT）とし、本章では再掲しない。

### 12.1 コンポーネントの責務と状態所有

> **注（Issue #3589 / #3591）**: 縦 48px の全高 ActivityBar は PC から外れた。Activity の入口はヘッダーの identity（リポジトリ › ブランチ › セッション）のすぐ右の道具（`HeaderToolBar`、Issue #4218）と 2 段目の Verification チップ、ActivityPane は既定で右から本文の上に重ねて開き（Issue #4219 で左にも置ける）、ピン留めで横に並ぶ。下記はこの構成で書いている。

- **HeaderToolBar** (`src/components/worktree/HeaderToolBar.tsx`, Issue #3591): Activity 選択状態を**所有しない**制御コンポーネント。`active` / `onToggle` を props で受け取り、`@/config/activity-bar-config` の `HEADER_TOOLS`（`ACTIVITIES` から `verification` を除いたもの）を PC ヘッダー（`DesktopHeader`）の identity のすぐ右にアイコンで並べる（Issue #4218）。ヘッダーが狭いと末尾の道具から「…」の一覧へ畳む（畳む数は `useDesktopHeaderFit` が決める）。
- **VerificationStatusChip** (`VerificationStatusChip.tsx`, Issue #1816 / #2064 / #3590): `verification` Activity の PC での入口（`CHIP_ACTIVITY_ID`）。2 段目の操作バーに置かれ、押すと Verification ペインを開閉する。実行契約が無いブランチでも「未検証」として常に描く（#2064）。
- **ActivityBar** (`src/components/worktree/ActivityBar.tsx`): 旧・縦 48px の Activity Bar。Issue #3591 以降どの画面にもマウントされていない（サイドバーの開閉は #3512 の `SidebarPanelToggle` へ移った）。
- **ActivityPane** (`ActivityPane.tsx`): 状態を持たない table-driven のディスパッチャ。親が構築した `ActivityContentMap`（`Partial<Record<ActivityId, ReactNode>>`）から `activities[active]` を 1 つだけ選び `ErrorBoundary` 経由で描画する。単一の `active` キーで 1 ノードのみを描画するため、**多 Activity 同時表示は構造的に不可能**。
- **TerminalContainer** (`TerminalContainer.tsx`, Issue #730): `terminal` スロット（常時）と `history` スロット（任意）を内包する。Issue #744 以降、PC では最上位 History カラムを描画せず、History は各ターミナル split 内へ移管された（後述 §13）。`history` prop と `useHistoryPaneState` 配線は #730 単一カラムレイアウトとの後方互換として残置している。
- **WorktreeDesktopLayout** (`WorktreeDesktopLayout.tsx`, Issue #730 / #3589 / #3591): Right ペイン（本文）と ActivityPane の構成。ActivityPane は既定で**右側**に出る（#3591）。`usePaneSide` の設定で左側にもでき（#4219、worktree をまたいで共通）、ペイン見出しの［左に移す］／［右に移す］で切り替える。ピン留めしていない既定では Right ペインの上に重ねて描き、本文の幅を変えない（#3589）。ピン留め（`activityPanePinned`）したときだけ横に並ぶカラムと境界の PaneResizer を持つ。ペインの枠（見出し・ピン・×・Esc / 外側クリックで閉じる）は同ファイルの `PaneOverlayFrame`。`activityPane === null` のときはペインも PaneResizer も描かない。
- **PaneResizer** (`PaneResizer.tsx`): 一過性のドラッグ状態のみを持つ汎用リサイザ。**ピクセル差分を `onResize(delta)` で親へ通知するのみ**で、ペイン幅の確定は親が行う（ピン留め時の WorktreeDesktopLayout の Right↔Activity 境界、TerminalContainer の History↔Terminal 境界の両方で再利用）。

### 12.2 状態の所有者（カスタムフック）

- **useActivityBarState** (`src/hooks/useActivityBarState.ts`): `active` 状態の単一情報源。**worktree ごと**に `commandmate.worktree.activeActivity-<worktreeId>`（`getActivityBarStorageKey`）へ永続化する（Issue #858）。**閉じた状態（null）も `__closed__`（`ACTIVITY_CLOSED_SENTINEL`）として保存**し、別の worktree を見て戻っても閉じたままになる。未訪問・不正値のときは `INITIAL_ACTIVITY`（Issue #3589 以降は `null` = 閉じた状態。以前は `'files'`）。初期描画は決定的に `INITIAL_ACTIVITY`、localStorage 読み取りはマウント後と `worktreeId` 変更時の `useEffect` で行う（hydration mismatch 回避）。
- **usePanePinnedState** (`src/hooks/useActivityPaneOverlay.ts`, Issue #3589): ActivityPane のピン留めの有無。`commandmate.worktree.activityPanePinned`（`ACTIVITY_PANE_PINNED_STORAGE_KEY`）に 1 つだけ保存し、worktree をまたいで共通。同ファイルの `usePaneOverlayDismiss` が、重ねて開いたペインを Esc / 外側クリックで閉じる。
- **SidebarContext** (`src/contexts/SidebarContext.tsx`): サイドバー `isOpen` を `useReducer` で所有。サイドバー自身の開閉ボタン（`SidebarPanelToggle`、閉じているときはアイコンレール `SidebarRail` の先頭）が本 context を参照し、Activity 選択（props 経由）とは別系統のデータフローを成す。

コントローラー (`src/hooks/useWorktreeDetailController.ts`) が `useActivityBarState` を呼び、PC のオーケストレーター (`WorktreeDetailDesktop.tsx`) が `ActivityContentMap` を構築して HeaderToolBar（`DesktopHeader` 経由）/ VerificationStatusChip / ActivityPane / WorktreeDesktopLayout へ配線する。

### 12.3 データフロー図

```mermaid
graph TD
    Ctrl["useWorktreeDetailController<br/>(useActivityBarState を呼ぶ)"]
    Parent["WorktreeDetailDesktop<br/>(PC オーケストレーター)"]
    ActState["useActivityBarState<br/>(active を所有 / worktree ごとの localStorage)"]
    PinState["usePanePinnedState<br/>(ピン留めを所有 / localStorage)"]
    SideCtx["SidebarContext<br/>(isOpen を所有)"]
    SideToggle["SidebarPanelToggle<br/>(サイドバー / SidebarRail)"]
    Tools["HeaderToolBar<br/>(ヘッダー右・状態を持たない)"]
    Chip["VerificationStatusChip<br/>(2 段目)"]
    Pane["ActivityPane<br/>(table-driven dispatch)"]
    Layout["WorktreeDesktopLayout<br/>(重ねる / ピン留めで横に並ぶ)"]
    Term["TerminalContainer<br/>(terminal + 任意 history)"]

    ActState -->|active| Ctrl
    Ctrl -->|"active / onToggle"| Parent
    Parent -->|onToggle| ActState
    Parent -->|active / onToggle| Tools
    Parent -->|"verification の開閉"| Chip
    PinState -->|activityPanePinned| Parent
    SideToggle --> SideCtx
    Parent -->|"activityPane (null 可)"| Layout
    Parent -->|"ActivityContentMap"| Pane
    Pane --> Layout
    Layout -->|rightPane| Term
```

> **forward-reference**: per-agent（CLI 単位）の session status indicator は Issue #743 / #749 / #751 で実装済み（per-split header の status・DesktopHeader の agent status row）。本章のスコープ外であり、詳細は将来追記する（任意）。

⸻

## 13. TerminalSplits Strategy (PC, Issue #728 / #736 / #744)

本章は PC 版ターミナルの 1〜3 分割と、分割ごとに独立した per-(worktreeId, cliToolId) の fan-out ポーリング戦略を扱う。

### 13.1 分割状態の管理（useTerminalSplits）

- 状態の所有者は `src/hooks/useTerminalSplits.ts`（Issue #728）。VS Code 風レイアウト用 reducer（activityBar / historyPane 等）には**意図的に統合せず**、action の肥大化を避けて分離している。
- 定数（`src/config/terminal-split-config.ts`）: `MIN_SPLITS = 1`、`MAX_SPLITS = 3`、`DEFAULT_SPLIT_CONFIG = { splits: [{ cliToolId: 'claude' }], widths: [1] }`。
- 永続化は **worktree 単位**（`getTerminalSplitsStorageKey(worktreeId)` をキーに splits + widths を localStorage へ保存）。worktreeId 変更時に再読込し `focusedSplitIndex` を 0 リセットする。
- 読込時に `isValidSplitConfig` で検証し（`splits.length ∈ [1, 3]`、`widths.length === splits.length`、各 width は有限かつ正）、不合格なら `DEFAULT_SPLIT_CONFIG` にフォールバックする（外部編集・stale データ防御）。
- **同一 CLI 複数選択禁止ガード**: `setSplitCliTool` は他 split が同じ CLI を使用中なら変更を拒否し、`availableCliTools(idx)` は使用中 CLI を除外したリストを返す（UI の `<select>` で該当 option を無効化）。CLI 種別数（6）が `MAX_SPLITS`（3）を上回るため、`addSplit` 時の未使用 CLI 割り当ては枯渇しない。

### 13.2 per-(worktreeId, cliToolId) fan-out ポーリング（useTerminalPanePolling）

- 各 `TerminalSplitPaneContent` が `src/hooks/useTerminalPanePolling.ts` を 1 インスタンス所有し、`GET /api/worktrees/{worktreeId}/current-output?cliTool={cliToolId}` を**独立に**叩く（split 0 = Claude、split 1 = Codex がそれぞれポーリング）。
- 所有する状態: `output` / `isRunning` / `isThinking` / `isSelectionListActive` / `attaching`（初回の成功 fetch まで true）/ `autoScroll`（ペイン単位）/ prompt。Auto-Yes 状態と History メッセージは activeCliTab スコープのグローバルのため**意図的に所有しない**。
- **stale 応答破棄（2 軸）**: fetch 毎にインクリメントする `requestId` と、毎レンダで現在の CLI を記録する `inFlightCliToolRef` を応答時に照合し、いずれかが一致しない応答（順序逆転・CLI 切替跨ぎ）を破棄する。サーバ応答に含まれる `cliToolId` が要求 CLI と異なる場合も破棄する。
- ポーリング周期は `isRunning` で切り替える（`ACTIVE_POLLING_INTERVAL_MS = 2000` / `IDLE_POLLING_INTERVAL_MS = 5000`）。`document.visibilityState === 'hidden'` の tick はスキップし、可視復帰時に 1 回だけ再 fetch する（バックグラウンド時のポーリング停止）。
- `compositeKey = {worktreeId}::{cliToolId}` の変化時に `requestId` を bump し、output / prompt をクリアして `attaching` 状態へ戻す（fresh attach として扱う）。

### 13.3 per-split メッセージ履歴と namespace 分離

- **useSplitMessages** (`src/hooks/useSplitMessages.ts`, Issue #744): 各 split が `GET /api/worktrees/{worktreeId}/messages?cliTool={cliToolId}` を独立 fetch する（`SPLIT_MESSAGES_POLL_INTERVAL_MS = 5000`）。親の `state.messages` は activeCliTab に絞り込み済みのため、split A=Claude と split B=Codex の同時表示には流用できない。stale-guard は useTerminalPanePolling と同型。
- **makeHistoryNamespace** (`src/lib/terminal-highlight.ts`, Issue #744): `CSS.highlights` は name をキーとするグローバル Map であり、複数の HistoryPane が同一 namespace（`HISTORY_SEARCH_NAMESPACE`）を使うと検索ハイライトが相互に上書きされる。`makeHistoryNamespace(splitIndex)` が split index サフィックス付きの namespace（`history-search-{idx}` 等）を返し、各 split が別レジストリキーでハイライトを保持して衝突を回避する。`applyHistoryHighlights` 等は namespace 引数を省略すると従来の共有 namespace を採用するため、Mobile / 単一ペインの呼び出しは無変更（後方互換）。

### 13.4 Mobile 経路との差分

- Mobile は `MobileTerminalTab` が `useTerminalPanePolling` を**単一インスタンス**のみ所有し、terminal タブ表示時にだけマウントする（activeCliTab に対応する 1 CLI のみポーリング）。
- Issue #736 で terminal reducer slice を撤去し、PC / Mobile とも `useTerminalPanePolling` から output を取得するようになった。PC は split 数（最大 3）ぶんを**並列**起動する点が Mobile との差分である。

### 13.5 データフロー図

```mermaid
graph TD
    Splits["useTerminalSplits<br/>(splits / widths / focusedSplitIndex を所有)"]
    Container["TerminalSplitContainer<br/>(renderPane で各 split を委譲)"]
    P0["TerminalSplitPaneContent[0]<br/>cliTool=claude"]
    P1["TerminalSplitPaneContent[1]<br/>cliTool=codex"]
    Poll0["useTerminalPanePolling"]
    Msg0["useSplitMessages"]
    Poll1["useTerminalPanePolling"]
    API0["/current-output?cliTool=claude"]
    API0b["/messages?cliTool=claude"]
    API1["/current-output?cliTool=codex"]

    Splits --> Container
    Container --> P0
    Container --> P1
    P0 --> Poll0 --> API0
    P0 --> Msg0 --> API0b
    P1 --> Poll1 --> API1
```

> **補足**: History ペインの表示 / 幅は MVP では全 split 共通の `useHistoryPaneState` を参照する（per-split 独立の開閉・幅は将来の拡張余地）。

⸻

## 14. 実装上の制約と罠

テストや型検査では見えず、実サーバ・実ペインでだけ表に出る制約をまとめる。個々のモジュールの詳細は [module-reference.md](./module-reference.md) を見る。

### 14.1 server.ts の import

- `server.ts` の top-level の静的 import に内部モジュールのグラフを足さない。`tsx server.ts`（`npm run dev`・E2E の webServer）で Next の AsyncLocalStorage の bootstrap より先に app-render 側が読まれ、middleware をコンパイルする**最初のリクエスト**で `Invariant: AsyncLocalStorage accessed in runtime where it is not available` により落ちる
- 起動時処理が重い依存を引くときは、呼び出し点で `await import()` する（`app.prepare()` の後なので bootstrap を乱さない）。`runSkillStartupReconciliation`・`initSessionNamespace`・`resolveWorktreeAliasRedirect` が使う `worktree-redirect` などがこの形で、各所に「静的 import に戻さない」コメントがある。小さな処理は import せずインラインで書く（`x-cm-raw-url` の付け替えがこの形）
- unit / integration / build / lint はこの経路を通らないので緑のまま。"Ready" まで起動しただけでも再現せず、`curl /` などリクエストを 1 本送って初めて落ちる。`server.ts` を触る PR の E2E 失敗は flaky と決めつけない

### 14.2 dist/server に入るコードと ESM-only 依存

- `server.ts` から import 連鎖でたどれる `src/lib/**`（例: `polling/response-poller` → `response-checker` → `push/push-sender`）は `tsconfig.server.json` で **CommonJS として `dist/server`** に出力され、`npm start` はそれを実行する
- そのため ESM-only のパッケージ（`next-intl` など）を import できない。`require(esm)` は Node 22.12 以降で、`engines` が許す 22.0〜22.11 では `ERR_REQUIRE_ESM` でサーバ全体が起動しない（CI の最新 22.x では緑のまま通る）
- 背景処理（poller から送る push 通知など）はリクエストスコープも持たないので、`next-intl/server` の `getTranslations` も使えない。文言は `locales/<lang>/*.json` を静的 import し、`{param}` を自前で置換する（`push-sender.ts`・`model-change-push-notifier.ts`）。JSON は `resolveJsonModule: true` で `dist/server/locales/` へ出力され、それが配布物に入る（リポジトリ直下の `locales/` は `package.json` の `files` に無い）
- あるモジュールが連鎖上にあるかは、`npm run build:server` 後に `dist/server/src/lib/<mod>` の有無で確かめる

### 14.3 route handler に届く URL

- App Router の route handler が受け取る `request.url` は、**クエリ文字列だけ Next.js が `URLSearchParams` で再シリアライズ済み**（`?q=a%20b` → `?q=a+b`、`?bare` → `?bare=`）。パスは受信したバイトのまま届く
- クエリのバイト一致が要るとき（署名つき URL を上流へ渡す `/proxy/` など）は、`server.ts` の `requestHandler` が `handle()` の前に生の `req.url` を `x-cm-raw-url` に入れ、route handler が読み戻す（`PROXY_RAW_URL_HEADER`、`src/lib/proxy/`）。ヘッダは全リクエストで先に無条件 `delete` して偽装を防ぎ、上流へは送らない
- `server.ts` で `/proxy/` を横取りして Next を迂回しない。`src/middleware.ts` の認証・IP 制限と `next.config.js` のセキュリティヘッダが外れる
- 自前で `Request` を組み立てる unit test はこの正規化を通らない。バイト一致は実サーバでしか確かめられない

### 14.4 i18n（next-intl）

- 辞書はリポジトリ直下の `locales/{en,ja}/<namespace>.json`（`src/` の外）で、`src/i18n.ts` が読み込む。ロケールは `src/config/i18n-config.ts`（`SUPPORTED_LOCALES` / `DEFAULT_LOCALE = 'en'`）で、cookie → Accept-Language → 既定の順に決まる
- UI 文言はコンポーネントや定数に直書きせず、`en` と `ja` の両方に同じキーを足して `useTranslations(ns)` で引く
- `tests/setup.ts` は `next-intl` をグローバルにモックし、`t('a.b')` は訳さず `'<ns>.a.b'` を返す（`{name}` の置換だけ行う）。実辞書にキーが無くてもコンポーネントテストは緑になるので、キーの有無と EN/JA の揃いは実 JSON を読む `tests/unit/i18n/*-keys.test.ts` で守る。文言を足したら対応する keys テストも更新する
- 表示文言そのものを確かめるテストは `tests/helpers/real-intl.ts` の `createRealIntlMock()` をテストファイル側の `vi.mock('next-intl', …)` で使う（未知キーは throw）
- モックの `useTranslations` は呼ぶたびに新しい関数を返す（実物は安定参照）。`t` を `useCallback` / `useEffect` の依存に入れると、テストでだけ effect が毎レンダ走る。マウント時の副作用は `worktreeId` など実際のトリガで key する

### 14.5 プロンプトの読み手

- 同じ tmux フレームを 4 者が読み、同じ結論を出す必要がある: status（`detectSessionStatus`。`/current-output`・チャット面・`wait`）、response poller（保存される `prompt` 行と push）、`/prompt-response`（PromptPanel / MobilePromptSheet の Submit）、Auto-Yes poller（`detectAndRespondToPrompt`）
- 汎用の `detectPrompt` を直接呼んでよいファイルは `tests/unit/guards/prompt-detector-single-entry-2368.test.ts` が固定している。poller 側は `detectPromptOnCleanFrame`（`polling/response-checker.ts`）を、`/prompt-response`・`/respond`（`respond/screen-at-send.ts`）・status API の `promptAnswerable` は `assessPromptAnswerability`（`polling/auto-yes-dialog-gate.ts`）を通す。ツール専用のダイアログ読み取りを足すときはこの入口に足し、直呼びを増やさない
- Auto-Yes の応答判定は `detectSessionStatus` の分類（`claude_selection_list` などの先取り）を通らない。CLI のオーバーレイを status 側で選択リストに分類しても UI の表示が直るだけで、Auto-Yes の誤応答は止まらない。止めるにはプロンプト読み取り（`detectMultipleChoicePrompt` など）の側で `isPrompt: false` にする
- `/prompt-response` は送信前に `captureSessionOutputFresh` で読み直して判定し、読めなければ何も送らず `prompt_no_longer_active` を返す（UI には何も出ず、ダイアログが残るだけに見える）。読み手を変えたら、実機の確認は API を直接叩くだけでなく UI の Submit でも行う

### 14.6 status のキャプチャキャッシュ

- `GET /api/worktrees` などの status（`isProcessing` / `isSessionRunning`）は `src/lib/tmux/tmux-capture-cache.ts` のキャッシュ（`CACHE_TTL_MS = 5000`）越しの `capture-pane` から求める（`worktree-status-helper.ts` → `captureSessionOutput`）。キャッシュを通らないのは `captureSessionOutputFresh` だけ
- 採取は要求に引かれて起きる。TTL（5 秒）の内の再要求は前の採取をそのまま返し（`getOrFetchCapture` → `getCachedCapture`）、期限を過ぎたエントリは捨てられて、**次の要求が来たときに**採り直す（自分で採り直すタイマーは無い）。要求の周期はクライアントのポーリング（`useWorktreesCache` の `setInterval`。間隔は稼働中のセッションの有無で変わる）などで決まる
- そのため、採取と採取の間に始まって終わる遷移は**見逃しうる**。採取の間隔はおよそ「TTL と要求の周期の長いほう」なので、見逃しは TTL と取得の周期の両方で決まる。取得の周期を TTL より短くしても採取の間隔は TTL より縮まらず、TTL より長い周期なら周期のほうが効く。いつも見えないわけではなく、採取が遷移の最中に当たれば現れる。デモやテストで観測させたい状態は、TTL と取得の周期の長いほうより十分長く保つ
- `detectSessionStatus` を直接呼ぶと running なのに UI が変わらないときは、検出器より先にこのキャッシュの窓を疑う

⸻