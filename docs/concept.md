[English](./en/concept.md)

# CommandMate - Concept

> **From vibe coding to Vibe Engineering.**
>
> vibe coding から、Vibe Engineering へ。

CommandMate は、エンジニアリングの規律をワークフローそのものに組み込みます。
作業の前に契約を、作業の後に検証ゲートを、その全体に証跡を。
どのコーディングエージェントでも、あなたの要求を検証済みの成果物に変えられます。

このドキュメントは Vision / Mission / 中核原則 / 実装の **正本** です。
公開面（LP・README・チュートリアル・product-highlights）の文言は面ごとに書きます。
どの面でもずれてはいけない事実（数字・対応エージェントの数え方・exit code・通信の範囲）と書かないことは
[docs/design/public-messaging.md](./design/public-messaging.md) にまとめた参考資料にあります。

---

## 4 段の梯子

上から下へ、抽象から具体へ。下の段は必ず 1 つ上の段の手段になっています。

| 段 | 内容 |
|---|---|
| **Vision** | 専門的な開発知識を AI に丸投げせず、仕組みとして補完する |
| **Mission** | 誰でもベストプラクティスに沿って AI とプロダクトを作れるようにする |
| **中核原則** | どのコーディングエージェントでも、要求から検証済みの成果へ再現可能に至れること |
| **実装** | Task Contract / Issue 駆動 / Skills / 並列実行 / 独立検証 / Evidence / PR workflow |

中核原則は Mission そのものではなく、Mission を成立させるための**手段**です。
「誰でも」を成立させるには、担い手が変わっても・エージェントが変わっても
同じ結果に至れる必要があり、その条件が「再現可能」です。

---

## ループ

CommandMate は、エージェントと人の間に立って**方法論・ルール・検証基準を仕組みとして渡す**層です。
賢さを足すのではなく、賢さが空回りしないための枠を渡します。

```mermaid
flowchart LR
    A["人間の要求"] --> B["CommandMate<br/>方法論・ルール・検証基準を<br/>仕組みとして提供"]
    B --> C["Coding Agent が実行"]
    C --> D["検証された成果物"]
    D --> A
```

- **人間の要求** — Issue、あるいは一行の依頼
- **CommandMate** — 契約（やってよい範囲・完了条件）、Skill（方法論）、検証ゲート（合否基準）を渡す
- **Coding Agent** — Claude Code / Codex / Gemini CLI などが、その枠の中で実行する
- **検証された成果物** — 「エージェントがそう言った」ではなく、検証ランの exit code が返した結果

最後の矢印が重要です。検証済みの成果物は次の要求の出発点になり、
その過程で残った証跡（commit・ゲートログ・履歴）が次の判断材料になります。

---

## Vibe Engineering

> **Vibe Engineering — 作るのは AI。エンジニアリングを保証するのは、あなたの専門知識ではなく仕組み。**

vibe coding は、AI との対話で直感的に作るスタイルです。速く、楽しく、実際に動くものが出てきます。
CommandMate はこれを否定しません。**出発点として扱います。**

問題は、丸投げしたときに「本当にできているのか」を判断する材料が
チャットの履歴しか残らないことです。判断できる人には判断できる。
判断できない人には判断できない。ここで結果が人の専門知識に依存してしまいます。

**AI を賢くするのではなく、AI を使う側に必要だったソフトウェアエンジニアリング能力を仕組み化する。**

これが CommandMate の芯です。
契約を書く・検証基準を宣言する・証跡を残すという、これまで経験のある人の頭の中にあった手順を、
ファイルとコマンドとゲートに落とします。仕組みに乗れば、専門知識の有無にかかわらず同じ結果に至ります。

