# run の記録の決まり

本体の 1-5 から、run の記録の中身と `status` の `next` の決まりを移した（#3481）。記録はスクリプトが書く。

## 1-5 記録の中身と next の決まり

（1 行 1 段の JSON。issue・段・結果・HEAD・task id・契約・担当とモデル・所要時間・時刻）。追記だけなので、同じフォルダの別の run の
ファイルは上書きしない。`verify` / `review` / `findings` / `precheck` / `ci` / `merge` は HEAD つきでしか記録できない（その HEAD にだけ効く）。
`status` の `next` は、**最新の HEAD について満たしていない最初の段**: 後の段が通った後で前の段が `fail` になればそこへ戻り、
HEAD が変われば検証・確認をやり直す（`skip` は通ったと数える。対象外の段も `skip` を記録する。ただし `verify` / `findings` / `precheck` は `ok` だけ）。
`verify` / `review` / `findings` は**作業の HEAD**で、ほかの段は**公開する HEAD** で見る。develop の取り込みや
module-reference の一本化を重ねた HEAD の記録には、`--work-head <作業の HEAD>` で作業の HEAD も書く（公開のスクリプトと precheck は自分で書く）。
**作業の HEAD** は、公開する HEAD から first-parent を下って最初に当たる次のコミット（`pr-common.mjs` `workHeads`、#4076）:
**そのコミット自身に `verify` の記録（`head` が一致。同じ work item。`fail` も含む）があれば、マージでも一本化でもそれが作業の HEAD**。
記録が無ければ、module-reference だけを変えたコミット（6-4 の一本化）は飛ばす。マージコミットは、**自身で何も変えていないと確かめられたとき
（親 2 つの自動マージ `git merge-tree --write-tree` と木が同じ。module-reference だけの違いは数えない）だけ**飛ばし（6-2 の衝突しない refresh）、
自身で `src` などを変えたマージと、確かめられないマージ（merge-tree の失敗・非対応の git・親が 3 つ以上）は作業の HEAD とする（黙って飛ばさない）。
それ以外のコミットは作業の HEAD（ワーカーの最後のコミット）。
したがって、ワーカーが develop との衝突を解いたマージ M で検証し直したときは、**M 自身の `verify` / `review` / `findings` が要る**（下の W の記録は使わない）。
M の後にワーカーが `src` を変えたコミット（通常のコミット、または `src` を書き換えたマージ）を重ねれば、それが作業の HEAD になり、M の記録は流用しない。
M の `verify` が `fail` なら、下の W の古い `ok` では通らない。記録の `head=M` を W に書き換えない（`precheck` の検証の再利用と環境の照合は記録の `head`・`key`・`env=` のまま行う）。
`status` は git を見ないので、precheck / `publish-pr.mjs` がこの規則で書いた `workHead`（M のときは `head` と同じなので書かない）を読み返し、
さらに**最新の HEAD 自身に `verify` の記録があればその HEAD を作業の HEAD とする**（`run-log.mjs` `verifiedAt` を公開側と共有）。衝突しない M の precheck が
`workHead=W` を書いた後で M の `verify` / `review` / `findings` を足しても、`status` と公開側はどちらも M に切り替わる（記録の順序によらず同じ結論）。
precheck の行は、その HEAD の作業の HEAD を毎回書き直す（`workHead` の無い precheck の行は、同じ HEAD の前の行の `workHead` を消して HEAD 自身とする）。
同じ HEAD の `ok` を再利用するのは、記録の `workHead` が今の規則の答えと同じときだけ（前の版が判定できないマージに `workHead=W` を書いた行は再利用せず、precheck をやり直して書き直す）。
`merge-pr.mjs` は 6-2 の refresh の後に作業の HEAD を決め直し、`verify` / `review` / `findings` をその HEAD で照合し直す（判定できない refresh は自身の記録が要り、push せず止まる）。
そのとき `merge=fail` を refresh の HEAD（M）で記録し、計算した作業の HEAD も書く（M 自身なら書かない。衝突しない refresh なら W のまま）ので、`status` の `next` は M の `verify` を指す（#4085）。
Unit Tests を待つかも、照合した作業の HEAD の `verify` で決める。
`--head` / `--work-head` は **`git rev-parse HEAD` の 40 桁の SHA だけ**を受け付ける（短い SHA は exit 2 で拒否。`publish-pr.mjs` が 40 桁で記録を探すため、短い SHA で書くと「記録が無い」と読まれる、#3664）。すでに記録された 7 桁の行は `status` が読める。
この規則は `publish-pr.mjs` / `merge-pr.mjs` の止まる条件と同じ関数（`unmetStage`）なので、再開先と公開側の判定はずれない。
`verify` は `scripts/orchestrate/wait-verify.mjs`（3-3）、`precheck` は `scripts/orchestrate/precheck.mjs`（6-1-1）が自分で書く。
`verify` / `precheck` の行は、所要時間を待ちと実行に分けた `queueSec`・`mutexSec`・`runSec` を持てる（#3884。省略可能で、無い行は今までどおり読む。
docs/orchestrate/ci-merge.md#6-1-1-重い検証の資源制御と待ちの記録）。`wait-verify.mjs` は、最後の `verify` が始めた run の各ゲートの `[timing]`
を `verify show <id> --json` で読んで合計して渡す（#3909。mutex 待ちの SKIP も入る。mutex 待ちだけの exit 99 で検証を並び直したとき（#3938）は、並び直した全試行の run の合計になる（docs/orchestrate/exit-codes.md#3-4-99-の対応）。`runSec` には待ちの無いゲートの duration も足す。run を読めないときは書かない。GATE 行からは読まない）。どのゲートもそれを持たない verify（古いサーバ、何も待たなかった run）の行にも書かない。
`status --json` の `stages.verify` で読める。
`merge-pr.mjs --queue` の `queue` の行（#4277）は進捗の段ではない: HEAD を持てず（`--head` を付けると拒否）、`readRecords` は `records` と別の
`logRecords` に返すので、`next`・`head`・unit の一覧・env-clean の集計には入らない。`status` は要約の後に `queue:` の段落（`--json` は `queue`）を出す
（docs/orchestrate/ci-merge.md#6-2-マージの列--queue）。

