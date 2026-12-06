# OpenCode V2: 起こした直後のモデル（Issue #4775）

## 事象

停止中の OpenCode V2 を `send` で起こすと、起動直後の TUI は下位の候補のモデルを表示し、モデルの一覧を読み終えてから利用者の既定に差し替える。その間に打った 1 通目は別のモデル（別の課金先でありうる）で会話を始めていた（v2.4.4 で観測）。

## PR1（緩和、時間による）

CommandMate が起動した pane への最初の送信は、入力欄のモデルの行が 3 秒同じになるまで打たない（期限 15 秒）。モデルの保証ではない。詳細は [CLI 操作ガイド](../user-guide/cli-operations-guide.md) の該当の段落。

## PR2（`--model`、停止中の新しい起動だけ）

人の決定（12-06）: 画面の表示名の一致（`--expect-model`）ではなく、サーバーの API で会話をそのモデルで作り、`--session` で開く。

| 段 | すること | 欠けたとき |
|---|---|---|
| 検証 | `providerID/modelID#variant`（variant 必須） | 400 `model_refused`（CLI は exit 2） |
| 稼働中 | 受けない | 400 `model_refused` |
| 起動の行 | wrapper の行に `--session-file <path>`（起動ごとに一意の名前）。standalone への退避では使えない | `opencode-v2-model-launch-refused` |
| 一覧 | `GET /api/model` に providerID/id が variant つきで載るまで、起動の行から 20 秒 | 同上（POST しない） |
| 作成 | `POST /api/session`（body は `model` と `location.directory`）を 1 回だけ | 同上（再試行しない） |
| 開く | 応答の `model` が `{id, providerID, variant}` だけで指定と同じ、`id` が `ses…` のときだけ ID を session file に書く。wrapper はその ID で `--session` を渡す | `refused` を書く。wrapper は exit 65 で TUI を開かない |
| TUI | ID を渡した後、入力欄が出るまで待つ（PR1 前からの起動の待ち） | 出なければ `opencode-v2-model-launch-refused`（0 打鍵） |
| 打つ直前 | `GET /api/session/{id}` の `data.model` が同じ、入力欄のモデルの行が在り `(unavailable)` でない | `opencode-v2-session-model-unconfirmed`（0 打鍵） |
| 打った後 | もう一度 `GET /api/session/{id}` | `opencode-v2-session-model-after-send`（indeterminate） |

pane ごとの記録（会話 ID・モデル・作業木）は、次の起動の行と `killSession` で忘れる。記録のある pane への送信は毎回確かめる。PR1 の待ちはこの起動にも掛かる。

`--model` 要求自身の送りが自分の `requireSession` で pane を起こし直したとき（起動の後・最初のキーの前に TUI が終わっていた。起こし直しは model を持たないので既定のモデルの TUI になる）は、その送りは 0 打鍵の `opencode-v2-session-model-unconfirmed` で止まる（レビュー r1-a F-1・r1-b F1）。「要求自身の送り」は要求の ID（送信の柵の ticket の `currentSendRequestId()`。`POST /send`・terminal route・timer・relay の配送はそれぞれ自分の ticket を開く）で見分ける（PM r3 の処分、レビュー r3 R3-1）: 起動は、要求の ID の集合と記録を「自身の送りの待ち」（`ownSendWaits`。記録とは別に持ち、ほかの要求の送りの起こし直しや stop が記録を忘れても残る）に置く。集合は、起動を始めた要求の ID と、同じ model の `--model` で起動に相乗りした要求の ID（レビュー r4 F-2）。相乗りの ID は起動の側で足す: `OpenCodeV2Tool.startSession`（override）が、`--model` つき・ticket の中の呼び出しで、その session の起動が進行中（`isSessionLaunchInFlight`）かつ起動の求め（`launchAsks`。`launchSession` が最初の await の前に置く）の model と同じとき、base の `startSession`（src/lib/cli-tools/base.ts:324 の `runSessionLaunch`）→ 相乗りの枝（src/lib/session/session-launch-flight.ts:254）へ入る前に ID を足す。別の model は相乗りの枝の前（session-launch-flight.ts:235-240）で拒否され、plain（model なし）の相乗りは何も足さない。`sendMessage` は、集合に自分の要求の ID があるときだけ待ちを取り（自分の ID だけを外し、ほかの要求の ID は残す。集合が空になったら待ちを消す）、起こし直しや stop の後に同じ記録が無ければ止まる。どちらが先に入っても、ほかの要求の送り（--model の無い送り）は待ちを取らず、起こし直しの後も今までどおり送る（brief §2.1）。**要求の ID が取れない起動・送り（ticket の外。製品では送信の入口がどれも ticket を開くので、試験と内部からの直の呼び出しだけ）は待ちを置かない・取らない＝止めない。** 入力欄の前に TUI が終わった model 起動の拒否は、自分の記録と待ちだけを消す。

記録と待ちを消す所（レビュー r3 R3-2 で洗った一覧）: (a) B10 の拒否 — 自分が置いた entry と同じ参照のときだけ（`forgetModelLaunch`）。(b) `killSession` の finally — 止めた時点の記録と同じ参照のときだけ記録を消す（止めている間に始まった後の起動の分は消さない）。待ちは消さない（レビュー r4 F-1: 待ちは要求自身の送りだけが取る。stop の後の要求自身の送りは、別の TUI に当たって 0 打鍵で止まる）。(c) 起動の行の直前の `modelLaunches.delete` — 新しい行が pane の TUI を置き換えるので、そこにあった記録（前の TUI の）を消す。待ちは消さない（ほかの要求の起こし直しが --model 要求自身の待ちを消さないため）。(d) `sendMessage` が待ちを取る所 — 自分の ID だけを読んだ直後に同期で外し、集合が空なら待ちを消す。待ちが新しくなるのは次の model 起動の set のとき。ほかに記録・待ちを消す所は無い。

