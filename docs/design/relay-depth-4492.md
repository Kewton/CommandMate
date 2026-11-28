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

B へ開いている relay（`session_relays.to_* = B`、開いている状態）を候補にし、それぞれが **B のどの依頼に答える途中か** を読む。

```
findRequestParent(db, B):
  session = resolveRelaySession(db, B)            // 履歴の行の絞り（instance・tool）
  candidates = listOpenRelaysTo(db, B)            // 開いている relay（pending・prompt）
  openInputIds = { R.input_message_id }           // bound の候補が持つ依頼の行
  for R in candidates:
    R が legacy                    → indeterminate('legacy')
    R.send_state ≠ 'sent'          → indeterminate(R.send_state)   // awaiting・input_started・failed・unknown
    R.input_message_id が無い       → indeterminate('awaiting')
    依頼の行（row0）が無い/archived → indeterminate('input_row_missing')
    rows = getMessagesAfterRowId(B.worktreeId, row0.rowid, 501)    // rowid の昇順、読む行の上限 500
    anchor = row0; state = 'answering'
    for row in rows（古い順）:
      archived / assistant / B 以外の instance・tool → skip
      message_type = 'relay':
        B 自身の relay の返事・知らせ → anchor = row; continue      // B のサブ作業。錨を進める
        その他                        → broken('other_relay')
      row.id ∈ openInputIds          → broken('other_input')        // 後の依頼が届いた
      isEchoOfRelayRow(row, anchor)  → continue                     // 直前の錨の echo
      その他                          → broken('ordinary_row')       // 人・tick・relay なしの send
    rows が 501 行                    → indeterminate('scan_limit')
  答える途中（answering）が無い        → parentHops = null
  最も row0.rowid が大きい候補が親。rowid が同じなら hops の大きい方
```

要点（設計 §2.1 のとおり）:

- **順は rowid だけ**。時刻で絞らない。送信の user 行は本文を打った後に書かれ、transcript 由来の行は時刻と挿入の順が逆転しうる
- **echo は直前の錨にだけ照合する**。錨は依頼の行から始まり、B 自身の relay の返事・知らせの行で進む。これが無いと、B の返事の echo が「人の行」に見えて親が消える
- **別の開いた relay の依頼の行は echo と見ない**。本文が同じでも、後続の依頼の証拠として切る
- **B 以外（instance・tool が違う）の行と assistant の行は数えない**。worktree を共有する別セッションの行を混ぜない
- **読む行の上限は 500**（`RELAY_PARENT_SCAN_LIMIT`）。501 行目まで読めたら「上限に当たった」＝ indeterminate で、親にはしない（打ち切った先に切る行があるかもしれないため）

### 2.1 状態の語

候補ごとの `state` は 3 つ。

| state | 意味 | `reason` |
|---|---|---|
| `answering` | 依頼に答える途中（親の候補） | null |
| `broken` | 後続の行で切れた | `ordinary_row`・`other_relay`・`other_input` |
| `indeterminate` | 判定できない（親にしない） | `legacy`・`awaiting`・`input_started`・`failed`・`unknown`・`input_row_missing`・`scan_limit`・`error` |

`broken` のときは `brokenBy: { messageType, requestIdPrefix, headKind }` を残す。`headKind` は本文の先頭が `[from `・`<task-notification>`・その他 の 3 種だけ。**本文はログに残さない**（設計 §4.3、opus P3-B6）。

## 3. 依頼元の側との合わせ方（`computeParentHops`）

```
computeParentHops(db, B) = max(findParentRelayHops(db, B), findRequestParent(db, B).parentHops)
```

どちらも null なら null。`findParentRelayHops`（#2387・#4420）はそのまま残し、中の部品として使う（設計 I7）。

**PR1 ではこの値を判定に使わない**。`decideRelayCreation` に渡す `parentHops` は今までどおり `findParentRelayHops` の値（設計 I8）。`computeParentHops` の答えは、次の節のログにだけ出る。

## 4. 観測のログ（`relay-request-parent`）

`judgeRelayCreation` は `ok: true` の側に観測の値を足して返す（形は `RelayRequestParentObservation`）。`openRelay` が判定の後に **1 回だけ** 出す。拒否のときも許可のときも出す（拒否こそ観測の対象）。`RELAY_WORKTREE_NOT_FOUND` のときは観測しない（ログ無し）。

