# ワーカーへの送信と監視の手順と根拠

Phase 3（並列開発）の規則は本体にある。ここには、monitor の手順と、送信・完了待ちの根拠を移した（#3481）。

## 2.5-1 分析の依頼の送り方

develop worktree上でバグIssueごとに根本原因分析を実行する：

```bash
WORKTREE_ID="mycodebranchdesk-develop"

for bug_issue in $BUG_ISSUES; do
  ISSUE_BODY=$(gh issue view "$bug_issue" --repo Kewton/CommandMate --json body -q '.body')

  # 必ず --agent copilot 等でclaude以外のエージェントを指定
  commandmatedev send "$WORKTREE_ID" "Issue #${bug_issue} の根本原因分析を実施してください。コードを変更せず分析のみ行い、結果をテキストで出力してください。

## Issue内容
${ISSUE_BODY}

## 分析要求
1. 事象の再現パスをコード上で特定
2. 根本原因を特定（直接原因、設計上の問題、類似リスク）
3. 対策案を策定（即座対策、恒久対策、予防策）" \
    --agent copilot --model claude-sonnet-5 --auto-yes --duration 1h

  # この send は launch-worker.mjs を通さない: 読むだけの分析で契約を使わず、claude のワーカーではなく copilot に送るため。
  commandmatedev capture "$WORKTREE_ID" --instance copilot --pane --tail 20
  # 画面のモデル表記を確認し、想定外のモデルで動いていないかを確かめる

  commandmatedev wait "$WORKTREE_ID" --instance copilot --timeout 3600 --on-prompt agent
  commandmatedev capture "$WORKTREE_ID" --instance copilot
done
```

症状しか書かれていない bug を委任するときは、契約の手順 1 に「実機で再現し、原因を 1 変数ずつ切り分ける（推測で直さない）。変数ごとに実フレームを採り、どのガードで落ちるかを記録してから直す」を入れる。委任の前に、サーバログで拒否・失敗した判定を特定し、当時の会話の記録（エージェントの transcript の tool_use）から実際の入力を取り出して Issue に書かれていない変数を探す。タイトルの見立てどおりに直すと別の変数が原因のまま残ることがある。

## 3-1 assign.tsv を stdin で読んで止まった実測

`while read …; done < assign.tsv` にすると、ループの中の `commandmatedev`（`ls` / `send` / `capture`）が stdin を読み、残りの行を消費する。
本体の雛形は fd 3 から読むので、ループの中のコマンドに `</dev/null` を付けなくてよい。雛形を書き換えて使うときも、
stdin で読む形に戻さないこと。ループを使わずに 1 件ずつ送るときは、各 `commandmatedev` に `</dev/null` を付ける（本体の 3-1 から移した詳細、#4476 の追記で本体の容量を空けるため）。

その run では 1 件目の `send` の前でループが止まり、**約 90 分、ワーカーが 1 人も起動していないのに「送信中」と報告した**
（send の出力ファイルは 1 つも作られず、`GET /api/worktrees/<WT>/tasks` は空だった）。

## 3-1 Claude のモデルを契約に固定する

本体の 3-1・3-5・3-5b（docs/orchestrate/switching.md）は、送信を `scripts/orchestrate/launch-worker.mjs send` で行う（#3883）。手順の写しは作らず、この helper を呼ぶ。

- **書く**: Claude（`--model opus|sonnet`）は、動いているセッションを止めてから、worktree の `.claude/settings.local.json` の `model` に
  契約のモデルを**毎回明示して**書く（opus は `opus[1m]`、sonnet は `sonnet`。ほかのキーは残す）。以前は opus のとき `model` を消していたので、
  `~/.claude/settings.json` のグローバル既定を継ぎ、利用者が既定を fable に変えた後の run では opus 指定のワーカーが fable で動いた
  （2026-10-23、summary-3749-3839）。利用者のグローバル設定は読みも書きもしない。git が無視していないファイル（`git check-ignore` が通らない）や
  JSON でないファイルには書かず、何も送らずに exit 2
- **契約より先に起動して確かめる**（#3883 N1）: セッションは契約ではなく、作業を頼まない短いメッセージ（`INIT_MESSAGE`。Auto-Yes も付けない）で起動する。
  その後に `capture --json` の `model` を読む（空なら 20 秒おいて 3 回まで）。契約のモデル（`opus` / `sonnet` の語）を含めば `model ok`。
  空のままなら `model UNKNOWN`、別のモデルなら `model MISMATCH`。`model ok` のときだけ、`sessionStatus` が `ready` を 2 回続けて読む（10 秒おき、30 回まで）のを待って
  契約と Auto-Yes を送る。ready にならなければセッションを止め、契約は送らずに exit 1。起動のメッセージが exit 99 だったときは、契約の前に入力欄が空（`empty`・`ghost`）と 2 回続けて読めることも確かめる。確かめられなければ**セッションを止めずに** exit 1（下の 3-1 のモデルの確認結果の節、#4476）
- **1 回だけ起動し直す**: UNKNOWN / MISMATCH はセッションを止め、モデルを書き直し、起動のメッセージから送り直す。2 回目も一致しなければ
  セッションを止めて exit 40（MISMATCH）/ 41（UNKNOWN）。**契約も Auto-Yes もそのセッションには送らない**（tasks.tsv の task id は空になる）
- **止めたことを確かめる**（#3883 N2）: 止めるたびに `instances <WT> kill` の exit code と、その後の `instances <WT> --json` で `running` でないこと
  （5 秒おいて 3 回まで読む）を確かめる。kill が失敗した・まだ動いている・一覧が読めないときは、`stop UNCONFIRMED …` を出し、
  設定の書き換えも再送もせずに exit 42（kill API は止められないとセッションを残して 500 を返す）。人が止めてから送り直す
- **起動の前に Auto-Yes を切る**（#3883 N7）: Auto-Yes は worktree × instance ごとに残り、セッションが無くても次のセッションの画面に答える。
  そこで起動のたびに（セッションが動いていなくても）`auto-yes <WT> --disable --instance <id>` を送り、`instances <WT> --json` の `autoYes`（状態の保存先の値）が
  true でないことを読み返す（2 秒おきに 3 回まで）。切れたと確かめられなければ（一覧やロールが読めないときも）`auto-yes UNCONFIRMED …` を出し、何も書かず何も送らずに exit 43。
  Auto-Yes は契約の送信（`--auto-yes`）で初めて入る
- **送信の出力**: `runs/<date>/send-<issue>[-<item>][.a<n>].out` / `.err` を呼び出しごとに排他的に取る（`execution-key.mjs`。同じ Issue の送信を並行しても、
  起動し直しても混ざらない）。起動のメッセージの出力は `send-init-<issue>[-<item>][.a<n>].out` / `.err`。stdout は task id だけ。
  起動のメッセージが exit 99（initialization timeout / prompt not ready / composer-not-empty）なら、`MODEL_READS` × `MODEL_READ_INTERVAL_SEC` の範囲で `capture --json` の model を読み、読めれば `.err` に「プロンプト到達を確認して続行」と残して先へ進む（読めなければ従来どおり 1 回起動し直し、なお読めなければ exit 41）。先へ進んでも、契約を送るのは入力欄が空と 2 回続けて読めたときだけ（#4476。読めなければ `send-init-*.err` に `composer NOT CLEAN` を残し、セッションを止めずに exit 1）。99 以外の失敗はその exit code を返し、モデルは確かめない。契約の send の失敗は従来どおり
