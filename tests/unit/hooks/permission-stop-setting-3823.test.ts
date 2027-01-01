/**
 * A permission request of a tool the operator stopped
 * (`CM_AUTOYES_DIALOG_GATE=<tool>=stop`, Issue #3823).
 *
 * `allow` runs the command with no dialog, so this is where a stop that is missed
 * costs most. Claude's, Codex's and Copilot's hooks and the approvals OpenCode
 * raises over its API all end in `resolvePermissionRequest`. Each must come back
 * with no `allow`, with no `allow` in History, and — unlike an Auto-Yes that is
 * off — with a reason left on the instance: OpenCode's approvals never reach the
 * poller, so without one the notification waits for an answer nobody sends.
 *
 * @vitest-environment node
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { withUsageDeclaration } from '@tests/helpers/usage-declaration';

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
import { runMigrations } from '@/lib/db/db-migrations';
import { detectSessionStatus } from '@/lib/detection/status-detector';
import { adjudicatePendingPermission } from '@/lib/hooks/permission-adjudication';
import {
  decidePermissionRequest,
  resolvePermissionRequest,
  type PermissionRequestSession,
} from '@/lib/hooks/permission-decision-service';
import { clearPermissionDecisions } from '@/lib/hooks/permission-decision-state';
import { parsePermissionRequestPayload, type PermissionRequestPayload } from '@/lib/hooks/permission-request-payload';
import { getAgentEventSource } from '@/lib/hooks/sources';
import { recordDecisionDelivery, resetPendingDecisions } from '@/lib/hooks/sources/pending-decisions';
import type { AgentEventSource, PendingDecision, Verdict } from '@/lib/hooks/sources/types';
import { clearAutoYesPolicyCache } from '@/lib/polling/auto-yes-policy';
import { AUTO_YES_POLICY_UNKNOWN, type AutoYesPolicyLookup } from '@/lib/polling/auto-yes-resolver';
import { clearPolicySuppressions, getLastPolicySuppression } from '@/lib/polling/auto-yes-suppression-state';
import { clearAutoYesHolds, decidePromptPush } from '@/lib/push/prompt-push-gate';
import { clearAgentStopEvents, getStructuredPromptWaiting } from '@/lib/session/agent-event-state';
import { resolvePromptWaiting } from '@/lib/session/prompt-waiting-composition';

const WT = 'wt-3823-stop-hook';
const GATE_ENV = 'CM_AUTOYES_DIALOG_GATE';
const STOPPED = 'stopped-by-operator';
const originalGateEnv = process.env[GATE_ENV];

const HOOK_TOOLS = ['claude', 'codex', 'copilot'] as const;
const API_TOOLS = ['opencode', 'opencode-v2'] as const;
const ALL_TOOLS = [...HOOK_TOOLS, ...API_TOOLS];
const MODES = ['recommended', 'careful'] as const;
const SETTINGS = ['own=stop', '*=stop'] as const;

const session = (tool: CLIToolType): PermissionRequestSession => ({ worktreeId: WT, cliToolId: tool, instanceId: tool });

function request(toolName = 'Bash', toolInput: Record<string, unknown> = { command: 'git status' }): PermissionRequestPayload {
  const parsed = parsePermissionRequestPayload({
    session_id: 's-3823',
    hook_event_name: 'PermissionRequest',
    tool_name: toolName,
    tool_input: toolInput,
  });
  if (!parsed) throw new Error('payload failed to parse');
  return parsed;
}

const turnOn = (tool: CLIToolType, mode: (typeof MODES)[number] = 'recommended'): void => {
  setAutoYesEnabled(WT, tool, true, 3_600_000, undefined, tool, mode);
};
const setGate = (setting: string, tool: CLIToolType): void => {
  process.env[GATE_ENV] = setting.replace('own', tool);
};

beforeEach(() => {
  delete process.env[GATE_ENV];
  db = new Database(':memory:');
  runMigrations(db);
  created.length = 0;
});

afterEach(() => {
  if (originalGateEnv === undefined) delete process.env[GATE_ENV];
  else process.env[GATE_ENV] = originalGateEnv;
  db.close();
  clearAllAutoYesStates();
  clearAutoYesPolicyCache();
  clearPolicySuppressions();
  clearPermissionDecisions();
  clearAutoYesHolds();
  resetPendingDecisions();
  clearAgentStopEvents();
});

describe.each(ALL_TOOLS)('[#3823] %s', (tool) => {
  describe.each(SETTINGS)('%s', (setting) => {
    it.each(MODES)('allows nothing under %s, leaves the reason, writes no History, and is announced', (mode) => {
      turnOn(tool, mode);
      setGate(setting, tool);
      const waitingSince = Date.now() - 1;

      expect(resolvePermissionRequest(session(tool), request()).behavior).toBeNull();
      expect(created).toEqual([]);
      expect(getLastPolicySuppression(WT, tool, tool)).toMatchObject({ reason: STOPPED, mode: null });
      expect(decidePromptPush({ worktreeId: WT, cliToolId: tool, instanceId: tool, waitingSince })).toMatchObject({
        suppress: false,
        reason: 'policy-withheld',
        suppressedBy: STOPPED,
      });
    });
  });

  it('the contract is not read: the reason is this one under each', () => {
    turnOn(tool);
    setGate('own=stop', tool);
    const policies: readonly AutoYesPolicyLookup[] = [
      null,
      { mode: 'off', allowPromptTypes: [], denyPatterns: [] },
      { mode: null, allowPromptTypes: [], denyPatterns: ['git'] },
      AUTO_YES_POLICY_UNKNOWN,
    ];
    for (const policy of policies) {
      const readPolicy = vi.fn(() => policy);
      expect(decidePermissionRequest(session(tool), request(), { readPolicy })).toEqual({
        behavior: null,
        reason: 'policy-suppressed',
        suppressedBy: STOPPED,
        mode: null,
      });
      expect(readPolicy).not.toHaveBeenCalled();
    }
  });

  it('control: with no setting, and with another tool stopped, it is allowed and History says so', () => {
    turnOn(tool);
    expect(resolvePermissionRequest(session(tool), request()).behavior).toBe('allow');
    setGate('own=stop', 'command-code');
    expect(resolvePermissionRequest(session(tool), request()).behavior).toBe('allow');
    expect(created).toHaveLength(2);
    expect(getLastPolicySuppression(WT, tool, tool)).toBeNull();
  });

  it('control: off is still off, and no reason is left', () => {
    setGate('own=stop', tool);
    expect(resolvePermissionRequest(session(tool), request())).toEqual({ behavior: null, reason: 'auto-yes-disabled' });
    expect(getLastPolicySuppression(WT, tool, tool)).toBeNull();
  });
});

describe.each(API_TOOLS)('[#3823] an approval %s raises over its API', (tool) => {
  const pending = (): PendingDecision => ({
    kind: 'permission',
    id: 'per_3823',
    conversationId: 'ses_1',
    subject: { kind: 'permission', toolName: 'bash', toolInput: {} },
    raw: {},
    askedAt: Date.now(),
  });

  /** The tool's own source, its reply recorded instead of sent. */
  async function adjudicate(): Promise<{ sent: Verdict[]; result: Awaited<ReturnType<typeof adjudicatePendingPermission>> }> {
    const sent: Verdict[] = [];
    const source = {
      ...getAgentEventSource(tool),
      decide: async (ref, decision, verdict) => {
        sent.push(verdict);
        recordDecisionDelivery(ref, decision.id, { delivered: verdict.kind !== 'abstain', reason: 'recorded' });
      },
    } as AgentEventSource;
    const result = await adjudicatePendingPermission(source, session(tool), pending(), request('bash'));
    return { sent, result };
  }

  it('stopped: no allow is sent, and the dialog stays open for a person', async () => {
    turnOn(tool);
    setGate('own=stop', tool);

    const { sent, result } = await adjudicate();

    expect(sent.filter((verdict) => verdict.kind !== 'abstain')).toEqual([]);
    expect(result).toMatchObject({ behavior: null, reason: 'policy-suppressed', delivered: false, settled: false });
    expect(getLastPolicySuppression(WT, tool, tool)).toMatchObject({ reason: STOPPED });
  });

  it('control: with no setting the allow is sent', async () => {
    turnOn(tool);

    const { sent, result } = await adjudicate();

    expect(sent).toEqual([{ kind: 'allowOnce' }]);
    expect(result).toMatchObject({ behavior: 'allow', delivered: true });
  });
});