同じ日に複数の run が `workspace/orchestration/runs/$DATE/` を使うので、run のファイルは `plan-$RUN_ISSUES.md`・`summary-$RUN_ISSUES.md` のように Issue 番号の接尾辞を付けて書く。ディレクトリを作るときに `ls` で既存を確かめ、`>`・`cat >`・ファイルを書く道具は既存を確かめた後だけ使う（`workspace/` は gitignore なので git から戻せない）。

## 1-5 同じ Issue の複数の PR（work item）

1 つの Issue に PR が 2 本以上あるとき（PR 1a と PR 2 など）は、PR ごとに **`--item <名前>`**（英数字・`-`・`_`、32 文字まで）を付けて記録する（#3883）。
記録の行に `item` が入り、`status` は work item ごとに再開地点を出す（`#3883/d1`）。PR d1 の `merge=ok` で PR d2 は終わらず、PR d2 の HEAD で PR d1 の確認はやり直しにならない。
`item` の無い行（#3883 より前の行も）は Issue 自身の行として、今までどおりに読む。`wait-verify.mjs` と `consistency-review.mjs` も `--item` を受け取り、
記録・ログ名（`wait-<issue>-<item>.log`、`review-<issue>-<item>.md`）に同じ名前を使う。`wait-verify.mjs` の記録には、その実行の
**execution key**（`<run の Issue 範囲>:<work item>:<task id>:a<試行の番号>`）が `key` として入る。
`precheck.mjs` / `publish-pr.mjs` / `merge-pr.mjs` も `--item` を取り、その work item の行だけを読み、書く行にも `item` を入れる（#3883）。
各段の最新の行を Issue 全体で取ると、別の PR が後から書いた行で「no result」と止まり（2026-10-24 の run）、別の PR の `unit` ゲートの合格で
`Unit Tests` の待ちを飛ばしていた。`--item` を付けないときは `item` の無い行（Issue 自身の行）だけを読む。work item の行は混ぜない。
precheck のログは `precheck-<issue>[-<item>]-<短い SHA>.log`（同じ HEAD の再実行は `.a<n>.log`。前のログを上書きしない）、
module-reference の断片の写しは `module-reference-<issue>[-<item>].md`。`publish-pr.mjs` は、run の記録にある同じ Issue の別の work item の PR を
「同じ Issue の 2 本目の PR」として止めない（記録に無い PR は今までどおり止める）。`merge-pr.mjs --item` は、`--close <N>` を付けない限り Issue を閉じない
（最後の PR の呼び出しで `--close <N>` を付ける）。