- **単独で使うとき**: `launch-worker.mjs set-model --worktree <path> --model <opus|sonnet>`、
  `launch-worker.mjs check-model --wt <WT> --model <opus|sonnet>`（0 / 40 / 41）
- **起動の最初の一言だけに `--allow-extra-session`**: `launch-worker.mjs` は起動の最初の一言（`send-init`）にだけ `--allow-extra-session` を付ける。開いている契約タスクがある作業木で、そのタスクのセッションではない止まったセッションを起こすと exit 36 で断られるため。契約の送信には付けない（契約のタスクのセッションへ送るのが目的で、別のセッションを許さない）
- **取り込んだ後は `npm run build:cli`**: develop を取り込んだら、CLI を組み直してから（`npm run build:cli`）launch-worker を使う。古い CLI は `--allow-extra-session` を知らず、最初の一言が引数の誤りで止まる。契約は送られないが、セッションの停止と Auto-Yes を切る所までは済んでいる

## 3-1 send とワーカーの起動の exit code

同じ番号でも、`send` が返すときと `launch-worker.mjs send` が返すときで扱いが違う。定数は `scripts/orchestrate/launch-worker.mjs` の `EXIT_*`。

### `send`（`commandmatedev send`）

| exit | 名前 | 意味 | 対処 |
|---|---|---|---|
| 0 | | 送った | 3-2 へ |
| 2 | `ExitCode.CONFIG_ERROR` | 引数の誤り | 呼び出しを直す |
| 31 | `RoleExitCode.CONFLICT` | 名簿やロールが読んだ後に動いた（`roster_changed` など）。本文は打っていない。ふつうは保存もしていないが、`--contract --role` で保存の応答からツールの変更に気づいたときは、設定を保存したまま 31 を返す（出力に `roleSettings.saved: true`） | `instances <WT>` で今の名簿と設定を確かめてから送り直す |
| 32 | `RoleExitCode.NOT_SENT` | `--role` などの条件が成り立たない、またはロールが原因で起動を断られた。本文は打っていない | ロールの状態を読み、セッションを止めて送り直す |
| 36 | `ExtraSessionExitCode.REFUSED` | 開いている契約タスクのセッションではない止まったセッションを起こそうとした。何も起動せず、本文も打っていない（`ask --headless` は対象外） | そのタスクのセッションへ `--agent <道具> --instance <id>` で送るか、`--allow-extra-session` を付けて送り直す |
| 99 | `ExitCode.UNEXPECTED_ERROR` | 送れていない（冷間起動など） | docs/orchestrate/exit-codes.md の「3-1 冷間起動の失敗」 |

**依頼文を `/` で始めない。** 依頼文のパスは相対で書くか、文の途中に置く。

送信の結果: 本文の最初の語が空白を含まない `/…`（または `!…`）だと、CommandMate はそれを slash コマンドとして扱う（`src/lib/session/session-boundary.ts` の `isSlashCommandBody`）。brief を付けず、セッションの境界も消費せずに、本文をそのまま相手の CLI へ打つ（`session-brief.ts` の `plan()`。`tests/unit/lib/session/session-boundary-slash-4224.test.ts` が固定）。絶対パスで始めた依頼も同じ扱いになり、相手の CLI はコマンドとして読むので、依頼としては届かない。`send` の exit code はこの区別をしない。何が起きたかは相手の CLI と画面によって違うので、exit code で判断せず `capture` で画面を見る。

`consistency-review.mjs` の自動の起動も、送り先の作業木に env-clean の基準を持つ開いている契約タスクが残っていると exit 36 で断られ、`start-failed`（exit 1）になる。依頼は送られず、理由は `.start.err` に残る。先に `commandmate task list <worktree-id>` でその作業木のタスクを見る。

### `launch-worker.mjs send`

| exit | 定数 | 意味 | 対処 |
|---|---|---|---|
| 0 | | 契約を送った（Claude はモデルの一致を確かめた後） | 3-2 へ |
| 1 | | 起動のメッセージの後で `ready` にならなかった。セッションは止めた。契約は送っていない | 画面を読んで送り直す |
| 1 | | （#4476）起動のメッセージが exit 99 の後、入力欄が空（`empty`・`ghost`）と 2 回続けて読めなかった（文字が残っている・読めない・ロールの記録が欠けた）。**セッションは止めていない**。入力欄は消していない。契約は送っていない。理由と入力欄の先頭は `send-init-*.err` と log の `composer NOT CLEAN` の行 | 先に人が入力欄を確かめて消す（残す文字は控える）。それから送り直す。**送り直す（起動し直す）と最初の停止でセッションが kill され、入力欄は失われる**。開始の一言を Enter で提出し直さない |
| 1 | | OpenCode V2: 起動のメッセージの後に読んだ `capture --json` の `structuredEvents.lastEventDetail` か `closedDetail` が `error`（`lastEventAt` が起動のメッセージを送り始めた時刻より前の error は前の会話のものとして数えない。時刻が無い・数でない時は数える）。モデルが読めても ready でも契約は送らず、セッションを止めて exit 1。log は `start FAILED`（#4878）。起こし直さない | 画面を読んで送り直す |
| 2 | | 使い方の誤り（OpenCode V2 に `opus`・`sonnet` や形の誤った `--model` を渡したときも）、または git が無視しない設定ファイル。何も送っていない | 呼び出しか `.gitignore` を直す |
| 31 | `EXIT_ROLE_CONFLICT` | send の 31 をそのまま返す。名簿が動いた。契約は送っていない。セッションは止めず、次の起動が止める | 名簿を読み直し、同じ呼び出しで送り直す |
| 32 | `EXIT_ROLE_NOT_SENT` | send の 32 をそのまま返すのは、`--model -` の直接送信・起動のメッセージで断られたとき・起動時のロールの記録が無いツールのとき。本文は打っていない | `send-*.err` を読み、ロールを確かめて送り直す |
| 40 | `EXIT_MODEL_MISMATCH` | 起動し直しても別のモデル（OpenCode V2 は `--model` の modelID と `capture --json` の `model` が前後の空白を取った一致でない）。止めた。契約は送っていない | 本体 3-1。人の判断で送り直す |
| 41 | `EXIT_MODEL_UNKNOWN` | 起動し直してもモデルが読めない（OpenCode V2 も）。止めた。契約は送っていない | 本体 3-1。人の判断で送り直す |
| 42 | `EXIT_STOP_UNCONFIRMED` | `stop UNCONFIRMED`。止めたと確かめられない。40・41・44 や `ready` にならないときの停止で確かめられないときもこれになる | 何も送り直さない。人が止めたことを確かめてから送り直す |
| 43 | `EXIT_AUTO_YES_UNCONFIRMED` | `auto-yes UNCONFIRMED`。Auto-Yes を切れたと確かめられない。`--disable` の失敗・読み返しで on のほか、インスタンスの一覧やロールの読み取りの失敗、一覧にインスタンスが無いときも含む。何も送っていない | `.err` の理由を読み、`auto-yes --disable` と `instances --json` を確かめて送り直す |
| 44 | `EXIT_ROLE_CHANGED` | 起動のメッセージで固定したロールが保てない。止めた。契約は送っていない。理由は 3 つ: `ready` を待つ間に世代か指紋が変わった／ロールのあるサーバーに起動の記録が無い（再起動など）／契約の送信が send の 32 で断られた（止めたと確かめられなければ 42） | ロールの設定が意図どおりかを確かめ、同じ呼び出しで送り直す（新しいセッションが今の設定で起動する） |
| 45 | `EXIT_PERMISSION_ASK` | `permission ASK`。Command Code の worktree の `.commandcode/settings.local.json`（無ければ `settings.json`）の `permissions.defaultMode` が `ask`、または設定ファイルが JSON のオブジェクトでない。何も送っていない（#4238） | 利用者に `ask` 以外にしてもらい、同じ呼び出しで送り直す（docs/orchestrate/command-code.md#3-1-権限の既定を確かめる） |
| それ以外 | | send の戻り値をそのまま返す（99 など） | 上の `send` の表 |

