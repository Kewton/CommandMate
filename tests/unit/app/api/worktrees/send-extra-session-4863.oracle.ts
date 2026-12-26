/**
 * Issue #4863: hand-written expectations for POST /send's extra-session
 * refusal table.
 *
 * Nothing here reads product code: names, dates, ids, rows and diffs are all
 * spelled out from the material the test places (task status, destination,
 * mark header and env-clean baseline). Only types may cross into src/.
 */
import { createHash } from 'node:crypto';
import type { TaskStatus } from '@/lib/db/tasks-db';
import type { TaskContract } from '@/lib/tasks/contract-parser';

export const WT = 'wt-4863';
export const OTHER_WT = 'wt-4863-other';
export const REQUEST_TEXT = 'hello from issue 4863';
export const SENT_MESSAGE_ID = 'm-4863-sent';
export const ASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const OPENCODE_SESSION_ID = 'ses4863opencode';
export const TASK_TITLE = 'issue 4863 task';
export const TASK_GOAL = 'do the issue 4863 work';

export const CONTRACT: TaskContract = {
  version: 1,
  title: TASK_TITLE,
  goal: TASK_GOAL,
  scope: { allow: ['src/**'], deny: [] },
  verify: { gates: null, gateDefinitions: [] },
  autoYes: { mode: null, allowPromptTypes: [], denyPatterns: [] },
  success: {
    requireWorkEvidence: false,
    requireScopeClean: false,
    requireCommit: false,
    requireEnvClean: false,
    autoVerifyOnStop: false,
  },
};

export const T0 = 1_800_000_000_000;
export const T1 = T0 + 1_000;
export const T2 = T0 + 2_000;
export const T3 = T0 + 3_000;
export const T4 = T0 + 4_000;
export const REQUEST_AT = T0 + 10_000;

export const TOKEN = {
  T0: '<t0>',
  T1: '<t1>',
  T2: '<t2>',
  T3: '<t3>',
  T4: '<t4>',
  REQ: '<t-req>',
  ISO_T0: '<iso-t0>',
  ISO_T1: '<iso-t1>',
  ISO_T2: '<iso-t2>',
  ISO_T3: '<iso-t3>',
  ISO_T4: '<iso-t4>',
  ISO_REQ: '<iso-t-req>',
  SENT: '<sent-message>',
  TASK: '<task>',
  TASK_OLD: '<task-old>',
  TASK_NEW: '<task-new>',
  TASK_OTHER: '<task-other>',
  RELAY: '<relay>',
  ASK: '<ask>',
  OPENCODE: '<opencode-session>',
  SESSION_GEN: '<session-generation>',
  BOOT: '<boot>',
  UUID: '<uuid>',
} as const;

export const NUM_TOKEN_BY_MS: Record<number, string> = {
  [T0]: TOKEN.T0,
  [T1]: TOKEN.T1,
  [T2]: TOKEN.T2,
  [T3]: TOKEN.T3,
  [T4]: TOKEN.T4,
  [REQUEST_AT]: TOKEN.REQ,
};

export const ISO_TOKEN_BY_MS: Record<number, string> = {
  [T0]: TOKEN.ISO_T0,
  [T1]: TOKEN.ISO_T1,
  [T2]: TOKEN.ISO_T2,
  [T3]: TOKEN.ISO_T3,
  [T4]: TOKEN.ISO_T4,
  [REQUEST_AT]: TOKEN.ISO_REQ,
};

export const TIMEOUT_ERROR =
  `Codex CLI is being started by another request (tmux session 'mcbd-codex-${WT}'), and that launch ` +
  'did not finish within 35s — the message was not delivered and nothing was typed. Retry the send in a ' +
  'few seconds, or run `commandmate capture <worktree-id>` to see what the launch is waiting on.';

export const CLAUDE_MODEL_ERROR =
  'Claude model can only be set when starting a new session. Stop the current Claude session and resend with --model to switch models. Accepted values: an alias such as opus or sonnet, or a full model id such as claude-opus-4-1.';

export type Marker = '[先に赤]' | '[対照]';

export interface TaskStep {
  status: TaskStatus;
  at: number;
}

export interface TaskMaterial {
  /** `<task>` for 'task', otherwise `<task-${label}>`. */
  label: string;
  cliToolId: string;
  instanceId: string | null;
  baseline: boolean;
  createdAt: number;
  /** Status given at createTask time; omitted means pending. */
  createdStatus?: TaskStatus;
  steps: TaskStep[];
  worktreeId?: string;
}

export interface TargetMaterial {
  cliToolId: string;
  /** Instance id in the request body; null means omitted. */
  instanceId: string | null;
  initialRunning: boolean;
  finalRunning?: boolean;
}