## 1-5 2 本目の PR の changelog 断片

（#4192。2026-11-06 の run で #4175 の 2 本の PR がどちらも `changelog.d/4175.md` を作り、2 本目のマージで add/add の衝突になった。断片は 1 ファイル 1 項目で、`scripts/changelog-fragments.mjs` の `check` は 2 項目目を拒む。手で 1 項目に統合した解決のマージが作業の HEAD になり、検証を 1 回（約 44 分）やり直した。）

同じ Issue の PR が 2 本以上ある run では、断片 `changelog.d/<N>.md` を 1 本目と 2 本目で取り合わない:

- **順序:** 2 本目のワーカーは、1 本目のマージの後に develop を取り込んでから断片を書く。1 本目の前に 2 本目を送るときも、断片を書く段は 1 本目のマージの後に置く（plan.md の順にそう書く）
- **2 本目の契約に書くこと:** goal に「develop に `changelog.d/<N>.md` があれば、新しいファイルを作らず、その既存の 1 項目へ統合して両方の変更を残す（1 項目・1 行のまま。`node scripts/changelog-fragments.mjs check` が exit 0）」を足す。
  `scripts/orchestrate/contract.mjs` は、設定に `item:`（work item の名前）があるとき、この文を goal の断片の節に自動で入れる
  （#4212。`scripts/orchestrate/templates/fragment-rules.md` の `second-work-item`）。2 本目の PR の設定にだけ `item:` を書く。
  `key:` の接尾辞（`<N>-opus` への格上げ・設計の後の実装・`-b` など、同じ PR の契約の積み直し）では入らない。`scope.allow` の `changelog.d/<N>.md` はそのまま（既存のファイルの書き換えも同じパス）
- **統合の形:** 要約は Issue 全体を 1 文で言い直し、本文に 1 本目と 2 本目の変更を順に書く。1 本目の文を消さない
- 1 本目が develop に入る前に 2 本目の検証まで進んだときは、2 本目の断片を後で統合し直すことになり、作業の HEAD が変わって検証をやり直す。上の順序はそれを避けるため

## 1-5 work item の run の呼び出し

同じ Issue の PR が 2 本以上ある run は、**3-1 の送信から 6-2 のマージまで、全段に同じ `--item` を渡す**（#3883）。1 段でも落とすと、
その段は Issue 自身（`item` の無い行）の記録を読み書きし、後の段が「no result」で止まる・`status` の `next` と実際の作業が分かれる。
work item は **tasks.tsv の 6 列目に `item=<名前>` と書いて明示する**（`item=d1`）。各段は `item=` で始まる 6 列目からだけ `--item` を作る。
6 列目が無い行・`item=` で始まらない行（#3883 より前の run が 6 列目に書いた `3883-d1`・`3883-d1-r2` などの再試行ラベル）・`item=` だけの行は
`--item` を付けずに呼ぶ（今までどおり Issue 自身の記録）。**列の数で新旧を分けない**: 旧い run の記録は `item` が無いので、6 列目のラベルを
work item と読むと、再開した段が別の単位を読み書きし、publish・merge が「verify: no result」で止まる。本体の 3-3・5-1 の雛形は 5 列で読むので、
6 列の tasks.tsv（旧い run のラベル付きも）にはこの節の雛形を使う（5 列の雛形で読むと 5 列目のモデルに 6 列目がつながって入る）。

- **旧い run の再開**: tasks.tsv も記録も書き換えず、この節の雛形でそのまま読む。ラベルは `item=` で始まらないので、全段が `item` 無しのまま続く
- **work item への切り替え**: 切り替えるのは、これから送る（3-1）Issue だけ。その行の 6 列目に `item=<名前>` を書き、send の記録から
  `--item` を付ける。既に `item` 無しの記録がある Issue は、マージまで `item` 無しで通す（記録は移せない。途中で `item=` を書くと、それまでの
  verify・review の記録を読めない）。同じ work item の再送・再指示・切替の行も同じ `item=<名前>` を書く（`-r2` を名前に足すと別の work item に
  なる）。再試行のラベルを残すなら 7 列目に書く
