[English](../en/user-guide/cmate-schedules-guide.md)

# CMATEスケジュール機能ガイド

CMATE.mdファイルを使った定期実行スケジュールの設定・管理ガイドです。

---

## 概要

CMATEスケジュール機能は、worktreeルートに配置した`CMATE.md`ファイルのSchedulesセクションにcron式を定義することで、`claude -p`（または`codex exec`、`gemini -p`、`vibe-local -p`、`gh copilot -p`、`agy -p`、`opencode run`）を自動実行する機能です。

**動作フロー:**

```
CMATE.md に Schedules テーブルを記述
  ↓
CommandMate が60秒間隔で CMATE.md を読み込み
  ↓
cron式に一致したタイミングで claude -p を自動実行
  ↓
実行結果を Execution Logs に記録
```

---

## CMATE.mdの作成方法

### ファイルの配置場所

`CMATE.md`はworktreeのルートディレクトリに配置します。

```
your-project/          ← worktreeルート
├── CMATE.md           ← ここに配置
├── src/
├── package.json
└── ...
```

### UIからの作成

1. サイドバーでworktreeを選択
2. **CMATE** タブをクリック
3. **CMATEボタン** をクリックすると、テンプレート付きの`CMATE.md`が作成されます

---

## Schedulesテーブルの書き方

`CMATE.md`内に`## Schedules`セクションを作成し、Markdownテーブル形式で定義します。

### テーブル構造

```markdown
## Schedules

| Name | Cron | Message | CLI Tool | Enabled | Permission |
|------|------|---------|----------|---------|------------|
| daily-review | 0 9 * * * | コードの変更点をレビューしてください | claude | true | acceptEdits |
```

### カラム説明

| カラム | 必須 | 説明 | デフォルト値 |
|--------|------|------|-------------|
| **Name** | はい | スケジュール名。1〜100文字。英数字・日本語・ハイフン・スペースが使用可能 | - |
| **Cron** | はい | cron式（5〜6フィールド）。実行タイミングを指定 | - |
| **Message** | はい | `claude -p`に送信するプロンプト。最大10,000文字 | - |
| **CLI Tool** | いいえ | 使用するCLIツール（`claude` / `codex` / `gemini` / `vibe-local` / `opencode` / `copilot` / `antigravity` / `command-code` / `opencode-v2`。正本は `src/lib/cli-tools/types.ts` の `CLI_TOOL_IDS`）。**`--model <model-name>` を書けるのは copilot と opencode と opencode-v2 のみ**で、他のツールに書くと構文エラーとして行ごとスキップされる。opencode と opencode-v2 は `--agent` / `--variant` / `--continue` / `--title` も書ける（Issue #2044 / #2982。opencode-v2 の `--variant` は `--model` と一緒のときだけ） | `claude` |
| **Enabled** | いいえ | スケジュールの有効/無効（`true` / `false`） | `true` |
| **Permission** | いいえ | 実行時の許可レベル。下記のPermission一覧を参照 | ツール別のデフォルト値 |

### Cron式クイックリファレンス

| パターン | 説明 |
|---------|------|
| `0 * * * *` | 毎時0分 |
| `0 9 * * *` | 毎日9:00 |
| `0 9 * * 1-5` | 平日9:00 |
| `0 18 * * 5` | 毎週金曜18:00 |
| `0 2 * * *` | 毎日2:00 |
| `0 0 1 * *` | 毎月1日0:00 |
| `*/30 * * * *` | 30分ごと |

cron式は5フィールド（分 時 日 月 曜日）または6フィールド（秒 分 時 日 月 曜日）に対応しています。

---

## Permission一覧

### claude（--permission-mode）

| 値 | 説明 |
|----|------|
| `default` | デフォルトの権限。ファイル変更時に確認を求める |
| `acceptEdits` | ファイル編集を自動で許可（**デフォルト**） |
| `plan` | 計画モード。コード変更を行わない |
| `dontAsk` | 全ての許可を自動で承認 |
| `bypassPermissions` | 全ての権限チェックをスキップ |

### codex（--sandbox）

| 値 | 説明 |
|----|------|
| `read-only` | 読み取りのみ。ファイル変更不可 |
| `workspace-write` | ワークスペース内のファイル変更を許可（**デフォルト**） |
| `danger-full-access` | 全てのファイルへのフルアクセス |

### gemini

パーミッション設定なし。Permission列は無視されます（値を書くとバリデーションエラーになります）。

### copilot（--allow-all-tools / --yolo）

