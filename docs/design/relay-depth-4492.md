# 依頼に答える途中の relay を深さに数える — 親を観測する段（Issue #4492 PR1）

- 段: PR1（観測）。`relay-request-parent` の 1 行を出すだけで、判定・書き込み・応答は変えない
- 正本: 設計第 2 版 `workspace/orchestration/runs/2026-11-21/s9/design-4492-v2.md`（案 R）。この文書は、その §2・§3・§6 を **PR1 の実装の形** に直したもの
- 開発の途中で変わった前提は §7 にまとめた（設計の行番号・呼び所は当時と違う）
- 判定を変える段（PR2「断る」）は別。PR1 の後に、この文書の §2 を `decideRelayCreation` に渡す

---

## 1. 事象

本番では、受け手 B への依頼は **普通の行**として書かれ、`relay:<id>` の行は返事の配送だけが書く（`src/lib/relay/relay-delivery.ts`、`sendUserMessage` の `messageType: 'relay'` は配送の側だけ）。

そのため「B が、A から relay で頼まれた依頼に答えている途中で C へ relay を開く」形は、次のどちらにも数えられていない。

- **連鎖の禁止**（`RELAY_CHAIN_BLOCKED`）: 親を探す `findParentRelayHops` は `relay:<id>` の行だけを読む。B の依頼はその key を持たないので見えない
- **深さの上限**（`MAX_RELAY_HOPS`）: 同じ理由で `parentHops` が null になり、B → C は常に hops 1 になる

実際の運用でも、PM → リーダーの relay に答える途中でリーダーがワーカーへ開いた relay が hops 1 で記録されていた（設計第 2 版 §1.4 の観測。ここに件数は写さない）。

## 2. 受け手の側の親（`findRequestParent`）

B へ開いている **bound** の relay（`session_relays.to_* = B`、開いている状態、`bind_mode = 'bound'`）を候補にし、それぞれが **B のどの依頼に答える途中か** を読む。legacy の relay は依頼の行を記録しないので候補にせず、`results` にも載せない（設計 §2.1。PM 11-29）。

```
findRequestParent(db, B):
  tool = resolveSessionTarget(B).cliToolId        // 履歴の行の絞り（instance・tool）。失敗は error（claude に倒さない）
  candidates = listOpenRelaysTo(db, B) で bind_mode = 'bound'   // 開いている relay（pending・prompt）
  openInputIds = { R.input_message_id }           // 候補が持つ依頼の行（binding を候補ごとに読む。失敗は設定の段の error）
  for R in candidates:
    R.send_state ≠ 'sent'          → indeterminate(R.send_state)   // awaiting・input_started・failed・unknown
    R.input_message_id が無い       → indeterminate('sent')         // 設計どおり理由は R.send_state
    依頼の行（row0）が無い/archived → indeterminate('input_row_missing')
    rows = getMessagesAfterRowId(B.worktreeId, row0.rowid, 501)    // rowid の昇順、読む行の上限 500
    rows が 501 行                    → indeterminate('scan_limit')  // 走査の前に見る（下の読み替え）
    anchor = row0; state = 'answering'
    for row in rows（古い順）:
      archived / assistant / B 以外の instance・tool → skip
      message_type = 'relay':
        key が無い、または key（relay:<id>・relay-sys:<id>:…）の relay の from = B
                                      → anchor = row; continue      // B のサブ作業。錨を進める
        その他                        → broken('other_relay')      // 他人の relay の system line も含む
      row.id ∈ openInputIds          → broken('other_input')        // 後の依頼が届いた
      isEchoOfRelayRow(row, anchor)  → continue                     // 直前の錨の echo
      その他                          → broken('ordinary_row')       // 人・tick・relay なしの send
  答える途中（answering）が無い        → parentHops = null
  最も row0.rowid が大きい候補が親。rowid が同じなら hops の大きい方
```

要点（設計 §2.1 のとおり）:

