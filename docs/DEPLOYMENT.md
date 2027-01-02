[English](./en/DEPLOYMENT.md)

# CommandMate デプロイメントガイド

本ドキュメントは、CommandMate をプロダクション環境にデプロイする手順を説明します。

## 目次

1. [前提条件](#前提条件)
2. [セットアップ手順](#セットアップ手順)
3. [開発環境セットアップ](#開発環境セットアップ)
4. [環境変数の設定](#環境変数の設定)
5. [ビルドとデプロイ](#ビルドとデプロイ)
6. [プロセス管理](#プロセス管理)
7. [セキュリティ](#セキュリティ)
8. [トラブルシューティング](#トラブルシューティング)

## 前提条件

以下のツールがインストールされている必要があります：

| ツール | バージョン | 必須 | 確認コマンド |
|--------|----------|------|------------|
| Node.js | v22+ | ✓ | `node -v` |
| npm | - | ✓ | `npm -v` |
| Git | - | ✓ | `git --version` |
| tmux | - | ✓ | `tmux -V` |
| Claude CLI | - | △ | `claude --version` |

## セットアップ手順

### npm グローバルインストール（推奨）

最も簡単な方法です。

```bash
# インストール
npm install -g commandmate

# 初期設定（対話形式）
commandmate init

# サーバー起動
commandmate start --daemon
```

ブラウザで http://localhost:3000 にアクセスしてください。

### CLI コマンド

| コマンド | 説明 |
|---------|------|
| `commandmate init` | 初期設定（対話形式） |
| `commandmate init --defaults` | 初期設定（デフォルト値） |
| `commandmate start --daemon` | バックグラウンド起動 |
| `commandmate start --port 3001` | ポートを指定して起動 |
| `commandmate stop` | サーバー停止 |
| `commandmate status` | 状態確認 |

詳しくは [CLI セットアップガイド](./user-guide/cli-setup-guide.md) を参照してください。

---

## 開発環境セットアップ

> **Note**: 以下は開発者・コントリビューター向けのセットアップです。一般利用には上記の npm グローバルインストールを推奨します。

### 自動セットアップ

```bash
git clone https://github.com/kewton/CommandMate.git
cd CommandMate
./scripts/setup.sh  # 依存チェック、環境設定、ビルド、起動まで自動実行
```

`setup.sh` は以下を自動実行します：
1. 依存関係のチェック（`preflight-check.sh`）
2. npm 依存関係のインストール
3. 対話式環境設定（`setup-env.sh`）
4. データベース初期化、ビルド、起動（`build-and-start.sh --daemon`）

> **Note**: `build-and-start.sh` / `start.sh` / `restart-nobuild.sh` / `stop.sh` はプロジェクトルートの `.env` ファイルを自動読み込みします。カスタムサーバー（`node dist/server/server.js`）は Next.js の `.env` 自動読み込みが効かないため、スクリプト側で環境変数を export しています。環境変数が既に設定されている場合は `.env` の値で上書きされません。

> **Warning**: 読み込み本体の `scripts/load-env.sh` は **bash 専用** です（`${BASH_SOURCE[0]}` と `[[ =~ ]]` を使います）。zsh などから `source` すると **1 変数も読まずに終了します**。Issue #2132 以降は無言で成功せずエラーを出して失敗しますが、`source` で手動起動するのではなく、下記の `./scripts/start.sh --daemon` / `./scripts/restart-nobuild.sh` を使ってください。

### 手動セットアップ

カスタマイズが必要な場合は、手動でセットアップできます：

#### 1. リポジトリのクローン

```bash
git clone https://github.com/kewton/CommandMate.git
cd CommandMate
```

#### 2. 依存関係のチェック

```bash
./scripts/preflight-check.sh
```

#### 3. npm 依存関係のインストール

```bash
npm install
```

#### 4. 環境変数の設定

**対話式設定（推奨）**:

```bash
./scripts/setup-env.sh
```

対話式で以下を設定できます：
- `CM_ROOT_DIR`: リポジトリの管理範囲（クローン先・登録境界）
- `CM_PORT`: サーバーポート（デフォルト: 3000）
- `CM_BIND`: バインドアドレス（外部アクセス有効時は 0.0.0.0）
**手動設定**:

```bash
cp .env.production.example .env
# .env を編集
```

> **Note**: 旧名称の環境変数（`MCBD_*`）も後方互換性のためサポートされていますが、新名称（`CM_*`）の使用を推奨します。
>
> **重要**: `CM_BIND=0.0.0.0` で外部公開する場合は、リバースプロキシでの認証設定を推奨します。詳細は [セキュリティガイド](./security-guide.md) を参照してください。

#### 5. データベースの初期化

```bash
npm run db:init
```

#### 6. ビルド

```bash
npm run build
```

> **Note**: `./scripts/*` スクリプトは開発環境（git clone）でのみ使用可能です。グローバルインストールでは `commandmate` CLI を使用してください。

## 環境変数の設定

### 必須変数

| 変数名 | 説明 | 例 |
|--------|------|-----|
| `CM_ROOT_DIR` | リポジトリの管理範囲。配下のリポジトリのみ登録でき、クローン先もここになる。リポジトリを格納するコンテナであり、走査対象ではないため、設定しただけでは何も発見されない。 | `/home/user/repos` |
| `CM_BIND` | バインドアドレス（本番は `0.0.0.0`） | `0.0.0.0` |
### オプション変数

| 変数名 | 説明 | デフォルト |
|--------|------|-----------|
| `CM_PORT` | サーバーポート | `3000` |
| `CM_BROWSE_ROOTS` | フォルダ選択・登録を許可する追加ディレクトリ（カンマ区切り）。`CM_ROOT_DIR` は常に含まれる。 | 未設定（`CM_ROOT_DIR` のみ） |
| `CM_DB_PATH` | SQLiteデータベースのパス | グローバル: `~/.commandmate/data/cm.db`、ローカル: `./data/cm.db` |
| `CM_LOG_LEVEL` | ログレベル | `info` |
| `CM_LOG_FORMAT` | ログフォーマット | `json` |

> **Note**: 旧名称（`MCBD_*`）も後方互換性のためサポートされています。詳細は `.env.example` を参照してください。

#### `CM_BROWSE_ROOTS`（許可ルート）

Repositories 画面の「参照…」で辿れる範囲、および Local Path 登録が受け付ける範囲を決めます。
`CM_ROOT_DIR` は常に暗黙で含まれるため、管理ディレクトリ配下だけを使う場合は設定不要です。

```bash
# ~/repos の外にあるリポジトリも登録したい場合
CM_BROWSE_ROOTS=/Users/me/work,/opt/src
```

- 許可ルートは `GET /api/fs/browse`・`POST /api/repositories/validate-path`・
  `POST /api/repositories/scan` で共通に評価されます。「参照で選べたのに登録できない」は起きません。
- ここに指定したディレクトリは、認証済みクライアントに**ディレクトリ名が読める**ことを意味します
  （ファイル名は返しません）。必要最小限の範囲に絞り、`/` のような広すぎる指定は避けてください。
- clone 先は `CM_BROWSE_ROOTS` の影響を受けず、常に `CM_ROOT_DIR` です。

#### `CM_DB_PATH` の解決順序と制約

`CM_DB_PATH` は環境変数として読まれます（`.env` に書く場合と等価です。dotenv が `.env` を
プロセス環境に読み込むためで、どちらか一方だけが効くということはありません）。

1. `CM_DB_PATH`（旧名 `MCBD_DB_PATH` も可）
2. `DATABASE_PATH`（非推奨。警告を出力）
3. インストール種別ごとの既定値（上表）

指定できる場所には制限があります（SEC-001）:

- グローバルインストール: ホームディレクトリ配下であること
- ローカルインストール: `/etc` `/usr` `/bin` `/sbin` `/var` `/tmp` `/dev` `/sys` `/proc` の外であること

制限を外れた `CM_DB_PATH` は**起動時にエラーで停止**します。既定値へ黙って差し替えることはしません
（差し替えると、指定したものとは別の DB をサーバーが開いてしまうため）。`/tmp` に隔離用 DB を
置くことはできないので、`$HOME` 配下や作業ディレクトリ配下を使ってください。

## ビルドとデプロイ

### プロダクションビルド

```bash
# ビルド
npm run build

# ビルドの確認
npm run start
```

### 再起動：ビルドあり／なしの使い分け

**再起動のたびにビルドしてはいけません。** `npm run build` は `.next/BUILD_ID` を書き換えるため、開いているブラウザタブが chunk を取得できなくなって壊れます（`.commandmate/verify.yaml` が `skipInPrimaryCheckout: true` でビルドを外しているのと同じ理由）。

| やりたいこと | コマンド | ビルド |
|-------------|---------|--------|
| `.env` だけ変えた（ビルドの入力は変えていない）、クラッシュから復帰したい | `./scripts/restart-nobuild.sh` | **しない** |
| 停止中のサーバーをバックグラウンドで起こしたい | `./scripts/start.sh --daemon` | **しない** |
| ビルドの入力（下記の規則。`src/`・`server.ts`・`package.json` の版など）が変わった | `./scripts/check-open-tasks.sh && ./scripts/stop-server.sh && ./scripts/build-and-start.sh --daemon` | する |

```bash
# ビルドせずに再起動（.env の変更を反映する標準手段）
./scripts/restart-nobuild.sh

# ポートを指定する場合（.env の CM_PORT より環境変数が優先される）
CM_PORT=3011 ./scripts/restart-nobuild.sh

# 停止中から起こすだけ（ビルドしない）
./scripts/start.sh --daemon

# ヘルプ
./scripts/start.sh --help
./scripts/restart-nobuild.sh --help
```

`--daemon` は `nohup npm start` をバックグラウンドで起動し、PID を `logs/server.pid`（`chmod 600`）に、ログを `logs/server.log` に書きます。停止は `./scripts/stop-server.sh` です（`CM_PORT` を付けて起動したなら、起動の表示のとおり `CM_PORT=<ポート> ./scripts/stop-server.sh`）。

> **Note（検証の終わっていない作業、Issue #5054）**: 作業（task）の登録から正式な検証が終わるまでの間にサーバーを作り直すと、その検証の `env-clean` が不合格になります。`restart-nobuild.sh` と `/rebuild` は、サーバーを止める前に `./scripts/check-open-tasks.sh` で DB を読むだけの確認をし、走っている検証か、これから検証する登録済みの task が在れば、作業木と task を名指しして止まります。手で作り直す時も、止める前にこの台本を流してください（ポートを指定するなら `CM_PORT=<ポート>` を付けます）。検証が不合格で終わった task は、知らせて（取り消しの `curl` も出して）進みます。この DB を使っているサーバーが無いと確かめられた時（落ちた後の復旧など）は、名指しして進みます。それ以外の時は、DB が読めないか、サーバーがその DB を開いていると確かめられなければ、「無い」とは言わずに止まります。承知で進める時は、出力の `CM_REBUILD_OVER_TASKS=<値>` をそのまま付けます（使った事は出力に残ります）。`stop.sh` / `stop-server.sh` / `build-and-start.sh` / `restart.sh` と、`commandmate update`・画面の更新ボタンは、この確認をしません。
>
> この確認で防げないもの: 別の DB の task、ほかの利用者の process、合格で終わった task を作り直しの後に同じ基準で検証し直す形。PM2 の `commandmate` が、この作業木の設定と別のポート・別の DB で動いている時（`stop.sh` / `restart.sh` はそれを操作しますが、確認が見るのはこの作業木の設定のポートと DB です）。

> **Note（止める相手、Issue #4919）**: `stop.sh` / `stop-server.sh` は、**打った作業木で動いているサーバーだけ**を止めます。ポートや `logs/server.pid` のプロセスの作業ディレクトリがこの作業木でない・確かめられない（`node` が PATH に無い場合も）ときは、1 つも止めずに相手の PID と場所を出して 0 以外で終わり、`restart-nobuild.sh` / `restart.sh` も起動へ進みません。別の作業木のサーバーは、その作業木で止めてください。この作業木のサーバーが別のポートで動いているときは、触らずにそのポートを知らせて 0 で終わります。PM2 が入っている機械の `stop.sh` / `restart.sh` は対象外で、今までどおり PM2 の `commandmate` を、どの作業木の物でも操作します。

> **Note**: `./scripts/start.sh --daemon` はビルドしないため、`dist/server/server.js` が無い状態では起動せずエラーになります。初回だけ `./scripts/build-and-start.sh --daemon` を実行してください。

> **Note**: 起動時に `.env` が存在するのに 1 変数も読み込めていない場合、サーバーは起動ログに `[env] ...` の警告を出します（Issue #2132）。この警告が出たら環境変数が全滅しているので、Web Push・DB パス・worktree ルートがすべて既定値になっています。

> **Note（継いだ環境変数と `.env` の食い違い、Issue #4916）**: 既定の tmux サーバーなどから継いだ `CM_DB_PATH` / `CM_ROOT_DIR` が `.env` と食い違う場合、`stop.sh` / `stop-server.sh` / `start.sh` / `build-and-start.sh` は**サーバーを止める前・ビルドの前に**鍵の名前・`.env` のパス・直し方（外す変数と `.env` を合わせる道だけ）を stderr に出して 0 以外で終わります（値は表示しません）。直し方は、継いだ変数をそのシェルで外して同じ 1 回の呼び出しで手順を流し直すか（エージェントの Bash のようにコマンドごとに新しいシェルになる所では同じ呼び出しで行う。自分で指定したのでなければ `CM_PORT`・`MCBD_PORT` も外す）、`.env` の値を環境に合わせるかです。`unset` は打ったシェルにだけ効きます。`restart-nobuild.sh` も止まります（先に中の `check-open-tasks.sh` が判定）。`restart.sh`（PM2 が無い道）は中の `stop.sh` が判定して止まり、起動へ進みません。`CM_PORT` だけの食い違いは使うポートを表示してそのまま続けます（`CM_PORT=3011 ./scripts/...` や `/rebuild --port` は従来どおり）。`status.sh` / `health-check.sh` は読むだけなので警告にとどめ、stdout と終了コードは変えません。同じ場所を指す表記の違い（相対と絶対、`./`・`..`・`//`・末尾の `/`、symlink の親、前後の引用符 1 組、CRLF・末尾の空白、行末の ` # コメント`）は食い違いとしません。`.env` が無い、またはその鍵が `.env` に無い場合は比べる相手が無いためこの守りは働かず、継いだ値をそのまま使います（無言で通します）。`npm start` / `npm run dev` / `npm run db:init` の直打ちと `restart.sh` の PM2 の道は対象外で、`MCBD_*` / `DATABASE_PATH` は比べません。

**ビルドの要否はビルドの入力の差分で決めます。** `src/` だけを見ないでください。`next.config.js` は `package.json` の版を `NEXT_PUBLIC_APP_VERSION` としてバンドルへ焼き込むので、版を上げただけ（`src/` の差分が 0 件）でもビルドが要ります。規則: `next build`（`npm run build`）・`build:cli`・`build:server` の入力が前のビルド（`.next/BUILD_ID`・`dist/server/`・`dist/cli/`）より新しければビルドする。入力は一覧で閉じず、各 `tsconfig*.json` の `include` が拾うファイル（`src/`、ルートの `server.ts` など）、`tsconfig*.json` 自体、`package.json` の版番号と依存、`next.config.js`、`locales/`・`public/` を含めて見る（`npm start` は `dist/server/server.js` を動かすので、`server.ts` の変更も `build:server` が要る）。画面に出る版は、バンドルを直接見て確かめます（`grep -rl '<新しい版>' .next/static/chunks/` が 1 件以上、旧版が 0 件）。`/api/app/update-check` の `currentVersion` は `package.json` を実行時に読む値なので、バンドルの中身の証拠になりません。ビルドの後は `BUILD_ID` が変わるので、開いているタブはハードリロードしてもらいます。

**再起動の前に、このサーバーへつながっている待機を確かめます。** `commandmate wait` / `verify` はサーバーへの接続が切れると（ECONNREFUSED）その場で失敗として終わるので、ほかのエージェントや別の作業が張っている待機を再起動で落とします。`ps -axo pid,lstart,command | grep -E 'commandmate[a-z]* (wait|verify)'` で、再起動するサーバーのポートへつながる待機が残っていないかを見て、終わるのを待ってから再起動します（別のサーバーへつながる待機は待たなくてよい）。

**再起動は、そのサーバーが動いている作業ディレクトリで行います。** 参照用に置いた別の checkout（たとえば main を見るだけの worktree）で `./scripts/stop.sh` や `./scripts/build-and-start.sh` を実行しないでください。

### プロセス管理（PM2推奨）

PM2を使用したデプロイ例：

```bash
# PM2のインストール
npm install -g pm2

# アプリケーションの起動
pm2 start npm --name "commandmate" -- start

# 自動起動の設定
pm2 startup
pm2 save

# ステータス確認
pm2 status

# ログ確認
pm2 logs commandmate

# 再起動
pm2 restart commandmate

# 停止
pm2 stop commandmate
```

### Systemdサービス（オプション）

`/etc/systemd/system/commandmate.service`:

```ini
[Unit]
Description=CommandMate
After=network.target

[Service]
Type=simple
User=your-user
WorkingDirectory=/path/to/CommandMate
Environment=NODE_ENV=production
ExecStart=/usr/bin/npm start
Restart=on-failure
# 起動し直しても直らない失敗（終了コード 78）で起動し直さない設定。CommandMate では実機で確かめていない
# RestartPreventExitStatus=78

[Install]
WantedBy=multi-user.target
```

起動:

```bash
sudo systemctl enable commandmate
sudo systemctl start commandmate
sudo systemctl status commandmate
```

サーバーは、起動し直しても直らない失敗（データベースを使えない、設定が誤っているなど）では、待ち受けを開かずに終了コード 78 で終わります（[ログの読み方](./user-guide/troubleshooting.md#データベースを使えずサーバーが終わる)）。このときに何度も起動し直さないようにする設定は、systemd では `[Service]` の `RestartPreventExitStatus=78`、PM2 では `pm2 start` の `--stop-exit-codes 78`（`--` より前に付けます）です。どちらも CommandMate では実機で確かめていません。証明書（`CM_HTTPS_CERT`・`CM_HTTPS_KEY`）のファイルが無い・読めない・大きすぎるときは終了コード 2 で終わり、この設定では止まりません。

認証なしで起動し、`commandmate remote` の公開が同じポートを向いたまま残っている時と、その記録を読めない時も、待ち受けを開かずに 78 で終わります（Issue #5021）。サーバーは公開を閉じません。機械の起動時の自動の起動（systemd・PM2）も同じで、公開を片付けるまで開きません。HOME の下の `.commandmate` を読めない利用者で起動した時は、公開した事が無くても断ります。次にする事は [`commandmate remote`](./user-guide/cli-operations-guide.md#commandmate-remote) を参照してください。

## セキュリティ

### リバースプロキシ認証（推奨）

`CM_BIND=0.0.0.0` で外部公開する場合は、リバースプロキシでの認証を設定してください。詳細は [セキュリティガイド](./security-guide.md) を参照してください。

### ファイアウォール設定

必要なポートのみ開放:

```bash
# UFW（Ubuntu/Debian）
sudo ufw allow 3000/tcp

# firewalld（RHEL/CentOS）
sudo firewall-cmd --permanent --add-port=3000/tcp
sudo firewall-cmd --reload
```

### リバースプロキシ（Nginx）

Nginx設定例:

```nginx
server {
    listen 80;
    server_name your-domain.com;

    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }

    # WebSocket サポート
    location /ws {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "Upgrade";
        proxy_set_header Host $host;
    }
}
```

### HTTPS設定（Let's Encrypt）

```bash
sudo apt install certbot python3-certbot-nginx
sudo certbot --nginx -d your-domain.com
```

## トラブルシューティング

### 開発モードでの WebSocket エラー（モバイルアクセス時）

開発モード（`npm run dev`）でモバイルブラウザからアクセスすると、以下のようなエラーが表示されることがあります：

```
⨯ uncaughtException: RangeError: Invalid WebSocket frame: invalid status code XXXXX
```

**原因**: Next.js の HMR (Hot Module Replacement) WebSocket がモバイルブラウザの不正なクローズフレームを受信

**解決策**: モバイルからアクセスする場合は **本番モード** を使用してください：

```bash
npm run build
npm start
```

> **注意**: このエラーはサーバーの動作には影響しません（クラッシュしません）。
> 開発モードでは HMR が有効なため、この種のエラーログは完全には抑制できません。

### サーバーが Ctrl+C で停止しない

WebSocket 接続がアクティブな場合、グレースフルシャットダウンに時間がかかることがあります。

**解決策**:
- 1回目の Ctrl+C でシャットダウン開始（3秒以内に完了）
- 2回目の Ctrl+C で強制終了
- または、そのサーバーを起動した作業木で次を実行（別の作業木のサーバーなら、止めずに場所を表示して終わります）：

```bash
CM_PORT=3000 ./scripts/stop-server.sh
```

`stop-server.sh` が使えないときの手順は、下の「ポートが使用中」にあります。

> **注意**: 手で PID を調べるときは、`-sTCP:LISTEN` で待ち受け中のサーバーだけに絞ります。外すと 3000 番に接続しているだけのプロセス（CommandMate を開いているブラウザの network service、他セッションの CLI など）まで対象になり、CommandMate 以外のタブの通信も一斉に切れます。

### ポートが使用中

```bash
# ポート使用状況の確認（待ち受け中のプロセスだけを表示）
lsof -nP -iTCP:3000 -sTCP:LISTEN

# 自分の作業木のサーバーなら止める（別の作業木の物なら、止めずに場所を表示して終わる）
CM_PORT=3000 ./scripts/stop-server.sh
```

`stop-server.sh` が使えないときだけ、手で止めます。PID を 1 度だけ調べ、その PID（`p` の行）と作業ディレクトリ（`n` の行）を表示してから、`yes` と答えたときに同じ PID を止めます。待ち受けている物が無ければ何もしません。別の作業木の物が混ざっていたら `yes` と答えず、その作業木で止めるか別のポートを使ってください。

```bash
pids=$(lsof -nP -iTCP:3000 -sTCP:LISTEN -t | paste -sd, -)
if [ -n "$pids" ]; then
  lsof -a -d cwd -p "$pids" -Fpn
  printf 'すべて自分のサーバーなら yes: '
  read -r answer
  if [ "$answer" = yes ]; then kill -9 $(echo "$pids" | tr ',' ' '); fi
fi
```

### データベースエラー

リセットの前に、まずサーバーのログで理由を見てください（[データベースを使えずサーバーが終わる？](./user-guide/troubleshooting.md#データベースを使えずサーバーが終わる)）。

```bash
# データベースのリセット
npm run db:reset
```

### ログの確認

```bash
# PM2使用時
pm2 logs commandmate

# Systemd使用時
sudo journalctl -u commandmate -f
```

### パーミッションエラー

```bash
# データディレクトリの権限設定
chmod 755 data
chmod 644 data/db.sqlite
```

## アップデート手順

**v0.65.0 以前から上げ、`commandmate remote` を使ったことがあれば、下のどのやり方（`commandmate update`・手動・git clone）でもなく、「[アップグレード時の注意](./user-guide/cli-setup-guide.md#アップグレード時の注意)」の手順で上げてください。**

### npm グローバルインストールの場合

`commandmate update` が停止 → 更新 → 再起動 → 応答確認までを実行します。

```bash
# 更新の有無を確認（何も変更しない）
commandmate update --check

# 更新（確認プロンプトあり）
commandmate update

# 非対話環境（CI・スクリプト等）では --yes が必須
commandmate update --yes
```

**注意事項**:

- 再起動後は `.env` の設定のみで起動します。`--auth` / `--cert` / `--key` / `--allowed-ips` / `--trust-proxy` / `--port` などを付けて起動していた場合は、update 後に手動で起動し直してください（`--auth` は起動のたびに新しいトークンが生成されます）。
- worktree 用サーバー（`--issue`）は自動停止されません。update **前**に `commandmate stop --issue <number>` で停止してください（稼働中の場合は警告が表示されます）。
- 権限エラー（EACCES）時は `sudo` で再実行せず、[CLIセットアップガイド](./user-guide/cli-setup-guide.md#権限エラーeacces) の手順で npm のグローバルディレクトリ権限を修正します。
- 終了コード: `0` 成功/スキップ、`2` 非対話環境で `--yes` 無し、`3` 再起動後の確認失敗、`4` 停止失敗（未変更）、`5` 更新失敗。

#### 手動アップデート（fallback）

`commandmate update` が使えない場合:

```bash
# サーバー停止
commandmate stop

# 最新版にアップグレード
npm install -g commandmate@latest

# サーバー再起動
commandmate start --daemon
```

### 開発環境（git clone）の場合

グローバルインストールではないため、`commandmate update` は更新を実行せず手動手順を案内して終了します。

```bash
# 最新コードの取得
git pull origin main

# 依存関係の更新
npm install

# サーバー停止（ビルドより先。PM2使用時 / Systemd使用時のどちらか）
pm2 stop commandmate
sudo systemctl stop commandmate

# ビルド（Next.js + CLI + サーバー）
npm run build:all

# 起動（PM2使用時 / Systemd使用時のどちらか）
pm2 start commandmate
sudo systemctl start commandmate
```

**ビルドの間、サーバーは止まります。** 動かしたままビルドすると、配信中の `.next` が置き換わって開いている画面が壊れるため、この順にします。

#### 本番が動いている checkout ではビルドを断る（Issue #4572）

同じディレクトリから本番サーバー（`node dist/server/server.js`）が動いている間は、`npm run build`・`npx next build`・`./scripts/build-and-start.sh` は理由と PID を出して終わります。サーバー・DB・ログ・`.next`・`dist/` は変わりません。`next lint` と `next typegen` も同じ設定を読むので断られます。`npm run build:cli`・`npm run build:server` の単独は対象外です（`.next` を書きません）。

- 直し方は、上の手順のとおり先に止めることです。検証のためのビルドは、別の worktree で行います
- 承知のうえで続けるときは、エラーに出た PID を全部、1 回のコマンドの前に付けます: `CM_BUILD_OVER_LIVE_PID=<PID>[,<PID>…] npm run build`。今動いている本番と 1 つでも違えば効きません。PID の所に `unverified` と出たときは、その語を値にします。`export` はしないでください（同じ本番が動いている間、次のビルドも通ってしまいます）
- `could not be ruled out` は、本番かどうかを確かめられなかったという意味です。`ps` が使えないサンドボックスの中や、別の利用者の CommandMate が同じ機械で動いているとき（作業ディレクトリが読めない）に出ます
- 見つけられない本番があります: `NODE_ENV=production npx tsx server.ts` の直接実行、PM2 の cluster mode、コンテナの中のビルドから見た外の本番、ビルドの途中で起動した本番
- `npm run dev` は断られません（`.next-dev` を使います）。ただし `.env` の DB とポートは本番と共有したままです

> **注意**: `npm run build` は Next.js のビルドのみです。PM2 / Systemd はいずれも `npm start`（= `node dist/server/server.js`）を実行するため、`npm run build:all` でサーバー本体（`dist/server`）と CLI（`dist/cli`）も更新してください。

## バックアップ

定期的なバックアップを推奨:

```bash
# データベースのバックアップ
cp data/db.sqlite data/db.sqlite.backup.$(date +%Y%m%d)

# 環境変数のバックアップ
cp .env .env.backup
```

## モニタリング

### ヘルスチェック

```bash
curl http://localhost:3000/
```

### PM2モニタリング

```bash
pm2 monit
```

## サポート

問題が発生した場合:

1. [GitHub Issues](https://github.com/kewton/CommandMate/issues)
2. ログファイルの確認
3. 環境変数の確認

---

**注意**: プロダクション環境で外部公開する場合は、必ずリバースプロキシでの認証と HTTPS を設定してください。詳細は [セキュリティガイド](./security-guide.md) を参照してください。
