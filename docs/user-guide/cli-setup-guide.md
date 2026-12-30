[English](../en/user-guide/cli-setup-guide.md)

# CommandMate CLI セットアップガイド

このガイドでは、CommandMate を npm でインストールして使い始める方法を説明します。

---

## 目次

1. [前提条件](#前提条件)
2. [インストール](#インストール)
3. [初期設定](#初期設定)
4. [サーバーの起動と停止](#サーバーの起動と停止)
5. [CLIコマンドリファレンス](#cliコマンドリファレンス)
6. [エージェント側の設定](#エージェント側の設定)
7. [トラブルシューティング](#トラブルシューティング)
8. [アップグレード](#アップグレード)
9. [アンインストール](#アンインストール)

---

## 前提条件

CommandMate を使用するには、以下のツールが必要です。

| ツール | バージョン | 必須 | 確認コマンド |
|--------|----------|------|------------|
| Node.js | v22+ | ✓ | `node -v` |
| npm | - | ✓ | `npm -v` |
| Git | - | ✓ | `git --version` |
| tmux | - | ✓ | `tmux -V` |
| gh CLI | - | △（オプション） | `gh --version` |
| Claude Code | - | △（オプション） | `claude --version` |
| Codex CLI | - | △（オプション） | `codex --version` |
| Gemini CLI | - | △（オプション） | `gemini --version` |
| GitHub Copilot CLI | - | △（オプション） | `copilot --version` |
| OpenCode | - | △（オプション） | `opencode --version` |
| Antigravity CLI | - | △（オプション） | `agy --version`（申告 `CM_ANTIGRAVITY_USAGE=api-key` / `enterprise` があるときだけ。無いときは PATH にあるかだけ） |
| Command Code CLI | - | △（オプション） | `commandcode --version` |

エージェント CLI はすべて任意です。1 つも入っていなくても CommandMate は起動しますが、
worktree に割り当てたエージェントの CLI が無いとそのセッションは開始できません。
`commandmate init` が上表のすべてについてバージョン（または未検出）を表示します。Antigravity CLI だけは、`init` も `quickstart` も申告が無いと `agy` を起動せず（`agy --version` を実行しない）、`init`（と、`.env` がまだ無く `init` の手順に入る `quickstart`）は PATH にあるか（`found (version not checked; …)`）か未検出だけを表示します（Google Antigravity 追加利用規約 6 条への配慮。Issue #4480）。

> **Note**: `vibe-local` はローカルの Ollama を叩く自作スクリプトを想定した口で、
> 配布物がないため `init` の確認対象には含まれません。

### 前提条件の確認

```bash
# すべての依存関係を確認
node -v && npm -v && git --version && tmux -V
```

### 各ツールのインストール

#### macOS

```bash
# Homebrew を使用
brew install node git tmux
```

#### Ubuntu/Debian

```bash
sudo apt update
sudo apt install nodejs npm git tmux
```

#### エージェント CLI

使いたいエージェントの CLI だけを入れてください（1 行 = 1 エージェント）。

```bash
npm install -g @anthropic-ai/claude-code   # Claude Code (claude)
npm install -g @openai/codex               # Codex CLI (codex)
npm install -g @google/gemini-cli          # Gemini CLI (gemini)
npm install -g opencode-ai                 # OpenCode (opencode)
npm install -g @opencode/cli               # OpenCode V2 (opencode2)
npm install -g command-code                # Command Code CLI (commandcode)
brew install copilot-cli                   # GitHub Copilot CLI (copilot)
                                           # npm i -g @github/copilot でも可
```

Antigravity CLI（`agy`）は npm では配布されていません。入手方法は
[公式ドキュメント](https://antigravity.google/docs/cli/reference)を参照してください。

> **Note**: `command-code` パッケージは `cmd` / `cmdc` / `command-code` /
> `commandcode` の 4 つの実行ファイルを入れます。CommandMate が起動するのは
> `commandcode` です（`cmd` は Windows のシェルと衝突するため）。

#### OpenCode（1.x）と OpenCode V2 の共存

OpenCode V2 で何ができるか・1.x との違い・まだできないことは [OpenCode V2 ガイド](./opencode-v2.md) にまとめています。

OpenCode V2（エージェント名 `OpenCode V2`）は `npm install -g @opencode/cli` で入れます。
このパッケージは実行ファイルを **`opencode2` と `opencode` の 2 つ**登録します。つまり V2 を入れると、
OpenCode 1.x（`opencode-ai` や `~/.opencode/bin` のインストーラ）と同じ `opencode` という名前が
もう 1 つ `PATH` に増え、どちらが呼ばれるかは `PATH` の順番だけで決まります。

CommandMate は名前ではなく `--version` の出力で見分けます。

| エージェント | 「入っている」とみなす条件 | 起動に使う実行ファイル |
|---|---|---|
| OpenCode | `PATH` 上の `opencode` のうち、`--version` が `1.x`（例 `1.18.33`）を返すもの | その絶対パス |
| OpenCode V2 | `opencode2`。無ければ `--version` が `opencode v2.x` を返す `opencode` | その絶対パス |

`opencode` が V2 しか指していないときは、OpenCode は「入っていない」扱いになり、起動しようとすると
理由（`opencode` が OpenCode V2 であること）が表示されます。V2 を `opencode` の名前でしか入れていない
場合、OpenCode V2 は専用ラッパー（`opencode2` を名前で起動する）を使えないため、構造化イベントの無い
`--standalone` で起動します。

**V2 の自動更新**: CommandMate が起動する OpenCode V2 では、V2 自身の更新確認を止めています
（`OPENCODE_DISABLE_AUTOUPDATE=1` と `COREPACK_ENABLE_AUTO_PIN=0`）。V2 は起動時の更新確認で
`pnpm` / `yarn` などを起動したディレクトリで実行し、それらが corepack 経由だと、プロジェクトの
`package.json` に `"packageManager"` を書き込んでしまうためです。V2 の更新は
`npm install -g @opencode/cli` で行ってください。

**共有データの注意**: OpenCode 1.x と V2 は同じ `~/.local/share/opencode/opencode.db` を使います。
V2 はこのデータベースのテーブルを作り替えるため、V2 を使ったあとで OpenCode 1.x が
`no such column: …` で起動に失敗することがあります。このとき CommandMate は opencode のログ
（`~/.local/share/opencode/log/opencode.log`）から原因を読み取り、起動エラーとして表示します。
両方が入っている環境では、More 画面の「Default agents for new branches」にも注意が 1 行出ます。
これは opencode 側の問題で、CommandMate からはデータベースを直せません。分け方は次のどちらかです。

- **どちらか一方だけを使う**。V2 だけにするなら OpenCode 1.x をアンインストールし、1.x だけにするなら
  `npm uninstall -g @opencode/cli` で V2 を外します。
- **OpenCode 1.x のデータの置き場所を分ける**。OpenCode 1.x は `XDG_DATA_HOME` の下にデータを置くので、
  1.x の実体を呼ぶラッパーを `opencode` という名前で `PATH` の前の方に置きます（1.x のログイン情報も
  新しい場所に移るため、1.x でもう一度ログインが要ります）。

  ```bash
  #!/bin/sh
  # 例: ~/bin/opencode（~/bin を PATH の先頭に置く）
  XDG_DATA_HOME="$HOME/.local/share/opencode-v1" exec "$HOME/.opencode/bin/opencode" "$@"
  ```

  CommandMate はこのラッパーにも `--version` を聞き、`1.x` を返すので OpenCode として起動します。

未インストールのエージェントで起動しようとすると、CommandMate は「入っていない」ことと
**その入れ方**を 1 文で返します。例:

```text
Command Code CLI (commandcode) is not installed or not in PATH. Install with: npm install -g command-code
```

> **注意**: ネイティブ Windows は tmux 依存のためサポートしていません。Windows では WSL2 上で CommandMate を実行してください（[WSL2 セットアップガイド](./wsl2-setup.md) を参照）。

---

## インストール

npm を使用してグローバルにインストールします。

```bash
npm install -g commandmate
```

インストールを確認：

```bash
commandmate --version
```

### まず `npx` で試す

```bash
npx commandmate@latest
```

`npx` を使うときは必ず `npx commandmate@latest` と書いてください。CommandMate をグローバル
インストール済みの環境では、`@latest` なしの `npx commandmate` はレジストリを一切参照せず、
既存のバイナリをそのまま実行します。そのため古いバージョンで動き続けていることに気づけません。
`@latest` を付けると npx が最新リリースを解決します。これは `npx` だけの話で、
`npm install -g commandmate` は `@latest` なしでも常にレジストリから解決します。

お試し以外の用途ではグローバルインストールを推奨します。`npx` は CommandMate を npm キャッシュ
に展開するため、`commandmate start --daemon` のバックグラウンドサーバーもそのキャッシュ
ディレクトリ上で動きます。後から `npx` を再実行したりキャッシュを削除すると、稼働中のサーバーの
足元のファイルが消える可能性があります。

引数なしで `commandmate` を実行すると、初回セットアップから起動までを一気に案内します。
依存関係をチェックし、初回のみ設定を対話で質問し、サーバーをバックグラウンドで起動して
起動完了を待ってから、ブラウザで UI を開きます。
2 回目以降は質問されず、UI を開くだけ（またはサーバー稼働中である旨の案内）になります。

- `.env` が既にある場合、設定の質問はスキップされます
- ブラウザを開きたくない場合は `commandmate --no-open`（CI・ヘッドレス環境では自動的にスキップ）
- Windows: CommandMate は tmux に依存するため、Windows では WSL2 上で動作します（ネイティブ Windows は
  非対応）。[WSL2 セットアップガイド](./wsl2-setup.md) を参照してください

### 開発者向けセットアップ（ソースから）

コントリビューターや開発環境を構築する場合：

```bash
git clone https://github.com/Kewton/CommandMate.git
cd CommandMate
./scripts/setup.sh  # 依存チェック、環境設定、ビルド、起動まで自動実行
```

手動セットアップ（カスタマイズしたい場合）：

```bash
git clone https://github.com/Kewton/CommandMate.git
cd CommandMate
./scripts/preflight-check.sh          # 依存チェック
npm install
./scripts/setup-env.sh                # 対話式で .env を生成
npm run db:init
npm run build
npm start
```

> **Note**: `./scripts/*` スクリプトは開発環境でのみ使用可能です。グローバルインストール
> （`npm install -g`）では `commandmate` CLI を使用してください。

---

## 初期設定

### 対話形式（推奨）

```bash
commandmate init
```

対話形式で以下を設定できます：
- ワークツリーのルートディレクトリ
- サーバーポート（デフォルト: 3000）
- 外部アクセスの許可（モバイルからのアクセス用）
- 認証トークン（外部アクセス有効時に自動生成）

### 非対話形式

デフォルト値で自動設定する場合：

```bash
commandmate init --defaults
```

### 既存設定の上書き

既に設定が存在する場合に上書きするには：

```bash
commandmate init --force
```

---

## サーバーの起動と停止

### サーバーの起動

#### バックグラウンド起動（推奨）

```bash
commandmate start --daemon
```

#### フォアグラウンド起動

```bash
commandmate start
```

#### 開発モード起動

```bash
commandmate start --dev
```

#### ポートを指定して起動

```bash
commandmate start --port 3001
```

### 起動の結果（Issue #5002）

`commandmate start --daemon`・引数なしの `commandmate`・`commandmate update` の再起動・`scripts/start.sh --daemon`・`scripts/build-and-start.sh --daemon` は、サーバーを起こした後に待ち受けが開くまで最大 5 分待ちます（`update` は最初の HTTP 応答があるまで最大 5 分、応答後は 30 秒。スクリプトは起動から約 4 秒後に生存も確かめます）。

- **使える**: 待ち受けが開き、プロセスが生きていれば成功（0）です。スクリプトは約 4 秒後の生存も確かめます。
- **終わった**: 待ち受けが開く前にプロセスが終わったら失敗です。理由としてサーバーのログの最後の 20 行を出し、`start --daemon`・引数なし・`update` は 3、スクリプトは 1 で終わります。サーバー自身の終了コードは、データベースを使えない・設定が誤っている時と、認証なしの起動で、`remote` の公開が残っている・その記録を読めない時は 78（証明書のファイルが無い・読めない・大きすぎる時は 2）、ポートかデータベースをほかのプロセスが使っている時は 1 ですが、CLI の 3 とスクリプトの 1 は変わりません（[ログの読み方](./troubleshooting.md#データベースを使えずサーバーが終わる)）。
- **まだ起動中**: 5 分待っても待ち受けが開かない時は、成功とも `ready` とも言わず、「まだ起動中で、使えると確かめていない」と出して 0 で終わります（サーバーは止めません）。`update` は時間切れを 3 で終わります。スクリプトも同じ文を出して 0 で終わり、PID ファイルを残します。

待っている間は 10 秒後に 1 回、その後 60 秒ごとに知らせを出します。待つ間の Ctrl+C は入口で異なります。CLI（`start --daemon`・引数なし・`update`）では待ちをやめるだけでサーバーは動き続けます。スクリプトではサーバーも止まります。スクリプトは、`lsof` が無い・答えが確かでない機械では、約 4 秒後の生存だけを見て、待ち受けは確かめていないと添えて成功と言います。`commandmate remote` も同じく最大 5 分待ちますが、サーバーが終わった時・5 分で開かない時・公開を始める前に Ctrl+C を押した時は、公開せず、起こしたサーバーを止めて終了コード 3 で終わります（詳しくは [`commandmate remote`](./cli-operations-guide.md#commandmate-remote)）。PM2 で起動する時は待ち受けを待たないので、状態は `pm2 status` で見ます。

### サーバーの状態確認

```bash
commandmate status              # メインサーバーの状態
commandmate status --all        # 全サーバー（main + worktree）の状態
commandmate status --issue 135  # Issue #135用worktreeサーバーの状態
```

### サーバーの停止

```bash
commandmate stop                # メインサーバーを停止
commandmate stop --issue 135    # Issue #135用worktreeサーバーを停止
```

#### 強制停止

```bash
commandmate stop --force
```

### ブラウザでアクセス

サーバー起動後、ブラウザで以下にアクセス：

```
http://127.0.0.1:3000
```

> **ポート変更時**: `--port` オプションで指定したポートを使用してください。

> **`localhost` ではなく `127.0.0.1`**: CommandMate は既定で `127.0.0.1` に bind します（`CM_BIND`）。
> macOS などでは `localhost` が `::1`（IPv6）を先に解決しますが、CommandMate はそのアドレスを listen
> していません。別プロセスが `::1:3000` を掴んでいると、ブラウザは黙ってそちらに繋がります。
> 起動時のセルフチェックがこれを検出すると、起動ログと `commandmate status` の両方に警告が出ます。

---

## CLIコマンドリファレンス

### commandmate --version

バージョンを表示します。

```bash
commandmate --version
```

### commandmate init

初期設定を行います。

```bash
commandmate init [options]
```

| オプション | 説明 |
|-----------|------|
| `--defaults` | デフォルト値で非対話形式で設定 |
| `--force` | 既存設定を上書き |

### commandmate start

サーバーを起動します。

```bash
commandmate start [options]
```

| オプション | 説明 |
|-----------|------|
| `--daemon` | バックグラウンドで起動 |
| `--dev` | 開発モードで起動 |
| `-p, --port <number>` | ポートを指定（デフォルト: 3000） |
| `-i, --issue <number>` | 指定Issueのworktree用サーバーを起動（Issue #136） |
| `--auto-port` | worktree用サーバーのポートを自動割当（Issue #136） |
| `--auth` | トークン認証を有効化（Issue #331） |
| `--auth-expire <duration>` | トークン有効期限（例: `24h`, `7d`, `90m`） |
| `--https` | HTTPSを有効化 |
| `--cert <path>` | TLS証明書ファイルのパス |
| `--key <path>` | TLS秘密鍵ファイルのパス |
| `--allow-http` | 証明書なしで `--auth` を使う際のHTTPS警告を抑制 |
| `--allowed-ips <cidrs>` | 許可するIP/CIDR（カンマ区切り、Issue #331） |
| `--trust-proxy` | リバースプロキシの `X-Forwarded-For` ヘッダーを信頼 |

認証なしで起動する時、`commandmate remote` の公開が同じポートを向いたまま残っていれば、閉じてから起動します。閉じたと確かめられない時や、記録を読めない時は、起動せず終了コード 3 で終わります（Issue #5021。次にする事は [`commandmate remote`](./cli-operations-guide.md#commandmate-remote)）。

#### Worktree並列開発（Issue #136）

worktree ごとに独立したサーバーを起動できます。

```bash
commandmate start --issue 135 --auto-port  # Issue #135用サーバーを起動（ポート自動割当）
commandmate start --issue 135 --port 3135  # 特定ポートで起動
```

#### 認証・外部公開（Issue #331）

```bash
commandmate start --auth --auth-expire 24h          # トークン認証（有効期限24h）
commandmate start --auth --allowed-ips 192.168.1.0/24  # IP制限付き
commandmate start --https --cert ./cert.pem --key ./key.pem  # HTTPS
```

### commandmate stop

サーバーを停止します。

```bash
commandmate stop [options]
```

| オプション | 説明 |
|-----------|------|
| `-f, --force` | 強制停止（SIGKILL） |
| `-i, --issue <number>` | 指定Issueのworktree用サーバーを停止（Issue #136） |

`commandmate remote` の公開が残っていれば、先に閉じてからサーバーを止めます（Issue #5021）。公開を閉じたと確かめられない時は、サーバーを止めたうえで終了コード 4 で終わります。スマホの画面が開いたままだと、30 秒ほどかかる事があります（待ちの上限から数えた値で、測っていません）。

4 で終わると、`commandmate stop && commandmate start` の後ろの `commandmate start` は動きません。先に公開を片付けてください。`--issue` を付けた時の動きと片付け方は [`commandmate remote`](./cli-operations-guide.md#commandmate-remote) を参照してください。

### commandmate status

サーバーの状態を表示します。

```bash
commandmate status [options]
```

| オプション | 説明 |
|-----------|------|
| `-i, --issue <number>` | 指定Issueのworktree用サーバーの状態を表示（Issue #136） |
| `-a, --all` | 全サーバー（main + worktree）の状態を表示 |

稼働中（または PID ファイルが古いまま）のサーバーには、`start --daemon` がサーバーの出力を書くログファイルのパスを `Log:` の行で表示します。

### commandmate update

最新バージョンに更新します（停止 → `npm install -g commandmate@latest` → 再起動）。

```bash
commandmate update [options]
```

| オプション | 説明 |
|-----------|------|
| `--check` | 更新の有無を確認するだけ（インストール・停止・再起動を行わない） |
| `-y, --yes` | 確認プロンプトをスキップ（非対話環境では必須） |

詳細と注意事項は [アップグレード](#アップグレード) を参照してください。

### commandmate issue

GitHub Issue管理コマンドです（gh CLIが必要）。

```bash
commandmate issue create [options]
commandmate issue search <query>
commandmate issue list
```

| サブコマンド | 説明 |
|-------------|------|
| `create` | 新規Issue作成 |
| `search <query>` | Issue検索 |
| `list` | Issue一覧表示 |

#### create オプション

| オプション | 説明 |
|-----------|------|
| `--title <title>` | Issueタイトル |
| `--body <body>` | Issue本文 |
| `--bug` | Bug Reportテンプレートを使用 |
| `--feature` | Feature Requestテンプレートを使用 |
| `--question` | Questionテンプレートを使用 |
| `--labels <labels>` | ラベル（カンマ区切り） |

### commandmate docs

CommandMateのドキュメントを表示します。

```bash
commandmate docs [options]
```

| オプション | 説明 |
|-----------|------|
| `--section <name>` | 指定セクションの内容を表示 |
| `--search <query>` | ドキュメント内を検索 |
| `--all` | 利用可能なセクション一覧を表示 |

---

## エージェント側の設定

### Codex の更新ダイアログ（`CM_CODEX_UPDATE_DIALOG`、Issue #2068）

codex は TUI を開く前に新しいリリースを確認し、`$CODEX_HOME/version.json` に
`latest_version` がキャッシュされていると（＝ 2 回目以降の起動で）次のダイアログを出します。

```
  ✨ Update available! 0.149.1 -> 0.151.0
  Release notes: https://github.com/openai/codex/releases/latest
› 1. Update now (runs `npm install -g @openai/codex`)
  2. Skip
  3. Skip until next version
  Press enter to continue
```

CommandMate がこれにどう答えるかは `CM_CODEX_UPDATE_DIALOG` で選べます。
サーバー（`commandmate start`）の環境変数として設定してください。

| 値 | 送るキー | 挙動 |
|---|---|---|
| `skip` | `2` | ダイアログを閉じるだけ。**何も記録されないので次回起動でまた出ます** |
| `skip-until-next-version`（**既定**） | `3` | `version.json` に `dismissed_version` が書かれ、**次の版が出るまで二度と出ません** |
| `update` | `1` | codex が `npm install -g @openai/codex` に置き換わって終了 → **インストール完了後に CommandMate が同じ pane へ起動コマンドを送り直します** |
| `ask` | （送らない） | ダイアログをそのまま残し、**人がプロンプトパネルで選びます** |

値を認識できない場合（綴り間違いなど）は既定にフォールバックします。`updates` が
`update` として解釈されることはありません。

> **既定は `~/.codex/version.json` を書き換えます。**
> `skip-until-next-version`（既定）が送る `3` は codex に
> `dismissed_version: "<最新版>"` を書かせます。つまり **CommandMate が起動のたびに
> あなたの代理でその版を「非表示」にしています。** codex を CommandMate の外から
> 直接起動したときにも更新の告知が出なくなるのはこのためで、あなた自身が codex 側で
> Skip を押した記録と区別はつきません。
> 代理で書かれるのが困る場合は `CM_CODEX_UPDATE_DIALOG=skip`（何も書かない。ただし
> 毎回ダイアログが出ます）か `=ask`（自分で選ぶ）にしてください。
> 書き込み先は `$CODEX_HOME/version.json`（既定は `~/.codex/version.json`）だけで、
> `config.toml` には触りません。

```bash
# 既定を明示する
CM_CODEX_UPDATE_DIALOG=skip-until-next-version commandmate start --daemon

# 起動のたびに最新へ上げる（npm のグローバル領域に書き込みます）
CM_CODEX_UPDATE_DIALOG=update commandmate start --daemon

# 自分で選ぶ
CM_CODEX_UPDATE_DIALOG=ask commandmate start --daemon
```

#### 既定が `3` である理由

codex-cli 0.149.1 で実測した結果です（隔離した `CODEX_HOME`、2026-08-31）。

| キー | 実行後の `version.json` | 次回起動 |
|---|---|---|
| `2` | `dismissed_version: null`（変化なし） | **またダイアログが出る** |
| `3` | `dismissed_version: "0.151.0"` | 出ない |
| `1` | 変化なし。codex は `npm install` に置き換わって終了 | — |

`2` は「閉じた」だけで何も覚えないため、CommandMate 経由では毎回ダイアログが出て、
しかも毎回サーバーが勝手に閉じるので**利用者が更新を選べません**。これが Issue #2068 の
報告内容です。

#### pane の中で更新する経路と、外で更新する経路

codex を最新版に上げる導線は **2 本**あり、pane が落ちるかどうかが違います。
`CM_CODEX_UPDATE_DIALOG=update` は前者です。

| 経路 | 走る場所 | pane | 自動再起動 |
|---|---|---|---|
| `CM_CODEX_UPDATE_DIALOG=update`（＝ codex 自身の `1. Update now`） | **エージェントの tmux pane の中** | **素のシェルに落ちる** | **する**（CommandMate が同じ pane へ起動コマンドを送り直す） |
| `commandmate agents update` / More 画面のエージェント更新（Issue #2069） | CommandMate / CLI 自身の**子プロセス** | 落ちない | しない（そもそも落ちていないため） |

使い分け:

- **通常は後者（pane の外）を使ってください。** エージェントを走らせたまま更新でき、
  セッションが作り直されないので会話コンテキストも失われません。
- `CM_CODEX_UPDATE_DIALOG=update` は「起動時に見つかった更新をその場で当ててしまいたい」
  ときの設定です。**セッション起動処理そのものが更新を挟むため、その 1 回だけ起動が
  数十秒長くなります**（実測では 4.7 秒 → 10.3 秒）。作業中のセッションが
  更新のために作り直されることはありません（このダイアログは起動時にしか出ません）。
- **2 経路は排他です。** pane 外の更新（`commandmate agents update` / More 画面）が
  走っている最中に codex セッションを起動した場合、pane 側は `1` を送らず
  **`3`（Skip until next version）に切り替えて見送ります**（サーバーログ
  `codex-update-dialog-yielded-to-running-update`）。更新はもう別プロセスが
  やっているので取りこぼしはなく、同じ npm グローバル領域に `npm install -g` が
  2 つ同時に走って壊れることを防ぎます。

> **バージョン指定の違い。** pane の中で走るコマンドは codex 自身が組み立てるもので、
> `npm install -g @openai/codex`（**版の指定なし**＝ npm の `latest` タグ）です。
> CommandMate 側から変えることはできません。pane の外の経路（#2069）は
> `@openai/codex@latest` を明示します。**解決先はどちらも同じ**ですが、
> 文字列が違うのは「片方が codex のもので、片方が CommandMate のもの」だからです。

#### `ask` を選んだときの注意

- ダイアログが残っている間、その pane はプロンプト待ちです。`commandmate wait` は
  exit 10（プロンプト検出）で返り、`commandmate send` は「まだ入力できない」として失敗します。
- **Auto-Yes はこのダイアログには答えません**（Issue #1829 のガード）。`1` は codex を
  終了させるため、機械が選んでよい選択肢ではないからです。
- パネルで `1`（Update now）を選ぶと codex は終了し、pane にシェルが残ります。
  セッション起動の待ち時間内であれば CommandMate が起動コマンドを送り直しますが、
  それより後に選んだ場合は **Stop → Start でセッションを起こし直してください**。
  pane を落とさずに更新したいなら、`1` ではなく `3`（Skip until next version）を選んで
  上表の「pane の外の経路」で更新するのが確実です。

---

## トラブルシューティング

固まって見えるセッション、素の `tmux attach` が空白に見える件、スマホからのアクセスなどのよくある質問は
[トラブルシューティング & FAQ](./troubleshooting.md) にまとめています。

### command not found エラー

`commandmate: command not found` と表示される場合：

```bash
# npm グローバルの bin パスを確認
npm config get prefix

# PATH に追加（bash/zsh）
export PATH="$(npm config get prefix)/bin:$PATH"

# 永続化（~/.bashrc or ~/.zshrc に追加）
echo 'export PATH="$(npm config get prefix)/bin:$PATH"' >> ~/.zshrc
source ~/.zshrc
```

### 権限エラー（EACCES）

`npm install -g` で権限エラーが発生する場合：

#### 方法1: npm prefix を変更（推奨）

```bash
mkdir -p ~/.npm-global
npm config set prefix '~/.npm-global'
export PATH=~/.npm-global/bin:$PATH

# 永続化
echo 'export PATH=~/.npm-global/bin:$PATH' >> ~/.zshrc
source ~/.zshrc

# 再インストール
npm install -g commandmate
```

#### 方法2: sudo を使用（非推奨）

```bash
sudo npm install -g commandmate
```

### ポート競合

`Error: Port 3000 is already in use` と表示される場合：

```bash
# 別ポートで起動
commandmate start --port 3001

# または、CLI で起動したサーバーを停止
commandmate stop

# ソースから起動したサーバーは、起動した作業木で（別の作業木の物なら、止めずに場所を表示して終わる）
CM_PORT=3000 ./scripts/stop-server.sh
```

`stop.sh`・`stop-server.sh` は、ポートで待ち受けている物を `lsof` で調べます。調べられないときは、何も止めずに 0 以外で終わります（以前は `lsof` が無い Linux・WSL2 では `ss` と `fuser` で探して止めていました）。

- **`lsof` が無い機械**: `lsof` を入れてからやり直します（例: `sudo apt-get install lsof`）。入れられないときは、`ss -ltnp 'sport = :3000'` で PID を、`readlink /proc/<PID>/cwd` で作業ディレクトリを自分の目で確かめ、自分のサーバーのときだけ `kill <PID>` で止めます。
- **`lsof` が警告を出す機械**（読めないマウントがあるときなど）: 答えが欠けているかもしれないので、警告が 1 行でも出れば止めません。表示された警告の原因を直すか、下の手順で止めます。
- **ほかの script**: 調べられないとき、`start.sh --daemon` と `status.sh` は `WARNING: … who listens on port 3000 is not known for sure.` と表示して続けます。`start.sh` はポートの使用中を先に見つけられないので、使用中なら起動したサーバーがポートを取れずに終わります（動いているサーバーは止まりません。`logs/server.log` を見てください）。`status.sh` の「Not running」も確かではありません。`build-and-start.sh --daemon` は、動いているサーバーのファイルを書き換えないように、ビルドの前に止まります。

`commandmate stop` も `stop-server.sh` も使えないときだけ、手で止めます。PID を 1 度だけ調べ、その PID（`p` の行）と作業ディレクトリ（`n` の行）を表示してから、`yes` と答えたときに同じ PID を止めます。待ち受けている物が無ければ何もしません。別の物が混ざっていたら `yes` と答えず、別のポートを使ってください。`-sTCP:LISTEN` を外すと、3000 番に接続しているだけのブラウザ等まで対象になります。

```bash
pids=$(lsof -nP -iTCP:3000 -sTCP:LISTEN -t | paste -sd, -)
if [ -n "$pids" ]; then
  lsof -a -d cwd -p "$pids" -Fpn
  printf 'すべて自分のサーバーなら yes: '
  read -r answer
  if [ "$answer" = yes ]; then kill -9 $(echo "$pids" | tr ',' ' '); fi
fi
```

### サーバーが起動しない

```bash
# ステータス確認
commandmate status

# 強制停止して再起動
commandmate stop --force
commandmate start --daemon

# ログを確認（設定ディレクトリ内。パスは commandmate status の Log: 行にも出ます）
tail -f ~/.commandmate/logs/server.log
# --issue 135 で起動した並列サーバーは別ファイル
tail -f ~/.commandmate/logs/server-135.log
```

`commandmate start --daemon`（と、それで再起動する `commandmate update`）は、サーバーの標準出力・標準エラーを設定ディレクトリの `logs/server.log`（`--issue <N>` のサーバーは `logs/server-<N>.log`）に追記します。ファイルの権限は所有者のみ（0600）で、ローテーションで回した `server.log.1` 以降も 0600 にします（`scripts/start.sh` が 0640 で作った既存のファイルも、CLI の daemon が開く・回すときに 0600 へ締めます）。起動のたびに区切り行（`=== <日時> commandmate start --daemon ... ===`）を書きます。

- **ローテーション**: 起動時に 10MB 以上なら `server.log.1` へ回し、古い世代は `.2`・`.3` へずらします（3 世代まで保持。`scripts/build-and-start.sh` と同じ考え方）。稼働中には回さないので、長く動かし続けたサーバーのログは 10MB を超えることがあります。
- ログファイルを開けない場合（ディレクトリが作れない、シンボリックリンクが置かれている等）は警告を出し、出力を捨ててサーバーは起動します。
- `CM_LOG_DIR` はこのファイルの置き場所を変えません（`CM_LOG_DIR` はサーバーが会話ログに、CLI がセキュリティログに使う別の設定です）。
- フォアグラウンド起動（`commandmate start`）の出力は端末に出るだけで、このファイルには書かれません。

### 依存関係のエラー

```bash
# tmux が見つからない
brew install tmux  # macOS
sudo apt install tmux  # Ubuntu/Debian

# Node.js のバージョンが古い
node -v  # v22 以上が必要
```

### データベースエラー

先にサーバーのログで理由を確認してください（[ログの読み方](./troubleshooting.md#データベースを使えずサーバーが終わる)）。下の手順は、記録だけでなく、migration の前に取った複製（`~/.commandmate/data/db-backups/`）も削除します。

```bash
# データベースをリセット（データが削除されます）
rm -rf ~/.commandmate/data
commandmate init --force
```

---

## アップグレード

**v0.65.0 以前から上げ、`commandmate remote` を使ったことがあれば、下のどのやり方（`commandmate update`・手動・git clone）でもなく、「[アップグレード時の注意](#アップグレード時の注意)」の手順で上げてください。**

グローバルインストール（`npm install -g commandmate`）の場合は、`commandmate update` の 1 コマンドでアップグレードできます。

```bash
commandmate update
```

グローバルインストール環境では、次の順で実行されます。

1. npm registry に最新バージョンを問い合わせ、現在のバージョンと比較する
2. 更新がある場合のみ、注意事項を表示して確認を求める（デフォルトは「いいえ」）
3. サーバーが稼働中であれば停止する
4. `npm install -g commandmate@latest` を実行する
5. インストールされたバージョンが最新版と一致するか検証する
6. 停止したサーバーを再起動し、応答を確認する（HTTP の答えが無い間は最大 5 分、最初の答えから 30 秒）

更新前に稼働していなかった場合、サーバーは再起動されません（勝手に起動しません）。
すでに最新の場合・ローカルの方が新しい場合・プレリリース版の場合は、更新せずに終了します。

### 更新の有無だけを確認する

`--check` を付けると、バージョンを表示するだけで何も変更しません。

```bash
commandmate update --check
```

```
Current: v0.9.0
Latest: v0.10.0
Update available: yes
```

### 非対話環境での実行

確認プロンプトをスキップするには `--yes` を付けます。

```bash
commandmate update --yes
```

TTY のない環境（CI・スクリプト等）で `--yes` を付けずに実行した場合、更新は実行されず終了コード `2` で終了します。

### アップグレード時の注意

- **起動オプションは復元されません**: 再起動後は `.env` の設定のみで起動します。`--auth` / `--auth-expire` / `--cert` / `--key` / `--allow-http` / `--allowed-ips` / `--trust-proxy` / `--port` / `--dev` を付けて起動していた場合は、update 後に手動で起動し直してください（`--auth` は起動のたびに新しいトークンが生成されるため、既存のトークンは無効になります）。
- **worktree 用サーバー（`--issue`）は自動で停止・再起動されません**: `npm install -g` はパッケージディレクトリ（`dist/` / `.next/`）を置換するため、稼働中の worktree サーバーは異常終了する可能性があります。update **前**に `commandmate stop --issue <number>` で停止し、update 後に `commandmate start --issue <number>` で再起動してください（稼働中の場合は update が警告を表示します）。
- **権限エラー（EACCES）**: `sudo` で再実行しないでください。[権限エラー（EACCES）](#権限エラーeacces) の手順で npm のグローバルディレクトリの権限を修正してから、再度 `commandmate update` を実行します。
- **認証が有効な場合**: 再起動後の応答確認が「サーバー応答の確認のみ」に緩和され、警告付きで成功終了します。厳密に確認するには `CM_AUTH_TOKEN` を設定して実行してください（IP 制限・自己署名証明書の環境でも同様に緩和されます）。
- **更新に失敗した場合**: 更新前のバージョンに戻すコマンド（`npm install -g commandmate@<更新前のバージョン>`）が表示されます。サーバーの停止に失敗した場合は、何も変更せずに中止されます。
- **v0.65.0 以前から上げるとき、`commandmate remote` を使ったことがあれば**: `commandmate update` と画面の更新は使わず、次の順で上げてください。期限が切れても公開は自動では閉じず、前のバージョンはそれを確かめずに更新します（使ったことが無ければ、いつもどおり `commandmate update` で上げられます）。
  1. サーバーを**すべて**止める。`commandmate stop`（`--issue` のサーバーは `commandmate stop --issue <番号>`）は、終了コード `0` で終わることを確かめます（`4` のときの見分け方は、下の「前のバージョンへ戻す」の手順 3 と同じです）。PM2・systemd はそれぞれの止め方、フォアグラウンドの物はその端末で Ctrl+C、checkout から起動した物は、起動したときのディレクトリで `node bin/commandmate.js stop` です。
  2. グローバルに入れて使っていれば、`npm install -g commandmate@latest` で新しいバージョンを入れる。まだ起動しません。
  3. `commandmate --version` が `0.66.0` 以上と出ることを見てから、`commandmate remote stop` を実行する（Tailscale で公開した物は、公開した時と同じアカウント・名前で Tailscale につないでから）。`Failed to close` と出たら、[`commandmate remote`](./cli-operations-guide.md#commandmate-remote) の「片付かない場合」で片付けます。閉じると `The CommandMate server is still running.` と続けて出ますが、1 で止めていれば動いていません。
  4. checkout から公開したことがあれば、公開したときのディレクトリ（ふつうは checkout の一番上）で、`git pull`、`npm install`、`npm run build:all` を順に実行し、`node bin/commandmate.js --version` が `0.66.0` 以上と出ることを見てから、`node bin/commandmate.js remote stop` を実行する。まだ起動しません。ほかの場所や、グローバルに入れた CLI では、記録が見つかりません。`Failed to close` のときは 3 と同じです。
  5. **3・4 で何と出ても**、「片付かない場合」の手順 3 の見方で、公開が残っていないことを確かめる。前のバージョンは、`commandmate remote` を実行し直しても前の公開を閉じず、記録だけを書き替えます。`Closed the ... session.` と出ても、別の公開が残っていることがあります。Cloudflare は、`ps -axww -o pid=,command=` の一覧に、`--pidfile` の先が `.commandmate/cloudflared.pid` で終わる物が残っていないかを見ます。自分で公開した物が在れば、その番号だけを `kill <番号>` で止め、無くなるまで見ます（`sudo` や別の利用者で公開した物は、その利用者で止めます）。Tailscale は、公開に使ったアカウントごとに見ます。
  6. 残っていないと確かめてから、いつものやり方で起動する（`commandmate start --daemon` など）。確かめられない間は起動しないでください。残った公開を新しいバージョンが見つけられず、認証なしのサーバーに外から届くことがあります。
- **v0.65.0 以前から v0.66.0 以降へ上げて、終了コード `3` で終わったとき**: 前のバージョンの `commandmate update` は、応答を 30 秒しか待たず、その間にサーバーが終わっても気づきません。「サーバは起動しましたが応答を確認できませんでした」（`npx` で起動しているときは `The server started but did not answer in time.`）と出たときは、新しいバージョンは入っていますが、サーバーは次のどちらかです。**もう一度起動する前に**、`commandmate status` とサーバーのログ（`~/.commandmate/logs/server.log`）で見分けてください。
  - **動いている**（`Status:  Running` と出る）: 起動の途中です。v0.64.0 以前から上げたときは、データベースの移行が続いていることがあります（v0.66.0 以降のサーバーは、移行が終わるまで待ち受けを開きません）。止めずに、画面が開くまで待ちます。待っている間に終わることもあるので、開かなければ、もう一度 `commandmate status` を見てください。
  - **動いていない**（`Status:  Not running` か `Stopped` と出る）: 理由を出して終わっています。ログの最後を見て、原因を直してから起動します（[ログの読み方](./troubleshooting.md#データベースを使えずサーバーが終わる)）。ログのファイルが無ければ（v0.46.0 以前から上げたとき）、動いていないと確かめた後に `commandmate start --daemon` を実行してください。起動できなければ、理由が端末に出ます。

  v0.64.0 以前から上げるときに記録が多ければ、下の「手動でアップグレードする」の手順を使うと、新しいバージョンの CLI が最大 5 分待ちます。

### 手動でアップグレードする（fallback）

`commandmate update` を使えない場合は、従来どおり手動でアップグレードできます。

```bash
commandmate stop
npm install -g commandmate@latest
commandmate start --daemon
```

git clone した開発環境（グローバルインストールではない環境）では、`commandmate update` は更新を実行せず次の手順を案内して終了します。

```bash
git pull
npm install
commandmate stop             # ビルドの間、サーバーは止まる
npm run build:all
commandmate start --daemon   # または npm start
```

> 止めるのはビルドより先です。同じディレクトリから本番が動いている間は、ビルドは断られます（[デプロイガイド](../DEPLOYMENT.md#開発環境git-cloneの場合)）。

> `npm run build` ではなく `npm run build:all` を実行してください。`npm run build` は Next.js のビルドのみで、サーバー本体（`dist/server`）と CLI（`dist/cli`）が更新されません。

アップグレード後、バージョンを確認：

```bash
commandmate --version
```

### 前のバージョンへ戻す（データベースの版 75）

**どのバージョンへ戻すときも、前のバージョンを入れる前に、今のバージョンで次の順に止めてください。** 動いているまま入れ替えると、サーバーが異常終了することがあります。

1. `--issue` のサーバーを `commandmate stop --issue <番号>` で止め、終了コード `0` で終わることを確かめる
2. `commandmate start --daemon` のほかで動かしているサーバーを止める。PM2・systemd はそれぞれの止め方、フォアグラウンドの物（`commandmate start`・`npm start`）はその端末で Ctrl+C です。checkout から起動した物（checkout の `remote` が起動した物も）は、起動したときのディレクトリで `node bin/commandmate.js stop` を実行します。残っていると、次の `commandmate stop` が `4` で終わることがあります。別のポートの物は、`0` で終わっても動いたままなので、ここで必ず止めます
3. `commandmate stop` を実行し、終了コード `0` で終わることを確かめる。`0` でなければ、下に「進めます」と書いた場合を除いて、先へ進まないでください。`4` のときは、手順 1 も含めて、画面に出た理由で分かれます
   - `something is answering on` を含む行: 記録の無い物が、設定のポートで動いています。同じ行の `PID` の後の命令を見ます。CommandMate なら、手順 2 のやり方で止めます（どれにも当たらなければ `kill <PID>`）。CommandMate でなく、ほかの理由の行も無ければ、次へ進めます（起動するときは、別のポートにします）
   - `Failed to stop` を含む行: サーバーを止められていません。止まるまで先へ進まないでください
   - `session` を含む行（`is no longer open.` で終わる行は、閉じた知らせなので除く）: 公開（`commandmate remote`）が残っているおそれがあります。画面の案内と [`commandmate remote`](./cli-operations-guide.md#commandmate-remote) の「片付かない場合」で、片付けてから進みます
4. checkout から公開したことがあれば、公開したときのディレクトリ（ふつうは checkout の一番上）で、`node bin/commandmate.js --version` が `0.66.0` 以上と出ることを見てから、`node bin/commandmate.js remote stop` を実行する（checkout が v0.65.0 以前なら、先に `git pull`、`npm install`、`npm run build:all` で新しくします）。`Failed to close` なら、「片付かない場合」で片付けます
5. `commandmate remote` を使ったことがあれば、**3・4 で何と出ても**、[`commandmate remote`](./cli-operations-guide.md#commandmate-remote) の「片付かない場合」の手順 3 の見方で、公開が残っていないことを確かめる。`commandmate stop` と `remote stop` が閉じるのは、記録が残っている 1 つだけです。Cloudflare は、`ps -axww -o pid=,command=` の一覧に、`--pidfile` の先が `.commandmate/cloudflared.pid` で終わる物が残っていないかを見ます。自分で公開した物が在れば、その番号だけを `kill <番号>` で止め、無くなるまで見ます（`sudo` や別の利用者で公開した物は、その利用者で止めます）。Tailscale は、公開に使ったアカウントごとに見ます。確かめられない間は、先へ進まないでください

公開を先に片付けるのは、v0.65.0 以前は、残った公開を確かめずに起動するためです。同じポートで認証なしで起動すると、外からそのまま届きます。前のバージョンの CLI では閉じられない公開もあります（Cloudflare の公開の途中、URL が決まる前に止まった記録を読めず、`No remote session is recorded` と出して `0` で終わります）。

**v0.65.0 へ戻すとき**は、このあと `npm install -g commandmate@0.65.0` で入れ、`commandmate start --daemon` で起動するだけです（`commandmate update` では戻せません）。データベースの版は同じ 75 なので、戻す必要はありません。**v0.64.0 以前へ戻すとき**は、続けて下の手順でデータベースも戻してください。

版 75 で `chat_messages` に列 `operation_keys`（送信の番号）を追加しました。版 75 のデータベースは、それより前の CommandMate では使えません。前のバージョンを入れる前に、同じインストールか、戻すデータベースを使うサーバーを（`--issue` のサーバーも）**すべて**止め、前のバージョンで使うデータベースを 1 つずつ、そのバージョンが開ける版まで、下の (a) か (b) で戻してください。開ける版は、v0.62.0〜v0.64.0 が 74、v0.51.1〜v0.61.3 が 72 までです。そこまで戻せないデータベースは、そのバージョンでは使えません。

> **戻さずに前のバージョンを起動したとき**: サーバーは起動し、ページも開きますが、ワークツリーの一覧などのデータは読み込めません（API が 500 を返します）。起動に成功したように見えるので、サーバーのログに `This database (schema v75) was created by a newer version of CommandMate` があるかを確認してください。データベースは変更されず、記録は残っています。この動きは起動したバージョンが決めるもので、上に書いた v0.51.1〜v0.64.0 はこのとおりです。待ち受けを開く前にデータベースを確かめるようになったバージョンでは、サーバーは起動せず、ログに理由と次の手を出して終わります（[ログの読み方](./troubleshooting.md#データベースを使えずサーバーが終わる)）。
>
> | 起動のしかた | ログ | 止め方 |
> |---|---|---|
> | `commandmate start --daemon` | `~/.commandmate/logs/server.log` | `commandmate stop` |
> | `commandmate start --daemon --issue <N>` | `~/.commandmate/logs/server-<N>.log` | `commandmate stop --issue <N>` |
> | フォアグラウンドで起動（`commandmate start`・`npm start`） | 起動した端末の出力 | その端末で Ctrl+C |
>
> 上に書いたサーバーを**すべて**止めてから、(a) か (b) でデータベースを戻すか、新しいバージョンを入れ直して（`npm install -g commandmate@latest`）起動してください。ログに出る `commandmate update` は、新しいバージョンへ上げるための案内です。前のバージョンを使い続けるときは実行しないでください。

戻し方は 2 つあります。

- (a) 移行の直前に自動で取られるスナップショットに戻す: スナップショットより後の記録は失われます。手順は [アップデート後に DB を migration の前へ戻したい？](./troubleshooting.md#アップデート後に-db-を-migration-の前へ戻したい) を参照してください（`-wal`・`-shm` の扱いも書いてあります）。
- (b) 列だけを削除する: 記録は残り、失うのは送信の番号だけです。戻るのは版 74 までなので、使えるのは v0.62.0〜v0.64.0 へ戻すときだけです。

(b) の手順:

1. 上に書いたサーバーを**すべて**停止する（`--issue` のサーバーも含む）。
2. スナップショットを取る: `sqlite3 <DB> "VACUUM INTO '<写し>'"`。データベースのファイルだけをコピーしないでください（WAL にある新しい記録が抜けることがあります）。
3. `sqlite3 <DB> "SELECT MAX(version) FROM schema_version"` が `75` を返すことを確認する。**`75` でないときは、ここで中止してください**（この手順は、版 75 が最新の間だけ使えます）。
4. 下の SQL を `drop-v75.sql` というファイルに保存する。

```sql
BEGIN IMMEDIATE;
DROP INDEX IF EXISTS idx_chat_messages_operation_keys;
ALTER TABLE chat_messages DROP COLUMN operation_keys;
DELETE FROM schema_version WHERE version = 75;
COMMIT;
PRAGMA integrity_check;
```

5. ファイルから流す。`sqlite>` の画面に SQL を貼り付けないでください（貼り付けると `-bail` が効かず、列を削除できなくても次へ進み、版の行だけが消えます）。

```bash
sqlite3 -batch -bail <DB> < drop-v75.sql
```

6. `ok` が表示され、手順 3 と同じコマンドが `74` を返すことを確認する。違うときは、前のバージョンを起動しないでください。
   - `75` のままのとき: データベースは変わっていません。スナップショットには戻さず、すべてのサーバーが停止しているかと、表示されたエラーを確認する。
   - `74` なのに `ok` が出ないとき: すべてのサーバーが停止していることを確認してから、手順 2 のスナップショットに戻す（戻し方は (a) のリンク先と同じ）。スナップショットは版 75 なので、起動するのは今のバージョンです。
7. 前のバージョンをインストールして起動する。

---

## アンインストール

### 1. サーバーを停止

```bash
commandmate stop
```

### 2. パッケージをアンインストール

```bash
npm uninstall -g commandmate
```

### 3. 設定ファイルを削除（オプション）

```bash
# 設定とデータを完全に削除
rm -rf ~/.commandmate
```

---

## 次のステップ

- [Webアプリ操作ガイド](./webapp-guide.md) - ブラウザからの基本操作
- [クイックスタートガイド](./quick-start.md) - 契約と検証の最小ループと、5 分の開発フロー
- [デプロイガイド](../DEPLOYMENT.md) - 本番環境への展開

---

## 関連ドキュメント

- [README](../../README.md) - プロジェクト概要
- [アーキテクチャ](../architecture.md) - システム設計
- [Trust & Safety](../TRUST_AND_SAFETY.md) - セキュリティと権限