残る穴: kill された起動が kill の後に POST の成功まで進むと、その起動は記録と待ちを置く（置く側は「まだ現行の起動か」を確かめない）。後継の起動が先に置いた記録を上書きしうる（表の外。後継の要求自身の待ちも上書きされ、後継の送りは打つ前・打った後の確認を kill された起動の会話に対して行う）。

session file は起動ごとに一意の名前（`<password file>.<16 桁の hex>.session`、`.tmp` もその名前から）にする（レビュー r1-b F2）。kill された起動は終わりまで走り続け（#3195）、終わりに `refused` を書くが、それは自分のファイルで、次の起動の wrapper は読まない。書く前に「まだ現行の起動か」を確かめる案は、確かめと書き込みの間の競合が残るため採らない。代わりに kill された起動の書いたファイルは誰も読まずに残る（中身は ID か `refused` で秘密ではない。0600）。

### 受け入れた限界

- 起動ごとに会話が 1 件でき、失敗した起動では空の会話が残る（削除しない）
- OpenCode の内部の API。観測した形（v2.4.4）以外は未送信に倒す
- 動いている会話のモデルは指定も確認もできない
- 打つ直前の確認は入力の lock の外、打った後の確認は会話の `model` を読み直すだけ（TUI が会話と別のモデルで走ったときに会話の `model` が変わるかは未観測）。API の本文の読み取りには呼び出しの期限が掛からない
- kill された起動・wrapper が読まずに終わった起動の session file は残る（中身は ID か `refused`、0600。消さない。レビュー r2 R2-3）
- 未確認のため扱わないもの: variant を省いた作成、無効なモデルの POST の応答、失敗した生成の履歴とイベントの形、switch、削除

### 観察できない項（表の試験の外）

- POST の body の `model`・`location.directory` 以外の欄、内部の API の応答の `id`・`model` 以外の欄
- ログの文言（結果の reason と code だけを見る）
- TUI の描画の細部（モデルの行の有無と `(unavailable)` の有無だけを見る）
- `POST /api/session` は送信の柵（fence）の gate の下に置いていない（柵の guard が gate する呼び出しとファイルを固定しているため）
- route の起動で copilot に model を渡すかどうか（copilot の起動は model を読まず、変わるのは同時の 2 本目の起動が合流するときの model の札だけ）
- `GET /api/model` の間隔の上限（下限 250 ms だけを見る）
- session file の名前の一意さそのもの（表は「kill された起動の `refused` を次の起動の wrapper が読まない」で見る）
- B10 の拒否（`forgetModelLaunch`）が待ちを消すこと: 残る ID は拒否された起動の要求（起動した要求と相乗りした要求。相乗りは同じ起動の結果を受けるので同じく拒否）のものだけで、どれも起動の失敗で送らずに終わる（route は起動の失敗で返る）。要求の ID（`send-<pid>-<seq>`、src/lib/session/terminal-fence.ts:423-425）は使い回されないのでほかの要求は取らず、次の model 起動の set で置き換わる
- 自身の送りを取るときの「`waiting` が無い」の確かめの書き方: `currentSendRequestId()` は string か null を返し undefined を返さない（src/lib/session/terminal-fence.ts:394-396）
- 製品で同じ要求が 2 回 `sendMessage` に入ること: 1 要求の送りは 1 回（src/lib/session/send-user-message.ts:757-790 の `sendToTool` は `sendMessageWithImage` か `sendMessage` のどちらか 1 回、`deliverWithBrief` は 839/841 のどちらか 1 回。terminal route は src/app/api/worktrees/[id]/terminal/route.ts:260 の 1 回）。表は direct の運転手で同じ要求の 2 送り（own-twice）を作って見る
- 相乗りの ID が求めに入る順序（表の外。窓は今の実装で閉じている）: ロールの解決（src/lib/cli-tools/base.ts:337-344）は flight の登録の前に終わる。flight の登録（src/lib/session/session-launch-flight.ts:269）と同じ同期の区間で `launch()` が呼ばれ（:276）、`startSessionOnce` は最初の await までに `runWithSessionStartingToken`（同期の `tokenScope.run`、src/lib/session/session-starting-state.ts:143-144）の中で `launchSession` を呼ぶ（base.ts:365。ロールつきでも `runWithLaunchRole` の `scope().run`（src/lib/session/role-launch.ts:496）と `gateLaunchRole()`（base.ts:416）は同期で、拒否が無ければ :420 で同期に呼ぶ）。`OpenCodeV2Tool.launchSession` は最初の await（src/lib/cli-tools/opencode-v2.ts:455）の前に求めを置く（`launchAsks.set`、:450）。よって相乗り（`startSession` の override が足す）は、求めが置かれた後にしか来ない。await が挟まるのはロールの拒否の経路（base.ts:417 の `hasSession`・`isToolLive`）だけで、動いている TUI が無ければ拒否で終わり、あれば再接続で、model つきの起動は「TUI が動いている」で拒否される（opencode-v2.ts:471）。相乗りした要求は同じ flight の拒否を受けて送らない（route は起動の失敗で返る）ので、そこで古い求めに ID が足されても観察できない