**`--model -` の直接送信**（Command Code と OpenCode V1 の `opencode`、Claude の `--model -`。今は使わない Antigravity も）は、モデルの確認も Auto-Yes の切断も行わないので 40・41・43・44 を返さず、send の戻り値をそのまま返す。31 / 32 もそのまま。OpenCode V2 の `--model -` は直接送信にせず、セッションを止め・Auto-Yes を切り・起動の一言の後で読めたモデルを log に書いてから ready を確かめて契約を送る（読めなければ 41、#4878）。
Command Code（サーバーが `--instance` を解決したツールが `command-code` のもの。`command-code-<n>` や alias も）だけは、送る前に権限の既定を読み、`ask` なら 45 で止まる。
`ask` でなければ、動いているセッションを止めてから送る（権限は起動時に決まるので、`ask` で起動済みのセッションに送ると設定を直しても確認の画面で止まる）。止まったと確かめられなければ 42。Claude のモデルを渡すと exit 2。
`--instance` を解決できなければ、どの担当でも何も送らずに exit 2。
OpenCode V2（サーバーが解決した `cliToolId` が `opencode-v2` のもの。alias と `opencode-v2-<n>` も。`cliToolId` を返さない古いサーバーは id が `opencode-v2` か `opencode-v2-<数字>` の形のときだけ）は `.claude/` に書かず（`git check-ignore` も呼ばない）、`--model` の形と照らし方は下の「3-1 モデルの確認結果ごとの扱い」に従う。

## 3-2 monitor の起動と読み方

より詳細な監視は orchestrate-monitor skill を使う。契約付き委任では**タスク状態を一次ソース**に
できるので、`hooks-task.sh` を併せて読み込む:

```bash
MONITOR_HOOKS_BASE=origin/develop \
.claude/skills/orchestrate-monitor/scripts/monitor.sh \
  --verbose \
  --hooks .claude/skills/orchestrate-monitor/scripts/hooks-git.sh \
  --hooks .claude/skills/orchestrate-monitor/scripts/hooks-task.sh \
  --interval 20 --idle-threshold 8 <worktree-id> ... 2>&1 | tee monitor.log
```

介入先の tmux セッションは capture の `cliToolId` から導出されるので**指定は不要**（#1601）。
既定インスタンス以外を見るときだけ `<worktree-id>@<instance-id>`（例 `w1@codex-2`）で指定する。
**Command Code のワーカーは `<worktree-id>@command-code` で渡す**（worktree の既定は claude なので、
付けないと Claude のペインを見る。Antigravity のときは `@antigravity` だった）。

Antigravity（今は使わない）のワーカーの画面判定の目印（#2606 の修正の経緯を含む）は、monitor の表示と画面が食い違うときに docs/orchestrate/antigravity.md#3-2-画面判定の目印と経緯 を読む。

Antigravity のワーカー（今は使わない）については次のように扱っていた:

- `hooks-task.sh` は引き続き**必ず**付け、完了の一次ソースにする。ポーラーのカーソルが画面の最終行を
  越えていると、`realtimeSnippet` にも `content` にもペインの行が無く、そのポーリングは `IDLE` になる
- 着手の確認は `GENERATING` / `PROMPT` の行で行える。補助として
  `commandmatedev capture "$WT" --instance antigravity --prompts --limit 5`（Auto-Yes が応答した
  許可ダイアログが時刻つきで並ぶ）や commits / uncommitted の増加も使える
- レート制限・API エラー（再送）の目印は Claude の文言のままで、agy の画面では当てにしない
  （agy のその画面は実機キャプチャが無い）
- 画面を見るときは `commandmatedev capture "$WT" --instance antigravity --pane --tail 30` を使う
  （`--json` の `realtimeSnippet` / `content` は agy の画面では空行ばかりになることがある）

**起動直後に `monitor hooks ERROR` が出ていないことを確認する（#1728）。** 出ていたら
worktree-id が checkout に解決できておらず、`commits` / `uncommitted` は**測定値ではなく恒久 0** で、
「未起動 idle を COMPLETE と誤報しない」STARTED ガードが実質的に無効になっている。
その場合は checkout の親ディレクトリを渡して回避する:

```bash
MONITOR_WORKTREE_ROOT=.. MONITOR_HOOKS_BASE=origin/develop \
.claude/skills/orchestrate-monitor/scripts/monitor.sh ... # 以下同じ
```

**ログを `grep` で絞るときは `ERROR|WARN|alive` をパターンに必ず含めること。** 上の
`| tee` なら全部残るが、実運用でよくやる
`| grep -Ei "STALL|IDLE|BLOCKED|PROMPT|COMPLETE|NOT_STARTED|ERROR|FAIL"` 形だと、
フック側の診断（上記）と監視自身の生存報告（`monitor: alive (poll=N, …)`、既定 10 ポーリングごと）が
落ちる。2026-08-06 に監視が **exit 144 で沈黙終了**し、ワーカー 2 本が約 25 分間無監視のまま
走り続けたのはこれが理由である。`alive` が途切れた所が最後に生きていたポーリングで、
異常終了時は `caught SIG…` / `exiting on poll round …` が stderr に出る。

## 3-2 自作の監視ガードと poller の作り方

