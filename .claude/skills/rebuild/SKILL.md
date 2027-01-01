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

ビルド不要と判断したら、**Step 1.5 の確認の後で**、Step 2 の代わりに次を 1 回の Bash 呼び出しで実行し、完了報告形式はそのまま使う:

```bash
cd {TARGET_DIR} && ./scripts/restart-nobuild.sh
cd {TARGET_DIR} && CM_PORT={port} ./scripts/restart-nobuild.sh   # ポート指定あり
```

**手製の `nohup npm start` を使わないこと。** その前に `source scripts/load-env.sh` を叩く形になりますが、
このスクリプトは bash 専用で、zsh から source すると `.env` を 1 変数も読み込みません
（Issue #2132 以降はエラーで失敗しますが、正しい手段は上記の 2 スクリプトです）。

## ⚠️ 継いだ CM_DB_PATH / CM_ROOT_DIR が .env と食い違うとき（Issue #4916）

エージェントのシェルが既定の tmux サーバーなどから継いだ `CM_DB_PATH` / `CM_ROOT_DIR` と `.env` の値が食い違うと、`stop.sh` / `stop-server.sh` / `start.sh` / `build-and-start.sh` は**サーバーを止める前・ビルドの前に**理由（鍵の名前と `.env` のパス）と直し方を出して 0 以外で終わります。値そのものは表示しません。`HINT` は、外す変数と `.env` を合わせる道だけを書きます。

直し方は 2 つです。継いだ変数をそのシェルで外して同じ 1 回の呼び出しで手順を流し直すか（エージェントの Bash のようにコマンドごとに新しいシェルになる所では、外すのと流し直しを同じ 1 回の呼び出しで行う。自分で指定したのでなければ `CM_PORT`・`MCBD_PORT` も外す）、`.env` の値を環境に合わせるかです。`unset` は打ったシェルにだけ効きます。

`CM_PORT` だけの食い違い（`/rebuild --port` や `CM_PORT=3011`）は使うポートを stderr に表示してそのまま続きます。`status.sh` / `health-check.sh` は警告だけです。同じ場所を指す表記の違い（相対と絶対、`./`・`..`・`//`・末尾の `/`、symlink の親、前後の引用符 1 組、CRLF・末尾の空白・行末の ` # コメント`）は食い違いとしません。`.env` が無い・その鍵が `.env` に無い場合は比べる相手が無いので守られず、継いだ値を無言で使います。`restart-nobuild.sh` も止まります（先に中の `check-open-tasks.sh` が判定）。`restart.sh`（PM2 が無い道）は中の `stop.sh` が判定して止まり、起動へ進みません。`npm start` などの直打ち、`restart.sh` の PM2 の道、`MCBD_*` / `DATABASE_PATH` は対象外です。

## 使用方法

```bash
/rebuild                        # 現在のリポジトリで実行
/rebuild feature/235-worktree   # 指定ブランチのWorktreeで実行
/rebuild --port 3011            # ポート3011で起動
/rebuild feature/235-worktree --port 3011  # ブランチ指定+ポート指定
```

## パラメータ

- **branch_name**: 対象ブランチ名（省略可）。指定時は `git worktree list` からディレクトリを解決する。
- **--port {number}**: 起動ポート番号（省略可）。指定時は `CM_PORT` 環境変数を設定してサーバーを起動する。未指定時は、継いだ `CM_PORT` → `.env` の `CM_PORT` → `MCBD_PORT` → 3000 の順で決まる。

## 実行手順

### Step 1: 実行ディレクトリの決定

1. **ブランチ名が指定された場合**:
   - `git worktree list` を実行し、指定ブランチに対応するディレクトリを取得する
   - 見つからない場合はエラー終了（「ブランチ '{branch_name}' に対応するWorktreeが見つかりません」）
   - 見つかったディレクトリを `TARGET_DIR` とする

2. **ブランチ名が未指定の場合**:
   - 現在の作業ディレクトリ（プロジェクトルート）を `TARGET_DIR` とする

### Step 1.5: 検証の終わっていない作業を確かめる（Issue #5054）

作業の登録から正式な検証が終わるまでの間にサーバーを作り直すと、その検証の `env-clean` が不合格になる。**ビルドする道（Step 2）と、しない道（`restart-nobuild.sh`・`start.sh`）の両方の前に**、別の 1 回の Bash 呼び出しで実行する。

ポート指定なし:
```bash
cd {TARGET_DIR} && if [ -f ./scripts/check-open-tasks.sh ]; then ./scripts/check-open-tasks.sh; else echo 'WARNING: scripts/check-open-tasks.sh is not in this branch; continuing without the check.' >&2; fi
```

ポート指定あり:
```bash
cd {TARGET_DIR} && if [ -f ./scripts/check-open-tasks.sh ]; then CM_PORT={port} ./scripts/check-open-tasks.sh; else echo 'WARNING: scripts/check-open-tasks.sh is not in this branch; continuing without the check.' >&2; fi
```

- exit 1 なら、出力をそのまま報告して終わる（止めない・起こさない）。
- `NOTE: 検証が不合格で終わった task` が出た時だけ、人へ見せて返事をもらってから次へ進む。
- 人が承知した時だけ、`ERROR` に出た `CM_REBUILD_OVER_TASKS=<値>` をそのまま使う（値を自分で作らない）。付け方は 3 つの道（この Step・Step 2・ビルドしない道）で同じ: **`then` の後の呼び出し `./scripts/check-open-tasks.sh` の直前（`[ -f … ]` の中ではない）に `CM_REBUILD_OVER_TASKS=<値>` を足す。ビルドしない道は `./scripts/restart-nobuild.sh` の直前に足す。行に在る `CM_PORT={port}` は残す**。`export` はしない（断られた時にシェルへ値が残る）。Step 2 の行の `unset CM_REBUILD_OVER_TASKS` は消さない（継いだ値のため）。