| 値 | 説明 |
|----|------|
| `allow-all-tools` | 全てのツール使用を許可（**デフォルト**） |
| `yolo` | 全てのツール使用を許可し、ユーザー確認を一切バイパスする |

> **Warning:** `yolo`はユーザー確認を一切バイパスする最大権限モードです。スケジュール実行（無人バッチ）と組み合わせた場合、ファイルシステムへの無制限な書き込みや任意のコマンド実行が人的チェックなしに行われるリスクがあります。

#### copilotのモデル指定

CLI Tool列で `copilot --model <model-name>` と記述すると、スケジュール実行時に指定モデルを使用します。

```markdown
| copilot-task | 0 9 * * * | コードを分析してください | copilot --model claude-opus-4.6 | true | allow-all-tools |
```

モデル名は英数字・ハイフン・ドット・スラッシュ・コロンが使用可能で、先頭は英数字である必要があります（先頭 `-` は CLI オプションと紛れるため拒否）。**`--model` を書けるのは CLI Tool 列では copilot と opencode と opencode-v2 の 3 つだけ**で、他のツールに書いた場合は「無視される」のではなく**構文エラーになり、その行がスケジュールごとスキップされます**（`parseCliToolColumn` の `TOOLS_WITH_MODEL_SUPPORT`）。vibe-local のモデルは worktree の Agent 設定（DB）で決まります。antigravity の `--model` は表示名に空白を含むため CLI Tool 列では扱えず、`commandmate send --model` 側の担当です。

### antigravity（--dangerously-skip-permissions）

| 値 | 説明 |
|----|------|
| `--dangerously-skip-permissions` | ツール使用を自動承認（**デフォルト**。他の値は指定できません） |

> **Warning:** 無人バッチであるスケジュール実行では、これが唯一の許可値である点に注意してください。

### opencode-v2（--auto）

`opencode-v2`（OpenCode V2、実行ファイル `opencode2`。無ければ `--version` が v2 を返す `opencode`）は
`opencode2 run --standalone --format json [--auto] -- <message>` で実行されます（Issue #2974）。
NDJSON の出力から最後のメッセージの本文を取り出して実行記録に残します。

| 値 | 説明 |
|----|------|
| `default` | フラグを付けない（**デフォルト**）。OpenCode の `permission` 設定で `ask` のルールに当たると自動で拒否され、実行は **exit 1 で失敗として記録** される |
| `auto` | `--auto` を付ける。明示的に `deny` されていない権限要求（`ask` を含む）を自動で承認する |

- 実測（OpenCode V2 2.0.18）: `permission` 設定が無ければ書き込みは確認なしで通ります。`ask` のルールがあると
  stderr に `permission requested: edit (…); auto-rejecting` が出て exit 1 になり、実行記録には
  「`auto` にすれば無人で承認される」旨の Reason が残ります。「成功したのに何も変わっていない」にはなりません。
- **`deny` はサンドボックスではありません**: `edit: deny` / `write: deny` にしても、`shell` ツール経由で
  ファイルを書けてしまうことを実測で確認しています。`auto` と組み合わせるときは特に注意してください。
- **画面で「常に許可」と答えた操作は、同じリポジトリのすべての worktree のスケジュールで許可済みになります。**
  OpenCode は同じリポジトリの worktree を 1 つの project として扱い、「常に許可」をそこに保存するためです。
  そのため Permission 既定（`default`）でも、どこかの worktree で常に許可した操作は `ask` で止まらず通ります
  （実測: このリポジトリの project に `edit *` の常に許可が残っていて edit の `ask` は素通りし、許可の残っていない
  bash の `ask` は失敗として記録された。Issue #2979 の UAT）。
- `--standalone` は常に付けます。付けないと `opencode2 run` は利用者のバックグラウンドサービス
  （`opencode serve --service`）に接続し、無ければ起動して残します。`--standalone` なら実行ごとに専用の
  サーバーを立て、終了後にプロセスは残りません。
- 実行はスケジュールを置いた worktree で行われ、その worktree の `opencode.json`・`AGENTS.md` が読まれます。
  OpenCode V2 は作業ディレクトリではなく環境変数 `PWD` からプロジェクトを決めるため、子プロセスの `PWD` を
  worktree に合わせて起動します（Issue #2979。それ以前はサーバーを起動したディレクトリで動いていました）。

#### opencode-v2 の実行オプション（Issue #2982）

CLI Tool 列には v1 と同じ書き方で実行オプションを書けます。

