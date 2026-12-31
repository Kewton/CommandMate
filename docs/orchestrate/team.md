# 開発体制（ロールつきのチーム）

worktree `mycodebranchdesk` で動かす、このリポジトリの開発体制（2026-11-07 の利用者の決定、Issue #4239）。
リポジトリ内部の開発の手順であり、利用者向けの設定ガイドは別（#4196）: [チームの役割](../user-guide/team-roles.md)。

## 1. 役割

| 役割 | インスタンス | ロール（CommandMate） | 仕事 |
|---|---|---|---|
| PM | `claude` | `project-manager` | 利用者の依頼をブリーフにし、開発リーダーに渡す。進みを見張り、承認の要るものだけ利用者に返す。受け入れはリリースごとに 1 回にまとめて依頼し、並行の本の分け・まとめの判定・main への PR からマージバックまでのマージの停止と再開を決める（§9） |
| イネーブラー | `codex`（`codex-2`）。Codex の代わりは Claude 5（`--instance claude-5`）。Antigravity には AI から頼まない（例外は `ask --headless` だけ。tmux の send・ask・respond・relay は AI からしない。条件は下の「Antigravity の扱い」→ antigravity.md）（§6 の 7） | `enabler` | 設計の事前レビュー（2-4-4）・整合性レビュー（5-2b）・原因調査。読むだけ |
| ジャッジ | `claude-2`（並行の本は新しいセッション） | `judge` | 統合した版の受け入れテスト・リグレッションテスト（UAT）。リリースごとに 1 回まとめ、独立した 2〜3 本に分けて並行し、主が結果をまとめて判定する（§9） |
| 開発リーダー | `claude-3` | `dev-leader` | ブリーフを受けて `/orchestrate` を回す。難易度でワーカーを選ぶ。main への PR からマージバックまでのマージの停止に従い、差し戻しは持ち主として直す（§9・§10） |
| ワーカー | Issue の worktree ごと | — | 易・中＝Command Code（#4238 のマージ後。中は 2026-11-19 から）、難＝Claude opus（Command Code がワーカー起因で 2 回不合格なら opus。**ワーカーの** sonnet は起動・送信で詰まったときの代わりだけ。レビューの代わりは §6 の 7）。割合・回す条件・実験の枠は [command-code.md 1-2b](command-code.md#1-2b-command-code-に回す前提) |

`claude-3` は、agent-health の自動修正ループ（Epic #3047、毎朝 08:30 の dispatch）の送り先も兼ねる。

ロールの正本は `docs/orchestrate/roles/*.md`（人の決定 11-28）。`commandmate roles` の登録はその写しで、直に書き換えない。正本を変えた PR のマージの後に PM が `roles edit <名前> --file <正本>` で写し、`node scripts/orchestrate/roles-sync.mjs check` の exit 0 を台帳に書く。起動の前も check を流し、`differs` なら起動せず PM へ返す。

## 2. 流れ

利用者 → PM → 開発リーダー → ワーカー。

- PM はワーカーへ直接送らない。ワーカーへの指示は開発リーダーが `/orchestrate` の手順で出す
- 開発リーダーは利用者へ直接聞かない。承認が要るもの・判断が要るものは PM へ返し、PM が利用者に返す
- イネーブラーへの依頼（2-4-4・5-2b）は今の `/orchestrate` の手順のまま。送るのは開発リーダー
- ジャッジへの UAT の依頼は PM が送る。`/orchestrate` の Phase 7（UAT）を行うのは、開発リーダーではなく PM がジャッジへ頼む形に替わる

- 手順書の改定・仕組みの導入・設計の方針・Issue の分け方のような高難易度の判断は、Issue にする前・実施する前にイネーブラーへレビューを頼む（`cmate-delegate`）。案は事実と見立てを分け、根拠のファイル・コマンドを添え、「同意の列挙ではなく反対と疑問を優先」と頼む。返ってきた指摘はリポジトリで確かめてから採否を決め、自分の報告に誤りが見つかれば訂正を明記する。イネーブラーが確認で止まったら（exit 10）答えず、選択肢を原文のまま利用者に見せる

- リーダーから PM への結果と案は `workspace/orchestration/runs/$DATE/lead-return-<issue>-<item>.md`、PM の処分は `pm-return-<issue>-<item>.md` に書く。同じ名前に書くと、PM の処分がリーダーの案を上書きする

## 3. PM から開発リーダーへのブリーフ

次の 4 点を含める。

