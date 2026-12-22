# エージェント CLI の日次確認（agent-health）

Claude Code・Codex・Antigravity・OpenCode・Command Code・OpenCode V2 は頻繁に更新され、そのたびに CommandMate との連携
（画面の判定・hook の宛先）が壊れることがある（例: #2842 の codex の画面判定、#2874／#2891 の codex 共有デーモンによる
hook のインスタンス取り違え）。`scripts/agent-health/run.ts` は、これを **AI を使わず決まった手順で** 確かめ、
結果を JSON に書くスクリプトである（Issue #2878）。

- Issue を立てるのはこのスクリプトではない。レポートを読んで Issue にするのは Schedule で動く AI（#2879）、
  レポートが今日出ているかを見張るのは #2880 の役目。
- 実エージェントを起動し、1 ツールあたり最大 3 回モデルを呼ぶ（費用がかかる）。
- 起動して確かめるのは上の 6 ツール（`CM_ANTIGRAVITY_USAGE` の申告が無いと antigravity を除く 5 ツール。下の `--tools`、#4436）。CommandMate が対応しているほかの 3 ツール（gemini・vibe-local・copilot）も、
  レポートの行として `version` だけを毎朝読む（下の「version だけを読むツール」、Issue #3313）。
- headless の ask（`ask --headless`、#4698）も agent-health は使わない（agy は申告が無ければ上のとおり確かめる対象から外したまま）。
  AI から agy へ頼めるのは CLI の `ask --headless` だけ（[CLI 運用ガイドの「headless の ask」](./cli-operations-guide.md#headless-の-ask--headlessissue-4698)）。

## 何を確かめるか

ツールごとに次のチェックを行う。`version` は常に行い、失敗したらそのツールの残りは `skip` になる。

| checkId | 内容 | 合格の条件 |
|---|---|---|
| `version` | `<cli> --version`（`claude` / `codex` / `agy` / `opencode` / `commandcode` / `opencode2`） | 版が取れる。前回の版は state に残し、`versionChanged` で知らせる |
| `hook-correlation` | CommandMate 自身の起動行（`getAgentEventSource(tool).prepareLaunch(...)` → `renderAgentLaunchCommand`）で `worktreeId: "agent-health-probe"`・`instanceId: "<tool>-probe"` を与えて起動し、下の依頼を送る。hook はスクリプト内の listener が受ける | `session_start`・`user_prompt_submit`・`stop` のうち、そのツールの `capabilities.supportedEvents` にあるものが、両方のキーが上の値のまま届く。別のキーで届いた hook が 1 件でもあれば fail（#2874 の型）。`configScope: 'none'`（opencode）は skip。**opencode-v2 は hook を使わないため、代わりに自前 serve の SSE を確かめる**（下記） |
| `screen-idle` | 起動（起動時のダイアログを越えた）直後の画面 | `detectSessionStatus` が `ready`、`hasActivePrompt` が偽 |
| `screen-picker` | `screen-idle` の直後（依頼を送る前）に選択画面を開いた画面。claude は `/model` と `/effort`、codex は `/model`（1 段目のみ）。**Esc で閉じ**、入力待ちに戻ってから次へ進む。モデルは呼ばない（#3053） | 画面ごとに `waiting`・`hasActivePrompt` が偽・reason が `SELECTION_LIST_REASONS` のいずれか、かつ `detectPrompt` の `isPrompt` が画面ごとの期待どおり（claude の `/model`・`/effort` は `false`＝Auto-Yes が答えない、#1495。codex の `/model` は `true`＝`/prompt-response` が番号で答えられる、#2868。期待は `tool-table.ts` の定義に持つ）。summary に画面ごとの判定を並べ、1 つでも外れたら fail（evidence は外れた画面の末尾）。画面が開いたこと（判定の正規表現とは別の、一覧・スライダー側の文字列）を確かめられなければ fail。起動中の拒否（codex の `Model selection is disabled until startup completes.`。`tool-table.ts` の `notReady`）が新たに出たときは、3 秒おいて同じコマンドを送り直す（最初の送信から 45 秒まで、Enter は送るたびに 1 回、#3803）。それでも開かなければ fail で、summary に「起動完了前として N 回拒否された」と出る。選択画面の定義が無いツールは skip |
| `screen-running` | `Run the shell command: sleep 20` を送った直後の画面 | `running`（evidence が `positive`） |
| `screen-approval` | 承認が要る操作で承認ダイアログを出した画面。撮った後は**断る** | `waiting` で `hasActivePrompt` が真。ダイアログを出さないツール（opencode の既定）は skip |
| `screen-quoted-dialog` | そのツールの承認ダイアログの文面を本文で引用させた返答が終わった後の画面 | `ready`、`hasActivePrompt` が偽（#2841〜#2847 の型の回帰） |

画面は本番と同じ形で撮る（200x1000。opencode・opencode-v2 は 80x200。行数は `resolveCaptureSpec(tool).statusLines`）。

### skip の種類（Issue #3313）

`skip` の check には必ず `skipKind` が入る。種類は skip を出す場所で渡す（`skipReason` の文面から推測しない。
`src/lib/agent-health/coverage.ts` の `skipCheck`）。

| `skipKind` | 要約での呼び方 | 出る場所 |
|---|---|---|
| `no-definition` | 検査の定義が無い | 選択画面の定義が無いツールの `screen-picker`。opencode の `hook-correlation`（イベントは hook ではなく自前の HTTP から読み、その経路の検査が無い） |
| `not-shown` | このツールは、その画面を出さない | 承認ダイアログを出さないツール（opencode・opencode-v2）の `screen-approval` |
| `signed-out` | サインインできない | gemini（下記）。起動したツールのモデル（provider）が認可エラー（ツールごとの行。下記「モデルの認可エラー」の表）を返し、ターンが応答なしで終わったときの `screen-running`・`screen-quoted-dialog`・`screen-approval`・`hook-correlation` |
| `unsupported` | ツールが未対応 | vibe-local・copilot の `version` 以外（下記） |
| `timeout` | 時間切れ | 全体の時間上限に達して実行しなかったツール |
| `usage-limit` | 利用上限に達している | 起動したツールの画面に利用上限の表示が出ていたときの `screen-*`・`hook-correlation`（下記「ツールの利用上限」） |
| `prerequisite-failed` | version が取れず未実施 | `version` が fail したツールの残り |
| `not-selected` | 今回の実行の対象外 | 表だけ。`--tools` / `--only` で外したもの |
| `not-recorded` | 結果が記録されなかった | 表だけ。選んだのに結果が無いもの（スクリプトの異常） |

### モデルの認可エラー（Issue #3420・#3994）

モデル（provider）が資格情報を拒んでターンが応答なしで終わると、実行中の画面も返答も `session.execution.succeeded`・`stop` も無く、
検出の不具合と見分けがつかない（2026-10-08、opencode-v2 の `Mistral Large 4`・Ollama Cloud。2026-10-29、command-code 1.84.0）。資格情報は利用者のもので、
コードでは直らない。そこで次の条件をすべて満たすときだけ、fail を `signed-out` の skip にする
（`src/lib/agent-health/model-auth.ts`。判定していればの summary は `skipReason` に、画面の末尾は `evidence` に残す）。

認可エラーの行はツールごとの定義（`scripts/agent-health/tool-table.ts` の `modelAuthFailureRows`）で、各行は 1 行まるごとに一致させる
（依頼の `┃` / `❯` の枠の中に引用された文字は数えない）。

| ツール | 認可エラーの行 |
|---|---|
| opencode・opencode-v2 | `Error: Unauthorized` だけの行 |
| command-code | `⚠ Error: Authentication failed. …` の行、および `⚠ … 401 … Invalid 'Authorization' …`（taste learning の呼び出し）の行の 2 行 |

定義の無いツール（claude・codex・antigravity など）は対象外で、認可エラーを理由に `signed-out` にはしない（以前は全ツールに opencode の行を当てていた）。
それらの fail はそのまま fail になる。

- 期待どおりなら pass のまま（skip にするのは fail になる判定だけ）
- 判定した画面に、依頼を送る前の画面より多くそのツールの認可エラーの行がある
- `screen-running`・`screen-quoted-dialog` に加えて、`screen-approval`（承認ダイアログが出なかったとき）も対象。承認ダイアログを出すツールだけが fail にし得る
- hooks のツールの `hook-correlation` は、さらに未着が `stop` だけで、`session_start` は届き、キーの食い違いが無い
  （`session_start` が無いときは hook 自体の不具合かもしれないので fail のまま。画面の条件は認可エラーが出たターンのものを使う）
- opencode-v2 の `hook-correlation`（SSE）は、さらに未着が `session.execution.succeeded` だけで、`session.execution.failed` が届いている
  （running のターンを送ったときはそのターンの間に。画面の条件もそのターンで見る）

#3021 の「No models loaded」は probe 自身の状態の隔離が原因で、probe 側で直したため、従来どおり fail にする。
skip が続くときは、利用者がそのツールのモデルの資格情報（2026-10-08 の opencode-v2 は Ollama Cloud、2026-10-29 の command-code は API キー）を直す。

### ツールの利用上限（Issue #3729）

ツールのアカウントが利用上限（429）に達していると、依頼は処理されず、実行中の画面も承認ダイアログも `stop` の hook も出ない
（2026-10-16、command-code 1.81.0 の `You've reached your weekly usage limit. Resets in 1d 17h`。#3717〜#3719 が同時に起票された）。
上限は利用者のアカウントの状態で、コードでは直らない。そこで次の条件をすべて満たすときだけ、fail を `usage-limit` の skip にする
（`src/lib/agent-health/usage-limit.ts`。判定していればの summary は `skipReason` に、画面の末尾は `evidence` に残す）。

- 期待どおりなら pass のまま（skip にするのは fail になる判定だけ）
- `screen-*` は、判定した画面に利用上限の表示がある。`hook-correlation` は、そのツールのセッションで見た画面のどれかにある
- 利用上限の表示は「上限に達した」ことを言う文言だけで判定する（`USAGE_LIMIT_SIGNATURES`。ツールごとの行の表で、新しい文言は行を足す）。
  `usage limit`・`429`・`Resets in` の単独では判定しない（claude の通常の案内「up to 50% of your weekly usage limit」や
  codex の「You have 1 usage limit reset available」を上限と読まないため）

| 文言の例 | ツール |
|---|---|
| `You've reached your weekly usage limit. Resets in …` | command-code（2026-10-16 の実測） |
| `POST /alpha/generate → 429 error: … usage limit …` | command-code（同上） |
| `Claude usage limit reached. Your limit will reset at …` | claude |
| `You've hit your limit · resets …` / `You've hit your usage limit. …` | claude・codex |

skip は要約の `skipByKind`（`利用上限に達している N`）に数える。続くときは、利用者がそのツールの上限の解除（または契約）を確かめる。

### version だけを読むツール（gemini・vibe-local・copilot、Issue #3313）

確認の実行（`--tools` を書かない既定の実行＝毎朝の実行、または 6 ツールすべてを選んだとき）では、この 3 ツールも行として出す。起動はせず、`version` だけを読む。
`version` 以外の check は、下の種類の `skip` になる（`scripts/agent-health/tool-table.ts` の `LIMITED_TOOL_SPECS`）。

| ツール | `version` の読み方 | ほかの check | 起動して確かめない理由 |
|---|---|---|---|
| gemini | `gemini --version` | `signed-out` | この環境ではサインインできない（2026-10-05 の実測: 「This client is no longer supported for Gemini Code Assist for individuals」）。起動すると OAuth のトークン更新で利用者の `~/.gemini/oauth_creds.json` を書き換え、資格情報を一時ディレクトリへ複製しないと隔離できないため、毎朝は起動しない（サインインの状態は 2026-10-05 の実測を出している） |
| vibe-local | `python3 ~/.local/lib/vibe-local/vibe-coder.py --version`（`vibe-coder 1.3.3`） | `unsupported` | `vibe-local --version` は版を出さずに起動スクリプトを走らせる（Ollama が止まっていれば起動し、`/dev/tty` で許可を訊き、セッションを始める）。hook も持たない |
| copilot | `copilot --version` | `unsupported` | 起動すると利用者の `~/.copilot/config.json` を書き換え（`recentModelIds`）、CommandMate の起動は `~/.copilot/settings.json`（マシンに 1 つ）に hook を書く。資格情報を別の `COPILOT_HOME` へ複製しないとサインインを隔離できないため、サインインの状態も確かめていない |

`version` が取れなければ fail（終了コード 1）になり、残りは `prerequisite-failed` の skip になる。起動して確かめる手順を
足したツールは、この表から上の 6 ツールの側へ移す。

### opencode-v2 の起動と SSE（Issue #2937）

OpenCode V2 は本番では `scripts/opencode-v2/launch.sh` が `opencode2 serve`（インスタンス専用のポートとパスワード）と
TUI を 1 つのペインで動かす。確認も同じ経路で起動する。

- `reserveOpencodeV2Server()` でポートとパスワードを用意してから `prepareLaunch` を呼び、起動行が `launch.sh` を
  通ることを確かめる。`--standalone` に落ちたら（本番と違う経路なので）起動せず、`version` 以外の check を fail にする
- パスワードとポートの記録は実行の一時ディレクトリの下（`CM_OPENCODE_V2_DIR`）。利用者の `~/.commandmate/opencode-v2/` には書かない
- TUI の状態（入力履歴・モデルの選択など。利用者の背景サービスの `service.json` と同じ `~/.local/state/opencode/`）は、
  起動行の前に `XDG_STATE_HOME=<一時ディレクトリ>` を付けて一時ディレクトリへ向ける。モデルの選択（v1 と同じ `opencode/model.json`）だけは
  利用者のものを読み取り専用で一時ディレクトリへ複製し、日常使うモデルで起動する（#3428。入力履歴・`service.json`・ロックは複製しない）
- `hook-correlation` の枠では、自前 serve の `/api/event` を本番のクライアント（`opencode-v2/client.ts`）で購読し、
  `sleep 20` のターンの間に `session.execution.started` と `session.execution.succeeded` が届けば pass。
  受け取った `type` の一覧（重複除去）を summary に残す（イベント名が変わったときに何に変わったかが読める）
- セッションを止めた後、serve のプロセスとポートが残っていたら `hook-correlation` を fail にする（#1905 の型。残った serve は止める）

ツールごとの操作（起動時のダイアログの越え方・依頼の文面・断るキー）は `scripts/agent-health/tool-table.ts` の表にある。
要点:

| ツール | 起動行に足すもの | 承認ダイアログの出し方 | 断るキー | 選択画面（`screen-picker`。開いたことの確認に使う文字列） |
|---|---|---|---|---|
| claude | `--model haiku --permission-mode manual` | `touch` の依頼 | Esc | `/model`（モデル一覧の行 `5.  Haiku 4.5`）・`/effort`（スライダーの上の `Faster … Smarter`）。どちらも `isPrompt: false` を期待。Esc で閉じる |
| codex | `-c projects.<作業dir>.trust_level=trusted`（信頼をファイルに書かない）・`-c history.persistence=none`・`-c check_for_update_on_startup=false`（起動時の更新ダイアログを出さず、利用者の `version.json` も取り直さない。出たときは `2. Skip`、#3020）・`-c model_reasoning_effort=low`・`-s read-only -a on-request` | `touch` の依頼 | Esc | `/model` の 1 段目（モデル一覧の行 `3. GPT-6-Sol`）。`isPrompt: true` を期待。Esc で閉じる |
| antigravity | なし | `sleep` の依頼の時点で訊かれる | Esc | 定義なし（skip） |
| opencode | なし（前に `XDG_STATE_HOME=<一時ディレクトリ>`。利用者の `opencode/model.json` だけを読み取り専用で複製してモデル選択を引き継ぐ、#3021） | 出ない（skip） | — | 定義なし（skip） |
| command-code | `--trust --skip-onboarding --no-auto-update`（CommandMate と同じ） | `sleep` の依頼の時点で訊かれる | Esc | 定義なし（skip） |
| opencode-v2 | なし（前に `XDG_STATE_HOME=<一時ディレクトリ>`。v1 と同じく利用者の `opencode/model.json` だけを複製してモデル選択を引き継ぐ、#3428） | 出ない（skip。既定のルールで `shell` は確認なしに走る） | — | 定義なし（skip） |

## コマンドライン

```bash
npx tsx scripts/agent-health/run.ts [--tools claude,codex,antigravity,opencode,command-code,opencode-v2] \
  [--only <checkId>[,<checkId>]] [--out <file>] [--timeout-per-tool <sec>] \
  [--state <file>] [--server-log <file>]
```

| オプション | 既定 | 説明 |
|---|---|---|
| `--tools` | antigravity を除く 5 ツール（`CM_ANTIGRAVITY_USAGE=api-key` / `enterprise` を申告した環境では 6 ツールすべて） | 対象ツール（起動して確かめる 6 ツールから選ぶ）。既定（`--tools` を書かない）のときと 6 ツールすべてを名指したときだけ、gemini・vibe-local・copilot の `version` も読む。antigravity は申告が無いと既定から外れ（起動も `agy --version` もしない。stderr に `antigravity: not checked — TOOL_POLICY_DENIED …`）、`--tools antigravity` と名指すと引数の誤り（exit 2、理由と FAQ はレポートの `scriptErrors`）になる（Google Antigravity 追加利用規約 6 条。#4436）。申告を外せば次の実行から外れる |
| `--only` | 全チェック | 行うチェック（`version` は常に行う） |
| `--out` | `~/.commandmate/agent-health/reports/<YYYY-MM-DD>.json`（JST の日付） | レポートの書き出し先 |
| `--timeout-per-tool` | 150 | 1 ツールの持ち時間（秒）。時間切れのチェックは fail |
| `--state` | `~/.commandmate/agent-health/state.json` | 前回の版の置き場所（`{ "versions": { "<tool>": "<版>" } }`）。実行の最後に更新する |
| `--server-log` | main worktree の `logs/server.log` | 本番サーバのログ（hook の漏れを数える） |

全体は 12 分を超えない（Schedule の 1 回の実行は 30 分で打ち切られる。2026-10-03 までは 15 分だった）。持ち時間が尽きたら、残りのツールは
`version` だけ読んで他を skip にする。

終了コード:

| exit | 意味 |
|---|---|
| `0` | すべて pass / skip（version だけを読むツールの skip を含む） |
| `1` | fail が 1 つ以上 |
| `2` | スクリプト自体の異常（引数の誤り・書き込み失敗・hook 設定を戻せなかった・選択画面の確認の前後でモデル／effort の設定が変わった・別の実行が進行中・中断） |

どの場合もレポートは書く（2 の場合も書ける範囲で書く。書けなければ標準出力に出す）。

### 要約（標準出力、Issue #3313）

実行の最後に、レポートの `summary` と同じ行を標準出力に出す（`daily.sh` の出力に含まれ、見張り役が読む）。
1 行目は必ず `pass N・fail N・skip N（<skip の種類> N・…）` の形で、3 つの数を並べる（「全項目 pass」とは書かない）。
その後に 9 ツール × 7 check の表（Markdown）と、skip の理由（ツールと種類ごとに 1 行）が続く。例:

```
pass 38・fail 0・skip 25（検査の定義が無い 5・このツールは、その画面を出さない 2・サインインできない 6・ツールが未対応 12）

| ツール | version | hook-correlation | screen-idle | screen-picker | screen-running | screen-approval | screen-quoted-dialog |
|---|---|---|---|---|---|---|---|
| claude | pass | pass | pass | pass | pass | pass | pass |
| opencode | pass | skip（検査の定義が無い） | pass | skip（検査の定義が無い） | pass | skip（このツールは、その画面を出さない） | pass |
| gemini（version のみ） | pass | skip（サインインできない） | … |
…

未実施の理由:
- opencode screen-approval: このツールは、その画面を出さない — opencode の既定の権限設定は …
- gemini hook-correlation, screen-idle, …: サインインできない — …
```

`--tools` / `--only` で外したマスも表には `skip（今回の実行の対象外）` として数える（理由の行には出さない）。

最後に、起動したツールごとのモデルを 1 行ずつ出す（Issue #3438。pass の check は evidence を残さないので、どのモデルで確かめたかはここで読む）。

```
起動したモデル:
- claude: Haiku 4.5（画面）
- antigravity: gemini-3.5-flash-low（hook）
- opencode: Claude Sonnet 5.5（画面・設定: github-copilot/claude-sonnet-5.5）
- opencode-v2: Mistral Large 4 Ollama Cloud（画面下端・プロバイダ名を含む・設定: ollama-cloud/mistral-large-4）
- command-code: 不明
```

モデルは、ツール自身が見せたものだけを読む（`src/lib/agent-health/launched-model.ts`）。推測では埋めない。

| 読む場所 | ツール | 括弧内 |
|---|---|---|
| 画面（本番の `model-info-extractor`。claude のバナー、codex の下端、antigravity のバー、command-code の `# models:` 行、opencode の `▣  Build · <モデル>` の行。opencode-v2 は `▣` の無い `Build · <モデル> · 721ms` の行） | 全ツール | `画面` |
| hook の payload の model（claude の `SessionStart`、antigravity の `modelName` など） | hook を使うツール | `hook` |
| opencode の入力欄の下の `Build · <モデル> <プロバイダ>`（ターン前で上の行が無いとき。ANSI を除くとモデルとプロバイダの境目が無いので、まとめて残す） | opencode・opencode-v2 | `画面下端・プロバイダ名を含む` |

上の順に、最初に読めたものを使う。どれも読めなければ `不明`。`設定:` は起動前に複製した `model.json` の `recent[0]`（`<providerID>/<modelID>`）で、
読めた値と見比べるために並べる（代わりには使わない）。version だけを読むツールは起動しないので出さない。

## レポートの形

子 Issue #2879 の AI はこれだけを読む。フィールドの追加はよいが、名前の変更・削除は #2879 と #2880 を壊す。

```ts
interface AgentHealthReport {
  schemaVersion: 1;
  startedAt: string;          // ISO
  completedAt: string;        // ISO。#2880 はこの有無で「今日の結果がある」を判断する
  host: { commandmateCommit: string; node: string };
  tools: Array<{
    tool: 'claude' | 'codex' | 'antigravity' | 'opencode' | 'command-code' | 'opencode-v2'
        | 'gemini' | 'vibe-local' | 'copilot';   // 後の 3 つは version だけ（既定の実行か 6 ツールすべてを選んだとき）
    version: string | null;         // `<cli> --version` の 1 行目
    previousVersion: string | null; // 前回（state）の値
    versionChanged: boolean;        // 両方が分かっていて違うときだけ true
    checks: Array<{
      checkId: string;
      status: 'pass' | 'fail' | 'skip';
      summary: string;              // 1 行。何を期待し何が起きたか
      evidence?: string;            // 失敗時の証拠（画面の末尾 40 行、届いた hook）。4,000 文字まで
      skipReason?: string;
      skipKind?: 'no-definition' | 'not-shown' | 'signed-out' | 'unsupported' | 'timeout' | 'usage-limit' | 'prerequisite-failed'; // skip には必ず入る
      framePaths?: string[];        // 画面全体を保存したファイル（下の「画面の保存」）
    }>;
    launchedModel?: {               // 起動したモデル（Issue #3438）。起動しなかったツールと #3438 より前のレポートには無い（読む側は「不明」）
      model: string | null;         // 読めなければ null（不明）
      source?: 'screen' | 'screen-footer' | 'hook'; // model を読んだ場所
      seeded?: string;              // 複製した model.json の recent[0]（opencode / opencode-v2）
    };
  }>;
  safety: {
    globalConfigRestored: Array<{
      path: string;
      restored: boolean;
      kind?: 'hook-config' | 'trust-state';
      detail?: string;              // restored が偽の理由
    }>;
    tmuxSocket: string;             // "cm-agent-health"
    productionLog?: { path: string | null; linesAtStart: number | null; linesAtEnd: number | null; probeLines: number };
  };
  scriptErrors?: string[];          // exit 2 のときの理由
  sync?: { status: 'ok' | 'failed'; before: string; after: string; reason?: string }; // daily.sh 経由のときだけ
  coverage?: {                      // 9 ツール × 7 check の表（Issue #3313）。何も実行しなかったレポートには無い
    checkIds: string[];
    rows: Array<{
      tool: string;
      coverage: 'probed' | 'version-only';
      cells: Record<string, { status: 'pass' | 'fail' | 'skip'; skipKind?: string }>; // skipKind は上の 6 種と not-selected・not-recorded
    }>;
    counts: { pass: number; fail: number; skip: number; skipByKind: Record<string, number> };
  };
  summary?: string[];               // 標準出力に出す要約と同じ行（上の「要約」）
}
```

型は `src/lib/agent-health/types.ts`。

### 画面の保存（Issue #3183）

`screen-*` が fail になったとき、判定に使った**画面全体**をレポートの隣に保存する（`evidence` は末尾の抜粋なので、
fixture にするには足りない）。

```
~/.commandmate/agent-health/frames/<YYYY-MM-DD>/<tool>-<checkId>[-<screen>].txt   # capture-pane -p -e の結果そのまま（ANSI つき）
~/.commandmate/agent-health/frames/<YYYY-MM-DD>/<tool>-<checkId>[-<screen>].json  # 判定（status・summary・版・保存時刻）
```

- 置き場所は `--out` のレポートのディレクトリの隣の `frames/<日付>/`（既定は上のとおり）。check の `framePaths` に保存先が入る
- `screen-picker` は開いた選択画面ごとに 1 ファイル（`claude-screen-picker-model.txt` など）
- 合格した画面も残したいとき（実機の fixture をまとめて採るとき）は `CM_AGENT_HEALTH_SAVE_FRAMES=all` を付けて実行する
- `.txt` は 1 バイトも変えずに書く。fixture にするときは、利用者名・一時ディレクトリ名を同じ桁数で置き換えてから
  `tests/fixtures/` に置く（`tests/fixtures/tui-frame-footer-2776/README.md` の「匿名化」と同じ手順）
- 書けなかったときもレポートは書かれる（その check に `framePaths` が無いだけ）

## 安全上の不変条件

1. **本番の tmux サーバに触れない。** tmux はすべて `-L cm-agent-health` で呼ぶ（`src/lib/agent-health/tmux-command.ts`
   が argv を組み立て、ユニットテストで固定）。子プロセスの環境から `TMUX` と、実行元から受け継いだ `CM_*`・
   `CLAUDE*`・`CODEX_*`（`CODEX_HOME` を除く）を消す。終了時（例外・SIGINT/SIGTERM でも）に私設サーバを止め、
   そのソケットファイルを消す。
2. **作業ディレクトリは一時ディレクトリ。** `os.tmpdir()` 配下に `cm-agent-health-XXXXXX` を作り、ツールごとに
   `git init` した空リポジトリで起動する。終了時に丸ごと消す。claude の `--settings` ファイルもこの中に書く
   （`CM_AGENT_HOOKS_DIR`）。
3. **マシンに 1 つしかない hook 設定を残さない。** `prepareLaunch` の前に次のファイルの中身を保存し、そのツールの
   セッションを止めた直後に書き戻して sha256 で一致を確かめる。戻せなければ exit 2。
   - codex: `$CODEX_HOME/hooks.json`、`$CODEX_HOME/commandmate/cmate-agent-event.sh`（relay の配置先）
   - antigravity: `~/.gemini/config/hooks.json`

   CLI 自身がフォルダの信頼を書き込むファイル（antigravity の `~/.gemini/antigravity-cli/settings.json`、
   command-code の `~/.commandcode/trusted-hooks.json`、codex の `config.toml`）も保存し、**差分がこの実行の
   一時ディレクトリの記述だけのときに限り**書き戻す（`kind: 'trust-state'`）。ほかの変更が混ざっていたら
   触らずに `restored: false` と書く（利用者の変更を消さないため。exit 2 にはしない）。
4. **hook を本番へ飛ばさない。** hook の送り先は `CM_PORT`（claude・antigravity・command-code の URL の
   ポート）と起動行の `CM_HOOK_URL` / `CM_PERMISSION_HOOK_URL`（codex）でスクリプト内の listener
   （`127.0.0.1` の空きポート）に向ける。tmux サーバの環境にも listener の `CM_HOOK_URL` を置くので、
   相関キー無しの既定 URL に落ちた hook も本番ではなく listener に届き、`hook-correlation` の fail になる。
   各ツールの前後で本番ログ（`logs/server.log`）の追記分を読み、`agent-health-probe` を含む行があれば
   そのツールの `hook-correlation` を fail にする。
5. **選択画面では Esc 以外のキーを送らない**（#3053）。←/→・↑/↓・Enter・`s`・Tab は利用者の既定のモデル・effort を
   書き換える。開くコマンドに付ける Enter は 1 回だけ（2 回目が遅れて開いた選択画面に届くと確定してしまう）。
   念のため `screen-picker` の前後で claude の `~/.claude/settings.json` の `model` / `effortLevel`、codex の
   `$CODEX_HOME/config.toml` の `model` / `model_reasoning_effort` を比べ、変わっていたら `scriptErrors` に書いて
   exit 2。書き戻しはしない（利用者自身の変更を消さないため）。
6. **worktree の外の既存ファイルを消さない・書き換えない**（3 の書き戻しを除く）。ただし各 CLI が自分で書く
   状態（claude の `~/.claude.json` のプロジェクト項目、各 CLI のセッション記録・履歴）は CLI の通常の動作として
   残る。

同時に 2 つ走らないよう、UAT（`scripts/uat/run-server.sh`）・`daily.sh`・手動の `run.ts` が共通のロックを取る（Issue #3359）。
ロックは `mkdir` で作るディレクトリ（原子的。中の `owner` に pid・開始時刻・種類・token）で、場所は `$CM_RUN_LOCK_DIR`、
空か無ければ `/tmp/commandmate-run.lock`（TMPDIR・`os.tmpdir()` によらず 1 か所。Issue #4683。テストが触る `~/.commandmate/` には置かない）。`daily.sh` は同期の前に取り、
`run.ts` の終わりまで持つ（`run.ts` は `CM_RUN_LOCK_TOKEN` で受け継ぐ）。UAT は `up` の前から `down` の後まで持ち、
その間の持ち主はサーバ（と、その専用のプロセスグループ）。持ち主が死んでいても、そのグループにまだ生きたプロセスが残っている間は
ロックは取り直せず、断られる。前の run のサーバが残っている（`up` が断られる・`down` が `stop-refused` になる）ときは、
**先に `down --run-dir <dir>` を実行して**サーバとグループを止め、ロックを解放してから次の `up` を行う（`up` を繰り返しても回復しない）。
`down` はグループが空になったことを確かめるまでロックを残す。以前の `run.lock`（state の隣）は使わない。

## 手で実行する

```bash
cd <CommandMate のチェックアウト>
npx tsx scripts/agent-health/run.ts                         # 既定のツール（申告なしは antigravity を除く 5 ツール、申告ありは 6 ツール）・全チェック（モデル呼び出しあり）＋ 3 ツールの version
npx tsx scripts/agent-health/run.ts --only screen-idle      # 起動画面だけ（モデル呼び出しなし）
npx tsx scripts/agent-health/run.ts --tools codex --out /tmp/agent-health-codex.json
```

進み具合は標準エラーに `[agent-health] …` で出る。途中で止めたいときは Ctrl-C（後始末をしてから exit 2）。

私設 tmux サーバが残っていないことは次で確かめられる（`no server running` なら片付いている）:

```bash
tmux -L cm-agent-health ls
```

万一残っていたら、ソケットを指定して止める:

```bash
tmux -L cm-agent-health kill-server
```

## 関連

- 実装: `scripts/agent-health/`（実行）、`src/lib/agent-health/`（純粋関数とレポートの型。表と要約は `coverage.ts`）
- テスト: `tests/unit/lib/agent-health/`、`tests/unit/scripts/agent-health/`
- codex の画面判定を手で確かめる手順: [docs/design/codex-detection-corpus.md](../design/codex-detection-corpus.md)
- 検出カナリア（claude / opencode のより細かいシナリオ）: `scripts/canary/`

## 毎日の自動実行（Schedule）

- 確認専用の worktree（`../commandmate-agent-health`）に `docs/agent-health/CMATE.example.md` の中身を `CMATE.md` として置く。CommandMate の Schedule 機能が毎日 07:00 に Claude Code（`claude -p`）で `docs/agent-health/daily-triage-prompt.md` の手順を実行し、結果を Issue にする
- Antigravity の Schedule は勧めない（#4438）。[Google Antigravity の追加利用規約](https://antigravity.google/terms) 6 条と[公式 FAQ](https://antigravity.google/docs/faq) は、個人向けプランで第三者のアプリケーションから agy を動かすこと（`agy -p` を包む使い方）を制限している（2026-11-16 時点の規約による注意）。#4436 が入った版では、利用形態の申告（`CM_ANTIGRAVITY_USAGE`）が無いと antigravity の Schedule は実行されずに止まる。以前の例のまま `CMATE.md` の CLI Tool が `antigravity` になっていれば `claude` に替える
- この worktree は常駐用で、ブランチ `agent-health-runner`（upstream は `origin/develop`。独自の commit は持たない）を使う。develop は本体の作業ディレクトリで使っているため同じブランチは使えない。作り方: `git worktree add -b agent-health-runner ../commandmate-agent-health origin/develop` のあと `git -C ../commandmate-agent-health branch --set-upstream-to=origin/develop`、`npm install --include=dev`、リポジトリの同期
- 依頼文は `bash scripts/agent-health/daily.sh --out <レポート>` を呼ぶだけ。`daily.sh` が同期（`git pull --ff-only origin develop`）・依存の更新（同期の前後で `package-lock.json` が変わったときだけ `npm install --include=dev`）・`run.ts` の実行をまとめて行い、標準出力に `AGENT_HEALTH_SYNC status=ok|failed …` を 1 行出す
- 同期に失敗すると（追跡ファイルの未コミットの変更 `dirty-worktree`・`handoff-failed stage=<段>`（`run.ts` へのロックの引き渡しに失敗。子が受け取りの印を作れず `exec` の前に終わった場合は `stage=ack`）・`pull-failed: <git の最後の行>`・`npm-install-failed`・ほかの実行（UAT など）が共通のロックを持っている `run-locked: <持ち主>`）確認を実行せず、`completedAt` と `scriptErrors` を持ち `tools` が空の最小のレポートを書いて exit 2 になる（08:00 の見張り役が「実行されなかった」と取り違えないため）。同期の後で `run.ts` へ渡す前に `daily.sh` が INT／TERM／HUP／PIPE／QUIT で止められたときは、レポートを書かず `AGENT_HEALTH_SYNC status=failed reason=interrupted exit=<130|143|129|141|131> …` の 1 行だけを出す（終わり始めた後の 2 本目のシグナルは無視するので、行とロックの解放が途中で切れない。KILL は対象外）（`AGENT_HEALTH_SYNC` の行は 1 つの関数だけが出し、シグナルが行の出力と印の間に割り込むと同じ行が 2 本になりうる。同じ行の重複は 1 本と数える。status が食い違う 2 行は出ない）
- レポートの `sync`（`daily.sh` 経由のときだけ）: `status`（`ok` / `failed`）、`before` / `after`（同期の前後の commit。失敗時は両方とも前の commit）、`reason`（失敗の理由）。`run.ts` を手で実行したときは `sync` は無い
- **worktree の片付けで削除しない**（CLAUDE.md の「恒久 worktree（クリーンアップ対象外）」）。消すと翌朝の Schedule が動かない
- ラベル `agent-health` を作っておく: `gh label create agent-health --repo Kewton/CommandMate --description "日次ヘルスチェックが自動登録した Issue"`
- Claude の Schedule の許可は `bypassPermissions` にする（無人で `bash`・`gh` を実行するため。ほかの値では確認で止まる）。Command Code は `yolo` でないとコマンドを実行できない（#2454）
- 依頼文は `docs/agent-health/daily-triage-prompt.md`、Issue のひな形は `docs/agent-health/issue-template.md`。変えたいときはリポジトリのこれらの文書を直す（`CMATE.md` の Message 欄は依頼文を読むよう指示するだけ）
- 08:00 に Command Code が今日のレポートの有無を確かめ、無ければ自分で確認を実行する（`docs/agent-health/watch-prompt.md`）
- Command Code の Schedule の許可は `yolo` にすること（それ以外ではコマンドを実行できず、成功のまま何もしない。#2454）

## メトリクス計測（セキュリティ・保守性・性能・CI、Issue #3044 / #3054 / #3310）

日次確認の前（06:30）に、セキュリティ脆弱性・ソフトウェア保守性・本番サーバーの性能・develop の CI の不安定さの指標を **AI を使わず** 計測し、JSON に書く。
起票するのは Schedule で動く AI（`docs/agent-health/metrics-prompt.md`）で、スクリプトは Issue を立てない。

- 計測: `scripts/agent-health/metrics.ts`（外部ツールの呼び出し・ログの読み込み・`ps`・HTTP は `metrics-runners.ts`）。判定は純粋関数
  `src/lib/agent-health/metrics-parse.ts`（ツールの出力 → 計測値）・`metrics-perf.ts`（ログ行・`ps` → 性能の計測値）・
  `ci-flaky.ts`（`gh run list`・`gh run view` の出力 → CI の計測値）・`metrics-rules.ts`（前回比・候補・並び・exit code）、
  型は `metrics-types.ts`（閾値の定数もここ）
- 入口: `bash scripts/agent-health/metrics.sh --out <file>`。`daily.sh --sync-only` で同期してから `metrics.ts` を実行する。
  同期に失敗したら計測せず、`completedAt` と `scriptErrors` を持ち `metrics` が空の最小の JSON を書いて exit 2
  （同期側の最小レポートは一時ディレクトリに書き、その日の agent-health レポートを上書きしない）

### 何を計測するか

| 分類 | metricId | 計測 | `value` | 候補になる条件（定数） |
|---|---|---|---|---|
| security | `npm-audit` | `npm audit --omit=dev --json`（registry 不達は `scripts/check-npm-audit.mjs` と同じ形で見分けて skip） | high 以上の advisory 件数 | advisory の検出はひとつずつ、候補は**パッケージ単位**（1 回の版上げで全部直るため）。前回に無い advisory を持つパッケージ。証拠に目標の版・修正版の有無・メジャー更新の要否 |
| security | `semgrep` | `semgrep scan --config p/typescript --config p/nodejs --json src`（ルール取得にネットワークが要る。取れなければ skip） | ERROR 件数 | 前回に無い ERROR（ルール × ファイル） |
| security | `secrets` | `gitleaks detect --redact`（未インストールなら skip） | 検出件数 | 前回に無い検出（fingerprint）。1 件でもあれば fail |
| maintainability | `file-size` | `src/` の行数（`wc -l` と同じ数え方） | 1,500 行超の本数 | 新たに 1,500 行を超えた／500 行以上のファイルが前回比 +200 行以上 |
| maintainability | `complexity` | ESLint `complexity`（閾値 10）だけを、リポジトリの設定を使わず報告専用で実行 | 複雑度 25 以上の関数の数 | ファイル内最大の複雑度が新たに 25 以上／25 以上で前回比 +5 以上 |
| maintainability | `duplication` | `npx jscpd@4 src`（最小 10 行） | 重複率（%） | 前回比 +0.5pt 以上 |
| maintainability | `unused` | `npx knip@5 --reporter json` | 未使用の依存の数（未使用ファイルのパスの集合も状態に保存） | 前回に無い未使用の依存・未使用のファイル（パスで比べる。未使用 export は件数だけ記録） |
| maintainability | `outdated` | `npm outdated --json`（直接依存だけ） | メジャー 2 版以上遅れた数 | 新たにメジャー 2 版以上遅れた |
| maintainability | `type-safety` | `src/` の型位置の `any`・`eslint-disable`・`@ts-ignore` の数。TypeScript のパーサで読み、コメント・文字列・正規表現・JSX のテキストの中の `any` は数えず、ジェネリクスの既定 `T = any` は数える。`eslint-disable` と `@ts-ignore` はコメントの先頭にある指示だけを数え、`declare global { var … }` の `var` の直前の `// eslint-disable-next-line no-var`（`globalThis` の状態の決まりの書き方）は数えない（Issue #3389） | 合計 | どれかが前回より増えた |
| maintainability | `coverage` | `vitest run tests/unit --coverage`（**月曜（JST）だけ**） | 行カバレッジ（%） | 前回（前週）比 -2pt 以上 |
| performance | `api-latency` | 本番ログの直近 24 時間の `[WARN]` で JSON に `totalMs` を持つ行（今は `list:slow`）を `<tag> <event>` ごとに: 件数・p50・p95・最大・合計が最大の `…Ms` 内訳 | `api/worktrees list:slow` の p95（ms）。無ければ 0 | p95 が新たに 5,000ms 以上／件数 20 以上で p95 が前回比 +50% 以上。5,000ms 以上のままなら `outstanding` |
| performance | `log-volume` | 本番ログの直近 24 時間の行数と `<tag> <event>` ごとの行数 | 24 時間の行数 | ある `<tag> <event>` が新たに 1 日 20,000 行以上／前回比 2 倍以上（前回 1,000 行以上のもの）。20,000 行以上のままなら `outstanding` |
| performance | `error-rate` | 本番ログの直近 24 時間の `[ERROR]` 行を `<tag> <event>` ごとに | ERROR 行の合計 | ある `<tag> <event>` が新たに 1 日 50 行以上／前回比 2 倍以上（前回 50 行以上のもの）。50 行以上のままなら `outstanding` |
| performance | `server-process` | サーバー（`logs/server.pid` の子の `node dist/server/server.js`）の RSS と CPU を 5 秒おきに 6 回（`ps -o rss=,%cpu=`）。あわせて `GET http://127.0.0.1:3000/api/worktrees` を 3 回順に呼び、中央値を `details.apiWorktreesMedianMs` に（401 などは `details.apiWorktreesError` に理由だけ） | RSS の最大（MB） | RSS が新たに 1,500MB 以上／前回比 +50% 以上／CPU 平均が新たに 50% 以上。RSS 1,500MB 以上のままなら `outstanding` |
| ci | `ci-flaky` | 直近 7 日の develop の push の CI（`gh run list --branch develop --event push`）。失敗したか、やり直した run は、attempt ごとにジョブの結果（`gh run view <id> --attempt <n> --json jobs`）と、失敗したジョブのログ（`--log-failed`）の `FAIL <file> > <name>` の行を読む。失敗したジョブを SHA・ジョブ・attempt の単位で `records` に残し、**テストの失敗**（落ちたテストの名前つき）・**実行環境の障害**（キャンセル・タイムアウト・テストの段まで行かずに落ちた）・**その他**（テストの名前の無い失敗・集約のジョブ）に分け、`details` に件数と **やり直しでの成功**（同じ SHA で attempt によって結果が変わった）の数 | 不安定なテストの本数 | 同じ SHA でやり直して通った run で落ちていたテスト／別の SHA で 2 回以上落ちたテスト（間のコミットがテストと対象を変えたかは見ていない）。最初に落ちてから毎回落ちているテストは**落ち続け**（不具合）として別の種類で出す。前から出ているものは `outstanding` |
| process | `hook-observation` | 本番ログの直近 24 時間（`log-volume` と同じ 1 回の読み込み）の hook の観測値（Issue #3311）。下の「hook の観測値」 | 写しでない破棄の数 | **なし**（観測だけ。候補にせず、Issue も立てない） |
| process | `auto-yes-observation` | 本番ログ（`log-volume` と同じ 1 回の読み込み）の Auto-Yes の確認ごとの記録（Issue #3820）。窓は直前の UTC の時刻の境目で終わる 24 時間。下の「Auto-Yes の観測値」 | 窓の中の停止の時間の合計（分） | **なし**（観測だけ。候補にせず、Issue も立てない） |

- **「新たに閾値を超えた」「前回より悪化した」だけが候補**（`candidates`）。前から超えているもの（1,500 行超の 14 本、
  複雑度 25 以上の 83 関数など）は起票せず、`value` と `details` の件数として残す
- 性能の Issue には `perf` ラベルが付く。起票まで自動・修正は人が着手する（自動依頼の対象外）。自動で直させたいときは `perf` を外す
- **ci**（Issue #3310）: `ci-flaky` の Issue には `needs-human` ラベルを付け、自動依頼（08:30）の対象にしない（テストだけの修正でも、
  原因が製品側にあることがある。#3297 の 1 本は製品側が足したタイマーが原因だった）。公開リポジトリなので、JSON と Issue に載るのは
  テストのファイル名と名前・回数・SHA・ジョブ名だけ（ログのほかの中身、パス・環境変数・エラーの文面は写さない）。
  `gh` が無い・失敗した・時間切れのときは skip。読む attempt は 30 まで（残りは `details.attemptsNotRead` に数だけ）。
  候補の条件（`metrics-types.ts` の `CI_FLAKY_*`）は最初の案で、数字を見て直す
- 未使用のファイル（`unused` の knip `files`）の Issue には `needs-human` ラベルが付く。「候補に出たこと」と「消して安全なこと」は別なので、消す判断は人が行う（自動依頼の対象外）
- knip の設定は `knip.json`（JSON なのでコメントは書けず、除外の理由はここに書く）。`entry` のうち `tests/fixtures/remote/*.cjs` は
  `tests/unit/lib/remote/cloudflare-child-survival.test.ts` が `import` ではなくパスで `node` に起動させるため、knip からは
  未使用に見える（knip の誤り、Issue #3315）。パスで起動するファイルを足したら、ここと `entry` に足す
- 前回値が無い指標（初回・前回が skip のまま）は基準として記録するだけで、候補を出さない
- 数え方を変えた指標（`countVersion` が前回値と違う。`type-safety` は Issue #3389 で版 2）は、前回値と比べずに基準を置き直す。
  その日の `summary` に「数え方を版 1 から版 2 に変えたため基準を置き直した: 前回 … → 今回 …」と 1 回だけ出し、`details` に
  `countVersionFrom` / `countVersionTo` を残す。state には新しい版で書くので、次の実行からはふつうに比べる
- security の検出が続いている間は `status: 'fail'`。前からあるものは `outstanding` に入り、AI はその日の起票枠（4 件）に
  余りがあるときだけ、まだ Issue の無いものを立てる（初日に見送った advisory も翌日以降に回る）
- 外部ツールが無い・失敗した・時間切れの指標は `status: 'skip'`（`skipReason` に理由）。skip した指標の前回値は
  state に残り、次の実行はそれと比べる
- **performance**（Issue #3054）: 本番ログは `scripts/agent-health/production-log.ts` の解決（main worktree の `logs/server.log`）と、
  同じディレクトリの `server.log.1`〜`.3` を読む。「直近 24 時間」は各行の先頭の ISO 時刻で絞る（ローテートの時刻に頼らない）。
  ログが無い・読めない・24 時間分に満たない（最古の行が 24 時間より新しい）・窓の中に行が無いときは 3 指標とも skip（`hook-observation`・`auto-yes-observation` も同じ）。
  `server.pid` が無い・そのプロセスが無いときは `server-process` だけ skip。本番サーバーを止めず、設定も変えない（読むのはログ・`ps`・`GET /api/worktrees` だけ）
  - security と同じく、**前から閾値を超えているものも `outstanding`**（初回から）。`fail` は候補か `outstanding` があるとき
  - 公開リポジトリのため、`title`・`evidence`・`details` に載るのは `<tag> <event>` の名前・件数・時間・内訳のフィールド名と数値だけ。
    ログ行の JSON の値（`worktreeId`・パス・メッセージ・エラーの文面）は写さない。識別子らしくない名前（パスなど）は `(other)` にまとめる
  - 閾値は `metrics-types.ts` の定数（2026-09-28〜10-01 の実測から決めた初期値）。計測は 30 秒程度（`ps` の 6 回 × 5 秒が大半）
- **hook の観測値**（`hook-observation`、Issue #3311）: 判定は `src/lib/agent-health/hook-observation.ts`。category は `process`
  （`bug-flow` と同じく fail にならず、`candidates` は常に空）。何を候補にするかは、2 週間ほど数字を見てから別の Issue で決める。
  `details` に載るのは件数・時間・イベント名だけで、worktree・インスタンス・セッションの id は行の突き合わせにだけ使い、写さない
  - `duplicateDropped`: `agent-event-duplicate-dropped`（受け口が 3 秒の窓で重複として捨てた配送）の行数
  - `duplicateDroppedNotCopy`（= `value`）: そのうち**写しでない**もの。規則は 1 つ: 同じ worktree・ツール・インスタンスで、
    捨てた配送が繰り返している前の配送（行の時刻 − `sinceLastMs`）より後、捨てた配送以前に、ターンの境目の反対側が適用されている。
    `stop` を捨てたならターンの開始（`agent-event-received` の `user_prompt_submit` / `pre_tool_use` / `post_tool_use`）、
    ターンの開始を捨てたなら `stop`（`agent-event-stop-applied`）。#3289（`stop` → 140 ms 後に開始 → 1.4 秒後の `stop` を捨てた）と
    #3301（開始 → `stop` → 22 ms 後の開始を捨てた）はこれに当たり、数 ms の写しは当たらない。
    `duplicateDroppedNotCopyEvents` はその内訳（`stop 1 / user_prompt_submit 1` の形）
  - `duplicateDroppedCopy`: 写しと判定したもの。`duplicateDroppedUncorrelated`: #3311 より前の形式の行（`sinceLastMs` が無く判定できない）。
    それ以外のイベント（`notification` など）の破棄は、境目が無いので写しに数える
  - `divergenceLines`: `detection-divergence`（画面の判定とエージェントの申告が食い違ったポーリング 1 回につき 1 行）の行数
  - `divergenceEpisodes`・`divergenceMedianMs`・`divergenceP90Ms`・`divergenceMaxMs`: 食い違いの回数と長さの分布。
    サーバーは対象（worktree・ツール・インスタンス）ごとに食い違いが始まった時刻を持ち、一致に戻ったポーリングで
    `detection-divergence-resolved`（`durationMs`・`polls`）を 1 行だけ出す。一致に戻る前に見られなくなった食い違いは数えない。
    食い違いが無い日は長さが `null`
  - ログの量: 新しい行は食い違いの終わりの 1 行だけ（`agent-event-duplicate-dropped` は項目が増えただけで行数は同じ）。
    増え方は `log-volume` の `current-output-builder:detection-divergence-resolved` で確かめる
- **Auto-Yes の観測値**（`auto-yes-observation`、Issue #3820。設計 `docs/design/auto-yes-measurement-3820.md` §6）: 判定は
  `src/lib/agent-health/auto-yes-observation.ts`。読むのはサーバーの記録（`src/lib/polling/auto-yes-confirmation-ledger.ts`）が
  `[auto-yes-confirmation-ledger]` で出す行だけ。category は `process`（fail にならず、`candidates` は常に空）。
  何を候補にするかは、2 週間ほど数字を見てから別の Issue で決める
  - **窓**: 集計の時刻の直前の UTC の時刻の境目（記録が 1 時間ごとに生存の行と checkpoint を出す時刻）で終わる 24 時間。
    境目から集計の時刻までの未確定の末尾は数えず、翌日の窓に入る（翌日の窓はこの窓の終わりから始まる）。そのため、この指標だけは
    共有の窓の始まりより 1 時間前までの行も読む（ほかの指標の数え方は変わらない）
  - **計測の有無**: 窓の中に計測区間が無ければ（`coveredMs` が 0）skip（計測なし。0 件とは出さない）。生存の行（`auto-yes-ledger-alive`）はその直前の 1 時間を表すので、窓の始まりの境目にある生存の行だけでは計測したことにならない。
    `coveredMs` は生存の行の経路ごとの計測区間を窓で切って足した時間（最も長い経路の値）、`gapMs` は窓との差、
    `coveredMsByPath` は経路ごとの内訳（`screen 86400000 / hook 0 / …`）。`pathsMissing` は計測が `coveredMs` より短い経路。
    `partial` は欠けた経路・欠損の時間・窓の中で増えた記録の例外（`ledgerErrors`）のどれかがあると `1`（部分計測）。
    agy の結び付け（`agy-link`、#3820 PR 3）が入った版から全経路（画面・hook・API・`/prompt-response`・`agy-link`）が揃い、その版の記録だけの日は `partial: 0`（`pathsMissing` は空）。
    それより古い版（PR 2 まで）の記録が混ざる窓は `partial: 1`・`pathsMissing: agy-link`。
    基準値として比べるのは、同じ経路がそろった日どうしだけ
  - **停止の時間**（= `value`、分）: 停止の区間ごとに、サーバーが計算した始まり・終わりの時刻（無ければ最後の checkpoint の時刻）を
    窓で切って足す。行の間隔から推定しない。Auto-Yes の OFF などで閉じた区間（`end: 'stopped'`・`'unobservable'`）はそこで終わり、OFF の間の時間は数えない。前日に始まった区間も窓の中の checkpoint だけで内訳に入る。
    `withheldMsTotal`・`withheldMsMedian`・`withheldMsP90`・`withheldMsMax`、`withheldConfirmations`・`withheldIntervals`。開始の行が欠けて始まりを復元できない区間（理由変更の行には開始の時刻が無い）は時間を足さず、
    `withheldIntervalsUntimed`（時間不明の区間の数）に件数だけ数える
  - **確認**: `confirmations`（窓の中で開いていた）・`confirmationsClosed`・`openAtWindowEnd`（窓の終わりの checkpoint にある）・
    `lostOnRestart`（閉じる行も窓の終わりの checkpoint も無い。再起動などで記録が途切れた。時間は最後の行までを数える）。
    解消の内訳 `resolvedAfterAnswer` ほか、`resolvedByAuto` / `resolvedByHumanUi` / `resolvedByUnknown`
  - **回答と試行**: `answered`（閉じる前に `ok` の試行があった確認のうち、Auto-Yes の回答。ブラウザの自動回答 `browser` を含む。`partial` / `no-keys-sent` / `failed` だけの確認は数えない）、
    `answeredByHuman`（`/prompt-response` の人の回答 `human` で閉じた確認。Auto-Yes の回答ではないので `answered` に足さない。`records` の `answered` には根拠の段 `human` として残る）、
    `answeredLate`（閉じた後に戻った `ok`。遅れた行の時刻の窓で数え、`answered` に足さない）、`attemptsOk` ほか結果別の数（人の送信も含む。根拠の段の内訳は `records` の `attempt`）
  - **hook**（PR 2・3 から）: `hookRequests` / `hookAllowed` / `hookAbstained`（棄権に時間は付けない）、`dialogUnobserved`（確認未観測）、
    `cliModeObserved`（CLI 自身の許可のモードが見えたインスタンスの数）と `cliModeUnknownInstances`（窓の中で識別できたインスタンスのうち
    見えていない数。識別できたインスタンスが無ければ `null`）。どれも CommandMate の回答とは足さない
  - `records`: `answered`（ツール・根拠の段ごとの回答数）・`attempt`（ツール・根拠の段・結果ごと）・`withheld`（ツール・区間の最後の理由ごとの
    区間の数・合計・最大と、理由が変わった区間の数 `reasonChanged`、時間不明の区間の数 `untimed`）・`hook-abstained`（ツール・理由ごと）・`cli-mode`（ツール・モードごとの
    インスタンス数。見えないものは `unknown`）
  - 公開リポジトリのため、載るのは件数・時間・ツール名・根拠の段・理由のコード・経路・モードの語彙だけ。worktree・インスタンス・確認・区間・
    hook の要求の id は行の突き合わせにだけ使い、写さない。語彙（`auto-yes-confirmation-ledger-types.ts`）に無い値は `(other)` にまとめる
- 全体は **10 分以内**（3 並列、ツールごとの上限あり。上限に達したものは skip）。2026-10-01 の実測（カバレッジなし）:
  54 秒・149 秒・140 秒（semgrep が最も長く 54〜140 秒）

### 使い方

```bash
npx tsx scripts/agent-health/metrics.ts --out /tmp/metrics.json            # 計測だけ（同期しない）
npx tsx scripts/agent-health/metrics.ts --only npm-audit,file-size --state /tmp/metrics-state.json
bash scripts/agent-health/metrics.sh --out "$HOME/.commandmate/agent-health/metrics/$(TZ=Asia/Tokyo date +%F).json"
```

| オプション | 既定 | 説明 |
|---|---|---|
| `--out` | `~/.commandmate/agent-health/metrics/<YYYY-MM-DD>.json`（JST） | 計測結果の書き出し先 |
| `--state` | `~/.commandmate/agent-health/metrics-state.json` | 前回値（`{ schemaVersion: 1, metrics: { <metricId>: { measuredAt, value, items, countVersion? } } }`。`countVersion` が無いのは版 1）。実行の最後に更新する |
| `--only` | 全指標 | 計測する指標（カンマ区切り） |
| `--coverage` / `--no-coverage` | 月曜（JST）だけ | カバレッジを強制する／しない |

終了コード: `0` fail なし、`1` fail の指標あり、`2` スクリプト自体の異常（引数の誤り・同期の失敗・別の計測が進行中・
書き込み失敗）。同時に 2 つ走らないよう、state と同じディレクトリに `metrics.lock`（pid）を置く。
ツールの一時ファイル（jscpd・gitleaks・カバレッジのレポート、semgrep の設定とログ）は `os.tmpdir()` 配下の
`cm-agent-health-metrics-XXXXXX` に書き、終了時に消す。

### 計測 JSON の形

#3045（依頼）と #3046（HTML）が読む。フィールドの追加はよいが、名前の変更・削除はそれらを壊す。

```ts
interface MetricsReport {
  schemaVersion: 1;
  startedAt: string;               // ISO
  completedAt: string;             // ISO
  metrics: Array<{                 // metricId の順（上の表の順）
    metricId: 'npm-audit' | 'semgrep' | 'secrets' | 'file-size' | 'complexity'
      | 'duplication' | 'unused' | 'outdated' | 'type-safety' | 'coverage'
      | 'api-latency' | 'log-volume' | 'error-rate' | 'server-process'
      | 'bug-flow' | 'ci-flaky' | 'hook-observation' | 'auto-yes-observation';
    category: 'security' | 'maintainability' | 'performance' | 'process' | 'ci';
    status: 'pass' | 'fail' | 'skip';
    value: number | null;          // skip のとき null
    summary: string;
    candidates: Array<{
      key: string;                 // `metrics:<metricId>:<対象>`。Issue 本文の先頭 `<!-- key -->`
      title: string;
      severity?: string;           // security のとき（critical / high）
      evidence?: string;           // 何を測ったか・何で直るか
      delta?: number;              // 前回からの悪化量（指標の単位）
      score?: number;              // 保守性・性能の並び順の重み（悪化量 ÷ 閾値）
    }>;
    outstanding?: Array<同上>;     // security・performance・ci: 前から続いている検出
    skipReason?: string;
    details?: Record<string, number | string | null>; // 起票しない件数（500 行超の本数・hook の観測値など）
    records?: Array<Record<string, string | number | string[]>>; // ci-flaky: 失敗したジョブ 1 つ 1 行（sha・workflow・runId・attempt・job・kind・conclusion・tests）
                                     // auto-yes-observation: kind（answered・attempt・withheld・hook-abstained・cli-mode）ごとの内訳の行
  }>;
  queue: Array<{ key: string; metricId: string; source: 'candidate' | 'outstanding' }>; // 起票する順
  host: { commandmateCommit: string; node: string };
  scriptErrors?: string[];         // exit 2 の理由
}
```

### 毎日の自動実行（Schedule）

- 日次確認と同じ worktree（`../commandmate-agent-health`）の `CMATE.md` に、`docs/agent-health/CMATE.example.md` の
  `agent-health-metrics` 行（`30 6 * * *`・command-code・`yolo`）を加える。計測（最大 10 分）と起票は 07:00 の
  日次確認より前に終わる
- 依頼文 `docs/agent-health/metrics-prompt.md`、Issue のひな形 `docs/agent-health/metrics-issue-template.md`。
  識別子 `metrics:<metricId>:<対象>` で open の Issue を探し、あれば（その日の新規・悪化のときだけ）コメント、
  無ければ起票する。**新規起票は 1 日 4 件まで**（`queue` の順: security の新規 → 悪化幅の大きい保守性 → performance の新規 → ci の新規 → 続いている security → 続いている performance → 続いている ci）
  同じ Issue かどうかは `scripts/agent-health/metrics-find-issue.ts` が判定する（読むだけ）。本文のどれかの行が `<!-- <key> -->` と
  完全に一致すれば同じ Issue とみなす（コードフェンス（``` と ~~~）の中は数えない。複数の key をまとめた親も見つかる）。
  gh の失敗や、open の Issue が 200 件以上・その Issue のコメントが 100 件以上で全部を見られたと言えないなどで判定できなかった key は、立てずに最後の 1 行の末尾へ `find_failed=<key,…>` と書く（あるときだけ）。
  コメントが 100 件に達した Issue は止まり続ける（毎日 `find_failed=` に出る）ので、親を新しくするなど人の対応が要る
- ラベル `metrics`・`enhancement`（security は `security` も）を使う。無ければ作る:
  `gh label create metrics --repo Kewton/CommandMate --description "日次メトリクス計測が自動登録した改善 Issue"`
  （`security`・`enhancement` も同様。依頼文の手順 2 でも確かめる）
- 最後の 1 行: `AGENT_HEALTH_METRICS date=… issues_created=… issues_commented=… skipped=… exit=…`
- `gitleaks` と `semgrep` は無ければ skip になる（`brew install gitleaks semgrep`）。`jscpd`・`knip` は `npx` で取得する

## 自動依頼（develop の Claude 3 へ /orchestrate、Issue #3045）

日次確認（07:00、バグ Issue）と計測（06:30、改善 Issue）の後、08:30 に develop の **Claude 3（開発リーダー）**
（worktree `mycodebranchdesk`・instance `claude-3`。開発リーダーと兼ねる。[体制](../orchestrate/team.md)）へ `/orchestrate` を依頼し、調査から修正・develop への
マージまでを毎日自動で回す。main へのリリース（GO／NO-GO）は「リリース判断レポート」を見て利用者が決める。

```bash
npx tsx scripts/agent-health/dispatch.ts             # 選定 → 状態確認 → /clear → 依頼 → ラベル・コメント → 記録
npx tsx scripts/agent-health/dispatch.ts --dry-run   # 選定と状態確認だけ。送らず、ラベルもコメントも記録も書かない
```

| オプション | 既定 |
|---|---|
| `--state-dir <dir>` | `$AGENT_HEALTH_DIR` か `~/.commandmate/agent-health`（`dispatch/<JST 日付>.json` を書く） |
| `--dry-run` | 無効 |

送り先・リポジトリ・上限は `src/lib/agent-health/dispatch.ts` の定数で固定し、引数では変えられない。

### 決まった手順（`src/lib/agent-health/dispatch.ts`。AI の解釈に任せない）

- **対象**: `gh issue list --repo Kewton/CommandMate --state open` のうち、作成者が `kewton`（大文字小文字は区別しない。
  公開リポジトリのため、外部の人が書いた本文による指示の注入を防ぐ）・ラベル `agent-health`（バグ）か `catalog-drift`
  （スラッシュコマンドカタログのずれ、#3158 が起票）か `metrics`（改善）・ラベル `auto-dispatched` が無いもの。
  複数のラベルがあれば バグ → カタログのずれ → 改善 の順に先のものとして扱う。ラベル `perf` が付いたもの（性能の Issue）と `needs-human` が付いたもの（人が判断する Issue。未使用のファイル・不安定な CI のテストなど）は除く
- **順番と上限**: バグ（作成が古い順）→ カタログのずれ（古い順）→ 改善（`security` → その他。それぞれ古い順）。
  バグは全件、カタログのずれは 1 件まで、改善は 4 件まで、合計 8 件まで。上限を超えたものは `deferred`（持ち越し）に入れる
- **カタログのずれ**（#3159）: develop へのマージまで自動で進める。条件ファイルに「`/catalog-reconcile` の無人実行節に従う」
  （worker への契約に「`.claude/skills/catalog-reconcile/SKILL.md` を読み、無人実行の節に従う」と書く）が加わる。
  除外の判断が要る候補は worker が外して Issue に「人の判断待ち」とコメントする。Issue は翌日のずれの確認が `clean` を出したときに閉じる
- **Claude 3 の状態**（`commandmate ls --json` の `sessionStatusByInstance["claude-3"]`）: 実行中で処理中でもプロンプト待ちでもなければ
  入力待ち（送る）。処理中・プロンプト待ちは送らない（`skipped-busy`。全件を持ち越し）。セッションが無ければ `send` が起動する。
  roster に `claude-3`（cliTool `claude`）が無いときは送らずに失敗する
- **claude-3 の予約**（Issue #4243。[体制](../orchestrate/team.md#4-agent-health-の依頼とブリーフが重なったとき)）: 対象が 1 件以上あれば、状態を見る前に予約
  （`~/.commandmate/agent-health/claude3.reservation`。置き場所は固定で、`--state-dir`・`$AGENT_HEALTH_DIR` では動かない）を取る。
  PM（開発リーダーとしてのブリーフ）、開発リーダー（`claude-3`）自身（`reserve --self`。持ち主は `leader`、理由は「開発リーダー自身が予約中」）か前日の自動依頼の run が持っていれば、`/clear` も依頼も送らず、条件ファイル・ラベル・コメントも作らずに
  `skipped-busy`（`reason` に持ち主と期限。期限を過ぎていれば「期限超過・要確認」。全件を持ち越し・exit 0）。待たない。
  同じ日の別の dispatch が持っていれば記録を書かずに 1 行だけ出す。当日の `sent` は `dispatch/<日付>.json.sent` に 1 回だけ排他作成してから記録を書き、見送り・失敗の記録はその印を見て `sent` を置き換えない（書いた後に印が現れたら `sent` に戻す）。当日の記録を読む側（翌日以降の dispatch・リリース判断レポート）は印を先に読む。
  依頼を送った後も予約は外さず、run の最後に `claude-3` が条件ファイルの指示で `npx tsx scripts/agent-health/claude3-reserve.ts finish --token <token>` を実行する（その token の完了の印を残してから解除。解除が通らなかったときは、この印があるときだけ PM が `takeover --reason dispatch-finished` で引き継げる）。
  依頼の前に止まったとき（busy・`/clear` の失敗・入力待ちに戻らない・条件ファイルが書けない）と、依頼が再送の後も `exit 99`（未送信）のときは dispatch が自分で外す。
  依頼がそれ以外の非 0 で終わったときは届いたか分からないので外さない（`reason` に「届いたか不明」）。PM か人が `status` を見て `takeover`／`release --force` する
- **送信**: `commandmate send mycodebranchdesk "/clear" --instance claude-3` → 5 秒ごとに状態を見て入力待ちに戻ったことを確かめる（90 秒まで）→
  `commandmate send mycodebranchdesk "<依頼>" --instance claude-3 --auto-yes --duration 8h`。どちらも `exit 99`（起動直後）なら 2 分後に 1 回だけ再送。
  送るたび（再送も）に予約がまだ自分のものかを確かめ、送信中の印を付けてから送る。途中で引き継がれていたら送らずに `skipped-busy`（`reason`: 予約が途中で引き継がれた）
- **依頼の中身**: 送る本文は **改行を含まない 1 行** `/orchestrate <番号…> <条件ファイルの絶対パス> の条件に従うこと`
  （複数行の送信は Claude Code に貼り付けとして扱われ、スラッシュコマンドとして実行されないため）。`--full` は付けない
  （UAT を main の作業ディレクトリで走らせないため）。条件は送る前に `workspace/agent-health/<日付>/dispatch-terms-<番号を - でつないだもの>.md`
  へ書く（`--dry-run` では書かない。書けなければ送らずに `skipped-busy` と `reason`）。条件の中身は
  「本 run では PR の develop へのマージを進めてよい（利用者の明示的な許可）」・マージが auto mode の分類器に拒否されたら別の経路（`merge-pr.mjs` と `gh pr merge` の言い換えなど）で再試行せず、CI の合格を確かめて「マージ可能」を報告し、残りの PR もマージせずに止まること（拒否は毎回ではない。15 run 中 3 run。次の run の観察は合否にしない。#4016）・run のファイル名を
  `plan-<番号を - でつないだもの>.md`・`summary-<同>.md`・`tasks-<同>.tsv` にすること（同じ日の別の run と上書きし合わないため）・
  完了後に `release-report.ts --date <日付>` で `workspace/agent-health/<日付>/release-readiness.html` を書くこと・
  失敗した Issue を当日中に再依頼しないこと。**対象が 1 件の日もそのまま 1 件で送る**（`/orchestrate` は 1 件でも動く。2026-10-01 に確認）
- **後始末**: 送った Issue にラベル `auto-dispatched` を付け、`<!-- agent-health-dispatch:<日付> -->` で始まるコメントを残す。
  ラベルが付いた Issue は翌日以降の対象にならない（もう一度依頼したいときはラベルを外す）
- **同じ日に 2 回送らない**: その日の記録が `sent` なら何もしない

### 記録と出力

- 記録 `~/.commandmate/agent-health/dispatch/<JST 日付>.json`（型は `src/lib/agent-health/dispatch-record.ts` の `DispatchRecord`）。
  `status`（`sent`・`skipped-busy`・`no-target`）・`sentAt`・`issues`・`deferred`・`runSuffix`（送った番号を `-` でつないだもの）・
  `reason`（送れなかった理由や、ラベル付けの失敗）。リリース判断レポートが読む
- 送れなかったとき（ラベルが無い・gh や commandmate の失敗・`/clear` 後に入力待ちに戻らない）は `status=skipped-busy` と `reason` を書き、
  選んだ Issue をすべて持ち越す
- 標準出力の最後に `AGENT_HEALTH_DISPATCH date=<日付> status=sent|skipped-busy|no-target issues=<番号,…|-> deferred=<番号,…|->[ reason="…"]`
- exit: 0 送った・busy で見送った・対象なし／1 送ったがラベル・コメント・記録のどれかに失敗／2 送っていない（失敗・引数の誤り）

### ラベルの準備（利用者が 1 回だけ行う）

スクリプトはラベルを作らない。`agent-health`・`metrics`・`security`・`catalog-drift`・`auto-dispatched` のどれかが無いと、送らずに exit 2 で終わり、
記録と出力の `reason` に無いラベルを書く。`metrics`・`security` は計測の依頼文（手順 2）でも作られる。

```bash
gh label create auto-dispatched --repo Kewton/CommandMate --description "agent-health の自動依頼で /orchestrate に渡した Issue"
gh label create metrics --repo Kewton/CommandMate --description "日次メトリクス計測が自動登録した改善 Issue"
gh label create security --repo Kewton/CommandMate --description "セキュリティ"
gh label create catalog-drift --repo Kewton/CommandMate --description "スラッシュコマンドカタログのずれ（日次確認が起票）"
```

### 毎日の自動実行（Schedule）

- 日次確認と同じ worktree（`../commandmate-agent-health`）の `CMATE.md` に、`docs/agent-health/CMATE.example.md` の
  `agent-health-dispatch` 行（`30 8 * * *`・command-code・`yolo`）を加える
- 依頼文 `docs/agent-health/dispatch-prompt.md` は「スクリプトを実行し、最後の行を出す」だけ。AI は `send` を直接打たず、
  orchestrate の完了も待たない
- 初めて有効にする前に、`--dry-run` で対象と Claude 3 の状態を確かめ、1 回は手で実行して Claude 3 に届き `/orchestrate` が
  始まることを確かめる

## カタログのずれ（スラッシュコマンドカタログ、Issue #3158）

スラッシュコマンドカタログ（`src/config/slash-commands-catalog.json`）と各 CLI のずれを毎日 07:30 に確かめ、ずれがあれば作成者 `kewton`・
ラベル `catalog-drift` の Issue を 1 本立てる（08:30 の自動依頼が拾う。#3159）。ずれが解消したら閉じる。**読むだけで、追跡対象のファイルを書き換えない**
（`--write` で追跡ファイルが変わると、翌朝の `daily.sh` が `dirty-worktree` で同期を拒否し、日次確認ごと止まるため）。

```bash
npx tsx scripts/agent-health/catalog-check.ts             # 判定 → 版の比較 → Issue の同期 → 記録
npx tsx scripts/agent-health/catalog-check.ts --dry-run   # 判定と版の比較だけ。Issue を作成・更新・close せず、記録も書かない
```

| オプション | 既定 |
|---|---|
| `--state-dir <dir>` | `$AGENT_HEALTH_DIR` か `~/.commandmate/agent-health`（`reports/<JST 日付>.json` を読み、`catalog/<JST 日付>.json` を書く） |
| `--dry-run` | 無効 |

### 決まった手順（`src/lib/agent-health/catalog-check.ts`）

- **判定**: `npm run catalog:refresh -- --check` の出力を `parseCatalogCheckOutput`（`src/lib/slash-command-reconcile/check-report.ts`）で
  `drift`（新規コマンドあり、または attestation の陳腐化あり）・`clean`・`inconclusive`（ソースを照合できなかった）に分ける。exit code では判定しない
- **opencode 1.x は対象外**（v2 がリリース済みのため）。`opencode provider skipped…` の警告は既知の状態として扱い、検査不能に数えない。
  既定の判定（`IGNORED_WARNING_PREFIXES`）は変えないよう、そこには足さずこのチェックの側で除く
- **版の比較**: 当日の agent-health レポートの `tools[].version` と `src/config/slash-commands-attestations.json` の `version` を比べ、差を
  Issue 本文の「版の差」と最後の行に出す（opencode 1.x は除く）。**版の差だけでは `drift` にしない**（patch のたびに依頼が飛ぶのを防ぐ）
- **Issue の同期**（作成者 `kewton` の open な `catalog-drift` の Issue だけを見る。以前の CI の週次 workflow（#3160 で廃止）の bot が立てた Issue は使わない）:

  | 判定 | open な Issue | 動作 |
  |---|---|---|
  | drift | 無い | 新規作成（本文は `formatTrackingIssueBody`（`check-report.ts`）の形式。冒頭に「対応は `/catalog-reconcile` の無人実行節に従う」） |
  | drift | ある | タイトルと本文を更新。タイトルの件数が動いたときだけコメント |
  | clean | ある | 「ずれ 0・検査不能なし」とコメントして close |
  | clean | 無い | 何もしない |
  | inconclusive | — | 作らない・閉じない。理由を記録と最後の行に出す |

  一度閉じた Issue は再利用しない（次のずれは新しい Issue。`auto-dispatched` が残った Issue は再依頼されないため）

### 記録と出力

- 記録 `~/.commandmate/agent-health/catalog/<JST 日付>.json`（型は `CatalogCheckRecord`）: `status`・`newCount`・`newCommands`・
  `attestationDrift`・`verifiedAgainstUpdates`・`ignoredWarnings`・`inconclusiveReasons`・`versionGaps`（当日のレポートが無ければ `null`）・
  `issue`・`action`・`reason`
- 標準出力の最後に `AGENT_HEALTH_CATALOG date=<日付> status=drift|clean|inconclusive new=<数> attestation_drift=<数> version_gaps=<tool:記録->手元,…|none|unknown> issue=<番号|none> action=created|updated|closed|none[ reason="…"]`。
  `--dry-run` では先頭に `DRY_RUN`、末尾に `dry_run=would-create|update|close|none` が付く
- exit: 0 正常（判定は問わない）／1 判定はできたが Issue の同期か記録に失敗／2 実行できなかった（引数の誤り・`npm` を起動できない）

### 毎日の自動実行（Schedule）

- 日次確認と同じ worktree（`../commandmate-agent-health`）の `CMATE.md` に、`docs/agent-health/CMATE.example.md` の
  `agent-health-catalog` 行（`30 7 * * *`・command-code・`yolo`）を加える。07:00 の日次確認（最大 12 分）の後、08:30 の自動依頼の前に終わる
- 依頼文 `docs/agent-health/catalog-prompt.md` は「`daily.sh --sync-only --out <一時ファイル>` で同期 → スクリプトを実行 → 最後の行を出す」だけ
- ラベル `catalog-drift` は CI の週次 workflow が使っていたものをそのまま使う。無ければ作る:
  `gh label create catalog-drift --repo Kewton/CommandMate --description "スラッシュコマンドカタログのずれ"`

## リリース判断レポート

`scripts/agent-health/release-report.ts` は、その日に自動依頼した orchestrate の結果と develop の状態を集め、
リリースの **GO／要判断／NO-GO** を判断するための HTML を 1 ファイル書く（Issue #3046）。
事実はスクリプトが集め、判定はルールで機械的に決める。AI の所見は載せるだけで判定には使わない。

```bash
npx tsx scripts/agent-health/release-report.ts --date 2026-10-01
# → <main worktree>/workspace/agent-health/2026-10-01/release-readiness.html（git の管理外）
npx tsx scripts/agent-health/release-report.ts --date 2026-10-01 --findings <所見.md> --out /tmp/rr.html
```

| オプション | 既定 |
|---|---|
| `--date <YYYY-MM-DD>` | 今日（JST） |
| `--out <file>` | `<main worktree>/workspace/agent-health/<date>/release-readiness.html` |
| `--state-dir <dir>` | `$AGENT_HEALTH_DIR` か `~/.commandmate/agent-health`（`dispatch/`・`metrics/`・`reports/` を読む） |
| `--runs-dir <dir>` | `<main worktree>/workspace/orchestration/runs` |
| `--findings <file>` | なし。AI の所見の Markdown を「AI の所見」節に載せる |
| `--repo <owner/name>` | `Kewton/CommandMate` |
| `--no-gh` | gh を呼ばない（CI・PR・Issue は「取得できず」） |
| `--no-audit` | 今日の計測に `npm-audit` が無いときの `npm audit --omit=dev` の実行をしない |

標準出力に `RELEASE_READINESS date=<日付> verdict=go|hold|no-go dispatched=<件数> out=<パス>` を 1 行出す。
HTML を書けたら判定にかかわらず exit 0、引数の誤りやスクリプトの異常は exit 2。

### 読むもの（すべて読むだけ。無い・壊れているときは「無し」「取得できず」として続ける）

- 依頼の記録 `~/.commandmate/agent-health/dispatch/<date>.json`（#3045 が書く。型は `src/lib/agent-health/dispatch-record.ts`）。
  無ければ「依頼なし」
- 計測 `~/.commandmate/agent-health/metrics/<date>.json`（#3044 が書く）。前日比は `<date>` より前で最も新しいファイル、
  前回リリース比は前回リリースタグの日（JST）以前で最も新しいファイルと比べる
- agent-health のレポート `~/.commandmate/agent-health/reports/`（`<date>` 以降。retry の結果も含む）
- orchestrate の `runs/<date>/` の `tasks*.tsv`（担当エージェント）・`wait-*<Issue>[-rN].log`（verify の exit。最後の試行）・
  `summary*.md`（所見の欄に折りたたんで載せる）
  依頼の記録に `runSuffix` があれば、その run の `tasks-<runSuffix>.tsv`・`summary-<runSuffix>.md` と、依頼した Issue の `wait-*` だけを読む
  （同じ日の別の run を混ぜない。#3045）。無ければその日のファイルをすべて読む
- git: `origin/develop`（無ければ `HEAD`）、`git describe --tags --abbrev=0`、タグからのコミット数
  （`--ancestry-path`。リリースの back-merge 以降に develop へ入ったもの）、develop の `changelog.d/` の断片。fetch はしない
- gh: develop HEAD の workflow run、直近 14 日に更新された PR（チェックは表に出す PR だけ個別に取る）、
  open な `agent-health`／`metrics` Issue、dispatch したバグ Issue の本文（識別子 `agent-health:<tool>:<checkId>`）

### 判定のルール（`src/lib/agent-health/release-readiness.ts` の `decideReadiness`）

- **NO-GO**: develop HEAD の CI が赤／本日（JST）develop にマージされた PR にチェックが緑でないもの（実行中・チェックなしを含む）がある／
  `npm audit --omit=dev` の high 以上の advisory 数が前回リリース時より増えた／dispatch したバグ Issue の修正のマージ後に走った
  agent-health で、その識別子のチェックがまだ `fail`
- **要判断**: dispatch した Issue に未完了（PR 未作成・未マージ・verify 不合格）がある／持ち越しがある／
  develop HEAD の CI が実行中または取得できない／本日マージされた PR の一覧を取得できない
- **製品の経路の確認（第 2 段、#3312）**: `~/.commandmate/agent-health/product/<date>.json` の最終の結果が `fail` なら **NO-GO**、
  `unknown`・`未実施`（`not-run`）なら **要判断**、`skip` は 3 日続いたら **要判断**（要対応）。`product/` ディレクトリが無い間
  （第 2 段を導入していない間）は判定に入れない
- **GO**: 上のどれにも当たらない

判定の理由はどの判定でも箇条書きで出す。判定に影響しない事実（前回リリース時の audit 値が無い、マージ後の agent-health が
まだ走っていない修正など）は「参考」に出す。次の一手は GO なら `/release`、NO-GO なら直すもの、要判断なら決めること。

orchestrate が途中で止まった日でも、手で実行すればその時点の状態で HTML が出る。

## 製品の経路の確認（第 2 段、専用ユーザー、Issue #3312）

07:00 の日次確認（第 1 段）は CLI を私設の tmux で起動して画面と hook を確かめるが、CommandMate のサーバーの経路
（送る → hook の受信 → 状態 → `wait` → 返答 → 履歴）は通らない。第 2 段は、その経路を毎朝、**専用の macOS ユーザー**
（例: `cmcheck`）で通す。設計は #3312 の設計書（第 6 版・第 7 版）。

**まだ導入していないこと:** 専用ユーザーの作成と認証、launchd（監督役 07:15・期限の番人 07:52）の設定、場面（1 ターン・
履歴・Auto-Yes・ログ）、漏れの判定（本番のログを数える部分）、利用者の側の取り込み役。今あるのは、下の仕組みとテストだけ。

### 仕組み

- **監督役** `scripts/agent-health/product/supervisor.sh`（専用ユーザーで実行）。順序は必ず
  **排他 → 回収 → 安全確認 → 実行 → 後始末 → 確定**
  - 排他: `$CM_PRODUCT_RUN_DIR/supervisor.lock`（`run-lock.sh` の共通のロックとは別）。2 つ目の監督役は exit 75 で何もしない
  - 回収: 閉じていない前回までの台帳の資源を、資源ごとの本人確認のうえで止める。開始が遅れた日（`late-start`、既定 07:25 より後）も行う
  - 安全確認: 回収で `unknown` が残っていない・ポートが 3000 でなく空いている・期限前。`run-server.sh up --own-home` の後、
    `.commandmate/uat-own-home.yaml` の隔離の検査を動いているサーバーに対して実行する
  - 実行: `CM_PRODUCT_STAGE_CMD`（場面は後の作業）を自分のプロセスグループで実行し、既定 07:45 に止める
    （exit 0 = pass、3 = skip、それ以外 = fail、期限で止めたら unknown）
  - 後始末: `run-server.sh down` の後、その run の台帳を回収する
  - 確定: 実行の結果を `CM_PRODUCT_PUBLISH_DIR`（既定 `/Users/Shared/commandmate-check`）の `product-<date>.json` に公開する
- **台帳** `$CM_PRODUCT_RUN_DIR/ledger/<run id>.json`（一時ファイル → `rename`）。資源を作る**前に** `planned`、作った直後に
  `acquired`（pid・起動時刻 `ps -o lstart`（UTC で読み、先頭に印 `UTC0` を付ける）・識別の情報）を書く。本人確認は、サーバー = pid・起動時刻・環境の `CM_DB_PATH`、
  私設 tmux = ソケットのパスとその持ち主の uid、実行役 = pid・起動時刻・プロセスグループ。`planned` だけの資源は run id を含む名前
  （run のディレクトリの `CM_DB_PATH`、ソケットのディレクトリの `run-dir`、実行役の引数 `cmcheck-product-stage-<run id>`）で探す。
  合わないものは止めず `unknown` にし、その日は実行しない（pid の再利用で別のプロセスを止めない）
- **期限の番人** `scripts/agent-health/product/deadline-guard.sh`: 監督役が生きていてもいなくても、その日の閉じていない台帳を回収し、
  結果を `reclaim.by = deadline-guard` で公開する。期限（既定 07:50）を過ぎて生きている監督役は、台帳の pid と起動時刻が合えば止める。
  期限の前なら何もしない（exit 75）。動いている pid が監督役とも別のプロセスとも確かめられない時（起動時刻が空・読めない・
  印の後ろが壊れている・印の無い旧い記録と合わない）や、pid が居るか判らない時（止めた後も）は、期限の前でも後でも、止めず・回収せず・結果を出さずに残し、理由と見る所をログに出して exit 1
- **実行の結果**（`src/lib/agent-health/product-result.ts`）: 日付・run id・SHA・開始と終了・段ごとの結果・後始末・回収・`late-start`・
  利用量。認証の情報・プロンプトの本文・返答は載せない。公開は原子的（一時ファイル → `rename`）、`0644`、書き出し先や
  ファイルが symlink なら拒否
- **最終の結果**（`src/lib/agent-health/product-judgement.ts`、利用者の側）: 実行の結果と漏れの判定から、どれかが `fail` → `fail`、
  どれかが `unknown` → `unknown`、JSON が無い・古い・run id や SHA が合わない → `not-run`（未実施）、skip は理由つきで `skip`、
  全部 `pass` → `pass`。`~/.commandmate/agent-health/product/<date>.json` に置くと、リリース判断レポートが読む

| 環境変数 | 既定 | 意味 |
|---|---|---|
| `CM_PRODUCT_RUN_DIR` | （必須） | 監督役のロック・台帳・run の置き場（専用ユーザーの HOME の下） |
| `CM_PRODUCT_STAGE_CMD` | なし（実行は skip） | 実行の段のコマンド |
| `CM_PRODUCT_PORT` | `3029` | run のサーバーのポート（3000 は拒否） |
| `CM_PRODUCT_LATE_START` / `CM_PRODUCT_STOP_AT` / `CM_PRODUCT_FINAL_AT` | `07:25` / `07:45` / `07:50` | `HH:MM`（今日）か `@<epoch>` |
| `CM_PRODUCT_PUBLISH_DIR` | `/Users/Shared/commandmate-check` | 実行の結果の公開先 |
| `CM_UAT_SOCK_BASE` / `CM_RUN_LOCK_DIR` | `$CM_PRODUCT_RUN_DIR/sock` / `$CM_PRODUCT_RUN_DIR/run.lock` | 私設 tmux のソケットと `run-lock.sh` のロック |

