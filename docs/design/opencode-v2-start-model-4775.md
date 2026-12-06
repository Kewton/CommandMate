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

送信が自分の `requireSession` で pane を起こし直したとき（TUI が終わっていた。起こし直しは model を持たないので既定のモデルの TUI になる）は、その送信は 0 打鍵の `opencode-v2-session-model-unconfirmed` で止まる。送信は記録を起こし直しの前に読み、起こし直しの後に同じ記録が残っているかで見分ける（レビュー r1-a F-1・r1-b F1）。記録の無い pane の起こし直しは今までどおり送る。

session file は起動ごとに一意の名前（`<password file>.<16 桁の hex>.session`、`.tmp` もその名前から）にする（レビュー r1-b F2）。kill された起動は終わりまで走り続け（#3195）、終わりに `refused` を書くが、それは自分のファイルで、次の起動の wrapper は読まない。書く前に「まだ現行の起動か」を確かめる案は、確かめと書き込みの間の競合が残るため採らない。代わりに kill された起動の書いたファイルは誰も読まずに残る（中身は ID か `refused` で秘密ではない。0600）。

### 受け入れた限界

- 起動ごとに会話が 1 件でき、失敗した起動では空の会話が残る（削除しない）
- OpenCode の内部の API。観測した形（v2.4.4）以外は未送信に倒す
- 動いている会話のモデルは指定も確認もできない
- 打つ直前の確認は入力の lock の外、打った後の確認は会話の `model` を読み直すだけ（TUI が会話と別のモデルで走ったときに会話の `model` が変わるかは未観測）。API の本文の読み取りには呼び出しの期限が掛からない
- 未確認のため扱わないもの: variant を省いた作成、無効なモデルの POST の応答、失敗した生成の履歴とイベントの形、switch、削除

### 観察できない項（表の試験の外）

- POST の body の `model`・`location.directory` 以外の欄、内部の API の応答の `id`・`model` 以外の欄
- ログの文言（結果の reason と code だけを見る）
- TUI の描画の細部（モデルの行の有無と `(unavailable)` の有無だけを見る）
- `POST /api/session` は送信の柵（fence）の gate の下に置いていない（柵の guard が gate する呼び出しとファイルを固定しているため）
- route の起動で copilot に model を渡すかどうか（copilot の起動は model を読まず、変わるのは同時の 2 本目の起動が合流するときの model の札だけ）
- `GET /api/model` の間隔の上限（下限 250 ms だけを見る）
- session file の名前の一意さそのもの（表は「kill された起動の `refused` を次の起動の wrapper が読まない」で見る）