- ワーカーの task の返しの見張りは自作しない（3-2 待ちの間の切り替え）。この節は、道具に無い見張り（セッションの生死など）を作るときのもの
- 監視ガード・バックグラウンドの poller を自作したら、武装する前に陽性対照を 1 回流す（実在する名前と存在しない偽の名前を混ぜ、偽だけが報告されることを確かめる）
- Monitor ツールのインラインのコマンドが zsh で走るときは、複数の名前を改行区切りにして `printf '%s\n' "$VAR" | while IFS= read -r x; do …; done` で回す（zsh の罠は「3-3 zsh で待ち・監視のコマンドを組む」）。`PIPESTATUS` は zsh では `pipestatus`（小文字）
- poller の parser はファイル（引用した heredoc）に書き、ループの前に実データへ 1 回通して形を確かめる。parser の stderr を `/dev/null` に捨てない（空の結果と「読めなかった」が区別できなくなる）
- ペインのテキストではなく結果を見張る（例: 守るべきセッションが生きているかを `tmux ls -F '#{session_name}' | grep -qx <名前>` で見る）。ワーカーのペインには契約文の禁止事項がそのまま映るので、テキスト照合は引用と実行を区別できない
- `monitor.sh` を止めるときは起動時の PID を指定する（`kill <pid>`）。`pkill -f orchestrate-monitor/scripts/monitor.sh` は、同じマシンで別セッションが回している monitor まで止める。起動前に `ps` で同じワーカーへの monitor が無いことを確かめる。ログの追従は `tail -n 0 -F`（`-f` は truncate 後に BSD tail が追従をやめる）
- worktree は `origin/develop` から切る（`git fetch origin develop` の後に `git worktree add -b <branch> <path> origin/develop`。本体 2-2 の手動の例と `/worktree-setup` も同じ形）。ローカルの `develop` は直前のマージを pull していないことがあり、その上に切ると直前に入った修正が worktree に無い。古い base で切ってしまったら worktree の中で `git merge origin/develop` する

## 3-3 完了検出が壊れた実例

2026-08-24 に #2011（`isUnclassifiedActive`
の回帰）でこれが起き、**3 ワーカーの `wait --verify` が `Unclassified interactive frame …
Waiting for human response...` を並べたまま 18 分空転した**（`--on-prompt human` なので
exit 10 にもならない）。

## 3-3 wait-verify.mjs が行う完了の確定

- **完了の確定**（下の 2 つの手順と同じことをスクリプトが行う）: Command Code・Antigravity・OpenCode V2 の instance（`command-code-2` / `antigravity-2` / `opencode-v2-2` などの追加 instance と、その alias も。`opencode`（V1）は含まない。サーバーが解決した担当ツール `cliToolId` で決める、#3883・#4878）と `--require-signal` を付けた担当は、
  **返しの行**（`DONE: #<N> <sha> verify exit <n>`。行全体がこの形で、`<sha>` が今の HEAD を名指す。`WAIT:` / `STOP:` は待ちを終わらせない）が出るまで 30 秒ごとに待ち、**合図を見るまで検証を始めない**（`wait --verify` ではなく `wait` → 合図 → `verify --task` に分ける。
  作業の途中のターン終了で検証を走らせない、#3883）。`IMPL_COMPLETED` の行も引き続き合図として読む（#4532 より前に送った task がまだそれを待っている）が、**返しの行が終わりの形**で、
  `IMPL_COMPLETED` は「形の外の終わり方」— 見張り（`orchestrate-monitor`）は `SHAPE_OUTSIDE` として知らせ、合格には数えない。合図は**この task のもの**だけを数える: この task の返事（`reply "$WT" --instance <id> --since <task の作成時刻> --json`）が
  読めるときはその返事の中の行で決める（画面に前の task の合図が残っていても、返事に無ければまだ）。返事がまだ無い（`reply: null`）か読めないときは、
  画面の裸の `IMPL_COMPLETED` は数えない（前の task の行が残ったまま、この task の途中のターン終了が来ることがある）。画面で数えるのは、
  今の HEAD を名指す `DONE: #<N> <sha> verify exit <n>` か `IMPL_COMPLETED head=<sha>` で、その HEAD のコミットが task の作成より後のものだけ。どれも無ければ `--signal-timeout` まで未確定のまま待つ。
  task が台帳に無い（作成時刻が分からない）ときだけ、画面の行を今までどおり数えて `signal-task=unknown` と残す。`IMPL_COMPLETED head=<sha>` の形なら、その HEAD が今の HEAD のときだけ数え、
  合図を見た後に HEAD が動いたら検証をやり直す。画面は `capture --pane` で**全行**を読む（`--json` の `content` / `realtimeSnippet` の末尾の窓や `--tail` では、枠の行が下に続くと合図が押し出される。`wait-verify.mjs` も同じ読み、#4315。見張り `orchestrate-monitor` も担当を問わず毎ポーリング `--pane` の全行で終わり方を判定し、許可のプロンプトも pane から拾う、#4532。どの読み手も行を同じ正規化に通すので、右に claude の差分のパネルが開いた行 `DONE: … exit 0   │ …` も拾う。行頭の返しの目印（集合は `.claude/skills/orchestrate-monitor/scripts/reply-markers.tsv`）は 1 つだけ剥がすので、1 行だけの返事 `<目印> DONE: …` も拾う）。次に、**この呼び出しの検証の開始時刻**（ログの `Verifying: <WT> (run <id>)` の run を `verify show <id> --json` で読む。
  worktree の最新の run（`verify history --limit 1`）は使わない。その間に別の run が始まっていることがある、#3883）と
  最後のターン終了（`capture --json` の `lastStopEventAt`）と最後のコミットの時刻と作業ツリーを比べる。検証の開始の後にコミットがあるか、
  最後のターン終了より前に始まって作業ツリーに変更があれば、検証は途中の状態を見ているので `verify "$WT" --task "$TASK_ID"` でやり直し、
  その結果を記録する。時刻が読めないときは推測せず、記録の要約に `run-start=unknown` / `last-stop=unknown` と残す
- **検証が `already in progress` で始められないとき**（再指示の前の古い run がまだ動いている、#3883）: その run（`(run <id>)`）が `running` でなくなるまで
  30 秒ごとに `verify show` で待ち（`running` と読める間は待つ。やめるのはサーバーが 1800 秒答えないときと上限に達したときだけ。exit-codes.md の `waited-for`）、検証を始め直す（3 回まで）。裁定はこの呼び出しが始めた run のもの。記録の要約に `waited-for=run <id>` と残す
- **実行ごとのファイル**（#3883）: ログは呼び出しごとに新しい名前を排他的に取る（1 回目は `wait-<issue>.log`、同じ work item の 2 回目からは `wait-<issue>.a<n>.log`。
  `--item <名前>` を付けると `wait-<issue>-<名前>.log`）。`.verify.log` / `.reverify.log` / `.exit` はその名前から作るので、同じ Issue の 2 本の PR や
  再試行がログと終了コードを取り合わない（`.exit` にはこの呼び出しだけが知る印が付き、ほかの書き手の `.exit` は読まない）。既にある `--log` を渡すと exit 2。
  記録には work item（`item`）と execution key（`key`）が入る（docs/orchestrate/run-log.md#1-5-同じ-issue-の複数の-prwork-item）
- **Auto-Yes を切った後の読み返し**: `capture --json` が読めないときは「切れた」とせず読み直す。最後まで読めなければ `auto-yes=unknown`（#3883）
- **実行の入力の manifest**（#3883 H-8）: env-clean は `$HOME` 直下のエントリの増減を見るが、既にあるファイルの中身は見ない。
  呼び出しの開始・各検証の開始の直前・裁定の後に、`~/.claude/settings.json` の `model`、worktree の `.claude/settings.local.json`、
  `package-lock.json` の hash、`node_modules` の所在（実体のパス・リンクか）と package.json の直接の依存の版を読み（`env-manifest.mjs`。HOME 全体は辿らない）、
  ログと同じ名前の `.env.json` に execution key と一緒に残す。**最後の検証の開始から裁定までに変わっていれば裁定しない**（exit 3、
  `unconfirmed: the inputs changed during the verification (<項目>)`。2 つの環境にまたがった結果なので、どちらの環境の合格にもしない）。
  作業中に変わったものは記録に `env-changed=<項目>` と残し、裁定は終わりの manifest（`env=<hash>`）の環境での結果として扱う。
  **どの呼び出しも `wait --verify` を使わない**（#3883 N8）: `wait --verify` は CLI の中でターン終了の行を出した直後に検証を始めるので、
  その前に manifest を取れない（ログを後から読んで取ると、検証の始まりの後の値になる）。task を見張らない呼び出しも `--verify` なしの `wait` → manifest → `verify` に分ける