- **順は rowid だけ**。時刻で絞らない。送信の user 行は本文を打った後に書かれ、transcript 由来の行は時刻と挿入の順が逆転しうる
- **echo は直前の錨にだけ照合する**。錨は依頼の行から始まり、B 自身の relay の返事・知らせの行で進む。これが無いと、B の返事の echo が「人の行」に見えて親が消える
- **別の開いた relay の依頼の行は echo と見ない**。本文が同じでも、後続の依頼の証拠として切る
- **B 以外（instance・tool が違う）の行と assistant の行は数えない**。worktree を共有する別セッションの行を混ぜない
- **同点の決め方**: 設計の「同じ本文で区別できない複数は hops の最大」は、「row0 の rowid が同じ（1 つの依頼の行を 2 本の relay が結んだ）なら hops の大きい方」と読み替える。rowid の順で最大を選ぶ以上、違う 2 行が同点になることは無く、同点が実際に起きるのは 1 つの行を 2 本が共有する形だけだから（PM 11-29）。それでも同じなら台帳の順（作成の古い順）の先
- **読む行の上限は 500**（`RELAY_PARENT_SCAN_LIMIT`）。501 行目まで読めたら「上限に当たった」＝ indeterminate で、親にはしない（打ち切った先に切る行があるかもしれないため）
- **上限は走査の前に見る**（読み替え。PM 11-29）: 設計の疑似コードは走査の後に「501 行なら indeterminate」と書くが、答えは行の中身によらず `scan_limit` なので、501 行なら走査しない。そのため走査の中の読み（relay の行の `getRelayById`）が投げても `error` にならず `scan_limit` のまま
- **binding の失敗は設定の段の失敗**（読み替え。PM 11-29）: `openInputIds` を作る binding の読みは候補の並びを作る読みで、候補ごとの読みではない。投げれば `results: [indeterminate('error')]`（印 `@list`）で、どの候補の答えも出さない

### 2.1 状態の語

候補ごとの `state` は 3 つ。

| state | 意味 | `reason` |
|---|---|---|
| `answering` | 依頼に答える途中（親の候補） | null |
| `broken` | 後続の行で切れた | `ordinary_row`・`other_relay`・`other_input` |
| `indeterminate` | 判定できない（親にしない） | `awaiting`・`input_started`・`failed`・`unknown`・`sent`（依頼の行の id が無い）・`input_row_missing`・`scan_limit`・`error` |

`broken` のときは `brokenBy: { messageType, requestIdPrefix, headKind }` を残す。`requestIdPrefix` は `request_id` の先頭 32 文字（最初の `:` までではない）。`headKind` は本文の先頭が `[from `・`<task-notification>`・その他 の 3 種だけ。**本文はログに残さない**（設計 §4.3、opus P3-B6）。

## 3. 依頼元の側との合わせ方（`computeParentHops`）

```
computeParentHops(db, B) = max(findParentRelayHops(db, B), findRequestParent(db, B).parentHops)
```

どちらも null なら null。`findParentRelayHops`（#2387・#4420）はそのまま残し、中の部品として使う（設計 I7）。

**PR1 ではこの値を判定に使わない**。`decideRelayCreation` に渡す `parentHops` は今までどおり `findParentRelayHops` の値（設計 I8）。`computeParentHops` の答えは、次の節のログにだけ出る。

## 4. 観測のログ（`relay-request-parent`）

`judgeRelayCreation` は `ok: true` の側に観測の値を足して返す（形は `RelayRequestParentObservation`）。`openRelay` が判定の後に **1 回だけ** 出す。拒否のときも許可のときも出す（拒否こそ観測の対象）。`RELAY_WORKTREE_NOT_FOUND` のときは観測しない（ログ無し）。

`judgeRelayCreation` は書かず・ログも出さない（その JSDoc の約束）。`findRequestParent` も warn を出さず、失敗は `error` に返すだけ（B の tool の解決が失敗しても claude に倒さず `error`。依頼元の側の既存の warn の回数は変わらない）。2 つの判定（`current` と `withRequestParent`）は同じ `openBetween`・`replyRounds`・tool を使い、違うのは親だけ。ログの失敗は握りつぶし、relay の作成・応答・ledger・system line を変えない。

