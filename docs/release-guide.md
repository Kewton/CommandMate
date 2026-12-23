[English](./en/release-guide.md)

# リリースガイド

このドキュメントでは、CommandMateのバージョンアップとリリース手順を説明します。

## セマンティックバージョニング

本プロジェクトは[セマンティックバージョニング](https://semver.org/lang/ja/)に従います。

### バージョン形式

```
MAJOR.MINOR.PATCH
```

| 種別 | 更新タイミング | 例 |
|------|---------------|-----|
| **MAJOR** | 破壊的変更（後方互換性のない変更） | v1.0.0 → v2.0.0 |
| **MINOR** | 後方互換性のある機能追加 | v1.0.0 → v1.1.0 |
| **PATCH** | 後方互換性のあるバグ修正 | v1.0.0 → v1.0.1 |

### バージョン判断基準

| 変更内容 | バージョン種別 |
|---------|---------------|
| APIの削除・変更 | MAJOR |
| 設定ファイル形式の変更 | MAJOR |
| 環境変数名の変更（フォールバックなし） | MAJOR |
| 新機能の追加 | MINOR |
| 新APIの追加 | MINOR |
| 新しい設定オプションの追加 | MINOR |
| バグ修正 | PATCH |
| ドキュメント修正 | PATCH |
| リファクタリング（動作変更なし） | PATCH |
| 依存関係のアップデート（動作変更なし） | PATCH |

**0.x の方針（Issue #3480）**: 公開した欄・コマンド・設定の削除や破壊的な変更は **minor** を上げる（1.0.0 以降は major）。Deprecated（告知だけ）は宣言しない。CHANGELOG の節（Removed 等）は破壊的かどうかの判定に使えないため、該当する断片の 2 行目に `<!-- bump: minor -->`（または `major`）を宣言する（形式は `changelog.d/README.md`）。`/release` は Phase 1 で `node scripts/changelog-fragments.mjs bump-floor --current <現在の版> --next <次の版>` を実行し、下回る版なら中断する。

---

## リリースフロー全体像

```
develop でバージョン更新（package.json / package-lock.json / CHANGELOG.md ← changelog.d/ の断片を集約）
   ↓  chore: release vX.Y.Z
PR "release: vX.Y.Z"（develop → main）※レビュー承認必須
   ↓  squash マージ
main にタグ vX.Y.Z（annotated）
   ↓
GitHub Release 作成  ──→  publish.yml が発火 ──→ npm publish（自動・OIDC）
   ↓
main を develop へマージバック（-s ours・祖先復元）
```

### 押さえるべき3つの前提

| 前提 | 根拠 |
|---|---|
| **main へ直接 push できない** | `.git/hooks/pre-push` が `protected_branch='main'` で拒否する。PR が唯一の経路 |
| **GitHub Release の作成 = npm への公開** | `.github/workflows/publish.yml` が `release: [published]` で発火し `npm publish` する。Release 作成は公開の実行と等価 |
| **マージバックが必須** | develop → main の PR は squash されるため develop の祖先が切れる。放置すると次回 PR で幻コンフリクトが出る |

---

## リリース手順

### 事前準備

1. **`develop` を最新化**（リリースは develop 基点。main 基点ではない）

   ```bash
   git checkout develop
   git pull origin develop
   git rev-list --left-right --count develop...origin/develop   # 0  0 であること
   ```

2. **未コミットの変更がないことを確認**

   ```bash
   git status --porcelain    # 空であること
   ```

   > `git stash` は避けてください。他のエージェントが同じ作業ツリーで稼働している場合、作業内容を破損させます。

3. **品質チェックが全てパスすることを確認**

   **`commandmate verify` もここでは使えない。** `options.skipInPrimaryCheckout: true` は build だけを外すのではなく、**worktreePath がサーバプロセスの cwd と一致する場合に宣言ゲートをすべてスキップする run 単位のオプション**である（実測）: したがって develop で `verify` を叩くと**何も検証されないまま exit 99 が返る**。

   **手動で以下の 2 つを回す。`npm run build` も `npm run test:unit`（unit 全体）も含めない。**

   ```bash
   npm run lint      > /tmp/rel-lint.log 2>&1; echo "LINT=$?"
   npx tsc --noEmit  > /tmp/rel-tsc.log  2>&1; echo "TSC=$?"
   ```

   `> ファイル 2>&1; echo $?` の形を崩さないこと。`| grep` に繋ぐと exit code が grep のものに化け、失敗を成功として読む。2 つとも 0 であること。1 つでも落ちたら修正してから進む（3 回失敗で中断）。

   **unit 全体の合否は、手元ではなくリリース PR の CI で裁定する。** `ci-pr.yml` の `Unit Tests` は同じ全体を 12 分割（shard 1/12〜12/12）で流し、別マシンで走るので稼働サーバに影響しない。手元で全体を回すと同じマシンのほかの検証と負荷で食い合う。PR を作った後、3-2 で **unit の全 shard と E2E の全 shard（shard 1/3〜3/3）を含む全チェックが success** であることを確かめる。1 つでも fail・cancel・未完なら、リリースの可否は出さない（関門は弱めない。手元の lint・typecheck の合格で CI の赤を覆さない）。本ガイドでは 3-2 が [Step 5](#step-5-リリース-prdevelop--main) にあたります。

   **build の検証は CI に委ねる。** リリース PR の `ci-pr.yml` に Build ジョブがあり、別マシンで実行されるので稼働サーバに影響しない。どうしても手元で build を確認したい場合は **linked worktree を作ってそこで回す**（primary checkout では絶対に回さない）。

4. **main に未反映の変更が実際にあることを確認**

   ```bash
   git fetch origin
   git diff --stat origin/main..origin/develop
   ```

   > **注意**: `git log origin/main..origin/develop` は squash の影響で実態より遥かに多くのコミットを表示します（実差分15ファイルに対し136コミット等）。**tree 差分（`git diff`）が正**です。

5. **Vibe メトリクスを確認**（前リリースからの期間。**リリースをブロックしません**）

   ```bash
   commandmate report metrics --days <前リリースからの日数（1..90）> --json > /tmp/vibe-metrics.json 2>&1; echo $?
   ```

   > `--days` は 1..90 の整数のみで、範囲外はクランプされず **exit 2** で失敗します。呼ぶ前に丸めてください。
   > 判定は **exit code** で行います。失敗時のファイルには JSON ではなくエラー文が入るため、**パースしてから判断してはいけません**。
   > exit code が 0 以外（サーバ未稼働は **1**）なら「メトリクスなし」と明記して**スキップし、リリースは続行**します。
   > exit 0 でも `tasks.total` が 0（`successRate` が `null`）なら同じくスキップ。
   > タスク成功率・検証 pass 率・`gateFailBreakdown` 上位・人間介入回数をリリース PR 本文の
   > 「Vibe Metrics」節に貼ります。詳細は [`.claude/skills/release/SKILL.md`](../.claude/skills/release/SKILL.md) の 1-4 を参照。
   > **worktree の掃除より先に採る。** worktree を削除して `POST /api/repositories/sync` で片付けると、
   > その worktree の `tasks` / `verification_runs` の行も一緒に消えます（孤児を残さない設計。
   > `src/lib/db/migrations/v52-orphaned-worktree-children.ts`）。メトリクスはこの表を数えるので、
   > 掃除の後に採ると期間の記録が 0 件になり、取り消せません。実績を残したい run は、掃除の前に
   > `commandmate report metrics --json` をファイルへ保存しておきます。掃除を先にしてしまったら、
   > PR 本文に「掃除で記録が消えた」と書きます（「対象期間に記録なし」とだけ書かない）。

### Step 0.5: スラッシュコマンドカタログのリコンサイル

版 bump の**前**に、組み込みスラッシュコマンドのカタログを各 CLI の権威ソースから最新化します（Issue #1489 / #2026）。作業は 2 つあり、**混ぜない**でください。

- **A. カタログにコマンドを足す（機械）**: `npm run catalog:refresh -- --write` が `src/config/slash-commands-catalog.json` と `locales/{en,ja}/worktree.json` を書き換えます。ja は `[要レビュー]` 付きの仮訳なので、リリース PR の diff で必ず人手レビューします。
- **B. attestation を採り直す（人間だけ）**: `src/config/slash-commands-attestations.json` の `commands` / `version` / `observedAt` を、ソースを実際に読んで書き直します。機械にやらせない設計です。
- A だけを適用するとカタログが attestation より先に進み、`tests/unit/lib/standard-commands.test.ts` が「カタログにあるが attestation に無い」で落ちます。**これは審査ゲートであり、テストの期待を緩めないこと。**

手順のコマンドは [`/release` スキルの Phase 1.5](../.claude/skills/release/SKILL.md) が正本です。

### Step 1: バージョン決定

```bash
node -p "require('./package.json').version"
```

上記の判断基準に従って次バージョンを決定します。

### Step 2: package.json / package-lock.json の更新

```bash
npm version 0.10.1 --no-git-tag-version
```

`npm version` は package.json と package-lock.json の**2箇所（root と `packages[""]`）を同時に整合**させます。手で書き換えないでください。

`--no-git-tag-version` は必須です。これが無いと npm がタグを打ち、後段の PR フローと衝突します。

### Step 3: CHANGELOG.md の更新

各 Issue のエントリは、PR ごとに `changelog.d/<N>.md` の断片として develop に入っています（形式は [`changelog.d/README.md`](../changelog.d/README.md)）。`## [Unreleased]` は空のまま保たれているので（`tests/unit/scripts/changelog-fragments.test.ts` のガード）、**`## [X.Y.Z]` の節は手で書かず**、次の 3 手順で断片から生成します。

1. **入る内容を確認する**

   ```bash
   node scripts/changelog-fragments.mjs check; echo "CHECK=$?"   # 0 であること
   node scripts/changelog-fragments.mjs preview                    # 生成される節をそのまま表示する
   ```

   `CHECK=0` でなければ、出力に出たファイル名の断片を直してから進みます（`apply` は不正な断片が 1 つでもあると何も書かずに止まります）。`preview` の Issue 番号を、リリース PR に載せる対応 Issue と突き合わせてください。断片が無い Issue は節に載りません。

2. **節を生成する**（日付は JST）

   ```bash
   node scripts/changelog-fragments.mjs apply --version 0.10.1 --date "$(TZ=Asia/Tokyo date +%F)"; echo "APPLY=$?"
   git status --short -- CHANGELOG.md changelog.d   # CHANGELOG.md の M と、断片ごとの D だけであること
   ```

   `APPLY=0` であること。`apply` は `## [Unreleased]` の直後に `## [0.10.1] - 2026-07-17` の節を挿入し、集約した断片（`changelog.d/README.md` 以外）を削除します。`## [Unreleased]` に行が残っていると `Unreleased is not empty` で止まり、何も書き換えません。

3. **生成された節の見出しの直後に `> **Highlight**: …` を書き足す**

   ```markdown
   ## [Unreleased]

   ## [0.10.1] - 2026-07-17

   > **Highlight**: このリリースの中心を2〜4文で。何が問題で、何を変えたか。実測値があれば入れる。

   ### Added

   - **feat(scope): 要点を太字で** (#1236): 補足説明

   ### Changed

   - **fix(docs): 要点** (#1235): 補足説明

   ### Fixed

   - **fix(cli): 要点** (#1234): 補足説明

   ## [0.10.0] - 2026-07-16
   ```

規約:

- **比較リンク（`[X.Y.Z]: https://github.com/.../compare/...`）は追加しない**。`0.5.2` で止まっており、以降のリリースでは付けていません（既存の古いリンクはそのまま残す）
- Issue 番号は **`(#1234)` 形式**で、要点の `**` を閉じた直後に置く。`(Issue #1234)` は v0.9.1 以前の旧表記
- conventional prefix（`feat(scope):` / `fix(scope):` 等）を付ける
- 日付は JST 基準（上の `TZ=Asia/Tokyo date +%F`）
- 該当が無いカテゴリの見出しは書かない（`apply` は断片の無い節を出さない）

詳細は [`templates/changelog-entry.md`](../.claude/skills/release/templates/changelog-entry.md) を参照。

### Step 3a: LP の版行（website/index.html）

LP には、prereq 行の下に版行が静的に書いてあります（Issue #2552。ページ読み込み時に API は叩きません）。リリースのたびにこの 1 行を書き換えます。

```html
<p class="release-line">vX.Y.Z · released YYYY-MM-DD · N+ releases</p>
```

- 日付は Step 3 で CHANGELOG に書いた `## [X.Y.Z] - YYYY-MM-DD` の見出しから取ります（JST で書き直さない。二重管理になる）
- `N` は Release の総数です。これから作る今回の 1 本を足し、10 の位で切り捨てます（`N+` は下限の概数）
- `tests/unit/website/landing-page.test.ts` が版を `package.json` の `version` と、日付を CHANGELOG の見出しと突き合わせるので、書き換え忘れはリリース PR の CI の `Unit Tests` で落ちる（手元の unit 全体は回さない。2-3 = 本ガイドの[事前準備 3](#事前準備)）
- v0.51.0 では上げ忘れ、後追いになりました（commit 418c9d22d）

手順のコマンドは [`/release` スキルの 2-2a](../.claude/skills/release/SKILL.md) が正本です。

### Step 3b: release-notes/X.Y.Z.json の作成

アプリの「新機能と改善」ダイアログが読む、日本語と英語のリリースノートを作ります。
選ぶ項目・文の書き方・形式は [`/release` スキルの 2-2b](../.claude/skills/release/SKILL.md) が正本です。
作ったら `npx vitest run tests/unit/release-notes/release-notes-files.test.ts` で検査します。

### Step 4: コミット & push

```bash
git add package.json package-lock.json CHANGELOG.md changelog.d
git add release-notes/0.10.1.json
git commit -m "chore: release v0.10.1"
git push origin develop
```

変更が [`/release` スキルの 2-4](../.claude/skills/release/SKILL.md) に書かれたファイルだけであることを、commit の前に `git diff --cached --stat` で確認してください。

### Step 5: リリース PR（develop → main）

```bash
gh pr create --repo Kewton/CommandMate --base main --head develop \
  --title "release: v0.10.1" \
  --body-file <(...)
```

PR 本文に含める要素:

- **リリース概要**: 何のためのリリースか
- **バージョン**: `0.10.0 → 0.10.1`（patch/minor/major の別）
- **DB マイグレーション**: 有無（有る場合は `CURRENT_SCHEMA_VERSION` の遷移）
- **実差分**: `git diff --stat origin/main..origin/develop` の実数。「squash 履歴のため `main..develop` のコミット数は実態より多く表示される」旨を注記
- **対応 Issue** 一覧
- **主な変更**: Added / Changed / Fixed
- **品質チェック**結果
- **Vibe Metrics**: 事前準備 5 で取得した要約。取れなかった場合は「メトリクスなし」とその理由（サーバ未稼働／対象期間に記録なし）を 1 行で書く

CI 通過を確認します。

```bash
gh pr checks <PR番号> --repo Kewton/CommandMate --watch
```

> **main 向け PR はレビュー1名以上の承認が必須**です（[CLAUDE.md](../CLAUDE.md) のルール）。承認後に **squash** でマージします。

### Step 6: タグ作成・プッシュ

マージ後に実行します。

```bash
git fetch origin --tags
MERGE_SHA=$(gh pr view <PR番号> --repo Kewton/CommandMate --json mergeCommit -q '.mergeCommit.oid')

# main と develop の tree が一致していること（内容ドリフトが無いことの証明）
[ "$(git rev-parse origin/main^{tree})" = "$(git rev-parse origin/develop^{tree})" ] && echo "tree 一致 OK"

git tag -a "v0.10.1" "$MERGE_SHA" -m "v0.10.1"
git push origin "v0.10.1"
```

**annotated タグ（`-a`）**であること。過去のタグは全て annotated です。

### Step 7: GitHub Releases 作成 → npm publish のトリガー

リリースノートは **CHANGELOG の該当セクションを転記**します（`--generate-notes` は v0.9.1 までの形式）。

```bash
awk '/^## \[0\.10\.1\]/{f=1} /^## \[0\.10\.0\]/{f=0} f' CHANGELOG.md > /tmp/release-notes.md

gh release create "v0.10.1" --repo Kewton/CommandMate \
  --title "v0.10.1" \
  --notes-file /tmp/release-notes.md
```

> ⚠️ **この時点で `publish.yml` が発火し npm publish が始まります。** Release の作成は「npm への公開を実行する」ことと等価です。取り消しは効きません（後述）。

### Step 8: publish ワークフローの完走確認

```bash
gh run list --repo Kewton/CommandMate --workflow=publish.yml --limit 1
# status=completed conclusion=success になるまで待つ

npm view commandmate version    # 新バージョンになること
```

- **publish ジョブは main の CI を待つので長くなることがあります。** publish の中ではテストを走らせず、`Require CI to have passed on the tag commit`（`scripts/check-release-ci.mjs`）が、タグのコミット（= リリース PR のマージコミット）への main の push で走る `ci-pr.yml` の `Unit Tests` と `Build`、および `Unit Tests`・`E2E Tests` の全部の shard が success になるまで最大 45 分待ちます。main の CI がまだ走っている間、この step が `in_progress` のままでも正常です。待ちのループはこの 45 分とビルド・公開の時間を足した長さ（`publish.yml` の `timeout-minutes`）まで取ります。
- **success の後も、registry に出るまで数分かかります。** その間は `npm view commandmate version` も旧版を返します（版を指定すると E404）。失敗と読まず、ジョブのログの `+ commandmate@<版>` を確かめてから、数分おきに `npm view` を撃ち直します。待ちを 3 分程度で打ち切ると、反映の遅れを「未公開」と誤読します。
- ジョブが `cancelled` / `failure` で終わったときは、[publish ワークフローが失敗した場合](#publish-ワークフローが失敗した場合) を先に読みます（公開済みのことがあります）。

### Step 9: main を develop へマージバック（祖先復元）

**必須。** squash により main のコミットは develop の祖先ではなくなっています。放置すると次回の develop → main PR で幻コンフリクトが出ます。

```bash
git checkout develop
git pull origin develop
git merge -s ours origin/main -m "chore: merge release v0.10.1 to develop (restore ancestry)"

# tree が壊れていないことを検証（-s ours は develop の tree を保持する）
[ "$(git rev-parse origin/main^{tree})" = "$(git rev-parse develop^{tree})" ] && echo "tree 一致 OK"

git push origin develop
```

効果を確認します。

```bash
git fetch origin
git merge-base --is-ancestor origin/main origin/develop && echo "祖先切れ解消 OK"
```

**版を上げない同期の PR でも同じことが要ります。** 「develop の変更を main へ反映するだけ」の PR も squash されるので、マージしたら毎回この手順でマージバックします。忘れると、次の develop → main の PR は `gh pr view <N> --json mergeStateStatus` が `DIRTY` になってマージできません（merge-base が前のタグまで戻るため）。PR を作ったら `mergeStateStatus` を見て、`DIRTY` なら中身より先に祖先切れを疑います。PR を開いたまま上の `-s ours` を develop に push すれば `CLEAN` に戻ります（CI は走り直します）。`-s ours` の前の tree の一致の確認は省きません。一致しないときは main に固有の変更があるので、通常のマージで解決します。

---

## npm への公開について

**`npm publish` を手元で実行しないでください。**

`.github/workflows/publish.yml` が GitHub Release の `published` を契機に、npm Trusted Publishers（OIDC 認証）で `npm publish --provenance --access public` を実行します。

- ローカルには publish 用の認証がありません
- OIDC は GitHub Actions 実行時にしか成立しません
- ローカル実行では provenance（来歴証明）が付きません

ワークフローが失敗した場合も、ローカル publish で回避せず、原因を修正してください。

### ワークフローの内容

`npm ci` → `npm audit --audit-level=critical` → **タグのコミットで CI の `Unit Tests` と `Build`、および `Unit Tests`・`E2E Tests` の全部の shard が success であることの確認**（`scripts/check-release-ci.mjs`。main への push の CI が終わるまで最大 45 分待つ）→ `npm run build` → `npm run build:cli` → `npm run build:server` → パッケージサイズ確認 → `npm publish --provenance --access public`

---

## リリース後の確認

```bash
# タグ一覧の確認
git tag -l --sort=-v:refname | head -3

# GitHub Releases の確認
gh release view v0.10.1

# npm の反映確認
npm view commandmate version
npm view commandmate@0.10.1 dist --json    # サイズ・provenance

# クリーンな環境で実際に取得できるか（中立ディレクトリで実行すること）
cd $(mktemp -d) && npx --yes commandmate@latest --version
```

> `npx` の検証は**リポジトリ外の中立ディレクトリ**で行ってください。CommandMate のリポジトリ内で実行すると、npx がローカルの `bin` を解決してしまい、公開物を検証したことになりません。

> README の npm の版の表示はバッジの画像で、GitHub が外部画像をキャッシュして配るため、公開後しばらく旧版のまま見えることがあります。版の正は `npm view` の結果で、バッジの遅れは放っておけば直ります。

---

## リリースしても稼働サーバは旧版のまま（Issue #2271）

リリース手順は **primary checkout で `npm run build` を回さない**。稼働中サーバの `.next` を
作り替えると `BUILD_ID` が変わり、開いているタブの chunk が 404 になるためである
（[リリーススキル](../.claude/skills/release/SKILL.md) Phase 2-3）。

その結果、リリース直後は 3 つの「版」が食い違う。**これは正常な状態である。**

| 見えるもの | 出どころ | リリース直後の値 |
|---|---|---|
| `commandmate --version` | グローバル CLI のパッケージ | 更新していれば新版 |
| `/api/app/update-check` の `currentVersion` | package.json を実行時に読む | **新版** |
| 画面が動かしている bundle | `.next` に焼かれた `NEXT_PUBLIC_APP_VERSION` | **旧版** |

版ズレバナー（「新しいバージョンが起動しています」）はこの食い違いでは出ない。判定を担う
`resolveBundleDrift()`（`src/lib/version-checker.ts`）は package.json ではなく
`.next/required-server-files.json` に焼かれた版を読むので、**bump だけでは発火せず、再ビルドで
bundle が入れ替わったときだけ発火する**。#2271 以前は package.json と突き合わせていたため、
リリースのたびに全利用者へ消えないバナーが出ていた。

**稼働サーバを新版で動かすには、リリース完了後に別途リビルド＋再起動する**（`/rebuild` スキル）。
そのとき初めて、開いたままの古いタブにバナーが出る — これが本来の用途である。

---

## Claude Code Skillを使用したリリース

[`/release`](../.claude/skills/release/SKILL.md) スキルを使用すると、上記の手順を実行できます。

```bash
/release patch      # パッチバージョンアップ (0.10.0 → 0.10.1)
/release minor      # マイナーバージョンアップ (0.10.0 → 0.11.0)
/release major      # メジャーバージョンアップ (0.10.0 → 1.0.0)
/release 1.0.0      # 直接バージョン指定
```

スキルも PR のマージは行いません（承認が必須のため）。

---

## トラブルシューティング

### main へ push しようとして拒否された

```
❌ Error: Direct push to 'main' is not allowed.
   Please create a Pull Request instead.
```

`.git/hooks/pre-push` による正しい拒否です。**`--no-verify` で回避しないでください。** Step 5 の PR フローに戻ってください。

### タグが既に存在する場合

```bash
# エラー: fatal: tag 'v0.10.1' already exists
# 対処: 別のバージョンを指定する
```

既存タグの削除は、**npm へ publish 済みの場合は無意味**です（下記参照）。

### publish ワークフローが失敗した場合

```bash
gh run view <run-id> --repo Kewton/CommandMate --log-failed
```

原因を修正し、新しいパッチバージョンでリリースし直してください。**同一バージョン番号での再公開はできません。**

**`cancelled` / `failure` は「未公開」の証拠ではありません。** `npm publish` が registry に受理された直後にジョブが打ち切られることがあり、その場合は数分遅れて版が公開されます。再実行・タグの付け直し・Issue 化を決める前に、次を確かめます。

1. ログの最後の `npm notice` が `Publishing to …` 以降まで進んでいたら、公開済みを疑う
2. 打ち切りから 10 分ほど待ってから `npm view commandmate@<版>` を撃つ（打ち切り直後の E404 は「未公開」を意味しない）
3. 出ていたら、`npm view commandmate@<版> dist.shasum` がログの `npm notice shasum` と一致すること、`https://registry.npmjs.org/-/npm/v1/attestations/commandmate@<版>` の provenance が指す run と attempt を確かめる

公開済みなのにタグや Release を消して別のコミットに付け直すと、公開された版と同じ名前のタグが別の内容を指します。公開済みなら、そのまま Step 9 以降へ進みます。

`Require CI to have passed on the tag commit` で止まった場合は、**npm にはまだ何も出ていません**（ビルドより前の手順）。タグのコミットの CI（main への push の `ci-pr.yml`）が失敗・未完了だったということなので、`npm view commandmate version` で未公開を確かめたうえで、CI を直す（または一時的な失敗なら main の CI を再実行して success にする）→ `gh run rerun <run-id>` で publish を再実行できます。版番号を進める必要はありません。

### リリースのロールバック

> ⚠️ **npm へ publish 済みの場合、実質的にロールバックできません。**
>
> - npm は公開済みバージョンの unpublish を厳しく制限しています（72時間以内などの条件付き）
> - **一度使ったバージョン番号は、unpublish しても再利用できません**
> - **GitHub Release やタグを削除しても、npm 上のパッケージは消えません**
>
> したがって、問題が見つかった場合の正しい対処は **修正して新しいパッチバージョンをリリースする**ことです。

publish 前（Release 作成前）であれば、以下で巻き戻せます。

```bash
git tag -d v0.10.1
git push origin :refs/tags/v0.10.1
```

publish 後は、修正後に次のパッチバージョンでリリースしてください。

---

## 関連ドキュメント

- [`/release` スキル](../.claude/skills/release/SKILL.md) — 手順の自動化
- [CHANGELOGエントリテンプレート](../.claude/skills/release/templates/changelog-entry.md)
- `.github/workflows/publish.yml` — Release 契機の自動 publish（OIDC）
- `.git/hooks/pre-push` — main 直 push の拒否
- [Keep a Changelog](https://keepachangelog.com/ja/1.1.0/)
- [Semantic Versioning](https://semver.org/lang/ja/)
- [CHANGELOG.md](../CHANGELOG.md)
