---
name: rebuild
description: サーバーをリビルドして再起動する。「リビルド」「再起動」「サービス再起動」「本番環境を再起動」「ビルドして起動」などの指示で使用する。
allowed-tools: Bash(./scripts/*), Bash(git worktree list)
---

# Rebuild

サーバーを停止し、ビルドしてバックグラウンドで再起動します。

## ⚠️ 最初に決めること: ビルドは要るのか（Issue #2132）

**ビルドは「ビルドの入力が変わったとき」だけ必要です。** 規則: `next build`（`npm run build`）・`build:cli`・`build:server` の入力が前のビルド（`.next/BUILD_ID`・`dist/server/`・`dist/cli/`）より新しければビルドする。入力は一覧で閉じず、各 `tsconfig*.json` の `include` が拾うファイル（`src/`、ルートの `server.ts` など）、`tsconfig*.json` 自体、`package.json` の版番号と依存、`next.config.js`、`locales/`・`public/` を含めて見る（`npm start` は `dist/server/server.js` を動かすので、`server.ts` の変更も `build:server` が要る）。
`src/` の差分だけを見ないこと: `package.json` の版は `next.config.js` が
`NEXT_PUBLIC_APP_VERSION` としてバンドルへ焼き込むので、版を上げただけでもビルドが要ります（詳しくは docs/DEPLOYMENT.md の再起動の節）。
`npm run build` は `.next/BUILD_ID` を書き換えるため、**開いているブラウザタブが chunk を取得できなくなって壊れます**
（`.commandmate/verify.yaml` が `skipInPrimaryCheckout: true` でビルドを外しているのと同じ理由）。

| 状況 | 使うもの | ビルド |
|------|---------|--------|
| ビルドの入力（上の規則。`src/`・`server.ts`・`package.json` の版など）を変えた | このスキル（`build-and-start.sh --daemon`） | する |
| `.env` だけ変えた（ビルドの入力は変えていない） | `./scripts/restart-nobuild.sh` | **しない** |
| クラッシュしたサーバーを復帰させたい | `./scripts/restart-nobuild.sh` | **しない** |
| 停止中のサーバーを起こすだけ | `./scripts/start.sh --daemon` | **しない** |

ビルド不要と判断したら Step 2 の代わりに次を 1 回の Bash 呼び出しで実行し、完了報告形式はそのまま使う:

```bash
cd {TARGET_DIR} && ./scripts/restart-nobuild.sh
cd {TARGET_DIR} && CM_PORT={port} ./scripts/restart-nobuild.sh   # ポート指定あり
```

**手製の `nohup npm start` を使わないこと。** その前に `source scripts/load-env.sh` を叩く形になりますが、
このスクリプトは bash 専用で、zsh から source すると `.env` を 1 変数も読み込みません
（Issue #2132 以降はエラーで失敗しますが、正しい手段は上記の 2 スクリプトです）。

## ⚠️ 継いだ CM_DB_PATH / CM_ROOT_DIR が .env と食い違うとき（Issue #4916）

エージェントのシェルが既定の tmux サーバーなどから継いだ `CM_DB_PATH` / `CM_ROOT_DIR` と `.env` の値が食い違うと、`stop.sh` / `stop-server.sh` / `start.sh` / `build-and-start.sh` / `restart-nobuild.sh` は**サーバーを止める前・ビルドの前に**理由（鍵の名前と `.env` のパス）と直し方を出して 0 以外で終わります。値そのものは表示しません。`HINT` のコマンドは打った script 自身（`restart-nobuild.sh` なら `restart-nobuild.sh`）を名指しします。`restart.sh`（PM2 が無い道）は中の `stop.sh`・`start.sh` の案内が別々に出るので、同じ `env …` を `restart.sh` 自体に付けて流し直してください。

直し方は、**script が出す `HINT` の行をそのまま使う**ことです。固定の `env -u ...` の例を当てはめないでください。環境に `CM_PORT` も在るときは、`HINT` は 2 通り（`If CM_PORT was inherited too:` の行と、`If you meant port ...:` の行）を出します。**どちらを選ぶかで、止まるサーバー・起動するポートが変わります。**

- 継いだ `CM_PORT` も外して `.env` のポートを使うなら、`If CM_PORT was inherited too:` の行を使う。
- `/rebuild --port {port}` のように、そのポートを意図した（`CM_PORT={port}` を付けた）なら、`If you meant port {port}:` の行を使う。

`HINT` の行は 1 つのコマンド分なので、`/rebuild` の `stop.sh` に `HINT` の `env …` を付けて流したら、続く `build-and-start.sh --daemon` にも同じ `env …`（同じキーの外し方と `CM_PORT` の指定）を付けてください。`.env` を直して合わせる方法もあります。

`CM_PORT` だけの食い違い（`/rebuild --port` や `CM_PORT=3011`）は使うポートを stderr に表示してそのまま続きます。`status.sh` / `health-check.sh` は警告だけです。同じ場所を指す表記の違い（相対と絶対、`./`・`..`・`//`・末尾の `/`、symlink の親、前後の引用符 1 組、CRLF・末尾の空白・行末の ` # コメント`）は食い違いとしません。`.env` が無い・その鍵が `.env` に無い場合は比べる相手が無いので守られず、継いだ値を無言で使います。`npm start` などの直打ち、`restart.sh` の PM2 の道、`MCBD_*` / `DATABASE_PATH` は対象外です。

## 使用方法

```bash
/rebuild                        # 現在のリポジトリで実行
/rebuild feature/235-worktree   # 指定ブランチのWorktreeで実行
/rebuild --port 3011            # ポート3011で起動
/rebuild feature/235-worktree --port 3011  # ブランチ指定+ポート指定
```

## パラメータ

- **branch_name**: 対象ブランチ名（省略可）。指定時は `git worktree list` からディレクトリを解決する。
- **--port {number}**: 起動ポート番号（省略可）。指定時は `CM_PORT` 環境変数を設定してサーバーを起動する。未指定時はデフォルト（3000）。

## 実行手順

### Step 1: 実行ディレクトリの決定

1. **ブランチ名が指定された場合**:
   - `git worktree list` を実行し、指定ブランチに対応するディレクトリを取得する
   - 見つからない場合はエラー終了（「ブランチ '{branch_name}' に対応するWorktreeが見つかりません」）
   - 見つかったディレクトリを `TARGET_DIR` とする

2. **ブランチ名が未指定の場合**:
   - 現在の作業ディレクトリ（プロジェクトルート）を `TARGET_DIR` とする

### Step 2: サーバー停止・ビルド・再起動

停止とビルド・再起動を **1回のBash呼び出し** で実行する（ユーザーへの許可確認を1回に抑えるため）。

**ポート指定なしの場合:**
```bash
cd {TARGET_DIR} && ./scripts/stop.sh && ./scripts/build-and-start.sh --daemon
```

**ポート指定ありの場合:**
```bash
cd {TARGET_DIR} && CM_PORT={port} ./scripts/stop.sh && CM_PORT={port} ./scripts/build-and-start.sh --daemon
```

**注意**: ポート競合が発生した場合は `lsof -nP -iTCP:{port} -sTCP:LISTEN -t` で**待ち受け中の**プロセスを特定し、killしてから再試行する。
`-sTCP:LISTEN` を外すと、そのポートに接続しているだけのプロセス（CommandMate を開いているブラウザの network service、他セッションの CLI など）まで返り、止めると CommandMate 以外のタブの通信も一斉に切れる（Issue #2473）。

## 完了報告形式

```
✅ サーバー再起動完了！

📋 サーバー情報:
  ディレクトリ: {TARGET_DIR}
  ブランチ:     {branch_name}
  PID:          [プロセスID]
  ポート:       {port} (デフォルト: 3000)
  URL:          http://localhost:{port}
  ログ:         {TARGET_DIR}/logs/server.log

🔧 操作コマンド:
  ログ確認: tail -f {TARGET_DIR}/logs/server.log
  停止:     cd {TARGET_DIR} && CM_PORT={port} ./scripts/stop.sh
```

**注意**:
- `./scripts/stop.sh` / `./scripts/build-and-start.sh` / `./scripts/start.sh` / `./scripts/restart-nobuild.sh` はプロジェクトルートの `.env` ファイルを自動読み込みする（`CM_PORT`, `CM_DB_PATH` 等）。
- `--port` オプションで `CM_PORT` を明示指定した場合、`.env` の値より優先される（環境変数が既にセットされている場合は `.env` で上書きされない仕様）。
- 複数ポートで起動している場合、特定ポートだけ停止するには必ず `CM_PORT={port}` を付けること。
- 起動ログに `[env] ...` の警告が出た場合、`.env` は存在するのに 1 変数も読み込めていない（Issue #2132）。その状態では Web Push・DB パス・worktree ルートがすべて既定値になっているので、報告して原因を潰すこと。
