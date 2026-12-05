[日本語版](../../internal/MANUAL_TESTING_GUIDE.md)

# Manual Testing Guide - Prompt Handling Feature

This guide explains how to manually test the interactive prompt handling feature (Phase 1: Yes/No prompts).

## Prerequisites

1. **Database Migration**: Ensure the database migration has been applied:
   ```bash
   npx tsx scripts/init-and-migrate.ts
   ```

2. **Server Running**: Start the development server:
   ```bash
   npm run dev
   ```
   The server should start on http://localhost:3000

3. **Claude CLI**: Have Claude CLI installed and available in your PATH:
   ```bash
   claude --version
   # Should show: claude-cli v2.0.42 or higher
   ```

## Test Scenario 1: Basic Yes/No Prompt

### Setup
1. Create a test worktree using the UI or via git:
   ```bash
   cd /path/to/your/repo
   git worktree add ../test-prompt-feature test-prompt-feature
   ```

2. Open the MyCodeBranchDesk UI in your browser:
   ```
   http://localhost:3000
   ```

3. Navigate to the test worktree detail page

### Test Steps

#### Step 1: Send a message that triggers a prompt
Send the following message to Claude:
```
Please create a new file called test.txt with the content "Hello World"
```

Claude should respond with something like:
```
Would you like me to create this file? (y/n)
```

#### Step 2: Verify prompt detection
- **Expected**: The prompt should be displayed with:
  - ⚠️ Yellow background card
  - "Confirmation from Claude" header
  - Question text: "Would you like me to create this file?"
  - Two buttons: "Yes" and "No"
  - Status: Pending (buttons enabled)

#### Step 3: Answer "Yes"
- Click the "Yes" button
- **Expected**:
  - Loading indicator appears ("Sending...")
  - Buttons become disabled
  - After ~1 second, the prompt card updates to show:
    - "✅ Answered: yes"
    - Buttons are replaced with answered status
  - Claude continues execution in the background
  - A new Claude response appears with the result

#### Step 4: Verify database persistence
Check the database to verify the prompt was saved correctly:
```bash
sqlite3 mcbd.db
SELECT id, message_type, prompt_data FROM chat_messages WHERE message_type = 'prompt' ORDER BY timestamp DESC LIMIT 1;
```

**Expected output** (formatted):
```json
{
  "type": "yes_no",
  "question": "Would you like me to create this file?",
  "options": ["yes", "no"],
  "status": "answered",
  "answer": "yes",
  "answeredAt": "2025-01-17T..."
}
```

## Test Scenario 2: Answering "No"

### Test Steps
1. Send a message that triggers a destructive operation:
   ```
   Delete all .log files in this directory
   ```

2. Claude should ask for confirmation:
   ```
   This will delete X files. Are you sure? (yes/no)
   ```

3. Click the "No" button

4. **Expected**:
   - Prompt updates to show "Answered: no"
   - Claude receives "n" and stops the operation
   - Claude responds with something like "Operation cancelled"

## Test Scenario 3: Multiple Prompts

### Test Steps
1. Send a complex request that requires multiple confirmations:
   ```
   Create a new feature branch, make some changes, and push to remote
   ```

2. Claude may ask multiple prompts:
   - "Create new branch feature-xyz?" (y/n)
   - "Push to remote?" (y/n)

3. Answer each prompt in sequence

4. **Expected**:
   - Each prompt appears one at a time
   - Previous prompts show "Answered" status
   - Current prompt shows interactive buttons
   - System handles sequential prompts correctly

## Test Scenario 4: WebSocket Real-time Updates

### Setup
1. Open the same worktree detail page in two browser tabs

### Test Steps
1. In Tab 1: Send a message that triggers a prompt
2. In Tab 2: Observe the UI

3. **Expected**:
   - The prompt appears in both tabs immediately (via WebSocket)
   - Answer the prompt in Tab 1
   - Tab 2 should update to show "Answered" status without refresh

## Test Scenario 5: Error Handling

### Test 5a: Network Error
1. Stop the backend server: `pkill -f "tsx server.ts"`
2. Try to answer a pending prompt
3. **Expected**: Error alert "Failed to send the response. Please try again."

### Test 5b: Already Answered
1. Answer a prompt successfully
2. Try to answer it again via API (using curl or Postman):
   ```bash
   curl -X POST http://localhost:3000/api/worktrees/test-worktree/respond \
     -H "Content-Type: application/json" \
     -d '{"messageId": "message-id-here", "answer": "yes"}'
   ```
3. **Expected**: 400 error "Prompt already answered"

## Test Scenario 6: Pattern Detection

Test all 5 prompt patterns to ensure they're detected correctly:

### Pattern 1: (y/n)
Send: `Create a backup? (y/n)`
**Expected**: Detected as yes/no prompt

