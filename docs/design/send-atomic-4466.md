# 1 つの送信の操作の書き込みを 1 要求で確定し、方針で断られたら何も残さない（Issue #4466）設計

- 段: 設計（この文書だけ）。コード・DB・試験は書かない。実装は Sprint 9。人の決定（§8.1、11-19、mem 91b25c73）を受けて始める。#4473（`send.ts`・`send-request.ts`）と #4420（`relay-service.ts`）のマージの後に始める（`pm-plan-s8.md` の直列）
- 版: 第 3.3 版（2026-12-17、docs だけ。基準は develop `8bf4b20c4`）。第 3.2 版は 2026-12-10（PR-D、基準 `9714a0e68`）。第 3.1 版は 2026-11-19、イネーブラー claude-5
  - 第 3.3 版（2026-12-17）: PM の決定 12-17（Issue #4466 のコメント。U4=(a)・U5=(b')・U7=(a)・Z2=(a)・照合 P16=(a)・照合 P17=(a)。§8.3 の範囲で、公開の契約の変更なし＝人への伺いなし）を反映した（§8.3）。案と根拠は `workspace/orchestration/runs/2026-12-17/s20/enabler-4466-decisions.md`（claude-5）、develop `8bf4b20c4` との照合は同じ場所の `enabler-4466-design-recheck.md`（claude-6、照合 P11〜P19）。名前・行番号・例の型の食い違い（照合 P11・P12・P14・P15）と、引用の誤り 1 つ（§5.1 C3b の exit 31 の根拠）を直した。変えた箇所には〔第 3.3 版〕の印をつけた。筆者は claude-5（第 1〜3.1 版の筆者）なので、この版の確かめは筆者以外のイネーブラーが行う
    - 〔第 3.3 版 r2〕（2026-12-18）: r1 の codex のレビュー（`workspace/orchestration/runs/2026-12-18/s20/review-4466-v33-codex.md`、P1 3・P2 3・P3 1）の 7 件を、12-17 の決定を変えずに本文で閉じた。34 になる条件を 1 文に定めた（§4.2 (a) の「34 の規則」、決定欄 U4 から参照）。ticket の閉じる責任（§4.2 S3）。S4 で台帳と service の答えを読む順と、予約が取れなかった relay の後始末（§4.2 S4）。両旗の分類を C3 と §6.1 に揃えた。U5 の観測口を I10 の例外として示し、3.2 版までの `openRelay` の記述に置き換えの印をつけた。S2 の relay の端の読みを、ログを出さない読みに分けた（§4.2 (a) の注）。P16 の CLI の読みの説明を `roster_changed` に絞った。印は〔第 3.3 版 r2〕。新しい公開の code・exit は足していない
    - 〔第 3.3 版 r3〕（2026-12-18）: r2 の筆者以外の確かめ（`workspace/orchestration/runs/2026-12-18/s20/check-4466-v33-r2.md`、claude-8）の N1 と補足 2 点の文の直し。§4.2 S4 ⑤ の `RELAY_BIND_CONFLICT` の文を src に合わせた。§9 の 7 に S3 の頭の予約で出る組を 1 行。§9 の 9 に PR2・PR1b の項目。決定・code・exit は変えていない。印は〔第 3.3 版 r3〕
  - 第 3.2 版（2026-12-10、PR-D）: 人の答え 12-10（PM 経由「推奨で進めて」）で、S2 (a) の宛先の食い違いの exit を 31 の流用（H1、人の決定 11-19）から 34（#4534 の `SendTargetExitCode.CHANGED`）に置き換え、応答の code を #4534 の `SEND_TARGET_CHANGED` に揃えた（PM 12-10）。「今」の記述を develop `9714a0e68` に照らし直した（照合 Z1〜Z8。§1.2）。設計の決定の中身（案 A・I1〜I10・S0〜S4・H2〜H6・U1〜U3）は Z1・Z2 の照合のほかは変えていない。Z2: S4・I6 の「送っていなければ」を #4535 に合わせて証明つきの `not_sent` と読んだ（戻す場合が狭まる読み。PM の確認を取る）。名簿の版（`expect.rosterRevision`）の食い違いは今までどおり 409 `roster_changed`・exit 31 で、34 にするのは宛先の食い違いだけ。新しい未確定は §8.3 の U4・U5・U7（S4 の relay の取り消しは第 3.1 版の決定のままで、develop との食い違いの事実だけを §8.3 の注に書いた）
  - PR1a の更新（2026-11-21）: 「今」の記述 7 か所を develop `d21e23870`（#4449・#4496・#4498 の後）に合わせて直し、PR1b の前に決める未確定を §8.3 に一覧した。設計の決定は変えていない
  - PR1a r1（2026-11-21）: PR1a のレビュー 2 本（`s9/review-4466-pr1a-codex.md`・`review-4466-pr1a-opus.md`）の処分。K1 の「今」を戻し、端の解決の失敗を条件ごとに分け、旧案（既存の作成は fallback・新しい `resolveRelaySessionStrict`）に履歴の印をつけ、§1 の表の行番号を #4128 と PR1a の後に直し、§4.2 に PR1a の到達点を書き、U2 の根拠を限定した
  - 第 3.1 版: 第 3 版の確かめ（`verify-4466-v2.md` の「## 第 3 版」。表の漏れ V3-1・V3-2、新しい穴 V3-N1、記録 1）の処分。§10.4
  - 第 3 版: 第 2 版の確かめ（`workspace/orchestration/runs/2026-11-19/s8/verify-4466-v2.md`。塞がった 1・一部 2・新しい穴 5・表の漏れ 5）の処分。処分は §10.3
  - 第 3 版の前提（PM の確かめ、`check-agy-relay-fence.md`）: N1 の形は、今のコード（v0.53.0）では「relay は開くが、打鍵は exit 33 で断られ、同じ要求の中で relay は `cancelled` になる」。打鍵には届かない。ただし relay の行と system line は残る。この設計では、それも残さない形で塞ぐ
  - 第 2 版: 設計レビュー 2 本（A: 安全の不変条件、`workspace/orchestration/runs/2026-11-19/s8/review-4466-a.md`／B: 公開の契約・互換・PR の分け方、`review-4466-b.md`）の処分を反映した。処分の表は §10
  - 第 2 版: PM の指示（`pm-req-4466-review-disposition.md`）を反映した。#4420 は既存の `RELAY_HOPS_EXCEEDED` を使い、往復の数え方は同期で読む。内部の設計は推奨で決め、人へは公開の契約の変更だけを伺う
  - 第 1 版: `67ff60445`
- 基準: develop `b8f6e33b8`（v0.53.0）。行番号はこの版のもの。「事実」は file:line、「見立て」「未確認」は明記する
  - 第 3.2 版で書いた・出し直した行番号（§1 の表、§1.2、「第 3.2 版」の印のある箇所）は develop `9714a0e68` のもの。それ以外の行番号は書いた版のままで、`9714a0e68` では未確認
  - 〔第 3.3 版〕この印のある箇所の行番号は develop `8bf4b20c4` のもの。`9714a0e68` から `8bf4b20c4` までに、この設計が引く経路（`src/cli`・`src/app`・`src/lib/{session,relay,mem,db,security,polling,send-outcome,agent-roles,verification,tasks}`）の src の差分は 0 行（照合 1-1）なので、第 3.2 版の行番号も `8bf4b20c4` でそのまま当たる
- 正: Issue #4466 の本文（背景・原因の読み・やること・不変条件 I1/I2・表の試験）
- 材料:
  - `workspace/orchestration/runs/2026-11-18/review-4449-1.md`・`review-4449-3-codex.md`・`repro-4449-codex.md`・`lead-return-s7-a.md`
  - #4437 の STOP（`2026-11-17/stop-4437-pr2-2.md`）
  - CHANGELOG 0.53.0 の #4449 の既知の制限
- 前の設計の根拠: #4437・#4449 の設計書は `docs/design` に無い。根拠は次のとおり（レビュー B P2-4）:
  - #4437: Issue と PR #4445・#4451 の本文
  - #4449: PR #4475 の本文と、上のレビューの記録
- 筆者の関わり: 筆者（claude-5）は #4449 の指摘の再現（`repro-4449-codex.md`）を担当した。#4449 の実装には関わっていない

---

## 0. 結論（先に）

- **推奨は案 A「1 要求の操作 API」**（PM の範囲の判断。§3）。CLI の `send` の 1 操作を、新しい 1 つの要求 `POST /api/worktrees/:id/send-operation` で送る。サーバーは次の順で処理する:
  1. S0 検査と、DB だけを読む早い判定
  2. S1 読み（await あり、書かない）
  3. **S2 確定**（1 つの `IMMEDIATE` トランザクション）
     - 方針の入力をすべて DB から読み直す
     - (c) の書き込みが断りうることを、すべて (b) で同じ解決の関数で判定する
     - 書く
     - **S2 の中の拒否はすべて例外でトランザクションを戻す**
  4. S3 実行（try/finally）
  5. S4 失敗の記録（必ず通る）
- **安全の根拠は「await の点を数え尽くすこと」ではない**。「S2 が方針の入力をトランザクションの中で読み直し、S1 の値は比べるだけに使う」ことに置く（レビュー A P2-2）
- 契約は今と同じく `contractPath` をサーバーが `loadTaskContract` で読む。本文の中身は受けない（レビュー B P1-1）
- **宛先の食い違い**（S2 (a)。何も書いていない・再送してよい）は 409 `SEND_TARGET_CHANGED`（`sendOutcome: 'not_sent'`）で答え、CLI は exit 34（#4534 の `SendTargetExitCode.CHANGED`、`src/cli/types/index.ts:741-744`）。人の答え 12-10（§8.1 H1）。第 3.1 版の `OPERATION_TARGET_CHANGED`・exit 31 の流用は使わない。名簿の版（`expect.rosterRevision`）だけの食い違いは今までどおり 409 `roster_changed`・exit 31（§4.2 (a)・§5.1 C3b）
- 古いサーバー: 能力の確認に失敗したら断る。黙って古い経路へ落とさない（I7）。能力の一覧にトークンが無い古いサーバーでの扱いは、公開の契約なので人に伺う（§8）
- **公開の契約の変更**は §5.1 の一覧表にまとめた。人に伺うのは次の 4 つだけ（§8）:
  - 宛先の食い違いの exit（〔第 3.2 版〕11-19 に 31 の流用と決め、12-10 の人の答えで 34 に置き換えた）
  - mem の拒否の結果の変化
  - 古いサーバーでの扱い
  - 新しい API の追加
- DB の変更は無し（冪等は後の PR3）

---

## 1. 事実: 今の 1 操作の要求の並び

CLI の `send` は、1 つの操作を次の別々の要求に分けて送る（`src/cli/commands/send.ts:264-545`）。〔第 3.2 版〕表の行番号は develop `9714a0e68` で出し直した。`send.ts` は #4128（#4539、`fe1ca3599`）で `send-*.ts` に分かれており（この分割は第 3.1 版の基準 `d21e23870` の前）、その後 #4534・#4535・#4775 で `send.ts` の行が動いた。`d21e23870` の行番号は第 3.1 版の版を見る。v0.53.0 の行番号は `1e1367867` の版を見る。

| 段 | 要求 | 書くもの | 方針の判定 | 出典 |
|---|---|---|---|---|
| 0 | 読み: `resolveCommandTarget`・`pinCommandTarget`・`roleAssignmentFromFlag`・`resolveRelayEndpoints` | — | — | `send.ts:280`・`:311`・`:319`・`:337` |
| 1 | `POST /instances/roles`（`--register --role`） | 名簿の行・ロールの設定 | 書き込みの中で判定（#4449）。拒否は例外でトランザクションを戻す | `send.ts:341`（`registerInstanceWithRole`、`send-roster.ts:156`）、`instances/roles/route.ts:130` → `role-write.ts:74` の `createInstanceRole` |
| 2 | `POST /tasks`（`--contract`）。ロールが食い違えば `PUT /instances/roles` も | タスクの行、環境の基準（**ファイル**、`saveEnvSnapshot`） | 早い判定 `:173`、遅い判定と `createTask` は `createTaskIfAllowed` `:186`（`tasks/task-create.ts`）、`recordEnvBaseline`（await）`:194`。契約は `contractPath` をサーバーが `loadTaskContract` で読む（`readTaskContractForCreate` `:143`） | `send.ts:358`（`createContractTaskWithRole`、`send-contract.ts:133`）、`tasks/route.ts`、`src/lib/verification/env-snapshot.ts:1184-1206` |
| 3 | `POST /api/relays`（`--reply-to`、ロールあり） | relay の行（#4538 から要求元の tool の欄 `requester_tool` を含む。`relay-db.ts:151`）、transcript の system line（`chat_messages`） | relay の規則 0 | `send.ts:403`、`relay-service.ts:1063`（`openRelay` = `judgeRelayCreation` `:885` → `recordOpenedRelay` `:973`。#4492 PR1 の観測のログ `relay-request-parent` は `openRelay` の `:1067` で判定の後に 1 行） |
| 4 | `GET /auto-yes` → `POST /auto-yes` | grant（メモリ） | 方針 `:525`、最初の relay の判定 `:545`、所有の確認 `:560`、その後は `armAutoYesGrant` `:567`（`auto-yes-arm.ts`: shutdown の 503 `:126`、`onlyIfOff` の 409 `:132`、最後の relay の判定 `:142`、`setAutoYesEnabled` `:149`） | `send.ts:407`・`:429`、`auto-yes/route.ts` |
| 5 | `POST /api/relays`（`--reply-to`、ロールなし） | relay の行 | relay の規則 0 | `send.ts:470` |
| 6 | `POST mem/items`（`--note`） | mem の `waiting` の項目 | mem の拒否（50・2・56 など） | `send.ts:482`、`send-messages.ts:54`（`writeSendNote`） |
| 7 | `POST /send` | ロールの保存・セッションの起動・打鍵・relay の予約 | 方針の判定の呼び出しは所有の確認の前（`send/route.ts:439`）、束ねた relay の規則 0（`:458`、#4496）、await の後の読み直し（`rereadWorktreeForRole` `:515`）。送信の途中で宛先が変われば送信の柵が止め、409 `SEND_TARGET_CHANGED`（#4534、`send/send-target-changed-answer.ts:46`） | `send.ts:496`（`postMessage`） |
| 8 | `PATCH /tasks/:id`（running）、`--register`（ロールなし）の登録、`--model` の後回しの Auto-Yes | タスクの状態・名簿・grant | — | `send.ts:525`・`:532`・`:540` |

**`openRelay` の中の判定（レビュー A P1-1）**:
- `openRelay`（`relay-service.ts:204-246`〔v0.53.0 の番号。develop `9714a0e68` では `:1063-1092`〕）は、自分でも規則 0（`decideRelayCreation`、`:220-229`〔v0.53.0 の番号〕）・連鎖・open の数・worktree の不在を判定する
- 断るときは例外を投げず、`{ ok: false, refusal }` を返す
- 端の解決は `resolveRelaySession` を使う。例外のときは `FALLBACK_CLI_TOOL` に倒す（`relay-session-ref.ts:62-77`）
- これは `findWriteToolPolicyRefusal` の解決（`resolveSessionTarget`。例外なら規則 0 を飛ばす、`write-tool-policy.ts:119-128`）と別の関数
- **PR1a 時点の今（develop `d21e23870`）**: 上の 2 行は v0.53.0 の事実で、今は違う。端の解決が失敗したときの扱いは、経路と条件で次のように分かれる（PR1a r1 で条件ごとに直した）:
  - **既存の作成**（`openRelay`＝`POST /api/relays`、書き込みの API の `findWriteToolPolicyRefusal`。#4496）: 端は `resolveRelayEndpointTool`（`relay-session-ref.ts`）で解決する。読みが例外なら `null` で、規則 0 は `null` を「すべての tool の候補」として判定する（`relay-policy.ts` の `findRelayToolPolicyDenial`）。申告が既定の `personal` なら antigravity の候補で断る（409 `RELAY_TOOL_POLICY_DENIED`）。`api-key`・`enterprise` なら断る候補が無く、通る。例外は無く、共有の resolver が最後の推測（`resolvedBy: 'fallback'`。worktree に使える tool の宣言が無く claude とみなす）を返したときは、作成の側はその tool で判定する。`openRelay` は `to` を、送信が名指した tool（`toCliToolId`）と名簿の解決の両方で判定する
  - **配送**（#4498）: `tryResolveRelayDeliveryTarget` は、読みの例外でも `resolvedBy: 'fallback'` でも `null` を返し、配送は保留する（推測した tool に打たない）
  - **新しい route の S2**（PR1b）: 同じ #4498 の `tryResolveRelaySession` で `from` を解決し、`null`（例外・`resolvedBy: 'fallback'` のどちらでも）を 503 `RELAY_ENDPOINT_UNRESOLVED` で断る（C15）。既存の作成より条件が広い（推測の claude でも断る）
  - fallback つきの `resolveRelaySession` は、規則 0 の判定と配送の宛先には使われない。残るのは、system line の表示（`relay-service.ts`・`relay-delivery.ts` の注記）、連鎖の読み（`findParentRelayHops`）、送った後の評価で観測した tool が無いときの worker の tool（`relay-delivery.ts:231` の `evaluateRelayAfterSend`）、束ねた返信の送り手の表示（`relay-bound-reply.ts:156`）
  - PR1a で `openRelay` を判定（`judgeRelayCreation`、読みだけ）と書き込み（`recordOpenedRelay`）に分けた

**mem の書き込みの拒否**: `memAddItem` 系は、拒否を `MemOutcome` で返す（`mem/service.ts:398-421`）。

**S1 にできない読み**: mem の書き手の解決（`lookupActor`）は、判定の前に incarnation の行を作る（`getOrCreateWorktreeIncarnation`、`mem/service.ts:226-230`）。

**0.53.0 の既知の制限（#4466 K1・K2）**:
- K1: 返信先・既定が段の間で変わると、段 2 の後で段 3 か段 4 が断られ、タスクが残る
  - **PR1a 時点の今**（PR1a r1 で直した）: 返信先と既定の両方が、今も当たる。#4449 で送信と grant はタスクの記録した宛先（`taskId`、`send/task-target.ts`）へ行き、既定を解決し直さない。ただし既存の `POST /api/relays` は、名簿に無い ad-hoc の `to` を、名指しの tool と worktree の既定の両方で判定する（#4496、`relay-service.ts` の `judgeRelayCreation`）。このため返信先を変えず、送信先の worktree の既定だけを段 2 の後に antigravity へ変えても、タスクは許されたまま、段 3 の relay の作成が `to` の側の `RELAY_TOOL_POLICY_DENIED` で断られ、タスクが残る（CLI は `failed` にする）。既定で断る形は `tests/integration/cli-relay-adhoc-tool-4496.test.ts` の「fix1」の行にもある
- K2: `--model --auto-yes` では Auto-Yes が段 8 に回る。段 1・7 の後で Auto-Yes だけが断られる（警告・exit 0）
  - **PR1a 時点の今**: `--register --role` と `--contract` の形は、#4449 で最初の書き込み（段 1・段 2）が Auto-Yes も判定して断る（`write-tool-policy.ts` の `autoYes`）。残るのは、最初の書き込みが `/send`（段 7）の形と、ロールなしの `--register`（段 8 の登録。送れた後に名簿の行が残る）

### 1.1 同じ種類の穴の履歴

