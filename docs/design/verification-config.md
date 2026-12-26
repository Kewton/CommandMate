# 仕様: `.commandmate/verify.yaml` v1（検証ゲート設定）

- **Issue**: [#1540](https://github.com/Kewton/CommandMate/issues/1540)（親 [#1539](https://github.com/Kewton/CommandMate/issues/1539) / Phase 0）
- **ステータス**: Accepted
- **対象 version**: `1`
- **参照実装**: `.claude/skills/cmate-verify/scripts/verify-run.sh`（= `.agents/skills/cmate-verify/...`、byte-identical）
- **テスト**: `.claude/skills/cmate-verify/scripts/tests/`（fixture ベース）＋ `tests/unit/skills/cmate-verify/`（vitest ラッパ）

本書は `.commandmate/verify.yaml` の **正準仕様**である。Phase 0 の Skill（`cmate-verify`）は
bash + awk で、Phase 1 以降の製品ローダは一般的な YAML パーサでこの仕様を実装する。
**同じ verify.yaml が両方で読めること**が本仕様の目的であり、Skill 期に書かれた設定は
製品化後もそのまま使える。

---

## 1. 全体像

```yaml
# .commandmate/verify.yaml — v1
version: 1
gates:
  - id: lint              # 必須。^[a-z0-9][a-z0-9-]{0,31}$ で一意。予約ID: work-evidence, scope, env-clean
    command: "npm run lint"   # 必須。worktree の cwd で shell 実行される
    timeoutSec: 600       # 省略時 600。範囲 1..7200
  - id: typecheck
    command: "npx tsc --noEmit"
  - id: unit
    command: "npm run test:unit"
    timeoutSec: 1800
    retryOnFail: 1     # 省略時 0。fail したら同一 tree で 1 回だけ再実行する（§10）
    flakyIsPass: false # 省略時 false。fail→pass（FLAKY）を pass 扱いにするか（§10）
  - id: e2e
    command: "npm run test:e2e"
    timeoutSec: 1800
    mutex: e2e-port    # 省略時なし。マシン全体で同名 mutex のゲートを同時に 1 つに制限（§9）
options:
  baseRef: origin/develop      # work-evidence / scope 判定の基準。省略時はリポジトリのデフォルトブランチの origin
  skipInPrimaryCheckout: true  # 省略時 true。メイン checkout（稼働サーバの cwd になり得る場所）ではコマンド系ゲートを skip
  maxLogTailBytes: 8192        # 省略時 8192
  requireCommit: false         # 省略時 false。true で work-evidence が commit を要求する（Issue #1628）
  requireEnvClean: false       # 省略時 false。true で組み込み env-clean ゲートがリポジトリ外の副作用を裁定する（Issue #1740 / #2442）
```

---

## 2. フィールド仕様

### 2.1 トップレベル

| キー | 型 | 必須 | 既定 | 制約 |
|---|---|---|---|---|
| `version` | integer | ✅ | — | `1` のみ。他の値・欠落は設定エラー |
| `gates` | list | ✅ | — | 1 件以上。0 件は設定エラー |
| `options` | map | — | 全既定値 | 未知キーは設定エラー |

未知のトップレベルキーは設定エラー。v1 は閉じた集合として扱う。

### 2.2 `gates[]`

| キー | 型 | 必須 | 既定 | 制約 |
|---|---|---|---|---|
| `id` | string | ✅ | — | `^[a-z0-9][a-z0-9-]{0,31}$`。設定内で一意。予約 ID（`work-evidence` / `scope` / `env-clean`）は使用不可 |
| `command` | string | ✅ | — | 非空。`--cwd` を作業ディレクトリとして POSIX sh (`/bin/sh -c`) で実行される |
| `timeoutSec` | integer | — | `600` | `1..7200` |
| `mutex` | string | — | （無し） | `^[A-Za-z0-9_.-]+$`、64 文字以内。マシン全体のロック名（§9） |
| `retryOnFail` | integer | — | `0` | **`0` か `1` のみ**。`1` で、コマンドが非ゼロ終了したとき同一 tree でもう 1 回だけ再実行する（§10） |
| `flakyIsPass` | boolean | — | `false` | `true` で FLAKY（fail→pass）を pass 扱いにする。**`retryOnFail: 1` を伴わない `true` は設定エラー**（§10） |

`command` は **POSIX sh** で実行される。bash 固有構文（`[[ ]]` / 配列 / `function` キーワード）は
使わないこと。必要なら `bash -c "..."` と明示的に書く。

### 2.3 `options`

| キー | 型 | 既定 | 意味 |
|---|---|---|---|
| `baseRef` | string | `refs/remotes/origin/HEAD` の指す先 | `work-evidence` の比較基準。解決できない場合は設定エラー（`--base-ref` で明示する） |
| `skipInPrimaryCheckout` | boolean | `true` | プライマリ checkout ではコマンド系ゲートを skip する |
| `maxLogTailBytes` | integer | `8192` | 失敗ゲートのログを stderr に出す際の末尾バイト数。`0..1048576`。`0` で抑止 |
| `requireCommit` | boolean | `false` | `true` で `work-evidence` が「変更が在る」ではなく **「commit が在る」** を要求する。`commits=0 uncommitted=1` は failed（run は `not_started`）。実行契約の前文は「未 commit の作業は未完了とみなされる」と宣言するのに、ゲートは未 commit の変更 1 件で `passed` を返していた（Issue #1628 D-4）。既定を false に置いたのは、このゲートの本来の問いが「judge する work が在るか」だからで、リポジトリ単位の opt-in にしてある。**委任 1 件だけに要求したい場合は実行契約の `success.requireCommit`**（Issue #1642、[task-contract.md](./task-contract.md) §2.5）。両者は **OR** で合成し、契約が本オプションを緩めることはできない |
| `requireEnvClean` | boolean | `false` | `true` で組み込み `env-clean` ゲート（Issue #1740 / #2442、[task-contract.md](./task-contract.md) §2.6）を既定ゲート集合に加える。`scope` がリポジトリ**内**の変更を裁定するのに対し、こちらは**外**（稼働中の CommandMate サーバのポート・`mcbd-*` tmux セッション・`$HOME` 直下・`~/.commandmate` 直下）を裁定する。**このフラグは判定だけでなく計測の有無も決める** — ベースラインのスナップショットは task 作成時（`POST /api/worktrees/:id/tasks` ＝ `send --contract`）に、**次の 3 つのいずれかが真のときにのみ**記録される（Issue #2442 で 3 つ目が加わった）: 本フラグ / 契約の `success.requireEnvClean` / 契約の `verify.gates` が `env-clean` を名指し。off の既定はファイルを 1 つも書かない。後から on にしても過去の task のベースラインは作れないため、そのランは **UNKNOWN**（gate `error` → run `failed`）になり、決して `passed` にはならない。**リポジトリ全体の設定であって委任専用のスイッチではない** — 自分の `commandmate verify` にも同じように効く。有効化は task 作成より前に行うこと |
| `envCleanIgnoreHomeEntries` | list\<string\> | `[]` | ワーカーの作業と結び付かない `$HOME` 直下のエントリ（例: 別ツールのドットディレクトリ）を `env-clean` の判定から外す（Issue #2890）。**`$HOME` 直下のエントリ名との完全一致のみ**（glob・正規表現は使わない）。除外は比較の段階だけに効き、task 作成時に採ったベースラインは書き換えない — 後からリストに足した名前は既存 task の再検証にも効く。`home-entries` probe の追加・削除の両方が対象で、`commandmate-entries` など他の probe には効かない。除外した項目は黙って消さず、`env-clean` のレポートに `ignored (options.envCleanIgnoreHomeEntries): <名前>` の 1 行で出す（組み込みの除外 = zsh の補完のキャッシュは別の `ignored (built-in): <名前>` の行で、この設定の行には出ない、Issue #3672）。要素は非空文字列、`/` や NUL を含まない、`.` / `..` でない、最大 32 件 |

---

## 3. 実行モデル

### 3.1 順序

1. 設定の読み込みと検証。**1 つでも違反があれば `RESULT` を出さずに exit 2**
   （不正な設定が `passed` を出すのが最悪の失敗モードのため、best-effort 解釈はしない）。
2. 組み込みゲート `work-evidence`（`--skip-work-evidence` 指定時は SKIP）。
3. `skipInPrimaryCheckout` によるプライマリ checkout 判定。
4. `gates` を **定義順に逐次実行**。

### 3.2 途中で失敗しても止まらない

**あるゲートが失敗しても残りのゲートは実行し、全結果を報告する。** 1 回の実行で全指摘を
回収できることを優先する。定義順は打ち切りの制御ではない。

ただし**順序が意味を持つ場合はある** —— 先行ゲートの副作用を後続ゲートが読むときである
（Issue #1994）。CommandMate 自身の例: `tsconfig.json` の include に `.next/types/**/*.ts`
が在るため、`npx tsc --noEmit` は前回の `next build` が生成した route 型ガードを読む。
route を rename / 削除した diff ではその生成物だけが古く残り、`typecheck` が
`.next/types/...: error TS2307` という**成果物由来の偽の赤**を出す（実測で再現）。
`next build` は `.next/types` を毎回作り直すので、`build` を `typecheck` の**前**に
宣言しておけば、typecheck が読む型は必ずそのランの tree のものになる。
**このような依存が在るときは、順序の意図をテストで固定すること**
（`tests/unit/guards/verify-build-integration-gates.test.ts`）。

### 3.3 判定

| 条件 | RESULT | exit code |
|---|---|---|
| 実行したコマンド系ゲートが全て PASS | `passed` | 0 |
| 設定エラー（不正な verify.yaml / ファイル無し / git でない cwd / 未知の `--gates` id 等） | （出力しない） | 2 |
| 1 つ以上が FAIL または TIMEOUT | `failed` | 20 |
| `work-evidence` が FAIL | `not_started` | 21 |
| 実行したコマンド系ゲートが 0 件 | `skipped` | 22 |

Issue #1540 本文は「1 つでも failed/timeout/error → `failed`」としている。参照実装が持つ
ゲート状態は `PASS` / `FAIL` / `TIMEOUT` / `SKIP` の 4 つで、本文の *error* は独立した状態を
持たない（ランナーがゲートを起動できない事象は、ゲートの非ゼロ exit code か設定エラー
（exit 2）のいずれかとして必ず観測される）。判定への寄与は本文どおり「FAIL と TIMEOUT は
`failed`」である。

`skipped` (22) も本文には無い。本文の 3 値だけでは「`skipInPrimaryCheckout` により
コマンドを 1 つも実行しなかった実行」を表現できず、`passed` と報告すれば
**何も検証していない実行が緑になる**（本仕様が最も避けたい偽の緑）。`failed` も
`not_started` も事実と異なるため、専用の値を追加した。**`skipped` を `passed` と
同一視しないこと。**

### 3.4 出力フォーマット

stdout は 1 ゲート 1 行、最終行が判定。**stdout は機械可読を保ち、ログ末尾や診断は stderr に出す。**

```
GATE work-evidence PASS commits=3 uncommitted=2
GATE lint PASS exit=0 duration=12s
GATE unit FAIL exit=1 duration=45s
RESULT failed
```

| 行 | 形式 |
|---|---|
| コマンド系ゲート | `GATE <id> PASS\|FAIL exit=<code> duration=<n>s` |
| 再実行したゲート（§10） | `GATE <id> FLAKY\|FAIL exit=<code1>,<code2> duration=<n>s,<n>s` |
| タイムアウト | `GATE <id> TIMEOUT exit=124 duration=<n>s` |
| skip | `GATE <id> SKIP reason=primary-checkout\|flag\|mutex-wait` |
| work-evidence | `GATE work-evidence PASS\|FAIL commits=<n> uncommitted=<n>` |
| 判定 | `RESULT passed\|failed\|not_started\|skipped` |

`--gates` で選択されなかったゲートは行を出さない（その実行の対象外であるため）。

**`mutex` を宣言したゲートは `waited=<n>s` を追加する**（Issue #1771、§9.3）。
`duration` に足さないことが規約である。

**`retryOnFail: 1` を宣言したゲートが実際に再実行されたときは、`exit` と `duration` が
2 値のカンマ区切りになる**（Issue #1772、§9.3 の表・§10）。再実行が起きなかったゲート
（宣言していない／1 回目で PASS した）の行は**従来どおり 1 値**である。

### 3.5 exit code は絶対にパイプで失わない

各ゲートは `sh -c "$cmd" > "$log" 2>&1` の形で実行し、`$?` を直接読む。
**出力を grep して合否を決めない。** `cmd | grep ...` は `$?` を grep のものにすり替え、
vitest が「全テスト緑」と表示しながら Unhandled Rejection で exit 1 する状況を
PASS と誤報告する（`.claude/skills/orchestrate-monitor/scripts/quality-gate.sh` と同じ規律）。

### 3.6 タイムアウト

macOS には `timeout(1)` が無い前提で実装する。参照実装は、ゲートを job control 有効
（`set -m`）でバックグラウンド起動して独立したプロセスグループに置き、監視サブシェルが
`timeoutSec` 経過後に **プロセスグループごと** SIGTERM → 猶予後 SIGKILL する。

プロセスグループ単位であることは必須である。直接の子だけを kill する実装では、
ゲートが起動した孫プロセス（`npm run` 配下の node 等）が生き残る（実測: 孤児 2 件）。

ただし **プロセスグループ ID を確認してから** signal を送ること。`kill -TERM -N` は
「ID が N のプロセスグループ」に signal を送るので、job control を有効化できず子が
独立したグループに入らなかった場合、N は単なる pid であり、たまたま同じ ID を持つ
**無関係なプロセスツリー**を巻き込む。参照実装は `ps -o pgid= -p <pid>` が pid と
一致することを確認してからグループ形式を使い、一致しなければ pid のみに送る。

### 3.7 タイムスタンプは実行を表す（Issue #1625）

`verification_gate_results` の `started_at` / `finished_at` は**ゲートの実行区間**であり、
行を書いた時刻ではない。不変条件は 1 つだけ:

```
finished_at - started_at === duration_ms   (ミリ秒単位で厳密に一致)
```

`duration_ms` は従来から正しく計測されているので、**打刻はその計測値そのものを書く**。
実装は 2 段構えである。

1. **行はゲート実行の前に開く。** `createGateResult` を spawn の前に呼ぶので、実行中は
   `status='running'` の行が観測でき、途中でプロセスが死んだときに**どのゲートで死んだか**が
   残る。#1543 の起動時 reconcile が持つ「開いたままの gate 行を error で閉じる」ループは、
   従来 create と finish が隣接していたため gate-runner 由来の行には**到達不能**だった。
2. **閉じるときに計測区間を明示的に書く。** 行を開いた時刻は「ゲートに入った」ことの仮置きで、
   実際の spawn はその数ミリ秒後になる。その差を報告区間に含めないため、`finishGateResult` は
   `executionWindow`（`startedAt` / `finishedAt`）を受け取り `started_at` を上書きする。

**実行しなかったゲート**（`skipped`、および config 読み込み失敗を run に載せる擬似ゲート
`config`）は、**判断した瞬間を指す長さ 0 の区間**（`started_at === finished_at`、
`duration_ms = 0`）とする。`started_at` は NOT NULL であり、`finished_at = NULL` は既に
「まだ閉じていない」を意味するので、NULL には「実行していない」を表現させない
（意図的な skip と孤児行が区別できなくなるほうが害が大きい）。この扱いなら上記の不変条件が
全ステータスで成立し、読む側は状態ごとの例外規則を持たなくてよい。

**過去の行は書き換えない。** #1625 以前の行は両方の打刻が実行後に打たれており復元不能だが、
UPDATE で辻褄を合わせるのは履歴の改竄である。代わりに読む側が判別できるよう、
`VerificationGateResult.timingsMeasured`（**導出値**。カラムではない）を返す。判定は上記の
不変条件そのもので、両方向に健全である — 修正後の行は構成上必ず真になり、修正前の行は
2 つの書き込みが隣接していたため区間が常に ~0 で、真になりうるのは `duration_ms` も 0 の
ときだけ＝記録時刻と実行時刻が同一の瞬間であるときだけである。`false` は
「この打刻を所要時間として読むな」を意味し、#1625 以前の行・実行中の行・再起動 reconcile で
閉じた行（終了時刻を誰も観測していない）を覆う。

`duration_ms` の計測方法は変えていない。**裁定（gate status / run status / exit code）は
timestamp を一切使っていない**ので、この変更で合否は動かない。

### 3.8 ゲートの実行環境（Issue #1994）

ゲートは**リポジトリの CI チェックの再実行**である。したがってゲートが受け継ぐべきなのは
**CI の形**であって、たまたまランナーをホストしているプロセスの形ではない。

| 変数 | 規約 | 理由 |
|---|---|---|
| `CI` | **`true` を注入する** | vitest 等は `CI` で並列度を変える。CI と違う走らせ方をするゲートは「ここでは緑、CI では赤」を作る |
| `NODE_ENV` | **継承から取り除く**（`NODE_ENV=` ではなく**不在**にする） | 下記 |
| `CM_WORKTREE_ID` / `CM_WORKTREE_INDEX` | 注入する（9.1） | 並列 worktree の資源分割 |
| それ以外 | 継承する | — |

`NODE_ENV` を落とすのは、**ゲートを起動するのがサーバプロセスだから**である。CommandMate の
サーバは自分の `NODE_ENV` を持つ（`commandmate start` なら `production`、
`commandmate start --dev` と `npm run dev` なら `development`）。フレームワークのビルドを
呼ぶゲートはそれを読む。実測（CommandMate、Next.js 15）: `npm run build` は
**NODE_ENV 未設定なら exit 0、`NODE_ENV=development` なら exit 1** で、`/404` `/500` `/offline`
の prerender が `<Html> should not be imported outside of pages/_document` で落ちる。
継承したままだと、**オペレータがサーバを `--dev` で起動していたというだけで、
全ワーカーの build ゲートが毎回赤になる** —— ホストについての裁定を diff についての裁定の
顔で報告することになる。GitHub Actions は `NODE_ENV` を設定しないので、**落とすことが
CI と一致させることである**。NODE_ENV が要るコマンドは自分で宣言すればよい
（`NODE_ENV=test vitest run` / `NODE_ENV=production next build`）。

**現状のランナー間差分（parity ギャップ）。** この規約を実装しているのは CommandMate 本体
（`gate-runner.ts` の `gateProcessEnv()`）だけである。

| ランナー | `CI=true` | `NODE_ENV` 除去 |
|---|---|---|
| CommandMate 本体 | ✅ | ✅ #1994 |
| standalone（`verify-run.sh`） | ❌ | ❌ |

**この差はゲートの走らせ方そのものを変える。** 例: `npm run test:integration` は
本体経由なら直列（実測 49.9-50.3s）、standalone 経由なら並列（同 10.2-12.0s）で、
後者だけが負荷で per-test の 5000ms timeout を踏む（9.6 の表）。宣言側でこの差を
吸収する必要がある間は、影響を受けるゲートに `mutex` を付けるのが確実である。

---

## 4. 組み込みゲート `work-evidence`

コマンド系ゲートより先に実行される、**そもそも作業が行われたか**の判定。

- PASS 条件: `merge-base(baseRef, HEAD)` から HEAD までのコミット数 > 0、
  **または** `git status --porcelain -z -uall` の非契約エントリ数 > 0
- 両方 0 → 実行全体を `not_started`（exit 21）とし、**コマンド系ゲートは 1 つも実行しない**

変更が 1 バイトも無いリポジトリでは lint も typecheck も当然通るので、このガードが無いと
「未起動のセッション」が「全ゲート PASS」として報告される。`--skip-work-evidence` で
明示的に無効化できる（その場合 `GATE work-evidence SKIP reason=flag` を出す）。

### 4.1 実行契約は作業証跡から除外する（Issue #1580 / #1651）

`.commandmate/tasks/` 配下は実行契約で、**オーケストレーターの証跡であってエージェントの
証跡ではない**。委任直後の worktree（契約ファイルが 1 件置かれただけの状態）が「作業済み」に
見えると exit 21 の検出が無意味になるため、**両実装とも両方のカウンタから除外する**。

| カウンタ | コマンド |
|---|---|
| commits | `git rev-list <base>..HEAD -- ':(top)' ':(exclude,top).commandmate/tasks/'` で SHA の一覧を取り、orchestrate 6-4 の module-reference 一本化のコミット（`scope-gate.ts` の `collectBranchCommitChanges` が `fold` と判定したもの。scope ゲートの除外と同じ規則、#3588・#3633）を差し引いた数。差し引いた数は log に `(N orchestrator fold commit(s) excluded)` と出る |
| uncommitted | `git status --porcelain -z --untracked-files=all` を**エントリ単位**で解析し、全パスが契約ファイルのエントリを数えない |

- `:(top)` を明示するのは、除外だけの pathspec にしないためと、両パターンを cwd ではなく
  リポジトリルートに固定するため。**契約だけを載せた setup commit は 1 コミット分の作業として
  数えない。** 副作用として、**ファイルを 1 つも変更しない commit（`--allow-empty`）も
  数えない**（pathspec 指定時の履歴単純化）
- `-z` / `-uall` は必須。人間向けフォーマットは空白を含むパスを C クォートし、rename を
  ` -> ` で連結し、既定の untracked モードは新規の `.commandmate/tasks/` を
  `?? .commandmate/` の 1 エントリに畳む — いずれもパスでないものを判定に渡す
- **エントリ内のいずれかのパスが契約ファイルでなければ**作業として数える。契約を実作業へ
  rename した場合（逆向きも）を取りこぼさないため
- **`.commandmate/verify.yaml` は除外しない。** 契約は送信時にスナップショットされるが
  verify.yaml は毎ラン読み直すため、ゲートを弱める改竄を検出できる状態を残す
- 参照実装（bash）の commits は `git rev-list --count`（上の pathspec）のままで、一本化のコミットを差し引かない（TS 実装との差。一本化だけのブランチは参照実装では作業証跡 1 件になる）
- 参照実装（bash）は契約ファイルを**開かない**。パス名だけを見るので、§7 の
  「実行契約を読まない」は成立したままである

`options.requireCommit: true` のときは PASS 条件が **コミット数 > 0 のみ**になり、
未 commit の変更は作業証跡として数えない（§2.3 / §7.1）。ゲート行には
`requireCommit=true` が付く（false のときは付かないので、既定の出力は不変）。
`--skip-work-evidence` はゲートごと飛ばすので requireCommit も効かない
— このフラグはゲートを**弱める**のではなく**止める**ものである。

予約 ID `scope` は、スコープ逸脱・未達検証の組み込みゲート用に確保してあり、v1 では未実装。
ユーザー定義ゲートの ID としては使用できない。

---

## 5. プライマリ checkout での skip

`options.skipInPrimaryCheckout`（既定 `true`）が有効なとき、プライマリ checkout では
コマンド系ゲートを実行せず `RESULT skipped`（exit 22）とする。

プライマリ checkout は稼働中の開発サーバの cwd になっていることがあり、その足元で
build / test を回すと配信中のビルド成果物を壊す。

**判定方法は 2 ランナーで異なる。どちらも「守りたいもの」は同じだが、使える材料が違う。**

| ランナー | 判定 | 意味 |
|---|---|---|
| standalone（`verify-run.sh`） | `git rev-parse --git-dir` と `--git-common-dir` が同じディレクトリを指すか（linked worktree は前者が `<common>/worktrees/<name>` になる） | 「そのリポジトリのメイン checkout か」 |
| CommandMate 本体（`gate-runner.ts`） | `realpath(worktreePath) === realpath(process.cwd())` | 「**このサーバプロセスが動いているディレクトリ**か」 |

standalone はサーバを知らないのでメイン checkout を代理指標にしている。本体は危険の
定義そのもの（＝ 配信しているプロセスの足元）を直接見ている。**本体側の定義を
「メイン checkout も skip」に広げてはならない** —— サーバとは別のリポジトリを
そのメイン checkout で開発しているケース（CommandMate が実際にそう使われている）で
全ゲートが skip ＝ exit 22 になり、何も検証していないランが返るようになる。

代わりに残る限界を明示しておく: **同じマシンで 2 台目のサーバが別 checkout を配信している
場合、本体側の判定はその checkout を守らない。** ビルド系ゲートを宣言するリポジトリは、
この点を運用で担保すること（Issue #1994）。

両者は実パスに正規化してから比較する（standalone は `pwd -P`、本体は `realpathSync`）。
macOS の `$TMPDIR` は `/var -> /private/var` シンボリックリンク配下にあり、論理パスと
実パスを比較するとどの checkout も linked と判定され、このガードが黙って無効化される。

**実機確認（Issue #1994、2026-08-23）。** 隔離サーバ（cwd ＝ 登録済み worktree `repo`、
ポート 3994、隔離 DB / HOME / `CM_VERIFY_LOCK_ROOT`）で、ステータス文字列ではなく
**副作用**で確かめた。`touch .cm-1994-sentinel` だけを実行する使い捨てゲートを宣言し:

| ラン | 結果 | sentinel ファイル |
|---|---|---|
| `verify repo --gates sentinel`（＝ サーバの cwd） | `GATE sentinel SKIP (skipped: worktreePath is the server process working directory ...)` / `RESULT error` / exit 99 | **作られない** |
| `verify alpha --gates sentinel`（linked、陽性対照） | `GATE sentinel PASS (exit=0)` / `RESULT passed` / exit 0 | 作られる |
| `verify repo --gates build,build-cli,build-server` | 3 本とも SKIP / `RESULT error` | `.next/BUILD_ID` は前後とも**存在しない** |
| `verify alpha --gates build,build-cli,build-server`（陽性対照） | build-cli PASS 0.9s / build-server PASS 2.1s / build 実行 32.6s | `.next/BUILD_ID` が作られる |

ガードはゲート単位ではなくループ手前の boolean 1 個なので、1 本で示せれば全ゲートに効く。

> **綴りの差**: 3.3 は「コマンド系ゲートが 0 件 ＝ `skipped` ＝ exit 22」とするが、
> 製品ランナーには `skipped` という run status が無く、`skipped` のゲートが 1 つでも
> あれば run は `error` ＝ **exit 99** になる（`aggregateRunStatus`）。**どちらも
> `passed` を返さない**という肝心の性質は同じで、差は綴りだけである。呼び出し側は
> 20（不合格）と 21（未着手）以外を「裁定を得られなかった」として扱えばよい。

---

## 6. bash サブセット制約

Phase 0 の `verify-run.sh` は awk / sed でパースするため、YAML のサブセットのみを受け付ける。

| 規則 | 内容 |
|---|---|
| インデント | 2 スペース固定。タブは拒否。2 の倍数でない字下げは拒否 |
| 値 | 1 行スカラーのみ |
| アンカー / エイリアス | `&` `*` で始まる値は拒否 |
| 複数行文字列 | `|` `>`（`|-` 等の修飾つきを含む）は拒否 |
| フロースタイル | `[...]` `{...}` で始まる値は拒否 |
| コメント | 行頭（インデント可）の `#` のみ。行内コメントは値の一部として扱う |
| クォート | 値全体が `"..."` または `'...'` で囲まれていれば外側のクォートのみ除去 |
| キーと値の分割 | 行内の**最初のコロン**で分割。値の中のコロンはそのまま書ける |

**制約に反する verify.yaml は best-effort で解釈せず設定エラー（exit 2）として拒否する。**
一部を黙って読み飛ばすと「設定したつもりのゲートが走っていないのに `passed`」になる。

Phase 1 の製品ローダは一般的な YAML パーサを使うため上記より広い入力を受け付けうるが、
**この形式で書いておけば両方で読める**。製品ローダ側は、上記サブセットを満たす文書を
本仕様と同じ意味に解釈しなければならない。

---

## 7. CLI（Phase 0 参照実装）

```
verify-run.sh [--config <path>] [--cwd <worktree-path>] [--base-ref <ref>]
              [--gates id1,id2] [--skip-work-evidence]
```

| オプション | 既定 | 意味 |
|---|---|---|
| `--config` | `<cwd>/.commandmate/verify.yaml` | 設定ファイル |
| `--cwd` | カレントディレクトリ | ゲートを実行する worktree。git リポジトリでなければ設定エラー |
| `--base-ref` | `options.baseRef` → `origin/HEAD` | `options.baseRef` より優先 |
| `--gates` | 全ゲート | 実行するゲートの絞り込み（カンマ区切り）。**存在しない id は設定エラー**（黙って 0 件実行→`passed` を防ぐ） |
| `--skip-work-evidence` | 無効 | `work-evidence` を SKIP する |

### 7.1 `options.requireCommit` の適用範囲（Issue #1639）

Phase 0 参照実装は `options.requireCommit` に対応している（未対応だった時期は、
awk パーサの閉じたキー集合に引っかかって **exit 2 の設定エラー**になっていた。
黙って無視してはいなかったが、設定を書いたリポジトリでは bash 版が一切走らなかった）。
`true` のとき `commits=0` は FAIL で `RESULT not_started` / exit 21、ゲート行に
`requireCommit=true` が付き、理由は stderr に出る。

**参照実装は実行契約を読まない。** 実行契約の `success.requireCommit`
（[task-contract.md](./task-contract.md) §2.5 / Issue #1642）は製品実装だけが見る。
シェルから起動したランはどの委任にも紐付いていないため、スタンドアロンランナーが
見るのは `options.requireCommit` だけである。**両方のランナーで効かせたい要求は
verify.yaml に書く** — 2 実装が共に読む唯一のファイルだからである。

2 実装の一致は `tests/unit/skills/cmate-verify/require-commit-conformance.test.ts` が
同一の git サンドボックスに両方を当てて固定している。**Issue #1651 で既知の差分は 2 件とも
解消し、pin は「一致する」側へ書き換えた**:

| 旧・差分 | 解消 |
|---|---|
| 契約ファイルの除外（Issue #1580） | bash 版は `.commandmate/tasks/` を除外せず、契約ファイルだけが変更された worktree で判定が食い違っていた（bash が PASS、TS が not_started ＝ **bash が緩い向き**で requireCommit と同種の欠陥）。#1651 で §4.1 を移植し一致 |
| 未追跡ディレクトリの数え方 | TS は `-uall` でファイル単位、bash は既定の porcelain でディレクトリ 1 エントリ（**数字だけが違い判定は一致していた**）。#1651 が除外の解析に `-z -uall` を導入した副産物として一致 |

同テストは verdict だけでなく `commits=N uncommitted=N` を**数値として**突き合わせる。
2 件目は両方 > 0 のまま数字だけがズレる差分で、verdict の比較では見えないためである。

---

## 8. Phase 1 実装時の申し送り

- `version` は fail closed。`2` 以上・欠落・型不一致はすべて拒否し、best-effort parse はしない。
- 未知キー（トップレベル / gate / options）は拒否する。v1 は閉じた集合。
- 実行順・「失敗しても継続」・判定表（§3.3）・出力フォーマット（§3.4）は互換性の対象。
  RESULT 値と exit code は API とみなす。
- `work-evidence` / `scope` の予約は維持する。`scope` を実装するときは本書の §4 を更新する。
- タイムアウトはプロセスグループ単位で kill する（§3.6）。Node で実装する場合は
  `child_process.spawn(..., { detached: true })` ＋ `process.kill(-pid, ...)` が対応物。

---

## 9. 並列 worktree と共有資源（Issue #1771）

v1 のゲートはコマンドと timeout しか宣言できず、「このゲートはマシン上で同時に 1 つしか
走れない」（固定ポート・ローカル DB・エミュレータ等の共有資源）を表現できなかった。
並列 worktree で同じゲートが重なると後発が資源衝突で即 fail し、記録には
`GATE e2e FAIL exit=1` としか残らない — **変更の欠陥と環境の衝突が区別できない。**

実測（BorderFreeKidsMap、2026-08-19）: planner が 9 wave を計算したのに、e2e ゲートが
60303 番ポートを専有するため 16 回の直列 dispatch に手で開き直した。wave 化が一度も使われなかった。

対処は 2 段構えで、**優先されるのは 9.1 の env 注入**である。9.2 の `mutex` は偽の赤を
消すが検証は直列のままなので、資源を worktree ごとに分けられるならそちらを先に使う。

### 9.1 `CM_WORKTREE_INDEX` / `CM_WORKTREE_ID`（env 注入）

すべてのコマンド系ゲートは、以下の環境変数つきで実行される（組み込みゲートには無い —
どれも外部コマンドを起動しないため）。

| 変数 | 値 | 用途 |
|---|---|---|
| `CM_WORKTREE_ID` | worktree ID（`worktrees.id`） | コンテナ名・DB 名・ログディレクトリなど、数値で表せないもの |
| `CM_WORKTREE_INDEX` | `0..1023` の整数 | ポート等の数値資源。`E2E_PORT=$((60400+CM_WORKTREE_INDEX))` |

```yaml
gates:
  - id: e2e
    command: "sh -c 'E2E_PORT=$((60400+CM_WORKTREE_INDEX)) npm run test:e2e'"
    timeoutSec: 1800
```

これが**衝突そのものを無くす**唯一の手段であり、並列度を保てるのはこちらだけである。

**実機で確認済み（Issue #1871、2026-08-21）。** 2 つの linked worktree で e2e ゲートを同時に
走らせ、導出ポート（3219 / 3220）では両方 PASS、同じ実験をポート固定で行うと後発が
`Port 3177 is already in use` で `GATE e2e-fixed FAIL (exit=1)` になることを、実 exit code と
実 LISTEN ポートつきで記録した。同じ機会に `mutex` の直列化と `waited=`（`duration` に
足されないこと）も確認している。表と再現手順は
[docs/qa/1871-parallel-e2e-port-collision.md](../qa/1871-parallel-e2e-port-collision.md)。

CommandMate 自身は導出を**ゲートのコマンドではなく `playwright.config.ts` 側**に置いている
（`tests/e2e/fixtures/e2e-port.ts`）。verify 経由でなくても効くこと、シェル算術が不正値を
黙って 0 に潰す（＝全 worktree が同一ポートに戻る）のを型のある場所で弾けることが理由である。

**採番は CommandMate 由来ではない。** Issue #1771 本文は「サーバが worktree を採番している」
としていたが、実測ではしていない: `worktrees.id` はディレクトリ basename 由来の TEXT 主キー
（`src/lib/git/worktree-id.ts:73`）で、順序列も作成時刻も列に無く
（`src/lib/db/migrations/v01-v05-initial-schema.ts:104`）、唯一の並び順は
`updated_at DESC`（`src/lib/db/worktree-db.ts:113`）＝エージェントが発言するたびに入れ替わる。
そこで番号は**この機能が自分で払い出す**。満たすべき性質を代替案とともに明示する。

| 性質 | 実現方法 |
|---|---|
| 同じ worktree なら同じ番号 | 払い出しをディスクに永続化する（プロセス再起動・DB リセットを跨いで不変） |
| 同時に走る 2 worktree が同じ番号にならない | 枠の確保が `O_EXCL` のファイル作成＝アトミック。競合した側は必ず次の枠へ進む |

- **レジストリ**: `~/.commandmate/worktree-index/<n>` は、枠 `n` を保有する worktree ID を
  1 行で持つファイル。**両ランナーが従う規約**であり、standalone 側は
  `set -C; printf '%s\n' "$id" > "$root/$n"`（noclobber）で同じ意味を実装できる。
- 環境変数 `CM_VERIFY_WORKTREE_INDEX_ROOT` でルートを差し替えられる（テスト・隔離 CI 用）。
  **unit スイートは `tests/setup.ts` でこれを `tmpdir()` 配下に固定している**（Issue #1873）。
  `executeRun` は `root` 無しで `resolveWorktreeIndex` を呼ぶため、差し替えないと `wt-*` フィクスチャが
  開発者マシンの共有レジストリに枠を取り、**枠は解放されない**ので実在 worktree の番号を食い潰す
  （実測で 45 件中 40 件が幻の `wt-*` になっていた）。個別テストの `vi.stubEnv` / `{ root }` 明示は
  この固定より優先される。
- **worktree を削除しても枠は解放しない。** 再利用すると、生きている worktree の番号が
  動き、削除された側のサーバがまだ握っているポートに載る可能性がある。
- **ハッシュは採用しなかった**（Issue 本文の代替案）。同じ番号になる性質は満たすが、
  30 worktree × 1024 枠で衝突確率は約 35% であり、衝突こそがこの機能で消したいものである。
  レジストリが**書けない**マシンだけ `sha256(worktreeId) mod 1024` にフォールバックする
  （変数が未設定だと `$((60400+CM_WORKTREE_INDEX))` が全 worktree で 60400 に潰れるため、
  値は必ず渡す）。

### 9.2 `mutex: <name>` — マシン全体のロック

資源を worktree ごとに分けられない場合に、同名 `mutex` を宣言したゲートを
**マシン全体で同時に 1 つ**に制限する。

```yaml
gates:
  - id: e2e
    command: "npm run test:e2e"
    timeoutSec: 1800
    mutex: e2e-port
```

**ロックを取る全実装が従う規約**（一致していなければ排他にならない。同じマシンで CommandMate の
runner・standalone runner・`/orchestrate` の precheck と merge-pr が同じ資源に触れる。実装は 9.2.1 の表）:

| 項目 | 規約 |
|---|---|
| パス | `~/.commandmate/locks/<name>.lock` |
| 方式 | **`mkdir` によるアトミックな作成**。macOS に `flock(1)` が無いため、移植可能な方式を採る |
| 保有者記録 | ロックディレクトリ内の `owner` ファイル。JSON `{"pid":N,"host":"…","token":"…","acquiredAt":ms}`。verify-run.sh は mutex 付きのゲートの起動時に、`owner` を `pgid`（ゲートのプロセスグループ G）付き・**新しい token**（`<T0>-g<G>`）で tmp＋`mv` により書き直し、読み直して確かめてから子に合図を出す（書き直せなければゲートを始めない）。同じ token のまま中身を変えないのは、書き直しの前の記録で死を判定した回収者が、書き直した記録を消さないため（退かした記録の token が違えば戻す）（#4288、`verify-lock-holder-group-4288.md` §2.2〜§2.3） |
| 待ち | ロックが空くまでポーリング（既定 250ms 間隔）。待ち時間の上限は**そのゲートの `mutexWaitSec`、無ければ `timeoutSec`**（#4162） |
| 札（#4277） | 待つ側は先に `<root>/<name>.queue/<12 桁の連番>` の札を取る。中身 `{"pid","host","token","createdAt","deadline","pgid"?}` を書いた一時ファイルを `link(2)` で「最大の番号 + 1」へ公開し（在れば EEXIST でやり直す）、公開後に自分より大きい番号があれば取り下げて取り直す。**札の無いまま `mkdir` しない** |
| 待ちの順（#4277） | **生きている札の先頭の持ち主だけ**が `mkdir` を試す。取れたら自分の札を `{"done":true}` にし、最大の番号より小さい `done` の札を消す（最大の番号は消さない）。期限（`deadline`）を過ぎた待ち手は `mkdir` を試さず札を `done` にして返る |
| 札を外してよい条件 | 同じ host で pid が ESRCH（`pgid` があればグループも空）、同じ host で pid が再利用されている（`ps -o etime=` の起動時刻が札の `createdAt` より 2 秒以上新しい）、`deadline` から同じ host は 60 秒・他 host は 600 秒を過ぎた、のどれか。年齢だけでは外さない。読めない札は外さない |
| 解放 | `owner` の `token` が自分のものであるときだけディレクトリを削除する。**1 つの取得の解放は 1 回だけ**で、2 回目は何もしない（#4277。古い handle が次の保有者のロックを動かさない）。verify-run.sh は全ての解放の経路（通常の終了・timeout・取消し・EXIT trap）で、ゲートのグループ G が空（ESRCH）になってから解放し、`owner` の `pgid` のグループに人が居る（EPERM を含む）間は消さない（#4288 §2.5） |
| 死んだ保有者 | `host` が自ホストと一致し、かつ `pid` が存在しない（`kill(pid,0)` が ESRCH）、`pgid` があればそのグループにも 1 つも残っていない（`kill(-pgid,0)` が ESRCH）ときのみ、**列の先頭の待ち手が**回収してよい。回収はロックを `<name>.lock.gone-<token>` へ `rename` で退かしてから中身を読み、死んだと判定した token のときだけ消す（違えば元へ戻す）。戻せずに残った `<name>.lock.gone-<token>-<serial>`（接尾に `.`・`_` を含まない退避名の形のものだけ。別の mutex `a.lock.gone-b` は読まない）は、記録が生きている・読めない間は**保有中**と読んで `mkdir` しない。列の先頭が戻すか、記録が死んでから消し、途中で止まった戻し（空の `<lock>`）は完了・回収する（#4288 §2.7）。**他ホストの pid では判断しない**（共有 home で 2 台が同時実行しうる） |
| 観測の 3 値（#4288） | 取得・回収・解放の判断に使う全ての観測（`kill -0`・`owner` の読み・一覧・`mkdir`・`rename`）は「生きている／いない／不明」の 3 値を返す関数を通す（bash `lock_obs_*`、TS・同期 JS `makeObserver`）。「いない」は観測が成功して否定の証拠を返したとき（ESRCH・ENOENT・成功した一覧）だけで、EPERM・EACCES・EIO・一覧の失敗は**不明**。不明のときは取らない・消さない・解放しない。待ちは予算で終わり、何が不明だったか（観測点・パス・errno）を出す（bash は stderr の `machine-lock-unknown`、TS・同期 JS は戻り値の `unknown`。製品のランナーの `mutex-wait` の `logTail` と precheck の `held` の行にも `unknown point=… path=… errno=…` を出す）。保有者の判定は `owner` の 1 回の読みから（欄を読み直さない）。観測の関数の内側の段（欄の取り出し・pgid の数値の検査）の失敗も不明（取り出しの失敗は `EUNKNOWN`、`pgid` の鍵が在って値が 0 以上の整数でなければ `EINVAL`）で、`pgid` の鍵の無い旧い `owner` だけが pid だけで判定される。途中で止まった戻しの空の `<lock>` の `rmdir` の失敗も `point=reclaim-rmdir`・パス・errno を出す。bash の `kill -0` の文面は `LC_ALL=C` で読む。`held by` は `owner` に `pgid` があれば `(pgid G)` を添える。最初の `owner` を書けなければ `<lock>` を `rmdir` で戻し、取れなかったことにする。観測点の一覧は `verify-lock-holder-group-4288.md` §2.8 |
| 名前 | `^[A-Za-z0-9_.-]+$` / 64 文字以内。ゲート ID ではなく**資源**の名前なので、別リポジトリのゲート同士が `port.60303` のような名前で排他し合ってよい |
| run-lock・supervisor.lock の土台（#4288 の 2 番 PR1a） | 同じ規約に、**既定で働かない**オプションと操作を足した（gate-runner・precheck・merge-pr・verify-run.sh のゲートはどれも使わない。[lock-reservation-rest-4288.md](./lock-reservation-rest-4288.md) §1.6）。オプション（同期 JS `acquireMachineLockSync`、bash は `scripts/lib/machine-lock.sh` で読み込んだ節の変数）: `lockPath`／`lock_acquire_path <lock> <queue> <budget>`（パスで渡す。札の列は `${lock%.lock}.queue`、退避は `<lock>.gone-*`）・`ownerCodec`／`LOCK_OWNER_CODEC`＋`lock_parse_owner_text`・`lock_format_owner`（owner の書式。読み込み口は `key=value` の行で `host=`・`pgid=` を足す）・`ownerlessGraceMs`／`LOCK_OWNERLESS_GRACE_MS`（owner の無い空の `<lock>` を、列の先頭だけがこの ms より古ければ `rmdir` する）・`token`／`LOCK_WANT_TOKEN`・`ownerPid`／`LOCK_OWNER_PID`（owner に書く pid。札の pid は自分）・`hooks.kill`（`process.kill` の代わり。分類は同じ 3 値）。操作: 引渡し `handOff(pid, pgid)`／`lock_hand_off`（同じ取得の中で owner を新しい token `<T0>-g<G>` の pid・pgid に tmp＋`mv`→読み直し）、持ち主でない者の解放 `releaseAsHead`／`lock_release_as_head`（札の先頭になってから、渡された token で保有者が死んでいるときだけ消す）、回収だけ `recoverIfDead`／`lock_recover_only`（先頭で回収し、`mkdir` はしない）、子の待ち `lock_child_wait`（合図まで実作業を始めない）、持ち主自身の解放 `lock_release_held`／handle の `release`（1 回きり・missing／壊れた記録では消さない。直接消すのは記録の pid が呼び手自身で、グループがあればそれが空のときだけ。自分でない pid は `needs-head` で先頭の解放へ回す。[lock-reservation-rest-4288.md](./lock-reservation-rest-4288.md) D12）、supervisor.lock の `lstart`（読み込み口。`lstart=` のある記録だけ、pid の再利用を死と読む）。**全ての実装で、owner の最初の書き込みは排他作成**（`O_EXCL`／`set -C`）で、読み直して自分の token のときだけ取れたとする（EEXIST・他の記録では何も消さない） |
| マージのロックの置き場（#4277） | merge-pr のロックと `.unresolved/` は `<root>/merge/` に置く。`mutex` の名前は `/` を含めないので root 直下にしか作れず、`mutex: merge.Kewton.CommandMate.develop` と書いたゲートも別のロックになる（ゲートの回収は `.unresolved/` を書かないので、同じ場所だと書込みの途中で死んだマージの停止を消せた） |

環境変数 `CM_VERIFY_LOCK_ROOT` でルートを差し替えられる（テストは必ずこれを使うこと。
実 `~/.commandmate/locks` を使うテストは、並列 worktree の稼働中ランと排他して偽の赤を作る）。

`token` は必須である。これが無いと、pid が死んで見えたために奪われた側が、あとから解放した
ときに**次の保有者のロックを消す**（＝2 ランが同時に資源へ入る）。

**CommandMate 自身の適用は `unit` と `integration` の 2 本である（Issue #1917 / #1994）。**
9 の導入文は
「固定ポート・ローカル DB・エミュレータ」を例に挙げているが、`unit` が奪い合うのは
**固定資源ではなく CPU と実時間**であり、9.1 の env 注入で分けられる対象が無い。
並列ワーカーの `wait --verify` が同時にフル `npm run test:unit` に到達すると、
サブプロセスの exit code を検査する種類のテストが負荷で取りこぼし、**diff と無関係の赤 ＝
exit 20** になる（実測: 単独 486s / 553s は緑、同時実行の 640s だけが赤。単独再実行で緑）。
`/orchestrate` はこの exit code だけでワーカーの完了を裁定するので、**負荷で反転する
exit code は裁定ではない**。

名前を `cpu.heavy` にしたのは本節の命名規約による。mutex 名は**ゲート ID ではなく資源の
名前**なので、`unit` や `test-unit` と名付けると同じ CPU を食う**別リポジトリ**の重いスイートと
排他できない。`cpu.heavy` は「このマシンで重いスイートを走らせる枠」という資源をそのまま
名指すので、他リポジトリの `verify.yaml` が同じ名前を宣言するだけで同じ枠に入れる
（本節が `port.60303` を例にしているのと同じ形）。`cpu` 単独にしなかったのは、秒で終わる
ゲートまでこの枠を取りに来ると 9.4 の SKIP 経路（＝ exit 99、裁定不能）を安いゲートに
持ち込むことになるため。

**安いゲートには付けない。** 静的ガード 4 本（token-discipline / control-chars /
claudemd-size / route-exports。各 0.1〜0.3s）は失敗を秒で返すために存在し
（Issue #1882 / #1946）、他 worktree の 500s のスイートの後ろに並ばせるとその性質が消える。
`lint` / `typecheck` も付けない ——「2 worktree 同時でも緑のまま」が実測で確認されており、
**実在しない偽陽性を消すために 9.4 の裁定不能経路を新設する**取引になるからである。
実機記録は [docs/qa/1917-parallel-unit-mutex.md](../qa/1917-parallel-unit-mutex.md)。
`build` / `build-cli` / `build-server` も同じ側である（Issue #1994、判定基準は 9.6）。

#### 9.2.1 `mutex` が届かない範囲 — 手で回すフル `test:unit`（Issue #1985）

`mutex` のロックを取るのは次の 3 箇所**だけ**である（Issue #3909 で precheck の追加後に合わせて直した）。
4 行目の merge-pr のロックは `mutex` ではないが、同じ規約・同じ root を使う（#4277）。

| 取る場所 | いつ取るか |
|---|---|
| `gate-runner.ts` の `runGateAttempt` | `mutex` を宣言したゲートの試行ごと（CommandMate の runner） |
| `.claude/skills/cmate-verify/scripts/verify-run.sh`（＋ `.agents/...` のコピー） | 同じく試行ごと（standalone runner、同じパス規約） |
| `scripts/orchestrate/precheck.mjs`（`acquireMachineLockSync`） | `/orchestrate` 6-1-1 の `tests` の段では、名指しの本数に関わらず（ガードと docs だけでも）`cpu.heavy` を取る。`related` の段では広いときに取り、`merge-pr.mjs`・`merge-train.mjs` の中の precheck では狭いときも取る。単独の precheck に手で `--heavy-to-ci` を付けたときの狭い段は取らない（#3884 H-10・#4934） |
| `scripts/orchestrate/merge-pr.mjs`（`machine-lock-sync.mjs`） | マージの間ずっと、base ごとの `merge.<owner>.<repo>.<base>` を取る（#4277。置き場は root の下の `merge/`。`mutex` は root 直下なので、同じ名前の `mutex` でもマージのロックに届かない。owner に `pgid` と `phase`） |

札（#4277）には 4 つとも追従している: `gate-runner.ts`（`machine-lock.ts`）・`verify-run.sh`（bash。`.claude` と `.agents` はバイト一致）・
precheck・merge-pr（`machine-lock-sync.mjs`）。札を知らないのは旧版だけ（再ビルド前の本番サーバー、`commandmate-skills` の写し。移植は別途）で、
旧版と混在する間の排他は死んだ保有者が無いときに限る（docs/design/merge-queue-fair-lock-4277.md §2.4・§8）。

したがって `cpu.heavy` が保証するのは「**ゲートとして、または precheck のロックを取る段（上の表）として**起動された
重いスイートは同時に 1 本」までであって、ワーカーや開発者が手で叩く `npm run test:unit`
（`NODE_ENV=test vitest run tests/unit`）はこの枠の外側にある。

ここを機構で塞ぐ案（vitest の `globalSetup` から同じロックを取る）は**採らない**。
すでに `cpu.heavy` を保有した `unit` ゲートがそのコマンドを起動するため、ロックを 2 回取って
**ゲートが自分を待つ**。9.2 のロック規約に再入は無いので、これは設定 1 行ではなく再入プロトコルの
新設になり、その失敗は「ワーカーが完了したか」を裁定するゲートの中のデッドロックである。
待ち切れた場合も 9.4 のとおり exit 99（裁定不能）になる。

よってここは**運用規約**である: **1 台で同時に走らせてよいフル `npm run test:unit` は 2 本まで**
（`cpu.heavy` 由来の 1 本 ＋ 手で回す 1 本）。規約は破られうるので、実シェルを起動する unit
テストの時間予算（`tests/helpers/real-shell-budget.ts`）は**宣言 + 超過 1 本 ＝ 3 本**の条件で
測った最遅実測から逆算してある。実測（N=1..4 のスイープ、ガード値の導出、N=4 では
ガードでは直らない形で 4 本とも赤になること）は
[docs/qa/1985-real-shell-budget-concurrency.md](../qa/1985-real-shell-budget-concurrency.md)。

#### 9.2.2 実行枠（`MAX_CONCURRENT_VERIFICATIONS`）と取消し（Issue #3884 H-11 / N3、#3909）

CommandMate の runner は、同時に**実行**するゲートを `MAX_CONCURRENT_VERIFICATIONS`（= 2）本に
抑える。枠は「実行するゲート」の上限で、待っている run の数ではない。ゲートが `mutex` を待つ間は
枠を返し、ロックを取ったら、始まるのを待っている run より先に枠を取り直す（#3884 H-11）。

**枠の待ちはどこでも取り消せる。** mutex の後の取り直しは #3884 N3 から、run の**最初の**枠の待ちは
#3909 から、取消しで待ちの列を抜ける。以前は最初の枠の待ちだけが取り消せず、2 枠が長いゲートを
実行している間に取り消した run は、そのどちらかが終わるまで `running` のまま worktree を握り、
取消し API は `requested`（202）を返していた。今はすぐ `cancelled` で閉じ、ゲートの行は 1 本も
作らない。抜けた待ちは枠を持っていないので、空いた枠は次に待っている run へ渡る
（対照は `tests/unit/verification/gate-slot-cancel-3909.test.ts`: 2 枠が埋まった状態で取り消す陽性対照と、
取り消さなければ今までどおり枠が空いてから走る陰性対照）。`requested` が返るのは、実行中のゲートが
取消しの予算（`CANCEL_SETTLE_TIMEOUT_MS`）の間に終わり切らなかったときだけである。

### 9.3 待ち時間は duration と別に記録する

```
GATE e2e PASS exit=0 duration=190s waited=42s
```

- `duration` は**ゲート自身のコマンドが動いていた時間**。`waited` は**ロック待ちの時間**。
  混ぜると timeout の調整も advisor の入力も歪む。**`waited` を `duration` に足さないこと。**
- 待たなかった mutex ゲートも `waited=0s` を出す。「排他されていて待たなかった」と
  「mutex が無い」は別の事実であり、読む側が区別できる必要がある。
- `mutex` を宣言していないゲートの行は**従来どおり**（`waited=` は付かない）。
  この機能を使わないリポジトリの出力は 1 バイトも変わらない。

**CommandMate CLI の描画は括弧つきで、値の綴りだけが共通である**（実測: 製品 CLI は
`GATE lint PASS (exit=0, 12.3s)` 形式を #1544 から使っており、standalone runner の
空白区切りとは元から別物。`src/cli/utils/verify-runner.ts:145-150`）。
**契約はフィールド名 `waited` と単位 `s`、および「duration に足さない」ことであって、
区切り文字ではない。**

**本表が GATE 行の綴りの確定形である**（§9.2 の `waited` と §10 の FLAKY の両方を含む）。
skills 側（#223 / #224）はこの表を正として実装する。

| ランナー | 場面 | 綴り |
|---|---|---|
| standalone（`verify-run.sh`） | mutex 待ち（§9.2） | `GATE e2e PASS exit=0 duration=190s waited=42s` |
| CommandMate CLI | mutex 待ち（§9.2） | `GATE e2e PASS (exit=0, 190.0s, waited=42.3s)` |
| standalone（`verify-run.sh`） | FLAKY ＝ fail→pass（§10、Issue #1772） | `GATE unit FLAKY exit=1,0 duration=45s,44s` |
| CommandMate CLI | FLAKY ＝ fail→pass（§10、Issue #1772） | `GATE unit FLAKY (exit=1,0, 45.0s,44.0s)` |
| standalone（`verify-run.sh`） | 再実行しても fail（§10、Issue #1772） | `GATE unit FAIL exit=1,1 duration=45s,44s` |
| CommandMate CLI | 再実行しても fail（§10、Issue #1772） | `GATE unit FAIL (exit=1,1, 45.0s,44.0s)` |

**`FLAKY` は `flakyIsPass` の値で綴りが変わらない。** 裁定（RESULT と exit code）は
`flakyIsPass` が決めるが、GATE 行が名指すのは**起きた事実**である。`flakyIsPass: true` の
FLAKY を `PASS` と綴ってしまうと、この機能が可視化するために存在する唯一の事実が消える。

**再実行しても fail したゲートは `FLAKY` ではなく `FAIL`** である。再実行が 1 回目に同意した
のだから flaky ではない。`exit` / `duration` が 2 値になるのは、2 回走ったという事実のほうは
残すためである。

製品実装には `verification_gate_results` に待ち時間の列が無いため、`log_tail` の先頭に
機械可読の 1 行 `[mutex] name=<name> waited=<n.n>s lock=<path>` を置き、CLI がそれを読んで
GATE 行に載せる（`work-evidence` の `commits=`/`uncommitted=` と scope ゲートの証跡が既に
使っている経路）。行頭アンカーで照合するので、ゲート自身の出力に `waited=` が現れても
拾わない。

#### 9.3.1 待ちを 3 つに分ける `[timing]`（Issue #3884、表示と記録は #3909）

`waited=` が言うのはロックの待ちだけで、実行枠（§9.2.2）の待ちは数えない。「この run は 40 分
かかった」には、同時の run を減らす・重いゲートを減らす・スイートを速くする、の 3 つの別々の
直し方があるので、CommandMate の runner は `mutex` を持つゲートと枠を待ったゲートの `log_tail` の
**最後の行**に次を書く（どちらも待たなかったゲートには何も足さない。出力は 1 バイトも変わらない）。

```
[timing] queue=<n.n>s mutex=<n.n>s run=<n.n>s
```

`queue` は枠の待ち（run の最初の枠の待ちは最初のコマンドゲートに入る）、`mutex` はロックの待ち
（試行をまたいで合計）、`run` はコマンドそのもの ＝ `duration_ms`（再実行したゲートは両ランの合計。
待ちは今までどおり足さない）。読む側は次のとおりで、どれも**この行の無いゲートは今までの表示のまま**:

| 読む側 | 出し方 |
|---|---|
| `commandmate verify` / `wait --verify` の GATE 行 | `GATE unit PASS (exit=0, 600.0s, queue=30.0s, mutex=120.0s, run=600.0s)`。`waited=` の代わりに出す（`mutex=` が同じロックの待ち）。行の無いゲート・#3884 より前のサーバは `waited=` のまま。mutex 待ちの SKIP は理由の行（`reason=mutex-wait waited=…`）のまま |
| `verify history --json` | ゲートごとの `timing`（`{ queueSec, mutexSec, runSec }`、`verification-db.ts` の `parseGateTiming`） |
| `verify history`（人向け） | 行末に `  timing: unit(queue=30.0s mutex=120.0s run=600.0s) …`。timing を持つゲートだけを並べる |
| `/orchestrate` の run の記録 | `wait-verify.mjs` が最後の verify の run（ログの最初の `Verifying: … (run <id>)`、`runIdOf`。完了の判定と記録の `run=` も同じ run を使う）を `verify show <id> --json` で読み、ゲートごとの行を合計して `verify` の記録の `queueSec` / `mutexSec` / `runSec` に渡す。mutex 待ちの SKIP（GATE 行は理由だけ）も入り、`runSec` は行の無いゲートの duration（再実行は両ラン、exit の無い TIMEOUT も）を足す。保存された行を読むので、失敗したゲートのログ本文に出た別 run の `GATE …` / `Verifying:` は数えない。run を読めない（失敗・タイムアウト）ときは書かず、GATE 行からは作らない。どのゲートも行を持たない run にも書かない。`run-log.mjs status --json` の `stages.verify` で読める |

CLI は行末アンカーで照合する（`src/cli/utils/verify-runner.ts` の `parseTimingMarker`）。ゲート自身の
出力が途中に `[timing]` を印字しても拾わない。CLI 側の写しとサーバ側の `parseGateTiming` が同じ数を
読むことは `tests/unit/cli/utils/verify-runner-timing-3909.test.ts` が固定している。

**standalone runner（`verify-run.sh`）は `waited=` の独自形式のまま**である（#3909 で揃えなかった）。理由:

- `verify-run.sh` は commandmate-skills の `skills/cmate-verify/scripts/verify-run.sh` と
  **byte-identical** で、`.claude/skills/sync-map.json` の sha256 pin（ゲートは
  `tests/unit/skills/sync-map.test.ts`）が編集した瞬間に赤くする。挙動を変えるのは counterpart を先に
  直して逐語コピーする手順であり（§9.5、#1611 のドリフト）、CommandMate の Issue の中で片側だけを
  書き換えることはできない。
- 数の意味は既に対応している: standalone には実行枠が無い（ゲートを 1 本ずつ順に走らせる）ので
  `queue` は常に 0、`waited=` が `mutex`、`duration=` が `run` に当たる。足りないのは綴りだけである。

揃えるなら、counterpart の `verify-run.sh` で `mutex` を宣言したゲートの stderr に
`[timing] queue=0.0s mutex=<n>.0s run=<n>.0s` を `[mutex]` の行と同じ扱いで足し（stdout の GATE 行は
変えない —— 空白区切りの GATE 行を読む他リポジトリの読み手がいる）、逐語コピーと pin の更新を
1 つの PR で行う。

### 9.4 ロックが取れないまま timeout に達したとき

**TIMEOUT ではない。** コマンドは 1 度も起動していないので「長く走った」は事実ではなく、
FAIL でもない — 資源衝突と変更の欠陥が同じ顔をするのを止めるのが本 Issue の目的である。

```
GATE e2e SKIP reason=mutex-wait waited=600s
```

- ゲートは `skipped`、`exit_code` は null。
- run 全体は `error`（`skipped` は `passed` を塞ぐ、§3.3 と同じ規律）＝ CLI の exit code は
  **99（判定不能）**であり、20（不合格）ではない。20 で分岐する呼び出し側は
  「ゲートが実際に work を裁定した」と信じてよい、という既存の約束を守る。

### 9.5 両ランナーが受理すべきキー集合（parity）

この表が受理集合の正である。正準は CommandMate 本体の
`src/lib/verification/verify-config.ts`（`GATE_KEYS` / `OPTION_KEYS`）で、skills 側
（`.claude/skills/cmate-verify` と `.agents/skills/cmate-verify`、および commandmate-skills
リポジトリの実装）はこれに追随する。

| 場所 | キー | CommandMate 本体（TS） | standalone runner（awk） | advisor（JS） |
|---|---|---|---|---|
| `gates[]` | `id` / `command` / `timeoutSec` | ✅ | ✅ | ✅ |
| `gates[]` | `mutex` | ✅ #1771 | ✅ skills #223 | ✅ skills #223 |
| `gates[]` | `retryOnFail` / `flakyIsPass` | ✅ #1772 | ✅ skills #224 | ✅ skills #224 |
| `options` | `baseRef` / `skipInPrimaryCheckout` / `maxLogTailBytes` / `requireCommit` | ✅ | ✅ | ✅ |
| `options` | `requireEnvClean` | ✅ #1740 | ✅ skills PR #225 | ✅ skills PR #225 |
| `options` | `envCleanIgnoreHomeEntries` | ✅ #2890 | ✅ #2901 | ❌（別 Issue） |

**Issue #2890 でこの一致は一時的に崩れていた。** `envCleanIgnoreHomeEntries` を
CommandMate 本体だけが受理し、standalone ランナー（`.claude/skills/cmate-verify/scripts/verify-run.sh`
＋ `.agents/...` のミラー）は未知キーとして `exit 2` で拒否していた。standalone ランナーは
`env-clean` そのものを判定しないため（本表直後の `GATE env-clean SKIP reason=no-baseline` の
説明どおり）、受理した値は判定には使わず `OPT` レコードとして流すだけでよく、**Issue #2901** で
awk パーサにブロック形式・フロー形式の両方を足して解消した。commandmate-skills 側の同名ファイル
（バイト一致コピー、Kewton/commandmate-skills#270）と advisor（`verify-advisor.mjs`）の port は
別 Issue のスコープのまま — 本 PR は skills 側の移植が入り `.claude/skills/sync-map.json` の pin が
更新されてからマージする。

**2026-08-20 実測: 4 実装すべてが同じ集合を受理する（`envCleanIgnoreHomeEntries` 以前の集合について）。** 内訳は本体の TS ローダ 1 本、
バイト一致する bash ランナー 2 箇所（CommandMate の
`.claude/skills/cmate-verify/scripts/verify-run.sh` ＋ `.agents/...` のミラーと、
commandmate-skills の `skills/cmate-verify/scripts/verify-run.sh`）、そして JS の
`skills/cmate-verify-advisor/scripts/verify-advisor.mjs` である。移植は
**commandmate-skills PR #225**（`6faa33f`、Issue #223 / #224。`requireEnvClean` だけは
Issue #223 / #224 とは別に先行していたドリフトで、同 PR がまとめて解消した）が skills 側 2 実装を、
**CommandMate #1861** がその `verify-run.sh` を vendored copy へ逐語コピーして揃えた。
集合が再びずれないことは機械的に固定してある —— skills 側 2 実装の一致は
`tests/fixtures/cmate-verify-advisor/parser-parity.sh`（キー一覧の突き合わせと、実 verify.yaml
を両パーサに食わせる 2 問構成）、vendored copy と counterpart のバイト一致は
`.claude/skills/sync-map.json` の sha256 pin（ゲートは `tests/unit/skills/sync-map.test.ts`）。

**v1 は閉じた集合であり、この表に無いキーは「無視される」のではなく設定エラー（exit 2）に
なる。** 4 実装ともそう扱うので、**キーを足すときは 4 箇所すべてに揃うまで、そのキーを書いた
verify.yaml は揃っていない実装で一切走らない**。#1771 / #1772 / #1740 が実際にその状態を作って
おり（同じ verify.yaml が本体では exit 0、skills 側では `unknown gate key: mutex` 等で
exit 2）、PR #225 / #1861 で解消した。**新しいキーを足す提案は、4 実装への追随計画と
セットで出すこと。**

**導入先にインストール済みのパッケージが古ければ、依然として exit 2 になる。** これは移植の
話ではなく**版の話**である: 移植は commandmate-skills の `main`（`6faa33f`）に在るが、catalog が
配っている最新は `cmate-verify` 0.4.2 / `cmate-verify-advisor` 0.2.0 で、いずれも 2026-08-05 に
`d01ed9f` から公開された **#225 より前の版**である（PR #225 は版を上げていない）。パッケージ
経由で導入した standalone runner / advisor に 4 キーを効かせるには、#225 を含む版の release が
要る。CommandMate リポジトリ内の vendored copy（`.claude/skills/` / `.agents/skills/`）は catalog
を経由しないので、#1861 の commit 時点で既に受理する。

### 9.6 どのゲートに `mutex` を付けるかの判定基準（Issue #1994）

**基準は所要時間ではない。「負荷が変えるのは実時間だけか、裁定そのものか」**である。

| 種類 | 負荷が届く先 | 正しい対処 |
|---|---|---|
| 決定的なゲート（コンパイラ・型検査・ビルド） | 実時間だけ。裁定が反転する経路は `timeoutSec` の枯渇 ＝ TIMEOUT のみ | **`timeoutSec` の余裕**。`mutex` は 9.4 の裁定不能経路を持ち込むだけで得が無い |
| 実時間の予算を内側に持つゲート（テストランナーの per-test timeout、固定ポート、子プロセスの exit code 検査） | 裁定そのもの。外側の `timeoutSec` では届かない | **`mutex`**（分けられる資源なら 9.1 を優先） |

**実測は 3.8 の 2 モード両方で取ること。** 同じ 1 行の宣言が、`CI=true` を注入する
製品ランナー（モード A）と注入しない standalone ランナー（モード B）で別の走らせ方に
なるため、片方だけで測ると決定性の判断を誤る。

CommandMate の実測（28 コア、2026-08-23）。「5 ワーカー相当」は別 worktree 1 本が `unit`
（＝ `cpu.heavy` の保有者）、3 本が mutex 無しゲートを回す条件で、`unit` の mutex が在る以上
**並列オーケストレーションが実際に作れる最大の負荷**である（モード A で load avg 17-29、
モード B で 73-92）。「極端」は 4 worktree が同時にフル `test:unit` を回す条件（load avg
135-173）で、timeout 予算の上限を取るためだけに測った。

| ゲート | モード | 単独 | 5 ワーカー相当 | 極端 | 裁定 |
|---|---|---|---|---|---|
| `build-cli` | A | 0.8-0.9s | 0.9-1.2s | — | 6/6 PASS |
| `build-cli` | B | 0.8-0.9s | 1.1-2.0s | 4.4-11.4s | 12/12 PASS |
| `build-server` | A | 1.9s | 2.3-2.7s | — | 6/6 PASS |
| `build-server` | B | 1.9-2.0s | 2.8-4.5s | 9.6-29.5s | 11/11 PASS |
| `build` | A | warm 28.4-29.8s / cold 38.0s | 33.4-35.1s | — | 7/7 PASS |
| `build` | B | warm 29.7-29.9s / cold 37.5s | warm 57.0-71.8s | warm 152-193s / cold 215.4s | 15/15 PASS |
| `integration` | A | 49.9-50.3s | 62.4-66.4s | — | 9/9 PASS |
| `integration` | B | 10.2-12.0s | 17.3-38.9s | 29.0-67.4s | **負荷下 11 ラン中 1/11 PASS** |
| `integration`（ロック保有時） | B | — | 11.2-13.3s | — | **6/6 PASS** |

結論: `build-cli` / `build-server` / `build` は **mutex なし**（`timeoutSec` 600 / 600 / 1800）、
`integration` は **`mutex: cpu.heavy`**（`timeoutSec` 5400）。

`integration` が落ちるのは常に同じ 2 ファイル（`auto-yes-persistence.test.ts` /
`ws-auth-rejection.test.ts`）の `Test timed out in 5000ms` で、diff とは無関係である
（Issue #1985）。5000ms は vitest の内側の予算なので `timeoutSec` では直せない。
**モード A では 9/9 緑で偽の赤は観測していない。** それでも宣言するのは、1 行の宣言が
両ランナーで走る以上、**決定性が「どちらのランナーで起動したか」に依存する状態**を
残さないためである。代償はモード A の直列枠が 1 ワーカーあたり約 550s → 約 615s（+12%）。

**mutex ゲートの `timeoutSec` は 9.2 のとおりロック待ちの上限でもある。** 同じ mutex に
2 本のゲートが載ると、ワーカーは 1 ラン中に 2 回ロックを取る。N ワーカーが同時に完了した
最悪ケースの直列総量は N ×（各ゲートの遅い実測の合計）で、CommandMate では
5 ×（`unit` 640s ＋ `integration` 66s）= 3530s。3600 では余裕が 2% しか残らないため
両ゲートの `timeoutSec` を **5400**（7 ワーカーの 4942s まで飲み込む）に置いた。
**予算を割ったときの結果は 9.4 のとおり exit 99（裁定不能）であって 20 ではない** ——
つまり mutex を足したことで新たに生じうる壊れ方は「偽の赤」ではなく「裁定しない」であり、
mutex を付けなかった場合の壊れ方（負荷由来の exit 20）より厳密に良い。代償として、
本当にハングしたスイートの TIMEOUT 判定は 60 分から 90 分に延びる。

不変条件は `tests/unit/guards/verify-heavy-gate-mutex.test.ts`（どのゲートに付くか）と
`tests/unit/guards/verify-build-integration-gates.test.ts`（ゲートの宣言と順序）が固定している。

---

## 10. FLAKY — 環境・乱数由来の赤を名前のある事実にする（Issue #1772）

ランナーが持つ結果は PASS / FAIL しか無く、「この 1 件だけ赤ならまず再実行してみる」は
**人間の部族知識**だった。オーケストレーション配下では、ワーカーもオペレータも赤の原因を
自分の変更に求めて時間を焼く。

実測（Kewton/BorderFreeKidsMap、2026-08-10）: unit ゲートの禁止語検査が
`JSON.stringify(sent)` 全体への `not.toContain("fac-")` で、**乱数 UUID の `9fac-` に一致して
fail**。同一 tree で再実行したら pass（1 fail 52 pass → 53 pass）。

### 10.1 `retryOnFail: 1` — 同一 tree でもう 1 回だけ

```yaml
gates:
  - id: unit
    command: "npm run test:unit"
    timeoutSec: 1800
    retryOnFail: 1
```

- **値域は `0` か `1` のみ。** 2 以上は設定エラーである。十分な回数を回せばどんな赤も緑に
  なるので、**上限そのものがこの機能の中身**である。1 回の再実行が答えるのは
  「同一 tree で再現するか」という 1 つの問いだけで、それ以上は答えない。
- **再実行するのは `FAIL`（非ゼロ終了）だけ。** `TIMEOUT` は再実行しない（そのゲートは
  既に予算を使い切っており、2 回目は予算が最も大きいゲートの実時間をそのまま倍にする）。
  `SKIP`（mutex が空かなかった）と起動失敗はコマンドが 1 度も走っていないので、
  second opinion を求める対象の裁定が存在しない。
- 2 回目が裁定に到達しなかったとき（mutex 待ちで SKIP・TIMEOUT・起動失敗）は
  **1 回目の FAIL がそのまま立つ**。2 回目の結果を採ると、work を裁定したゲートが
  「判定不能（exit 99）」に化けて**判定が弱くなる**。
- `mutex` と併用したとき、ロックは**試行ごとに取得・解放する**。1 回目で失敗したランのために
  マシン全体の資源を 2 試行ぶん占有し続けない。

### 10.2 `flakyIsPass` — 裁定上の扱いは宣言で選ぶ

| outcome | 条件 | GATE 行 | ゲートの裁定 |
|---|---|---|---|
| FLAKY | 1 回目 fail → 2 回目 pass、`flakyIsPass` 未宣言／`false` | `FLAKY` | **fail**（RESULT `failed` / exit 20） |
| FLAKY | 1 回目 fail → 2 回目 pass、`flakyIsPass: true` | `FLAKY` | pass（RESULT `passed` / exit 0） |
| FAIL | 2 回とも fail | `FAIL` | fail |

**既定は「FLAKY は fail 扱い」＝ 再実行を宣言してもゲートは 1 bit も弱くならない。**
`retryOnFail: 1` が買うのは「何が起きたか」に名前が付くことであって、pass ではない。

**`flakyIsPass` は gate 単位**である（options 単位ではない。skills #224 はこちらを正とすること）。
理由:

1. `retryOnFail` が gate 単位である以上、対になる裁定も同じ場所に無いと、ゲート宣言 1 つを
   読んだ人が「このゲートの FLAKY はどう裁定されるのか」を別の場所を見ないと言えない。
2. リポジトリはゲートごとに事情が違う。`unit` が乱数 UUID で落ちるのはノイズだが、
   `e2e` が 1 回落ちて 1 回通るのはたいてい製品側の実レースである。options 単位は
   この 2 つを 1 つの答えに強制する。
3. options 単位だと、`retryOnFail` を宣言していないゲートに対しても書けてしまう
   ＝ **決して発火しない宣言**が正当な設定として通る。

**`flakyIsPass: true` を `retryOnFail: 1` 無しで書くのは設定エラー**である。再実行が無ければ
FLAKY は発生しないので、その宣言は「ここでは flake を許す」と読めて何も変えない。
（`flakyIsPass: false` 単独は既定を明示しただけなので通る。）

### 10.3 両ランの記録

`verification_gate_results` は 1 ゲートにつき status / exit code / duration を 1 つずつしか
持たず、**#1772 では DB マイグレーションを行わない**。そこで 2 回目の数値は #1771 の
`waited` と同じ経路 — `log_tail` の**行頭アンカー** — で運ぶ。

```
[flaky] runs=2 outcome=flaky exit=1,0 duration=45.0s,44.0s verdict=fail
--- [flaky] run 1/2: failed exit=1 duration=45.0s ---
AssertionError: expected not to contain "fac-"
--- [flaky] run 2/2: passed exit=0 duration=44.0s ---
53 passed
```

| フィールド | 意味 |
|---|---|
| `runs` | 実際に走った回数。`retryOnFail` の上限が 1 なので現状は常に 2 |
| `outcome` | `flaky`（fail→pass）／ `fail`（2 回とも fail） |
| `exit` | 各ランの exit code をラン順にカンマ区切り。シグナルで殺されたランは `n/a` |
| `duration` | 各ランの実行時間をラン順にカンマ区切り（`45.0s,44.0s`） |
| `verdict` | そのランが**実際にどう数えたか**（`pass` は `outcome=flaky` かつ `flakyIsPass: true` のときだけ）。後から読む人が当時の verify.yaml を持っていないため、再計算ではなく記録する |

- **`outcome=fail`（2 回とも fail）でもアンカーを書く。** 2 回落ちたゲートは flakiness に対する
  **反証**であり、flake advisor はその分母を必要とする。flaky 側にしか印が無いと、
  再実行したゲートが全て flaky に見える。
- **両ランのログを残す。** 片方だけにすると、この機能が答えるために存在する唯一の問い
  ＝「2 回で何が違ったのか」が記録から答えられなくなる。`maxLogTailBytes` は
  **ラン単位**に適用される（1 ゲートのコマンド 1 本ぶんの上限であり、コマンドは 2 本走った）。
- 行頭アンカーで照合するので、ゲート自身の出力に `[flaky]` と同じ語が現れても拾わない。
- 保存された列（`status` / `exit_code`）は**その裁定を出したラン**のものになる。FLAKY を
  fail と数えたなら失敗したラン、pass と数えたなら成功したラン、2 回とも fail なら後のラン。
  `status=failed` の隣に `exit=0` が並ぶ行は作らない。`duration_ms` は**両ランの和**
  （どちらもそのゲート自身のコマンドの実行時間であり、#1771 が `waited` を足さなかった
  のと同じ規律）。#1625 の `finished_at - started_at === duration_ms` は保たれる。

### 10.4 履歴に残す

FLAKY は run の記録に残り、`commandmate verify show <run-id>` と run 詳細 API
（`GET /api/verification/runs/:runId`）から読み戻せる。CLI の `--json` は
アンカーを構造化して `gates[].flaky`（`runs` / `outcome` / `exitCodes` / `durationsMs` /
`verdict`）として載せるので、flake advisor はログを再パースしなくてよい。

**`verify history` の一覧行に FLAKY は出ない。** 一覧が返すゲート要約は
`verification_gate_results` の列（status / exit_code / duration_ms）だけで構成され、
`log_tail` を含まない — 500 run ぶんのログ本体を返さないための設計であり、
FLAKY 専用の列を足すには DB マイグレーションが要る（#1772 の scope 外）。
一覧で run を絞ってから `verify show` で FLAKY を読む、が現状の経路である。

---

## 11. 起案とオンボーディング（Issue #2061）

### 11.1 なぜ起案が製品機能なのか

v1 のこの仕様は「何が通れば合格か」の書き方を決めるだけで、**書き始める導線を
持っていなかった**。棚卸し（2026-08-25）の実測では、Web の Verification ペインは
`.commandmate/verify.yaml` を**読んでおらず**、宣言が 1 件も無いリポジトリと
「宣言はあるが 1 度も走らせていない」リポジトリが**画面上で同一**だった。
未作成のまま「再検証」を押した場合の唯一の手がかりは、失敗した run の
`config` ゲートに入る英文 1 行（`.commandmate/verify.yaml not found in …`）である。

Skill `cmate-verify` の手順 1（CI 定義からの起案）と `docs/user-guide/tutorial.md` は
同じ手順を説明しているが、**製品内から到達できない**。

### 11.2 単一の起案実装

起案ロジックは `src/lib/verification/verify-draft.ts` の 1 本だけである。

| 呼び出し元 | 経路 |
|---|---|
| `commandmate verify init` | 直接 import（`src/cli/commands/verify.ts` から相対パス） |
| Web「CI から起案する」 | `POST /api/worktrees/:id/verify/config` |
| Skill `cmate-verify` 手順 1 | 同じ優先順位を散文で記述（CommandMate の無い環境向け） |

**2 実装を持たないことが要件である。** 起案結果が「どの画面から起案したか」で
変わるリポジトリは、起案機能が無いリポジトリより悪い。

`src/cli/**` は `tsconfig.cli.json` が `"paths": {}` を宣言するため `@/lib/...` を
解決できない。ドラフタが `fs` / `path` / `yaml` しか触らないのは、この 1 本を
CLI バンドルと Next のサーバ側の**両方**から読めるようにするためである。

### 11.3 走査の優先順位と拒否

1. `.github/workflows/*.yml|*.yaml` の各 job の各 step の `run:`（ファイル名昇順）
2. `package.json` の `scripts`（1 で拾えなかった正準名のみ補助的に）

**ゲートは「何度でも安全に再実行できるコマンド」に限る。** 拒否したものは
黙って捨てず、理由つきで報告する（CI が他に 8 本走らせているのに「CI はこの 4 本
しか見ていない」と読まれるため）。

| reason | 例 |
|---|---|
| `setup` | `npm ci` / `npx playwright install` |
| `network` | `npm audit` / `curl` |
| `release` | `npm publish` / `gh release` / `git push` |
| `container` | `docker …` |
| `mutating` | `npm run lint:fix` / 引数なし `prettier` |
| `long-running` | `playwright test` / `test:e2e` |
| `multi-line` | 複数行の `run:` ブロック |
| `multi-command` | クォート外に `&&` `\|` `;` `>` を含む |
| `runner-specific` | `${{ }}` / `$RUNNER_*` / `::warning` |
| `not-a-check` | `echo` / `printf` / `true` |
| `interactive` | watch モード（`vitest` を `run` なしで起動する `npm test` など） |
| `redundant` | `test:unit` / `test:integration` が既にゲートのときの `npm test` |
| `unquotable` | `"` と `'` を両方含む（§6 の 1 行スカラーに載らない） |
| `reserved-id` | 導出 id が組み込みゲート名と衝突 |

ゲート id は **step の `name:` ではなくコマンドから**導出する。step 名は
ワークフローを書いた人の散文（"Run ESLint" / "Build Next.js"）であり言語も自由だが、
`npm run lint` はどのリポジトリでも同じゲートを指す。id は契約の `verify.gates` と
`verify --gates` が綴るものなので、散文から作ってはいけない。

`npm run test:unit` は `test-unit` ではなく **`unit`** になる。本仕様・契約・
本リポジトリの verify.yaml が既にその語彙を使っている。

並び順は category（`guard` → `lint` → `typecheck` → `build` → その他 → `test`）。
失敗は打ち切られないので順序は**可読性のための選択**だが、0.3 秒のガードを
30 分のスイートの後ろに置くと「秒で失敗を返す」設計意図が消える。

### 11.4 既存ファイルは上書きしない

`--force` は**用意しない**。既存の verify.yaml はそのリポジトリ自身の判断であり、
たいていは各ゲートの根拠がコメントで併記されている。再生成はそれを推測で
置き換えて根拠を破壊する。「捨てるつもりだった」はファイルを削除することで綴る。

書き込みは `flag: 'wx'`。存在チェックは検査であって保証ではなく、CLI と Web の
ボタンが競合したときに両方が「自分が作った」と信じてはならない。

### 11.5 読み取り API

```
GET  /api/worktrees/:id/verify/config
POST /api/worktrees/:id/verify/config
```

GET は `{ exists, path, gates[], options, plannedGateIds[], error }`。

**`exists` と `error` は独立である。** ファイルが在って壊れている状態は
`exists: true` ＋ `error` であり、**200 で返す**（500 ではない）。サーバは何も
失敗していないし、「ゲートを宣言してください」と言われた操作者が 2 本目の
ファイルを書きに行くのを防ぐ。

`plannedGateIds` は**既定の全ゲート実行**が記録する id を実行順に並べたもの
（`work-evidence` → `scope` → 宣言があるときだけ `env-clean` → 宣言ゲート）。
ゲート行は各ゲートの開始時に作られるので、実行中の「3 件記録済み」は進捗であって
分母ではない。分母はここから来る。

POST は 201（起案して書いた）/ 409（既存ファイル。上書きしない）/
422（ゲートにできるコマンドが 1 件も無い。何も書かない）。

### 11.6 ペインの 4 状態

| phase | 条件 | 次の一手 |
|---|---|---|
| `unknown` | config 読み取り未着 | 何も断定しない |
| `no-config` | `exists: false` | 「CI から起案する」＋ 仕様へのリンク |
| `configured` | 宣言あり・run 0 件 | 宣言ゲート一覧＋「検証を実行」 |
| `running` | `running` の run が在る | N/M ゲート・経過時間 |
| `result` | それ以外 | 直近判定＋最新 run のゲートへ |

`unknown` は 4 状態に含まれない。**まだ訊いていないことを根拠に「このリポジトリは
ゲートを宣言していません」と描かないため**にだけ在る。ここで誤ると、既に在る
ファイルを書きに行かせることになる。

優先順位は「実行中 > 未読 > 未作成 > 未実行 > 結果」。実行中が最優先なのは、
それが**自分で変化する唯一の状態**であり、ボタンを押した人が見ている状態だからである。
過去の run が在っても `exists: false` なら `no-config` が勝つ —— その run は
ファイルが戻るまで再現できないので、次の一手は依然として「宣言する」である。