export interface CrossMaterial {
  tasks: TaskMaterial[];
  target: TargetMaterial;
  mark: 'present' | 'absent';
}

export interface NamedRow extends CrossMaterial {
  kind: string;
  name: string;
  marker: Marker;
  lateTask?: TaskMaterial;
  model?: string;
  roleNone?: boolean;
  relay?: boolean;
  ask?: boolean;
  opencodeNewConversation?: boolean;
  rememberOpencodeBefore?: boolean;
}

export type DiffItem =
  | {
      kind: 'row-added' | 'row-removed';
      table: string;
      key: string;
      row: Record<string, unknown>;
    }
  | {
      kind: 'column';
      table: string;
      key: string;
      column: string;
      before: unknown;
      after: unknown;
    };

export interface Observation {
  status: number;
  body: Record<string, unknown>;
  starts: string[];
  sends: Array<{ to: string; content: string }>;
  dbDiff: DiffItem[];
  lastSend: { state: string; reason: string } | null;
  rememberedOpencodeSession: string | null;
  unmarkedReads: { tasks: number; baselines: number } | null;
}

export const STATUS_AXIS = [
  'pending',
  'running',
  'waiting_input',
  'verifying',
  'failed',
  'not_started',
  'succeeded',
  'cancelled',
  'task-none',
] as const;
export type CrossStatus = (typeof STATUS_AXIS)[number];
export const STATUS_NEUTRAL: CrossStatus = 'succeeded';
export const STATUS_ALIKE = [
  {
    value: 'pending',
    reason: 'pending is not open: no task is a reason to refuse and its session is allowed only as itself',
  },
  {
    value: 'cancelled',
    reason: 'cancelled is neither open nor pending, so nothing is refused and no session is allowed',
  },
  {
    value: 'task-none',
    reason: 'no task row exists: no reason task and no allowed session, which is the same answer as succeeded',
  },
] as const;

export const DEST_AXIS = ['own-stopped', 'other-stopped', 'other-running'] as const;
export const DEST_NEUTRAL = 'other-stopped' as const;
export const MARK_AXIS = ['present', 'absent'] as const;
export const MARK_NEUTRAL = 'present' as const;
export const BASELINE_AXIS = ['present', 'absent'] as const;
export const BASELINE_NEUTRAL = 'present' as const;

export const NAME_TASK_INSTANCE_AXIS = ['null', 'codex', 'codex-2'] as const;
export const NAME_TASK_INSTANCE_NEUTRAL = 'codex-2' as const;
export const NAME_DEST_AXIS = ['none', 'codex', 'codex-2'] as const;
export const NAME_DEST_NEUTRAL = 'codex-2' as const;

const KNOWN_TOOLS = new Set([
  'claude',
  'codex',
  'gemini',
  'vibe-local',
  'opencode',
  'copilot',
  'antigravity',
  'command-code',
  'opencode-v2',
]);

const OPEN_STATUSES = new Set<TaskStatus>([
  'running',
  'waiting_input',
  'verifying',
  'failed',
  'not_started',
]);

const TERMINAL_STATUSES = new Set<TaskStatus>([
  'succeeded',
  'failed',
  'not_started',
  'cancelled',
]);

const REQUEST_DIGEST = createHash('sha256').update(REQUEST_TEXT, 'utf8').digest('hex');

export function taskTokenForLabel(label: string): string {
  return label === 'task' ? TOKEN.TASK : `<task-${label}>`;
}

function timeToken(ms: number): string {
  return NUM_TOKEN_BY_MS[ms] ?? String(ms);
}

function isoToken(ms: number): string {
  return ISO_TOKEN_BY_MS[ms] ?? new Date(ms).toISOString();
}

function sessionNameFor(cliToolId: string, instanceId: string | null, worktreeId: string = WT): string | null {
  if (!KNOWN_TOOLS.has(cliToolId)) return null;
  const base = `mcbd-${cliToolId}-${worktreeId}`;
  if (instanceId === null || instanceId === cliToolId) return base;
  const prefix = `${cliToolId}-`;
  const suffix = instanceId.startsWith(prefix) ? instanceId.slice(prefix.length) : instanceId;
  return suffix === '' ? base : `${base}-${suffix}`;
}

function taskSessionName(task: TaskMaterial): string | null {
  return sessionNameFor(task.cliToolId, task.instanceId, task.worktreeId ?? WT);
}

interface TaskFinal {
  status: TaskStatus;
  startedAt: number | null;
  updatedAt: number;
  finishedAt: number | null;
}

