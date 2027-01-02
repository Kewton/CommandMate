/**
 * The `--model` a session's agent was launched with, kept on the tmux session
 * (Issue #4506).
 *
 * The session is the one place that lives as long as the value is true: it
 * outlives a server restart, and a new session under the same name starts
 * without it.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import {
  CM_LAUNCH_MODEL_OPTION,
  buildSetSessionOptionArgs,
  buildShowSessionOptionValueArgs,
} from '../session/tmux-session-surface';
import { getErrorMessage } from '../errors';
import { createLogger } from '../logger';

const execFileAsync = promisify(execFile);
const logger = createLogger('tmux-launch-model');

const TMUX_TIMEOUT = 5000;

/**
 * Record the model the launch line about to be typed names. A write tmux
 * refuses does not stop the launch: the agent still starts on that model.
 */
export async function recordLaunchModel(sessionName: string, model: string): Promise<void> {
  try {
    await execFileAsync('tmux', buildSetSessionOptionArgs(sessionName, CM_LAUNCH_MODEL_OPTION, model), {
      timeout: TMUX_TIMEOUT,
    });
  } catch (error: unknown) {
    logger.warn('launch-model:record-failed', { sessionName, error: getErrorMessage(error) });
  }
}

/**
 * The model recorded on a session, or undefined when none was.
 *
 * tmux answers an option that was never set with a non-zero exit and
 * `invalid option` (measured on 3.5a). Any other failure is thrown: read as "no
 * model", it would start the agent on its default one.
 */
export async function readLaunchModel(sessionName: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'tmux',
      buildShowSessionOptionValueArgs(sessionName, CM_LAUNCH_MODEL_OPTION),
      { timeout: TMUX_TIMEOUT },
    );
    return stdout.trim() || undefined;
  } catch (error: unknown) {
    if (getErrorMessage(error).includes('invalid option')) return undefined;
    throw error;
  }
}
