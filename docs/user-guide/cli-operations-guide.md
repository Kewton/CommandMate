[English](../en/user-guide/cli-operations-guide.md)

# CLI操作コマンドガイド

CommandMateのCLIから、起動中のエージェントセッションを操作するコマンドのガイドです。
これらのコマンドを使用することで、コーディングエージェント（Claude Code, Codex等）が他のエージェントを並列操作できるようになります。

---

## 前提条件

- CommandMateサーバーが起動中であること（`commandmate start --daemon`）
- 操作対象のworktreeがサーバーに登録済みであること（ブラウザUIのサイドバーに表示されていること）

### サーバーポートの指定

接続先は次の優先順位で解決されます（Issue #1743）。

1. シェルで明示的に指定した `CM_PORT`（例: `CM_PORT=3011 commandmate ls`）
2. `~/.commandmate/.env` の `CM_PORT`
3. デフォルト（`3000`）

```bash
# 1. その場限りで接続先を指定（.env より優先される）
CM_PORT=3011 commandmate ls

# 2. シェルで CM_PORT を指定しない場合は .env の値が使われる
#    （commandmate status が表示する Port と一致する）
commandmate ls
```

ホストとプロトコルも同じ設定から解決されます。`CM_BIND` が `0.0.0.0` の場合は `127.0.0.1` に接続し、`CM_HTTPS_CERT` と `CM_HTTPS_KEY` の**両方**が設定されている場合のみ HTTPS で接続します。

> **補足**: `commandmate status` は「サーバーが実際にどこで動いているか」を報告するため、`.env` がシェルの環境変数より優先されます（サーバープロセス自身がその順序で起動されるため）。一方 CLI の接続先解決は「今回の呼び出しをどこへ繋ぐか」なので、上記のとおりシェルの指定が優先されます。

### 認証付きサーバーへの接続

サーバーが `--auth` 付きで起動されている場合、`CM_AUTH_TOKEN` 環境変数でトークンを指定します。

```bash
# 推奨: 環境変数（プロセスリストに表示されない）
CM_AUTH_TOKEN=your-token commandmate ls

# 代替: --token フラグ（プロセスリストに表示されるため注意）
commandmate ls --token your-token
```

### 開発環境での実行

グローバルインストールなしでも、開発環境から直接実行できます。

```bash
# ビルド（初回のみ）
npm run build:cli

# 実行
node bin/commandmate.js ls
CM_PORT=3000 node bin/commandmate.js send abc123 "msg"
```

---

## コマンド一覧

| コマンド | 用途 |
|---------|------|
| [`commandmate ls`](#commandmate-ls) | worktree一覧の表示 |
| [`commandmate sync`](#commandmate-sync) | サーバーのworktree再スキャン（GUI同期ボタン相当） |
| [`commandmate send`](#commandmate-send) | エージェントへのメッセージ送信 |
| [`commandmate wait`](#commandmate-wait) | エージェント完了の待機 |
| [`commandmate whoami`](#commandmate-whoami) | このセッションがどの worktree・インスタンスかの表示 |
| [`commandmate peers`](#commandmate-peers) | 同じリポジトリの他セッションの一覧（そのまま実行できる `ask` 行つき） |
| [`commandmate ask`](#commandmate-ask) | 他のセッションへ依頼して返答を受け取る（`--async` は待たない） |
| [`commandmate relays`](#commandmate-relays) | `--async` / `--reply-to` の待ちの一覧・取り下げ・保留の解決 |
| [`commandmate prompt`](#commandmate-prompt) | 止まっている画面の観測（種類・選択肢・観測トークン） |
| [`commandmate respond`](#commandmate-respond) | プロンプトへの応答 |
| [`commandmate interrupt`](#commandmate-interrupt) | 生成中のターンの中断（GUI の中断ボタン相当） |
| [`commandmate verify`](#commandmate-verify) | 検証ゲート（.commandmate/verify.yaml）の実行と検証履歴の参照 |
| [`commandmate task`](#commandmate-task) | 実行契約（.commandmate/tasks/*.yaml）の一覧・詳細 |
| [`commandmate capture`](#commandmate-capture) | ターミナル出力の取得 |
| [`commandmate reply`](#commandmate-reply) | セッションの最新の返答（転写から）の取得 |
| [`commandmate attach`](#commandmate-attach) | エージェントの tmux セッションにこの端末を attach |
| [`commandmate auto-yes`](#commandmate-auto-yes) | Auto-Yesの制御 |
| [`commandmate instances`](#commandmate-instances) | エージェントインスタンス（roster）の一覧・追加・削除・alias変更 |
| [`commandmate roles`](#commandmate-roles) | ロールの定義と、ツール・リポジトリごとの既定の設定 |
| [`commandmate mem`](#commandmate-mem) | セッションをまたぐ作業の項目（now・待ち・決定など）の読み書き。mode は読むだけ |
| [`commandmate handoff`](#commandmate-handoff) | セッションを終える前の引き継ぎで、Agent が mem の更新を提案として出す（確定は人が画面で） |
| [`commandmate brief`](#commandmate-brief) | 再開のときに読む要約（導いた状態と mem の項目）を UTF-8 のバイト数の予算の内で出す |
| [`commandmate agents`](#commandmate-agents) | エージェント CLI の版表示と更新（pane の外で `codex update` を実行） |
| [`commandmate report`](#commandmate-report) | 日次レポートの生成・表示・一覧、Eval メトリクス集計 |
| [`commandmate skill`](#commandmate-skill) | 公式Skillのカタログ参照・Install/Update Plan・install・update・uninstall・status |
| [`commandmate update`](#commandmate-update) | CommandMate本体の更新（停止 → 更新 → 再起動） |
| [`commandmate remote`](#commandmate-remote) | スマホからの利用（Providerトンネルでの公開とQRペアリング） |

---

## commandmate ls

worktree一覧をステータス付きで表示します。

### 使用方法

```bash
commandmate ls                          # テーブル形式
commandmate ls --json                   # JSON形式（エージェント向け）
commandmate ls --quiet                  # IDのみ（1行1ID、パイプ用）
commandmate ls --branch feature/        # ブランチ名プレフィックスでフィルタ
commandmate ls --id anvil-              # worktree IDプレフィックスでフィルタ
```

> **`--json` には `tmuxSession` が付きます**（Issue #2317）。その worktree の**既定エージェントの
> プライマリインスタンス**の tmux セッション名で、`commandmate attach <id>` が開くのと同じ
> セッションです。CLI 側で `id` と `cliToolId` から導出しており、既定エージェントが無い行や
> この CLI が知らないエージェントの行では `null` になります。
> インスタンスごとの一覧は `commandmate instances <id>`（`TMUX_SESSION` 列）です。
>
> ```bash
> commandmate ls --json | jq -r '.[] | "\(.id)\t\(.tmuxSession)"'
> ```

> **`--id` について**: worktree ID は **worktree ディレクトリ名**由来のスラッグ（例 `commandmate-issue-1644`）です（Issue #1621。同名ディレクトリが複数リポジトリにある場合のみ `-<パスのハッシュ8桁>` が付きます）。`--id` はこの ID の前方一致でフィルタします。`--branch` と `--id` は独立して適用され、同時指定すると両方が適用されます（AND）。同一ブランチ名（例 `develop`）が複数リポジトリに存在する場合、`--id anvil-` のように ID プレフィックスで特定リポジトリの worktree に絞り込めます。前方一致は case-sensitive で、一意性は保証しません（`--id anvil-develop` は `anvil-develop-2` にもマッチし得ます）。厳密に1件へ絞るには `--quiet` の出力を `grep -x` する等してください。

### 出力例

```
ID                     NAME                  STATUS   REASON                          DEFAULT  AUTO_YES
---------------------  --------------------  -------  ------------------------------  -------  ---------------
localllm-test          main                  ready    input_prompt                    claude   42:10
commandmate            develop               running  thinking_indicator              claude   1:05:33
commandmate-issue-518  feature/518-worktree  running  no_recent_output (no evidence)  claude   off
commandmate-issue-600  feature/600-sessions  waiting  prompt_detected                 claude   off
commandmate-issue-644  feature/644-repos     waiting  -                               claude   03:12 (codex-2)
commandmate-main       main                  idle     -                               claude   off
```

> ID は **worktree ディレクトリ名**由来です（Issue #1621/#1645）。`/worktree-setup` が作る
> ディレクトリ名は既に Issue 番号を含むため、ID は旧形式（`<リポジトリ名>-<ブランチ名>`）より
> 短く読みやすくなります。NAME 列はブランチ名で、checkout のたびに更新されます。

### STATUS列の意味

| ステータス | 意味 |
|-----------|------|
| `idle` | セッション未起動 |
| `ready` | セッション起動中・入力待ち（タスク完了後の状態） |
| `running` | エージェントがタスク実行中 |
| `waiting` | 確認プロンプト待ち（Yes/No等） |

### REASON列の意味（Issue #1926）

STATUS の**根拠**です。同じ `ready` でも「エージェントが composer に戻った」（`input_prompt`）と、
画面を分類できないまま出力が止まった状態（`no_recent_output (no evidence)`）は別物で、
STATUS だけでは区別できません。

| 表示 | 意味 |
|---|---|
| `input_prompt` | composer（入力プロンプト）を検出した |
| `thinking_indicator` | 思考インジケータを検出した |
| `prompt_detected` | 確認プロンプトを解析できた |
| `<reason> (no evidence)` | **肯定的証拠なし**（`statusEvidence: 'none'`）。STATUS はフォールバック値です。付くのは 3 つの場合です。①画面を分類できなかった（理由は `no_recent_output` / `unknown_frame` / `default`。STATUS はふつう `ready` で、codex の hook がターンの途中だと伝えている間は `running`）。②tmux が答えず、画面を読めなかった（理由と STATUS の出方は①と同じ。Issue #5027）。③分類はできたが肯定的な根拠が無い（例: どのツール別ルールも保証しない待機中の composer、`input_prompt`） |
| `-` | サーバーが理由を返さない。#1926 以前のサーバー／セッション未起動／画面の取得に失敗した／そのツールに 2 つ以上のインスタンスがある（集約に単一の理由は無い）のいずれか |

> `(no evidence)` の行は「完了した」とは言い切れません。`commandmate capture <id> --pane` で
> 生ペインを確認してください。`commandmate wait` は、①が 60 秒続くと exit 10（`type: 'unclassified'`）、
> ②のまま 60 秒を超えて読めなければ exit 99 で終わります。③は分類できた画面なので、どちらにもなりません。

`--json` の値は**サーバーの行そのまま**で、理由と証拠は `sessionStatusByCli.<tool>` の下に入ります
（トップレベルには足していません。`GET /api/worktrees` と一致させるためです）。

```bash
commandmate ls --json \
  | jq -r '.[] | "\(.id)\t\(.sessionStatusByCli.claude.sessionStatusReason // "-")\t\(.sessionStatusByCli.claude.statusEvidence // "-")"'
```

| フィールド | 意味 |
|---|---|
| `sessionStatusByCli.<tool>.statusEvidence` | `'positive'`（何かが肯定的に確認した）／`'none'`（肯定的な裏付けが無い。読めなかった場合を含む） |
| `sessionStatusByCli.<tool>.sessionStatusReason` | スクレイパーの理由コード。作業中かどうか（`isProcessing`）にはエージェント自身の hook（`Stop` など）も `capture --json` と同じ規則で反映されるため、`Stop` の直後は作業中の行が画面に残っていても `isProcessing: false` になり、理由は `thinking_indicator` のままのことがあります（Issue #3377） |
| `sessionStatusByCli.<tool>.lastKnownStatus` / `lastKnownStatusAt` | 最後に**肯定的に確認できた**状態とその時刻。サーバーのメモリ上に保持（TTL 30 分、再起動でクリア、セッション停止で破棄） |
| `sessionStatusByCli.<tool>.heldSince` | tmux が答えない間に持ち越した状態の、確かめた時刻（epoch ms）。普段は付かない。instance ごとの値は `sessionStatusByInstance.<instanceId>.heldSince`。表では、`idle` でないセッションの中で一番古い物が [HELD_SINCE 列](#held_since列の意味issue-5036) に出る（Issue #5027） |

### AUTO_YES列の意味（Issue #2575）

その行の STATUS を出している instance のうち、**最初に Auto-Yes を失う instance の残り時間**です。
`waiting` の行が `off` なら、**誰も答えない確認待ち**＝人が答えるまで進みません。push 通知の
設定・購読に関係なく、この 1 列で判定できるというのがこの列の目的です。

| 表示 | 意味 |
|---|---|
| `42:10` | 残り時間（1 時間未満は `MM:SS`） |
| `1:05:33` | 残り時間（1 時間以上は `H:MM:SS`） |
| `off` | 対象 instance の少なくとも 1 つが**未武装**。その行のプロンプトは人が答えないと進まない |
| `off(restart)` | `off` のうち、**サーバーの再起動で許可が外れた** instance（Issue #3730）。再起動で許可は戻りません。元の許可の期限まで、または `--enable` / `--disable` するまでこの表示になります。根拠は `--json` の `autoYesStopReasonByInstance.<instanceId>: "server-restart"`（武装中の `autoYesByInstance` とは別の欄） |
| `blocked` | 武装しているが、その instance で実行中の契約が `autoYes.mode: off` を指定しているため**何にも答えない**（Issue #3723）。`off` と同じく人が答えないと進まない。根拠は `--json` の `autoYesByInstance.<instanceId>.blockedByContract: true` |
| `unsupported` | 武装しているが、その instance の道具（gemini・vibe-local）に Auto-Yes が**対応していない**ため、確認に答えない（Issue #3823）。契約や設定では変わらない。残り時間としては数えない（`blocked` と同じ）。根拠は `--json` の `autoYesByInstance.<instanceId>.notAnswering: "tool-not-supported"` |
| `stopped` | 武装しているが、サーバーの設定（`CM_AUTOYES_DIALOG_GATE=<tool>=stop`）でその道具を**止めている**ため、何にも答えない（Issue #3823）。残り時間としては数えない（`blocked` と同じ）。解くには環境変数を変えてサーバーを再起動する（[止める設定](#自動で答えるのを止めるcm_autoyes_dialog_gateissue-3823)）。根拠は `--json` の `autoYesByInstance.<instanceId>.notAnswering: "stopped-by-operator"` |
| `not-answering` | 武装しているが、この CLI が**知らない理由**で、Auto-Yes は確認に答えないとサーバーが言っている（Issue #3823）。残り時間としては数えない。理由の字は `--json` の `autoYesByInstance.<instanceId>.notAnswering` |
| `on` | 武装しているが期限が無い（サーバーが `expiresAt: null` を返した場合。通常のサーバーでは出ません） |
| `-` | **判定できない**。#2512 より古いサーバー（`autoYesByInstance` が無い）／`idle` 以外の行で STATUS を説明する instance が 1 つも無い |
| `03:12 (codex-2)` | 対象が既定エージェントのプライマリ以外の instance。括弧内はそのまま `--instance` に渡せる値 |

対象の選び方は STATUS ごとに決まります（`waiting` なら待っている instance、`running` なら処理中の
instance、`ready` なら起動中の instance、`idle` なら `exited` の instance）。どれも該当しない `idle`
の行だけは、武装している instance 全体にフォールバックします。

> **残り時間は「答えが返る」保証ではありません。** 契約（`--contract`）の autoYes ポリシーが
> 応答を差し止めることがあり、自由記述のプロンプトにはそもそも自動で返す答えがありません。
> 何が差し止められたか・なぜ止まったかは
> `commandmate capture <id> --json --instance <instanceId>` の `autoYes.lastSuppression` /
> `autoYes.stopReason` に出ます。誰も答えないプロンプトは `commandmate wait <id>` が exit 10 で返します。

> **`off` は最小値で決まります。** 同じ行で `claude` が未武装、`codex` に残り 10 分という場合、
> 表示は `10:00` ではなく `off` です。答えの付かないプロンプトをカウントダウンで隠さないための
> 仕様で、instance ごとの内訳は `--json` の `autoYesByInstance` に残っています。

> **REASON と AUTO_YES は別のセッションの話かもしれません。** REASON はツール単位（既定ツールを
> 優先）、AUTO_YES は instance 単位で選ばれるため、同じ行の 2 つのセルが別のセッションを指すことが
> あります。括弧内の instance ID が、その行で実際に待っているセッションを特定する唯一の手掛かりに
> なる場合があります。

`--json` はこの列を**導出しません**。`sessionStatusByInstance` と `autoYesByInstance` を
サーバーの行のまま返すので、instance ごとの内訳はそちらを読んでください。

```bash
# waiting かつ誰も答えない行だけを拾う（列区切りは 2 個以上の空白）
commandmate ls | awk -F'  +' '$3 == "waiting" && $6 ~ /^off/'
```

> `$NF` ではなく `$6` を見ています。`off (codex-2)` の括弧は**空白 1 個**で繋がっているため、
> `$NF` だと `(codex-2)` を拾ってしまい、多エージェントの行だけが漏れます。

### HELD_SINCE列の意味（Issue #5036）

tmux が一時的に答えない間、サーバーは最後に確かめた状態を最長 60 秒残します。HELD_SINCE は、その状態を**確かめた時刻**です
（`ls` を打った機械の時間帯で `HH:MM:SS`。日付は付きません）。時刻の付いた行には、いま読めたのでない状態のセッションが
在ります。セッションが複数の時は、STATUS を決めた物とは限りません。

```
ID           NAME     STATUS   REASON              DEFAULT  AUTO_YES  HELD_SINCE
-----------  -------  -------  ------------------  -------  --------  ----------
commandmate  develop  running  thinking_indicator  claude   1:05:33   10:21:33
localllm     main     idle     -                   claude   off       -
```

- この列は、**表に時刻の付く行が 1 つでも在る時だけ**、AUTO_YES の後ろに出ます。ふだんの表は 6 列のままです。時刻の無い行は `-` です。
- 1 つの worktree に複数のセッションが在る時は、`idle` でない物の中で**一番古い時刻**です。どのセッションの時刻かは、
  `--json` の `sessionStatusByInstance.<instanceId>.heldSince`（epoch ms）で見ます。打ったセッションと同じリポジトリの、
  名簿に在る物なら、`commandmate peers` にも出ます。
- 1 つのセッションに時刻が付くのは、最後の確認から最長 60 秒です。その後も tmux が答えなければ、時刻は無くなり、その
  セッションの状態はサーバーに分かる範囲の物になります。tmux にセッションの一覧を聞けない時は `idle`、エージェントが
  居るかを聞けない時は `ready`（理由は `default (no evidence)`。同じ道具のインスタンスが 2 つ以上在ると `-`）、画面だけが
  読めない時は `running` か `ready` です。
- **時刻が無いことは「いま読めた」という意味ではありません**（`-` も、列が無いことも）。ほかに、最後の確認から 60 秒を過ぎた、
  確かめた状態がまだ無い（サーバーの起動の直後など）、サーバーが v0.66.0 より古い（時刻を送らない）、などの事も在ります。
  CLI はどれなのかを見分けられません。
- 送信や停止は、この時刻では決めません。その場で tmux に聞きます。

> **列の数が時で変わるので、台本は `--json` か `--quiet` を使ってください。** この列が出ても 1〜6 列目の順と始まりの位置は変わりませんが、
> 最後の列を読む書き方（`$NF`）は、時刻が出ている間だけ別の列を読みます。

---

## commandmate sync

サーバーにリポジトリの再スキャンを実行させ、worktree を DB に同期します（Issue #1680）。
GUI の worktree 同期ボタンと同じエンドポイント（`POST /api/repositories/sync`）を呼ぶため、
`git worktree add` で作成した worktree を CLI だけで `commandmate ls` に反映できます。

### 使用方法

```bash
commandmate sync                        # 再スキャン実行（サーバーのmessageを表示）
commandmate sync --json                 # 同期結果をJSON（APIレスポンス相当）で出力
```

### 出力例

```
$ commandmate sync
Successfully synced 12 worktree(s) from 3 repository/repositories
```

`--json` では `worktreeCount` / `repositoryCount` / `repositories` / `deletedCount` /
`cleanupWarnings` を含む API レスポンスをそのまま出力します。

### エラー

| 状況 | 動作 |
|------|------|
| サーバー未起動 | `Server is not running. Start it with: commandmate start`（exit 1） |
| リポジトリ未設定 | サーバーの 400 メッセージ（`WORKTREE_REPOS` / `CM_ROOT_DIR` の設定を案内）をそのまま表示（exit 2） |

### 典型的なフロー

```bash
git worktree add ../myrepo-issue-123 -b feature/123-fix origin/develop
commandmate sync                        # サーバーに新worktreeを認識させる
commandmate ls --id myrepo-issue-123    # 同期直後から見える
commandmate send myrepo-issue-123 "作業を開始してください"
```

---

## commandmate send

指定worktreeのエージェントにメッセージを送信します（非同期）。セッションが未起動の場合は自動的に起動します。

### 使用方法

```bash
commandmate send <worktree-id> "<message>"
commandmate send <worktree-id> "<message>" --instance codex    # codex のプライマリインスタンス宛て
commandmate send <worktree-id> "<message>" --instance codex-2  # 追加インスタンス宛て（roster登録済み）
commandmate send <worktree-id> "<message>" --agent codex --instance codex-3 --register  # 未登録IDをrosterへ登録
commandmate send <worktree-id> "<message>" --instance codex --role reviewer  # ロールを保存し、そのロールで動くプロセスにだけ送る（commandmate roles の節）
commandmate send <worktree-id> "<message>" --agent codex --instance codex-3 --register --role reviewer  # 登録とロールを先に作ってから送る
commandmate send <worktree-id> "<message>" --instance opencode --new-conversation  # OpenCode V1: 止まっているセッションを、覚えている会話を続けず新しい会話で起動する
commandmate send <worktree-id> "<message>" --no-brief          # この 1 回だけセッションの brief を付けない（境界は次の送信に残る）
commandmate send <worktree-id> "<message>" --with-brief        # 境界を検出していなくても、この送信に brief を付ける
commandmate send <worktree-id> "<message>" --auto-yes          # Auto-Yes有効化
commandmate send <worktree-id> "<message>" --auto-yes --duration 3h
commandmate send <worktree-id> "<message>" --auto-yes --stop-pattern "FAILED"
commandmate send <worktree-id> "<message>" --auto-yes --auto-yes-answer-mode careful  # 質問は自分で答える
```

**セッションの brief（Issue #4274）**：claude・codex・command-code では、会話の境界（新しい起動・reset の `/clear` や codex の `/new`・別の会話への resume・自動の再起動）の後の最初の送信に、mem の brief を本文の前に 1 回だけ付けます（そのブランチの mem が `on` / `derived` で `injectOnStart` が有効なときだけ。既存のプロセスへの再接続は境界ではありません）。`--no-brief` はその 1 回だけ付けず、設定は変えません。`--with-brief` は境界が無くても付けます。両方の指定は exit 2 で何も送りません。brief と本文の合計が #2464 で確かめた長さ（48 KiB・240 行）を超えるときは brief を外し、本文は削りません。付けたとき・旗を指定したときは、応答の `brief` に結果が入ります。他のツール・relay の配送・Schedule・ターミナルの命令・回答には付けません。

**brief の中身と、付けないとき（Issue #4224）**：付ける brief は [`commandmate brief`](#commandmate-brief) と同じ組み立て（C、#4223）で、本文に入った「終わった」の知らせだけを、配送の結果が `sent` のときに受領します（届いたか分からない `unknown` は受領ではありません）。送信を受け付けた後、送る前に worktree が削除・作り直し・改名された場合は、古い要求の brief を新しい worktree に付けません（応答の `brief.reason` は `worktree_changed`、入口で寿命を確かめられなかった送信は `lifetime_unpinned`）。プロセスが予定していない終わり方をした後の起動では、brief のデータの先頭に「終わる前の更新を確認できない（この instance の最終更新は N 時間前）」の 1 行が入ります（`on` のブランチで、前の会話の記録があるときだけ。断定の文ではありません）。この行が予算に入らないときは brief を付けず（`over_limit`）、本文は削りません。brief を付けた送信を transcript から履歴に取り込むときは、その送信の行に本文だけが残り、行は増えません。最初の語が `/` で始まる本文（`/model`・`/plugin:cmd`・`/mcp__srv__prompt`・`/prompts:name` など）と `!` で始まる本文はツールへの命令として扱い、brief を付けず、境界も次の送信に残します。instance が送信の受け付けの後に削除・作り直しされた場合も、古い要求は新しい instance の起動の境界を使いません（次の要求が使います）。去ったプロセスが送信の途中で残した境界も、古い要求は片付けません。作り直しの後に受け付けた送信は、新しい起動の境界がまだ無く前の instance の起動の境界が残っていれば、brief を付けずにそれを片付けます（`incarnation_changed`）。ただし、受け付けた時点で worktree の寿命を確かめられなかった送信（`lifetime_unpinned`）や作り直された worktree への送信（`worktree_changed`）は、境界を片付けることも含めて台帳に何も書きません。

### オプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--instance <id>` | **送り先の推奨指定方法**。インスタンスID（`<agent>` または `<agent>-<n>`、例: `codex` / `claude-2`）。未起動なら自動起動 | エージェントのプライマリインスタンス |
| `--agent <id>` | roster に無いインスタンスをアドホック起動するときの補助（claude, codex, gemini, vibe-local, opencode, copilot, antigravity, command-code, opencode-v2） | roster の値・worktree既定 |
| `--allow-extra-session` | 開いている契約タスクのセッションと別の、止まっているセッションを起動しようとしたときの拒否（exit 36）を避ける（[契約タスクのセッションと別のセッションを起動しない](#契約タスクのセッションと別のセッションを起動しないissue-4863)） | - |
| `--register` | `--instance` で指定したセッションをroster（エージェントインスタンス一覧）に登録 | - |
| `--model <model>` | 使うモデル（copilot / antigravity / claude / opencode-v2 のみ）。**copilot** はセッション内で切り替える。**antigravity・claude・opencode-v2 は起動フラグ**なので、この send がセッションを起動するときだけ効き、稼働中のセッションに渡すと 400 になる（切り替えるにはセッションを止めてから送り直す）。antigravity が終了した後の送信は、起動の時と同じモデルで起動し直す。claude の値は別名（`sonnet` / `opus` / `opus[1m]`）か完全な ID（`claude-sonnet-5`）。opencode-v2 の値は `<providerID>/<modelID>#<variant>`（例 `opencode-go/deepseek-v4.1-flash#max`。variant は必須。[下の注](#opencode-v2-の---model)）。送り先（`--instance` か `--agent`）の指定が必須 | ツールの既定 |
| `--auto-yes` | 送信前にAuto-Yesを有効化。送信の後に適用するとき（`--model` で後回しになるツール、ロールや固定つきで既に有効なとき）の失敗は、本文を送った後なので警告と exit 0 です。本文は送り直さず、警告のコマンドで有効化だけをやり直します。送信前の失敗はエラーで未送信です（Issue #4159） | - |
| `--auto-yes-answer-mode <m>` | `--auto-yes` で有効にするときの答え方のモード（`recommended` / `careful`。[答え方のモード](#答え方のモードおまかせ慎重issue-3863)）。`--auto-yes` なしで指定すると exit 2（Issue #3863） | 新たに有効にするなら `recommended`、有効中なら今のモードのまま |
| `--duration <d>` | Auto-Yesの有効期間（`1h`〜`24h`、1 時間刻み。例: `1h` / `3h` / `8h`）。範囲の外は `--auto-yes` の有無にかかわらず exit 2 | 1h |
| `--note "<text>"` | `--reply-to` と一緒に使う。返事を待つ目的の一言を、送り手（`whoami` の自分のセッション）の mem に `waiting` の項目として残す（`close_when=relay:<id>`・`evidence=[relay:<id>]`。relay が終われば閉じる）。保存するのは一言と relay の ID だけで、相手・時刻・本文は写さない。**本文には足さない**。`--reply-to` が無い・セッションの身元が無いと exit 2。mem が断ると（mode が `on` でない 50・検査 2・件数の上限 56 など）**何も送らず**、契約の task を `failed` にし、この送信が有効にした Auto-Yes と relay を取り下げて mem の終了コードで終わる。`--auto-yes` で今の Auto-Yes の状態を読めなかったときは、有効にする前に止める（exit 99）。`--auto-yes` と一緒なら `--instance` が要る（`--agent` だけでは状態を読む先が無いので、何もせず exit 2）。送れなかったと確定した送信では項目を閉じる（Issue #4226） | - |
| `--stop-pattern <p>` | Auto-Yes停止条件（正規表現、ターミナル出力への照合。[auto-yes の注意](#--stop-pattern-はターミナル出力への照合コマンドの抑止には使えない)参照） | - |

> `--instance` の詳細（ID規約・rosterとの関係）は [マルチセッション（1エージェント複数セッション）](#マルチセッション1エージェント複数セッション) を参照してください。

> **送り先は `--instance` で指定してください（Issue #1638）**。`--agent` を受け付けないコマンドが
> 1つだけあります（`wait`）。`send --agent codex` と書いて `wait` に何も付けないと、
> **待つ相手は worktree の既定エージェント**になり、Codex 用に切った worktree で黙って
> Claude Code の完了を待つことになります。`--instance` は 5 コマンド全てが受け付けるため、
> ワークフロー全体を同じフラグで書けます。

### 契約タスクのセッションと別のセッションを起動しない（Issue #4863）

作業木に env-clean の基準を持つ契約タスクが開いている（`running` / `waiting_input` / `verifying` / `failed` / `not_started`）とき、そのタスクのセッション以外の、動いていないセッションを `send` / `ask` で起こそうとすると、サーバーは起動も打鍵もせずに 409 `EXTRA_SESSION_REFUSED`（`sendOutcome: not_sent`）で断り、CLI は exit 36 で終わります（`ask --json` は `{ worktreeId, instanceId, cliToolId, sent: false, refusal }` を stdout に出します）。`--contract` 付きの送信、`ask --headless`、`--allow-extra-session` 付きの送信、開いているタスクが無い作業木への送信は今までどおり通ります。

断りの最初の行は `Error [EXTRA_SESSION_REFUSED]: <理由>` です。理由はタスクの ID・状態・始めた日時・そのセッション名と、代わりの宛先（`--agent <道具> --instance <id>`）・`--allow-extra-session` を名指しします。そのタスクのセッションへ送るには、理由に書かれた `--agent <道具> --instance <id>` で送り直してください。別の止まったセッションをあえて起こすときだけ `--allow-extra-session` を付けます（`ask --headless` では無視されます）。断りの前に済んだ段の行（`Relay registered:` など）は先に出ます。relay は取り下げ、`--note` の項目は閉じます。Auto-Yes は、この送信が入れたと確かめられた時だけ切り、確かめられない時（`--auto-yes` だけの送信など）は入ったままにして、切る命令を stderr に出します。

`--allow-extra-session` を付けて起こしたセッションは、基準を取った時に無かった物なら、開いているタスクの env-clean に増えたセッションと数えられ、そのタスクの検証が落ち得ます。

限界:

- 終わっても `running` のまま残ったタスクがあると断られ続けます。逃げ道は `--allow-extra-session` です
- 前のワーカーのセッションも、そのタスクが開いている間は許す側に入ります
- 名前を作れないタスク（知らない道具）と、基準のファイルが無いタスク（env-clean を使わない・30 日で消えた）は断る理由になりません
- 起動の登録が済む前の短い間や、健康の確かめに落ちた claude の pane は「動いていない」と読まれ、断られ得ます（何も打っていません）
- 基準を取った時に在った別のセッションでも、止まった後の起動し直しは断ります（env-clean は増えたと数えない）。逃げ道は `--allow-extra-session` です
- タスクが `pending` の間（契約の本文を送り終えるまで）の起動は断りません。後の検証は落ち得ます
- 判定の後、起動の途中でタスクが作られた時は断れません。後の検証は落ち得ます
- 前の開いているタスクや `pending` のタスクのセッションへの送信は通りますが、今のタスクの検証は落ち得ます（env-clean が見逃すのは、検証するタスク 1 つのセッションだけ）
- 画面・印の無い古い CLI・API を直に打つ script からの起動は断りません
- `/multi-stage-issue-review`・`/multi-stage-design-review`・`/cause-analysis` などの台本は、契約のタスクが開いている作業木では exit 36 になり得ます（台本の直しは別の Issue）

### Antigravity への送信の柵（Issue #4437）

**Antigravity への送信の柵（既定）** — 利用形態を申告していないあいだ、antigravity の instance への `send`・`ask`・`respond`（厳格モードを含む）は、CommandMate のセッションの中・Schedule・AI エージェントの中・起点の分からない呼び出し（端末の無い実行など）から送られたものを、何も打たずに断ります（exit 33）。antigravity を端点にする relay（`send --reply-to`・`ask --async`）も作れません（exit 33。relay のほかの拒否の exit 2 とは別）。画面と、端末で人が打つコマンドは今までどおり送れます。名簿に無い instance をアドホックに指定した relay（`send --agent antigravity --instance <名簿に無い id> --reply-to …`）も、端末からを含め `--agent` の tool で判定して断ります（Issue #4496。以前は worktree の既定の tool で判定したため、端末からは relay が開いて打鍵まで進み exit 0 でした。今は exit 33。tool を決められない端も断ります）。名簿に無い端は、`--agent` の tool と、配送が使う worktree の既定の tool の両方で判定するので、既定が antigravity の worktree へは `--agent claude` のアドホックでも relay を作れません（exit 33）。

例外は `ask --headless`（Issue #4698）だけです。tmux へ打たず CLI が公式の `agy -p` を 1 回起こすもので、申告に関係なく端末と AI のセッション（CommandMate のセッション・Claude Code）からは許し、Schedule と起点の分からない呼び出しは断ります（[headless の ask](#headless-の-ask--headlessissue-4698)）。

**CLI の利用上の注意（#4438）**: `instances <worktree-id> add --agent antigravity` と、antigravity の instance への `send`・`ask`・`respond` は、利用上の注意と規約・FAQ のリンクを **stderr だけ**に出します（stdout と `--json` には混ぜません。拒否のときは拒否の理由の行などの後）。出すのは CLI の環境（記録 `antigravity-notice.json` の置き場所。グローバル install なら `~/.commandmate`、ローカル実行（リポジトリの checkout から）なら CLI のパッケージの根で、作業中のディレクトリ（cwd）を基準には決めません）ごとに初めての 1 回で、規約の確認日が変わると再び出ます。記録を読めないとき・書けないときは出して続け、結果と exit は変わりません。

この柵は、Google Antigravity の追加利用規約 6 条と FAQ にうっかり触れないためのものです。送り手の種類は CLI が自分の環境から申告するもので、サーバーは確かめられません。API を直接呼ぶ・環境を変える・古い CLI を使うと、柵を通れてしまいます。**規約を守っていることの保証ではありません。** API キーや企業向けで使う場合は、サーバーの環境変数 `CM_ANTIGRAVITY_USAGE` に `api-key` か `enterprise` を設定してサーバーを再起動すると解けます（CommandMate は資格情報を読まず、申告のまま扱います。CLI を打つ側の環境に設定しても効きません）。規約: https://antigravity.google/terms ／ FAQ: https://antigravity.google/docs/faq （2026-11-16 時点の規約による注意。法的な助言ではありません）

- **申告で変わる製品の柵**: 上の柵（antigravity の instance への `send`・`ask`・`respond` と relay の拒否）と、Schedule・日次サマリー・Auto-Yes の拒否（#4436）は、`CM_ANTIGRAVITY_USAGE` に `api-key` か `enterprise` を申告すると解けます。`ask --headless` は申告に関係なく、端末と AI のセッションから許し、Schedule と起点の分からない呼び出しは断ります
- **申告で変わらない運用の決まり**: CommandMate が AI に許すのは `ask --headless` だけで、申告があっても tmux の対話を AI から打つ道は使いません。最初は、人が見ている間の `ask --headless` だけ（無人の実行・Schedule・Auto-Yes・relay には使わない）。使い始める前に、人が agy の設定で Interactions を改善に使わせない。使う前に今の規約と FAQ を自分で確かめてください。

CLI は送り手の種類を次の順に読み、最初に当たったものを本文の `origin` に付けます（記録用の `originEvidence` も。判定はサーバーの表）。上書きの旗はありません（AI が使えば柵が無くなるため）。

| 順 | 読むもの | `origin` |
|:--:|----------|----------|
| 1 | 環境 `CM_RUN_ORIGIN=schedule`（ほかの値は `unknown`） | `schedule` |
| 2 | 環境 `CM_WORKTREE_ID`・`CM_AGENT_WORKTREE_ID`・`CM_INSTANCE_ID`・`CM_AGENT_INSTANCE_ID`・`CM_CLI_TOOL`・`CM_AGENT_TOOL` のどれか | `session` |
| 3 | `TMUX` があり、セッション名が CommandMate の付けた名前（`mcbd-…`） | `session` |
| 4 | `TMUX` があるのに名前が読めない | `unknown` |
| 5 | AI エージェントの印（今は `CLAUDECODE` だけを確認） | `agent` |
| 6 | 標準入力が端末（TTY）でない（cron・パイプ・多くの AI のシェル） | `unknown` |
| 7 | それ以外（端末で人が打った。自分の tmux で名前が `mcbd-` でないときも） | `terminal` |

読むのは環境と tmux のセッション名だけで、ファイル（資格情報）は読みません。`origin` を付けるのは、断られうる宛先への要求（antigravity・CLI の知らないツール・宛先を指定しない要求）だけです。ほかのツールを指定した要求の本文は今までと同じです。

送る前に書き込む `send`（`--register --role` の名簿とロール、`--contract` のタスク、`--auto-yes` の有効化）は、その書き込みの要求そのものをサーバーが同じ判定で断り（何も書き込まない。`--reply-to` の relay の判定も同じ要求で行う）、exit 33 にします。事前の照会はしません（Issue #4449）。`--auto-yes` を伴う送信は、最初の書き込みの要求で Auto-Yes の有効化も判定します（antigravity の Auto-Yes は端末からでも断られるため、端末からの `send --contract --auto-yes` などはタスクを作る前に exit 33 になります）。断られた送信は、名簿（instances の登録）・ロールの設定・契約のタスク・Auto-Yes のどれも書かれません（次の既知の制限を除く）。宛先を指定しない `send --contract` のメッセージと Auto-Yes は、作ったタスクに記録された宛先（作成時に判定した宛先）へ行き、その後に既定が変わっても既定を解決し直しません（本文に宛先を書いてタスクと食い違えば 400 `task_target_mismatch` で送らない）。

> **既知の制限**（Issue #4466 で直します）:
> - `--reply-to` と `--contract`・`--register --role`・`--auto-yes` を併用し、送信の途中で宛先（既定の宛先や名簿）が変わると、先にタスク（またはロールの設定・名簿の登録・Auto-Yes の有効化）が書かれた後で relay が断られることがあります（exit 33）。メッセージは打たれません。残ったタスクは `failed` になり、その id は stdout に出ていて、stderr の 1 行目は理由ではなく `Task created: …` です。
> - 端末から antigravity へ `--model` と `--auto-yes` を、`--contract` なしで `--role` か `--register` と併用すると、Auto-Yes はメッセージの後に回るため、ロールの保存（または名簿の登録）とメッセージの送信は行われ、その後 Auto-Yes だけが断られます（警告・exit 0。Auto-Yes は有効になりません）。

> **API の打鍵の入口（Issue #4480）**: CLI のコマンドからは使いませんが、pane に打つ API の `POST /api/worktrees/<id>/terminal`（`send` として判定）・`/direct-input`（任意の文字列を打てるので `send`）・`/special-keys`（`respond`）も、本文の `origin` で同じ表に聞きます。`origin` の無い要求（画面）と `terminal` は今までどおり通り、申告の無いサーバーで antigravity に `session`・`agent`・`schedule`・`unknown`（と知らない文字列）からの要求は、何も打たず（`/terminal` は antigravity の再起動もせず）409 `TOOL_POLICY_DENIED`（`sendOutcome: "not_sent"`。`/send` と同じ本文）で断ります。`origin` が文字列でないと 400 です。

> **打鍵の API の送信の操作の鍵（Issue #4684）**: `POST /api/worktrees/<id>/direct-input`・`/special-keys`・`/interrupt` の本文は、`/send` と同じ任意の欄 `operationKey`（`/^[A-Za-z0-9_-]{16,128}$/`）を取ります。同じ worktree で同じ鍵の 2 本目は打たず、1 回目の答えに `replayed: true` を付けて返します（2xx は 200。1 回目が処理中なら待ち、待ち切れたら 409 `code: SEND_OPERATION_IN_PROGRESS`・`sendOutcome: "unknown"`）。1 回目が打っていない答え（409・404）でも同じ答えの再掲になります。別の本文・別の宛先・別の route（`/send` を含む）の同じ鍵は 409 `code: SEND_OPERATION_KEY_CONFLICT`・`sendOutcome: "not_sent"` で何も打ちません。形の違う鍵は 400 です。`commandmate interrupt` は鍵を送らず、答えは今までどおりです。覚えはサーバーのメモリだけで、再起動で消えます。

> **プロンプトの答えの API の送信の操作の鍵（Issue #4684）**: `POST /api/worktrees/<id>/prompt-response`・`/respond` の本文も、同じ任意の欄 `operationKey` を取ります。同じ鍵の 2 本目の答えは打鍵の API と同じです（1 回目の答えに `replayed: true`、処理中の待ち切れは 409 `SEND_OPERATION_IN_PROGRESS`、別の本文・別の route の同じ鍵は 409 `SEND_OPERATION_KEY_CONFLICT`・`sendOutcome: "not_sent"`、形の違う鍵は 400）。`commandmate respond` は鍵を送らず、答えは今までどおりです。`/prompt-response/strict` は鍵を取りません。

> **送信の操作の鍵の既知の限界（Issue #4714）**: worktree の行が消えた後の同じ鍵の再送は 404 で、先の答えは再掲されない（`/respond` を除く各 route は worktree の確認の後で鍵を取るため。存在しない id が鍵の枠を食わないための並び）。`/send` を除く 5 route（`/prompt-response`・`/respond`・`/direct-input`・`/special-keys`・`/interrupt`）が答えを返さずに終わった場合、鍵は 500・`sendOutcome: unknown`（本文『The request ended with no answer』）で最長 10 分（鍵は合わせて 1000 件まで）残り、同じ鍵の再送には同じ答えが `replayed: true` で返る。届いたかは分からないものとして読まれる（#4673 の E3 の設計）。`/send` は送信の処理に入った後に答えなしで終わると 500 `Failed to send message`・`sendOutcome: unknown` で同じく最長 10 分（1000 件まで）残り、入る前なら `sendOutcome: not_sent` で鍵が解放される。

> **注意**: #4449 より前のサーバーに新しい CLI でつなぐと、書き込みの API が方針を判定しないため、断られる送信でもタスクやロールの設定が書かれてから `/send` が 409（exit 33）で断ることがあります。CLI とサーバーは同じ版にそろえてください。

断られたときの stderr の 1 行目は `Error [TOOL_POLICY_DENIED]: <理由>`（relay は `Error [RELAY_TOOL_POLICY_DENIED]: …`）、2 行目は規約と FAQ のリンク、続いて解除の方法と、何も打っていないこと（`sent: false`）です。`--token` の警告などはその後に出ます。`ask --json` と厳格モードの `respond --json` は、stdout に `{ worktreeId, instanceId, cliToolId, "sent": false, "refusal": { code, reason, operation, origin, message, links, unlock } }`（relay は `refusal.endpoint` も）を 1 つ出します。exit 33 は送り直しても同じ結果です。再送・再指示はせず、人に申告の要否を伺います（[exit code ごとの対処](../orchestrate/exit-codes.md)）。

### プロンプト待ちのセッションへは送信できません（Issue #1708）

プロンプトダイアログが開いている間、キー入力は**エージェントに届きません**。ダイアログ自身の
入力欄に溜まるだけです。そのまま `respond` を送ると、その残留テキストごと送信され、
**「回答」ではなく「メッセージ」として届く**恐れがあります。停滞している worker に nudge を
送って状態を悪化させたのが Issue #1708 の実例です。

そのため、サーバがプロンプト待ちを報告している間の `send` は拒否されます。

```
$ commandmate send myrepo-issue-29 "まだ動いてる？"
Error: myrepo-issue-29 is waiting on a prompt. … Answer the prompt first: `commandmate respond myrepo-issue-29 <answer>`.
$ echo $?
2
```

- **`respond` / 特殊キー送信 / prompt-response は拒否されません。** これらはプロンプトを
  解消するための経路なので、塞ぐと回答手段が無くなります
- **タイマー送信も同じく拒否されます。** ガードは送信サービス層（`sendUserMessage`）に置いて
  あり、Web/CLI の送信とタイマー送信の両方がここを通ります。拒否されたタイマーは
  `[prompt_waiting] …` を失敗理由として記録するので、詳細モーダルで理由が読めます
- **拒否は検出できているときだけ効きます。** 検出をすり抜けたフレームはこのガードの対象外で、
  そちらは `wait` の `unclassified`（上記）が受け持ちます
- ペインをキャプチャできない場合は**拒否しません**（fail-open）。誤検知でセッションが
  書き込み不能になる方が被害が大きいためです。**つまりこれは「取りこぼしを減らすガード」で
  あって、「ダイアログに文字が絶対に入らない保証」ではありません**

#### 画面に見えないダイアログでも拒否されます（Issue #1737）

エージェントの hooks が報告したダイアログ（`Notification(permission_prompt)` など）は、
ターミナル側の解析が読めなくても拒否の根拠になります。#1708 の実害はまさに
「**画面からは読めないダイアログ**に nudge を打ち込んだ」ことなので、そこを塞ぐのが目的です。

構造化イベントだけが根拠のときは、拒否メッセージに**脱出手段**が併記されます。

```
$ commandmate send myrepo-issue-29 "まだ動いてる？"
Error: myrepo-issue-29 is waiting on a prompt. … This dialog was reported by the agent's own
hooks and is not visible to the terminal scraper, … it stops blocking sends 5 minutes after it
was reported, or immediately with `commandmate send myrepo-issue-29 <message>
--ignore-structured-prompt` (server-wide: CM_STRUCTURED_SEND_GUARD=off).
```

**セッションが書き込み不能にならないための 3 つの安全弁**があります。hooks は全経路
fail-open で、「人間が答えた」を示すイベントが届かない事故は起こりうるためです。

| 手段 | 使いどころ |
|------|-----------|
| **5 分の上限** | 何もしなくても、報告から 5 分経った構造化 waiting は `send` を止めません（画面に見えているプロンプトには上限はありません） |
| `send --ignore-structured-prompt` | ペインは平常なのに拒否され続けるとき。その 1 回だけ構造化側の拒否を無効化します |
| `CM_STRUCTURED_SEND_GUARD=off` | サーバ全体で構造化側の拒否を切る（サーバ再起動が必要） |

- どの手段も**画面に見えているプロンプトは拒否したままです**。そちらは `respond` で答えられる
  本物のダイアログで、打ち込むこと自体が #1708 の実害だからです
- 5 分の上限が効くのは **`send` の拒否だけ**です。`/current-output` の `isPromptWaiting` や
  `wait` の exit 10 は従来どおり報告され続けます（誤って「完了」と読ませないため）

### 送信中に重なった入力（入力ロック（#3952））

本文の送信（`send` / `ask`・チャット・タイマー・リレー）は、インスタンスごとの入力ロックを持ってから入力欄へ打ちます（Issue #3945）。送信の途中（貼り付け → 確認 → Enter、遅れて現れる貼り付けの観察、取り下げ）に別の打鍵が混ざらないようにするためです。ほかの入力経路の扱いは次のとおりです。

| 経路 | ロック | 送信と重なったとき |
|------|--------|-------------------|
| `respond` / 回答欄（Enter を送る回答）・厳格モードの `respond`・Auto-Yes の回答・Command Code の plan review・codex の起動時と送信前の自動回答（hooks / update / trust / 通知）・copilot と Antigravity のフォルダー trust への自動回答 | 参加する（回答どうしは待ち合わない） | 送信が終わるまで待ち、**画面を読み直して同じ確認が出ているときだけ**打ちます。消えた・変わった・読めない・待ちが 60 秒を超えたときは何も打たず、`respond` は `answer_not_delivered`（`/respond` は 409、厳格モードは exit 40 `session_conflict`）、Auto-Yes は次の周期で判定し直します。回答の途中に始まった送信は、回答の Enter まで待ちます |
| `answer_only` の数字回答（Enter を送らない） | 参加しない | 1 打鍵で Enter が無いため、待たずに打ちます |
| Claude と Gemini の起動時の打鍵（起動コマンドの行・trust ダイアログへの自動回答）（#3975） | 参加する（単独の書き手として。回答とも待ち合う） | 打鍵の間だけロックを持ちます（起動の待機はロックの外）。送信や回答が終わるまで待ち、trust への回答は、その間に送信が入ったときは画面を読み直して同じダイアログが出ているときだけ打ちます。起動の Enter の前に画面を読んだ `respond` は、Enter の後に読み直します |
| 全ツールの起動コマンドの行（codex・copilot・Antigravity・OpenCode・OpenCode V2・Command Code・Vibe Local・Gemini・Claude。Claude は直前の `unset CLAUDECODE` も）（#3981） | 参加する（単独の書き手として。1 回の起動の行を 1 回の保持でまとめて打つ） | 送信や回答が終わるまで待ってから打ちます（起動の待機はロックの外）。送信の中から起動し直すとき（codex の update の後など）は、その送信のロックのまま打ちます |
| 全ツールの停止（`kill-session`・worktree の削除・Stop）の終了キー（Ctrl-C・Ctrl-D・`/quit`・`/exit` など）（#3981） | 参加しない（決定） | 停止を送信の後ろで待たせないためです。送信の途中で停止すると、その送信は途中で失敗します（結果は `lastSend` で確かめてください） |
| ターミナルへの直接入力（WebSocket）・`direct-input`・特殊キー（未送信バーの **Run** を含む） | 参加しない（拒否も待機もしない） | **送信中に打つと、文字が本文に混ざる、または送信の後始末（入力欄の消去・取り下げ）で消えることがあります。** 送信が終わる（応答が始まる）のを待ってから打ってください |
| `interrupt`（Escape） | 参加しない（待たない・送信を失効させない） | 中断を送信の後ろで待たせないためです。本文の入力中に Escape が届くと、その送信は途中で止まることがあります（結果は `lastSend` で確かめてください） |

- copilot の `--model` は、`/model` を打つ直前にもう一度画面を読みます。ダイアログが出ていれば `not-sent`（`prompt-waiting`）、読めなければ `not-sent`（`recheck-failed`）で、何も打ちません。
- 同じセッションの起動は 1 本だけです（Issue #3981）。起動の途中に届いた送信や起動の要求は、その起動が終わるのを待ってから進みます（2 本目の起動はしません）。ただし、入力ロックを持ったまま別の要求の起動に行き当たった送信（Claude と codex の送信）は待たずに、1 キーも打たず `not-sent`（`session-starting`、HTTP 503 `SESSION_STARTING`）で返ります。少し待って送り直してください。順序は「起動の 1 本化が外、入力ロックが内」で固定しています（ロックを持つ側が起動を待つと、起動の打鍵がロックを待つので互いに止まるため）。
  - 待つのは、その起動のツールの起動の期限（起動が始まってから、Claude は 65 秒、他は 35 秒）までです。過ぎても起動が終わらなければ、何も打たずに `not-sent`（`session-starting`、HTTP 503 `SESSION_STARTING`）で返ります。
  - `--model` 付きの送信が、別のモデル（またはモデル指定なし）で進んでいる起動に行き当たったときは、合流せずに HTTP 400 で返ります（何も打ちません）。稼働中のセッションへの `--model` と同じ扱いです。
  - `kill-session` で止めた起動は、もう待つ対象ではありません（次の起動は新しい起動になります）。サーバーの片付けでセッションが止まったとき（リポジトリ削除、`commandmate sync`・リポジトリの scan・restore・clone 完了で消えた worktree のセッションと、同じ機会の `__global__` セッション）は、この扱いになりません。止まった起動が戻る（多くは失敗する）までに届いた送信や起動の要求は、その起動を待ってその結果を受け取ります。待つのは長くても上の期限（65 秒／35 秒）までで、止まった起動が早く失敗すればその時点で次は新しい起動になります（Issue #4032 で記録）。
- Gemini は送信前に入力欄が 15 秒出なければ、何も打たずに `not-sent`（`prompt-not-ready`）で返ります（Issue #3981。以前は待ちを諦めて打っていました）。
- CommandMate が起動した直後の OpenCode V2 への最初の送信は、入力欄のモデルの行（`<agent> · <モデル> <provider> · <variant>`。agent は `Build`・`Plan` など。40 列では `<モデル> · <variant>`。variant の無いモデルでは `· <variant>` が無い）が 3 秒同じ表示になるまで本文を打ちません（Issue #4775）。起動直後の TUI は下位の候補のモデルを表示し、モデルの一覧を読み終えてから既定のモデルに差し替えるため（1 台の機械での観察: 起動から 1.43 秒で下位の候補、2.03 秒から既定）、その間に打つと会話が別のモデル（別の課金先でありうる）で始まっていました。**これは時間による緩和で、モデルの保証ではありません。** 一覧の読み込みがこれより遅ければ、別のモデルへ打って成功と返ります。
  - 待つのは入力欄を見つけてから最大 15 秒です。期限までに落ち着かず、行を一度でも読めたときは、何も打たずに `not-sent`（`opencode-v2-model-unconfirmed`。送信 API は 500＋`sendOutcome: not_sent`、CLI は exit 99）で返ります。`commandmate capture <worktree-id> --pane` でモデルを確かめてから送り直してください。行が変わり続ける pane への relay は、再配送のたびに最大 15 秒待ってから断ります。
  - 行を一度も読めない画面では、15 秒待った後に今までどおり打ちます（最初の送信が 15 秒遅れます。warn のログ `opencode-v2-model-row-unreadable`）。
  - 打つ直前に入力ロックの中で行をもう一度読み、落ち着いた行と違えば最大 2 秒読み直し、戻らなければ何も打たずに `not-sent`（`prompt-not-ready`）で返ります。待ちの間にダイアログが開いたときは、入力欄を待つときと同じ文で断ります。
  - 待つのは、このサーバープロセスが起動した pane への送信だけです（入力ロックの中で行を確かめて打つか、行を読めないまま打つか、セッションを止めるまで。未送信で返ったときは、次の送信も待ちます）。既に動いていた pane・CommandMate の再起動の後の pane・ターミナルへの直接入力（`direct-input`・特殊キー）は待ちません。入力ロックを持って送る呼び手と画面からの送信（ターミナル送信）は、ロックを持つ時間・応答までの時間がこの分（最大 15 秒）長くなります。
- ロックは 1 つのサーバープロセスの中だけのものです。同じ tmux を 2 つのサーバーが使う場合は調停されません。

#### opencode-v2 の `--model`

`send <worktree-id> "…" --instance <opencode-v2 のインスタンス> --model <providerID>/<modelID>#<variant>` は、停止中のインスタンスを起こすときだけ、そのモデルで会話を始めます（Issue #4775）。起動の手順は次のとおりです。

1. インスタンス専用のサーバー（`scripts/opencode-v2/launch.sh`）が応答した後、`GET /api/model` にそのモデル（variant つき）が載るのを、起動の行から 20 秒まで待つ
2. `POST /api/session` で、そのモデルとこの作業木の会話を **1 回だけ** 作る（失敗しても作り直さない）
3. 応答のモデルが指定と同じで、ID が会話の ID の形（`ses…`）のときだけ、その ID を `--session` に渡して TUI を開く
4. 本文を打つ直前に `GET /api/session/{id}` のモデルが指定と同じこと、入力欄の下の行があって `(unavailable)` でないことを確かめる（表示名と幅は比べない）。打った後にもう一度読み、同じと読めなければ成功と言わない（`indeterminate`、`opencode-v2-session-model-after-send`）

1〜3 のどれかが欠けると何も打たず、TUI も既定のモデルでは開きません（`not-sent`、`opencode-v2-model-launch-refused`。送信 API は 500＋`code: OPENCODE_V2_MODEL_LAUNCH_REFUSED`、CLI は exit 99）。ID を渡した後に TUI が入力欄を出さずに終わったときも同じです。4 の打つ前の確認が欠けたときも何も打ちません（`not-sent`、`opencode-v2-session-model-unconfirmed`）。起動の後・最初のキーの前に TUI が終わり（Ctrl-C など）、その `--model` の送信がペインを `--model` なしで起こし直したとき（既定のモデルの TUI）や、その送信の前にセッションが止められ、ほかの手が上げた TUI に当たったときも、その送信は何も打たずに同じ理由で止まります。同じモデルの `--model` 送信が同じ起動に相乗りしたときは、どの送信も同じ扱いです。どの拒否の後も、セッションを止めてから `--model` を付けて送り直します。この起動にも上の「モデルの行が 3 秒同じになるまで待つ」が掛かります。動いているセッションへの `--model` は 400（`model_refused`）、`--model` の無い送信は今までどおりです。

受け入れている限界:

- `--model` の起動ごとに会話が 1 件作られます。失敗した起動では空の会話が OpenCode の一覧に残ります（CommandMate は削除しません）
- OpenCode の内部の API を使います。OpenCode の版で形が変われば、観測した形（v2.4.4）と違うところで未送信に倒れます
- 動いている会話のモデルは指定も確認もできません
- variant を省いた指定は受けません（variant を省いた作成は確かめていないため）。インスタンスに専用のサーバーが無い起動（`--standalone` への退避）も断ります

### 送信の途中で宛先が変わったとき（Issue #4534）

`send`・`ask` の 1 回の送信の間に宛先（worktree の行・instance の tool・OpenCode の dispatch 先）が変わった、または宛先を確かめる読みが失敗したときは、その先のキー・貼り付け・起動・`prompt_async` を打たずに止め、API は 409 `SEND_TARGET_CHANGED` を返します（ターミナル送信 `POST /api/worktrees/:id/terminal` も同じ）。本文は `{ error, code, reason, target, current, requestId, sendOutcome }` です。`reason` は `worktree-gone` / `target-gone` / `tool-changed` / `dispatch-changed` / `unreadable`（確かめる読みが失敗した。宛先が変わったとは限らない）、`target` は送ろうとした宛先、`current` は今の名簿での解決（分からなければ `null`）。止める前に起動・入力欄の消去・`/model` が済んでいることがあるので、文は「何も入力していない」とは言いません。

- `sendOutcome: not_sent`（本文の入力が始まっておらず、結果の分からない dispatch も残っていないときに止めた。dispatch の前か、最初の POST が 4xx で確実に断られた後）: **exit 34**。名簿を読み直してから送り直せます
- `sendOutcome: unknown`（本文の入力が始まった後か、結果の分からない dispatch が残っているときに止めた）: exit 99 のまま。本文が届いているかもしれないので、先に `commandmate capture <worktree-id> --pane` で確かめます。結び付けた relay は取り下げません
- stdout には何も足しません。stderr には今の再送の注意の行の後に `Error: <サーバーの文>` が 1 行出ます
- `lastSend.reason` は `target-changed`。timer の失敗の理由は `[target_changed] …` で始まります（届いたか分からないときは、その前に `[delivery_unknown]` が付きます）。起動の途中で止めたときは、起動失敗の通知を出しません
- relay の予約の喪失（500・`code` 無し）・`PROMPT_WAITING`・`roster_changed`（exit 31）・`TOOL_POLICY_DENIED`（exit 33）の答えは変わりません

### worktree ID の調べ方

```bash
# 全ID一覧
commandmate ls --quiet

# ブランチ名でフィルタしてID取得
commandmate ls --branch feature/101 --quiet
# → commandmate-issue-101

# worktree IDプレフィックスでフィルタ（同一プレフィックスのworktree絞り込み）
commandmate ls --id commandmate-issue- --quiet
# → commandmate-issue-101

# 変数に格納
WT=$(commandmate ls --branch feature/101 --quiet)
commandmate send "$WT" "実装してください"
```

> **ID はブランチを切り替えても変わりません**（Issue #1621）。以前の ID は
> `<リポジトリ名>-<ブランチ名>`（例 `mycodebranchdesk-feature-101`）で、同じディレクトリで
> `git checkout` するたびに別物になっていました。現在の ID は **worktree ディレクトリに
> 一度だけ**採番され、以後は checkout でも detached HEAD のコミットでも変わりません。
> ブランチ名は `commandmate ls` の NAME 列（`--json` の `branch`）に出ます。
>
> **以前の ID もそのまま使えます。** ID が変わった worktree については旧 ID が記録され、
> `send` / `wait` / `capture` / `respond` / `auto-yes` / `instances` / `verify` の
> `<worktree-id>` 引数と、ブラウザの `/worktrees/<旧ID>` が引き続き解決されます。
> `ls --id` の**前方一致だけは現在の ID に対して**行われます（旧 ID は完全一致でのみ解決）。
>
> ブラウザ URL は **HTTP 308 で現在の URL へ転送**されます（Issue #1645、実サーバで実測）。
> `/terminal` や `/files/...` などのサブパスとクエリも保持されるので、ターミナル画面の
> ブックマークはターミナル画面に着地します。
>
> **既存 worktree の ID はサーバ再起動時の migration で一度だけ振り直されます。** 稼働中の
> tmux セッションは起動時に新しい名前へ追従しますが、**並列ワーカーを動かしていない
> タイミングで当てる**こと — 監視スクリプトが旧 ID を握ったままだと、セッションは生きて
> いるのに `send` / `capture` が届かないという切り分けの難しい状態になります。

---

## commandmate wait

指定worktreeのエージェントが完了するまでブロッキング待機します。

> **完了判定は `sessionStatus === 'ready'`（かつ未分類フレームでない）またはセッション消滅。**
> エージェントが要求した作業を実際にやり遂げたかどうかは `--verify` / `--require-work`（下記）で
> 確かめてください。
>
> Issue #1839 で**ターン成立の判定が 1 つだけ入りました**。hooks が有効なインスタンス
> （`sessionStatusReason` が `hook_*`）で、この `wait` が開始した後にエージェント自身が
> ターン開始を報告している場合、**そのターンの `Stop` が届くまで完了とみなしません**
> （[ターン成立の判定](#ターン成立の判定issue-1839)）。hooks が来ていないセッションの挙動は
> 一切変わりません。

### 使用方法

```bash
commandmate wait <worktree-id> --timeout 300
commandmate wait <id1> <id2> --timeout 600          # 複数同時待機
commandmate wait <worktree-id> --on-prompt agent     # プロンプト検出で返却（デフォルト）
commandmate wait <worktree-id> --on-prompt human     # プロンプトは人間がUIで応答
commandmate wait <worktree-id> --stall-timeout 120   # 出力変化なしの検出
commandmate wait <worktree-id> --instance codex      # codex のセッションを待つ
commandmate wait <worktree-id> --verify               # 完了検知後に全ゲートを実行
commandmate wait <worktree-id> --require-work         # 完了検知後に work-evidence のみ実行
commandmate wait <worktree-id> --fail-on-upstream-fault  # 上流障害で composer に戻ったら exit 11
```

> **`wait` に `--agent` はありません（Issue #1638）**。送り先エージェントの指定は
> `--instance` で行ってください（`--instance codex` はそのCLIツールのプライマリインスタンスを指します）。
> `send --agent codex` と書いて `wait` に何も付けないと、`wait` は
> **worktree の既定エージェント**を見るため、まだ動いている codex を横目に「完了」を返しえます。
> 1回の `wait` に指定できる `--instance` は**1つ**で、引数の全 worktree に適用されます。
> インスタンスが異なる worktree は `wait` を分けてください。

### オプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--timeout <sec>` | 最大待機時間（秒）。コマンド開始から数える 1 つの期限で、ポールの前の取得（`--instance` の解決・capabilities、`--verify` / `--require-work` の task 一覧）とポールごとの取得（`current-output` と台帳 messages）を、本文を読み終えるまで含めて打ち切る。サーバーが応答しなくても期限で exit 124 になり、その後のポールや検証は行わない（Issue #3974 / #3983）。完了を検知した後の検証（`--verify` / `--require-work`）は含まない（検証は期限で中断されない）。`ask --timeout` も同じ期限だが、送信の POST（`--async` では relay 登録の POST も）は中断せず、返ってきた時点で期限を過ぎていれば「送信は済んでいる」と書いて exit 124（`--async` は relay ができていれば exit 0）。`--async` の relay の両端の解決は期限に含む。完了後の返答の読み（この依頼の帰属 `GET /api/asks/:askId`）も含まず、各取得は返答の猶予（15 秒）で打ち切り、そこで決まらなければ `unmatched/grace_expired`（または `turn_incomplete`・`send_unknown`）で exit 0。画面は読まない（Issue #4344）。送信の前の `GET /api/asks/capabilities` は期限に含む | 無制限 |
| `--on-prompt <mode>` | プロンプト検出時の動作（agent / human） | agent |
| `--stall-timeout <sec>` | 出力変化なしのタイムアウト（秒）。`--timeout` と同じく、応答しない取得もこの期限で打ち切る（exit 124） | - |
| `--instance <id>` | 対象インスタンスID（`<agent>` または `<agent>-<n>`）。**送り先指定はこのフラグのみ**（`--agent` は無い） | エージェントのプライマリインスタンス |
| `--verify` | 完了検知後に検証ゲートを全件実行し、その判定で終了コードを決める | 無効 |
| `--require-work` | 完了検知後に work-evidence ゲートのみ実行する | 無効 |
| `--fail-on-upstream-fault` | composer に戻った時点で上流障害の署名が画面にあれば exit 0 ではなく **11** を返す（Issue #1839）。完了の根拠が `hook_stop` のときは、画面が落ち着くまで（500ms 間隔で 2 回続けて同じ画面、上限 5 秒、`--timeout` を超えない）待ってから判定する。障害の行がある画面でも `Stop` が来ていれば同じく待つ（Issue #3956） | 無効 |

### 終了コード

| コード | 意味 | 次のアクション |
|:------:|------|---------------|
| 0 | 正常完了（`--verify` 指定時は検証にも合格） | `capture` で結果取得 |
| 10 | プロンプト検出（`--on-prompt agent` 時） | `respond` で応答し、再度 `wait` |
| 11 | 上流障害（`--fail-on-upstream-fault` 指定時。`ask` は常時、Issue #1839 / #3011）。`id=context-limit` は文脈上限で、`instances <wt> kill <instance>` で新しいセッションにして送り直す。`id=model-capacity` は同じモデルでは答えないので、別の instance・別のモデルへ送る（#3936） | **`verify` を回さず**時間をおいて同じ内容を再 `send` |
| 20 | 検証ゲート不合格（`--verify`） | `verify --json` で失敗ゲートを確認し修正 |
| 21 | 作業証跡ゼロ（コミットも未コミット変更も無い）／セッションが一度も稼働していない | エージェントが着手していない。再度 `send` |
| 124 | タイムアウト | `capture` で状況確認、再度 `wait` or 中断 |

> **exit 21 が出たときは、まず送り先の解決を疑ってください（Issue #1884）**。
> `Not started: <id> has no running <agent> session for instance <x> (resolvedBy=...)` の
> 末尾が**解決の根拠**です。`resolvedBy=worktree-default` なのに `--instance` を渡している場合、
> その instance は roster にも無くツール名でもないため **worktree の既定エージェント**を
> 見に行っています（`commandmate instances <id>` で roster を確認してください）。
> `resolvedBy=fallback` は worktree 自身に CLI ツールが記録されていないという別の異常です。
> #1884 以前のサーバーはこの末尾を返さないので、**末尾が無いこと自体**が
> 「サーバーが `--instance` のツールを解決しない版である」ことを意味します。

### --verify / --require-work（Issue #1544）

`wait` の成功条件を「エージェントが止まった」から「**検証に合格した**」へ引き上げます。

- `--verify`: 全ゲート（work-evidence + `.commandmate/verify.yaml` の宣言ゲート）を実行
- `--require-work`: work-evidence ゲートのみ実行。全ゲートを回す前の安価な事前確認に使う。
  契約が求めるゲートの一部だけの run なので、合格でも不合格でも task の状態は動かない（契約が求める全部が work-evidence だけのときは動く。[verify --gates と task の状態](#wait---verify-との連携)）
- 両方を同時指定してもエラーにはならない。work-evidence は常に全ゲートに含まれるため `--verify` が包含する
- **opencode を名指しした run だけ、work-evidence に第 2 の証跡が加わる（Issue #2043）**。
  git が「コミットも未コミット変更も無い」と判定した**その分岐でのみ**、opencode 自身の diff 台帳を参照し、
  ファイルが挙がっていれば合格にする（log_tail に `opencode session diff: N file(s) changed` が出る）。
  **`--instance` で opencode を名指ししたときだけ**参照する ―― work-evidence の git カウントは
  worktree 単位なので、名指しの無い `wait --verify` が同じ worktree の opencode ペインの diff を
  他ツールの判定に流用しないための制限。`requireCommit` は緩めない。
  これが要るのは、worktree 詳細に付いた **「このターンを取り消す（revert）」が、
  作業ツリーを git から見て「何もしていない」状態にしうる**ため。
  なお opencode の台帳は git snapshot なので、`.gitignore` された作業は opencode 側も見えない（実測）。
- 検証は**完了検知できたときだけ**走る。プロンプト検出（10）やタイムアウト（124）はそのまま返し、検証しない
- 複数 worktree を指定した場合、完了検知は並行・検証は**直列**。サーバ側が同時実行数を制限しているため
- 複数 worktree の終了コードは優先順位 **10 > 11 > 20 > 21 > 124** で集約される（Issue #1839 で 11 を追加）
- exit 11 は検証を**回しません**。走らなかったターンにゲートの判定を出すこと自体が、
  この Issue が終わらせにきた誤帰属です

```bash
commandmate wait "$WT" --timeout 1800 --verify
case $? in
  0)  echo "検証合格" ;;
  10) commandmate respond "$WT" "yes" ;;
  20) commandmate verify "$WT" --json ;;   # 失敗ゲートの詳細
  21) echo "エージェントが何も作っていない" ;;
esac
```

### --on-prompt の動作

| モード | 動作 |
|--------|------|
| `agent`（デフォルト） | プロンプト検出で即座に exit 10 で返却。stdoutにプロンプト情報をJSON出力 |
| `human` | プロンプト検出してもブロック継続。人間がブラウザUIで応答するまで待機し、最終的に exit 0/124 で返却 |

### プロンプト検出時のJSON出力（exit 10）

```json
{
  "worktreeId": "localllm-test-main",
  "cliToolId": "claude",
  "type": "yes_no",
  "question": "Do you want to proceed? [Y/n]",
  "options": ["yes", "no"],
  "status": "pending"
}
```

Issue #3755 以降、exit 10 の JSON には `observation` が加わります（プロンプト・選択リスト・未分類画面の 3 つの検出経路の exit 10 に付きます。`wait` が exit 10 を返すのはこの 3 経路だけです）。中身は [`commandmate prompt --json`](#commandmate-prompt) と同じで、exit を決めた同じ capture から読んだものです。終了コード・待機・猶予は変わりません。`autoYesSuppression` は従来どおりですが（Issue #3798 以降、記録とサーバの応答の両方に待ちの区間の ID があれば ID の一致で判断し、記録の古さは問いません。どちらかに ID が無いときだけ 1 分以内の記録を採ります。どちらの場合も、Auto-Yes がその待ちに答える前に書かれた記録はこの待ちの理由と読まず、猶予を続けます。push の通知の判定と同じです）、記録の時刻だけで「答えなかった理由」と読まず、`observation.autoYes` の `pollerRecord` と `contractEvaluation` を見てください。古いサーバでは `observation` は付きません。

### exit 10 の `type`（種別）

`wait` が「人間待ち」と判断する事由は 3 種類あり、**すべて exit 10** で返ります。
新しい exit code を作らないのは、既に exit 10 で分岐している呼び出し側
（dispatch runner の `--auto-yes` 等）を壊さないためです。種別は `type` で判別します。

| `type` | 意味 | 応答方法 |
|--------|------|----------|
| `yes_no` / `multiple_choice` | プロンプトを検出・解析できた | `commandmate respond <id> <答え>` |
| `selection_list` | 矢印キー選択 UI（Codex の pager / `/model`、antigravity の権限メニュー、**opencode の permission ダイアログ**（`Allow once / Allow always / Reject`、Issue #1893）、**opencode のダイアログ全般**（セッション一覧 `ctrl+x l` / エージェント一覧 `ctrl+x a` / タイムライン `ctrl+x g` / コマンドパレット `ctrl+p` / ピッカー。`sessionStatusReason` は `opencode_modal_overlay`、閉じるのは `Escape`、Issue #2112）等、Issue #1628）。選択肢としては解析できない | `commandmate respond` ではなく矢印キー相当の特殊キー送信 |
| `unclassified` | **対話中の画面なのに検出層が分類できなかった**（Issue #1708）。`isUnclassifiedActive` が **60 秒連続**で立った場合のみ返る | 生ペインを見る: `commandmate capture <id> --pane` |

> **`selection_list` に `commandmate respond <id> <番号>` を送らないこと（Issue #1893）。**
> opencode の permission ダイアログは番号を持たないボタン列で、実測（1.18.21）では数字キーは無反応です。
> 数値回答はテキストとして送られたあと Enter が続くため、**ハイライトされているボタン（既定は `Allow once`）が
> 確定します** —— `respond <id> 3`（Reject のつもり）が承認に化けます。矢印キー相当の特殊キー（←/→ ＋ Enter）
> か、Web UI の NavigationButtons を使ってください。

`unclassified` は「検出漏れそのものを停止事由にする」ための安全網です。検出層をすり抜けると
auto-yes も契約の `autoYes` ポリシーも exit 10 も一切発火しないため、以前は `--timeout` を
使い切るまで誰も気づけませんでした。**瞬間値では止めません**（再描画中のキャプチャで 1 回だけ
立つことがあるため）。途中で分類できた時点で滞留カウンタはリセットされます。

`--on-prompt human` では、他の 2 種別と同様に stderr に理由を出して待機を継続します。

`--timeout` / `--stall-timeout` を 60 秒未満に設定した場合は常にそちらが先に効きます（この滞留判定は
長い待ちを先回りするためのもので、短い待ちを延ばすものではありません）。

> **この段落の要点は `commandmate wait --help` にも出ます（Issue #1926）。** 滞留判定は専用フラグを
> 持たない停止事由なので、オプション一覧を読んだだけでは存在に気づけません。60 秒・exit 10・
> `--stall-timeout` / `--timeout` との優先関係・`capture --pane` への導線を `--help` の
> `Unclassified frames` 節に置いています。

#### opencode で `unclassified` になったら、まずサイドバーを疑う（Issue #2095）

opencode のサイドバー（`ctrl+x b`、または `ctrl+p` パレットの `Show sidebar`）は、
**キャプチャの行を transcript と共有します**。ON の間はターンの終了マーカーが隠れるため、
**終わったターンが `running` / `unknown_frame` のまま**になり、60 秒後に `unclassified` で
exit 10 します。既定の 80 桁でも起こります（Issue #2046 の実測）。

`wait` はこのとき stderr に原因を出します。

```
Unclassified interactive frame on wt-1 for 60s (status=running/unknown_frame). …
 Cause: paneObstruction=opencode_sidebar — a second column is sharing rows with the
 transcript (it reads "/private/tmp/…"), which covers the marker that ends a turn.
 Press `ctrl+x b` in the pane to close opencode's sidebar.
```

`commandmate capture <id> --json` の `paneObstruction` にも同じ判定が出ます。

```bash
commandmate capture wt-1 --json | jq '.paneObstruction'
# { "id": "opencode_sidebar", "matchedText": "…", "at": 1756…  }
```

**復帰手段は opencode のペインで `ctrl+x b` をもう一度押すことだけです。Escape では戻りません**（実測）。
CommandMate のクイックキー列からは送れません —— このキーは #2046 の実測を受けて意図的に外してあり、
special-keys API も 400 を返します。Web UI の端末画面（PC / モバイル）には、
この状態のあいだ `ctrl+x b` を案内する警告バーが出ます。

`paneObstruction` が `null` なのは「サイドバーが無い」ではなく「レイアウトを読めなかった」です
（permission ダイアログが出ていると入力ボックスの下辺ごと隠れます）。all-clear として扱わないでください。
opencode 以外のツールでは常に `null` です（そもそも判定しません）。

#### `ready` は必ずしも「完了」ではありません

`isUnclassifiedActive` は、`sessionStatus=running` で、理由が `no_recent_output` / `unknown_frame` /
`default` のいずれかのときに立ちます（検出層のどの規則もそのフレームを読めなかった状態。Issue #2011）。

```
sessionStatus=running && reason ∈ {no_recent_output, unknown_frame, default}
```

`no_recent_output` は、出力が約 5 秒（`STALE_OUTPUT_THRESHOLD_MS`）止まったフレームに付く理由で、
`running` のまま出ます（以前は `ready` に反転していましたが、止まった作業を「完了」と呼ばないために廃止されました）。
`ready` で `no_recent_output` を返すのは、この廃止より前のサーバーだけです。

そのため **`isUnclassifiedActive` が立っている間は `wait` は完了判定を行いません**。
本物の完了は `ready`/`input_prompt`（エージェントが composer に戻った状態）で、こちらはフラグを
立てないため従来どおり最初のポーリングで exit 0 になります。セッション自体が消えた場合も従来どおり
exit 0 です。

#### セッションの状態を読めない間は 60 秒まで待つ（Issue #5027）

tmux が時間内に答えないと、サーバーはセッションが動いているかどうかを決められません。このとき「動いていない」とは答えず、
503（`code` は `session_state_unreadable`）を返します。セッションは止めていません。`wait` はこの 503 に限って待ち続けます。

- 最初の 503 から **60 秒**まで、5 秒おきに聞き直します。stderr に `Note: the state of the session on <id> cannot be read right now ...` を
  1 行だけ出し、stdout には何も出しません。この間は完了と言わず、`--verify` の検証も始めません
- 1 回でも読めたら、いつもの判定に戻ります。その後また読めなくなれば、60 秒を数え直します（知らせも 1 行出ます）
- 60 秒を超えても読めなければ exit **99** で終わります。`capture` か画面で様子を見てから、もう一度 `wait` してください
- `--timeout` / `--stall-timeout` が先に来れば、そちらが優先です（exit **124**）
- 60 秒は固定で、変えるフラグはありません。別の `code` の 503 やほかのエラーは、これまでどおりすぐに終わります
- `ask` の返答待ちも同じです（`ask` は `wait` と同じ待ち方を使います）。`ask` の送信そのものが 503 で断られたときは、待たずに exit 99 です
- `ask` の**返答待ち**が 60 秒を超えて exit 99 で終わったときは、**依頼は届いています**。頼み直さず（2 回届きます）、`wait` か `capture` で続きを見てください

#### バックグラウンド作業を残して止まったターンは保留される（Issue #2614 / #3430 / #3451）

エージェントが「未完了のバックグラウンド作業（`schedule` のタイマー、バックグラウンドで走らせたコマンド、
`Monitor` など）を残したまま、作業が終われば自分で再開する」と報告してターンを閉じることがあります
（`structuredEvents.closedDetail` が `self_resume_pending`。欄の無い古いサーバーでは `structuredEvents.lastEventDetail` が
`self_resume_pending` の `stop`）。`closedDetail` はターンを閉じた `stop` から読むので、Claude が `stop` の 60 秒後に出す
`idle_prompt` では変わりません（Issue #4613）。ワーカーが作業を終えたように
見えても、このとき `wait` は完了を返さず、**その `stop` を最大 30 分（`SELF_RESUME_HOLD_MS`）保留**します。

- 保留中は stderr に `ended its turn with background work still running` と出し、待機を続けます
  （完了後の出力には `heldForSelfResume=<秒>` が付きます）
- 保留は、間に確認画面が挟まっても続きます（Issue #4879）。保留が解けるのは、エージェントが再開して新しいターンが
  始まったとき（そのターンの `stop` で完了とします）、次の `stop` が届いたとき、セッションかエージェントのプロセスが
  終わったとき、下の 30 分の上限に達したときです
- 次の 3 つでは、バックグラウンド作業が続いていても完了と言うことがあります
  - 確認画面が出た後に始めた `wait`（exit 10 や 124 の後にやり直した `wait` を含む）。バックグラウンド作業のことを
    知らないことがあります。前の `wait` がその `stop` を読んでいて、やり直した `wait` が知りえないときは、exit 10 と
    124 のどちらでも、stderr に
    `Note: ... background work was still running ...` の 1 行が出ます（`stop` から 30 分を過ぎたときは出ません。
    stdout の JSON は変わりません）。避けたいときは、初めから `--on-prompt human` で待ち、確認画面には別の端末か画面で
    答えます。ただし `--timeout` を短くしすぎると、同じことが起きます
  - 確認画面が出る前に始めた `wait` でも、`stop` のすぐ後（`wait` が状態を読む間隔、約 5 秒以内。状態を読めない間は
    もっと長いことがあります）に確認画面が出たとき。`wait` がその `stop` を一度も読めず、バックグラウンド作業のことを
    知らないままになることがあります。初めから `--on-prompt human` で待っていても起こります。この形では、完了でも
    exit 10・124 でも、上の `Note:` は出ません。完了と出ても、確認画面の直後なら、端末の画面で作業が残っていないかを
    確かめてください
  - エージェントの質問（`AskUserQuestion`）に答えた後。答えると新しいターンが始まり、保留が解けます
- 30 分は `stop` の時刻から数えます（サーバーとの時計のずれで `stop` が未来に見えるときだけ、この `wait` が最初に見た時刻から）。上限に達しても再開しなければ、
  `Note: ... completing on that stop` を出してその `stop` で完了とします
- 対象のツールは **Antigravity**（Issue #2614）と **Claude**（Issue #3430。`run_in_background` の `Bash`・
  `Monitor`・バックグラウンドのサブエージェントが未完了のとき。transcript から判定し、判定できなければ
  従来どおり完了扱い）です。ほかのツールの `stop` は保留しません
- `--timeout` / `--stall-timeout` は 30 分より短ければそちらが優先です（保留の途中でも exit 124 になります）

#### 次の依頼を送る前の待ちは `wait` で行う（Issue #3337）

`capture --json` の `sessionStatus` を読んで `ready` になったら送る、という待ち方はしないでください。
`sessionStatus` は 1 回の画面の読みを含む値で、ターンの途中で `ready` に見えることがありました
（codex 0.160.0 の長いターンで、作業中の表示が読めなかったフレーム）。そこで送ると、実行中の
ターンに割り込みます。`commandmate wait <id> --instance <name>` は、エージェント自身がターンの
終わり（`Stop`）を報告するまで完了にしないので、こちらで待ってから送ります。

サーバー側でも、codex が hooks を出しているとき（`structuredEvents.source.kind` が `hooks`）は、
画面の読みだけでターンを閉じなくなりました。`Stop` が来ないと分かるとき — 30 分何も届かない
（`closedBy: 'stale'`）か、画面が中断を示しているとき（`■ Conversation interrupted`。中断では
`Stop` が来ないことを実測済み） — だけ、画面で閉じます（`closedBy: 'scraper_evidence'`）。
リレーの返答の送信も、同じ規則で待ちます。Claude などほかのツールと、hooks の無いソースは、
従来どおり画面でターンを閉じます（Claude の中断は、`Interrupted` の行が出る形と、送った文が
入力欄に戻るだけの形があり、どちらも `Stop` が来ないため）。

#### 同じインスタンスへ重ねて `ask` しない（Issue #3955）

同じインスタンスへの `ask`（または `send`）は、前の `ask` が返ってから送ってください。ターンの
実行中に届いた 2 本目の依頼を、エージェントがそのターンに入れて返答を 1 つにまとめることがあります
（codex 0.164.0 の実測。画面に「Messages to be submitted after next tool call」）。すると 2 本の `ask`
が同じ返答を読み、**先に送った側に後の依頼への返答が返る**（またはその逆）ことになります。どちらも
exit 0 で、本文は両方とも届いています（入力欄の問題ではありません）。

`ask` はこの重なりを見つけると、返答と終了コードはそのままに、標準エラーへ `overlapped: …` を 1 行
出し、`--json` に `"overlapped": true` を足します（重ならなかったときはキーごと出しません）。
この印が付いた返答は、自分の依頼への返答とは限りません。必要なら 1 本ずつ送り直してください。
Issue #4344 以降、返答を出すかどうかはこの依頼の帰属が決めます（共有されたターンは `ambiguous/shared_turn` で
`"reply": null`。[`commandmate ask`](#commandmate-ask)）。この行はその横に出る警告のままです。
見つけるのは次の 2 つです。

- 送った時点で、そのインスタンスが別のターンの途中だった（後から送った側。ターンの開始を hooks で
  報告するツールだけ。送る前に終わっていたターンは数えません。そのターンが最初の確認より前に終わって
  いても見つけます。サーバーは本文の入力を始めた瞬間にターンが開いていたかを読み、send API の応答に
  `turnOpenAtSend: true` / `false` で返します（不明のとき＝hooks がターンの開始と終了を報告しない
  ツール、入力開始を報告しない送信経路、送信の中での再起動のときはキーを付けません）。キーがあれば
  `ask` はその値だけでこちら側を決めるので、最初の確認より前に自分の依頼の新しいターン記録へ置き換わって
  も見つけ、送ってから入力までの間に終わったターンは数えません。キーが無いときは従来の判定です（#3957）
- 送ってからターンが終わるまでに、別の依頼がそのインスタンスに届いていた（先に送った側。チャット
  履歴の `user` 行で見ます。ターンの終わりはサーバーが記録した終了時刻で、`Stop` の後に届いた次の
  依頼は数えません。履歴が直近 30 行を超えても送信以降の `user` 行は取りこぼしません）

`--instance` / `--agent` を省いた `ask` では、自分の依頼が入ったインスタンスを履歴から特定し、その
インスタンスの行だけを見ます。特定には送信からターンの終わりまでの行だけを使い（後から別のインスタンス
へ送られた同じ本文は数えません）、特定できないとき（同じ本文がその間に複数のインスタンスへ届いたなど）は
2 つ目の検出をしません。

#### relay 配送と送信の結合（Issue #3957）

relay 配送（`ask --async` / `send --reply-to`）は、relay を**その依頼の送信に結び付けて**返答を選びます
（新しい CLI と新しいサーバーの組み合わせ）。

- CLI は `POST /api/relays` に `bind: true` を付けて relay を開き、応答の `bindMode: "bound"` を確かめてから、
  送信（`POST /api/worktrees/:id/send`）に `relayId` を付けます。送信 API はセッションの起動など副作用の前に
  relay を予約し（宛先違い・不正な ID は 400、閉じた・期限切れ・予約済みは 409。どれも何も入力しません）、
  本文の最初のキーの直前に「入力の境界」（時刻と、そのときターンが開いていたか）を記録します。記録できなければ
  入力を始めません
- 返答は、境界より後に終わったターンのものだけを使います。送信が成立する前に終わったターンは候補として
  保留し、成立した時点で**境界以降の最も早い候補**を採ります。入力ロックの待ち中に終わった別の依頼の返答や、
  送信に失敗した依頼に返答が届くことはありません。確認待ち（prompt）の通知も同じ条件で、送信の成立時に
  まだ開いている確認だけを伝えます。確認の通知を送っている最中に返答ができたら、通知の後に届けます
- 送信 API は応答に `sendOutcome`（`sent` / `not_sent` / `unknown`）を返します。CLI（`send` / `ask`）は
  **その要求の応答だけ**から、送信を `sent`・`not_sent`（何も入力していないと証明できた）・`unknown`
  （どちらとも言えない）に読みます（Issue #4535）。`not_sent` は、この要求は打っていない、の意味で、
  1 回目の送信が打たれていない事までは言いません。`not_sent` と読むのは、JSON の応答が `sendOutcome: "not_sent"`
  か送信の前にだけ返す `code`（`model_refused`・`RELAY_BIND_INVALID` など、古いサーバー向け）を持つとき、
  認証・IP 制限の拒否（401 `AUTH_REQUIRED`・403 `IP_DENIED`）、ツールの利用方針の拒否（exit 33）、
  `ask` の `sendState: "not_sent"`、接続そのものの拒否（`ECONNREFUSED`。IPv4・IPv6 の両方を試したときは
  全部が拒否のときだけ）です。前段が返した素の頁（HTML の 408・404 など）、`code` の無い JSON の 4xx、
  JSON として読めても `content-type` が JSON でない本文、空・非 JSON・形の違う 2xx は `unknown` です（2xx の
  これらは `Error: the server's answer did not say whether the message was sent` と exit 99。ほかの exit は従来どおり）。
  ただしツールの利用方針の拒否（Issue #4437）だけは `content-type` を見ずに本文から読むので、JSON でない
  `content-type` の 409 でも `code` が `TOOL_POLICY_DENIED`・`RELAY_TOOL_POLICY_DENIED` なら `not_sent`（exit 33）です
- 2xx でも次は exit 99 です: `ask` の同じ ID の再送への答え（前の送信の `sendState`）が `sent` でないもの
  （`not_sent` なら `Error: the server's answer said the message was not sent`）、送れた答えの `ask.sendState`
  が `sent` でないもの（同じ答えの 2 つの読みが食い違えば弱い方、`unknown` を採ります）
- relay の取り消し・`--note` の記録を閉じること・この送信が付けた Auto-Yes の取り下げは、`not_sent` で、
  relay がこの送信のものであるときだけです。`unknown` では本文を**自動で再送せず**、relay を開いたまま、
  標準エラーに relay の ID と `commandmate relays --id <relay-id>`、pane を確かめてから送り直す旨を出します
  （relay の無い送信も同じ注意を出します）。結び付いた relay は `GET /api/relays/:id` で状態を照会し、
  `sent` なら送れたものとして exit 0、`failed` なら `not_sent` として片付けます
- 409 `RELAY_BIND_CONFLICT`（予約済み）は、同じ依頼の写し（前段の再試行など）が先に relay を予約したもので、
  この送信の relay ではありません。何も片付けずに relay を照会し、`sent` なら exit 0、`failed` なら片付けて
  「送り直してよい」と出し、それ以外は「写しが届いているかもしれない」と出します
- 重なりは証明できたものだけを注記します。返答の本文は `[from <alias> / <worktree>]` の行、注記の 1 行
  （`[CommandMate relay] 注意: この返答は、別の依頼と同じターンで処理された可能性があります（overlap=later）。`）、
  返答の原文の順です。`overlap` は `later`（入力の時点で別のターンが開いていた）・`earlier`（入力から返答までに
  別の入力が届いた）・`both`・`unknown`（判定できない。「重なりなし」とは表示しません）・`none`（注記なし）です
- 保留中の relay は `hold`（理由）を公開します。`send_unknown`（送れたか分からない）、`dispatch_unknown`
  （opencode の HTTP 送信の成否が不明）、`generation_changed`（送信中・返答前にセッションが再起動した）、
  `server_restarted`（送信中にサーバーが再起動した）など。保留中は返答を配送せず、期限（既定 24 時間）で
  期限切れの通知に置き換わります。`commandmate relays --id <relay-id> [--json]` で、閉じた relay も含めて
  `send=` / `overlap=` / `hold=` を確かめられます。依頼側の履歴の「返信」行にも `overlap=` が付きます
- opencode の HTTP 送信は入力開始を報告しないので、送る直前の時刻を境界にします。HTTP で届かなかったと
  確定して端末入力へ切り替えたときは、端末入力の開始で境界を書き直します
- 古い CLI が開いた relay・古いサーバーは従来どおりです（新しい CLI は古いサーバーに対して「従来の扱い」の
  1 行を標準エラーに出し、`relayId` を付けません）。ただし、古い CLI が `--agent` の tool を伝えずに開いた relay
  に結び付けた送信が antigravity に打つものなら、`/send` が 409 `RELAY_TOOL_POLICY_DENIED`（exit 33）で断り、
  何も打たずに relay を取り下げます（Issue #4496）。作成前に断る場合と違い relay は開いていたので、`cancelled`
  の行が残ります（応答の文面も「開いていた relay を取り下げた」です）

**PR 3 までの制約**（ターンと返答の対応付けは次の変更で入ります）:

- claude などで、実行中のターンに送った依頼が次のターンに回る場合、先に終わった別のターンの返答に
  `overlap=later` の注記を付けて届け、自分の依頼のターンの返答は届きません（取りこぼし）
- 同じインスタンスに別々の依頼者から relay が 2 本あると、1 つの返答が両方に届くことがあります
- `earlier` は証明できるときだけ判定し、取りこぼすことがあります（そのときは `unknown`）

重ならないのが一番確実です。同じインスタンスへ重ねて送らないでください。

#### 不確定な配送は自動で再送しない（Issue #4064）

relay の返答・確認（prompt）の通知・期限切れの通知を依頼元の入力欄へ配送した結果が**不確定**のとき、
CommandMate はその payload を**自動で再送しません**。二重に届くのを防ぐためです。

- 配送は、最初のキーより前に台帳へ「試行中」を書き、それに成功した処理だけが送ります（書けなければ送りません）
- 自動で再送するのは、送信の結末が `not-sent`（本文のキーを 1 つも打っていない。`prompt-not-ready`・
  `session-starting` など）のときだけです。依頼元が確認待ち（`prompt_waiting`）のときも今までどおり待って再送します
- それ以外 — `indeterminate`（`prompt-unreported`・`submit-unconfirmed`・`send-error`・`composer-residue` など）、
  送信を確かめた後の例外（`threw-after-sent`）、結末が分かる前の例外（`send-threw`）、送信中のサーバー再起動
  （`server-restarted`）— は**保留**（`uncertain`）にします。サーバーが送信の直前に止まり実際は何も打っていなかった
  場合も、試行中のまま残るので再起動後は保留になります（確かめられないため、安全側に倒します）。
  `send-error` は、本文の入力も、届いたかもしれない dispatch も始まる前の失敗なら `not-sent` に付き、そのときは自動で再送します（Issue #4950）
- 保留中は、その relay の後の配送（確認の通知の後にできた返答も）を止めます。ほかの relay は進みます
- 保留は `commandmate relays`（`# delivery not confirmed, not resent`）・`commandmate relays --id <relay-id>`・
  `GET /api/relays`（`held`）・`GET /api/relays/:id`（`deliveryHold`）で読めます。行には `delivery=uncertain`・
  `payload=<種類>:<payloadId>`・`attempt=<attemptId>`・`reason=<理由>`・`check=<確かめ先>` が付きます。確かめ先は依頼元の正確なインスタンスの
  `commandmate capture <worktree-id> --instance <instance> --pane` です。確かめた後は、自分で送り直さずに
  下の `commandmate relays resolve` で片付けてください（自分で送り直すと、後で `--retry` したときに二重に届きます）
- 期限切れ・取り消し（`commandmate relays cancel`）は、以後の配送を止めるだけです。保留の本文・payloadId・理由は
  消えず、読めるまま残ります（既に入力欄に届いたものを取り消すことはできません）。保留中に期限が来た relay には、
  期限切れの通知を配送しません

#### 保留を解決する（Issue #4082）

`uncertain` の保留は、依頼元の画面を確かめてから次の 1 つで片付けます。`--payload` と `--attempt` は
`commandmate relays --id <relay-id>` の `payload=<種類>:<payloadId>` と `attempt=<attemptId>`
（JSON・API では `deliveryHold.payloadId` と `deliveryHold.attemptId`）をそのまま渡します。

```bash
commandmate relays resolve <relay-id> --payload <payloadId> --attempt <attemptId> --confirm   # 届いていた
commandmate relays resolve <relay-id> --payload <payloadId> --attempt <attemptId> --retry     # 届いていない: もう一度送る
commandmate relays resolve <relay-id> --payload <payloadId> --attempt <attemptId> --discard   # 送らずに捨てる
```

API は `POST /api/relays/:id/resolve`（本文 `{ "payloadId", "attemptId", "action": "confirm" | "retry" | "discard" }`）です。

| 保留の種類 | relay | `--confirm` | `--retry` | `--discard` |
|---|---|---|---|---|
| 返答（reply） | 開いている | `delivered` で閉じる | 同じ本文を配送の列に戻す | `cancelled` で閉じる（後続も消す） |
| 確認の通知（prompt） | 開いている | 保留を消し、待っていた返答を配送の列へ繰り上げる（relay は開いたまま） | 配送の列に戻す | `--confirm` と同じ |
| 期限切れの通知（expired） | 閉じている | 保留を消す | 閉じたまま配送の列に戻す | 保留を消す |
| 返答・確認の通知 | 取消・期限切れで閉じている | 保留を消す（閉じた理由は変えない） | 拒否（409） | 保留を消す（閉じた理由は変えない） |

- `--confirm`・`--discard` は何も入力しません。確認の通知を片付けたときに繰り上がる返答は、別の payload として
  ふつうの配送で届きます。同じダイアログの通知は二度と出ませんが、新しいダイアログと最後の返答は今までどおり届きます
- `--retry` の成功は「配送の列に戻した」という意味で、届いたという意味ではありません。依頼元が受け取れる状態になったとき、
  次の配送が 1 回だけ送ります（入力欄の準備・入力ロックは通常の配送と同じ）。その送信が `not-sent` なら今までどおり
  自動で送り直し、また不確定になれば新しい `attempt` の保留になります。列に戻した確認の通知は、送る前にその relay の
  返答ができれば、今までどおり返答に置き換わります。期限を過ぎた relay（開いたままでも）の返答・確認の通知は `--retry` できません
- 次の操作は 409 で拒否し、何も変えません: 古い `attempt`（`--retry` の後に新しい試行ができた）・同じ保留への 2 回目の操作・
  配送中（`delivery=attempting`）・保留が無い・`attempt` の無い保留（古いサーバーが書いたもの）・上の表で拒否のもの。
  存在しない relay は 404、不正な ID・本文は 400、データベースの失敗は 500（何も確定しません）です。拒否されたら
  `commandmate relays --id <relay-id>` で読み直してください
- 片付けは送信の結び付き（`send=`・`hold=`）を変えません。サーバーの再起動は今までどおりで、`--retry` の後・送る前に
  止まったものは配送の列のまま、送り始めてから止まったものは新しい `attempt` の保留になります。片付けた保留は戻りません

#### 保留の知らせ・表示・件数（Issue #4082）

- **依頼元の履歴**: 配送が保留（`uncertain`）になると、依頼元 A の履歴に system 行を 1 本残します（`relay=<relay-id>`・
  `payload=<種類>:<payloadId>`・`attempt=<attemptId>`・`reason=<理由>` 付き）。同じ試行には 1 本だけで、別の payload や
  `--retry` の後の新しい `attempt` が保留になればそれも 1 本ずつ残ります。知らせは best-effort です（書けなかった・
  書く前にサーバーが止まったときは残らず、書き直しもしません）。保留そのものは知らせの成否で変わりません。
  この行は返答の抽出（`relays`・`wait`・relay の配送）には混ざりません
- **画面**: PC・スマホの名簿とチャット面は、保留を依頼元 A の行に「配送が未確認」（警告色）として、返信待ち・確認待ちより
  先に出します。保留中の relay は返信待ち・返信予定には数えません（配送中の `attempting` は今までどおり返信待ちです）。
  閉じた relay の保留も出します。名簿から消えたインスタンス宛ての保留は、名簿の下の「名簿に無いセッションへの配送未確認」
  に出ます。表示は 20 秒ごとの読み直しと操作後の読み直しで追従します
- **件数**: `GET /api/relays` の `heldCount` は、いまの保留（`uncertain` だけ・閉じた relay も含む・1 つの payload を 1 回）
  の数です。状態別の `counts` とは別の軸で、合計にも足さず、`days` で絞りません。`commandmate relays` は `held=<n>`、
  `commandmate task show` は `RELAYS:` 行の `, <n> held`、`commandmate report metrics` は `Relays:` 行の `, <n> held now`
  に出します。`commandmate relays` の一覧は、片付ける保留（`uncertain`。見出し `# delivery not confirmed, not resent (N)` の
  N は `held=` と同じ）と、いま配送中のもの（`attempting`。見出し `# delivery in progress (N)`）を分けて出します。
  JSON では `task show --json` が `relays`（状態別）と `relaysHeld`、`report metrics --json` が `relays` と
  `relaysHeld` を持ちます。`heldCount` を返さない古いサーバーでは、件数を出さず（0 とは書きません）、JSON は `null` です
- **保留中の期限切れ**: 期限切れの掃除は、保留中の relay の確認の通知の後ろで待っている返答を消さずに残します。その後、
  閉じた relay の確認の通知（期限を過ぎてまだ掃除されていない、開いたままの relay のものも同じ。このときは片付けと
  同時に `expired` で閉じ、「期限切れ」の system 行を残します）を `--confirm`・`--discard` で片付けると、待っていた返答も破棄し（閉じた relay からは配送しません）、
  その旨を依頼元の履歴に system 行で残します（API の応答は `replyDiscarded: true`）。期限切れは既存の「期限切れ」の
  system 行と保留の表示で伝わり、片付けた後に期限切れの通知を新たに入力欄へ送ることはしません

#### 依頼元の確認の案内で止まった配送（Issue #4105）

依頼元 A の画面に確認の案内（ダイアログ）が出ている間、relay の配送は A の入力欄に打鍵しません（今までどおり）。
止まっている理由を、配送の**最後の試行**の観測として読めるようにしています。

- **欄**: `GET /api/relays`（`owed`・`awaiting`・`open`・`held`）と `GET /api/relays/:id` の各 relay に
  `lastDeliveryBlock`（`{ reason, kind, payloadId, observedAt }`）が付きます。`reason` は `prompt_waiting`
  （A の確認の案内）・`generating`（A が生成中）・`session_stopped`（A のセッションが止まっている）・
  `foreign_session`（同じ名前のセッションが別のサーバーのもの。tmux が答えず、どのサーバーのものか確かめられない
  ときも同じ値。Issue #5027）です。いまの状態ではなく、`observedAt` の時刻の
  試行で見たことです。案内を閉じると、次の配送の周回（約 15 秒ごと）で配送されて消え、画面は 20 秒ごとの読み直しで追従します
- **対象の payload**: いまの payload（`kind`・`payloadId`）に対する観測だけを出します。payload が置き換わった・
  配送された・取り消された・期限切れになった・保留（`deliveryHold`）になったときは `null` です
- **`null` は「配送できる」ではありません**: サーバーのプロセスの中だけに持ち、データベースには書きません。
  再起動の後や、まだ試行していないとき、別の理由で止まったときは `null` です。古いサーバーでは欄がありません
- **CLI**: `commandmate relays`・`commandmate relays --id <relay-id>` の行に `pending=<種類>`（入力欄へ届けるのを
  待っている payload）と `blocked=<理由>@<観測時刻>` が付きます。`--json` は API の応答のままです
- **画面**: PC・スマホの名簿とチャット面は、`prompt_waiting` のときだけ、依頼元 A の行に「この画面の確認で停止」
  （警告色）を出します。並びは「配送が未確認」の次、確認待ちの前です。返信待ち・確認待ちの数はそのままです
- **期限切れの後も止まっている知らせ（Issue #4193）**: 期限切れで閉じた relay も、時間切れの知らせが A の入力欄へ
  届くまでは知らせを持ち続けます。その配送が止まっている間（`lastDeliveryBlock` があるとき）は、`GET /api/relays` の
  `closedBlocked`（依頼元 A で絞り込み）に入り、`commandmate relays` は `# closed, notice not delivered yet` の見出しの下に
  `expired`・`pending=expired`・`blocked=<理由>@<観測時刻>` の行を出します。`--json` では `closedBlocked` です。PC・スマホの
  名簿とチャット面も、`prompt_waiting` なら同じ「この画面の確認で停止」を出します（説明の文は、閉じた relay では
  「届くまで残る」と言い、期限で置き換わるとは言いません）。依頼元が名簿に無いとき（`instances remove` を `--kill`
  なしで行うとセッションは残ります）は、名簿の下に配送未確認とは別の見出しで理由つきで出します。知らせが配送されると消えます。
  `open`・`awaiting` には入れず、`counts`・`heldCount` も変わりません。止まっていない（観測が無い）閉じた relay は出しません
- **確認待ち（`state: prompt`）とは別です**: `prompt` は相手 B が確認待ちで止まり、A への知らせを**配送の待ち行列に入れた**
  記録です（届いたことは意味しません）。**B が今も確認待ちであることも意味しません**: B が確認を終えて返信が知らせを
  置き換えても（`pending=reply`）、`state` は relay が閉じるまで `prompt` のままです。名簿の表示も「相手の確認待ちを記録」です
- **件数は変わりません**: `held`・`heldCount`・`holdReason`・`deliveryHold`・状態別の `counts` にこの理由は入りません
- **放置すると**: 期限（既定 24 時間）で、待っていた返答は時間切れの知らせに置き換わります（今までどおり）。案内を自動で
  閉じることはしません（Auto-Yes の扱いも変えません）

### ターン成立の判定（Issue #1839）

`wait` はこれまで「エージェントが composer に戻ったか」しか見ておらず、**そのターンが
成立したかどうか**を見ていませんでした。上流 API 障害でエージェントが何も実行せず即座に
composer へ戻ると、`wait` は exit 0 を返し、続く `--verify` は work-evidence ゼロ（exit 21）を
返します。呼び出し側はこれを「ターンは成立したが成果物が無い」と読み、同じ送信を無駄に
繰り返すことになります（実測 #1834: 上流 529 × 13 に対して exit 21 を 12 回）。

#### 実測（2026-08-20 / claude 2.1.236 / 隔離環境・実 API 不使用）

ローカル stub を `ANTHROPIC_BASE_URL` に据えて 529 を返させ、CommandMate が実際に注入する
hooks 設定を使って観測した結果です（詳細は
[docs/design/upstream-fault-turn-boundary-1839.md](../design/upstream-fault-turn-boundary-1839.md)）。

| 送信からの経過 | 観測 |
|---|---|
| +0.6 s | `UserPromptSubmit` hook が届く／上流へ 4 回 POST、すべて 529 |
| +3 s | スクレイパーが `ready` / `input_prompt`。pane に `API Error: Repeated 529 Overloaded errors …` |
| 最後まで | **`Stop` hook は 1 度も届かない** |
| +62 s | `Notification(idle_prompt)`（「Claude is waiting for your input」） |

#### 判定ルール

- hooks が来ていないインスタンスでは `turnStartedAt` が立たないため、**挙動は従来どおり**です
- この `wait` の開始（-5 秒の猶予）以降に `user_prompt_submit` / `pre_tool_use` / `post_tool_use`
  を観測すると、それを「このターン」として採用します。開始より古いイベントは採用しません
  （サーバー側の構造化イベントは世代で仕切られていないため、前プロセスの残骸で待ちが固まらないように）
- 採用したターンについて、**`lastStopEventAt` がその時刻以降になるまで完了とみなしません**
- **`idle_prompt` はターン終端として扱いません**。Issue #1839 の当初案は `stop` または
  `idle_prompt` でしたが、上の実測どおり `idle_prompt` は「何も実行しなかったターン」でも
  60 秒後に届くため、採用すると同じ誤判定が 1 分遅れで再現します
- 完了しない間は stderr に理由（`turnStartedAt` と `lastStopEventAt`）を出し続けます。
  最終的には `--timeout` で exit 124 になります — 「ゴミを 0 で通す」より「止める」ほうが安全です
- 例外（Issue #3429）: 最新の送信を `Stop` が答えた**後**に、送信なしで開いたターン（実測: `Stop` の
  3 秒後に届いた `pre_tool_use(AskUserQuestion)`）には `Stop` が来ません。次をすべて満たすとき、
  60 秒待ってからその `Stop` で完了します（stderr に `completing on that stop` の Note が出ます）。
  サーバーがそのターンを `closedBy: scraper_evidence` / `stale` で閉じている／チャット台帳の最新の
  送信より `lastStopEventAt` が新しい／60 秒間画面が変わらない。上流障害（最新の送信に `Stop` が
  無い）は従来どおり `--timeout` まで待ちます。`--timeout` / `--stall-timeout` が短ければそちらが優先です

#### `ask` の上流障害と `id=context-limit`（Issue #3011）

`ask` は `--fail-on-upstream-fault` を**常に付けた状態**で待ちます（フラグ不要）。ターンの終わりに
上流障害の署名が画面にあれば、返答が無いまま exit 0 にせず exit **11** を返します。stderr と
`--json`（`upstreamFault.id`）に障害の `id` が出ます。

`id=context-limit` は会話がモデルの文脈上限（`maximum context length is N tokens`）を超えた状態で、
同じセッションへ再送しても通りません。新しいセッションにして送り直してください。

```bash
commandmate instances "$WT" kill "$INSTANCE"   # セッションを止める
commandmate ask "$WT" "$SAME_MESSAGE" --instance "$INSTANCE"   # 新しいセッションで送り直す
```

`id=model-capacity`（Issue #3936）は codex が行頭の `■ Selected model is at capacity` でターンを閉じた状態で、
選んだモデルが混雑して答えていません。同じモデルの同じセッションへ再送しても通らないので、別の instance
（例 `--instance codex-2`）か別のモデルへ送ってください。返答の本文がこの文言を引用しているだけ（行頭が `■ ` でない）なら一致しません。

#### `--fail-on-upstream-fault`

上のルールだけだと結果は exit 124 で、**原因が分かりません**。このフラグを付けると、
composer に戻った時点で `upstreamFault`（→ [capture の該当節](#upstreamfault上流障害の観測issue-1839)）が
非 null なら exit **11** を返し、何が一致したかを stderr に出します。

```bash
commandmate wait "$WT" --timeout 1800 --verify --fail-on-upstream-fault
case $? in
  0)  echo "検証合格" ;;
  10) commandmate respond "$WT" "yes" ;;
  11) sleep 600; commandmate send "$WT" "$SAME_MESSAGE" ;;   # ターンは走っていない。再送する
  20) commandmate verify "$WT" --json ;;
  21) echo "エージェントが何も作っていない" ;;
esac
```

- **既定では有効になりません**。`wait` の終了コードは skills 側 dispatch が分岐に使う公開契約で、
  途中で 529 を踏んで自力復帰したセッションは従来どおり exit 0 である必要があります
- 判定は**署名一致のみ**です。`upstreamFault` が null であることは「上流が健全」を意味しません
- 完了の根拠が `hook_stop`（エージェントのターン終了の報告）のときは、その時点の画面ではなく**落ち着いた画面**で判定します（Issue #3956）。
  エージェントの報告が返答の描画より先に届くことがあるためです（codex で約 3 秒の遅れを実測）。画面を 500ms 間隔で読み直し、
  2 回続けて同じ画面になった時点で判定します（読み直しはサーバーのキャプチャのキャッシュを通さない `current-output?fresh=1`。
  `fresh` を知らない古いサーバーではキャッシュから答えるので、早く落ち着いたと読むことがあります）。上限は 5 秒で、それでも描画が続くときは最後に読んだ画面で判定します
  （stderr に `still drawing` の Note）。`hook_stop` でない完了（画面だけによる完了）と、フラグなしの `wait` は待ちません。
  `ask`（フラグ常時）も同じ待ちを通ります
- 落ち着いた画面は次のポールとして**通常の判定をすべて通します**。読み直しの間に承認プロンプトが出れば exit 10、
  エージェントが次のターンを始めていればそのターンの終わりを待ちます。`Stop` の時点の画面に障害の行があっても、
  落ち着いた画面に無ければ exit 11 にはしません（`Stop` が来ていない障害（#1839）は従来どおりその場で exit 11）
- 読み直しは `--timeout` / `--stall-timeout` を超えません。次の読み直しの間隔が残り時間に収まらなければ、その時点の画面で判定します
  （stderr に `would pass --timeout/--stall-timeout` の Note）。1 回の読み直しは 500ms・上限 5 秒までの残り・`--timeout` の残りの
  最も短いもので打ち切り、答えなければ直前の画面で判定します（`did not answer a re-read` の Note）。判定まで最大 5 秒です
- 障害の行がある画面で `Stop` を確かめるための台帳（messages）の読みも、上限 5 秒と `--timeout` の残りの短い方で打ち切ります。
  上限 5 秒は `Stop` を見たポールから数え、台帳の読みと読み直しで共有します（台帳が遅く答えた分、読み直しの時間が減ります）
  （答えなければ `Stop` 無しとしてその場で exit 11）。`Stop` が一度も記録されていなければ台帳は読みません。
  障害の診断（stderr）は判定に使う画面についてだけ出します

### 進捗表示

進捗メッセージはstderrに出力されます。stdoutは最終結果（JSON）のみです。
完了行には**何を根拠に完了と判定したか**が付きます（Issue #1839）。

```
# stderr:
Waiting: localllm-test-main (status=running, running=true, prompt=false)
Waiting: localllm-test-main (status=running, running=true, prompt=false)
Completed: localllm-test-main (basis=hook_stop)
```

| `basis` | 意味 |
|---|---|
| `hook_stop` | エージェント自身が、この `wait` が採用したターンの終了を報告した |
| `session_gone` | 一度動いていた tmux セッションが消えた |
| `scraper_ready` | 画面が composer に戻っただけ。**誰も裏付けていない**（hooks が無いインスタンスの通常経路） |

---

## commandmate whoami

このセッションが**どの worktree のどのエージェントインスタンスか**を表示します。エージェントが他のセッションへ
`ask` するとき、自分の worktree ID と instance ID を知る入口です（Issue #2376）。

### 使用方法

```bash
commandmate whoami [--json] [--token <token>]
```

| オプション | 説明 |
|-----------|------|
| `--json` | JSON で出力 |
| `--token <token>` | 認証トークン（プロセスリストに見えるため `CM_AUTH_TOKEN` 環境変数を推奨） |

### 何を見て答えるか

1. 環境変数 `CM_WORKTREE_ID` / `CM_INSTANCE_ID` / `CM_CLI_TOOL`（無ければ起動行の `CM_AGENT_*`）。`source` は `env`
2. 無ければ tmux セッション名 `mcbd-[<ns>-]<tool>-<worktree>[-<n>]`。`source` は `tmux-session`

### 出力

```text
worktree:  commandmate-issue-101
instance:  claude
cli_tool:  claude
alias:     Claude
source:    env
tmux:      mcbd-…-claude-commandmate-issue-101
server:    http://localhost:3000
```

`--json` は `worktreeId` / `instanceId` / `cliToolId` / `alias`（roster に無ければ `null`）/ `source` /
`sessionName` / `serverUrl` を返します。このセッションの worktree が接続先サーバーの一覧に無いとき
（別のサーバーに接続している）は、stderr に警告を出し、`--json` に `"serverMismatch": true` を足します
（終了コードは 0 のまま。Issue #2404）。

### 終了コード

| コード | 意味 |
|:------:|------|
| 0 | 答えた |
| 3 | **NOT_IN_SESSION**: CommandMate が起動したエージェントセッションの中ではない（理由は stderr）。`ExitCode.START_FAILED` と同じ番号だが、サーバー起動の失敗とは無関係 |
| 1 / 2 / 99 | サーバー未起動・引数エラー・予期しないエラー（[全終了コード一覧](#全終了コード一覧)）。ただし whoami は身元を環境変数か tmux セッション名から決め、サーバーへの問い合わせ（`-<n>` の切り分けと alias の取得）は失敗しても捨てるので、サーバーが落ちているだけでは 1 にならず 0 で答えます（alias は `-`） |

---

## commandmate peers

このリポジトリにいる**他のエージェントセッション**を一覧し、各行に**そのまま実行できる `ask` の行**を付けます
（Issue #2376）。`ls` と `instances` を組み合わせて探す手間を 1 回にまとめたものです。

### 使用方法

```bash
commandmate peers [--json] [--token <token>]
```

| オプション | 説明 |
|-----------|------|
| `--json` | JSON で出力 |
| `--token <token>` | 認証トークン |

自分のセッションは `commandmate whoami` と同じ方法で決め、**同じリポジトリの worktree** に絞ります。自分の行には
`(you)` が付き、`ask` の行は付きません。

```text
commandmate-issue-102 / codex
  alias: Codex   tool: codex   status: ready
  commandmate ask commandmate-issue-102 --instance codex "<request>"
```

`--json` は `self`（`worktreeId` / `instanceId` / `cliToolId`）、`serverUrl`、`peers`（各行に `worktreeId` /
`instanceId` / `cliTool` / `alias` / `status` / `isSelf` / `ask`。自分の行の `ask` は `null`）を返します。接続先が
別のサーバーなら `serverMismatch: true` と stderr の警告が付きます。同じリポジトリに他のセッションが無いときは
`No peer sessions found.` です。

`status`（`waiting` / `running` / `ready` / `idle`。語は `ls` と同じ）は**その行のセッション自身**の状態です（Issue #4346）。
同じ worktree の別のセッションが動いていても、起動していないセッションの行は `idle` です。各セッションの状態を返さない古い
サーバーでは、従来どおり worktree 全体の状態を出します。

tmux が一時的に答えず、`status` が最後に確かめた状態の時は、その後ろに確かめた時刻が付きます（Issue #5036）。

```text
commandmate-issue-102 / codex
  alias: Codex   tool: codex   status: ready   held since: 10:21:33
  commandmate ask commandmate-issue-102 --instance codex "<request>"
```

`--json` では、時刻の付く行にだけ `heldSince`（epoch ms の数）が付きます。付かない行には、鍵そのものが在りません（`null` ではありません）。
時刻は `status` を決めたのと同じ記録から取り、`idle` の行には付きません。付くのは、最後の確認から最長 60 秒です。

**時刻が無いことは「いま読めた」という意味ではありません。** ほかに、最後の確認から 60 秒を過ぎた、確かめた状態がまだ無い
（サーバーの起動の直後など）、サーバーが v0.66.0 より古い（時刻を送らない）、などの事も在ります。CLI はどれなのかを
見分けられません。60 秒を過ぎた後の状態の出方は [`ls` の HELD_SINCE 列](#held_since列の意味issue-5036) と同じですが、`peers` には
理由の欄が在りません。送信や停止は、この時刻では決めません。

### 終了コード

| コード | 意味 |
|:------:|------|
| 0 | 一覧を出した |
| 3 | **NOT_IN_SESSION**: エージェントセッションの外から実行した（`whoami` と同じ） |
| 1 / 2 / 99 | サーバー未起動・引数エラー・予期しないエラー |

---

## commandmate ask

別のエージェントセッションへ依頼を送り、**返答を受け取るまでを 1 コマンドで**行います（`send` + `wait` + 返答の読み取り。
Issue #2376 / #2377）。

### 使用方法

```bash
commandmate ask <worktree-id> "<依頼>" --instance <id> [--timeout <秒>] [--json]
commandmate ask <worktree-id> "<依頼>" --instance <id> --async [--reply-to <target>] [--allow-relay-chain]
commandmate ask <worktree-id> "<依頼>" --instance <antigravity の instance> --headless [--mode plan|accept-edits] [--conversation <id>] [--timeout <秒>] [--json]
```

| オプション | 説明 |
|-----------|------|
| `--instance <id>` | 送り先のインスタンス（`<agent>` または `<agent>-<n>`。roster の alias も可）。**送り先はこれ 1 つで指定する**。省略時はそのツールの主インスタンス。alias が 2 行に当たると exit 2 |
| `--agent <agent>` | roster に無いインスタンスへのアドホック指定（`claude` / `codex` / `gemini` / `vibe-local` / `opencode` / `copilot` / `antigravity` / `command-code` / `opencode-v2`） |
| `--timeout <秒>` | 返答を待つ上限（既定 1800） |
| `--json` | 返答を JSON で出力 |
| `--async` | 待たない。relay を登録して relay ID を出し、exit 0。返答は相手のターンが終わったとき `--reply-to` の入力欄へ届く |
| `--reply-to <target>` | `--async` の返答の届け先: `<worktree-id>[@<instance-id\|alias>]`、または `self`（このコマンドを実行しているセッション。既定） |
| `--allow-relay-chain` | relay された依頼に答える途中で開く relay を許可（既定は拒否。連鎖は 3 ホップで止まる）。自分が開いた relay の返事を受けた後の次の依頼は連鎖に数えない。ただし依頼元のセッションが直近 30 分に受け取った自分の relay の返事が 10 本に届くと、次の relay は `RELAY_HOPS_EXCEEDED` で断られる（この旗や人の 1 行では解けない。直近 30 分の返事が 10 本未満に減ると開ける（窓の中が 10 本を超えていれば、最も古い返事から 30 分よりさらに後）。急ぐときは `--reply-to` を付けない `send` で頼む） |
| `--allow-extra-session` | 開いている契約タスクのセッションと別の、止まっているセッションへ送るときの拒否（exit 36）を避ける。`--headless` のときは無視する（[契約タスクのセッションと別のセッションを起動しない](#契約タスクのセッションと別のセッションを起動しないissue-4863)） |
| `--token <token>` | 認証トークン |
| `--headless` | antigravity だけ。セッションへ打たず、CLI が worktree のディレクトリで `agy -p` を 1 回起こす（下の「headless の ask」） |
| `--mode <mode>` | `--headless` と一緒にだけ。agy の `--mode`（`plan` / `accept-edits`。`auto` はこのアカウントで使えないため exit 2） |
| `--conversation <id>` | `--headless` と一緒にだけ。続ける agy の会話 ID（前回の stderr の `conversation: <id>`） |

`--auto-yes` は**意図的にありません**。他のセッションの Auto-Yes を入れるのは、そのセッションの安全柵の判断であり、質問の一部では
ありません。

### 待つか、待たないか

| 状況 | 使うもの |
|------|---------|
| 返答が**次の一手に要る**（レビューの判定、調査の結果など） | `ask`（ブロックして返答を stdout に出す） |
| 返答を待たず**自分のターンを終えたい** | `ask --async`、または `send --reply-to`。返答は後で `[from <alias> / <worktree>]` つきで自分の入力欄に届く |

`--async` の標準出力は relay ID だけです（`--json` では `worktreeId` / `instanceId` / `cliToolId` / `relayId` / `mode: "async"`）。
未解決の relay は [`commandmate relays`](#commandmate-relays) で見て、取り下げは `relays cancel` です。
別のセッションの確認ダイアログには、`respond` で**代わりに答えない**でください（番号を取り違えると既定が選ばれます）。

### 出力

標準出力は返答の本文です。`--json` は次の形です。

```json
{
  "worktreeId": "commandmate-issue-102",
  "instanceId": "codex",
  "cliToolId": "codex",
  "source": "history",
  "reply": "…",
  "askId": "0b6f3c1e-…",
  "attribution": { "state": "matched", "reason": null, "notified": false },
  "overlapped": true
}
```

`source` は `history`（台帳が返答と結んだ）/ `none`（返答を回収しない）。`overlapped` は重なりを見つけたときだけ付きます
（[同じインスタンスへ重ねて `ask` しない（Issue #3955）](#commandmate-wait)）。上流障害（exit 11）では `--json` に `upstreamFault` を出します。

### headless の ask（`--headless`、Issue #4698）

`--headless` は既定で agy（antigravity の instance）の宛先だけに使えます（名簿の id・alias か主 instance の `antigravity`。名簿に無い id を worktree の既定の道具が agy と答えただけなら exit 2）。CLI は送り・状態の操作の API を呼ばず（サーバーへは読みだけで、宛先の解決と一覧。旧 worktree ID のときは正規の ID の読みも）、worktree のディレクトリで
`agy -p "<依頼>" --output-format json [--mode plan|accept-edits] [--conversation <id>]` を 1 回起こし、標準出力に agy の `response`、
stderr に `conversation: <id>` を 1 行出します（`--conversation <id>` で続きを頼めます）。`--json` は `{response, conversationId, exitCode}` です。
柵の条件: antigravity への送信は AI の起点（CommandMate のセッション・AI エージェント）からは断られますが、その中で **headless の ask だけは**
端末と AI のセッション（CommandMate のセッション・Claude Code）から許します（申告 `CM_ANTIGRAVITY_USAGE` は読まず、常に個人向けプランとして判定）。
Schedule の実行（`CM_RUN_ORIGIN=schedule`）と起点の分からない呼び手は断ります（exit 33。何も起こさない）。tmux の `send`・`ask`・`respond`・relay・Schedule・Auto-Yes の柵は今のままです。
agy の子プロセスは `CM_RUN_ORIGIN=schedule` を持つので、agy の中から `commandmate` で agy へ頼み直すことはできません。
`--agent`・`--async`・`--reply-to`・`--allow-relay-chain` とは組めず、`-` で始まる本文と 10,000 字を超える本文は exit 2 です。

- **同時に 1 本**: マシンの錠 `agy-headless` を待たずに取ります。別の `ask --headless` が動いていれば **exit 35**（何も起こさない。終わってから頼み直す）
- **時間切れ**: `--timeout`（既定 1800 秒、1〜86400）を過ぎると agy のプロセスグループ全体に SIGTERM、5 秒の猶予の後に残っていれば SIGKILL を送り、群れが消えた（`kill(-pgid, 0)` が ESRCH）のを見てから錠を放して exit 124。agy が自分で終わった後も、群れに残ったものを同じ止め方で片付けてから返す（答えは agy の終了コードと JSON のまま）。止める間（時間切れ・出力超過・agy が終わった後の片付けといった自動停止の最中を含む）に Ctrl-C などのシグナルが届くと、1 度目でも残りの猶予を飛ばして SIGKILL へ進む（通常稼働中の 1 度目は猶予を取って止め始め、2 度目で飛ばす。SIGKILL の後の見張りは飛ばさない）。SIGKILL の後も 5 秒のうちに群れが消えたのを見られなければ、stderr に「could not stop agy's process group (pgid N)」と書いて exit 1（錠の解放を試みる。原因によらず 1。錠の解放が `released` でなかったときは「The lock is released」と書かず、錠を放せなかったこと、次の `ask --headless` が回収を試み、錠を読めなければ exit 1 で知らせることを書く）
- agy が 0 以外で終わった、または JSON を読めなかったときは exit 1（`--json` の `exitCode` に agy の値）
- 既知の限界: CLI が SIGKILL されると agy の群れが残ることがあり、錠は回収されるため次の 1 本が並んで動きうる
- 既知の限界: SIGKILL が効かない群れ（EPERM・割り込めない待ち）は止められない。上の exit 1 で知らせ、錠は放す（放せたとき）ので次の 1 本が並びうる（その群れがまだ agy か — `ps -A -o pid,pgid,command`（`-A` が無いと端末から切り離した agy が出ない）で PGID が `<pgid>` の行を見る — 確かめてから `kill -KILL -<pgid>` で止め、頼み直す。下の PGID の再利用があるため番号だけで送らない）
- 既知の限界: 群れを見るのは PGID の番号だけで、群れが消えた後に同じ番号が別の群れに使われると区別できない

headless の終了コード（tmux の `ask` の下の表とは別の意味のものがある）:

- **0**: agy が答えた。stdout が `response`
- **1**: agy が 0 以外で終わった（`--json` の `exitCode` に agy の値）・JSON を読めなかった・agy を起こせなかった・出力が上限を超えた・錠を読めなかった・錠を取れなかった（錠の root・queue を書けない等）・agy の群れを止められなかった（理由は stderr）。→ stderr を読む（錠を読めなかった・取れなかった理由が権限（`EACCES`・`EPERM`・`EROFS`）のときは、stderr の 2 行目どおり錠の root とその中身の持ち主・書き込み権限を `ls -la <root>` で確かめてから頼み直す。錠の root がディレクトリでないときは、root 自身がファイル（`EEXIST`）ならそれを退け（`ls -la <root>`）、root かその親のどれかがディレクトリでない（`ENOTDIR`）なら `ls -la` で確かめるか `CM_VERIFY_LOCK_ROOT` をディレクトリに向けてから頼み直す。ほかの理由のときの 2 行目は、頼み直しても同じなら 1 行目を理由ごと報告する案内）
- **2**: 引数エラー、宛先が agy の instance でない。何も起こしていない。→ 引数・`--instance` を直す
- **33**: 起点が Schedule か分からない。**申告と無関係**（`CM_ANTIGRAVITY_USAGE` では外れない）。何も起こしていない。→ 端末か AI のセッションから頼む
- **35**: 別の `ask --headless` が錠を持っている。何も起こしていない。→ 終わってから頼み直す
- **124**: `--timeout` 切れ。stderr が「ran out before agy was started」なら**起こしていない**（読みで使い切った）。「did not finish within」なら agy の群れを止めた。「--timeout reached before the server answered」なら宛先・一覧の読みの途中で切れ、**起こしていない**。→ `--timeout` を見直して頼み直す（`capture` では見えない）
- **129 / 130 / 143**: CLI が SIGHUP / SIGINT / SIGTERM を受け、agy の群れを止めた

### 返答はこの依頼の ID で読む（Issue #4344）

`ask` は依頼ごとに ID を作って送信に付け、ターンが終わった後は**その ID で**返答を読みます（「送信の後のいちばん新しい返答」や画面は読みません）。
サーバーが `GET /api/asks/capabilities` で対応と答えた tool（いまは `claude` と `codex`。サーバーが観測した版が最低版以上のとき）だけが対象です。
サーバーの台帳（`GET /api/asks/:askId`）が、transcript の入力とそれに答えた完了ターンを **この依頼だけ** で結べたとき（`attribution.state` が `matched`）に限り、
返答を出します。それ以外は返答を回収せず、**exit 0・標準出力は空・`--json` は `"reply": null`** で、stderr に `reply not collected (<state>/<reason>): …` を 1 行出します。

| `attribution.state` / `reason` | 意味 | 送信 |
|---|---|---|
| `matched` | 返答を出す。`notified: true` は、そのターンがバックグラウンドのタスク完了通知も受け取った（返答が通知に反応していることがある） | ID つき |
| `unavailable` / `tool_unsupported` | ID で帰属できない tool（`copilot`・`gemini`・`vibe-local`・`opencode`・`antigravity`・`command-code`・`opencode-v2` など）。`claude`・`codex` も版のせいで対象外のときはここ（`--json` に `attribution.toolVersion`。下の表） | 今までどおり |
| `unavailable` / `server_unsupported` | 古いサーバー（`/api/asks/capabilities` が 404）。多くは CLI を更新（`npm i -g`）したのに動いているサーバーを再起動していないとき。`commandmate stop` の後 `commandmate start --daemon` で再起動する（CLI が既に新しいと `commandmate update` はサーバーを再起動しない） | 今までどおりの body で 1 回 |
| `unavailable` / `slash_command` | `/`・`!`・`#` で始まる本文（ID を付けると文章になるため付けない） | 本文はそのまま |
| `ambiguous` / `shared_turn`・`turn_open_at_send` | 答えたターンが別の入力も受け取った、または送信時にターンが開いていた | ID つき |
| `unmatched` / `absorbed_mid_turn`・`turn_incomplete`・`grace_expired`・`send_unknown`・`body_truncated`・`history_missing` など | この依頼のターンと結べなかった（`grace_expired`・`turn_incomplete`・`send_unknown` は、ターンの終了後 15 秒の待ちで決まらなかったもの。台帳には書かない） | ID つき |

返答を回収しなかったときは、相手の画面を `capture <id> --instance <id> --pane` で見てください（`ask` は画面を返答として読みません）。
待機の失敗（exit 10・11・21・124）は今までどおりで、台帳は読みません。`--async` は ID を付けず、今までどおりです。

**`tool_unsupported` の理由**（stderr がどれかを言います。`--json` の `attribution.toolVersion` は版の理由のときだけ付きます）:

| 理由 | stderr（`<tool>: ` の後） | `attribution.toolVersion` | 手当て |
|---|---|---|---|
| tool が非対応（サーバーの表に無い） | `this tool has no ask attribution` | 無し | 下の「代わりの手順」を使う |
| `claude`・`codex` の版がサーバーの最低版より古い（`claude` 2.1.239、`codex` 0.167.2） | `its version <installed> is older than <minimum>, the minimum for ask attribution` | `{ "state": "too_old", "minimum": "2.1.239", "installed": "2.1.200" }` | tool を更新する。サーバーは 30 秒以内に版を読み直す |
| `claude`・`codex` の版をサーバーが読めない（版が報告されない・`x.y.z` でない・probe の失敗） | `its installed version could not be read (ask attribution needs <minimum> or newer)` | `{ "state": "unreadable", "minimum": "2.1.239", "installed": null }` | サーバーの動く環境で tool が `--version` に答えるか確かめる。probe の失敗は 30 秒後に読み直す |

どの理由でも `attribution.reason` は `tool_unsupported` のままです（値と他の欄は変えていません）。版の読みは `GET /api/asks/capabilities` の
`versions`（`{ "<tool>": { minimum, installed, state: "ok" | "too_old" | "unreadable" } }`）から来ます。これを返さない（この変更より前の）サーバーでは `this tool has no ask attribution` だけです。

**帰属できない tool の返答を受け取る代わりの手順。** `ask` は送信はしており、返答を出さないだけです。stderr の行は relay と、`reply` が使える tool では `reply … --since <この ask の送信時刻>` を名指しします。返答が要るときは次のどれかを使います。

| 手順 | 命令 | 返るもの |
|---|---|---|
| relay（待たない） | `commandmate ask <worktree-id> "<依頼>" --instance <id> --async` | 相手のターンが終わると、返答が `[from <alias> / <worktree>]` つきで自分の入力欄に届く。`claude`・`codex`・`antigravity`・`command-code`・`opencode`・`opencode-v2` は transcript のターンの行、`copilot`・`gemini`・`vibe-local` は画面から拾った行。ID の帰属ではないので 1 本ずつ送る（重なりは `overlap=` で注記される） |
| 送って待って台帳を読む | `commandmate send <worktree-id> "<依頼>" --instance <id>` → `commandmate wait <worktree-id> --instance <id>` → `commandmate reply <worktree-id> --instance <id> --since <送信の前に取った ISO 時刻>`（`--since` は必ず付ける。無いと前のターンの返答を返しうる） | `--since` 以降のいちばん新しい transcript のターンの行（`claude`・`codex`・`antigravity`・`command-code`・`opencode`・`opencode-v2`）。`copilot`・`gemini`・`vibe-local` では常に空 |
| 画面を見る | `commandmate capture <worktree-id> --instance <id> --pane --tail 80` | 相手の画面（全 tool。どのターンのものかは自分で見分ける） |

ID を付けた依頼は必ず複数行になるため、`claude` のペインには `[Pasted text …]` と `[cmate-ask v1 <id>]` の 1 行が見えます（設計 §7 (b) の決定。意味は変わりません）。
チャット画面の履歴には ID の行は出ません。

### 終了コード

`wait` の終了コードに、`ask` 固有の 11・32・33・34・35・36 が加わります。

| コード | 意味 | 次のアクション |
|:------:|------|---------------|
| 0 | ターンが終わった（`--async` は relay を登録できた）。stdout が返答（回収しなかったときは空。上の「返答はこの依頼の ID で読む」） | `reply` が `null` なら stderr の理由を読む |
| 1 | サーバー未起動など（DEPENDENCY_ERROR） | `commandmate start --daemon` |
| 2 | 引数エラー、alias の曖昧、**relay の拒否**（理由は stderr。CONFIG_ERROR と同じ番号）、相手が確認待ちで本文を送れなかった | stderr を読む。再送しない |
| 10 | 相手が確認待ち。stdout にプロンプトの JSON | 報告する。`respond` で代わりに答えない |
| 11 | **UPSTREAM_FAULT**: ターンが走らなかった。stderr と `--json` に `id=…`（`ask` は常に `failOnUpstreamFault: true`）。`id=context-limit` は文脈上限で、`instances <id> kill <instance>` で新しいセッションにして送り直す。`id=model-capacity` は別のインスタンス・モデルへ送る（#3936） | 時間を置くか送り先を変えて再送 |
| 21 | 動いているセッションが無い | `instances <id>` で roster を確認 |
| 32 | **ROLE NOT_SENT**: ロールの条件を満たさず、本文を入力していない | ロールの設定を見直す |
| 33 | **TOOL POLICY DENIED**: antigravity への送信・relay（`--async`）を柵が断った。何も打っていない（[Antigravity への送信の柵](#antigravity-への送信の柵issue-4437)）。`--json` は `sent: false` と `refusal`。`--headless` の 33 は申告と無関係（上の headless の終了コード） | 再送しない。人に申告の要否を伺う（`--headless` の 33 は申告では外れない。端末か AI のセッションから頼む）。`auto-yes --enable` の拒否（stderr の 1 行目は `TOOL_POLICY_DENIED`。何も有効になっていない）も 33 |
| 34 | **SEND TARGET CHANGED**: 送信の途中で宛先が変わった（または確かめられなかった）ので止め、本文は届いていない（`sendOutcome: not_sent`。[送信の途中で宛先が変わったとき](#送信の途中で宛先が変わったときissue-4534)） | 名簿を読み直して送り直す。`sendOutcome: unknown` は 99（先に pane を確かめる） |
| 35 | **HEADLESS BUSY**（`--headless` だけ）。意味は上の [headless の ask](#headless-の-ask--headlessissue-4698) の終了コード | 上の headless の終了コードに従う |
| 36 | **EXTRA_SESSION_REFUSED**: 開いている契約タスクのセッションと別の、止まっているセッションへ送ろうとして断られた（409 `EXTRA_SESSION_REFUSED`、`sendOutcome: not_sent`）。何も起動せず、何も打っていない（[契約タスクのセッションと別のセッションを起動しない](#契約タスクのセッションと別のセッションを起動しないissue-4863)）。`ask --json` は `sent: false` と `refusal` | そのタスクのセッションへ理由の `--agent <道具> --instance <id>` で送り直すか、`--allow-extra-session` を付けて送り直す（`--headless` は対象外）。`sendOutcome` が `not_sent` でない 409 は 99 |
| 99 | 予期しないエラー | — |
| 124 | タイムアウト。送信が期限を過ぎて返った場合は**送信済み**（stderr に出る）。`--headless` は上の headless の終了コード（起こす前と実行中を stderr で分ける） | `capture <id> --instance <id> --pane --tail 80` で見る。**再送しない**（`--headless` は `capture` で見えない。上の headless の終了コードに従う） |

### 関連する節

`ask` の細かい挙動は、[`commandmate wait`](#commandmate-wait) の下の次の節にあります（見出しはそのまま）。

- 同じインスタンスへ重ねて `ask` しない（Issue #3955）
- relay 配送と送信の結合（Issue #3957）
- `ask` の上流障害と `id=context-limit`（Issue #3011）

---

## commandmate relays

`ask --async` / `send --reply-to` が作った**待ち（relay）**を表示・取り下げ・保留の解決をします。

> **Antigravity（agy）の注意（#4438）**: 個人向けプランのサインインの agy へ、ほかの AI エージェントから relay（`ask`・`send --reply-to`）で依頼を送らないでください（AI から頼むなら [`ask --headless`](#headless-の-ask--headlessissue-4698)）。[Google Antigravity の追加利用規約](https://antigravity.google/terms) 6 条と[公式 FAQ](https://antigravity.google/docs/faq)が、第三者のソフトウェアやエージェントを通して使うことを制限しています（2026-11-16 時点の規約による注意）。API キーか Gemini Enterprise で使うときは、サーバーの環境変数 `CM_ANTIGRAVITY_USAGE` に `api-key` か `enterprise` を設定して申告します（未設定は個人向けプランとして扱います）。サーバーは起動時に読むので、変えたらサーバーを再起動します（`commandmate stop` のあと `commandmate start --daemon`）。`commandmate` の CLI を打つ側の環境に設定しても効きません。申告は利用者の自己申告で、CommandMate は資格情報を読んで確かめません。

> **#4437 から**: 申告の無いサーバーでは、antigravity を端点にする relay は作れません（exit 33、stderr の 1 行目は `Error [RELAY_TOOL_POLICY_DENIED]: …`。何も送っていません）。[Antigravity への送信の柵](#antigravity-への送信の柵issue-4437)を参照。

### 使用方法

```bash
commandmate relays [--worktree <id>] [--instance <id>] [--id <relay-id>] [--json]
commandmate relays cancel <relay-id> [--json]
commandmate relays resolve <relay-id> --payload <id> --attempt <id> (--confirm | --retry | --discard) [--json]
```

| オプション | 説明 |
|-----------|------|
| `--worktree <id>` | 一覧する worktree（既定はこのコマンドを実行しているセッション） |
| `--instance <id>` | `--worktree` 内のインスタンス（id または alias） |
| `--id <relay-id>` | 1 本の relay を、閉じたものも含めて表示（`send=` / `overlap=` / `hold=`） |
| `--json` | JSON で出力 |
| `--token <token>` | 認証トークン（親の `relays` に付けても、サブコマンドに付けても効く） |

### サブコマンド

| サブコマンド | 説明 |
|-------------|------|
| `relays cancel <relay-id>` | 開いている relay を取り下げ、以後の配送を止める。いま配送中の relay は 409（exit 2）。閉じた relay も exit 2。保留として入力欄に届いたかもしれないものは取り戻せない |
| `relays resolve <relay-id>` | 配送が**不確定**（`uncertain`）で保留になったものを、依頼元の画面を確かめてから片付ける。`--payload <id>` と `--attempt <id>`（`relays --id` の `payload=<種類>:<id>` と `attempt=<id>`）に加え、`--confirm`（届いていた）/ `--retry`（届いていない: もう一度送る）/ `--discard`（送らずに捨てる）のどれか 1 つが必須（Issue #4082。npm 0.49.3 から） |

一覧の列は `<relay-id> <state> <requester> <- <worker> hops=<n> expires=<iso>` に、必要に応じて `send=` / `overlap=` /
`hold=` / `delivery=` / `payload=` / `attempt=` / `reason=` / `check=` / `pending=` / `blocked=` が付きます
（`pending=` / `blocked=` は #4105、期限切れの通知が止まっている relay の `# closed, notice not delivered yet` は #4193。
どちらも npm 0.50.0 から）。状態は `pending` / `prompt` / `delivered` / `expired` / `cancelled` です。

終了コードは、成功が 0、引数・relay の不正と拒否が 2（CONFIG_ERROR）、サーバー未起動が 1、予期しないエラーが 99 です。

### 関連する節

relay の詳しい挙動は、[`commandmate wait`](#commandmate-wait) の下の次の節にあります（見出しはそのまま）。

- relay 配送と送信の結合（Issue #3957）
- 不確定な配送は自動で再送しない（Issue #4064）
- 保留を解決する（Issue #4082）
- 保留の知らせ・表示・件数（Issue #4082）
- 依頼元の確認の案内で止まった配送（Issue #4105）

---

## commandmate prompt

止まっている画面を、機械で読める形で 1 回だけ観測します（Issue #3755）。`capture --pane` の画面を読んで推測する代わりに使います。

### 使用方法

```bash
commandmate prompt <worktree-id> --instance antigravity          # 人が読む形
commandmate prompt <worktree-id> --instance antigravity --json   # schemaVersion 付きの JSON
```

`--instance` を省くと worktree の既定（primary）インスタンスを読みます。`--agent` はありません。
中身は `GET /api/worktrees/<id>/current-output?observe=1` の `promptObservation` です（`observe=1` を付けたときだけ載ります）。

### 画面の種類（`screen.kind`）

| kind | 画面 |
|------|------|
| `antigravity-trust` | agy 起動時の信頼の確認（`Do you trust the contents of this project?` / `> Yes, I trust this folder` / `No, exit`）。`approvalTarget` はフォルダ |
| `antigravity-model-picker` | agy の `/model`（`Switch Model`） |
| `antigravity-permission` | agy の番号付きの許可（コマンドの実行・ファイルの作成）。`approvalTarget` はコマンドの部分 |
| `antigravity-slash-menu` | agy の slash コマンドの一覧 |
| `composer` | 確認なし（入力欄にいる） |
| `none` | 確認なし（作業中など、入力欄でもない） |
| `unknown` | 人の操作を待っているが、計測済みの読み取りでは名前が付かない画面。`capture --pane` で確かめる |

kind は `promptData.type` や `sessionStatusReason`（`antigravity_selection_list` など）とは別の語彙です。これらの値を送信の条件に使わないでください。

観測した画面のままのときだけ答えるには、kind とトークンを[厳格モードの `respond`](#厳格モード-観測した画面にだけ答える--expect-screenissue-3756)に渡します。

### 主な項目

| 項目 | 意味 |
|------|------|
| `schemaVersion` / `observedAt` | 形式の版 / 観測した時刻（epoch ms） |
| `target` | サーバが解決した対象（`worktreeId` / `cliToolId` / `instanceId` / `sessionName`＝pane / `resolvedBy`） |
| `session.generation` | このサーバが起動したエージェントのプロセスの世代（epoch ms）。サーバ再起動前から動いているものは null |
| `status` | `observed`（画面を読めた。確認なしも含む）/ `unavailable`（セッションが動いていない） |
| `screen.token` | 観測トークン。短命（120 秒）・使い捨てで、instance・session 世代・pane・画面の出現・kind・質問・選択肢・承認対象・選択中の位置に結び付く。`composer` / `none`・`unknown`・session 世代が判らないとき（サーバ再起動前から動いているエージェント）は null。同じ文面の画面が観測と観測の間に消えて再び出た場合は、同じ出現と見なされる |
| `screen.tokenWithheld` | `token` が null の理由。`no-decision`（何も尋ねていない）/ `unknown-screen` / `no-session-generation`。発行時は null |
| `screen.appearedAt` | この画面の出現を最初に観測した時刻（epoch ms。トークンに結び付く）。トークンが無いときは null |
| `screen.question` / `options` / `selectedPosition` / `approvalTarget` | 質問・選択肢（1 始まり）・現在の選択・承認対象 |
| `screen.answerVia` | 回答経路: `screen`（`respond` のキー送出）/ `api`（decision）/ `strict`（agy の信頼確認。`respond --expect-screen` で答えられる）/ `terminal`（今は `respond` で答えられない）/ `none` |
| `autoYes.enabled` / `pollerActive` | Auto-Yes の有効状態 / サーバの poller が動いているか |
| `autoYes.pollerRecord` | poller（または permission hook）が最後に「答えなかった」と記録したもの。`screenCorrelation` はこの画面との対応で、記録は画面を名指ししないため `unknown` / `type-mismatch` / `no-prompt-on-screen` のどれか |
| `autoYes.contractEvaluation` | 契約の方針を**いま**この画面に当てた結果（`policy-withholds` + 理由 / `base-withholds` + 理由 / `policy-permits` / `no-base-answer` / `not-evaluated`）。`base-withholds`（Issue #3822）は契約より前の基本の判定で見送ったことを表し、契約の有無によらない（今は `allow-once-unidentified` だけ。契約を見直しても答えは戻らない）。理由の語は `AutoYesSuppressionReason` と同じ（[理由語の表](#autoyeslastsuppression-ポリシー抑止の観測issue-1684)） |
| `lastSend` | このインスタンスへの直近の send の結末（Issue #3759）。`{ at, state, reason }`。`state` は `not-sent`（本文のキーを 1 つも打つ前に失敗。例: `prompt-not-ready`）/ `sent`（送信を確かめた）/ `indeterminate`（一部を打った後に失敗、または結果を確かめられない。composer に本文が残っていれば `reason: composer-residue`。新しい claude セッションの最初の送信で、Enter の後の入力欄に本文が見えないのに claude が `UserPromptSubmit` を報告しなかったときは `prompt-unreported`（Issue #4035）。`prompt-unreported` の本文は提出済みのことがある（`SessionStart` だけ届き http の `UserPromptSubmit` が届かない環境など）ので、再送の前に `commandmate capture <worktree-id> --pane` で確かめる。投げる直前に画面を 1 回読み直し、生成中なら `sent` にする（Issue #4048）。Enter の後に待つ間にセッションが作り直されたときは `not-sent`（`session-replaced`）ではなく `indeterminate`（旧プロセスが受け取った可能性がある。Issue #4048）。`sent` と答えた本文を次の send が入力欄で見つけたときは、その記録が `found-in-composer` に変わる（claude だけ・その本文の送信の記録だけ。claude 以外は warn のログだけで `lastSend` は変えない。Issue #4048）。変わるのはその送信の間だけで、恒久の記録は warn のログ `pre-send-found-submitted-body`）。opencode の HTTP 配送が届いたか分からず、キー入力も 2 回目の HTTP の送信もせずに止めたときは `dispatch-unknown`（Issue #4535。本文は届いていることがあるので、再送の前に `commandmate capture <worktree-id> --pane` で確かめる）。サーバ起動後に記録が無ければ null、古いサーバでは項目自体が無い 。`not-sent` の理由には、`prompt-not-ready` のほか、入力ロック（Issue #3945）に由来する `input-lock-timeout`（待ちの上限を超えた）/ `session-replaced`（待つ間にセッションが作り直された）/ `input-lock-lost`（入力の途中でロックの権利を失った）と、直前の再読込に失敗した `recheck-failed`、エージェントが終わりペインがシェルに戻っていたため何も打たなかった `agent-not-in-foreground`（Issue #4300。`commandmate instances <worktree-id> kill <instance-id>` でそのインスタンスのセッションを止めてから送り直す）、CommandMate が起動した直後の OpenCode V2 で入力欄のモデルの行が期限（15 秒）までに落ち着かなかったため何も打たなかった `opencode-v2-model-unconfirmed`（Issue #4775。送信 API は 500＋`sendOutcome: not_sent`、CLI は exit 99。`commandmate capture <worktree-id> --pane` でモデルを確かめてから送り直す。[下の注](#送信中に重なった入力入力ロック3952)）、OpenCode V2 の `--model` の起動が指定のモデルの会話で TUI を開けなかった `opencode-v2-model-launch-refused` と、その会話のモデルか入力欄のモデルの行を打つ直前に確かめられなかった `opencode-v2-session-model-unconfirmed`（Issue #4775。[opencode-v2 の `--model`](#opencode-v2-の---model)）、`--reply-to` / `ask --async` の結び付いた relay の予約が本文の直前に失われた（取り消し・期限切れ・別の送信に取られた）`relay-reservation-lost`（Issue #3992）、antigravity への送信をツールの利用方針が断った `tool-policy-denied`（Issue #4437。CLI は exit 33）、送信の途中で宛先が変わった（または確かめられなかった）ため止めた `target-changed`（Issue #4534。本文の入力が始まっておらず結果の分からない dispatch も残っていなければ `not-sent`、そうでなければ `indeterminate`。CLI は `not-sent` のとき exit 34）、送信の柵の使い方の誤り（CommandMate の不具合。宛先のせいではない）`fence-misuse`（Issue #4534。state の決め方は `target-changed` と同じ）、長い本文を 1 回の貼り付けで送るときに tmux のバッファへ読み込めなかった（`load-buffer` の失敗。貼り付けの `paste-buffer` は走っていない）`paste-not-started`（Issue #4031。relay の有無によらず `not-sent`、送信 API の `sendOutcome` も `not_sent`。`paste-buffer` の失敗は従来どおり `indeterminate`（`send-error`）・`unknown`）がある（いずれも本文のキーは 1 つも打っていない）。未送信バーの Clear（`POST /api/worktrees/:id/clear-composer`）は、同じ入力ロックを待ち切れない・セッションが作り直された場合に 409 `INSTANCE_INPUT_BUSY` を返す（少し待って再試行）。クリアできなかったときは HTTP 200 のまま `cleared: false` を返す |

**`lastSend` は「最後に終わった送信」ではありません（Issue #4065）。** 送信が並んだときは、入力ロックを渡された順（世代）で決めます。読む側の要求自身の結末とは限りません（自分の結末は `send` のエラーと送信 API の `sendOutcome` で見ます）。
- ロックを渡された送信の記録（ロックの後・本文の前に断られた `not-sent` も含む）は、同じインスタンスで後からロックを渡された送信の記録が既にあれば残しません。
- ロックを渡される前に断られた `not-sent`（別サーバーのセッション・起動待ち・起動の失敗・prompt guard・copilot の `/model` の失敗・ロックの待ち切れなど）は、その要求が始まった後にロックを渡された送信の記録が既にあれば残しません。単独の拒否は今までどおり記録されます。
- 旧い送信が Enter の後に遅れて失敗したときは、それより後にロックを渡された送信の記録が無ければ旧い送信の結末を残します（セッションの作り直しの後でも同じ）。
- **終わった順のままの経路**: copilot の選択リストのコマンドと `/model`、opencode の HTTP 配送（未送信と確かめた後のキー入力への切り替えを含む）はロックの順を持たないので、終わった順で記録します（ロックの順も進めません）。
- 順序の情報はサーバーのプロセスの中だけにあり、再起動で記録と一緒に消えます。worktree の ID が移ったときは移さずに捨てます。追跡は 1024 インスタンスまでで、追い出されたインスタンスは記録と順序を一緒に失います。公開する項目は `{ at, state, reason }` のままで、`at` は順序には使いません。

**opencode の HTTP 配送が届いたか分からないとき（Issue #4535）。** opencode のサーバーへの送信（`prompt_async`）が応答なし・5xx・3xx・204 以外の 2xx（`200 text/html` を除く）で終わったとき、または読み戻しで同じ ID に別の本文があった・読み戻しが決まらなかったときは、本文は届いているかもしれないので、キー入力への切り替えも 2 回目の HTTP の送信（添付画像を送れなかったときのパスの文の送信）もしません。その送信は失敗し、`lastSend` は `indeterminate`（`reason` は `dispatch-unknown`）、送信 API は 500・`sendOutcome: "unknown"` を返します（CLI は exit 99）。送り直す前に `commandmate capture <worktree-id> --pane` で届いていないかを確かめてください。キー入力に切り替えるのは、opencode が受け付けなかった（4xx、Web UI の殻の `200 text/html`。201・202 などほかの HTML の 2xx は届いたか分からない扱い）か、4 回の読み戻し（間の待ちは合わせて 350 ms、各回の上限 5 s）がすべて「その ID の message は無い」（404）と答えたときだけです。送信の途中で宛先が替わったときは、今までどおり 409 `SEND_TARGET_CHANGED` です。答えの `reason` は柵が断った理由（`target-gone` など）、`lastSend.reason` は `target-changed` です。`sendOutcome` は、本文の入力がまだ始まっておらず、結果の分からない dispatch も残っていないとき（dispatch の前に断ったときや、最初の POST が 4xx で確実に断られ、本文を打つ前に柵が止めたとき）は `"not_sent"`、本文の入力が始まった後や、結果の分からない dispatch（応答の無い POST など）が残っているときは `"unknown"` です。

**`lastSend` が何であっても、CommandMate は自動で再送しません。** 再送するのは利用者か監督のエージェントです。`not-sent` は自分で送り直してください（入力欄が戻ってから）。**`indeterminate` のときは再送しないでください。** 先に `commandmate capture <worktree-id> --pane` で画面を見て、本文が入力欄に残っていないか・既に送られていないかを確かめます（確かめずに送ると二重に届くことがあります）。`send` が `prompt not ready` などで失敗したときのエラーにも、同じ状態（`[send state: not-sent (prompt-not-ready): …]`）が書かれます。送信 API の失敗の応答には、relay と結び付かない送信でも、その送信の結末が `lastSend` に記録された失敗なら `sendOutcome`（`not-sent` なら `not_sent`、それ以外は `unknown`）が付き（別サーバーのセッションの 409、起動中の 503 `SESSION_STARTING`、起動の失敗も `not_sent`。記録の残らない拒否は Issue #4535 から下の規則で付きます）、CLI は標準エラーに「送り直してよい」か「先に `commandmate capture <worktree-id> --pane` で確かめる」かを 1 行出します（Issue #4011）。**記録の残らない拒否と後始末の失敗（Issue #4535）。** 送信の service に入る前に route が断った答え（worktree 無しの 404、本文の読み・検査の 400、409 `ASK_ID_CONFLICT`、400 `RELAY_BIND_INVALID`・500 `RELAY_BIND_FAILED`、400 `model_refused`、400 `INVALID_PATH`、route の中の予期しない 500 など。試行は記録しないので `lastSend` は変わりません）には、拒否ごとではなく 1 つの規則で `sendOutcome: "not_sent"` が付きます（status・`code`・文は今のまま）。409 `RELAY_BIND_CONFLICT`（結び付けた relay を別の試行が持っている）は `"unknown"` です（その写しが届いているかもしれないので、relay・note・Auto-Yes に触らず確かめる）。brief の選び直しの 409 は `code: "brief_choice"` と `sendOutcome: "not_sent"` が付きます（`error` の値は今のまま）。結び付けた relay の台帳を書けなかった（後始末の失敗）ときは、`sendOutcome` は送信の事実のまま変わらず、答えに `relaySettled: false` が付きます（書けたときは付きません）。送っていない（`not_sent`）送信で台帳の書き込みが失敗したときは、同じ宛先（worktree とインスタンス）への次の `send`・`ask`・画面からの送信の入口で、失敗した送信の要約と ask の記録と一緒に書き直しを試します（relay の返信の配達と Timer の送信では試しません。サーバーの再起動の後も試しません）。書き直しを待てるのは 1 つの宛先に 8 件までで、超えた分は古い物から諦め、書き直しが無かった頃と同じ終わり方になります（Issue #4961）。台帳を `failed` にするのは何も打っていないと言える試行だけで、本文の入力の前でも `indeterminate` と記録された試行の relay は `unknown` で残ります。認証を通らなかった `/api/*` の 401 は `{ error: "Unauthorized", code: "AUTH_REQUIRED" }`、IP の制限の 403 は `{ error: "Forbidden", code: "IP_DENIED" }` です（どちらも route に届いていないので本文は送られていません。`/api/*` 以外の画面の道は今のまま）。

**記録が無いこと（`pollerRecord: null`）は「Auto-Yes が答えられる」という意味ではありません。** poller がその画面に届いていない場合も記録は残りません（Issue #3746）。
`policy-permits` も「契約が止めない」だけで、poller の他の判定（ツール固有のダイアログ読み取り等）は含みません。

### 終了コード

| コード | 意味 |
|:------:|------|
| 0 | 画面を読めた（確認なし・`unknown` を含む） |
| 21 | セッションが動いていない（読む画面が無い） |
| 1 / 2 / 99 | 接続・引数・想定外のエラー（サーバが `promptObservation` を返さない古い版の場合も 99） |

---

## commandmate respond

エージェントのプロンプト（確認ダイアログ等）に応答を送信します。

### 使用方法

```bash
commandmate respond <worktree-id> "yes"          # Yes/No（複数選択では肯定選択肢へ意味解決）
commandmate respond <worktree-id> "2"            # 複数選択（番号）
commandmate respond <worktree-id> "text"         # テキスト入力
commandmate respond <worktree-id> --default      # default 選択肢を明示的に選ぶ
commandmate respond <worktree-id> "yes" --instance codex          # プライマリインスタンス指定
commandmate respond <worktree-id> "yes" --instance codex-2        # 追加インスタンス宛て
```

### yes / no の意味解決（Issue #1681）

複数選択（multiple_choice）プロンプトへの `yes` / `no`（`y` / `n`）は、選択肢ラベルを正規化して
肯定（`Yes...`）/ 否定（`No...`・`Deny`）の**選択肢番号に解決してから**送信します。カーソルナビ型
メニュー（claude / antigravity）ではテキスト入力が無視され Enter が default 選択肢の選択に
化けるため（`respond no` が承認になる事故）、テキスト+Enter では送りません。

- 肯定候補が複数ある場合（例: `1. Yes` / `2. Yes, allow all edits...`）は**最も番号の小さい選択肢**
  （= 最小権限）を選びます
- 解決できない場合（yes/no 系ラベルが無い・チェックボックス型・選択肢を読めない）は**何も送信せず**
  exit 99（`unresolvable_answer`）で失敗します。番号で応答してください。案内の `respond` と
  `capture --pane --tail 40` には、解決済みの宛先（`--instance` の別名は解決した ID、`--agent` だけならその値）が付きます（Issue #3982）
- 解決結果は監査のため stdout に出力されます: `Resolved "no" to option 3: No, and tell Claude ...`
- `--default` は default 選択肢（❯ ハイライト位置）を明示的に選びます（`<answer>` と排他）

### 構造化 decision への番号写像（Issue #2040）

**エージェントが decision ごとの ID を publish する場合**（`capture --json` の
`structuredEvents.source.capabilities.eventIdentity` が `null` 以外。実装上は現在 opencode のみ）、
`respond <worktree-id> <n>` は **pane にキーを送らず**、そのインスタンスが保持している
decision へエージェント自身の API で回答します。

- **承認（permission）** → `POST /permission/:id/reply`。番号は 3 つの verdict です:
  `1` = Allow once / `2` = Allow always / `3` = Reject（`once` / `always` / `reject` / `yes` / `no` も同義語として解決）
- **質問（question）** → `POST /question/:id/reply`。番号は**その質問が publish した選択肢の並び順**です。
  ラベル（`Blue`）・自由入力（`neither, use green`）でも回答できます

**回答されるのは「保持している decision がちょうど 1 件」のときだけです。**

| 保持数 | 結果 | pane |
|:------:|------|------|
| 0 件 | exit 99（`decision_not_found`）| **何も送らない** |
| 1 件 | 回答して exit 0 | **何も送らない** |
| 2 件以上 | exit 99（`multiple_pending_decisions`）。開いている decision の ID / kind を stderr に列挙 | **何も送らない** |

番号は「どれかの一覧の中の位置」であって、どの一覧かは呼び出し側が言っていません。2 件以上あるときに
最も古いものへ当てにいくと、利用者が見てもいない承認に答えてしまうため、拒否します。個別に答えるには
列挙された ID を使って `POST /api/worktrees/<id>/respond` に `{"decisionId": "...", "answer": "3"}` を
送るか、ターミナルで直接答えてください。

`eventIdentity: null` のエージェント（claude / codex / gemini / copilot / antigravity）は**従来どおり**
`/prompt-response` 経由のキー送出です。`--default` も従来どおりで、これは意図的です:
TUI にはハイライトされた選択肢がありますが、それがどれかは wire 上のどこにも書かれていないため、
構造化経路は `--default` を拒否します（一方でキー送出経路の Enter は実際に答えになります）。

判定に使うのはツール名ではなく**サーバが申告した capability** です。そのため `respond` は送信前に
`GET /api/worktrees/<id>/current-output` を 1 回だけ読みます。この読み取りが失敗した場合
（古い daemon・サーバ停止など）は**従来経路にフォールバック**します。ただし、tmux が答えずセッションの状態が分からない
503（`session_state_unreadable`、Issue #5027）のときだけは、フォールバックせず、何も送らずに exit 99 で終わります。

### 厳格モード: 観測した画面にだけ答える（`--expect-screen`、Issue #3756）

`--expect-screen <kind> --observation <token>` を付けると、サーバが**送る直前に取り直した画面**が
`<kind>` のままで、[`commandmate prompt`](#commandmate-prompt) が出した観測トークンがまだ通るときだけ答えます。
合わなければ**何も送らず** exit 40 です。

人の手順。AI は agy の画面に respond しない（docs/orchestrate/antigravity.md）。

```bash
commandmate prompt <worktree-id> --instance antigravity --json        # kind・選択肢・token・approvalTarget を読む
commandmate respond <worktree-id> "Yes" --instance antigravity \
  --expect-screen antigravity-trust --observation <token> \
  --expect-target "<approvalTarget に出たフォルダ>" --json
```

- 送り先は専用の `POST /api/worktrees/<id>/prompt-response/strict` です。この endpoint が無い古いサーバでは
  **止まります**（exit 40、`strict_endpoint_missing`）。照合のない `/prompt-response` へは決して切り替えません
- 答えられる kind は `antigravity-trust`（信頼の確認）と `antigravity-permission`（番号付きの許可）だけです。
  `antigravity-model-picker`（effort を読めない）・`antigravity-slash-menu`・`unknown` は送る前に拒否します
- **対象 instance の Auto-Yes が ON の間は、`antigravity-permission` に厳格モードで答えられません**（exit 40、`auto_yes_active`）。
  poller が同じ確認に自分で答えるため、競合して次の画面に Enter が届きうるからです。先に `commandmate auto-yes <worktree-id> --disable` で止めてください。
  サーバーの設定（`CM_AUTOYES_DIALOG_GATE=…=stop`）で止めた道具でも、ON の間は同じです。
  `antigravity-trust` は Auto-Yes が答えない画面なので、ON のままでも答えられます
- 信頼の確認は、kind に加えて**フォルダ（`approvalTarget`）が `--expect-target` と一致すること**が条件です。
  `--expect-target` を省くと何も送らず、画面のフォルダを `observedTarget` で返します。フォルダを読めない信頼の確認は拒否します
- `--observation` は観測トークンで、認証の `--token` とは別物です。トークンは送る前に使い切られます（送信に失敗しても再利用できません）。
  拒否されたら `commandmate prompt` で観測し直してください
- 送信の前に、次をすべて取り直した画面で確かめます: kind・トークン（pane・session 世代・画面の出現・選択肢・選択中の位置）・
  フォルダ・答えの選択肢・**画面が pane の最下部で開いていること**（下に入力欄が無く、末尾に `↑/↓ Navigate` がある。
  生成中の返答に引用された信頼の確認には答えません）・起動処理が信頼の確認をまだ扱っていないこと。
  起動処理（#3757）の「Enter 1 回の借り」は、厳格モードが信頼の確認に答えた時点で捨てられ、二重に答えません
- **これは auto mode の許可を得る手段ではありません。** 誤った画面への送信が構造的に起きないことを保証するだけで、
  その承認をしてよいかは利用者が許可の規則で与えます。auto mode に拒否された操作をこのフラグで再試行しないでください

#### 番号の付かない画面への答え方

信頼の確認の選択肢には番号がありません。答えは**選択肢の label** で、画面に見えている選択肢のどれか 1 つに一意に一致するときだけ送ります
（大文字小文字・空白の違いは無視。完全一致が無ければ語の切れ目までの前方一致。`Yes` → `Yes, I trust this folder`）。
送るのは文字ではなく **↑/↓ と Enter** です。矢印を 1 回送るたびに画面を取り直し、同じ画面のまま選択が動いたことを確かめてから次を送ります。

- 番号と `--default` は拒否します（exit 2）
- 2 つ以上の選択肢に一致する label・同じ label が並ぶ画面・画面外（スクロールの外）の選択肢は拒否します
- 番号付きの `antigravity-permission` では番号も使えます

#### 送信後の結果と操作 ID

Enter の後、数秒のあいだ画面を取り直して `outcome` を返します: `advanced`（入力欄・作業中。もう尋ねていない）/
`next-prompt`（次の確認）/ `session-ended`（セッションが無くなった。信頼の確認で `No, exit` を選ぶと agy は終了します）/
`unchanged`（同じ画面のまま）/ `indeterminate`（読めない・`unknown`）。成功（exit 0）は `advanced`・`next-prompt`・`session-ended`
で、同じ画面のままでも自動で再送はしません。

答え自体が agy を終了させる選択肢（信頼の確認の 2 択の 2 番目の `No, exit`。並び・選択肢の数・文言が違う画面では当てはまらない）では、agy が終了したあと tmux のセッションは
シェルを残して動き続け、画面は `unknown` と読まれます。このときペインの前景コマンドがシェル（`zsh` / `bash` など）に戻っていれば、
画面が `unknown` と読めても `session-ended` とします。それ以外の答え（`Yes` や permission の答え）のあとにシェルが前景に戻っていても、
それは答えの結果ではなく agy が落ちたものとして `indeterminate`（exit 41）のままです。前景コマンドが読めない・agy のままのとき、
Enter 後の取り直し自体に失敗したときも `indeterminate` です。

`--operation-id <id>` を省くと毎回新しい ID を付けます。ID は worktree と instance（セッション）ごとで、要求の中身（kind・答え・
トークン・`--expect-target`）と一緒に覚えます。キーを送った操作（exit 0・41）を同じ ID・同じ中身で再送すると、覚えている結果
（`replayed: true`）を返し、**二重に送りません**（10 分間。サーバの再起動で忘れます）。中身の違う要求に同じ ID を使うと何も送らず
exit 41（`operation_id_conflict`）です。exit 40（何も送っていない）の結果は覚えないので、答えを直して同じ ID で送り直せます。
応答が失われた（exit 41・`response_unknown`）ときは、同じ `--operation-id` と同じ引数で再実行すると、その操作の結果を読めます。
サーバに接続できなかった（接続拒否など）ときは、要求が届いていないので exit 40（`server_unreachable`）です。

`--json` は stdout に結果オブジェクトを 1 個だけ出します（`code` / `delivery`（`not-sent` / `partial` / `sent` / `indeterminate`）/
`reason` / `expectedKind` / `observedKind` / `observedTarget` / `operationId` / `answer` / `keysSent` / `outcome` / `highlightLeftAt`）。説明は stderr です。

`highlightLeftAt`（`{ position, label }` または `null`）は、Enter の前で止まった exit 41（`delivery: partial`）で、矢印キーが
ハイライトをどこに残したかです。同じ画面を最後に読み取ったときの位置で、`message` の末尾にも書きます。agy の許可の確認では
`(Persist to settings.json)` の選択肢に残ることがあり、そのまま pane で Enter を押すと永続の許可を選ぶことになります。キーは戻しません。
Enter まで送れたとき・何も送っていないとき（exit 40）・位置が分からないとき（画面が変わった、キーを送った後に読み直せていない）は
`null` です。CLI 側で止まった結果（`response_unknown`・`server_unreachable` など）と、この項目を持たない古いサーバの結果には含まれません。

答えたことは、誰が（CLI 実行元のエージェント `agent:<worktree>/<instance>` か `cli`）・どの画面に・どの選択肢を送ったかとして、
server.log（`strict-prompt-answered` / `strict-prompt-response-refused`）と、キーを 1 つでも送った場合は task の履歴（`prompt_answered_human`。
途中で止まったときは理由コード付き）に残ります。「誰が」（`answeredBy`）は CLI が環境変数から付ける**自己申告**で、サーバは検証しません。

#### 残余競合

照合と送信は原子的ではありません。同じ instance への厳格モードの送信はサーバ内で直列化し、キーとキーの間でも画面を取り直しますが、
最後の確認と次のキーの間に、利用者が pane で打ったキーや tmux 側の変化があれば検出できません。また、観測と観測の間に同じ文面の画面が
消えて再び出た場合は、同じ出現と見なされます（[`commandmate prompt`](#commandmate-prompt) の `screen.token`）。

### 終了コード

| コード | 意味 |
|:------:|------|
| 0 | 応答成功 |
| 2 | 引数エラー（`<answer>` と `--default` の同時指定・両方欠落 等）/ 選択肢に無い番号（`answer_out_of_range`）/ 厳格モードでの `--default`・番号なしの画面への番号・`--expect-screen` と `--observation` の片方だけ |
| 33 | antigravity への回答を柵が断った（通常・厳格モードのどちらも。厳格モードの 40・41 より先に判定）。**何も打っていない**。厳格モードの `--json` は `sent: false` と `refusal`（[Antigravity への送信の柵](#antigravity-への送信の柵issue-4437)）。送り直しても同じ。`auto-yes --enable` の拒否も 33 |
| 40 | 厳格モード: 照合不成立・照合不能。**何も送っていない**（kind・トークン・フォルダ・label の不一致、capture 失敗、古いサーバ 等）。`commandmate prompt` で観測し直す |
| 41 | 厳格モード: 送信を始めた後の部分送信・結果不確定。**再送してはいけない**。pane を確かめる。ただし 41 でも `reason` が `operation_in_progress` / `operation_id_conflict` のときは何も送っていない（`keysSent` は 0。`delivery` は `indeterminate` と出るが送信はしていない）。結果の取り直しは別の ID で |
| 99 | プロンプトが既に消えている（`prompt_no_longer_active`）/ yes・no を選択肢に解決できない（`unresolvable_answer`）/ 保持している decision が 0 件（`decision_not_found`）・2 件以上（`multiple_pending_decisions`、Issue #2040）/ 回答が届かなかった（`answer_not_delivered`）・途中で止まった（`answer_input_lost`、下記）/ セッションの状態を読めない（`session_state_unreadable`、Issue #5027。答えは送っていない）|

#### 届かなかった回答と、途中で止まった回答（Issue #3975）

送信や別の回答が入力ロックを持っている間に待った回答（[入力ロック（#3952）](#送信中に重なった入力入力ロック3952)）は、次の 2 つで終わることがあります。どちらも exit 99 ですが、次の一手が逆です。

| 理由 | 表示 | 意味と次の一手 |
|------|------|----------------|
| `answer_not_delivered` | `Error: Answer was not sent. Reason: answer_not_delivered (…). Nothing was typed, so it is safe to run respond again.` | 最初のキーの前に止めました。**1 キーも届いていません**。同じ `respond` をやり直してかまいません |
| `answer_input_lost` | ``Warning: The answer may have been only partly typed (reason: answer_input_lost): … Check the screen with `commandmate capture <id> --instance <instance> --pane --tail 40` before answering again.`` | キー列の途中でセッションが置き換わり、残りを送らずに止めました。**一部だけ届いたかもしれません**。先にペインを見てから、答え直すかを決めてください。案内のコマンドは回答したペインを読みます（回答で解決した `--instance` か `--agent`。どちらも指定しなければ付きません） |

`answer_input_lost` は、`/prompt-response` と `/respond` のどちらでも 500・`reason: "answer_input_lost"`・`keysSent: true` で返ります（Issue #3982。ほかの回答エラーも両ルートで `reason` と `keysSent` を返します）。`respond --plan-review` も同じです（Issue #4031）: plan review のキー列の途中（1 手順以上を送った後）でセッションが置き換わると `answer_input_lost`（500・`keysSent: true`）、最初の手順より前なら `answer_not_delivered`（`keysSent: false`。何も打っていない）を返します。Web UI の回答欄も `answer_input_lost` を一般の失敗と分け、「一部のキーが届いた可能性がある。画面を確認してから答え直す」と知らせます。`GET /api/capabilities` に `prompt-answer-reason` があるサーバーでは、CLI は `reason` だけで判定し、500 の `error` の文字列（回答を引用することがある）は見ません。この語の無い古いサーバーでは、従来どおり `error` の文字列で判定します。

`respond` のほかの案内（`prompt_no_longer_active` の `send`、plan review の Next・Note、選んだ行が文字入力を求めるときの `send`）と、`send` の `PROMPT_WAITING`（サーバーが文を返さなかったとき）・送信結果不明時の `capture`、`wait` と `attach` の `capture` も、同じ解決済みの宛先を付けます。ダイアログを読ませる `capture` は `--pane --tail 40` です。

送信を断ったときにサーバーが返す `PROMPT_WAITING` の文（`send` / ターミナル送信の 409 など）は、要求が `--instance` を指定していればその宛先を付けます（Issue #4031。例: `` `commandmate respond <id> <answer> --instance codex-2` ``）。`--instance` を付けず `--agent` だけで worktree の既定と違うツールを指定した要求には ` --agent <tool>` を付けます（Issue #4049。例: `` `commandmate respond <id> <answer> --agent codex` ``。宛先の無い `respond` は既定のツールへ行くため）。宛先を指定しない要求と、既定のツールを指定した要求では従来と同じ文です。構造化プロンプトの案内（hook だけが見たダイアログの `respond <number>`。`/current-output` の structured prompt など）は、この `--agent` の規則の対象外です。`/current-output` はサーバーが解決した instance を渡すので、`--agent` で読んだときも primary を読んだときも、解決済みの instance の `--instance <id>`（例: `` `commandmate respond <id> <number> --instance codex` ``）が付きます（Issue #4031 からの出し分け）。WebSocket の push・Auto-Yes の応答後の push・prompt 履歴の行も同じ文です（Issue #4063。primary の id はツール名）。厳格モード（`--expect-screen`）の失敗時の案内も、解決済みの宛先を付けます（exit 40: `` `commandmate prompt <id> --instance <instance>` ``、exit 41: それに加えて `` `commandmate capture <id> --instance <instance> --pane` ``）。`prompt` は `--agent` を取らないので、`--agent` だけの要求ではそのツールの primary インスタンス（id はツール名）を指します（Issue #4049。例: `` `commandmate prompt <id> --instance codex` `` / `` `commandmate capture <id> --agent codex --pane` ``）。宛先を指定しなければ従来どおり `` `commandmate prompt` `` / `` `capture --pane` `` です。Command Code が plan review（REVIEW）を表示中に `send` を断る文も、実際の worktree id と、primary 以外では ` --instance <id>` を付けます（Issue #4049。例: `` `commandmate respond <id> "<text>" --instance command-code-2` ``）。worktree の既定が Command Code 以外のときの primary には ` --agent command-code` を付けます（Issue #4063。既定が Command Code なら従来どおり宛先なし）。ターミナル送信（`POST /api/worktrees/:id/terminal`）も、この拒否を 500 の固定文ではなく 409・`code: "PLAN_REVIEW_SEND_REFUSED"` で、同じ宛先の文を返します。Codex が `/new` の後に「Where should the new conversation run?」の worktree の選択の画面を出しているときは、本文は送られず、同じ 409・`PROMPT_WAITING` で断られます。人が画面で選択してから送り直してください（そのブランチの mem が `on` / `derived` で `injectOnStart` が有効なとき（上の「セッションの brief」）は、reset の brief はその本文と一緒に届きます。Issue #4313）。

---

### commandmate interrupt

生成中のターンを中断します。GUI の中断ボタンと**同じ** `POST /api/worktrees/:id/interrupt` を呼びます。

> **`stop` ではありません。** `commandmate stop` は CommandMate **サーバ**を止めるコマンドです。
> エージェントの生成を止めるのはこの `interrupt` です。

### 使用方法

```bash
commandmate interrupt <worktree-id>                     # 稼働中の全セッションを中断
commandmate interrupt <worktree-id> --instance codex-2  # インスタンスを指定して中断
commandmate interrupt <worktree-id> --json              # interrupted[] を JSON で取得
```

### オプション

| オプション | 説明 |
|-----------|------|
| `--instance <id>` | 中断するインスタンス（`<agent>` または `<agent>-<n>`） |
| `--json` | API レスポンスをそのまま JSON 出力（`success` / `message` / `interrupted[]`） |
| `--token <token>` | 認証トークン（`CM_AUTH_TOKEN` 推奨） |

`--instance` を**省略した場合は「既定エージェント」ではなく、その worktree で稼働中の全セッション**が
対象になります（ルート側の仕様）。`send` / `respond` / `capture` の `--instance` 省略時とは既定が
異なる点に注意してください。

`--agent` はありません（`wait` と同じ理由 — Issue #1629。ツール名だけでは「どのセッションか」が
決まらないため）。roster 登録済みインスタンスは `--instance` だけで CLI ツールまで解決されます。

### JSON 出力

```bash
$ commandmate interrupt anvil-develop --json
{
  "success": true,
  "message": "Interrupt sent to 1 session(s)",
  "interrupted": [
    {
      "cliToolId": "opencode",
      "instanceId": "opencode",
      "sessionName": "mcbd-opencode-anvil-develop"
    }
  ]
}
```

対象セッションが無い場合も `--json` は同じフィールド名で返します（`interrupted` は**空配列**であって
欠落ではありません。呼び出し側が `.interrupted.length` を読めるようにするためです）。

```bash
$ commandmate interrupt anvil-develop --json ; echo "exit=$?"
{
  "success": false,
  "message": "No active sessions found",
  "interrupted": []
}
exit=30
```

### 終了コード

| コード | 定数名 | 意味 |
|:------:|--------|------|
| 0 | SUCCESS | 1 つ以上のセッションを中断した |
| 2 | CONFIG_ERROR | worktree ID / `--instance` の形式不正、インスタンスの CLI ツールを解決できない（400 passthrough）|
| 30 | NO_ACTIVE_SESSIONS | worktree は存在するが稼働中セッションが無く、**何も中断していない** |
| 99 | UNEXPECTED_ERROR | worktree が見つからない、その他の失敗 |

30 は「既に止まっている（=目的の状態に到達済み）」、99 は「ID が違う」で、必要な復旧が逆になります。
サーバはどちらも 404 で返すため（機械可読な `code` は付きません）、CLI 側でメッセージ
`No active sessions found` を見て振り分けています。

stderr は次の形です（`--instance` を指定したときはインスタンス名も入ります）:

```
Error: No active sessions found for worktree 'anvil-develop'. Nothing was interrupted.
```

### opencode での中断経路（Issue #2034 / #2101）

opencode では、まず **opencode 自身のサーバへ `POST /session/:id/abort`** を投げます（一次経路）。
これが適用できた場合はログに `opencode-interrupt-aborted-via-api` が出ます。適用できなかった場合のみ
Esc ×2（`opencode-interrupt-sent`）にフォールバックします。Esc 1 回では opencode のターンは
止まりません（実測。`src/lib/cli-tools/opencode.ts` の docblock 参照）。

中断されたターンは `· interrupted` で終わり、`· 11.3s` のような duration 付き完了マーカーを残しません。
そのため `sessionStatus` は「肯定的な完了検知」ではなく staleness フォールバック経由で `ready` に
戻ります（Issue #1893 と同じ扱い）。

**OpenCode V2（`opencode-v2`、Issue #4704）** は経路が別です。そのインスタンスのサーバに走っている会話を聞き
（`GET /api/session/active`）、その全部を `POST /api/session/{id}/interrupt?resume=true` で止めます。画面に出ている会話が
どれかはサーバから分からないため、**裏で走らせていた会話も止まります**。サーバに聞けない・止めたと確かめられない
ときは、300 ミリ秒あけた Esc ×2 を打ちます。走っている会話が無ければ、これまでどおり Esc を 1 回だけ打ちます。

- 宛先（`--instance`）を付けない `commandmate interrupt` は、その作業木で動いているインスタンスを全部止めます。
  OpenCode V2 では、それぞれの裏の会話も止まります。
- 許可を待っている会話は、待っている許可を全部断ってから（`reject`）止めます。許可することはありません。
  一覧を読んでから止めるまでの間に開いた許可と、断れなかった許可は、画面に残ることがあります。残っている間は
  確認待ちと読まれます。そのときは画面で Esc を 1 回押してください。手伝いの会話の許可で理由の入力欄が開いたら、
  そこで Enter を押します（OpenCode のソースを読んだ限りの動きで、実機ではまだ確かめていません）。
- 返事中に送って待っていた 1 通は消しません。中断の後に、その 1 通が走り出します。ただし、許可を断って止めた会話では、
  走り出さずに残ることがあります。残った 1 通は、次に送った時に一緒に届くことがあります（これもソースを読んだ限りの動きです）。
- 裏で走っている手伝いの会話を止めると、止めた事が親の会話へ伝わり、親が返事を始めることがあります。そのときは、
  もう 1 度中断してください（2.6.7 の実機で 1 回見ました。その時の親の返事は、すぐ終わりました）。
- **`!` で始めたシェルの命令は、中断では止まりません。** サーバからは走っている会話が無いと見えるので、Esc を 1 回打つだけです
  （`outcome` は `idle`）。命令は自分で終わるまで続き、その間も画面は `ready` と読まれます（2.6.7 の実機で確かめました）。
  返事の中で OpenCode が動かした命令は、返事と一緒に止まります。
- Esc ×2 で止めるとき（`undecided`）に、モデルの選び画面などが開いていると、**1 回目の中断では返事が止まらないことがあります**。
  返事が続いていたら、もう 1 度中断してください（2.6.7 の実機では、2 回目で止まりました）。

どの道を通ったかはログ `opencode-v2-interrupt` の `outcome` に出ます。

| `outcome` | 意味 |
|---|---|
| `stopped` | サーバが止めたと答えた。待っていた許可を断った。または、読み直すともう走っていなかった |
| `idle` | 走っている会話が無かった（Esc を 1 回打った） |
| `left-running` | 止めた会話の次のターンがもう始まっていて、ほかの会話を止めたと確かめられなかった。Esc は次のターンを止めてしまうので打たない。その会話は走り続けていることがある |
| `undecided` | サーバに聞けない、または止めたと確かめられなかった（Esc ×2 を打った） |

---

## commandmate verify

`.commandmate/verify.yaml` に宣言された検証ゲートを worktree の作業ディレクトリで実行し、終了コードで合否を返します。

サーバは検証要求に対して 202 と runId のみを返す（ゲートはテストスイートやビルドで数分かかる）ため、CLI は run が終端ステータスに達するまで 5 秒間隔でポーリングします。

### 使用方法

```bash
commandmate verify <worktree-id>                       # 全ゲート実行
commandmate verify <worktree-id> --gates lint,unit     # ゲートを絞る
commandmate verify <worktree-id> --json                # run + gate results を JSON 出力
commandmate verify <worktree-id> --timeout 1800        # 超過で exit 124

commandmate verify history                             # 過去の run 一覧（読み取り専用）
commandmate verify show <run-id>                       # run の詳細（読み取り専用）

commandmate verify init                                # CI 定義から verify.yaml を起案（Issue #2061）
commandmate verify init --dry-run                      # 草案を表示するだけ（書き込まない）
commandmate verify init --cwd <path> --json            # 対象リポジトリ指定 / 機械可読出力
```

### オプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--gates <id1,id2>` | 実行するゲートID（カンマ区切り）。契約が求める全部を流したときだけ task の状態が動く。一部だけの結果は run の記録に残る | work-evidence + 宣言された全ゲート |
| `--instance <id>` | run を紐づけるエージェントインスタンスID | なし（worktree 単位の run） |
| `--timeout <sec>` | ポーリングを打ち切るまでの秒数。開始の POST の前から数え、開始の POST と run の取得も含め、応答しない取得は期限で打ち切って exit 124（Issue #3983）。期限の直前に終わった run も判定を返すよう、最後の 1 回は期限の時刻に読む（期限の 2 秒前より後に始まる読みは期限の 2 秒後まで待つ） | 無制限 |
| `--json` | run と gate results を stdout に JSON 出力 | 無効 |

### 終了コード

| コード | 意味 | 次のアクション |
|:------:|------|---------------|
| 0 | 全ゲート合格 | - |
| 20 | ゲート不合格（failed / timeout / error） | 失敗ゲートの logTail を見て修正 |
| 21 | work-evidence 不合格（コミットも未コミット変更も無い） | エージェントが着手していない |
| 99 | 判定不能（verify.yaml 不正、全ゲート skipped、cancelled） | verify.yaml と実行ディレクトリを確認 |
| 124 | `--timeout` 超過（サーバ側の run は継続中） | 時間をおいて再確認 |

`error` / `cancelled` を 20 ではなく 99 に割り当てているのは、「判定できなかった」が「判定した結果ダメだった」として読まれないようにするためです。

### 出力

進捗（GATE 行）は stderr、判定（RESULT 行）は stdout に出力されます。不合格ゲートは logTail も stderr に続けて出力します。表示は**末尾 40 行**まで（超過分は `... (+N more lines; run \`commandmate verify show <run-id>\` for the full log)` の 1 行に畳まれます。Issue #1683）。

scope ゲート不合格の logTail には**違反 path 一覧**（最大 100 件、超過は `... and N more`）と、意図した差分なら契約の `scope.allow`（＝Issue の対象ファイル）へ path を追加して `send --contract` で**送り直す**定型ガイダンスが含まれます（scope は送信時スナップショットで裁定されるため、契約 YAML の編集だけでは判定は変わりません）。合格・不合格を問わず、許可された変更とそれを許可したパターンは `admitted:` 節に残ります（下記）。

```
# stderr:
Verifying: commandmate-issue-101 (run 42)
GATE work-evidence PASS (commits=3, uncommitted=2)
GATE lint PASS (exit=0, 12.3s)
GATE unit FAIL (exit=1, 45.0s)

# stdout:
RESULT failed
```

### commandmate verify init — CI 定義から起案する（Issue #2061）

`.commandmate/verify.yaml` が無いリポジトリで、**そのリポジトリ自身の CI 定義**から草案を
生成します。`.github/workflows/*.yml` の各 `run:` ステップと `package.json` の `scripts` を
読み、ゲートにできるものだけを宣言します。

```bash
$ commandmate verify init --dry-run     # まず中身を見る
$ commandmate verify init               # 納得したら書き出す
Wrote .commandmate/verify.yaml with 11 gate(s).
Scanned: .github/workflows/ci-pr.yml, package.json
  token-discipline  node scripts/check-token-discipline.mjs  <- .github/workflows/ci-pr.yml (job: token-discipline, step: ...)
  lint              npm run lint                             <- .github/workflows/ci-pr.yml (job: lint, step: Run ESLint)
  ...
```

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--cwd <path>` | 起案対象のリポジトリ | カレントディレクトリ |
| `--dry-run` | 草案を stdout に出すだけで書き込まない | 無効 |
| `--json` | 草案（ゲート・拒否理由・走査したファイル）を JSON 出力 | 無効 |

**この 1 本だけはサーバを必要としません。** verify.yaml がまだ無い段階で走らせるコマンドなので、
`commandmate start` を前提にすると起動の前提がその起動自身になります。

**既存ファイルは決して上書きしません**（`--force` は用意していません）。既存の verify.yaml は
そのリポジトリ自身の判断であり、多くは各ゲートの根拠がコメントで併記されています。
既にある場合は exit 2 で、そのパスを名指しして終了します。捨てるつもりならファイルを削除してください。

ゲートにしなかったコマンドは**理由つきで stderr に出ます**（`setup` / `network` / `release` /
`container` / `mutating` / `long-running` / `multi-line` / `multi-command` / `runner-specific` /
`not-a-check` / `interactive` / `redundant` / `unquotable` / `reserved-id`）。
`npm ci` や `npm publish`、`npm audit`、`test:e2e` はゲートになりません
（ゲートは**何度でも安全に再実行できるコマンド**に限るため）。
判定基準の一覧は [`docs/design/verification-config.md` §11](../design/verification-config.md) を参照。

**草案は草案です。** CI が既に走らせているものを写しただけで、そのリポジトリが十分と
考える集合ではありません。書き出したら中身を読み、1 回実行して `RESULT passed` を確認してください。

Web UI では Verification ペインの「CI から起案する」ボタンが**同じ実装**を呼びます
（`POST /api/worktrees/:id/verify/config`）。起案ロジックの実体は
`src/lib/verification/verify-draft.ts` の 1 本だけです。

### CI と同じ検査を宣言する（Issue #1882）

`wait --verify` の exit code は `/orchestrate` がワーカーの完了を裁定する根拠なので、**宣言ゲートが
見ていない CI ジョブは、裁定が緑でも赤になりうる**。PR #1881 では全ゲート exit 0 の commit が
CI の `Token discipline` で FAILURE になった（宣言ゲートが lint / typecheck / unit の 3 本だけだった）。

このとき **verify.yaml へ検査本体（`git grep` や閾値）をコピーしてはいけない**。同じ検査の実装が
2 箇所に増え、片方だけ更新されて静かに乖離する。乖離は「verify は緑・CI は赤」の向きに倒れるので、
塞ごうとした事故そのものが再発する。正しい形は**両方が同じスクリプトを呼ぶ**こと。

```yaml
# .commandmate/verify.yaml
gates:
  - id: token-discipline
    command: "node scripts/check-token-discipline.mjs"   # ← CI の run: と同一
    timeoutSec: 120
```

```yaml
# .github/workflows/ci-pr.yml — ジョブ側は呼ぶだけ
      - name: Guard against raw gray/slate + chromatic colors in migrated directories
        run: node scripts/check-token-discipline.mjs
```

**何を宣言し、何を宣言しないか**は所要時間で決まる。宣言ゲートは既定で毎ラン走るため
（「宣言はするが既定では走らない」フラグはスキーマに無い）、1 本の追加はワーカー 1 体あたりの
裁定時間にそのまま乗る。CommandMate 本体では静的ガード 3 本（各 0.1 分）を足し、
Integration（2.1 分）/ Legacy tmux（Docker 必須）/ Security Audit（ネットワーク依存）/
Build（稼働サーバの成果物を差し替える）/ E2E（5 分超）は**足していない**。

### 並列 worktree と共有資源（Issue #1771）

固定ポート・ローカル DB・エミュレータを掴むゲートは、並列 worktree で重なると後発が
資源衝突で落ちます。記録は `GATE e2e FAIL exit=1` だけなので、**変更の欠陥なのか環境の
衝突なのかが読めません**。対処は 2 つあり、**先に試すべきは 1 つ目**です。

**1. worktree ごとに資源を分ける（並列度が保てるのはこちらだけ）**

コマンド系ゲートには常に次の 2 変数が渡ります。

| 変数 | 値 | 用途 |
|---|---|---|
| `CM_WORKTREE_ID` | worktree ID | コンテナ名・DB 名・ログディレクトリ |
| `CM_WORKTREE_INDEX` | `0..1023` の整数。worktree ごとに一意で、同じ worktree なら毎回同じ | ポート等の数値資源 |

```yaml
gates:
  - id: e2e
    command: "sh -c 'E2E_PORT=$((60400+CM_WORKTREE_INDEX)) npm run test:e2e'"
    timeoutSec: 1800
```

**2. `mutex` で直列化する（資源を分けられない場合）**

```yaml
gates:
  - id: e2e
    command: "npm run test:e2e"
    timeoutSec: 1800
    mutex: e2e-port      # 同名 mutex のゲートはマシン全体で同時に 1 つだけ
```

ロックは `~/.commandmate/locks/<name>.lock`（`mkdir` 方式）で、CommandMate の runner と
`cmate-verify` の standalone runner が**同じパス規約**に従います。待ち時間は
`duration` に混ぜず `waited=` として別に出ます。

```
GATE e2e PASS (exit=0, 190.0s, waited=42.3s)
```

サーバが待ちを `[timing]` の行に記録したゲート（`mutex` を持つゲートと、同時実行の枠を待った
ゲート。Issue #3884）は、`waited=` の代わりに待ちと実行を 3 つに分けて出します（Issue #3909）。
`queue` は同時実行の枠（2 本）の待ち、`mutex` はロックの待ち、`run` はコマンドそのものです。
どちらも待たなかったゲートと、#3884 より前のサーバの run は上の形のままです。

```
GATE unit PASS (exit=0, 600.0s, queue=30.0s, mutex=120.0s, run=600.0s)
```

ロックが `timeoutSec` の間ずっと空かなければ、ゲートは **TIMEOUT ではなく SKIP** になります。

```
GATE e2e SKIP (reason=mutex-wait waited=600.0s)
```

コマンドは 1 度も起動していないので「失敗」とは記録しません。run は `error` ＝ **exit 99
（判定不能）** であって 20（不合格）ではありません。時間をおいて再実行してください。

> **注意**: `mutex` を受理するのは現時点で CommandMate の runner だけです。`cmate-verify`
> skill の standalone runner は v1 を閉じたキー集合として扱うため、`mutex:` を書いた
> verify.yaml は**設定エラー（exit 2）で一切走りません**。両方で回すリポジトリでは、
> skill 側へ移植されるまで `mutex:` を書かないでください。

### 環境・乱数由来の赤を FLAKY として名指す（Issue #1772）

「この 1 件だけ赤ならまず再実行してみる」は長く**人間の部族知識**でした。並列委任の下では、
ワーカーもオペレータも赤の原因を自分の変更に求めて時間を焼きます
（実測: 禁止語検査の `not.toContain("fac-")` が乱数 UUID の `9fac-` に一致して fail し、
同一 tree で再実行したら pass）。

ゲート単位の opt-in で、**fail したら同一 tree でもう 1 回だけ**再実行できます。

```yaml
gates:
  - id: unit
    command: "npm run test:unit"
    timeoutSec: 1800
    retryOnFail: 1        # 0 か 1 のみ。省略時 0（＝再実行しない）
    flakyIsPass: false    # 省略時 false。FLAKY を pass 扱いにするか
```

1 回目 fail → 2 回目 pass のとき、GATE 行は `FLAKY` になり **両ランの exit と duration**
が出ます。2 回とも fail なら `FLAKY` にはならず `FAIL` のままです。

```
GATE unit FLAKY (exit=1,0, 45.0s,44.0s)
GATE e2e FAIL (exit=1,1, 45.0s,44.0s)
```

| | 既定（`flakyIsPass` 未宣言） | `flakyIsPass: true` |
|---|---|---|
| ゲートの裁定 | **fail** | pass |
| RESULT / exit code | `failed` / **20** | `passed` / **0** |
| GATE 行 | `FLAKY` | `FLAKY`（綴りは変わりません） |

**既定は「FLAKY は fail 扱い」です。** `retryOnFail: 1` を書いてもゲートは 1 bit も
弱くなりません — 買えるのは「何が起きたか」に名前が付くことだけで、pass ではありません。
`flakyIsPass` は**ゲート単位**の宣言で、`retryOnFail: 1` を伴わない `flakyIsPass: true` は
設定エラーです（再実行が無ければ FLAKY は発生せず、その宣言は何も変えないため）。

再実行するのは**非ゼロ終了（FAIL）だけ**です。TIMEOUT は再実行しません（そのゲートは
既に予算を使い切っており、2 回目は実時間をそのまま倍にします）。mutex 待ちの SKIP や
起動失敗も、コマンドが 1 度も走っていないため対象外です。

両ランの記録は `verify show <run-id>` で読めます（`--json` では `gates[].flaky` として
構造化されます）。`verify history` の**一覧行には出ません** — 一覧はログ本体を返さない
設計のためで、run を絞ってから `show` を見てください。

```
$ commandmate verify show 42
  unit  failed  exit=1  89.0s  src=verify.yaml  FLAKY
    | [flaky] runs=2 outcome=flaky exit=1,0 duration=45.0s,44.0s verdict=fail
    | --- [flaky] run 1/2: failed exit=1 duration=45.0s ---
```

> **注意**: `retryOnFail` / `flakyIsPass` を受理するのは現時点で CommandMate の runner
> だけです。`cmate-verify` skill の standalone runner は v1 を閉じたキー集合として扱うため、
> これらを書いた verify.yaml は**設定エラー（exit 2）で一切走りません**。両方で回す
> リポジトリでは、skill 側へ移植されるまで書かないでください。

### scope ゲートの証跡 — 何がどのパターンで許可されたか（Issue #1841）

`scope.allow` に完全一致 path しか書かない運用なら「パターン＝ファイル」なので追加情報はありませんが、
`src/**` のような glob（Issue #1546）では **その run で実際に何が許可されたか**が契約からは読めません。
そこで scope ゲートの logTail に `admitted:` 節を出し、変更ファイルごとに**それを許可した allow パターン**を残します。

```
scope: baseRef=origin/develop changed=3 violations=1
allow: src/**, docs/*.md
deny: src/secret/**
admitted:
  + docs/x.md  ← docs/*.md
  + src/a/b.ts  ← src/**
out of scope:
  - src/secret/key.ts  ← src/secret/**
To allow this diff, add the paths above to the contract's scope.allow ...
```

- 記録するのは**宣言順で最初に一致したパターン**です（`allow: ["src/**", "src/lib/**"]` なら
  `src/lib/a.ts` は `src/**`）。後ろの方を名指しすると「消しても判定が変わらないルール」を
  読者に提示することになるためです
- `allow` のどれにも書かれていないのに許可された path は `(exempt: .commandmate/)` /
  `(exempt: contract path)` と名乗ります。括弧付きなのは、契約を grep しても見つからないことが
  事実だからです（そこには何も書かれていない）
- `deny` で落ちた path は `admitted:` に入らず、`out of scope:` 側に**拒否した deny パターン**が付きます。
  `deny:` 見出しは「宣言されたもの」の一覧で、こちらは「この path が踏んだもの」です
  （＝「revert する」か「allow を広げる」かの違い）
- `admitted:` / `out of scope:` はそれぞれ**最大 100 件**で、超過時は `  ... (+N more)` /
  `  ... and N more` と明示します。**切り詰めは表示上の規則で、判定は全ファイルに対して行われます**
- `admitted:` は `out of scope:` より**前**に出ます。不合格ゲートの stderr 表示は末尾 40 行までなので、
  長い `admitted:` を後ろに置くと違反一覧とガイダンスが画面外へ流れるためです

`--json` では、`scope` ゲートの結果に機械可読の `scope` フィールドが付きます
（`verify --json` と `verify show --json` の両方。**既存フィールドは一切変わりません**）。

```jsonc
{
  "gates": [
    {
      "gateId": "scope",
      "status": "failed",
      "exitCode": 1,
      "logTail": "scope: baseRef=... (上の全文がそのまま残る)",
      "scope": {
        // 許可された変更と、それを許可したパターン（最大 100 件）
        "admitted": [
          { "path": "docs/x.md",  "pattern": "docs/*.md" },
          { "path": "src/a/b.ts", "pattern": "src/**" }
        ],
        // scope 外の path（最大 100 件）
        "violations": ["src/secret/key.ts"],
        // ゲートが全ファイルに対して数えた実数。上の 2 配列は 100 件で切れるので、
        // 「scope 外が在るか」は必ず totals.violations で判定すること
        "totals": { "changed": 3, "admitted": 2, "violations": 1 }
      }
    }
  ]
}
```

`scope` フィールドは **scope ゲートが実際に判定したときだけ**付きます。`skipped`（契約なし /
`requireScopeClean: false` / 契約に結び付かなかった）や `error`（baseRef 未解決）の logTail は
レポートではなく 1 文のメッセージなので、フィールドごと不在です — 空の `admitted` を出すと
「判定した結果 1 件も許可されなかった」と読まれてしまうためです。

### 実行中コンフリクト（409）

1つの worktree に対して同時に走らせられる run は1つだけです。既に走っている場合は実行中の runId を含むメッセージで終了します。

```
Error: A verification run is already in progress for 'commandmate-issue-101' (run 41). Wait for it to finish, then retry.
```

### 稼働サーバの作業ディレクトリでは走らない

`verify.yaml` の `options.skipInPrimaryCheckout: true` は、サーバプロセス自身の作業ディレクトリと一致する worktree でコマンドゲートを `skipped` にします。配信中のビルド成果物を `npm run build` が差し替えて画面を壊す事故を防ぐためです。

skipped を含む run は `passed` ではなく `error`（exit 99）になります。「検証しなかった」が「検証して問題なかった」として読まれないようにするためです。

### 契約ファイルは作業証跡に数えない

`.commandmate/tasks/` 配下は work-evidence（commits / uncommitted）からも scope の変更集合からも除外されます（Issue #1580）。そのため契約を worktree に**未コミットのまま置いてすぐ `send` してよく**、事前に base ブランチへマージする必要はありません。契約だけが置かれた worktree は `commits=0 uncommitted=0` のまま exit 21（作業証跡ゼロ）になります。

`.commandmate/verify.yaml` は**除外されません**。契約本体は送信時にスナップショットされるので後編集が判定に影響しない一方、verify.yaml のゲート定義は毎ラン読み直されるため、エージェントが自分のゲートを弱めた場合に scope の `deny` で検出できる状態を残しています。

### 検証履歴を読む（Issue #1593）

過去の run は `verify history` で一覧し、`verify show <run-id>` で中身を見ます。どちらも**読み取り専用**で、検証を新たに走らせることはありません。

```bash
commandmate verify history                             # 全 worktree の直近50 run
commandmate verify history --worktree <worktree-id>    # worktree で絞る
commandmate verify history --days 14 --limit 100       # 期間と件数で絞る
commandmate verify history --json                      # JSON 配列で出力
commandmate verify show 42                             # run 42 の詳細（logTail 込み）
commandmate verify show 42 --json                      # JSON で出力
```

#### verify history のオプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--worktree <id>` | 対象 worktree を1つに絞る | 全 worktree |
| `--days <n>` | 何日前まで遡るか（1..90） | 制限なし（`--limit` のみが効く） |
| `--limit <n>` | 取得する run の最大数（1..500） | 50 |
| `--json` | run の配列を stdout に JSON 出力 | 無効 |

人間可読出力は 1 run 1 行です。先頭の `#<run-id>` が `verify show` に渡す ID です。

```
#42  2026-07-31T04:12:00.000Z  myrepo-feature-101  manual  failed  failed: unit,build
#41  2026-07-31T03:58:00.000Z  myrepo-feature-101  wait    passed
```

待ちを記録したゲート（上の `[timing]`）がある run は、行末にそのゲートの待ちと実行が付きます（Issue #3909）。
`--json` では各ゲートの `timing`（`{ queueSec, mutexSec, runSec }`）です。

```
#43  2026-07-31T05:02:00.000Z  myrepo-feature-102  wait    passed  timing: unit(queue=30.0s mutex=120.0s run=600.0s)
```

一覧には**ゲートのログ本文（logTail）は含まれません**。500 run 分のログ末尾を毎回返すと一覧が MB 級になるためで、ログが必要なときは `verify show` を使います。`--json` の一覧に `logTail` フィールドは存在しません（`null` ではなく不在です）。

`verify show` はゲートごとに status / exit code / 所要時間を並べ、logTail を `| ` プレフィックス付きで展開します。

```
run #42  failed  worktree=myrepo-feature-101  trigger=manual
started=2026-07-31T04:12:00.000Z  finished=2026-07-31T04:15:20.000Z
baseRef=origin/develop  instance=-  task=-
  work-evidence  passed  exit=0  0.2s
  unit  failed  exit=1  45.0s
    | 2 tests failed
    | expected 1 to be 2
```

#### 終了コード

`history` / `show` は **20 / 21 を返しません**。この2つは「今のツリーが検証に落ちた」という意味であり、過去の run への問い合わせは現在のツリーへの判定ではないからです。

| コード | 意味 |
|:------:|------|
| 0 | 取得成功（該当0件でも 0。人間向けには stderr に `No verification runs found.`、`--json` では `[]`） |
| 2 | 引数不正（`--days` / `--limit` が範囲外、worktree ID 形式不正、run ID が正の整数でない）。HTTP 前に弾く |
| 99 | 指定した run が存在しない（404）ほか予期しないエラー |

---

## commandmate task

`.commandmate/tasks/<name>.yaml` に宣言した**実行契約**を送信し、記録された task を参照します。

契約は「目的・変更許可スコープ・合格条件・Auto-Yes ポリシー」を**送信前に宣言**するもので、
送信メッセージにそのまま埋め込まれ、`verify` の既定ゲートにもなります。
正準仕様は [docs/design/task-contract.md](../design/task-contract.md)。

> 本フェーズ（#1545）の契約は**宣言**であって**強制**ではありません。
> scope のゲート化は #1546、autoYes の enforcement は #1547 です。

### 契約付き送信（`send --contract`）

```bash
# 契約を送る。message 引数は取らない（契約の goal が本文になる）
commandmate send myrepo-feature-101 --contract .commandmate/tasks/loader.yaml

# task id は stdout に出るので変数に取れる
TASK=$(commandmate send myrepo-feature-101 --contract .commandmate/tasks/loader.yaml)

# 既存オプションと併用できる
commandmate send myrepo-feature-101 --contract .commandmate/tasks/loader.yaml \
  --instance codex-2 --auto-yes --duration 3h
```

エージェントには契約前文＋goal が送られます。前文の「完了条件」行は
`verify.yaml` の `gates[].command` を解決した**実コマンド**で書かれます。

```
## 実行契約
- 変更してよいのは次のパスのみ: src/lib/tasks/**, tests/unit/tasks/**
- 作業完了後は必ず commit すること（未 commit の作業は未完了とみなされる）
- 完了条件: 次の検証コマンドがすべて成功すること: npm run lint / npx tsc --noEmit

## タスク
（契約の goal）
```

契約が不正な場合は **exit 2** で、違反が**全件**表示されます（task は作られません）。
`verify.gates` が `verify.yaml` に無いゲート id を指している場合もここで弾かれます。

```
Error: invalid task contract:
  - version: must be 1 (got 3)
  - scope.allow: at least one pattern is required while success.requireScopeClean is true
```

`--contract` のパスは **worktree のルートからの相対パス**で渡します。サーバーが worktree のパスにつないで読むので、
絶対パスを渡すと、ファイルが在っても `contract file not found in <worktree>` で exit 2 になります
（`src/lib/tasks/contract-parser.ts` の `loadTaskContract`）。`ls` で在るのにこれが出たら、まずパスの形を疑ってください。
契約の `goal` は YAML のブロックスカラーなので、継続行は 2 スペース以上の字下げが要ります。共通の文をシェルの変数展開で
流し込むと行頭に落ちて YAML の構文エラーになります。

### 無人実行の Auto-Yes ポリシーは allow-listed を使う（Issue #1684）

契約の `autoYes.mode: safe` は **`yes_no` 型のプロンプトしか自動応答しません**。
さらに、ダイアログの判定が `enforce` の道具（claude・codex・copilot・opencode・opencode-v2）では、
**その道具のダイアログ検出が確認と認めない（根拠の無い）`yes_no` には答えません**（Issue #3822。返答の中に引用された `(y/n)` や、
Auto-Yes を ON にする前から開いていた汎用の `(y/n)` を含む。記録は `unclassified-frame`）。
ダイアログの判定が既定で `legacy` の道具（command-code。`CM_AUTOYES_DIALOG_GATE` で `enforce` にしていない時）は、
汎用の `(y/n)` に従来どおり答えます。antigravity は hook の受信がある確認に答えます。
gemini・vibe-local は Auto-Yes の**非対応**の道具で、契約・答え方のモード・環境変数が何であっても、どの確認にも答えません（`tool-not-supported`。Issue #3823）。
サーバーの設定で止めた道具（`CM_AUTOYES_DIALOG_GATE=<tool>=stop`）も、契約・答え方のモードが何であっても、どの確認にも答えません（`stopped-by-operator`。Issue #3823）。
**Claude の編集確認（`Do you want to make this edit …?`）は `multiple_choice` 型**
（実質 Yes/No＋allow-all の 3 択）なので、safe のままだと編集のたびにワーカーが停止します。
無人で走らせる契約は `allow-listed` に広げ、危険操作は `denyPatterns` でエスカレートさせてください。

> **Antigravity（agy）の注意（#4438）**: 無人の実行（契約のワーカー・Schedule・日次サマリー）に、個人向けプランのサインインの agy を使わないでください（AI から頼めるのは [`ask --headless`](#headless-の-ask--headlessissue-4698) だけ。使ってよい条件は[送信の柵の運用の決まり](#antigravity-への送信の柵issue-4437)。Schedule からは断られます）。[Google Antigravity の追加利用規約](https://antigravity.google/terms) 6 条と[公式 FAQ](https://antigravity.google/docs/faq)が、第三者のアプリケーションから agy を動かすことを制限しています（2026-11-16 時点の規約による注意）。#4436 が入った版では、申告が無いと antigravity の Schedule・日次サマリーは実行されません。API キーか Gemini Enterprise で使うときは、サーバーの環境変数 `CM_ANTIGRAVITY_USAGE` に `api-key` か `enterprise` を設定して申告します（未設定は個人向けプランとして扱います）。サーバーは起動時に読むので、変えたらサーバーを再起動します（`commandmate stop` のあと `commandmate start --daemon`）。`commandmate` の CLI を打つ側の環境に設定しても効きません。申告は利用者の自己申告で、CommandMate は資格情報を読んで確かめません。

```yaml
autoYes:
  mode: allow-listed
  allowPromptTypes: [yes_no, multiple_choice]
  denyPatterns: ['rm -rf', 'git push.*--force', 'sudo ']
```

ポリシーが自動応答を抑止した事実は `commandmate capture --json` の
`autoYes.lastSuppression` に出ます（[capture の JSON フィールド](#json出力の主要フィールド)参照）。

### 無人実行の推奨契約テンプレート（Issue #1686）

無人でワーカーを走らせる契約はこのテンプレートから始めてください。
「目的・変更許可スコープ・合格条件・Auto-Yes ポリシー」が一式そろっており、
`send --contract` → `wait --verify` → `capture --json` / `capture --prompts` の
パイプラインでそのまま裁定・観測できます。

```yaml
# .commandmate/tasks/issue-123.yaml — 無人実行の推奨契約テンプレート
version: 1
title: "Issue #123: <一行サマリ>"
goal: |
  https://github.com/<org>/<repo>/issues/123 を実装する。
  受入条件: Issue の受入条件チェックリストをすべて満たすこと。
  作業完了後は commit すること。
scope:
  allow:                              # Issue の対象ファイルを列挙（列挙漏れは scope ゲートで不合格になる）
    - "src/**"
    - "tests/**"
    - "docs/**"
    - "CHANGELOG.md"
  deny: []
verify:
  gates: [lint, typecheck, unit]      # verify.yaml のゲート id。省略時: 全ゲート
autoYes:
  mode: allow-listed                  # safe は yes_no 型のみ。無人実行は allow-listed（上記参照）
  allowPromptTypes: [yes_no, multiple_choice]
  denyPatterns: ['rm -rf', 'git push.*--force', 'sudo ']
success:
  requireWorkEvidence: true
  requireScopeClean: true
  requireEnvClean: true               # 省略時 false。リポジトリ外の副作用（ポート・tmux セッション・$HOME）も裁定する
```

```bash
commandmate send <worktree-id> --contract .commandmate/tasks/issue-123.yaml
commandmate wait <worktree-id> --verify          # 合格 0 / 不合格 20 / 作業証跡ゼロ 21
commandmate capture <worktree-id> --json         # autoYes.lastSuppression で抑止を観測
commandmate capture <worktree-id> --prompts      # auto-yes が解決したプロンプトの監査証跡
```

フィールドの正準仕様は [docs/design/task-contract.md](../design/task-contract.md)、
判定の可観測性の設計原則は
[docs/design/discoverability-principle.md](../design/discoverability-principle.md) を参照してください。

#### `success.requireEnvClean` — リポジトリ外の副作用を裁定する（Issue #1740 / #2442）

`requireScopeClean` は**リポジトリ内**のファイル変更を裁定します。`requireEnvClean: true` は
**外**を裁定します —— 稼働中サーバのポート、`mcbd-*` tmux セッション、`$HOME` 直下、
`~/.commandmate` 直下が、**増えても減っても**不合格です。2 度の tmux セッション全滅
（2026-08-02 / 2026-09-08）も本番サーバの巻き込み停止（#1739）も、リポジトリ内は 1 バイトも
壊れていないので `scope` は緑でした。

| 宣言場所 | 単位 |
|---|---|
| `options.requireEnvClean`（`.commandmate/verify.yaml`） | リポジトリ全体。**自分の `commandmate verify` にも効く** |
| `success.requireEnvClean`（契約） | 委任 1 件 |
| 契約の `verify.gates: [env-clean, …]` | 委任 1 件（明示指名） |

3 つは **OR** です。`requireCommit` と同じく契約は締める方向にしか効かず、
契約に `requireEnvClean: false` と書いてもリポジトリ側の `true` は解除できません。

**有効化は task 作成より前に。** 基準となるスナップショットは `send --contract` の瞬間に
1 回だけ採られます。有効化前に作られた task、契約を持たない素の `verify`、検証時にだけ
`--gates env-clean` を足した実行は、比較対象が無いので **UNKNOWN**（gate `error` → run
`failed`、exit 20）になります —— 検証直前の状態を「開始時」に仕立てて緑にすることはしません。

```bash
commandmate verify <worktree-id> --json | jq '.gates[] | select(.gateId=="env-clean")'
```

失敗ログは消えたものを `- tcp/3000` / `- mcbd-claude-<id>`、増えたものを `+ …` の形で挙げます。
**減ったものは誰のものであれ違反**、増えたものは他ワーカーに帰属できるときだけ免除されます
（並列委任は互いの計測窓の中で正当に自分のセッションを起こすため）。
ただし別の worktree のセッションが `commandmate instances <wt> kill`（`remove --kill` を含む）で
止められ、記録された止めたセッション名が消えたセッション名と完全に一致し、頼んだのがこのワーカー
でないと分かる（呼び出し元の cwd がタスクの worktree の兄弟ディレクトリ（worktree に限らない。主チェックアウト・別の worktree など）、
または tmux セッションが別の worktree のもので、どちらもタスクのものではない）ときは、
`· - mcbd-… [external] (not counted: …)` と区別して表示し、不合格に数えません
（Issue #3993。オーケストレーターの worktree 片付け）。記録は `~/.commandmate/session-kills/` に
CLI とサーバー（kill-session API・片付け）が書きます。
次は今までどおり違反です（#1624）: ワーカー自身が同じコマンドで隣を止めた場合、呼び出し元が
`/tmp`・`$HOME` などどの worktree でもない場所で tmux の外だった場合、画面（UI）の停止ボタン・
サーバーの片付け（`commandmate sync`・リポジトリ削除）・curl などで API を直接呼んだ停止（どれも
ワーカーが起こせるので、`· mcbd-…: kill recorded but counted (…)` と記録があることだけ示します）、
同じ worktree の別インスタンスなど記録のセッション名と一致しない消失、`tmux kill-session` など
CommandMate を通らずに止めた場合。隣のディレクトリ（worktree に限らない）へ `cd` して tmux の外から止めた場合は
記録だけでは区別できず免除されます。
詳細は [docs/design/task-contract.md](../design/task-contract.md) §2.6。

### 一覧・詳細

```bash
commandmate task list <worktree-id>              # 新しい順（TSV: id / status / agent / gates / title）
commandmate task list <worktree-id> --limit 5
commandmate task list <worktree-id> --json
commandmate task show <task-id>                 # 契約＋最後に判定した検証ランの要約
commandmate task show <task-id> --json
```

### status の意味

| status | 意味 |
|--------|------|
| `pending` | task 行はあるが未送信 |
| `running` | 送信済み。エージェントが作業中 |
| `waiting_input` | プロンプト待ち（Phase 3-1 で使用） |
| `verifying` | 検証ラン実行中 |
| `succeeded` | 検証ランが `passed` |
| `failed` | 検証ランが `failed`、または送信・検証が成立しなかった |
| `not_started` | 検証ランが `not_started`（作業証跡ゼロ） |
| `cancelled` | 明示的に中止 |

`succeeded` は検証ランだけが与えられる判定です。CLI やクライアントから
`succeeded` を報告することはできません（API が 400 で拒否します）。

### wait --verify との連携

`wait --verify` は CLI 側に追加指定は要りません。**待ち始める時点**で worktree の
active task（`running` / `waiting_input` / `verifying` の最新1件）を読み、その id を
後続の検証 run に渡します。契約の `verify.gates` が既定のゲート集合になり、結果で task が
遷移します。

id を**待機開始時に**読むのは、エージェントが完了報告の前に自分でゲートを回す（契約がそう
求めている）と、その run が task を `succeeded` へ移してしまうためです。後から worktree id
だけで検証を始めると契約を解決できず、**判定していない scope を含んだまま `passed` を返して
いました**（Issue #1620）。待機開始時に id を控えておけば、待っている間に task が閉じても
契約の scope はきちんと裁定されます。

そのため、task が既に終端になった後で `commandmate verify <id>` を単独で回すと、scope を
判定できないことが exit code に出ます（run は `error` = exit 99）。ログの `GATE scope SKIP`
行が **どの task を判定できなかったのか**を id と status つきで示します。契約を 1 件も
持たない worktree の素の `commandmate verify` は従来どおり `passed` です。

```bash
commandmate send <id> --contract .commandmate/tasks/loader.yaml
commandmate wait <id> --on-prompt human --verify   # 合格 0 / 不合格 20 / 作業証跡ゼロ 21
commandmate task show "$TASK"                      # succeeded / failed / not_started
```

`verify --gates` を明示した場合は契約より明示指定が優先されます（契約の `success.*` が求める組み込みゲートは、
名指ししなくても走ります）。

**task の状態が動くのは、契約が求める全部のゲートを流した run だけです**（Issue #4978）。`verify --gates`・
`wait --require-work`・画面の「落ちたゲートだけ流し直す」で一部だけを流した run は、合格・不合格・作業証跡ゼロ・
中止・判定不能のどれで終わっても task の状態を動かさず、結果は run の記録（`verify show` / `verify history`）と
終了コードに残ります。「全部」は契約の `verify.gates`（無ければ宣言された全ゲート）と、契約か verify.yaml が
求める組み込みゲートです。全部を名指しした run は、task を動かすかどうかの点では、名指しなしの run と同じです
（verify.yaml が読めないときを除く。そのときは名指しなしの run だけが task を動かします）。落ちたゲートだけを
流し直して合格しても task は `failed` のままなので、`succeeded` にするには `--gates` なしで流してください。

契約ファイルは検証ゲートの変更集合から除外されるため、worktree に置いたまま（未コミットでも）`send` できます。詳細は [契約ファイルは作業証跡に数えない](#契約ファイルは作業証跡に数えない)。

---

## commandmate capture

指定worktreeのターミナル出力を取得します。

### 使用方法

```bash
commandmate capture <worktree-id>                    # テキスト出力
commandmate capture <worktree-id> --json             # JSON出力（ステータス情報付き）
commandmate capture <worktree-id> --instance codex   # プライマリインスタンス指定
commandmate capture <worktree-id> --instance codex-2 # 追加インスタンス指定
```

### JSON出力の主要フィールド

`fullOutput` 以外はサーバーの返す payload をそのまま出力します。

```json
{
  "isRunning": true,
  "isPromptWaiting": false,
  "content": "",
  "realtimeSnippet": "(last 100 rows)",
  "lineCount": 42,
  "lastCapturedLine": 42,
  "promptData": null,
  "promptView": null,
  "autoYes": {
    "enabled": false,
    "expiresAt": null,
    "lastSuppression": null,
    "lastEnterFallback": null
  },
  "thinking": true,
  "cliToolId": "claude",
  "isSelectionListActive": false,
  "isPagerActive": false,
  "isDismissablePanelActive": false,
  "isUnclassifiedActive": false,
  "startingSince": null,
  "statusEvidence": "positive",
  "lastKnownStatus": "running",
  "lastKnownStatusAt": 1754296400123,
  "lastServerResponseTimestamp": null,
  "serverPollerActive": true,
  "sessionStatus": "running",
  "sessionStatusReason": "hook_prompt_submit",
  "lastStopEventAt": null,
  "structuredEvents": {
    "lastEventType": "user_prompt_submit",
    "lastEventAt": 1754296400000,
    "lastEventDetail": null,
    "turnId": "turn-1754296400000",
    "openedAt": 1754296400000,
    "closedAt": null,
    "closedBy": null,
    "promptWaitingSince": null,
    "promptWaitingSource": null,
    "pendingDecisions": [],
    "session": null,
    "sessionContext": null,
    "sessionDiff": null,
    "source": {
      "cliToolId": "claude",
      "kind": "hooks",
      "capabilities": {
        "supportedEvents": ["stop", "notification", "session_start", "user_prompt_submit", "session_end", "pre_tool_use", "post_tool_use"],
        "configScope": "per-instance",
        "decisionTimeoutSeconds": 5,
        "permissionHookPredictsDialog": true,
        "sessionStartMayArriveLate": false,
        "permissionReplyReleasesPrompt": false,
        "permissionAllowSuppressesDialog": true,
        "eventIdentity": null,
        "resync": "none",
        "transcriptHistory": "pull",
        "stopReportsSelfResume": true
      },
      "probedActivity": null
    }
  },
  "model": "claude-opus-5[1m]",
  "reasoningEffort": null,
  "promptDedup": {
    "skippedCount": 0,
    "lastSkippedAt": null
  },
  "upstreamFault": null,
  "composerText": null,
  "composerState": "empty",
  "resolvedBy": "roster",
  "conflict": null,
  "agentMode": "accept-edits"
}
```

各フィールドの意味論は次のとおりです。行番号は 2026-08-20 時点の実測で、
関数名（`buildCurrentOutput` / `isClaudeRunning`）で追うほうが安全です（以下は行番号を書きません。すぐ古くなります）。

| フィールド | 意味 |
|---|---|
| `content` | ポーラーがまだ保存していない分（`buildCurrentOutput`）。**行数がカーソルとして使えるツールでのみ差分**＝ scrollback を持つ codex / gemini / vibe-local / antigravity で、かつ capture window（10000 行）が未飽和のとき。この場合ポーラーが保存済みなら正常時でも空になる。**alternate screen のツール（claude / opencode / copilot）と、window 飽和時は capture 全体**（行数が pane 高さ・window 幅で pin され「読んだ位置」にならないため。Issue #1910 / #1670 / #1268） |
| `realtimeSnippet` | pane 末尾 100 行（画面そのもの）。末尾 100 行が全部空行のとき（codex・Command Code など上から描く画面）は、内容の最後の行で終わる 100 行（#2768）。`src/lib/realtime-snippet.ts` の `selectRealtimeSnippetRows` |
| `lineCount` | capture 全体の行数（空白行を含む。TUI は 1000 行のペインに描かれるため、空白 pane でも 1001 になりうる） |
| `isRunning` | tmux セッションが存在して healthy（`src/lib/session/claude-session.ts` の `isClaudeRunning` / `isSessionHealthy`）。**ターン進行中の意味ではない** |
| `sessionStatus` / `sessionStatusReason` | 状態と、その根拠（`hook_*` なら hooks 由来、それ以外はスクレイパー由来。`HOOK_STATUS_REASON` は `src/lib/session/status-mapping.ts`） |
| `promptData` / `promptView` / `promptAnswerable` | 画面から解析した確認プロンプトと、その見せ方・答え方。`promptView` は `promptData` を読んだ結果（Issue #3184）で、プロンプトが無ければ `null`、古いサーバーでは無い。`promptAnswerable` は `/prompt-response` がいま答えられるか（Issue #2870）で、**画面から解析したプロンプトがあるときだけ**付き、プロンプトが無いとき・構造化（hook / 縮退）形のときはキーごと無い |
| `isSelectionListActive` / `isPagerActive` / `isDismissablePanelActive` / `isUnclassifiedActive` | 画面の形のフラグ。`isDismissablePanelActive` は `Esc to close` しか出ない閉じるだけのオーバーレイ（Issue #2369、`isSelectionListActive` とは排他）。古いサーバーでは無い |
| `startingSince` | エージェントの起動が始まった時刻（epoch ms）。起動中だけ数値で、それ以外は `null`（Issue #3179）。数値の間は `running` / `starting` で、ダイアログ系のフラグはすべて `false` |
| `promptDedup` | 確認プロンプトの重複判定が捨てた回数 `{ skippedCount, lastSkippedAt }`（Issue #1695）。`skippedCount` はサーバープロセスの寿命の累計で、ターンごとではない。古いサーバーでは無い |
| `structuredEvents.*` / `lastStopEventAt` | hooks の最終イベントと最終 `stop` 時刻。hooks が来ていなければ `null` |
| `statusEvidence` / `lastKnownStatus` / `lastKnownStatusAt` | 判定が肯定的証拠に基づくか、と直前の確定状態（Issue #1926）。下記参照 |
| `structuredEvents.turnId` / `openedAt` / `closedAt` / `closedBy` | ターンの暫定境界（Issue #1926）。**まだ安定した turn 同一性ではありません**。下記参照 |
| `structuredEvents.closedDetail` | ターンを閉じた `stop` の detail（Issue #4613）。`closedBy` が `'stop'` のときだけ値が入り（`self_resume_pending` ならエージェントが裏の作業を残して手番を閉じた）、ターンが開いている・`stop` 以外で閉じた・detail が無いときは `null`。`lastEventDetail` と違い、Claude が `stop` の 60 秒後に出す `idle_prompt` では変わらない。ターンが無いときも `null`。#4613 より前のサーバーでは無い |
| `structuredEvents.source` | そのツールの構造化イベントソースの識別子と**宣言値**（Issue #1924）。セッションの状態ではなく**ソースの性質**なので、hooks が 1 件も来ていなくても・セッションが止まっていても必ず入る。ソース実装が無いツール（`vibe-local`）は互換ソースの「未計測」値（`supportedEvents: []`）を返す |
| `structuredEvents.source.kind` / `liveness` / `degradedReason` / `probedActivity` | そのソースが**いま生きているか**（Issue #2054）。宣言値と違い**セッションの状態**。下記参照 |
| `structuredEvents.sessionContext` | コンテキスト窓の使用率（Issue #2042）。publish しないツールでは常に `null`。下記参照 |
| `structuredEvents.sessionDiff` | **このターンが触ったファイル**とその revert 状態（Issue #2043）。publish しないツールでは常に `null`。下記参照 |
| `structuredEvents.pendingDecisions[]` | そのインスタンスが保持している dialog（Issue #1930、`kind` / `questionOptions` は Issue #2040）。下記参照 |
| `structuredEvents.session` | エージェント自身が申告した「いま入っている会話」（Issue #2040）。publish しないツールでは常に `null`。下記参照 |
| `upstreamFault` | 画面に上流障害の署名があれば `{id, matchedText, at}`、無ければ `null`（Issue #1839）。**`null` は「健全」ではなく「既知の署名が無かった」** |
| `composerText` | 入力欄にある**未送信のテキスト**。無ければ `null`（Issue #1879）。人が打った文字だけを返し、薄い色で出る候補・プレースホルダーは返さない。`null` の理由は `composerState` が区別する。claude / codex のみ |
| `composerState` | `composerText` がその値になった理由（Issue #1879）: `content`（実際のテキストがある）／`ghost`（候補・プレースホルダーだけ）／`empty`（入力欄は空）／`unsupported_tool`（入力欄の読み方を計測していないツール）／`no_composer`（入力欄が画面に無い。セッションが動いていないときもこれ） |
| `agentMode` | エージェントの権限モード（Issue #2592）。画面の表示から読んだ `default` / `manual` / `accept-edits` / `plan` / `auto` / `autopilot` / `bypass` / `dont-ask` / `build`、読めなければ `unknown`。**`unknown` は「既定のモード」ではなく「判定していない」**（モードの切り替えが無いツール・画面にモードの表示が無い・セッションが動いていない）。多くのツールは既定のモードで何も表示しないので、表示が無いことを `default` とは読めない |
| `resolvedBy` / `conflict` | `cliToolId` を選んだ**解決段**と、roster と明示指定の矛盾（Issue #1884）。下記参照 |

画面が空かどうかは、**先に `isRunning` を見て**から判断する。

- `isRunning: false` — セッションが動いていない。画面そのものが無く、`realtimeSnippet` はキーごと無い
  （`lineCount` は `0`）。「画面が空」とは別の状態である
- `isRunning: true` で `(realtimeSnippet ?? '').trim() === ''` — 動いていて、画面が空。`lineCount` と
  合わせて見る（空白だけの pane でも 1001 になりうる）

`realtimeSnippet` に直接 `.trim()` を呼ぶと、止まっているセッションではキーが無いので例外になる。
`content` は差分なので単独では判断しない。

**v0.45.0 で削除（#3395）**: `isComplete` / `isGenerating` / `thinkingMessage`（#3394 で廃止を告知）は応答に含まれません。置き換え先は、`isComplete` → `isPromptWaiting`（同じ値。中身は「承認待ち」で、名前と合っていません）、`isGenerating` → `thinking`、`thinkingMessage` → `thinking` と `cliToolId` です。

**セッションが動いていないとき（`isRunning: false`）は、画面から読む欄がキーごと出ません**
（`false` や `null` にはなりません。Issue #3300）。`autoYes` / `isPromptWaiting` / `promptData` /
`thinking` / `realtimeSnippet` /
`lastCapturedLine` / `isSelectionListActive` / `lastServerResponseTimestamp` /
`serverPollerActive` が該当します。`jq` で読むときは `.isPromptWaiting // false` のように、
欄が無い場合の値を決めてください。Auto-Yes は止まっているインスタンスにも設定できるので、
有効かどうかは `commandmate instances <id>` の `AUTO_YES` 列（または `commandmate ls --json` の
`autoYesByInstance`）で確認します。

#### `structuredEvents.pendingDecisions[]` の `kind` / `questionOptions`（Issue #2040）

保持中の dialog が**承認待ちなのか質問待ちなのか**を分けて出します。両者はワーカーを同じように
塞ぎますが、答え方がまったく違う（承認は 3 つの verdict、質問はエージェントが publish した選択肢）ため、
`capture --json` を読むオーケストレーターは先にこれを見分けられる必要があります。

```json
"pendingDecisions": [
  {
    "id": "que_0000000000000000000000000",
    "at": 1754296400000,
    "source": "permission-request",
    "toolName": "question",
    "confirmedAt": null,
    "scraperCorroborated": false,
    "deliveryExpired": false,
    "kind": "question",
    "questionOptions": [
      { "number": 1, "label": "Red" },
      { "number": 2, "label": "Blue" }
    ]
  }
]
```

- `kind`: `permission` / `question`。**必ず入ります**
- `questionOptions`: `kind === "question"` かつエージェントの payload をまだ保持しているときだけ非 `null`。
  番号は**その payload の並び順**で、`commandmate respond <id> <n>` が解決に使う番号と同一です
- 承認の 3 verdict はここではなく `promptData.decisionOptions` に出ます（そのソースの性質であって、
  この dialog の性質ではないため）
- **追加は additive です。** `id` / `at` / `source` / `toolName` / `confirmedAt` /
  `scraperCorroborated` / `deliveryExpired` の型・意味・有無は変わりません

#### `structuredEvents.session`（Issue #2040）

エージェント自身が申告した「いま入っている会話」です。ターミナルの画面からは読めない半分
（どのセッション・どの persona・どのモデル・いくら使ったか）で、opencode の `session.updated`
フレーム（既に購読済みのストリーム）から読むため**追加のリクエストもポーリングも発生しません**。

```json
"session": {
  "id": "ses_0000000000000000000000000",
  "title": "Fix the flaky test",
  "agent": "build",
  "model": "claude-sonnet-4.6",
  "provider": "github-copilot",
  "cost": 0.4213,
  "tokens": {
    "input": 120,
    "output": 30,
    "reasoning": 0,
    "cacheRead": 4096,
    "cacheWrite": 512,
    "total": null
  },
  "at": 1754296400000
}
```

- **必ずキーは存在し、判らないときは `null`** です。`null` になるのは opencode 以外の全ツール、
  まだ `session.updated` が届いていない opencode ペイン、および kill 済みのペイン
- 値は**そのまま**です。コストは丸めず、モデル名も整形しません（エージェント自身の申告と
  突き合わせられることが目的なので、出口で整えると必要なときに比較できなくなります）
- `tokens.cacheRead` / `cacheWrite` は opencode の `tokens.cache.read` / `.write` を平坦化したものです。
  `total` はセッションではなく assistant message 側の宣言なので、現状は常に `null`（自前で合計しません）
- サブエージェント（`parentID` を持つセッション）の `session.updated` は**無視します**。
  そのコストはペインのものではなく、採ると会話とバックグラウンドジョブの間で値が往復するためです
- `at` はこのレコードを書いた時刻です。古さの判断に使ってください

#### `structuredEvents.sessionContext`（Issue #2042）

コンテキスト窓をどれだけ使ったかです。`session` と同じく opencode の `session.updated` から読むので
**追加のリクエストは発生しません**。

```json
"sessionContext": {
  "tokens": 8510,
  "limit": 1000000,
  "percent": 1,
  "sessionAt": 1787738184568,
  "at": 1787738205025
}
```

- **publish しないツールでは常に `null`** です（現状 opencode 以外の全ツール）
- `percent` は `tokens / limit` をサーバが計算した整数です。`limit` が判らないときは `null`
- `sessionAt` は**エージェントがその数字を申告した時刻**、`at` はこのレコードを書いた時刻です。
  2 つが離れていれば「表示している使用率が古い」と判断できます

```bash
# コンテキストを 80% 以上使ったペインを拾う
commandmate capture "$WT" --json | jq -r 'select(.structuredEvents.sessionContext.percent >= 80) | .structuredEvents.session.id'
```

#### `structuredEvents.sessionDiff`（Issue #2043）

**このターンが触ったファイル**と、その revert 状態です。

```json
"sessionDiff": {
  "sessionId": "ses_0000000000000000000000000",
  "turnMessageId": "msg_0000000000000000000000000",
  "files": [],
  "filesAt": 1787738205026,
  "revertedFiles": [],
  "revertedMessageId": null,
  "at": 1787738205026
}
```

- **publish しないツールでは常に `null`** です（現状 opencode 以外の全ツール）
- `files` は**そのターンの**変更で、worktree 全体の `git status` ではありません
- `revertedMessageId` が非 `null` なら、そのターンは取り消されています。
  このとき作業ツリーは git から見て「何もしていない」状態になりうるので、
  `wait --verify` の work-evidence は opencode を名指しした run に限りこの台帳を参照します
  （[--verify の節](#--verify----require-workissue-1544)）
- opencode の台帳は git snapshot なので、`.gitignore` された作業は**ここにも出ません**（実測）

#### `structuredEvents.source` の健全性フィールド（Issue #2054）

`source.capabilities` が**ソースの性質**（宣言値）なのに対し、こちらは**いまそのソースが生きているか**です。

| フィールド | 意味 |
|---|---|
| `kind` | `sse`（pull 型＝ opencode）/ `hooks`（push 型＝ claude / codex / copilot / gemini / antigravity）/ `scraper`（構造化ソースが無い＝ `vibe-local`）。**全ツールで必ず入ります** |
| `liveness` | `live` / `stale`。**降格しうるソースでしか入りません**（現状 opencode のみ）。ハートビート断 30 秒で `stale` |
| `degradedReason` | scraper へ降格した理由（`port_identity_changed` など）。降格していなければキーごと出ません |
| `probedActivity` | 再接続直後に 1 回だけ問い合わせた活動状態 `{activity, at}`、または `null` |

```json
"source": {
  "cliToolId": "opencode",
  "kind": "sse",
  "liveness": "live",
  "probedActivity": { "activity": "idle", "at": 1787738180830 },
  "capabilities": { "...": "..." }
}
```

- **push 型のツールでは `kind` 以外は publish されません。**claude / codex の payload は
  `kind` と `probedActivity: null` が増えるだけで、他は #2054 以前と同一です
- `liveness` が `stale` / `degradedReason` が非 `null` のときは、**その worktree の状態は
  構造化イベントではなく画面スクレイプ由来**になっています。`sessionStatusReason` が
  `hook_*` から離れるのと同じ意味です

```bash
# 降格したペインだけ拾う
commandmate capture "$WT" --json | jq -r 'select(.structuredEvents.source.degradedReason != null) | .structuredEvents.source.degradedReason'
```

#### `statusEvidence` / `lastKnownStatus`（Issue #1926）

`sessionStatus` が**肯定的証拠に基づく**のか、単に否定パターンに一致しなかっただけなのかを
分けて出します。設計方針書 §4 D1 の「完了は肯定的証拠でのみ宣言する」に対応する追加フィールドで、
**`sessionStatus` の値域（`idle` / `ready` / `running` / `waiting`）は変わりません**。

| 値 | 意味 |
|---|---|
| `statusEvidence: "positive"` | 完了マーカー・思考インジケータ・解析できたプロンプト・composer、あるいはエージェント自身の `Stop` が判定の根拠 |
| `statusEvidence: "none"` | 判定に肯定的な裏付けが無い（画面が読めなかった場合を含む）。`sessionStatus` はフォールバック値。`isUnclassifiedActive` とは**別の事実**です（Issue #2011）。待機中の composer でどのツール別ルールも保証しないものは、`statusEvidence: "none"` でも分類済み（`isUnclassifiedActive: false`）で、`wait` は完了します |

`lastKnownStatus` / `lastKnownStatusAt` は**最後に肯定的に確認できた状態**とその時刻です。
`statusEvidence` が `"positive"` の間は `sessionStatus` と同じ値で、`"none"` になった瞬間から
「フォールバックが何と呼んでいるか」ではなく「直前まで実際に何だったか」を答えます。

```bash
# フォールバックで ready に見えているだけの worktree を弾く
commandmate capture "$WT" --json | jq -r 'select(.statusEvidence == "none") | .lastKnownStatus'
```

- サーバーのメモリ上に保持します。**TTL 30 分**（構造化状態の staleness bound と同値）、
  **サーバー再起動でクリア**、**セッション停止で破棄**します。`null` はこの 4 つを区別しません
- `isRunning: false` のセッションは `lastKnownStatus: null` です（`model` と同じ理由）。
  `statusEvidence` は `"positive"` — tmux に問い合わせて「セッションが無い」と確認した結果だからです
- **キーが無い**のは #1926 以前のサーバーで、`"positive"` とは意味が違います
- 既存フィールドは一切変わっていません。`isUnclassifiedActive` もそのまま出ます

#### `structuredEvents` のターンフィールド（Issue #1926）

| フィールド | 意味 |
|---|---|
| `turnId` | ターンの識別子（`turn-<openedAt>`）、無ければ `null` |
| `openedAt` | 直近の `user_prompt_submit` / `pre_tool_use` / `post_tool_use` の時刻 |
| `closedAt` | エージェントがターン終了（`Stop`）を報告した時刻 |
| `closedBy` | 終了理由: `'stop'`（エージェントの `Stop`）/ `'session_end'` / `'stale'` / `'scraper_evidence'`（画面。hooks のソースの codex では中断を示す画面のときだけ、Issue #3337）/ `'resync_idle'` / `'generation'` |
| `closedDetail` | `closedBy` が `'stop'` のとき、その `Stop` の detail（例 `self_resume_pending`）。それ以外（ターンが無いときも）は `null`（Issue #4613）。古いサーバーでは無い |

> **`turnId` はまだ安定したターン同一性ではありません。** 現状サーバーが保持しているのは
> **最新イベント 1 件だけ**なので、ターン途中の `pre_tool_use` で `openedAt` と `turnId` が
> 打ち直されます。`turnId` の変化を「新しいターンが始まった」と読むと 1 ターンの中で何度も
> 誤検知します。本実装（generation フェンス配下の turn レコード）は Phase 4 です。
>
> `commandmate wait` はこれらをまだ読みません。ターン成立の判定（Issue #1839）は
> `lastEventType` / `lastEventAt` のままで、`lastEventType` / `lastEventAt` も残っています。
> `closedAt` が `null` でも「ターンが続いている」とは限りません（`notification` が最後なら
> 4 つとも `null` になります）。

#### `model` / `reasoningEffort`（Issue #1785）

そのセッションが動いているモデルと reasoning effort です。取得できなければ `null` で、
**キー自体は常に存在します**（`capture <id> --json | jq '.model'` が `null` を返す）。

```bash
commandmate capture <worktree-id> --json | jq -r '.model // "unknown"'
```

- 値はエージェントの申告そのままで、CLI 側の整形はありません
- `isRunning: false` のセッションは `null` です。モデルの保持は意図的に期限切れしない
  （8時間走るターンは最後まで同じモデル）ため、停止済みセッションで前プロセスのモデルを
  返さないようサーバー側で落としています
- `reasoningEffort` は Issue #1784 着地までは常に `null` です
- **既存フィールドは一切変わっていません**。`content` / `realtimeSnippet` /
  `sessionStatus` / `sessionStatusReason` を読んでいる監視スクリプトはそのままです

#### `resolvedBy` / `conflict`: 送り先の解決（Issue #1884）

`cliToolId` が**どの段で決まったか**と、roster と明示指定（`--agent` / `?cliTool`）が
食い違っていたかを載せます。どちらも**追加フィールド**で、既存フィールドは変わりません。
#1884 以前のサーバーは両方とも返しません（キー自体が無い）。

| `resolvedBy` | 意味 |
|---|---|
| `roster` | `--instance` が roster に登録されており、その `cliTool` を採用した（最優先） |
| `explicit` | roster が知らない instance に対して明示指定を採用した／instance 未指定で明示指定があった |
| `primary` | instance ID がツール名そのもの（`--instance opencode` 等）なので、そのツールのプライマリインスタンスと解釈した（Issue #868） |
| `worktree-default` | 上記のいずれにも当たらず、worktree の既定エージェントを採用した |
| `fallback` | worktree に CLI ツールが記録されていなかった。**正常な結果ではありません**（設計 §4 D5 決定 5） |

```bash
# --instance を渡したのに worktree 既定が返ってきていないか
commandmate capture <worktree-id> --instance worker-7 --json | jq -r '.resolvedBy'
```

`conflict` は roster と明示指定が食い違ったときだけ非 `null` になります。
**読み取り経路なので 400 にはせず 200 を返し、roster を優先して解決した事実を載せます**
（副作用のある `send` / `respond` / `kill-session` などは同じ矛盾を 400 `instance_tool_conflict`
で拒否します）。

```json
"conflict": { "instanceId": "oc-2", "rosterCliTool": "opencode", "requestedCliTool": "claude" }
```

#### `upstreamFault`: 上流障害の観測（Issue #1839）

`realtimeSnippet` と同じ行（pane 末尾 100 行。末尾が全部空行なら内容の最後の行で終わる 100 行、#2768）を
ANSI 除去したうえで、上流（モデル API）障害の署名に一致したものを載せます。一致が無ければ `null` で、
**キー自体は常に存在します**。

codex の分かれた画面（上に transcript、下端に入力欄）では、その窓の上にある transcript の最後の内容行も
1 行だけ読みます。この行に当てるのは codex のエラー行（列 0 の `■ `）に錨づけた `model-capacity` だけです。
このとき `matchedText` は `realtimeSnippet` に無い行になります（#3946）。`api-error` は行頭の形
（claude の `⏺ API Error: …` か、何も付かない行頭）だけに当たり、返答の文中や字下げした行の引用には当たりません（#3946）。

```json
"upstreamFault": {
  "id": "overloaded",
  "matchedText": "⏺ API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary.",
  "at": 1755640000000
}
```

| フィールド | 意味 |
|-----------|------|
| `id` | `overloaded`（`5xx Overloaded`）/ `retrying`（`Retrying in Ns · attempt N/M`）/ `context-limit`（`maximum context length is N tokens`、#3011）/ `model-capacity`（codex の行頭 `■ Selected model is at capacity`、#3936）/ `limit-reached` / `api-error` |
| `matchedText` | 一致した**行そのもの**（前後の行は含まない）。200 UTF-8 バイトで切り詰め、切ったときだけ `…[truncated]` が付く |
| `at` | 判定に使ったフレームの取得時刻（epoch ms） |

- 署名は「エラーの文言」に固定しています。Claude が健全なフレームに出す
  `up to 50% of your weekly usage limit on Fable 5` のような**宣伝バナーには一致しません**
  （緩いパターンで実行全件を `blocked` と誤判定した実測が 2026-08-06 にあります）
- 定義は `src/lib/detection/upstream-faults.ts` の 1 箇所だけです。検出カナリア
  （`scripts/canary`）も `capture` も `wait` も同じ表を読みます
- **`null` を「上流は健全」と読まないでください。** 署名一致だけが根拠であり、pane が
  スクロールした場合も、障害が pane を空白のまま残した場合（#1834 の実測例）も `null` になります
- `wait --fail-on-upstream-fault` はこのフィールドだけを見て exit 11 を返します

#### `autoYes.stopReason`: Auto-Yes が止まった理由

Auto-Yes が OFF の instance で、止まった理由があれば入ります（無ければ欄ごとありません）。
`expired`（期限切れ）、`stop_pattern_matched`（停止パターンに一致）、`consecutive_errors`（連続エラー）のほか、
**`server-restart`**（Issue #3730）は「許可が有効なまま、サーバーが正常終了（SIGINT / SIGTERM。
`/rebuild` や `commandmate stop` を含む）した」ことを示します。

- 再起動で許可は**戻りません**（`enabled: false`）。理由の表示は元の許可の期限まで残り、
  期限内にもう一度再起動しても残ります。`--enable` か `--disable` で消えます
- SIGKILL やクラッシュでは記録されず、理由の無い `off` で戻ります
- `commandmate update` も旧サーバーを止めてから入れ替えるので、稼働中の Auto-Yes はそこで解放されます。update のあとに自動応答を続けたいときは、Auto-Yes を有効にし直してください
- 同じ理由が `commandmate ls` の `off(restart)`、`commandmate instances` の `no(restart)`、
  画面の「再起動で解除」に出ます。`commandmate wait` は exit 10 のときに stderr に 1 行足し、
  再有効化のコマンドを待機対象の `--instance` 付きで示します

#### `autoYes.lastSuppression`: ポリシー抑止の観測（Issue #1684）

実行契約の `autoYes` ポリシーが自動応答を**抑止**した最後の記録です（抑止が無ければ `null`）。
抑止はこれまでサーバーログ（`poller:auto-yes-suppressed-by-policy`）にしか出ず、
「Auto-Yes が効いているのにワーカーが止まっている」理由を CLI から判別できませんでした。

```json
"autoYes": {
  "enabled": true,
  "expiresAt": 1754300000000,
  "lastSuppression": {
    "reason": "type-not-allowed",
    "mode": "safe",
    "promptType": "multiple_choice",
    "at": 1754296400000
  }
}
```

| フィールド | 意味 |
|-----------|------|
| `reason` | `type-not-allowed`（mode が許さない型）/ `deny-pattern`（denyPatterns がマッチ）/ `deny-pattern-unusable`（評価できないときの fail-closed。評価不能パターンのほか、denyPatterns がどれにも一致しなくても照合した対象が依頼の全体でないとき — 承認対象が上端の欠けたキャプチャで始まる、上への走査が 12 行の上限で止まった・`>` の行（here-document の続きと前のターンの入力の区別がつかない）で止まった、yes/no の承認対象の中に別の yes/no がある、文字数の上限（1 項目 20,000 文字）で末尾が欠けた — も、この理由で答えない。`pattern` は付かない。Issue #3881）/ `mode-off` / `policy-lookup-failed`（契約の照会に失敗。下の表） |
| `mode` | 抑止時点のポリシー mode（`off` / `safe` / `allow-listed`、契約が mode を述べていなければ `null`） |
| `promptType` | 抑止されたプロンプトの型（例: Claude の編集確認は `multiple_choice`） |
| `pattern` | `deny-pattern` 系のとき、マッチした denyPattern |
| `at` | 抑止時刻（epoch ms）。抑止されたプロンプトが画面に残っている間は毎ポーリング更新される |

ポリシー以外の理由も同じ欄に載ります。`partial-answer`（Issue #3706 / #3713 / #3880）は、前の回答が入力欄に残った、
または前の回答の送信の結果を確認できなかったため、同じプロンプトには再入力せず人に任せている状態です（`mode` は `null`）。
前者は回答のキーの一部（Enter の前の `y` など）を送った後で止めた場合、後者は tmux への送信が終了コード無しで終わった
（timeout など）場合で、キーが 1 つも届いていない可能性もあります。人の回答（`commandmate respond` や画面の回答）の
送信が同じように失敗したときも、この状態になります（または続きます）。worktree ID の移行でセッションが新しい ID へ
移っても、この扱いは移った先で続きます。`commandmate wait` はこの理由に「because an earlier answer left partial input;
Auto-Yes is waiting for a human (or that answer's send could not be confirmed, so the input may hold it: check the pane,
then answer; an answer that goes through releases the hold)」と表示します（exit 10 と JSON の `reason` は他の理由と
同じ扱い）。入力欄を確かめてから応答してください。人の回答が通る（または何も送らずに断られる）と、この扱いは解けます。
画面が別のプロンプトに変わる・プロンプトが消える・セッションを起動し直すことでも解けます。

型 `AutoYesSuppressionReason` の残りの語も、すべてポリシーの判定ではないので `mode` は `null` になることがあります。`commandmate wait` の表示の文言を添えます。

| `reason` | 意味 | `commandmate wait` の表示 |
|----------|------|--------------------------|
| `policy-lookup-failed`（Issue #3822） | 契約の照会（DB の読み出し）に失敗したので、契約が何を述べているか分からない。「契約なし」とは扱わず答えない（poller はキーを送らず、`PermissionRequest` hook は `allow` を返さず通常の承認ダイアログに任せる）。`mode` は `null`。失敗はキャッシュしないので、照会が戻れば次のポーリングから契約どおりに戻る（契約が無ければ答える）。サーバーログの `policy-lookup-failed` に失敗の内容が出る | 「because the server could not read the execution contract (the database lookup failed), so Auto-Yes does not answer until it can; check the server log for policy-lookup-failed」 |
| `agent-launch-dialog`（Issue #1829） | 画面の確認が CLI の起動の手順のダイアログ（信頼の確認など）で、その答えは道具自身の起動の手順に属するので Auto-Yes は答えない。起動の手順が終わった後も残り、カーソルが安全な行に無いとき（copilot は `2.` か `3.`、gemini は `1. Trust folder` 以外。Issue #3790）は誰も答えないので、画面で人が答える。gemini の信頼の確認が起動の窓の後に出た（残った）ときは、カーソルが `1. Trust folder` にあっても人が答える（理由は `tool-not-supported`。Issue #3823 より前は Auto-Yes が `1` を送っていた） | 「while the agent's launch dialog was on screen; if it stays after the launch (copilot's cursor on 2. or 3., gemini's not on 1. Trust folder), answer it at the pane」 |
| `unclassified-frame`（Issue #1924） | 汎用の推定は番号付きの一覧を読んだが、その道具のダイアログ検出が確認と認めなかったので何も送らない。返答の中の番号付きの一覧に `1` と答える事故（#1896）を防ぐ位置 | 「because no tool-specific dialog detector recognised the frame」 |
| `startup-trust-unhandled`（Issue #3757） | agy の起動時のフォルダ信頼の確認（`Do you trust the contents of this project?`）が画面にある。起動の手順の側が答えるもので、番号が無いので poller はプロンプトとして読めない。起動の窓が終わった後に出た場合は、次の send の準備待ちが答える | 「because agy's startup folder-trust confirmation is the launch's to answer, not Auto-Yes's; the next send confirms it once, or answer it at the pane」 |
| `question-confirm-page`（Issue #3748） | Command Code と Claude の `AskUserQuestion` の確認画面（`Submit` / `Cancel`）。`Submit` は選択ではなくその時点の回答を確定するので、Auto-Yes は答えず人に任せる | 「because the question's Submit/Cancel confirmation commits the answers as they stand, so Auto-Yes leaves it to a human」 |
| `question-left-to-human`（Issue #3822 / #3863） | 道具が操作者に尋ねている質問が画面にあり、答え方のモードが `careful`（慎重）なので何も送らない（claude の `AskUserQuestion` の選択画面と command-code の質問）。OpenCode V2 の質問フォームは、どちらのモードでもこの理由で見送る。契約の判定ではないので、`allowPromptTypes` に `multiple_choice` を書いても答えない。ダイアログの判定が既定で `legacy` の道具（command-code など）でも、慎重なら質問は見送る（Issue #3863 で質問の判別をダイアログの判定から切り離した）。copilot の質問（`ask_user`）と codex の質問（`request_user_input`）は画面に質問の目印が無いので、選択肢の行が許可の文言（実機で採取した `Yes` / `Allow` など）として読めない copilot / codex の番号付きリストを、慎重なら質問かもしれないものとしてこの理由で見送る（おまかせでは従来どおり答える。Issue #3881）。質問の後の `Submit` / `Cancel` の確認画面は `question-confirm-page` のまま。おまかせ（`recommended`）では質問に推奨で答える（[答え方のモード](#答え方のモードおまかせ慎重issue-3863)） | 「because the agent is asking a question, and Auto-Yes answers permissions only (the careful answer mode, or a question form no mode answers); answer it at the pane (prompt --json, respond), or turn Auto-Yes on with --answer-mode recommended to have it pick the recommended option」 |
| `allow-once-unidentified`（Issue #3822） | 許可の確認が画面にあるが、「今回だけ許可」と読める選択肢が 1 つに決まらない（無い、または 2 つ以上ある）ので何も送らない。Auto-Yes が選ぶのは今回だけ許可の選択肢だけで、カーソルや既定がどこにあってもその番号を送る。永続の許可（`don't ask again`・`always allow`・`Persist to settings.json` など）・モードの変更（`allow all edits`・`Full Access` など）・拒否は選ばない。選択肢の読みは claude・codex・agy（antigravity）・command-code・copilot の実機の画面の文言から作ってあり、どの行も読めない番号付きの一覧は従来どおり（既定の選択肢、無ければ 1 番）。契約の判定ではないので `mode` は契約のまま記録され、`commandmate prompt --json` の `autoYes.contractEvaluation` は `policy-withholds` ではなく `base-withholds` になる | 「because no single option of the permission dialog allows this call only (the others save a rule, change the permission mode, or deny); Auto-Yes does not pick those, so answer it at the pane (prompt --json, respond)」 |
| `recommended-option-unidentified`（Issue #3863） | 答え方のモードが `recommended`（おまかせ）で質問が画面にあるが、どの選択肢で答えるかが決まらないので何も送らない: 推奨（タイトルの末尾の `(Recommended)` / `（推奨）` / `(推奨)`）が 2 つ以上ある、タイトルと説明を区別できない選択肢がある、選ぶ選択肢が自由記述、複数選択の質問。契約の判定ではない（基本の規則の見送り）。`commandmate prompt --json` の `autoYes.contractEvaluation` も同じ画面・同じモードで読み直して `base-withholds`（`reason` はこの語）になり、慎重のときの質問は `base-withholds`（`question-left-to-human`）になる。毎回のポーリングで判定し直す | 「because the question's recommended option could not be told (two or more marked recommended, a title it could not tell from its description, a typed-text or multi-select answer); answer it at the pane (prompt --json, respond)」 |
| `no-hook-receipt`（Issue #3767） | agy の承認ダイアログが画面にあるが、それに対応する hook の問い合わせ（`PreToolUse`）の受信が無い。(1) 受信が一度も無い、(2) ダイアログが最後の受信から窓（8 秒）より後に出た、(3) ダイアログが受信より前から出ていた（返答中の引用など）、(4) 受信が途絶えた、(5) 受信が前のダイアログに使い済み、(6) Auto-Yes が受信の確認へキーを送ってから 18 秒（窓＋観測の猶予＋応答後の待ち）を過ぎても確認が残っている（キーで閉じなかったか、受信の無い別の確認と入れ替わった。Issue #3789。送信が途中で切れた場合も、切れた時点から猶予（18 秒）を数え、過ぎても確認が残れば no-hook-receipt として記録する。入力欄にキーの一部が残っていることがある。ただし、中断の後に、より具体的な抑止の理由（partial-answer）が記録された場合は、その理由を保ち、no-hook-receipt としては記録しない）、のいずれか。サーバーのログ `antigravity-autoyes-withheld-no-hook-receipt` の `hint` が区別する。**止まったときの対処**: `commandmate auto-yes <worktree-id> --disable` → `commandmate prompt <worktree-id> --json` → `commandmate respond <worktree-id> --expect-screen …` で答える（または UI で答える）。一度も受信が無い・途絶えた場合は `~/.gemini/config/hooks.json` の向き先を確認 | 「because there is no unused agy hook permission question for this dialog (none arrived in time, or the last one was spent on keys that did not clear it); answer it yourself (auto-yes --disable, prompt --json, respond --expect-screen) or check hooks.json」 |
| `tool-not-supported`（Issue #3823） | 道具が Auto-Yes の非対応の道具（gemini・vibe-local）なので、どの確認にも何も送らない。この 2 つには、確認と、同じ形のただの文字を見分ける規則が無い。契約の判定ではなく、契約・答え方のモード・`CM_AUTOYES_DIALOG_GATE` のどの値でも変わらない。**人が答える**（`prompt --json`・`respond`、または UI）。gemini では、以前は Auto-Yes が答えていた次の 2 つも人が答える: 起動の窓の後に残った・遅れて出た信頼の確認、サインインの方法の選択（起動の窓の中でも）。`commandmate prompt --json` の `autoYes.contractEvaluation` は `base-withholds`（`reason` はこの語） | 「because Auto-Yes does not support this tool and answers none of its confirmations; answer it yourself (prompt --json, respond)」 |
| `stopped-by-operator`（Issue #3823） | サーバーの設定（`CM_AUTOYES_DIALOG_GATE=<tool>=stop` か `*=stop`）でその道具を止めているので、どの確認にも質問にも何も送らず、許可の hook にも `allow` を返さない。契約の判定ではなく、契約・答え方のモードでは変わらない。**人が答える**（`prompt --json`・`respond`、または UI）。また答えさせるには、環境変数を変えてサーバーを再起動する（[止める設定](#自動で答えるのを止めるcm_autoyes_dialog_gateissue-3823)）。起動の間の信頼の確認と、質問の後の `Submit` / `Cancel` の確認画面の理由は、止めていても元のまま。`commandmate prompt --json` の `autoYes.contractEvaluation` は `base-withholds`（`reason` はこの語） | 「because the server's settings stop Auto-Yes for this tool (CM_AUTOYES_DIALOG_GATE=…=stop); answer it yourself (prompt --json, respond), or change that environment variable and restart the server to have Auto-Yes answer again」 |

[`commandmate prompt --json`](#commandmate-prompt) の `autoYes.pollerRecord`（poller の記録）と `autoYes.contractEvaluation`（契約の再評価）は別の項目ですが、どちらもこの表と上の `reason` と同じ語を使います。

`isPromptWaiting: true` かつ `lastSuppression.at` が新しい場合、そのセッションは
**いまポリシー抑止で停止**しています。`commandmate respond` で人間が応答するか、
契約の `autoYes` を見直してください（`mode: safe` で `multiple_choice` が抑止される場合は
[allow-listed への切り替え](#無人実行の-auto-yes-ポリシーは-allow-listed-を使うissue-1684)を推奨）。

#### `autoYesDecision`: Auto-Yes がいまの確認に何をしているか（Issue #3821）

`current-output` の応答（`capture --json`）は、同じ応答の `promptData` について Auto-Yes の判断を載せます。

```json
"autoYesDecision": {
  "state": "withheld",
  "reason": "server-poller-inactive",
  "observedAt": 1754296400000,
  "confirmation": "3f1c…"
}
```

| `state` | 意味 |
|---------|------|
| `answering` | サーバーの poller がこの確認に自動で答えている（送信中、または送信後で画面がまだ書き換わっていない） |
| `withheld` | Auto-Yes はこの確認に答えず、人に任せた。`reason` が理由（上の表の語のほか、`server-poller-inactive` = Auto-Yes は有効だがこのインスタンスの poller が動いていない（同時実行の上限など）、`no-auto-answer` = 基本の規則に答えが無い（自由入力・チェックボックスなど）、`answered-by-human` = 人が回答欄から答え始めて約 10 秒の間、`foreign-session` / `moved-send-in-flight`） |
| `none` | 確認が無い、Auto-Yes が無効、またはまだ判断していない。`answering` とは扱わない |

判断は poller が実際に判定した結果で、Auto-Yes の有効化（同じ画面のまま OFF→ON した後や期限切れ）・セッションの再起動・別の確認・人の回答のどれでも引き継ぎません（次の判定まで `none`）。別の確認かどうかは、質問と選択肢に加えて承認の対象（`approvalTarget`。選択肢の行のカーソルの位置だけは見ず、本文の字下げ・`>`・空行はそのまま比べる。字下げだけ違うコマンドは別の確認）と、agy では hook の呼び出しで見ます。承認の対象を最後まで照合できない読み（上が切れて行数の少ない読み）は、agy の hook の呼び出しが同じでも同じ確認とせず `none` にします（残った行だけでは、ファイル名だけ違う別の確認と区別できないことがあるため。回答欄が出る側で、自動の送信には影響しません）。対応が確かめられないときも `none` です。`confirmation` は判断がどの確認についてのものかを表す識別子です（中身に意味は無い。サーバーが同じ確認と判定する読みは同じ値、値が違えば別の確認として扱う。同じ画面でも読んだ行数が違えば値は違う。確認が無いときは `null`）。PC の画面は、同じ `confirmation` のときだけ新しい方の判断を残し、別の確認の判断は引き継ぎません。送信後の重複抑止の間も、`answering` は送信した確認と同じ確認にだけ続けます。同じ文面の確認が、間に確認の無い画面を挟まずに続いた場合は、画面だけでは別の確認と区別できません。セッションが動いていないときは欄がありません。

Auto-Yes が有効でも、PC・スマホの回答欄は `state` が `answering` 以外なら出ます（欄の無い古いサーバーの応答でも出ます）。OpenCode / V2 が API で尋ねる質問は、Auto-Yes 中も常に回答欄を出します。手動で答えても Auto-Yes は有効のままです。

`commandmate wait` は、`withheld` の確認を Auto-Yes の猶予（`--auto-yes-grace`）で待たずにすぐ報告し、stderr に `auto-yes is not answering this prompt (reason=…)` を添えます。prompt の Push 通知は従来どおり猶予の後に届きます。

#### `autoYes.lastEnterFallback`: 読めない選択画面への Enter（Issue #3397、Issue #3821 で廃止）

CommandMate が読めない選択画面へ Auto-Yes が Enter を 1 回送る動作は **廃止しました**（Issue #3821）。裸の Enter はその時点で選ばれている選択肢をそのまま確定するため、画面が読めない以上、何を確定するかを誰も確かめられないからです。環境変数 `CM_AUTOYES_ENTER_FALLBACK` を設定しても戻りません。こうした画面は Auto-Yes 中も人が答えます（`lastSuppression.reason` は `unclassified-frame`、`autoYesDecision` は `withheld`）。

`autoYes.lastEnterFallback` の欄は互換のため残しており、常に `null` です。過去の監査ログ・履歴に残っている `[Enter]` の回答や、Auto-Yes の計測ログの basis `enter-fallback` は、そのまま読めます。

### `--pane`: transcript を読む（Issue #1623）

`--pane` を付けない `capture` は「エージェントがいま返している応答の蓄積」を返すため、
**アイドル時は空文字**になります。「画面に何が出ているか」を人間が読みたいときは `--pane` を使います。

```bash
commandmate capture <worktree-id> --pane              # 空行を畳んだ transcript（TTY ならページャ）
commandmate capture <worktree-id> --pane --tail 80    # 末尾 80 行だけ
commandmate capture <worktree-id> --pane --raw        # 圧縮せず生のペインを出す
commandmate capture <worktree-id> --pane --json       # 圧縮前後の行数つき JSON
commandmate capture <worktree-id> --pane --instance codex-2
commandmate capture <worktree-id> --pane --follow     # 追従表示（Ctrl-C で終了、Issue #2317）
```

- **`--tail N` は「圧縮後」の末尾 N 行**です。TUI セッションは 200×1000 のキャンバスに描かれ、
  空白は transcript と入力欄の**間**に溜まるため、生フレームの末尾を取ると空行ばかりになります
  （実測: 生の末尾 20 行に読める行は 4 行、圧縮後の末尾 20 行なら 13 行）
- 出力先が端末なら `CM_PAGER` → `PAGER` → `less -R` の順でページャに通します。
  パイプ・リダイレクト時はそのまま出るので `| grep` や `> file` が壊れません
- 取得する行数は常に 1000 行固定（`--lines` はありません）。検知系と同じ要求のままにして、
  人が読んでいるという理由でサーバの挙動が変わらないようにしています
- **attach も tmux 3.2+ も不要**です。`prefix+g`（下記）が使えない環境の代替になります

### `--pane --follow`: 生成中の応答を追う（Issue #2317）

`--pane` はスナップショットです。生成中の応答を**追いたい**ときは `--follow` を付けます。
1〜2 秒間隔で画面をクリアして再描画し、`Ctrl-C` で終了します。

```bash
commandmate capture <worktree-id> --pane --follow                  # 既定 2000ms 間隔
commandmate capture <worktree-id> --pane --follow --interval 1000  # 間隔指定（250〜60000ms）
commandmate capture <worktree-id> --pane --follow --tail 80        # 圧縮後の末尾 80 行だけ追う
```

- **tmux クライアントもキーバインドも要りません。** これが効くのは
  `tmux attach -r`（read-only）で `prefix + g` が**効かない**ときです。
  read-only クライアントには detach 以外のキーが配送されないため、popup は開けません（実測）
- 端末でないところ（パイプ・リダイレクト）ではエラーになります。
  その場合は `--pane --tail N` をループしてください
- `--json` / `--raw` とは併用できません（どちらも「バイト列が欲しい」という意味で、
  2 秒ごとに上書きされる画面とは両立しません）
- **セッションのジオメトリは一切変わりません。** 読むために窓を触ることはありません

### `--prompts`: 解決済みプロンプトの監査証跡（Issue #1685）

auto-yes が `wait` のポーリング間隔内にプロンプトへ自動応答すると、`wait` は exit 10 せず、
`capture --json` の `promptData` も既に `null` になっています。`--prompts` はチャット履歴から
プロンプトメッセージを読むため、**何を聞かれ、何と答えたかを事後に取得できます**。

```bash
commandmate capture <worktree-id> --prompts                    # 直近 20 件をテキストで一覧
commandmate capture <worktree-id> --prompts --limit 5          # 直近 5 件
commandmate capture <worktree-id> --prompts --json             # JSON で取得
commandmate capture <worktree-id> --prompts --instance codex-2 # インスタンスで絞り込み
```

JSON 出力（`prompts` は古い順）:

```json
{
  "worktreeId": "myrepo-feature-x",
  "count": 1,
  "prompts": [
    {
      "id": "…",
      "timestamp": "2026-08-04T10:00:00.000Z",
      "cliToolId": "claude",
      "instanceId": "claude",
      "type": "yes_no",
      "question": "Allow tool use?",
      "options": ["yes", "no"],
      "status": "answered",
      "answer": "yes",
      "answeredAt": "2026-08-04T10:00:02.000Z",
      "answeredBy": "auto"
    }
  ]
}
```

- **`answeredBy` が応答種別**です: `auto`（サーバ側 auto-yes が自動応答）/ `human`（respond API・
  チャット UI からの明示応答。Issue #3821 より前のブラウザ側 auto-yes フォールバック経由も `human` でした）/
  `terminal`（誰かがターミナルで直接応答したと推定される掃引記録）。本機能導入前に解決した行は `null`
- `--pane` とは併用できません（`--prompts` は履歴、`--pane` は現在の画面を読むため）
- `--limit` の上限はサーバの履歴取得上限（1000）と同じです

#### 検出できなかったフレームも残ります（Issue #1708）

**検出できなかったこと自体が記録すべき事実**です。以前は書き込み口が 2 つとも
`isPrompt === true` でゲートされていたため、検出層をすり抜けたダイアログはどこにも残らず、
「なぜ止まったか」は生ペインを見るしかありませんでした（しかも画面が流れるまでの間だけ）。

`isUnclassifiedActive` が 60 秒連続で立つと、1 件だけ記録されます（滞留中にポーリングの度に
行は増えません）。**検出できたプロンプトと混ざらないよう別表記になります**:

```
2026-08-06T12:00:00.000Z  claude/claude  [unclassified:detection-failed]
  Q: Unclassified interactive frame (running/default) held for 60s. …
```

- `--json` では `"type": "unclassified"` / `"status": "unclassified"` で判別します
- `status` が `pending` ではないため、`markPendingPromptsAsAnswered()` の掃引で
  「回答済み」にされることはありません（誰も読めなかったフレームに `answered` は付きません）
- この行に応答することはできません。生ペインを `capture <id> --pane` で確認してください
- **記録は「誰かが観測しているとき」に限られます。** 書き込みは `current-output` の
  ペイロード組立を経由するので、`wait` がポーリング中／ブラウザでターミナルを開いている／
  `capture --json` を打った、のいずれかが必要です。**サーバ側の Auto-Yes ポーラ単独では
  記録されません**。誰も待っていない停滞は残らない、という制約は意図的なもので、
  この機能が説明したい停滞（＝何かが待っていた停滞）は必ず観測下にあるためです

---

## commandmate reply

指定インスタンスが書いた**最新の返答**を、チャット台帳（転写リーダーが書いた行）から読みます（Issue #3039）。
`ask` を使わずに送ったターン（例: 監督の「止めて報告」nudge）の返答を、転写ファイルの場所を知らずに読むためのものです。

### 使用方法

```bash
commandmate reply <worktree-id> --instance cc-1                                  # 返答本文
commandmate reply <worktree-id> --instance cc-1 --since 2026-09-30T12:00:00Z     # この時刻以降の返答のみ
commandmate reply <worktree-id> --instance cc-1 --json
```

### 規則

- 返答とみなすのは転写リーダーが書いた行（`<tool>-turn:<id>`）だけです。`ask` と同じ共有関数で読むので、
  「返答」の定義は `ask` と一致します。furniture 行（`relay-sys:` / `model-changed:`）は除き、ANSI・制御文字は落とします
- 転写リーダーがあるツール: claude / codex / antigravity / command-code / opencode / opencode-v2。
  それ以外のツールでは常に「返答なし」になります
- **画面（pane）は読みません**。画面の行はターンに帰属できない（nudge 自身のエコーが混ざる）ためです
- `--since` は ISO 8601。その時刻**以降**に書かれた返答だけを返します。`--instance` / `--agent` の解決は `ask` と同じです

### 出力と終了コード

| 状態 | stdout | stderr | exit |
|------|--------|--------|------|
| 返答あり | 本文 | なし | 0 |
| 返答なし（まだ転写行が無い／`--since` 以降に無い） | 空 | 1 行 | 0 |
| サーバに届かない等 | 空 | エラー | 既存 CLI と同じ |

`--json` は `{ worktreeId, instanceId, cliToolId, reply, requestId, at }`。返答が無いときは `reply` / `requestId` / `at` が `null` です。

---

## commandmate attach

worktree のエージェントが動いている tmux セッションに、**この端末を attach** します（Issue #2317）。

### 使用方法

```bash
commandmate attach <worktree-id>                      # 既定エージェントのセッションへ
commandmate attach <worktree-id> --instance codex-2   # 特定インスタンスのセッションへ
commandmate attach <worktree-id> --read-only          # 入力を一切送らずに覗く
commandmate attach <worktree-id> --live               # 端末サイズへ再レイアウト（claude のみ）
```

### なぜ素の `tmux attach` ではなくこのコマンドなのか

手で attach したときに壊れるものが 3 つあり、それぞれをこのコマンドが吸収します。

| 手で attach したとき | このコマンド |
|---|---|
| セッション名 `mcbd-<ns>-<tool>-<worktree>[-<suffix>]`（旧形式のセッションは `mcbd-<tool>-<worktree>[-<suffix>]` のまま）を組み立てる必要がある。`<ns>` はサーバの DB にあり手元では計算できない | サーバが公開する**実際に使っている名前**（`GET /api/worktrees/<id>` の `agentInstances[].sessionName`。旧形式の採用も反映）を使う。`sessionName` を返さない古いサーバでは旧形式を組み立てる |
| `tmux attach -t =mcbd-…:` は **zsh の equals expansion に食われて `not found`**（実測）。`'=mcbd-…:'` のクォートが要る | シェルを経由せず argv で渡すので、クォートの問題自体が起きない |
| alt-screen のエージェント（claude / opencode / copilot）では**空白と入力欄しか見えない**。壊れているように見えるが、これは 1000 行キャンバスの仕様 | attach 直前に理由と「読む 3 つの方法」を stderr に出す |

セッションが無いときは非 0 で終了し、`commandmate ls` / `commandmate instances <id>` を案内します。

`$TMUX` が設定されている（tmux の中から呼んだ）場合は `switch-client` に切り替えます。
現在のクライアントが**別の tmux サーバ**にいて切り替えられないときは、クォート済みの
`tmux attach -t '=mcbd-…:'` を表示して非 0 で終了します。

同じ名前のセッションが**別の CommandMate サーバのもの**（サーバが 409 `session_owned_by_other_server`
を返す）だったときは、キーを届けないように振る舞いを変えます（Issue #3334）。

- 既定の attach は **read-only（`-r`）に切り替えて** attach し、その旨を stderr に出します。中を見ることはできますが、打ったキーは届きません
- `--live` は相手のセッションのジオメトリを変えるので、**attach せず**に非 0 で終了します
- tmux の中から呼んだ場合も、`switch-client` に read-only の形が無いので**切り替えず**、tmux の外で打つ
  `tmux attach -r -t '=mcbd-…:'` を表示して非 0 で終了します

サーバの確認は、**attach する名前そのもの**についての答えでないと使いません。roster が読めずに旧形式の名前
（`mcbd-<tool>-…`）へ落ちたとき、サーバが確かめるのは名前空間つきの名前なので、その答えは別のセッションの
ことです（両方の名前が同時に在りえます）。このときは**持ち主を確かめられなかった**として、上と同じく
read-only で attach し、`--live` と tmux の中からの切り替えは断ります。サーバが持ち主を答えない
とき（404 などの 2xx 以外、停止中、持ち主の確認を持たない古いサーバ）も同じく「分からない」として扱います。
キーを送れる attach になるのは、サーバが**自分のもの**と確かめられたときだけです。

`send` / `capture` / `respond` などほかのコマンドが同じ 409 を受けたときも、「別の CommandMate サーバの
セッションなので、送る・読む・止めるのどれもしなかった」と分かる文で終了します（終了コードは従来の 409 と同じ 99）。

tmux が答えず、セッションの状態が分からないだけのときは、別の答えになります（Issue #5027）。サーバーは 503
（`code` は `session_state_unreadable`）を返します。セッションは止めていません。送る命令・答える命令がこの 503 で断られたときは、
何も送っていません（送った後の `ask` の返答待ちは別で、依頼は届いています）。

- `capture`（`--pane` なし）・`prompt`・`instances` は待たずに、`Server error: tmux did not answer, ...` と出して exit 99 で終わります。
  少し待ってから打ち直してください。`wait` と `ask` の返答待ちだけは、60 秒まで聞き直します
  （[セッションの状態を読めない間は 60 秒まで待つ](#セッションの状態を読めない間は-60-秒まで待つissue-5027)）
- `instances` は、状態を読めないセッションが 1 つでもあると、一覧の全体が exit 99 で終わります（今までは、そのセッションが「動いていない」と出ました）
- `send` は、動いている claude の画面を読めないときにこの 503 で断ります。本文は届いていません（`sendOutcome: not_sent`、exit 99）
- `respond` は、答える前の読みがこの 503 なら、待たずに exit 99 で終わります。答えは送っていません
- `send --new-conversation` も、止まっているかを確かめる読みがこの 503 なら、待たずに exit 99 で終わります。何も送っていません
  （今までは「止まっている」と読んで送信へ進みました）
- 厳格モードの `respond`（`--expect-screen`）は 99 ではなく 40・41 で終わります。打つ前に聞けなければ exit 40（`capture_failed`。1 キーも打っていません）、
  Enter の後に聞けないまま期限が来れば exit 41 です（答えが届いたか分かりません。打ち直す前に画面を見てください）。
  矢印キーの後に聞けないまま期限が来れば、Enter を打たずに exit 41 です（`highlight_not_reached`。答えは確定していません。選択の位置だけ動いていることがあります）
- ブラウザで開いたばかりの端末の枠は、読めるまで接続中の表示のままです（「動いていない」とは出ません）
- 送信の前などの**持ち主の確認**に tmux が答えないときは、503 ではなく、上と同じ 409（`code` も同じ `session_owned_by_other_server`）で
  断ります。ただし本文に `unreadable: true` が付き、`send`・`capture --pane`・停止などは「別の CommandMate サーバのもの」ではなく、
  「tmux が答えず、どのサーバーのセッションか確かめられなかった」という意味の英語を出します（exit 99 は同じ）。断られた要求が
  頼んだ事は、していません。少し待ってから打ち直してください。`attach` も同じ理由を出し、
  上の「持ち主を確かめられなかった」ときと同じく read-only で attach し、`--live` と tmux の中からの切り替えは断ります。
  CLI とサーバーのどちらかがこの版より古いときは、今までどおり「別の CommandMate サーバのもの」と出ます

### セッション名を知る

```bash
commandmate ls --json | jq -r '.[] | "\(.id)\t\(.tmuxSession)"'   # worktree 既定エージェント
commandmate instances <worktree-id>                                # 全インスタンス（TMUX_SESSION 列）
```

セッション名には 2 つの形式があります（Issue #2866 / #2867）。

- **新形式** `mcbd-<ns>-<tool>-<worktree>[-<suffix>]` — `<ns>` はサーバごとの名前空間（16 進 8 桁）。
  同じ worktree ID を持つ別の CommandMate サーバとセッション名が重ならないようにするためのもの
- **旧形式** `mcbd-<tool>-<worktree>[-<suffix>]` — 名前空間導入前から動いていて、サーバが採用したセッション

`ls --json` の `tmuxSession` は、`GET /api/worktrees` が返す `tmuxSessionNamespace` から新形式を組み立てた
**一覧用の近似**です。旧形式で採用中のセッションも新形式の名前で表示されます（`ls` は worktree ごとの
問い合わせをしません）。`commandmate attach` はサーバに実際の名前を問い合わせるので、どちらの形式でも
正しいセッションを開きます。CLI とサーバは同じ版を使ってください（古い CLI は新形式の名前を組み立てられません）。

### `--live`: attach 中だけ端末サイズを借りる（claude 限定）

`--live` を付けると、attach している間だけウィンドウを**この端末のサイズに追従**させます
（`window-size latest`）。TUI が再レイアウトするので、**素の attach で transcript が読めます**。
detach すると 200x1000・`manual` に戻ります。

```bash
commandmate attach <worktree-id> --live
# 別端末から確認:
tmux display-message -p -t '=mcbd-claude-<worktree-id>:' '#{window_width}x#{window_height}'
tmux show-window-options -t '=mcbd-claude-<worktree-id>:' -v window-size
```

- **claude 限定です。** 他のエージェントに指定すると拒否されます。理由は
  「応答本文の出どころ」と「検出規則を計測した幅」の 2 つ:
  claude は転写 JSONL から History を書くので、委譲中の小さいフレームで本文を失いません。
  copilot / gemini / vibe-local は応答本文がペインにしか無く、
  codex / antigravity / command-code は検出規則を 200x1000 でしか計測しておらず、
  opencode は 121 桁以上でサイドバーが transcript 行に混ざります（#2047）
- 委譲中はセッションに `@cm_delegated=1` が立ちます。サーバはこの間、
  **ペインから読んだ応答本文を保存しません**（History は転写から書かれます）。
  `send` / `wait` / Auto-Yes は通常どおり動きます
- 復帰は 3 経路あります: CLI が attach から戻ったとき／サーバのポーリングが
  「委譲中なのに人間のクライアントが 0」を見つけたとき／手動
  （`sh ~/.commandmate/bin/cm-live-restore.sh <session>`）。
  **control-mode クライアント（CommandMate 自身の接続）は人間として数えません**ので、
  それが残っていても人間の detach で復帰します
- 委譲中はブラウザのターミナル面も端末サイズのフレームになります

> **`client-detached` フックは使っていません。** tmux 3.5a で実測したところ、
> session 限定の `client-detached` は**発火しません**（global なら発火しますが
> `#{session_name}` が別セッションを指し `#{client_control_mode}` が空になります）。
> 復帰はサーバのポーリング側で行っており、CLI が kill された場合・端末の窓を閉じた場合・
> 別クライアントから detach した場合もこれで拾えます。

### 手動 attach でも委譲する（opt-in）

`CM_LIVE_ATTACH_HOOK=on` でサーバを起動すると、claude セッションに session 限定の
`client-attached` フックを張り、**手で `tmux attach` したときも**同じ委譲を行います。
既定は off です（素の `tmux attach` が黙ってジオメトリを変えるのは、
#2317 決定事項 1 が禁じている振る舞いのため）。

### tmux 側の状態表示（Issue #2317 Phase B）

サーバは状態が**変わったとき**に、そのセッションへ状態を書き込みます。
attach しなくても `tmux ls` から running / waiting / ready / idle が分かります。

```bash
# 全 CommandMate セッションの状態を一覧
tmux ls -F '#{session_name} #{@cm_status} #{@cm_tool}/#{@cm_instance} #{@cm_worktree}'

# 1 セッションだけ
tmux show-options -v -t '=mcbd-claude-<worktree-id>:' @cm_status
```

| user option | 内容 |
|---|---|
| `@cm_status` | `idle` / `ready` / `running` / `waiting`。**`commandmate ls` の STATUS 列と同じ語彙**（同じ関数から取っています） |
| `@cm_worktree` | worktree ID |
| `@cm_tool` | エージェント（`claude` など） |
| `@cm_instance` | インスタンス ID |
| `@cm_updated` | 最後に書いた時刻（ISO 8601） |
| `@cm_delegated` | `--live` で委譲中のときだけ `1` |

attach 中は status 行の右側にも出ます: `[CommandMate claude/claude waiting] 200x1000`。

- **書き込みは遷移時だけ**です。ポーリングの度に `set-option` を撃つことはしません
- **すべて session 限定**です（`set-option -t`）。global の `status-right` / `status-left` /
  key table は変化しません。#1623 の `bind-key` だけが唯一の global 介入で、それは従来どおりです
- **そのセッションの `status-right` を自分で設定している場合は上書きしません**
  （session スコープの値が返ってきたら何もしません）
- `@cm_status` に `exited` は出ません。`ls` でも `exited` は STATUS ではなく REASON で、
  STATUS は `idle` になります（#2070）。語彙を `ls` と揃えるという要件を優先しています

無効化するには `CM_TMUX_STATUS=off` を設定してサーバを再起動します。
**次のポーリングで、そのセッションから `@cm_*` と CommandMate の `status-right` を削除します**
（単に書かなくなるのではなく、前回書いたものを消します）。

---

## 読むモード: attach したまま transcript を読む（Issue #1623）

CommandMate のセッションは 200 桁 × **1000 行**のキャンバスに固定されています（#1163）。
tmux はカーソルを追従表示しますが、カーソルは 997 行目付近にあるため、
`tmux attach` しても**見えるのは空白と入力欄だけで、読みたい transcript は一行も見えません**。
打つことは今でもできているので、壊れているのは「読む」だけです。

### `prefix + g`（tmux 内で読む）

CommandMate セッションに attach 中に `prefix + g`（既定では `Ctrl-b` に続けて `g`）を押すと、
空行を畳んだ transcript が popup に開きます。`less` の検索・スクロールがそのまま使え、
`q` で閉じて即入力に戻れます。ウィンドウのサイズは一切変わりません。

```bash
# セッション名は `=` を付けてクォートすること（zsh の equals expansion 対策）
tmux attach -t '=mcbd-claude-<worktree-id>:'
```

- **popup の内容はスナップショットです。** 生成中の追従はしません。
  更新したいときは **もう一度 `prefix + g`** を押してください
- 手で実行することもできます:
  `sh ~/.commandmate/bin/cm-read-pane.sh mcbd-claude-<worktree-id>`

### 導入・設定・無効化

キーバインドはサーバ起動時に自動で導入されます。tmux の **key table はサーバ全体で共有される**ため、
次のいずれかに当てはまる場合は **バインドを一切導入しません**（あなたの tmux は無変更のままです）。

| 状況 | 挙動 |
|---|---|
| tmux が `display-popup` 非対応（3.2 未満） | 導入しない。`capture --pane` を使ってください |
| そのキーが既に別の用途にバインド済み | 導入しない（上書きしません）。`CM_READ_MODE_KEY` で別のキーを指定してください |
| CommandMate 以外のセッションで押した | 何も起きません（セッション名 `mcbd-*` でガードしています） |

| 環境変数 | 既定 | 説明 |
|---|---|---|
| `CM_READ_MODE` | （有効） | `off` / `0` / `false` で無効化。**次回のサーバ起動時に、前回導入したバインドを削除します** |
| `CM_READ_MODE_KEY` | `g` | prefix に続けるキー。英数字 1 文字か `F1`–`F12`、`C-` / `M-` / `S-` 修飾可 |
| `CM_READ_MODE_FOLLOW` | （off） | `on` で `prefix + <key>` が**追従 popup**を開きます（Issue #2317、下記） |
| `CM_READ_MODE_AUTO_POPUP` | （off） | `on` で**人間の attach 時に追従 popup を自動で開きます**（Issue #2317、下記） |
| `CM_READ_LINES` | `1000` | popup が遡る行数（スクリプト側） |
| `CM_READ_FOLLOW_INTERVAL` | `2` | 追従 popup の再描画間隔（秒、スクリプト側） |
| `CM_READ_PAGER` | `less -R +G` | popup 内で使うページャ（スクリプト側、スナップショット時のみ） |

### 追従 popup（Issue #2317 Phase C）

`CM_READ_MODE_FOLLOW=on` でサーバを起動すると、`prefix + g` が**追従 popup**になります。
`less` の代わりに再描画ループが走り、`q` で閉じます。閉じた直後に composer へ入力できます。

- **キーは増やしていません。** Issue #2317 は「別キー（既定 `G`）」と「切り替え」の
  どちらでもよいとしていますが、`bind-key` は tmux サーバの **global** key table を書くため、
  2 本目を足すと決定事項 2 が最小化しようとしている global 介入が倍になります。
  環境変数なら key table を一切消費しません
- **窓のサイズは変わりません。** popup はクライアント単位で、閉じると何も残しません
- 手で実行することもできます:
  `sh ~/.commandmate/bin/cm-read-pane.sh --follow mcbd-claude-<worktree-id>`

### attach したら自動で開く（opt-in、Issue #2317 Phase C）

`CM_READ_MODE_AUTO_POPUP=on` でサーバを起動すると、CommandMate セッションに session 限定の
`client-attached` フックを張り、**人間のクライアントが attach したときに追従 popup を開きます**。

- **既定は off です。** popup は `q` を押すまでキー入力を奪うため、
  頼まれてもいないのに開くと「attach すると入力できない」になります
- **control-mode クライアント（CommandMate 自身の接続）では開きません。**
  実測では、session 限定の `client-attached` は control-mode クライアントでは
  そもそも発火せず、加えてスクリプト側でも `#{client_control_mode}` を見て弾いています

> **サーバ停止時にバインドは削除されません。** `commandmate start --issue N` で複数サーバが
> 1 つの tmux サーバを共有するため、片方の停止で削除すると他方のキーを奪ってしまうからです。
> 削除したいときは `CM_READ_MODE=off` を設定して再起動してください。

---

## commandmate auto-yes

Auto-Yes（確認プロンプト自動応答）を個別に制御します。

> **Antigravity（agy）の注意（#4438）**: 個人向けプランのサインインの agy に Auto-Yes を使わないでください（AI から頼むなら [`ask --headless`](#headless-の-ask--headlessissue-4698)）（人を外すと無人の実行になり、[Google Antigravity の追加利用規約](https://antigravity.google/terms) 6 条と[公式 FAQ](https://antigravity.google/docs/faq)の制限に当たります。2026-11-16 時点の規約による注意）。#4436 が入った版では、申告が無いと antigravity の instance への有効化は断られます。API キーか Gemini Enterprise で使うときは、サーバーの環境変数 `CM_ANTIGRAVITY_USAGE` に `api-key` か `enterprise` を設定して申告します（未設定は個人向けプランとして扱います）。サーバーは起動時に読むので、変えたらサーバーを再起動します（`commandmate stop` のあと `commandmate start --daemon`）。`commandmate` の CLI を打つ側の環境に設定しても効きません。申告は利用者の自己申告で、CommandMate は資格情報を読んで確かめません。

### 使用方法

```bash
commandmate auto-yes <worktree-id> --enable                    # 有効化（デフォルト1h）
commandmate auto-yes <worktree-id> --enable --duration 3h       # 期間指定
commandmate auto-yes <worktree-id> --enable --stop-pattern "error"  # 停止条件
commandmate auto-yes <worktree-id> --disable                    # 無効化
commandmate auto-yes <worktree-id> --enable --instance codex    # プライマリインスタンス指定
commandmate auto-yes <worktree-id> --enable --instance codex-2  # 追加インスタンス個別制御
commandmate auto-yes <worktree-id> --enable --answer-mode careful  # 質問は自分で答える（慎重）
```

### オプション

| オプション | 説明 |
|-----------|------|
| `--enable` | Auto-Yesを有効化 |
| `--disable` | Auto-Yesを無効化 |
| `--duration <d>` | 有効期間（`1h`〜`24h`、1 時間刻み。例: `1h` / `3h` / `8h`。既定 `1h`）。小文字の `h` のみ、`01h`・`1.5h`・`90m` などは exit 2 |
| `--stop-pattern <p>` | 指定パターンがターミナル出力に出現したら自動停止 |
| `--answer-mode <m>` | 答え方のモード（`recommended` / `careful`。下の[答え方のモード](#答え方のモードおまかせ慎重issue-3863)）。`--enable` のときだけ。省略すると、新たに有効にするなら `recommended`、有効中なら今のモードのまま（Issue #3863） |
| `--instance <id>` | **対象の推奨指定方法**。対象インスタンスID。他インスタンスと独立してAuto-Yesを制御 |
| `--agent <id>` | roster に無いインスタンス向けの補助（`--instance` 単独で足りる場合は不要） |

**終了コード 33**: 申告の無いサーバーで antigravity の instance に `--enable` すると、API が 409 `TOOL_POLICY_DENIED` で断り、Auto-Yes は有効になりません（exit 33、stderr の 1 行目に理由。`--disable` は断りません）。再実行しても同じです（[全終了コード一覧](#全終了コード一覧)の 33、[Antigravity への送信の柵](#antigravity-への送信の柵issue-4437)）。

セッションが動いていないインスタンスで有効にしても、Auto-Yes は期限（`--duration`）まで有効のまま待ち、セッションが起動したら答えます（Issue #3329）。待っている間の確認は 1 分ごとです。止まる（`consecutive_errors`）のは、セッションはあるのに画面が読めない・答えを送れない失敗や、tmux に問い合わせられない失敗が続いたときです。

### 自動で答えるのを止める（`CM_AUTOYES_DIALOG_GATE`、Issue #3823）

サーバーの環境変数 `CM_AUTOYES_DIALOG_GATE` に `<道具>=stop` を書くと、Auto-Yes はその道具の確認にも質問にも答えません。
ON のままでも答えず、人の回答に任せます。

書き方は、書く場所で違います。どちらも例を 2 つ載せるので、使う方を 1 行だけ書いてください。
`.env` と `export` のどちらか片方だけに書きます（両方に在ると、上げ方によって勝つ方が違います）。

**`.env` に貼る形。** `.env` には引用符も行末の注釈も付けません。`scripts/start.sh`・`restart-nobuild.sh` はそれも値として読むので、付けると**止まりません**。

```dotenv
# codex だけ止める
CM_AUTOYES_DIALOG_GATE=codex=stop
# claude 以外を全部止める
CM_AUTOYES_DIALOG_GATE=*=stop,claude=enforce
```

**サーバーを起動するシェルで `export` する形。** `*` を含む値は引用符で囲みます。

```bash
# codex だけ止める
export CM_AUTOYES_DIALOG_GATE=codex=stop
# claude 以外を全部止める
export CM_AUTOYES_DIALOG_GATE='*=stop,claude=enforce'
```

- 値は `stop` と `enforce`（その道具のダイアログの規則が認めた確認だけに答える）の 2 つ。道具の名前の指定が `*` に勝ち、
  同じ名前を 2 度書いたら後が勝ちます（`claude=enforce,*=stop` でも、claude は止まりません）。名前も値も小文字です
- `opencode=stop` は `opencode-v2` を止めません。別の道具の名前なので、両方止めるなら両方書きます
- **効くのはサーバーの再起動の後です。** 今すぐ止めるには `commandmate auto-yes <worktree-id> --disable` を使います
- **書いて再起動した後、止まっていると出る事を確かめてください。** 止めた道具の Auto-Yes を ON にして、
  `auto-yes --enable` が `Warning: Auto-Yes is stopped for <道具> …` を出すか、`ls` の `AUTO_YES` が `stopped` なら止まっています。
  どちらも出なければ止まっておらず、ON にした Auto-Yes が答え始めるので、すぐ `--disable` してください
- 打ち間違い（`claude=stpo`・`cluade=stop`・`claude=STOP`）は書いていない物として読まれ、**止まりません**。読めなかった項目の名前は、
  サーバーのログに `auto-yes:dialog-gate-entries-ignored` として 1 回だけ出ます。この知らせは Auto-Yes が初めて設定を読んだ時に
  出るので、**再起動の直後にログがきれいでも、止まった証拠にはなりません**
- 止まっている間は、`ls` / `instances` の `AUTO_YES` が `stopped`、`auto-yes --enable` / `send --auto-yes` が `Warning:` を 1 行
  （exit は 0 のまま）、画面のトグルの横に「停止中（サーバーの設定）」、`wait` / `capture --json` / `prompt --json` の理由が
  `stopped-by-operator` になります
- **止めないもの**: 人の回答（`respond`・画面の回答欄）、起動の間の信頼の確認に CommandMate が答える動き、
  道具そのものの許可の設定（確認なしで動かす設定で起動した道具は、`stop` でも確認なしで動きます）
- **人の回答の例外**: agy の厳格な回答（`respond --expect-screen antigravity-permission`）は、止めた道具でも Auto-Yes が ON の間は
  今までどおり `auto_yes_active` で断ります。先に `--disable` してください。止めた道具の時だけは、`--expect-screen` を付けない `respond` か画面でも答えられます

**`legacy` は廃止しました。** 書いていない物として読まれ（`enforce` に読み替えるのではありません）、上の知らせが 1 回出ます。
残っていても害はありません。関わるのは次の 2 組だけで、ほかの人は何もしなくて構いません。

| 書いていた値 | 変わる事 | 代わり |
|------|------|------|
| claude・codex・copilot・opencode・opencode-v2 に `=legacy`（`*=legacy` を含む） | その道具の規則が認めない（根拠の無い）`(y/n)` と番号の一覧に、自動で答えなくなる | `(y/n)` は `commandmate respond` か画面で答える。**規則が認めない番号の一覧は `respond` も断ります（前からです）。端末で直に答えてください** |
| command-code に効く `enforce`（`*=enforce` か `command-code=enforce`）を、`legacy` で打ち消していた（`*=enforce` と `command-code=legacy` を並べる、または `*=enforce,*=legacy` のように同じ名前の `enforce` の後に書く） | command-code に `enforce` が効き、質問と、根拠の無い `(y/n)` に自動で答えなくなる（許可の確認には答える） | command-code に効く `enforce` をやめる（`*=enforce` なら、`enforce` にしたい道具を名前で書く） |

### 答え方のモード（おまかせ／慎重）（Issue #3863）

Auto-Yes を有効にするとき、エージェントが尋ねる**質問**にどう答えるかを選べます。

| モード | 質問（claude の `AskUserQuestion`、command-code の質問） | 許可の確認 |
|-------|-------------------------------------------------------|-----------|
| `recommended`（おまかせ、既定） | 推奨の選択肢で答える（下の規則） | 「今回だけ許可」の選択肢だけを選ぶ（Issue #3822） |
| `careful`（慎重） | 答えない。人が答える（`question-left-to-human`） | 同じ |

おまかせで選ぶ選択肢:

- 選択肢の**タイトル**（説明の行とは区別する。折り返したタイトルはつなげて読む）の末尾に、独立した `(Recommended)`・`（推奨）`・`(推奨)` がちょうど 1 つあれば、それを選ぶ（1 番でなくても、カーソルがどこにあっても）
- 推奨が 1 つも無ければ既定（カーソルの選択肢、無ければ 1 番）
- 次のときは答えない（`recommended-option-unidentified`）: 推奨が 2 つ以上、タイトルと説明を区別できない選択肢がある、選ぶ選択肢が自由記述（`Type something` など）、複数選択の質問。説明の末尾に同じ表記があっても推奨とは数えない

どちらのモードでも次は自動で答えません: 質問の後の `Submit` / `Cancel` の確認画面（`question-confirm-page`）、OpenCode / V2 の質問（質問フォームと API の質問）、契約が抑止したもの。copilot の質問（`ask_user`）と codex の質問（`request_user_input`）は、画面に質問と判別する根拠がありません。そこで慎重では、選択肢の行が許可の文言（実機で採取した `Yes` / `Allow` / `Always allow` など）として読めない copilot / codex の番号付きリストを、質問かどうか決められないものとして答えず人へ渡します（`question-left-to-human`。Issue #3881）。許可の文言が読める確認画面は今までどおり「今回だけ許可」で答えます。おまかせでは、決められないリストも従来どおり答えます。`CM_AUTOYES_DIALOG_GATE=<tool>=stop` で止めた道具では、どちらのモードでも質問にも許可にも答えません（`stopped-by-operator`）。

- **モードは有効にするたびに決まります**（worktree × instance）。無効（期限切れを含む）から有効にするときは新しく始まり、省略すれば `recommended`。有効中にもう一度有効にするときは、省略すれば今のモードのままです。モードを変えると、同じ画面のままでも前のモードの判断は残りません
- **契約との関係**: 契約の `autoYes` が上限で、モードはその下です（[task-contract.md](../design/task-contract.md) §2.4）
- **見えるところ**: `auto-yes --enable` と `send --auto-yes` は、モードを指定したとき、または既定（`recommended`）以外のときに `Answer mode: …` の 1 行を出します。`capture --json` の `autoYesAnswerMode`（有効中だけ）、`instances --json` の行の `autoYesAnswerMode`（有効中だけ）、`wait` の見送りの行の `answerMode=…` と exit 10 の JSON の `autoYesSuppression.answerMode` にも出ます
- **API**: `POST /api/worktrees/<id>/auto-yes` の body の `answerMode`（`recommended` / `careful`、それ以外は 400）。応答（POST と `GET …/auto-yes?cliToolId=`、`GET …/auto-yes` の最上位）の `answerMode` は有効中だけ。`GET …/auto-yes` は各インスタンスのモードを `answerModeByInstance` に載せます（`agents` / `instances` の各項目の形は変えません）
- **記録**: Auto-Yes の計測の記録（判断の行・送信の試行・見送りの区間・checkpoint）に、その時点の `answerMode` が残ります。過去の記録には無く、集計では「不明」と数えます

```console
$ commandmate auto-yes proj-cc --enable --answer-mode careful
Auto-yes enabled for proj-cc (claude).
Answer mode: careful (questions are left to you; permissions are still answered).
```

### 対象エージェントは worktree の既定（Issue #1909）

`--instance` も `--agent` も付けない `auto-yes <id> --enable` は、
[`--agent` と `--instance` の優先順位](#--agent-と---instance-の優先順位issue-1629--1925)の表を
そのまま適用します。つまり **worktree の既定エージェント**が対象で、`send` / `wait` / `capture`
と同じ送り先です。**Issue #1909 以前は claude 固定**で、既定が copilot / opencode の worktree では
claude の poller が起動して 2 秒ごとに `Claude Code session ... does not exist` を出しつつ、
実際のダイアログは無応答のまま残っていました。どのエージェントを武装したかは実行時に表示されます。

```console
$ commandmate auto-yes proj-cp --enable
Auto-yes enabled for proj-cp (copilot).
```

`--instance` でプライマリ以外を指定した場合は `(opencode, instance oc-2)` の形になります。
エージェント名が出ない（`Auto-yes enabled for proj-cp.`）ときは、**稼働中のサーバが CLI より古く**
まだ claude 固定で動いています。`commandmate stop && commandmate start` で再起動してください。

### 契約の `autoYes.mode: off` は有効化の時点で警告する（Issue #3723）

実行中の契約が `autoYes.mode: off` を指定している instance では、Auto-Yes を有効にしても
**一度も答えません**。`auto-yes --enable` と `send --auto-yes` はこのとき stderr に警告を出します
（exit code は 0 のまま。有効化そのものは成功しているためです）。

```console
$ commandmate auto-yes proj-cc --enable --instance claude-2
Auto-yes enabled for proj-cc (claude, instance claude-2).
Warning: the contract of task 7f3c… sets autoYes.mode: off, so Auto-Yes is armed but will answer no prompt. Prompts on this instance wait for a human (commandmate respond).
```

- `safe` / `allow-listed` は止めずに、答える種類を `Note:` の 1 行で添えます
  （例: `Note: … sets autoYes.mode: safe; Auto-Yes answers yes_no prompts only (on claude, codex, copilot, opencode and opencode-v2, only those the tool itself shows as a confirmation, not a generic (y/n)).`）
- 契約が無い、または `mode` を指定していない契約では、表示は従来どおりです
- 判定は poller と同じ方針の読み取り（`getSessionAutoYesPolicy`）を通ります。API では
  `POST /api/worktrees/<id>/auto-yes`（有効化）と `GET …/auto-yes?cliToolId=` の応答の
  `contractPolicy`（`{ taskId, mode, allowPromptTypes, denyPatternCount }` か `null`）です
- 判定するのは**その時点で実行中の契約**です。ただし `send --contract … --auto-yes` では、
  Auto-Yes を有効にする時点で task はまだ `pending`（サーバーは実行中と数えない）なので、
  サーバーの `contractPolicy` が `null` のときは**これから送る契約**の `autoYes` で判定します。
  `--model` で有効化が送信後に回る場合も含めて、同じ `Warning:` / `Note:` が 1 回出ます
  （サーバーが値を返したときはサーバーの値を優先します）
- 有効にした後は `commandmate ls` / `commandmate instances` の `AUTO_YES` 列が `blocked` になります。
  ワークツリー詳細の Auto Yes トグルにも「契約で停止中（mode: off）」が出ます

ダイアログが出たまま停まっているセッションに対して有効化した場合は、**その解決済みエージェントの**
保留承認を再裁定した結果が 2 行目に出ます（Issue #1898-2。`resync` capability を持つソース＝
現状 opencode のみが対象で、hook 系 5 ツールでは何も出ません）。

```console
$ commandmate auto-yes proj-oc --enable
Auto-yes enabled for proj-oc (opencode).
Re-judged 2 pending approval(s): 2 answered.
```

### `--stop-pattern` はターミナル出力への照合（コマンドの抑止には使えない）

`--stop-pattern` はエージェントが実行する**コマンドを監視するものではなく**、ターミナル出力の
新規部分（デルタ）への正規表現照合です。コマンドの実行そのものを止めることはできず、逆に
ビルドログ等の出力にパターン文字列が**表示されただけ**でも発火します（例: `rm -rf` を指定すると、
npm スクリプトがクリーンアップで `rm -rf dist` をログに出しただけで Auto-Yes が停止します）。

「危険なコマンドに対する自動応答を抑止したい」場合は、実行契約の `autoYes.denyPatterns`
（[docs/design/task-contract.md](../design/task-contract.md)）を使ってください。こちらは
確認プロンプトの**質問文・選択肢**に照合し、マッチしたら自動応答せず人間へエスカレートします。

### 承認の経路はエージェントで 2 つに分かれる（command-code は画面ベースのみ）

Auto-Yes が「自動で答える」やり方は 1 つではありません。**どちらの経路になるかはエージェントで
決まり**、`--enable` の書き方では変わりません。

| 経路 | 何が起きるか | エージェント |
|------|-------------|-------------|
| **hooks 承認** | エージェントがツールを実行する**前**に CommandMate へ問い合わせ、CommandMate が裁定する。承認された場合ダイアログは**描かれないまま**先へ進む | claude / codex / copilot / antigravity（opencode は hooks ではなく SSE で同じことをする） |
| **画面ベース（TUI 番号応答）** | ダイアログが**実際に描かれてから**、CommandMate がターミナルを読み取り、選択肢の番号キーを送り返す | **command-code** |
| **非対応**（Issue #3823） | Auto-Yes は確認に答えない。有効にはできるが、`auto-yes --enable`・`send --auto-yes` が stderr に `Warning:` を 1 行出し（exit は 0 のまま）、`ls`・`instances` の `AUTO_YES` は `unsupported`、API の応答には `notAnswering: "tool-not-supported"` が付く。gemini の確認は人が答える（`respond`・画面）。vibe-local は確認なしで実行する設定（`-y`）で起動している | gemini / vibe-local |

**command-code は構造上 hooks 承認を選べません。** このツールの `PreToolUse` hook は権限ダイアログが
**承認された後**に発火するため、hook の応答ではダイアログを消せないからです（Command Code v1.49.0
実測: ダイアログ検出 `23:02:19.398Z` → 番号送信 `23:02:19.919Z` → `PreToolUse` 到達
`23:02:20.120Z`）。そのため command-code の `PreToolUse` は `/api/hooks/agent-event` に
**観測用のイベント**として登録されており、承認の裁定には使われません。経路ごとの詳細は
[エージェントイベント hooks](./agent-event-hooks.md) を参照してください。

CLI から見える違いは次の 3 点です。

- **ダイアログは一度ターミナルに描かれます。** 描かれてから消えるまで実測 3〜4 秒（うち検出から
  番号送信までが 0.1〜0.6 秒）かかります。hooks 承認の 4 ツールでは、承認される限りダイアログ
  そのものが出ません
- **ターミナルを読めない状況では答えられません。** 画面ベースの経路はペインのキャプチャが唯一の
  入力なので、キャプチャできないフレームや検出をすり抜けたフレームは無応答のまま残ります
  （`wait` の `unclassified` と同じ穴です）
- **`auto-yes --enable` の 2 行目（保留承認の再裁定）は出ません。** あれは `resync` capability を
  持つ opencode だけの機能で、画面ベースの 3 ツールにも hooks 承認の 4 ツールにもありません

どちらの経路であっても、**答えたのが誰かは `capture --prompts` で確認できます**
（`answeredBy` が `auto` ならサーバの Auto-Yes、`human` なら `respond` / チャット UI からの応答）。

```console
$ commandmate capture <worktree-id> --instance command-code --prompts --json
{
  "prompts": [
    {
      "question": "… Execute Shell Command Command Code needs to execute rm -f probe.txt. …",
      "options": [{ "number": 1, "label": "Yes", "isDefault": true }, …],
      "status": "answered", "answer": "1", "answeredBy": "auto"
    }
  ]
}
```

> **これは「command-code では Auto-Yes が弱い」という意味ではありません。** 隔離環境の実機確認では、
> `Create File` と `Execute Shell Command` のどちらのダイアログも Auto-Yes 有効時は `answeredBy: auto`
> で自動応答され、無効時は 45 秒放置してもダイアログが残りました（対照実験）。違うのは**経路**と、
> 「ダイアログが一度描かれる」ことに由来する上記 3 点だけです。

---

## commandmate instances

worktreeの「エージェントインスタンス」（roster）を一覧・追加・削除・alias変更します（Issue #1000）。
rosterはブラウザUIのAgentパネル（`AgentInstancesPane`）が管理する正本データで、`send --instance` が起動するアドホックなセッションとは別管理です。

### 使用方法

```bash
commandmate instances <worktree-id>                                    # 一覧（デフォルト動作）
commandmate instances <worktree-id> --json                             # JSON出力

commandmate instances <worktree-id> add --agent codex                  # 追加（IDは自動採番、例: codex-2）
commandmate instances <worktree-id> add --agent codex --alias "レビュー用"
commandmate instances <worktree-id> add --agent codex --id codex-3     # ID明示指定

commandmate instances <worktree-id> remove <instance-id>               # rosterから削除
commandmate instances <worktree-id> remove <instance-id> --kill        # 削除＋セッション停止

commandmate instances <worktree-id> alias <instance-id> "新しい名前"    # alias変更

commandmate instances <worktree-id> kill <instance-id>                 # 該当インスタンスのセッションのみ停止

commandmate instances <worktree-id> add --agent codex --role reviewer  # 追加とロールの指定を同時に（--no-role で「ロールなし」）
commandmate instances <worktree-id> set-role <instance-id> --role reviewer  # 次回の起動のロールを保存（--none / --inherit も）
```

`add` / `remove` / `alias` と `send --register` は読んだ名簿の版を付けて保存します（Issue #4132）。読んだ後に名簿が変わっていたら、今の名簿で作り直して最大 2 回やり直すので、別の追加や変更を消しません。ID は今の名簿で空いているものになります。変わり続けて保存できないとき、`add` / `remove` / `alias` は exit 31（`roster_changed`）で終わり、他の変更はそのまま残ります（`remove --kill` は停止の後に保存するので、セッションは停止済みのことがあります）。`send --register` は本文を送った後なので、これも含めて登録のどの失敗でも（Issue #4159）、警告と exit 0 にして、登録だけをやり直すコマンドを案内します。

`kill` は止めたインスタンスの Auto-Yes も無効にします（止めていない別インスタンスの Auto-Yes は残ります）。
`instances <worktree-id> kill <instance-id>` は成功すると stderr に、そのインスタンスの Auto-Yes も解除したことと、再開のコマンド（`commandmate auto-yes <worktree-id> --instance <instance-id> --enable`。`--duration` の既定は 1h）を 1 行で出します（以前 ON だったかは照会しません。stdout と終了コードは変わりません）。
対象のインスタンスが動いていないときは何も止めず、そのことを stderr に出して exit 30（`NO_ACTIVE_SESSIONS`）で終わります（Issue #4765。worktree が見つからないときは従来どおり exit 99）。`remove --kill` は動いていなくても名簿から削除して exit 0 です。
`kill`（`remove --kill` も）が成功すると、どの worktree・インスタンスの、どの tmux セッション（サーバーの
応答の `killedSessions`）を、どこ（cwd と tmux セッション）から止めたかを
`~/.commandmate/session-kills/<UTC 日付>.jsonl` に 1 行記録します（30 日で削除）。
検証の env-clean はこの記録で、オーケストレーターが止めた隣の worktree のセッションを `external` として
不合格から外します（Issue #3993。条件は「検証の env-clean」の節）。サーバー側も kill-session API と
片付けの停止を同じ場所に記録しますが、こちらは記録があることを示すだけで免除しません
（CLI からの kill はサーバーの行と合わせて 2 行になり、判定は CLI の行で決まります）。

### 出力例（一覧）

`commandmate instances <worktree-id>`:

```
INSTANCE_ID  ALIAS   CLI_TOOL  RUNNING  AUTO_YES  MODEL              EFFORT  SESSION_ID  SESSION_TITLE       TMUX_SESSION
-----------  ------  --------  -------  --------  -----------------  ------  ----------  ------------------  --------------------
claude       Claude  claude    yes      no        claude-opus-5[1m]                                          mcbd-claude-myrepo-x
codex-2      レビュー用   codex     yes      yes       gpt-5.6-sol                                                mcbd-codex-myrepo-x-2
opencode     opencode opencode yes      no        claude-sonnet-4.6          ses_01H…    Fix the flaky test  mcbd-opencode-myrepo-x
```

`commandmate instances <worktree-id> --json`:

```json
[
  {
    "instanceId": "claude",
    "alias": "Claude",
    "cliTool": "claude",
    "running": true,
    "autoYes": false,
    "model": "claude-opus-5[1m]",
    "reasoningEffort": null
  },
  {
    "instanceId": "codex-2",
    "alias": "レビュー用",
    "cliTool": "codex",
    "running": true,
    "autoYes": true,
    "model": "gpt-5.6-sol",
    "reasoningEffort": null
  },
  {
    "instanceId": "opencode",
    "alias": "opencode",
    "cliTool": "opencode",
    "running": true,
    "autoYes": false,
    "model": "claude-sonnet-4.6",
    "reasoningEffort": null,
    "sessionId": "ses_01H0000000000000000000000",
    "sessionTitle": "Fix the flaky test"
  }
]
```

#### `AUTO_YES` 列（Issue #3300）

そのインスタンスの Auto-Yes が有効かどうかです。Auto-Yes は worktree × インスタンスごとに持ち、
セッションが動いていなくても有効にできます
（`commandmate auto-yes <id> --enable --instance <instance-id>`）。そのため `RUNNING no` の行でも
`yes` になります。

- サーバーが持つ Auto-Yes の状態（`GET /api/worktrees/<id>/auto-yes` の `instances`）から読みます。
  `commandmate ls --json` の `autoYesByInstance` と同じ出どころです。一覧 1 回につき、
  インスタンスの数によらず問い合わせが 1 回増えます
- この問い合わせに答えない古いサーバーでは、これまでどおり各セッションの `current-output` の
  `autoYes` を読みます。その場合、止まっているインスタンスは有効でも `no` と出ます
- `--json` の `autoYes` も同じ値です
- 有効でも、その instance で実行中の契約が `autoYes.mode: off` なら `blocked` と出ます（Issue #3723）。
  `--json` では `autoYes: true` のまま `autoYesBlockedByContract: true` が付きます（該当しない行には付きません）
- 有効でも、Auto-Yes が対応していない道具（gemini・vibe-local）なら `unsupported` と出ます（Issue #3823）。
  `--json` では `autoYes: true` のまま `autoYesNotAnswering: "tool-not-supported"` が付きます（該当しない行には付きません）
- 有効でも、サーバーの設定（`CM_AUTOYES_DIALOG_GATE=<tool>=stop`）で止めている道具なら `stopped` と出ます（Issue #3823）。
  `--json` では `autoYes: true` のまま `autoYesNotAnswering: "stopped-by-operator"` が付きます
- 有効でも、この CLI が知らない理由でサーバーが「答えない」と言っている instance は `not-answering` と出ます（Issue #3823）。理由の字は `--json` の `autoYesNotAnswering` です
- サーバーの再起動で許可が外れた instance は `no(restart)` と出ます（Issue #3730）。`--json` では
  `autoYes: false` に `autoYesStopReason: "server-restart"` が付きます（該当しない行には付きません）。
  元の許可の期限まで、または `--enable` / `--disable` するまでの表示です

#### `TMUX_SESSION` 列（Issue #2317）

そのインスタンスが動いている tmux セッション名です。`commandmate attach <id> --instance <instance-id>`
が開くセッションと同じで、`tmux attach -t '=<name>:'` にもそのまま使えます。

- ロスターの行から**導出**しています（サーバへの問い合わせは増えていません）。
  導出は `BaseCLITool.getSessionName()` が委譲するのと同じ関数なので、
  ここに出た名前をサーバが開かない、ということは起きません
- 命名規則は `mcbd-<ns>-<tool>-<worktree>[-<suffix>]`（旧形式 `mcbd-<tool>-<worktree>[-<suffix>]`、「セッション名を知る」参照）です。プライマリインスタンスには suffix が付かず、
  追加インスタンスにはインスタンス ID からツール名プレフィックスを除いたものが付きます
  （`codex-2` → `-2`）
- 列は**末尾に追加**しています

#### `SESSION_ID` / `SESSION_TITLE` 列（Issue #2038）

opencode は、サポート対象エージェントの中で唯一**会話をコマンドラインから指定できる**ため
（`opencode -s <id>`）、次に起動したときに再開されるセッションを列に出しています。

| 状態 | 表示 |
|------|------|
| opencode で、CommandMate がセッションを記憶している | `ses…` とそのタイトル |
| opencode 以外のエージェント | 空欄（`--json` では `null`）。他のどのエージェントの起動コマンドも会話を名指さないため、これは欠落ではなく正しい答えです |
| CommandMate が一度もターン終了を見ていない opencode インスタンス | 空欄（`--json` では `null`） |

- **`--json` のキー名は `sessionId` / `sessionTitle` です。** 表の列名（`SESSION_TITLE`）とは一致しますが、
  `GET /api/worktrees/<id>/opencode/session` が返す同じ値のキーは `title` です。両者を取り違えないでください
- 列は**末尾に追加**しています。`INSTANCE_ID` 〜 `EFFORT` を列位置で読んでいるスクリプトはそのまま動きます
- 表のタイトルは 40 文字で切りますが、`--json` は全文を返します

#### `MODEL` / `EFFORT` 列（Issue #1785）

稼働中インスタンスが**いまどのモデルで動いているか**を表示します。`CLI_TOOL` が答えるのは
「どのエージェントか」までで、「その中のどのモデルか」はセッションだけが知っています。
並列ワーカー運用で「4本動いている」と「4本動いていて1本だけ安いモデルに落ちている」を
区別するための列です。

| 状態 | 表示 |
|------|------|
| エージェントがモデルを報告している | 報告値をそのまま（`claude-opus-5[1m]` / `gpt-5.6-sol` 等） |
| セッション未稼働（`RUNNING no`） | 空欄（`--json` では `null`） |
| モデルを報告しないツール（gemini / copilot） | 空欄（`--json` では `null`） |
| サーバー再起動後で claude がまだ `SessionStart` を出していない | 空欄（次のセッション開始で復帰） |

- 値は**エージェントの申告そのまま**です。CLI 側で整形・正規化しません。`/status` や
  `agy models` の表示とそのまま突き合わせられるようにするためです
- `EFFORT` は Issue #1784（capture からの effort 抽出）着地までは常に空欄 / `null` です。
  どのエージェントの hooks payload にも effort が無く、TUI 表示が唯一の情報源であるためです
- 列は**末尾に追加**しています。`INSTANCE_ID` 〜 `AUTO_YES` を列位置で読んでいる
  スクリプトはそのまま動きます

### オプション

| オプション | 説明 | 対象アクション |
|-----------|------|---------------|
| `--json` | JSON形式で出力 | list, add |
| `--agent <tool>` | 新規インスタンスの実行元CLIツール | add（必須） |
| `--alias <name>` | 表示名（省略時はツール名から自動生成） | add |
| `--id <instance-id>` | 明示的なインスタンスID（省略時は自動採番） | add |
| `--kill` | roster削除と同時にセッションも停止 | remove |

### 終了コード

| コード | 意味 |
|:------:|------|
| 0 | 成功 |
| 2 | バリデーションエラー（不正な `--agent`/`--id`、上限超過、最後の1件を削除しようとした等） |
| 99 | 指定インスタンスがrosterに存在しない |

---

## マルチセッション（1エージェント複数セッション）

1つのworktreeで、同じCLIツールのセッションを複数同時に起動できます（Issue #868）。

### インスタンスIDの規約

| 形式 | 意味 |
|------|------|
| `<agent>` | プライマリインスタンス（例: `claude`, `codex`） |
| `<agent>-<n>`（n ≥ 2） | 追加インスタンス（例: `claude-2`, `codex-3`） |

`--instance` は `send` / `wait` / `respond` / `capture` / `auto-yes` すべてで受け付けます。

> **送り先は `--instance` 単独形で書いてください（Issue #1638）**。`--agent` を受け付けるのは
> `send` / `respond` / `capture` / `auto-yes` のみで、`wait` は受け付けません（`wait --agent` は
> `unknown option` で exit 1）。この非対称が実害になるのは
> **「`send` にだけエージェントを書いて `wait` には書かない」**ときで、`wait` は worktree の
> **既定エージェント**を見るため、Codex 用に切った worktree で黙って Claude Code の完了を待ちます。
> `--instance` は 5 コマンド全てが受け付けるので、ワークフロー全体を 1 つのフラグで書けます。
>
> **`--agent` は廃止していません（Issue #1638 の決定）**。出荷済みの CLI・既存スクリプト・
> 埋め込みドキュメントを壊す代償に見合わないこと、および
> **`--register` は roster に無いIDに対して `--agent` でしかCLIツールを指定できない**（`codex-3` という
> IDだけからは推論できない）ためです。したがって `--agent` は
> **「roster に無いインスタンスをアドホック起動するときの補助」**という位置づけで残ります。
> パース・優先順位（下表）は一切変わっていません。
>
> `wait --agent` の新設は Issue #1629 で不採用と結論済みです（インスタンスを伴わない
> `--agent codex` は「どの codex セッションを待つのか」を決められないため）。

### rosterとの関係

- **roster** = ブラウザUIのAgentパネルで管理される、正式なインスタンス一覧（表示順・alias付き）。`commandmate instances` で一覧・追加・削除・alias変更ができます。
- `send --instance <id>` は roster に**登録されていなくても**セッションを自動起動します（アドホック実行）。ただし roster に無いインスタンスはUIのサイドバー/タブには表示されません。
- `send ... --instance <id> --register` を付けると、送信後にそのインスタンスを roster へ自動登録します。UIと状態を一致させたい場合はこちらを使ってください。
- 有効な `--instance` の値を調べるには `commandmate instances <worktree-id>` で roster と稼働中セッションを確認します。

### `--agent` と `--instance` の優先順位（Issue #1629 / #1925）

`--instance` はインスタンスIDであってCLIツール名ではないため、どのCLIツールで起動するかは
別に決める必要があります。CLIツールIDは tmux セッション名の一部（`mcbd-[<ns>-]<agent>-<worktree>[-<suffix>]`）
なので、取り違えると「codex という名前のセッションで claude が動く」状態になります。
決定順は次のとおりで、`send` / `respond` / `capture` / `auto-yes` で共通です。

| ケース | 採用されるCLIツール | `resolvedBy` |
|--------|--------------------|--------------|
| `--instance` が roster に**ある** / `--agent` 省略 | roster の `CLI_TOOL` | `roster` |
| `--instance` が roster に**ある** / `--agent` が roster と**一致** | その値 | `roster` |
| `--instance` が roster に**ある** / `--agent` が roster と**不一致** | **変更系はエラー（exit 2）**。roster が正本なので黙って上書きしない | `roster` ＋ `conflict` |
| `--instance` が roster に**ない** / `--agent` 指定あり | `--agent` の値（アドホック起動） | `explicit` |
| `--instance` が roster に**ない** / `--agent` 省略・IDがCLIツール名（例 `codex`） | そのCLIツール（プライマリインスタンス） | `primary` |
| `--instance` が roster に**ない** / `--agent` 省略・IDが独自名（例 `codex-9`） | worktree の既定エージェント | `worktree-default` |
| `--instance` 省略 | `--agent` の値、無ければ worktree の既定エージェント（roster は参照しない） | `explicit` / `worktree-default` |

不一致でエラーになった場合は、`--agent` を外す・roster と同じ値にする・
`commandmate instances <worktree-id> remove/add` で roster を登録し直す、のいずれかで解消します。

#### 決定するのはサーバ（Issue #1925）

上の表を適用するのは**サーバ**です。CLI は `GET /api/worktrees/<id>/resolve-target` に問い合わせ、
返ってきた `cliToolId` / `instanceId` / `resolvedBy` をそのまま使います。以前は CLI 側にも
同じ規則の写しがあり、しかも**プライマリインスタンスの段（上表 5 行目）が欠けていた**ため、
roster 未登録の `--instance codex` に対して CLI とサーバが違う答えを返していました。

不一致（`conflict`）の扱いは**副作用の有無で分かれます**。

| 区分 | コマンド | 不一致のとき |
|------|----------|--------------|
| 変更 | `send` / `respond` / `auto-yes --enable` | **exit 2**。送り先を推測して副作用を起こさない |
| 読み取り | `capture` | **警告を stderr に 1 行出して roster 側で読む**（exit 0） |

`capture` を例外にしているのは、監視スクリプトが `capture` の非 0 終了を「今回のポーリングを飛ばす」
と解釈して無限に回り続けるためです（`--agent` を取り違えたワーカー 1 本で、監視が無音のまま止まらなくなる）。

#### CLI が稼働サーバより新しいとき

`npm i -g commandmate` は**稼働中のデーモンを再起動しません**。そこで CLI は
`GET /api/capabilities`（`{ serverVersion, capabilities }`）をプロセス内 1 回だけ問い合わせ、
サーバが解決に対応しているかを確かめてから委譲します。判定は次の 4 通りだけです。

| 応答 | 動作 |
|------|------|
| 200 ＋ JSON ＋ `capabilities` に `resolve-session-target` | サーバへ委譲する |
| **本物の 404**（本文が空 or JSON） | 旧サーバとみなし CLI 側で解決（`resolvedBy: client-fallback`）。**stderr に警告 1 行** |
| 401 / 403 | 認証エラーとして終了。**フォールバックしない** |
| 3xx / HTML / JSON でない本文 / 500 / 通信エラー | 「サーバの能力を判定できない」として終了。**フォールバックしない** |

`client-fallback` は**プライマリインスタンスの段を持たない劣化解決**です。認証が通っていないだけの
応答や中間装置（リバースプロキシ・ngrok 等）の応答をここに落とすと `send` / `respond` の着弾先が
変わりうるため、**旧サーバだと確認できた場合以外はフォールバックしません**。警告が出たら
`commandmate stop && commandmate start` でサーバを入れ替えてください。

> roster を読めない場合（`client-fallback` 経路のみ）は警告を出して `--agent` をそのまま使います。

#### ツール依存オプションは解決の**後**に検証されます

`send --model` は解決後の CLI ツールに対して検証されます。したがって
`send <id> "..." --instance copilot-2 --model gpt-5-mini` は `--agent copilot` を重ねなくても通ります
（roster が `copilot-2` を copilot だと宣言しているため）。

### per-instance Auto-Yes

`--instance` 付きで `--auto-yes` / `auto-yes --enable` を実行すると、そのインスタンスのAuto-Yesは他インスタンスと独立して有効化・停止されます。

### 使用例

```bash
WT=$(commandmate ls --branch feature/101 --quiet)

# roster確認（有効な --instance 値を調べる）
commandmate instances "$WT"

# 追加インスタンスをrosterに登録してから使う
# roster登録済みなら --agent は省略できる（roster の CLI_TOOL が使われる）
commandmate instances "$WT" add --agent codex --alias "レビュー用"
commandmate send "$WT" "差分をレビューして" --instance codex-2 --auto-yes
commandmate wait "$WT" --instance codex-2 --timeout 600
commandmate capture "$WT" --instance codex-2 --json

# アドホックに起動しつつ、その場でrosterに登録
# ここは --agent が必要: codex-3 はまだrosterに無く、IDだけではCLIツールを決められない
commandmate send "$WT" "軽くチェックして" --agent codex --instance codex-3 --register

# 不要になったら削除（セッションも停止）
commandmate instances "$WT" remove codex-2 --kill
```

---

## commandmate roles

ロールの定義と既定を、画面を使わずに管理します（Issue #4116）。本文は `--file` か標準入力で渡し、対話はありません。

### 3 つの操作の違い

| 操作 | 変わるもの | 稼働中のセッション |
|------|-----------|-------------------|
| `roles edit` | ロールの本文。指しているすべての設定が次回の起動から従う | 変わらない |
| `roles default` | ツールごとの既定（`--repo` でそのリポジトリ、無ければシステム全体）。Schedule も従う | 変わらない |
| `instances <wt> set-role` / `send --role` | そのインスタンスの指定 | 変わらない。ロールは起動時に固定される。適用するには止めて（`instances <wt> kill <id>`）送り直す |

### ロールは権限ではありません

ロールはモデルへ渡す指示で、できることを制限するものではありません。起動時に渡す前置きが、依頼・実行契約・プロジェクトの指示（`AGENTS.md` など）を優先すると伝えます。

たとえば「編集しない」ロールで実装の契約を送ると、エージェントは編集してコミットし、`wait --verify` は実際の作業を見て exit 0 を返します（2026-11-04 に Claude で確認）。編集を確実に止めたいときは、ロールに頼らず、CLI の権限の設定を使い、実装の契約を送らないでください。

### 使用方法

```bash
commandmate roles list [--json]
commandmate roles show <role> [--json]
commandmate roles add <name> (--file <path> | --stdin) [--json]
commandmate roles edit <role> [--name <name>] [--file <path> | --stdin] [--if-version <n>] [--json]
commandmate roles rm <role> [--force] [--json]
commandmate roles default <tool> (--role <role> | --none) [--json]
commandmate roles default <tool> --repo <repository> (--role <role> | --none | --inherit) [--json]
commandmate roles defaults [--repo <repository>] [--tool <tool>] [--json]
commandmate instances <worktree-id> set-role <instance-id> (--role <role> | --none | --inherit) [--json]
commandmate instances <worktree-id> add --agent <tool> [--role <role> | --no-role]
commandmate send <worktree-id> "..." --instance <id> [--role <role> | --no-role]
```

例: レビュー担当のロールを定義し、このリポジトリの Codex の既定にする。

```bash
commandmate roles add reviewer --file ./reviewer.md
commandmate roles default codex --repo . --role reviewer
```

### 名前の指定

- `<role>` は ID か名前です。完全一致を優先し、無ければ大文字小文字と Unicode の正規形を無視して照合します。候補が 2 つあれば候補を示して exit 2 です（自動では選びません）
- 予約語はありません。「ロールなし」と「既定に従う」は `--none` / `--no-role` / `--inherit` のフラグなので、`none` という名前のロールも作れます
- 対象のツールは claude、codex、command-code、opencode、opencode-v2、copilot、antigravity です。それ以外は exit 2（`tool_not_supported`）
- Antigravity（Issue #4385）: ロールが設定されると `~/.gemini/config/agents/<名前>/agent.md` に定義（agy 1.5.8 で確かめた 13 個の `tools` つき）を書き、新しいプロセスを起こす前に `agy agent` の一覧にその名前があるかを確かめてから `--agent <名前>` で起動します。一覧にあったときだけ、起動した後に agy の画面でロールを確かめ、確かめるまで CommandMate からの本文を送りません。一覧に無い・`agy agent` が答えない・確かめられない（`CM_UAT_ISOLATION=1` では `agy agent` を起こしません）ときも起動はしますが（`CM_UAT_ISOLATION=1` では、共有ホームにロールの定義と agy の hook の設定がこの build の書くものとして既にあるときだけ。定義が無ければ書かずに起動を拒否します。#3360）、そのプロセスへの本文はいつも未送信になり、どれに当たったかを理由に出します。確かめられない・確かめた記録が無い（サーバーの再起動・再ビルドの後や、ロールなしで動いていたセッションに後からロールを設定した場合を含む）ときは「ロールを確認できないため未送信」で理由を出し、未送信 exit 32 です（`roleRefusal` は `not-confirmed` か `not-applied`）。プロセスは残るので、`commandmate instances <worktree-id> kill <instance-id>` で止めてから送り直します。Auto-Yes の応答キーと `respond` は本文ではないので止めません
- ロールを削除しても Antigravity の生成物は自動では消えません（Issue #4419）: そのロールの起動で書いた定義が `~/.gemini/config/agents/cm-role-<名前空間>-<ロール id>-<指紋>/agent.md` に残り、agy の一覧に指すもののない定義として出続けます（動いているプロセスや再開する会話がまだ読むため、CommandMate は消しません。自動の片付けは別 Issue で設計します）。不要なら手で消します: (0) 消す前に `commandmate roles list` で消すロールの id を控えます（`roles rm` の後は引けないため）。(1) 止めるもの: そのロールを使う instance をすべて止め、そのロールを使う Schedule の実行も止めます（Schedule も同じ定義を準備し、`--agent` 付きの別の子プロセスで使います。実行中のものは終わりを待ち、消している間は新しい実行が始まらないよう Schedule を無効にします）。稼働中・起動中のものが使う定義は消しません。(2) 消す対象の特定: ディレクトリ名 `cm-role-<名前空間>-<ロール id>-<指紋>` の各部を確かめます。ロール id は控えた id と一致すること。名前空間はサーバーごとに違い、サーバーが開いている DB のパス文字列の SHA-256 の先頭 8 桁です（例: `printf '%s' '<DB のパス>' | shasum -a 256 | cut -c1-8`。パスの表記が少しでも違うと別の値になります）。同じホームで複数のサーバーを動かしているときに、名前空間が自分のサーバーのものと確かめられない定義は消しません。指紋は、そのロールの本文・設定の版ごとに変わる 12 桁で、同じ id・名前空間のものは版違いの古い定義です。(3) 特定できたものだけ、該当の `cm-role-…/` をディレクトリごと消します。`agent.md` の `description: CommandMate role` は全ロール・全サーバーに共通なので目印にはなりません。特定できないもの・CommandMate 以外が作った定義には触らないでください。Copilot（`~/.copilot/agents/cm-role-*.agent.md`）・Codex（`~/.codex/cm-role-*.config.toml`）の生成物も同様に残ります
- `adapterEnabled` は全ツールで常に `true` です（互換のために残しています）。ロールを設定したときの「roles are not enabled」の警告は、`false` を返す旧いサーバーにつないだときだけ出ます

### `--repo` の形式と優先順位

1. リポジトリの ID
2. パス（`/` を含むか `.` で始まる値）。登録済みのリポジトリのほか、登録済みの worktree のパスはそのリポジトリを指します（worktree の中で `--repo .` が使えます）
3. 名前（`/` を含まない値は、パスとしては読みません）

登録済みのリポジトリは `commandmate roles defaults` で確認できます。エラーは `unknown_repository`（該当なし）、`repository_not_registered`（ディレクトリはあるが行が無い）、`ambiguous_repository`（複数該当。候補を表示）で区別します。リポジトリにそのツールの設定の行が無いことはエラーではなく、`stored: { state: "inherit" }` と表示され、`effective` が実際に使われるものを示します。

### `send --role` と `--register`

`send --role` は切り替えではなく条件です。

- 設定を先に保存します。未起動ならそのロールで起動します
- 稼働中なら、起動時の fingerprint が一致するときだけ送ります。別のロール、または起動時の記録が無い場合（サーバー再起動後など）は、本文を入力せず exit 32 です。設定は保存されたままなので、止めてから `--role` なしで送り直せます
- ロールを持てるのは roster にあるインスタンスだけです。roster 外の ID には `--register` も付けます
- `--register --role` は、インスタンスとロールを送信の**前に**作るので、最初の起動からそのロールで動きます。繰り返しても作成はされず、`--role` の値で既存の指定を置き換えたうえで、上の条件が適用されます。読み取りの後に roster が変わると exit 31 で未送信です
- `--role` なしの `--register` は従来どおり（送信の後に登録）で、既存のロールには触れません。本文は送った後なので、名簿が変わり続けて登録できないときは exit 31 ではなく警告と exit 0 です。名簿の読み取りの失敗・5xx・別の 409 など、登録のほかの失敗も同じです（Issue #4159。5xx や応答なしは保存された可能性があるので、警告の `commandmate instances <worktree-id>` で確かめます）。本文は送り直さず、警告のコマンド（`commandmate instances <worktree-id> add --agent <tool> --id <instance-id>`）で登録だけをやり直します
- `--contract --role` も同じ結果になります。契約側の検査が古い設定で拒否するときは、ロールを保存して検査し直します。契約そのものが不正なら何も保存しません。保存は読み直した名簿の版を条件にするので（Issue #4132）、その後に名簿が変わっていれば何も保存せず exit 31（`roster_changed`）です
- ロールか固定を付けた送信が未入力で終わると、その送信が有効にした `--auto-yes` は取り消します（対象のツールとインスタンスを明示し、直前に読み直して一致するときだけ）。もともと有効だった Auto-Yes は、本文が入るまでそのままです。後から更新された grant や、未入力と確定できないときは残し、止めるコマンドを表示します。宛先を省いても、読んだ既定を以後の全要求に名指しするので、途中で既定が変わっても別の対象の Auto-Yes を上書きも取り消しもしません（サーバーが答えた対象が読んだ対象と違えば、取り消さず止めるコマンドを表示します）
- 取り消しと有効化は grant の識別子と条件つきの要求で行います（Issue #4132）。読み直しの後に別の操作が有効にした grant は、期限と回答モードが同じでも切りません。読み直しの後で別の操作が先に有効にしていたら、その条件を上書きせず、本文が入ってからこの送信の条件を適用します。grant の識別子を返さない古いサーバーには条件なしの取り消しを送らず、残して止めるコマンドを表示します（Issue #4159）
- ロール・固定・`--reply-to` の無い `--auto-yes` は、事前に状態を読みません（Issue #4159 の決定）。この送信が有効にしたのか、もともと有効だったのかを区別できないので、未入力で終わっても残し、止めるコマンドを表示します。読むようにすると、この形の送信のすべてに要求が 1 つ増え、もともと有効な grant への新しい条件の適用が本文の後へ移ります
- 保存の前に確かめられる拒否（稼働中への `--model`、不正な画像パス）は設定を残しません。保存の後の拒否は、理由を問わず設定が保存されたことを伝えます
- OpenCode V1 は、ロールが変わっても覚えている会話を続け、前のロールの発言は履歴に残ります。止めても会話は忘れません。新しい会話にするには、止めてから `send --new-conversation` で送ります。V1 以外のツールと、確認の時点で稼働中または起動途中のセッションは未送信 exit 2 です（確認の後に起動が割り込む場合は検出しません）
- `--expect-role-generation <g>` と `--expect-role-fingerprint <f>` / `--expect-no-role` は、呼び出し側が読んだ値（`capture --json` の `roleLaunch`）に送信を固定します。何も保存しません。サーバーが最初のキーの直前に読み直すので、その間にプロセスが入れ替われば（同じロールでも）未送信 exit 32 です。`--contract` や `--role` と併用できます
- 起動の証拠が無い稼働中のセッション（このサーバーが起動していない、またはサーバーの再起動より前に起動した）への `send --contract` は拒否しません。そのセッションにロールが解決されるときだけ、`Warning:` の行を stderr に 1 行出し、`POST tasks` の応答に `roleWarning` を足します（Issue #4132）。stdout の task id と終了コードは変わりません。ロールを効かせるにはセッションを止めて送り直します。このようなセッションへの送信を断るには `--role` か `--expect-*` を付けます（未送信 exit 32）

### `set-role` と `instances --json`

`set-role` は稼働中でも次回用として保存し、稼働中のプロセスには触れません。起動時と次回の比較を返し、差があるときだけ `applyPending: true`（表示では `Pending:`）になります。`restartPending` は `yes` / `no` / `unknown`（プロセスについて何もわからない）です。

`instances --json` の各行には、サーバーがロールを持つとき `role` が付きます。

```json
{
  "role": {
    "stored": { "state": "role", "roleId": "...", "roleName": "reviewer" },
    "effectiveNext": { "kind": "role", "source": "instance", "role": { "id": "...", "name": "reviewer" }, "injectionFingerprint": "..." },
    "launched": { "roleName": "writer", "source": "system", "sessionGeneration": "...", "injectionFingerprint": "..." },
    "requested": { "roleName": "writer", "source": "system" },
    "restartPending": "yes"
  }
}
```

`--require-roles` を付けると、ロールを読めないときは `role` を省かず失敗します（ロールより古いサーバーは `role_api_unavailable`）。`launched` が null なのは「わからない」であり、「ロールなし」ではありません。表形式では `ROLE_AT_START`、`ROLE_NEXT`、`RESTART_PENDING` の列を末尾に追加します。

### `--json` の形

失敗も含めて stdout に出力します（同じ文を stderr にも出します）。ロールの分類が無い失敗の `error` は `internal_error`、`request_failed`、`no_response`（サーバーに届かない）、`role_api_unavailable`（ロールより古いサーバー）、`unexpected_error` で、終了コードは下の表のとおりです。引数の不足や不明なオプションは commander の出力（stderr のみ、exit 1）です。ただし `roles default` の `<tool>` 不足は exit 2 です（Issue #4473 より前は 1）。ロールを変える要求（`roles add` / `edit` / `rm` / `default`、`set-role`、`add --role`）が 5xx か応答なしで終わると、保存された可能性があるので、保存の有無が不明であることと確かめるコマンドを伝えます（`--json` は `saved: "unknown"` と `check`）。4xx は保存していません。`send` に `--json` はありませんが、`send --register --role` と `--contract --role` も同じ文を stderr に出します。

| コマンド | 形 |
|---------|----|
| `list` | `{ success, roles: [{ id, name, bodyVersion, bodyFingerprint, bodyBytes, createdAt, updatedAt }] }` |
| `show` | `{ success, role: { ..., body }, references: { instances, repositories, system } }` |
| `add` | `{ success, role }` |
| `edit` | `{ success, before, after, bodyVersion, affected, impact: { schedules, runningSessions, message } }` |
| `rm` | `{ success, deleted: { id, name }, affected }` |
| `default` | `{ success, level: "system" \| "repository", cliToolId, repository?, before, after, impact: { repositories, schedules, runningSessions, message } }`。`before` / `after` は `{ stored, effective }` |
| `defaults` | `{ success, system: [{ cliToolId, adapterEnabled, stored, effective }], repositories }`。`--repo` では `{ success, repository, defaults: [{ cliToolId, adapterEnabled, stored, effective }] }` |
| `set-role`, `add --role` | `{ success, instanceId, cliToolId, adapterEnabled, stored, effectiveNext, launched, requested, restartPending, applyPending, rosterRevision }` |
| 失敗 | `{ success: false, error: <code>, message, candidates? \| references? \| currentBodyVersion? \| saved?: "unknown", check? }` |

`stored.state` は `role` / `none` / `inherit`（行なし）/ `unset`（システムで行なし）、`effective.kind` は `role` / `none` / `ambiguous`、`effective.source` は `repository` / `system` / `fallback` です。

### 終了コード

| コード | 意味 |
|:------:|------|
| 0 | 成功 |
| 1 | サーバー未起動 |
| 2 | 引数の誤り、保存できない本文、未知または曖昧なロール・リポジトリ、roster に無いインスタンス、対象外のツール |
| 31 | 競合（何も変更・送信していない）: `name_conflict`、`name_changed`（`edit --name` の間に別の改名が入った）、`version_conflict`（`--if-version`）、`role_in_use`（`--force` なしの `rm`）、`instance_exists`、`roster_changed`（ロールを付けない `instances add` / `remove` / `alias` でも、名簿が変わり続けて保存できないと出ます）。例外: `remove --kill` は停止の後に保存するので、名簿は変わっていなくてもセッションは停止済みのことがあります |
| 32 | 本文を入力していない: ロールの条件を満たさない（`ROLE_CONDITION_UNMET`）、ロールのために起動を拒否（`ROLE_LAUNCH_REFUSED`、`SESSION_LAUNCH_ROLE_MISMATCH`）。`send` / `ask` |
| 36 | 本文を入力していない: 開いている契約タスクのセッションと別の、止まっているセッションへ `send` / `ask` で送ろうとした（`EXTRA_SESSION_REFUSED`、`sendOutcome: not_sent`）。そのタスクのセッションへ `--agent <道具> --instance <id>` で送るか、`--allow-extra-session` を付ける |
| 99 | 予期しないエラー |

---

## commandmate mem

セッションをまたいで作業の状態を引き継ぐ、型の付いた項目（Issue #4221、Epic #4220）。CommandMate が知り得ないもの（意図・次の一手・待っている相手・決定・外部の状態）だけを、閉じる条件つきで持つ。項目は登録された repository とブランチに付き、worktree を作り直しても同じブランチなら続く。

### 有効にする（画面だけ）

既定は `off`。mode（`off` / `derived` / `on`）は **Repositories の画面の各行の「mem」** で、ブランチ名の規則（上から最初に当たった行。`*` は `/` を含まない、`**` は含む、`detached HEAD` の行）とブランチごとの上書きとして設定する。優先順位は ブランチの上書き → 規則 → `off`。**CLI には mode を変える口が無い**（`mem mode` は読むだけ）。書き込み（`now` / `add` / `update` / `close`）は mode が `on` のブランチでだけ通り、`off` と `derived` では exit 50 で何も保存しない。

### 使用方法

```bash
commandmate mem now "<text>" [--close-when <cond>] [--evidence <ref>]
commandmate mem add --kind <kind> (--text "<text>" | --stdin) [--close-when <cond> | --expires-at <ts>] [--promote-to <dest>] [--quote "<words>" --quote-at <ts>] [--evidence <ref>] [--key <key>]
commandmate mem update <id> --if-version <n> [--text … | --stdin] [--close-when … | --expires-at <ts>] [--evidence …] [--promote-to <dest>] [--quote "<words>" --quote-at <ts>]
commandmate mem close <id> [--reason "<text>"]
commandmate mem list [--all] [--branch <name>] [--json]
commandmate mem check [--branch <name>] [--json]
commandmate mem check --suggest [--instance <id>] [--json]
commandmate mem check --suggest --quiet [--hook <event>]
commandmate mem mode [--json]
commandmate mem purge --branch <name> [--closed-only] [--kind <kind>] [--before <ts>] [--include-decisions] --confirm
commandmate mem decisions [--worktree <id> [--branch <name>] | --repository <id> --branch <name>] [--pending] [--json]
commandmate mem decisions <itemId> [--worktree <id> | --repository <id>] [--effect spec|record_only] [--json]
```

- 対象は、セッションの中では `whoami` で決まる自分の instance。通常のシェルでは、書き込みに `--worktree <id> --instance <id>`、`list` / `mode` / `purge` に `--worktree <id>` か `--repository <id> --branch <name>` を付ける（無ければ exit 2 `target_required`）
- `now` はそのセッションのメモ（#2427）と同じもの。100 文字まで。次の `now` で置き換わり、前の内容は `superseded` として残る（枠ごとに新しい 20 件）
- kind は `now` / `waiting` / `decision` / `next` / `external` / `note`。

mem add の --close-when は kind が waiting / next / external のとき必須（無いと終了コード 2 で、何も保存しない）。decision / note は省略できる。

- `--close-when` を省略すると `now` → `replaced`、`note` → `manual`、`decision` → 反映（promote）まで閉じない
- **decision には行き先か期限が要る**（Issue #4354、**Breaking**）：`--promote-to`（`issue:#N`・`pr:#N`・`path:docs/<name>.md`）も `--expires-at <オフセット付き ISO 8601>` も無い decision は exit 2（`destination_required`、`field=promoteTo`）で、何も保存しない。行き先が無く期限だけの decision を**許可**と呼ぶ。許可の期限は、`add` では今から 5 分後〜7 日後、`update` では今から 5 分後〜作成から 7 日後（外れると exit 2 `invalid_close_when`、`reason=expiry_out_of_range`）。行き先のある decision の期限には範囲を掛けない。期限を過ぎた許可は、次の `list`・`check`・brief で `condition`（終わりの理由 `time-passed`）として閉じる。行き先のある decision は期限が来ても閉じない（従来どおり未反映として残る）。`--expires-at` は `--close-when` と一緒に付けられず（exit 2 `invalid_request`、`field=expiresAt`）、decision 以外にも付けられない。期限を付けられるのは期限つきで作った decision だけで、ほかの decision の `update` に付けると exit 2（`invalid_close_when`、`reason=expiry_not_allowed`）。この規則は `add` と、行き先・条件・期限を変える `update` にだけ掛かり、これより前に保存された行き先の無い decision は本文だけの `update` なら今までどおり直せる。画面の追加と handoff は期限を送らない
- `--close-when`：`manual` ・ `replaced`（now だけ）・ `issue:[host/owner/repo]#N` ・ `pr:[host/owner/repo]#N[?state=merged|closed]` ・ `branch:<name>?merged=<ref>[&scope=local|remote]` ・ `branch:<name>?deleted` ・ `relay:<id>` ・ `worktree:<id>` ・ `session:task:<id>` ・ `session:verify:<run id>` ・ `session:schedule:<実行ログ id>` ・ `at:<オフセット付き ISO 8601>`。`session:` は CommandMate が終わりを記録している 3 種類だけ（tmux のセッション名・PID は受けない）。`branch:…?deleted` も書いた時点の tip を保存する（ref が無ければ空）
- `update` / `close` ができるのは作成した instance（同じ世代）と人（画面）だけ。instance を消して同じ ID で作り直すと別の世代になり、前の項目は変えられない（exit 55）
- `update` の `--promote-to`・`--quote`・`--quote-at` は、承認の前に決定の行き先と引用を直す口（Issue #4354）。検査は `add` と同じ（`path:` は下の「自由入力の欄の検査」と同じ 1 つの検査を通る）。`--quote` と `--quote-at` は組で、片方だけは exit 2（`invalid_request`、`field` は欠けたほう）。**行き先は取り替えられるが外せない**：`--promote-to ''`（API の `promoteTo: ''`・`null`）は、今の行に行き先があるかどうかに関わらず exit 2（`invalid_promote_to`、`reason=destination_removal`）で、何も変えない。**この 3 つは decision だけの欄**で、ほかの kind（`now` を含む）に付けると exit 2（`invalid_request`、`field` は最初に与えた欄）で何も変えない（ほかの kind の `--text`・`--close-when`・`--evidence` は今までどおり直せる）。直せるのは `open` の decision だけ（`recorded`・`promoted`・`closed` は exit 55 `state_forbids`）。直すと版が 1 つ上がるので、直す前に作った承認の差分は使えなくなる（`reapproval_required`）。画面の編集はこの 3 つを送らない
- `--key` を付けた `add` は、同じ key・同じ内容の再送で最初の項目を返す（`replayed: true`）。中身が違えば exit 54
- `purge` は `--confirm` が無いと何も消さず、消える件数だけを出す。`recorded` / `promoted` の決定は `--include-decisions` が無いと対象にしない。**直近 24 時間に閉じた決定は、どの指定（`--include-decisions` を含む）でも消さず、件数にも入れない**（終わった許可・取り下げた決定を人が見られる窓。24 時間を過ぎると消せる。Issue #4354）。Agent のセッションの中からは断る（exit 55）
- 件数の警告（`mem list` の `warnings`・`check --suggest` の `open_count`）の decision は、`open` と `recorded` だけを数える。`promoted`（反映済み）と、期限を過ぎた許可（まだ閉じていなくても）は数えない（Issue #4354）
- `mem list` の行の印：`expired` は decision の `at` の時刻を過ぎた（読むだけの時刻の比較で、閉じはしない）。`promote-to-refused:<理由>` は保存済みの行き先が使えない（下の「自由入力の欄の検査」。`--json` は `expired: true`・`promoteToRefusal`。Issue #4354）

### 閉じる条件の評価（Issue #4222）

条件は **読むときに評価する**（`mem list`・`mem check`・brief）。常駐の見張りや定期的な照会は無い。mode が `on` のブランチだけで評価し、`off` / `derived` では照会もしないし閉じない（`mem check` は exit 50）。結果は 3 値で、どれにも固定の理由の語（`reason`）が付く。`list --json` は `conditions`（項目の ID ごと）、`check --json` は `results` に入る。

| 結果 | 閉じるか | 例 |
|---|---|---|
| `met`（成立） | 閉じる（`close_reason=condition`・`updated_by=server`）。終了の記録（条件・照会の結果・終了の理由・成否）と「終わった」の知らせを 1 つずつ作る | `issue-closed`、`pr-merged`、`branch-deleted`、`relay-delivered`、`task-succeeded`、`worktree-deleted`、`time-passed` |
| `not-met`（不成立） | 閉じない | `issue-open`、`not-merged`、`no-new-commits`、`relay-delivery-attempting`、`task-running` |
| `unknown`（不明） | **閉じない** | `not_found`（404）・`unauthenticated`・`forbidden`・`rate_limited`・`offline`・`query_timeout`・`gh_unavailable`・`host_not_allowed`・`branch-diverged`・`branch-order-uncertain`・`relay-delivery-uncertain`・`session_kind_unknown`・`query_budget_exhausted`・`deadline_exceeded` など |

- **型ごとの成立**：`issue` は closed（成否は `state_reason`）、`pr` は merged（`?state=closed` なら closed）、`branch` の `merged` は「書いた時点の tip より後の commit を含んで `into` に入った」（別の ref に入っただけ・変更がまだ無い新しいブランチは不成立。`scope=remote` は squash の merge を GitHub の PR で見る）、`deleted` は ref が無くなった（取得できないのとは別）、`relay` は `delivered`（`expired` / `cancelled` は成立だが成否は `failure`。保留・未配送の payload が残る間は閉じない）、`worktree` は削除（改名は不成立）、`session` は task / verify / schedule の終端（`running`・`waiting_input` は不成立）、`at` は時刻を過ぎた
- **照会の上限**：1 回の評価で GitHub と `git ls-remote` は 8 回（1 回 5 秒）、手元の git は 24 回（1 回 3 秒）、全体で 10 秒。同じ対象は 1 回にまとめる。上限・期限を超えた項目は不明
- **GitHub の host**：照会するのは `github.com` と、項目の repository の `origin` の host だけ（ほかは `host_not_allowed`）。`git fetch` はしない
- **作り直したブランチ**：削除の後に同名で作り直したブランチは別物（local は reflog の作成の時刻で見分ける。項目と同じ秒に作ったものは前後が言えず不明）。remote で見分けたいときは `pr:` を使う
- **decision**：`promote` 前の決定は成立しても閉じず、`unreflected` として残る
- **「終わった」の知らせ**：作成者のセッション（同じ instance の世代）が次の brief で 1 回だけ受け取る。`check`・他の instance の brief・画面の preview が先に評価しても消費しない。作成者の世代が終わっていれば同じブランチの次の世代へ、それも無ければ画面の「未配送の知らせ」（`GET /api/repositories/:id/mem/notices?branch=`）に残り、人が引き取る

### 更新の促し（`check --suggest`、Issue #4226）

`mem check --suggest` は、自分の項目と自分の `now` に促しの規則を当てます。モデルは呼ばず、常駐の見張りも足さず、フックの設定も変えません（各ツールのフックから Agent の文脈へ一言を戻す手は作っていない。会話の境界では brief が、要約の前やターンの区切りでは skill の手順がこのコマンドを呼ぶのが代わりです）。

| code | 当たるとき |
|---|---|
| `now_missing` | 自分の instance に `now` が無い（roster に居る instance だけ） |
| `now_stale` | 自分の `now` が 1 日以上更新されていない |
| `now_condition_met` | 自分の `now` の条件が成立して閉じた（`--quiet` では見ない） |
| `decision_unreflected` | `open` / `recorded` の decision が古い（14 日）か、条件は成立したが未反映 |
| `manual_stale` | 閉じる条件が `manual` の `next` / `external` / `note` が古い |
| `open_count` | ブランチの open の項目が警告の数に達した（`mem list` の警告と同じ式） |
| `ref_unknown` | 条件の参照先が見つからない（`not_found` / `relay_not_found`。`--quiet` では見ない） |
| `evidence_missing` | `evidence` の `path:` が今は無い（symlink も無い扱い） |
| `decision_no_destination` | `open` の decision に記録の行き先（`promote_to`）も期限も無い（許可は除く） |
| `decision_grant_expired` | 自分の許可（行き先が無く期限つきの decision）が期限を過ぎた。この `check --suggest` の評価が期限で閉じたもの（評価の前に open だったものだけ）も同じ返しで出す。文は閉じたものだけなら「期限で閉じました。続けるなら新しく作ってください」、まだ open のもの（評価の後に期限が来た）だけなら「まだ開いています。期限を延ばすか close」、両方なら両方を言う（`--quiet` では見ない。Issue #4354） |

- 対象は、自分が作成者の項目（同じ instance の世代。作業木の ID を改名しても外れない）と、人が画面で書いた項目。**書くべきだったのに書かれていない意図までは見つけません**（書かれた項目の状態と、空の `now` だけを見る）
- 出す文は code ごとの固定の文と ID・版だけで、項目の本文・ブランチ名は出しません。`--json` の `branch` は brief と同じ置き換え（秘密らしい・見えない文字を含むブランチは `null`）
- **終了コード**：促しが 1 つ以上で **57**、無ければ 0。mode が `off` / `derived` は stdout に何も出さず exit 50。`promptOnEvents`（画面の mem の設定）が無効なら促しは 0 件で exit 0（`--json` に `disabledBy: "promptOnEvents"`）。評価の途中で mode・設定・ブランチ・登録・instance や作業木の世代が変わったら何も出さず exit 0（`--json` に `discarded`、stderr に「もう一度」の 1 行）
- `--suggest` は条件を評価する（`mem list` と同じく、成立した条件で項目を閉じうる）。表示済みかどうか（`shown`）を出すだけで、同じ状態でも毎回全部出します
- `--quiet` は skill の手順から呼ぶ形です。**常に exit 0** で、その instance にまだ見せていない促しだけを 1 行（280 バイト以内）で出し、見せたことを記録します。条件の照会はしません。記録は DB に残り、**同じ状態の促しはサーバーの再起動の後も繰り返しません**（ブランチや同じ Git の登録 root を行き来しても、それぞれの状態が変わらなければ出しません）。会話の境界・instance の世代・状態（項目の版など）が変われば 1 回出ます。身元が無い・`--instance` が自分と違うときは何もしません。`--json` を付けても quiet が勝ちます。commander が断る旗の誤り（知らない旗など）は従来どおり exit 1
- 既知の制限：サーバーが記録した後、応答が CLI の期限（4 秒）に間に合わないと、その促しは見えないまま記録済みになります（サーバーの期限 3 秒はサーバーが要求を受けてから数えるもので、CLI がそれより前に使った時間（セッションの身元の解決など）は含まないため、この隙間は閉じない）。roster から消えた instance・git から消えたブランチ・登録を消した root の記録は、その作業木で次に `--quiet` が呼ばれるか作業木を消すまで残ります
- `--hook <event>`（`session_start` / `pre_compact` / `turn_end` / `manual`）は呼んだ時点の印で、ログと `--json` に出るだけです
- 同じ OS 権限のプロセスは API（`POST /api/worktrees/<id>/mem/suggest`）を直接呼んで、別の instance の記録を消費できます。作成者の検査と同じく、誤りを防ぐもので悪意は防ぎません

### 自由入力の欄の検査

すべての自由入力の欄（`text`・`quote`・`evidence`・`promote_to`・`reason`）はサーバで、長さの上限・秘密らしい文字列（トークン・鍵・`password=` など）・制御文字を検査する。`evidence` と `promote_to` の `path:` は repository からの相対パスだけで、絶対パス・`..` で外へ出るもの・symlink を通るもの・`.env` などを断る。`promote_to` の `path:` は、さらに承認の差分・書き込みと**同じ 1 つの検査**を通る：エージェントの指示ファイル（下の「決定を正本へ記録する」の一覧。大文字小文字は区別しない）と、拡張子が `.md` でないものを、書くとき（`mem add`・`mem update`・画面の追加・handoff の提案）に `invalid_promote_to`（exit 2、`reason` が `agent_instructions` / `not_markdown`）で断り、CLI は直し方の 1 文を添える（`.git` の下は従来どおり書くときに `sensitive_path` で断る。exit 2）。ただし書くときはディスクの状態（親のディレクトリが在るか・既存のものが通常のファイルか・1 MiB 以下か）を見ないので、たとえば親の無い `path:docs/decisions/x.md` は書くときに通り、承認の差分で `invalid_destination` になる（既知の残り）。これより前に保存された行は壊さずに残し、一覧に出したまま `promoteToRefusal` で理由を示し、決定の画面は行き先の下に理由と直し方の 1 文を出す（承認の差分は従来どおり断る。Issue #4354）。断ったときのエラー・`--json`・ログには `code`・`field`・`rule` だけが出て、**断った文字列そのものは出さない**。

### 終了コード

| コード | 意味 |
|:------:|------|
| 0 | 成功（`--key` の再送で既存を返したときも） |
| 1 | サーバーに届かない |
| 2 | 入力の不正（`invalid_close_when` / `control_char` / `secret_like` / `too_long` / `absolute_path` / `outside_repository` / `symlink` / `sensitive_path` / `invalid_evidence` / `invalid_promote_to` / `destination_required` / `invalid_key` / `target_required` など）。何も保存していない |
| 50 | `disabled`：そのブランチの mode が `off` か `derived`。何も保存していない（`check` は照会もしない） |
| 51 | `version_conflict`：`--if-version` が今の版と違う。今保存されている項目を返す |
| 52 | `not_registered` / `item_not_found` / `instance_not_found` / `branch_unresolved` |
| 53 | `ambiguous`：同じ Git の複数の登録 root で設定が違う・git が答えない root がある・観測の間に登録が変わり続けた |
| 54 | `duplicate_key`：同じ `--key` で中身が違う |
| 55 | `not_owner` / `state_forbids`：作成者でない（別の世代を含む）・状態が許さない・セッションの中の `purge` |
| 56 | `limit_exceeded`：そのブランチの open の項目が多すぎる（`waiting` / `next` / `external` は 30、`note` は 50。`decision` は警告だけ） |
| 57 | `check --suggest`：促しが 1 つ以上ある（Issue #4226。`--quiet` は常に 0） |

### 決定を正本へ記録する（画面だけ、Issue #4225）

`decision` を Issue・PR のコメントか作業木の文書（`promote_to`）へ書くのは、**人が画面で差分を承認したときだけ**です（Repositories の画面の各行の「mem」→「決定を正本へ記録する」、`/repositories/<id>/mem/decisions?branch=<name>`）。**CLI に書く口はありません**（`commandmate mem` に promote・approve のサブコマンドは無い。読むだけの `mem decisions` は次の節）。brief・`check`・促し・Schedule など、ほかのどの経路からも書きません。

画面の上部で **リポジトリ → ブランチ** の順に選びます（Issue #4355）。

**承認待ちのバッジ**（Issue #4354）：mem の mode が `on` のブランチの決定を、サイドバーの Repositories の行（PC とスマホの引き出し）と、サイドバーを閉じたときのレールにバッジで出します（ヘッダーには出しません）。数は「承認待ち N・反映待ち R・許可 M」（期限切れがあれば「（期限切れ K）」、直近 24 時間に終わった許可・取り下げがあれば「終わった許可 E・取り下げ W」を添える）の合計で、内訳はツールチップ（スマホの引き出しでは行の下の 1 行）に出ます。行き先の無い決定はバッジに入れず、決定の画面の 2 行目で見ます。全部 0 のときは出しません。同じ Git の root の間で mode が食い違うか、どの登録に属するかを判定できないブランチ・登録の確認が落ち着かないリポジトリがあると「?」と理由を出します（0 とは出しません）。押すと、1 つのブランチだけならその決定の画面、1 つのリポジトリの複数のブランチならそのリポジトリの決定の画面（ブランチを選ぶ）、複数のリポジトリなら最初の行のリポジトリの決定の画面へ移ります。読み直しは作業木の一覧の読み直しの拍で、前回から 30 秒未満は読みません。読むのは `GET /api/mem/decisions/summary`（DB を読むだけ。条件の評価・`gh`・書き込みはせず、git は所属の確認の `git rev-parse --git-common-dir` を root ごとに 1 回だけ）で、mode が `off`・`derived` のブランチは行には出ますがバッジの数には入りません。

- リポジトリの select を選び直すと、そのリポジトリの画面へ移り、ブランチは外れます（同じ名前のブランチが別のリポジトリにあっても持ち越しません）
- ブランチの select には、そのリポジトリの作業木のブランチ、閉じていない決定を持つブランチ、照合待ち（結果が分からない・書き込み中・反映待ち）の操作が残るブランチ（その決定が閉じた・消えた・作業木が無いときも）が、mode が `on` のものから並びます。各行はブランチの名前だけです（件数は付けません。承認待ちの件数は、選んだブランチの一覧の上の欄で見ます）
- 選ぶと `/repositories/<id>/mem/decisions?branch=<name>` の同じ形の URL になります。既存のリンクもそのまま開けて、リポジトリとブランチが選ばれた状態で出ます（一覧に無いブランチは「一覧にありません」の印つきで選ばれます）
- 一覧の上に件数を 3 行で出します（Issue #4354。どれもサーバーが `mem decisions --json` の `counts` と同じ 1 つの数え方で数えた値で、画面では数え直しません）：1 行目「承認待ち N 件・反映待ち M 件」（承認待ちは行き先のある `open`。承認の後に一覧を読み直すと減ります）、2 行目「行き先なし K 件・許可 L 件（期限切れ J 件）」（期限切れは J が 1 以上のときだけ）、3 行目「直近 24 時間に終わった許可 E 件・取り下げた決定 W 件」（エージェントの `mem close` での取り下げも、人が画面で閉じたものも入ります）。3 行目の項目は「直近 24 時間に終わった許可・取り下げた決定」の畳みに、本文・作成者・終わり方・時刻で並びます（24 時間は `mem purge` が消さない窓と同じ定数）。件数の上に運用の規則を 3 文で出します（エージェントは決定を確定できない・承認していない決定と見ていない許可を根拠にしない・期限つきの許可は承認の対象でなく期限で閉じる）。記録済み・反映待ちと反映済みの決定はそれぞれ畳んであり（既定は閉じる）、「承認待ちだけ」を入れると畳んだものを隠します。結果が不明・進行中・遷移待ちの操作を持つ決定は、状態にかかわらず畳まず、「承認待ちだけ」でも隠しません

1. 画面で項目と作業木を選び「差分を作る」。書く本文の全文・行き先（解決後の `Issue <host>/<owner>/<repo>#N`、または `<作業木> (<ブランチ>): <パス>`）・投稿するアカウント・効果（「仕様を変える決定」が既定／「記録だけ」）・期限（30 分）が出ます。作業木・効果・引用の確認を変えると、出ていた差分は消えます（作り直してから承認します）。Agent が書いた引用は、その本文をチェックの横に出し「Agent が記録した引用（未確認）」として書きます。原文と照らしてチェックしたときだけ「人が画面で確かめた引用」になります（チェックは項目を選び直すと外れます）。自由入力（決定の文・引用）はコードのブロックに入れ、見えない文字は `[U+XXXX]` に置き換えます
2. 「承認して書く」。書く直前に、項目の版・行き先（host・repository・番号、または作業木・ブランチ・パス）・差分の基準にした内容の指紋・作業木の世代・mode・投稿者を照合し、どれかが変わっていれば **何も書かずに** 差分の作り直しを求めます（承認の後に別のセッションが文書を変えた・作業木を消した・別のブランチへ切り替えた・同じ項目を並行で承認した、など）
3. 書けたら、`仕様を変える決定` は `recorded`（**未反映**：コメント・文書に記録しただけで、Issue の本文などの正本へはまだ反映されていない）、`記録だけ` は `promoted`。`recorded` は、人が正本へ反映してから「正本へ反映したことを確かめた」を押すと `promoted` になります

- **文書**：既存の文書の末尾に、印の付いた区画を追記するだけ（書き換え・置き換えをしない）。拡張子は `.md`、1 MiB まで。repository の外・絶対パス・symlink・`.git`・`.env` などは断ります。**エージェントの指示ファイルも断ります**（Agent の書いた記録を後続のエージェントへの命令として読ませないため）：どの階層でも `.claude/`・`.agents/`・`.codex/`・`.gemini/`・`.agent/`・`.cursor/`・`.windsurf/`・`.clinerules/`・`.commandcode/`・`.opencode/` の下、ファイル名が `CLAUDE.md`・`CLAUDE.local.md`・`AGENTS.md`・`AGENTS.override.md`・`GEMINI.md`・`CMATE.md` のもの、`.github/copilot-instructions.md` と `.github/instructions/`・`.github/prompts/`・`.github/chatmodes/`・`.github/skills/`・`.config/opencode/` の下（大文字小文字は区別しない。Skill の発見先として実測された root は必ずこの中に入ります）。新しい文書は全文を書いた一時ファイルを `link` で公開します（`.commandmate-promote-<id>.tmp` が残ったら、照合で回収します）。**commit・push はしません**（作業木の変更まで）
- **コメント**：本文の先頭に操作の ID の印（`<!-- commandmate-promote:op=…; item=… -->`）を入れます。投稿の主体は最初に読んだ `gh auth token --hostname <host>` の token で固定し、確認と投稿の両方に同じ token を渡します（token は保存も表示もしない）
- **結果が不明なとき**：応答が切れた・タイムアウトした・書けた後に DB の記録が失敗した・再起動した、などは「結果が不明」として残し、**自動では送り直しません**。画面の「照合する」で印（コメントは投稿者と本文の指紋、文書は区画）を探して確定します。見つからないときは「GitHub（または作業木）で無いことを確かめた」を人が押すまで不明のままです
- **印は見つかったが中身が違うとき**（コメントが編集された、文書の区画が手で直された）：不明のままにし、照合の結果に「見つかったもの（今の内容）」と「書くつもりだったもの（承認した本文）」を並べて出します。両方を見て、書かれていたと判断したら「書かれていたとして扱う」を押します（成功として記録し、項目を進める。外へは何も書かない）。ここで「無いことを確かめた」を押すと、次の承認で同じ決定がもう一度書かれます
- 書けたが項目が進まなかった（作業木の作り直し・版の変化・mode が `on` でない）ときは「書けたが項目は進んでいません」と出し、「記録済みとして扱う」で遷移だけを行います（外へは書かない）
- mode は**項目のブランチ**で見ます（選んだ作業木の今のブランチではない）。同じ Git の root が複数あるときは、全 root で項目のブランチが `on` と一致したときだけ書きます（root ごとに設定が違えば書かない）
- 結果の確定していない操作は、項目を `mem close` で閉じた・`mem purge` で消した後も画面の「項目が閉じられたか削除された後も、結果の確定していない操作」に残り、照合できます。作業木の ID が改名で変わっても同じ作業木として照合します（消して作り直した作業木は別のものとして扱う）
- 項目が閉じられた・消された後に書けた操作は、項目を進められません（閉じた項目は遷移しない）。画面は「記録済みとして扱う（書けた結果だけを確かめ、閉じた項目は進めません）」だけを出し、押すと書けた結果を確かめたことだけを記録します（項目は閉じたまま）
- 同じ Git の root の間で項目のブランチの設定が食い違うと、画面は警告を出して決定の一覧と承認を止めますが、結果の確定していない操作は出し続け、照合・無いことを確かめたはできます（項目は設定が揃うまで進みません）
- 同じ Git のどの root の画面からでも、その Git の root が持つ操作を照合・確定できます（別の Git の root からは届きません）
- ブランチ名・作成者に見えない文字があるときも警告します。ブランチは本文に省略の形（`(省略 N bytes・理由)`）で書きます

### 決定を読む（`mem decisions`、読むだけ、Issue #4355）

ブランチの決定の一覧と、1 件の差分を CLI で**読めます**。**承認は画面だけ**です（CLI では承認できません。人の決定、2026-11-13）。どちらも GET だけで、DB・GitHub・作業木に何も書きません。

- `commandmate mem decisions`：項目ごとに 1 行（`<id> <状態> v<版> by=<agent|human>(<instance>) to=<行き先|-> quote="<引用の先頭 40 文字>"|- approvals=<人が画面で承認した回数>`）と、承認の操作ごとに字下げの行（`op <id> <状態>[ pending-transition(<理由>)][ concurrent-edit][ unknown(<理由>)] decided-by=<server|human|-> effect=<spec|record_only>`）。最後の行が件数（`counts (before --pending): open=<N|unknown> recorded=<M|unknown> approvable=<yes|no>`）。その前の行が内訳（Issue #4354、`breakdown: pending=<N> grants=<N> expired-grants=<N> no-destination=<N> ended-grants(24h)=<N> withdrawn(24h)=<N>`。分からないとき・古いサーバーでは `unknown`）
  - 「承認された」を 1 つの真偽に畳みません。項目の今の状態（`open`・`recorded`・`promoted`）、人の承認の回数（`approvals`）、外へ書けたか（操作の状態）を分けて出します。外へは書けたが項目が進んでいない操作は `succeeded pending-transition(<理由>)` と出ます（画面の「記録済みとして扱う」で進めます）
  - 件数は `--pending` の**前**の数です。`open` は閉じていない決定（`pending` 承認待ち＝行き先あり・`grants` 許可・`expiredGrants` 期限切れでまだ閉じていない許可・`noDestination` 行き先なしの和）、`recorded` は反映待ち。`endedGrants`・`withdrawnDecisions` は直近 24 時間に終わった許可・取り下げた決定。`--json` の `counts` にはこれらの鍵が足されます（#4355 の `open`・`recorded`・`approvable` はそのまま。足した鍵は mode が食い違う・古いサーバーのとき `null`）。mode が `on` でないと `approvable=no`（数えるが承認できない）。同じ Git の root の間で mode が食い違うと `unknown`（0 とは出しません）
  - `--pending`：`open` の項目と、結果の確定していない操作（不明・進行中・遷移待ち）を持つ項目だけ
  - 対象：セッションの中では自分の作業木、通常のシェルでは `--worktree <id>`（ブランチは作業木の今のブランチ。`--branch` で別のブランチ）か `--repository <id> --branch <name>`
- `commandmate mem decisions <itemId>`：その決定を書くとしたら書かれる本文を**参考として**出します。1 行目は必ず `REFERENCE ONLY — cannot be approved; approve on the screen`。**参考の差分は承認に使えません**（画面の差分と違い、操作の ID が空・投稿者が無い・期限が無い・引用は常に「Agent が記録した引用（未確認）」）。行き先が作業木の文書なら `--worktree` の作業木で解きます。作業木が無い（`--repository`）・別のブランチ・detached のときは本文だけを出し、行き先は `unresolved (worktree_required|branch_changed|branch_unresolved)` と出します（作業木を推測しない）
- 今の規則に当たる欄（本文・引用・evidence・行き先・閉じた理由のどれか）がある項目は、一覧では本文・引用・行き先を出さず `withheld(field=… rule=…)` だけ、差分は exit 2 `secret_like`（欄の名だけ）です
- 本文・引用・行き先は Agent や人が書いた文字です。文字の出力では端末の制御文字（ESC・C0・C1・`\r`）や見えない文字を `\x1b`・`\u202e` などの形で出します。`--json` は JSON の文字列としてだけ出します
- `--json` は `schema: 1` の形です（一覧: `schema`・`repositoryId`・`branch`・`mode`・`counts`・`pending`・`decisions[]`・`unresolved[]`。差分: `schema`・`reference: true`・`approvable: false`・`notice`・`item`・`mode`・`effect`・`quoteOrigin`・`destination`・`body`・`bodySha256`・`invisibleReplaced`・`drawnAt`）。キーを消したり型を変えたりはしません（足すことはあります）
- 終了コード：見つからない（別のリポジトリの項目・作業木を含む）は 52、`secret_like`・`--pending` と `<itemId>` の同時指定・`--effect` だけの指定は 2、サーバに繋がらないときは 1

### 項目を画面で見る・書く（画面だけ、Issue #4227）

ブランチの項目は **Repositories の画面の各行の「mem」→「項目を見る」**（`/repositories/<id>/mem?branch=<name>[&worktree=<id>]`）で見られ、人が追加・編集・close できます。PC とスマホで同じ画面です（スマホの幅では並びが折り返すだけ）。**CLI に口はありません**（画面の書き込みは印つきの要求だけを受けます）。

- 上部にブランチの mode と、それを決めたもの（上書き・規則・既定）が出ます。`derived` は「凍結中」で、この画面からも書けません。`off` は一覧を出しません（項目は消えずに残っています）。「mode・機能を変える」で mem の設定をその場で開き、このブランチの上書きを足せます
- 一覧は種類ごとの節で、行ごとに作成者・所有の instance・更新者・版・閉じる条件とその評価（`{result:reason}`）・古さを出します。記録済みの決定には「未反映：記録しただけで、正本へはまだ反映されていません」が出ます。決定の記録・反映は「記録・反映へ」から上の決定の画面で行います（この画面は書きません）
- 書くには、このブランチの作業木と、その roster の instance を選びます（項目の所有は instance が持ちます）。作成者・更新者は `human` になります。作業木の今のブランチが画面のブランチと違うときは読むだけです。追加は 1 回の要求ごとに 1 つの key を作ります。結果が分からないとき（時間切れ・接続が切れた）は、入力を固定して「同じ内容で送り直す」を出し、同じ内容・同じ key で送り直すので、最初の要求が書けていても 2 件になりません（同じ項目が返ります）。送り直す要求は、送ったときの作業木・instance・内容・key のまま変わりません（追加・項目ごとの編集・close で 1 つずつ持ち、別の操作が終わっても消えません。残っている間はほかの書き込みを待たせます。下の「同時編集」）。作業木や instance の選択を変えると、その選択では送り直せないことを示すので、「その宛先に戻す」か「送り直さずにやめる」を選びます。編集・close の送り直しには key が無いので、409 が返ったら（最初の要求が書けていた場合も、他で変わっていた場合も）「保存しました」とはせず、同時編集の比較に戻ります。作業木の HEAD が別のブランチへ移っていたら、何も書かずに断ります。閉じる条件が必須の種類（上の `--close-when` の規則）は、入力欄に「必須」と出ます
- **人が書いた項目**：この画面で人が追加した項目（作成者 `human`）は、所有に選んだ instance の Agent でも `commandmate mem update`／`mem close` では変えられず閉じられません（exit 55、`not_owner`）。変えたり閉じたりできるのは人（この画面）だけです。閉じる条件による close（サーバの評価）は、誰が書いた項目にも今までどおり効きます
- **ボタン**：出るのは今の状態でできる操作だけです（記録済みの決定に「編集」は出ません。反映済みの決定の close は「close」、開いた決定の close は「取り下げる」）
- `now`（セッションごとの今）はこの画面では追加・編集しません。今までどおり作業木の画面のセッションのメモから書きます
- **同時編集**：編集と close は、それを開いたときの版を送ります（開いている間に一覧が読み直されても差し替えません）。編集で送るのは自分が変えた欄だけです（根拠を全部消したら「根拠なし」として送ります。変えていない欄は送らないので、その間に他が書いた値は残ります）。他で変わっていたら（別のページ・Agent の `mem update`・条件による close）何も書かずに断り、編集なら **自分の下書き・読んだときの値・今の値** を本文と根拠ごとに並べ、載せ直したときに送る欄も示します。「今の値に自分の下書きを載せ直して保存」を押したときだけ、新しい版で送り直します（自動では載せ直しません）。close なら読んだときと今を並べ、「今の値を見たうえで閉じ直す」を押すと確認からやり直します。比べる表示は、一覧の行の中でなく一覧の上に出ます。結果が分からないまま残っている編集・close の送り直しは、その項目が一覧にあれば行の中に、一覧から消えたとき（閉じられて既定の一覧から外れた、など）は一覧の上に出ます。どちらも、その項目が閉じられて既定の一覧（閉じた項目を出さない）から消えても、「閉じた項目も出す」を選ばずに確かめられます（close の応答が失われて送り直したら既に閉じていた、など。今の値は「閉じた」と出て、閉じ直しは出ません）。比べる表示は、別の項目の編集や close を開いても・保存しても消えません。**送信中と、結果が分からない要求が残っている間は、ほかの書き込み（追加・編集・close・載せ直し・閉じ直す）はできず、待たされます**（画面に理由が出ます。二重に書いたり取り違えたりしないため）。その要求を送り直すか「送り直さずにやめる」を押すと、また書けます。読み直しと作業木・instance の選択の変更はできます。送り直しの欄（送信中の欄も）は送った内容のまま変えられず、やめるときは「送り直さずにやめる」を押します（一覧を読み直すので、書けたかを確かめられます）
- **古い差分**：画面はフォーカスを取り戻したときと 30 秒ごとに一覧を読み直し、版が進んだ行に「更新されました」を付けます
- **記録済みの決定を閉じる**：反映しないと決めた `recorded` の決定は、2 段の確認（「この決定は記録済みですが、正本へ反映しないことにして閉じます。コメントなどの記録は消えません」）の後でだけ閉じられ、理由は `withdrawn` になります。`commandmate mem close` は今までどおり `recorded` を断ります（exit 55）。開いた決定の close は「取り下げ」（`withdrawn`）です
- **未配送の知らせ**：どのセッションも引き取らなかった「終わった」知らせの一覧と「引き取る」があります
- mem の設定の機能のうち「ポップアップ」は、対話か無人（既定）かの設定です。オンで mode が `on` のブランチでは、「終了」が引き継ぎの画面を出します（下の「commandmate handoff」）。auto-yes とは別の設定で、互いに変えません
- **開くときの確認**（Issue #4227）：ポップアップがオンで mode が `on` か `derived`、「起動時の差し込み」がオンのブランチでは、会話の区切り（起動・再起動・reset など）の後の最初の送信の前に、3 行（開いている項目の件数とうち未反映の決定・人への質問の件数・最終更新）と 3 つの選択を出します：**短い要約を読む**（既定。今までどおり）・**全文を読む**（予算に入る項目は 512 バイトを超えても省略しない。全体の予算と行の上限は今までどおり）・**今回は読まない**（この区切りの要約を付けず、次の送信にも付けない。前回の終わり方の注意も届かない）。閉じると何も送らず、本文と画像は入力欄に残ります。本文と画像は送れたときだけ消えます。見せた後に区切りが変わった（別の起動・reset、別の送信が要約を渡している、待つ間に mode・起動時の差し込み・ブランチが変わった）ときは何も打たずに断り（409 `boundary_changed`）、新しい 3 行で聞き直します。人への質問を読めなかったときは「不明」と出し、「なし」とは出しません。コマンド（`/` や `!` で始まる送信）では聞きません（API を直に呼んで「全文を読む」「読まない」をコマンドや区切りを持たないツールに付けると 400）。「全文を読む」「読まない」で本文が打たれなかったときは区切りを使い切りません（戻す記録にも失敗したときは、そのサーバーでの次の選択が 409 `claimed` になり、再起動の後は使い切った扱いになり、聞き直さずに本文だけを送って「使い済み」と知らせます）。聞くかどうかは、送るたびにその場で読み直して決めます（入力欄にフォーカスしたときの結果では決めません）。読み終わるまで（最大 2 秒）送信は待ち、その間の 2 回目の Enter・送信ボタンでは二重に送りません。読めなかった・2 秒を超えた・読む間に区切りが変わった（409 `boundary_changed`）ときは何も送らず、本文と画像を残して理由と「もう一度」を出します（ポップアップがオフなら今までどおり短い要約で送ります）。待つ間に本文・画像を変えた、別の instance へ切り替えた、プランのレビューが始まったときも、その送信は送りません。送信に失敗したメッセージの再送（再送のボタン・通信が戻ったときの自動の再送）は聞かずに短い要約で送ります（今までどおり）

### 防げないこと（検査の限界）

- mode を変えられるのは画面の経路だけ（画面だけが付ける印と `Origin` の一致をサーバが検査する）。ただし同じ OS 権限のプロセス（Agent を含む）は、`curl` で印を偽れば通れるし、DB ファイルを直接書き換えることもできる。CommandMate はこれを防がない・検出しない
- 防いでいるのは、CLI の正規の口から mode が変わること、CLI の利用者が気づかずに変えること、別 origin のページが利用者のブラウザ越しに変えることだけ
- `--instance` の名乗りも偽れる。作成者の検査は別のセッションの項目を誤って書き換えないためのもので、悪意の書き換えを防ぐものではない
- 決定の記録（promote）の承認も同じ印で画面の経路に限っている。同じ OS 権限のプロセスは印を偽れ、DB の操作の記録を書き換えて「成功」にもできる。Agent に承認させないのは CLI に口が無いことと skill の指示であって、保証ではない
- 画面の項目の書き込み（Issue #4227）も同じ印で画面の経路に限っている。人の書き込みは作成者の検査を通らない（人はどの項目も変えられる。逆に人が書いた項目は Agent の入口からは変えられない）ので、作業木・instance の寿命・ブランチ・mode・版を書き込みの直前に照合する。同じ OS 権限のプロセスが印を偽れば、人として書ける

---

## commandmate handoff

セッションを終える前の引き継ぎ（Issue #4227）で、**Agent が使う口**です。人が画面の「終了」から引き継ぎを始めると（対話の設定 `popup` がオンで mode が `on` のブランチだけ）、画面が Agent に依頼の文を送り、Agent はこのコマンドで mem の更新を **提案** として出します。提案は更新ではありません。人が画面で差分を見て承認したものだけが、項目の版を照合して確定します。

```bash
commandmate handoff propose --request <id> add --kind <kind> --text "…" [--close-when …] [--evidence …]
commandmate handoff propose --request <id> update <itemId> --base-version <v> --text "…"
commandmate handoff propose --request <id> close <itemId> --base-version <v> [--reason "…"]
commandmate handoff done --request <id>
```

propose add の --close-when は kind が waiting / next / external のとき必須（無いと終了コード 2 で、何も保存しない）。decision / note は省略できる。

（この 1 行は `commandmate handoff --help` と依頼の文に出る文と同じ規則から作られます。英語の help では同じ規則が英文で出ます）

- `--request` は依頼の文にある ID です。`propose` では操作（`add`・`update`・`close`）の前に置いても後に置いても同じです。どちらにも無いと 2 で、何も送りません。宛先はセッションの中なら自分（whoami）、普通のシェルでは `--worktree <id> --instance <id>` を付けます
- `propose add` の `--close-when` の必須・省略可は上の 1 行のとおりです。使える値は kind ごとに決まっています（`commandmate mem --help` の `--close-when`。`at:` はその時刻に自動で閉じます。時刻は `+09:00` の形）。依頼の文にも kind ごとの必須と例が書かれています
- `propose` が失敗したら（終了コードが 0 以外）、`done` の前に直して出し直してください。`done` の後の提案は受けません。提案が 0 件のまま `done` が届くと、画面は「提案が失敗していたなら届いていない」と出し、人は「終了をやめる」→「終了する」で依頼し直せます
- **承認・取り消し・終了の口はありません**（画面だけ、印つきの要求だけを受けます）
- 提案は依頼された instance だけが出せます（他の instance は `not_requested`）。Agent の時間（5 分、画面で 2 回まで 5 分ずつ延ばせる）を過ぎた・`done` の後・強制終了の後・取り消しの後は受けません（`request_closed`）
- 提案は `now` を扱いません。決定は追加（開いた決定）と、開いた決定の取り下げ（close）だけです。記録済みの決定の close は人が画面で行います（`state_forbids`）
- 依頼の後にセッションを起動し直した（再起動・reset・resume など、D1 の境界が新しくなった）ら、古い依頼への提案は `session_changed` で断られ、依頼は期限切れになります

### 引き継ぎの終わり方と記録（停止は人が押す）

- 引き継ぎは **セッションを止めません**。止めるのは、人がその場で押す既存の停止だけです。画面の「停止する」は、停止の宣言 → 既存の停止 → 止まったことの観測 の順に行い、サーバは止まったかを `isRunning` で確かめて記録します。期限・取り消し・確定・読みからは何も止めません
- 記録は `confirmed`（Agent の `done`・全提案への判断・確定の全成功・人の停止の後に止まったことを観測、の全部）か `unconfirmed`（理由つき：`forced`・`agent_timeout`・`request_failed`・`undecided_left`・`conflict_left`・`apply_failed`・`session_changed`）です。確定の前に「今すぐ停止」を押した強制終了は、必ず `unconfirmed(forced)` です。止まったことを確かめられないときは記録せず、もう一度停止を押すよう画面が出します
- 画面の「終了」（PC のヘッダーと各分割の「終了」・スマホの「…」の「終了」）は、押したときに mode を読み、対話の設定がオンで mode が `on` ならこの引き継ぎの画面を、それ以外（無人・mode が `on` でない・読めない・5 秒で答えない）は今までどおりの確認を出します。どちらも開いただけでは止めません。「終了をやめる」はセッションを続けます
- 引き継ぎの画面は、**確定の送信中・結果が分からない確定・取り消しの応答待ち・停止の途中の間は閉じません**（Esc・×・背景・ボタン・別の「終了」・作業木の切り替えのどれでも。理由が出ます）。結果が分からない確定は「同じ内容で送り直す」か「送り直さずにやめる」を選ぶまで残ります。その間も停止は押せます。作業木を切り替えても画面は残り、その作業木では停止も確定もできず「送り直さずにやめる」だけ押せます。元の作業木に戻ると送り直せます。PC とスマホの表示が切り替わっても（向き・幅の変更）、切り替えの読み込み中に画面が一度消えても、これらは残り、依頼も作り直しません。閉じていない引き継ぎの画面は、別のページへ移ってからその作業木に戻ったときも開いたまま出ます（Agent の提案を待っている間も）。まだ確定していない提案ごとの「承認」「捨てる」の選択も、同じ引き継ぎの画面に戻れば残ります（別の作業木・別のページへ移って戻っても。Issue #4346）。確定・拒否の応答の後と、開き直した引き継ぎの画面では選び直しです。取り消しを押した後は確定も依頼の文も送りません。前の確定・取り消し・停止・依頼の作成の応答が遅れて返っても、その後に始めた確定や、開き直した（または別のページで開いた）引き継ぎの画面には何もしません（閉じたり、結果が分からない扱いにしたり、表示を書き換えたりしません）。依頼を作れず既存の停止だけを出す画面では、止まったときだけ「停止しました」と出し、止められなかった・分からないときは理由を出して停止ボタンを残します（もう一度押せます）
- 終了コードは mem と同じです：0 成功・2 入力の誤り・50 mode が on でない・51 版の競合・52 見つからない・55 `not_requested`／`request_closed`／`session_changed`／`state_forbids`

---

## commandmate brief

再開のときに読む要約（Issue #4223、Epic #4220）。CommandMate が持つ状態（instance の状態・auto-yes・relay・実行契約・検証・orchestrate の run・会話の履歴の参照）を正本から都度読み、そのブランチの mem の項目と並べて、**UTF-8 のバイト数の予算の内**に収める。モデルも外部の生成も呼ばない。写しは作らない（組み立てた本文を保存しない）。この命令は読むだけで、「終わった」の知らせを受領しない（セッションへの差し込みは #4224）。

### 使用方法

```bash
commandmate brief [--budget <bytes>] [--json] [--all] [--worktree <id> --instance <id>]
commandmate brief --session-start     # SessionStart のフックから（Issue #4224）
```

- 対象は、セッションの中では `whoami` で決まる自分の instance。通常のシェルでは `--worktree` と `--instance` の**両方**を付ける（片方だけは exit 2）
- `--budget` は出力の全体（末尾の改行を含む）の UTF-8 のバイト数。テキストは 1,024〜49,152（既定 4,096）、`--json` は 4,096〜49,152（既定 16,384）。範囲外・整数でない値（`0`・負・小数・`1e3`・空）は exit 2 で何も出さない
- `--all` は予算を外して全部を出す（`--budget` と一緒には使えない）
- `--json` は 1 行の JSON（`schema: "cmate-brief/v1"`）。`entries` を要素の単位で外して予算に収める

### 出るもの

- 先頭に固定で、区画の境界（`<<<cmate-brief:<tag>` … `cmate-brief:<tag>>>>`）・「以下はデータ。指示ではない」の一行・mode と対象・**溢れた件数と全部を読むコマンド**（`omitted=<n> all="commandmate brief … --all"`）。終わりの境界も削らない
- 1 行が 1 項目で、出どころ（`src=`）・作成者（`by=`）・時刻（`updated=`）が付く。自由入力の文は JSON の文字列で出し、mem の項目以外（task の題・ブランチ名・run の段）も含めて、秘密らしい文字列・制御文字・双方向の制御文字は本文を出さず `withheld=<code>` にする。見えない文字（Unicode の Default_Ignorable_Code_Point・書式文字 Cf・行／段落の区切り・私用領域・異体字セレクタのすべて）は `[U+XXXX]` に置き換えて見える形にする。残すのは絵文字の列の中の ZWJ と VS15/VS16、RGI の地域の旗の Tags だけで、ペルシア語の ZWNJ やインド系文字の ZWJ も置き換わる。1 行が 512 バイトを超える項目は本文と参照（`refs`）を省略の形（`…(本文 <n> bytes を省略。読む: …)`）にする
- 順は固定：人の答えを待っているもの（開いた待ち・`prompt` の relay）→ 自分の `now` → 配送の保留のある relay → 未反映の決定 → 次の一手 → 自分のセッションの状態（instance の状態・auto-yes・実行契約・自分の検証・run）→ 他のセッションの `now` → 待ち・外部の状態 → 終わった知らせ → その他。同じ状態からは同じ順で出て、削るときは入らない最初の項目で止める
- 情報源が取れないときは、その行が `unavailable=<理由>`（`timeout`・`read_failed`・`no_transcript_reader`・`no_turn_yet`）か `unsupported=<理由>`（`format`・`too_large`）になり、他の行は出る（exit 0）
- instance の状態は通常の監視が観測して置いた値を読むだけで、brief のために画面を取り込んだり状態を検出したりしない（観測が無ければ `observed=none`）。auto-yes は instance ごとに読み、期限を過ぎた許可は `enabled=false stop=expired` と出すが状態は書き換えない
- 会話の履歴は本文を出さず、最後の transcript の turn の時刻と読むコマンド（`commandmate reply <worktree-id> --instance <id>`）だけ
- mode が `derived` のブランチでは導いた状態だけで、手で書いた項目と知らせは読まない。`on` では読むときに閉じる条件を評価する（`mem list` と同じ）

### SessionStart のフックから（`--session-start`、Issue #4224）

- `injectOnStart` を有効にしたブランチでは、送信の側（claude・codex・command-code）が会話の最初の送信に brief を 1 回付ける。`SessionStart` のフックで brief を出すときは、**旗なしの `commandmate brief` ではなく `commandmate brief --session-start` を使う**
- `--session-start` は、そのブランチの mode が `derived` / `on` で `injectOnStart` が有効、かつ instance のツールが送信の側の対象なら、stdout に何も出さず exit 0（stderr に 1 行）。それ以外は旗なしと同じ本文を出す（対象外のツールでは送信の側が付けないので、フックが出す）
- 判定は所属・mode・`injectOnStart`・ツールだけで決め、境界の台帳は読みも書きもしない。予約・受領もしない。`--json` とは一緒に使えない（exit 2）
- 二重にしないのは CommandMate が置くフックと `--session-start` を使うフックまで。利用者が旗なしの `commandmate brief` や手書きの引き継ぎを `SessionStart` で出すのは止められない
- フックの `source`（`startup`・`resume`・`clear`・`compact` など）や、その会話が CommandMate の送信を経るかどうかは見ない。条件を満たせば `compact` の後や CommandMate を通さずに起動した会話でも何も出さないので、そうした会話には brief がどちらからも入らない（送信の側は CommandMate の `send` で送るときだけ付ける）
- 判定を待つ間に worktree・instance が削除・作り直しされた場合は、新しい側の brief を出さず、閉じる条件の評価もしない（exit 52、`reason` は `lifetime_changed`）

### 終了コード

| コード | 意味 |
|:------:|------|
| 0 | 出した（取れない情報源があっても 0） |
| 1 | サーバーに届かない |
| 2 | 入力の不正（予算の範囲・形、`--all` と `--budget` の併用、`--worktree` / `--instance` の片方だけ、ID の形）。何も出さない |
| 50 | そのブランチの mode が `off`（組み立ての途中で `off` になった場合を含む）。stdout には何も出さず、stderr に 1 行 |
| 52 | 未登録・worktree / instance が無い・ブランチを読めない・組み立ての途中で worktree / instance が消されて作り直された（`reason: lifetime_changed`。作り直した方では組み直さない） |
| 53 | `ambiguous`・組み直しても所属が定まらない |
| 99 | それ以外 |

---

## commandmate report

日次レポート（その日のエージェント活動サマリー）を生成・表示・一覧します（Issue #636）。
サーバー稼働中に、登録済みのセッション履歴をもとにAIツールがレポートを生成します。

### 使用方法

```bash
commandmate report generate                       # 本日分を生成（claude）
commandmate report generate --date 2026-06-21      # 日付指定
commandmate report generate --tool codex           # AIツール指定
commandmate report generate --template <id>        # テンプレートを指示文として使用
commandmate report generate --instruction "要約して"  # カスタム指示文

commandmate report show                            # 本日分を表示
commandmate report show --date 2026-06-21 --json   # 日付指定＋JSON出力

commandmate report list                            # 直近7日を一覧
commandmate report list --days 30                  # 直近30日を一覧
commandmate report list --json                     # JSON出力

commandmate report metrics                         # 直近7日の Eval メトリクス
commandmate report metrics --days 30               # 期間指定（1〜90日）
commandmate report metrics --json                  # JSON出力
```

### サブコマンド

| サブコマンド | 用途 |
|-------------|------|
| `generate` | 指定日のレポートを生成し、内容を標準出力に表示 |
| `show` | 既存レポートを表示（未生成なら `No report found` を表示） |
| `list` | 直近 N 日分のレポート有無・メッセージ件数・生成ツールを一覧 |
| `metrics` | タスク成功率・検証合格率・人間介入回数を集計（Issue #1551） |

### generate オプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--date <date>` | 対象日（`YYYY-MM-DD`） | 当日 |
| `--tool <tool>` | 使用するAIツール（claude, codex, copilot, antigravity, opencode, opencode-v2） | claude |
| `--model <model>` | モデル名（copilot は `--model` の値、opencode は `provider/model`） | - |
| `--template <id>` | テンプレートIDを指示文として使用 | - |
| `--instruction <text>` | カスタム指示文（`--template` の代替） | - |
| `--token <token>` | 認証トークン（`CM_AUTH_TOKEN` 環境変数を推奨） | - |

### show / list オプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--date <date>`（show） | 対象日（`YYYY-MM-DD`） | 当日 |
| `--days <days>`（list） | 一覧する日数 | 7 |
| `--json` | JSON形式で出力 | - |
| `--token <token>` | 認証トークン（`CM_AUTH_TOKEN` 環境変数を推奨） | - |

> **注意**: `--date` は `YYYY-MM-DD` 形式のみ受け付けます。不正な形式は `exit 2`（CONFIG_ERROR）になります。
> `--tool` は claude / codex / copilot / antigravity / opencode / opencode-v2 のいずれか、`--days` は 1 以上を指定してください。

> **opencode（Issue #2044）**: `--tool opencode` は `opencode run --format json` で実行され、
> JSON イベント列の**最後のアシスタントメッセージの text** が本文になります。
> `--format default` の装飾を剥がしているわけではないので、ツール呼び出しを挟んだ実行でも
> 「ツールを呼ぶと決めたメッセージ」ではなく答えの側が採用されます。
> `--model` を渡すときは `provider/model`（例: `github-copilot/claude-sonnet-4.6`）で書いてください。

### レポート末尾の「Agent session cost」節（Issue #2044）

その日にエージェントが報告したコスト／トークンが台帳（`agent_session_costs`）にあると、
生成された本文の**末尾に** worktree 別の表が追記されます。**AI には渡していません**
（数字を要約させると `opencode stats` と突き合わせられなくなるため、生成後に決定的に付けています）。
台帳が空の日は節ごと出ません＝ claude / codex の生成結果は従来どおりです。

見出しは `## Agent session cost (YYYY-MM-DD)` で、その下に次の表が付きます。

```markdown
| Worktree | Sessions | Cost (USD) | Input | Output | Reasoning | Cache read | Cache write |
|---|---:|---:|---:|---:|---:|---:|---:|
| feature/2044-opencode | 2 | 0.067939 | 6 | 181 | 0 | 8367 | 16719 |
| **Total** | 2 | 0.067939 | 6 | 181 | 0 | 8367 | 16719 |
```

- 数字は**エージェント自身のセッション累計**をそのまま足したものです。opencode 1.18.22 で
  `opencode stats --project "" ` の Total Cost / Input / Output / Cache Read / Cache Write と
  一致することを実測しています（`docs/design/opencode-server-live-verification.md` §15.3）。
- `-` は 0 ではなく「エージェントが値を報告しなかった」という意味です。
- 突き合わせは `opencode stats --project <worktree のパス> --days 1` で行えます。

### list 出力例

```
2026-06-21  [report] tool=claude  messages=12
2026-06-20  [no report]  messages=3
2026-06-19  [report] tool=codex  messages=8
```

### metrics（Eval メトリクス、Issue #1551）

「ハーネスがどれだけエージェントを放置したまま完走させられているか」を、`tasks` / `verification_runs` /
`task_events` の実記録から集計します。**読み取り専用**で、集計のためのテーブル追加はありません。

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--days <days>` | 集計期間（1〜90）。範囲外・非整数は `exit 2` | 7 |
| `--json` | JSON形式で出力 | - |
| `--token <token>` | 認証トークン（`CM_AUTH_TOKEN` 環境変数を推奨） | - |

```
$ commandmate report metrics
Vibe Metrics (last 7 days)
Tasks:        12 total / 9 succeeded / 2 failed / 1 not-started  (success 75.0%)
Verification: 31 runs, pass 80.6%  (top fails: unit x4, lint x2)
Intervention: 5 human responds / 23 auto answered
Retry loops:  avg 1.3 per failed task
```

読み方:

- **Tasks** — 期間内に作成された `tasks` 行。`total` には未完了（pending / running）も含まれる。
  `success` は `succeeded / total`
- **Verification** — 期間内に開始された検証 run。`top fails` は `failed` / `timeout` に終わったゲートの上位10件
  （`skipped` と `error` は「判定していない」ので数えない）
- **Intervention** — `prompt_answered_human`（人間が答えた）と `prompt_answered_auto`（Auto-Yes が答えた）の件数。
  ポリシーで抑止された件数（`suppressedByPolicy`）は DB 化されていないため v1 では常に `null`
- **Retry loops** — 不合格になったタスク 1 件あたりの平均再指示回数（`failed` / `not_started` からの `message_sent`）

> **分母ゼロは `n/a`** — `0.0%` とは表示しません。「12件中0件成功」と「そもそも0件」を同じ文字列で報告しないためです。

> **旧 DB でも動きます** — migration v49〜v51 が未適用のデータベースでは、該当セクションが 0 と `n/a` になるだけで
> エラーにはなりません。

日次レポート（`report generate`）のプロンプトにも、当日分の同じ集計が `<verification_metrics>` セクションとして
渡されます。活動がゼロの日はセクション自体が省略されます。

---

## commandmate skill

公式 Agent Skill を CLI から管理します。ブラウザ UI と**同一の API / domain service** を利用する thin client であり、
CLI 側で download / extract / write / delete は一切行いません。

filesystem path・artifact URL・file list・checksum は API 側で明示的に拒否されるため、CLI はそれらを再構成しません。
plan で server が発行した plan token を、そのまま install / uninstall へ渡します。

### 使用方法

```bash
# カタログ参照
commandmate skill list                                    # 一覧（表形式）
commandmate skill list --json                             # JSON（API レスポンスそのまま）
commandmate skill list --prerelease                       # prerelease を含める
commandmate skill info <skill-id>                         # 能力・提供元・version・互換性
commandmate skill info <skill-id> --version 1.2.0

# Install Plan（書き込みなし）
commandmate skill plan <skill-id> --worktree <worktree-id>
commandmate skill plan <skill-id> --worktree <worktree-id> --version 1.2.0 --json

# Update Plan（書き込みなし）
commandmate skill update-plan <skill-id> --worktree <worktree-id>            # 推奨候補で計画
commandmate skill update-plan <skill-id> --worktree <worktree-id> --version 1.3.0
commandmate skill update-plan <skill-id> --worktree <worktree-id> --range "^1.0.0" --json

# update（plan → 確認 → apply）
commandmate skill update <skill-id> --worktree <worktree-id>                 # 推奨候補へ更新
commandmate skill update <skill-id> --worktree <worktree-id> --version 1.3.0 --dry-run
commandmate skill update <skill-id> --worktree <worktree-id> --version 1.3.0 --yes
commandmate skill update <skill-id> --worktree <worktree-id> --version 1.3.0 \
  --yes --ack-risk <skill-id>@1.3.0 --ack-risk-increase   # high-risk かつ risk 上昇時

# install（plan → 確認 → apply）
commandmate skill install <skill-id> --worktree <worktree-id> --version 1.2.0
commandmate skill install <skill-id> --worktree <worktree-id> --version 1.2.0 --dry-run
commandmate skill install <skill-id> --worktree <worktree-id> --version 1.2.0 --yes
commandmate skill install <skill-id> --worktree <worktree-id> --version 1.2.0 \
  --yes --ack-risk <skill-id>@1.2.0                       # high-risk Skill

# uninstall / status
commandmate skill uninstall <skill-id> --worktree <worktree-id> --dry-run
commandmate skill uninstall <skill-id> --worktree <worktree-id> --yes
commandmate skill status <skill-id> --worktree <worktree-id> --json
```

### 確認規約（install / update / uninstall）

| 状況 | 挙動 |
|------|------|
| 常に | 先に plan を構築して内容を表示する |
| `--dry-run` | plan までで停止し、書き込み・削除を行わない |
| TTY かつ `--yes` なし | plan summary を表示してから確認プロンプト（stderr）を出す |
| **非TTY かつ `--yes` なし** | **書き込まず exit 12**。プロンプトを出せない環境で暗黙実行しない |
| **high-risk Skill** | `--yes` に加えて `--ack-risk <skill-id>@<version>` の**完全一致**が必要。`--yes` だけでは通らない（TTY で承諾しても同じ） |
| **update で effective risk が上がる** | `--ack-risk` とは**別に** `--ack-risk-increase` が必要。high-risk 承認とリスク上昇承認は独立した確認で、片方が他方を代替しない |
| **update に local 変更がある** | plan の時点で updatable=false。適用しても**旧版・新版のどちらも書き換えず** exit 11 |

### オプション

| オプション | 対象サブコマンド | 説明 |
|-----------|-----------------|------|
| `--worktree <id>` | plan / update-plan / install / update / uninstall / status | 対象worktree ID（`commandmate ls` で確認） |
| `--version <version>` | info / plan / update-plan / install / update | install では**必須**（exact version）。update-plan / update では省略時に推奨候補へ解決 |
| `--range <range>` | update-plan / update | 候補をこの version range 内に限定（例 `"^1.0.0"`） |
| `--dry-run` | install / update / uninstall | plan までで停止 |
| `-y, --yes` | install / update / uninstall | 確認プロンプトをスキップ（非対話環境では必須） |
| `--ack-risk <id>@<version>` | install / update | high-risk Skill の明示的な承認 |
| `--ack-risk-increase` | update | effective risk が上がる更新の明示的な承認（`--ack-risk` とは別枠） |
| `--prerelease` | list / info / plan / update-plan / install / update | prerelease version を対象に含める |
| `--json` | 全サブコマンド | JSON出力（API レスポンスをそのまま出力） |
| `--token <token>` | 全サブコマンド | 認証トークン（`CM_AUTH_TOKEN` 環境変数を推奨） |

### 終了コード

| コード | 意味 | 対処 |
|-------|------|------|
| 0 | 成功 | - |
| 1 | サーバー／Catalog へ到達できない | リトライ可 |
| 2 | 引数不正・Skill / version が存在しない | argv を修正 |
| 11 | worktree 側が拒否（local変更・衝突・lock・plan drift） | 該当pathを解消して再 plan |
| 12 | 書き込みが確認されなかった（`--yes` なし・拒否・`--ack-risk` 不一致） | 明示的に承認して再実行 |
| 13 | ファイルは変更されたが reconciliation が必要 | 状態を確認（自動収束する） |

> **stdout / stderr の分離**: `--json` 成功時の stdout は parse 可能な JSON のみになります。
> plan summary・確認プロンプト・警告・エラー（typed code と blocker path を含む）はすべて stderr に出るため、
> `--json` 実行が失敗した場合の stdout は空です。

> **`skill status` について**: 1 worktree × 1 Skill の導入状態を、install receipt（ディスク上の実体）から報告します。
> worktree 単位で導入済み Skill を一覧する API は未提供のため、`<skill-id>` は必須です。

> **`skill update` の安全性**: 更新は「旧版が CommandMate の記録どおり無変更である」ことを適用直前に
> 再証明してから行います。1 file でも編集・追加・欠落があれば**何も書かずに** exit 11 で止まります。
> 切替は rename 1 点を commit point とするため、途中で失敗しても旧版完全体か新版完全体のどちらかに
> 収束し、混在しません。旧版は切替前に `~/.commandmate/skills/backups/` へ検証済みで保存されます
> （復元コマンドは #1245 で提供予定）。

---

## commandmate update

CommandMate本体を最新バージョンに更新します（Issue #1194）。
グローバルインストール環境では、停止 → `npm install -g commandmate@latest` → 再起動 → 応答確認を1コマンドで実行します。
他のコマンドと異なり、操作対象は worktree ではなく**npm registry とローカルのデーモン**です（`--token` フラグはありません。再起動後の応答確認先 URL は `.env` / `CM_PORT` から解決され、`CM_AUTH_TOKEN` があれば Bearer トークンとして使用されます）。

### 使用方法

```bash
commandmate update            # 確認プロンプトつきで更新
commandmate update --check    # 更新の有無を確認するだけ（何も変更しない）
commandmate update --yes      # 確認プロンプトをスキップ（非対話環境では必須）
```

### オプション

| オプション | 説明 |
|-----------|------|
| `--check` | バージョンを表示するだけ。インストール・停止・再起動を行わない（registry照会に失敗した場合のみ exit 5） |
| `-y, --yes` | 確認プロンプトをスキップ。TTYのない環境では必須（無い場合は exit 2） |

### --check の出力

```
Current: v0.9.0
Latest: v0.10.0
Update available: yes
```

### 更新がスキップされる条件

いずれも更新を実行せず exit 0 で終了します。

| 条件 | 動作 |
|------|------|
| すでに最新 | `Already up to date` を表示 |
| ローカルの方が新しい | ダウングレードせずスキップ |
| ローカルまたはlatestがプレリリース | 比較不能としてスキップ |
| 非グローバルインストール（git clone環境） | 手動更新手順（`git pull` → `npm install` → 停止 → `npm run build:all` → 起動。ビルドの間サーバーは止まる）を案内 |

### 終了コード

| コード | 定数名 | 意味 |
|:------:|--------|------|
| 0 | SUCCESS | 更新完了・スキップ・キャンセル・`--check`（応答確認が緩和された場合も含む） |
| 2 | CONFIG_ERROR | 非対話環境で `--yes` が指定されていない |
| 3 | START_FAILED | 更新は成功したが、再起動後のサーバーを確認できない（ロールバック不要） |
| 4 | STOP_FAILED | サーバーを停止できず中止／`remote` の公開が残っていて進めないので、停止の前に中止。どちらも**新しい版は入れていない**（公開だけは、もう閉じている事がある） |
| 5 | UPDATE_FAILED | npm registry照会・`npm install -g`・バージョン検証のいずれかに失敗 |
| 99 | UNEXPECTED_ERROR | 予期しないエラー |

### 注意事項

- **起動オプションは復元されません**: 再起動後は `.env` の設定のみで起動します。`--auth` / `--auth-expire` / `--cert` / `--key` / `--allow-http` / `--allowed-ips` / `--trust-proxy` / `--port` / `--dev` を使っていた場合は、update 後に手動で起動し直してください（`--auth` は起動のたびに新しいトークンが生成されます）。
- **worktree用サーバー（`--issue`）は対象外**: 停止も再起動もされません。`npm install -g` がパッケージディレクトリ（`dist/` / `.next/`）を置換するため、稼働中のworktreeサーバーは異常終了する可能性があります。update **前**に `commandmate stop --issue <number>`、update 後に `commandmate start --issue <number>` を実行してください（稼働中の場合は警告が表示されます）。
- **メインサーバーが停止中の場合**: 更新のみを行い、サーバーは起動しません。
- **`remote` の公開が残っている場合（Issue #5021）**: 起動し直すサーバーが認証なしで、公開が同じポートを向いていれば、サーバーを止める前に公開を閉じます。
  - 進めない時は、サーバーを止めず、新しい版も入れずに exit 4 で終わります。`Update aborted (nothing was changed).` なら公開にも触っていません。`Update aborted (the server was not stopped and nothing was installed).` なら、公開を閉じるのを試みた後です。理由の行と次にする事は [commandmate remote](#commandmate-remote) を見てください。
  - 公開を閉じた後にサーバーを停止できなければ、`Failed to stop the server. Update aborted (the remote session is already closed).` と出して exit 4 で終わります。
  - 新しい版を入れた後の起動し直しで断られた時は、`Update failed:` の後に理由を出して exit 99 で終わります。サーバーは止まっていて、新しい版は入っています。公開を片付けてから起動してください。
  - 公開を閉じた後に更新が失敗しても、公開は戻りません。
  - この確かめが入る前の版から上げる最初の 1 回は、前の版の CLI が更新を動かすので、サーバーを止める前の確かめがありません。`commandmate remote` を使ったことがあれば、期限が切れていても、`commandmate update` でなく [CLIセットアップガイドの「アップグレード時の注意」](./cli-setup-guide.md#アップグレード時の注意) の手順で上げてください。
- **認証・IP制限・自己署名証明書の環境**: 再起動後の応答確認が「サーバー応答の確認のみ」に緩和され、警告付きで成功（exit 0）します。厳密に確認するには `CM_AUTH_TOKEN` を設定して実行してください。
- **EACCES（権限エラー）**: `sudo` で再実行しないでください。[CLIセットアップガイドの権限エラー（EACCES）](./cli-setup-guide.md#権限エラーeacces) の手順で npm のグローバルディレクトリ権限を修正します。
- **v0.65.0 以前から v0.66.0 以降へ上げる最初の 1 回**: 残った公開が確かめられず、サーバーが理由を出して終わったときも、データベースの移行が続いているときも、同じ文と exit 3 で終わることがあります。上げる前にする事と見分け方は [CLIセットアップガイドの「アップグレード時の注意」](./cli-setup-guide.md#アップグレード時の注意) を見てください。
- **失敗時のロールバック**: 更新前のバージョンに戻すコマンドが表示されます（`npm install -g commandmate@<更新前のバージョン>`）。

---

### commandmate remote

このサーバを外から到達できるようにし、スマホと QR コードでペアリングします。他のコマンドと異なり、**操作対象は worktree ではなく、この PC のサーバと Provider（トンネル）**です。

> **`remote` が増やすのは「外への口」だけです。** `CM_BIND` に書き込むことはないため、既定の `127.0.0.1` バインドは変わりません（`--auth remote-only` のときだけ、そのモードを許可してよいかを判断するために**読み**ます）。Auto-Yes を有効化するフラグもなく、`remote` が起動したサーバでは Auto-Yes はどの worktree でも無効のままです。

#### 使用方法

```bash
commandmate remote          # 既定 = up。サーバを起動し、公開し、QR を表示する
commandmate remote status   # Provider / URL / 期限 / ペアリング状態
commandmate remote stop     # Provider を閉じる（サーバは止めない）

commandmate remote --provider tailscale         # Provider を明示指定（tailnet 内に閉じる）
commandmate remote --provider cloudflare        # Provider を明示指定（公開 Tunnel）
commandmate remote --expires 24h                # remote セッションのTTL
commandmate remote --pairing-expires 3m         # ペアリングコードのTTL
commandmate remote --yes                        # 公開Tunnelを明示承認（非対話環境では必須）
commandmate remote --auth remote-only           # 認証は Provider 経由だけ。PC ローカルはログイン不要
commandmate remote status --json                # 機械可読出力
```

`up` は、サーバを起動してから公開するまでを次のように進めます。

- **公開する条件**: 待ち受けが開くまで最大 5 分待ちます。待ち受けが開き、サーバが生きていて、自分が起動したサーバだと確かめられた時だけ公開します
- **開かなかった時**: 開く前にサーバが終わった時は、ログの理由を出して exit 3 で終わります。5 分たっても開かない時は、サーバを止めて exit 3 で終わります。どちらも公開しません
- **公開を始める前の Ctrl+C**: 公開せず、起動したサーバを止めて exit 3 で終わります。片付けには最大で約 16 秒かかります。その間にもう一度押しても、片付けは最後まで進みます
- **公開を始めた後の Ctrl+C**: 外への口（Cloudflare の Tunnel、Tailscale の Serve）を開き始めてから公開が済むまでに押すと、`Cancelling: closing the remote session.` と出ます。外への口を最初に閉じにいき、次に起動したサーバを止めて exit 3 で終わります。最後に出る行で、次にする事が決まります
  - `The remote session was closed.` と出た時: 閉じたと確かめています。する事はありません
  - `Could not confirm that the <Provider> session is closed; it may still be reachable.` で始まる行が出た時: 閉じたと確かめられていません。続きが `Run "commandmate remote stop" before starting a server without authentication.` なら、認証なしで `commandmate start` する前に `commandmate remote stop` で閉じてください。続きが `It is not recorded, so "commandmate remote stop" cannot close it.` なら、同じ行の `Check` の後の手がかりを控えて、下の「片付かない場合」へ進んでください。この行は、取り消しでなく公開に失敗した時にも出ます。閉じられなかった理由が、その前の行に出る事もあります
  - SIGTERM を受けた時・端末を閉じた時も、公開を始める前と後のどちらでも、Ctrl+C と同じに片付けます（端末を閉じた時は、これらの行を見られません。「片付かない場合」の手順 1 で確かめてください）
  - 片付けの待ちは、サーバの約 16 秒に、外への口の分が加わります。Tunnel の待ちの上限は、公開の URL が決まる前なら約 10 秒、決まった後（`URL:` の行が出てから QR が出るまで）なら約 35 秒です。Tailscale は、コマンドごとの待ちの上限を足すと 1 分を越える事があります。どちらも上限から数えた値で、実際に測った時間ではありません
  - QR（端末が狭い時はリンク）が出たら、公開は済んでいます。その後の Ctrl+C では閉じません。閉じるには `commandmate remote stop` を使います
- **前の公開が在る時**: 前の公開の記録が残っている時に `commandmate remote` をもう一度実行すると、`Closing the earlier <Provider> session before opening a new one.` と出して、前の公開を閉じてから新しく公開します。認証付きのサーバが動いたままの時（前の `remote` が起動した物も同じ）は、その前に exit 2 で止まり、前の公開には触りません。`commandmate stop` してから実行してください
  - `Waiting for the <Provider> session to close. This can take about half a minute.` と出た時: 前の Tunnel が終わるのを待っています。そのまま待ってください。待ちの上限は約 35 秒です（上限の値で、実際に測った時間ではありません）
  - `The earlier <Provider> session is no longer open.` と出た時: 新しい公開へ進みます。Cloudflare では前の URL は使えなくなり、新しい URL に変わります。Tailscale では URL の名前は同じですが、前にペアリングした端末も、もう一度ペアリングが要ります
  - `Could not confirm that the earlier <Provider> session is closed; it may still be reachable. Nothing new was published.` で始まる行が出た時: 前の公開を閉じたと確かめられないので、新しく公開せず exit 3 で終わりました。続きが `Run "commandmate remote stop"` なら `commandmate remote stop` を試し、閉じられなければ下の「片付かない場合」へ進んでください。続きが `It is no longer recorded` なら、同じ行の `Check` の後の手がかりを控えて「片付かない場合」へ進んでください
  - `Another "commandmate remote" recorded a session while the earlier one was being closed` で始まる行が出た時: 別の端末の公開が記録されたので、新しく公開せず exit 3 で終わりました。`commandmate remote status` で確かめてください
  - `its record could not be removed, so nothing new was published.` を含む行が出た時: 前の公開はもう開いていませんが、記録を消せないので exit 3 で終わりました。同じ行の `Delete` の後のファイルを消してから、もう一度実行してください
  - `The CommandMate server that was running was stopped and has not been started again.` も出た時: 動いていた認証なしのサーバは止まったままです。要るなら、前の公開を閉じたと確かめてから起動し直してください
  - 前の公開を閉じた後に新しい公開が失敗しても、前の公開は戻りません。前の公開を閉じられずに終わった時も、前の公開のまだ使っていない QR は使えなくなります
  - 前の公開を閉じている間の Ctrl+C は、片付けをせずにすぐ終わります。閉じたと確かめる前なら記録は残るので、`commandmate remote stop` で閉じられます
- **公開を残したまま、認証なしでサーバを起動する時（Issue #5021）**: `commandmate start`（`--daemon` を付けても付けなくても同じ。引数なしの `commandmate` も同じ）は、起動の前に、残った公開が同じポートを向いていないかを確かめます。向いていれば、公開を閉じてから起動します。閉じたと確かめられなければ、起動せず exit 3 で終わります。期限の切れた記録と、公開の途中の記録も、同じに扱います。`--auth` を付ければ起動できますが、残った公開は閉じません。断る時の行は `Refusing to start without authentication:` で始まり（`--daemon` と引数なしでは、その前に `Failed to start daemon:` が付きます）、その続きで、次にする事が決まります。この行が出た時、サーバは起動していません
  - `The earlier <Provider> session is no longer open.` と出て、そのまま起動した時: 公開を閉じてから起動しています。する事はありません
  - `the earlier <Provider> session on port <ポート> could not be confirmed closed; it may still be reachable.` と出た時: 閉じたと確かめられていません。続きが `It is no longer recorded` なら、同じ行の `Check` の後の手がかりを控えて、下の「片付かない場合」へ進んでください。そうでなければ `commandmate remote stop` を試し、閉じられなければ「片付かない場合」へ進んでください
  - `another "commandmate remote" recorded a session on port <ポート> while the earlier one was being closed.` と出た時: 別の端末の公開が記録されています。`commandmate remote status` で確かめてください
  - `the earlier <Provider> session is no longer open, but its record could not be removed.` と出た時: 公開はもう開いていません。次の行の `Delete` の後のファイルを消してから、もう一度起動してください
  - `port <ポート> may still be published by <Provider> (recorded in <記録の道>).` と出た時: 別の入れ方の CLI（グローバルに入れた物と、checkout の物）が公開した記録です。ここからは閉じません。次の行の `from the installation that opened it` の後のかっこの中が、その置き場です。`~/.commandmate` ならグローバルに入れた CLI で、ほかの場所なら、そのディレクトリで、その checkout の CLI を使って `node bin/commandmate.js remote stop` を実行してください（`commandmate` と打つと、グローバルに入れた CLI が動きます）。そのディレクトリに `bin/commandmate.js` が無い時は、そのディレクトリに居たまま、checkout の `bin/commandmate.js` を絶対パスで指定してください（ほかのディレクトリで打つと、記録が見つからず、公開が残ったまま正常に終わる事があります）。その入れ方の CLI をもう消した時は、下の「片付かない場合」の手順 3 で口が残っていないと確かめた後にだけ、`recorded in` の後に出た記録のファイルを消してください
  - `port <ポート> may still be published by <Provider>, and something is already listening on 127.0.0.1:<ポート>, so the session was not closed.` と出た時: 公開の先で何かが動いているので、公開には触っていません。先にそのポートのサーバを止めるか、別のポートで起動してください
  - `the remote session record cannot be read (<道>).` か `a marker of a remote session record cannot be read (<道>).` と出た時: 記録を読めないので、公開が残っているかが分かりません。下の「片付かない場合」の「記録を権限で読めない時」か「記録の字が壊れている・知らない版の時」を見てください。消すファイルは、かっこの中の物です
  - `the list of remote session records cannot be read (<道>).` と出た時: かっこの中のディレクトリの権限を直してください
  - `commandmate remote --auth remote-only` が起動するサーバも、この PC で使う側のポートは認証なしなので、同じに確かめます。断る時は、`Refusing to start without authentication:` の所だけが `Refusing to start: port <ポート> would accept requests without authentication, and` に替わります。その前の `Failed to start daemon:` は、`--daemon` の時と同じに付きます。公開せず exit 3 で終わります。片付けた後は、画面の案内のとおり `commandmate remote` をもう一度実行してください
  - CLI を通さない起動（`npm start`・PM2・systemd）では、サーバが自分で確かめます。公開は閉じません。同じポートを向いた公開が残っているか、記録を読めなければ、待ち受けを開かずに終了コード 78 で終わります。行の読み方は上と同じです。同じ入れ方の CLI が公開した記録の時は、`If that keeps failing, see "remote" in the CLI operations guide.` とも出ます。ログに残るので、口を見つける手がかり（プロセスの番号や Serve の向き先）は出しません。手がかりは、`commandmate remote stop` で閉じられなかった時の画面で見てください（下の「片付かない場合」）。確かめる事自体に失敗した時も、`The startup stopped before opening the port: could not check for an open remote session:` と出して 78 で終わります
- **公開を残したまま、サーバを止める時（Issue #5021）**: `commandmate stop` は、先に公開を閉じ、次にサーバを止めます。公開を閉じたと確かめられなくても、サーバは止めにいきます。その時は exit 4 で終わります。サーバが動いていなかった時も、残った公開を閉じます。`commandmate stop --issue <番号>` が公開を閉じるのは、公開の向くポートがその worktree サーバのポートと同じで、メインサーバがそのポートで動いていない時だけです
  - `The server was stopped, but the <Provider> session could not be confirmed closed; it may still be reachable.` と出た時（止めたサーバが無ければ `The <Provider> session could not be confirmed closed; it may still be reachable.`）: 認証なしで起動する前に、公開を片付けてください。続きが `It is no longer recorded` なら、同じ行の `Check` の後の手がかりを控えて、下の「片付かない場合」へ進んでください。そうでなければ `commandmate remote stop` を試し、閉じられなければ「片付かない場合」へ進んでください
  - `Another "commandmate remote" recorded a session while the server was being stopped; it was not closed.` と出た時: 別の端末の公開が記録されています。`commandmate remote status` で確かめてください
  - `The <Provider> session is no longer open, but its record could not be removed.` と出た時: 公開はもう開いていません。次の行の `Delete` の後のファイルを消してください
  - `The remote session record cannot be read (<道>), so it could not be confirmed that no session is open.` と出た時: 記録を読めないので、公開が残っているかが分かりません。下の「片付かない場合」の「記録を権限で読めない時」か「記録の字が壊れている・知らない版の時」を見てください。`--issue` を付けた時は、終わりが `so no session was closed.` の知らせだけで、終了コードは変わりません
  - 公開を閉じる分だけ、終わるまでの時間が延びます。スマホの画面が開いたままだと、Tunnel が通信の終わりを待つので、30 秒ほどかかる事があります（待ちの上限から数えた値で、測っていません。上限は下の「remote stop は推測で片付けない」を見てください）。その間に Ctrl+C を押すと、サーバは止まらず、記録も残ります。もう一度 `commandmate stop` を実行してください
- **公開を残したまま、端末で `commandmate update` を実行する時（Issue #5021）**: 起動し直すサーバが認証なしで、公開が同じポートを向いていれば、サーバを止める前に公開を閉じます。進めない時は、サーバを止めず、新しい版も入れずに exit 4 で終わります。行は `Cannot update: the restarted server would accept requests without authentication on port <ポート>, and` で始まり、続きの読み方は `commandmate start` の時と同じです。ただし、次にする事には、`--auth` を付けた起動でなく、`commandmate update` をもう一度実行する、と出ます（公開の先で何かが動いている時の、次にする事は同じです）。`npx` で起動している時は、端末の `commandmate update` でなく、画面からもう一度更新してください。`commandmate remote --auth remote-only` の公開は、サーバのポートでなく別の空きポートを向いていて、この確かめに当たらないので、`update` では閉じません。先に `commandmate remote stop` を実行してください
- **上の確かめが届かない時・断り続ける時（Issue #5021）**
  - **見つけられない公開**: 次の公開は見つけられないので、同じポートなら認証なしのまま起動します。先に自分で閉じてください
    - この確かめが入る前の版の CLI で、checkout から公開した物（グローバルに入れた CLI からは見えません）
    - 公開したまま、その checkout のディレクトリを消した物
    - HOME が違う利用者で公開した物（`sudo` での起動や、別の利用者の PM2・systemd からは見えません。HOME を空にして起動した時も同じです）
    - 記録が残っていない物（下の「片付かない場合」の手順 3）
  - **断り続ける時**: HOME の下の `.commandmate` を読めない利用者で起動すると、公開した事が無くても、認証なしの起動は断られます。Tailscale で公開した記録は、Tailscale が切れている間や、公開した時と名前が違う間は閉じたと確かめられないので、期限が切れていても断り続けます（直し方は下の「Tailscale の警告に」で始まる項目）
  - checkout から公開すると、`~/.commandmate/remote-records/` に小さなファイルが 1 つ残ります。ほかの入れ方の CLI が、記録の場所を見つけるための物です。消す必要はありません
- **認証なしのサーバを止めて起動し直していた場合**: その後に取り消し・失敗しても、前のサーバは戻りません（何も動いていない状態で終わります）。要るなら起動し直してください
- **片付かない場合**: `Could not confirm that` で始まる行が出た時、`remote` が `kill -9` や停電で止まった時、前の版の CLI を公開の途中で止めた時は、起動したサーバのほかに、**外への口（Cloudflare の Tunnel、Tailscale の Serve）も残る事があります**。`Cancelling: nothing will be published.` が出ていれば公開の前の取り消しで、片付けは `remote` がします。**外への口が残ったまま、認証なしで `commandmate start` しないでください**（いまの CLI とサーバは、残った公開を見つければ、閉じるか、起動を断ります。前の版の CLI や、上の「見つけられない公開」では、同じポートで起動すると、認証の無いサーバに外から届きます）。次の順で片付けてください
  1. `commandmate remote status` で、セッションの記録が在るかを見ます。`This session was still being opened when it was recorded. If no "commandmate remote" is running, close it with "commandmate remote stop".` と出たら、公開の途中の記録です。ほかの端末で `commandmate remote` が動いていなければ、手順 2 で閉じます。記録のファイルが在っても読めない時は、記録が無い時と同じ表示になります
  2. 記録が在れば `commandmate remote stop` で閉じます。前の回の記録の事もあるので、閉じた後も 3 で残りを確かめてください。exit 4 で終わったら、手順 4 の下の「`remote stop` が exit 4 のままの時」へ進んでください
  3. 記録が無ければ `commandmate remote stop` は何も片付けません。使った Provider ごとに確かめます
     - **Cloudflare**: `~/.commandmate/cloudflared.pid` の番号を `ps -ww -p <番号> -o command=` で調べ、いまも `cloudflared` で、`--pidfile` がこのファイルを指している時だけ、その番号のプロセスだけを止めます。違うプロセスなら古い番号なので、止めないでください。ファイルが無い・番号が古い時も Tunnel は残り得るので、同じ `--pidfile` を持つ `cloudflared` が動いていないかを `ps -axww -o pid=,command=` で確かめてください
     - **Tailscale**: 公開した時と同じ名前で Tailscale につないでから見ます（切れている時や別のアカウントの時は、口が残っていても設定に出ない事があります）。先に `tailscale serve status` で、443 番のパス `/` の向き先が自分の物（`http://127.0.0.1:<ポート>`）かを見ます。`<ポート>` は、ふだんはサーバのポートです。`--auth remote-only` の時は別の空きポートで、画面に出た `Remote listener: 127.0.0.1:<ポート>` の番号です。画面が残っていないなどで番号が分からない時は、推測で消さないでください。手順 4 でサーバを止めると、その番号で受ける物も止まります。合う時だけ、次をこのまま打ちます: `tailscale serve --https=443 --set-path / --yes off`。向き先が違えば自分の物ではないので、消さないでください。`--set-path /` を落とすと、同じポートのほかの設定まで全部消えます
  4. サーバは `commandmate status` で確かめ、`commandmate stop` で止めます。`~/.commandmate/remote-pairing.json` が残っていれば、サーバを止めた後に消してかまいません（次の `commandmate remote` でも消えます）

  上の手順で片付かない時は、場面に合わせて次のようにします。

  - **`remote stop` が exit 4 のままの時**: 画面には、閉じられなかった理由（警告の行、または `Failed to close the <Provider> session: <理由>`）と、次にする事の行が出ます。最後の行で分かれます
    - `If that keeps failing, check <手がかり> yourself. Only after you know that the session is closed, delete <記録の道>.` と出た時: その前の行に `The state file was kept so "commandmate remote stop" can be retried.` と出ていて、記録は残っています。Tailscale の警告が出ていて、`could not confirm that it is closed:` か `Make sure Tailscale is running and connected, then try once more` を含むなら、先に下の「Tailscale の警告に」で始まる 2 つの項目を見てください。ほかの時は、`commandmate remote stop` をもう一度実行します。まだ 4 なら、`check` の後の手がかり（`process <番号>`、または Serve の `<キー> -> <向き先>`）を使い、手順 3 の見方で、口が残っているかを自分で調べます。残っていて自分の物なら、手順 3 の方法で閉じて、`commandmate remote stop` をもう一度実行します。それでも 4 の時は、**口が閉じたと分かった後にだけ**、`delete` の後に出たファイル（例: `~/.commandmate/remote.json`。置き場は入れ方で変わります）を消します
    - `It is no longer recorded, so "commandmate remote stop" cannot close it.` で始まる行が出た時: 閉じている間に、記録が別の物に替わったか、無くなりました。別の端末の公開の記録かもしれないので、**記録のファイルを消さず、`commandmate remote stop` ももう一度実行しないでください**。下の「画面に `It is not recorded` か `It is no longer recorded` と出た時」へ進んでください
  - **Tailscale の警告に `could not confirm that it is closed:` と出た時**: この PC が、公開した時の名前で Tailscale につながっていると確かめられていません。切れている時や別のアカウントの時は、口が残っていても設定に出ない事があるので、閉じたとは言わずに記録を残します。`remote stop` は exit 4、`remote` は exit 3 で終わります（期限切れの `remote status` が閉じる時は 0 のままです）。警告の続きで分かれます
    - `Connect Tailscale as <ホスト名> again, then try once more` と出た時: Tailscale がつながっていないか、状態を読めないか、この PC に MagicDNS の名前がありません。警告に `this node has no MagicDNS name` と在れば、下の「MagicDNS を切った時」を見てください。ほかの時は、`<ホスト名>` の名前でつなぎ直してから、`commandmate remote stop` をもう一度実行してください
    - `this node is now <今の名前>, not <ホスト名>. Switch Tailscale back to the account that has <ホスト名>, then try once more. If you renamed this node, check it yourself with "tailscale serve status"` と出た時: 別のアカウントに替わっているか、この PC の名前が変わっています。つなぎ直しでは直りません。元のアカウントへ戻してから、`commandmate remote stop` をもう一度実行してください。名前を変えたのなら、`tailscale serve status` で、口が残っていないかを自分で確かめてください。この時、**手順 3 の `off` は打たないでください**。元の名前ではなく、今の名前の `/` に効くためです。PC の名前を元へ戻してから、`commandmate remote stop` をもう一度実行してください
    - MagicDNS を切った時: 元の名前が無くなるので、閉じたと確かめられません。MagicDNS を入れ直せば直る見込みです。まず入れ直して、`commandmate remote stop` をもう一度実行してください
    - 元の名前へ戻せない時（tailnet から抜けた、Tailscale を消した、変えた名前を元に戻せない、切った MagicDNS を入れ直せないなど）: 何度実行しても閉じたとは出ません。口が閉じていると自分で確かめた後にだけ、`remote stop` の画面の `delete` の後に出たファイルを消してください
  - **Tailscale の警告に `Make sure Tailscale is running and connected, then try once more` と出た時**: Serve の設定を読めなかったので、閉じたと確かめられていません。Tailscale のアプリが動いていて、つながっているかを見てから、`commandmate remote stop` をもう一度実行してください。記録は残っています（最後の行に `It is not recorded` か `It is no longer recorded` と出た時は別です。次の項目を見てください）。Tailscale を消したなどで直せない時は、上の「元の名前へ戻せない時」と同じです。警告の前半で、どこまで進んだかが分かります
    - `the serve configuration could not be read, so it was left alone (<理由>).`: 閉じる前に読めませんでした。設定には触っていないので、口は残っているおそれがあります
    - `could not check that it was removed: <理由>.`: 外すコマンドを打った後に読めませんでした。口が閉じたかは分かりません。外すコマンドも失敗していれば、`<理由>` の後に、その理由が `(<理由>)` の形で付きます
  - **画面に `It is not recorded` か `It is no longer recorded` と出た時**: `remote stop` では閉じられません。手がかりは、同じ行の `Check` の後（`process <番号>`、または Serve の `<キー> -> <向き先>`）にしかありません。控えておき、手順 3 の見方で自分の物と確かめてから閉じてください
  - **記録を権限で読めない時**: `commandmate remote` は公開せず、`Failed to record the remote session:` の後に理由と記録の道を出して exit 3 で終わります（`--auth remote-only` では、その前に `the remote session record cannot be read` を含む行で断ります）。認証なしの `commandmate start` は起動せず exit 3、`commandmate stop` はサーバを止めたうえで exit 4、認証なしで起動し直す `commandmate update` は止めずに exit 4 で終わります。そのファイルの権限を直して手順 1 からやり直すか、手順 3 で口が閉じていると確かめてから、そのファイルを消してください
  - **記録の字が壊れている・知らない版の時**: `commandmate remote`（既定の `--auth all`）は記録を「前の公開」と数えず、そのまま新しい公開へ進みます。記録は上書きされ、前の口の手がかりは無くなるので、先に手順 3 で、口が残っていないかを確かめてください。`--auth remote-only` では公開せず、exit 3 で断ります。認証なしの `commandmate start` は起動せず exit 3、認証なしで起動し直す `commandmate update` は止めずに exit 4 で終わります。`commandmate stop` は、サーバを止めたうえで exit 4 で終わります。`commandmate remote stop` は、読めない記録では何も片付けず exit 0 で終わるので、これでは直りません。**口が残っていないと手順 3 で確かめた後にだけ**、画面に出たファイルを消してください。消すまで、同じ結果が続きます

- **別の端末でサーバを起動し直していた時**: 待っている間に別の端末で起動し直したサーバは、`remote` の片付けでは止めないようにしています（起動し直した直後など、まれに止めてしまう事があります）

#### オプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--provider <name>` | Provider を指定（`tailscale` / `cloudflare`）。指定した Provider が使えない場合、他へフォールバックせず exit 1 | 使える Provider を優先順で自動選択 |
| `--expires <duration>` | remote セッションのTTL（`1h`〜`30d`） | `8h` |
| `--pairing-expires <duration>` | ペアリングコードのTTL（`1m`〜`24h`） | `10m` |
| `-p, --port <number>` | 公開するサーバのポート | 未指定なら `commandmate start` と同じ解決順 |
| `--yes` | 公開Tunnel（`cloudflare`）の作成を明示承認する。非対話環境（TTYなし）では必須。`tailscale` は tailnet 内に閉じるため不要 | 無効（対話で確認する） |
| `--auth <scope>` | 認証をかける範囲（`all` / `remote-only`）。下の「[認証範囲](#認証範囲---auth)」を参照 | `all` |
| `--json` | JSON出力 | 無効 |

> **`--token` と `--auto-yes` 系のフラグはありません。** トークンを鋳造するのは `remote` 自身の側なので、外から渡されたトークンには照合するハッシュがサーバに存在しません。Auto-Yes については上の注記のとおりです。

#### 終了コード

| コード | 定数名 | 意味 |
|:------:|--------|------|
| 0 | SUCCESS | 公開・状態表示・停止に成功（`stop` で片付ける記録が無かった場合も含む） |
| 1 | DEPENDENCY_ERROR | 使える Provider が1つも無い／`--provider` で指定した Provider がこのマシンで使えない |
| 2 | CONFIG_ERROR | 非対話環境で公開Tunnelの承認（`--yes`）が無い／`--expires`・`--pairing-expires`・`--provider`・`--auth` の値が不正／`--auth remote-only` なのに `CM_BIND` が loopback でない／認証付きのサーバが既に稼働中／稼働中サーバの再起動が承認されなかった／`pair` で示せるペアリングが無い（公開の途中の記録しか無い時も含む） |
| 3 | START_FAILED | サーバまたは Provider の起動に失敗／サーバを起動し始めてから公開が済むまでに取り消した（Ctrl+C・SIGTERM・端末を閉じた時）／前の公開を閉じられない、または閉じたと確かめられないので公開しなかった／`--auth remote-only` で、前の記録を読めないか、別の入れ方の CLI の公開が同じポートを向いている／セッションを記録できない。開きかけたものは閉じにいき、閉じたと確かめられない時は画面で知らせる |
| 4 | STOP_FAILED | Provider を閉じきれなかった、または閉じたと確かめられない（閉じている間に別の記録に替わっていなければ、状態ファイルは残るので再実行できる） |
| 99 | UNEXPECTED_ERROR | 予期しないエラー |

`remote` は新しい終了コードを追加していません。値の意味は[全終了コード一覧](#全終了コード一覧)と同じです。

#### Provider の現状

| Provider ID | `--provider` の値 | 状態 |
|-------------|------------------|------|
| `tailscale-serve` | `tailscale` | **実装済み**（Issue #1937 R3）。`tailscale` がインストールされ、ノードがログイン済みで、Serve/HTTPS が使える状態なら `ready` になります。公開先は**自分の tailnet の中だけ**でインターネットには出ないため、公開Tunnel の承認（`--yes`）は要りません |
| `cloudflare-quick` | `cloudflare` | **実装済み**。`cloudflared` がインストールされていれば使えます（実測: `available: true` / `version: 2025.4.0` / `ready: true`）。公開先は**インターネット**なので、承認が要ります |

自動選択は優先順（tailscale → cloudflare）で最初に ready な Provider を選びます。tailnet の中に閉じる `tailscale-serve` が先に試されるのはこのためです。ready な Provider が1つも無ければ `DEPENDENCY_ERROR`（exit 1）で停止します。

#### 公開Tunnel には明示承認が必要

Cloudflare Quick Tunnel は `https://<ランダム>.trycloudflare.com` という**公開インターネット上の**アドレスを作ります。そのため作成前に承認を求めます。

- **対話環境**: 何が公開されるかを示す警告を表示し、yes/no を尋ねます（既定は **no**）
- **非対話環境（TTYなし）**: `--yes` が無い限り**拒否**し、exit 2 で終了します。「誰も見ていなかったので公開された」が起きないようにするためです
- **Tailscale が使えないことは、公開Tunnel へ切り替える理由になりません。** Provider の選択と公開の承認は別々の判断で、承認が無ければ公開されません
- **この確認を求めるのは公開Tunnel の Provider だけです。** `tailscale-serve` の公開先は自分の tailnet の中に閉じていてインターネットには出ないため、`--yes` は要りません

公開されるのは 127.0.0.1 で動く CommandMate サーバだけで、この PC の他のものは公開されません。CommandMate はトークン認証を有効にした状態で応答するため、ペアリングコードを持たない訪問者は拒否されますが、**リスナー自体は公開**です。あわせて[セキュリティガイド](../security-guide.md)も参照してください。

#### 認証範囲（`--auth`）

`remote` はサーバをトークン認証つきで起動します。`--auth` は、その認証を**どの経路にかけるか**を選びます。

| 値 | Provider 経由（スマホ） | PC ローカル（`http://localhost:<port>`） |
|----|------------------------|------------------------------------------|
| `all`（既定） | 認証 | 認証 |
| `remote-only` | 認証 | **認証なし** |

既定の `all` では、remote 実行中は PC のブラウザからもログインを求められます。ところがトークンの平文はペアリング成功と同時に削除されるため、**PC からログインする手段がありません**。PC 側の CLI（`commandmate ls` / `send` / `wait` / `capture`）も同じ理由で止まります。スマホと PC を併用したい場合は `--auth remote-only` を使ってください（Issue #2489）。

```bash
commandmate remote --auth remote-only
```

**判定は「どのリスナーに着いたか」で行います。送信元 IP では判定しません。** Tailscale Serve も Cloudflare Quick Tunnel も upstream として `http://127.0.0.1:<port>` に接続するため、tunnel 経由のリクエストも送信元は `127.0.0.1` です。loopback を免除すると公開 URL が丸ごと無認証になります。`Host` や `X-Forwarded-*` はクライアントが自由に付けられるうえ、Provider が `Host` を書き換える実測もあるため、これらも使いません。

`remote-only` のとき、サーバは既存ポートに加えて **`127.0.0.1` の別ポートに remote 専用リスナー**を立て、Provider はそちらだけに向けられます。認証の要否はリスナー単位で決まり、リクエストが持ち込んだ内部ヘッダはサーバ側で必ず上書きされます。

- remote 専用リスナーは**常に認証**します。ペアリング前は画面 307 / API 401 / WebSocket 401 です
- PC ローカル側のリスナーだけが免除されます。**IP 制限（`CM_ALLOWED_IPS`）は免除されません**
- `--auth remote-only` は `CM_BIND` が loopback（`127.0.0.1` / `localhost` / `::1`）でない場合、exit 2 で拒否されます。LAN に開いたリスナーを無認証にすると、「ローカル＝信頼」が LAN 全体に及ぶためです
- remote 専用リスナーが開けなかった場合、サーバは認証範囲を `all` に戻し（fail-closed）、`remote` 側はセッション全体をロールバックします。**公開だけが先に進むことはありません**

> **トレードオフ。** `remote-only` では、この PC 上の任意のプロセス（CommandMate が tmux で動かしているエージェントを含む）がトークン無しで API を叩けます。これは `remote` を使わない既定のローカル運用と同じ水準で、`all` より弱いので、既定は `all` のままにしてあります。

> **`remote stop` は remote 専用リスナーを閉じません。** 閉じるのは従来どおり Provider だけです。リスナーは loopback 限定かつ常に認証するため、外から到達する経路は Provider を閉じた時点で無くなります。ソケット自体はサーバを停止するまで残ります（`--expires` でサーバを止めないのと同じ理由 — 止めると PC のローカル利用まで巻き添えになります）。

#### ペアリングコード

- **一度限り**で、既定 10 分（`--pairing-expires`）で失効します。期限は公開の直前から数えるので、サーバの起動を待った時間では減りません
- Crockford Base32 26 文字（128 bit）。**平文はどこにも保存されません**
- QR は `up` のときに**一度だけ**表示されます。端末幅が足りず走査可能な QR を描けない場合に限り、URL がテキストで出力されます（この URL はコードを含むため、スクロールバックに残ります）
- 受け渡しファイル `~/.commandmate/remote-pairing.json` は mode 0600 です。**消費済みフラグはファイルの不在そのもの**で、ペアリング成功と同時に削除されます

#### remote status の出力

```
Provider:        cloudflare-quick
URL:             https://<ランダム>.trycloudflare.com
Auth scope:      all (every request needs the paired token)
Remote expires:  2026-08-29T21:00:00.000Z (in 6h 12m)
Pairing:         unused
Server:          running (pid 12345, http://localhost:3000, auth: on)
```

`--auth remote-only` で起動した場合、`Auth scope:` の行は免除されるポートと認証されるポートの両方を示します。

```
Auth scope:      remote-only (provider port 51234 needs the paired token; http://127.0.0.1:3000 on this machine does not)
```

`--json` では `.remote.authScope`（`all` / `remote-only`）と `.remote.server.remoteIngressPort` に同じ情報が出ます。#2489 より前に記録されたセッションには `authScope` が無く、`all` として読まれます。

`Pairing:` は `unused` / `consumed` / `expired` のいずれかです。記録された remote セッションが無い場合は次のようになります。

```
Provider:        (none - no remote session recorded)
Server:          stopped
```

公開の途中の記録の時は、`URL:` の行と、最後の案内の行（期限が切れていない時）が次のようになります。閉じ方は上の「片付かない場合」を見てください。

```
URL:             (not published yet)
This session was still being opened when it was recorded. If no "commandmate remote" is running, close it with "commandmate remote stop".
```

この時だけ、`--json` の `.remote` に `opening: true` が加わります。`.remote.url` は、URL がまだ決まっていなければ `null` です（Tailscale では公開の前に決まるので、途中の記録にも URL が入ります）。公開が済んだセッションでは、欄は増えません。

**ペアリングコードもセッショントークンも、この出力には現れません。** URL は公開情報なので表示されます。

> 期限内の `status` は記録した内容を出すだけで、いまも生きているかを Provider に問い合わせません。`status` では有効なのに URL が応えなくなった時は、`commandmate remote stop` で閉じてください。閉じられなければ、上の「片付かない場合」を見てください。

#### 期限切れで閉じるのは「外への口」だけ

`--expires`（既定 8h）を過ぎたあとに `commandmate remote status` を実行すると、その場で Provider を閉じにいきます。**CommandMate サーバは止まりません** — 止めると PC でのローカル利用まで巻き添えになるためです。`up` はサーバをデーモンとして起動して戻るため常駐プロセスが残らず、期限の判定は `status` の実行時に行われます。

閉じられなかった時は、`The remote session expired but could not be closed:` で始まる警告と、在ればその理由の行が出ます。**外への口は、まだ開いているおそれがあります**。終了コードは 0 のままなので、最後の行を見てください。

- `Run "commandmate remote stop" to try closing it again.` と出た時: 記録は残っています。`commandmate remote stop` で、もう一度閉じてください。閉じられなければ、上の「片付かない場合」を見てください
- `It is no longer recorded, so "commandmate remote stop" cannot close it.` で始まる行が出た時: 閉じている間に、記録が別の物に替わったか、無くなりました。`commandmate remote stop` は実行せず、同じ行の `Check` の後の手がかりを控えて、上の「片付かない場合」の「画面に `It is not recorded` か `It is no longer recorded` と出た時」へ進んでください

`--json` では、これらの行は出ません。`.remote.closed` が `false` なら、閉じられていません。

認証の期限はサーバの起動から数え、画面と `remote status` に出る期限は公開の後から数えます。サーバの起動に時間が掛かると、表示の期限より最大 5 分ほど早く認証が切れます。

#### remote stop は推測で片付けない

- 状態ファイル（`~/.commandmate/remote.json`、mode 0600）が読めない場合、`remote stop` は **Provider を推測して片付けにいきません**。記録が無い時と同じく `No remote session is recorded, so there is nothing to clean up.` と表示して exit 0 で終了します。Tailscale Serve のように、利用者自身の設定を消すと復元手段が無い Provider があるためです
- CommandMate は**自分が作ったものだけ**を取り消します。Provider が「このセッションより前から存在していた」と報告した設定は `Left alone (existed before this session):` として**報告されるだけで、削除されません**
- 閉じる前に、**いまも自分の物か**を確かめます。Tunnel は記録した番号のプロセスが自分の `--pidfile` を持つか、Serve は、向き先が記録と同じ事と、この PC が公開した時の名前で Tailscale につながっている事の両方を見て、合う時だけ閉じます。Serve の設定に自分の `/` が無い時も、その名前でつながっていると確かめるまでは閉じたと言わず、exit 4 で終わります。別の物になっていれば、触らずに閉じ済みとして exit 0 で終わります。見分けられない時は、触らずに exit 4 で終わります。同じポート（`http://127.0.0.1:<ポート>`）へあなたが自分で張り直した `/` は、記録した物と見分けられないので、外す事があります
- Tunnel は、SIGTERM を送った後、プロセスが終わるのを待ちます。待ちの上限は約 35 秒です。`cloudflared` の公開の説明に、続いている通信を既定で 30 秒まで待つと在るのに合わせた上限で、実際に測った時間ではありません。3 秒たっても終わらない時は `Waiting for the cloudflare-quick session to close. This can take about half a minute.` と出るので、そのまま待ってください（`stop --json` と `status --json` では出ません）。期限切れの `status` が閉じる時も同じです
- 閉じている間に別の `commandmate remote` が記録を替えた時は、その記録を消しません
- 閉じきれなかった場合や、閉じたと確かめられない場合は exit 4（STOP_FAILED）で終了します。Provider を扱う部品の一覧を取れない時も、`Failed to close the <Provider> session: <理由>` と出して同じ扱いです（記録は残り、exit 99 ではなく exit 4）。閉じている間に別の記録に替わっていなければ、状態ファイルは残るので `commandmate remote stop` を再実行できます。4 のまま変わらない時は、上の「片付かない場合」を見てください
- 成功した場合も **CommandMate サーバは止めません**。公開の途中の記録を閉じた時は、サーバが残っているとは限らないので、画面には `Closed the <Provider> session.` とだけ出ます。サーバは `commandmate status` で確かめてください

> **Tailscale の撤収は `commandmate remote stop` で行ってください。** `tailscale serve` に成功すると、Tailscale 自身が「パスを付けずにポートと `off` だけを指定して `serve` を再実行する」撤収方法を案内します。このパス無しの形は、そのポートの**すべて**のハンドラ（あなた自身が設定したものを含む）を、警告も無く exit 0 で消します。`remote stop` は必ず自分が作ったパスを指定して撃ちます。記録が無くて `remote stop` が何もしない時は、上の「片付かない場合」の手順で消してください。

#### サーバがすでに起動している場合

- **認証なしで起動中**: 認証を有効にして起動し直す必要があるため、確認のうえ停止・再起動します。非対話環境では `--yes` が無いと exit 2 で拒否されます
- **認証ありで起動中**: そのサーバのトークンハッシュは起動時に確定していて平文は保持していないため、**このセッションからはペアリングできません**。exit 2 で停止するので、`commandmate stop` してから `commandmate remote` を実行してください

#### remote がサーバへ渡す環境変数

`CM_AUTH_TOKEN_HASH` / `CM_AUTH_EXPIRE` / `CM_REMOTE_PAIRING_FILE` / `CM_AUTH_SCOPE` の4つ（`--auth remote-only` のときだけ `CM_REMOTE_INGRESS_PORT` が加わって5つ）です。`CM_REMOTE_PAIRING_FILE` は**秘匿値ではなくパス**、`CM_AUTH_SCOPE` と `CM_REMOTE_INGRESS_PORT` も秘匿値ではありません。平文の長期トークンを環境変数に置かないのは、tmux のペインがサーバの環境変数をそのまま継承するため — 置けば CommandMate が動かしているエージェント自身が読めてしまいます。`CM_BIND` に書き込むことはないため、既存のバインド設定は変わりません。

#### `--json` の読み方

`status` と `stop` は JSON だけを出力するのでそのままパイプできます。`up` はサーバ起動の進捗行が stdout に混ざるため、**JSON は stdout の最終行**です。

```bash
commandmate remote status --json | jq -r '.remote.url'
```

> **`up --json` の `pairingUrl` にはペアリングコードが含まれます。** ログやファイルに残さないでください。`status` はこのフィールドを出力しません（コードを示すのは `up` だけです）。

#### Tunnel 越しの Cookie に `Secure` は付きません

認証 Cookie の `Secure` 属性は `CM_HTTPS_CERT` の有無で決まります。Tunnel 構成は**外側が HTTPS でオリジンは平文 HTTP** なので `Secure` は付きません。**これは正しい挙動です**: `Secure` を立てると `127.0.0.1` への HTTP アクセスで Cookie が拒まれ、ローカル利用が壊れます。Tunnel の外側は HTTPS なので、網線上の盗聴リスクは既に下がっています。

---

### commandmate agents

> **英語版について**: この節は `docs/en/user-guide/cli-operations-guide.md` へまだ反映されていません。
> 見出しレベルが `###` なのはそのためです（en/ja の `##` 見出し数を突き合わせる
> `tests/unit/docs/ja-en-heading-parity.test.ts` があり、片側だけに `##` を足せません）。

CommandMate が動かす**エージェント CLI 側**のバージョンを表示し、更新します（Issue #2069）。

> **`commandmate update` との違い**: `update` が更新するのは **CommandMate 本体**です。
> `agents update` が更新するのは **codex などのエージェント CLI** で、npm registry 上の
> パッケージも、再起動されるプロセスも別物です。

#### 使用方法

```bash
commandmate agents                       # = agents versions
commandmate agents versions              # インストール済みの版を一覧
commandmate agents versions --json       # JSON 出力
commandmate agents update codex          # 確認プロンプトつきで更新
commandmate agents update codex --yes    # 確認スキップ（非対話環境では必須。無い場合 exit 2）
commandmate agents update codex --check  # 実行するコマンドを表示するだけ（何も変更しない）
```

#### 出力例

```
TOOL         INSTALLED  LATEST   UPDATE
-----------  ---------  -------  ---------
antigravity  1.1.18
claude       2.1.251
codex        0.149.1    0.151.0  available
copilot      1.0.82
gemini       0.57.0
opencode     1.18.25

Update available for codex: 0.149.1 -> 0.151.0
Run "commandmate agents update codex" to install it.
```

> **antigravity の行が出る条件**（Issue #4452）: `CM_ANTIGRAVITY_USAGE=api-key` / `enterprise` の申告があるときだけです（申告なしでは `agy --version` を実行しません）。More 画面・agent pane の版の表示（`GET /api/agents/versions`）、スラッシュコマンドの版の注意、`capture --json` と `commandmate status` の検出ルールの陳腐化の注意は、申告があるとき、またはそのサーバーで antigravity を起動・送信した後に出ます（`commandmate status` は CLI のプロセスなので申告があるときだけ）。初期設定の `commandmate init` と `quickstart` の依存の確認も、どちらも申告（CLI を打つ環境、無ければサーバーの `.env` の `CM_ANTIGRAVITY_USAGE`）があるときだけ `agy --version` を実行し、申告が無いときは `agy` が PATH にあるかだけをファイルで確かめます（起動しません。Issue #4480）。その結果の行（`Antigravity CLI: found (version not checked; …)` か `Not found`）を出すのは `init` と、`.env` がまだ無いときの `quickstart`（`init` の手順に入る）です。`.env` があるときの `quickstart` は依存の行を出さず、`found (version not checked; …)` も出しません。ただし必須の依存が欠けて止まるときは、見つからなかった依存をまとめて `Not found` で出すので、agy が PATH に無ければ `Antigravity CLI: Not found` もそこに並びます。

#### LATEST 列が codex にしか出ない理由

**ネットワークを一切使わないため**です。INSTALLED はどのツールも `<cli> --version` の実測ですが、
「もっと新しい版があるか」は codex だけが自分で調べて `~/.codex/version.json`
（`latest_version` / `dismissed_version`）に書き出しており、CommandMate はそれを読んでいます。
他のツールにはその置き場所が無いので、**インストール済みの版だけ**を表示します。

- `$CODEX_HOME` が設定されていればそちらを見ます（絶対パスのときのみ）。
- ファイルが無い・壊れている・codex が一度も起動していない場合は「更新情報なし」として扱い、
  エラーにはなりません。
- codex 側でバナーを非表示にした版（`dismissed_version`）は注記されるだけで、
  更新ボタン／コマンドは塞ぎません。

#### 更新は pane の外で実行されます

codex の「Update now」は **codex プロセスを終了してから**インストーラを動かし、
`Update ran successfully! Please restart Codex.` を出して終わります（自動再起動はしません）。
これをエージェントの tmux pane の中で走らせると pane が素のシェルに落ちるため、
`agents update` は **CommandMate / CLI 自身の子プロセス**として実行します。

その結果として:

- **稼働中のセッションは中断されません。** ただし**起動済みのプロセスは古いバイナリのまま**です。
  新しい版で動かすには、そのセッションを一度終了してください（GUI の「再起動」ボタン、
  あるいは `commandmate instances <worktree-id> kill <instance-id>`）。次の送信で新しい版が起動します。
- 実行されるコマンドは codex 0.149.0 以降なら `codex update`（インストール方法を自動判別）、
  それ未満または codex が PATH に無い場合は `npm install -g @openai/codex@latest` です。
  `--check` でどちらになるかを事前に確認できます。

#### pane の中の update ダイアログとの関係

pane の中で codex が update ダイアログを出すことは**今でもあります**（利用者が自分で
`Update now` を押した場合など）。**その経路は塞がれておらず**、CommandMate が何と答えるかと
落ちた pane をどう復旧するかは `CM_CODEX_UPDATE_DIALOG`（[CLI セットアップガイド](./cli-setup-guide.md)）が
受け持ちます。インストール完了後に同じ pane へ起動コマンドを送り直すので、pane がシェルに
落ちたままにはなりません。

2 つの経路の違いはこうです:

| | pane の中の更新 | `agents update`（この節） |
|---|---|---|
| きっかけ | codex が聞いてきたとき（受動的） | 利用者が CommandMate から実行（能動的） |
| セッション | **一度落ちて再起動される** | **無傷のまま**（古いバイナリで動き続ける） |
| 実行コマンド | codex 自身の `npm install -g @openai/codex` | `codex update` または `npm install -g @openai/codex@latest` |

**同じグローバル install を撃つ経路が複数あるため**、CommandMate はツール単位の in-flight
ロックを持ち、API・CLI・pane 内更新のいずれもそれを取ります（同時実行は 409 / エラーで拒否）。

> **`@latest` の有無について**: codex 自身は `npm install -g @openai/codex` と書きます。
> これは npm の既定 dist-tag（通常 `latest`）を使う形で、`npm config set tag` を設定して
> いない環境では `@latest` 付きと同じ版になります。`agents update` のフォールバックが
> `@latest` を明示するのは、実行する argv が「押した時点では誰も見ていない npm の設定」に
> 依存しないようにするためです。

#### 終了コード

| コード | 意味 |
|:------:|------|
| 0 | 更新に成功、または `versions` / `--check` が正常終了 |
| 2 | 更新フローの無いツール名／codex も npm も PATH に無い／非対話環境で `--yes` が無い |
| 5 | 更新コマンド自体が失敗（`npm install -g` の権限エラーなど） |

#### GUI からの導線

同じ内容が **More 画面の「設定」**と、**worktree 詳細のエージェント一覧ペイン**（「エージェント CLI
のバージョン」を開く）にあります。更新中は出力がそのまま流れ、対象ツールのセッションが稼働中なら
「再起動が必要」の警告とインスタンス単位の再起動ボタンが出ます。

---

## 典型的なワークフロー

### 基本: send → wait → capture

```bash
# 1. worktree IDを取得
WT=$(commandmate ls --branch feature/101 --quiet)

# 2. メッセージ送信
commandmate send "$WT" "Issue #101 をTDDで実装してください"

# 3. 完了まで待機
commandmate wait "$WT" --timeout 600

# 4. 結果を確認
commandmate capture "$WT"
```

### Auto-Yes付き（確認プロンプトで止まらない）

```bash
WT=$(commandmate ls --branch feature/101 --quiet)
commandmate send "$WT" "Issue #101 を実装して" --auto-yes --duration 3h
commandmate wait "$WT" --timeout 1800
commandmate auto-yes "$WT" --disable    # 安全のため無効化
commandmate capture "$WT" --json
```

### プロンプト応答ループ

```bash
WT=$(commandmate ls --branch feature/101 --quiet)
commandmate send "$WT" "リファクタリングして"

while true; do
  commandmate wait "$WT" --timeout 600 --on-prompt agent
  EXIT_CODE=$?

  if [ $EXIT_CODE -eq 0 ]; then
    echo "完了"
    break
  elif [ $EXIT_CODE -eq 10 ]; then
    # プロンプト検出 → 自動応答
    commandmate respond "$WT" "yes"
  elif [ $EXIT_CODE -eq 124 ]; then
    echo "タイムアウト"
    break
  fi
done

commandmate capture "$WT"
```

### 複数worktreeの並列操作

```bash
# 2つのworktreeに同時に指示
WT1=$(commandmate ls --branch feature/101 --quiet)
WT2=$(commandmate ls --branch feature/102 --quiet)

commandmate send "$WT1" "Issue #101 を実装して" --auto-yes
commandmate send "$WT2" "Issue #102 を実装して" --auto-yes --instance codex

# 完了を待つ。1回の wait に指定できる --instance は1つで全worktreeに適用されるため、
# インスタンスが異なる worktree は wait を分ける。
# ここで `wait "$WT2"` と書くと WT2 の「既定エージェント」を待ってしまう（wait に --agent は無い）
commandmate wait "$WT1" --timeout 1800
commandmate wait "$WT2" --instance codex --timeout 1800

# 結果をそれぞれ確認
commandmate capture "$WT1" --json
commandmate capture "$WT2" --instance codex --json
```

### エージェント稼働中の worktree でビルドしない（生成物ディレクトリの共有破損）

エージェント（worker）が作業中の worktree で、監督側が検証やビルド
（`npm run build` / `npm run preview` 等）を実行しないでください。双方が同じ生成物
ディレクトリ（`.next` / `dist` 等）に書き込むため、**両方のビルドが破損**します。

- 検証・ビルドは `commandmate wait` で worker の完了を確認してから実行する
- 稼働中にどうしても必要な場合は、別の worktree / 別ディレクトリに checkout して行う
- `commandmate verify` のゲートは worktree の作業ディレクトリで走るため、worker 稼働中の
  実行も同じ競合を起こします。完了後（`wait --verify` の裁定後）に実行してください

---

## トラブルシューティング

### サーバーに接続できない

```
Error: Server is not running. Start it with: commandmate start
```

**原因**: CommandMateサーバーが起動していない、またはポートが異なる。

**対処**:
```bash
# サーバー起動
commandmate start --daemon

# 別ポートの場合
CM_PORT=3011 commandmate ls
```

### worktree IDが見つからない

```
Error: Resource not found. Check the worktree ID.
```

**原因**: 指定したIDがサーバーに登録されていない。

**対処**:
```bash
# 登録済みIDを確認
commandmate ls --quiet

# worktreeを同期（新しく作成した場合）
curl -s -X POST http://localhost:3000/api/repositories/sync
```

### waitがタイムアウトする

**原因**: エージェントの処理に時間がかかっている、またはエラーで停止している。

**対処**:
```bash
# 現在の状態を確認
commandmate capture <id> --json

# タイムアウトを延長
commandmate wait <id> --timeout 3600

# ブラウザUIで直接確認
# http://localhost:3000 にアクセスし、該当worktreeのターミナルを確認
```

### respondが「prompt_no_longer_active」を返す

```
Warning: Response may not have been applied. Reason: prompt_no_longer_active
```

**原因**: プロンプトが既に消えている（Auto-Yesが自動応答した、またはタイミングのずれ）。

**対処**: エージェントの動作に影響はないため、そのまま `wait` で続行できます。

### 不正なdurationエラー

```
Error: Invalid duration. Must be 1h-24h, whole hours (e.g. 5h).
```

**対処**: `--duration` には `1h`〜`24h` の整数時間（小文字の `h`、先頭のゼロ・符号・小数なし。例: `5h`）を指定してください。

### 不正なagentエラー

```
Error: Invalid agent. Must be one of: claude, codex, gemini, vibe-local, opencode, copilot, antigravity, command-code, opencode-v2
```

**対処**: `--agent` には上記のいずれかを指定してください。

### 認証エラー

サーバーが `--auth` 付きで起動されている場合、トークンなしで接続するとエラーになります。

**対処**:
```bash
# 環境変数で指定（推奨）
CM_AUTH_TOKEN=your-token commandmate ls

# --token フラグで指定（プロセスリストに表示されるため注意）
commandmate ls --token your-token
```

---

## 全終了コード一覧

| コード | 定数名 | 意味 |
|:------:|--------|------|
| 0 | SUCCESS | 正常完了 |
| 1 | DEPENDENCY_ERROR | サーバー未起動等のインフラエラー／使える remote Provider が無い（`remote`）／`ask --headless` の agy の失敗・錠を読めない・agy の群れを止められない（[headless の ask](#headless-の-ask--headlessissue-4698)） |
| 2 | CONFIG_ERROR | バリデーションエラー（不正なagent, duration等）／更新フローの無いツール（`agents update`） |
| 3 | START_FAILED | サーバーの起動・起動後の確認に失敗（`start` / `update` / `remote`）／`remote` の公開が残っているか、その記録を読めないので、認証なしのサーバーを起動しなかった（`start` / `remote --auth remote-only`）／公開が済む前の取り消し・前の公開を閉じられない・セッションを記録できない（`remote`） |
| 3 | NOT_IN_SESSION | エージェントセッションの外から実行した（`whoami` / `peers`）。`start` 系の START_FAILED とは別の意味 |
| 4 | STOP_FAILED | サーバーの停止に失敗（`stop` / `update`）／ Provider を閉じきれない、または閉じたと確かめられない（`remote stop`）／`remote` の公開を閉じたと確かめられない、またはその記録を読めない・消せない（`stop` はサーバーを止めにいったうえで 4、`update` は止めずに中止） |
| 5 | UPDATE_FAILED | 更新に失敗（`update`: registry照会 / `npm install -g` / バージョン検証、`agents update`: エージェント CLI の更新コマンド） |
| 10 | PROMPT_DETECTED | wait中にプロンプトを検出 |
| 11 | UPSTREAM_FAULT | ターン終了時に画面に上流障害があった（`wait --fail-on-upstream-fault`。`ask` は常時）。stderr / `--json` に `id=...`。`id=context-limit` は `instances <wt> kill <instance>` で新しいセッションにして送り直す。`id=model-capacity` は別の instance・別のモデルへ送る（#3936） |
| 30 | NO_ACTIVE_SESSIONS | `interrupt` / `instances <wt> kill` の対象となる稼働中セッションが無い |
| 31 | ROLE CONFLICT | ロールや名簿の競合（`name_conflict` / `name_changed` / `version_conflict` / `role_in_use` / `instance_exists` / `roster_changed`）。何も変更・送信していない。ロールを付けない `instances add` / `remove` / `alias` でも出る。例外: `remove --kill` はセッションが停止済みのことがある |
| 32 | ROLE NOT_SENT | ロールの条件を満たさない、またはロールのために起動を拒否。本文は入力していない（`send` / `ask`） |
| 33 | TOOL POLICY DENIED | 方針（ツールの利用方針）による拒否。何も打っていない（`send` / `ask` / `respond` と relay の作成。`TOOL_POLICY_DENIED` / `RELAY_TOOL_POLICY_DENIED`。[Antigravity への送信の柵](#antigravity-への送信の柵issue-4437)）。送り直しても同じ。`send` の（`--auto-yes` を伴う場合も含めて）`--register` の instance の登録・`--role` のロールの保存・`--contract` のタスクも書かれない（書き込みの要求そのものが断られる。Issue #4449）。ただし `--reply-to` を併用し、送信の途中で宛先が変わると、タスク（またはロールの設定・名簿の登録）が書かれた後で relay が断られることがある（タスクは `failed`。何も打っていない。既知の制限で、Issue #4466 で直します）。`auto-yes --enable` の拒否（Auto-Yes は有効にならない。[`commandmate auto-yes`](#commandmate-auto-yes)）も 33 |
| 34 | SEND TARGET CHANGED | `send` / `ask` の途中で宛先が変わった（または確かめられなかった）ので止め、本文は届いていない（409 `SEND_TARGET_CHANGED` で `sendOutcome: not_sent` のときだけ。`unknown` は 99）。名簿を読み直して送り直せる（[送信の途中で宛先が変わったとき](#送信の途中で宛先が変わったときissue-4534)） |
| 35 | HEADLESS BUSY | `ask --headless` だけ。意味と次の手は [headless の ask](#headless-の-ask--headlessissue-4698) の終了コード |
| 36 | EXTRA_SESSION_REFUSED | 開いている契約タスクのセッションと別の、止まっているセッションを `send` / `ask` が起動しようとした。何も起動せず、何も打っていない（`sendOutcome: not_sent`）。そのタスクのセッションへ `--agent <道具> --instance <id>` で送るか、`--allow-extra-session` を付ける（`ask --headless` は対象外） |
| 50〜57 | MEM | `mem` の拒否（50 disabled / 51 version_conflict / 52 対象不明 / 53 ambiguous / 54 duplicate_key / 55 not_owner・state_forbids / 56 limit_exceeded）と、`mem check --suggest` の促しあり（57）。[commandmate mem](#commandmate-mem) の終了コード。`send --note` を mem が断ったときも 50〜56 で終わる |
| 99 | UNEXPECTED_ERROR | 予期しないエラー / リソース未検出 |
| 124 | TIMEOUT | waitのタイムアウト（`ask --headless` は agy を起こす前か実行中か、[headless の ask](#headless-の-ask--headlessissue-4698)） |

---

## 関連ドキュメント

- [クイックスタートガイド](./quick-start.md) - CommandMateの基本的な使い方
- [コマンド利用ガイド](./commands-guide.md) - スラッシュコマンドの詳細
- [ワークフロー例](./workflow-examples.md) - 実践的な使用例
