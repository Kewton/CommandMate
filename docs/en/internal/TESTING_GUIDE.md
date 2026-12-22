[日本語版](../../internal/TESTING_GUIDE.md)

# CommandMate Testing and Verification Guide

This guide describes how to verify CommandMate's operation.

## Table of Contents

1. [Environment Preparation](#environment-preparation)
2. [Starting the Development Server](#starting-the-development-server)
3. [Basic Operation Verification](#basic-operation-verification)
4. [API Endpoint Testing](#api-endpoint-testing)
5. [WebSocket Testing](#websocket-testing)
6. [UI Verification](#ui-verification)
7. [Test Pitfalls](#test-pitfalls)
8. [Troubleshooting](#troubleshooting)

## Environment Preparation

### 1. Environment Variable Configuration

Create a `.env` file for the development environment:

```bash
# Create .env file
cat > .env << 'EOF'
# Development environment settings
CM_ROOT_DIR=/Users/yourname/projects
CM_PORT=3000
CM_BIND=127.0.0.1
CM_DB_PATH=./data/cm.db
NODE_ENV=development
EOF
```

**Important**: Change `CM_ROOT_DIR` to the actual directory where your git worktrees are located.

> **Note**: Legacy environment variable names (`MCBD_*`) are still supported for backward compatibility, but using the new names (`CM_*`) is recommended.

### 2. Database Initialization

```bash
# Create data directory
mkdir -p data

# Initialize database
npm run db:init
```

### 3. Dependency Verification

```bash
# Check if dependencies are installed
npm list --depth=0
```

## Starting the Development Server

### Method 1: Normal Start (Foreground)

```bash
# Start development server
npm run dev
```

After starting, the following message will appear:
```
WebSocket server initialized
> Ready on http://localhost:3000
> WebSocket server ready
```

### Method 2: Background Start

```bash
# Start in background
npm run dev > dev.log 2>&1 &

# Check logs
tail -f dev.log
```

### Server Verification

```bash
# Check the process listening on the port
lsof -nP -iTCP:3000 -sTCP:LISTEN

# Check the process
ps aux | grep "tsx server.ts"
```

## Basic Operation Verification

### 1. HTTP Endpoint Check

```bash
# Access the homepage
curl http://localhost:3000/

# Check status code only
curl -I http://localhost:3000/
```

HTTP 200 is returned on success.

### 2. Health Check

```bash
# Basic health check
curl -s http://localhost:3000/ | grep -q "<!DOCTYPE html" && echo "OK: Server is healthy" || echo "ERROR: Server error"
```

## API Endpoint Testing

### 1. Get Worktree List

```bash
# Get worktree list
curl -s http://localhost:3000/api/worktrees | jq .
```

**Expected output**:
```json
[
  {
    "id": "worktree-id",
    "path": "/path/to/worktree",
    "branch": "main",
    "sessionId": null,
    "lastActivity": "2025-01-17T12:00:00.000Z"
  }
]
```

### 2. Get Messages

```bash
# Get messages for a specific worktree
WORKTREE_ID="your-worktree-id"
curl -s "http://localhost:3000/api/worktrees/${WORKTREE_ID}/messages" | jq .
```

### 3. Send a Message

```bash
# Send a message
WORKTREE_ID="your-worktree-id"
curl -X POST http://localhost:3000/api/worktrees/${WORKTREE_ID}/send \
  -H "Content-Type: application/json" \
  -d '{
    "message": "Hello, Claude!",
    "summary": "Test message"
  }' | jq .
```

### 4. Get Log File List

```bash
# Get log file list
WORKTREE_ID="your-worktree-id"
curl -s "http://localhost:3000/api/worktrees/${WORKTREE_ID}/logs" | jq .
```

### 5. Kill a Session (kill-session)

`POST /api/worktrees/:id/kill-session` narrows its target by the **query** parameters `cliTool` and
`instance`. It does not read the body (a `cliToolId` in the body selects nothing). Without a query, the
target is the sessions of **every CLI** in that worktree. With only `cliTool`, every registered instance of that tool is the target. To end a single session, pass `instance` as well.

```bash
curl -X POST "http://localhost:3000/api/worktrees/${WORKTREE_ID}/kill-session?cliTool=codex&instance=codex"
```

## WebSocket Testing

### Using a Node.js Script

Create a file called `test-websocket.js`:

```javascript
const WebSocket = require('ws');

const ws = new WebSocket('ws://localhost:3000');

ws.on('open', () => {
  console.log('OK: WebSocket connected');

  // Subscribe to worktree
  ws.send(JSON.stringify({
    type: 'subscribe',
    worktreeIds: ['your-worktree-id']
  }));

  console.log('OK: Subscribed to worktree');
});

ws.on('message', (data) => {
  console.log('OK: Received message:', JSON.parse(data.toString()));
});

ws.on('error', (error) => {
  console.error('ERROR: WebSocket error:', error);
});

ws.on('close', () => {
  console.log('WebSocket closed');
});

// Close connection after 10 seconds
setTimeout(() => {
  ws.close();
  process.exit(0);
}, 10000);
```

Run:

```bash
node test-websocket.js
```

### Using wscat (Optional)

```bash
# Install wscat
npm install -g wscat

# Connect to WebSocket
wscat -c ws://localhost:3000

# After connecting, send:
{"type":"subscribe","worktreeIds":["your-worktree-id"]}
```

## UI Verification

### 1. Browser Access

Access the following URL in a browser:

```
http://localhost:3000
```

### 2. Worktree List Page Verification

Verify the following:

- [ ] Page header is displayed
- [ ] "CommandMate" title is displayed
- [ ] Worktree list is displayed (when data exists)
- [ ] Search box is displayed
- [ ] Sort buttons (Name, Updated, Path) are displayed
- [ ] Refresh button is displayed

### 3. Worktree Detail Page Verification

Click a worktree card to navigate to the detail page:

```
http://localhost:3000/worktrees/[worktree-id]
```

Verify the following:

- [ ] Back button is displayed
- [ ] Tabs (Messages, Log Files) are displayed
- [ ] Message input form is displayed
- [ ] Sidebar information is displayed
- [ ] Quick Actions are displayed

### 4. Message Sending Test

1. Enter "Hello, Claude!" in the message input field
2. Click the [Send Message] button
3. Verify the message is sent and displayed in the chat screen

### 5. Log Viewer Test

1. Click the [Log Files] tab
2. Verify the log file list is displayed
3. Click a log file and verify its contents are displayed

## Automated Test Execution

### Unit Tests

```bash
# Run unit tests
npm run test:unit

# Run with coverage
npm run test:coverage
```

**Expected results**:
- 75 tests pass
- Coverage: 80% or higher

### Integration Tests

```bash
# Run integration tests
npm run test:integration
```

**Expected results**:
- 40+ tests pass
- API endpoints work correctly

### E2E Tests

```bash
# Run E2E tests
npm run test:e2e

# Run with a specific browser
npm run test:e2e -- --project=chromium
npm run test:e2e -- --project=webkit
```

**Expected results**:
- 24 tests pass
- UI displays correctly

## Test Pitfalls

A test can be green and verify nothing, or red through no fault of your change. This section
collects the shapes that are easy to step on when writing, running and judging tests.
To judge a worker's red (send it back or not), see [exit-codes.md 3-4](../../orchestrate/exit-codes.md);
for how heavy verification treats the machine's resources, see [ci-merge.md 6-1-1](../../orchestrate/ci-merge.md).

### Judge pass/fail by the exit code

- `npm run test:unit | grep ...` swaps the exit code for grep's. Measure the verdict as
  `npm run test:unit > <scratchpad>/unit.log 2>&1; echo "EXIT: $?"`, and use grep only to display a
  summary (include `^ *Errors ` in the summary pattern too)
- vitest exits 1 when `Errors 1 error` (an unhandled exception / rejection) is present even if
  `Tests N passed` shows zero failures. Read the CI log's summary line directly with
  `gh run view <run-id> --log-failed | tail -30` (`×` also matches the multiplication sign in test
  names, so do not pick it up with grep)
- The typical form of this is `window is not defined` when an async continuation (a fetch catch
  block, a debounce timer) calls `setState` after jsdom was torn down. If the failing path and your
  change do not share an import, there is no attribution. Wait it out on the test side, or stop the
  timer in teardown
- When you add `.catch()` / `.then()` to an existing call, check whether the function is mocked in
  tests as a bare `vi.fn()` (returning undefined). If the mock's return value disagrees with the
  implementation's contract (a Promise when async), a TypeError appears only in CI's sequential run
- Do not write diagnostic logs to `/tmp/<common name>.log`. When a parallel worktree writes the same
  name, you read someone else's red as yours. Put logs in the session's scratchpad, and if the
  number of files in the summary differs from the total you know, suspect someone else's log

### Tests that fail only in CI

- `vitest.config.ts` sets `fileParallelism: false`, `maxConcurrency: 1` and `testTimeout` 20 seconds
  only when `CI=true`. This is **serialisation** (one at a time, not files in parallel), not a
  setting that shares modules or `globalThis` between files (`isolate` stays at its default `true`,
  and each file rebuilds the module graph). Separate the three things that change only in CI:
  - Order and timing: serialisation makes waits longer, and tests that wait on time hit
    `testTimeout` or `waitFor`'s default
  - State inside the same file: module-scope variables, registries and mocks remain for later tests
    in that file (they do not cross files)
  - External shared resources: files on disk, DBs, ports, tmux, child processes that rewrote
    `process.env` and so on sit outside `isolate`, so they remain for files that run later
  Reproduce locally with `CI=true npx vitest run <file>`
- An RTL `waitFor` that exits on a data-independent condition such as "the element exists", with an
  assertion right after racing `fetch → setState → re-render`, goes red or green by PR even for the
  same code, because the order of React's Scheduler and `waitFor`'s drain is unspecified. Reproduce
  with a probe that delays the mocked fetch by 10ms
  (`mockImplementation(() => new Promise((r) => setTimeout(() => r(res), 10)))`). The fix is to put
  the assertion inside `waitFor` (wait on the data). Passing on a re-run is not a fix
- A `ui/Modal` opened outside `act()` (after a `queueMicrotask`, a timer or a fetch when the menu
  closes) splits the commit that puts the panel into the DOM from the passive effect that moves
  focus, installs the `document` Escape listener and locks scrolling into different macrotasks.
  Waiting for "the panel exists" with `waitFor` / `findBy*` and then sending Escape loses the key
  before the listener under load, and the modal stays at `data-state="open"` (focus never left the
  opener, so the "focus returned" check also passes vacuously). Before closing, wait for the effect
  with `waitForModalSettled()` in `tests/helpers/modal-settled.ts`. This helper is **for one modal
  at a time only**; with any other `aria-modal="true"` surface (another Modal open, a Modal
  mid-close, FullScreenModal, a sheet, ...) it fails with `ModalSettledAmbiguousError` (the outer
  Modal has already locked the body and the inner one's autoFocus moves focus during the commit, so
  it looks "settled" before the inner listener exists). Open stacked modals inside `act()` and let
  the effect run. Extending the time does not bring back a lost Escape. Reproduce the load by
  delaying `setImmediate` (Node's Scheduler path) by a few ms with `vi.hoisted`
  (`tests/unit/components/ui/Modal-settled-wait-4413.test.tsx`)
- Do not use a tool name that is planned for implementation in an "unregistered tool" example (it
  breaks the moment that tool lands). A test that `register`s a stub must restore the real one
  without `unregister`ing in `finally`. Even if you delete the real one, that test's assertions pass,
  and later tests in the same file run against a broken registry (it does not cross files, but it is
  hard to see which test broke it)
- Do not make OS-dependent paths into fixtures. Using a `/proc` path as an "unwritable dir" makes
  `mkdirSync(..., { recursive: true })` a synchronous infinite loop on Linux, and CI goes silent
  without even `testTimeout` firing (macOS throws at once and stays green). Make the unwritable dir
  "a path whose parent is a regular file" (`join(<temp file>, 'sub')`, ENOTDIR on every OS)
- Linux has a 128KB limit per environment variable / single argument (`spawn E2BIG`); macOS has
  none. Pass large data through the child's stdin or a temporary file
- A long silence in which the timeout never fires is a synchronous block (a native loop,
  `execSync`), not an async hang. Build the smallest reproduction with
  `docker run node:<version> timeout 30 node -e ...`

### Parallel worktrees and load

Running several full suites at once on the same machine produces reds unrelated to your diff. Check
these three before sending one back.

1. Whether the failing test file is in the branch's diff (`git diff --name-only origin/develop...HEAD`)
2. Whether it is green when run alone (`npx vitest run <file>; echo $?`)
3. How many full suites are running at once (`ps -ax -o command= | grep 'vitest run'`)

- Load reds often appear as `Test timed out in 5000ms` (e.g. a test that only shells out with
  `spawnSync`), but tests that observe real process liveness or shared state show an assertion
  failure instead. "An assertion failed, so it is real" does not hold
- The `cpu.heavy` mutex serialises gates against each other only. An `npm run test:unit` started by a
  worker itself is not counted, so several still run at once despite the mutex
- For a run that looks stuck, take `ps -o pid,etime,time,%cpu -p <pid>` twice with time in between;
  if CPU time does not move, treat it as hung. After stopping it, wait until no other vitest is
  running and re-run serially
- A test that grabs a fixed-name shared resource (a tmux socket name, a port, a `/tmp` path, a lock
  name) collides with the same test in another checkout. Resources live at machine scope and are not
  partitioned per worktree. In a new test, include the pid or a temporary directory in the name
- A test that probes a free port, closes it, and binds it again later can lose that port to another
  test or a parallel worktree in between. A probe is not a reservation. Keep the bind held and pass
  it on, or accept bind failures with a retry
- Do not edit sources while a full suite is running. vitest transforms lazily, so it runs "new tests
  × old sources" and produces one or two plausible reds. Pulling in with `git merge` is also an
  edit, including documents tests read such as `CHANGELOG.md` and `docs/module-reference.md`
  (`grep -rln 'CHANGELOG\.md\|module-reference\.md' tests/unit/`). If only one or two are red, compare
  the summary's `Start at` with the time you edited
- Take the final verdict from one pass that contains no edits (chaining lint → typecheck → test:unit
  into a single command means you cannot touch anything in the middle)
- If a test that stages a race fails under high load with "the race did not happen", add threads on
  the disturbing (writer) side. Load steals not total CPU but the continuity of a single thread;
  more iterations or a bigger tree is weaker. Do not treat "could not observe the race" as a
  failure: report it and skip, and prepare a separate deterministic path that does not depend on the
  race (e.g. a child with `chmod 0o000` that reliably blocks the scan). Also check that this path
  does not stop working as root and get skipped in CI (whether `<file> (N tests)` carries
  `| N skipped`)

### Show that a test is not vacuous with mutation injection

Green is consistent both with "the guard worked" and with "the guard did nothing". When the defect
you should fix is exactly a vacuous green, green alone cannot say you are done.

- Run a control (no mutation) and at least 2 mutations (one that causes the violation, one that
  reproduces the earlier defect condition), and put the results in a table. Some cases staying green
  is normal only when you can explain individually that the case completes under that condition
- Do mutations on a throwaway copy (`git worktree add --detach <tmp> <branch>`), not in the working
  tree. If you must do it in the working tree, back the file up with `cp` before mutating (how to
  check the restore is in [contract.md 2-4](../../orchestrate/contract.md)). `git checkout --
  <file>` restores tracked files to HEAD including your uncommitted implementation, and fails for
  untracked files, leaving the mutation behind
- Replace by exact match and an occurrence-count check, not with sed (see "Verifying a bulk
  replacement" below)
- If a mutation stays green, first look for another guard on the same path that gives the same
  result. If one exists, disable it at runtime (call its `reset*()` if the module has one) before
  injecting
- Mutation injection shows only that the assertion you wrote is not vacuous; it does not show that
  the assertions cover the claims written in comments/JSDoc. In particular, for "X does not happen /
  is safe" claims and for values listed in an allowlist (whether each was measured), write down
  "what input would break this" one by one and turn it into a test. Anchor structural tests on the
  import statement, not on bare string equality
- A mutation that breaks structure (a frame's vertical bars, rules, positions) goes empty later when
  code that reads the same structure as a boundary is added, changing the result for another reason.
  When you add code that reads a structure, grep whether existing mutation injection breaks the same
  structure and replace it with a structure-preserving mutation (one character of a label, etc.).
  Do not dismiss an existing test that went red by flipping the expectation; measure the reason
- For a change that rewrites a decision rule (detection, readiness, regex), run the old and the new
  logic over every matching real capture in `tests/fixtures/` and count those whose decision changed
  (T→F / F→T). Copy the old logic into a scratchpad script and run `npx tsx <script>.mts` with cwd at
  the worktree. If anything outside the intended set appears, write the validity of each item and
  whether a test asserts it in the PR body. Also check whether an existing sweep test excludes some
  fixtures (`.reconstructed.` and so on)
- Test names and docstrings ("pin the production topology" and so on) are claims, not evidence.
  `vi.resetModules()` can create only a second module instance, not a webpack chunk boundary. Judge
  whether module-scope state is shared across the bundle boundary by grepping `.next/server/chunks`
  (whether another copy exists, how many times the initializer is called)
- One line of a guard's allowlist is in many cases the claim "the document/code says so", and the
  guard does not verify it. If the line's reason asserts a state, back it up by grepping. When
  aligning with "same as the precedent", read the document the precedent relied on, not the
  precedent's line. Prose notes cannot be guarded, so leave the practice of updating both in the same
  commit as a comment

### Mocks and test environment traps

- A `vi.mock('<path>', () => ({ ... }))` factory is a partial mock that freezes the exports as of
  that moment. When you add a new export to a child module and use it from the parent, only another
  suite that partially mocks the child fails with `No "<name>" export is defined on the mock` (it
  does not happen in that suite alone). Before adding, find factory-shaped mocks with
  `grep -rln "vi.mock('@/<child path>'" tests/`, and if they are out of scope, change the route
- The global next-intl mock in `tests/setup.ts` returns the key as-is and does not render
  interpolated params (the key has no placeholder). A test asserting a param-derived value (an error
  code, a count) re-mocks next-intl at the top of the file so the param is visible. The mock cannot
  tell a missing dictionary key/placeholder, so verify that separately with the real dictionary
  tests (`tests/unit/i18n/`)
- Fake timers cannot advance child-process completion. An integration test that runs a real
  poller/checker stubs what calls real tmux after an await (`probeGeometryDelegation` in
  `@/lib/tmux/geometry-delegation`, etc.). Without a stub, ticks continue after
  `advanceTimersByTimeAsync` returns and the save runs after teardown closed the DB. When "ticks ran
  but there is neither a row nor a log", check whether the function's await gained new real I/O
- React 19 does not flush a state update outside `act()` immediately. Advance timers with
  `await act(async () => { await vi.advanceTimersByTimeAsync(ms) })`. A negative assertion
  (`not.toBeInTheDocument()`) passes falsely without act ("the update just was not flushed"). Fixing
  only the one that failed moves the symptom to its neighbour, so fix the same shape in the same
  describe together
- When a route handler starts with `await params`, the `void GET(req, ctx); expect(...)` premise
  that "everything up to the first await is synchronous" breaks. Use `await GET(...)`. If the client
  page uses `use(params)`, render it with
  `await act(async () => { render(<Suspense fallback={null}>...</Suspense>) })`. Do not skip tests
  that broke in the migration; fix the test side
- In a keyboard/focus test, firing `fireEvent` straight at an element that does not have focus hides
  a defect where all key operations fail in real use. Send the event to the element that actually
  has focus. In this environment (React 19, jsdom, RTL), `el.focus()`, `fireEvent.focus` and
  `fireEvent.focusIn` all reach React's `onFocus`, so prefer `el.focus()` / `el.blur()`, which
  reproduce the Tab path as-is. An implementation that adds a bare `addEventListener('focus')` on
  the parent does not work in reality either, because focus does not bubble (an implementation
  problem, not a test one). `.focus()` also hits an element with `tabIndex=-1`, so check separately
  with `tabIndex` that Tab reaches it

### What only build and the static guards see

- When a module read by the browser side (`src/hooks`, `src/components`) transitively pulls in a
  node-only module (logger → env → fs, etc.), only Next's `npm run build` fails with
  `Can't resolve 'fs'`. lint, typecheck and unit pass, and checking with esbuild's metafile is a
  different thing from Next's webpack decision. When the change includes something the client
  reads, run `npm run build` in your worktree and split the client-read lib into pure functions that
  do not pull logger / env / db (example guard:
  `tests/unit/guards/use-auto-yes-client-imports-3748.test.ts`)
- `scripts/check-token-discipline.mjs` exempts only files whose name contains `Terminal` from the raw
  palette check. Splitting a `*Terminal*` file makes the merely moved lines a violation. Include
  `Terminal` in the destination name too, or run `node scripts/check-token-discipline.mjs` (not in
  the contract's default gates)
- Some test files intentionally contain NUL bytes (tests that reject control characters and so on).
  grep silently skips them as binary, so when you use a grep count as the completion criterion, add
  `grep -a`. Decide the presence of NUL with python rather than the shell
  (`b'\x00' in open(f, 'rb').read()`) (zsh's `$'\x00'` collapses to the empty string). Back the
  completion of a migration with typecheck as well as grep

### Verifying a bulk replacement

The guard that verifies the replacement count itself can produce a false PASS. For a handful of
places, use the Edit tool's exact-match replacement (it fails loudly when there is no match). Use sed
only when the same pattern occurs in many places: check the pre-replacement count against the
expected value → replace → confirm the old pattern is 0 and the new pattern has the expected count.

- zsh does not word-split an unquoted variable. `FILES="a.ts b.ts"; grep -c x $FILES` treats it as
  one file name. Use an array (`files=(a.ts b.ts)`) or `${=FILES}`
- `grep -c` counts matching lines, not occurrences. With multiple files it prints `file:count`, so
  add them with `awk -F: '{s+=$2} END{print s}'`. `$(grep -c ... || echo 0)` becomes `"0\n0"`, which
  errors in a numeric comparison, makes the `if` false, and lets the guard through
- When sed's delimiter collides with the pattern (e.g. `s|...|...|` on a markdown table row), you get
  `bad flag in substitute command`

### E2E (Playwright)

- Without `CI`, the reporter is `html` (which opens on failure by default), and a single failing test
  starts the report server (port 9323) and the process does not return. When an agent runs it, use
  `CI=true npx playwright test tests/e2e/<spec>.spec.ts --reporter=line`. If
  `test-results/.last-run.json` is written but the `playwright test` process is still alive, this is
  the symptom
- The isolated server that `playwright.config.ts` starts has 0 worktrees, so a spec that depends on
  a worktree silently skips with `test.skip(true, 'No worktrees available')`. A spec that "passed"
  that way verified nothing. To get into the screen, mock `/api/` with `page.route` in the browser
  and go straight to `/worktrees/<id>` (the shape in
  `tests/e2e/fixtures/terminal-split-helpers.ts`). Registering a worktree with the server makes it
  visible to destructive specs running in parallel
- Change the port with `CM_E2E_PORT` (3000 is rejected). Do not start a dev server by hand to measure
  dimensions. Explicitly drop inherited production environment variables with
  `env -u CM_DB_PATH -u CM_ROOT_DIR ...`
- `addInitScript` runs in every document, so an init script that clears localStorage also clears the
  values of a test that checks persistence with `page.reload()`. Use a `sessionStorage` flag to run
  it only the first time
- Do not press a toggle without checking the initial state (if the panel is already open, pressing
  closes it). Write "open it if it is not open", and wait for visibility with
  `expect(...).toBeVisible()`. Place the caret with `setSelectionRange()`, not the Home/End keys
  (the assignment differs on macOS Chromium)
- Show that a CSS fix works by removing the class at runtime and measuring again (negative control).
  A real input such as Ctrl+wheel zooms the whole page and skews later measurements, so dispatch a
  synthetic `WheelEvent({ ctrlKey: true })`
- A change that adds an element (especially a vertical row) to the UI silently breaks the dimension
  acceptance criteria (height thresholds, tap areas) written into e2e by past Issues. The
  verification gates do not include e2e, so run the related spec locally and read the exit code. For
  a red, confirm attribution with a control that runs the same spec on a branch without the change.
  Do not loosen the thresholds in `tests/e2e/` to make it pass (for parallel Issues, see
  [plan-check.md 1-4](../../orchestrate/plan-check.md))

### Verification with a real TUI and tmux

- Only `tmux -L <dedicated socket>` isolates. Agents run inside a tmux pane, so `$TMUX` always
  points at the production server, and environment variables that move the temporary directory are
  ignored. Do not run subcommands that stop the whole server without a socket ([contract.md
  2-5](../../orchestrate/contract.md). `tests/unit/config/tmux-live-test-safety.test.ts` rejects the
  forbidden spellings in `tests/`, `scripts/`, `docs/`, `.claude/` and so on, so it also catches you
  when you write the procedure into a document)
- The preparation block and the teardown block are separate processes. `unset TMUX` in preparation
  does not affect teardown, so even ad-hoc bash calls tmux with `-L` every time
- To point production code that takes no socket argument (`src/lib/tmux/tmux.ts` calls
  `execFile('tmux', ...)` through PATH) at a private server, put a shim that adds `-L <label>` and
  `exec`s the real tmux at the head of PATH (it reaches it regardless of `$TMUX`). If the shim records
  argv, you can even count calls the production code has no counter for. Assert every time that the
  forwarding works (the private side has the session and the default server side does not)
- `-S <absolute path>` hits the unix socket path length limit (about 104 bytes on macOS), so it cannot
  be used from a deep path under the repo. Use `-L <label>`
- To raise `history-limit` on a private server, do it per session rather than as a server-wide
  option: empty `new-session` → `set-option -t '=<name>:' history-limit N` → `new-window` with the
  real pane → `kill-window` the first window
- Capture a real TUI at the same pane size as production (200x1000). The default 120x40 cannot put
  the dialog, the panel fixed at the bottom of the screen and the composer on the same screen, so
  bugs in the detection layer do not reproduce. After `new-session -x 200 -y 1000`, fix the size with
  `set-option -t '=<name>:' window-size manual` and `resize-window`, then capture with
  `capture-pane -p -S -1200`
- Right after starting, the shell may not have drawn its prompt yet and the launch command you sent
  is eaten (`#{pane_current_command}` stays the shell). Wait for the prompt line or send Enter again.
  On a 1000-row pane, `capture-pane -S -40` can look empty, so capture at least `-S -200` and drop the
  blank lines
- Do not clear the first trust dialog with Enter alone. Claude has a screen whose default cursor sits
  on `No, exit`, and Enter as-is ends claude (the same reason `resolveClaudeTrustDialogKeys` reads the
  distance between the cursor and the `Yes` line from the screen). Check the cursor's line in the
  capture, move with Up/Down to `Yes, I trust this folder`, and confirm with Enter (the same
  procedure as the ja guide's section 「tmux は私設のサーバーを通常の環境で起こす」,
  [uat-isolation.md](../../user-guide/uat-isolation.md)). Do not send commands that change settings
  (`/model` and so on). While the dialog is up, the `send-keys` string appears nowhere and is eaten
- A detection parser fixture built from the Issue's prose makes the fixture and the parser agree with
  each other, so both unit and e2e stay green while the real machine breaks (row order, CLI version
  differences). Check the fixture's provenance (whether it was captured on a real machine) before the
  PR, and if it came from prose, verify on the real machine before merging. Mask e-mail addresses and
  the like when you pass a real frame
- Under `tests/` there are suites that walk fixture directories recursively and pin counts and names,
  so merely placing a fixture makes another suite red. Before placing one, list the suites that walk
  with `grep -rln readdirSync tests/ | xargs grep -ln fixtures` and read what they assert (how to
  write the contract: [contract.md 2-4](../../orchestrate/contract.md))
- For the pre-fix (HEAD) control, extract without rewriting the repo's files with
  `git archive HEAD src tsconfig.json package.json | tar -x -C <scratch>/baseline`, symlink
  `node_modules`, and run the same driver (for a unit control, also extract `vitest.config.ts`,
  `tests/setup.ts` and `tests/helpers`). Read the real modules with
  `./node_modules/.bin/tsx --tsconfig <root>/tsconfig.json driver.mts` and `await import()`. Hook
  events can be verified by receiving them with a small http listener instead of starting a server.
  A CLI may rewrite its own settings file (recent models and so on), so back it up before starting
  and restore it afterwards

### Measuring server load

- To measure CPU, start with a production build (`npm run build && npm run build:server` → `node
  dist/server/server.js`). In dev mode webpack takes the CPU
- Isolation: a dedicated port, `CM_DB_PATH` under `<repo>/data/` (the DB path check rejects `/tmp`
  and `/var`, so the scratchpad cannot be used), and the PATH shim for tmux above. Do not point
  `WORKTREE_REPOS` at a directory inside the repo (the startup scan pulls the real repository's
  worktrees into the isolated DB)
- When feeding a capture fixture into the pane, drop the trailing blank lines (it is judged an empty
  frame and every session becomes non-running, producing a result that is too light). Copy the
  request URL and query from the hook source. Check that your own argument parser reads `--key value`
- Take a zero-load control (0 calls, 0% CPU) first, and then attribute every measured number to the
  target. Receive traffic with a raw `http.request` that adds up received chunks, not `fetch` (which
  decompresses and discards the encoded length). CPU is the difference of `ps -o cputime= -p <pid>`
  before and after; child processes (the tmux server) do not go into the server's value, so measure
  them separately
- Write the pass/fail criterion before measuring. Before starting, record the state of ports, the
  entries directly under `$HOME` and `~/.commandmate`, and `tmux -L <label> ls`; verify the cleanup
  by the difference after finishing

## Troubleshooting

### Server Won't Start

```bash
# If the port is in use: stop it if it is this checkout's server (another checkout's is not stopped; the script says where it runs)
CM_PORT=3000 ./scripts/stop-server.sh

# Reinstall dependencies
rm -rf node_modules package-lock.json
npm install

# Clean up the build
rm -rf .next
npm run build
```

Only when `stop-server.sh` cannot be used, stop it by hand. This looks the PIDs up once, shows them
(`p` lines) with their working directories (`n` lines), and stops those same PIDs when you answer
`yes`. With nothing listening it does nothing. If one belongs to another checkout, do not answer
`yes`: stop it from there, or use another port. Without `-sTCP:LISTEN`, connected clients such as
your browser would be included.

```bash
pids=$(lsof -nP -iTCP:3000 -sTCP:LISTEN -t | paste -sd, -)
if [ -n "$pids" ]; then
  lsof -a -d cwd -p "$pids" -Fpn
  printf 'Type yes if all of them are your server: '
  read -r answer
  if [ "$answer" = yes ]; then kill -9 $(echo "$pids" | tr ',' ' '); fi
fi
```

### Database Errors

```bash
# Reset the database
rm -f data/db.sqlite
npm run db:init
```

### Worktrees Not Detected

Verify that `CM_ROOT_DIR` is correctly set:

```bash
# Check environment variable
cat .env | grep CM_ROOT_DIR

# Check if the directory exists
ls -la $CM_ROOT_DIR

# Check if git worktrees exist
cd $CM_ROOT_DIR && git worktree list
```

### WebSocket Connection Errors

```bash
# Check if the WebSocket server is running
curl -I \
  -H "Connection: Upgrade" \
  -H "Upgrade: websocket" \
  http://localhost:3000/

# Check errors in the browser console
# Developer Tools > Console tab
```

### External Access Security

When making externally accessible, configure reverse proxy authentication.
See the [Security Guide](../../docs/security-guide.md) for details.

## Performance Checks

### Page Load Time

Check using browser developer tools:

1. Press F12 to open developer tools
2. Open the Network tab
3. Reload the page
4. Check DOMContentLoaded and Load times

**Goals**:
- DOMContentLoaded: < 1 second
- Load: < 2 seconds

### Memory Usage

```bash
# Check Node.js process memory usage
ps aux | grep "tsx server.ts" | awk '{print $6}'
```

**Goal**: < 500MB

### Database Size

```bash
# Check database size
du -h data/db.sqlite
```

## Completion Checklist

After completing all verifications, check the following:

- [ ] Development server starts
- [ ] HTTP endpoints are accessible
- [ ] Worktree list can be retrieved
- [ ] Messages can be sent and received
- [ ] WebSocket connection works
- [ ] Unit tests pass
- [ ] Integration tests pass
- [ ] E2E tests pass
- [ ] UI displays correctly
- [ ] No errors in browser console

## Next Steps

After verification is complete:

1. **Deploy to Production**
   - See the [Deployment Guide](../DEPLOYMENT.md)
   - Check the [Production Checklist](./PRODUCTION_CHECKLIST.md)

2. **Customization**
   - Customize UI components
   - Adjust Claude CLI settings
   - Customize tmux settings

3. **Monitoring**
   - Monitor logs
   - Track performance
   - Monitor errors

---

If issues occur, please report them on [GitHub Issues](https://github.com/kewton/CommandMate/issues).