```
opencode-v2 [--model <provider/model> [--variant <name>]] [--agent <name>] [--continue] [--title <text>]
```

| 列に書くもの | `opencode2 run` に渡る引数 |
|---|---|
| `--model <provider/model>`（`-m` も可） | `-m <provider/model>` |
| `--model <provider/model> --variant <name>` | `-m <provider/model>#<name>` |
| `--agent <name>` | `--agent <name>` |
| `--continue`（`-c` も可） | `-c` |
| `--title <text>`（空白を含むなら `"…"` で囲む） | `--title <text>` |

- **`--variant` は `--model` と一緒のときだけ書けます。** `opencode2 run` には `--variant` フラグが無く
  （2.0.18 で `Unrecognized flag`、exit 1）、variant は `-m provider/model#variant` の形でモデルに付けて
  渡すためです。モデル無しの `--variant` は黙って捨てずに構文エラーとし、その行はスキップされます
  （画面・API から作る場合も保存前にエラーになります）。v1（`opencode`）はモデル無しの `--variant` も書けます。
- `--model` の値に `#` を直接書くことはできません（モデル名として不正な文字）。variant は `--variant` で書きます。
- 値の検証（使える文字・長さ）は v1 と同じです。スケジュール編集画面でも OpenCode V2 を選ぶと
  Model / Agent / Variant / Title / Continue の欄が出ます。

```markdown
| nightly-v2 | 0 2 * * * | 依存関係の更新を確認してください | opencode-v2 | true | default |
| review-v2 | 0 3 * * * | 今日の差分をレビューしてください | opencode-v2 --model anthropic/claude-sonnet-4-5 --agent plan | true | default |
| deep-v2 | 0 4 * * * | 依存関係の脆弱性を調べてください | opencode-v2 --model anthropic/claude-sonnet-4-5 --variant high --title "nightly deps" | true | auto |
```

### command-code（--yolo / --permission-mode）

| 値 | 説明 |
|----|------|
| `yolo` | `--yolo`（= `--dangerously-skip-permissions`）で起動する（**デフォルト**）。**書き込み系ツールが使えるのはこの値だけ** |
| `default` | `--permission-mode default`。読み取り専用（下の Warning 参照） |
| `standard` | `--permission-mode standard`。読み取り専用 |
| `plan` | `--permission-mode plan`。読み取り専用 |
| `auto-accept` | `--permission-mode auto-accept`。読み取り専用 |
| `dont-ask` | `--permission-mode dont-ask`。読み取り専用 |

> **Warning:** スケジュール実行が使う print モード（`commandcode -p`）では、`--yolo` 以外で起動すると
> `edit_file` / `write_file` / `shell_command` / `monitor_command` / `kill_shell` の 5 ツールが
> ブロックされます。`--permission-mode` はこのゲートに一切効かないため、**5 種のモード値はどれも
> 読み取り専用になります**。しかもブロックはランを落とさず exit 0 / `subtype:"success"` で終わるので、
> 実行ログ上は成功したまま成果物がゼロになります（Command Code 1.53.0 バンドル実測、Issue #2454）。
> ファイルを書かせたいスケジュールでは `yolo` のままにしてください。

> **Note:** `yolo` は CommandMate の Permission 列だけの値で、`--permission-mode` の 6 番目の値では
> ありません。copilot 列の `yolo` と同じく**フラグ名**を書く形です。`--permission-mode` が受理する
> 5 種は `commandcode --help`（3 種のみ表示）ではなく同梱バンドルの
> `.choices(["default","standard","plan","auto-accept","dont-ask"])` を実測したものです（Issue #2250）。
> Permission 列を空にすると `yolo` が使われます。

> **Note:** `--yolo` は万能ではありません。worktree の `.commandcode/settings.json` で
> `permissions.disableBypass` が真になっていると `--yolo` 自体が無効化され、上の Warning と同じ
> 読み取り専用状態に戻ります。`permissions.deny` は `--yolo` を付けても効き、拒否されたツール呼び出しは
> exit 4 でランを終わらせます。

> **Note:** print モードでは以下のツールが withheld（そもそも提供されない）です:
> `ask_user_question` / `enter_plan_mode` / `exit_plan_mode` / `plan_review` / `todo_write` /
> `cron_create` / `cron_list` / `cron_delete` / `taste`。対話を要求するツールと TUI 専用ツールなので、
> メッセージ側でこれらを前提にした指示を書かないでください。

### opencode