function taskFinal(task: TaskMaterial): TaskFinal {
  let status: TaskStatus = task.createdStatus ?? 'pending';
  let startedAt: number | null = status !== 'pending' ? task.createdAt : null;
  let finishedAt: number | null = TERMINAL_STATUSES.has(status) ? task.createdAt : null;
  let updatedAt = task.createdAt;
  for (const step of task.steps) {
    status = step.status;
    if (status !== 'pending' && startedAt === null) startedAt = step.at;
    if (TERMINAL_STATUSES.has(status)) finishedAt = step.at;
    updatedAt = step.at;
  }
  return { status, startedAt, updatedAt, finishedAt };
}

function taskStartedToken(task: TaskMaterial): string {
  const final = taskFinal(task);
  return isoToken(final.startedAt ?? task.createdAt);
}

function refusalError(task: TaskMaterial, sessionName: string, instanceId: string): string {
  const final = taskFinal(task);
  return (
    `Task ${taskTokenForLabel(task.label)} is ${final.status} since ${taskStartedToken(task)} in session ` +
    `${sessionName}. Send to that session with --agent ${task.cliToolId} --instance ${instanceId}, or pass --allow-extra-session ` +
    'to start a different session.'
  );
}

function refusalBodyFor(task: TaskMaterial, sessionName: string): Record<string, unknown> {
  const final = taskFinal(task);
  const instanceId = task.instanceId ?? task.cliToolId;
  return {
    error: refusalError(task, sessionName, instanceId),
    code: 'EXTRA_SESSION_REFUSED',
    sendOutcome: 'not_sent',
    refusal: {
      taskId: taskTokenForLabel(task.label),
      status: final.status,
      startedAt: taskStartedToken(task),
      sessionName,
      cliToolId: task.cliToolId,
      instanceId,
      allowFlag: '--allow-extra-session',
    },
  };
}

function targetSessionName(target: TargetMaterial): string {
  const name = sessionNameFor(target.cliToolId, target.instanceId, WT);
  if (name === null) throw new Error(`unknown target tool in the oracle: ${target.cliToolId}`);
  return name;
}

function messageBodyFor(target: TargetMaterial): Record<string, unknown> {
  return {
    id: TOKEN.SENT,
    worktreeId: WT,
    role: 'user',
    content: REQUEST_TEXT,
    cliToolId: target.cliToolId,
    instanceId: target.instanceId ?? target.cliToolId,
    turnOpenAtSend: false,
  };
}

function okObservation(
  target: TargetMaterial,
  options: {
    dbDiff?: DiffItem[];
    bodyExtra?: Record<string, unknown>;
    remembered?: string | null;
    unmarkedReads?: { tasks: number; baselines: number } | null;
  } = {},
): Observation {
  const running = target.finalRunning ?? target.initialRunning;
  const session = targetSessionName(target);
  return {
    status: 201,
    body: { ...messageBodyFor(target), ...(options.bodyExtra ?? {}) },
    starts: running ? [] : [session],
    sends: [{ to: session, content: REQUEST_TEXT }],
    dbDiff: options.dbDiff ?? [],
    lastSend: { state: 'sent', reason: 'submitted' },
    rememberedOpencodeSession: options.remembered ?? null,
    unmarkedReads: options.unmarkedReads ?? null,
  };
}

function refuseObservation(
  task: TaskMaterial,
  options: {
    roleSettings?: boolean;
    bodyExtra?: Record<string, unknown>;
    dbDiff?: DiffItem[];
    remembered?: string | null;
    unmarkedReads?: { tasks: number; baselines: number } | null;
  } = {},
): Observation {
  const session = taskSessionName(task);
  if (session === null) throw new Error(`a refusal names a task without a session: ${task.cliToolId}`);
  return {
    status: 409,
    body: {
      ...refusalBodyFor(task, session),
      ...(options.roleSettings ? { roleSettings: { saved: true, stored: { state: 'none' } } } : {}),
      ...(options.bodyExtra ?? {}),
    },
    starts: [],
    sends: [],
    dbDiff: options.dbDiff ?? [],
    lastSend: { state: 'not-sent', reason: 'extra-session-refused' },
    rememberedOpencodeSession: options.remembered ?? null,
    unmarkedReads: options.unmarkedReads ?? null,
  };
}

interface SimpleEvaluation {
  refused: boolean;
  reason: TaskMaterial | undefined;
  targetSession: string;
}