- **合格を使う地点も環境を照らし合わせる**（#3883 N3）: precheck の「verify が通したゲートを省く」と、publish-pr / merge-pr の記録の確認
  （`pr-common.mjs` の `missingRecords`）は、verify の記録の `env=<hash>` の manifest（同じ execution key の `.env.json`）を今の worktree の manifest と比べる。
  違えば省かない・公開もマージもしない（`verify: environment changed — … verify again`）。`env=` があるのに manifest が run のフォルダに無いときも同じ（`missing`）。
  HEAD が verify の HEAD より進んでいる（6-2 の develop 取り込み・6-4 の一本化）ときに lockfile と依存の版を比べないのは、
  **今の HEAD の precheck が今の環境で通っている**（その precheck の manifest も今と同じ）ときだけ（#3883 N9）。HEAD が違うことだけでは外さない。
  git の外の入力（モデル・settings・`node_modules` の所在）はいつも比べる。
  merge-pr はこの「依存だけの差」で先に止めず（#3883 N10）、今の HEAD の precheck を走らせてから、合格したときだけ verify の環境を判定し直す
  （develop の取り込みで lockfile が変わり precheck が一度落ちた後の再試行で、precheck がやり直される）。precheck が落ちれば止まり、
  モデル・settings・`node_modules` の所在の差は precheck を走らせる前に止める（verify をやり直す）。
- **precheck の結果も環境に結び付ける**（#3883 N9）: precheck.mjs はチェックの前後に manifest を取り、`precheck-<…>.env.json` に
  key（`<run>:<work item>:precheck-<sha>:a<n>`）と残し、記録に `key=… env=<hash>` を足す。チェックの最中に入力が変われば `fail`
  （`env-changed-during-precheck=<項目>`）。同じ HEAD・同じオプションの ok の記録を再利用する早期 return、publish（`missingRecords`）、
  merge の「その HEAD の precheck は済み」の判断は、その manifest を今と比べ、違えば・manifest が無ければ precheck をやり直す。`env=` の無い旧い precheck の記録は警告して従来どおり使う
  **`env=` の無い記録**（H-8 より前の記録。この変更が入ったときに進行中の run の記録）は従来どおり使い、`warning: verify at <sha>: no env= in the record …` を出す
- **`--instance` はサーバーが解決した id で通す**（#3587）: 最初に `GET /api/worktrees/<WT>/resolve-target?instance=<指定>`（`wait` / `capture` / `send` と同じ権威。
  primary 優先・大小文字・alias の段は route のとおり）を、ほかの呼び出しと同じ `--cli` の `reply <WT> --instance <指定> --json` 越しに引き（#3633。
  `.env`・`CM_BIND`・HTTPS で決まる接続先も、`--cli` のラッパーの設定も同じになる）、待機・検証・task の比較・`capture`・Auto-Yes（`--auto-yes-off` も）の
  すべてにその id を使う。解決できない（曖昧な alias・サーバーに届かない・CLI が起動できない）ときは **exit 2** で、何も送らず待たない
- **新しい task が来たら裁定しない**（#3587）: 開始時に `commandmatedev task list "$WT" --json` を読み、渡された task（`--task`。無ければ
  その instance の、呼び出しの開始までに作られた最新の task）が一覧にあれば、
  **`--verify` なしの `wait` → 新しい task の確認 → `verify "$WT" --task <task> --instance <id>`** で、検証を始める直前をスクリプトが握る
  （`wait --verify` は CLI の中で検証を始めるので、その前に割り込めない。`--instance` は `wait --verify` と同じ裁定にするため渡す。OpenCode の作業証跡は
  instance ごとに読まれる）。開始時の一覧が読めないときも分けて見張り、一覧が読めた時点で基準を取り直す（それまでに読めなければ `--task` が無い限り
  `verify` は task をサーバーに任せる）。一覧が読めて task が無いときは、新しい task の確認はしないが、同じく `wait` → `verify` に分ける（#3883 N8）。
  `--task` が一覧（新しい順に 20 件）の外にあるときは `task show <task> --json` で個別に読み、作成時刻で比べて見張りを続ける（開始時も、一覧が読めた時点で基準を取り直すときも）。
  開始時の一覧の照会が失敗したら、`wait` を始める前に 5 秒おきに読み直す（3 回まで）。`wait --verify` が待ち始める前に task を結び付けるのと同じく、待ち始めの task に `verify --task` を結び付けるため（#3633）。
  確認は、待機中（30 秒ごと）・`verify` の直前（再検証の前・Command Code の合図待ちの周回も）・検証が終わって裁定を確定する前（Auto-Yes を切る前）に
  一覧を引き直して行う。同じ instance の、基準の task より新しい task（基準が一覧にあれば一覧の順序で決めるので、同じ時刻でも後に作られたものは新しい。
  無ければ作成時刻で比べる）があれば、古い task では検証せずに（または検証の結果を使わずに）**exit 3** で抜ける。記録は `fail`、要約は
  `unconfirmed: a newer task <新しい task id> was created for this instance after task <古い task id>; … auto-yes=kept`。
  ワーカーは新しい task を作業中なので Auto-Yes は切らない。新しい task で `wait-verify.mjs --task <新しい task id>` を呼び直す。
  一覧の照会は 15 秒で打ち切り、読めない・時間切れ・起動の失敗のときはその回の確認を飛ばす（待機と timeout の判定は止めない）。
  確認が例外で落ちたときも待機中の `wait` は止めてから終わる

- **composer に残ったテキストを消そうとしない**: 契約で PR を禁じても、ワーカーが `/create-pr` などを composer に打ち込んだまま止まることがある。`C-u`・`BSpace`・`Escape` を送っても戻ってくるので、Auto-Yes が切れていることを確かめて放置する（キーを撃つと確定させるおそれがある）。同じペインへ後で送ると、残ったテキストに追記される。検出するときは `❯` の直後が NBSP（U+00A0）であることに注意する（`grep -E '^❯ [^ ]'` は 0 件になる）

元の場所: .claude/commands/orchestrate.md 3-3（S12 の手当て 4 の PR で移した。文は元のまま）

- `--verify` は完了検出**後**に全ゲート（`work-evidence` ＋ `scope` ＋ verify.yaml の宣言ゲート）を
  実行し、その結果を exit code にする。ここが「完了したが壊れていた」を目視から exit code へ
  移す一点である。

## 3-3 完了検出が壊れたときの退避

退避手順:

```bash
# 完了検出を経由せずゲートだけ回す（work-evidence と scope は、付いた task の契約が求めれば名指ししなくても走る）
commandmatedev verify "$WT" --gates token-discipline,control-chars,claudemd-size,route-exports,\
build-cli,build-server,lint,lint-sh,build,typecheck,integration,unit
```

