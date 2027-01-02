# PR とマージの根拠と実測

Phase 6（PR とマージ）の規則は本体にある。ここには、その根拠と実測を移した（#3481）。

## 6-1 同時に回す本数の実測

分割前の実測（CI 実行 118 本、2026-08-21〜24）:

| 同時実行ピーク | CI 中央値 | 最大 |
|---|---|---|
| 1 | 10.8 分 | 12.3 分 |
| 3 | 11.6 分 | 15.5 分 |
| 4 | 14.7 分 | 28.6 分 |
| **20** | **49.2 分** | **162.4 分** |

分割後は 1 本あたりのジョブ数が増えるので、同時本数の推奨は分割後の実測で見直す（#2638）。

**3〜4 本までは +8〜36% で、スループットはほぼ線形に伸びる。** 20 本は 4.5 倍の劣化で、
増やした分を食い潰す（この帯では 1 マージあたりの CI 実行回数も 3.7 回まで膨らんでいた＝
refresh のやり直し）。

**逆方向の失敗の方が高くつく。** 2026-08-23〜24 に同時 1 本で回した帯では、CI 単体は
10.8 分と最速だったのに**スループットは 2.50 → 0.50 PR/h（5 分の 1）**まで落ちた。
1 本あたりの品質指標（CI 実行回数 3.7 → 2.0、PR 作成→マージ 最長 6 時間 → 11〜13 分）は
すべて改善していたので、落ちたのは並列度だけである。**「丁寧にやる」を「1 本ずつやる」と
取り違えないこと。**

## 5-3 未処置の指摘が残った実例

（#2011 のコミット文は「`api-responses.ts` は scope 外なので直していない。要追随」と書いたが、追跡する Issue にならず、
後に #3298 として出た。#1899 の「hook を受ける側は直していない」も #3289 になった）

## 5-3 PR の前の確認の実測

実測（2026-10-05 #3291）: レビューを通った後に CI のガードで落ちた

実測（2026-10-05 #3292・#3295）:
コミットした結果、変更が scope の外に出て scope ゲートが落ちた

## 6-1 同時本数の前提

**今の手順（#4691 から。CI は GitHub のランナーで走り、手元と資源を分けない）**: `cancelled` で、所要（`completed_at` − `started_at`）が `timeout-minutes` ちょうどなら、手元の負荷ではなく、本物の遅さか hang を疑い、試験の中身を見る。流し直しで済ませない。

#4691 から CI は GitHub のランナー。次の段落は self-hosted の時（〜2026-12-22）の記録:

CI は使い捨ての self-hosted ランナー 8 台（2026-09-18 時点）で、PR あたり 14 ジョブを回すので
（#2638 で Unit Tests を 4 本に分割）、同時本数を上げると 1 本あたりが
伸びる。**が、伸び始めるのは 4 本を超えてからで、3〜4 本まではほぼ無償である。**

#4691 から CI は GitHub のランナー。次の段落は self-hosted の時（〜2026-12-22）の記録:

self-hosted のランナーはローカルのゲートと同じマシンの資源を使う。PR の CI の間に、オーケストレーターのローカルの重い処理だけでなく、稼働中のワーカーが完了間際に回すゲート（build・lint・tsc・integration・unit）も重なると、ジョブが `timeout-minutes` に達して `cancelled` で終わる。`cancelled` を見たら中身のテストを疑う前に、ジョブの `started_at` と `completed_at` の差を見る。timeout ちょうどなら負荷による打ち切り。`gh run rerun --failed` は負荷が引いてから撃つ（同じ時間帯に撃つと同じ結果になる）。

## 6-1-1 並走させる理由

順に回すと 1 issue あたり約 22 分（ローカル 10.8 分 ＋ CI 10.8 分）を直列で払う。

実測でローカルゲートの
85〜90% は `unit` 単独（545〜584 秒）なので、**1 issue あたり約 10 分が消える。**

壊れた PR で CI を焼くリスクは、先に通す確認でほぼ潰せる。両方が緑になってからマージするので
裁定の強さは変わらない。

## 6-1-1 precheck の段と再利用

- 段: 断片の検査（`node scripts/changelog-fragments.mjs check`）・削除した `it` / `describe` の数（0 でなければ落とす。契約の決定が許したときだけ `--allow-removed-tests`）・
  変更したファイルの ESLint・`.sh` を変えたら `node scripts/run-lint-sh-if-changed.mjs`・整理と計測の Issue だけ `node scripts/count-suppressions.mjs`（2-4-3）・
  `tsc --noEmit`・関係するテスト（`vitest related` ＋ 変更したテスト・変更したパスを名指しするテスト・`tests/unit/guards`・`tests/unit/docs`）
- 結果は run の記録の `precheck` 段に HEAD つきで書く。**同じ HEAD・同じ引数（`--base` / `--kind` / `--metrics` / `--allow-removed-tests` / `--build`）の `ok` があれば
  走らせずに再利用する**（どの段も、コミットされた木と引数だけを読む。落ちた後の再実行でも同じテストを 2 回走らせない）。
  同じ HEAD の `verify=ok` が通した verify.yaml のゲートのうち、同じ確認になるもの（`lint` → ESLint、`typecheck` → tsc、`lint-sh` → lint-sh）の段も走らせない。
  契約が定義したゲート（`<id>@contract`）と、テストのゲート（`unit` / `unit-related`。選ぶテストが違う）は、どの段の代わりにもならない
- 関係するテストは `tests/unit` に限る（`vitest related --dir tests/unit`）。integration / e2e は CI が見る
- 表の契約が別の work item のもの（sidecar の item と `--item` が違う。`other-item`）なら、ほかの段を 1 つも始めずに exit 1 で止まる。記録の段は `table=fail` だけ（#4974）。
  表のほかの不合格では、今までどおりほかの段も走る
- `ok` は、流す予定の全部の段が `ok`・`skip`（流す物が無い段だけ）・`ci`（`--heavy-to-ci` の広い段だけ）のときだけ。知らない字や字の無い段があれば `fail`（#4974）

- 作業ツリーに契約（`.commandmate/tasks/`）と `dev-reports/` 以外の変更があると、その HEAD の結果にならないので exit 2 で止まる
- テストの段はいつも、関係するテストの段は広いときに、`cpu.heavy` を取ってから走らせる（#3884・#4934。しきい値と記録は下の「6-1-1 重い検証の資源制御と待ちの記録」）。
  `merge-pr.mjs` が自分で取り込んだ HEAD だけは、広い段を走らせず CI に任せる（`--heavy-to-ci`。下の「6-2 取り込み後の重い段」）

## 6-1-1 テスト全体と unit-related の分け方

（#3884 G6-4）**既定は `unit-related`**（契約の `gates: [lint, typecheck, unit-related]`）。テスト全体（verify.yaml の `unit`）を契約で選ぶのは、
変更に関係するテストだけでは裁定にならない次の変更に限る:

- テストの共通設定・ヘルパーを変える（`tests/setup.ts`・`tests/helpers/**`・`vitest.config.ts`）
- 広い rename・移動で、import の関係そのものが変わる
- 多くのモジュールが読む共有の状態・型の**意味**を変える（署名が同じでも読者が多いもの。例: `src/lib/db` の行の意味、`src/types` の共通の型）

`unit-related` は、`src/` のコードと `tests/unit`・`tests/helpers` 以外のファイルが変わってもテスト全体に切り替わらない
（#4467。下の「V3 の後」のとおり `mode=related reason=non-source:<ファイル>`）。全体が要る変更は上の 3 つのとおり契約で `unit` を選ぶ。

- 契約の生成（`scripts/orchestrate/contract.mjs`）は、`gates` に `unit` を含むとき `unitReason: { kind: setup | rename | shared-meaning, why }` を求める。無ければ problems にして生成せず止める（`kind: setup` は scope に `tests/setup.ts`・`tests/helpers/**`（下の path 可）・`vitest.config.ts` のどれかが要る）。理由は goal の決定の節に「【全体の unit】<kind>: <why>（ci-merge.md 6-1-1）」の 1 行で残る
- `wait-verify.mjs --task` は、verify の前に `task show --json` の task の契約と worktree の `contractPath` の yaml の `verify.gates`・`scope` を照らし、食い違えば verify を出さず exit 2 で「契約のファイルが task の作成の後に変わった。task を作り直して verify」と止める。task の `gates` に `unit` があり goal に「【全体の unit】」が無いときも止める（`contractPath` が無い・読めない・yaml でないときは注 1 行で照らさずに進む）
- `--task` を付けない `wait-verify.mjs` の呼び出しも、始めの時点の task を一覧から決められた時は、その task（`verify --task` に渡すもの）で上と同じ照らしをする。決められない時だけ、注を 1 行出し、照らさずに検証する（#4891）

**手元ではテスト全体に切り替えない。全体は CI に任せる（人の承認 2026-11-19、Sprint 7 のレーン V3 で実装）。**
実測（2026-11-18、run 3374〜3427）: docs・README・`.claude/**`・`scripts/**` を 1 つ変えるだけで `mode=full` になり、ほぼ全 PR が
手元で全体（3072 ファイル・約 5.7 万テスト）を 50〜72 分走らせていた。`cpu.heavy` の待ちも 22〜78 分で、25 本中 14 本が待ち切り
（`reason=mutex-wait`、exit 99）で結果が出なかった。CI の `Unit Tests` は同じ全体を 4 分割で流し、CI 全体が 17〜23 分で終わる（4 分割・self-hosted の時の値。#4691 から 12 分割・GitHub のランナー）。
- V3 の後: 非ソースの変更でも `related`（変更から辿れるテスト＋リポのファイルを読む試験＝`findTextScanTests` の全件）だけを流す。
  ログは `mode=related reason=non-source:<ファイル>`