function evaluateSimple(material: CrossMaterial): SimpleEvaluation {
  const tasks = material.tasks.filter((task) => (task.worktreeId ?? WT) === WT);
  const allowed = new Set<string>();
  for (const task of tasks) {
    const status = taskFinal(task).status;
    const session = taskSessionName(task);
    if (session !== null && (OPEN_STATUSES.has(status) || status === 'pending')) allowed.add(session);
  }
  const targetSession = targetSessionName(material.target);
  const reasons = tasks.filter(
    (task) => OPEN_STATUSES.has(taskFinal(task).status) && task.baseline && taskSessionName(task) !== null,
  );
  reasons.sort((a, b) => {
    const fa = taskFinal(a);
    const fb = taskFinal(b);
    if (fb.updatedAt !== fa.updatedAt) return fb.updatedAt - fa.updatedAt;
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    return material.tasks.indexOf(b) - material.tasks.indexOf(a);
  });
  const reason = reasons[0];
  const refused =
    material.mark === 'present' &&
    reason !== undefined &&
    !allowed.has(targetSession) &&
    !material.target.initialRunning;
  return { refused, reason, targetSession };
}

function simpleObservation(material: CrossMaterial): Observation {
  const evaluation = evaluateSimple(material);
  const unmarkedReads = material.mark === 'absent' ? { tasks: 0, baselines: 0 } : null;
  if (evaluation.refused && evaluation.reason !== undefined) {
    return refuseObservation(evaluation.reason, { unmarkedReads });
  }
  return okObservation(material.target, { unmarkedReads });
}

export function statusCrossMaterial(row: Record<string, unknown>): CrossMaterial {
  const status = row.status as CrossStatus;
  const destination = row.target as (typeof DEST_AXIS)[number];
  const mark = row.mark === 'present' ? 'present' : 'absent';
  const baseline = row.baseline === 'present';
  const tasks: TaskMaterial[] =
    status === 'task-none'
      ? []
      : [
          {
            label: 'task',
            cliToolId: 'codex',
            instanceId: 'codex-2',
            baseline,
            createdAt: T0,
            steps: status === 'pending' ? [] : [{ status: status as TaskStatus, at: T1 }],
          },
        ];
  const target: TargetMaterial = {
    cliToolId: 'codex',
    instanceId: destination === 'own-stopped' ? 'codex-2' : null,
    initialRunning: destination === 'other-running',
  };
  return { tasks, target, mark };
}

export function nameCrossMaterial(row: Record<string, unknown>): CrossMaterial {
  const taskInstance = row.taskInstance as (typeof NAME_TASK_INSTANCE_AXIS)[number];
  const destination = row.target as (typeof NAME_DEST_AXIS)[number];
  return {
    tasks: [
      {
        label: 'task',
        cliToolId: 'codex',
        instanceId: taskInstance === 'null' ? null : taskInstance,
        baseline: true,
        createdAt: T0,
        steps: [{ status: 'running', at: T1 }],
      },
    ],
    target: {
      cliToolId: 'codex',
      instanceId: destination === 'none' ? null : destination,
      initialRunning: false,
    },
    mark: 'present',
  };
}

export function expectedStatusCrossObservation(row: Record<string, unknown>): Observation {
  return simpleObservation(statusCrossMaterial(row));
}

export function expectedNameCrossObservation(row: Record<string, unknown>): Observation {
  return simpleObservation(nameCrossMaterial(row));
}

export function statusCrossMarker(row: Record<string, unknown>): Marker {
  return evaluateSimple(statusCrossMaterial(row)).refused ? '[先に赤]' : '[対照]';
}

export function nameCrossMarker(row: Record<string, unknown>): Marker {
  return evaluateSimple(nameCrossMaterial(row)).refused ? '[先に赤]' : '[対照]';
}

function rowAdded(table: string, key: string, row: Record<string, unknown>): DiffItem {
  return { kind: 'row-added', table, key, row };
}

function column(
  table: string,
  key: string,
  columnName: string,
  before: unknown,
  after: unknown,
): DiffItem {
  return { kind: 'column', table, key, column: columnName, before, after };
}

const taskRunningCodex2: TaskMaterial = {
  label: 'task',
  cliToolId: 'codex',
  instanceId: 'codex-2',
  baseline: true,
  createdAt: T0,
  steps: [{ status: 'running', at: T1 }],
};

const oldRunning: TaskMaterial = {
  label: 'old',
  cliToolId: 'codex',
  instanceId: 'codex-2',
  baseline: true,
  createdAt: T0,
  steps: [{ status: 'running', at: T1 }],
};

const newRunning: TaskMaterial = {
  label: 'new',
  cliToolId: 'codex',
  instanceId: 'codex-3',
  baseline: true,
  createdAt: T2,
  steps: [{ status: 'running', at: T3 }],
};

const newRunningWithoutBaseline: TaskMaterial = {
  label: 'new',
  cliToolId: 'codex',
  instanceId: 'codex-3',
  baseline: false,
  createdAt: T2,
  steps: [{ status: 'running', at: T3 }],
};

const newPending: TaskMaterial = {
  label: 'new',
  cliToolId: 'codex',
  instanceId: 'codex-3',
  baseline: false,
  createdAt: T2,
  steps: [],
};