欄（設計 §4.3）:

| 欄 | 中身 |
|---|---|
| `from`・`to` | `worktree/instance` |
| `openedBy` | CLI が載せた欄（後述）。無ければ null |
| `current` | 今の判定 `{ code, hops }` |
| `withRequestParent` | 同じ入力で親だけ `computeParentHops` の値に替えた判定 `{ code, hops, reason }` |
| `parentRelayId` | 受け手の側が読んだ親 |
| `requesterSide` | 依頼元の側の値（`findParentRelayHops`） |
| `candidateCount` | 受け手の側が見た候補（bound）の数。設定の段の失敗では 1（合成の行） |
| `results` | 候補ごとの `relayId`・`relayState`（台帳の状態）・`state`・`reason`・`sendState`・`bindMode`・`hops`・`requestRowId`（依頼の行を読んだ後だけ）・`brokenBy` |
| `error` | 読みが throw したときの印 `<例外の名前>@<場所>`（`resolve`・`list`・`candidate:<relayId>`）。**最初の 1 つだけ**（候補が 2 本失敗しても、先の候補の印）。例外の文言は載せない（SQLite の文言は文と値を引用するため）。既に fail-open |
| `enforced` | `false`（PR1 は判定に使っていないことを、読み手が推測しなくて済むように） |

`withRequestParent.reason` は 4 種: `chain`（旗で外れる）・`depth`（`MAX_RELAY_HOPS`）・`rounds`（往復の上限。同じコードを共有する）・`null`（親に原因の無い拒否）。

## 5. `openedBy`（公開の入口）

`POST /api/relays` の任意の欄 `{ worktreeId, instanceId }`。ログにだけ使い、判定にも行にも使わない。形が違う・無い body は **今と同じ応答**（400 にしない。設計 I-API、Issue B4）。形の確認は route が worktree id を `WORKTREE_ID_PATTERN`、instance id を `isValidInstanceId` で行い（`from`・`to` と違い worktree の有無は見ない）、合わない値は欄が無いのと同じに倒す。値はログに出すだけで、`from` と比べることも、判定・行・応答に使うこともしない。

値は **CLI がすでに解決したもの**だけを使う（レビュー a P2-4・P2-5）。`--reply-to self` は「このコマンドが動いているセッション」を唯一名指しする指定で、`resolveRelayEndpoint` がそれを解決済み。`registerRelay` はその結果（`from` に付く CLI 内だけの印 `isSelf`。送らない）から `openedBy` を作るだけで、環境変数も `whoami` も tmux も読み直さない — relay の作成に I/O を足さず、「私は誰か」の第 2 の権威を作らない。

self でない `--reply-to <worktree>@<instance>` は、そもそも **別のセッションの名前**なので `openedBy` を載せない（載せればコマンドが持っていない事実を主張することになる）。そのとき body は今と同じ。

**今の作りでは `openedBy` は「`from` が self だった」の印**: CLI からの作成で `openedBy` が載るのは `--reply-to self` のときだけで、そのとき必ず `openedBy = from`。明示の `--reply-to` では載らない（null）。したがって L6（`from` が他人のセッション）の件数は `openedBy ≠ from` からは数えられず、「`openedBy` が null の作成」の中に含まれる（その全部が L6 ではない）。CLI 以外の呼び手が別の値を載せた場合だけ `openedBy ≠ from` になりうる。

## 6. 不変条件（PR1 で守る）