- マージの関門は変えない: CI の `Unit Tests`（全体）は必須で、merge-pr（既定で全チェック、6-2）が全チェックの合格を待つ。手元で見逃したものは CI で落ち、
  手戻りが 1 回（約 20 分）増えるだけ
- V3 のマージまで: `mode=full` の run は 1 本 1 時間前後かかる前提で、1 コミット 1 本・新しいコミットを待ってから流す（下の資源制御の節）

**同じ PR の同じ tree で、テスト全体を重ねない。** テストのゲートの合格は、その HEAD（＝その tree）と、その環境（`env=` の manifest、
`verifyEnvState` が `same`）にだけ効く。この 2 つが同じなら、レビューの往復で新しいコミットが無い再検証・precheck・merge 前の確認で
テスト全体を走らせ直さない（precheck は同じ HEAD・同じ引数の `ok` を再利用する。上の節）。HEAD か環境が変わったら走らせ直す。

**流用しないもの**: `work-evidence`・`scope`・`env-clean` は契約（task）に結び付いた判定である（`scope` は契約の `scope.allow`、
`env-clean` は task の開始時の snapshot、`work-evidence` は契約のファイルを除いた差分）。別の task・別の契約の合格を、HEAD が同じという
だけで流用しない。再送・再指示で task を作り直したら、その task で検証をやり直す（テストのゲートの合格だけは、同じ tree・同じ環境なら
再利用してよい。契約が要求する組み込みのゲートは `--gates` で絞っても必ず走る）。

**省略しないもの**: PR の CI の全体検証（`Unit Tests`・`Integration`・`E2E`・`Build`）と、API・DB を変える変更の統合検証
（verify.yaml の `integration` か CI の `Integration`）は、ローカルで何を再利用しても省かない。`unit-related` で裁定した PR は
CI の `Unit Tests` が `pass` になってからマージする（6-2 の例外。今までどおり）。

**組の分けの下敷き**（#4594）: unit-related の組の分けは、記録が無いと `scripts/related-durations-baseline.json`（5 s 以上の下敷き）で見積もる。更新は手で `node scripts/run-related-unit-tests.mjs --write-baseline --source "<出どころ>"` を流し、**更新するときは審判か PM が測りの出どころを書く**（自動では書き換えない）。

## 6-1-1 重い検証の資源制御と待ちの記録

（#3884 H-10・H-11・G6-5）重いテストは、どの入口から走っても同じ `cpu.heavy`（マシンで 1 本）に入れる。`mutex` を外す・
同時の本数を増やすことは解決にしない（.commandmate/verify.yaml の `unit` / `integration` の注記: 負荷で裁定が反転する）。

- **verify の実行枠**（`MAX_CONCURRENT_VERIFICATIONS` = 2、`src/lib/verification/gate-runner.ts`）は「同時に**実行**するゲートの数」の
  上限で、待っている run の数ではない。ゲートが `mutex` を待つ間は枠を返し（ロックが空いていれば返さない）、ロックを取ったら、
  始まるのを待っている run より先に枠を取り直す。以前は `cpu.heavy` を持つ run と待つ run の 2 本で枠が埋まり、3 本目の run は
  5 秒の `lint` も始められなかった。同時に実行するゲートは今までどおり 2 本まで、重いゲートは `cpu.heavy` で 1 本ずつ
- **待ちと実行を分けて記録する**: `mutex` を持つゲートと、枠を待ったゲートの `log_tail` の最後の行に
  `[timing] queue=<秒>s mutex=<秒>s run=<秒>s` が入る（`queue` は枠の待ち、`mutex` はロックの待ち、`run` はコマンドそのもの＝
  `duration_ms`）。`[mutex] waited=` は今までどおり 1 行目にある。どちらも待たなかったゲートには何も足さない。
  `log_tail` に載るので `commandmate verify --json`・`verify show` に出る。ログ本文を持たない `verify history --json`
  （`GET /api/verification/runs`）には、この行だけを数に直した `timing`（`{ queueSec, mutexSec, runSec }`）がゲートごとに載る。
  行の無いゲート（待ちの無いもの・この行ができる前の run）は `timing` を持たない
- **verify の取消し**: `mutex` を待つ間に枠を返した run を取消すと、枠を取り直さずに閉じる。ロックを取った後の枠待ちも取消せ、
  そのときはロックを返す。ほかの 2 枠が長いゲートを実行中でも、取消しはその終了を待たない
- **precheck**（`scripts/orchestrate/precheck.mjs`）は、`tests` の段では明示したテスト（変更したテスト＋変更したパスを名指しするテスト）の本数に関わらず
  いつも `cpu.heavy` を取り（#4934）、`related` の段では広いときに取る（`merge-pr.mjs`・`merge-train.mjs` の中の precheck では狭いときも取る。
  待ちの直後に verify が `unit-related` に入ると、待つだけでは重なるため）。`tests` は `tests/unit/guards`・`tests/unit/docs` を毎回一緒に流し、
  それだけでも取る（名指し 28 本の `tests` は実際には 175 ファイルで、ロック無しで verify の `unit-related` と 305 秒重なり、試験が時間切れになった）。
  待つのは vitest と `npm run build` の段の**直前ごと**で（`heavy-runs.mjs`）、順は「待ち → ロック → 段」。`merge-pr.mjs`・`merge-train.mjs` の中の
  precheck も同じに待つ（始める前の 1 回の待ちに足す。#4934）。どちらの段の待ちも、ほかの precheck の本体は数えず、その vitest・build の子を数える。
  中の precheck の段の待ちとロックの待ちは、始める前の待ちと合わせて 120 秒の予算（マージ・train のロックを持つ 1 回につき 1 つ。`resource-budget.mjs`）で締め、
  尽きるか `ps`・ロックが読めなければ、その後の重い段と build の段を走らせずに `held`・exit 3 にする（単独の precheck の段の待ちに締めは無い）。
  待ち・ロックの待ちが明けるごと、最後の段の後、`ok` を記録する直前に HEAD を読み直す。始めに読んだ HEAD と違うのを一度でも見たら（読めなかったときも同じ）、
  その後に戻っていても `ok` を記録せずに **exit 1** で止まる（#4934。`ok` を書くのは 1 か所で、照らしはその中にある。最後の段まで進んだ後の、
  落ちた・保留の記録は今までどおり書く）。読み直しと読み直しの間に動いて戻った HEAD は見えない。
  広い `tests` は、明示したテストが **50 ファイル以上**のとき（guards・docs は数えない）。`tests` ではロックを取るかどうかでなく、
  `--heavy-to-ci` で CI に任せるかどうかだけを決める（下の「6-2 取り込み後の重い段」）。広い `related` は、変更した `src/`・`scripts/` の
  ファイルに **import をたどって届く** unit テスト（`vitest related` と同じく間接の import も数える。`src/`・`scripts/`・`tests/` の
  静的・動的な import、`@/`・`@tests/` と相対パス。パスで名指しするテストも足す）が **50 ファイル以上**か、変更したファイルが **20 以上**のとき。
  型だけの参照（`import type`・`export type`・指定子がすべて `type` の `import { type A }`）はたどらない（変換で消え、`vitest related` も
  たどらない。一部だけ `type` の import は実行時の参照として数える）。
  直接の import だけ数えると、`env.ts` のように直接の利用者は少ないが `logger.ts` を通じて千を超えるテストに届く変更を軽い扱いにしていた。
  50 は tests/unit（2026-10-25 時点で 2436 ファイル）の約 2%。
  ロックの待ちの上限は `unit` ゲートと同じ 5400 秒で、待ち切ったらその段は**走らせない**（`<段>=held`）。ほかの段が落ちていなければ
  precheck は**裁定不能**として記録の結果を `skip` にし、**exit 3** で終わる（ok の 0 とも、段が落ちた 1 とも別。資源の衝突を
  テストの不合格にしない）。同じ HEAD で走らせ直せばよい（`skip` は再利用しない）。待ち切った後の重い段は待ち直さずに `held` にする。
  ロック無しで重ねて走らせると、ロックが防ぐはずの負荷由来の裁定を記録してしまう
- **run の記録**: `verify` / `precheck` の行は、`durationSec` を `queueSec`（枠の待ち）・`mutexSec`（ロックの待ち）・`runSec`（実行）に
  分けて持てる（`run-log.mjs append --queue-sec / --mutex-sec / --run-sec`。無い行は今までどおり読む）。precheck は自分で
  `mutexSec`・`runSec` を書く
- **ゲートの `status: running` は「実行中」とは限らない**: `cpu.heavy` を待っている間も `running` と出る。始まったかは
  `log_tail` の `[mutex] waited=` の行（ロックを取ると出る）か、`vitest` のプロセスがその worktree で動いているかで確かめる
  （2026-11-18、PM が `running` を開始と読み違え、A1 の順の調整を誤った）
- **1 コミットに verify は 1 本**: 契約の verify（ワーカーの完了の後に `wait --verify`・`wait-verify` の中で走るもの。ワーカーは `commandmate verify` を流さない。ワーカーが流すのは、契約の雛形 scripts/orchestrate/templates/goal.md の手順 4 の自己確認だけ）が走っている同じコミットに、リーダーの手の `wait-verify` や再試行を重ねない。
  古いコミットの run が列に残ると、同じ worktree の新しい verify は 409 で断られる。run の取消し（`POST /api/worktrees/<id>/verify/runs/<run>/cancel`）は
  エージェントからは自動の許可の判定で断られることがある。そのときは迂回せず、PM が人へ取消しを頼む（承認は run ごと）。
  **同じ worktree の古い head の verify run は、PM が取り消してよい**（人の決定、mem c31afe28）。古い head の run は新しいコミットの裁定にならず、列と mutex を塞ぐだけだから。
  取り消すのは古い head の run だけで、現在の head の run・別の worktree の run・合格の記録は取り消さない