パーミッション設定なし。**Permission 列に値を書くとバリデーションエラーになります**（Issue #1914）。
それ以前は Claude の `--permission-mode` の値（`acceptEdits` など）がそのまま通ってしまい、
opencode に存在しないオプションとして扱われていました。

> **Note:** opencode に「許可レベル」の語彙が無いという意味で、フラグが 1 つも無いわけではありません。
> `opencode run` には真偽値の `--auto`（"auto-approve permissions that are not explicitly denied"、
> opencode 1.18.21 の `--help` で実測）がありますが、これは claude の `--permission-mode` や
> codex の `--sandbox` のような**段階**ではなく、CommandMate は現在これを渡していません。

#### opencodeのモデル指定

CLI Tool 列で `opencode --model <provider/model>` と記述すると、スケジュール実行時に
`opencode run -m <provider/model> <message>` で起動します。

```markdown
| oc-task | 0 9 * * * | コードを分析してください | opencode --model ollama/qwen3:8b | true | |
```

値は **`provider/model` 形式**です（`opencode run --help` の `-m, --model` が
"model to use in the format of provider/model" と明記。opencode 1.18.21 で実測）。
CommandMate は値を**そのまま渡します** — Issue #1914 以前のコードは `ollama/` を前置していましたが、
その分岐は到達不能で（当時の `resolveModelOption()`、現在の `resolveScheduleExecuteOptions()` が
opencode に対して常に `undefined` を返していた）、
Ollama 以外のプロバイダを指定する手段が無く、`ollama/anthropic/…` のように二重化する形でした。
モデル名の書式が誤っている場合、opencode 側は不透明なエラーで終了します
（実測: 存在しない provider と裸のモデル名は同じ `UnknownError` になり区別できないため、
CommandMate は書式を推測して拒否することはしません）。実行結果は Execution Log で確認してください。

#### opencode の run オプション（Issue #2044）

CLI Tool 列は `opencode` と `opencode-v2` に限り**フラグの並び**を受け付けます（`TOOLS_WITH_RUN_OPTIONS`、Issue #2982）。
フラグの並びの外で `<tool> --model <name>` の 3 トークンを受け付けるのは、`TOOLS_WITH_MODEL_SUPPORT` のうち `copilot` だけです。
残りのツールは追加の指定を書けません（`TOOLS_WITH_MODEL_SUPPORT`）。

| フラグ | opencode 側 | 例 |
|--------|-------------|-----|
| `--model` / `-m` | `-m <provider/model>` | `--model github-copilot/claude-sonnet-4.6` |
| `--agent` | `--agent <name>` | `--agent plan` |
| `--variant` | `--variant <name>`（provider ごとの reasoning effort） | `--variant high` |
| `--continue` / `-c` | `-c`（直近セッションを継続） | `--continue` |
| `--title` | `--title <text>`（セッション名） | `--title "夜間レビュー"` |

```markdown
| nightly | 0 3 * * * | 今日の差分をレビューして | opencode --agent plan --variant high | true | |
```

- 順序は自由ですが、**同じフラグを 2 回書くとその行はスキップされます**（どちらの値か決められないため）。
- 値を伴うフラグの直後に別のフラグが来る書き方（`--agent --title x`）もエラーです。
- 空白を含む `--title` は `"…"` または `'…'` で囲みます。`|` は表を壊すため使えません。
- `--agent` / `--variant` は英数字と `.` `_` `-` のみ（先頭は英数字）。`/` や `:` は使えません。
- opencode 1.18.22 で `--agent plan --variant high --title …` がセッションに反映されることを
  実測済みです（`docs/design/opencode-server-live-verification.md` §15.4）。

> **スケジュール実行まで配線済みです（Issue #2044）**。`executeSchedule()` は
> `resolveScheduleExecuteOptions()` 経由で CLI Tool 列の内容を解決するので、ここに書いた
> フラグはそのまま `opencode run` の引数になります。vibe-local のモデル（worktree の Agent 設定＝DB）は
> 従来どおり別経路で解決され、他のツールの起動引数も変わりません。
> 経路の固定は `tests/integration/schedule-opencode-run-options-2044.test.ts`、
> 設計上の理由は `docs/design/opencode-server-live-verification.md` §15.7 を参照してください。

