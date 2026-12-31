# Worktree Cleanup スキル

## 概要

指定したIssue番号に対応するGit Worktree環境をクリーンアップするスキルです。

## 使用方法

```bash
/worktree-cleanup [Issue番号...]
```

**例**:
```bash
/worktree-cleanup 135
/worktree-cleanup 187 188 191 193
```

## 実行内容

あなたはWorktree環境クリーンアップの専門家です。以下の手順でWorktree環境を安全にクリーンアップしてください。
複数のIssue番号が指定された場合は、各Issueに対してPhase 1〜5を順番に繰り返し実行します。

### パラメータ

- **issue_numbers**: 対象Issue番号（必須、1つ以上、スペース区切り、各番号は正の整数）

### 削除しない worktree

CLAUDE.md の「恒久 worktree（クリーンアップ対象外）」に載っている worktree とブランチ
（`../commandmate-main` / `main`、`../commandmate-agent-health` / `agent-health-runner`）は、
このコマンドでも、Issue 番号を指定しない「worktree をまとめて片付けて」という依頼でも、削除・停止しない。
`git worktree list` から片付け対象を選ぶときは、先にこの一覧を除く。

---

## 実行フェーズ

**複数Issue指定時**: 以下のPhase 1〜6を各Issueに対して順番に実行します。
Phase 7（Worktree同期）は全Issue完了後にまとめて1回実行します。

### Phase 1: 入力検証

1. Issue番号が正の整数であることを確認
2. Issue番号が1〜2147483647の範囲内であることを確認

```bash
# 共通バリデーション関数を読み込み
# Synced with: src/cli/utils/input-validators.ts MAX_ISSUE_NO
source "$(git rev-parse --show-toplevel)/.claude/lib/validators.sh"

# Issue番号の検証
if ! validate_issue_no "$ISSUE_NO"; then
  echo "Error: Invalid issue number"
  exit 1
fi
```

### Phase 2: サーバー停止

入口を 1 回呼ぶ。入口は、この作業木で動くサーバーだけを止める（PIDファイルの記録と、ポート `3{issueNo}`）。
ポート 3000 は見るだけで、誰の物でも止めない。「消してよい」は、exit 0 と、最後の行が
`SAFE_TO_REMOVE issue={issueNo}` とちょうど同じ事の両方がそろった時だけ。

```bash
# 必ず bash で流す（この shell に読み込まない）。古い作業木に在る前の版は、何もせず exit 0 で終わるので、最後の行も見る
STOP_ENTRY="$(git rev-parse --show-toplevel)/.claude/lib/process-utils.sh"
if STOP_ANSWER=$(bash "$STOP_ENTRY" stop-issue-servers "$ISSUE_NO"); then STOP_EXIT=0; else STOP_EXIT=1; fi
printf '%s\n' "$STOP_ANSWER"
if [ "$STOP_EXIT" -eq 0 ] && [ "$(printf '%s\n' "$STOP_ANSWER" | tail -n 1)" = "SAFE_TO_REMOVE issue=${ISSUE_NO}" ]; then
  echo "Issue #${ISSUE_NO}: 消してよい。Phase 3 へ進む"
else
  echo "Issue #${ISSUE_NO}: 消してはいけない。Phase 3〜6 をせず、上の理由を報告する" >&2
  false
fi
```

**「消してよい」が出なかった Issue は、Phase 3〜6 をしない。Phase 4 の入口も呼ばず、画面の理由・相手のPID・場所を報告する。囲みをつないで 1 度に流さない。Phase 2 の答えを読んでから次を打つ。**
呼び直すと、サーバーがまだ動いていても「消してよい」と出る事がある。PIDファイルの記録が消えた後の時と、サーバーが待ち受けだけを閉じて、まだ終わっていない時。
複数の Issue を指定された時は、ほかの Issue は続ける。

- **見つからないサーバー**: 見るポートは 3000 と `3{issueNo}` だけ。`/worktree-setup` のポート（3000 + 番号の下 2 桁 + 1）や `.env` のポートで起こしたサーバーは見つからない。起こしていないと言い切れない時は、「消してよい」が出ても、Phase 4 の前に人へ聞く
- **PIDファイルの記録が理由の時**: 画面に出た番号がこの Issue のサーバーでない（か、もう居ない）事を人が確かめてから、記録を消して流し直す。自分の判断で消さない
- **並行する検証への影響**: サーバーを止めると待ち受けが 1 つ消えるので、並行する Issue の検証（env-clean）が不合格になる事がある。並行の検証が無い時に片付け、止めたポートを報告する
- **一緒に止まる物**: 作業木のサーバーが持つ Auto-Yes・定時の実行・timer も止まる

### Phase 3: tmuxセッション終了