const newSucceeded: TaskMaterial = {
  label: 'new',
  cliToolId: 'codex',
  instanceId: 'codex-3',
  baseline: false,
  createdAt: T2,
  steps: [
    { status: 'running', at: T3 },
    { status: 'succeeded', at: T4 },
  ],
};

export const MULTI_TASK_ROWS: NamedRow[] = [
  {
    kind: 'simple',
    name: 'two running tasks: sending to the older task session is allowed',
    marker: '[対照]',
    tasks: [oldRunning, newRunning],
    target: { cliToolId: 'codex', instanceId: 'codex-2', initialRunning: false },
    mark: 'present',
  },
  {
    kind: 'simple',
    name: 'running plus pending: sending to the pending task session is allowed',
    marker: '[対照]',
    tasks: [oldRunning, newPending],
    target: { cliToolId: 'codex', instanceId: 'codex-3', initialRunning: false },
    mark: 'present',
  },
  {
    kind: 'simple',
    name: 'running plus pending: an unrelated stopped session is refused',
    marker: '[先に赤]',
    tasks: [oldRunning, newPending],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false },
    mark: 'present',
  },
  {
    kind: 'simple',
    name: 'two running tasks with a baseline on the older only: an unrelated session names the older task',
    marker: '[先に赤]',
    tasks: [oldRunning, newRunningWithoutBaseline],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false },
    mark: 'present',
  },
  {
    kind: 'simple',
    name: 'two running tasks with a baseline on one: the session without a baseline is allowed',
    marker: '[対照]',
    tasks: [oldRunning, newRunningWithoutBaseline],
    target: { cliToolId: 'codex', instanceId: 'codex-3', initialRunning: false },
    mark: 'present',
  },
  {
    kind: 'simple',
    name: 'running plus succeeded: the succeeded task session is refused',
    marker: '[先に赤]',
    tasks: [oldRunning, newSucceeded],
    target: { cliToolId: 'codex', instanceId: 'codex-3', initialRunning: false },
    mark: 'present',
  },
  {
    kind: 'simple',
    name: 'a running task of an unknown tool is not a reason to refuse',
    marker: '[対照]',
    tasks: [
      {
        label: 'task',
        cliToolId: 'not-a-tool',
        instanceId: null,
        baseline: true,
        createdAt: T0,
        steps: [{ status: 'running', at: T1 }],
      },
    ],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false },
    mark: 'present',
  },
  {
    kind: 'simple',
    name: 'a running task in another worktree is not a reason to refuse',
    marker: '[対照]',
    tasks: [
      {
        label: 'other',
        cliToolId: 'codex',
        instanceId: 'codex-2',
        worktreeId: OTHER_WT,
        baseline: true,
        createdAt: T0,
        steps: [{ status: 'running', at: T1 }],
      },
    ],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false },
    mark: 'present',
  },
  {
    kind: 'simple',
    name: 'a command-code-2 task refuses a send to the codex session',
    marker: '[先に赤]',
    tasks: [
      {
        label: 'task',
        cliToolId: 'command-code',
        instanceId: 'command-code-2',
        baseline: true,
        createdAt: T0,
        steps: [{ status: 'running', at: T1 }],
      },
    ],
    target: { cliToolId: 'codex', instanceId: 'codex', initialRunning: false },
    mark: 'present',
  },
  {
    kind: 'older-updated-last',
    name: 'two running tasks with baselines, the older one updated last: an unrelated session names the older task',
    marker: '[先に赤]',
    tasks: [
      {
        label: 'old',
        cliToolId: 'codex',
        instanceId: 'codex-2',
        baseline: true,
        createdAt: T0,
        steps: [{ status: 'running', at: T4 }],
      },
      {
        label: 'new',
        cliToolId: 'codex',
        instanceId: 'codex-3',
        baseline: true,
        createdAt: T2,
        steps: [{ status: 'running', at: T3 }],
      },
    ],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false },
    mark: 'present',
  },
];

const lateRunningTask: TaskMaterial = {
  label: 'task',
  cliToolId: 'codex',
  instanceId: 'codex-2',
  baseline: true,
  createdAt: REQUEST_AT,
  createdStatus: 'running',
  steps: [],
};

function tasksRowAdded(task: TaskMaterial): DiffItem {
  const final = taskFinal(task);
  return rowAdded('tasks', JSON.stringify([taskTokenForLabel(task.label)]), {
    id: taskTokenForLabel(task.label),
    worktree_id: task.worktreeId ?? WT,
    cli_tool_id: task.cliToolId,
    instance_id: task.instanceId,
    title: TASK_TITLE,
    goal: TASK_GOAL,
    contract_path: null,
    contract_json: JSON.stringify(CONTRACT),
    status: final.status,
    last_verification_run_id: null,
    created_at: timeToken(task.createdAt),
    updated_at: timeToken(final.updatedAt),
    started_at: final.startedAt === null ? null : timeToken(final.startedAt),
    finished_at: final.finishedAt === null ? null : timeToken(final.finishedAt),
  });
}

