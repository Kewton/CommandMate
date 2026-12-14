# codex-composer-rule-4837 — 罫線で囲まれた codex の composer（Issue #4837）

codex-cli 0.174 以降（確認は 0.177.4）は、composer を灰色の罫線で上下に囲み、空行なしでフッタ 2 行を続けて描く。
CommandMate はこの罫線とフッタを「未送信の文字」と読み、送信を毎回断っていた。

## 出どころ: 合成である

**この形の生の capture は残っていない。ここにあるのは合成。** 実測と言えるのは下の表の上段だけで、それも書き写し。

| 部分 | 由来 |
|---|---|
| 罫線・空の composer・フッタ 2 行の SGR（`frames.json`） | 2026-12-14 12:23 JST の `capture-pane -p -e` の読み（下端 5 行）を書き写したもの。生の bytes は無い。省略されていた罫線は 200 列の `─` で補い、作業ディレクトリは `~/work/probe-repo` に置き換えた |
| 上の会話 | `../codex-multiline-composer-3205/tc104-raw-pane.txt`（0.160.0 の実測）の 1〜37 行目 |
| 貼り付けの印の行 | `../codex-paste-token-3937/variants.json` |
| **継続行の 2 列の字下げ・折り返し・打った文字の SGR・dim の候補・送信済みの本文の echo の SGR・popup の位置** | **未測の仮定**（0.160.0 までの形がこの版でも同じ、と置いた） |

仮定が外れても「空」と読まないように、閉じの罫線は最後の塊の一番下の罫線に限っている
（`findCodexRuleClosingRow`）。生の capture が採れたら、ここに足して照合する。

JSON で置いているのは、`tests/` の下の `*codex*` の `.txt` / `.capture` は `codex-verdict-corpus.test.ts` が
実測の画面として判定を固定するため（合成をそこへ混ぜない）。

## ファイル

| ファイル | 中身 |
|---|---|
| `frames.json` | 新しい形の部品。表の oracle（`tests/unit/lib/detection/composer-text-codex-rule-4837.oracle.ts`）が組み立てる |
| `old-form-golden.json` | 罫線で囲まれていない画面（codex 122・claude 37）への、読む口 15 個の戻りの全部。**直す前の** develop `d6a078a6bec8ba5d8b1bb3ae41869eafd54e5b7e` で 1 回だけ作った |
| `generate-golden.ts` | 上を作ったスクリプト。golden が在る・`src/` が HEAD と違うときは断る。試験からは呼ばない |
| `old-form.ts` | 画面の名前から画面を返す関数と、15 個の口を読む関数（スクリプトと試験が共有） |
| `red-before-fix.json` | 直す前のコードで赤になった試験の ID。試験は読まない（記録） |

golden は #4837 の中では変えない。後の Issue がどれかの口の判定を**意図して**変えるときは、その行だけを手で直し、
PR の説明に列挙する（作り直すと、意図しない変化も一緒に固定してしまう）。