### Pattern 2: [y/N]
Send: `Overwrite existing file? [y/N]`
**Expected**: Detected with default option "no"

### Pattern 3: [Y/n]
Send: `Install dependencies? [Y/n]`
**Expected**: Detected with default option "yes"

### Pattern 4: (yes/no)
Send: `Delete this permanently? (yes/no)`
**Expected**: Detected as yes/no prompt

### Pattern 5: Approve?
Send:
```
I will run the following command:
  rm -rf /tmp/cache
Approve?
```
**Expected**: Detected as yes/no prompt

## Test Scenario 7: Polling Behavior

### Test Steps
1. Send a message to Claude that takes time to process
2. Observe the browser's Network tab (WebSocket connection)
3. **Expected**:
   - Polling starts after sending message
   - Polling stops when prompt is detected
   - Polling resumes after answering prompt
   - Polling stops when final response is received

## Verification Checklist

After completing all test scenarios, verify:

- [ ] Prompts are detected correctly for all 5 patterns
- [ ] UI displays prompts with yellow theme and buttons
- [ ] "Yes" button sends "y" to tmux
- [ ] "No" button sends "n" to tmux
- [ ] Prompt status updates to "answered" after response
- [ ] Database stores prompt data correctly
- [ ] WebSocket broadcasts updates to all connected clients
- [ ] Polling stops when prompt detected
- [ ] Polling resumes after answering
- [ ] Error messages display correctly
- [ ] Multiple prompts in sequence work correctly
- [ ] Already-answered prompts show correct status
- [ ] Case-insensitive input works (YES, yes, Y, y all accepted)

## Known Limitations (Phase 1)

- Only yes/no prompts are supported (no multiple choice or text input)
- Prompts must match one of the 5 defined patterns
- Nested or complex prompts may not be detected correctly
- Timeout after 5 minutes of polling (may miss very long-running operations)

## Troubleshooting

### Prompt not detected
- Check tmux output: `tmux capture-pane -t mcbd-worktree-name -p -S -100`
- Verify the prompt matches one of the 5 patterns
- Check server logs for detection errors

### Response not sent to Claude
- Verify tmux session is running: `tmux list-sessions`
- Check server logs for tmux send-keys errors
- Verify session name format: `mcbd-{worktree-id}`

### WebSocket not working
- Check browser console for WebSocket errors
- Verify server is running and accessible
- Check that port 3000 is not blocked by firewall

## Real-Machine UAT Pitfalls

### A detection fix deserves suspicion of an empty pass