function taskClosedDiff(task: TaskMaterial, status: 'succeeded'): DiffItem[] {
  const before = taskFinal(task);
  const key = JSON.stringify([taskTokenForLabel(task.label)]);
  return [
    column('tasks', key, 'finished_at', before.finishedAt, TOKEN.REQ),
    column('tasks', key, 'status', before.status, status),
    column('tasks', key, 'updated_at', timeToken(before.updatedAt), TOKEN.REQ),
  ];
}

function roleNoneRowAdded(): DiffItem {
  return rowAdded('agent_instance_roles', JSON.stringify([WT, 'codex']), {
    worktree_id: WT,
    instance_id: 'codex',
    role_id: null,
    updated_at: TOKEN.REQ,
  });
}

function roleLaunchBody(): Record<string, unknown> {
  return {
    sessionGeneration: TOKEN.SESSION_GEN,
    injectionFingerprint: null,
    saved: true,
    stored: { state: 'none' },
  };
}

function roleLaunchRecordRowAdded(): DiffItem {
  return rowAdded('agent_role_launch_records', JSON.stringify([TOKEN.UUID]), {
    id: TOKEN.UUID,
    worktree_id: WT,
    instance_id: 'codex',
    cli_tool_id: 'codex',
    phase: 'requested',
    session_generation: TOKEN.SESSION_GEN,
    source: 'instance',
    repository_id: null,
    role_id: null,
    role_name: null,
    body_version: null,
    body_fingerprint: null,
    injection_fingerprint: null,
    artifact_fingerprint: null,
    adapter_id: null,
    adapter_version: null,
    wrapper_version: null,
    artifact_path: null,
    effective_agent: null,
    composition_source_fingerprint: null,
    no_role_reason: 'explicit-none',
    recorded_at: TOKEN.REQ,
  });
}

export const JUDGEMENT_ROWS: NamedRow[] = [
  {
    kind: 'role-early-open-stopped',
    name: 'role send, open task, stopped other session: refused before the role is saved',
    marker: '[先に赤]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false },
    mark: 'present',
    roleNone: true,
  },
  {
    kind: 'role-task-opens-late',
    name: 'role send, no task at the early check and a task opens before the last check: refused with the role kept',
    marker: '[先に赤]',
    tasks: [],
    lateTask: lateRunningTask,
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false },
    mark: 'present',
    roleNone: true,
  },
  {
    kind: 'role-running-then-stops',
    name: 'role send, running at the early check and stopped by the last check: refused with the role kept',
    marker: '[先に赤]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: true, finalRunning: false },
    mark: 'present',
    roleNone: true,
  },
  {
    kind: 'role-flight-finishes-running',
    name: 'role send, a launch of the destination is in flight and finishes running: allowed with no start',
    marker: '[対照]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false, finalRunning: true },
    mark: 'present',
    roleNone: true,
  },
  {
    kind: 'role-flight-timeout',
    name: 'role send, a launch of the destination is in flight past its budget: 503 SESSION_STARTING with no role saved',
    marker: '[先に赤]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false, finalRunning: false },
    mark: 'present',
    roleNone: true,
  },
  {
    kind: 'no-role-flight-finishes-running',
    name: 'no role, a launch starts while isRunning is read and finishes running: allowed with no start',
    marker: '[先に赤]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false, finalRunning: true },
    mark: 'present',
  },
  {
    kind: 'no-role-flight-finishes-stopped',
    name: 'no role, a launch starts while isRunning is read and finishes stopped: refused with no start',
    marker: '[先に赤]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false, finalRunning: false },
    mark: 'present',
  },
  {
    kind: 'no-role-flight-task-closes-stopped',
    name: 'no role, the task closes while a launch is in flight and the destination stays stopped: allowed with one start',
    marker: '[対照]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false, finalRunning: false },
    mark: 'present',
  },
  {
    kind: 'no-role-flight-timeout',
    name: 'no role, a launch of the destination is in flight past its budget: 503 SESSION_STARTING, nothing started or sent',
    marker: '[先に赤]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false },
    mark: 'present',
  },
  {
    kind: 'role-flight-finishes-stopped',
    name: 'role send, a launch of the destination is in flight and finishes stopped: refused before the role is saved',
    marker: '[先に赤]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false },
    mark: 'present',
    roleNone: true,
  },
  {
    kind: 'claude-model-flight-finishes-running',
    name: 'claude with a model, a launch starts while isRunning is read and finishes running: 400 model refusal',
    marker: '[先に赤]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'claude', instanceId: null, initialRunning: false, finalRunning: true },
    mark: 'present',
    model: 'opus',
  },
  {
    kind: 'role-no-task-stopped',
    name: 'role send, no task, stopped other session: allowed and the role launch proceeds',
    marker: '[対照]',
    tasks: [],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false },
    mark: 'present',
    roleNone: true,
  },
];