| 回 | 場所 | 形 |
|---|---|---|
| 1 | #4437 PR2（STOP） | 事前の照会と書き込みが別の要求。照会の失敗で書き込みが進む |
| 2 | #4449 レビュー 1 P1-1 | 端末からの送信は許され、Auto-Yes は断られる。先の書き込みが残る（`repro-4449-codex.md` で再現） |
| 3 | #4449 codex レビュー 3 P1 | relay の宛先とタスクの宛先が別々に解決され、relay の拒否の前にタスクが残る |

**原因の読み**: 1 つの操作が別々の要求にまたがり、後の段の拒否と先の段の書き込みが、同じ確定点を持たない。

### 1.2 第 3.2 版で照らし直した今（develop `9714a0e68`）

第 3.1 版の基準 `d21e23870` の後に develop へ入った変更のうち、この設計に当たるもの。事実は `git show origin/develop:<path>` と PR の本文で確かめた。「読み」は事実と分けて書く。

| # | 変更（PR・commit） | 今の事実（file:line） | この設計への当たり方 |
|---|---|---|---|
| Z1 | #4534 送信の柵（#4566 `19ef66dd6`・#4581 `b5d0ac4f1`） | `/send`・`/terminal` は送信の途中の宛先の変化を 409 `SEND_TARGET_CHANGED`（本文 `{ error, code, reason, target, current, requestId, sendOutcome }`、`src/lib/session/send-fence-outcome.ts:182-207`）で答える。CLI は `sendOutcome: not_sent` のときだけ exit 34（`SendTargetExitCode.CHANGED`、`src/cli/types/index.ts:741-744`。読みは `src/cli/utils/api-client-errors.ts:191`、証明の無い 34 を 99 に戻すのは `src/cli/commands/message-dispatch.ts:416`） | S2 (a) の宛先の食い違いは、この code と exit に揃える（人の答え 12-10・PM 12-10。§0・§4.2 (a)・§5.1 C3・§8.1 H1）。31（`RoleExitCode.CONFLICT`、`src/cli/types/index.ts:714`）の定義は広げない |
| Z2 | #4535 送信の結果の 3 値（#4600 `25b0a5e43`・#4601 `a75e3ed65`・#4602 `0dfe33021`） | `not_sent` は証明つきのときだけ付ける。route は送信の service に入る前の拒否に 1 つの規則で `not_sent` を付ける（`send/send-preflight-outcome.ts:38`）。CLI は失敗した `/send` を `classifySendAnswer`（`src/lib/send-outcome/classify-send-answer.ts:221`）で 1 回だけ読み、relay の取り下げ・note の close・Auto-Yes の取り下げは証明つきの `not_sent` のときだけ。`unknown` は未送信と読まない（exit 99） | S4 の `sendOutcome`・grant と note の戻し（§4.2 S4）、C12、H5、§4.4 の「送っていなければ」を、証明つきの `not_sent` と読む。S4 の relay の取り消しは第 3.1 版の決定のままで、`unknown` での develop との食い違いの事実だけを §8.3 の注に書いた（決定は変えない） |
| Z3 | #4673（#4681 `3d6915df5`）・#4684（#4685 `361bbe53f`）・#4714 項目 1（#4791 `3359d13ba`） | 送信の操作の鍵 `operationKey` が `/send` と打鍵の route（`/direct-input`・`/special-keys`・`/interrupt`）、プロンプトの答えの route（`/prompt-response`・`/respond`）に入った（`src/lib/session/send-operation-route.ts:36-42`）。覚えはプロセスのメモリで、再起動で消える（`src/lib/session/send-operation-keys.ts:25-29`） | §7 の PR3 の前提。PR0〜PR1b は鍵に触れない（読み）。ファイル名の `send-operation-keys.ts`・`send-operation-route.ts` は #4673 の鍵のもので、この設計の新しい route（`POST /api/worktrees/:id/send-operation`）の実装ではない |
| Z4 | #4538（#4790 `d1f7ceb90`） | relay の行に要求元（`from`）の名簿の tool を記録する（`session_relays.requester_tool`、migration v74 `src/lib/db/migrations/v74-relay-requester-tool.ts`。書くのは `createRelay` の 1 回だけ、名簿から解決できたときだけで、ad-hoc・読みの失敗・最後の推測は NULL、`src/lib/db/relay-db.ts:119-151`）。配送は名簿から解決できず記録と違えば保留（`roster-row-gone`、`src/lib/relay/relay-delivery.ts:775-786`）。再起動の後も行から読むので保留が続く。API の応答には載せない（`src/lib/relay/relay-response.ts:20`） | S2 (c2) の `recordOpenedRelay` が書く欄が 1 つ増える（同じトランザクションの中の DB だけの読みで、I3 に当たらない。読み）。§6.1 の観測に足す。§9 の 6 の `to` の端の限界は残る |
| Z5 | #4490 PR1（#4778 `e2e070424`） | worktree の削除で、履歴の表の worktree の列を `archived:<archive_id>` に書き換えて残す（`src/lib/db/migrations/worktree-archive.ts:38`、台帳 `worktree_archives`、migration v73）。ID で引く API は 410 `worktree_deleted`（`src/lib/db/archived-record.ts:22`） | §6.1 の観測の snapshot を worktree の ID で絞ると、退避の行が見えない。この表の操作は worktree を消さないので、行は増えないはず（読み）。観測は表全体で取る（§6.1） |
| Z6 | #4492 PR1（#4671 `0bb4b1196`） | 受け手の側の親の読み `findRequestParent`（`src/lib/relay/relay-service.ts:549`）を足し、`openRelay` が、規則の判定（verdict）が出たときは拒否でも許可でも、観測のログ `relay-request-parent` を 1 行出す（`:1019-1048`、`:1067`）。worktree の不在（`RELAY_WORKTREE_NOT_FOUND`、`judgeRelayCreation` が `ok:false` を返す `:889-899`）ではログの前に戻るので出ない（`:1064-1065`）。ログは投げない。判定・行・hops・system line は変えない | Issue の B4（観測のログが S2 のコミット・ロールバックを左右しない位置）の前提が一部進んだ: ログは投げないので、S2 を戻す原因にならない。S2 の中では I10 で集める。戻したときにこの行を残すかは §8.3 U5 |
| Z7 | #4775 PR2（#4785 `093071623`）・#4610（#4773 `93232b95d`） | `send --model` が停止中の OpenCode V2 の新しい起動に効く（`src/lib/cli-tools/opencode-v2-model.ts`）。`defersAutoYes` は claude と opencode-v2 を後回しにしない（`src/cli/commands/send-action-support.ts:84-86`）。動いている会話への `--model` は 400 `model_refused`（`send/send-request.ts:133`）。brief の `decline` で止まっている instance へ送ると、route 自身の起動が開いた行を後継にして 1 回で届ける（`send/route.ts:570`） | §6.1 の `--model` と brief の軸の値（§6.1）。K2（`--model --auto-yes`）は opencode-v2 では起きない（後回しにしないので。読み） |
| Z8 | #4128（#4539 `fe1ca3599`） | `send.ts` の action は `send-*.ts`（`send-action-support.ts`・`send-auto-yes.ts`・`send-contract.ts`・`send-messages.ts`・`send-model-refusal.ts`・`send-roster.ts`・`send-validation.ts`・`send-write-policy.ts`）に分かれている | §1 の表の file:line を出し直した。分割は `d21e23870` の前で、第 3.1 版の表も分割の後の行だった。ずれはその後の #4534・#4535・#4775 による |

〔第 3.3 版〕develop `8bf4b20c4` との照合（claude-6、`enabler-4466-design-recheck.md` の 1 節）: `9714a0e68` 以後に src で変わったのは S3 の中（#4837 の打鍵の後の入力欄の読み、#4775 の OpenCode V2 の起動）と slash の一覧だけで、S0〜S2・I1〜I10・案 A の前提は崩れていない。名前・行番号・例の型の 4 か所（照合 P11・P12・P14・P15）をこの版で直した。PR0（`5cfb58d33`、#4816）・PR1a（#4543）・PR-D（`945542ba8`、#4815）はマージ済み（§7）

---

## 2. 不変条件

| # | 不変条件 | 守る場所 |
|---|---|---|
| **I1** | 方針（tool-policy・relay の規則 0・Auto-Yes の方針）で断られる操作は、どの組み合わせ・どの起点・どの割り込みでも、次のどれも残さない: タスクの行・名簿の行・ロールの設定・relay の行と transcript の system line・mem の項目・incarnation の行・環境の基準のファイル・grant・ポーラー・プロセスの起動・打鍵。CLI は exit 33 で終わり、stderr の 1 行目は理由、stdout は空 | §4.2 S2・S3 の頭 |
| **I2** | 判定した値でそのまま実行する。宛先（instance と tool）・relay の両端・起点は、S2 で 1 回だけ決める。S3 はそれを読み直さず、持ち回る。〔第 3.3 版〕S3 は #4534 の送信の柵を、S2 で決めた三つ組で開いた ticket の中で通す（U7）。柵の確かめは断るだけで、打つ先を変えない | §4.2・§4.4 |
| **I2a** | **送信の宛先にあたる relay の端（`to`）の規則 0 と、打鍵の方針は、「実際に打つ tool」1 つで判定する**。その tool は S2 で決めた送信の tool で、名簿から解決し直した値ではない。名簿に無い ad-hoc の instance に `--agent` を付けた送信でも同じ。返信先の端（`from`）は、名簿にある既存のセッションなので、名簿から解決した tool で判定する（確かめ N1） | §4.2 (b)、§6.1 |
| **I3** | S2 の中に `await` を置かない。方針の最後の判定と、すべての行の書き込みは、同じ同期の区間（better-sqlite3 の `IMMEDIATE` トランザクション）で行う | §4.2 |
| **I3a** | **S2 の中のすべての拒否は、型付きの例外を投げてトランザクションを戻す**。方針・非方針を問わない。対象は次のとおり。route はトランザクションの外で、それを HTTP の応答へ写す（レビュー A P1-1）:<br>- `openRelay` の `ok:false`（〔第 3.3 版 r2〕(c2) は `openRelay` を呼ばないので、(c2) の relay の書き込みの口が値で断った場合と読む。§4.2 (c2)）<br>- mem の拒否<br>- 名簿の検査<br>- 宛先の食い違い<br>- Auto-Yes の shutdown | §4.2 |
| **I3b** | (c) の書き込みの関数が断りうることは、すべて (b) で、(c) と**同じ解決の関数・同じ DB の状態**を使って先に判定する（§4.2 の順: 名簿・ロールの DB の書き込み → (b) → 残りの書き込み）。(c) の中の判定は、二重の守り（I3a の例外）として残す。**端の解決の失敗は値で返す関数（`resolveRelaySessionStrict`。PR1a 時点では新しく作らず #4498 の `tryResolveRelaySession` を使う、§4.2 (b)2 の注）で受け、S2 では断る**（fallback の tool で判定しない。fail-closed） | §4.2 |
| **I3c** | S2 は、方針の入力（宛先の tool・relay の両端の tool・既定・名簿・起点・申告）を、すべてトランザクションの中で DB と env から読み直す。S1 の値は、比べることにしか使わない。これが割り込み（S1・S2 の間の変化）への守りの根拠で、await の数に依存しない（レビュー A P2-2） | §4.2 (a)(b) |
| I4 | 事前の照会（`GET …/tool-policy`）を、判定の代わりに使わない。照会の API は残す。CLI は呼ばない | §4.1 |
| I5 | 新しい要求を使わない呼び手（画面・`ask`・`respond`・`/terminal`・古い CLI）は、今の振る舞いのまま。今の個々の書き込みの API の判定（#4449）も外さない | §4.5 |
| I6 | 確定の後に起きる失敗は、方針の拒否ではない。S3 は try/finally で包み、送ったかどうか不明を含めて必ず S4 を通す。S4 は 1 トランザクションで今の失敗の約束を行う（タスクは `failed`、relay は取り消し〔第 3.3 版で下の注に置き換えた〕、送っていなければ grant を戻し、note を閉じる）。確定の後に方針の判定をし直さない（I2）。〔第 3.2 版の注（Z2）〕「送っていなければ」は #4535 に合わせて証明つきの `not_sent` と読む。〔第 3.3 版〕PM の決定 12-17（Z2=(a)）で確定し、relay の取り消しも同じ基準にした: S4 は `sendOutcome` を 1 回だけ決め、タスクはいつも `failed`、relay・grant・note は `not_sent` のときだけ戻す。`unknown` では relay を `unknown`（保留の理由 `sendUnknown`）に置き、grant と note は残す（§4.2 S4） | §4.4 |
| I7 | 新しい CLI と古いサーバーの組み合わせで、黙って柵を弱めない。能力の確認に失敗したら断る。新しい route の失敗の応答（404・5xx を含む）で、古い経路へ切り替えない。**端末以外の起点（`session`・`agent`・`schedule`・`unknown`）は、H3 の答えにかかわらず古い経路を使わない**（確かめ N4）。H3 は端末の起点の扱いだけを伺う | §4.6 |
| I10 | S2 の中で起きる DB の外の副作用（WebSocket の配信・ログ）は、コミットの後へ回す。S2 の中では集めるだけで、戻したら捨てる（確かめ N2）。〔第 3.3 版 r2〕例外は 1 つだけ: U5 の `relay-request-parent` の 1 行は、戻しても捨てず、トランザクションが閉じた後に `send-operation-rolled-back` より前に出す（PM 12-17、§4.2 (d)）。S2 の中で呼ぶ関数がその場でログを出すなら、ログを出さない口に分けて呼ぶ（§4.2 (a) の relay の端の読み） | §4.2 (c)(d) |
| I8 | 方針の判定は今の関数（`decideToolPolicy`・`decideRelayCreation`・Auto-Yes の方針）を使う。判定の表は変えない。#4420 の往復の数の読み（〔第 3.3 版〕照合 P11: 今は `countRecentReplyRounds(db, from, now)`、`src/lib/relay/relay-service.ts:807`。`session_relays` の 1 つの同期の COUNT（`:766-769`）で、`judgeRelayCreation` が `:904` で読み、`replyRounds: rounds.count`（`:935`）として `decideRelayCreation` に渡す。規則は `relay-policy.ts:236`・`:307-308`。第 3.2 版までの `readRelaySessionRounds`・`relay_session_rounds` という名前の関数・表は src に無い）は、S2 の中でそのまま呼べる | §4.2 |
| I9 | 拒否の優先順位を今と同じに保つ。方針の拒否（exit 33）は、非方針の拒否（所有・ロールの条件・モデル・契約の不正）より先に返す（レビュー A P3-1） | §4.2 S0 |

**I1 の範囲の外（明記する）**:
- 確定の後、配送の段で relay が方針に断られる場合（返信先の tool が確定の後に antigravity へ変わった）。relay の pump が配送の時に取り消す（#4456 (5)）
- 方針ではない理由での、確定の後の失敗。I6 で扱う
- **新しい CLI と古いサーバーの組み合わせ**で、古い経路を使う場合（§4.6。人の答えによる）。古い CLI と新しいサーバーでも、古い CLI は今の別々の要求を使うので K1・K2 が残る（docs に書く。レビュー B P2-2）
- 同じ操作の打ち直し（応答を待つあいだに CLI をもう一度打つ）。1 回目の S3 と並んで 2 回目が S2 を通り、二重に書き・打ちうる。今も同じ。冪等は PR3（§7、レビュー A P3-4）
- プロセスが S2 のコミットの後・S4 の前に落ちたときの残り。今も CLI の途中の停止で同じ形が残る。詳しくは §4.4

---

## 3. 案の比較（PM の範囲の判断。推奨で決める）

| | 案 A（推奨）: 1 要求の操作 API | 案 B: 取り消しの確定点（仮の行） | 案 C: CLI の取り消しを強める |
|---|---|---|---|
| 中身 | CLI は 1 つの要求で操作の全部を送る。サーバーが読み・判定・確定・実行の順で処理する | 各書き込みを `staged` で作り、最後に全部を判定して上げるか消す。放置は期限で掃除 | 各段の失敗で CLI が取り消す経路を足す |
| I1 の守り方 | 確定の区間の中の判定と、例外による巻き戻し（構造で守る） | 仮の行を誰も読まないこと（約束で守る） | 取り消しが走ること（CLI の停止で破れる） |
| 推測の残り | 無し | 「仮を読む経路」の網羅。漏れは fail-open | CLI が最後まで走ること |
| DB の変更 | 無し | 5 種類の表に状態の列、掃除の印 | 無し |
| 実装の大きさ（見立て） | 中〜大 | 大 | 小に見えるが、同じ種類が続く |

**案 B を捨てた理由**:
- 仮の行が一時的にでも DB に入る
- 名簿の解決・relay の pump・tasks の一覧・brief・画面・Auto-Yes のポーラーのすべてが「仮を無視する」を守る必要がある。漏れは試験で見つけにくい（#4419・#4430 と同じ形の弱さ）

**案 C を捨てた理由**: 今の形で 3 回出た種類で、PM の不変条件（3 回目は設計し直し）に当たる。

---

## 4. 案 A の設計

### 4.1 要求の形

`POST /api/worktrees/:id/send-operation`

```jsonc
{
  "message": "…",                          // 打つ本文（--contract なら省略。サーバーが契約から作る）
  "target": { "instanceId": "codex-2", "agent": "codex" },   // 名指し。両方省略なら既定
  "origin": "terminal", "originEvidence": "…",               // 今の /send と同じ
  "contract": { "path": ".commandmate/tasks/x.yaml" },       // サーバーが loadTaskContract で読む（今の POST /tasks の contractPath と同じ）
  "register": { "alias": null },           // --register
  "role": { … },                           // --role / --no-role / 条件（今の /send の role の欄と同じ）
  "replyTo": { "worktreeId": "…", "instanceId": "…", "allowRelayChain": false },
  "autoYes": { "durationMs": 3600000, "timing": "before-send" | "after-send", "onlyIfOff": true,
               "answerMode": "recommended", "stopPattern": null },
  "note": { "text": "…", "author": { "worktreeId": "…", "instanceId": "…" } },  // 書き手は CLI が whoami で解決（今と同じ）。サーバーは推測しない
  "model": "…", "newConversation": false,
  "brief": "skip" | "force" | "decline", "briefDetail": "short" | "full", "briefBoundary": "…",  // 今の /send の欄
  "expect": { "rosterRevision": "…" }     // 任意。CLI が読んだ名簿の版。〔第 3.3 版〕文字列（`computeRosterRevision` のハッシュ、`src/lib/agent-roles/management.ts:111`。照合 P15）
}
```

- `message` と `contract` の両方があれば 400 `invalid_request`（exit 2）で、何もしない。契約の送信の本文は、今と同じくサーバーが契約から作るもの（`composeContractMessage`、`tasks/route.ts:240`）だけ（確かめ N3）
- **契約の中身は受けない**。今と同じく、サーバーが S1 で worktree の中のパスを `loadTaskContract` で読み、検証する（`tasks/route.ts:117-150`。パスの検証と信頼の境界は今のまま。レビュー B P1-1）
- `target` の欄を持つ理由: 今の `/send` は「宛先の欄なし」（#4116）で、既定の解決をサーバーに任せている。新しい route は、その操作で S2 が決める宛先の出発点として、CLI が名指したものだけを受ける。名指しが無ければ、今と同じく既定（S2 で解決）。`/send` の約束は変えない（レビュー B P3-3）
- 能力の名前は `send-operation-v1`。欄を足すだけの変更は同じ版のまま。意味の変わる変更は `v2` を足す（`v1` は残す）（レビュー B P3-1）
- 応答（成功）: `{ ok: true, target, taskId?, relayId?, grant?, registered?, noteItemId?, sent: { … 今の /send の応答（brief を含む）… } }`
  - **PM 決定 11-21（§8.3 の U1）。PR0 の表が置いた形**: 成功の応答にも `policy` を載せる。`policy.target.tool`（実際に打つ tool。I2a）と、relay があれば `policy.relay.from` / `policy.relay.to`（規則 0 がそれぞれの端を判定した tool）。§6.1 の ad-hoc の `--agent codex` の対照が「`to` を名簿の既定で判定した」と「打つ tool で判定した」を見分けるのに要る
  - `operationId` は出さない（使い道が無い。レビュー B P3-2）
