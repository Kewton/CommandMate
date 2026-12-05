[English](../en/user-guide/mem-quick-start.md)

# mem クイックスタート

`mem` は、作業の状態をセッションをまたいで引き継ぐためのものです。このページは、CommandMate をセットアップしたあとの「1 人＋1 エージェント」向けの短い入門です。すべての値は [CLI 操作ガイド](./cli-operations-guide.md#commandmate-mem) にあります。

## mem は何のためか

エージェントの文脈はセッションと一緒に終わり、いま何をしているか、何を待っているか、次に何をするかも一緒に失われます。`mem` は、そのわずかな項目を、登録された repository とブランチごとに残しておく場所です。再開したセッションは、はじめからやり直す代わりにそこから続けられます。CommandMate は同じ項目を `commandmate brief` で読み返し、人は画面で見られます。

## 有効にする

mode は人のもので、変えられるのは CommandMate の画面だけです。**Repositories → the repository's "mem"** で、ブランチ名の規則（たとえば `feature/**`）として設定します。既定は `off` で、`mem now` と `mem add` が書けるのは mode が `on` のブランチだけです。同じ画面の「起動時の差し込み」を on にすると、セッションの開始・再開のあとの最初のメッセージに brief が付きます。

## エージェントに頼む一言

いつも使っているエージェントに、次の 1 文を貼ってください:

> `commandmate docs --section mem` を読んで、そこに書いてあるとおりに mem に状態を残してください。

## 最初の 5 つのコマンド

CommandMate のセッションの中から実行します。セッションの中では、対象はそのセッション自身の instance です。

| コマンド | 何が見えるか |
|---|---|
| `commandmate mem mode` | このブランチの mode と、それを決めた規則（読むだけ） |
| `commandmate brief` | 再開のときに読む要約（mode が `off` のあいだは何も出ない） |
| `commandmate mem now "<what you are doing>"` | このセッションが今していること。次の `now` で置き換わる。書けるのは mem の mode が `on` のブランチだけ（既定は `off`。mode は画面で人が変える） |
| `commandmate mem add --kind next --text "<next step>" --close-when "<condition>"` | 次の一手と、それを閉じる条件（`--close-when` は `waiting`・`next`・`external` に要る。例は `pr:#<n>?state=merged`）。書けるのは mem の mode が `on` のブランチだけ（既定は `off`） |
| `commandmate mem list` | そのブランチの開いた項目と、各セッションの `now` |

値はすべて CLI が正です: `commandmate mem --help`、sub コマンドごとなら `commandmate mem <sub> --help`（brief は `commandmate brief --help`）。kind・条件・終了コードを含む全部の一覧は [CLI 操作ガイドの `commandmate mem`](./cli-operations-guide.md#commandmate-mem) にあります。

決定（decision）の作り方はこのページの範囲の外です。決定は画面で人が承認するもので、残りは [CLI 操作ガイドの `commandmate mem`](./cli-operations-guide.md#commandmate-mem) にあります。

## 動いているか確かめる

- `commandmate mem mode` が `on` と、設定した規則を出している。
- `commandmate mem list` に、そのセッションの `now` が出ている。
- 開始・再開したセッションでは、「起動時の差し込み」が on なら最初のメッセージに brief が付く。付かないときは `commandmate brief` を実行すると同じ要約が出る。

## mem でないもの

- エージェント CLI 自身の記憶（たとえば Claude Code の auto memory）はその CLI が持つもので、`mem` の外です。mem の mode はそれを有効にも無効にもしません。
- `mem` は登録された repository とブランチごとにあります。`commandmate brief` が出すのはそのブランチの項目と CommandMate が導いた状態だけで、別のブランチは読みません。
- `mem` が裏で何かを走らせることはありません。項目が閉じるのは、brief か一覧を読んだときに、閉じる条件が満たされていたときだけです。誰も読んでいなければ閉じません。

## もっと読む

- [CLI 操作ガイド: `commandmate mem`](./cli-operations-guide.md#commandmate-mem) — すべての sub コマンド・kind・条件・終了コード。
- [エージェントとチームを組む](https://kewton.github.io/CommandMate/team-setup.md) — チーム全体のガイドで、`mem` も使います（`commandmate docs --section team-setup` でも読めます）。
- [チームの役割](./team-roles.md) — PM・開発リーダー・ワーカーのテンプレート。