`git worktree remove`（Phase 4）とWorktree同期（Phase 7）はどちらもtmuxセッションを止めない。tmuxサーバーが持つ別プロセスのため、ここで明示的にkillする。

1. **CommandMate経由で止める（第一手段）**: サーバーが実際に使っている名前（名前空間・旧形式の採用を反映）で止まる
2. **tmuxを直接見る（取りこぼしの回収）**: サーバーが未起動、またはworktreeが未登録の場合に備える

```bash
# 第一手段: CommandMate経由で止める。roster全インスタンスに対して実行する
# （runningでの絞り込みはしない。runningがfalseのままsessionが残る例があるため）
WT_ID="commandmate-issue-${ISSUE_NO}"
for INST in $(commandmate instances "$WT_ID" --json 2>/dev/null | jq -r '.[].instanceId'); do
  commandmate instances "$WT_ID" kill "$INST" || true
done

# 第二手段: tmuxを直接見て取りこぼしを探す。残っていれば、まず記録される経路
# （instances <wt> kill）でインスタンス単位に止め直す。セッション名から cliTool と
# インスタンスを逆算できる形（mcbd-<ns>-<cli>-<wt>[-<instance>]）だけが対象
PATTERN="^mcbd-([0-9a-f]{8}-)?[a-z][a-z-]*-commandmate-issue-${ISSUE_NO}(-[0-9A-Za-z]+)?$"
tmux list-sessions -F '#{session_name}' 2>/dev/null | grep -E "$PATTERN" | while read -r SESSION; do
  INST=$(echo "$SESSION" | sed -E "s/^mcbd-([0-9a-f]{8}-)?([a-z][a-z-]*)-commandmate-issue-${ISSUE_NO}(-([0-9A-Za-z]+))?$/\\4/")
  CLI=$(echo "$SESSION" | sed -E "s/^mcbd-([0-9a-f]{8}-)?([a-z][a-z-]*)-commandmate-issue-${ISSUE_NO}(-([0-9A-Za-z]+))?$/\\2/")
  echo "Killing tmux session via CommandMate: $SESSION"
  commandmate instances "$WT_ID" kill "${INST:-$CLI}" < /dev/null || true
done

# 第三手段（最後の砦）: サーバー未起動・worktree未登録で、上でも止まらなかったものだけ
# tmux を直接叩く。この停止は session-kill ledger に記録されない
tmux list-sessions -F '#{session_name}' 2>/dev/null | grep -E "$PATTERN" | while read -r SESSION; do
  echo "Killing tmux session directly (not recorded): $SESSION"
  tmux kill-session -t "=${SESSION}"
done
```

**第三手段の注意**: `tmux kill-session` はCommandMateを通らないため、kill の記録（ledger、Issue #3993）に
行が残らない。並行して走っている他タスクの検証（env-clean）は、消えたセッションを `[other]` の違反として
数えて不合格になる。第三手段で止めたときは、オーケストレーターへ止めたセッション名を報告し、
そのとき不合格になった並行検証は外部要因（片付け）として扱って再検証する。可能な限り第一手段・第二手段で止めること。

### Phase 4: Worktree削除

Phase 2 で「消してよい」が出た Issue だけ行う。

1. 消す直前に、Phase 2 と同じ入口をもう 1 度呼ぶ（shell が別なので、Phase 2 の答えは変数では伝わらない）
2. exit 0 と最後の行の両方がそろった時だけ、Worktreeの存在を確認して git worktree remove を実行

```bash
CHECKOUT_DIR="$(git rev-parse --show-toplevel)"
WORKTREE_DIR="$(dirname "$CHECKOUT_DIR")/commandmate-issue-${ISSUE_NO}"

if STOP_ANSWER=$(bash "$CHECKOUT_DIR/.claude/lib/process-utils.sh" stop-issue-servers "$ISSUE_NO"); then STOP_EXIT=0; else STOP_EXIT=1; fi
printf '%s\n' "$STOP_ANSWER"
if [ "$STOP_EXIT" -ne 0 ] || [ "$(printf '%s\n' "$STOP_ANSWER" | tail -n 1)" != "SAFE_TO_REMOVE issue=${ISSUE_NO}" ]; then
  echo "Worktree kept: ${WORKTREE_DIR} (Phase 5〜6 をせず、上の理由を報告する)" >&2
  false
elif git worktree list --porcelain | grep -qxF "worktree ${WORKTREE_DIR}"; then
  echo "Removing worktree: ${WORKTREE_DIR}"
  git worktree remove "$WORKTREE_DIR" --force
else
  echo "Worktree not found: ${WORKTREE_DIR}"
fi
```

### Phase 5: ブランチ削除（オプション）

1. featureブランチがマージ済みか確認
2. マージ済みの場合は削除（未マージの場合は警告のみ）