- 応答（拒否）: §5.1 の表

### 4.2 サーバーの段

| 段 | すること | await | 書き込み |
|---|---|---|---|
| S0 検査と早い判定 | 本文の形・値の検査（今の `send-request.ts` を共有）。**DB と env だけを読む早い判定**: 宛先の解決と方針の判定を 1 回行い、方針の拒否ならここで 409 を返す。結果は捨て、S2 で判定し直す（I9） | 無し | 無し |
| S1 読み | 次を、**読みだけの関数**で行う。incarnation の作成など、読みの関数の中の書き込みは S2 へ移す（レビュー A P2-5）:<br>1. 宛先の候補の解決<br>2. relay の両端の候補の解決<br>3. 契約の読み込みと検証（`loadTaskContract`）<br>4. 環境の基準の採取（`captureEnvSnapshot`。メモリに持つだけで、ファイルに書かない）<br>5. mem の note の対象の解決（読みだけの版）<br>6. ロールの条件の読み（`runningRoleProblem`・`contractRoleWarning`）<br>7. モデルの検査（`isRunning`）<br>8. セッションの所有の確認 | 有り | 無し |
| **S2 確定** | **1 つの `db.transaction(…).immediate()`**（レビュー A P3-2）。次の (a)〜(e) | **無し** | 全部ここ |
| S3 実行 | try/finally で包む。中身は次の順:<br>1. 集めておいた配信・ログを出す（I10）<br>2. 環境の基準のファイルを書く（タスクがあれば。失敗は今と同じく warn）<br>〔第 3.3 版〕2b. #4534 の送信の柵の ticket を開く（U7）。開く値は S2 で決めた三つ組（`routeSendTicketInit(db, { worktreeId, instanceId, cliToolId: S2 の tool, resolvedBy: S2 の値 })`）で、解決し直さない。下の 3〜5 は `ticket.run` の中で行う（今の `/send` と同じ形、`send/route.ts:567`・`:581`・`:637`）。柵が断れば S4 へ（§4.4）<br>〔第 3.3 版 r2〕**ticket を閉じる責任**（U7 の手順の続き。codex r1 P1-2）: ticket は route の 1 か所が持ち、S3 と S4 を包む外側の `try { … } finally { ticket?.close() }` で必ず 1 回閉じる（今の `/send` と同じ形、`send/route.ts:567-569` で開き `:751-753` の finally で閉じる）。閉じるのは、正常に終わったとき、S4 へ回る早い return（柵の拒否・打鍵の前の中断・起動の失敗・予約の失敗）、例外（S4 自身が投げたときを含む）のどれでも同じ。順は「S4 → close」で、S4 が使う ticket の旗と拒否（`bodyStarted`・`dispatchUnknown`・`refusal`）は S4 の中で読む。`close()` は冪等（`src/lib/session/terminal-fence.ts:403`・`:440-444`）。閉じないと、セッション名ごとの開いた数（`openByName`、`:406-410`・`:436`）が残り、同じセッションへ ticket 無しで入る既存の送信（画面の `/terminal` など）が、この操作が終わった後も `unticketed` で断られ続ける（`:519-520`）。`openSendTicket` 自身が投げたとき（`no-name`、`:418-422`。数える前に投げる）は閉じるものが無く、何も打っていないので S4 は `not_sent` で通る<br>3. 起動（必要なら）<br>4. **打鍵の直前**（`sendUserMessage` の入力の境目）で、要求の中断（`request.signal.aborted`）を見る。中断なら not_sent として S4 へ（確かめ N5。起動の長い await の後に確かめる）<br>5. 打鍵<br>6. 送信の記録（今の `sendUserMessage` の流れ。宛先は S2 の値）<br>7. タスクを `running` にする<br>8. ロールなしの `--register` の名簿の登録（今と同じく送れた後だけ。方針は S2 で判定済み。§5.1 C13）<br>9. `after-send` の grant を有効にする | 有り | 送信の記録・ロールなしの登録 |
| S4 失敗の記録 | S3 の finally で、成功でなければ必ず通る。〔第 3.3 版〕頭で `sendOutcome`（#4535 の 3 値）を **1 回だけ**決め、同じ値で次の 4 つと応答の `sendOutcome` を決める（Z2=(a)、PM 12-17。〔第 3.3 版 r2〕決める順は下の「読む順」①〜③）。1 つのトランザクションで次を行う:<br>1. タスクを `failed` にする（どの値でも）<br>2. `not_sent` なら relay の台帳を `failed` に決めて（`finishSettled`）から取り消す（〔第 3.3 版 r1〕この順。`settleRelaySendState` の WHERE は `state IN (open)` で〔`src/lib/db/relay-bind-db.ts:441-442`〕、先に取り消すと UPDATE が 0 行になり `settled: false` になる〔`relay-bind.ts:353`〕。今の `/send` も settle〔route〕→ 取り消し〔CLI の後の要求〕の順）。`unknown` なら取り消さず、relay の送信の状態を `unknown`（保留の理由 `sendUnknown`）に置く（今の route の台帳と同じ、`src/lib/relay/relay-bind.ts:415-432`）<br>3. `not_sent` なら grant を戻す（`unknown` では残す）<br>4. `not_sent` なら note を閉じる（`unknown` では残す）<br>`sendOutcome` の決め方は今の `/send` と同じ: 送信の service の答えと relay の台帳の答え（`RelaySendBinding.finishSettled`、`relay-bind.ts:346`）の弱い方（`send/route.ts:216-221` の `weakerSendOutcome`）。`not_sent` は打っていない証明（自分の ticket の `bodyStarted`・`dispatchUnknown` がどちらも立っていない柵の拒否〔`send-fence-outcome.ts:74`・`:144-145`〕・打鍵の境目の前の停止・service の `not-sent` の記録）があるときだけ。relay の無い送信（`--reply-to` 無し）では台帳が無く、service の答えだけで決まる（`weakerSendOutcome` は片側が無ければもう片側を返す、`send/send-preflight-outcome.ts:50-58`）。今の CLI の後始末（`src/cli/commands/message-dispatch.ts:125-133`・`:344-352`）と同じ振る舞いで、道によって後始末が違わないようにする<br>〔第 3.3 版 r2〕**読む順**（codex r1 P1-3。上の「頭で 1 回だけ決める」と 2 の「台帳を `failed` に決めてから取り消す」は、この順で行う。今の `/send` の `send/route.ts:195-228` と同じ順）:<br>① service の側の答えを決める: 柵の拒否なら自分の ticket の旗から（`fenceSendOutcome`、`send-fence-outcome.ts:73-75`・`:143-146`）、service の試行の記録があればその値、どちらも無く打鍵の境目の前で止まった（起動の失敗・中断・予約の失敗）なら `not_sent`（今の `preflightSendOutcome` の規則、`send/send-preflight-outcome.ts:38-48`）<br>② 予約（`RelaySendBinding`）があれば、`binding.finishSettled(…)` を **1 回だけ**呼ぶ。入力は今の `/send` と同じ（送れた記録があれば `{ kind: 'sent', … }`、無ければ `{ kind: 'failed', attempt }`、`send/route.ts:216-220`）。`finishSettled` は台帳を読むだけの関数ではなく、試行の事実からその場で判定して台帳を UPDATE する（`not_sent` なら `failed`、打ったかもしれなければ `unknown`＋保留の理由、`src/lib/relay/relay-bind.ts:346-361`・`:364-437`）。2 回呼ばない。① の値だけで台帳を書かない（① が `not_sent` でも、OpenCode の HTTP の dispatch が不明なら台帳は `unknown` を返す、`:366-387`）<br>③ `sendOutcome` = `weakerSendOutcome(①, ②.outcome)`（`send/send-preflight-outcome.ts:55-58`。食い違えば `unknown`）。予約が無ければ ① のまま<br>④ ③ の値だけで 1〜4 を分ける。relay を取り消す（`cancelRelay`、`src/lib/db/relay-db.ts:403-417`）のは ③ が `not_sent` のときだけで、② の後に呼ぶ（2 の順）。③ が `unknown` なら取り消さない（台帳は ② が書いた値のまま）。② の `settled: false`（台帳が書けなかった・relay が既に閉じていた）は ③ を変えない（事実は試行で決まる、`relay-bind.ts:341-345`）<br>⑤ **予約が取れなかった relay の後始末**（§9 の 7 で予約を S3 の頭に置く場合だけ。S2 (c2) に置くなら、予約の拒否は S2 の拒否で、relay の行ごと戻る、I3a）: relay の行は S2 でこの操作が開いたもので、予約が無いので `finishSettled` は呼べない（`binding` が無い）。予約は ticket・起動・打鍵の前なので何も打っておらず、① は `not_sent`。S4 は台帳を書かずに `cancelRelay` で取り消し（予約が無いので送信の状態は `awaiting` のまま、`state` だけが `cancelled`）、タスクを `failed`、grant を戻し、note を閉じる。応答は予約の拒否の status・code（今の `/send` と同じ値、`relay-bind.ts:163-193`。新しい code は足さない）に `sendOutcome: 'not_sent'` と C12 の欄を載せる。ただし `RELAY_BIND_CONFLICT` は、今の `/send` で `unknown` と読む値（`send-preflight-outcome.ts:44`）。〔第 3.3 版 r3〕r2 の「S2 で開いたばかりの relay には起きない」は誤りで、消した（確かめ `check-4466-v33-r2.md` N1）: この code は、別の写しが予約を持つときだけでなく、relay が既に閉じている（`state` が `pending` でない）ときと期限が切れたときにも返る（`src/lib/db/relay-bind-db.ts:352-358`）。新しい route では relay の id を S2 で作り応答で初めて返すので、別の写しが予約を奪う形は無い（読み）。このためこの code は「**S2 のコミットから S3 の頭の予約までに relay が閉じた（または期限が切れた）**」を意味する。その間に閉じうる道（取り消し・掃除の類）がどれかは未確認。扱いは今と同じく `unknown` とし、取り消さない（新しい code は足さない）。何も打っていないのに grant と note が残るのは、この組の限界で、S2 (c2) に予約を置けば起きない（§9 の 7）<br>〔第 3.2 版の注（Z2）。第 3.3 版で上に置き換えた〕「送っていなければ」は、証明つきの `not_sent` のとき（#4535。§1.2 Z2）。relay の取り消しは第 3.1 版の決定のまま、としていた<br>S2 で書いた名簿の登録（ロールあり）とロールの設定は残す（今の CLI と同じ。§8 の PM の決定）。ロールなしの登録は S3 の送れた後だけなので、失敗では書かれない<br>失敗の応答には `taskId`・`relayId`・`roleSettings`・`sendOutcome` を載せる（§5.1 C12）。`sendOutcome` は #4535 の 3 値（`sent`・`not_sent`・`unknown`）で、`not_sent` は打っていない証明があるときだけ | 無し | 失敗の記録 |

**S2 の中身（順に）**:
- **(a) 宛先の読み直し（I3c）**:
  - 宛先・relay の両端を、トランザクションの中で DB から解決し直す
  - S1 の候補と、`expect.rosterRevision`（あれば）と比べる
  - 〔第 3.2 版〕比べた結果を 2 つに分ける:
    - **宛先・relay の両端が S1 の候補と違う**（宛先の食い違い）: 型付きの例外を投げる。route はそれを 409 `SEND_TARGET_CHANGED`（`sendOutcome: 'not_sent'`。S3 の前なので何も打っていない）へ写し、CLI は exit 34（`SendTargetExitCode.CHANGED`）で終わる（人の答え 12-10、§8.1 H1。第 3.1 版の例外の名前 `OperationTargetChanged` と code `OPERATION_TARGET_CHANGED` は使わない）。本文の `reason`・`target`・`current`・`requestId` の値は §8.3 U4
      - 〔第 3.3 版〕U4=(a)（PM 12-17）。本文は今の柵と同じ形 `{ error, code, reason, target, current, requestId, sendOutcome }`（`send-fence-outcome.ts:182-207`）で、新しい値・欄は足さない:
        - `reason` は今のサーバーの 5 値（`FenceRefusalReason`、`src/lib/session/terminal-fence.ts:38`）だけ。`other` は画面が知らない値を受けたときの読み（`send-refusal-notice.ts:71-82`）で、サーバーは出さない
        - 〔第 3.3 版 r2〕**34 の規則**（codex r1 P1-1。§8.3 の U4 の決定欄はここを指す。下の 1・2 と `reason` の段はこの規則の中身）: **S2 (a) は、トランザクションの中で、(i) 送信の宛先か relay の端の worktree が無い、(ii) 送信の宛先を要求の元の options で strict に解決し直すと失敗するか、S1 の候補と `cliToolId`・`instanceId` が違う、(iii) `routeSendTicketInit(db, S1 の宛先).confirm()` が `null` でない、(iv) relay の端を読み直すと解決できないか、S1 が同じ読みで得た端の値と違うか、`roster` から外れた、のどれか 1 つでも当たれば宛先の食い違い（409 `SEND_TARGET_CHANGED`・`sendOutcome: 'not_sent'`・exit 34）とし、どれにも当たらなければ食い違いとしない。** 1 の比べと 2 の柵の判定は和で、どちらか一方だけでは足りない: 1 だけでは、`--agent` だけの要求（`instanceId` 無し）で S1 の後に worktree が消えても、元の options の解決は worktree を読まずに同じ `explicit` の組を返す（`src/lib/session/resolve-session-target.ts:141-148`）ので見逃す（(i)・(iii) が拾う）。2 だけでは既定・fallback の変化を見逃す（下の注。(ii) が拾う）
        - **判定（34 にするか）と `reason` を分ける**（〔第 3.3 版 r1〕確かめ M1 の処分、PM 12-17）。トランザクションの中で次の 2 つを読み、どちらかが食い違えば宛先の食い違いとする（〔第 3.3 版 r2〕上の 34 の規則の (ii)〜(iv)。(i) の worktree の不在は 2 の `confirm` の頭と同じ読み）:
          1. **読み直しの比べ**（〔第 3.3 版 r2〕r1 の「34 を決めるのはこちら」は消した。34 を決めるのは上の規則で、1 はその一部）: 送信の宛先を、要求の元の options（`instanceId`・`requestedCliTool`。S1 が解決に使ったもの）で `resolveSessionTargetStrict` に解決し直し、S1 の候補と `cliToolId`・`instanceId` を比べる。strict の解決が衝突で失敗したときも食い違い。relay の端は `tryResolveRelayDeliveryTarget` で読み直し、S1 が同じ関数で読んだ端の値と比べる（打つ tool とは比べない。打つ tool での判定は (b) の I2a）（〔第 3.3 版 r2〕S2 では、同じ読みをログを出さない口で行う。下の「S2 の relay の端の読み」）
          2. **柵の判定**: `routeSendTicketInit(db, S1 の宛先).confirm()`（`src/lib/session/send-target-names.ts:55-75`）と、relay の端は `relaySendTicketInit` の `confirm`（`:81-`）（〔第 3.3 版 r2〕relay の端は `relaySendTicketInit(…).confirm()` を呼ばず、同じ比べ〔`:92-98`: worktree の不在 → `worktree-gone`、解決できない → `target-gone`、instance・tool の違い → `tool-changed`、`roster` から外れた → `target-gone`〕を、ログを出さない読みの結果に当てる。`confirm` は中でログを出す `tryResolveRelayDeliveryTarget` を呼ぶため、`:93`）
          - 柵の `confirm` だけでは既定の変化を見つけない。`--instance` の無い送信は S1 で `worktree-default`（`instanceId` は tool の名前）に解決され、`routeSendTicketInit` は id を tool の名前で補う（`send-target-names.ts:60`）。strict の解決は「tool の名前の id ＋ 同じ tool」を `explicit` で通し、既定を読まない（`resolve-session-target.ts:176-190`）ので、既定が変わっても `null` を返す。S1 が `fallback` で解決したとき（`:220-224`）も同じ。比べを `confirm` に置き換えると、§6.3 の変異「S2 (a) の比較を外す」と同じ穴が開く（確かめ `check-4466-v33.md` M1、再現 `repro-4466-v33-m1.md`）
        - **`reason`** は、調べる順（worktree の不在 `worktree-gone` → 送信の宛先 → relay の端）で最初に `confirm` が返した値（〔第 3.3 版 r2〕34 の規則の (i)〜(iv) のどれで当たっても、この順で 1 つに決める。規則に当たって `confirm` がどれも `null` のときは (ii) の場合だけで、下の `tool-changed`）。送信の宛先で `confirm` が `null` なのに比べが食い違うとき（worktree の既定・fallback の変化）は `tool-changed`（strict の解決の衝突を `tool-changed` と読む `send-target-names.ts:70` と同じ語。5 値の外の値は出さない）
        - `target` は S1 の送信の宛先の三つ組（送ろうとした先）。**`current`** は 1 の読み直しの結果（`{ cliToolId, resolvedBy }`、解決できなければ null）。今の柵の答えの `currentSendTarget`（`src/app/api/worktrees/[id]/send/send-target-changed-answer.ts:34`。instanceId を tool の名前で補って読む）は使い回さない。使い回すと、既定の変化で `current` が `target` と同じ値になる。relay の端だけが違うときも、`target`・`current` は送信の宛先のまま（端の欄は足さない。限界は §5.1 C3）
        - 柵（S3）の `confirm` は直さない。柵は I2（S2 の値を持ち回る）で既定の変化を見ないのが正しく、直すと今の `/send` の振る舞いが変わる。S2 (a) の役割は I3c の読み直しで、役割が違う
        - `requestId` は null（S2 に ticket は無い。型は既に `string | null`、`send-fence-outcome.ts:204`）
        - 値は S2 の比べで読んだものを型付きの例外に入れて運ぶ。route は戻した後に読み直さない
        - 〔第 3.3 版 r2〕**S2 の relay の端の読み**（codex r1 P2-3、I10）: 今の relay の端の resolver は、読みの失敗をその場でログに出す。`tryResolveRelayDeliveryTarget` は `fallback` で `relay-session-resolve-fallback`、読みの例外で `relay-session-resolve-failed`（`src/lib/relay/relay-session-ref.ts:119-126`・`:137-145`）。`tryResolveRelaySession` はそれを包み、(b) の `judgeRelayCreation` が使う `resolveRelayEndpointTool` は例外で `relay-endpoint-tool-unreadable` を出す（`:167-185`）。S2 の中でこれらをそのまま呼ぶと、I10 の「S2 では集める」に反する。PR1b は次の形にする:
          1. 読みの本体を、結果と診断（`fallback`・読みの例外の文）を値で返す関数に分ける。今の 3 つの関数はそれを包み、今と同じ語・同じ欄でログを出す（配送・柵・既存の `POST /api/relays` の振る舞いとログは変えない、I5）
          2. S2 の中の relay の端の読みは、(a) の比べも (b) の `from`・`to` の解決も、分けた関数だけを使う。`relaySendTicketInit(…).confirm()` と包んだ 3 つの関数は、S2 の中で呼ばない
          3. 診断は I10 どおり S2 の中で集める。コミットしたら、トランザクションの後に今と同じ語で出す。戻したら捨て、`send-operation-rolled-back` の 1 行の拒否の要約（段・端）に、どの読みで失敗したか（`fallback`・読みの例外）を載せる
          4. 送信の宛先の読み（`resolveSessionTargetStrict`・`routeSendTicketInit` の `confirm`）は、ログを出さない（`send-target-names.ts` も `resolve-session-target.ts` も logger を使わない）ので、そのまま S2 で呼べる
    - 〔第 3.3 版〕**宛先の食い違いと名簿の版の食い違いが同時のとき**は、宛先（34）を先に判定して返す（U4、PM 12-17）。宛先が変われば名簿の版もほぼ必ず変わるので、名簿の版を先にすると 34 がほとんど出なくなる。どちらも「何も書いていない・再送してよい」で、安全の差は無い
    - **名簿の版（`expect.rosterRevision`）だけが違う**: 今までどおり 409 `roster_changed`、CLI は exit 31（`RoleExitCode.CONFLICT`）。今の `send --register --role` が読んだ名簿の版を `expectedRosterRevision` で送り、食い違えば 31 で終わる形（`src/cli/commands/send-roster.ts:154`・`:166`・`:194`、〔第 3.3 版〕CLI の写しは `src/cli/utils/role-failure.ts:48`・`:56-81`、`src/cli/types/index.ts:714`）を変えない（§5.1 C3b）。これも例外でトランザクションを戻す（I3a）
      - 〔第 3.3 版〕応答の形（照合 P16=(a)、PM 12-17）: 今の `/send` と同じ送信の系統の形 `{ error: 文, code: 'roster_changed', roleSettings: { saved: false, stored }, sendOutcome: 'not_sent' }`（`src/app/api/worktrees/[id]/send/send-role.ts:88-104`・`:153`）。`roleSettings` は必ず載せる。送信の系統の形は `roleSettings` か `ROLE_` で始まる code があるときだけ名簿の拒否と読まれ、無いと CLI は 31 にしない（`role-failure.ts:68-70`）。〔第 3.3 版 r2〕この説明は `roster_changed` に限る（codex r1 P3-1）: CLI の読みの条件は「`roleSettings` がある、または code が `ROLE_` か `SESSION_LAUNCH_ROLE` で始まる」で（`role-failure.ts:68`）、`SESSION_LAUNCH_ROLE_MISMATCH` は `roleSettings` が無くても読まれる（`:52`、exit 32）。`roster_changed` はどちらの接頭辞にも当たらないので、`roleSettings` が無いと 31 にならない（`:48`・`:68-70`、`src/cli/types/index.ts:714`）。`stored` は戻す前に S2 で読んだ値を運ぶ。管理の route の形（`error` に code、`route-errors.ts:25-29`）と、大文字の `ROSTER_CHANGED`（`PATCH /api/worktrees/:id` のもの、`api-client-errors.ts:193-198`）は使わない
