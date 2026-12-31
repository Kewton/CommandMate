/**
 * Claude Code CLI tool implementation
 * Wraps existing claude-session functionality into the ICLITool interface
 */

import { BaseCLITool } from './base';
import { answerClaudeAutoDefaultNudgeUntil } from './claude-auto-default-nudge';
import { resolveLivenessSpec } from './liveness-spec';
import { probeSessionLiveness } from './session-liveness';
import { readSessionIdentity } from '../tmux/tmux';
import type { CLIToolType, IImageCapableCLITool, NotRunningExplanation } from './types';
import type { NavigationKeySpec } from '@/types/cli-tool-contracts';
import { CLAUDE_NAVIGATION_KEY_VALUES } from '@/types/terminal-keys';
import {
  isClaudeInstalled,
  isClaudeRunning,
  startClaudeSession,
  sendMessageToClaude,
  stopClaudeSession,
  type ClaudeSessionOptions,
} from '../session/claude-session';

/**
 * Claude Code CLI tool implementation
 * Uses existing claude-session module for compatibility
 */
export class ClaudeTool extends BaseCLITool implements IImageCapableCLITool {
  readonly id: CLIToolType = 'claude';
  readonly name = 'Claude Code';
  readonly command = 'claude';

  /**
   * Declare the base pad plus `s` (Issue #2297).
   *
   * The one screen that needs it is `/model`, whose footer reads
   * `Enter to set as default · s to use this session only · Esc to cancel`
   * (measured on 2.1.259 and 2.1.260 at the production 200x1000 geometry). On
   * that overlay `Enter` rewrites `model` in `~/.claude/settings.json`
   * (Issue #1495), so before this Issue the chat surface's dialog card could
   * send the key that changes the user's global default and had no way at all to
   * send the key that does not.
   *
   * The rest of the declaration is `NAVIGATION_KEY_VALUES`, untouched — see
   * {@link CLAUDE_NAVIGATION_KEY_VALUES} for why `s` is not simply added to the
   * shared pad (it is a live binding on copilot's session picker, and a bare
   * letter in opencode's composer).
   */
  navigationKeys(): NavigationKeySpec {
    return { keys: CLAUDE_NAVIGATION_KEY_VALUES, leaderKey: null };
  }

  /**
   * Check if Claude CLI is installed
   * Uses existing isClaudeInstalled function for compatibility
   */
  async isInstalled(): Promise<boolean> {
    return await isClaudeInstalled();
  }

  /**
   * Check if Claude session is running for a worktree
   *
   * @param worktreeId - Worktree ID
   * @returns True if session is running
   */
  async isRunning(worktreeId: string, instanceId?: string): Promise<boolean> {
    return await isClaudeRunning(worktreeId, instanceId);
  }

  /**
   * Issue #5027. Claude's `isRunning` reads the screen as well, so it alone can
   * say no to a session that is there: one whose screen shows Claude has exited
   * (`ended`), or one whose screen could not be read (`unknown`).
   */
  async explainNotRunning(worktreeId: string, instanceId?: string): Promise<NotRunningExplanation> {
    const sessionName = this.getSessionName(worktreeId, instanceId);
    const { state } = await readSessionIdentity(sessionName);
    if (state === 'absent') return 'absent';
    if (state === 'unreadable') return 'unknown';
    const verdict = await probeSessionLiveness(sessionName, resolveLivenessSpec(this.id));
    return !verdict.alive && !verdict.unreadable ? 'ended' : 'unknown';
  }

  /**
   * Start a new Claude session for a worktree
   *
   * @param worktreeId - Worktree ID
   * @param worktreePath - Worktree path
   * @param instanceId - Optional agent instance ID (defaults to primary)
   * @param model - Issue #2771: model to launch with (`claude --model <model>`).
   *   Launch-time only, like antigravity's (#989): the caller must not pass one
   *   for a session that is already running.
   */
  protected async launchSession(worktreeId: string, worktreePath: string, instanceId?: string, model?: string): Promise<void> {
    const options: ClaudeSessionOptions = {
      worktreeId,
      worktreePath,
      instanceId,
      model,
    };

    // Issue #4134: the start only waits for the prompt, so a dialog in front of
    // it costs the whole start budget. Both run: the start decides when it is over.
    // A process already on the dialog starts no launch: `sendMessageToClaude` answers it.
    const start = startClaudeSession(options);
    await answerClaudeAutoDefaultNudgeUntil(this.getSessionName(worktreeId, instanceId), start);
    await start;
  }

  /**
   * Send a message to Claude session
   *
   * @param worktreeId - Worktree ID
   * @param message - Message to send
   * @param instanceId - Optional agent instance ID (defaults to primary)
   */
  async sendMessage(worktreeId: string, message: string, instanceId?: string): Promise<void> {
    await sendMessageToClaude(worktreeId, message, instanceId);
  }

  /**
   * Indicates this tool supports image attachments
   * Issue #474: IImageCapableCLITool implementation
   */
  supportsImage(): true {
    return true;
  }

  /**
   * Send a message with an attached image to Claude session
   * Issue #474: Appends image path as markdown reference
   *
   * @param worktreeId - Worktree ID
   * @param message - Message text
   * @param imagePath - Absolute path to the image file
   * @param instanceId - Optional agent instance ID (defaults to primary)
   */
  async sendMessageWithImage(worktreeId: string, message: string, imagePath: string, instanceId?: string): Promise<void> {
    await this.sendMessage(worktreeId, this.imageMessageBody(message, imagePath), instanceId);
  }

  /**
   * The body {@link sendMessageWithImage} types: the message with the image's
   * markdown reference appended (Issue #4048: the send's record digests it).
   */
  imageMessageBody(message: string, imagePath: string): string {
    const imageMarkdown = `\n![](${imagePath})`;
    return message ? `${message}${imageMarkdown}` : imageMarkdown;
  }

  /**
   * Kill Claude session
   *
   * @param worktreeId - Worktree ID
   * @param instanceId - Optional agent instance ID (defaults to primary)
   */
  async killSession(worktreeId: string, instanceId?: string): Promise<void> {
    await stopClaudeSession(worktreeId, instanceId);
  }
}