- **待ち切った verify**: `reason=mutex-wait` の SKIP だけで exit 99 になった検証は、`wait-verify.mjs` が `--mutex-retries`（既定 2）回まで
  自動で並び直す（#3938）。手順と記録の読み方は docs/orchestrate/exit-codes.md#3-4-99-の対応

## 6-1-1 マシンの資源の枠（resource.yaml と status）

（#4370 PR1a。設計は docs/design/resource-4370.md）`cpu.heavy` の上に、マシン全体の枠を数えるセマフォを段階的に足す。
**PR1a は設定の読み手・判定の純関数・読み取りだけの `status` で、枠はまだ取らない**（precheck・merge-pr・verify は今までどおり
`cpu.heavy` だけ。取得と `run` は PR1b、呼び手への組み込みは PR2 以降）。

- **設定**: `~/.commandmate/resource.yaml`（`CM_RESOURCE_CONFIG` で移せる。試験は tests/setup.ts が一時の場所にする）。
  無ければ既定。全体の枠 S = max(1, floor(ncpu × `commandmate_share`))、ホストの枠 C = S − `ci_vm.cpus` − `weights.cpu_heavy`

  | 鍵 | 既定 | 検査 |
  |---|---|---|
  | `version` | 1 | 1 以外は誤り |
  | `ncpu` | `auto`（論理 CPU 数） | 1 以上の整数か `auto` |
  | `commandmate_share` | 0.4 | 0 < x ≤ 1 |
  | `load_ceiling` | 1.0（× ncpu） | > 0 |
  | `load_resume` | 0.85（× `load_ceiling`） | 0 < x < 1 |
  | `weights.cpu_heavy` | `min(4, max(0, S − ci_vm.cpus − 1))` | 0 以上の整数 |
  | `ci_vm.cpus` | 0（不明） | 0 以上の整数 |

  既定だけなら、どの論理 CPU 数でも C ≥ 1（ncpu 4 → C 1、8 → 1、28 → 7）。読めない・形が違う・範囲の外・違う `version`・
  明示した値で C < 1 は誤りで、既定に倒さない。同じ版の知らない鍵は警告だけ
- **読み方**: `node scripts/orchestrate/resource.mjs status [--json]`。S・自分の C・観測した有効な C（`<root>/cpu.sem/` の公開済みの
  参加者の `ownCapacity` と自分の C の最小。`--json` の `participantsMin` は参加者だけの最小）・保存された門と load から計算した門・
  保有の和・保有者と待ち手（並べの順・回収の候補・次に入れる待ち手）・警告を出す。`<root>` は machine-lock と同じ
  （`CM_VERIFY_LOCK_ROOT`、既定 `~/.commandmate/locks`）
- **読み取りだけ**: ディレクトリ・記録・`state.json`・events を作らず、消さず、回収もしない。`cpu.heavy.lock` も読まない。
  `cpu.sem/` が無ければ「参加者なし」、一覧が読めなければ「不明」で exit 3（空と表示しない）。設定の誤りは exit 2
  （`resource: refused config …`）。表示は別の時点の写しで、取得の許可ではない
- **参加者の数え方**: `holders/<uuid>.json`・`waiters/<P>-<12 桁>.json` の名前に合うファイルだけを数える。書き途中・落ちた書き手の
  tmp（`.` で始まる名前）は数えず警告だけ、一覧の後に消えた記録は去ったとして扱う。名前に合うのに読めない記録は有効な C を
  「不明」にする（人が `status` の名指しを見て消す）
- **警告の主なもの**: `ci_vm.cpus` を書いていない（Docker Desktop の割り当てを書く）／`weights.cpu_heavy` が既定で縮んだ（ncpu 4 では
  0 で、`cpu.heavy` の保有者は帳簿の外）／壊れた記録・別の host の記録・`leaderStart: null`・pid が死にグループが生きる保有者／
  `state.json` の写し（`copy.capacity`）と観測した有効な C の食い違い

## 6-2 統合破壊の実測

2026-08-22 に、単独でどちらも全ゲート緑・CI 11/11 の
2 本を続けてマージして develop の `tsc` と `test:unit` を壊した（一方が関数を rename し、
他方のテストが旧名を使っていた）。同型の統合破壊はこの run で 2 件あり、**どちらも
`npx tsc --noEmit` と影響テストのローカル実行で捕まった**。

統合の後に `called N times, but got 0 times` のような「効果が 0 件」で落ちるテストは、期待値やタイミングより先に、呼ばれるべき経路が一度も走っていないことを疑う。相手のブランチが関数の先頭に足した前置きの検査・新しい await を、こちらのテストの partial mock（`{...actual, foo: vi.fn()}`）が塞いでおらず、実 IO に出て失敗していることがある。モックした logger の info/warn を全部出すと原因が名指しで出ることが多い。直したら前提をその場でアサートし（例: `await vi.waitFor(() => expect(opens).toBe(1))`）、手書きのオプションではなく本番の配線を通してテストする。

手前のガードが奥のテストを覆ったら、期待値を書き換えて逃げず、逃がし弁のフラグを渡して両方の保証を別々に固定する。2 本が同じテストファイルの同じ位置に `describe` を足すと、衝突が共有行で分断され、両側保持では波括弧が壊れる。ヘッダ部だけを `git merge-file` で 3-way マージし、各 describe ブロックを順に連結する。検算は `grep -n '^describe('` の並び・括弧の数・`tsc`・当該 suite。

## 6-2-1 受け入れ・リリースの間の develop へのマージ

（人の決定、mem c31afe28。）**受け入れ・リリースの間も、develop へのマージは続ける。** 止めるのは、**main への PR を作ってから、マージバック（main の変更を develop へ戻すマージ）が済むまで**の間だけ。
- 受け入れの版は、判定する commit を決めて固定する（比べる版を PM が決める）。その後に develop へ入ったものは、次の受け入れの対象になる
- 関門は変えない。develop へのマージは今までどおり CI の全チェックの合格（merge-pr の既定で全チェック、6-2）が条件で、止める区間でも main への PR の CI・承認は弱めない
- 止める区間の間は、develop へのマージも main への PR の追加も、PM の合図まで待つ（祖先関係を壊さないため）

元の場所: team.md §9 の「受け入れ・リリースの間のマージ」（#4546 で移した。文は元のまま）

判定する版を決めるのは PM。**受け入れ・リリースの間も develop へのマージは続ける**（人の決定、mem c31afe28）。止めるのは、**main への PR を作ってから、マージバック（main の変更を develop へ戻すマージ）が済むまで**だけで、PM が「停止」「再開」を全リーダーへ 1 行で知らせる。止めている間もレビュー・直し・verify は続けてよい。判定する版（commit）は固定し、その後に develop へ入ったものは次の受け入れの対象になる。関門は変えない（根拠は ci-merge.md の 6-2-1）。

## 6-2 「CI が通れば」の許可と全チェックの合格

**`merge-pr.mjs` は既定で CI の全チェックの合格を待つ**（11-29 の人の決定、#4666。下の決定 89aee71f と「`--last` を付ける」規則を置き換える）。1 本の呼び出しも `--queue` のどの entry も同じで、`LAST_REQUIRED_CHECKS` の全部の登録と、全 `bucket` が `pass` になるのを待つ（`skipping` は合格に数えず、待たずに止まる。#4926）。`--last` は受けて何もしない（今までの呼び出しをそのまま通すため）。待つ範囲を狭める形（オプション・環境変数）は無い。この段落が正本で、ほかの文書の `--last` の説明はここを指す。
develop への全マージが E2E の分だけ長くなる。全 `unit` の検証・`--build` の precheck による `Build`・`Unit Tests` の免除（下の「6-2 Unit Tests と Build を待つ例外」）は、全チェックを待つので効かなくなった。

以下は #4666 の前の経緯。`--last` なしの `merge-pr.mjs` は、全 `unit` の検証と `--build` の precheck がある PR の `Build` も `Unit Tests` も待たなかった。利用者の許可の「CI が通れば」とは食い違っていた。
実例（#4135）: PR #4125 を、開いて 22 秒でマージした（`checks=pending:16`）。push の CI は後で全 17 ジョブ合格で、結果として害は無かった。

その後の決定（#4135 の「どの PR にも `--last` を付ける」、決定 89aee71f の「`--last` なしは `Build`・`Unit Tests` だけを待つ」）は、付け忘れで CI の途中にマージする道を残したので、上の既定に置き換えた（docs/orchestrate/history.md）。

全チェックの合格は `judgeChecks` の判定そのもの: すべての `bucket` が `pass`。`pending` は待ち、`fail` / `cancel` / `skipping` はマージしない。`skipping`（GitHub の `skipped` と `neutral`）は走らなかったジョブで、待っても流し直しても変わらないので、自動の流し直しをせずに、名前と「skip は合格に数えない」を出して止まる（#4926。merge-train も同じ判定）。
将来、条件つきで飛ぶジョブを足すときは、`merge-pr.mjs` の `judgeChecks` が見る一覧 `MAY_SKIP` にそのチェックを名指しする（今は空。理由は表の試験 `unit-shards-4691.oracle.ts` の `SKIP_RULES` に書く）。

`gh pr checks` は登録済みのチェックしか返さない。登録済みが全部合格でも CI の完走とは限らないので、merge-pr は `LAST_REQUIRED_CHECKS` のすべてが登録されるまで待つ。一覧は `.github/workflows/ci-pr.yml` の全ジョブ（matrix の展開後の `Unit Tests (shard 1/12)`〜`(12/12)` と `E2E Tests (shard 1/3)`・`(2/3)`・`(3/3)` を含む 28 件。`Unit Tests`・`E2E Tests` は shard をまとめる集約ジョブ）で、ジョブを足す・名前を変えるときは一覧も直す。食い違うと `merge-pr.test.ts` が両方向で落ちる。一覧に無いチェック（ほかのワークフローなど）は、登録されてから完了を待つ。

