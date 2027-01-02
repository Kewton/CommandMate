# 契約の起案の根拠と実測

2-4〜2-6・2.5-4（契約の起案）の規則は本体にある。ここには、その根拠と実測を移した（#3481）。

## 2-4 画面に見える変化の例

例（#3397、2026-10-06）: 1 回目の契約はサーバー・API・部品（`PromptStuckHint`・`PromptPanel`・`MobilePromptSheet`）までで、画面のフック（`useWorktreeDetailController`・`useTerminalPanePolling`）を範囲から漏らし、文言が描画されないまま合格した。
さらに親（`TerminalSplitPaneContent`・`WorktreeDetailRefactored`）は Auto-Yes 中にプロンプト欄を出さず、つないでも見えなかった（3 回目の整合性レビューで発見）。

## 2-4-1 断片方式にした理由

**なぜこうするか（2026-08-22 の実測）**: 全ワーカーが `CHANGELOG.md` の同じ節に追記すると、
**1 本マージするたびに残りの PR が全部 CONFLICTING になり、refresh → CI 全周やり直しが必要**になる。
CI は中央値 38 分（self-hosted 1 台・11 ジョブ、同時 5〜6 本なら 55 分）なので、
N 本のマージが N 回の直列 CI に化ける。実測では PR 21 本に対し CI 53 回（1 PR あたり 2.5 回）で、
やり直しの大半がこの結合に起因していた。断片方式なら PR 間の強制直列がほぼ消える。
2026-09-18 に、CHANGELOG の断片はコミットする方式に移った（#2640 / #2641）。オーケストレーターが 6-4 で `CHANGELOG.md` へ
書き写す方式では、書き写した PR をマージするたびに残りの PR が `## [Unreleased]` で衝突していた（2026-09-17〜18 の run で計 7 回、手で解消）。

## 2-4-1 実例を丸ごと貼る理由

**実例を丸ごと貼る理由（2026-08-22〜23 の実測）**: 形式を上の 1 行の抽象仕様だけで示していた Phase 4 では、
**4 ワーカー中 3 つが形式から外した**（#1930 は `- 構造化層の状態導出を…（Issue #1930、Epic #1921 Phase 4）`、
#1931 は `- opencode の SSE / REST 経路が…（Issue #1931）。`、#1933 は要約と Issue 番号をまとめて `**…**` の中へ入れた）。
規約どおりだったのは #1932 だけで、3 本ともオーケストレーターが一本化時に書き直している。一方、契約に実例を
丸ごと 1 本貼った #1994 の断片は初回から規約どおりだった。**抽象的な形式指定では守られず、実例なら守られる。**

module-reference 側は**実例だけでは足りない**（判断の根拠つき）。#1927 と #1932 の契約には既に
「`grep -n '^| \`<path>\`' docs/module-reference.md` で実在を確認してから書く」が入っていたのに、
**存在しない行への追記指示が #1927 で 4 件・#1932 で 1 件**出た（オーケストレーターが一本化時に裁定）。
CHANGELOG 側が**形式**の誤りで断片を見れば分かるのに対し、こちらは**事実**の誤りなので断片を読んでも分からない
──手本を足しても検出できる誤りが増えない。そこで指示を「確認する」から**「確認した出力（行番号つきの行キー）を
断片に書き写す」**へ変え、6-4 で断片を `cat` した時点で証拠の無い追記指示が目に見えるようにした
（**6-4 の手順自体は変更していない**。既存の `awk … uniq -d` は行が 2 本になった後しか捕まえられないが、
証拠の有無は写した瞬間に読めるので手順を足す必要が無い）。なお実在確認は**転記ブロックには入っていなかった**
（実測: 変更前の `.claude/commands/orchestrate.md` に `grep -n` は 1 箇所も無く、上記 2 本の契約は
オーケストレーターが手で足していた）ので、あわせて転記ブロックへ引き上げた。

契約の起案側は、断片の確認に使う grep の対象を列挙しない。ワーカーは列挙されたものだけを引くので、列挙の漏れがそのまま断片の「追記なし」になり、断片を読んでも分からない。「変更したファイルすべてについて行キーを引く」と書き、rename を含むときは旧名でも引かせる。6-4 ではオーケストレーターも同じ grep を独立に引いて突き合わせる。

## 2-4-2 雛形の実例と外のファイルを消した件

実例: パイロットの契約（#2595）は、この雛形のとおりに書いて一度で通った（goal は 3,282 文字。上限は 8,000 文字）。
Antigravity は、雛形にあるルールのうち次のものをすべて守った:
1 コミット・指定したメッセージ・scope 内・断片の形式・push/PR をしない・`IMPL_COMPLETED`・一時ディレクトリでの陰性対照。

**「worktree の外の既存ファイルを消さない」を書く理由**（2026-09-17 #2622）: #2622 は、テストが `$HOME` と `/tmp` に
ファイルを残す不具合だった。Antigravity は修正を確かめるために、残っていた本物のファイル
（`rm -f ~/.commandmate/hooks/claude-wt-1933-…json`、`rm -rf /tmp/cm-1933-worktree`）を消し、テストを実行して
再び作られないことを見た。確認の手順としては筋が通っているが、worktree の外の既存ファイルを消す操作であり、
goal では頼んでいなかった（goal の受入基準に「`/tmp/cm-1933-worktree` に何も残らない」と書いたことが、消す動機になったとみられる）。
scope ゲートは worktree の外の操作を見ないので、こうした操作は検証では捕まらない。今回は、消したのが不具合の残骸だけだったので害は無かった。

## 2-4-2 既存のテストと実装の進め方を書く理由

**「既存のテストを消さない」を書く理由**（2026-09-28 #2936）: #2936 は検証ゲートをすべて通ったが、既存テスト
「rejects a model for a tool that does not support it」を新しいテストに置き換えて消していた（レビューで見つけて再指示 1 回）。
`unit-related` のゲートは「テストが消えたこと」を検出できないので、6-4 で機械的に確かめる。

**「実装の進め方」の 3・4 を書く理由**（2026-09-17 #2605）: 以前の雛形は「テスト全体は自分で回さなくてよい」だった。
Antigravity はコミットの後にテスト全体をバックグラウンドで起動し、その終了を待つ間、何度もターンを閉じた
（自分を後で起こす機能を使った）。結果は次のとおり:

- wait がそのターン終了を完了と読み、作業途中で検証を始めた（3-3 の「完了の合図」、#2614）
- ワーカーのテスト全体と検証ゲートのテスト全体が同時に走った
- 負荷で赤くなった別のテストを、ワーカーが調べ直した

## 2-4-2 差し替えの条件を狭めた実測

実測（2026-09-20、#2770 / #2771 の run）: #2771 の `integration` ゲートと #2770 のワーカーの
`npm run test:unit` が重なり、**`Test Files 117 passed / Tests 1532 passed` で失敗テストはゼロなのに exit 1**
（`EnvironmentTeardownError: Closing rpc while "onUserConsoleLog" was pending`、load average 17 超）。
負荷が下がってから同じコミットで単独再実行すると exit 0 で再現しなかった。
このとき goal に `npm run test:unit` を書いたのはオーケストレーターで、理由は
**Issue の受入基準にそう書いてあったから**だった。

## 2-4-2 対になる場所を探す実測

実測（2026-10-05、不具合 19 項目 #3289〜#3305）: 16 項目が「片方にだけ足された・直された」形だった。
#3295 は Issue の「6 本」が実際は 31 か所だった（整合性レビューが見つけた）。

## 2-4-3 整理の決まりと実測の記録

**決まりと実測（Epic #3207、2026-10-04〜05）**: 23 列・約 90 手順を、約 50 本の PR で行った。
手順の名前（D-1 など）は、Epic の列（A〜W。Issue は #3209〜#3231）と、列の中の順番である。
契約は手順ごとに 1 つ書いた（`issue-<N>-s<k>.yaml`。goal の先頭に「この契約で行うこと（これだけ）」を置いた）。

## 2-4-3 採用しなかった手順

| 手順 | 採用しなかった理由 |
|---|---|
| D-1 | 52 行増。props が 22 個 |
| C-3・C-4 | 128 行増。引数が 19 個 |
| N-3・N-4 | 42 行増。別のツールの形式を束ねる |
| M-5 | 17 行増 |
| Q-3 | 4 行増 |
| G-7 | 2 つの並びの途中の処理が違う |
| O-5 | 重複をテストが固定済み |

## 2-4-3 置き場所と同期の理由

**新しいモジュールに置く理由**: テストは、モジュールをパスで差し替えている。
部分的な `vi.mock` は、同じモジュールの中の呼び出しには効かない。
既存のモジュールの中に共通の関数を置くと、テストを変えずには通らないことがある。
`NextResponse` を返す関数のように、依存が増える関数は、その依存を持ってよい層だけが import する新しいファイルに置く。
実測: 既存のモジュールの中に置くよう Issue に書いた 2 つ（P-1、Q-1）は、ワーカーが止まり、新しいファイルに置き直した。止まった理由は別である。

- P-1 は、部分的な `vi.mock` に当たった。`resolveInstanceTarget` だけを差し替えるテスト
  （`tests/unit/cli/commands/respond-opencode-v2-2945.test.ts`）である。置き直した先は `src/cli/commands/command-target.ts`
- Q-1 は、依存の向きで置けなかった。共通の関数を `src/lib/session/resolve-session-target.ts` の中に置くと、
  そのモジュールが `next/server` に依存する。そのモジュールは、API ルート以外（`src/lib/push` と `src/lib/relay`）からも import されている。
  置き直した先は `src/lib/session/session-target-conflict-response.ts`

**`await` を足さない理由**: 「無いと確かめてから入れる」処理の間に `await` を足すと、同時に走った処理が二重に入れる隙ができる。
実測: E-5 と M-5 の契約に、この決まりを書いた。M-5 の契約では、共通の関数を同期にし、`db` などは呼び出し側から引数で渡すと決めた。

## 2-5 実害の記録

2026-08-02 の実害に基づく。live tmux テストが `TMUX_TMPDIR` で隔離したつもりのまま `kill-server` を
撃ち、**稼働中の全 `mcbd-*` セッションを消して並列ワーカーを即死させた**。テストは 3/3 緑で、CI は
tmux 非導入で skip するため誰も気付かない。`tests/unit/config/tmux-live-test-safety.test.ts` が
unit ゲートで同型を弾くが、契約側にも明示すること。

## 2-6 隔離の雛形の理由

**理由**（2026-09-28）: #2944 / #2945 は、契約に隔離の手順を具体的に書いたことで、ワーカーが本番に触れずに実機確認できた。
一方 #2937 では、実装の途中で隔離が効かないまま走った実行があり、利用者の `~/.commandmate/opencode-v2/` の記録が消えたとみられる。
`env-clean` は `~/.commandmate` 直下の増減しか見ないので、下の階層が消えても捕まらない。

## 対策の形を見る理由

2.5-4（直す前に整える）から移した。

**理由（#3208、2026-10-04 の集計）**: 2026-09-01 以降の fix 198 本は、中央値で 94 行を足し、9 行を消していた。
足した以上に消した fix は 5 本だった。原因が分かる回帰 66 件のうち、35 件は bug の修正が原因だった。
同じ処理が 2 か所以上にあると、片方だけが直されて食い違う。

## 2-2 devDependencies を入れる理由

2026-09-17 の run では 3 つの worktree すべてで起き、
ワーカーが自力で補った（Claude は `npm install --include=dev`、Antigravity は main dir の `node_modules` をコピー）。

## 2-2 依存が欠けた worktree の見分け方

`node_modules` があっても中身が欠けていることがある（中断したコピー・install）。存在チェックでは見分けられない。

- 兆候: ワーカーの tsc に `Cannot find module 'fs' / 'path'`・`Cannot find name 'process'` が大量に出て、`tsconfig.json` の `include` に無いファイルまで発生源に並ぶ。自分のコードを疑う前に `ls node_modules | wc -l` を主のチェックアウトと比べる（1〜2 件の差は hoisting で無害、桁違いだけを異常と見る）
- 数が揃っていても 1 パッケージだけ部分的なことがある。`for d in */ @*/*/; do [ -f "$d/package.json" ] || echo "MISSING: $d"; done` で `package.json` の無いものを探す（lint・tsc・unit は通り、`npm run build` だけが落ちる形がある）
- 直したらワーカーに「大量の未解決は環境起因だった、npm install は不要」と伝える

## 2-4 和集合にする実測

（2026-10-04 #3184 で実測。19 件が範囲外になり exit 20）。

## 2-4 HOME 配下の置き場所の実例

