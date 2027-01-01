# exit code ごとの対処

本体の 3-1・3-4 から、exit code ごとの詳しい対処を移した（#3481）。いつ読むかは本体の各節に書いてある。

## 3-1 冷間起動の失敗 exit 99

```bash
SCREEN=$(commandmatedev capture "$WT" --instance "$AGENT" --pane --tail 30)
```

| 画面 | 対応 |
|---|---|
| 信頼ダイアログ（`Do you trust the contents of this project?`） | Enter だけで確定しない（既定のカーソルが `No, exit` の画面では Enter で Claude が終わる）。capture でカーソルの行を確かめ、`Yes, I trust this folder` まで `tmux send-keys -t "=mcbd-<agent>-<worktree-id>:" Up`（または `Down`）で移ってから `Enter` で確定 → **待たずに再送**（手順は [TESTING_GUIDE の「実 TUI と tmux を使う検証」](../internal/TESTING_GUIDE.md#実-tui-と-tmux-を使う検証)） |
| 既にプロンプト（入力欄の枠が出ている） | **待たずに再送**（送信枠に間に合わなかっただけ） |
| まだ起動中（バナーも入力欄も無い） | 約 2 分待ってから 1 回だけ再送する |

再送では task が作り直されるので、tasks.tsv の task id を差し替える。
再送も exit 99 なら、もう一度画面を見る（同じ表で分岐する）。再指示回数には数えない（3-4）。

## 3-3 wait が signal で終わったとき（exit 128 以上）

`wait` の exit が 128 以上（143 = SIGTERM など）なら、`wait` 自身が signal で終わった印で、裁定ではない。裁定したかどうかはログに `GATE …` / `RESULT …` の行があるかで見る。無ければワーカーを止めたり差し戻したりせず、capture で状態を確かめてから待ち直す。長い run の途中で自動 update が挟まると Auto-Yes が切れていることがあるので、`capture --json` の `autoYes.enabled` も見る。

## 3-4 20 の対応

- **ワーカー起因**: `lint` / `typecheck` / `unit` など宣言ゲートの失敗、`scope` 違反、`work-evidence` の不足、
  および `env-clean` の違反のうちワーカーのコマンドが作ったもの
- **ワーカー起因ではない**: 宣言ゲートが落ちたが、**そのゲートの出力で失敗したテストが 0 件**のもの
  （ティアダウンの race。`Test Files N passed / Tests M passed` なのに exit 1 で、原因が
  `EnvironmentTeardownError` などの未処理 rejection 1 件だけ）。**負荷が下がってから
  `commandmatedev verify "$WT" --task "$TASK_ID" --gates <落ちたゲート>` で単独再実行し、再現しなければワーカー起因ではない**（契約で定義したゲートは task に紐づかないと見つからないので `--task` を付ける）
  （2026-09-20 の #2771 で実測。原因は 2-4-2 の「差し替えの条件」にある mutex の非対称）。
  **裁定で合格にしても task は `failed` のまま**（一部だけの run は task の状態を動かさない。#4978）。閉じるには `commandmatedev verify "$WT" --task "$TASK_ID"` を `--gates` なしで 1 回流す。流さないなら、次の `verify` に `--task` を付ける（付けないと、前の契約に付いて古い範囲で落ちることがある）。捨てる task は取り消す
- **ワーカー起因ではない**: `scope` の違反が、すべて同じブランチの前の契約のコミットで入ったファイルであるもの
  （契約の書き方の誤り。`git show --name-only <この契約のコミット>` がすべて allow の中なら、ワーカー起因ではない。2-4 の和集合を参照）
- **ワーカー起因ではない**: 依存先の未マージのブランチ（`origin/feature/<依存先>`）から worktree を切った item の `scope` 違反。scope は `origin/develop...HEAD` で裁定するので、依存先の変更ファイルが差分に入り、squash でマージされても develop を取り込むまで消えない。先に切るなら契約の `scope.allow` に依存先の変更ファイルも入れる。入れていなければ develop を取り込んでから `git diff --name-only origin/develop...HEAD` を allow と突き合わせて裁定し、再指示の回数に数えない
- **ワーカー起因ではない**: `.commandmate/verify.yaml` の `options.*`（`requireEnvClean` など）を有効にする Issue で、その組み込みゲートだけが落ちたもの。task は変更の前に作られたのでベースラインが無く、`env-clean ERROR (UNKNOWN)` になる。契約の `verify.gates` を絞っても組み込みゲートは独立に走る（OR）。残りのゲートが PASS なら差し戻さずに合格として扱い、PR 本文に経緯を書く。影響はマージの時点で作成済みの task だけ
- **申告の確かめ**: ワーカーの「develop の時点で既に赤だった（範囲外）」という申告は、そのテストファイルを `npx vitest run <file>` で単独に実行して exit code で確かめてから受け入れる
- **ワーカー起因ではない**: `env-clean` の違反のうち、ワーカーの作業と結び付かないもの。
  2026-09-17 のパイロットでは、`env-clean` だけが FAIL して exit 20 になった。違反は次の 3 件で、いずれもワーカーと無関係だった:
  - 別リポジトリの orchestrate が消した `mcbd-*` セッション（`-`）
  - 別プロセスの TCP listener（`-`）
  - ワーカーの最初のツール呼び出しより前の時刻が名前に入った `~/.commandmate-test-<ms>`（`+`）

  `~/.commandmate-demo-vitest-<pid>`（`+`）は、#3479 より前のコードの `env-scripts.test.ts` だけが作る
  （#3479 から作業場所は OS の一時ディレクトリで、`$HOME` には作らない）。base が #3479 より古いブランチの
  テストが並行で動いていると現れ、このワーカー起因ではないことがある（2026-09-28 の 2 本並行の run。別の worktree の
  生きたテストのものは #2954 で `other` に分かれる）。`[unattributed]` で残ったら、
  `commandmatedev verify "$WT" --task "$TASK_ID" --gates env-clean` を再実行して、その項目が消えていれば合格として扱う。裁定で合格にしても task は `failed` のまま。閉じるには `commandmatedev verify "$WT" --task "$TASK_ID"` を `--gates` なしで 1 回流す。流さないなら、次の `verify` に `--task` を付ける（付けないと、前の契約に付いて古い範囲で落ちることがある）。捨てる task は取り消す。

  **listeners の `mark=`**（#4433）: listener の行は `tcp/<port> <コマンド> pid=<n> mark=<語>[,<語>…] [<owner>]`。別 worktree のサーバーが免除されるのは起動の印が `verified` のときだけで（`ignored (attributed to another worktree)` に出る）、印を付けるのは `commandmate start --daemon` だけ。審判の UAT サーバー（`scripts/uat/run-server.sh`）は印なしで、今までどおり違反として上の手の裁定で扱う（印は Sprint 10 で run の所有権から設計する）。印の無いサーバーは兄弟の worktree のものでも、消えた listener（`-`）は `mark=verified` でも違反のまま。持ち主を確かめて override で扱う（docs/design/task-contract.md §2.6「`listeners` の起動の印」）。#4433 より前に取った基準の行（`-` の側）には `mark=` が無い。起動の途中で現れる語: 環境に印が無い `no-mark`（`absent`）、印のパスはあるが記録がまだ無い `record-unreadable`、書きかけ `record-malformed`（どれも違反のまま）。

  **基準にある port の `(key in baseline)`**（#4525）: 基準に在った port でも、基準に無い pid が増えたら `+ tcp/<port> pid=<増えた pid> (key in baseline) mark=<増えた pid の語> [<owner>]` の違反になる（pid が入れ替わった再起動も「増えた」）。免除は増えた pid すべての印が `verified` で別 worktree と示されるときだけ。次の 3 つは以前 clean で、今はこの行の違反として上の手の裁定に回る: (i) 印の無い起動側による同じ port の再起動（tmux の外での本番 3000 の再起動など）、(ii) verified でも示しきれない別の作業の再起動（cwd が読めない・記録の起動元のパスが消えた・repoRoot が worktree の祖先）、(iii) 審判の UAT サーバーの同じ port での再起動（印が付くまで）。どれも「その pid を起動したのが誰か」を上の 3 つの確かめで裁定する。pid が読めない今の側（`marks` が無い・空・壊れている）は「同じ」と数えず、`listeners UNKNOWN (…): current listener pids unobservable on a key the baseline had: tcp/<port> (…)` の gate error になる（UNKNOWN は合格ではない）。同じ listeners に測れた違反があれば違反が優先して failed になり、観測できない key は `    · current listener pids unobservable on a key the baseline had: tcp/<port> (…) — …` の注の行に出る。注に観測できない key があるときは、違反を外の原因と裁定しても合格にしない（取り直す）。#4433 より前に取った基準（印の欄が無い）だけは key で比べ、`    · tcp/<port>: pids not compared — …` の注が出る（違反ではない）。

  **`+ resource.yaml`（`commandmate-entries`）の裁定**（#4406）: `~/.commandmate/resource.yaml` は資源の門（#4370）の設定ファイル。読み手が呼ばれるたびに読み直すので、task の途中で置かれると、全レーンの門に効く。誰が置いたかはゲートでは確かめられないため、追加は**違反のまま**にしている（持ち主の確かめで外すのは #4497）。その代わり、違反の行の下に `    · resource.yaml: the user's resource config (#4370), shape=<ok|invalid> (<理由>) sha256=<先頭 12 桁> size=<n>B — counted; …` の行が出る。この行は wait-verify の項目名に入らない。裁定の手順:
  1. `shape=ok` か確かめる。`invalid`（YAML でない・知らない鍵・シンボリックリンク・ハードリンク・64 KiB 超など）は、それだけでワーカー起因として扱う
  2. 置いた PM・人に、置いたファイルの sha256 を聞く（`shasum -a 256 ~/.commandmate/resource.yaml`）。添え行の先頭 12 桁と一致するか確かめる
  3. ワーカーのコマンドに `resource.yaml` を書くものが無いかを、`capture --prompts --limit 100` の `Run this command?` で確かめる。**プロンプトが見えないことは証拠にならない**（Auto-Yes の間や、エディタの道具・Node のスクリプトの中で書けば、プロンプトに出ない）。この手順で分かるのは、ワーカーが書いた形跡があるときだけ
  4. 合格には、**置いた人の sha と添え行の sha の一致が要る**。一致し、ワーカーが書いた形跡も無ければ、外の原因として合格に裁定し、根拠（sha の一致と、置いた人）を PR 本文に書く。置いた人が sha を示せない、不一致、またはワーカーが書いた形跡があれば、ワーカー起因として扱う

  `(has runners/health/idle)` が付いていたら、後の PR でコマンドを動かす鍵が入っている。置いた人に、その鍵が意図したものか必ず確かめる。`- resource.yaml` は task の初めに在った設定が消えたもの（添え行は初めの sha）で、違反として扱う。既に在る `resource.yaml` の書き換えは、env-clean が名前しか比べないので数えない。書き換えがあれば `    · ~ resource.yaml changed during the task (sha256 <前> → <後>)` の行で見えるだけ（判定は clean のまま。pass のときは wait-verify の記録には載らない）。設定は、なるべく task の無いときに置く。

  **外部要因の候補の表示**（#4148）: 2026-11-04 の run では `~/.s185h-operator-tests` が 1 件増えただけで、13:45 以降の検証の `env-clean` が worktree を問わず不合格になった。
  `wait-verify.mjs` は env-clean が挙げた項目を `verify` の記録に `env-clean-items-enc=<probe>:<+|-><名前>` と残し（`[self]` と免除された task session は除く。名前の空白・カンマ・`=`・`%` は記録の中だけ `%20` のように書く。#4162）、同じ項目を別の Issue／work item の検証でも見たら、
  `env-clean: <項目> in #4132, #4133 — candidate for an outside cause` と出す。`run-log.mjs status` も同じ行を出す（`--json` は `envCleanShared`）。前の鍵 `env-clean-items=`（#4162 からこの変更まで）の記録は書かれたまま読み、復号しない（この間の記録では `%20` のまま表示される。#4172）。
  **候補は裁定ではない。** 並行するワーカーのテストが同じ名前を作ることもあるので、帰属は下の 3 つで確かめる。作成元の特定は別の作業で、ここでは `$HOME` の項目を調べない・消さない。

  帰属は次の 3 つで確かめる:
  - ワーカーが実行したコマンド: `capture --prompts --limit 100` の `Run this command?` と、そこに書かれた `start with '<cmd>'`
  - 最初のツール呼び出しの時刻
  - 違反項目の時刻（`~/.commandmate-test-<ms>` の `<ms>` など）

  tmux セッションが消えた（`- mcbd-…`）だけの違反は、再指示の前に次も確かめる: `git worktree list` にその worktree があるか（無ければ削除済み worktree の残骸）、その時間帯のサーバログに `kill-session` があるか、PR の差分に tmux の操作（`kill-session` / `kill-server`）が無いか、`tmux ls` で他の `mcbd-*` が残っている（一斉に消えたのではない）か。同じ `-` 行は同じ run の別のタスクでも出る（ベースラインに残り続ける）。

  ワーカー起因でないと判定した場合の扱い:
  - 残りのゲートがすべて PASS なら、オーケストレーターの裁定で合格として扱う
  - 裁定の根拠は PR の Test plan と summary に書く
  - ワーカーには再指示しない

**合図の前に始まった検証**（Command Code 担当。Antigravity のときも同じ。3-3 の「完了の合図」）で `env-clean` だけが落ちたとき:

- 違反は、ワーカー自身がまだ動かしていたもの（バックグラウンドのテスト実行の listener `[self]`、
  テストが作って後で消す `$HOME` 直下のエントリなど）であることが多い。`~/.commandmate-demo-vitest-*` は
  #3479 から作られない（#3395 はこの形で、ワーカー自身のまだ動いていたテストが作ったものだった）
- 合図の後に `commandmatedev verify "$WT" --task "$TASK_ID" --gates env-clean` を再実行する
  （`work-evidence` と `scope` も一緒に走る）
- 再実行が PASS で、かつ 3-3 の確認で「最後のコミットが検証の開始より前・作業ツリーに変更なし」なら、合格として扱う。
  **再指示・切替の回数には数えない**。裁定の根拠は PR の Test plan と summary に書く
- 裁定で合格にしても task は `failed` のまま。閉じるには `commandmatedev verify "$WT" --task "$TASK_ID"` を `--gates` なしで 1 回流す。流さないなら、次の `verify` に `--task` を付ける（付けないと、前の契約に付いて古い範囲で落ちることがある）。捨てる task は取り消す
- 再実行でも落ちたら、残っている違反について、下のワーカー起因の判定に戻る
- #2605 がこの形だった: 検証の開始は 01:28、合図は 01:33。再実行は PASS で、コミットも変わっていなかった

## 3-4 再指示の後に 2 段で裁定する理由

理由:
- `wait --verify` は進行中（running / waiting_input / verifying）の task にしか紐づかない（`IN_FLIGHT_TASK_STATUSES`）。1 回目の検証で task は終了済みになる
- 紐づかないと scope は SKIP、env-clean は「ベースライン無し」の ERROR で exit 20 になり、ゲートも契約ではなく verify.yaml 全部になる
- 2026-10-03 #3099 の実測: 宣言ゲートは unit 全体 1283 秒を含めて全 PASS なのに exit 20 になった

## 3-3 検証の run を cancel すると task も終わる

契約が求める全部を流した run を cancel（`POST /api/worktrees/:id/verify/runs/:runId/cancel`）すると、紐づいた task も `cancelled` で終わる。それ以後の検証は task に紐づかず、scope は SKIP、env-clean はベースライン無しの ERROR、ゲートは verify.yaml 全部になって exit 20 になる。途中の状態を見た検証は cancel せずに終わらせ、裁定に使わない。cancel したら、scope（`git diff --name-only origin/develop...HEAD` を allow / deny と照合）と env-clean は手で照合すると決めてから進める。一部だけの run の cancel では task は動かない。CLI の `wait` や `verify` を止めてもサーバー側の run は止まらない（同じ worktree の次の検証は `already in progress` になる）。

## 3-4 3 の対応

`wait-verify.mjs` の exit 3 は「裁定を作業の終わりに結び付けられない」。記録（`verify` の段、`fail`）の要約の `unconfirmed:` の後ろが理由で、理由ごとに対処が分かれる。

| `unconfirmed:` の理由 | 対応 |
|---|---|
| `no IMPL_COMPLETED line within <秒>s` / `the verification saw an earlier state …` / `a commit landed during the re-verification` | ワーカーはまだ作業中。capture で確かめ、作業中なら同じ引数で待ち直す |
| `uncommitted changes: …` | 未コミットの変更がある。commit するよう再指示する。Command Code が起動時に置く `.commandcode/settings.local.json`・`.commandcode/taste/` は、#4406 から未コミットに数えない。`scripts/orchestrate/dirty-tree.mjs`（wait-verify・precheck・merge-pr・publish-pr・merge-train が共有）が、製品の scope・work-evidence と同じ #3126 の名簿を持ち、未追跡の項目だけを大文字小文字を区別して外す。`.gitignore` には入れない（macOS の `core.ignorecase` で `.COMMANDCODE/…` まで隠れるため）。`.git/info/exclude` に足して裁定し直す必要はもう無い。`.commandcode/` のそれ以外（`skills/`・`commands/`、`settings.local.json` という名前のディレクトリ、大文字小文字の違う path、追跡済みのファイルの変更など）は、今までどおり作業として数える |
| `no IMPL_COMPLETED line within <秒>s`（記録に `waited-for` も検証の行も無い） | 合図が要る担当（Command Code・Antigravity・`--require-signal`）は、**合図を見るまで検証を始めない**（#3883）。作業の途中のターン終了だったので、capture で確かめて同じ引数で待ち直す。画面に前の task の `IMPL_COMPLETED` が残っていても、この task の返事に合図が無ければ合図とは数えない（返事がまだ無い・読めないときも、画面の裸の行は数えない。数えるのは、task の作成の後のコミットを名指す `IMPL_COMPLETED head=<sha>` だけ） |
| `a newer task <新しい id> was created for this instance after task <古い id>` | 待機中に同じ instance へ新しい契約が送られた（#3587）。ワーカーは新しい task を作業中なので Auto-Yes は切られていない（`auto-yes=kept`）。古い task の裁定は取らず、tasks.tsv の task id を新しい id に差し替えて **`wait-verify.mjs --task <新しい id>`** を呼び直す（ほかの引数は同じ） |
| `heavy-wait outer <deadline\|unobservable> (attempt <k> not started); waited=<秒>s[ point=<point> errno=<errno>] task=<id\|unknown>` | **この回の**検証を始めていない（前の回が始まっている事はある。#4934）。始める前に、同じマシンのほかの重い走りが終わるのを待つ時間（1 回の呼び出しの合計 480 秒）が尽きた（`deadline`）か、`ps` が読めなかった（`unobservable`。`ps-timeout` は答えが来ない、`ps-exit` は失敗）。前の run の裁定は使わず、Auto-Yes は切っていない。`point=ps-…` なら、先に `ps -axo pid=,ppid=,comm=,args=` を手で流し、答えるかを見る。`task=<id>` なら `--reverify --task <id>` で検証だけをやり直す。`task=unknown` なら、どの task の検証だったかを人が照合して id を決める（最新を自動で選ばない）。`point=wait-answer` は `ps` でなく道具の中の誤りで、`--reverify` でも同じなので、打ち直さずに [6-1-1](#6-1-1-precheck-の-exit-3) の「打ち直す前に見る物」を見る |

記録の要約の `waited-for=run <id>` は、検証を始めようとしたときに同じ worktree の別の検証（再指示の前の古い run など）が動いていた（`already in progress`）ので、その run の終了を待ってから検証をやり直したという意味（#3883）。裁定はこの呼び出しが始めた run（ログの `Verifying: … (run <id>)`）のもので、待った run の結果は使わない。`waited-for=run <id>(still running)` は待つのをやめたという意味で、exit は `verify` のもの（99。裁定ではない）のまま、Auto-Yes は切られていない。待つのをやめるのは次の 2 つだけで、理由は stderr の `busy-gave-up=` に出る（記録の要約には入れない。#4463）。`unreachable@<秒>` はサーバーが 1800 秒答えなかった（プロセスが居ない。起動し直したサーバーは run を `error` で閉じるので、その間に起き直せば待ちを続けて検証をやり直す）。`cap@<秒>` は上限 604800 秒（7 日。名前つきの定数 `VERIFY_BUSY_CAP_SEC` 1 つで、verify.yaml からは求めない。式は契約が足すゲートや再試行ごとの mutex 待ちを数え足りず、サーバーが拒む値で無限にもなった）に達した。`verify show` が `running` と読める run は、列で待つ・mutex を待つ・長いゲートを走る間も生きているとして待つ（ゲートの行が動かないことは死んだ印にしない）。秒は wait-verify が起きていた時間で、ノートのスリープや時計の飛びは 1 回のポーリング分しか数えない。既知の限界: サーバーが生きたまま行が `running` で残る形のうち、run を閉じる書き込みが 2 回とも失敗した場合（F3）と、解決しない Promise（不具合、F4）は cap の 7 日まで待って exit 99（合格にはならない。#4494）。ゲートの子孫がパイプを持ったまま残る場合は kill の後の猶予で、git が返らない場合は検証ランナーの 2 つの git の呼び出し口（work-evidence の `gate-runner.ts` の `runGit` と、work-evidence の後半と scope が使う `scope-gate.ts` の `runGit`）の時間の上限 120 秒で、サーバーが行を閉じる。どちらも run は `error`（exit 99。裁定ではない）で、`failed`（exit 20）にはしない（#4463）。子孫がパイプを持ったまま残ったゲートの mutex は、ゲートのパイプが閉じたのを確かめるまで（最長 30 分）次のゲートに渡さない（確かめるのはパイプが閉じたことで、パイプを持たずに逃げたデーモンは対象外、#4494）。30 分を超えたらサーバーのログに run id つきで `verification-mutex-released-with-orphan` を残して渡す。
要約の `auto-yes=unknown` は、`--disable` は通ったが状態を読み返せなかった（`capture --json` が失敗した）という意味（#3883）。切れたとは確かめられていないので、`wait-verify.mjs --auto-yes-off` で切り直す（exit 0 になるまで）。

新しい task の検出は、基準の task が task 一覧（新しい順に 20 件）から外れても `task show` で個別に読んで続ける（#3633）。task 一覧が開始時に読めなかったときも、`wait` と `verify` を分けた経路で待ち始めの task への結び付けを保つ（`--task` が無ければ、一覧が読めた時点で基準を取り直す）。

## 3-4 99 の対応

`wait-verify.mjs` の exit 99 は「検証が裁定に至らなかった」（裁定不能。作業の不合格ではない）。ゲートの `mutex`（`cpu.heavy` など）が
待ちの上限（`mutexWaitSec`、無ければ `timeoutSec`）の間ずっと埋まっていて、コマンドを始められなかったゲートは `reason=mutex-wait` の SKIP になり、run は exit 99 になる
（並列の検証が多いとき。2026-10-25〜26 の run では 23 回中 6 回）。

- **自動で並び直す**（#3938）: `wait-verify.mjs` は、`verify show <run> --json` で読んだ run のゲートについて、SKIP がすべて
  `logTail` の 1 行目が `reason=mutex-wait` で、それ以外のゲートが PASS のときだけ、同じ引数で `verify` を始め直す。上限は
  `--mutex-retries <回数>`（既定 2）。通常の検証・`--after-reinstruct` の再検証・3-3 の確認が始める再検証のどれでも同じ。
  始め直す前に、新しい task（あれば exit 3、3-4 3 の対応）・HEAD（最初の開始から動いていたら始め直さない）を確かめ直し、
  環境の manifest を取り直す
- **ログと記録**: 1 回目は `wait-<N>.verify.log`（再検証は `.reverify.log`）、2 回目からは `wait-<N>.verify.try<k>.log` に残る。
  記録の要約に `mutex-requeue=<始め直した回数> mutex-runs=<run id の並び> mutexSec-total=<秒>` が載り、記録の `mutexSec`
  （`queueSec`・`runSec` も）は全試行の合計になる
- **始め直さないとき**: run が `cancelled` など passed・failed・error 以外で終わった（最後のゲートの mutex 待ちが切れた後、
  実行枠を取り直す間に取り消すと、ゲートは `mutex-wait` の SKIP のまま run は `cancelled` になる。取り消しは並び直しで覆さない）・run が読めない・ログに run id が無い・SKIP の理由が読めない・`mutex-wait` 以外の SKIP（取消し・primary
  checkout など）や FAIL・TIMEOUT がある、のどれかなら、今までどおり exit 99 を返す。中身を `verify show <run> --json` で見る
- **上限に達したとき**（要約に `mutex-requeue-limit`）・**HEAD が動いたとき**（`mutex-requeue-stopped=head-moved`）: exit 99 のまま、
  Auto-Yes は切られていない（3-3 の確認が始める再検証が裁定に至らなかったときも同じ）。並列の検証が減ってから（または直列に）`wait-verify.mjs --reverify --task <id>` で検証し直す（再指示はしないので、`--after-reinstruct` だけで呼ぶと
  呼び出しの開始より後の新しい合図を待ち、完了済みの Command Code・Antigravity は exit 3 になる。`--reverify` は前の呼び出しの境界（記録の `signal-since=`、または再指示の後の呼び出しが待つ前に書く `wait-<issue>[-<item>].since.json`。中断で記録が無くても残る）を引き継ぐ）。
  再指示の回数には数えない。HEAD が動いたときは、ワーカーがまだ作業中でないかを capture で先に確かめる

### 待ちの上限を分ける

（#4162。2026-11-05 の run で 2 本が 5400 秒の待ちで SKIP になり、最初からやり直した。）

ゲートの `mutexWaitSec` は mutex の待ちの上限で、`timeoutSec`（コマンドの実行の上限）とは別に数える。無ければ `timeoutSec` を使う（今までと同じ）。`mutex` の無いゲートには書けない。範囲は 1〜86400 秒。verify.yaml の `gates` と契約の `gateDefinitions` のどちらにも書ける。

**`.commandmate/verify.yaml` と `contract.mjs` の `UNIT_RELATED_GATE` にはまだ宣言していない。** v1 のキーは閉じた集合なので、次の 2 つが揃う前に宣言すると検証が始まらない:

1. 稼働中のサーバをこの変更より後のビルドにする（古いサーバは verify.yaml を丸ごと拒否し、`gateDefinitions` の契約は `send` で拒否する）
2. `.claude/skills/cmate-verify/scripts/verify-run.sh`（と `.agents/` の写し）が `mutexWaitSec` を読む（今は `unknown gate key` で止まる。`tests/unit/verification/gate-mutex-wait-4162.test.ts` が、standalone ランナーの読めないキーを verify.yaml に書くと落ちる）

揃うまでは、今までどおり上の「自動で並び直す」が受ける。

## 3-4 21 の対応

- **composer に本文が残っている** → Enter 未確定。`tmux send-keys -t "mcbd-${AGENT}-$WT" Enter` で確定させる
  （`commandmatedev respond` は空文字を受け付けず exit 2 になるのでここでは使えない）。
  tmux セッション名は `mcbd-<エージェント>-<worktree-id>` である（Antigravity なら `mcbd-antigravity-<worktree-id>`）
- **Command Code の確認の画面**で止まっている → 権限の既定が `ask` の可能性がある。docs/orchestrate/command-code.md#3-1-権限の既定を確かめる を読み、利用者に直してもらう
- **Antigravity（今は使わない）のアンケート画面**（`How's the CLI experience so far? [1] Good … [0] Skip`）で止まっている →
  Auto-Yes は答えず、`respond "0"` は `prompt_no_longer_active` になる。
  `tmux send-keys -t "mcbd-antigravity-$WT" -l -- 0` で閉じる（2026-09-09 実測。2026-09-17 のパイロットでは出なかった）
- **権限プロンプトで停止** → Enter で承認。monitor.sh に自動承認させる場合、送信先は
  capture の `cliToolId` から `mcbd-<cliToolId>-<worktree-id>[-<suffix>]` が導出されるので
  **オプション指定は要らない**（#1601）。`--session-prefix` は導出できないセッションを見るための
  escape hatch で、渡すと導出を丸ごとバイパスするため**混在フリートでは使わない**
  （例えば `mcbd-claude` を渡すと codex / copilot のワーカーまで claude 扱いに固定され、
  存在しないペインへ撃つことになる）。届かなかった介入は stderr に `NOT delivered` と出る
- **セッションが起動していない** → `commandmatedev ls` で存在確認、必要なら再送
- 判別のための知見は orchestrate-monitor skill の STARTED ガード（`verify-completion.sh`）を参照

## 6-1-1 precheck の exit 3

`precheck.mjs` の exit 3 は「重いテストの段が `cpu.heavy` を 5400 秒待っても取れず、走らせなかった」（#3884）。
テストの不合格（exit 1）ではないので、ワーカーへ再指示しない。記録の `precheck` 段は `skip`、要約は `<段>=held`。
別の worktree の `unit` / `integration` / `unit-related` が終わってから、同じ行の precheck を走らせ直す（`skip` は再利用されない）。
しきい値と待ちの記録は [ci-merge.md の 6-1-1](./ci-merge.md) を見る。

`merge-pr.mjs`・`merge-train.mjs` の exit 3 も保留で、push も merge もしていない（#4934）。資源待ち（始める前の `ps` 待ち・段の前の `ps` 待ち・`cpu.heavy` の取得）の
予算は、マージ・train のロックを持つ 1 回につき合計 120 秒（列は全体で、train は組み直しも含めて 1 つ）。尽きたか、`ps`・ロックが読めないと、最初の原因を
stderr・列の記録・train の記録と報告・precheck の記録に同じ字で残す:

```
held=<stage> reason=<deadline|unobservable|unknown>[ cause=unconfirmed held-by=<字>] waited=<秒>s[ point=<point> errno=<errno>][ release=unconfirmed][ step=<段>]
```

`wait-verify.mjs` は `verify` の記録の `unconfirmed:` の後ろに書く（対応は [3-4 3 の対応](#3-4-3-の対応)）:

```
heavy-wait outer <deadline|unobservable> (attempt <k> not started); waited=<秒>s[ point=<point> errno=<errno>] task=<id|unknown>
```

`<stage>` は `outer`（precheck の前の待ち）・`step-ps`（段の前の待ち）・`acquire`（`cpu.heavy` の取得）・`precheck`（原因の名が無い。`waited` も無い）。

`merge-pr.mjs`・`merge-train.mjs` の打ち直し方（`wait-verify.mjs` は `--reverify --task <id>` で検証し直す。[3-4 3 の対応](#3-4-3-の対応)）。先に下の「打ち直す前に見る物」に当たるかを見る:

1. **マージ・train のロックの外で** `node scripts/orchestrate/heavy-runs.mjs wait` を通す（ほかの重い走りが無くなると終わる。ロックを持ったまま待つと、ほかのマージも止まる）
2. **同じ引数で打ち直す**。保留でロックの札は返しているので、打ち直しは列の最後に並び直す。待ちの後にまた別の重い走りが始まれば、もう一度保留になりうる

`merge-pr.mjs` が develop を取り込んだ後に保留になったときは、取り込みのコミットが手元に残る。打ち直しは取り込み済みと見て `--heavy-to-ci` を付けないので、
広い段も手元で `cpu.heavy` を取って走りうる（[ci-merge.md の 6-2 取り込み後の重い段](./ci-merge.md)）。

打ち直す前に見る物:

- `release=unconfirmed`: 遅れて取れたロックを返せたか確かめられていない。先に lock root の `cpu.heavy.lock` を見る（残っていると次は取れない）
- `cause=unconfirmed`: 期限までに取れなかった。原因は確かめていないので、`held-by` の字（持ち主・札・読めなかった場所）から見る
- `point=ps-exit`・`ps-timeout`: 先に `ps -axo pid=,ppid=,comm=,args=` を手で流し、答えるかを見る。答えたら上の 1・2
- `stage` が `acquire` で `point` がロックの場所の名（`list-queue`・`lock-owner`・`acquire-throw` など）: 先に lock root の `cpu.heavy` の置き場（権限・壊れたファイル）を見る。直したら上の 1・2
- `point=wait-answer`・`acquire-answer`: 待ちや取得の答えが形になっていない。道具の中の誤りで、打ち直しても同じ（`wait-verify.mjs` の `wait-answer` も）。打ち直さず、道具を直す（exit 3 のままで、重い段・push・merge・verify はしていない）

段の失敗と保留が重なったら exit 1（失敗が裁定）で、走らせなかった段の原因を `also not run: held=…` と添える。
`merge-pr.mjs` が自分で取り込んだ HEAD の precheck では、広い段はロックを取らずに `<段>=ci` と記録して PR の CI に任せる（#4265）。始める前の待ちと、手元に残る狭い段では、ここでも保留になりうる。最初の保留の後は、広い段も `ci` でなく同じ原因の `held` になる（push しないので、CI は走らない）。

予算が尽きたかは、待ち・取得の最後の確かめの時刻で決める。その後にプロセスが止まった分だけ、始まりが遅れることがある（取得の後なら `cpu.heavy` を持っている。待ちの後はまだ持っていないので、その間にほかの重い走りが始まりうる）。

次の字の exit 1 は保留ではなく、道具の中の配線の欠け（資源待ちの予算か待ちが渡っていないか、予算の値が 1 以上の整数でない。#4934）。重い段・push・merge・verify はしていない。打ち直しても同じなので、道具を直す: `resourceBudgetMs must be a whole number of ms`・`asked without its budget`・`(waitHeavyStep) was not given with the budget`・`the caller has a budget and did not give <鍵>`。

## 6-1-1 precheck の負荷による timeout

precheck のうち全ファイルを走査するガードのテスト（`tests/unit/guards` の下）が `Test timed out in 5000ms` で落ちるのは、多くの場合マシンの負荷（同じマシンの CI ランナーなど）によるもので、作業とは関係しない。ワーカーへ再指示しない。すぐに再実行しても同じ負荷で落ちる。1 分の load average が論理 CPU 数の目安を下回るまで待ってから、同じ HEAD で precheck を再実行する。

## 1-5 milestone-check の exit code

`node scripts/orchestrate/milestone-check.mjs check|summary`（#4642 PR-1。docs/design/milestone-check-4642.md）の exit code。読み取り専用の助言で、何も止めない。強い順は **2 > 61 > 62 > 0**（判定できない入力が 1 つでもあれば、ずれがあっても 61）。

| exit | 意味 | 対応 |
|---|---|---|
| 0 | ずれ無し（`summary` はずれがあっても 0） | なし |
| 62 | ずれあり（`drift` の行がある） | 行の `detail`（worktree のパス・PR 番号・Milestone 名）を読み、Milestone・`milestone.current`・#4461 を同期する |
| 61 | 判定できない（gh・git の失敗／時間切れ／`--limit` に当たって切れた／JSON が読めない） | `unknown[]` の読みを直して流し直す。**ずれ無しと読まない** |
| 2 | 使い方・設定の誤り（`milestone.current` が無い・その Milestone が無い／closed・節の形） | `flow.yaml` の `milestone` を直す |
| 1 | 想定外 | stderr の 1 行目 |

## 1-5 flow-preflight の exit code

`node scripts/orchestrate/flow-preflight.mjs`（#4368）の exit code。計画を出す前と、レーンを起動する前に流す検査。今の数に全レーンの足す分を足し、3 つの上限（`wip` = 未マージの枝、`workers` = 同時のワーカーと設計の subagent、`heavy` = 重い検証の見込みの分）と比べる。読むだけの助言で、許可・予約ではない。ほかの道具からは呼ばない。

```bash
node scripts/orchestrate/flow-preflight.mjs \
  --lane L1:branches=1,workers=1,heavy=2,subagents=0 \
  --lane L2:branches=0,workers=1,heavy=1,subagents=1 \
  --until 2026-12-27T18:00:00+09:00 --urgent none
```

- 流す場所はリポジトリの作業木の中（下のフォルダでもよい）。`commandmate ls` の一覧に無い場所からは、`workers` が「読めない」= 61 になる
- `--lane` は全レーンの分を 1 つずつ書く。無い物は 0 と書く
- `branches`: これから作る枝と、**作ったがまだコミットの無い枝**（今の数に入らない）。コミットの在る枝への再指示は 0
- `workers`: これから新しく起こすワーカーの席。上限の数は [verify-queue.md](verify-queue.md#同時のワーカーの上限)
- `subagents`: 設計の subagent の、今いる分とこれからの分の合計。**省けない**（道具から見えない。1 レーンでも欠ければ `workers` が「読めない」= 61）
- `heavy`: これから始める verify と precheck の本数。列で待つ分を含み、今走っている 1 本は含めない
- `--until` は時差つきの時刻。`--urgent` は急ぐ Issue（`#N,#N`）か `none`。出すだけで、番号に効かない
- 数えた物も出る: `wip` の行に枝の名、`workers` の行に席と、数えた名前空間（どのサーバーの席を数えたか）
- 「primary の席」は、どのリポジトリでも本体のチェックアウトで起きている席の合計で、別のリポジトリの本体の席も含む（番号に効かない）
- 人の読む行は stderr に出る。`--json` を付けると、同じ値の JSON も stdout に出る

強い順は **2 > 61 > 60 > 0**（読めない物が 1 つでもあれば、超えがあっても 61）。

| exit | 意味 | 対応 |
|---|---|---|
| 0 | 3 つとも収まる（ちょうど上限も入る）。または、収まらない物の全部に上書きが在る | 出力を計画に貼る |
| 60 | 超えが在り、上書きが無い | 始めない。`over` の行を見て、マージを先にする・レーンや本数を減らす・後ろへ送る |
| 61 | 読めない物が在り、上書きが無い（`wip` の上限の設定が無い・`flow.yaml` の誤りも入る） | `unreadable` の行の理由を直して流し直す。**空きと読まない**。例: 「席の場所がどの作業木とも合わない」= 作業木を消した後に席だけ残っている。席の名を見て、要らない席なら持ち主が止める。「流した場所が作業木に無い」= 別のサーバーを読んでいる（`CM_PORT` と、流したシェルを見る）か、その場所がまだ一覧に無い（作ったばかりで登録されていない作業木・リポジトリの外。本体か、登録の在る作業木から流す） |
| 2 | 使い方の誤り（鍵の欠け・時差の無い時刻・理由の無い上書きなど）。何も読んでいない。上書きできない | stderr の 1 行目を読み、引数を直す |
| 1 | 想定外 | stderr の 1 行目 |

上書きは `--override <wip|workers|heavy>=<理由>`:

- 名指しの 1 つにだけ効く。全部まとめての旗は無い。2 つを通すなら 2 つ書く
- 理由は 1 行で（制御文字が在れば exit 2）、許しの出どころ（誰が・いつ）を書く。道具は中身を判定しない
- 前の命令から写さない。付けずに流し、出た答えを見てから足す（同じ名の別の訳まで通すため）
- 答えは `over`・`unreadable` のまま残り、`overridden: <理由>` が付く。超えていない物への上書きは「使われなかった」と出る

限界:

- 2 人が同時に流すと、両方が同じ空きを見て通る
- コミットの無い枝は申告だけで足す。`origin/develop` が GitHub より古い時は両方で数え、多くなる（止まる側）
- 申告の書き漏れは分からない。subagent と、列で待つ走りは申告だけ
- 画面・API・`wait --verify` で始めた verify は、それ自身が `ps` に出ない。中の vitest・`next build` が動いている間だけ、走行中と数える（`heavy-runs.mjs` の限界と同じ）
- 別の CommandMate サーバーの席は、数を出すだけで上限に入れない（[verify-queue.md](verify-queue.md#同時のワーカーの上限) のマシン全体の数え方より狭い）。走行中の重い検証は、マシン全体を見る
- 別のサーバーも同じリポジトリを一覧に持つ時は、そのサーバーを読んでいても見分けられない（流した場所が一覧に在るので通り、自分の席は「別のサーバーの席」に回る）。出力の「数えた名前空間」の 8 桁で見分ける
- `tmux` が 0 で空を返し、`ls` も起きている席を 1 つも言わない時は、0 席と読む
- 流さなければ止まらない

## 1-5 run-preflight の exit code

`node scripts/orchestrate/run-preflight.mjs`（#5001）の exit code。自己確認・正式な検証・precheck の直前に、枝が今の develop を含むかと、渡した名前・道が在る物と合うかを照らす。読むだけの照らしで、許可・予約ではない（`fetch` もしない）。ほかの道具からは呼ばない。いつ流すかは [verify-queue.md](verify-queue.md#正式な検証は最後に-1-回)。

| 行 | 見る物 |
|---|---|
| `base` | 作業木の HEAD が、リモートの今の develop を含むか（`git ls-remote` に聞く。手元の `origin/develop` では決めない） |
| `path` | `commandmate ls` の `--wt` の道と `--worktree` が同じ場所で、そこが git の作業木の一番上か |
| `head` | `--head` が作業木の HEAD と同じか |
| `run-dir` | `--run-dir` のフォルダーが在るか |
| `record` | `--issue` が `--issues` の範囲に在るか。`--log` のファイルがまだ無く、置くフォルダーが在るか。記録のファイル（`run-<範囲>.jsonl`）を調べられるか（まだ無いのは普通）。`--log none` でも、範囲と記録のファイルは見る |
| `contract` | `--contract` が作業木の中のファイルか。`--task` も渡した時は、その task の契約と同じファイルか |
| `task` | `--task` が `--wt` の作業木の物か |

打ち方の見本。旗は `--override` と `--json` のほかは省けない。無い物・照らさない物は `none` と書く（`none` にできるのは `--head`・`--log`・`--contract`・`--task`）:

```bash
# 自己確認: ログは走りの出力の先。HEAD を決めて渡されていないので --head は none
node <develop の checkout>/scripts/orchestrate/run-preflight.mjs \
  --wt <worktree id> --worktree <作業木> --run-dir <run のフォルダー> --issues <範囲> --issue <N> \
  --head none --log <自己確認のログ> --contract .commandmate/tasks/issue-<N>.yaml --task <task id> \
  && { <自己確認の走り>; } > <自己確認のログ> 2>&1

# 正式な検証: 全部を渡す。ログは wait-verify.mjs の --log と同じ物
node <develop の checkout>/scripts/orchestrate/run-preflight.mjs \
  --wt <worktree id> --worktree <作業木> --run-dir <run のフォルダー> --issues <範囲> --issue <N> \
  --head <検証する HEAD の 40 桁> --log <検証のログ> --contract .commandmate/tasks/issue-<N>.yaml --task <task id> \
  && node scripts/orchestrate/wait-verify.mjs … --log <検証のログ>

# precheck: ログの名は precheck.mjs が決め、契約と task は渡さないので、3 つとも none
node <develop の checkout>/scripts/orchestrate/run-preflight.mjs \
  --wt <worktree id> --worktree <作業木> --run-dir <run のフォルダー> --issues <範囲> --issue <N> \
  --head <検証した HEAD の 40 桁> --log none --contract none --task none \
  && node scripts/orchestrate/precheck.mjs …
```

- `&&` でつなぎ、間にパイプ（`| tee` など）を置かない。パイプの番号は最後の命令の物なので、0 以外が消えて走りが始まる
- 走りが 2 つ以上の命令なら、`{ …; }` で囲むか 1 本の台本にする。囲まないと、`;` や改行の後の命令は 0 以外でも始まり、`> <ログ>` にも残らない。`{ …; }` の番号は最後の命令の物なので、中は `&&` でつなぐ。台本の中で呼ぶ時は `run-preflight.mjs … || exit $?`
- `--log` のファイルを先に作らない（全体を `( … ) > <ログ>` で囲む形も、先に作る）。在れば 63
- 古い枝の作業木にはこの台本が無いので、develop の checkout の道から呼ぶ
- 相対の道は、`--contract` だけ作業木から、ほか（`--worktree`・`--run-dir`・`--log`）は流した場所から解く。解いた絶対の道が出る
- `--issues` は、`a-b`（a ≦ b）は範囲、`a-b-c` のような 3 つ以上と a > b は並べた番号と読む。`,` で並べられる
- 人の読む行は stderr に、7 つの行の全部が出る（1 つが違っても残りを読む）。`--json` を付けると、同じ答えの JSON も stdout に出る
- 答えは `ok`・`mismatch`（食い違い）・`unreadable`（読めない）・`not-checked`（`none` を渡した。または `path` が決まらず、作業木の中を見ていない）

強い順は **2 > 61 > 63 > 0**（読めない物が 1 つでもあれば、食い違いがあっても 61）。

| exit | 意味 | 対応 |
|---|---|---|
| 0 | 食い違いも読めない物も無い。または、残るのが `base` だけで、効く上書きが在る | 走りを始める。`not-checked` の行は照らしていない |
| 63 | 食い違いが在る | 始めない。`mismatch` の行の「渡した値」と「在る値」（`base` の行は「枝の HEAD」と「リモートの develop」）を見る。`base` の `behind`（枝に自分のコミットが無い）・`diverged`（在る）・`not-contained`（今の develop が手元に無い。分かれているかは、まだ言えない）は、どれも作業木で `git fetch origin develop` をして取り込んでから流し直す。取り込むと HEAD が変わるので、`--head` も新しくする。ほかの行は、渡した名前・道を直す。記録のファイルの名の所にフォルダーが在る時も 63。`path` で一覧に id が無い時は、一覧の遅れ（`commandmate sync`）か、別のサーバーを読んでいる（`CM_PORT`） |
| 61 | 読めない物が在る | 始めない。**「合っている」と読まない**。`unreadable` の行の理由を直して流し直す。例: `git ls-remote` の失敗・時間切れ、浅い clone で develop を含むと言えない（`git fetch --unshallow`）、`--worktree` が git のリポジトリでないフォルダー、`commandmate` が答えない、`--task` の id が違う・その task が無い、記録のファイルを調べられない、task に契約の道が無いのに `--contract` を渡した |
| 2 | 使い方の誤り（旗の欠け・`--issues` の形・40 桁でない `--head`・理由の無い上書きなど）。何も読んでいない。上書きできない | stderr の 1 行目を読み、引数を直す |
| 1 | 想定外 | stderr の最後の行 |

上書きは `--override base=<理由>` だけ:

- 効くのは 2 つ: 枝が develop を含まない時（`behind`・`diverged`・`not-contained`）と、`git ls-remote` を読めない時
- 効かない物: 浅い clone・壊れた履歴・知らない git の答え・HEAD を読めない時（61 のまま。「効かない」と出る）と、`base` のほかの行の全部
- 理由は 1 行で、見える字が要る（制御の字・見えない字が在れば exit 2）。許しの出どころ（誰が・いつ）を書く。道具は中身を判定しない
- 前の命令から写さない。付けずに流し、出た答えを見てから足す
- 正式な検証では、PM の可の後だけ
- 答えは `mismatch`・`unreadable` のまま残り、`overridden: <理由>` が付く。合っている時は「使われなかった」と出る

限界:

- 流さなければ止まらない
- 照らした後に develop が進んでも分からない
- 在るが別の物を渡した誤りのうち、互いに照らせない物（形の正しい、別の run のフォルダーなど）は、解いた道を人が読む
- run のフォルダーに置いた契約の写しは照らさない（作業木の外なので 63 になる）。`--contract` には、送った契約の道か `none` を渡す
- 範囲の外の Issue を途中で同じ記録に足す使い方は、63 になる
- item の違いは見ない（precheck が先に止める。#4974）
- 未コミットの変更は見ない（自己確認の一覧・precheck・`record-verify` が見る）
- git の設定を環境の変数（`GIT_CONFIG_COUNT`・`GIT_CONFIG_PARAMETERS`）で渡している使い方（認証・`insteadOf`）では、それを git に渡さないので、`git ls-remote` が読めず 61 になる事がある。設定のファイルに書いた物は効く

## 1-5 seat-involvement の exit code

`node scripts/orchestrate/seat-involvement.mjs`（#5000）の exit code。レビュー・真因の調べ・審判を頼む前に、席の名と Issue の番号が一緒に出る運用の記録を探し、ファイルと行を出す。読むだけで、関わりかどうかは決めない（決めるのは人・PM）。許可ではない。ほかの道具からは呼ばない。

**依頼文を書く前に流す。** 後だと、依頼文そのものが当たる。

```bash
# 席 claude-7 に頼む前。L1 は同じ席の別の呼び名（無ければ --also を省く）
node scripts/orchestrate/seat-involvement.mjs \
  --records <記録を置いた checkout>/workspace/orchestration --seat claude-7 --issue <N> --also L1
```

- `--records` は省けない。記録は git に入らないので、作業木の道を渡さない（記録が無いか、別の場所を見る）
- 席が 2 つなら 2 回流す。番号を見る時は、後ろにパイプ（`| head` など）を置かない

| 旗 | 書き方 |
|---|---|
| `--seat` | `<道具の名>` か `<道具の名>-<番号>`。道具の名は CommandMate の一覧に在る物だけ（小文字）、番号は 1〜2 桁で頭の 0 なし。`claude7` は exit 2（記録の中の `claude7` は探す） |
| `--issue` | 数字だけ（`#` と頭の 0 は exit 2） |
| `--also` | 同じ席の別の呼び名。何回でも。大文字と小文字を分ける |
| `--dir` | 足して探すフォルダー。何回でも。相対の道は流した場所から解く |
| `--json` | 人の読む行の代わりに、JSON を 1 つ stdout に出す（当たりの行番号は全部入る。行の中身は入らない） |

| 探す | 探さない（毎回、出力に出る） |
|---|---|
| `<records>/runs/*/`・`<records>/bug-rca/`・`--dir` の、それぞれ直下の `.md` と `.jsonl` | 下のフォルダーとほかの拡張子（数が出る）、`<records>` のほかの物（名が出る）、ほかの作業木・mem・会話・GitHub |

当たりは 1 ファイルに 1 つで、上の物から先に決まる:

| 種類 | 形 |
|---|---|
| `line` | 同じ行に、席と番号 |
| `name` | 片方がファイル名、もう片方が中身。または両方がファイル名 |
| `weak` | 同じファイルの別々の行だけ |

- 人の読む行は 1 ファイルに 3 つまで。残りは `ほか n` と数が出る
- `weak` だけの時も exit 65（1 行目に「弱い当たりだけ」）。席と番号の近い順に 3 組と「離れた行数」が出るので、近い組から読む

強い順は **2 > 61 > 65 > 0**（読めない物が 1 つでもあれば、当たりが在っても 61）。

| exit | 意味 | 対応 |
|---|---|---|
| 0 | 記録に見つからない | 席の本人に聞いてから頼む。**「関わりなし」と読まない** |
| 65 | 当たりが在る | 出た行を読み、関わりかを人・PM が決める。割り当ての一覧や「外す」と書いた行も当たる |
| 61 | 読めない物が在る。読めた分の当たりは全部出る | **「見つからない」と読まない**。`読めない:` の行の道と理由を直して流し直し、当たりが出ていればその行も読む。例: `--records` の道の違い、`runs`・`bug-rca`・`--dir` が無い、run が 1 つも無い、読む許しが無い、NUL を含む、run のフォルダーがリンク、リンクの先が同じフォルダーの普通のファイルでない、`.md` の名のフォルダー。動いている run では、一覧を取った後に消えたファイルでも出る（流し直せば消える） |
| 2 | 使い方の誤り。何も読んでいない | stderr の 1 行目を読み、引数を直す |
| 1 | 想定外 | stderr の最後の行 |

- 「打ち間違いでないかを見る」が出たら、その席か番号が、読んだどのファイルにも出ていない。`--seat`・`--issue`・`--records` を見直す。合っていれば、記録にまだ出ていないだけ
- 「UTF-8 として壊れた字が在る」のファイルも読んでいて、それだけでは番号は変わらない。`--also` に英数字だけでない呼び名を渡した時は、見落としうるので 61 になる

限界:

- 流さなければ止まらない
- 記録に席の名が無い関わりと、`--also` に足さなかった呼び名は見つけられない
- run の下のフォルダーに在る記録は、`--dir` で足さなければ、在っても 0 になる。画面に出るのは下のフォルダーの数だけなので、0 からは気づけない。2026-11-19〜12-05 頃の記録は `runs/<日付>/sN/` に在るので、その頃の Issue なら足す（2 つ以上なら `--dir` を並べる）: `--dir <記録を置いた checkout>/workspace/orchestration/runs/<日付>/s14`
- 足したフォルダーに NUL を含むファイルが在ると 61 になる（読めた分の当たりは全部出る）
- 並べ書きは `claude-4・5`・`claude-4/5`・`claude-4〜6` を読む。`、` で並べた 2 人目からと、Issue の範囲書き（`#10〜#14` の間）は見つけられない
- 並べ書きの `・`・`〜` の字が壊れていると、2 人目からを見落とす（壊れたファイルの名は出る）
- `.jsonl` の中の字の `\n`・`\t`・`\r` のすぐ後に在る席の名（`\nclaude-7`）は、前に英字が続くと読んで見落とす。英数字で始まる `--also` の呼び名も同じ
- 番号の無い席（`codex`）の後ろに 1〜2 桁の数が来る文（`codex 9 版`）は、別の席と読んで外す
- 同じ名の席を作り直した時の前の人と、別の作業木の同じ名の席を分けない
- 当たりには、今から頼む依頼文そのものも入る
- 番号は、別の意味の数にも当たる（切りのよい番号とミリ秒、sha の一部など）

## 1-5 record-verify の exit code

`run-log.mjs record-verify`（#4482。リーダーが直接流した verify を run 番号から記録する。docs/orchestrate/run-log.md）の exit code。0 以外は何も書かない。

| exit | 意味 | 対応 |
|---|---|---|
| 0 | `verify` の行を記録した（`env=none`） | なし |
| 1 | `verify show <run> --json` が run を返さない（失敗・JSON でない・`id` の無い答え）、または worktree の HEAD を読めない | run 番号・`--cli`・サーバーを確かめて呼び直す |
| 2 | 引数の誤り（`--run` が数でない、`--head` が 40 桁でない、必須の引数が無い） | 引数を直す |
| 3 | run が終わっていない（`running`・`queued` など） | 結果を決めずに断っている。run が終わってから呼び直す |
| 4 | 別の run（worktree の id・path、run の id、task の不一致）、HEAD をその run が確かめた木と言えない（未コミットの変更・HEAD のコミットか移動が run の開始より後・`--head` と違う・git status / reflog / run の開始時刻を読めない）、同じ work item に記録済み | stderr の理由を読む。木が動いたなら、今の HEAD（コミット済み）で verify を流し直してから、その run を記録する |

## エラーハンドリング表の個別の行

| env-clean だけが FAIL（exit 20） | `capture --prompts` と違反項目の時刻で帰属を判定（複数の worktree に同じ項目が出ると `wait-verify.mjs` と `run-log.mjs status` が外部要因の候補と出す）。ワーカー起因でなければ合格扱いにし、根拠を PR と summary に書く（3-4） |
| 再指示の後の検証で scope が SKIP（`was not attached to it`）／env-clean が `no baseline snapshot exists for this run` | task に紐づいていない。`verify --task <task id>` で検証し直す（3-4） |
| 作業証跡ゼロ（exit 21） | captureでcomposer未確定・権限プロンプト・未起動を切り分け（Phase 3-4） |
| `send` / `ask` / `respond`（厳格モードを含む）・`send --reply-to` / `ask --async` が exit 33（stderr の 1 行目が `Error [TOOL_POLICY_DENIED]` か `Error [RELAY_TOOL_POLICY_DENIED]`） | ツールの利用方針による拒否（`ToolPolicyExitCode.DENIED`。#4437）。申告の無いサーバーで、エージェント・セッション・端末の無い実行から antigravity へ送ろうとした（relay は端点が antigravity）。**何も打っていない・relay も作っていない**（`--register --role` の名簿・ロール、`--contract` のタスク、`--auto-yes` も残らない）。**再指示しない・再送しない**（送り直しても同じ）。人に申告の要否を伺う（[CLI 運用ガイドの「Antigravity への送信の柵」](../user-guide/cli-operations-guide.md#antigravity-への送信の柵issue-4437)） |
| send が exit 99（`prompt not ready`） | 未送信。**待つ前に capture で画面を見て**、信頼ダイアログ / 既にプロンプト / まだ起動中で分岐する（3-1 の表）。task id は再送のたびに差し替える |
| Command Code の権限の既定が `ask`（launch-worker が exit 45） | 何も送っていない。利用者に `ask` 以外にしてもらって送り直す（docs/orchestrate/command-code.md） |
| 契約エラー（send が exit 2） | 契約の全エラーが一度に出るので、`docs/design/task-contract.md` と突き合わせて修正し再送 |
| `auto-yes --enable` が exit 33（stderr の 1 行目に `TOOL_POLICY_DENIED`） | 方針による拒否（`ToolPolicyExitCode.DENIED`。#4436）。申告の無いサーバーで antigravity の instance に Auto-Yes を入れようとした。Auto-Yes は入っておらず、何も打っていない。再実行しても同じなので繰り返さない。私たちの運用では antigravity に Auto-Yes を入れない（[team.md の「Antigravity の扱い」](./team.md#antigravity-の扱い)）。API キーまたは企業向けプランで使う人だけが、サーバーに `CM_ANTIGRAVITY_USAGE=api-key`（または `enterprise`）を設定して再起動する |

## send / ask の exit 36

契約のタスクが開いている作業木で、そのタスクのセッションではない止まったセッションを `send` / `ask` が起動しようとすると、何も起動せず、何も打たずに exit 36 で断られる（`Error [EXTRA_SESSION_REFUSED]: …`、409 `EXTRA_SESSION_REFUSED`・`sendOutcome: not_sent`）。断りの理由はタスクの id・状態・始めた日時・そのセッション・代わりの宛先（`--agent <道具> --instance <id>`）と `--allow-extra-session` を言う。`ask --headless` は `/send` を打たないので断られない（`--allow-extra-session` は無視される）。`sendOutcome: not_sent` でない 409 は 99。

受けたら: 断りの理由に書かれたタスクのセッションへ `--agent <道具> --instance <id>` で送り直す。別の止まったセッションをあえて起こすときだけ `--allow-extra-session` を付ける（`send` / `ask`。`ask --headless` は対象外）。`--contract` 付きの送信・`--allow-extra-session` 付きの送信・開いているタスクが無い作業木への送信は今までどおり通る。自動化では exit 36 を「送っていない・再送前に宛先を見直す」として扱う。

`--allow-extra-session` を付けて起こしたセッションは、基準を取った時に無かった物なら、開いているタスクの env-clean に増えたセッションと数えられ、そのタスクの検証が落ち得る。