対象は `ci-pr.yml` だけでよい（#4148 で見送り。追跡は不要）。PR に対して走るほかのワークフローは `cancel-pr-runs-on-close.yml` だけで、PR を閉じたとき（`types: [closed]`）にしか動かない。`pages.yml` は main への push、`publish.yml` はリリースで走る。PR の開いている間に別のワークフローを足すと `merge-pr.test.ts` が落ちるので、そのときに一覧へ足すかを決める。

## 6-2 gh pr merge --auto を使わない

手でマージするときに `gh pr merge --auto` を使わない。develop には必須のステータスチェックが無いので、`--auto` はキューに入らずその場でマージされる。CI の完了は自分で確かめてから `gh pr merge` を叩く（通常は `merge-pr.mjs` を使う）。`gh pr checks` で完了を待つときは `state` ではなく `bucket` で判定する（`state` の値は `QUEUED`・`IN_PROGRESS` などで、`PENDING` は `bucket` の語彙）。`gh pr view --json mergeStateStatus` の `UNSTABLE` は「pending があるがマージは止まらない」状態で、緑の意味ではない。

## 6-2 develop 向け PR と Issue のクローズ

`Closes #N` による自動クローズは base が既定ブランチ（main）の PR でしか効かない。develop 向けの PR では `closingIssuesReferences` が空になり、マージしても Issue は閉じない（異常ではない）。`merge-pr.mjs` を通さずにマージしたときは、`gh pr view <PR> --json state -q .state` が `MERGED` であることを確かめてから `gh issue close <N> --reason completed` で閉じる。マージの成否を見ずに同じループで close しない（`gh pr merge` が失敗しても後のコマンドは走る）。

## 6-2 範囲の外の P3 と受け入れ待ちの bug

起票の基準（範囲の外の P3・新しい bug にする P1・P2）・ラベル（`needs-rca`・`rca-ready`・`merged-awaiting-accept`）・類似の bug のまとめ方・台帳の bug の数の正本は [bug-flow.md](bug-flow.md)（人の決定 ③ 2026-11-28）。

- **同じ種類の指摘の一覧**（`workspace/orchestration/same-kind-findings.md`）の行には、「探した範囲と残った場所」と「ゲート（試験の名前）」の列も書く（人の決定 11-28 00:24）

## 6-2 道具を変えた PR のマージの後

見張り・契約・待ちの道具（`.claude/skills/orchestrate-monitor/**`・`scripts/orchestrate/**`）を変える PR がマージされたら、PM が primary checkout を `git pull --ff-only origin develop` する（#4574。primary が古い版のまま見張りが動き、リーダーが止まった）。

## 6-2 取り込み後の重い段

（本体 6-2 の「マージする HEAD の precheck」の説明。）マージする HEAD の precheck（`precheck.mjs`）は、`npx tsc --noEmit` で実際の統合破壊を出し、
`vitest related --dir tests/unit` が import の関係（`@/` の alias を含む）で選ぶテストと、変えたパスを名指しするテスト・ガードで、
型に出ない相互作用を出す。作業の HEAD の precheck と同じ引数で走り、同じ HEAD の `precheck=ok` が記録にあれば走らせない。
どれかが落ちたら push せずに止まる。

（#4265。2026-11-08 の run 4221-4259 で、PR #4261 の取り込み後の precheck が `cpu.heavy` を 5400 秒待って exit 3、
#4262 は 109 分中 67 分がこの待ちだった。取り込み後の PR の CI は 18 分。枠はワーカーの `wait --verify` の
`unit` / `integration` / `unit-related` と共有で、並行するワーカーがいる間は空かない。）

`merge-pr.mjs` は、**その実行で develop を取り込んだ HEAD** の precheck に `--heavy-to-ci` を渡す。precheck は
広い段（広い `related` / `tests`）を走らせず、ロックも取らずに、記録の要約へ `<段>=ci` と書く
（結果は `ok`。`run-log.mjs status` の `next` も、merge-pr・publish-pr の `unmetStage` も、ほかの `ok` の precheck と同じに読む）。
手元に残すのは次の段だけ:

- 衝突の印の全追跡ファイル走査（precheck の前に merge-pr が行う）
- changelog・removed-tests・ESLint・lint-sh・suppressions・tsc
- 広くない `related` と、広くない `tests`（guards・docs を含む）。どちらも vitest の段の直前に待ち、`merge-pr.mjs`・`merge-train.mjs` の中の
  precheck では `--heavy-to-ci` でも `cpu.heavy` を取って走る。段の待ちとロックの待ちの予算（始める前の待ちと合わせて 120 秒）が尽きたら exit 3（保留）になる（#4934）。
  単独の precheck に手で `--heavy-to-ci` を付けたときは、今までどおりロックを取らずに走る

これらが落ちたら今までどおり push せずに止まる。重い段の確認は、取り込んだ HEAD を push した後の PR の CI が受け持つ。
マージの条件は変えていない: 6-3 の判定（全チェックの合格。待つ範囲の正本は上の「6-2 「CI が通れば」の許可と全チェックの合格」）で、
**その HEAD の CI が合格するまでマージしない**。単独で緑の PR を続けてマージしても組み合わせが通るとは限らない（上の「6-2 統合破壊の実測」）への備えは、
この CI の合格を待つことで守る。
重い段を CI に任せた HEAD（precheck の記録に `<段>=ci` がある HEAD）も、CI の `Unit Tests` を含む全チェックが合格するまでマージしない。ワーカーの検証がテスト全体を通していても、それは取り込む前の作業 HEAD の tree で、取り込んだ HEAD の組み合わせを
手元で見たテストは無いため。#4666 から merge-pr は既定でどの PR も全チェックを待つので、待つ範囲は上の「6-2 「CI が通れば」の許可と全チェックの合格」のとおり（#4666 の前は、全 `unit` の検証がある PR でも `<段>=ci` の HEAD だけは `Unit Tests` を待つ例外だった。記録の `ci` は `unit=pass`）。

次の precheck は `--heavy-to-ci` が付かず、広い段も手元で `cpu.heavy` を取って走り、待ち切ったら exit 3（保留）になる:

- publish-pr の前の初回の precheck（6-1-1）
- merge-pr が取り込みをせずに走らせる precheck（`publish-pr.mjs` が先に push した取り込みの HEAD、前回の実行で取り込んだまま push しなかった HEAD を含む。
  取り込んだ後に exit 3 の保留で止まり、打ち直した時もこれに当たる）

`<段>=ci` の記録は、`--heavy-to-ci` の precheck どうしでだけ再利用する。フラグ無しの precheck は同じ HEAD でも重い段を走らせ直す。

## 6-2 CI 待ちの間に develop が動いたとき

`merge-pr.mjs` の refresh は開始時にしか行わない。CI を待つ間に先の PR がマージされると、待っている HEAD は組み合わせとして未確認になる。そこで CI を見るたびに、`gh pr checks` を読んだ**後で** `git fetch` して（#4148）、`origin/develop` がマージする SHA（worktree の今の HEAD ではなく、`--match-head-commit` に渡す固定の SHA）に含まれなくなっていたら**マージせず exit 4** で止める（`merge` の段に `base-moved` を記録）。同じ引数で再実行すれば、取り込み・precheck・push からやり直す（`--queue` はこのやり直しを自動で行う。下の「6-2 マージの列（--queue）」）。`--match-head-commit` が固定するのは PR の HEAD だけで base は固定しないので、緑の返答を待つ間に進んだ分もここで読む。最後の `git fetch` から `gh pr merge` が届くまでの間に進んだ分は、この検査では止まらない（GitHub 側で base を固定する手段が無い）。

`git fetch` が失敗した回は判定できないので、その回はマージせず、次の回に読み直す。読めないまま期限に達したら exit 124。

## 6-2 publish と merge の直前の表の関門

（#4664 PR-2b β。判定はしない。正は `scripts/orchestrate/table-permit.mjs`。）`publish-pr.mjs` の push・`gh pr create` と、`merge-pr.mjs` の push・`gh pr merge` は、
その書き込みの直前に `tableGate(...).perform(op)` を通る。関門は待ちを挟まず次を読み、どれかが外れたら書かずに `table:` の行で exit 1:

- run の記録が全行読める（読めない行があれば止まる。push と merge の関門だけで、create には当てない）、最初の push の関門だけ HEAD が関門の `pin.head` と同じ（`pin.head` は `tableGate` に渡す SHA: publish は `publish-pr.mjs` が呼びの頭で読んだ HEAD、merge は `merge-pr.mjs` の step 4 の取り込み〈refresh〉の後の HEAD で、その呼びの最初に読んだ SHA ではない）
- `refs/remotes/<base>` の OID を読み、`readTableInput` に渡して表の入力を読み直し、seal の字を `sealGate` で比べる（seal があれば受理の字とバイトで一致、無ければ `actsOf` が false のときだけ通る）。同じ呼びの 2 つ目からの関門は最初の `tin` と同じ入力を求める
- PR の状態: publish は同じ枝の open の PR が 0 件（呼び手も 0 件と読んだとき）か、呼び手が読んだ 1 件と同じ番号・base・枝。create はさらに `ls-remote` の枝がちょうど push した SHA。merge の push の関門は PR の view が OPEN・同じ base・同じ repo で `headRefName` が作業木の枝（`pin.branch`）と同じ、かつその枝の open の PR がちょうどその 1 件。merge の関門は view が OPEN・同じ base・同じ repo で `headRefOid` が `pin.head`（枝は見ない。`table-permit.mjs` の merge の許可証の条件）
- 書き込みは関門の許可の値だけ（push は最初の SHA、create は本文を stdin の `--body-file -` で、merge は `--match-head-commit` に最初の SHA）。push の 5xx の再試行の前にも push の関門をやり直す（HEAD は見ない）
- 書いた後は確かめる: create は作った PR の view、既存の PR への push は一覧の読み直し（head だけ古いときは 2・5・10 秒待つ）、merge は view が MERGED・同じ head・同じ base。合わなければ `pr=ok`・`merge=ok` を書かず exit 1

