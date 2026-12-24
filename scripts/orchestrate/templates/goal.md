#! 契約の goal の雛形（/orchestrate 2-4-2）。持ち主はこのファイル（#3477）。orchestrate.md には写さない。
#! scripts/orchestrate/contract.mjs が `{{…}}` を Issue ごとの設定で埋め、`#!` で始まる行を落とす。
#! 担当（Claude / Command Code / OpenCode V2）で雛形を分けない。Command Code は `.claude/commands` を読まない（skill は `.commandcode/skills` と `.agents/skills` だけ）ので、どの節も省かない。OpenCode V2 も同じ雛形を使う（#4878）。
#! `{{REFACTOR_RULES}}` には kind: refactor のときだけ refactor-rules.md（2-4-3 の整理の決まり）が入る。
#! `{{FIXTURE_RULE}}` には scope が tests/fixtures/ の下に当たるときだけ fixture 走査テストの登録の文が入る（#4015）。
#! `{{ROUTES}}` には設定に routes があるときだけ経路表と割込み表が入る（#3884）。無ければ行ごと消え、goal は変わらない。
#! `{{TABLE}}` には設定に risk があるときだけ表の契約の節（見出し＋3 行以内。中身は contract.mjs の tableSection）が入る（#4664）。無ければ行ごと消え、goal は変わらない。
#! 4 の自己確認のコマンド（`{{SELF_CHECK_COMMANDS}}`）は contract.mjs の WORKER_SELF_CHECK_COMMANDS、禁止のコマンド（`{{FULL_SUITE_COMMAND}}`・`{{ALSO_FORBIDDEN_COMMANDS}}`）は WORKER_FORBIDDEN_COMMANDS、締めの行（`{{DONE_LINE}}`・`{{DONE_VERDICT}}`）は wait-verify.mjs の DONE_LINE_RE と同じ語から入る。ここに字で書かない（#4653）。
#! `{{ISSUE_BODY}}` には Issue 本文（事象 / 原因 / 確定仕様 / 受入基準）が入る。原因は file:line つきで書かれていること。
#! scope の列挙は goal に写さない（契約の scope.allow と、送るときの先頭の行が持つ。#4626）
{{ISSUE_URL}} を実装する（{{KIND_LABEL}}）。
スラッシュコマンドは使わず、このメッセージの手順どおりに直接実装すること。
確認や質問は求めず、最後まで自分で進めること。
{{DECISIONS}}
{{ISSUE_BODY}}
{{ROUTES}}
{{TABLE}}

## 実装の進め方
1. まず対象のコードを読み、上の説明が実コードと合っているか確かめる（行番号は古いことがある。名前で探す）。
   食い違っていたら実コードを正とし、判断をコミットメッセージ本文に書く。
2. 先に失敗するテストを書き、それから直す。陽性対照（直す前の実装で落ちる）と陰性対照（今までどおりの動きは変わらない）を置く。
   対照は実リポジトリのファイルを書き換えずに示す（`os.tmpdir()` 配下に `fs.mkdtempSync` で作り、`afterEach` で必ず削除する）。
3. **対になる場所を自分で探す。** 同じ処理の写し（PC とスマホ、チャット面とターミナル、ルートどうし、ツールごとの実装、同じ関数を別の関数越しに呼ぶ経路）、型の写し（`src/cli/types/`）、説明（`docs/` の ja と en、コメント）、古い動きを固定しているテスト。直した理由が、同じ場所の別の条件にも当てはまらないかも見る。scope の中なら一緒に直す。scope の外なら直さず、コミットメッセージ本文に「本文に無い指摘: <file>:<line> <内容>」と書く。探した結果は、見つからなかったときも「探した対象と、無かったこと」を本文に書く。文面・エラーを変えたら、`git grep -l '<変える前の文面>' -- tests/integration tests/e2e` で固定しているテストも探す（docs/orchestrate/contract.md#2-4-文面を変える契約と-integration）。
4. 確認に使うコマンドは {{SELF_CHECK_COMMANDS}} だけにする（**ガードのテスト `tests/unit/guards` は必ず含める**）。
   1 本目は、流す試験の一覧を機械が出す（ガードも入る）。**コミットの後**に流し、exit 3 ならコミットしてから流し直す（残った物が自分の変更でなければ `STOP`）。直したら `--amend` して 1 本目から。base は `origin/develop` だけ。stderr の `base=` の行を返しに貼り、`Test Files` の行が無い、またはその数が `test-files=` より少なければ赤と読む。走りの後に HEAD が同じで `git status --porcelain` が空（契約の yaml と `dev-reports/` を除く）である事も返しに書く。
   例外: 作る途中は、試験を 1 ファイルだけ `npx vitest run <試験のファイル>` で流してよい（フォルダごとは禁止。自己確認には数えない）。
   テスト全体（`{{FULL_SUITE_COMMAND}}`）は実行しないこと。全体は検証ゲートか CI が実行する。
   {{ALSO_FORBIDDEN_COMMANDS}} も同じ扱い（同じマシンでほかの検証が動いていて、負荷で互いに落ちる）。