#2934 で `CM_OPENCODE_V2_DIR` を足したときにこれが無く、起動処理を走らせるテストが利用者の
`~/.commandmate/opencode-v2/` を消していた（#2948 で修正）。`env-clean` は `~/.commandmate` **直下**の増減しか見ないので、
その下の中身が消えても捕まらない。

## 2-4 生成器が止まる条件

- 生成器は、出力する契約を正準のパーサー（`src/lib/tasks/contract-parser.ts`）と同じ制約で検査する（title 200 文字・gate の形と重複・scope の形）。
- **goal が 8,000 文字を超えると生成が失敗する**（契約の上限）。Issue 本文を要点に縮めた `issueBodyFile` を渡し直す。検査するのは parser が数える文字列と同じで（末尾に改行を足さない。YAML は `|-`）、ちょうど 8,000 文字は生成も送信も通る（#4135）
- `scope` に `CHANGELOG.md` / `docs/module-reference.md` を書くと生成が失敗する（2-4-1）。`requireCommit: true` は常に入る
- 同じ設定で再実行しても契約は変わらない（`unchanged`）。中身の違う契約が既にあると止まる。送信前に直すときだけ `--force`
- `--worktree` を付けた生成は、別の item の sidecar・読めない sidecar が在っても止まる（中身は「2-4 表の契約（risk・table）」の節）
- `agent` は `claude` か `command-code`（易、#4238）か `opencode-v2`（#4878）。`agent: antigravity` は契約を作らず、`command-code` に置き換えた旨を出して止まる（exit 1）。`command-code` と `opencode-v2` に `model` は書かない（docs/orchestrate/command-code.md、docs/orchestrate/workers.md）

## 2-4 src を触る契約の build-server

`typecheck`（`NODE_OPTIONS=--max-old-space-size=6144 npx tsc --noEmit`）は `tsconfig.json` だけを読み、`lib` は `esnext`。サーバーのビルドの `tsconfig.server.json` は `tsconfig.base.json` の `ES2022` までで、`include` も別にある。
だから「サーバーのビルドだけで落ちる型エラー」は `typecheck` を通る。実例（#4124）: #4114 のコードが #4115 で初めてサーバーのビルドに入り、`isWellFormed` が CI の `Build` で落ちた。

決定（#4135）: 新しいゲートは足さず、既にある `build-server` を、生成器の既定に入れる。`gates` を省略し、scope が `src/` の下か `server.ts`・`tsconfig.server.json`・`tsconfig.base.json` に届くときだけ `[lint, typecheck, build-server, unit-related]` になる。「届く」は scope ゲートの意味（`src/lib/verification/scope-gate-glob.ts`）で読む: `src` 単独、`**/*.ts`、`{src,docs}/**` も届く。

`--worktree`（省略時はカレントディレクトリ）の `.commandmate/verify.yaml` に `build-server` が無ければ足さない。`POST /tasks` が未知のゲートを 400 で拒否し、従来の既定で送れていた契約が送れなくなるため。

**`lint-sh`（#4527）**: 同じ理由で、`--worktree` の `.commandmate/verify.yaml` が `lint-sh` を宣言していれば、生成する契約の `verify.gates` に必ず `lint-sh` を入れる（`lint` の直後）。**既定の gates でも、`gates` を書き出した設定でも、`kind: refactor` の 2 ゲートでも同じ**で、足す向きだけ — 書いたゲートを減らさない・並べ替えない。宣言していない worktree は従来どおり。`--worktree` を省いたときは 2 つの経路で worktree が違う: **ファイルへ書き出す `generate --config …`（`--out` の有無を問わない）はカレントディレクトリ**を worktree にする（`writeContract` の既定）ので、カレントの `.commandmate/verify.yaml` を見て `lint-sh` を入れる。**`--stdout` は worktree を持たない `loadConfig`** なので入れない（プレビューはファイル出力と一致しないことがある。ランナーは常に `--worktree` を付けるので実害は無い）。足すのはゲートの形・上限の検査より前なので、追加で 32 個を超える契約は送られずに断られる。動機: #4433 の契約が `gates: [lint, typecheck, build-server, unit-related]` と書き出し、verify の run 3534 が宣言した全ゲート PASS でも、同じコミットの precheck と CI の shellcheck が SC1003（`scripts/uat/run-server.sh:126`）で落ちた — 書き出した一覧はそのまま走るからである。

| 実測（2026-11-04、この worktree・warm、load average 30〜41） | 所要 |
|---|---|
| `npm run build:server` 3 回 | 3.63 / 3.65 / 3.33 秒 |
| `npx tsc --noEmit` 1 回 | 24.19 秒 |

既定に入れても検証の時間はほとんど変わらない。

- `gates` を書いた設定は書いたとおりに走る（生成器は足さず、verify.yaml も確かめない）。本体の雛形が `build-server` を書くのはそのため
- `kind: refactor` の既定は `[lint, typecheck]` のまま（テストが固定している）。CI の `Build` を待つので、マージの前には検出する

## 2-4 契約が先回りする対のファイルと期待の反転

（#4015。2026-10-30 の run と 2026-11-02 の #4106 で、ワーカーが範囲を守った結果、検証が exit 20 になった。）