この一覧は `.commandmate/verify.yaml` の宣言ゲートと同じ集合にする（`tests/unit/tasks/orchestrate-lint-sh-gate-3478.test.ts` が固定。入れないゲートは理由つきでそのテストの除外に書く）。

task の状態が動くのは、契約が求める物を全部含む run だけ（#4978）。足りない run の結果は run の記録と exit code で見る。既定の契約は `unit-related` を足しているので、この一覧だけでは全部にならず、全部合格しても task は開いたまま残る。閉じるには `commandmatedev verify "$WT" --task "$TASK_ID"` を `--gates` なしで 1 回流す。捨てる task は取り消す。

`work-evidence` と `scope` の行が `GATE` の出力に無いとき、または `SKIP` のとき（契約の付いた task が無い・付いた task が閉じている・契約が求めていない）は、**オーケストレーターが手で照合する**
（commits ≥ 1 かつ作業ツリークリーン／`git diff --name-only origin/develop...HEAD` を契約の
`allow` と `deny` に突き合わせる）。ワーカーが完了しているかは commits と作業ツリーの状態で見る。

## 3-3 CLI 自身のダイアログで待ちが止まったとき

作業を終えた後に CLI 自身の案内のダイアログ（例 `Teach auto mode about your environment?` の 1. Yes / 2. Not now / 3. Don't show again）が出ると、選択の一覧として検出され `wait --on-prompt human` は待ち続ける（Auto-Yes も答えない）。並列のワーカーには monitor を必ず張る。

- `wait` が長く沈黙したら、capture より先に `git -C <worktree> rev-list --count origin/develop..HEAD` を見る。1 以上なら「止まっている」ではなく「終わったのに検知が塞がれている」
- `respond` が `prompt_no_longer_active` で効かないときは、tmux へ番号で直接送る（`tmux send-keys -t <session> -l -- "2"` の後に `Enter`）。timeout の後も成果物は無事なので、待ち直さず上の退避（`verify --gates …` と work-evidence・scope の手照合）に切り替える

## 3-3 zsh で待ち・監視のコマンドを組む

オーケストレーターのシェルが zsh のとき（Claude Code の Bash ツールなど）、bash の常識が成り立たない箇所で、待ちや監視が黙って空振りする。

- **クォートしない変数を単語分割しない**: `CM="node bin/commandmate.js"; $CM wait …` はコマンド名が丸ごと 1 語になり exit 127 で即座に終わる。最終行が `echo` のラッパーは exit 0 になるので、完了の通知が「ワーカーが終わった」に見える。実行ファイルのパスだけを変数にし（`node "$CMJS" wait …`）、待ちの exit code はファイルに残して読む。`npx vitest run $FILES` も 1 引数になる。一覧は `printf '%s\n' … | xargs …` で渡し、複数の値は `read a b <<<"$(cmd)"` で受ける。1 件だけでは再現しないので、件数を変えて確かめる
- **特殊な名前を変数にしない**: `path` は `PATH` に結び付いた配列で、`for path in …` は以後の `curl` などを command not found にする。`status` は read-only で、代入した監視スクリプトは起動直後に落ちる。`route`・`wt_state` のように別の名前にする
- **裸のリダイレクトは `cat` を走らせる**: 行頭の `> file` は `NULLCMD`（`cat`）になり stdin を待って止まる。ファイルを空にするのは `: > file`。ループが進まないときは `pgrep -P <シェルの pid>` で子プロセスを見る
- **`echo` は `\n` を展開する**: ファイルの中身を変数に入れて `echo` すると行数が変わる。数えるときは直接パイプするか `printf '%s\n' "$M"` を使う
- **日本語の直前の変数は `${VAR}`**: `$VAR` の直後に多バイト文字が来るとロケールによって変数名に食われ、`set -u` で落ちる（workflow の `run:` も同じ）。`bash -n` では出ない
- **張った直後に 1 回読む**: 背景の待ち・Monitor は、起動の直後に出力を読み、エラー行や `failed` が無いことを確かめてから任せる
- **自作の見張り・待ちのループは bash で走らせる**: 自作の見張り・待ちのループは bash（`#!/bin/bash` か `bash -c '…'`）で走らせる。S17 の実例: zsh では未引用の変数が語に分かれず、ループが即終了した

  ```bash
  #!/bin/bash
  CMJS="$PWD/bin/commandmate.js"   # 開発版の CLI の絶対パス
  WTS="wt-a wt-b"                  # 空白区切りの名前
  for x in $WTS; do                # bash は未引用の $WTS を 2 語に分ける。zsh では 1 語のままで、存在しない名前を 1 回だけ待って終わる
    node "$CMJS" wait "$x" --on-prompt human >> wait.log 2>&1
  done
  ```

## 3-3 ワーカーが動いている worktree で stash しない

サブエージェントやワーカーがファイルを書いている worktree で `git stash push`（特に `--include-untracked`）をしない。作業ツリーが HEAD に戻った瞬間にエージェントが自分の差分だけを書き込み、コンパイルできないファイルができ、pop も綺麗に戻らない。基準と比べたいときは `git show HEAD:<file>` か別の worktree で測る。どうしても要るなら全エージェントの完了を待ち、戻すときは `git checkout stash@{0} -- <paths>`（untracked は `git show stash@{0}^3:<path>`）で戻して件数を確かめてから drop する。stash の出力を `/dev/null` に捨てない。

## 3-4 失敗したゲートの読み方

（本文中の「3-4」は orchestrate.md の節）

`wait --verify` のログの `GATE <id> FAIL` 行で失敗したゲートを読んでもよい。
`--task` を付けずに `verify "$WT"` を再実行すると、task に紐づかない別の run になり、全ゲートが走る（scope は SKIP・env-clean は「ベースライン無し」）ので、ここでは再実行しない。

## 3-1 モデルの確認結果ごとの扱い

- `model ok`: そのまま 3-2 へ
- 起動のメッセージが exit 99 でも、launch-worker.mjs は画面の model を読み、読めれば先へ進む（`send-init-*.err` に記録）。読めなければ下の UNKNOWN と同じ扱い。先へ進むときは契約の前に入力欄（`capture --json` の `composerState`）を読み、`empty`・`ghost` が 2 回続いたときだけ契約を送る（5 秒おきに 6 回まで読み直す）。入力欄に文字が残っている（遅れて描かれた開始の一言・人の入力）・読めない（`no_composer`・未知の状態・読み取りの失敗・例外を投げた読み・ロールの記録 `roleLaunch` が欠けた読み）ままなら、**消さず・契約を送らず・セッションを止めずに exit 1**（#4476）。`send-init-*.err` と log の `composer NOT CLEAN` の行に、入力欄の先頭（開始の一言の残りとみられるか、別の文字か）と次の手が出る。**人が入力欄を確かめて消し、launch-worker を起動し直す**（起動し直すと launch-worker は最初にセッションを止めるので、残す必要のある文字はその前に控える）。開始の一言を Enter で提出し直さない（提出されていた可能性がある）。`composerState` を返さない古いサーバーでは今までどおり契約へ進む
- `model UNKNOWN` / `model MISMATCH`（1 回目）: launch-worker.mjs が自分で 1 回だけ起動し直す（契約はまだ送っていない）
- exit 40（2 回目も `model MISMATCH`）/ 41（2 回目も `model UNKNOWN`）: **セッションは止まっている。契約は送られていない。その Issue は進めない**（そのモデルのまま続けない）。
  8-3 に書き、`.claude/settings.local.json` と CommandMate の版を確かめてから、人の判断で送り直す。利用者の `~/.claude/settings.json` は変えない