publish と merge は、書く前に origin の fetch URL と push URL（ちょうど 1 本）がどれも `--repo` の 6 つの形（github.com の `<repo>` を指す https の形・`ssh://` の形・scp の形〈ユーザ `git`〉の 3 つと、それぞれ末尾の `.git` の有無。字は `table-permit.mjs` の `originUrlProblem`）の 1 つかを照らす（H1）。`--queue` の worktree が `-` の entry は URL もローカルも読まず、PR が MERGED（同じ base・同じ repo）のときだけ記録と close をし、MERGED でなければ `table:` の行で exit 1。関門に渡す run は `withGhRetry` で包まない（包んだ run を受けると投げる）。

### 既知の限界（人が受け入れたもの）

関門が読む値と、書き込みが効く時点の間に remote が動きうる窓が残る。次は人が 2026-12-04（UTC。Issue #4664 のコメント）に受け入れた既知の限界。

- **Q5**: merge の関門は `refs/remotes/<base>` の OID を読むが、`gh pr merge` が固定するのは `--match-head-commit` の PR の HEAD だけで、宛先（base）は固定しない。読んでから `gh pr merge` が効くまでの間に、remote の宛先が進む窓が残る。
- **R1**: 最後に読んでから操作（push・create・merge）が効くまでの間に remote が動く窓は、関門が見ない。
- **P1-6 ②**: PR の作成（`gh pr create`）に渡す `--head` は可変の枝名で、SHA ではない。関門が `ls-remote` でその枝を読んでから作成が効くまでの間に、枝が進む窓が残る。

## 6-2 マージの列（--queue）

（#4277。2026-11-08 の run 4221-4259 では、マージの直列化を自作のシェル（`merge-one.sh` と待ち合わせ）で行い、待ち合わせが
`pgrep -f` で自分のコマンド行を拾ったのと、`cpu.heavy` の取り合いに順番が無かったのとで、マージが 2 回・合計 約 1.5 時間止まった。
設計: docs/design/merge-queue-fair-lock-4277.md）

```bash
node scripts/orchestrate/merge-pr.mjs --run-dir "workspace/orchestration/runs/$DATE" --issues "$RUN_ISSUES" \
  --queue "$MERGE_ISSUES"   # 例 4245,4257,4243 / 3883/d1,3883/d2 / 3883@3889,3883@3895
```

- **entry** は `<issue>[/<item>][@<pr>]`。PR は `@<pr>`、無ければ run の記録の `pr` 段（その unit の `pr=#N`）。PR → `headRefName` → その branch の
  worktree（`git worktree list` でちょうど 1 つ）の順に、**列を始める前に全 entry を解決する**。曖昧（item の無い `pr` 記録が 2 つの PR を指す、
  worktree が 0 か 2 以上、同じ PR を 2 回）なら何も変えずに exit 2。マージ済みの PR は worktree を引かず、記録と close だけして次へ進む
  （止まった列を同じ引数で流し直すと、マージ済みの entry は飛ばされる）。
- **旧い run の同じ Issue の 2 本**（work item の無い記録が 2 つの PR を指す形）は `3883@3889,3883@3895` と PR を名指す。PR が違えば別の entry で、
  Issue を閉じるのは**その Issue の最後の entry だけ**（それより前は閉じない）。work item の entry は閉じない（1 本の呼び出しと同じ規則）。
- **待つ範囲**: どの entry も全チェックを待つ（上の「6-2 「CI が通れば」の許可と全チェックの合格」。`--last` は付けても同じ）。**`--close -`**: 全 entry で閉じない。
- **やり直し**（entry ごと）: exit 4（CI 待ちの間に develop が進んだ）だけを、すぐに 5 回まで。exit 3（資源待ちの保留）はやり直さない
  （予算 120 秒は列の全体で 1 つなので、同じロックの中で待ち直しても残りは増えない。#4934）。打ち直しは、マージのロックの外で
  `node scripts/orchestrate/heavy-runs.mjs wait` を通してから同じ引数で行う（ロックの列の最後に並び直す）。原因の読み方は [exit-codes.md の 6-1-1](./exit-codes.md)。
  それ以外の非 0（1・2・3・124）と、上限を超えた 4 は**列を止め**、後ろの entry は流さない（記録は `waiting` のまま）。列の exit は止めた entry の exit。
- **マージのロック**: 1 本の呼び出しも列も、base ごとのロック `merge.<owner>.<repo>.<base>`（例 `merge.Kewton.CommandMate.develop`、
  置き場は lock root（`CM_VERIFY_LOCK_ROOT` か `~/.commandmate/locks`）の下の専用の `merge/`。verify.yaml の `mutex` は root 直下なので、
  同じ名前の `mutex` を書いたゲートでもマージのロックに触れない）を**実行の間ずっと**持つ。待ちは札の順（先着順）で、`--merge-lock-timeout`
  （既定 14400 秒、上限 86400）を過ぎたら exit 124。列は初めに 1 回だけ取り、中の entry は取り直さない（自分を待たない）。
  待ち合わせのシェルを自作しない（プロセスの一覧は自分の行を拾う）。
- **専用のプロセスグループ**: `merge-pr.mjs` は自分を detached の子として起動し直し（親の環境はそのまま継ぐ。`CM_MERGE_PR_INNER=1` を足すだけ）、
  ロックの記録にそのグループを書く。親だけが死んでも、push 中の `git` や `gh pr merge` が残る間はロックは生きている扱いで、次の列は重ならない。
  外側のプロセスは INT / TERM / HUP をグループへ送る。
- **書込みの途中で死んだ持ち主**: ロックの記録は外への書込みの前に段（`refresh` → `precheck` → `push` → `ci-wait` → `merge` → `close` → `idle`）を書き換える。
  `push` / `merge` / `close` の途中で死んだ持ち主のロックを回収した側は、`<lock root>/merge/<ロック名>.unresolved/<token>.json` を書いてから回収する。
  このファイルがある間は、**その PR を含まない merge-pr はどれも何も変えずに exit 1**（`queue` に `recovered-stop`）で止まる。1 回止まっても消えない。
  その PR を列に入れて流すと最初に処理され（マージ済みなら記録と close だけ）、0 で終わればファイルを消す。前へ出した後は Issue を閉じる entry を
  実行の順で決め直す（同じ Issue の entry は実行の順で最後のものだけが閉じる。列は失敗で止まるので、全部がマージされるまで閉じない）。それ以外の段で死んだ持ち主は
  `recovered` を記録して続ける。
- **記録**: entry の状態が変わるたびに `queue` の行（`state=waiting` / `lock-timeout` / `recovered` / `recovered-stop` / `running` / `retry` / `merged` / `stopped`、
  `pos=` `attempt=` `exit=` `pr=`）。`queue` の行は HEAD を持たず進捗に数えない（docs/orchestrate/run-log.md）。`run-log.mjs status` が `queue:` に出す。

`cpu.heavy` などの検証のロックも同じ札の規約で先着順になった（`machine-lock.ts` と `machine-lock-sync.mjs`。docs/design/verification-config.md §9.2）。
standalone の `verify-run.sh`（`.claude` と `.agents`）も同じ札の規約に追従した。`commandmate-skills` の写しへは #4277 の札の規約を cmate-verify 0.7.0（skills PR #314）、#4288 の 1 番（pgid・退避の読み・観測の 3 値）を 0.8.0（skills PR #315）で移植済み。#4288 の 2 番 PR1a でロックの節に足した run-lock・supervisor.lock 用の関数（既定で働かない）と owner の排他作成は未移植で、それまで写しの 0.8.0 とはバイト一致しない（プロトコルは同じなので、混在しても取り合いの規則は変わらない）。

## 6-2 merge train の診断（merge-train.mjs）

（#4369 PR1。設計: docs/design/merge-train-4369.md。マージの段は PR1b で、この節の道具はまだマージしない）

```bash
node scripts/orchestrate/merge-train.mjs --run-dir "workspace/orchestration/runs/$DATE" --issues "$RUN_ISSUES" \
  --queue "$MERGE_ISSUES"   # entry は --queue と同じ <issue>[/<item>][@<pr>]
  # [--base develop] [--max-prs 5] [--rebuild-max 0|1] [--keep-refs 3] [--json] ほか（--help 相当は usage）
```

- **何をするか**: 候補の PR を選び（PR 自身の CI が全緑・記録と断片がそろう・precheck の条件が読める・依存のファイルを変えない など。外した PR は理由つきで報告）、
  `origin/<base>` の先端 `B0` の上に GitHub の squash を手元で再現した単一親の鎖 `T_1..T_N` を作り、組み合わせを確かめ（衝突の印・全候補の条件の和の precheck、
  `--heavy-to-ci`）、`train/<base>/<train ID>` へ push して、その ref の push run（`ci-pr.yml`）1 回の結果を待って報告する。
  作業用のツリーは `os.tmpdir()` の下の `git clone --shared` で、リポジトリの `git worktree list` には載らない（終わりに消す）。
- **報告**: `<run-dir>/train/<train ID>.json`（`--json` で標準出力にも）と、run の記録の `train` の行（HEAD を持たず進捗に数えない。`run-log.mjs status` の `train:`）。
  precheck の記録は `<run-dir>/train/` に書き、merge-pr が読む run の記録には書かない。
  報告のファイルを書けなければ `verdict: stopped`・exit 1 になり、`reason` の `before that:` の後ろに、元の verdict・exit・理由が残る（#4974）。