- **I8**: 観測があってもなくても、観測の計算が throw しても、判定・応答・ledger の行・hops・system line は同じ。既存のログも同じ（出る順も develop と同じ: 依頼元の側の親 → 開いている relay の数 → 両端の tool。o-r1 §2-1）
- **I-API**: `openedBy` が無い・形が違う body は今と同じ応答。古い CLI からの作成も今どおり
- **I-CLI**: CLI の出力・exit は変わらない。identity が取れなければ `openedBy` を載せない
- **I4**: 判定不能・例外は親なし（fail-open）。`findRequestParent` の catch は 2 段: 設定の段（B の tool・候補の一覧・binding）の失敗は `results: [indeterminate('error')]`、候補ごとの読み（依頼の行・範囲・走査の中の台帳の読み）の失敗はその候補だけ `indeterminate('error')`（1 つの候補の失敗でほかを失わない）。binding は設定の段に入る（候補の並びを作る読みのため。PM 11-29）
- **I5**: `MAX_RELAY_HOPS`・往復の上限・期限・`--allow-relay-chain`・拒否のコードと exit は変えない
- **I6**: `judgeRelayCreation`・`openRelay` は 1 本の同期の区間のまま（await を入れない）。走査は候補ごとに読む行の総数 500 で切る
- **I7**: `findParentRelayHops` とその試験は変えない

## 7. 設計からの読み替え（develop が設計の後に変わった）

- 呼び所: 設計は `openRelay` の中で親を読む形。今は #4466 PR1a で `openRelay` ＝ `judgeRelayCreation`（判定）＋ `recordOpenedRelay`（書き込み）。観測は `judgeRelayCreation` の中で計算し、ログは `openRelay` が出す
- `listOpenRelaysTo` は `src/lib/db/relay-db.ts`。設計の行番号は古い
- 設計 §2.4 の本番 DB での測定はしない（本番の `data/db.sqlite` に触れない決まり）。代わりに一時 DB に数千行を置き、`EXPLAIN QUERY PLAN` が `idx_chat_messages_worktree` の範囲の走査であることを試験で確かめる
- 設計 §1.4 の本番の数は写さない（数え直していない）
- pm-send（設計 D13・D14）は develop に無い（#4418）。PR1 では書かない

## 8. 既知の制限（PR2 の後に効くもの。設計 §3）

- **L1** 人以外の普通の行（flow tick・relay なしの send・背景の知らせ）でも連鎖が切れる。`normal` の行に送り手が無い
- **L2** 親の relay が期限で閉じた後も B のターンが続く場合、その後の relay は親なし。**期限を過ぎた `pending` の行は、掃除が走るまで候補に残る**（`listOpenRelaysTo` は `state` だけを見て `expires_at` を見ない）。期限ちょうどの行が親として読まれうるのはこのため（レビュー a P3-3）
- **L3** 判定不能（§2 の indeterminate）は親なし
- **L4**（未確認）`respond`・Auto-Yes の応答が B の user 行として書かれるなら連鎖を切る
- **L5** 依頼と同じ本文を人が打ち直した行は echo と区別できない
- **L6** `--reply-to <worktree>@<instance>` で `from` を他人のセッションにすると、B の「答える途中」は見ない。今の CLI はその形で `openedBy` を載せないので、観測で見えるのは「`openedBy` が null の作成」の数まで（§5。`openedBy` は self の印で、`openedBy ≠ from` は CLI からは起きない。判定には使わない）

## 9. 試験

- `tests/unit/lib/relay/relay-request-parent-4492.test.ts`: 名前つきの行（D1・D3・D4・D5・D6・D6b・D7・D7b・D8・D9・D10・D15・D16）と、生成した 4 つの表（候補の状態・依頼の後の行の形・読む行の上限・読みの例外）。表は軸の直積で作り、行ごとに試験の中の参照の実装（設計 §2.1 を平データの上に書いたもの。製品も DB も呼ばない）と突き合わせる。各軸の各値が少なくとも 1 行で答えを変えること、注入した読みが実際に呼ばれたこと、製品の答えが全部同じでないことも断言する。I8（観測あり・親なし・各読みが throw・ログが throw）、`EXPLAIN QUERY PLAN` と 1 回の所要
- `tests/integration/relay-request-parent-route-4492.test.ts`: 実の `POST /api/relays` で D1 の形、`openedBy` の 3 種（無い・正しい・形違い）で応答と行が同じ
- `tests/unit/cli/commands/relays-opened-by-4492.test.ts`: `openedBy` が載る／載らないの条件と、出力・exit が変わらないこと