- "The false row was not saved after the fix" is not evidence if it was not saved before the fix either. Use a `CM_LOG_LEVEL=debug` log (that decision's own log line) to verify that the stimulus reached the decision you changed.
- Take the decisive evidence from an offline reproduction that runs saved real frames through the shipping code (it uses no quota). The pane's tail remains in the prompt line's `content`, so open the production DB with `mode=ro` and pull the target row out. Split the reproduction into two stages matching what you want to check.
  - Checking the generic parser alone: if what you fixed is the generic `detectPrompt` itself, run only that. A box-framed dialog returns `isPrompt=false` as-is, so pass it through `stripBoxDrawing` first. This is not the same result as Auto-Yes.

    ```ts
    const det = detectPrompt(stripBoxDrawing(stripAnsi(raw)), buildDetectPromptOptions('claude'));
    ```

  - Checking the same decision as Auto-Yes / the poller: the real path is `detectPromptOnCleanFrame` (`src/lib/polling/response-checker.ts`) that `src/lib/auto-yes-poller-tick.ts` receives; after the generic parser it applies tool-specific decisions such as rejecting a quoted numbered list in the live area (`isQuotedNumberedPrompt`). To show "Auto-Yes does not answer", pass the frame through this shared entry. Do not substitute the generic `detectPrompt` result.

  `npx tsx --tsconfig <worktree>/tsconfig.json <script>.ts` resolves `@/` (`.mts` cannot resolve the exports). In either stage, always put the real dialog that remains side by side as a positive control (to show it is not just rejecting everything).
- Use a real-machine turn only for a path the reproduction cannot show (such as a real poller reading a real pane), and shape the stimulus so that a candidate arises (a question line and numbered options).
- Do not decide turn completion by matching the `❯` character on the screen (it hits the line where the text you sent was echoed). Look at the assistant row appearing in the DB. Do not use a pane grep for the start decision either, because it hits words in your own request text.

### UAT for the input field and layout

- A UAT that changes the input field or the layout of the body must not pass on height/area numbers alone. Actually type 3–5 lines of text and look at the usable width and the position of the tools in a screenshot. Draw the typing state in the mock too.
- The slash-command palette opens when the input field's `onChange` sees the value (when it starts with `/` and contains no space; also `$` on codex). Both `fill()` and `pressSequentially` open it, so once you enter a value starting with `/`, operate on the premise that it opened (the "Playwright harness traps" below). To check per-key behaviour (selecting with arrows, confirming with Enter), use real keys (`pressSequentially` / `press`).
- On the mobile detail screen's input field, Enter is a newline. Send with `[data-testid=send-message-button]`.
- The safe area (`env(safe-area-inset-*)`) can be reproduced with Chromium's CDP. Existing computed values do not take it until you `reload`. Verify first with a probe that it works (measuring while it is ignored makes everything green).

  ```js
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 34 } });
  await page.reload();
  // probe: padding-bottom: env(safe-area-inset-bottom, 0px) computes to '34px'
  ```

- Do not create the "it breaks when reverted before the fix" control by swapping classes. Tailwind removes unused classes from the served CSS, so the restored class does not take effect. Reproduce the pre-fix computed value with an inline style, and set it back to empty and measure again after measuring.

### Browser automation

- A tab opened from a Chrome extension can have `document.visibilityState === 'hidden'`, and a fetch that waits for `visibilitychange` does not run, leaving the chat and History stuck on their skeletons (the product is correct). Add the following on every navigation.

  ```js
  Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => 'visible' });
  Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => false });
  document.dispatchEvent(new Event('visibilitychange'));
  ```

- When a Chrome extension serves a stale screen from the Service Worker cache and freezes, use Playwright MCP (a separate browser). When Playwright MCP cannot be used because another session holds the profile lock, use the worktree's `node_modules/playwright` directly from a Node script (you can freely create contexts such as `devices['iPhone 13']`).
- Playwright MCP's `[ref=…]` easily expires on the next operation. Operate with a CSS/role selector (`[data-testid=…]`, `[role="menuitemradio"]:has-text(…)`) or `browser_evaluate`.
- `browser_run_code_unsafe` has no `setTimeout` or `URL` (wait with `page.waitForTimeout`). Even if it fails, the operation just before it already executed, so if it fails after sending, check the number of arrivals in the server log before re-running. `filename` is the argument for the file whose code is read, not the destination for the result. Even if a route handler throws, the request passes through to the server.
- Network and console records are captured from the moment you call them. Start recording before reloading.

### Playwright harness traps

The first failure is sometimes a harness mistake. Check the following before suspecting the implementation.

- `page.addInitScript` runs on every reload. In a "persists after save and reload" check, putting the saved value in an init script resets it to the initial value every time. Open the page to create the origin, then set it once with `page.evaluate` and `localStorage.setItem`, and `reload`. To keep a measurement helper (`window.__uat` etc.), put it in an init script instead.
- Deletions and other confirmations use the in-app `[data-testid="confirm-dialog-confirm"]`, not the browser's `confirm()`. `page.once('dialog', …)` does not confirm it.
- If a `release-notes/*.json` newer than the `package.json` version the previous UAT put in place remains, `tests/unit/release-notes/release-notes-files.test.ts` fails. Back it up, re-run, and keep both results.
- Virtual lists delay mounting rows off-screen or the last row, and `querySelectorAll` misses them. Before deciding "0 buttons", scroll to the row and record that the row exists as a positive control. If a testid does not find it, reverse-look-up a text node from the visible string and follow it with `closest()`.
- The chat of a worktree whose session ended puts the rows inside a "Previous session (N)" fold (an isolated worktree that was only seeded is always in this state). Open `[data-testid="chat-previous-session-toggle"]` first and then look.
- The same role's element has different testids per surface (e.g. the pending bubble is `chat-pending-retry` on the chat surface and `pending-retry` in the PC detail History). Do not look on only one side.
- `context.setOffline(true)` does not cut the loopback WebSocket.
- Entering a `/`-prefixed string such as `fill('/model')` in the input field leaves the slash-command palette open, covering cards and dialogs that appear later. Close it with Escape before sending.
- For the clipboard, after `context.grantPermissions(['clipboard-read','clipboard-write'])` and before the click, put `writeText('__SENTINEL__')`, then read it with `readText()` after the click. If the sentinel remains, nothing was written.
- Group headings and the like are uppercased with CSS, so do not count them by text equality. Display settings can be injected: language via the `locale` cookie (`ja` / `en`), theme via `localStorage.theme`, sidebar width via `localStorage['mcbd-sidebar-width']`, and the `/sessions` tile view via `localStorage['mcbd-sessions-view-mode']='tile'`.

## Next Steps (Phase 2)

Future enhancements to test:
- Multiple choice prompts
- Text input prompts
- Custom button labels
- Prompt templates and patterns
- Prompt history and analytics
