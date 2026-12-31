# OpenCode V2 2.4.4 screens, narrow panes (Issue #4705)

Captured on 2026-12-23 from the real `opencode2` **2.4.4** with `tmux capture-pane -e -p`,
in a throwaway HOME on a private tmux socket, against a local scripted model server:
the replies, prices, usage and speeds are made up. The pane is 80x200; `-w<columns>` is
the same pane after `tmux resize-window`. The 16 files here are byte-for-byte copies of
that run's captures.

Replaced before they were saved: the footer's working directory (`/…/xxx/tmp/probe/repo:main`,
same width). They hold no user name and no home path.

| File | What |
|---|---|
| `running-w40`, `w43`, `w44`, `w50`, `w60`, `w71`, `w72`, `w80` | a reply being written. From 72 columns up the footer ends in `ctrl+p commands`; below that it does not |
| `armed-w40`, `w60`, `w79` | the same after one Esc: `esc again to interrupt` |
| `idle-after-turn-w40`, `w60`, `w71` | a finished turn; the footer without `ctrl+p commands` |
| `idle-bigusage-w80` | a finished turn at 80 columns whose usage is so long that `ctrl+p commands` does not fit |
| `picker-models` | the model picker, `Search models`, at 80 columns |

`.ansi`, not `.txt`: the tests that walk every `.txt` under `opencode-v2*` do not read
these. Read by `tests/unit/detection/tools/opencode-v2/version-frames-4705.test.ts`.

## `p2-open.ansi` (2.6.7)

Captured on 2026-12-30 from the real `opencode2` **2.6.7**, 80x200, with the same
scripted model server, while #4704 was checked. A byte-for-byte copy, nothing replaced:
it holds no user name and no path. The model picker (`Search models`) opened while a
reply was being written; `┃  CASE` of the conversation is still drawn left of its title,
so the title rule does not read it and the pane looked free to type into. Read by
`tests/unit/cli-tools/opencode-v2-send-gate-4705.test.ts`.