`judgeRelayCreation` は書かず・ログも出さない（その JSDoc の約束）。ログの失敗は握りつぶし、relay の作成・応答・ledger・system line を変えない。

欄（設計 §4.3）:

| 欄 | 中身 |
|---|---|
| `from`・`to` | `worktree/instance` |
| `openedBy` | CLI が載せた欄（後述）。無ければ null |
| `current` | 今の判定 `{ code, hops }` |
| `withRequestParent` | 同じ入力で親だけ `computeParentHops` の値に替えた判定 `{ code, hops, reason }` |
| `parentRelayId` | 受け手の側が読んだ親 |
| `requesterSide` | 依頼元の側の値（`findParentRelayHops`） |
| `candidateCount` | 受け手の側が見た候補の数 |
| `results` | 候補ごとの `state`・`reason`・`sendState`・`bindMode`・`hops`・`brokenBy` |
| `error` | 読みが throw したときの文言（既に fail-open） |
| `enforced` | `false`（PR1 は判定に使っていないことを、読み手が推測しなくて済むように） |

`withRequestParent.reason` は 4 種: `chain`（旗で外れる）・`depth`（`MAX_RELAY_HOPS`）・`rounds`（往復の上限。同じコードを共有する）・`null`（親に原因の無い拒否）。

## 5. `openedBy`（公開の入口）

`POST /api/relays` の任意の欄 `{ worktreeId, instanceId }`。ログにだけ使い、判定にも行にも使わない。形が違う・無い body は **今と同じ応答**（400 にしない。設計 I-API、Issue B4）。形の確認は route が `WORKTREE_ID_PATTERN` と `isValidInstanceId`（必須の端と同じ規則）で行い、合わない値は欄が無いのと同じに倒す。

値は **CLI がすでに解決したもの**だけを使う（レビュー a P2-4・P2-5）。`--reply-to self` は「このコマンドが動いているセッション」を唯一名指しする指定で、`resolveRelayEndpoint` がそれを解決済み。`registerRelay` はその結果（`from` に付く印）から `openedBy` を作るだけで、環境変数も `whoami` も tmux も読み直さない — relay の作成に I/O を足さず、「私は誰か」の第 2 の権威を作らない。

self でない `--reply-to <worktree>@<instance>` は、そもそも **別のセッションの名前**なので `openedBy` を載せない（載せればコマンドが持っていない事実を主張することになる）。そのとき body は今と同じ。

この形で残る穴: 明示の `--reply-to` で他人の `from` を名指しした場合、サーバーはそのセッションの履歴を読むので L6 の件数は `openedBy` からは数えられない。`--reply-to self` の relay はすべて `openedBy = from` になる。

## 6. 不変条件（PR1 で守る）

- **I8**: 観測があってもなくても、観測の計算が throw しても、判定・応答・ledger の行・hops・system line は同じ。既存のログも同じ
- **I-API**: `openedBy` が無い・形が違う body は今と同じ応答。古い CLI からの作成も今どおり
- **I-CLI**: CLI の出力・exit は変わらない。identity が取れなければ `openedBy` を載せない
- **I4**: 判定不能・例外は親なし（fail-open）。`findRequestParent` は全体を try/catch で包み、候補ごとの読みも個別に倒す（1 つの候補の失敗でほかを失わない）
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
- **L6** `--reply-to <worktree>@<instance>` で `from` を他人のセッションにすると、B の「答える途中」は見ない。観測の `openedBy ≠ from` がその件数の手がかり（判定には使わない。偽れる値なので補いにとどまる）

## 9. 試験

- `tests/unit/lib/relay/relay-request-parent-4492.test.ts`: 表の試験（D1・D3・D4・D5・D6・D6b・D7・D7b・D8・D9・D10・D15・D16）、500/501、例外の注入、I8（観測あり・読みが throw・親なし・ログが throw の 4 通り）、`EXPLAIN QUERY PLAN` と 1 回の所要
- `tests/integration/relay-request-parent-route-4492.test.ts`: 実の `POST /api/relays` で D1 の形、`openedBy` の 3 種（無い・正しい・形違い）で応答と行が同じ
- `tests/unit/cli/commands/relays-opened-by-4492.test.ts`: `openedBy` が載る／載らないの条件と、出力・exit が変わらないこと
