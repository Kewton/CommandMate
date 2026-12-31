[English](../en/user-guide/troubleshooting.md)

# トラブルシューティング & FAQ

README から移したものです（Issue #3061）。インストール時のエラー（`command not found`・`EACCES`・
ポートや依存関係の確認）は [CLI セットアップガイド](./cli-setup-guide.md#トラブルシューティング)、
エージェント操作系コマンドの終了コードと失敗は [CLI 操作ガイド](./cli-operations-guide.md#トラブルシューティング)
を参照してください。

---

## Claude CLI が見つからない / パスが変わった？

Claude CLI の npm 版とスタンドアロン版を切り替えるとパスが変わることがあります。CommandMate は次のセッション起動時に自動検出します。カスタムパスを設定するには `.env` に `CLAUDE_PATH=/path/to/claude` を追加してください。

## ポート競合？

```bash
commandmate start -p 3001
```

## セッションが固まっている / 応答がない？

CommandMate 自身のコマンドで確認できます（tmux セッション名は自動で解決されます）：

```bash
# 各 worktree のエージェントの状態と、動いている tmux セッション名
commandmate ls
commandmate ls --json | jq -r '.[] | "\(.id)\t\(.tmuxSession)"'

# attach せずに transcript を読む
commandmate capture <worktree-id> --pane --tail 80
commandmate capture <worktree-id> --pane --follow    # 生成中の応答を追う

# この端末を attach（detach は Ctrl+b → d）
commandmate attach <worktree-id>
commandmate attach <worktree-id> --live              # 端末サイズへ再レイアウト（claude のみ）
```

**素の `tmux attach` が空白に見える理由。** CommandMate のセッションは、状態検出が十分な履歴を
`capture-pane` で取れるように 200 桁 × 1000 行のキャンバスに固定されています。alt-screen の
エージェント（claude / opencode / copilot）は transcript をその上端に、入力欄を下端に描き、
tmux はカーソルを追従表示します。したがって普通のサイズの端末では**入力欄と空白しか見えず、
会話は一行も見えません**。壊れているわけではありません。読むには上記の `capture --pane`、
attach 中なら `prefix + g`、あるいは `attach --live` で窓を端末に合わせてください。

attach せずに tmux 側から見る：

```bash
tmux ls -F '#{session_name} #{@cm_status} #{@cm_tool}/#{@cm_instance}'

# 壊れたセッションを手動で削除（`=name:` は完全一致。zsh は素の `=` を食うのでクォート必須）
tmux kill-session -t '=mcbd-claude-feature-123:'
```

> **注意：** アタッチ中にセッション内で直接入力すると、CommandMate のセッション管理と干渉する可能性があります。`Ctrl+b` → `d` で detach し、CommandMate UI から操作してください。

## Claude Code 内から起動するとセッション開始に失敗する？

Claude Code は `CLAUDECODE=1` を設定してネストを防止しています。CommandMate は自動で除去しますが、問題が続く場合は `tmux set-environment -g -u CLAUDECODE` を実行してください。

## 履歴の先頭に、codex / vibe-local の起動画面の吹き出しが残っている？

以前の版では、codex と vibe-local の起動画面（`>_ OpenAI Codex (v…)` や vibe-local のバナー）が、返答の行として履歴に保存されていました（Issue #3293 で止めました）。既に保存された行は自動では消しません。消すときは、リポジトリの clone（`npm install` 済み）で次の手順を実行してください。`sqlite3` コマンドを使います（macOS には入っています）。

**必ずサーバーを止めてから行ってください。** DB は WAL モードで、書き込みの一部は `cm.db-wal` にあります。`cp` で `cm.db` だけを写すと、その分が抜けた写しになり、件数が本体と違ったり、復元で履歴が欠けたりします。バックアップと復元は、SQLite のバックアップ機能（`.backup`）で行います。WAL の内容も含んだ、単独で整合したファイルができます。

```bash
# 1. サーバーを止める
commandmate stop

# 2. バックアップを取る（DB の場所: グローバルインストールは ~/.commandmate/data/cm.db、
#    CM_DB_PATH を設定していればその値）
DB=~/.commandmate/data/cm.db
sqlite3 "$DB" ".backup '$DB.bak-3335'"

# 3. 写しで試す。バックアップから試行用の写しを作り、dry-run と --apply を写しに対して行う
sqlite3 "$DB.bak-3335" ".backup '/tmp/cm-3335-try.db'"
node scripts/cleanup-startup-banner-rows.mjs --db /tmp/cm-3335-try.db
node scripts/cleanup-startup-banner-rows.mjs --db /tmp/cm-3335-try.db --apply

# 4. 本体で dry-run（既定）。DB は読み取り専用で開き、候補の件数と id だけを出す。
#    件数と id が 3 と同じであることを確かめる
node scripts/cleanup-startup-banner-rows.mjs --db "$DB"

# 5. 本体で --apply。候補だけを消す
node scripts/cleanup-startup-banner-rows.mjs --db "$DB" --apply

# 6. サーバーを起動する
commandmate start --daemon
```

- 候補は、codex / vibe-local の `assistant` 行のうち、次をすべて満たす行だけです: 転写の保存が付ける `request_id` が無い／利用者の発言のエコーを含まない／中身が起動画面の行だけで、返答の本文が無い／保存した経路の形（色の制御文字が残っている、または直後の発言のちょうど 1 ms 前の時刻）に合う
- 起動画面の文字はあるが条件に合わない行は「left」として id と理由（`keyed-row`・`holds-echo`・`has-body`・`no-path-match`）だけを出し、消しません。必要なら中身を見て判断してください
- 元に戻すときは、サーバーを止めてから、バックアップを本体へ戻します: `sqlite3 "$DB" ".restore '$DB.bak-3335'"`

## アップデート後に DB を migration の前へ戻したい？

起動時に DB の migration（スキーマの更新）が 1 本以上残っていると、CommandMate は**最初の migration の前に** DB の複製を作ります（Issue #3985）。新しい版の DB は古い版の CommandMate では開けないため、アップデートを戻すときは、実行ファイルと一緒にこの複製を戻します。

- **作られる条件:** 未適用の migration があるときだけ。最新の版の DB、新規に作った DB（表がまだ無い）では作りません
- **置き場所:** DB と同じディレクトリの `db-backups/`（グローバルインストールは `~/.commandmate/data/db-backups/`、`CM_DB_PATH` を設定していればその隣）。ディレクトリは 0700、ファイルは 0600
- **名前:** `<DB のファイル名>.v<元の版>-to-v<目標の版>.<UTC の時刻>.<短い ID>.sqlite`（例: `cm.db.v61-to-v62.20261029T010203456Z.1a2b3c4d.sqlite`）。作成中のファイルは `.partial` で終わり、完了済みとは見なしません
- **世代:** 完了済みを 3 つまで残します。古いものは、新しい複製の確認が済んだ後にだけ消します。ただし、元の復旧点（元の版が「最後に完了した版」と同じ複製のうち最新のもの。目標の版は問いません）は消さずに 3 つの枠の 1 つとして残します。「最後に完了した版」は、migration がすべて成功したときに `db-backups/<DB のファイル名>.last-complete-version`（0600）へ記録します。記録が無いとき（初めての複製、古い版が作った `db-backups/`）は、元の版が最も古い複製（同じ元の版が複数なら最新）を元の復旧点として残します。記録の版が DB の今の版より新しいとき（手で古い複製を戻した後）は、記録を無視して同じ扱いにし、ログに 1 行出します。このため、migration が途中まで進んで失敗し（例: v59 → v60 は成功、v61 で失敗）、再起動のたび、あるいは別の版（v62 を目指す版など）で v60 からの複製ができても、最後に動いていた CommandMate で開ける v59 の複製は押し出されません。migration が最後まで成功すると記録が進み、次のアップデートからは古い複製も通常どおり刈られます。記録を書けなくても起動は止めません（ログを出し、次回は記録が無いときの扱いで動きます）
- **中身:** SQLite の `VACUUM INTO` で作る、WAL の確定済みの内容も含んだ一時点の複製です。作った後に `integrity_check` と版を確かめます
- **失敗したとき:** 複製を作れない・確かめられないときは、migration を始めず、サーバーは待ち受けを開かずに終わります。サーバーのログに `Could not back up the database before migrating it` と理由が出るので、原因を直してから起動し直してください（読み方は[下の節](#データベースを使えずサーバーが終わる)）。空き容量や権限のために複製を**書けなかった**ときだけ、ログの `Next step` に、複製を省いて起動する `CM_DB_SKIP_MIGRATION_BACKUP=1` の案内も出ます（既定は省きません。省くと、戻すための複製は残りません）。複製の確認に落ちたとき・DB が壊れているとき・DB をほかのプロセスが使っているときは、省かないでください

**戻すと、複製を取った後の更新（会話の履歴・設定の変更など）は失われます。** 戻す手順:

```bash
# 1. 同じインストールか、この DB を使うサーバーを（--issue のサーバーも）すべて止める
commandmate stop

# 2. 戻す複製を選ぶ（DB の場所: グローバルインストールは ~/.commandmate/data/cm.db、
#    CM_DB_PATH を設定していればその値）
#    --issue <N> のサーバーの DB は、既定の場所の cm.db と同じディレクトリの cm-<N>.db
#    複製は、名前の頭が $DB のファイル名と同じで、v<元の版> が、戻す CommandMate の開ける版以下の物を選ぶ
DB=~/.commandmate/data/cm.db
ls -l "$(dirname "$DB")/db-backups/"

# 3. 今の DB を SQLite のバックアップ機能で退避する（WAL に残った確定済みの更新も含む）
sqlite3 "$DB" ".backup '$DB.before-restore'"

# 4. 複製を DB の場所へ戻し、-wal と -shm を消す
cp "$(dirname "$DB")/db-backups/cm.db.v61-to-v62.<時刻>.<ID>.sqlite" "$DB"
chmod 600 "$DB"
rm -f "$DB-wal" "$DB-shm"

# 5. 複製と同じ版の CommandMate に戻してから起動する
commandmate start --daemon
```

- `-wal`・`-shm` を残したまま戻すと、別の DB の WAL が複製に重なり、壊れる・更新が混ざる原因になります。必ず消してください
- 退避を `mv` や `cp` で本体だけ取ると、クラッシュの後などに `-wal` に残っている確定済みの更新が抜けます。退避は手順 3 のとおり `.backup` で取ってください
- 複製は単独で整合したファイルなので、`cp` で戻せます（サーバーが止まっていることが前提です）
- 戻した後は `db-backups/` の「最後に完了した版」の記録が DB より新しくなりますが、起動時に無視されます（消す必要はありません）。次に migration が最後まで成功したときに上書きされます

## データベースを使えずサーバーが終わる？

サーバーは、待ち受けを開く前に DB を開き、必要な migration を済ませます。それができないときは、待ち受けを開かずに終わります。画面は 1 つも出ないので、理由はサーバーのログで見ます。場所は [CLI セットアップガイドの表](./cli-setup-guide.md#前のバージョンへ戻すデータベースの版-75)、PM2 と systemd は[デプロイガイド](../DEPLOYMENT.md#ログの確認)にあります。`scripts/build-and-start.sh`・`scripts/setup.sh` がデータベースのためにビルドの前に止まった時は、同じまとまりが端末に出ます（ログには残りません）。

ログの最後に、次の行で始まるまとまりが出ます。

```
CommandMate cannot use its database, so it stopped before opening the port.
```

- `Reason:` — 理由です。複数行の理由や、この行に入りきらない理由は、まとまりの前にも出ます（長いときは先頭の 8,000 字まで）
- `Database:` — 使おうとした DB の場所です。設定の誤りで場所が決まらなかったときは `not resolved` と出ます
- `Next step:` — 次にすることです
- `No migration was applied.` か `The database is now at schema v<版>.` — migration が進んだかどうかです。DB の版を読めなかったときは出ません
- `Exit code:` — サーバーの終了コードです

| 終了コード | 意味 | すること |
|---|---|---|
| `78` | 起動し直しても直らない失敗。設定の誤り、壊れた DB、新しい版の DB、権限や空き容量の不足、migration の失敗など（証明書のファイルが無い・読めない・大きすぎるときは `2`） | `Reason:` と `Next step:` を見て、原因を直してから起動し直す。`Refusing to start` で始まる行か、`could not check for an open remote session` を含む行が在れば、CLI 操作ガイドの [commandmate remote](./cli-operations-guide.md#commandmate-remote) を見る |
| `1` | ポートか DB を、ほかのプロセスが使っている | 使っているサーバーや道具を止めてから起動し直す。空けば直ることがあります |

- DB をほかのプロセスが使っているときは、1 秒あけて開き直します。1 回の試みの中でも数秒待つことがあるので、実際の間隔は 1 秒より長くなります。最初の失敗から 60 秒を過ぎると、新しく試さずに終わります
- ポートがすでに使われていると分かったときは、DB を開く前に終わります。上のまとまりは出ず、`Port <ポート> is already in use` だけが出ます。ほかのプロセスが、同じポートをほかの番地（`0.0.0.0`・`::`）で開いているときも含みます。そのプロセスを止めるか、`CM_PORT` を変えてください
- 終了コード `1` でも、`The startup stopped before opening the port, on an unexpected error:` と出ているときは、想定外の失敗です。続く内容を見てください
- `commandmate start --daemon` などの入口は、この番号とは別の終了コードを返します（[起動の結果](./cli-setup-guide.md#起動の結果issue-5002)）

### 壊れている・DB でないと出たとき

`Next step:` に `The file is damaged or is not a CommandMate database.` と出たときの手順です。

1. **先に `Database:` の場所が自分の DB かを確かめます。** 違うファイルなら `CM_DB_PATH` を直して起動し直します。そのファイルには何も上書きせず、下の手順もしません
2. この DB を使うサーバーを（`--issue` のサーバーも）すべて止め、本体・`-wal`・`-shm` のうち**在る物を全部**、別のフォルダーへ移して残します。上の節の手順 3（`.backup`）は壊れた DB では失敗することがあるので、このときだけは移して残します
3. 本体・`-wal`・`-shm` の 3 つとも、元の場所に残っていないことを確かめます。**1 つでも残っていれば、先へ進まないでください。** 残っていなければ、`db-backups/` の複製か自分のバックアップを、`cp -n`（在れば上書きしない）で DB の場所へ置きます。複製は、名前の頭が DB のファイル名と同じ物のうち、時刻がいちばん新しい物を選びます
4. 複製を置けたことを `ls -l` で確かめます。**無ければ、起動しないでください**（空の DB が新しく作られます）。在れば、CommandMate の版は今のままで起動します。必要な migration は起動のときに行われます

**複製を取った後の更新（会話の履歴・設定の変更など）は戻りません。**

下のコマンドの囲みを、同じ端末で 1 つずつ、順に貼ります。`DB=` には、ログの `Database:` の場所を書きます。

```bash
# 2. 止めてから、在る物を全部、別のフォルダーへ移す
commandmate stop
DB=~/.commandmate/data/cm.db
KEEP="$(dirname "$DB")/damaged-$(date +%Y%m%d-%H%M%S)"
mkdir -m 700 "$KEEP"
for f in "$DB" "$DB-wal" "$DB-shm"; do
  if [ -e "$f" ]; then mv "$f" "$KEEP/"; fi
done

# 3. 元の場所に残っていないことを確かめ、複製の一覧を見る
ls -l "$DB" "$DB-wal" "$DB-shm"
ls -l "$(dirname "$DB")/db-backups/"
```

初めの `ls` で 3 つとも `No such file or directory` と出たら進みます。1 つでもファイルが出たら、先へ進まないでください。次の `cp` の複製の名前は、一覧で選んだ物に書き換えてから貼ります。

```bash
# 3. 選んだ複製を DB の場所へ置き、置けたことを確かめる
cp -n "$(dirname "$DB")/db-backups/cm.db.v61-to-v62.<時刻>.<ID>.sqlite" "$DB"
chmod 600 "$DB"
ls -l "$DB"
```

最後の `ls` で DB のファイルが出たら起動します。`No such file or directory` と出たら起動せず、複製の名前を直して、もう一度置きます。

```bash
# 4. 今の版のまま起動する
commandmate start --daemon
```

## 画面が「最新バージョンに更新しています」のまま／画面の移動で壊れる？

この画面は、ページの一部（chunk）を読み込めなかったときに出ます。画面は 1 回だけ自動でリロードし、30 秒以内に再発するとリロードを止めて
文言を出したままになります（`src/lib/error/chunk-reload.ts` の `CHUNK_RELOAD_GUARD_MS`）。
読み込めなかった原因は 1 つではありません。端末がオフラインだと分かるときは「接続が切れています」の画面になり、接続が戻るのを待ってやり直します
（`src/app/error.tsx`）。ただし `navigator.onLine` が true でも通信できているとは限らない（認証の必要な Wi-Fi・サーバーへ届かない経路など）ので、
「最新バージョンに更新しています」が出ても、まず**通信の状態**を切り分けます。同じ端末で他のページやサーバーの URL が開けるか、
サーバーが動いているかを見ます。

通信に問題が無いときに疑う原因の候補が、稼働中のサーバーが起動時に読んだビルドとディスク上の `.next` の食い違いです（コードの不具合ではありません）。
ホームは描けるのに画面の移動で `Application error` になる、まだ開いていない API だけが 500 を返す、という形でも出ます。
PWA の service worker が `/_next/static/` を先にキャッシュから返すので、端末によって壊れ方が違って見えます。

ビルドの食い違いの主な原因と直し方:

| 原因 | 直し方 |
|---|---|
| 前の版の checkout、または `CM_BUILD_OVER_LIVE_PID` を付けて、稼働中のサーバーの作業ディレクトリで `npm run build` を実行した（lint・tsc・test・build を一式回す検証を含む） | サーバーを再起動する（ビルドは要らない）。検証は別の worktree で回す。今の版では、本番が動いている間のビルドは断られる |
| 前の版の checkout で、同じディレクトリで `npm run dev` を実行した（`next dev` は `.next` を消して開発用に作り直す。`/_next/static/*` が 400 になる） | dev を止めても直らない。**ビルドして**再起動する。今の版では dev は `.next-dev` を使い、本番の `.next` に触らない |
| サーバーの版を入れ替えたのに、前のタブを開いたままにしている | ハードリロード（macOS は Cmd+Shift+R） |

dev は `.next/types` を作り直さないので、ルートを消した後の `tsc` が古い型で赤になるときは、`npm run build` で作り直します（本番が動いている checkout では build しません）。

ビルドが `ERROR: This checkout is in use by a running production server` や `could not be ruled out` で断られたときは、サーバーを止めてからビルドします。`next lint`・`next typegen` も断られます。理由の読み方と、承知のうえで続ける方法は[デプロイガイド](../DEPLOYMENT.md#開発環境git-cloneの場合)にあります。

- 共有の機械で別の利用者の本番が動いていると、作業ディレクトリが読めないので、ビルドは毎回 `could not be ruled out` で断られます。自分の checkout のものでないと分かっていれば、上のガイドの `CM_BUILD_OVER_LIVE_PID` で続けられます
- 限界: 同じ checkout から 2 つの起動を同時に始めた競争は防ぎきれません。`build-and-start.sh` は始めと `db:init` の直前に確かめ、ビルドも始めに確かめますが、2 回目の確かめと DB の migration の開始の間や、ビルドが始まった後に起動した本番は見つけられません。途中で断ったときも動いているサーバーは止めませんが、ログの回転や DB の更新は済んでいることがあります
- `--daemon` の起動を 2 つ同時に始めると、先の起動が後の起動の `logs/server.pid` を消すことがあります（サーバーは動いたままです）。`server.pid` が無くても、`CM_PORT=<ポート> ./scripts/stop-server.sh` が待ち受けのポートからプロセスを探して止めます。先に `lsof -nP -iTCP:<ポート> -sTCP:LISTEN` で相手を確かめてください
- `scripts/check-live-checkout.sh` が欠けた写しでは、`build-and-start.sh` の 2 回の確かめは飛ばされます。残るのはビルド（`next.config.js`）の確かめだけで、断られる前にログの回転と DB の更新が進みます

確かめ方:

- サーバーの起動時刻（`ps -o lstart= -p <pid>`）と `.next/BUILD_ID` の更新時刻を比べる。ビルドの方が新しければ、ビルドの食い違いです
- 配信された HTML が参照する静的ファイルが、ディスクに在るかを 1 本ずつ見る:
  `curl -s localhost:3000/ | grep -oE '/_next/static/[^"]+\.(js|css)'` の各 path を `.next/static/` と突き合わせる。1 本でも欠けていれば確定です
- **ルートが 200 を返すことを健全の証拠にしない。** HTML は描けても、参照する CSS や chunk の 1 本だけが欠けていることがあります
- 「再起動した」と思っても、`ps -o etime= -p <pid>` の稼働時間で本当に再起動したかを確かめる（停止に失敗すると、ビルドも起動もされずに終わることがあります）
- 画面に「表示されない」ものがあるときは、DB や API を調べる前にハードリロードを試す。`/api/worktrees` などを直接開いて正しい値が返れば、原因はブラウザ側のページです

## FAQ

**Q: スマホからどうやって使う？**
A: `commandmate remote` を実行してください。1 コマンドで、認証を有効にしたサーバーの起動・公開・QR コードの表示までを行います。スマホのカメラで QR を読めばサインイン完了です。QR に入っているペアリングコードは **1 回限り**で、既定では 10 分で失効します。

```bash
commandmate remote          # 起動 + 公開 + ペアリング（QR）
commandmate remote status   # Provider・URL・期限・ペアリング状態
commandmate remote stop     # 外への口を閉じる（サーバーは止めない）
```

[`tailscale`](https://tailscale.com/) か [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) のインストールが必要です。Cloudflare Quick Tunnel は `https://<random>.trycloudflare.com` というアドレスを公開インターネットに置くため、`commandmate remote` は作る前に警告して確認を求めます。非対話シェルでは「はい」とみなさずに拒否するので、意図して公開するときは `--yes` を付けてください。使える Provider が無い場合は、より露出の大きい手段に切り替えず、依存エラーで止まります。`CM_BIND` の設定はそのまま（サーバーは `127.0.0.1` に bind したまま）で、`remote` はその前に口を 1 つ足すだけです。詳しくは [Webアプリ操作ガイド → モバイルからのアクセス](./webapp-guide.md#モバイルからのアクセス) を参照してください。

**Provider ツールを入れたくない場合**は LAN 内に留める方法もあります。`commandmate init` で外部アクセスを有効にすると `CM_BIND=0.0.0.0` が設定されるので、同じ Wi-Fi のスマホから `http://<PCのIPアドレス>:3000` を開いてください。**これは CommandMate を認証なし・暗号化なしで配信するということです。** そのネットワークにいる誰でも、何も聞かれずに URL を開き、あなたのリポジトリ・ターミナル・エージェントを操作できます。信頼できるネットワークでだけ使い、共用やゲストの Wi-Fi では使わず、終わったら `CM_BIND` を `127.0.0.1` に戻してください。

**Q: 外出先からアクセスできる？**
A: はい。組み込みの方法は上の `commandmate remote` です。Tailscale なら tailnet 上の自分の端末から、Cloudflare Quick Tunnel ならインターネットのどこからでも届き、どちらにも CommandMate はトークン認証つきで応答します。Cloudflare の URL は公開されているので、他人を締め出しているのは URL ではなくペアリングコードだと考えてください。

トンネルを自分で用意する場合は、次のどれでも使えます：

- [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) — 無料、Cloudflare アカウントが必要
- [ngrok](https://ngrok.com/) — 無料枠あり、セットアップが簡単
- [Pinggy](https://pinggy.io/) — サインアップ不要、SSH ベースのシンプルなトンネル

VPN や認証付きリバースプロキシ（Basic 認証、OIDC 等）も利用可能です。**認証なしでインターネットに直接公開しないでください。** 詳しくは [セキュリティガイド](../security-guide.md) を参照してください。

**Q: iPhone / Android で使える？**
A: はい。CommandMate の Web UI はレスポンシブ対応で、Safari・Chrome などのモバイルブラウザで動作します。アプリのインストールは不要です。最低対応バージョンは [Webアプリ操作ガイド](./webapp-guide.md#3-対応ブラウザ) にあります。

**Q: tmux は必須？**
A: CommandMate は内部で tmux を使用して CLI セッションを管理しています。ユーザーが tmux を直接操作する必要はありません。

**Q: Claude Code の権限はどうなる？**
A: Claude Code 自体の権限設定がそのまま適用されます。本ツールが権限を拡張することはありません。詳しくは [Trust & Safety](../TRUST_AND_SAFETY.md) を参照してください。

**Q: 複数人で使える？**
A: 現時点では個人利用を想定しています。複数人での同時利用は未対応です。
