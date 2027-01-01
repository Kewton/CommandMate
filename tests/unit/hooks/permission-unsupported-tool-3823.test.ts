/**
 * The `PermissionRequest` hook allows nothing for a tool Auto-Yes does not
 * support (Issue #3823).
 *
 * Neither gemini nor vibe-local is given a hook today. `allow` runs the command
 * without a dialog, so a request that names one of them anyway must end where
 * every request with no Auto-Yes ends: no decision, no `allow` in History.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '@/lib/db/db-migrations';

let db: Database.Database;
vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: () => db }));

const created: Array<Record<string, unknown>> = [];
vi.mock('@/lib/db/chat-db', () => ({
  createMessage: (_db: unknown, message: Record<string, unknown>) => {
    created.push(message);
    return { id: 'msg-1', ...message };
  },
}));

import { clearAllAutoYesStates, setAutoYesEnabled } from '@/lib/auto-yes-state';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { clearAutoYesPolicyCache } from '@/lib/polling/auto-yes-policy';
import { clearPolicySuppressions } from '@/lib/polling/auto-yes-suppression-state';
import { parsePermissionRequestPayload, type PermissionRequestPayload } from '@/lib/hooks/permission-request-payload';
import {
  decidePermissionRequest,
  resolvePermissionRequest,
  type PermissionRequestSession,
} from '@/lib/hooks/permission-decision-service';
import { clearAgentStopEvents } from '@/lib/session/agent-event-state';

const WT = 'wt-3823-hook';
const session = (tool: CLIToolType): PermissionRequestSession => ({ worktreeId: WT, cliToolId: tool, instanceId: tool });

function bash(): PermissionRequestPayload {
  const parsed = parsePermissionRequestPayload({
    session_id: 's-3823',
    hook_event_name: 'PermissionRequest',
    tool_name: 'Bash',
    tool_input: { command: 'git status', description: 'run a command' },
  });
  if (!parsed) throw new Error('payload failed to parse');
  return parsed;
}

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
  created.length = 0;
  clearAllAutoYesStates();
  clearAutoYesPolicyCache();
  clearPolicySuppressions();
});

afterEach(() => {
  db.close();
  clearAllAutoYesStates();
  clearAutoYesPolicyCache();
  clearPolicySuppressions();
  clearAgentStopEvents();
});

describe('[#3823] a permission hook with Auto-Yes on', () => {
  describe.each(['gemini', 'vibe-local'] as const)('%s', (tool) => {
    it.each(['recommended', 'careful'] as const)('makes no decision under %s', (mode) => {
      setAutoYesEnabled(WT, tool, true, 3_600_000, undefined, tool, mode);

      expect(decidePermissionRequest(session(tool), bash())).toEqual({
        behavior: null,
        reason: 'auto-yes-disabled',
      });
    });

    it('writes no allow to History', () => {
      setAutoYesEnabled(WT, tool, true, 3_600_000);

      expect(resolvePermissionRequest(session(tool), bash()).behavior).toBeNull();
      expect(created).toEqual([]);
    });
  });

  it('control: claude is allowed, and History says so', () => {
    setAutoYesEnabled(WT, 'claude', true, 3_600_000);

    expect(decidePermissionRequest(session('claude'), bash())).toMatchObject({ behavior: 'allow', reason: 'auto-yes' });
    expect(resolvePermissionRequest(session('claude'), bash()).behavior).toBe('allow');
    expect(created).toHaveLength(1);
  });
});