- **同じ work item の行が複数あるとき**: 6-2 は (Issue, work item) ごとに最新の行だけをマージし、Issue を閉じるのはその Issue の
  最後の対象だけ（`d1`→`d2`→`d1` の再試行なら d1 の最新の行・d2 の順で、d2 だけ `--close`）。最後の行と同じ名前の先の行を終わりとして扱わない
- **item 無しの行（旧い run）**: 6-2 は (Issue, WT) を 1 つの PR とみなす。同じ WT の行は再試行で最新の 1 行だけ、別の WT は別の PR で
  どれも残す（#3880 の A1→A2→A1 の再試行なら A1 の最新の行・A2 の順）。最後の対象より前は `--close -`、最後だけ merge-pr の既定で閉じる。
  切替で WT を変えた行も別の PR に数える。旧い WT の PR を出していなければ、その対象で merge-pr が「no PR」で止まり、後の対象も Issue も
  閉じないので、どちらの PR を残すかを決めてから残りを呼ぶ

```bash
# 3-1: 送った行の 6 列目に item=<work item> を書き（item=d1 など。work item の無い Issue は item= だけ）、send の記録にも同じ --item を付ける
ITEM_ARGS=(); [ -z "$ITEM" ] || ITEM_ARGS=(--item "$ITEM")
printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$issue" "$WT" "$AGENT" "$TASK_ID" "$MODEL" "item=$ITEM" >> "workspace/orchestration/runs/$DATE/tasks.tsv"
node scripts/orchestrate/run-log.mjs append --run-dir "workspace/orchestration/runs/$DATE" --issues "$RUN_ISSUES" \
  --issue "$issue" --stage send --result "$SENT" --head "$(git -C "$WT_DIR" rev-parse HEAD)" --task "$TASK_ID" \
  --contract "$CONTRACT" --agent "$AGENT" --model "$MODEL" "${ITEM_ARGS[@]}"
```

```bash
# 3-3: 待機と検証。ログは runs/$DATE/wait-<issue>[-<item>].log。review の段がある Issue は 5-2b の処分が閉じた後に流す（docs/orchestrate/verify-queue.md#正式な検証は最後に-1-回）
while IFS="$(printf '\t')" read -r issue WT AGENT TASK_ID MODEL COL6 REST <&3; do
  ITEM=; case "$COL6" in item=?*) ITEM=${COL6#item=} ;; esac   # item= で始まらない 6 列目（旧い run のラベル）は item 無し
  ITEM_ARGS=(); [ -z "$ITEM" ] || ITEM_ARGS=(--item "$ITEM")
  WT_DIR=$(commandmatedev ls --json | jq -r --arg id "$WT" '.[] | select(.id == $id) | .path')
  node scripts/orchestrate/wait-verify.mjs --run-dir "workspace/orchestration/runs/$DATE" --issues "$RUN_ISSUES" \
    --issue "$issue" --wt "$WT" --worktree "$WT_DIR" --instance "$AGENT" --task "$TASK_ID" --model "$MODEL" "${ITEM_ARGS[@]}"
  echo "exit=$? issue=${issue} item=${ITEM:--}"
done 3< "workspace/orchestration/runs/$DATE/tasks.tsv"
```

```bash
# 5-2b: 整合性レビュー。work item の worktree を --worktree で名指す（省くと --item の既定は ../commandmate-issue-<N>-<item>。
# Issue の ../commandmate-issue-<N> は見ない）。保存先は runs/$DATE/review-<issue>[-<item>].md
while IFS="$(printf '\t')" read -r issue WT AGENT TASK_ID MODEL COL6 REST <&3; do
  ITEM=; case "$COL6" in item=?*) ITEM=${COL6#item=} ;; esac   # item= で始まらない 6 列目（旧い run のラベル）は item 無し
  ITEM_ARGS=(); [ -z "$ITEM" ] || ITEM_ARGS=(--item "$ITEM")
  WT_DIR=$(commandmatedev ls --json | jq -r --arg id "$WT" '.[] | select(.id == $id) | .path')
  node scripts/orchestrate/consistency-review.mjs --run-dir "workspace/orchestration/runs/$DATE" --issues "$RUN_ISSUES" \
    --issue "$issue" --head "$(git -C "$WT_DIR" rev-parse HEAD)" \
    --brief "workspace/orchestration/runs/$DATE/brief-review-${issue}${ITEM:+-$ITEM}.txt" --worktree "$WT_DIR" "${ITEM_ARGS[@]}"
  echo "review exit=$? issue=${issue} item=${ITEM:--}"
done 3< "workspace/orchestration/runs/$DATE/tasks.tsv"
```