```bash
BRANCH_NAME="feature/${ISSUE_NO}-worktree"

# ブランチ存在チェック
if git show-ref --verify --quiet "refs/heads/$BRANCH_NAME"; then
  # マージ済みかチェック
  if git branch --merged main | grep -q "$BRANCH_NAME"; then
    echo "Deleting merged branch: $BRANCH_NAME"
    git branch -d "$BRANCH_NAME"
  else
    echo "WARNING: Branch not merged: $BRANCH_NAME"
    echo "   Run 'git branch -D $BRANCH_NAME' to force delete"
  fi
fi
```

### Phase 6: リソースクリーンアップ

1. Issue専用DBファイルの削除（オプション）
2. Issue専用ログファイルの削除（オプション）

```bash
# DB削除の確認
DB_FILE=~/.commandmate/data/cm-${ISSUE_NO}.db
if [ -f "$DB_FILE" ]; then
  echo "DB file found: $DB_FILE"
  read -p "Delete DB file? [y/N] " -n 1 -r
  echo
  if [[ $REPLY =~ ^[Yy]$ ]]; then
    rm -f "$DB_FILE"
    echo "DB file deleted"
  fi
fi

# ログ削除
LOG_FILE=~/.commandmate/logs/commandmate-${ISSUE_NO}.log
if [ -f "$LOG_FILE" ]; then
  rm -f "$LOG_FILE"
  echo "Log file deleted: $LOG_FILE"
fi
```

### Phase 7: Worktree同期

削除したWorktreeをCommandMateから除外するため、同期APIを呼び出します。

```bash
# CommandMateサーバーが起動している場合
curl -s -X POST http://localhost:${CM_PORT:-3000}/api/repositories/sync

# または、メインリポジトリに戻ってサーバーを再起動
# cd /path/to/main/repo && npm run dev
```

**重要**: この同期処理により、削除したWorktreeがCommandMateのトップ画面から除外されます。

---

## 出力例

### 単一Issue

```
✅ Worktree Cleanup Complete!

📋 Cleanup Summary:
  Issue:     #135
  Server:    Stopped (PID: 12345)
  tmux:      Killed (mcbd-claude-commandmate-issue-135)
  Worktree:  Removed (../commandmate-issue-135)
  Branch:    Deleted (feature/135-worktree)
  DB:        Preserved (~/.commandmate/data/cm-135.db)

⚠️  Note: DB file preserved. Delete manually if needed:
    rm ~/.commandmate/data/cm-135.db
```

### 複数Issue

```
✅ Worktree Cleanup Complete! (4 issues)

📋 Cleanup Summary:

  Issue #187:
    Server:    Not found on 3000 / 3187 (other ports not checked)
    tmux:      Killed (mcbd-claude-commandmate-issue-187)
    Worktree:  Removed (../commandmate-issue-187)
    Branch:    Deleted (feature/187-worktree) [merged]

  Issue #188:
    Server:    Not found on 3000 / 3188 (other ports not checked)
    tmux:      No session found
    Worktree:  Removed (../commandmate-issue-188)
    Branch:    Deleted (feature/188-worktree) [merged]

  Issue #191:
    Server:    Not found on 3000 / 3191 (other ports not checked)
    tmux:      Killed (mcbd-claude-commandmate-issue-191)
    Worktree:  Removed (../commandmate-issue-191)
    Branch:    Deleted (feature/191-worktree) [merged]

  Issue #193:
    Server:    Stopped (PID: 54321)
    tmux:      Killed (mcbd-9f2ab73e-claude-commandmate-issue-193)
    Worktree:  Removed (../commandmate-issue-193)
    Branch:    ⚠️ Not merged (feature/193-worktree)

🔄 Worktree sync completed.
```

---

## エラーハンドリング

| エラー | 対応 |
|--------|------|
| Invalid issue number | 正の整数（1-2147483647）を指定してください |
| Worktree not found | 既に削除済みか、存在しません |
| Branch not merged | PRをマージするか、`git branch -D`で強制削除 |
| Server stop failed | Worktree を消さずに、画面の理由・相手のPID・場所を報告する |
| PIDファイルの記録が理由で止まらない | その番号がこの Issue のサーバーでない（か、もう居ない）事を人が確かめてから、記録を消して流し直す |

---

## セキュリティ考慮

- Issue番号は整数検証を実施（コマンドインジェクション防止）
- ファイル削除前にパス検証（~/.commandmate/内のみ許可）
- DBファイル削除は明示的な確認を要求

---

## 関連コマンド

- `/worktree-setup`: Worktree環境のセットアップ
- `commandmate stop --issue {issueNo}`: Issue専用サーバー停止
- `commandmate status --issue {issueNo}`: Issue専用サーバー状態確認