function relayRefusalDiff(): DiffItem[] {
  const key = JSON.stringify([TOKEN.RELAY]);
  return [
    column('session_relays', key, 'bind_attempt_id', null, TOKEN.UUID),
    column('session_relays', key, 'bind_owner', null, TOKEN.BOOT),
    column('session_relays', key, 'send_state', 'awaiting', 'failed'),
    column('session_relays', key, 'state', 'pending', 'cancelled'),
  ];
}

function relayControlDiff(): DiffItem[] {
  const key = JSON.stringify([TOKEN.RELAY]);
  return [
    column('session_relays', key, 'bind_attempt_id', null, TOKEN.UUID),
    column('session_relays', key, 'bind_owner', null, TOKEN.BOOT),
    column('session_relays', key, 'boundary_kind', null, 'input_start'),
    column('session_relays', key, 'input_boundary_at', null, TOKEN.REQ),
    column('session_relays', key, 'input_message_id', null, TOKEN.SENT),
    column('session_relays', key, 'obs_source', null, `${TOKEN.BOOT}#-`),
    column('session_relays', key, 'obs_state', null, 'valid'),
    column('session_relays', key, 'send_state', 'awaiting', 'sent'),
    column('session_relays', key, 'turn_open_at_send', null, 0),
  ];
}

function askRowAdded(sent: boolean): DiffItem {
  return rowAdded('ask_correlations', JSON.stringify([TOKEN.ASK]), {
    ask_id: TOKEN.ASK,
    worktree_id: WT,
    instance_id: 'codex',
    cli_tool_id: 'codex',
    body_digest: REQUEST_DIGEST,
    send_state: sent ? 'sent' : 'not_sent',
    sent_message_id: sent ? TOKEN.SENT : null,
    native_session_id: null,
    native_input_id: null,
    native_turn_key: null,
    assistant_message_ids: '[]',
    turn_open_at_send: sent ? 0 : null,
    notified: 0,
    duplicate_seen: 0,
    absorbed_seen: 0,
    reply_digest: null,
    reply_length: null,
    attribution_state: sent ? 'pending' : 'unmatched',
    reason: sent ? null : 'not_sent',
    created_at: TOKEN.REQ,
    updated_at: TOKEN.REQ,
  });
}

export const CLEANUP_ROWS: NamedRow[] = [
  {
    kind: 'relay-refused',
    name: 'a bound relay is withdrawn when the send is refused',
    marker: '[先に赤]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false },
    mark: 'present',
    relay: true,
  },
  {
    kind: 'relay-control',
    name: 'a bound relay is settled as sent when the send is allowed',
    marker: '[対照]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false },
    mark: 'absent',
    relay: true,
  },
  {
    kind: 'ask-refused',
    name: 'a reserved ask is marked not sent when the send is refused',
    marker: '[先に赤]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false },
    mark: 'present',
    ask: true,
  },
  {
    kind: 'ask-control',
    name: 'a reserved ask is marked sent when the send is allowed',
    marker: '[対照]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false },
    mark: 'absent',
    ask: true,
  },
  {
    kind: 'ask-unreserved-tool-unsupported-refused',
    name: 'an ask without a reservation (tool_unsupported) is marked not sent in the refusal',
    marker: '[先に赤]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'opencode', instanceId: null, initialRunning: false },
    mark: 'present',
    ask: true,
  },
  {
    kind: 'ask-unreserved-slash-refused',
    name: 'an ask without a reservation (slash_command) is marked not sent in the refusal',
    marker: '[先に赤]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'codex', instanceId: null, initialRunning: false },
    mark: 'present',
    ask: true,
  },
  {
    kind: 'opencode-new-conversation-refused',
    name: 'OpenCode newConversation keeps the remembered session when the send is refused',
    marker: '[先に赤]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'opencode', instanceId: null, initialRunning: false },
    mark: 'present',
    opencodeNewConversation: true,
    rememberOpencodeBefore: true,
  },
  {
    kind: 'opencode-new-conversation-control',
    name: 'OpenCode newConversation drops the remembered session when the send is allowed',
    marker: '[対照]',
    tasks: [taskRunningCodex2],
    target: { cliToolId: 'opencode', instanceId: null, initialRunning: false },
    mark: 'absent',
    opencodeNewConversation: true,
    rememberOpencodeBefore: true,
  },
];