- **exit**: 0 緑（または候補 0 本）・1 赤／条件・コマンドの失敗／再実行の後の緑（`green-after-rerun-unverified`。人向けの文の先頭に「赤ではない（再実行の後の緑。未確認）」）・
  2 使い方／不適格（依存が違う・`merge=` の属性 など）・3 precheck の保留・4 CI 待ちの間に base が動いた・124 ロック／CI の登録／CI の時間切れ。
- **4 つの決まり**（`tests/unit/docs/ci-merge-train-4369.test.ts` が固定する）:
  1. 報告は常に `publishable: false`。どの verdict でも、作り直しや再実行の後でも変わらない
  2. 緑は `B0` の上の `T_N` の 1 回の CI の結果だけで、マージの根拠にも merge-pr の確認（取り込み・precheck・必須の CI・`--last`）を省く根拠にもならない
  3. train の ref を base へ入れない・その ref から PR を作らない（merge-train 自身も base・PR・Issue へは書かない）
  4. マージは train が無いときと同じ引数・同じ方法で merge-pr を回す（`--queue` の最後の entry の自動の `last` もそのまま）
- **ロック**: base ごとの `train.<owner>.<repo>.<base>`（lock root の下の `train/`）。merge のロックは取らないので merge-pr を止めない。
- **残る ref**: 緑・赤の train の ref は報告から見られるよう remote に残る。次の実行が、同じ run-dir の報告に記録した SHA と一致する古い ref だけを、新しい順で
  `--keep-refs`（既定 3）本を超えた分、lease つきで消す。報告の `refs.remaining` が残っている本数。前の日の run-dir の ref など、消せなかったものは人が消す:
  `git ls-remote origin 'refs/heads/train/*'` で一覧し、1 本ずつ `git push --force-with-lease=refs/heads/train/<base>/<ID>:<SHA> origin :refs/heads/train/<base>/<ID>`。

## 6-3 落ちたジョブの再実行と run の完走

（#4162。1 ジョブが早く落ちると、同じ run の残りが走っている間は `gh run rerun` が `already running` で拒まれ、`merge-pr.mjs` が exit 1 で止まっていた。#3783・#4149 で実測。）

`merge-pr.mjs` は落ちたジョブの run に `pending` のチェックが残っている間は再実行を送らず、完走を待つ。以前は「追加の API は呼ばない」だったが、#4974 で読む物を増やした: `gh pr checks` の `link` に加えて、PR の差分 `git diff --no-renames --name-only -z <base>...<HEAD>`、関わる run の `gh api repos/<repo>/actions/runs/<id>` と、その attempt 1 の job 一覧 `gh api repos/<repo>/actions/runs/<id>/attempts/1/jobs?per_page=100` を読む。全部の run を読み終えてから 1 回だけ判定し、送る。

自動で再実行を送るのは、次の 1〜5 を全部満たし、送る直前に読み直した attempt も 1 のときだけ:
1. PR の差分が、直下の `package.json`・`package-lock.json`・`npm-shrinkwrap.json`・`.npmrc`・`binding.gyp` と `.github/` の下に触らない（読めなければ止める）
2. 赤のチェックの全部に run と job の番号（`/actions/runs/<id>/job/<id>`）が在り、読んだ落ちた job と 1 対 1 で合う
3. 関わる run の全部が `completed`・`head_sha` が待つ HEAD・`.github/workflows/ci-pr.yml`・`pull_request`・`run_attempt` が 1
4. 落ちた job（`success`・`skipped` 以外）が 1 つ以上在り、`total_count` と受け取った数が合う
5. 落ちた job の全部が `failure` で、赤の段がちょうど 1 つ・その conclusion が `failure`、名前が E1 `Set up job`・E2 `Checkout` か `Setup Node.js`・E3 `Install dependencies` のどれか（完全一致）。まとめの `Unit Tests`・`E2E Tests` は赤の段が `Require every shard to pass` で、同じ run の対応する shard に落ちた物が 1 つ以上あり、その全部が 5 を満たすときだけ数えない

1 つでも欠けるか読めなければ送らず、`ci fail` を 1 行（`failed=` と `no-rerun=<condition>:<reason>`）記録して exit 1。送る直前にも run ごとに attempt を読み直し、1 でなければ（読めなければ）送らない。`already running` で拒まれたら、送っていないものとして判定を捨て、次の見る回で最初から読み直す。

止まったときは stderr に止まった条件・落ちた job と段の名前・手で流すコマンド（`gh run rerun <id> --failed --repo <repo>`）を出し、`pr merge` は 0。赤のチェックの link から run の番号が読めないとき（`no-rerun=checks:link`）は、流すコマンドを出せない。流し直した後にまた落ちて止まるとき（`after-rerun`）は、落ちた job と段の名前・流すコマンドを出さない。`run:attempt` で止まったときの job と段の名前は 1 回目の実行の物で（`failed jobs of attempt 1 (the red now may differ):`）、今の赤と違いうる。段がコードの赤（`stage:step-name`）のときは、手で流すコマンドの前に `a red of the code is fixed, not re-run; only when the environment is confirmed as the cause, ` と出し、流し直しではなく直す事を先に勧める。人かリーダーがそのコマンドで流し直すか、落ちた段がコードの赤なら直してワーカーに再指示する。`--queue` では、この exit 1 で列の全体が止まる（後ろの entry は流れない）。

- **待機の期限**: `--ci-timeout`（別の上限は設けない）。超えたら exit 124 で、`waiting for run <id> to finish before re-running it` と出す
- **develop が進んだとき**: 見るたびの確認（「6-2 CI 待ちの間に develop が動いたとき」）で exit 4。確かめた時に進んでいれば送らない。確かめた後の読みの間に進んだ時は 1 回送りうるが、次に見た時に exit 4 で止まり、マージはしない
- **PR の HEAD が進んだとき**: 待ちの間に動いたら exit 1（`ci` 段に `head-moved <sha>` を記録）。古い HEAD の run を再実行しても、マージする HEAD の確認にならない。新しい HEAD で再実行すれば続きから進む
- **記録**: 流し直しの行は `rerun=<id>` に `why=<E1..E3>` を足す。緑の行は常に `attempt=`（1 回目は `1`、読めなければ `unknown`、run が複数なら `<run>:<n>` を `,` で並べる）を持ち、この HEAD で道具が流し直していれば `after-rerun=<ids>` も持つ。attempt が読めなくてもマージは止めない
- **再実行の回数**: 同じ HEAD で 1 回のまま。受理された分だけを `rerun=<id>` と記録するので、待っている間に `merge-pr.mjs` が止まっても、再開後に 1 回送る。受理の後は、また落ちれば `after-rerun` で止まる

`Security Audit`（`npm audit`）は registry への接続失敗（HTTP 522 などの HTML がログに出る）で落ちることがある。監査の結果ではなく接続の失敗なので、ログで 5xx を確かめたら落ちたジョブだけを人かリーダーが手で再実行する（`gh run rerun <run-id> --failed`）。ログで確かめずに CI だけの赤を一過性と決めない。

## 6-3 落ちたジョブの理由をステップで読む

CI のジョブ名は「何を検査するはずだったか」で、落ちた理由ではない。赤いジョブは、失敗したステップの名前と、その後のステップが `skipped` かを読む。`Install dependencies` のタイムアウトやレジストリの 503 で落ちたなら、本体（ESLint・tsc・テスト）は実行されておらず、コードの問題ではない。
`gh api repos/Kewton/CommandMate/actions/runs/<run_id>/jobs` の `steps[].conclusion` で読む。run が進行中でも、終わったジョブのログは `gh api repos/Kewton/CommandMate/actions/jobs/<job_id>/logs` で取れる。同じジョブ名でも試行ごとに理由が変わるので、落ちるたびにログを読む。

## 6-3 マージの流れを定期的に見る

元の場所: team.md §7 の 2 つ目の項目（#4546 で移した。文は元のまま）

作る速さがマージの速さを超えると、開いた PR が溜まり、CI 1 回が長くなって、さらにマージが遅れる。PM は返しを待つだけでなく、定期的に「直近 1 時間のマージ数・開いた PR 数・ランナーの online 数・queued の最古」を見る。online 0 か queued 10 分超なら、ランナーの健康を先に確かめる（docs/orchestrate/ci-merge.md の「6-3 CI が queued のまま進まないとき」）

## 6-3 CI が queued のまま進まないとき

**今の手順（#4691 から。CI は GitHub のランナー）**: queued が長いときは、ランナーの基盤ではなく、GitHub の同時ジョブの上限か障害（githubstatus.com）を見る。

#4691 から CI は GitHub のランナー。次の 2 つの段落は self-hosted の時（〜2026-12-22）の記録:

CI が 10 分以上 queued のまま動かないときは、失敗ではなくランナーが居ないことを疑う。`gh api repos/Kewton/CommandMate/actions/runners` で online の数を見て、0 ならランナーの基盤（コンテナの実行環境）を確かめる。基盤の再起動は同じ基盤の上の他のランナーも止めるので、利用者に確かめてから行う。

ジョブが「The self-hosted runner lost communication with the server」で落ちたときは、テストの step が success でもコードの赤ではない。まず annotation を読む（`gh api repos/<repo>/check-runs/<job>/annotations`）。develop の push の run が走っている間は、precheck と次のマージを重ねない。

次の段落の「開発機で確かめても CI の実測にならない」は、今の GitHub のランナーでも同じ（「self-hosted のランナー」を「GitHub のランナー」と読み替える）:

self-hosted のランナーは使い捨てのコンテナで、開発機そのものではない。「CI のランナーにツール X が入っている」は、開発機で `command -v X` を叩いても実測にならない。過去の CI ログに実行の跡があるかを見るか、診断のステップを 1 回流す。確かめられないなら fail-closed のインストール手順を書く（`command -v X || <install>; command -v X || exit 1`）。件数やバージョンを受入基準にするときは、どちらで測った値かを書く。

## 6-3 git push の 5xx

`publish-pr.mjs` と `merge-pr.mjs` の `git push` は `pr-common.mjs` の `pushHead` を通る（#4162）。`gh` の書き込み（下の「gh の 5xx の再試行」）と違い、同じ SHA の push は送り直しても変わらないので、再試行する。

- **対象**: HTTP 500・502・503・504、`RPC failed`、接続切れ、理由が `Internal Server Error` だけの `[remote rejected]`（#4133 の実測の形）。`[rejected]` と、ほかの理由の `[remote rejected]`（非 fast-forward、hook、protected branch）は答えなので送り直さない。hook が `Internal Server Error` と出力しても、git の理由は `pre-receive hook declined` なので対象にならない
- **応答が消えたとき**: 失敗のたびに `git ls-remote origin refs/heads/<branch>` を読み、リモートがこの HEAD なら成功として進む
- **回数**: `gh` と同じ最大 4 回（10 秒・30 秒・60 秒あける）。尽きたら今までどおり exit 1
- **ローカルが進んだとき**: 送り元は常に確かめた SHA（`git push origin <sha>:refs/heads/<branch>`）で、`HEAD` やブランチ名を git に解決させない。確認の後に参照が動いても、送るのは検証と記録の SHA のまま。進んだコミットは次の実行で判定する。`publish-pr.mjs` の上流は push の後に `git config` で設定する（SHA の送り元では `-u` が効かない。設定の失敗は知らせるだけで止めない）

## 6-3 CI の登録までの時間と --ci-timeout

待ちを 2 つに分ける（#4148）:

- `--register-timeout`（既定 600 秒）: この HEAD にチェックが 1 つも無い間。GitHub が CI の run を作るまでの時間で、CI の遅さではない。超えると `no CI registered on <sha>` で exit 124
- `--ci-timeout`（既定 3600 秒）: 最初のチェックが見えてから。超えると今までどおり `CI did not settle` で exit 124

どちらも exit 124 で、再実行すれば同じ HEAD の CI を待ち直す。`git push` の 500（`remote rejected ... Internal Server Error`、#4133 で 2 回）は上の「6-3 git push の 5xx」のとおり再試行する。4 回とも失敗すると exit 1 で止まり（`git push failed: ...`。マージには進まない）、再実行すれば `refresh=unpushed` で push からやり直す。

#4133 の exit 124 の実測（`merge-4133c.out`）: 出力の 12 件はどれも `(not registered)` の付かない `pending` で、登録の遅れではなく登録後のジョブが 1 時間終わらなかった形だった。この形はこの分離でも exit 124 のままで、同じ HEAD で待ち直す前に `gh run view` でランナーの詰まりを見る。

## 6-2 分類器にマージを拒否されたとき

明示の許可（dispatch-terms の「マージを進めてよい」）がある run でも、auto mode の分類器がマージを拒否することがある（#4016）。実測は 15 run 中 3 run。11-01 と 11-02 は計 8 PR が、人手なし・許可ルールがあっても拒否された。拒否は毎回ではない。

決定: 「マージ可」は残す。拒否されたら `merge-pr.mjs` と `gh pr merge` の言い換えなど別の経路で再試行せず、CI の合格を確かめて「マージ可能」を報告し、残りの PR もマージせずに止まる。

## 6-2 コメントの中の衝突マーカーの実例

2026-08-22 に JSDoc ブロックコメントの
内側へ落ちた衝突マーカーをコミットした事例がある（**コメント内なので `tsc` は exit 0、
関連テストも緑**だった）。

## 6-3 fail を見落とした実例

2026-08-22 に「10 pass / 1 fail（Build）」の PR を、fail を目視で見落として
マージし develop のビルドを壊した。

## 6-3 既存の揺れが再発したときの担当

2026-11-04 の run で、`WorktreeDetailRefactored.test.tsx` の TC-3 が PR と develop で計 4 回落ちた。#4117 由来のテストの窓で、再実行で流している間に develop が赤になり、#4133 のワーカーが直した（負荷下 30 回で確認）。

再実行が効くのは最初の 1 回だけにする（#4148）。**同じテストが同じ run でもう一度落ちたら（PR でも develop の push でも）、再実行をやめて担当を決める**:

1. 由来を見る: `git log -S '<テスト名>' -- <テストのファイル>` で入れた PR を探し、run の記録と summary に、テスト名・落ちた回数・由来を書く
2. 担当を上から順に決める:
   - そのテストかその対象のファイルを scope に持つ、この run のワーカー → そのワーカーへ再指示する
   - 無ければ、次にマージする PR のワーカー。契約の scope にテストのファイルを足して再指示する（#4133 の形。PR 本文に「既存の揺れで、この PR の変更が原因ではない」と書く）
   - 走っているワーカーがいなければ、オーケストレーターが利用者に報告して追跡の Issue を提案する（起票は了承を得てから）
3. develop の push の CI がそのテストで赤なら、直るまで次のマージを止める

修正は負荷をかけて確かめる（直す前に落ちる条件で複数回）。1 回の緑では揺れが直った証拠にならない。

## 6-4 一本化のコミットと scope ゲート

**一本化のコミットには trailer `Orchestrator-Fold: module-reference` を付ける**（例: `git commit -m 'docs(module-reference): #<N> の断片を本体へ写す' --trailer 'Orchestrator-Fold: module-reference'`。trailer が無いと、再指示の後の scope ゲートが一本化を範囲外として落とす）。`docs/module-reference.md` だけを変え、この trailer を持つコミットだけが触ったパスは、その後にワーカーへ再指示しても `verify --task` の scope ゲートが差分から除くので、それを理由に exit 20 にはならない（#3588）。trailer の無いコミット（ワーカーの単独コミットを含む）や未コミットの変更が同じファイルを触った場合は、今までどおり範囲外として落ちる。merge コミット自身の編集は、`docs/module-reference.md` の中なら承認済みの統合（develop の取り込みで衝突を機械解決したもの）として除き、それ以外のファイルの編集はワーカーの変更として scope で判定する。`merge-pr.mjs` が一本化を越えて作業の HEAD を探す規則（`pr-common.mjs` の `workHeads`）は trailer を求めず、変えたファイルに加えて、そのコミット自身の `verify` の記録と、マージなら自動マージとの差も見る（定義は [run-log.md 1-5](./run-log.md#1-5-記録の中身と-next-の決まり)）。

同じ判定で、`work-evidence` ゲートも一本化のコミットを作業証跡のコミット数に数えない（#3633）。一本化のコミットだけのブランチを verify すると、scope は変更ゼロで合格しても work-evidence が作業証跡ゼロ（exit 21）にして未着手として止める。ワーカーのコミットが 1 つでもあれば今までどおり合格する（log の `orchestrator fold commit(s) excluded` が除いた数）。

## 6-4 一本化で表を壊さない

`docs/module-reference.md` は表なので、壊れても tsc・lint・CI は通る。一本化と衝突の解決では次を守る:

- **衝突は行単位で統合する**: CHANGELOG と同じ「両側保持」で解くと同じ行キーが 2 本になる。`git checkout --merge -- docs/module-reference.md` で衝突の状態に戻し、develop 側の行を土台に、自分の断片の追記を行キー（path）ごとに当て直す。検算は 3 つ: 行数が develop と一致（新規行の分だけ増）、`uniq -d` が 0 件、両方の Issue の注記が同じ行に共存していること（`grep -c` で両方の番号を数える）
- **2 本の注記を 1 行に畳むときは両方の文字列が残ったかを assert する**: 共通の接頭辞で畳むと片方のラベルが剥がれる。セル数の検査も重複行キーの検査もこれを検出しない。`git show origin/develop:docs/module-reference.md` の行と自分の断片から組み直すのが安全
- **生のパイプを退避する**: 追記の本文の、エスケープされていない `|` だけを `\|` にする。数えるときは `(?<!\\)\|` を使い、`awk -F'|'` や素の `split('|')` で数えない（本文の `\|` を区切りと誤読する）。不変条件は「develop の同じ行と比べてエスケープされていないパイプの数が変わらない」で、全行のセル数の絶対値ではない（コードスパンの中の `|` で既に数が違う行がある）
- **終端のパイプが無い行がある**: 行末が `|` だと決めて末尾 1 文字を外すと、終端パイプの無い行で本文の最後の 1 文字が消える。末尾が `|` かで分岐する。本文が残ったかは「元の行から終端パイプを除いた文字列が新しい行に含まれるか」で見る
- **断片の行番号のずれは誤りとは限らない**: 断片の `実在確認: docs/module-reference.md:N` はワーカーの base に対しての値で、その間に別の PR が行を足していれば挿入点より後ろだけずれる。`git show <ワーカーの base>:docs/module-reference.md` で照合し、行は行キーで同定する
- **上限を超えるときは古い記述を削る**: 上限は全体の大きさ・1 行の長さ・長い行の本数の 3 つ（`tests/unit/docs/module-reference-size-guard-3754.test.ts`）。行の上限は同じ行の古い記述を削る。削った行では、上の「元の行が含まれるか」の代わりに、削ると決めた部分を除いた元の文と、足した断片が残ったかを見る。

6-4 の bash で `cat` する断片（`runs/$DATE/module-reference-<N>.md`）の出どころ:

publish-pr.mjs が PR を出すときに run のディレクトリへ控えている（dev-reports/ は worktree と一緒に消える）

## 6-4 断片が無い PR の実例

（過去に実際に発生し、後追いで docs PR が必要になった）