```bash
# 5-3 の処置を終えた行の findings、6-1-1 の precheck、6-1 の公開（precheck が通った行だけ）
while IFS="$(printf '\t')" read -r issue WT AGENT TASK_ID MODEL COL6 REST <&3; do
  ITEM=; case "$COL6" in item=?*) ITEM=${COL6#item=} ;; esac   # item= で始まらない 6 列目（旧い run のラベル）は item 無し
  ITEM_ARGS=(); [ -z "$ITEM" ] || ITEM_ARGS=(--item "$ITEM")
  WT_DIR=$(commandmatedev ls --json | jq -r --arg id "$WT" '.[] | select(.id == $id) | .path')
  node scripts/orchestrate/run-log.mjs append --run-dir "workspace/orchestration/runs/$DATE" --issues "$RUN_ISSUES" \
    --issue "$issue" --stage findings --result ok --head "$(git -C "$WT_DIR" rev-parse HEAD)" "${ITEM_ARGS[@]}"
  node scripts/orchestrate/precheck.mjs --run-dir "workspace/orchestration/runs/$DATE" --issues "$RUN_ISSUES" \
    --issue "$issue" --worktree "$WT_DIR" "${ITEM_ARGS[@]}"
  RC=$?; echo "precheck exit=$RC issue=${issue} item=${ITEM:--}"   # runs/$DATE/precheck-<issue>[-<item>]-<sha>.log。3 は cpu.heavy が空かず裁定不能（再実行する。ci-merge.md 6-1-1）
  [ "$RC" = 0 ] || continue
  node scripts/orchestrate/publish-pr.mjs --run-dir "workspace/orchestration/runs/$DATE" --issues "$RUN_ISSUES" \
    --issue "$issue" --worktree "$WT_DIR" --label feature "${ITEM_ARGS[@]}"
  echo "publish exit=$? issue=${issue} item=${ITEM:--}"   # module-reference の控えは runs/$DATE/module-reference-<issue>[-<item>].md
done 3< "workspace/orchestration/runs/$DATE/tasks.tsv"
```

```bash
# 6-2: マージの対象は 1 PR に 1 本。item= の行は (Issue, work item)、item 無しの行（旧い run・work item の無い Issue）は (Issue, WT)
# を単位にし（同じ WT は再試行、別の WT は別の PR）、単位ごとの最新の行だけを、その単位が tasks.tsv に初めて出た順に 1 本ずつ。
# Issue を閉じるのはその Issue の最後の対象だけ。それより前の対象は閉じない（item 無しには --close - を付ける）。
# item 有りと無しが混ざる Issue はどれが最後か決められないので、全部 --close - にして、全部マージした後に手で閉じる
# 同じ単位を 1 回の呼び出しで順に流すなら merge-pr.mjs --queue（entry は <issue>[/<item>][@<pr>]。docs/orchestrate/ci-merge.md#6-2-マージの列--queue）
while IFS="$(printf '\t')" read -r CLOSE issue WT AGENT TASK_ID MODEL COL6 REST <&3; do
  ITEM=; case "$COL6" in item=?*) ITEM=${COL6#item=} ;; esac   # item= で始まらない 6 列目（旧い run のラベル）は item 無し
  ITEM_ARGS=(); [ -z "$ITEM" ] || ITEM_ARGS=(--item "$ITEM")
  case "$CLOSE" in close) ITEM_ARGS+=(--close "$issue") ;; keep) ITEM_ARGS+=(--close -) ;; esac   # default は merge-pr の既定
  WT_DIR=$(commandmatedev ls --json | jq -r --arg id "$WT" '.[] | select(.id == $id) | .path')
  node scripts/orchestrate/merge-pr.mjs --run-dir "workspace/orchestration/runs/$DATE" --issues "$RUN_ISSUES" \
    --issue "$issue" --worktree "$WT_DIR" "${ITEM_ARGS[@]}"
  RC=$?; echo "merge exit=$RC issue=${issue} item=${ITEM:--} wt=${WT} close=${CLOSE}"
  [ "$RC" = 0 ] || break   # 止まったら、その PR を直してから同じ雛形を回し直す（マージ済みの PR は merge-pr が記録だけ足して飛ばす）
done 3< <(awk -F'\t' '{
    it = ($6 ~ /^item=./) ? substr($6, 6) : ""
    k = (it != "") ? $1 SUBSEP "item" SUBSEP it : $1 SUBSEP "wt" SUBSEP $2
    if (!(k in row)) { order[++n] = k; issueOf[k] = $1; withItem[k] = (it != ""); if (it != "") items[$1]++; else plain[$1]++ }
    row[k] = $0
  } END {
    for (j = 1; j <= n; j++) last[issueOf[order[j]]] = order[j]
    for (j = 1; j <= n; j++) {
      k = order[j]; i = issueOf[k]
      if (items[i] && plain[i]) c = "keep"
      else if (k != last[i]) c = withItem[k] ? "default" : "keep"
      else c = withItem[k] ? "close" : "default"
      print c "\t" row[k]
    }
  }' "workspace/orchestration/runs/$DATE/tasks.tsv")
```