- `tests/fixtures/` の下を scope に書くと、goal に「fixture を走査するテストの表・許可リストへの登録も受入基準に入れる」が入る（#4000: 検出テスト 3 本が件数・許可リストで数えていた）。走査するテストは契約の起案者が scope に足す
- `src/config/slash-commands-catalog.json` を scope に書くと、`tests/unit/lib/slash-command-description-override.test.ts` が scope に入る（#3998: 説明の衝突を解くとキーが分かれ、leaf の一覧を固定するこのテストが変わる）
- `.claude/skills/` の下を scope に書くと、`.claude/skills/sync-map.json` が scope に入る（#4106: `mapped` パッケージの全ファイルの sha256 を固定するので、`SKILL.md` に限らず pin の打ち直しが要る）。どれも `changelog.d/<N>.md` と同じく、書いてあっても重複しない。足した分も `MAX_SCOPE_PATTERNS` に数える
- API のルート（`src/app/api/` の下の `.ts`）か CLI のコード（`src/cli/` の下の `.ts`）に当たる scope を書くと、`src/cli/types/**` が scope に入る（#4148: #4132 の `src/cli/types/api-responses.ts` が範囲外で 2 本目の契約になった。CLI は API の応答の型をここに写している）。判定は scope ゲートの glob の意味（`src/lib/verification/scope-gate-glob.ts`）での交差で、`src/app`・`src/app/**/route.ts`・`**/*.ts`・`src/{app,cli}/**` も当たる。`src/app/**/page.tsx`・`**/*.md` は当たらない。`src/**`・`src/cli/**` のように既に含む書き方や、`src/cli/types/` だけの scope には足さない。ブレースの展開が 1024 通りを超える指定は判定せず、足さずに `contract: note:` を stderr へ出すので、当たるなら自分で書く
- `.claude/skills/<name>/**` を scope に書くとき、`.agents/skills/<name>/` に写しがあるスキルは `.agents/skills/<name>/**` も対で書く（`contract.mjs` は足さない）。`tests/unit/skills/<name>/mirror.test.ts` が両者のバイト一致を固定しているので、片方だけだと「写しを直して scope が赤」か「直さず unit が赤」になる。fixture や `.sh` を足すスキルは、ファイル一覧を固定する `mirror.test.ts` と `.sh` の本数を数えるテストも scope に入れる。scope の FAIL を見たら、まず `diff -rq .claude/skills/<name> .agents/skills/<name>` で写しが同じかを確かめてから裁定する
- Issue が「prop で渡す」と書いていても、間の親が子の props を `useMemo(() => ({…}))` の 1 つのオブジェクトとして自前で組んでいると、その親を編集しないと値が届かない。チャット面の `live`（`ChatSurfaceLiveState`）に値を足す Issue は、`src/components/worktree/TerminalSplitPaneContent.tsx` と `src/components/worktree/MobileTerminalTab.tsx`（セッション一覧なら `src/components/sessions/SessionTile.tsx`）を scope に入れる。起案時は消費者から親へ 1 段ずつ `grep -n '<Component' -A 20` で辿って確かめる。親を scope に入れられないときは、消費側が既に受け取っている生データ（`frame` など）から同じ述語で導き `live.<flag> ?? predicate(frame)` にするか（`||` ではなく `??`）、scope 内の共通祖先に context を置く（先例 `src/contexts/WorktreeChatSendContext.tsx`）
- **期待を反転する契約**（#3999: 「ターミナル面に Plan review の操作を出さない」を反転して describe/it 名が変わり、precheck の removed-tests が落ちた）: 契約の決定が既存の振る舞いを反転するときは、plan に「removed-tests を許可する（理由）」を先に書き、その run の precheck に `--allow-removed-tests` を付ける。理由が plan に無いまま付けない

## 2-4 文面を変える契約と integration

（#4162。#4149 の文面の変更が既存の integration テストを壊し、PR の CI で初めて出た。）

契約の `unit-related` は `tests/unit` だけを見る。`tests/integration` をゲートに足すとテスト全体の順番待ちに並ぶので、広げない。文面やエラーを変える契約は、変更と対になるテストを次のように指定する:

- **探す**: 雛形の手順 3 が、ワーカーに `git grep -l '<変える前の文面>' -- tests/integration tests/e2e` を指示する
- **起案者が先に分かるとき**: 当たるファイルを scope に足し、`decisions` にそのファイルと `NODE_ENV=test npx vitest run <ファイル>` を書く（そのファイルだけを走らせる。`npm run test:integration` は全体）
- **scope の外で当たったとき**: ワーカーは直さず「本文に無い指摘」に書く。オーケストレーターは 2 本目の契約か同じ PR の修正で受ける

`contract.mjs` に自動の先回りは足さない。文面を変えるかどうかは scope のパターンから判定できず、`src/` に当てると全部の契約に出て読まれなくなる。

## 2-4-2 スラッシュコマンドが起動しなかった実測

（2026-09-17 #2598 で実測。ワーカーは skill を呼ばずに
直接実装した）

## 2-4-2 差し替えの条件の理由

理由は排他が片側にしか無いこと: `verify` の重いゲートは `mutex: cpu.heavy` を取るが、
**ワーカーが goal の指示で直接叩く `npm run test:unit` は mutex を取らない**。
両者が同じマシンで重なると、テストが全部通っているのにティアダウンの race でゲートが落ちる。

## 2-4-4 事前レビューを足した理由

**試行の結果（2026-10-09〜11-06）:** 実施は 12 本。5-2b の再レビューは 1 本あたり、実施した群 1.67 回、見せなかった群 1.40 回で、減らす効果は示せなかった（危ない Issue を選んで実施したので群どうしは比べられない）。
ほぼすべてで、実装の前に設計の誤り・反例を見つけた（#3701 の dedup の前後、#3713 の設計の差し替え、#4065 の反例）。これを理由に、縮めて常設した。
集計と判断案は `workspace/orchestration/runs/2026-11-05/trial-2-4-4/proposal.md`。

**試行を足したときの理由:**

#3397（読めない選択画面に Auto-Yes が Enter を送る）は
整合性レビューを 3 回受け（3 件 → 2 件 → 3 件）、1 往復で約 45 分かかった。指摘はコードの書き方ではなく設計の穴だった
（画面のキャッシュの寿命 5 秒と確認の間隔 2 秒、停止を通らないセッションの作り直しの経路、Auto-Yes 中は親がプロンプト欄を出さないこと）。

## 2.5 原因が本文にあってスキップした例

（2026-09-20 の run で #2780 / #2781 の 2 件をこの理由でスキップした。どちらも原因を file:line の表で
特定し、実測と検証済みの確定パッチまで本文に載せていた）

## 2.5-4 写しと全経路のテストの実例

（#3300: 欄の名前は同じで、必須か省略可かが違った。テストは、サーバーが返さない形の応答を手で作っていた）

（#3290: grep の語に掛からない経路が 1 本漏れた）

## 2-4 本文の原因が未実測のとき

Issue 本文の原因が実測していない仮説なら、goal に「本文の機構の説明は実測していない仮説である」と書き、受入条件の第 1 項を「変更の前に事象を再現し、失敗の機構を実測で確定する。本文の仮説が正しいかどうかを書く」にする。「実測を正とする」とだけ書くと、ワーカーは着手した後で仮説に引きずられる。
本文に対照実験の表があっても、それが再現する保証は無い（測ったときと画面の中身が違う）。表がある Issue でも測り直させる。
`scope.allow` / `deny` を書くときは、本文の転記で済ませず実ファイルを引く。この作業で本文の事実の誤り（ファイルの場所など）が見つかる。

## 2-4 委任の前に本文の前提を確かめる