> **語の出典**: "vibe engineering" は Simon Willison 氏が 2025 年に提唱した語です
> （[Vibe engineering, 2025-10-07](https://simonwillison.net/2025/Oct/7/vibe-engineering/)）。
> 原文は「経験を積んだプロが、責任を持ったまま LLM で仕事を加速する」側を指しており、
> 規律を**人が持っている**ことが前提です。CommandMate はその規律を**仕組み側に置く**ため、
> 対象が「専門知識を持たない人」まで広がります。出典の記録は
> [public-messaging.md](./design/public-messaging.md) の出典節にあります。

---

## 実装と製品機能の対応

実装 7 項目は、すべて実在する機能に対応しています。続く 3 行は、それを長く・どこからでも使い続けるための機能で、これも実在します。

| 実装 | 製品機能 |
|---|---|
| **Task Contract** | `.commandmate/tasks/*.yaml` ・ `commandmate send --contract` ・ `commandmate task list` / `task show`（[設計](./design/task-contract.md)） |
| **Issue 駆動** | 公式 Catalog の Skill `cmate-issue-authoring` / `cmate-issue-refinement` / `cmate-task-contract` |
| **Skills** | 公式 Catalog からの install / update（`commandmate skill list` / `install` / `update`、[ガイド](./user-guide/skills.md)） |
| **並列実行** | worktree ごとの独立セッションと複数 CLI（claude / codex / gemini / vibe-local / opencode / copilot / antigravity / command-code / opencode-v2。opencode と opencode-v2 は OpenCode の 1.x と V2 で、1 種と数える） |
| **独立検証** | `.commandmate/verify.yaml` ・ `commandmate verify` / `wait --verify` ・ exit 0 / 20 / 21（[設計](./design/verification-config.md)） |
| **Evidence** | work-evidence / scope ゲート ・ `commandmate verify history` / `task show` ・ `commandmate report metrics` |
| **PR workflow** | Skill `cmate-orchestrate` / `cmate-acceptance-test` ・ `/create-pr` |
| **再起動をまたぐ状態** | `commandmate mem`（kind は `now` / `waiting` / `decision` / `next` / `external` / `note`、閉じる条件は `--close-when`。書けるのは mem の mode が `on` のブランチで、既定は `off`）・ `commandmate brief`（mode が `off` では何も出さず exit 50）・ 決定の反映は画面からだけ承認する promote（`screen_only`。`CLAUDE.md` / `AGENTS.md` / `.claude/` などエージェントの指示ファイルは行き先にしない） |
| **ロールの境界** | `commandmate roles`（`list` / `show` / `add` / `edit` / `rm` / `default` / `defaults`）・ `send --role`（設定はインスタンスに保存され、動いていなければそのロールで起動して送る。別のロールで動いている・起動の記録が無いときは何も打たずに exit 32） |
| **1 画面とスマホ** | ターミナル / チャットの切替 ・ チャットの返答のファイルリンク ・ File Tree ・ ファイル / 画像 / 動画のビューア ・ Notes ・ `commandmate remote`（Tailscale / Cloudflare Quick Tunnel。公開の tunnel は承認してから始まり、非対話では `--yes`） |

3 つだけ補足します。

**契約は送信時のスナップショットです。** `commandmate send --contract` を実行した時点の
yaml の内容が、そのタスクの判定基準になります。あとから yaml を直しても、
`send --contract` で切り直すまで裁定は変わりません。

**判定は必ず実 exit code で行います。** 出力を grep して合否を決めると `$?` が隠れます。
`0` は合格、`20` はゲート不合格、`21` は作業証跡がゼロ（＝そもそも着手されていない）です。
「判定できなかった」と「判定した結果ダメだった」は別物として扱われます。

**証跡は後から読めます。** `verify history` でどの検証ランがいつ何で落ちたかを、
`task show` でどの契約でどう指示したかを、`report metrics` で成功率と人の介入回数を追えます。

---

## 誰に届くか

**専門知識を持たない人でも、仕組みに乗れば同じ結果に至れる。** これが対象の切り方です。
職種や経験年数ではなく、「仕組みに乗るかどうか」だけが条件になります。

- **これから AI とプロダクトを作る人** — 何をどう検証すればよいかを、契約と verify.yaml が示します
- **チームで品質を揃えたい人** — 方法論を Skill として配れば、担い手が変わっても手順が変わりません
- **複数のタスクを同時に進めたい人** — worktree ごとに契約 1 つで、混ざらずに並列で走ります

そのうえで、CommandMate は **PC の前に座っていなくても手綱を持てる**ように作られています。
エージェントが入力待ちになったら、バッジ・トースト・タブタイトル・通知（push は `commandmate init` で設定したとき）で届き、
スマートフォンのブラウザからそのまま応答できます。
まとまった時間が取れなくても、待ち時間が作業の停止にはなりません。
これは価値の中心ではなく、**中心を成立させるための条件**です。その条件を、次の 3 つが支えます。

- **1 画面で確かめられる** — ターミナルとチャットの切替、チャットの返答に出たパスから開くファイル、
  File Tree、画像・動画のビューア、Notes が同じ画面にあります。エディタやターミナルを往復しなくても、
  エージェントの要約ではなく実物を見て判断できます。スマホ幅の画面にもターミナル・履歴・ファイル・ツール・情報の 5 つのタブがあり、
  応答・承認・ファイルの確認・Notes はスマホのブラウザからもできるので、机を離れた短い時間でも判断が止まりません。
- **再起動しても続きから始められる** — 長いチャットを圧縮して引き延ばすのではなく、状態を型付きの `mem`
  に残します（書けるのは mem の mode が `on` のブランチで、既定は `off`。閉じる条件は `--close-when` に書き、読まれたときにその場で評価されます）。再起動の後は
  `commandmate brief` がそれをまとめて渡すので（`brief` も mode が `off` では何も出しません。send の前に自動で添えるのは、mode が `derived` か `on` で、かつ画面の mem の設定で `injectOnStart` を有効にしたときだけ。既定は無効。効くのは `claude`・`codex`・`command-code` の 3 つで、ほかのツールは会話の境目を観測しないので添えません）、セッションは気軽に再起動でき、コンテキストを新しく保てます。
  決定（これも mode が `on` のブランチでだけ書けます）を文書へ反映するのは画面からの承認だけで、`CLAUDE.md`・`AGENTS.md` などエージェントの指示ファイルへは書きません。
- **ロールは起動時に決まる** — `commandmate roles` でロールを定義し、セッションは起動したときのロールで動きます。
  `send --role` は「そのロールで起動したセッションにだけ送る」という条件です。設定はインスタンスに保存され、動いていなければそのロールで起動して送り、
  別のロールで動いている・起動の記録が無ければ何も打たずに exit 32 で止まります（設定は保存済み）。

---

## 関連ドキュメント

| ドキュメント | 内容 |
|---|---|
| [公開面の事実と、言わないこと](./design/public-messaging.md) | 公開面の参考資料（数字と出典・対応エージェントの数え方・exit code・通信の範囲・やらないこと・禁止語） |
| [Task Contract 設計](./design/task-contract.md) | 契約ファイルの形式と裁定 |
| [検証設定 設計](./design/verification-config.md) | `.commandmate/verify.yaml` とゲートの仕様 |
| [Skills ガイド](./user-guide/skills.md) | Catalog からの Skill 導入と更新 |
| [チュートリアル](./user-guide/tutorial.md) | サンプルリポジトリで契約 → 検証を 15 分で体験する |
| [クイックスタート](./user-guide/quick-start.md) | 5 分で始める開発フロー |
| [アーキテクチャ](./architecture.md) | システム設計 |

---

MIT License. CommandMate はオープンソースとして公開しています。