- 再開は `run-log.mjs status` の work item ごとの行（`#3883/d1`）で、`next` の段から上の雛形の同じ行を呼ぶ
- 6-4 の一本化は、work item ごとの控え（`module-reference-<issue>-<item>.md`）を読む
- 再指示（3-4）の `--after-reinstruct` の呼び出しにも同じ `--item` を付ける。merge-pr の待つ範囲（既定で全チェック、`--last` は付けても同じ）は ci-merge.md#6-2-ci-が通ればの許可と全チェックの合格
- 3-1 の送信（`launch-worker.mjs send --item`）は `send-<issue>[-<item>][.a<n>].out` / `.err`、5-1 の契約なしの検証は `execution-key.mjs allocate` で
  `verify-<issue>[-<item>][.a<n>].json` を呼び出しごとに排他的に取り、記録に同じ `--item` と execution key（`--key`）を入れる（#3883。本体の 5-1 の雛形は 6 列目を読む）
- 5-1 の契約なしの検証も、wait-verify と同じ実行の入力の manifest を残す（#3883 N6）: `env-manifest.mjs start` を `verify` の直前、`end` を直後に呼び、
  `verify-<issue>[-<item>][.a<n>].env.json` に execution key と一緒に置く。`end` は記録の note に足す `env=<hash>` を出し、検証中に入力が変わっていれば
  `env-changed-during-verify=<項目>` と exit 3（雛形は `RC=3`＝`verify=fail` にする。裁定にしない）。precheck / publish / merge はこの `env=` を 3-3 の記録と同じに照らし合わせる
  （docs/orchestrate/workers.md の「合格を使う地点も環境を照らし合わせる」）

## 1-5 リーダーが直接流した verify の記録（record-verify）

wait-verify はワーカーの合図（`IMPL_COMPLETED`）を待つので、リーダーが `commandmatedev verify <wt>` を直接流した run には使えない（#4482。Sprint 7 の A1〜D2 では
`verify=ok` を手で書き、note に run 番号を書いた）。直接の run は、終わった後に run 番号から記録する（run 番号・head・結果が残る。env は書かない）:

```bash
node scripts/orchestrate/run-log.mjs record-verify --run-dir "workspace/orchestration/runs/$DATE" --issues "$RUN_ISSUES" \
  --issue "$issue" --run "$RUN_ID" --wt "$WT" --worktree "$WT_DIR" [--head "$(git -C "$WT_DIR" rev-parse HEAD)"] [--task "$TASK_ID"] "${ITEM_ARGS[@]}"
```

- **写すのは run の事実だけ**: `verify show <run> --json` を読み、`passed` だけを `verify=ok`、`failed`・`error`・`cancelled`・`not_started` を `fail` と書く。
  ゲートごとの結果は note の `gates=<id>:<ok|skip|fail>,…`（`passed`→ok、`skipped`→skip、ほか→fail）。合否の裁定は今までどおり verify の run（直の実行の
  ゲートの結果を読み替えて合格にしない、team.md §10-4）