上の `--variant` と `opencode run` に渡る引数の話は v1（`opencode`）のもので、v2（`opencode-v2`）は
[opencode-v2 の実行オプション](#opencode-v2-の実行オプションissue-2982) を見てください。

> **Note:** `commandmate report generate --tool` に opencode が入りました（Issue #2044）。
> `SUMMARY_ALLOWED_TOOLS` は claude / codex / copilot / antigravity / opencode / opencode-v2 で、既定は `claude` のままです。

### vibe-local

パーミッション設定なし。Permission列は無視されます。`-y`フラグで自動承認されます。

> **Note:** vibe-localのモデルは、worktreeのAgent設定で選択したOllamaモデルが使用されます。

---

## 実用例

### 日次コードレビュー

```markdown
| daily-review | 0 9 * * 1-5 | 昨日のコミットをレビューして、改善点があれば報告してください | claude | true | acceptEdits |
```

平日の朝9時にコード変更のレビューを自動実行します。

### 定期テスト実行

```markdown
| nightly-test | 0 2 * * * | npm run test:unit を実行して結果をまとめてください | claude | true | plan |
```

毎日深夜2時にテストを実行し、結果をレポートします。`plan`モードでコード変更は行いません。

### ステータスチェック

```markdown
| hourly-status | 0 * * * * | git status を確認して問題があれば報告してください | claude | true | default |
```

毎時0分にリポジトリのステータスを確認します。

---

## UIでの確認方法

### スケジュール一覧

1. サイドバーでworktreeを選択
2. **CMATE** タブをクリック
3. **Schedules** セクションに定義済みスケジュールが一覧表示されます

### 実行ログの確認

1. **CMATE** タブの **Execution Logs** セクションを確認
2. 各ログエントリをクリックして展開すると、以下の詳細が表示されます：
   - **Message**: 送信したプロンプト
   - **Response**: CLIツールからの応答

---

## バリデーション

CMATE.mdの内容はCommandMateが自動的にバリデーションします。

### バリデーションのタイミング

- CMATEボタンの再クリック時
- CommandMateの60秒間隔のポーリング時

### バリデーション項目

| 項目 | ルール |
|------|--------|
| Name | 1〜100文字、英数字・日本語・ハイフン・スペースのみ |
| Cron | 5〜6フィールドの有効なcron式 |
| Message | 空でないこと。最大10,000文字 |
| CLI Tool | `claude`、`codex`、`gemini`、`vibe-local`、`opencode`、`copilot`、`antigravity`、`command-code`、`opencode-v2` のいずれか（正本は `src/lib/cli-tools/types.ts` の `CLI_TOOL_IDS`）。`--model <model-name>` を書けるのは copilot・opencode・opencode-v2 のみ。`--agent` / `--variant` / `--continue` / `--title` は opencode・opencode-v2 のみで、opencode-v2 の `--variant` は `--model` と一緒のときだけ |
| Permission | ツールごとの許可値一覧に一致すること |

無効なエントリは警告ログとともにスキップされます。他の有効なエントリは正常に処理されます。

---

## トラブルシューティング

### スケジュールが実行されない

- **Enabledを確認**: `false`に設定されていないか確認してください
- **Cron式を確認**: 正しいフォーマット（5〜6フィールド）で記述されているか確認してください
- **CMATE.mdの配置場所**: worktreeのルートディレクトリに配置されているか確認してください
- **CommandMateの起動状態**: サーバーが起動中であることを確認してください

### CMATE.mdが読めないとき

- 権限の誤りなどで読めない間は、最後に読めたスケジュールが動き続けます（サーバーのログに毎分 `schedule:sync-failed` が出ます）
- 止めるには、読めるように戻してから Enabled を `false` にするか、CMATE.md を削除してください

### Permissionの確認メッセージが表示される

- Permission列を明示的に設定してください
- claudeの場合、`acceptEdits`以上の権限が必要な操作を行うプロンプトには適切なPermissionを設定してください

### Name変更時の挙動

- スケジュール名を変更すると、新しいスケジュールとして認識されます
- 古い名前のスケジュールは自動的に停止されます

### 同時実行について

- 同一スケジュールの同時実行は防止されています（前回の実行が完了するまで次の実行はスキップされます）
- 全worktree合計で最大100スケジュールまで登録可能です

---

## CLIからの参照

```bash
commandmate docs --section cmate-schedules
```

このコマンドで、このガイドの内容をターミナルから参照できます。

---

## 関連ドキュメント

- [クイックスタートガイド](./quick-start.md) - 5分で始める開発フロー
- [コマンド利用ガイド](./commands-guide.md) - コマンドの詳細
- [Webアプリガイド](./webapp-guide.md) - WebアプリのUI操作
- [ワークフロー例](./workflow-examples.md) - 実践的な使用例