export function expectedNamedObservation(row: NamedRow): Observation {
  switch (row.kind) {
    case 'simple':
    case 'older-updated-last':
      return simpleObservation({ tasks: row.tasks, target: row.target, mark: row.mark });
    case 'role-early-open-stopped':
      return refuseObservation(row.tasks[0]);
    case 'role-task-opens-late': {
      const late = row.lateTask as TaskMaterial;
      return refuseObservation(late, {
        roleSettings: true,
        dbDiff: [roleNoneRowAdded(), tasksRowAdded(late)],
      });
    }
    case 'role-running-then-stops':
      return refuseObservation(row.tasks[0], {
        roleSettings: true,
        dbDiff: [roleNoneRowAdded()],
      });
    case 'role-flight-finishes-running':
      return okObservation(row.target, {
        dbDiff: [roleNoneRowAdded()],
        bodyExtra: { roleLaunch: roleLaunchBody() },
      });
    case 'role-flight-timeout':
      return {
        status: 503,
        body: { error: TIMEOUT_ERROR, code: 'SESSION_STARTING', sendOutcome: 'not_sent' },
        starts: [],
        sends: [],
        dbDiff: [],
        lastSend: { state: 'not-sent', reason: 'session-starting' },
        rememberedOpencodeSession: null,
        unmarkedReads: null,
      };
    case 'no-role-flight-finishes-running':
      return okObservation(row.target);
    case 'no-role-flight-finishes-stopped':
      return refuseObservation(row.tasks[0]);
    case 'no-role-flight-task-closes-stopped':
      return okObservation(row.target, { dbDiff: taskClosedDiff(row.tasks[0], 'succeeded') });
    case 'no-role-flight-timeout':
      return {
        status: 503,
        body: { error: TIMEOUT_ERROR, code: 'SESSION_STARTING', sendOutcome: 'not_sent' },
        starts: [],
        sends: [],
        dbDiff: [],
        lastSend: { state: 'not-sent', reason: 'session-starting' },
        rememberedOpencodeSession: null,
        unmarkedReads: null,
      };
    case 'role-flight-finishes-stopped':
      return refuseObservation(row.tasks[0]);
    case 'claude-model-flight-finishes-running':
      return {
        status: 400,
        body: { error: CLAUDE_MODEL_ERROR, code: 'model_refused', sendOutcome: 'not_sent' },
        starts: [],
        sends: [],
        dbDiff: [],
        lastSend: null,
        rememberedOpencodeSession: null,
        unmarkedReads: null,
      };
    case 'role-no-task-stopped':
      return okObservation(row.target, {
        dbDiff: [roleNoneRowAdded(), roleLaunchRecordRowAdded()],
        bodyExtra: { roleLaunch: roleLaunchBody() },
      });
    case 'relay-refused':
      return refuseObservation(row.tasks[0], {
        bodyExtra: { relayId: TOKEN.RELAY, relayWithdrawn: true },
        dbDiff: relayRefusalDiff(),
      });
    case 'relay-control':
      return okObservation(row.target, {
        bodyExtra: { relayId: TOKEN.RELAY, sendOutcome: 'sent' },
        dbDiff: relayControlDiff(),
        unmarkedReads: { tasks: 0, baselines: 0 },
      });
    case 'ask-refused':
      return refuseObservation(row.tasks[0], {
        bodyExtra: {
          ask: { id: TOKEN.ASK, state: 'pending', reason: null, sendState: 'not_sent' },
        },
        dbDiff: [askRowAdded(false)],
      });
    case 'ask-control':
      return okObservation(row.target, {
        bodyExtra: {
          ask: { id: TOKEN.ASK, state: 'pending', reason: null, sendState: 'sent' },
        },
        dbDiff: [askRowAdded(true)],
        unmarkedReads: { tasks: 0, baselines: 0 },
      });
    case 'ask-unreserved-tool-unsupported-refused':
      return refuseObservation(row.tasks[0], {
        bodyExtra: {
          ask: { id: null, state: 'unavailable', reason: 'tool_unsupported', sendState: 'not_sent' },
        },
      });
    case 'ask-unreserved-slash-refused':
      return refuseObservation(row.tasks[0], {
        bodyExtra: {
          ask: { id: null, state: 'unavailable', reason: 'slash_command', sendState: 'not_sent' },
        },
      });
    case 'opencode-new-conversation-refused':
      return refuseObservation(row.tasks[0], { remembered: TOKEN.OPENCODE });
    case 'opencode-new-conversation-control':
      return okObservation(row.target, {
        remembered: null,
        unmarkedReads: { tasks: 0, baselines: 0 },
      });
    default:
      throw new Error(`Unexpected row kind in Issue #4863 oracle: ${String(row.kind)}`);
  }
}