- **終わっていない run は記録しない**: `running`・`queued`（と知らない status）は exit 3 で断る（結果を決めない）。終わってから呼び直す
- **別の run を取り違えない**: run の `worktreeId` が `--wt` でない・答えた run の id が違う・`--task` と run の task が違う・`--worktree` が
  `commandmatedev ls --json` の `--wt` の path と realpath で一致しない・同じ work item に同じ run が既に記録済み（wait-verify の行の `run=<id>` も含む）なら
  exit 4 で断る。`--task` は照合にだけ使い、run に task が無いときも記録には書かない
- **head は、その run が確かめた木と同じだと言えるときだけ書く（fail-closed）**: run は HEAD を持たないので、HEAD は記録する時点の worktree の HEAD とし、
  次をすべて満たすときだけ書く。言えない・読めないときは exit 4 で断る
  - 作業ツリーに未コミットの変更が無い（`dirty-tree.mjs` の `dirtyPaths`。`.commandmate/tasks/`・`dev-reports/` は数えない。読めなければ断る）
  - HEAD のコミットが run の開始より前で、**HEAD が run の開始より後に動いていない**: HEAD の reflog の最新の項目の時刻
    （`git log -g -1 --date=unix --format=%gd HEAD`。`%ct` はコミットの時刻なので使わない）が開始より前。reflog は秒単位なので、開始と同じ秒の移動は後と数える。
    古いコミットへの `reset`・`checkout`・`merge --ff-only` もこれで断る。reflog が読めなければ断る
  - `--head` を付けたなら、それが HEAD
- **env は書かない（`env=none`）**: 直の実行には run の開始時の manifest が無い。記録する時点の manifest を代わりに書くと、run の後の環境の変化
  （`node_modules` の付け替え・設定ファイルの削除や mtime を保った差し戻し）を時刻では見分けられず、run が見ていない環境を run の環境として残しうる
  （レビュー 2 回の P2。人の判断 (a)、Issue #4482 のコメント）。そこで env は主張せず、`.env.json` も書かない。`env-manifest.mjs` の `verifyEnvState` は
  `env=none` を `same` と読まず、`env=` の無い行と同じ `unrecorded`（警告つきで、記録として使う）と読む
- **既知の限界**（head の確かめは誤りを防ぐためのもので、意図した偽装は防がない）:
  - run の間だけ未コミットの変更があり、記録の前に消した（HEAD を動かさずに戻した）木は見分けられない。直に流すときは、コミットした木で流す
  - `GIT_COMMITTER_DATE` を過去にした amend・reset は、reflog の項目の時刻も過去になるので通る
  - gitignore された入力（`.env*.local`・手元の DB・生成物）の run の後の変更は `git status --porcelain` に出ないので見えない（wait-verify も同じ）
  - run の `startedAt` はサーバーの時計、reflog の時刻は手元の時計で比べる。同じマシンの前提で、サーバーの時計が進んでいると run の後の移動を見逃す
- note の形: `direct=verify run=<id> run-status=<status> gates=… key=<key> env=none`。wait-verify の行の形は変えていない。
  `gates=` は読む人のための欄で、precheck・merge-pr は wait-verify の `passed=` を読むので、**直の記録は `verify=ok` の行として読まれるがゲートの再利用はされない**
  （precheck は手元の検証をやり直し、merge-pr は CI の `Unit Tests` を待つ）。publish / merge は、この行をその HEAD の verify として `env=none` の警告つきで使う
- exit code: 0 記録した / 1 run・HEAD を読めない / 2 引数の誤り / 3 run が終わっていない / 4 別の run・記録済み（docs/orchestrate/exit-codes.md#1-5-record-verify-の-exit-code）

## 1-5 plan.md の対象 Issue 表の例

```markdown
  | Issue | 種別 | 難易度 | 担当 | モデル | 根拠 | 表の生成元 |
  |---|---|---|---|---|---|---|
  | #2595 | BUG | 易 | command-code | — | テスト 1 ファイル／原因と確定仕様あり／受入基準すべて自動 | — |
  | #2760 | BUG | 中 | claude | sonnet | 当てはまる観点は「危険な領域」（`src/lib/tmux/**`）だけ／全変更が確定 diff／受入基準すべて自動／退避路あり | — |
  | #2598 | FEATURE | 難 | claude | opus | 影響ファイル 7 以上（新規 hook あり）／対応方針が Phase 2 段／合否が実機でしか決まらない項目あり | — |
  ```