- Issue 本文の「決定」「実装者はこれに従うこと」のブロックも、契約に写す前に前提をコードで確かめる。「〜から遷移できる」「〜で判定できる」は、その API・UI・関数が実在するかを grep で見る。本文の数値（件数・ジョブ数・行数）、「概算」と断った値、「実測が無い」という主張は数え直す（`gh run list` などで 1 回で覆るものは必ず叩く）。正しければそのまま従う
- 前提が崩れていたら決定に従わず、PM に諮る（開発リーダーは利用者へ直接聞かない）。決定が確定済みの Issue の本文は自動の Issue レビューで書き換えない。逸脱は設計方針書に理由と根拠の file:line を書く
- 契約を書く前に、直す対象の型・フィールドについて、定義・すべての生産者・すべての消費者・既存のテスト・似たフィールドを洗い、結果を goal に事実として書く。自分で調べて書いた Issue でも、最初に見つけた 1 か所を原因と決めて別の生産者を取りこぼしていることがある（片方だけ直すとテストは緑のまま穴が残る）。この洗い出しは `scope.allow` を決めるのにも使う。直すファイルは、画面・コマンドの入口から import を辿って確かめる。同じ名前の部品が 2 つあることがある（#4256 の Tooltip）
- 行の由来（どのコミットで入ったか）を書くときは `git blame -L <行範囲> <ref> -- <file>` を使い、出力（コミットと日付）をそのまま貼る。`git log -1 -- <file>` はファイルに最後に触ったコミットで、その行を入れたコミットではない
- 「0 件」「前例なし」を根拠に書く前に陽性対照を撃つ（同じファイルで在ると分かっている語が同じコマンド形で当たることを見る）。リテラルは `grep -F` で探し、ERE（`grep -E`）に `\|` を書かない。識別子は定数・enum 越しに参照されることがあるので、リテラルで 0 件なら定義側のシンボル名でも引く。契約に「前例は N 件」と書くなら、そのコマンドと出力を貼る
- goal には「本文と実コードが食い違えば実コードを正とし、訂正をコミットメッセージに書く」を入れる。ワーカーの逸脱の報告は、契約の誤りを直す材料として受ける

- Phase 1 では本文と一緒にコメントも取る（`gh issue view <N> --comments`、または `--json body,comments`）。起票の後に Q&A のコメントで方針が確定していることがあり、本文と逆のこともある。コメントに確定した方針があれば、契約の goal の「方針」はそれを正として書き、本文と食い違う点を明記する。「別 Issue で」と答えられた項目は scope から外す

## 2-4 Issue と契約にコードを載せるとき