## 6-4 断片と消えたテストを手で確かめる

CHANGELOG の断片は、同じタイミングで PR ブランチ上で次を確認する:

```bash
# changelog.d/<N>.md がこの PR のコミットに含まれている（未コミットの断片は出ない）
git diff --name-status origin/develop...HEAD -- changelog.d/   # 状態 A（追加）の changelog.d/<N>.md の 1 行だけであること
# 断片の書式が通る（他の断片も含めて全件を検証する）
node scripts/changelog-fragments.mjs check; echo "CHECK=$?"     # CHECK=0 であること
```

既存のテストが消えていないことも、同じタイミングで確認する（`unit-related` のゲートはテストが消えたことを検出できない。2-4-2 の #2936）:

```bash
# 削除された it / describe / test の行数。0 であること
git diff origin/develop...HEAD -- 'tests/**' | grep -cE '^-\s*(it|describe|test)\('
```

0 でなければ、差分を読んで意図を確かめる（名前の変更・移動なら理由が本文かコミットメッセージにあるか）。

変更された既存のテスト（状態 M）も、同じタイミングで先に数を数え、要約で読まずに各ファイルの差分を読む（S17 の手当て 5。消えたテストの数え方は削除だけを見るので、既存のテストの意味が書き換わっていても 0 になる）:

```bash
# 状態 M（変更された既存の試験ファイル）の数
git diff --name-status origin/develop...HEAD -- tests | awk '$1 == "M"' | wc -l
```

## squash のコミットの題名

`merge-pr.mjs` は `gh pr merge --squash --subject "<PR タイトル> (#<PR 番号>)"` で題名を渡す（タイトルが既に `(#<PR 番号>)` で終わるなら二重にしない）。
fold や develop の取り込みで work HEAD と異なるときも、merge の関門が読んだ PR の view のタイトルを使う（`table-permit.mjs` の merge の許可証の `subject`。`--pr` 指定でも同じ）。マージ後の develop のコミットの題名は PR の題名と一致する（#3618）。

## gh の 5xx の再試行

`publish-pr.mjs` と `merge-pr.mjs` の `gh` の呼び出しは、`pr-common.mjs` の `withGhRetry` を通る（#3633）。呼び直すのは読み取りの `gh`（`pr view` / `pr list` / `pr checks` / `issue view` / `run view` / `run list`、`gh api` の GET など。`isGhRead`）だけで、GitHub が `HTTP 502` / `503` / `504`（2026-10-12 の Partially Degraded の間の `504 Gateway Timeout` で、#3587・#3618・#3588 の merge-pr.mjs が計 10 回以上 exit 1 で止まった）を返したときと、接続が切れたとき（connection reset・i/o timeout など）だけ、10 秒・30 秒・60 秒あけて最大 4 回まで呼び直す。呼び直すたびに stderr へ `gh <サブコマンド>: <gh の 1 行目> — retrying in <秒>s (attempt <n>/4)` を出す。4xx（404・422・401 など）や本当の失敗（マージできない・チェックの待ち中の exit 8）は呼び直さず、今までどおりそのまま止まる。4 回とも 5xx なら最後の答えで今までどおり止まるので、外側での再試行は GitHub の障害が数分続いたときだけでよい。

例外は publish と merge の表の関門（`table-permit.mjs`、上の「6-2 publish と merge の直前の表の関門」）: 関門の読み（`gh pr view`・`gh pr list --state open`）は `withGhRetry` で包まない run で読み、5xx・接続エラーのときは関門が試みを最初からやり直す（読んだ値は全部捨て、同じ 10・30・60 秒・最大 4 回）。関門の後の `pr create`・`pr merge` の確かめと書いた後の view も包まない run で 1 回だけ読み、読めなければ確かめられなかったとして止まる（記録しない）。

書き込みの `gh`（`pr create` / `pr merge` / `run rerun` / `issue close`）は 1 回だけ送る（`ghWrite`）。504 は「GitHub が処理を終えたが応答が届かなかった」こともあるので、送り直すと PR が 2 本立つ・同じ HEAD の run を 2 回 rerun することがありうる。5xx・接続エラーで失敗したときは送り直さず、読み取りで 1 回確かめる: `pr create` はブランチの open な PR の一覧がちょうど 1 件で、その base と head が create の許可証の base・push した SHA と同じか、`pr merge` は PR が `MERGED` で head が merge の許可証の SHA（`--match-head-commit` に渡した `pin.head`）か、`run rerun` は run の試行番号（`gh run view <id> --json attempt`。送る前に読んでおく）が増えたか（status は見ない。`completed` は再実行の前にも、受理された再実行が確かめるまでに終わった後にもなる。送る直前に試行番号が 1 と読めなければ、送らない）、`issue close` は Issue が `CLOSED` か。済んでいれば stderr に `— not sent again; it went through` を出して成功として続け、済んでいないときは `— not sent again; it did not go through`、確かめる読み取りも失敗したときは `— not sent again; could not read whether it went through` を出して今までどおり失敗で止まる。HEAD ごとに rerun は 1 回の制御（`ci` の段の `rerun=`）は変わらない。

## 6-2 Unit Tests と Build を待つ例外

#4666 から merge-pr は既定で全チェックを待つ（正本: 上の「6-2 「CI が通れば」の許可と全チェックの合格」）。下の「待たなくてよい」の免除は全チェックを待たない形の上でだけ効いた規則で、今は効かない（`Build`・`Unit Tests` も含めて待つ）。

**例外: 契約の `gates` が `unit-related` の PR は、CI の `Unit Tests` が `pass` になってからマージする**（#2639）。
ローカルの裁定がテスト全体を含まないため。整理の契約（`lint`・`typecheck` だけ、2-4-3）も同じ。`merge-pr.mjs` は、検証が verify.yaml の `unit`
（テスト全体）を通していないかぎり `Unit Tests` を待つ（契約が定義した `unit@contract` は代わりにしない）。

**例外: build。CI の `Build` が `pass` になってからマージする**（#3477）。6-1-1 で build を PR の前の確認から外し、契約の既定のゲートにも
precheck にも build が無いので、ローカルのどの裁定もビルドを見ていない。ただし、マージする HEAD（refresh の後の HEAD）の precheck の記録に
`build=ok` があれば（`precheck.mjs --build`）、`Build` の `pending` は待たなくてよい。`--build` は CI の `Build` と同じ 3 つ
（`npm run build`・`build:cli`・`build:server`）を走らせ、`build=ok`・`build-cli=ok`・`build-server=ok` が揃ったときだけ代わりになる。ほかのジョブの扱いは上のとおり。

## 6-2 マージ後の自動キャンセル

マージ（または close）すると、**その PR の `pull_request` run は
`.github/workflows/cancel-pr-runs-on-close.yml` が自動で止める**（Issue #2330）。**手でキャンセル
しないこと。** マージ後に PR のチェックが `cancelled` と表示されるのは**正常であって失敗の証拠では
ない** — 裁定を出すのは develop 側の push run のほうである。この自動キャンセルは
`--event pull_request` と PR の head ref で絞るので、**develop / main の push run には構造的に
届かない**（＝安全網は止まらない）。

## Phase 6 止まる条件と二重実行の防止

**止まる条件。** どちらも、run の記録に、**作業の HEAD**（ワーカーの最後のコミット。衝突を解いたマージもなりうる。定義は run-log.md 1-5）の `verify=ok`（3-3・5-1）・`review=ok`（5-2b）・`findings=ok`（5-3）と、
**公開する HEAD**（push する・マージする HEAD）の `precheck=ok`（6-1-1）が無ければ、何も公開せずに止まり、欠けたものを出す（exit 1）。
**5-2b の対象でない Issue は `review` 段に `skip` を記録しておく**（忘れたレビューと、対象でないレビューを区別するため）。
公開する HEAD は、作業の HEAD そのものか、その上に develop の取り込み（6-2）と module-reference の一本化だけのコミット（6-4）を重ねたもの。
重ねたときは、その HEAD の precheck が要る（`merge-pr.mjs` は無ければ自分で走らせ、`publish-pr.mjs` は止まる）。
この判定は `run-log.mjs status` と同じ関数（`unmetStage`）で行い、記録には両方の HEAD を書く（`head` と `workHead`）ので、再開先と公開側の判定がずれない。
衝突の印が追跡ファイルにある・`changelog.d/<N>.md` がコミットに無い・module-reference の断片が無いときも止まる（6-4）。

**二重に実行しない。** ブランチに開いた PR があれば作らない（push だけして、その PR を記録する）。別のブランチの開いた PR が同じ Issue を指していれば止まる
（題名の `(#<N>)`、`/create-pr` が書く本文の `Closes #<N>`（`Fixes` / `Resolves` / `Refs` も）、ブランチ名の番号）。
マージ済みの PR はマージしない（記録が無ければ記録し、Issue が開いていれば閉じるだけ）。どちらも、途中で落ちた後に同じ引数で再実行すると続きから同じ結果になる。

## 6-4 一本化のコミットと merge-pr

`merge-pr.mjs` はこのコミットを越えてワーカーのコミットの `verify`・`review`・`findings` を使い、
一本化の後の HEAD の precheck は自分で走らせる（ほかのファイルも変えたコミットを足すと、そのコミットが作業の HEAD になり、`verify` から止まる）。

## 6-4 断片が無い PR をマージしない

**断片が無い PR はマージしない**（`publish-pr.mjs`・`merge-pr.mjs` が止まる）。`changelog.d/<N>.md` がコミットに含まれていない PR も、
module-reference の断片が無い PR も同じ扱いにする。リリースノートに載らない Issue が出る。`check` が exit 0 にならない PR もマージしない
（リリース時の `apply` は、1 つでも不正な断片があると何も書かずに止まる）。