- **(c1) 名簿とロールの書き込み（DB だけ）**: ロールありの名簿の行（`--register --role`）→ ロールの設定。(b) が (c2) と同じ DB の状態を見るために、先に書く。断るときは例外で戻るので、行は残らない（I3a）。DB の外の副作用は無い
- **(b) 判定（I3b）**: (c1) の後の DB の状態で、次を全部判定する。どれか 1 つで断るなら、型付きの例外を投げる
  - **判定の順（PM 決定 11-21、§8.3 の U2）**: 下の 2（relay の作成）を 1（宛先への送信の方針）より先に判定する。両方が断るときは relay の拒否（`RELAY_TOOL_POLICY_DENIED`）を返す（今の書き込みの API の判定 `findWriteToolPolicyRefusal` と同じ順・同じ code）。番号は下の参照（「1 の実際に打つ tool」など）のために残し、判定の集合は変えない
  1. 宛先への送信の方針: `decideToolPolicy`。tool は (a) で決めた**実際に打つ tool**。起点は本文、申告は env
  2. relay の作成: `decideRelayCreation` を、(c2) の `openRelay` と同じ関数・同じ入力で呼ぶ（〔第 3.3 版 r2〕(c2) は `openRelay` を呼ばず `recordOpenedRelay` 系の口を使うので、「(c2) が書く relay と同じ入力」と読む。判定は `judgeRelayCreation` の判定と同じ関数で、ログはその場で出さず observation を持ち回る。§4.2 (c2)・(d) の U5）。入力の決め方:
     - `to`（送信の宛先の端）の tool は、**1 の実際に打つ tool をそのまま渡す**（I2a）。名簿から解決し直さない
     - 〔履歴: 第 3.1 版の案。PR1a 時点の形は下の注〕`from`（返信先の端）の tool は、新しい関数 `resolveRelaySessionStrict(db, endpoint)` で解決する。この関数は、解決の失敗を `{ ok: false, reason }` の値で返し、例外を中で受けて fallback を返すことはしない
     - `resolveRelaySessionStrict` が失敗を返したら断る（I3b。`FALLBACK_CLI_TOOL` で判定しない）
     - 〔履歴: 第 3.1 版の案。既存の作成が fallback で判定するという前提は、#4496 で当たらなくなった〕strict を使うのは新しい route の S2 だけ。既存の `POST /api/relays` の `openRelay` は、今の fallback のまま変えない（I5、確かめ V3-2。`openRelay` は strict を使う口を引数で選ぶ）
     - 〔履歴: 第 3.1 版の案。配送は #4498 で `tryResolveRelayDeliveryTarget` に移った〕今の `resolveRelaySession`（`relay-session-ref.ts:58-85`、fallback つき）は配送（`relay-delivery.ts`）のために残す。中身は strict の版を包むだけにする
     - **PR1a 時点の今**（PR1a r1 で条件ごとに直した）: 上の履歴の 3 行の前提（既存の `openRelay` は fallback で判定し、配送も fallback を使う）は古い。条件ごとの今の扱いは §1 の注のとおり: 既存の作成は、読みの例外を `null`（すべての tool の候補）として規則 0 で判定し、既定の申告（`personal`）では 409 `RELAY_TOOL_POLICY_DENIED` で断る（`api-key`・`enterprise` では断らない）。共有の resolver の `resolvedBy: 'fallback'` には、作成の側はその tool で判定する。配送（#4498）はどちらの場合も `null` で保留する。`resolveRelaySessionStrict` は新しく作らず、#4498 の `tryResolveRelaySession`／`tryResolveRelayDeliveryTarget` を使う（同じ役割の関数を 2 つ作らない）。新しい route の S2 は、その `null`（例外・`resolvedBy: 'fallback'`）を例外に変えて 503 `RELAY_ENDPOINT_UNRESOLVED`（C15）で断る。既存の `POST /api/relays` は変えない（I5）。`/send` の束ねた relay の判定（`findBoundRelayToolPolicyRefusal`、#4496）が打鍵の前にもう一度判定する
     - #4420 の `replyRounds` も含む（〔第 3.3 版〕照合 P11: 今の読みは `countRecentReplyRounds`、`relay-service.ts:807`・`:904`・`:935`。同期の COUNT 1 つ。I8）
     - 結果: 名簿に無い ad-hoc の id ＋ `--agent antigravity` ＋ `--reply-to` は、`to` の tool が antigravity なので規則 0 で断られる（exit 33）。relay の行も system line も書かれない（N1）
  3. Auto-Yes: 方針、shutdown（`isAutoYesShutdownStarted()`）、`onlyIfOff`
     - `onlyIfOff` に当たったら、断らない。「既に on」として扱い、`after-send` に回す（今の CLI の扱い。〔第 3.3 版〕照合 P12: `send.ts:1363-1368` は v0.53.0 の番号。今は `src/cli/commands/send.ts:409`（`onlyIfOffFor`）・`:430`（`enableAutoYes`）・`:436`（`isAutoYesRace`）。`isAutoYesRace`（`send-action-support.ts:216-218`）は `onlyIfOff` で `AUTO_YES_ALREADY_ENABLED` のときだけ失敗にしない。レビュー A P2-3）
  4. 名簿の追加の検査（`validateAgentInstanceAddition`）
  5. ロールの設定の検査
  6. mem の note: mode・`alive()`・件数の上限（`limit_exceeded`）など、`createMemItem` の `storeFailure` になりうるもの（確かめ N2。(c2) の後ろで断られると、先の書き込みが戻ることは I3a で守られるが、ここで先に判定する）
- **(c2) 残りの書き込み**: incarnation（mem の書き手）→ タスク → relay（開く・予約する）→ mem の note の項目
  - 〔第 3.3 版 r1〕relay は `bind_mode='bound'` で開く（`recordOpenedRelay` の `input.bind === true`、`src/lib/relay/relay-service.ts:985`）。予約（`reserveRelaySend`）の条件が `bind_mode = 'bound'`・`state = 'pending'`・`send_state = 'awaiting'`・`to` が送信の宛先だから（`relay-bind-db.ts:316-318`）
  - 〔第 3.3 版 r1〕(c2) は `openRelay` を呼ばず、`recordOpenedRelay` 系の口（判定済みの両端を受け、配信・ログを集める口）を使う。`openRelay` を呼ぶと中で `relay-request-parent` の 2 行目がその場で出て（`relay-service.ts:1067`）、U5 の「1 操作に 1 行」と I10 に反する。下の行の「`openRelay` に口を足す」は第 3.2 版までの書き方で、この行に置き換えた
  - 〔第 3.2 版までの書き方〕`openRelay` には `{ toTool }`（(b) の 1 の tool）と、strict の解決を使う口を足す。内部の関数の口で、公開の API ではない
  - `writeRelaySystemLine` の WebSocket の配信（`relay-system-line.ts:86-90`。〔第 3.3 版〕今は `:87`）とログは、S2 の中では集めるだけにする（I10）。行そのもの（`chat_messages`）は同じトランザクションで書くので、戻れば残らない
  - (c2) の書き込みの関数が値で断った場合（`openRelay` の `ok:false`、mem の `MemOutcome` の拒否）は、その場で例外に変えて投げる（I3a。二重の守り）。〔第 3.3 版 r2〕`openRelay` の `ok:false` は第 3.2 版までの書き方で、今は (c2) の relay の書き込みの口（`recordOpenedRelay` 系）が値で断った場合と読む