- `gh issue view --json body` と `gh api` は、本文のコードの `\u00XX`（C0 制御文字）を `\^A` のようなキャレット表記に変えて返す。ワーカーは gh で本文を読むので、写したテストが黙って別の文字列になる。制御文字は `String.fromCharCode(0x1b)` や `\x1b` で書く
- パッチ全体を code fence で載せるとき、パッチの中に ```` ``` ```` があると外側の fence がそこで閉じる。外側は 4 連のバッククォートにする
- 本文をファイルに書いて `--body-file` で渡すとき、書いた道具が `…` のようなエスケープを実の文字に変えることがある。登録の前に `grep -c 'u2026' <file>` のように残っているかを確かめる
- 確定仕様を全文で載せた Issue は、起票の後に `gh issue view <N> --json body --jq .body` で取り直し、コードブロックを検証済みのファイルとバイトで比べる

## 2-4 契約の配り方と scope.allow の書き方

- **文の禁止と scope.allow を食い違わせない**: 契約の文（decisions・制限）で禁じても、`scope.allow` に入っていればワーカーは書き、verify も赤にしない（機械の許可が勝つ）。`contract.mjs generate` は `changelog.d/<issue>.md` を必ず allow に足し、goal に断片の書き方を入れるので、断片を書かせない回は生成した yaml から allow の行と goal の断片の節を消し、`grep -n changelog <yaml>` で残りが無いことを確かめてから送る。逆に文や再指示で範囲を広げるときは、名指ししたパスが allow に入っているかを送る前に確かめ、入っていなければ契約を作り直す（複数回の契約では最後の契約の allow で scope が裁定される）
- scope の glob では `[` と `]` は文字そのもの。Next.js の動的ルートは `src/app/api/worktrees/[id]/auto-yes/route.ts` とそのまま書く（シェルのエスケープの `[[]id]` は一致せず scope で exit 20 になる）。`*` で書いてもよい
- **契約は未コミットで配ってよい**。`work-evidence` / `scope` ゲートは変更集合から契約ファイル自身を
  除外する（#1580）ので、契約を置いただけの worktree が「作業済み」に見えることはない。
- `scope.allow` は**Issueが触ると宣言した範囲**を書く。広すぎる allow は scope ゲートを無力化し、
  狭すぎる allow は正当な変更を不合格にする。迷ったら Phase 1 の依存関係分析で洗い出した
  ファイル集合をそのまま使う。

## 2-4 scope.allow に対のテストを入れる探し方

- `src/` のファイルを `scope.allow` に入れたら、そのファイルを検査しているテストも入れる（ワーカーは scope 外のテストを直さず報告するだけなので、漏れると検証が落ちる）。探すのは名前の推測ではなく grep: 変える関数・定数名で `grep -rl "<名前>" tests/`、モジュールを差し替えているテストを `grep -rl "vi.mock('@/<モジュールのパス>'" tests/`（export を足すと部分モックに無くて落ちる）、値や挙動を変えるなら変える前の値そのもの（`grep -rn "'<旧い値>'" tests/`。定数名を使わずリテラルで固定しているテストがある）
- `tests/unit/` には `lib/` の有無で同じモジュールのツリーが 2 つある（`tests/unit/hooks` と `tests/unit/lib/hooks`、`detection`・`polling`・`cli-tools` も）。`find tests -path '*<module>*'` で全部拾い、書いた glob が 0 件でないことも確かめる
- 定数の正本（`src/config/*.ts` など）を入れたら `tests/unit/config/<同名>.test.ts` を無条件で入れる（配列の identity を固定していることがあり、値を保った差し替えでも落ちる）
- 受入条件が「表示される・答えられる」のように層をまたぐときは、`grep -rl "<検出層の関数名>" src/` で既存の消費者を全部見て、同じ判断を通すべきものを入れる
- 列挙値（CLI tool id・hook の種類・権限モードなど）を足す Issue は、同種の既存の値で `grep -rln '<既存の値>' src tests docs .claude scripts` を回して候補を出す（`Record<…>` の型・一覧を固定するテスト・docs のツール一覧が一斉に赤になる）。ヒットを全部 allow に入れるのではなく、ヒットを読んで、新しい値のために変える必要がある生産者・消費者・試験だけを選び、上の「Issue が触ると宣言した範囲」に足す（値を読むだけで変えなくてよいファイルは入れない）。allow は広すぎると scope ゲートが効かなくなり、`contract.mjs` は 200 パターン（`MAX_SCOPE_PATTERNS`）を超える契約を作らない
- `docs/<path>.md` を入れたら `docs/en/<path>.md` も入れる（`tests/unit/docs/ja-en-heading-parity.test.ts` が見出しの対応を強制する）
- 範囲の漏れで落ちたら、まず自分の allow を疑い、違反ファイルごとにそれを強制したテスト・ガードを実測で特定する。再指示の回数に数えず、scope を広げた契約を `--contract` で送り直す（scope は送信時のスナップショットで、yaml を直すだけでは変わらない）

## 2-4 変異注入の戻しの確かめ方

契約に変異注入（一時的にコードを壊して、テストが落ちることを示す）を書くとき、戻したことの確認を `git diff --exit-code -- <file>` が exit 0、と書いてよいのは、そのファイルが `scope.allow` に入っていない（この Issue で変えない）ときだけ。`scope.allow` に入っているファイルなら「変異の前に `cp` で複製を取り、戻した後に複製と `diff -u` が無差分」と書く。そうしないと、正しく実装したワーカーほど条件を満たせない。別の Issue の契約から文面を写すときも、この点を見直す。

## 2-4 レビュー依頼の「試験の強さ」の観点

- レビュー依頼（`req-*.md`）の「試験の強さ」の観点は、変異を探させるのでなく、**区別すべき違いの項目**（今は契約の受入基準と表の行。`discriminate:` の欄は未導入）が仕様の違いを覆っているかを見させ、**足りない違い**を挙げさせる
- 足りない違いは次の版の区別の項目（受入基準・表の行）として返させ、通す側の変異を作る側に選ばせない
- 実装の前に、**見分けるべき誤った実装の一覧の下書き**を agy に頼む段を置く（[antigravity.md の「頼む仕事」](antigravity.md#頼む仕事人の決定-2026-12-04)）。口は `commandmate ask <wt> "<依頼>" --instance <agy> --headless` だけで、読むだけ。高リスクの単位だけ（Sprint あたり数回）で、読むだけにする作業木の手順はリンク先（同じ antigravity.md の「頼む仕事」）。設計の 1 つの版に 1 回、人が見ている間だけ（無人の実行・Schedule・Auto-Yes・relay には使わない）
- 返答はそのままワーカーへ流さない。契約に入れる行を選ぶのはリーダー
- 根拠: S17 の振り返りと workspace の enabler-test-discrimination の M5（#4740 束 7）

## 2-4 実装方針を書くときの確かめ

- 契約や起票で既存のヘルパを使えと指示するときは、そのヘルパが何を対象にするかを先に自分で読む（例: システムディレクトリの判定が `/tmp`・`/var` まで含み、`os.tmpdir()` を使うテストの隔離を壊す）
- 失敗時の方向（allow か ask か、fail-open か fail-closed か）はツールごとに逆のことがある。推測で決めず、確かめた結果か「推奨」として書く
- 同じ穴を横展開する Issue は、並行する開発がすべて着地してから範囲を取り直す（着地前の調査は古い。並行の開発自身が同じ形の穴を増やすことがある）
- ワーカーがコミットに書いた「本文からの意図的な逸脱」は、マージの前にオーケストレーターが grep などで独立に裏を取る

## 2-4 広い移行の Issue の網羅を数で確かめる

広い機械的な移行（生の UI 要素 → 共通部品など）の Issue は、ワーカーが強調された手順だけをこなして本体を残したまま完了にすることがある。ゲートが緑でも網羅は別。受入基準に残数の数え方（例 `grep -rE '<button' src/components/<dir> --include='*.tsx' | wc -l` をディレクトリ別に）と目標値を書き、完了後にオーケストレーターが同じコマンドで数える。変更したファイルの数が想定より極端に少なければ未達を疑う。
未達が大きく危険な画面に及ぶなら、独断で全面移行を強制せず、残りを別 Issue に分けるかを利用者に訊く。
新しい操作の UI（パレット・ダイアログ・フォーカストラップ）は、テストがイベントをフォーカスの当たらない要素へ直接撃っていないかを見る。実際のフォーカス経路（`document.activeElement`）を通すテストを受入基準に入れる。

## 2-4 実際に起きた失敗を直す契約

実際に起きた失敗を直す Issue は、run の記録・ログに残った出力をそのまま fixture にすることを受入基準に書く（ワーカーが文面を作ると、陽性対照がすべて緑でも本物の形に当たらないまま検証とレビューを通る）。マージの前に、オーケストレーターが実測のログと判定（正規表現など）を自分で突き合わせる。

## 2-4-2 テスト全体の書き方の方針

書き方は次の方針にしている:

- **禁止は「テスト全体」に限る**。対のテスト・lint・tsc は数十秒で終わるので、ワーカーが自分で確かめられる
- **待ち方は肯定形で書く**。特定の機能名を出して禁じると、かえってその機能を意識させるおそれがあるため
- **守られる保証は無い**。3-3 の合図確認は、この指示の有無にかかわらず行う

## 2-4-2 sonnet 担当とサブエージェント

サブエージェントについての指示は要らない: `.claude/agents/*.md` は `model: inherit` なので、ワーカーがサブエージェントを呼んでも
    セッションと同じモデル（sonnet）で走る（`model: opus` 固定だった頃は、その部分だけ opus で走っていた）

## 2-4 静的ガードの試験の書き方

ソースを読んで禁止の参照・構文を探す試験（許可リスト・資格情報の名前のガードなど）は、「回避できる書き方」を Codex のレビューが毎回別の形で見つけ、足し算の直しが続きやすい。#4436 の L0（許可リスト）と #4439 の L4（資格情報の名前のガード）で、同じ種類の指摘が 2 回ずつ続いた（段 6、2026-11-17。L4 は連結の正規化の穴が `'oauth_' + ('creds.json')`・`${'cre'+'ds'}` と形を変えて 2 回）。直しを足すのをやめ、書き方の規則にした。

1. **試験の冒頭に脅威の範囲を書く。** 範囲内: 「うっかり足したら落ちる」書き方（直接の参照・リテラルどうしの連結やテンプレートまで）。範囲外: 変数経由の連結・eval 相当などの意図的な難読化、同じ利用者の権限の手元の悪意のあるプロセス、確認と読み取りの間の差し替え（TOCTOU）
2. **禁止リストより許可リスト。** 禁止の文字列を増やすのでなく、参照の解決先を名指しで限る（型チェッカーで解決先を policy・型・本体が使う標準のグローバルに限る、など）
3. **文字列の手書き正規化より構文に沿った評価。** 正規表現や手書きの正規化でなく AST・型で判定する。畳み込む範囲（文字列リテラルどうしの連結とテンプレートまで）を試験の冒頭に書く
4. **判定は元の位置（行番号）で。** 正規化で改行が消えて行番号がずれると、許可の行が複製で免除される
5. **対象は明記する。** 例: #4439 は追跡されているファイル（tracked files）だけを見る。`git add` していない新しいファイルは対象外で、docs に tracked files と書く
6. **陰性の対照（落ちるべき例）を先に書き、今の HEAD で赤を確かめてから実装する。**
7. **レビューの依頼文にも同じ範囲を書く。** Codex の再レビューの brief に範囲を書き、範囲外の回避は P3（記録だけ）として扱うよう頼む。範囲内で同じ種類が 2 回出たら直しを送らず STOP（team.md §6 の 6）

同じ種類の指摘の一覧は `workspace/orchestration/same-kind-findings.md`（リーダーは依頼文を書く前に読む）。根拠: 段 6 の L0・L4（`workspace/orchestration/runs/2026-11-17/lead-return-s6.md` の静的ガードの節。追跡されない置き場所で、main のチェックアウトにしか無い）。

## 2-4 表の契約（risk・table）

#4664。team.md §6 の 2 の 5 領域（送信の経路と relay・ロック・データ・公開の API と CLI の契約・ゲートと検証の定義）に触れる変更は、契約の設定に表の契約を書く。

```yaml
risk: [gate]                  # 5 領域の id（send / lock / data / public-contract / gate）。または risk: { none: "<理由>" }
table:
  test: tests/unit/…-<N>.test.ts       # defineTableTest で書く表の試験（scope の内側）
  oracle: tests/unit/…-<N>.oracle.ts   # 期待の読み（src を import しない。scope の内側）
  writers: { grep: "…", under: src }   # 任意。当たる各ファイルの名前（一意でなければパス）を試験か oracle に書く
```

- 欄を書いた設定だけを確かめる（書かない設定の生成は今と同じ）。`risk` のリストには `table` が要る。`risk.none` の理由は空にできない（routes の理由と同じ `requireReason`）。`writers` は `--worktree` があるとき当たりが 0 件なら止まる
- goal には `## 表の契約` の節（見出し＋3 行以内）が入る: 表の試験と oracle だけの 1 コミットを先に作る（作業ルールの「コミットは 1 つ」より優先）。その後で oracle と、oracle が tests/ の中で import するファイルを変えるコミットは、本文に `table-change: <行・理由>` を書く。免除なら理由
- 5 領域の正は `scripts/orchestrate/table-judge.mjs` の `RISK_AREAS`（`table-contract.mjs` が re-export する）（名前。team.md と一致を試験で縛る）と `AREA_PATHS`（パス。広く取る）。中身の印（`send-keys`・`sendKeys(`・DB の書き込みの `.prepare(`・`db.exec(`・`acquire…Lock`）を持つファイルは、`AREA_PATHS` に当たるか、理由つきの `AREA_EXCLUSIONS` に載る（`tests/unit/guards/area-paths-markers-4664.test.ts`）
- `--worktree` を付けた生成は（`--stdout`・`--out` でも）、その木の `.commandmate/tasks/table-<issue>.json`（sidecar。git は無視する）を書き直すか、何も無ければ消す。`--worktree` の無い生成は sidecar に触れず、stderr で言う。scope が 5 領域に当たるのに `risk` が無い設定も stderr に出す（止めない。判定は変えたファイルで行う）。これらの行の頭は `contract: table: #<N>:` で、`contract: note:` ではない（`note:` の出た item を直列・波に 2 本までにする規則（plan-check.md 1-4）は試験の広がりのため。表の行は試験を広げない）。sidecar の名は Issue の番号だけなので、その木に別の item の sidecar が在る時（`item` だけを比べる。無い・`null` は「item なし」で、名の在る item とは別。`key` は比べない）は、契約も sidecar も書かず・消さずに exit 1（`--stdout` の stdout は空）。前の item の作業が済んでいて置き換えるなら `--replace-sidecar`（`--worktree` が無ければ exit 2）を付け、越えた時だけ、書く・消すの後に stderr へ `contract: table: #<N>: --replace-sidecar: item <前> → <後>`（item なしは `(none)`、消す時は末尾に ` (removed)`）を出す。sidecar が読めない時（リンク・ふつうのファイルでない・開けない・JSON でない・オブジェクトでない・`item` が字でも `null` でもない・`issue` がこの Issue の番号でない）も同じく exit 1 で、`--replace-sidecar` でも越えない（中を見てから手で消す）
- `table.test`・`table.oracle` に `..` の区間は書けない（`tests/**` の scope の内側でも理由つきで止まる）
- 照合は precheck の段 `table`（#4664 PR-2b α）。読みは `scripts/orchestrate/table-read.mjs` の `readTableInput` 1 回で、判定の値を 1 つの `facts`（item・base の ref・HEAD・HEAD の印・`rev-list --reverse --first-parent --parents <base の OID>..HEAD` の行・根の印・変更・sidecar の状態と値）にし、`tin = sha256(canonical(facts))` を作る。判定は `table-judge.mjs` の `judgeFacts(facts)` だけ: 印を消した（D・T）＝`marker-deleted`、HEAD に印が無い・5 領域の変更も宣言も無い・根（最初の自分のコミットの親）に印が無いは not-applicable、自分のコミットが無い＝`no-own-commit`、その後は領域・免除・宣言・table の有無（PR-2a の段 1〜6）。親の無い行（根の commit・shallow の境目）か merge だけの履歴は、fail でなければ `acts-unknown` の fail
- 判定は専用の封（seal）`<run-dir>/table-seal/<issue>[-<item>]-<HEAD>` に残す（`table-seal.mjs`）。表の段が効いて合格なら受理の字 `canonical({ v: 1, issue, item, head, baseRef, tin, judge })`（記録は `table=ok`、`opts=` の末尾に `,tin:<sha256>`）、入力が読めない・fail・効くか不明なら拒否の字（`table=fail`）、効かない（`table-judge.mjs` の `actsOf` が false）ならファイルを消す（`table` の段は書かない。記録は今のまま）。`judge` は判定のコード 5 file（table-judge・table-read・table-shape・table-seal・glob-path）の digest で、コードが変わった版の seal は一致しない（precheck を手で流し直す）。書く・消すに失敗したら `table=fail`
- precheck の再利用は今の条件に「seal が今の判定の求める字と一致（効かないなら seal が無い）」を足す。merge-pr の step 4 は precheck を走らせ直すと決めた後、重い実行の待ちの後で HEAD と台帳を読み直して決め直し、入力が読めない・seal があって今の入力の受理の字と一致しない・その HEAD の最新の precheck が `table=fail` なら走らせ直さずに止まる（判定はしない。字を比べるだけ）。merge-train の precheck は表を読まない（`table: false`）。publish・merge の push・create・merge の直前は `table-permit.mjs` の関門が seal の字を `table-seal.mjs` の `sealGate` で比べ（seal が無いときだけ `actsOf` を訊く）、合わなければ書かない（#4664 PR-2b β。ci-merge.md「6-2 publish と merge の直前の表の関門」）
- 表そのものの照合（試験と oracle・1 コミット目・閉包の `table-change:`・書き手）は `table-notes.mjs` の note で、precheck のログの `## table notes` に出るだけ（合否・seal・記録に入らない）

## 2-4 変えるファイルを固定している試験の知らせ（contract: pins:）

`contract.mjs generate` は `--worktree` を付けたとき、契約と sidecar を書き終えた後に stderr へ `contract: pins: #<N>:` の行を出す（`contract: note:` ではない）。知らせるだけで止めない（契約の YAML・stdout・exit code は変わらない）。`[text]` に出る試験のほとんどは変えずに済む試験なので、当たりを止める条件にはしない。

行の印と読む順（上から最初に当たった印だけに数える）:

1. `[sha]` — 試験がファイルの今の中身の sha256 を持つ。期待の更新が要る。
2. `[size]` — 試験がパスと `process.cwd()` / `__dirname` / `import.meta`、`.size` / `byteLength`、`toBeLessThan` / `toBeLessThanOrEqual` と上限の数を持つ。`bytes`・`size`（`x.bytes`・`x.size` も）・`byteLength(…)` を `<`・`<=`・`>`・`>=` で 4 桁以上の数か同じ試験の `const 名前 = 数`（大文字）と比べる形も見る。上限には比べた相手の数だけを使い、`toBeLessThan` / `toBeLessThanOrEqual` の道は今のまま。ただし `byteLength(…)` は括弧の中に括弧が在る形（例 `Buffer.byteLength(fs.readFileSync(f)) <= 108000`）には当たらない。出す数は上限 − 今の bytes。残りを goal に書いた上限と比べる。試験が `toBeLessThan` か `toBeLessThanOrEqual` かで残りが 1 byte 違い得る。
3. `[text]` — 試験がパスの名前と 12 字以上の 1 行の文字列を持つ。名前を見て、変える字を固定しているなら、その試験を scope か goal に入れる。
4. 名前だけ — パスの名前だけを持つ。数だけ出す。

試験のパスが scope に当たるか、ファイル名が goal の字に在るときは「言及あり」として `[sha]`・`[text]` に出さない（数だけ言う）。`[size]` は言及があっても出る（`（言及あり）`）。

拾えない形は出力の最後の行にいつも出る 8 つ: フォルダごと読む試験、複数のファイルをまとめた hash、組み立てたパス、関数や表の名前だけで固定する試験、import だけの試験、根の印が無く相対のパスで読む試験、正規表現や 12 字より短い字だけで固定する試験、toBeLessThan・toBeLessThanOrEqual でも bytes・size・byteLength(…) と 4 桁以上の数の比べでもない大きさの上限（byteLength の括弧の中に括弧が在る物を含む）。0 件は「無い」ではない。「名前だけ」は数に入るだけで安全という意味ではない。`.github/workflows` の全部をまとめた sha を固定する試験（#4973）は出ない例。

誤って当たる形: `path.join(DOCS_DIR, 'CLAUDE.md')` のように変数を挟むと、変数の指す先が字では分からないので直下の `CLAUDE.md` に当たる。一時の木に同じ名前のファイルを書くだけの試験も `[text]` に出る。

契約を作る側は `scope-pins.mjs` を子の node（`--max-old-space-size=512`、時間切れ 10 秒、`SIGKILL`、maxBuffer 4 MB、環境変数は足さない）で起こし、時間切れ・signal・0 以外の exit・maxBuffer 超え・起動の失敗・JSON でない出力・行の頭の違いは「調べていない: <理由>」の 1 行にして exit は変えない。子の stderr はそのまま流さない。1 MB（1,048,576 bytes）を超える試験は解析せず、最初の行に `大きい試験=<数>` を出す。

実測（L1、2026-12-25。土台は各契約の作られた develop。試験の本数で、重なりは 1 と数える）:

| 契約 | [sha] | [size] | [text] | 計 | 名前だけ（組） |
|---|---|---|---|---|---|
| #4981 の 1 回目 | 1 | 0 | 20 | 21 | 51 |
| #4878 | 0 | 5 | 54 | 56 | 10 |
| #4868 | 0 | 1 | 15 | 16 | 4 |
| #4974 B | 0 | 5 | 46 | 49 | 9 |
| #4950 | 0 | 0 | 28 | 28 | 4 |

- 見落としていた 3 本: #4981 の `full-unit-reason-4875.oracle` が `[sha]`、`contract-message-goal-coherence` が `[text]`、#4878 の `orchestrate-size-headroom-4276` が `[size]`（残り 8）に出る。
- 関係の無い当たり: #4981 の 21 本を 1 本ずつ見て 5 本（verify-draft・contract-lint-sh-4527・require-commit-conformance・record-scenes・lint-sh-notice-3478。どれも scope の本物のファイルを読まない）。ほかの 4 件は数えていない。table-contract-4664 は全部のコードを歩いて本物を読むので関係が在る。
- 所要: 試験 約 3,770 本で、子の node の起動も入れて 0.3〜1.4 秒（引くファイルの数で変わる。load1 15〜20 の時の値）。