1. 対象の Issue（番号）
2. マージの許可の範囲（どの Issue・どの base まで。無ければ「マージは進めず、マージ可能を報告して止まる」）
3. 止まる条件（例: 不合格が続いた・範囲外の変更が要る・承認が要る）
4. 締めの `DONE:` 行（完了時に最後の行へ出す要約。PM はこの行で完了を読む）

返し・引き継ぎ・送る本文に時刻を書くときは推測しない。書く直前に `date` を実行するか、書くコマンドの中で `$(date +%H:%M)` を使う（並列のレーンで返しが続くと、経過の足し算がずれていく）。

完了の主の合図は relay（`send --reply-to` / `ask --async`）で受け、画面の見張りは従にする。画面を見張るときは `capture --pane --tail N` の末尾の窓だけを grep しない（`--tail` は先頭と末尾の空行を除いた後の最後の N 行で、`DONE:` 行の後に続く出力・入力欄・フッタが窓を埋めると、`DONE:` 行は窓の外へ押し出される）。全行を `LC_ALL=C` で読み、「一定時間変化が無い」で STALL を出す出口を持たせる。雛形の締めの行には実値と紛れない印（`<sha>` など）だけを使い、自分の送信や雛形の行を DONE と数えない。

## 4. agent-health の依頼とブリーフが重なったとき

開発リーダー（`claude-3`）は同時に 1 つの run しか回さない。agent-health の依頼（08:30）と PM のブリーフが重なったら、
先に受けた run を終えてから次に進む。並行して 2 つの run を回さない。
これを **claude-3 の予約**（`scripts/agent-health/claude3-reserve.ts`、Issue #4243。設計は [docs/design/claude3-dispatch-exclusion-4243.md](../design/claude3-dispatch-exclusion-4243.md)）で守る。
PM も dispatch も、予約を持っている間だけ `claude-3` に送る。片方が持っている間、もう片方は送らない（dispatch は待たずに `skipped-busy` を記録して終わり、PM のコマンドは exit 3 で止まる）。

手順の細部（番号は同じ）: [agent-health-dispatch.md](agent-health-dispatch.md)

1. **予約**: `reserve` の token を mem にも書く
2. **送信**: `send --token` だけで送る（素の send は使わない）
3. **解除**: `DONE:` を読んだら `release`
4. **PM の再起動後**: `status` で token を見て `takeover`
5. **自動依頼の run が外せなかったとき**: 完了の印があれば `takeover`、無ければ人
6. **導入時**: 両方の `status` の `dir=` を比べる
PM が素の `commandmate send` を打つことを仕組みで止めるのは未対応（追跡）。`claude-3` へは `npx tsx scripts/agent-health/claude3-reserve.ts send` だけで送る（手順 2）。

手で着手する Issue に `agent-health` / `catalog-drift` / `metrics` のラベルが付いていれば、着手のときに `gh issue edit <N> --add-label auto-dispatched` を付けてコメントを残す。付けないと、翌朝の自動依頼（`src/lib/agent-health/dispatch.ts`）が同じ Issue を `claude-3` に送り、ブランチ・PR が重なる。自分で起票する Issue には、自動の修正に回したいもの以外これらのラベルを付けない。

## 5. UAT の結果の返し方（Phase 7）

UAT はジャッジ（`claude-2`）が行い、結果はジャッジ → PM → 開発リーダーの順で返す。不合格の修正ループ（`/uat-fix-loop`）は開発リーダーが回す。
修正ループ内の再UAT（`/uat-fix-loop` の Step 5 の `/uat`）と全 Issue の回帰確認も同じで、開発リーダーが自分で `/uat` を回さず、PM 経由でジャッジに頼み結果を待つ。
開発リーダー以外の人が 1 人で `/orchestrate` を回す場合（今の運用）は、`orchestrate.md` の Phase 7 の手順のままでよい。
UAT を起こす worktree は、run-lock を machine-lock に載せた #4288 PR1b を含む develop を取り込んでから起こす（経緯: [history.md](history.md)）。

## 6. 直しとレビューを収束させる規則

経緯: [history.md](history.md)