- **(d)** トランザクションを閉じる。例外ならトランザクションは戻り、route はその例外を §5.1 の応答へ写す
  - 戻したときは、集めておいた配信とログを捨て、`send-operation-rolled-back` の 1 行だけを出す（I10、レビュー A P3-5）。〔第 3.3 版 r2〕「1 行だけ」は第 3.2 版までの書き方で、U5（PM 12-17、下の段）で置き換えた: 戻したときに出すのは、relay の判定まで届いた操作なら `relay-request-parent` の 1 行 → `send-operation-rolled-back` の 1 行、届かない操作なら `send-operation-rolled-back` の 1 行だけ。ほかの集めたログ・配信は捨てる（I10 の例外は U5 の 1 行だけ）
  - その 1 行に、拒否の要約を載せる: 拒否の code（例 `RELAY_TOOL_POLICY_DENIED`）・段（`target`・`relay`・`auto-yes`・`roster`・`mem`）・端（`from`・`to`）・判定した tool・起点。方針の拒否の監査の記録（`relay-tool-policy-denied` などで今残しているもの）が、戻しても消えないようにする（確かめ V3-N1）
  - 〔第 3.2 版〕Issue の B4（観測のログが S2 のコミット・ロールバックを左右しない位置）: #4492 PR1（#4671）で `openRelay` が規則の判定（verdict）の後に出す `relay-request-parent` の 1 行（`relay-service.ts:1067`。worktree の不在では出ない）は投げない（`:1019-1048`）ので、S2 を戻す原因にはならない。S2 の中では I10 どおり集める。戻したときにこの観測の行を捨てるか残すかは §8.3 U5
  - 〔第 3.3 版〕U5=(b')（PM 12-17）: S2 を戻しても `relay-request-parent` を出す。決まりは 2 つ:
    1. **1 操作に 1 行**。答えになった relay の判定の observation だけを出す。S0 の早い判定で relay の規則 0 が断ったら S0 の observation、S2 まで進んだら S2 の observation。S0 の判定は `judgeRelayCreation` を使い、`openRelay` は呼ばない（呼ぶとログが二重になる。`openRelay` が出す場所は `relay-service.ts:1063-1067`）。〔第 3.3 版 r1〕今の `logRequestParent`（`:1019`）は export されていないので、S0 と S2 の外（トランザクションが閉じた後）から observation を 1 行出す口を設ける。(c2) は `recordOpenedRelay` 系の口を使う（§4.2 (c2)）
    2. **出すのはトランザクションが閉じた後**（コミットでも戻しでも）。S2 の中では I10 どおり集めるだけ。戻したときの順は `relay-request-parent` → `send-operation-rolled-back`
    - 〔第 3.3 版 r2〕**観測口の形**（codex r1 P2-2）: S2 の relay の判定は、`openRelay` を通さず、判定と同じ関数（`judgeRelayCreation` の判定の部分）から observation を値で受けて、S2 の外へ運ぶ。トランザクションが閉じた後に、route がその 1 つを新しい口（今の `logRequestParent` と同じ語 `relay-request-parent`・同じ欄・投げない、`relay-service.ts:1019-1049`）で 1 行出す。§4.2 (b) 2 の「`openRelay` と同じ関数・同じ入力」と (c2) の「`openRelay` の `ok:false`」は、この口と `recordOpenedRelay` 系の口に置き換えて読む（どちらも〔第 3.3 版 r2〕の注）。既存の `POST /api/relays` の `openRelay` は、今どおり中で 1 行出す（`:1067`、I5）
    - 〔第 3.3 版 r2〕例: S2 の relay の判定は通り、その後の mem の検査（(b) 6）が断る要求。トランザクションは戻り、relay の行・system line・名簿の行は残らない。ログは `relay-request-parent` の 1 行（S2 の判定の observation）→ `send-operation-rolled-back` の 1 行（段 `mem`）の順に 2 行。§6.1 の「観測のログ（U5）」の行はこの形も持つ
    - 理由: 観測の行は判定の事実（その時の DB で親をどう読んだか）を書くもので、戻しても事実は変わらない。行は `enforced: false` で DB を変えず、投げない（`relay-service.ts:1019-1049`）。#4492 の集計は `relay-request-parent` の行を読むので、捨てると新しい道の拒否が集計から抜ける
    - 観測が読む表（〔第 3.3 版〕確かめた）: `findRequestParent`（`relay-service.ts:549`）は、`from` の tool を `resolveSessionTarget`（名簿の行と worktree の既定、`:441-443`）で、候補を `session_relays`（`listOpenRelaysTo`、`relay-db.ts:201`。`getRelayBinding`、`relay-bind-db.ts:273`）で、要求の行を `chat_messages` で読む。(b) の時点で戻りうる書き込みは (c1) の名簿とロールの行だけで、名簿の行は送信の宛先（`to`）のもの。`from` の読みに当たるのは `from` が登録する instance と同じ場合だけで、それは自分あての relay（`RELAY_SELF_TARGET`、`relay-policy.ts:274`）として断られる形。そのときの行は、戻す前のトランザクションの中の名簿で読んだ tool を書く（判定が見たものと同じ）
- **(e)** 同じ同期の流れで、await を挟まずに、grant を有効にする（`before-send` のとき）
  - (b) で shutdown と `onlyIfOff` を判定済みなので、(e) は失敗しない書き込みだけ
  - 失敗したとき（予期しない例外）は、S4 と同じ始末をして 500 を返す

**S3 が `/send` の処理を呼ぶときの扱い（レビュー B P2-4）**:
- 新しい route は、`/send` の段の関数（起動・打鍵・relay の予約・ask の予約）を、S2 で決めた宛先と判定を持ち回って呼ぶ
- その関数の中では方針の判定をし直さない（I2）
- `/send` の route 自身の判定（`send/route.ts:297`・`:361`〔第 3.1 版の番号。develop `9714a0e68` では方針の判定が `:439`、束ねた relay の規則 0 が `:458`〕）は、`/send` の route に残す（I5）。共通の関数は「判定済みの宛先」を受けるだけにする

**PR1a の到達点（PR1a r1）**: 既存の route の判定と書き込みを、同期の関数と読みだけの関数に分けた（`judgeRelayCreation`・`recordOpenedRelay`・`createTaskIfAllowed`・`createInstanceRole`・`armAutoYesGrant`・`saveSendRole`・`readMemActor` など。§7）。ただし S2 の中でそのまま呼べる形ではない:
- `recordOpenedRelay` と `armAutoYesGrant` は判定をせずに書く。判定（`judgeRelayCreation`、方針の判定 `findAutoYesToolPolicyRefusal`）の後でだけ呼ぶ
- `recordOpenedRelay` は system line の配信とログを中で出し、`armAutoYesGrant` はポーラーを中で始める。`judgeRelayCreation` は `from` を自分で解決し、`to` を名指しの tool と既定の両方で判定する（既存の route の形）。PR1b で、判定済みの両端（I2a）を受け、配信・ログ・ポーラーをコミットの後に出す口に変える（I10・(e)）
- 〔第 3.3 版〕照合 P13: 今の `writeRelaySystemLine` は自分で `db.transaction(…).immediate()` を開き（`src/lib/relay/relay-system-line.ts:83`）、閉じた後に `broadcastMessage` する（`:87`）。S2 の `IMMEDIATE` の中で呼ぶと、better-sqlite3（12.6.2）は入れ子を SAVEPOINT にする（`node_modules/better-sqlite3/lib/methods/transaction.js:54-55`、`db.inTransaction` のとき）。このため行は S2 と一緒に戻るが、配信はセーブポイントの解放の後・S2 のコミットの前に出て、I10 に反する。PR1b では、配信を集める口と一緒に、自分でトランザクションを開かない口（S2 のトランザクションの中で行だけを書く）を使う

### 4.3 割り込みへの守りと、試験の hook

- 守りの根拠は I3c（S2 が方針の入力を読み直す）。S1・S3 の await の数に依存しない
- 試験の hook（レビュー A P2-2）:
  - **h-S2**: S2 に入る直前の 1 点。ここで方針の入力（名簿の tool・既定・返信先の名簿・申告）を変える。S1 のどの await の後で変わっても、S2 から見れば同じ
  - **h-S3**: S3 の起動の後・打鍵の前の 1 点（I2 の確認）
  - **h-S3b**: 打鍵の後の 1 点（配送の段。範囲の外の確認）
  - 〔第 3.3 版〕**h-S1**: S1 の後の 1 点（PR0 の表が置いた。S1 の「書き込み無し」を確かめる、§6.1）
- 〔第 3.3 版〕**hook の src の側の差し込み口**（照合 P17=(a)、PM 12-17）:
  1. 置き場は src の 1 ファイル（例 `src/lib/session/send-operation-stage-hooks.ts`）。中身は何もしない async 関数だけ（例 `sendOperationStageHook(point, worktreeId): Promise<void>`）。点の型（4 点）は src に定義し、試験の側（`tests/helpers/send-operation-table-4466/hooks.ts`）がそれを import する（src から `tests/` への向きを作らない。今 src は `tests/` を import していない）
  2. 試験は `vi.mock` でそのモジュールを試験の側の `runSendOperationHook`（`hooks.ts:34`）につなぐ。同じ結合試験が既に src のモジュールを `vi.mock` で差し替えている（`tests/integration/send-operation-table-4466.test.ts:75-109`）ので、新しい仕組みは要らない
  3. 呼ぶ点: h-S1（S1 の後）・h-S2（S2 の `immediate()` の直前、トランザクションの外）・h-S3（起動の後・打鍵の前、ticket の `run` の中）・h-S3b（打鍵の後）。**S2 の中には置かない**（I3）
  4. h-S1 で投げた例外は、route の通常の例外の扱いで返す。S1 は書かないので何も残らない
  5. 本番では空の関数を await するだけで、S1 と S2 の間に await が 1 つ増える。守りは I3c で、await の数に依存しないので、安全の根拠は変わらない
  6. 静的の確かめ: 「src は `tests/` を import しない」と「差し込み口の本体が空」を試験で固定する
  - 採らなかった形: src に試験用の setter（本番のプロセスに差し替えの入口が残る）、環境変数で有効にする（環境の漏れで本番の送信の段に効きうる）
- await の網羅は、安全の根拠にしない。網羅の確認が要るなら、静的な検査にする（route と段の関数の `await` を AST で数え、一覧と比べる）。Sprint 9 では入れない（PM の範囲の判断で推奨）

### 4.4 確定の後の失敗（I6）

- 確定の後に方針の判定をし直さない。宛先・両端・起点は S2 の値を持ち回る
  - S3 で、起動の後に名簿の tool が変わっても、S2 の tool の pane にしか打たない（session の名前は tool ごと、`cli-tools/base.ts:226-227`）
  - 合わなければ起動・打鍵の失敗で S4
  - 〔第 3.3 版〕S3 は S2 の三つ組で開いた #4534 の ticket の中で起動・打鍵する（U7=(a)、PM 12-17）。通さないと、画面・`ask` の `/send` が同じセッションへ ticket つきで送っている間に、新しい route の打鍵が ticket 無しで送信の層に入り `FenceMisuseError('unticketed')` で落ちる（`src/lib/session/terminal-fence.ts:508-522` の `enterSendLayer`）。逆に新しい route が先なら、その打鍵が柵の「1 つのセッションに 1 つの送信」の数えから漏れる
  - 〔第 3.3 版〕ticket の `confirm` は S2 の tool で strict に解決し直し、合わなければ断るだけで、打つ先を変えない（`send-target-names.ts:67-73`）。断られたら S4 を通し、409 `SEND_TARGET_CHANGED`（`reason` は柵の値、`requestId` は ticket の id）＋ C12 の `taskId`・`relayId`・`roleSettings`。〔第 3.3 版 r1〕`not_sent` か `unknown` かは、柵の ticket の旗で決まる: 自分の ticket の `bodyStarted` か `dispatchUnknown` が立っていれば `indeterminate`→`unknown`（exit 99）、どちらも無ければ `not-sent`→`not_sent`（exit 34）（`src/lib/session/send-fence-outcome.ts:74`・`:144-145`。旗は門で立つ、`terminal-fence.ts:340`・`:346`・`:352`）。`SendTargetChangedError.delivery` はいつも `'not-started'` で、その門が守った変更が始まっていないことだけを言う（`terminal-fence.ts:66-80`。本文が既に打たれていても同じ値）ので、根拠にしない。`not_sent` でも、起動・clear・`/model` は拒否の前に出たかもしれない（`send-fence-outcome.ts:150-151`）。方針の拒否ではなく、確定の後の失敗（I6）で、「拒否の後に取り消す」の新しい種類は足さない
  - 〔第 3.3 版〕名簿に無い ad-hoc の instance（`--agent`）でも同じ（確かめた）: `confirm` は `resolveSessionTargetStrict(db, wt, { instanceId, requestedCliTool: S2 の tool })` を呼ぶ。名簿に行が無ければ `resolvedBy: 'explicit'` で衝突なし（`src/lib/session/resolve-session-target.ts:176-190`）なので通る。S3 の間に同じ id が別の tool で名簿に入れば衝突で `tool-changed`、同じ tool で入れば通る（ticket の `resolvedBy` が `roster` ではないので `target-gone` にならない、`send-target-names.ts:71`）。`--register --role` で (c1) が書いた行は S2 の tool と同じなので通る
- 次の失敗は、すべて S4 で終わる:
  - 起動の失敗
  - 所有の食い違い
  - プロンプト待ち
  - 入力欄が空でない（#4476）
  - セッションの消滅
  - 要求の中断
  - 予期しない例外（finally）
- 〔第 3.2 版の注（Z2）〕S4 の「送っていなければ」は、#4535 の規則で証明つきの `not_sent` のとき（§1.2 Z2）。〔第 3.3 版〕PM の決定 12-17 で確定（Z2=(a)）。relay の取り消しも同じ基準で、`unknown` では relay を `unknown` に置く（§4.2 S4）
- 〔第 3.2 版〕S3 と #4534 の送信の柵の関係は §8.3 U7。〔第 3.3 版〕U7=(a) で決めた（上の 3 行）
- `after-send` の grant:
  - 判定は S2 で済んでいる。判定の入力（宛先の tool・起点・申告）は持ち回るので、S2 と S3 の間に変わらない（レビュー B P2-5）
  - 返信先の tool の変化は、配送の段の話（範囲の外）
  - 所有の食い違いなどで有効にできなかったときは、今と同じく警告・exit 0（#4159）
- **プロセスの停止**（S2 のコミットの後・S4 の前にサーバーが落ちる。レビュー A P2-4）:
  - 残るもの: `pending` のタスク・open の relay・note の項目・名簿・ロール。grant はメモリなので消える
  - 今の CLI の途中の停止でも、同じ形が残る
  - Sprint 9 では既知の制限として docs に書く（PM の範囲の判断で推奨）。起動の時の照合（操作の記録を持ち、`pending` のまま S3 に入らなかった操作を始末する）は、冪等の表（PR3）と一緒に考える

### 4.5 既存の route との関係（I5）

- 新しい route を足し、`/send`・`/tasks`・`/instances/roles`・`/api/relays`・`/auto-yes` は残す。共通の段の関数を、新しい route と既存の route が呼ぶ
- 既存の個々の書き込みの API の判定（#4449）は外さない
- **画面（`/send`・`/terminal`）・`ask`・`respond` は変更なし**（レビュー B P3-4）
- `/send` を広げる案を採らない理由: `/send` は画面・`ask`（予約）・relay の配送でも使われ、本文の解釈を広げると今の約束と混ざるため（#4116 の「`/send` に宛先の欄なし」など）

### 4.6 能力の確認と古いサーバー（I7）

- CLI は `GET /api/capabilities` で `send-operation-v1` を確かめる。形は `serverResolvesSessionTargets`（`src/cli/utils/server-capabilities.ts:183-187`）と同じにする。確認の失敗（通信・認証・proxy・HTML の応答）は throw で exit し、古い経路へ落とさない（レビュー A P2-6）
  - 似た関数 `serverReportsPromptAnswerReason`（`:207-214`）は失敗で `false` に倒すので、その形は使わない
- 古い経路を使ってよいのは、能力の一覧が届き、そこにトークンが無いとき（古いサーバーと確かめられたとき）で、かつ**起点が端末のとき**だけ。端末以外の起点は、H3 の答えにかかわらず断る（I7、確かめ N4）。端末のときの扱いは公開の契約なので、人に伺う（§8 H3）
- 新しい route が 404・5xx を返しても、古い経路で送り直さない（二重に書くおそれ）
- 書き込みのフラグ（`--contract`・`--register`・`--role`・`--reply-to`・`--auto-yes`・`--note`）を伴わない送信は、新しい route を使わない（今の `/send` のまま）

---

## 5. CLI と公開の契約

### 5.1 公開の契約の変更の一覧（レビュー B P1-2）

| # | 項目 | 今（0.53.0） | 新しい形 | 人の了承 |
|---|---|---|---|---|
| C1 | 新しい API `POST /api/worktrees/:id/send-operation`、能力 `send-operation-v1`、応答の欄 `policy.stage` | 無し | 足す（既存の API は変えない） | 要（API の追加。§8 H4） |
| C2 | 方針の拒否（書き込みのフラグを伴う送信） | exit 33。stderr の 1 行目は理由のこと、`Task created: …` のこと（K1）がある。stdout に task の id が出ること（K1）がある | exit 33。stderr の 1 行目は必ず理由。stdout は空。何も書かれていない | 不要（約束の「理由が 1 行目」に揃う直し） |
| C3 | 送信の途中で宛先が変わった（S2 (a) の宛先・両端の食い違い。名簿の版だけの食い違いは C3b。何も書いていない、再送してよい） | 無し（今は行が残る）。〔第 3.2 版〕`/send`（段 7）の中の宛先の変化は、#4534 の送信の柵が 409 `SEND_TARGET_CHANGED` で止め、CLI は `not_sent` のときだけ exit 34。それより前の段の行は残る（タスクは CLI が `failed` にする、`send.ts:499`） | 409 `SEND_TARGET_CHANGED`（`sendOutcome: 'not_sent'`）。CLI は exit 34（`SendTargetExitCode.CHANGED`、`src/cli/types/index.ts:741-744`）。何も残らない。31 の定義は広げない（〔第 3.2 版〕第 3.1 版の「`OPERATION_TARGET_CHANGED`・31 の定義を広げる docs の書き換え」は取り消した）<br>〔第 3.3 版〕本文の値は §4.2 (a)（U4）。S3 の柵の拒否（U7）も同じ code で、打鍵の前なら `not_sent`・exit 34、打ち始めた後なら `unknown`・exit 99（今の CLI の読み、`api-client-errors.ts:115-120`）。〔第 3.3 版 r2〕「打鍵の前・後」は旗で読む（codex r1 P2-1、§4.4）: 自分の ticket の `bodyStarted` と `dispatchUnknown` がどちらも立っていなければ `not_sent`・exit 34、どちらかが立っていれば `unknown`・exit 99（`src/lib/session/send-fence-outcome.ts:73-75`・`:143-146`）。OpenCode の HTTP の dispatch は、キーを打つ前でも `dispatchUnknown` を立てる（`noteDispatchStart`、`src/lib/session/instance-input-lock.ts:1008-1018`。受け手が「無い」と答えたときだけ下ろす、`:1033-1035`）ので、`bodyStarted` が偽でも `unknown` になる。`unknown`（99）では relay・grant・note を取り消さない（§4.2 S4）。限界: relay の端だけが違うときも `target`・`current` は送信の宛先のままで、本文の `error` の文（`describeSendTargetChanged`）は端か宛先かを書かない | 済み（11-19 の H1 を、12-10 の人の答えで exit 34 に置き換えた。code を揃えるのは PM 12-10。§8.1 H1） |
| C3b | 〔第 3.2 版〕名簿の版（`expect.rosterRevision`）だけの食い違い（`--register --role`。何も書いていない、再送してよい） | 409 `roster_changed`、exit 31（`send-roster.ts:154`・`:194`、〔第 3.3 版〕CLI の写しは `role-failure.ts:48`・`:56-81`、`src/cli/types/index.ts:714`。第 3.2 版までの `api-client-errors.ts:193-196` は大文字の `ROSTER_CHANGED`〔`PATCH /api/worktrees/:id`〕の読みで、この行の根拠ではなかった） | 同じ。409 `roster_changed`、exit 31（変えない）。S2 の中の拒否なので何も残らない。〔第 3.3 版〕形は送信の系統 `{ error: 文, code: 'roster_changed', roleSettings: { saved: false, stored }, sendOutcome: 'not_sent' }`（照合 P16=(a)。§4.2 (a)） | 不要（今と同じ exit。形は新しい route の中の選びで、U3 と同じ種類） |
| C4 | `--note` の mem の拒否（50・2・56 など） | 何も送らず、契約の task を `failed` にし（行は残る）、grant と relay を取り下げ、mem の終了コードで終わる（`cli-operations-guide.md:308`） | S2 の中の拒否なので、全部を戻す。**task の行も残らない**。exit は mem の終了コードのまま。stdout は空 | **要（結果の変化。§8 H2）** |
| C5 | relay の方針以外の拒否（`RELAY_CHAIN_BLOCKED`・`RELAY_HOPS_EXCEEDED`・`RELAY_DUPLICATE_PENDING`・`RELAY_SELF_TARGET`・`RELAY_WORKTREE_NOT_FOUND`、`src/cli/commands/relays.ts:70-76`） | relay の段で exit 2 と固有の文面。それより前の段の行（タスク・登録）は残る | 同じ code・同じ文面・exit 2。S2 の中の拒否なので、何も残らない。#4420 は新しい code を作らない（PM の決定） | 不要（code と exit は同じ。行が残らなくなるのは I1 の直し） |
| C6 | 名簿の拒否（`--register`、上限・id） | exit 2（送る前）または警告・exit 0（送った後） | `--register` の名簿の検査は S2 で行う。名簿が断る行は、何も書かず送らず exit 2。**応答の code は 400 `invalid_request`**（PM 決定 11-21、§8.3 の U3。新しい code は足さない） | 不要（#4458 の CLI の判定と同じ結果。#4479 の方向） |
| C7 | 古いサーバー（能力の一覧にトークンが無い） | — | H3 で決める | **要（§8 H3）** |
| C8 | 能力の確認に失敗した | — | exit（`serverResolvesSessionTargets` と同じ exit）。古い経路へ落とさない | 不要（既存の能力の確認の約束と同じ） |
| C9 | 確定の後の失敗（起動の失敗など） | CLI が `failTask` 等で取り消す。CLI が止まれば残る | サーバーが S4 で始末する。exit は今の失敗の exit のまま | 不要 |
| C10 | `--model --auto-yes`（K2） | 送った後で Auto-Yes だけが方針で断られる（警告・exit 0） | 方針の拒否は S2 で、何も送らず exit 33 | 不要（I1 の直し。既知の制限の解消） |
| C11a | 名簿に無い ad-hoc の id ＋ `--agent antigravity` ＋ `--reply-to`、**AI の起点**（`session`・`agent`・`unknown`・`schedule`。N1） | relay は開き、打鍵は `/send` の柵で exit 33 で断られ、同じ要求の中で relay は `cancelled`。relay の行（`cancelled`）と `requested` の system line（とその配信）が残る（PM の確かめ `check-agy-relay-fence.md`）。**PR1a 時点の今**: #4496 で `POST /api/relays` が `to` を `--agent` の tool で判定するので、relay は開かず exit 33、何も残らない（`tests/integration/cli-relay-adhoc-tool-4496.test.ts`） | S2 の規則 0 で、実際に打つ tool（antigravity）で断る。exit 33。relay の行も system line も配信も、何も残らない | 不要（exit は同じ。I1 の直し） |
| C11b | 同じ形で、**端末の起点**（N1。確かめ V3-1） | `/send` の柵は端末の起点の antigravity への送信を許す（`policy.ts:95-98`）。relay の規則 0 は名簿の既定の tool（例: claude）で判定されて通る。**relay が開いたまま打鍵され、exit 0**。規則 0（どの起点でも antigravity の端の relay を断る、`relay-policy.ts:128-139`）が破れている。**PR1a 時点の今**: #4496 で直っている（exit 33、relay の行も打鍵も無い。同じ試験の terminal の行） | S2 の規則 0 で、実際に打つ tool（antigravity）で断る。**exit 33**。何も残らず、何も打たない | **要（成功から拒否へ変わる。§8 H6）** |
| C12 | 確定の後の失敗の出力（表の漏れ 2） | `--contract` は送る前に `Task created:`（stderr）と task の id（stdout）を出すので、失敗でも id が残る。応答には `roleSettings` がある（`send/route.ts:118-121`。〔第 3.2 版〕develop `9714a0e68` では `:193`） | 失敗の応答に `taskId`・`relayId`・`roleSettings`・`sendOutcome` を載せる。〔第 3.2 版〕`sendOutcome` は #4535 の 3 値で、`not_sent` は証明つきのときだけ。CLI は `classifySendAnswer` と同じ読みで、`unknown` を未送信と読まない（§1.2 Z2）。CLI は、失敗のときも `Task created:` と task の id を、今と同じ順で失敗の文の前に出す。方針の拒否・S2 の拒否では、タスクが無いので出さない | 不要（今の出力の約束を保つ） |
| C13 | ロールなしの `--register`（表の漏れ 1） | 送れた後にだけ登録する（`send.ts:1470-1477`）。失敗では行が残らない | 同じ（S3 の送れた後に登録。方針は S2 で判定済み） | 不要（今と同じ） |
| C14 | CLI の中断（Ctrl-C・接続の切断。表の漏れ 3） | CLI が `/send` の前で止まれば、打鍵は起きない | 要求を送った後は、サーバーが S3 まで進みうる。打鍵の直前に中断を確かめ、届いていれば打たない（not_sent で S4）。届かない（`request.signal` が切断を反映しない）ときは打つ。〔第 3.2 版〕この `not_sent` は打鍵の前に止めた証明があるので #4535 の規則に合う（読み） | **要（§8 H5）** |
| C15 | 端の解決の失敗（I3b の fail-closed。表の漏れ 4） | `resolveRelaySession` が fallback の tool（claude）で判定し、relay を開く。**PR1a 時点の今**（PR1a r1 で条件ごとに直した）: #4496 で既存の `openRelay`・書き込みの API の判定は、読みの例外の端を `null`（すべての tool の候補）として規則 0 で判定する。既定の申告（`personal`）では 409 `RELAY_TOOL_POLICY_DENIED` で断り、`api-key`・`enterprise` では断らずに開く。共有の resolver の `resolvedBy: 'fallback'`（例外ではない最後の推測）には、作成の側はその tool（claude）で判定する。配送（#4498）はどちらも `null` で保留する（§1 の注・§4.2 (b)2 の注） | **新しい route だけ**: 503 `RELAY_ENDPOINT_UNRESOLVED`。何も書かない。新しい CLI は exit 99（`UNEXPECTED_ERROR`、再送してよい）。新しい exit の番号は足さない<br>既存の `POST /api/relays`（古い CLI・`ask`・`send` の古い経路）は**今の fallback のまま変えない**（I5。確かめ V3-2）。その経路の端の解決の失敗は、今と同じく fallback で判定され、打鍵は `/send` の柵、配送は relay の pump の規則 0（#4456 (5)）が受け持つ（PR1a の注: 「fallback のまま」は第 3.1 版の時点の記述で、履歴として残す。今の既存の経路は「今」の列のとおりで、変えないのはその形） | **要（新しい code。§8 H4）** |
| C16 | `IMMEDIATE` のトランザクションの busy（表の漏れ 4） | — | 503 `OPERATION_BUSY`。何も書かない。CLI は exit 99（再送してよい） | **要（新しい code。§8 H4）** |
| C17 | `--note` で Auto-Yes の状態が読めない（表の漏れ 5） | 送る前に止めて exit 99（`send.ts:1333-1341`） | サーバーが同じプロセスの中で状態を読むので、この終わり方は無くなる | 不要（終わり方が 1 つ減るだけ） |
| C18 | `message` と `contract` の両方（N3） | CLI はサーバーが作った本文だけを打つ | 新しい route は 400 `invalid_request`（exit 2）で、何もしない | 不要（新しい route の入力の検査。CLI はこの形を送らない） |

- C2・C5・C10 は、0.53.0 の既知の制限（K1・K2）が無くなる変化で、exit の番号は変わらない
- **docs の直す場所**（レビュー B P1-2 (e)。PR2 の範囲）:
  - `docs/user-guide/cli-operations-guide.md`: ja の 341〜349 行（書き込みの判定・既知の制限・#4449 より前のサーバーの注意）、308 行（`--note` の拒否、C4）、全終了コード一覧の 33（〔第 3.2 版〕H1 の 34 は #4534 で一覧に載っている（`cli-operations-guide.md:1311`）。31 の定義は書き換えない）
  - `docs/en/user-guide/cli-operations-guide.md`: 348〜350 行、exit の表 3730 行付近（〔第 3.2 版〕develop `9714a0e68` では exit の表の 31 が 3852 行、34 が 3855 行。31 の定義は書き換えない）
  - `docs/orchestrate/exit-codes.md`（〔第 3.2 版〕31 の定義は書き換えない）
  - `src/cli/docs` の埋め込み
  - API の節（C1）
- 再送してよいかの表（レビュー B P3-5）を docs に置く:

  | 結果 | 再送 |
  |---|---|
  | exit 33 | 同じ結果になる |
  | 409 `SEND_TARGET_CHANGED`・`not_sent`（exit 34。S2 (a) の宛先の食い違い） | 何も書いていないので、名簿を読み直して再送してよい（〔第 3.2 版〕） |
  | 409 `roster_changed`（exit 31。名簿の版の食い違い） | 何も書いていないので、再送してよい（今と同じ。〔第 3.2 版〕） |
  | 確定の後の失敗 | 今の約束のまま |
  | 応答が届かなかった | 冪等が無いので、`commandmate tasks` で確かめてから再送する |

### 5.2 CLI の変化

- 新しい route の経路では、`send.ts` の段 1〜8 の別々の要求と、CLI の取り消し（`failTask`・`withdrawAutoYes`・`cancelRelayQuietly`・`closeSendNote`）を使わない（古い経路にだけ残す）
- `Task created: <id>`（stderr）と task の id（stdout）は、成功の応答を受けてから出す
- 応答の写し方:
  - 拒否は応答の code ごとに、§5.1 の表の exit と文面へ写す
  - mem の拒否は今の mem の終了コードへ
  - relay の拒否は `RELAY_REFUSAL_CODES` の文面と exit 2 へ
- `--register` の名簿の判定は、#4479 と同じ方向。この route の S2 に名簿の書き込みがあるので、#4479 は PR1b に含める（PM の範囲の判断で推奨。§7）

---

## 6. 試験の層と陰性対照

### 6.1 表の試験（結合、実サーバーの route を直に呼ぶ。偽の CLI ツールだけ。本物の agy は使わない）

| 軸 | 値 |
|---|---|
| 操作の組み合わせ | 単独の送信／`--contract`／`--register`／`--register --role`／`--role`（名簿にある instance）／`--no-role`／`--contract --role`（ロールの食い違いで `PUT /instances/roles` に当たる形を含む）。それぞれに `--reply-to`・`--auto-yes`（`--auto-yes-answer-mode`・`--duration`）・`--model`・`--note`・`--new-conversation`・`--no-brief`/`--with-brief` の有無、`--instance`＋`--agent` の組（レビュー B P2-5）<br>〔第 3.2 版〕`--model` の値: 停止中の OpenCode V2 の新しい起動にも効く（#4775 PR2）。`--model --auto-yes` の Auto-Yes の後回し（K2）は claude と opencode-v2 では起きない（`send-action-support.ts:84-86`）。動いている会話への `--model` は 400 `model_refused`（`send/send-request.ts:133`）。brief: 本文の `brief` は `skip`・`force`・`decline`（`send/send-request.ts:69`）。止まっている instance への `decline` は、#4610 から route 自身の起動が開いた行を後継にして届く（`send/route.ts:570`） |
| 起点 | `terminal`・`session`・`agent`・`schedule`・`unknown`・`legacy` |
| 申告 | なし・`api-key` |
| 拒否する段 | 宛先の方針・relay の規則 0・Auto-Yes の方針・relay の方針以外（C5）・名簿・mem（C4）・宛先の食い違い（C3。〔第 3.2 版〕期待は 409 `SEND_TARGET_CHANGED`・`sendOutcome: 'not_sent'`・何も残らない。CLI を通す行は exit 34）・拒否なし |
| 割り込み | なし・h-S2（名簿の tool／既定／返信先の名簿／申告を、許す側から断る側へ、と断る側から許す側へ）・h-S3・h-S3b |
| 解決の食い違い | 名簿に無い ad-hoc の id ＋ `--agent antigravity` ＋ `--reply-to`（`--register` あり・なし、起点は端末を含む全部）。**期待: exit 33。stderr の 1 行目は規則 0 の理由。何も残らない（relay の行・system line・名簿・タスク・grant が 0）。何も打たない。配信の記録が 0**（N1・I2a）。同じ形で `--agent codex`（既定は claude）は、許可され、relay の `to` の判定に codex が使われる（応答の `policy` で確かめる） |
| 端の解決の失敗 | `from`（返信先）の解決で、名簿の読みの失敗を注入する（DB の読みの例外）。期待: 503 `RELAY_ENDPOINT_UNRESOLVED`。何も残らない |
| 〔第 3.3 版〕同時の食い違い（U4） | `--register --role`（`expect.rosterRevision` あり）＋ h-S2 で宛先の tool を変える。期待: 409 `SEND_TARGET_CHANGED`（31 ではない）・`reason: tool-changed`・`requestId: null`・`sendOutcome: not_sent`・CLI は exit 34・何も残らない。既存の h-S2 の宛先の食い違いの行にも `reason`・`requestId: null`・`target` の期待を足す |
| 〔第 3.3 版 r1〕既定・fallback の変化（U4、確かめ M1） | PR0 の h-S2 `default` の行（to-deny・to-other。`--instance` の無い `send`・`contract` × 書き込みの修飾子の部分集合、`table.ts:272-276`）に、`reason: tool-changed` と `current.cliToolId`（to-deny は antigravity、to-other は claude）の期待を足す（今の `TARGET_CHANGED` は status・code・exit・`sendOutcome` しか縛らない、`table.ts:120`）。S1 が `fallback`（worktree に既定が無い）で解決し、h-S2 で既定を書く行を足す（今の表に無い）。表の実装は PR1b |
| 〔第 3.3 版 r1〕`--agent` だけの送信の h-S2（対照） | `target: { agent }`（`instanceId` 無し）で h-S2 に既定を変える。期待: 宛先の食い違いではない（S1・S2 とも `explicit` で要求の tool に解決し、既定を読まない、`resolve-session-target.ts:142-147`）。今の表にこの行は無く、本文の組み立て（`sendOperationBody`、`table.ts:312`）は `instanceId` が空だと `target` を送らないので、この形を作れない。PR1b で本文の組み立てと行を足す |
| 〔第 3.3 版〕S3 の柵（U7） | h-S3 で名簿の tool を変える。期待: 409 `SEND_TARGET_CHANGED`・`reason: tool-changed`・`sendOutcome: not_sent`・CLI は exit 34・本文を打たない（〔第 3.3 版 r1〕起動・clear・`/model` は先に出たかもしれない）・タスク `failed`・relay 取り消し・grant を戻す・note を閉じる・名簿とロールは残る。〔第 3.3 版 r1〕本文と Enter の間の門で断られる行も足し、期待は `bodyStarted` の有無で書く（立っていれば `unknown`・exit 99・relay は `unknown`・grant と note は残る）。〔第 3.3 版 r2〕期待は両旗で書く（codex r1 P2-1）: 両方とも偽 → `not_sent`・exit 34・全部戻す。`bodyStarted` が真 → `unknown`・exit 99。`bodyStarted` が偽で `dispatchUnknown` が真（OpenCode の HTTP の dispatch が始まった後〔`instance-input-lock.ts:1013`・`:1017`〕に柵が断る行。〔第 3.3 版 r3〕今の PR0 の偽の CLI ツールでは作れない。作り方は §9 の 9 の (2)）→ `unknown`・exit 99・relay は `unknown`・grant と note は残る。`dispatchUnknown` が `not_sent` の答えで下りた後に断られる行（`:1035`）→ `not_sent`・exit 34。旗の組み合わせごとに 1 行を置き、`bodyStarted` だけで期待を書いた行は使わない。対の行: 新しい route の送信中に同じセッションへ ticket つきの `/send` が開いている（`unticketed` が出ないこと） |
| 〔第 3.3 版〕打った後の失敗（Z2） | h-S3b で例外を投げる。期待: `sendOutcome: unknown`・CLI は exit 99・タスク `failed`・relay は `unknown`（`sendUnknown`）・grant と note は残る。対の行は上の S3 の柵（`not_sent`、全部戻す） |
| 〔第 3.3 版〕観測のログ（U5） | logger のモックで数える。`--reply-to` があり relay の判定まで届いた行は `relay-request-parent` が 1 行（S2 で戻る行も 1 行、`send-operation-rolled-back` より前）、届かない行は 0 行。〔第 3.3 版 r2〕S2 の relay の判定の後に mem が断る行を置く（§4.2 (d) の例。2 行がこの順）。S2 の中の relay の端の読みの診断（`relay-session-resolve-fallback`・`relay-session-resolve-failed`・`relay-endpoint-tool-unreadable`）は、戻した行では 0 行で、`send-operation-rolled-back` の要約に載る |
| 〔第 3.3 版 r2〕ticket を閉じる（U7、codex r1 P1-2） | 起動の失敗・打鍵の前の中断・柵の拒否・S4 が投げる、の各行の後に、同じセッションへ ticket 無しで送信の層に入る（`enterSendLayer`）。期待: `unticketed` で断られない（開いた数が 0 に戻る） |
| 〔第 3.3 版 r2〕34 の規則の和（U4、codex r1 P1-1） | `--agent` だけの送信（`instanceId` 無し）で h-S2 に worktree を消す。期待: 409 `SEND_TARGET_CHANGED`・`reason: worktree-gone`・`not_sent`・CLI は exit 34・何も残らない（元の options の読み直しは同じ `explicit` の組を返すので、柵の判定が拾う）。上の「既定・fallback の変化」の行は、逆に読み直しの比べが拾う行 |
| 〔第 3.3 版〕名簿の拒否の形（照合 P16） | `roster_changed` の行は `code` の欄だけを読む（PR0 の `code ?? error` を狭める）。`roleSettings.saved === false` |
| 〔第 3.3 版〕hook の通過（照合 P17） | 行ごとに通った点（`firedSendOperationHooks()`、`hooks.ts:48`）を期待にする。S0 で断る行は h-S1 にも届かない |

- 生成した直積を全部流す。実行時間が問題になったら、申告ありの軸を「全許可」の 1 行に畳む（PM の範囲の判断で推奨。理由を表の頭に書く）
- **観測は、対象の表の中身の snapshot の差分**（レビュー A P2-1）:
  - DB: `tasks`・agent instances と role の表・`session_relays`・`chat_messages`・mem の表・incarnation の表
    - 〔第 3.2 版〕`session_relays` は `requester_tool` の欄（#4538、v74）を含めて見る。S2 で開いた relay の行は、名簿から解決できた `from` のときだけ tool が入り、ad-hoc・読みの失敗では NULL（`relay-db.ts:119-151`）
    - 〔第 3.2 版〕snapshot は worktree の ID で絞らず表全体で取り、`worktree_archives` も含める（#4490 で、消した worktree の履歴は `archived:<archive_id>` の下に残る。§1.2 Z5）
  - DB の外: `peekAutoYesState`、ポーラーの登録、env-snapshot のディレクトリ、偽の tmux への送信の記録、偽のツールの起動の記録、**偽の WebSocket の配信の記録**（N2）
  - 〔第 3.2 版〕h-S3b（配送の段。範囲の外の確認）: 返事の配送は、要求元の名簿の行が消えて記録の tool と違えば保留する（`roster-row-gone`、`relay-delivery.ts:775-786`）。記録は行にあるので、再起動の後も保留が続く（#4538）
  - 応答: HTTP の status・`code`・`policy.stage`・`policy.operation`・送った `origin` の写し
  - CLI を通す行では、exit・stderr の 1 行目・stdout
- S1 の「書き込み無し」も、同じ snapshot の差分で確かめる（S1 の後に止める hook）

### 6.2 CLI を通す表

- §6.1 から、CLI の組み立て（フラグ → 本文）を確かめる行を選ぶ。起点ごとに 1 行以上、操作の組み合わせごとに 1 行以上
- 起点の入力（TTY・環境変数）は `repro-4449-codex.md` の方法で作る
- 〔第 3.2 版〕宛先の食い違い（C3）の行: exit 34。stderr の 1 行目は応答の `error`（今の `/send` の柵では `send-fence-outcome.ts:155` の `describeSendTargetChanged` の文。CLI の写しは `api-client-errors.ts:115-120`）。stdout は空。証明の無い 409 `SEND_TARGET_CHANGED`（`sendOutcome` が `unknown` か無い）は exit 99 になること（`api-client-errors.ts:118`・`message-dispatch.ts:416`）を対照に置く
- 能力の確認の行:
  - 確認の失敗で exit し、古い経路の要求が 0 回
  - 新しい route の 404・5xx で古い経路へ切り替えない
  - 能力の一覧にトークンが無いときは、H3 の答えどおり

### 6.3 変異（陰性対照）。それぞれ特定の行を赤にする（レビュー A P2-1・B P2-5）

| 変異 | 赤になるべき行 |
|---|---|
| **（陽性対照）S2 の中の拒否を `return` にする（例外にしない）** | 拒否の全行（コミットされて行が残る） |
| (c) の `openRelay` の `ok:false` を例外に変えない | 解決の食い違いの行で、(b) の relay の判定を外した変異と組み合わせた行（`openRelay` だけが断る形） |
| (b) の relay の判定を外す | 返信先が antigravity の行（(c) の例外でまだ守られることも、別の行で確かめる） |
| `from` の解決に、strict でなく fallback の `resolveRelaySession` を使う | 端の解決の失敗の行（例外を注入した行。fallback の claude で通り、relay が開いて赤）。第 2 版の「ad-hoc の端」の行は、例外が起きないので等価変異だった（確かめ A P1-1 の残り 3） |
| `to` の tool を、実際に打つ tool でなく名簿から解決し直す | 解決の食い違いの行（antigravity の ad-hoc が既定の claude で判定され、relay が開いて赤。I2a） |
| 配信を S2 の中で出す（集めない） | mem の `limit_exceeded` で戻る行（配信の記録が 1 になり赤。I10） |
| (c1) の後でなく前に (b) を走らせる（`--register --role` の名簿を見ずに判定する） | `--register --role --instance adhoc --agent antigravity --reply-to` の行。I2a の `to` はこの変異でも守られるので、赤になるのは名簿の検査（上限・id）を (b) で見る行（確かめ A P1-1 の残り 2） |
| 判定をトランザクションの外（コミットの後）へ出す | 拒否の全行 |
| 書き込みを S1（トランザクションの前）へ出す | 拒否の全行（とくにロールの UPDATE・incarnation の行） |
| DB の外の副作用（grant・ポーラー・env-snapshot のファイル）を判定の前へ出す | 拒否の行で、DB の外の観測が増える |
| S2 で名簿・既定を読み直さず、S1 の値を使う（I3c） | h-S2 で断る側へ変える行 |
| S2 (a) の比較を外す | h-S2 で**許す側へ**変える行（S1 の所有・ロールの確認と違う宛先へ送る。期待は 409 `SEND_TARGET_CHANGED`・`not_sent`、CLI は exit 34。〔第 3.2 版〕） |
| S3 で宛先を名簿から解決し直す（I2 に反する） | h-S3 の行（別の tool の pane に打つ） |
| 〔第 3.3 版〕S3 で柵の ticket を開かない（U7） | ticket つきの `/send` と重なる行（`unticketed` の 500）と、h-S3 の柵の行（打ってしまう） |
| 〔第 3.3 版〕名簿の版を宛先より先に判定する（U4） | 同時の食い違いの行（31 が出て赤） |
| 〔第 3.3 版〕S4 で `unknown` でも relay を取り消す（Z2） | h-S3b で投げる行（relay が `cancelled` になり赤） |
| 〔第 3.3 版〕戻したときに `relay-request-parent` を捨てる（U5） | S2 で戻る `--reply-to` の行（ログが 0 行で赤） |
| 〔第 3.3 版 r2〕S4 へ回る早い return か例外で ticket を閉じない（U7、codex r1 P1-2） | 「ticket を閉じる」の行（起動の失敗の後に、同じセッションへ ticket 無しで入る送信が `unticketed` で断られて赤） |
| 〔第 3.3 版 r2〕34 の判定を柵の `confirm` だけにする／元の options の読み直しの比べだけにする（U4、codex r1 P1-1） | 前者は h-S2 `default` の行（既定の変化を見逃して打ち、赤）、後者は `--agent` だけの送信で h-S2 に worktree を消す行（34 でなく先へ進んで赤） |
| 〔第 3.3 版 r2〕S4 で service の答えだけで relay を取り消す（台帳の `finishSettled` の答えを使わない。Z2、codex r1 P1-3） | 両旗の行の `dispatchUnknown` が真の行（台帳は `unknown` なのに relay が `cancelled` になり赤） |
| 〔第 3.3 版 r2〕S2 の中で、ログを出す relay の端の resolver を呼ぶ（I10、codex r1 P2-3） | 返信先の端の解決が失敗する行（§6.1 の「端の解決の失敗」の読みの例外の行と、h-S2 で返信先の worktree の既定を外して `fallback` にする行。戻したのに `relay-session-resolve-failed`／`relay-session-resolve-fallback` がその場で出て赤） |
| 〔第 3.3 版〕`roster_changed` の応答から `roleSettings` を落とす（照合 P16） | 名簿の版の食い違いの行（CLI の行は 31 にならないことで赤、§6.1 の「名簿の拒否の形」の行はサーバーの `roleSettings.saved === false` が欠けて赤。CLI がどの exit にするかは PR2 の写しで決まるので、ここでは書かない） |
| (b) の Auto-Yes の判定を外す | 端末 × `--auto-yes` × antigravity の行 |
| (b) の shutdown・`onlyIfOff` の読みを外す | shutdown の行（(e) で 503 になり行が残る） |
| ロールの設定の判定を外す・ロールの設定を (c) の外で書く | `--role`・`--contract --role`（`PUT` 相当）の行 |
| 能力の確認の失敗を `false` に倒す | 能力の確認の失敗の行（古い経路の要求が 1 以上） |
| S0 の早い判定を外す | 方針と非方針の両方で断る行（I9。exit 33 でなく非方針の exit が出る） |

- **今の形の陽性対照**: 今の別々の要求の形（0.53.0 の CLI）で同じ表の CLI の行を流すと、K1・K2 の行が赤になる

### 6.4 単体

- S2 の同期の関数（判定と書き込み）の表。snapshot の差分で確かめる
- S4 の 1 トランザクションの表。finally（予期しない例外）・要求の中断の行を含む

---

## 7. PR の分け方（Sprint 9。PM の範囲の判断で推奨）

| PR | 中身 | 陽性対照・revert |
|---|---|---|
| PR0 表の器 | §6.1 の表の器と hook。`it.fails` を 2 種に分ける（レビュー B P2-3）:<br>(i) 新しい route の行（PR1b で外す）<br>(ii) CLI を通す K1・K2 の行（PR2 で外す） | 今の形で K1・K2 の行が赤 |
| PR1a 切り出し | 各 route の書き込みと判定を、同期の関数と「読みだけ」の関数に切り出す（振る舞いを変えない）。対象: `send`・`tasks`・`instances/roles`・`relays`・`auto-yes`・mem の書き手の解決 | 既存の試験が変わらず通る。単独で revert できる |
| PR1b 新しい route | `send-operation`（S0〜S4）、能力 `send-operation-v1`、#4479（名簿の登録の判定を S2 へ） | §6.1 の (i) の行が緑、§6.3 の変異で赤。PR1b を revert すると、能力が消えて CLI（PR2）が H3 の扱いに戻る。それを PR2 の試験に入れる |
| PR2 CLI | `send` を新しい route へ（書き込みのフラグを伴うとき）、能力の確認、古いサーバーの扱い（H3）、docs（§5.1 の一覧） | §6.2・(ii) の行が緑。PR2 を revert しても PR1 は安全（呼び手が無い） |
| PR3（後で） | 冪等（`operationKey`）の表と migration、起動の時の照合（§4.4）。`POST /instances/roles` の既存の冪等の key（`instances/roles/route.ts:158-161`。〔第 3.2 版〕develop `9714a0e68` では `:122-123`）を参考にする | 同じ key の再送で行が 1 つ。migration は戻しにくいので、追加の表だけにする |
| PR3 の前提（#4714 の記録） | 今の送信の操作の鍵（#4673・#4684）は、`/respond` だけ鍵が worktree の確認より前（`/respond` は worktree の行を確かめる前に鍵を取り、他の route は確かめの後で取る）。worktree の行が消えた後の同じ鍵の再送は、`/respond` 以外では 404 で再掲されない | — |
| PR3 の前提（第 3.2 版、#4673・#4684・#4714 の今） | 鍵は 1 つ（人の決定 11-29。出典 `s19/lane2/decision-4466.md`・Issue #4466 のコメント: #4673 の `operationKey`（型 `SendOperationKey`）をそのまま使い、鍵を 2 つ作らない）。今の鍵は `/send`（#4681）と打鍵・プロンプトの答えの route（#4685。`send-operation-route.ts:36-42`）に入り、覚えはプロセスのメモリで再起動で消える（`send-operation-keys.ts:25-29`。既知の限界で、越えるのは PR3）。指紋は非有限の数を null と別の字にする（#4714 項目 1、#4791）。#4714 の項目 2・3 は既知の限界として docs に書いた（人の決定 2026-12-07・回答 17。出典は Issue #4714 のコメント）。**人の決定 12-10（問 2 B2。出典 `s19/pm-answer-human-1210a.md` の問 2）: PR3 で DB に覚えるのは send-operation の鍵だけ**（ほかの route の鍵はメモリのまま）。追跡（Issue #4466 のコメント、#4673 のレビュー）: CLI が鍵を使うとき、本文と解決した先を分けて比べ、先だけ違えば `unknown` にする。PR3 は Sprint 19 の外 | — |

- 直列: #4473 → #4420 → PR0 → PR1a → PR1b → PR2
  - 〔第 3.2 版〕人の答え 12-10（PM 経由。PR0 は単独・≤1,500 行）: PR0 は単独でマージする（1,500 行以内）。その前に、この設計の段（PR-D、docs だけ）を先に入れる。PR1a は既にマージ済み（`tests/unit/api/send-operation-split-4466.test.ts`）
  - 〔第 3.3 版〕到達点（develop `8bf4b20c4`）: PR1a（#4543、11-21）・PR-D（#4815、`945542ba8`）・PR0（#4816、`5cfb58d33`。表の生成は `tests/helpers/send-operation-table-4466/table.ts` の `sendOperationRows`、it.fails (i) は `tests/integration/send-operation-table-4466.test.ts:675-686`、(ii) は `:688-725`）はマージ済み。残りは第 3.3 版（この版、docs だけ）→ PR1b → PR2。PR3 は Sprint の外
- #4420 の往復の数え方（同期）は PR1a の切り出しの対象に入る
- 高リスクなので、各 PR のレビューは系統を分けて 2 本。重要な指摘は再現する

---

## 8. 伺う点

### 8.1 人の決定（11-19、mem 91b25c73）

人の答えは「推奨で」（2026-11-19、mem の決定 91b25c73）。H1〜H6 はすべて推奨どおり。

| # | 決定 |
|---|---|
| H1 | 〔履歴: 11-19 の決定。12-10 で下の行に置き換えた〕送信の途中で宛先が変わった（`OPERATION_TARGET_CHANGED`、何も書いていない、再送してよい）は **exit 31 を流用**する。31（`RoleExitCode.CONFLICT`）の docs の定義を「送信の宛先の食い違いを含む」と書き換える（C3） |
| H1（12-10） | **人の答え 12-10（PM 経由「推奨で進めて」）で 11-19 の H1 を置き換えた**: 新しい道（send-operation）の宛先の食い違いは **exit 34**（#4534 の `SendTargetExitCode.CHANGED`、`src/cli/types/index.ts:741-744`）。409 `SEND_TARGET_CHANGED` と `sendOutcome: not_sent` が証明されたときだけ。応答の code を `SEND_TARGET_CHANGED` に揃えるのは PM 12-10。31 の流用と、31 の docs の定義を広げる書き換え（C3）は取り消した。理由（読み）: #4534 で同じ「宛先が変わった・何も打っていない・再送してよい」に 34 ができ、31 を流用すると exit が 2 つになる。CLI の読みは code で分かれる（`api-client-errors.ts:191`）。〔第 3.2 版〕34 にするのは宛先の食い違いだけで、名簿の版の食い違いは今までどおり `roster_changed`・31（C3b。PM 12-10 の処分） |
| H2 | `--note` の mem の拒否では、契約の task の行も**残らない**（全部を戻す）。exit は mem の終了コードのまま（C4） |
| H3 | 新しい CLI と古いサーバー（能力の一覧にトークンが無い）: **起点で分ける**。端末の起点は今の別々の要求の形で送り、stderr に 1 行の注意を出す。端末以外の起点は断る（exit 2、I7 で固定）。能力の確認の失敗は、どの起点でも断る（C7・C8） |
| H4 | 新しい公開 API `POST /api/worktrees/:id/send-operation`・能力 `send-operation-v1`・応答の欄 `policy.stage`・応答の code `RELAY_ENDPOINT_UNRESOLVED`（新しい route だけ）・`OPERATION_BUSY`（どちらも exit 99、再送してよい）を**足す**（C1・C15・C16） |
| H5 | CLI の中断の意味の変化を**この形でよい**とする（要求を送った後は、サーバーが打鍵まで進みうる。打鍵の直前に中断を確かめ、届いていれば打たない。C14）。〔第 3.2 版〕打たなかったときの `not_sent` は証明つき、打ったかどうか分からないときは `unknown`（#4535。§1.2 Z2） |
| H6 | 端末から ad-hoc の instance へ `--agent antigravity --reply-to` で送る形を**直す**（今の exit 0 → exit 33。relay の規則 0 の破れの直し。C11b）。docs の既知の制限と CHANGELOG に、直ったことを書く。**PR1a 時点の今**: #4496 で既に exit 33・何も残らない（C11b の注）。決定はそのまま |

以下は、人に伺ったときの問いの記録（決定の根拠として残す）。

#### 伺った問い（公開の契約の変更だけ。§5.1 の表とあわせて）

| # | 問い | 選択肢 | 推奨 |
|---|---|---|---|
| H1 | 〔履歴: 11-19 に伺った問い。12-10 に 34 で置き換えた（§8.1 H1（12-10））〕送信の途中で宛先が変わった（何も書いていない・再送してよい）の exit（C3） | (a) **31 を流用する**。31 の定義（`RoleExitCode.CONFLICT`、`src/cli/types/index.ts:705`: 「誰かが先に変えた。断られた書き込みは何も変えていない」）の docs を「送信の宛先の食い違いを含む」と書き換える<br>(b) 新しい番号を足す | (a)。意味（先に誰かが変えた・何も変えていない・再送してよい）が今の 31 と同じで、エージェントの分岐を増やさない |
| H2 | `--note` の mem の拒否で、契約の task の行が残らなくなる（C4。今は `failed` で残る） | (a) 残らない（全部を戻す）<br>(b) 今と同じく `failed` で残す（S2 の外で書く） | (a)。I1 と同じく「断られた操作は何も残さない」にそろう。exit は mem の終了コードのまま |
| H3 | 新しい CLI と古いサーバー（能力の一覧にトークンが無い）で、**端末の起点の**書き込みのフラグを伴う送信をどうするか（C7）。端末以外の起点は、答えにかかわらず断る（I7） | (a) 断る（exit 2。「サーバーを同じ版に更新してください」）<br>(b) 今の別々の要求の形で送り、stderr に 1 行の注意<br>(c)（第 2 版の案。第 3 版では I7 に固定した）起点で分ける。端末（人）は (b)、それ以外（エージェント・Schedule・不明。stderr を読まない呼び手）は (a) | (c)。エージェントからの送信で、既知の穴（K1・K2）の形を黙って使わない。人の端末は使い続けられる。能力の確認の失敗は、どれでも断る（C8） |
| H4 | 新しい公開 API `POST /api/worktrees/:id/send-operation` と能力 `send-operation-v1`、応答の欄 `policy.stage`、新しい応答の code `RELAY_ENDPOINT_UNRESOLVED`（新しい route だけ。既存の `POST /api/relays` は変えない）・`OPERATION_BUSY`（どちらも CLI は exit 99、再送してよい）を足してよいか（C1・C15・C16） | 足す／足さない（足さないなら案 A は取れない） | 足す |
| H5 | CLI の中断の意味の変化（C14）。要求を送った後に Ctrl-C しても、サーバーが打鍵まで進みうる（打鍵の直前に中断を確かめ、届いていれば打たない） | (a) この形でよい<br>(b) 中断を届けるため、CLI が要求の取り消しの要求を別に送る（新しい API がもう 1 つ要る） | (a)。今の `/send` を送った後の Ctrl-C も、サーバーが打鍵まで進む（新しい route でも、打つかどうかの境目が `/send` から操作の全体へ広がるだけ） |
| H6 | 端末から、名簿に無い ad-hoc の instance へ `--agent antigravity --reply-to` で送る形（C11b）が、今は成功（exit 0。relay が開き打鍵される）で、新しい形では exit 33 になる（伺った時点の記録。PR1a 時点では #4496 で既に exit 33）。relay の規則 0（どの起点でも antigravity の端の relay を断る、#4437 の決定）の破れを直す変化 | (a) 直す（exit 33）<br>(b) 端末の起点だけ今のまま（規則 0 の破れを既知の制限として docs に書く） | (a)。規則 0 は起点を問わない決まりで、今の成功は判定する tool の取り違えによるもの。docs の既知の制限（0.53.0 の CHANGELOG）にも、直ったことを書く |

### 8.2 PM が範囲の中で決めること（推奨）

| # | 事項 | 推奨 |
|---|---|---|
| P1 | 案 A か案 B か | 案 A |
| P2 | 冪等（`operationKey`）を Sprint 9 に入れるか | 入れない（PR3。打ち直しの二重は I1 の範囲の外として docs に書く） |
| P3 | 確定の後の失敗で、名簿の登録（ロールあり）とロールの設定を残すか | 残す（今と同じ）。ロールなしの登録は今と同じく送れた後だけ（C13） |
| P4 | #4479 を PR1b に含めるか | 含める |
| P5 | 表が大きすぎるときに畳む軸 | 申告ありの軸 |
| P6 | プロセスの停止の残りを、Sprint 9 では既知の制限とするか（§4.4） | する（起動の時の照合は PR3 と一緒に） |
| P7 | 打鍵の前の要求の中断を not_sent にするか（§4.2 S3） | する |
| P8 | await の網羅の静的な検査を入れるか（§4.3） | Sprint 9 では入れない（安全の根拠は I3c） |

- 〔第 3.3 版〕PR1b の前に決めた事項（U1〜U3 は 11-21、U4・U5・U7・Z2 の読み・照合 P16・P17 は 12-17）は §8.3 にまとめた。どれも PM の範囲で、公開の契約の変更は無い

### 8.3 PR1b の前に決める未確定（PR1a で一覧し、PM が 11-21 に決めた）

PR0 の表とそのレビュー（`s9/review-4466-pr0-codex-r2.md` の新規 P1 1・2）で、設計が決めていない点が出た。各項目に推奨と根拠を書き、PM の決定（11-21）を最後の列に書いた。3 つとも推奨の (a)。

| # | 未確定 | 選択肢 | 推奨 | 根拠 | PM 決定 11-21 |
|---|---|---|---|---|---|
| U1 | §4.1 の成功の応答の `policy` の形 | (a) PR0 の表の案: `policy.target.tool` と、relay があれば `policy.relay.from` / `policy.relay.to`（判定した tool）<br>(b) 成功では `policy` を出さない（§4.1 のまま） | (a) | §6.1 の ad-hoc の `--agent codex` の対照（`to` の判定に codex が使われる）と §6.3 の変異「`to` を名簿から解決し直す」は、応答に判定した tool が無いと観測できない（打鍵先の instance だけでは、`to` の規則 0 がどの tool で判定されたかを見分けられない）。(b) なら §6.1 の期待を DB の外の観測に書き換える必要がある | **(a)**。成功の応答に `policy.target.tool` と、relay があれば `policy.relay.from` / `policy.relay.to` を載せる（§4.1） |
| U2 | 同じ要求で宛先の方針（`TOOL_POLICY_DENIED`）と relay の規則 0（`RELAY_TOOL_POLICY_DENIED`）の両方が断るとき、どちらの code を返すか（§4.2 (b) は 1 宛先 → 2 relay の順、§6.1 の解決の食い違いの行は「規則 0 の理由」を期待） | (a) relay を先（`RELAY_TOOL_POLICY_DENIED`）<br>(b) 宛先を先（`TOOL_POLICY_DENIED`。§4.2 (b) の番号のまま） | (a) | 今の書き込みの API の判定（`findWriteToolPolicyRefusal`、`write-tool-policy.ts`）は relay を先に判定する（CLI が relay を打鍵の前に開く順）。(a) なら C11a と、この共通の書き込みの判定（tasks・roles）と同じ code になり、§6.1 の期待とも合う（PR1a r1 で根拠を限定した: 旧 CLI のすべての経路と同じになるわけではない。ロールなし・契約なしで先に Auto-Yes を有効にする経路は、Auto-Yes の route の方針が先に断るので `TOOL_POLICY_DENIED` になる）。exit はどちらも 33 で変わらない。(a) を採るなら §4.2 (b) の 1 と 2 の順を入れ替える（判定の集合は同じ） | **(a)**。relay を先に判定し、両方が断るときは `RELAY_TOOL_POLICY_DENIED`（今の経路と同じ code）。§4.2 (b) の 1 と 2 の順を入れ替えた（§4.2 (b) の「判定の順」） |
| U3 | §5.1 C6 の名簿の拒否の応答の code | (a) `invalid_request`（PR0 の表の案）<br>(b) 新しい code（例 `ROSTER_LIMIT_EXCEEDED`）を足す | (a) | 今の `POST /instances/roles` は上限で 400 を返し、同じ値を `error` の欄に載せる（`roleErrorResponse`）。新しい code を足すと H4 の公開 API の追加が増え、CLI の写し（exit 2）も同じ。ただし欄の名前が `error` から `code` に変わるので、PR2 の CLI の写しで両方を読むことを確かめる | **(a)**。`invalid_request`。新しい code は足さない。PR2 の CLI の写しで、`error` の欄（今の `POST /instances/roles`）と `code` の欄（新しい route）の両方を読むことを確かめる（§5.1 C6） |

#### 第 3.2 版で出た未確定（PR-D の照合で出た。〔第 3.3 版〕PM が 12-17 に決めた）

決定の記録は Issue #4466 のコメント（2026-12-17、PM）。案と根拠は `runs/2026-12-17/s20/enabler-4466-decisions.md`。どれも公開の契約に当たらない（U4 は新しい `reason` を足さないので、人に伺う要が無くなった）。

| # | 未確定 | 選択肢 | 出どころ | 〔第 3.3 版〕PM 決定 12-17 |
|---|---|---|---|---|
| U4 | S2 (a) の 409 `SEND_TARGET_CHANGED` の本文の `reason`・`target`・`current`・`requestId` の値。今の `reason` の一覧は `worktree-gone`・`target-gone`・`tool-changed`・`dispatch-changed`・`unreadable`・`other`（それ以外。`src/components/worktree/send-refusal-notice.ts:22-28`）。`requestId` は柵の ticket の id（`send-fence-outcome.ts:204`）で、S2 には ticket が無い。〔r1〕名簿の版の食い違いは C3b（`roster_changed`・31）に分けたので、ここには入らない。宛先の食い違いと名簿の版の食い違いが同時のときにどちらを返すかも、ここで決める | (a) 今の値に写す（`other` を写し先の候補に含めるかも決める）<br>(b) 新しい `reason` の値を足す（画面の写し `SendTargetChangedReason` と辞書に当たる）<br>`requestId` は null か、新しい route の要求の id か | Z1（code を揃えたことで、本文の形も #4534 に揃える要が出た） | **(a)**。今のサーバーの 5 値だけ（`other` はサーバーが出さないので写し先にしない）。柵と同じ判定関数で S2 の中で出す。`requestId` は null。宛先（34）と名簿の版（31）が同時に違えば 34 を先（§4.2 (a)）。〔第 3.3 版 r2〕どの条件で 34 になるかは §4.2 (a) の「34 の規則」（柵の判定と、元の options での読み直しの比べの和）。「柵と同じ判定関数で出す」は `reason` の値の決め方で、34 の判定を柵の `confirm` だけに狭める意味ではない |
| U5 | S2 を戻したときの `relay-request-parent`（#4492 PR1 の観測の 1 行）の扱い。I10 では集めて捨て、`send-operation-rolled-back` だけを出すが、#4492 の観測は拒否のときこそ要る（`relay-service.ts:1010-1018` のコメント） | (a) 捨てる（I10 のまま）<br>(b) 戻しても出す（観測の行は DB を変えない）<br>(c) `send-operation-rolled-back` の 1 行に載せる | Z6（Issue の B4） | **(b')**。戻しても 1 行出す。1 操作に 1 行（答えになった判定のもの）、トランザクションが閉じた後に、rolled-back より前（§4.2 (d)） |
| U7 | 新しい route の S3 が、`/send` の段の関数を呼ぶとき #4534 の送信の柵（ticket。`send/route.ts:567-569` の `openSendTicket`）を通すか。通すなら h-S3 の期待（§6.3）と I2・§4.4 の書き方を直す。PR0 は U7 に依存する期待を置かない | (a) 通す<br>(b) 通さない（I2・§4.4 のまま） | 独立レビュー r1 の必須 1（Z1） | **(a)**。S2 の三つ組で ticket を開き、起動と打鍵を `ticket.run` の中で。柵の拒否は S4 へ（I2・§4.2 S3・§4.4）。〔第 3.3 版 r2〕ticket は S3・S4 を包む finally で必ず閉じる（§4.2 S3 の「ticket を閉じる責任」） |

- 〔第 3.2 版の注（Z2。〔第 3.3 版〕下の表の Z2 で決めた）〕S4 の「relay を取り消す」は第 3.1 版の決定のまま（失敗ならいつも取り消す）、としていた。develop の今との食い違いの事実: CLI は relay を証明つきの `not_sent` でこの送信の relay のときだけ取り下げる（`src/cli/commands/message-dispatch.ts:131-133`・`:344-349`、#4600）。route の relay の台帳も、打っていないと言える試行のときだけ `failed` にし、`unknown` の試行は `unknown` のまま（`src/lib/relay/relay-bind.ts:424-428`、#4601）

#### 〔第 3.3 版〕照合（claude-6、12-17）で出た未確定（PM が 12-17 に決めた）

| # | 未確定 | 選択肢 | 出どころ | PM 決定 12-17 |
|---|---|---|---|---|
| Z2 | S4 の「送っていなければ」の読みと、relay の取り消しの基準（第 3.2 版は「PM の確認を取る」のまま） | (a) 4 つ（タスク・relay・grant・note）を 1 回だけ決めた `sendOutcome` で分ける。`unknown` では relay を `unknown` に置く<br>(b) 第 3.2 版のまま（relay はいつも取り消し、grant と note は `not_sent` だけ）<br>(c) いつも全部戻す | 照合 Q3 | **(a)**。今の CLI（`message-dispatch.ts:125-133`・`:344-352`）・route の台帳（`relay-bind.ts:415-432`）と同じ後始末（§4.2 S4・I6）。〔第 3.3 版 r2〕台帳と service の答えを読む順と、予約が取れなかった relay の後始末は §4.2 S4 の「読む順」 |
| 照合 P16 | §5.1 C3b の `roster_changed` を返す欄 | (a) 送信の系統の形（`code`・`roleSettings`・`sendOutcome`）<br>(b) 管理の形（`error` に code）<br>(c) 大文字の `ROSTER_CHANGED` | 照合 Q4 | **(a)**。`roleSettings` を必ず載せる（無いと CLI が 31 にしない、`role-failure.ts:68-70`）（§4.2 (a)・§5.1 C3b） |
| 照合 P17 | 試験の hook の src の側の差し込み口 | (a) src に空の関数だけのモジュール、試験は `vi.mock`<br>(b) src に試験用の setter<br>(c) 環境変数 | 照合 Q5 | **(a)**。S2 の中には置かない（§4.3） |

---

## 9. 未確認・レビューで見てほしい点

1. `/send` の段の関数（起動・打鍵・relay の予約・ask の予約）を、判定済みの宛先を受ける形で切り出せるか。`handleSend`（`send/route.ts:111`）の境目は PR1a で確かめる
2. mem の書き手の解決の「読みだけ」の版（incarnation を作らない）を作れるか（`mem/service.ts:226-230`）。作れないなら、S1 では書き手を解決せず、S2 で解決する
3. `resolveRelaySession` を S2 の中で同期に呼べるか（`relay-session-ref.ts:62-77`）
4. 表の直積の行の数と、実行の時間（PR0 で数える）
5. `request.signal` が、Next.js の route で CLI の切断を反映するか（S3 の中断の確認）
6. **既知の限界（記録）**: relay の行は端を `{worktreeId, instanceId}` だけで持ち、`toTool` を記録しない。配送（`relay-delivery.ts`）は名簿から tool を解決し直す。このため I2 の「決めた値を持ち回る」は、作成と打鍵までで、配送には届かない。ad-hoc の `--agent codex`（既定は claude）の relay は、配送では claude の pane を見る。方針の破れではない（antigravity なら配送の規則 0 が取り消す、#4456 (5)）。relay の行に tool を記録するかは、別の Issue で考える（PM が追跡を決める）
   - 〔第 3.2 版〕#4538（#4790）で、relay の行に要求元（`from`）の名簿の tool（`requester_tool`）が入った（名簿から解決できたときだけ。`relay-db.ts:119-151`）。`to` の端の tool はまだ記録しないので、この限界は `to` について残る
7. 〔第 3.3 版〕Z2 の S4 で relay の台帳を書く関数（読んで確かめた範囲と、残り）:
   - 確かめた: S4 の relay の送信の状態は、今の `/send` と同じく `RelaySendBinding.finishSettled`（`src/lib/relay/relay-bind.ts:346`）で決めて書ける。書き込みは `settleRelaySendState`（`src/lib/db/relay-bind-db.ts:430`）の UPDATE 1 つで、自分でトランザクションを開かないので、S4 の 1 トランザクションの中で呼べる。条件は、S3 が `reserveRelaySend`（`relay-bind.ts:158`）で予約し、`binding.hooks()` を `sendUserMessage` の入力の境目に渡していること（境目の記録が無いと、送れても `unknown`〔`noInputBoundary`〕になる、`relay-bind.ts:389-397`）
   - 〔第 3.3 版 r1〕確かめた（確かめ `check-4466-v33.md` の (4) の読み）: (1) 予約（`reserveRelaySend`、`relay-bind.ts:158-196`）の中の書き込みは `reserveRelayBind` の UPDATE 1 つ（`relay-bind-db.ts:311-322`）で、自分でトランザクションを開かず、`RelaySendBinding` の constructor にも副作用は無い（`relay-bind.ts:223-227`）。S2 (c2) の中でも S3 の頭でも呼べる。ただしログが 2 つその場で出る（成功の `relay-bind-reserved` `:195`、例外の `relay-bind-reserve-failed` `:186`）ので、S2 に置くなら集める口が要る（I10。戻したのに「予約した」が残ると事実と違う）。**置き場は PR1b で選ぶ**: S2 (c2) なら予約の拒否は S2 の拒否（例外で戻す、I3a）で、ログを集める口が要る。S3 の頭なら確定の後の失敗（S4、`not_sent`）で、要るものは無い。(2) `cancelRelay`（`src/lib/db/relay-db.ts:403-417`）は UPDATE 1 つで、自分でトランザクションを開かず、ログも配信も無いので、S4 のトランザクションの中で呼べる。今の取り消しの道の `withdrawRelay`（`relay-service.ts:1116-1131`）は配送中の claim の確かめと `relay-cancelled` のログ（`:1129`）もするので、使うならログを集める。順は S4 の 2 のとおり（台帳を `failed` にしてから取り消す）。〔第 3.3 版 r2〕S3 の頭に置く場合の、予約が取れなかった relay の後始末は §4.2 S4 の「読む順」⑤。〔第 3.3 版 r3〕S3 の頭を選ぶと、「何も打っていないのに 409 `RELAY_BIND_CONFLICT`・`unknown`」の組が出る（S2 のコミットから予約までに relay が閉じた・期限が切れた、`relay-bind-db.ts:352-358`）。S2 (c2) なら予約は同じトランザクションの中なので出ない。上の「S3 の頭なら要るものは無い」は、この組を除いて読む
8. 〔第 3.3 版 r1〕U4 の読み直しの、ほかの形（PM の補足 12-17。再現 `repro-4466-v33-m1.md` の未確認 2 点）:
   - relay の端に、既定の解決と同じ形の穴は無い（確かめた）。`tryResolveRelayDeliveryTarget`（`src/lib/relay/relay-session-ref.ts:111-146`）は端の `instanceId` だけで `resolveSessionTarget` を呼ぶ（`requestedCliTool` を渡さない）。端はいつも `instanceId` を持つ（`RelayEndpoint`）ので、名簿の行があれば名簿、tool の名前の id なら `primary`、どちらでもなければ worktree の既定を**読む**（`resolve-session-target.ts:152-199`）。`fallback` は `null` にする（`relay-session-ref.ts:119-126`）。`relaySendTicketInit` の `confirm` は読み直した tool を比べる（`send-target-names.ts:95-97`）ので、既定の変化は `tool-changed` になる。tool の名前の id（`primary`）は既定を読まないが、tool が id で決まるので変わりようがない
   - `--agent` だけの送信（`instanceId` 無し・`requestedCliTool` あり）は、S1 も S2 も `explicit` で要求の tool に解決し、既定を読まない（`resolve-session-target.ts:142-147`）。既定が変わっても宛先の食い違いではない（読み。打つ tool は要求のまま）。PR0 の表にこの形の h-S2 の行は無い（確かめた。`table.ts` の h-S2 の `default` の行は `target: { instanceId: '' }` で `agent` を持たず〔`:275`〕、`--agent` を持つ行〔`:139`・`:293`・`:295`〕は名簿に無い id つきで割り込みが無い。本文の組み立ては `instanceId` が空だと `target` を送らない〔`:312`〕）。§6.1 に対照の行として足した。**未確認、PR1b の最初に確かめる**: 新しい route が `target: { agent }` だけの本文を受けたとき、S1 の解決にその options をそのまま渡すこと（§4.1 は「名指しが無ければ既定」とだけ書いている）
9. 〔第 3.3 版 r3〕PR1b・PR2 の項目（確かめ `check-4466-v33-r2.md` の補足 (1)・(2)。当て直しを止める理由ではない）:
   - (1) **PR2（CLI の写し）**: 今の CLI は `RELAY_BIND_CONFLICT` を本文の `sendOutcome` より先に読み、`sendOutcome: 'not_sent'` を載せても `unknown`・relay は自分のものでない（`relayOwned: false`）と読む（`src/lib/send-outcome/classify-send-answer.ts:165-169`。`sendOutcome` を読むのは `:172`）。このため relay・grant・note を CLI からは取り消さず、exit 99 で「another copy of this request already holds the relay」の注を出す（`src/cli/commands/message-dispatch.ts:131-133`・`:211`・`:354-355`）。§4.2 S4 ⑤ の組（S3 の頭の予約で relay が閉じていた）では「別の写し」は無いので、この注の文は利用者を誤らせる。事実の値（`unknown`）はサーバーと食い違わない。PR2 で、新しい route の答えに対する注の文を直すか（例: relay が閉じていた、と言う）を決める。`RELAY_BIND_INVALID`・`RELAY_BIND_FAILED` は今の CLI でも `not_sent` に読まれる（`classify-send-answer.ts:67-76`・`:172-189`）ので、項目は CONFLICT だけ。未確認: `consultRelay: true` で CLI が relay の送信の状態を問い合わせたとき、⑤ の CONFLICT の relay（予約の前に閉じた relay で、送信の状態は `awaiting` のまま）がどの事実に読まれるか
   - (2) **PR1b（試験）**: §6.1 の「`bodyStarted` は偽で `dispatchUnknown` が真」の行は、PR0 の偽の CLI ツールのままでは作れない。今の偽のツールの `sendMessage` は `noteInputStart()` を呼ぶだけで（`tests/integration/send-operation-table-4466.test.ts:67-70`）、`noteDispatchStart` を呼ぶ道が無い。src は変えず、試験ファイルの中の追加で作る: 偽のツールの `sendMessage` で `noteDispatchStart()`（柵の確認 `instance-input-lock.ts:1010` の後に `dispatchUnknown` を立てる、`:1017`）→ 名簿の tool を変える → `noteInputStart()`（`bodyStarted` を立てる前の `fenceConfirm()` で断る、`:956`・`:959`）の順に呼ぶ。名簿を変えずに `noteDispatchFailed('not_sent')`（`:1035`）を挟む形で、`not_sent` に戻る対照も作る。限界: OpenCode の実物の dispatch の確認の道（`terminal-fence.ts:316-335`）は通らない。旗の組み合わせの行としては足りる（読み）

---

## 10. 設計レビューの処分（第 2 版）

- 処分の語: 採用（設計を直した）・却下（理由つき）・未解決（次の手つき）
- P1 は全部を設計で塞いだ

### 10.1 レビュー A（安全の不変条件）

| 指摘 | 処分 | 反映した節 |
|---|---|---|
| P1-1 S2 (c) の書き込み関数の拒否がロールバックに結び付かない（規則 0 を含む） | 採用（I3a: S2 の拒否は全部例外で戻す。I3b: (c) が断りうることを (b) で同じ解決の関数で先に判定し、端の解決の例外は断る。試験に解決の食い違いの行と、`return` にする陽性対照） | §2、§4.2、§6.1、§6.3 |
| P2-1 変異が等価になる・観測が行の数だけ | 採用（変異を「赤になる形」に置き換えた。観測を表の中身の snapshot の差分と DB の外に広げた） | §6.1、§6.3 |
| P2-2 await の数の試験は自己参照 | 採用（安全の根拠を I3c に置き、hook は S2 の直前の 1 点に。網羅は静的な検査で、Sprint 9 では入れない） | §2 I3c、§4.3、§8.2 P8 |
| P2-3 grant の (e) はコミットの後で断られうる | 採用（shutdown と `onlyIfOff` を (b) へ。`onlyIfOff` は断らず「既に on」として扱う） | §4.2 (b)・(e) |
| P2-4 確定の後のクラッシュ・例外・中断が I6 の外 | 採用（S3 を try/finally にし、必ず S4。中断は打鍵の前に not_sent。プロセスの停止は Sprint 9 の既知の制限で、照合は PR3 と一緒に） | §2 I6、§4.2、§4.4、§8.2 P6・P7 |
| P2-5 env の基準はファイル、S1 は書き込み無しではない | 採用（env はコミットの後の S3 の頭で書く。S1 は読みだけの関数にし、incarnation の作成は S2 へ） | §4.2、§1 |
| P2-6 能力の確認の失敗を古い経路への格下げにしない | 採用（`serverResolvesSessionTargets` と同じ形。失敗は exit。新しい route の失敗で切り替えない） | §2 I7、§4.6、§5.1 C8 |
| P3-1 拒否の優先順位（33 を先に） | 採用（S0 の早い判定。I9） | §2 I9、§4.2 S0、§6.3 |
| P3-2 `IMMEDIATE` | 採用 | §4.2 |
| P3-3 note の書き手の欄 | 採用 | §4.1 |
| P3-4 冪等の材料と打ち直しの二重 | 採用（I1 の範囲の外に明記。PR3 で既存の key を参考にする） | §2、§7 |
| P3-5 行番号・範囲の外・ロールバックの後のログ | 採用 | §1、§2、§4.2 (d) |

### 10.2 レビュー B（公開の契約・互換・PR の分け方）

| 指摘 | 処分 | 反映した節 |
|---|---|---|
| P1-1 契約の中身を受けるのは実コードと食い違う | 採用（`contract: { path }`。サーバーが `loadTaskContract` で読む今の形） | §4.1、§1 |
| P1-2 契約の変更の一覧が無い・mem の拒否の結果が変わる | 採用（§5.1 の表 C1〜C10。人の了承の要否つき。docs の直す場所を列挙） | §5.1、§8.1 |
| P2-1 Q4 の推奨が不整合 | 採用（31 の流用か新しい番号かを人に伺う H1。流用なら 31 の docs の定義を書き換える契約の変更として扱う）。〔第 3.2 版〕12-10 の人の答えで 34（#4534）に置き換え、31 の docs の書き換えは取り消した | §8.1 H1 |
| P2-2 古いサーバーの経路 (a) は I7 に反する | 採用（能力の確認の失敗は断る。トークンが無い古いサーバーは H3 で人に伺う。推奨は起点で分ける。逆向き（古い CLI）は K1・K2 が残ると明記） | §2、§4.6、§8.1 H3 |
| P2-3 PR0 の `it.fails` と PR1 が合わない・PR1 が大きい | 採用（`it.fails` を 2 種に。PR1 を切り出しと新しい route に分け、revert の扱いを書いた） | §7 |
| P2-4 #4420・他の設計との接続 | 採用（#4420 は既存の code・同期の数え方。PM の決定。#4479 は PR1b。#4437・#4449 の根拠の場所。`/send` の判定の持ち回り） | 冒頭、§2 I8、§4.2、§5.1 C5、§7 |
| P2-5 Issue の組み合わせの漏れ | 採用（軸と本文の欄を足した。brief の応答は持ち回る。ロールの保存の変異を足した。after-send の判定の入力は持ち回るので変わらない） | §4.1、§4.4、§6.1、§6.3 |
| P3-1 能力の版の上げ方 | 採用 | §4.1 |
| P3-2 `operationId` の使い道 | 採用（出さない） | §4.1 |
| P3-3 `target` の欄の正当化 | 採用 | §4.1 |
| P3-4 画面は変更なし | 採用 | §4.5 |
| P3-5 再送してよいかの表 | 採用 | §5.1 |
| P3-6 ファイル名の確認 | 確認として受けた（変更なし） | — |

- 却下 0 件・未解決 0 件

### 10.3 第 2 版の確かめ（`verify-4466-v2.md`）の処分（第 3 版）

| 指摘 | 処分 | 反映した節 |
|---|---|---|
| A P1-1 の残り 1（`resolveRelaySession` は例外を中で受けて fallback を返す） | 採用（失敗を値で返す `resolveRelaySessionStrict` を足し、作成の経路（S2 と `POST /api/relays`）は strict を使う。配送は今の fallback の版のまま） | §2 I3b、§4.2 (b)2、§5.1 C15 |
| A P1-1 の残り 2（(b) と (c) が見る名簿が違う） | 採用（S2 の順を「(c1) 名簿・ロールの DB の書き込み → (b) → (c2)」に変え、(b) が (c2) と同じ DB の状態を見る） | §2 I3b、§4.2 |
| A P1-1 の残り 3（変異が等価） | 採用（例外を注入する行に替えた） | §6.1、§6.3 |
| A P1-1 の残り 4（食い違いの行の期待が無い） | 採用 | §6.1 |
| N1（P1）ad-hoc＋`--agent antigravity`＋`--reply-to` で規則 0 が別の tool を判定 | 採用（I2a: `to` の規則 0 と打鍵の判定は、実際に打つ tool 1 つで決める。`openRelay` に `toTool` を渡す。PM の確かめでは、今のコードは打鍵には届かないが relay の行と system line が残る。この設計では何も残さない） | §2 I2a、§4.2 (b)・(c2)、§5.1 C11、§6.1、§6.3 |
| N2 system line の配信がロールバックで戻らない | 採用（I10: S2 の中の配信・ログは集めて、コミットの後に出す。mem の `storeFailure` も (b) で先に判定。観測に配信の記録） | §2 I10、§4.2、§6.1、§6.3 |
| N3 `message` と `contract` の両方 | 採用（400 `invalid_request`） | §4.1、§5.1 C18 |
| N4 H3 (b) で端末以外の起点が古い経路へ落ちる | 採用（I7 に固定。H3 は端末だけを伺う） | §2 I7、§4.6、§8.1 H3 |
| N5 中断の確認が打鍵の直前でない | 採用（打鍵の直前の入力の境目で確かめる） | §4.2 S3 |
| 表の漏れ 1 ロールなしの `--register` | 採用（今と同じく、送れた後に S3 で登録。P3 を直した） | §4.2 S3・S4、§5.1 C13、§8.2 P3 |
| 表の漏れ 2 確定の後の失敗の出力 | 採用（失敗の応答に `taskId` などを載せ、CLI は今と同じ順で出す） | §4.2 S4、§5.1 C12 |
| 表の漏れ 3 CLI の中断の意味 | 採用（人に伺う H5） | §5.1 C14、§8.1 H5 |
| 表の漏れ 4 新しい code（端の解決の失敗・busy） | 採用（`RELAY_ENDPOINT_UNRESOLVED`・`OPERATION_BUSY`、exit 99。H4 に入れた） | §5.1 C15・C16、§8.1 H4 |
| 表の漏れ 5 `--note` と Auto-Yes の状態 | 採用 | §5.1 C17 |

- 却下 0・未解決 0

### 10.4 第 3 版の確かめ（`verify-4466-v2.md` の「## 第 3 版」）の処分（第 3.1 版）

| 指摘 | 処分 | 反映した節 |
|---|---|---|
| V3-1 C11 の「今」と人の了承が、端末の起点で誤り | 採用（C11 を AI の起点（C11a、了承不要）と端末の起点（C11b、今は exit 0 で規則 0 の破れ → exit 33、了承が要る）の 2 行に分けた。人への問い H6 を足した） | §5.1、§8.1 H6 |
| V3-2 C15 が既存の `POST /api/relays` を変え、I5 と食い違う | 採用（strict は新しい route だけ。`POST /api/relays` は今の fallback のまま。古い CLI・`ask` の exit と文面は今と同じ。H4 を直した） | §4.2 (b)2、§5.1 C15、§8.1 H4 |
| V3-N1（P3）戻すと方針の拒否の監査の記録が消える | 採用（`send-operation-rolled-back` に code・段・端・tool・起点を載せる） | §4.2 (d) |
| 記録: relay の行に `toTool` が無く、配送で解決し直す | 採用（§9 に既知の限界として書いた。追跡は PM） | §9 の 6 |
| N1 の事実の訂正（確かめ側） | 確認として受けた（C11a・C11b に反映） | §5.1 |

- 人への問いは H6 が増えた（H1〜H6）。ほかの問いの形は変わらない