- exit 42（`stop UNCONFIRMED`）: kill が失敗した・まだ動いている。**何も送り直さない**。人がセッションを止めたことを確かめてから送り直す
- exit 43（`auto-yes UNCONFIRMED`）: 起動の前に Auto-Yes を切れたと確かめられない（一覧・ロールが読めないときも）。何も送っていない。`auto-yes --disable` を確かめてから送り直す
- exit 45（`permission ASK`）: Command Code の権限の既定が `ask`。何も送っていない。docs/orchestrate/command-code.md#3-1-権限の既定を確かめる
- **OpenCode V2**（#4878。担当の判定は `cliToolId` が `opencode-v2`、alias と `opencode-v2-<n>` も。`cliToolId` がない古いサーバーは id が `opencode-v2` か `opencode-v2-<数字>` の形のときだけ）は `.claude/` に書かず、`git check-ignore` も呼ばない。`--model -`（省略も）は利用者の既定で起こし、`capture --json` の `model` を読めたら log に書き（照らす相手は無い）、読めなければ 1 回起こし直して exit 41。`--model <providerID>/<modelID>`（variant なし）は CLI へ渡さず（variant の無い `--model` はサーバーが 400 で断る）、`capture --json` の `model` が modelID と前後の空白を取った一致のときだけ先へ進む。`--model <providerID>/<modelID>#<variant>` は起動の一言の `send` にだけ `--model` をそのまま渡し、契約の `send` には渡さない。modelID は最初の `/` の後ろから `#` の前まで（`openrouter/anthropic/x#high` は `anthropic/x`）。照合は前後の空白を取った一致で、部分一致（`includes`）は使わない。照らせるのは modelID だけで、課金先（providerID）と variant は確かめていない（log にそう書く）。違えば 1 回起こし直して exit 40、読めなければ exit 41（セッションは止める）。`opus`・`sonnet` と形の誤り（空の variant・`/` 無し・空白・制御文字・129 字以上）は exit 2（何も送らない）。モデルが空で `sessionStatus` が `running` の間は `MODEL_READS`（3 回）に数えず `READY_POLL_SEC`（10 秒）おきに読み直し、running の待ちは 1 回の起動で合わせて `READY_MAX_POLLS` × `READY_POLL_SEC`（300 秒）まで（running と ready が交互に出ても数え直さない。使い切ったら読めないとして 1 回起こし直し、なお駄目なら 41）。300 秒は眠りの合計で、1 回の起動につき。2 回の起動で 10 分を超えうるので、時間の上限の長い呼び方か裏で流す。running でない空の model と読めない答え（capture の失敗・壊れた JSON）は今までどおり 3 回・20 秒おき。V2 の `composerState` はいつも `unsupported_tool` なので、起動の一言が 99 でモデルだけ読めた時は、入力欄が空でも必ず `composer NOT CLEAN`・exit 1・セッションは残る。
- **起動の一言のエラー**（OpenCode V2、#4878）: 起動のメッセージの後に読んだ `capture --json` の答え（モデルの読み・ready の読み）で、`structuredEvents.lastEventDetail` か `closedDetail` が `error` なら、モデルが読めていても・ready でも契約を送らない。セッションを止めて exit 1（`ready` で戻らなかった時と同じ番号）、log に `start FAILED` と理由を書く。起こし直さない。`lastEventAt`（ミリ秒）が起動の一言を送り始めた時刻より前の error は前の会話のものとして数えず、時刻が無い・数でない時はエラーと数える（送らない側に倒す）。`structuredEvents` そのものが無い古いサーバーは今までどおり進む。
- exit 31 / 32 / 43 / 44 の意味と対処（send とワーカーの起動で違う）は docs/orchestrate/workers.md#3-1-send-とワーカーの起動の-exit-code を読む
- tasks.tsv は 5 列になった（`issue` / `WT` / `AGENT` / `TASK_ID` / `MODEL`）。**`--instance` に渡すのは 3 列目の `AGENT`**（`claude`）で、5 列目ではない

## 3-3 合格の記録を再利用しない理由

- **合格の記録は再利用しない。** 合格は task・契約（そのゲートの定義）・その task の開始時の env-clean の基準に結び付いていて、
  HEAD だけでは同じ確認と言えない（同じブランチに次の契約を送った直後も HEAD は同じ）。呼ぶたびに待って検証する。
  落ちた後の再開では、`run-log.mjs status` で `verify=ok` の Issue を呼び直さない（終わった task を `wait --verify` で裁定し直すと、
  紐づかない再検証になり #3118 の形で exit 20 になる）。再指示せずに検証だけをやり直すときは `--reverify --task "$TASK_ID"`
  （合図の境界は前の呼び出しのものを run の記録の `signal-since=` から引き継ぐ。既に出た合図で裁定に進む）

## 3-1 goal に手順を書き下す理由

契約の goal だけでは足りない Issue（`/bug-fix` の調査手順、Phase 2.5 の分析結果の参照など）は、
**goal 本文にその指示を書く**。契約は送信メッセージそのものなので、素の send で送っていた文面は
すべて goal に入る。goal の先頭にスラッシュコマンドを書いても起動しないので、
必要な手順は goal に書き下す（2-4-2）。

## Phase 0 Claude のモデルの決まり方

- **Claude のモデルは `--instance` でも `--model` でも決まらない**（`send --model` は copilot / antigravity / claude に効くが antigravity / claude は新規起動時のみ。稼働中の claude に渡すと 400）。
    セッションの**起動時**に、worktree の `.claude/settings.local.json` から決まる。書くのは 3-1 の `launch-worker.mjs`（opus も sonnet も明示して書く）
  - **ワーカーに `/model` を送らない。** Enter が `~/.claude/settings.json` のグローバル既定を書き換える（#1495 / #2297）

## 4-3 設計の修正指示の send

この send は `launch-worker.mjs` を通さない。動いているワーカーへの 1 往復の指示で、モデルは起動時に固定済み・契約も作り直さないため。

修正指示は**契約を作り直さない**（契約は Issue 単位の宣言であり、1往復の指摘ではない）。
指示の反映は、3-4 の同じ手順（`wait` → `verify --task "$TASK_ID"`）で裁定する。review の段がある Issue は処分が閉じた後の 1 回だけ流す（docs/orchestrate/verify-queue.md#正式な検証は最後に-1-回）。

## 4-3 隣の Issue のファイルに及んだ差分

ワーカーの差分が隣の Issue のファイルに及んでいて、それが同じ修正の別の面（PC とスマホ、など）なら、revert して分け直さずに 1 本の PR にまとめる。PR で両方の Issue を Closes にし、もう一方の Issue は「#N にまとめた」とコメントして閉じ、後ろの波を縮める。まとめる前に、まとめた先が実際にマウント・配線されていることを `git grep` で確かめる。依存の分析は、Issue 本文が挙げたファイルではなく実際の差分（`git show --name-only`）を正とする。