describe('[#3823] antigravity', () => {
  it.each(SETTINGS)('with no plan declared and %s: no allow (the tool policy refuses it first)', (setting) => {
    turnOn('antigravity');
    setGate(setting, 'antigravity');

    expect(resolvePermissionRequest(session('antigravity'), request('run_command')).behavior).toBeNull();
    expect(created).toEqual([]);
  });

  describe('with a plan declared', () => {
    withUsageDeclaration('api-key');

    it.each(SETTINGS)('%s: no allow, for the operator\'s reason', (setting) => {
      turnOn('antigravity');
      setGate(setting, 'antigravity');

      expect(resolvePermissionRequest(session('antigravity'), request('run_command'))).toMatchObject({
        behavior: null,
        suppressedBy: STOPPED,
      });
    });

    it('control: with no setting it is allowed', () => {
      turnOn('antigravity');
      expect(resolvePermissionRequest(session('antigravity'), request('run_command')).behavior).toBe('allow');
    });
  });
});

describe('[#3823] copilot asks before every tool call, dialog or not', () => {
  const frame = (name: string): string =>
    readFileSync(path.resolve(__dirname, `../lib/detection/fixtures/copilot-live-1885/${name}.txt`), 'utf8');

  function waitingOn(raw: string) {
    const status = detectSessionStatus(raw, 'copilot');
    return resolvePromptWaiting({
      worktreeId: WT,
      cliToolId: 'copilot',
      instanceId: 'copilot',
      scraper: { status: status.status, reason: status.reason, hasActivePrompt: status.hasActivePrompt === true },
    });
  }

  it('a withheld call with no dialog on screen does not read as waiting; a dialog does', () => {
    turnOn('copilot');
    setGate('own=stop', 'copilot');

    resolvePermissionRequest(session('copilot'), request('Read', { file_path: 'note.txt' }));

    expect(getLastPolicySuppression(WT, 'copilot', 'copilot')).toMatchObject({ reason: STOPPED });
    expect(getStructuredPromptWaiting(WT, 'copilot', 'copilot')).toBeNull();
    expect(waitingOn(frame('turn-running-thinking')).waiting).toBe(false);
    expect(waitingOn(frame('permission-dialog')).waiting).toBe(true);
  });
});