### Step 2: サーバー停止・ビルド・再起動

停止とビルド・再起動を **1回のBash呼び出し** で実行する（ユーザーへの許可確認を1回に抑えるため）。

**ポート指定なしの場合:**
```bash
cd {TARGET_DIR} && { if [ -f ./scripts/check-live-checkout.sh ]; then CM_PORT="$(./scripts/check-live-checkout.sh --except-port auto)" && export CM_PORT; else echo 'WARNING: scripts/check-live-checkout.sh is not in this branch; continuing without the check.' >&2; fi; } && { if [ -f ./scripts/check-open-tasks.sh ]; then ./scripts/check-open-tasks.sh; elif [ -f ./scripts/check-live-checkout.sh ]; then echo 'WARNING: scripts/check-open-tasks.sh is not in this branch; continuing without the check.' >&2; fi; } && unset CM_REBUILD_OVER_TASKS && ./scripts/stop.sh && ./scripts/build-and-start.sh --daemon
```

**ポート指定ありの場合:**
```bash
cd {TARGET_DIR} && { if [ -f ./scripts/check-live-checkout.sh ]; then ./scripts/check-live-checkout.sh --except-port {port}; else echo 'WARNING: scripts/check-live-checkout.sh is not in this branch; continuing without the check.' >&2; fi; } && { if [ -f ./scripts/check-open-tasks.sh ]; then CM_PORT={port} ./scripts/check-open-tasks.sh; elif [ -f ./scripts/check-live-checkout.sh ]; then echo 'WARNING: scripts/check-open-tasks.sh is not in this branch; continuing without the check.' >&2; fi; } && unset CM_REBUILD_OVER_TASKS && CM_PORT={port} ./scripts/stop.sh && CM_PORT={port} ./scripts/build-and-start.sh --daemon
```

先頭の `check-live-checkout.sh` は、**止める前に**、同じディレクトリから動いている本番のうち、止めるポート以外のものを探す（Issue #4572。`auto` は `stop.sh` と同じ決め方のポートで、そのポートを `CM_PORT` として停止と起動にも渡す）。`CM_BUILD_OVER_LIVE_PID` はここでは効かない。見つかったら何も止めずに断るので、出た `ERROR` をそのまま報告して止まる（別のポートの本番を勝手に止めない）。このファイルが無い古いブランチでは、警告を 1 行出して今までどおり進む。

続く `check-open-tasks.sh` は Step 1.5 と同じ確認を、止める直前にもう一度行う。止まったら、何も止めずに出力をそのまま報告して終わる。

**注意**: `stop.sh` が止めるのは `{TARGET_DIR}` で動いているサーバーだけ（Issue #4919）。停止・起動が断られたら（ポートが別の作業木の物・持ち主が分からない・ポート競合）、**止めずに、出た PID と場所をそのまま報告して終わる**。`lsof -nP -iTCP:{port} -sTCP:LISTEN -t` で待ち受け中のプロセスを見るのはよいが、手で kill しない・別の作業木で止め直さない。
`-sTCP:LISTEN` を外すと、そのポートに接続しているだけのプロセス（CommandMate を開いているブラウザの network service、他セッションの CLI など）まで返り、止めると CommandMate 以外のタブの通信も一斉に切れる（Issue #2473）。

## 完了報告形式

```
✅ サーバー再起動完了！

📋 サーバー情報:
  ディレクトリ: {TARGET_DIR}
  ブランチ:     {branch_name}
  PID:          [プロセスID]
  ポート:       {port}（決め方: 継いだ CM_PORT → .env の CM_PORT → MCBD_PORT → 3000）
  URL:          http://localhost:{port}
  ログ:         {TARGET_DIR}/logs/server.log

🔧 操作コマンド:
  ログ確認: tail -f {TARGET_DIR}/logs/server.log
  停止:     cd {TARGET_DIR} && CM_PORT={port} ./scripts/stop.sh   # この作業木のサーバーだけを止める（PM2 がある機械の stop.sh は PM2 の commandmate）
```

**注意**:
- `./scripts/stop.sh` / `./scripts/build-and-start.sh` / `./scripts/start.sh` / `./scripts/restart-nobuild.sh` はプロジェクトルートの `.env` ファイルを自動読み込みする（`CM_PORT`, `CM_DB_PATH` 等）。
- `--port` オプションで `CM_PORT` を明示指定した場合、`.env` の値より優先される（環境変数が既にセットされている場合は `.env` で上書きされない仕様）。
- `stop-server.sh` はいつも、`stop.sh` は PM2 が入っていないとき、その作業木のサーバーだけを止める。よその物・確かめられない物がポートか `logs/server.pid` にあれば、1 つも止めずに 0 以外で終わる。その作業木のサーバーが別のポートで動いているときは、止めずにそのポートを知らせて 0 で終わる（Issue #4919）。
- 起動ログに `[env] ...` の警告が出た場合、`.env` は存在するのに 1 変数も読み込めていない（Issue #2132）。その状態では Web Push・DB パス・worktree ルートがすべて既定値になっているので、報告して原因を潰すこと。