## 3-2 返しの形と見張りが起きるとき

元の場所: team.md §8（#4546 で移した。文は元のまま）

- 依頼（ワーカー・イネーブラー・CI・レビュー）を送ったら、同じ手番で期限の無い完了の見張りを張り、返しが出たら終わる待ちにする。期限で切れる見張りを張り直す運用にしない。返しは 2 種類ある:
  - (1) **ワーカーの task の返しの行**: 契約の goal と同じ形 `DONE: #<N> <sha> verify exit <n>` / `STOP: <理由>`。ワーカーの締めはこの 2 つで、`WAIT: <理由>` はリーダー → PM の間の形なのでワーカーには返させない（見張りは `WAIT:` の行も形として拾う）。行全体がこの形で、DONE の `<sha>` は今の HEAD を名指す。見張り（`orchestrate-monitor`）が拾うのは、行全体が `DONE:`・`STOP:`・`WAIT:` の形の行だけ
  - (2) **イネーブラー・CI・レビューの返し**: 返しのファイルの `DONE:` 行（例 `DONE: changes-required P1=1 P2=1 P3=6`）。形は依頼文で決める。(1) の形ではないので、見張りの返しの行としては拾わない。返しのファイルか、依頼文で決めた形で待つ
- (1) の形のうち、ワーカーへの brief（goal）の締めは `DONE:` を使う（wait-verify.mjs は DONE の行だけを読む）。止まるときだけ `STOP: <理由>`。`WAIT:` はリーダー → PM の間だけ（S17 の手当て 3）
- 見張りが起きるのは 3 つ: (a) 返しの行、(b) 許可のプロンプト（画面が確認待ちで止まった）、(c) 新しいコミット。(b)(c) では終わらせず、人に返すか次の手を決める。`IMPL_COMPLETED` は**形の外の終わり方**で、見張りは `SHAPE_OUTSIDE` として知らせ、合格には数えない（#4532 より前に送った task のための古い合図で、待ちを終わらせる形ではない）
- 読み方の細部: [workers.md](workers.md#3-2-完了の見張りが-pane-を読む細部)。画面が長く変わらなければ STALL として知らせる。依頼文の締めに「止まるときも `STOP: <理由>` と書く」を必ず入れる
- 見張りの除外の規則を自作しない（雛形どおりに書いた本物の `DONE:` 行まで除いてしまう）。(1) の形は goal が決め、見張りはその形で絞る。(2) の形は依頼文で決める。見張りを張ったら、`DONE:` が既にある画面で一度鳴ることを確かめる
- CI は `bucket` が全部終わるまでを待ち、10 分以上 queued ならランナーが online かも見る。動いている依頼と見張りの一覧をいつでも出せるようにしておく

## 3-2 待ちの間の切り替え

S12 の手当て 3（人の承認 2026-11-27）。

- 着手の確かめの表に「次の 1 本」の列を置く。各レーンは、書くファイルが重ならない小さな Issue か読むだけの計画を 1 つ用意しておく（WIP の上限の内で数える）
- 人への問い・STOP の処分待ちに入ったら、その手番で次の 1 本に切り替える。レーンの中で 2 本を同時にしないのは、書くファイルが重なるときだけ
- 人への問いは区切りごとにまとめて出す
- 人への判断の問いには、案ごとに「規模・複雑さ／抜本的か／目的を達成できるか」を添える。作業は必要以上に複雑にしない（守りは目的に要る分だけ）（人の決定 12-02）
- 依頼文の締めに「DONE の手番で次の着手まで行う（手番を終えて待つのは人・PM の答えだけ）」を入れる
- ワーカーの task の返しの行（3-2 の (1) の形）の見張りは `orchestrate-monitor` で張る（上の 3-2 の正規化を通す）。手書きの grep の見張りは張らない。イネーブラー・CI・レビューの返し（(2) の形）は、今までどおり返しのファイルか依頼文で決めた形で待つ。S12 では `^\s*DONE:` の手書きの見張りが行頭の ANSI の列で合わず、返しを約 2 時間拾わなかった

## 3-2 完了の見張りが pane を読む細部

元の場所: [team.md](team.md) §8（#4546 で移した。文は元のまま）

見張りは、セッションが動いていれば（`NOT_RUNNING` でなければ）担当（CLI）を問わず毎ポーリング `capture --pane` を読み、終わり方を pane の**全行**で判定する。許可のプロンプトも、その担当の既存の目印を pane にも当てて拾う（目印を持たない担当、たとえば codex は、サーバーの `isPromptWaiting` に任せる）。`capture --json` は状態・`promptData` などに併せて使うだけで、終わり方の判定には `content` / `realtimeSnippet` を使わない（どちらも窓で、Command Code は上から描くので余白になり、codex は下端の入力欄だけが入る。`--pane --tail N` の末尾 N 行も同じ理由で使わない）。行は照合の前に 1 つの正規化を通す（ANSI・右の差分のパネル `<文字><空白 2 つ以上>│ …`・前後の空白を落とす。行頭の返しの目印（集合は `.claude/skills/orchestrate-monitor/scripts/reply-markers.tsv`）は 1 つだけ剥がすので 1 行だけの返事も拾い、入力欄の `❯ DONE: …` は拾わない）。`--pane` の読み取りに失敗したら、失敗が続く間に 1 回だけ `WARN` を出す（読めたら張り直す）。

## 3-1 送信の結果が MISSING や失敗のとき

（本文中の「下」「3-1」は orchestrate.md の節）

`task MISSING` が出たら、その Issue は送れていない。exit 40〜44 は下の「モデルの確認結果」、それ以外は `send-<issue>[.a<n>].err` を読み、3-1 の「冷間起動の失敗」に従って再送する。exit 1 で `send-init-*.err` に `composer NOT CLEAN` があれば、再送の前に人が入力欄を確かめて消す（再送の停止で kill され消える。#4476、workers.md の launch-worker の exit の表）。


## 3-3 実装の返しの後に先に流す試験の一覧

#5076。実装の返しを受けたら、レビューの前に、変えた作業木の直下で短い一覧を作る（コミットしてから。`src/`・`tests/`・`scripts/` に未コミットか、無視されたコードが在ると exit 3。試験は流さない）。

```bash
F=$(mktemp) && node scripts/run-related-unit-tests.mjs --list-first --base origin/develop > "$F" && [ -s "$F" ]
```

- 一覧の試験は 1 ファイルずつ流す（`npx vitest run <試験のファイル>`）。途中の赤で止めずに最後まで流し、赤はまとめて直す
- 中身は、変えた試験・`tests/unit/guards/` の全部・木を走査する試験・変えたファイルの道を名指す試験（`tests/` の補助のファイル越しも）
- 入らない試験: 変えたファイルや補助を import するだけで、道の字が無い試験（自己確認の一覧が持つ）
- 自己確認の一覧（`--list-selfcheck`）の代わりにはならない。自己確認の一覧に無い試験も入るので、両方流す
- stderr の `first …` の行の `files=` を見て、多い時は分けて流す。共通の補助の字に変えたファイルの道が在ると `via=` が大きくなる