1. **1 回目のレビューで網羅させる。** 高リスクの変更の最初の 5-2b と PM の Claude レビューで、レビュアーにすべての return・throw・書き込みの表と、入力・状態の組み合わせの表を作らせる。なぜ: 穴を 1 回ずつ見つける往復を 1 回に縮めるため
2. **高リスクは最初から不変条件で書く。** 送信の経路と relay・ロック・データ（migration・DB の書き込み）・公開の API と CLI の契約・**ゲートと検証の定義の変更**は、設計と最初の契約から「不変条件＋全組み合わせの表の試験＋先に赤」で書く。なぜ: 枝ごとの場合分けは組み合わせの数だけ確かめ漏れを生む。この規則（1・2・6 の不変条件・全組み合わせの表・同じ種類の 2 回目で止める）の適用範囲は、この 5 つ（送信の経路と relay・ロック・データ（migration・DB の書き込み）・公開の API と CLI の契約・ゲートと検証の定義）の変更に限る。それ以外は下の 10 の速い道でよい
   - 判定した値で実行する。判定と実行を同じ値・同じ時点で行い、「拒否の後に取り消す」形（途中で落ちると残る）は禁止。待ちの間の差し替えで判定を迂回される（段 6 の L1・L2 PR1・L2 PR2）
   - 静的な検査の試験は、脅威の範囲を冒頭に書き、許可リストと構文で判定する（docs/orchestrate/contract.md#2-4-静的ガードの試験の書き方）
   - 着手の関門（表の生成元の欄・表の試験のコミットが先・書き手の交差）と写しの数 n→m: 本文: [plan-check.md](plan-check.md#1-4-高リスクの-issue-の着手の関門と写しの数)
3. **PR を危険の境目で分ける。** 送信の経路・ロックを画面の変更と同じ PR に入れない。目安は数百行・20 ファイル程度（目安であってゲートではない）。なぜ: PR が大きいほどレビューの回数が増えた
4. **API は呼び手と同じ PR で作る。** 呼び手の無い組み合わせは引数の検査で拒否し、広げるのは呼び手を作るとき。なぜ: 使われない組み合わせを P2 として直し続けた
5. **P2 の処分に「狭めて塞ぐ」を必ず選択肢に入れる。** 今の呼び手が通らない経路は、まず拒否で塞ぐ。なぜ: 「広げて直す」だけでは穴が増え続けた
6. **同じ種類の穴が 2 回出たら止める。** 直しを送る前に止め、作業に関わっていないイネーブラーに共通の原因を調べさせてから直しを出す。なぜ: 同じ種類の 2 回目で止まらず往復が続いた
7. **レビュアーの代わり。**
   - Codex の週の上限が切れたら、レビューは Claude 5（`--instance claude-5`、ロール `enabler`）に頼む。止まっていれば 1 行の send で起動してから送る
   - 上限が回復したら（codex の画面の weekly limit の表示で確かめる）Codex に戻す。Claude 5 は戻した後に止めてよい
   - 上限以外の Codex の不調（接続など）の代わりも Claude 5（`--instance claude-5`）。Antigravity には頼まない
   - `codex-2` は `codex` と同じアカウントの上限を共有するので、上限の対策にならない（stream disconnected のような個別の不調で `codex-2` へ振り替えるのは従来どおり）
   - Command Code のレビューが使えないときは、Claude Code の Sonnet で代える（読むだけ・ほかのレビューの結果は見せない）（人の決定 12-02。ワーカーの代わりとは別。ワーカーは本体の 3-5）
8. **見通しは実績の率で幅を出す。** 本文: [verify-queue.md](verify-queue.md#見通しを実績の率で幅を出す)
9. **「使っていない」「同じ条件だ」「生きている」を、外れうる観測から推測して許可に使う設計は、同じ種類の 2 回目で形を変える。** 観測を足して塞ぐのをやめ、(a) 推測を人の確認に置き換える（#4430 → 人の確認で消すコマンド）、(b) 推測が外れても安全側に倒れる範囲にだけ使う（観測は「残す」「待つ」側にだけ効かせる）、(c) 生存・同一を示す専用の印を作る（#4463 の心拍、#4433 の env-clean の listeners: 兄弟・祖先から持ち主を推すのをやめ、起動した側〈今は `commandmate start --daemon`〉が残す記録と process group・leader の起動時刻で確かめたものだけ免除）、のどれかに設計を替える。外れたら合格になる・消える・打ち切る向きの推測は、ゲートと受入条件を弱めることになる
10. **易しい bug の速い道**（人の承認 2026-11-21）。本文: [difficulty.md](difficulty.md#1-2b-易しい-bug-の速い道)
11. レビュー・真因の調べ・審判を頼む前に、席ごとに `scripts/orchestrate/seat-involvement.mjs` で関わりを探す: [exit-codes.md](exit-codes.md#1-5-seat-involvement-の-exit-code)

## 7. WIP の上限とレーンの組み方

- PM はレーンを足す前に未マージのブランチ数を数える（`node scripts/orchestrate/flow-wip.mjs check`。exit 60 なら上限で、新しいレーンを入れずマージを先にする。上限は `.commandmate/flow.yaml` の `wip.total`）
- 計画を出す前と、レーンを起動する（依頼を送る）前に、全レーンの分を `node scripts/orchestrate/flow-preflight.mjs` で見て、出力（stderr に出る）を計画に貼る。0 以外なら始めない。`--override` は前の命令から写さず、付けずに流してから足す: [exit-codes.md](exit-codes.md#1-5-flow-preflight-の-exit-code)
- 本文: [ci-merge.md 6-3 マージの流れを定期的に見る](ci-merge.md#6-3-マージの流れを定期的に見る)
- 着手・再開・報告のたびに、残りの Issue を「書くファイル」で分け、重ならないものと設計（読むだけ）は別レーンで同時にリーダーへ渡す。直列にするのは同じファイルを書くものと、統合の後でないと書けないものだけ。目安は 3 レーン（PM が結果を確かめきれる数とリーダーのコンテキストが上限。WIP の上限も守る）。重い検証の待ちが詰まるときは、CPU を使わない設計・レビュー・調査を前に倒す。見込みは並列にした場合の完了時刻で報告する
- 待ちの間の次の 1 本: 本文: [workers.md](workers.md#3-2-待ちの間の切り替え)

## 8. 依頼ごとの完了の見張り

本文: [workers.md 3-2 返しの形と見張りが起きるとき](workers.md#3-2-返しの形と見張りが起きるとき)

## 9. 受け入れのまとめ方と計画の決まり（Issue #4434、段 7 の決まり）

受け入れ（UAT）は、準備と片付けの固定の時間を 1 回で済ませるため、**リリースの前に 1 回まとめて行う**。そのうえで所要時間を短くする。人の決定: 2026-11-16。

1. **独立した 2〜3 本に分けて並行で行う（A）。** 例: 画面／API・CLI・tick／本物のエージェント。主のジャッジ（`claude-2`）のほかに、作業に関わっていない新しいセッションを立てる（ロール `judge`）。**ケースと合否の基準は変えない**（分けるのは担当だけ）。各本は結果を返し、**主のジャッジが結果をまとめて判定**し、PM → 開発リーダーの順で返す（§5）。ブラウザーは本ごとに新しい文脈で開く
2. **機械で決まるケースはスクリプトにする（B）。** API・CLI・tick のように合否が exit code と出力で決まるケースは、受け入れでは流して結果を見る。ここに書くのは書き方だけで、スクリプトは別の PR（今回は作らない）。（未着手。Sprint 9 以降の候補）
3. **E2E との重複の整理は、入れる前に人へ伺う（C）。** CI の E2E が同じ入口で確かめたケースは結果の確認にとどめ、ジャッジを E2E が見ていないところ（本物のエージェント・統合した版・スマホの幅・複数の Issue の組み合わせ）に絞る案。受入条件の確かめ方が変わるので、PM が人の了承を取り、記録が残るまで入れない。（2026-11-20 時点で人の了承が無いので入れていない）
4. **隔離の環境（ビルド・試験用のリポジトリとデータ）は使い回せる形にする（D）。** 本ごとに作り直さず、同じ版のビルドと試験用データを使い回す。使い回し方の実装は別の PR。（未着手。Sprint 9 以降の候補）
5. **計画の段階の決まり: 同じ画面・同じファイルを書く Issue は 1 人のワーカーに 1 本の PR（Issue ごとにコミット）としてまとめる。** 別のワーカーに分けて直列にすると待ちが積み重なる。計画の表の「書くファイル」で重なりを見て決める（orchestrate.md 1-4・plan-check.md）
6. **受け入れの表に写しを数える行を置く。** 写しの数 n→m を計画に書いた Issue（plan-check.md）は、受け入れの表で写しの数を数える

実績: [history.md](history.md)。次から本の分けは、重い実行（verify・unit の全体・長い待ち）を 1 本に寄せず、見込みの時間がそろうように分ける。

### 受け入れ・リリースの間のマージ（続ける。止めるのは main への PR からマージバックまで）

本文: [ci-merge.md 6-2-1 受け入れ・リリースの間の develop へのマージ](ci-merge.md#6-2-1-受け入れリリースの間の-develop-へのマージ)

## 10. 開発リーダー 2 人で回す決まり（段 7、PM の採用: 2026-11-17）

細部: [multi-lead.md](multi-lead.md)

1. **持ち分の表。** PM が計画で、Issue ごとに「書くファイル（glob）」と「境界の持ち主」の列を持つ表を書く。持ち分の外を書く必要が計画の後に分かったら、書かずに STOP で返す
2. **境界のファイルは Issue ごとに 1 人の持ち主を決める。** 本文: [multi-lead.md](multi-lead.md#境界のファイル)
3. **マージの順と積み直しの持ち主。** 本文: [multi-lead.md](multi-lead.md#マージの順と積み直し)
4. **単体テストの mutex（`cpu.heavy`）の取り合い。** mutex はマシンで 1 本のまま、リーダーで分けない。重いゲートを走らせる人を減らす（リーダーは同じ tree・同じ環境の合格を再利用し、重ねて流さない）。要旨: 直の実行は調べるためだけで 1 度に 1 本、PM へ 1 行。手順は [verify-queue.md](verify-queue.md)。**合否の裁定は verify の run で行い、直の実行の結果を裁定に使わない**（ci-merge.md の mutex の節）
   - 正式な verify・precheck はレビューの処分が閉じた後に 1 回: 本文: [verify-queue.md](verify-queue.md#正式な検証は最後に-1-回)
5. **受け入れの間のマージ。** §9 のとおり（止めるのは main への PR からマージバックまで。それ以外は develop へのマージを続ける）。2 人の成果は統合した develop の 1 つの HEAD で 1 回の受け入れにまとめる。差し戻しは Issue の持ち主のリーダーへ PM が振り分ける
6. **同じ種類の指摘の一覧（`workspace/orchestration/same-kind-findings.md`）を、リーダーは依頼文を書く前に読む。** 本文: [multi-lead.md](multi-lead.md#同じ種類の指摘の一覧)

## 11. mem の運用規則

mem は許可・決定・作業の状態・次の一手・人への質問の置き場（CLAUDE.md「記憶の書き場所」、コマンドは docs/user-guide/cli-operations-guide.md の mem の節）。次の 3 つを守る。

1. **ジャッジ（審判）のセッションは、起動した人（PM・リーダー）が起動の後に `/effort high` を送る。** 推論の強さの決定（mem の決定 4c98e7a4、人 11-18）: codex は high 既定・高リスクのレビューだけ xhigh。審判 high、開発リーダー・イネーブラー medium。`/effort` で稼働中でも変えられる。並行の本の新しいセッション（§9）の審判にも同じく送る。開発リーダー・イネーブラーの medium も、起動した人が起動の後に `/effort medium` を送る。**codex は例外（決定 c31c6c68、人 11-18）**: effort は人が codex の画面の `/model` で選ぶしかないので、codex は high のまま使い、xhigh へは切り替えない。高リスクのレビューは codex（high）に、新しい文脈の Claude opus のレビューを 1 本足して補う。罠: codex に `/effort` を送ると `Unrecognized command` で、残った文字の後ろに次の依頼が打たれる。経緯: [history.md](history.md)
2. **mem の決定には行き先を付ける。** `commandmate mem add --kind decision … --promote-to issue:#N`（または `pr:#N`、リポジトリからの相対の `path:<docs の .md ファイル>`）。決定の行き先は該当する Issue、docs に残す規則なら path。path は `.md` のファイルを名指す（ディレクトリは画面から記録できない）。行き先の無い `open` の決定は `mem check --suggest` が `decision_no_destination` と出す（対象は自分の項目だけ）。書き込みは人が画面で承認したときだけ（CLI に書く口は無い）
3. **path（docs）を行き先にした決定は、その docs の PR で反映する。** 反映の記録は画面の流れで行う（人が差分を承認 → `recorded` → 正本へ反映したことを確かめて `promoted`）。`mem close` で閉じられるのは決定を書いた instance か人（画面）だけで、ほかの instance（PM が他人の決定を閉じる場合を含む）は exit 55（`not_owner`）。`recorded` になった後は `mem close` も断られる。docs の PR のマージ後、PM が人へ画面での記録を頼む。反映していない決定を閉じない

## 12. 反映済みの決定

[history.md](history.md) に移した。

## 13. Sprint・Milestone・ロードマップ（人の決定 2026-11-18、mem c1bb26d2）

- Sprint と Milestone（割り当ての段・承認の日の移し・検査を流す時点・閉じる条件・再起動の後の読み直し）の正本: [milestone.md](milestone.md)
- 起票の基準と bug の流れ（真因・横展開・計画・まとめ方・受け入れ）の正本: [bug-flow.md](bug-flow.md)

## Antigravity の扱い

AI（PM・ジャッジ・リーダー・ワーカー・イネーブラー）から agy へ頼めるのは `commandmate ask … --headless` の 1 つだけ。tmux の対話への send・ask・respond・relay は AI からしない。
使ってよい条件（最初は人が見ている間だけ、など）と守る条件は [antigravity.md](antigravity.md) の冒頭が正。