#! <差し替えてよいのは「テストの共通設定・ヘルパーを変える」「広い範囲の rename」など、対のテストでは破損が見えない Issue だけ。**Issue の受入基準に `npm run test:unit` と書いてあることは差し替えの理由にならない**（orchestrate.md 2-4-2 の「差し替えの条件」を参照）。差し替えるときは、生成した goal のこの手順を手で直し、契約の gates を unit にする。gates を unit にしても runBy は sender のまま（流すのは送り手）>
5. コマンドはすべてフォアグラウンドで実行し、終わるまで待ってから次へ進む。
   例外は 4 の 1 本目だけ（下の作業ルールより優先）: 道具の上限（Claude Code は 10 分）を超えそうなら背景で流し（`| tee` などを挟まない。最後のコマンドの exit になる）、手番を終えずに終わりを待つ。待つ間は作業木を変えない。exit は背景の走りの物を読む。

## 作業ルール（厳守）
- 変更してよいのは scope.allow の範囲（このメッセージの先頭「実行契約」の「変更してよいのは次のパスのみ」の行に並ぶパス）と、下の 2 つの断片ファイル（`changelog.d/{{ISSUE}}.md` と `dev-reports/module-reference/issue-{{ISSUE}}.md`）だけ。
- 見つけた別の不具合や重複は直さない。「本文に無い指摘」として報告する。
{{TIER_RULE}}
{{PROCESS_RULE}}
- worktree の外（`$HOME`、`/tmp` など）に既にあるファイルやディレクトリは、確認のためでも消したり書き換えたりしない。本番（ポート 3000）に何も送らない。
  確認は `os.tmpdir()` 配下に作った一時ディレクトリ（private HOME など）の中で行う。
- 既存の `it(...)` / `describe(...)` を消したり名前を変えたりしない（上の「決定」が許したものを除く）。既存のテストの期待値も含め、変更が要ると判断したら、変えずに本文に無い指摘として報告する。
{{FIXTURE_RULE}}
{{REFACTOR_RULES}}
{{FRAGMENT_RULES}}
{{CHANGELOG_SECTION}}
- コミットは 1 つにまとめる。メッセージは `{{COMMIT_PREFIX}}: <要約> (#{{ISSUE}})`。本文に、決めたこと・確かめたこと・本文に無い指摘を書く。
  `.commandmate/tasks/` と `dev-reports/` はコミットに含めない。`changelog.d/{{ISSUE}}.md` は実装と同じコミットに含める。
- push と PR 作成はしない（オーケストレーターが行う）。
- 下の締めの行の `{{DONE_VERDICT}}` の `<n>` は、自己確認（上の確認のコマンド: lint・lint:sh・tsc・vitest）の exit を数字で書く: 全部 0 なら `0`、どれか落ちたら `1`。`-` など数字でないものは使わない（待つ側は数字でない DONE の行を返しの行と読まない）。
- 手番の最後の行は `{{DONE_LINE}}` に固定する（止まるときだけ `STOP: <理由>` を書き、`WAIT:` は使わない — 待つ側の wait-verify.mjs は DONE の行しか読まず、`WAIT:` はリーダー → PM の間だけ。`IMPL_COMPLETED` だけの行は終わりの形にしない。待つ側は `IMPL_COMPLETED` を「形の外の終わり方」として検出して知らせる）。
