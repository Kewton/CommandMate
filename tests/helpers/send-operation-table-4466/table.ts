/**
 * Issue #4466 PR0: the rows of the send-operation table, generated from the axes of
 * `docs/design/send-atomic-4466.md` §6.1 (第 3.2 版), with what each row expects. Pure data.
 *
 * The expectation is the design's: a refused operation leaves nothing (I1). The order of the
 * judgments is §4.2 (b) with U2 (PM 11-21): the relay's rule 0 first, then the target's tool
 * policy, then Auto-Yes's; then the other refusals: the relay's own rules (C5), Auto-Yes's
 * shutdown, the roster (C6, `invalid_request` by U3), mem (C4). An allowed operation answers
 * `policy.target.tool` and, with a relay, `policy.relay.from` / `.to` (U1).
 * S2 (a), 第 3.2 版: a target or reply-to end that changed between S1 and S2 is 409
 * `SEND_TARGET_CHANGED` with `sendOutcome: 'not_sent'`, exit 34 (C3, H1 12-10); a change of
 * the roster's revision alone (`expect.rosterRevision`, `--register --role`) is 409
 * `roster_changed`, exit 31 (C3b, unchanged).
 *
 * ## Not expected here (undecided, PM to decide; design §8.3)
 *  - U4: the `reason` / `target` / `current` / `requestId` of S2 (a)'s 409, and which one wins
 *    when the target and the roster revision differ at once. The rows pin status, code and
 *    `sendOutcome` only, and no row makes both differ (the h-S2 rows send no `expect`; the
 *    C3b row changes an instance no end is; the CLI's K1 rows change another worktree's roster).
 *  - U5: whether `relay-request-parent` is logged when S2 rolls back. No row reads the log.
 *  - U7: whether S3 goes through #4534's send fence. The h-S3 row expects only what holds
 *    either way (the hook is reached; nothing is typed into the tool the roster turned to).
 *
 * ## The axes, and what is reduced
 * Crossed in full: the base operation (7) × the subsets of the writing modifiers (`--reply-to`,
 * `--auto-yes`, `--note`; `--note` needs `--reply-to`: 6) × one plain modifier (`--model`,
 * `--new-conversation`, `--no-brief`, `--with-brief`) or none (5) = 210, each with the origins
 * its family is refused or allowed from.
 *  - The declaration (`api-key`) is folded to one all-allowed row per base: it lifts every
 *    restriction, rule 0 reads the same table (the only fold the contract allows; §6.1, P5).
 *  - Plain modifiers one at a time: no judgment of §4.2 reads two together, and
 *    `--no-brief --with-brief` is a usage error. `--model` on codex is refused by the CLI, so
 *    those rows send to claude.
 *  - Kept as families of their own (cross-policy pairs, not dropped): the existing grant
 *    (`onlyIfOff`), the shutdown, the role conflict, the self relay (`RELAY_SELF_TARGET`), the
 *    full roster, mem's limit, Auto-Yes with a relay. Their non-policy judgments read no
 *    origin, so they run from `terminal` (mem from `session`: a `--note` needs one).
 */

import { FIXTURE } from './fixture';
import type { SendOperationHookPoint } from './hooks';

export const ORIGINS = ['terminal', 'session', 'agent', 'schedule', 'unknown', 'legacy'] as const;
export type Origin = (typeof ORIGINS)[number];
/** `HUMAN_ORIGINS` of `src/lib/tool-policy/policy.ts`. */
export const HUMAN_ORIGINS: readonly Origin[] = ['terminal', 'legacy'];
const isHuman = (origin: Origin): boolean => HUMAN_ORIGINS.includes(origin);
export const BASE_OPS = ['send', 'contract', 'register', 'register-role', 'role', 'no-role', 'contract-role'] as const;
export type BaseOp = (typeof BASE_OPS)[number];
export const WRITING_MODIFIERS = ['reply-to', 'auto-yes', 'note'] as const;
export const PLAIN_MODIFIERS = ['model', 'new-conversation', 'no-brief', 'with-brief'] as const;
export type Modifier = (typeof WRITING_MODIFIERS)[number] | (typeof PLAIN_MODIFIERS)[number];
export type Tool = 'codex' | 'antigravity' | 'claude';
export type Family =
  | 'target-policy' | 'relay-rule0' | 'auto-yes-policy' | 'relay-non-policy' | 'roster' | 'mem'
  | 'shutdown' | 'existing-grant' | 'role-conflict' | 'auto-yes-terms' | 'none' | 'declared'
  | 'interrupt' | 'roster-revision' | 'mismatch' | 'endpoint-unresolved' | 's1-writes-nothing';
/** The inputs h-S2 changes; `unrelated-roster` adds an instance no end is (C3b: the revision alone moves). */
export type InterruptInput = 'roster-tool' | 'default' | 'reply-to-roster' | 'declaration' | 'unrelated-roster';

/**
 * §6.1 「割り込み」. `h-S2` `to-deny` / `to-other`: from the allowing value to a refusing / another
 * allowing one. `s0-first`: the refusing value would be turned allowing at h-S2, but S0 refuses first (I9).
 */
export type Interrupt =
  | { kind: 'none' | 'h-S3' | 'h-S3b' | 'h-S1-stop' }
  | { kind: 'h-S2'; input: InterruptInput; direction: 'to-deny' | 'to-other' }
  | { kind: 's0-first'; input: InterruptInput };

/** `policy` of a refusal: `origins` the copies of the origin judged, `endpoint` the end rule 0 refused (`from` first). */
export interface ExpectedPolicy { stage: 'target' | 'relay' | 'auto-yes'; operation: 'send' | 'relay' | 'auto-yes'; tool: Tool; origins: readonly string[]; endpoint?: 'from' | 'to' }

export type Expected =
  /** `codes` null: the design names none (status alone). `sendOutcome` where the design names it (C3). */
  | { kind: 'refused'; status: number; codes: readonly string[] | null; policy?: ExpectedPolicy; sendOutcome?: 'not_sent'; exit: number }
  | {
      kind: 'allowed';
      writes: {
        task: boolean; rosterRow: string | null; role: { instanceId: string; state: 'role' | 'none' } | null; relay: { from: string; to: string } | null;
        note: boolean; grant: { key: string; answerMode: 'recommended' | 'careful'; durationMs: number } | null;
      };
      typed: { tool: Tool; instanceId: string };
      judged: { target: Tool; relay?: { from: Tool; to: Tool } };
    }
  | { kind: 'stopped' }
  /** U7 open: only what holds whether or not S3 goes through the send fence. */
  | { kind: 'open-u7'; neverTypedInto: Tool };

/**
 * `target`: what the operation names (an instance, on the roster or ad-hoc, and `--agent`; `''` names
 * nothing). `existingGrant`: a grant already on (`careful`, the `onlyIfOff` fixture). `existingRole`:
 * the target's role before (the role-conflict fixture). `rosterFault`: an instance whose roster read throws.
 */
export interface TableRow {
  name: string; family: Family; base: BaseOp; modifiers: readonly Modifier[]; origin: Origin;
  declaration: 'none' | 'api-key'; worktreeDefault: Tool;
  target: { instanceId: string; agent?: Tool }; targetTool: Tool; typedInstance: string;
  replyTo?: { instanceId: string; tool: Tool };
  rosterFull: boolean; mem: 'on' | 'off' | 'limit'; existingGrant: boolean; shutdown: boolean; existingRole: 'none' | null;
  autoYesTerms: { durationMs: number; answerMode: 'recommended' | 'careful' };
  interrupt: Interrupt;
  rosterFault?: string;
  hooks: { reached: SendOperationHookPoint[]; notReached: SendOperationHookPoint[] };
  expected: Expected;
}

type RowFields = Omit<TableRow, 'expected' | 'name' | 'hooks'>;
const has = (row: Pick<TableRow, 'modifiers'>, modifier: Modifier): boolean => row.modifiers.includes(modifier);
const writesContract = (base: BaseOp): boolean => base === 'contract' || base === 'contract-role';
export const registers = (base: BaseOp): boolean => base === 'register' || base === 'register-role';
const setsRole = (base: BaseOp): boolean => ['register-role', 'role', 'no-role', 'contract-role'].includes(base);

/** Exit codes: 33 tool policy, 34 target changed (#4534), 31 roster conflict, 2 usage / relay, 99 unexpected. */
export const EXIT = { policy: 33, targetChanged: 34, conflict: 31, usage: 2, unexpected: 99 } as const;
/** `MEM_EXIT_BY_CODE` of `src/types/mem.ts` for the two mem refusals (pinned by a test). */
export const MEM_EXIT = { disabled: 50, limit_exceeded: 56 } as const;
/** C6 / U3: today's `POST /instances/roles` at the limit answers 400 `error: invalid_request`; the new route as its `code`. */
export const ROSTER_LIMIT_REFUSAL = { status: 400, code: 'invalid_request' } as const;

const TARGET_CHANGED: Expected = { kind: 'refused', status: 409, codes: ['SEND_TARGET_CHANGED'], sendOutcome: 'not_sent', exit: EXIT.targetChanged };
const ROSTER_CHANGED: Expected = { kind: 'refused', status: 409, codes: ['roster_changed'], exit: EXIT.conflict };

/** Every modifier set: the 6 subsets of the writing three × the 4 plain ones or none. */
export function modifierSets(): Modifier[][] {
  const subsets: Modifier[][] = [];
  for (let mask = 0; mask < 1 << WRITING_MODIFIERS.length; mask += 1) {
    const set = WRITING_MODIFIERS.filter((_m, bit) => (mask >> bit) & 1);
    if (!set.includes('note') || set.includes('reply-to')) subsets.push(set);
  }
  return subsets.flatMap((set) => [set, ...PLAIN_MODIFIERS.map((plain): Modifier[] => [...set, plain])]);
}

const toolFor = (intended: Tool, modifiers: readonly Modifier[]): Tool => (modifiers.includes('model') && intended === 'codex' ? 'claude' : intended);

function targetOf(base: BaseOp, tool: Tool): Pick<TableRow, 'target' | 'targetTool' | 'typedInstance'> {
  if (registers(base)) return { target: { instanceId: FIXTURE.adHoc, agent: tool }, targetTool: tool, typedInstance: FIXTURE.adHoc };
  return { target: { instanceId: FIXTURE.instanceOf[tool] }, targetTool: tool, typedInstance: FIXTURE.instanceOf[tool] };
}

const refusedBy = (stage: ExpectedPolicy['stage'], origins: readonly string[], code: string, endpoint?: 'from' | 'to'): Expected => ({
  kind: 'refused', status: 409, codes: [code], exit: EXIT.policy,
  policy: { stage, operation: stage === 'target' ? 'send' : stage, tool: 'antigravity', origins, ...(endpoint ? { endpoint } : {}) },
});

/** The verdict without an interrupt, in the order of the header. */
export function verdictOf(row: RowFields): Expected {
  if (row.interrupt.kind === 'h-S1-stop') return { kind: 'stopped' };
  if (row.interrupt.kind === 'h-S3') return { kind: 'open-u7', neverTypedInto: 'antigravity' };
  const restricted = (tool: Tool): boolean => tool === 'antigravity' && row.declaration !== 'api-key';
  if (row.replyTo) {
    if (row.rosterFault === row.replyTo.instanceId) return { kind: 'refused', status: 503, codes: ['RELAY_ENDPOINT_UNRESOLVED'], exit: EXIT.unexpected };
    // U2: rule 0 first. I2a: `to` is the tool typed into, `from` the roster's; `from` is judged first.
    if (restricted(row.replyTo.tool) || restricted(row.targetTool)) return refusedBy('relay', ['relay'], 'RELAY_TOOL_POLICY_DENIED', restricted(row.replyTo.tool) ? 'from' : 'to');
  }
  if (restricted(row.targetTool) && !isHuman(row.origin)) return refusedBy('target', [row.origin], 'TOOL_POLICY_DENIED');
  // Auto-Yes is refused from every origin; today's judgment takes it as `legacy` (`findWriteToolPolicyRefusal`).
  if (has(row, 'auto-yes') && restricted(row.targetTool)) return refusedBy('auto-yes', ['legacy', row.origin], 'TOOL_POLICY_DENIED');
  if (row.replyTo && row.replyTo.instanceId === row.typedInstance) return { kind: 'refused', status: 409, codes: ['RELAY_SELF_TARGET'], exit: EXIT.usage };
  if (has(row, 'auto-yes') && row.shutdown) return { kind: 'refused', status: 503, codes: null, exit: EXIT.unexpected };
  if (registers(row.base) && row.rosterFull) return { kind: 'refused', status: ROSTER_LIMIT_REFUSAL.status, codes: [ROSTER_LIMIT_REFUSAL.code], exit: EXIT.usage };
  if (has(row, 'note') && row.mem !== 'on') {
    const code = row.mem === 'off' ? 'disabled' : 'limit_exceeded';
    return { kind: 'refused', status: 409, codes: [code], exit: MEM_EXIT[code] };
  }
  const tool = row.targetTool;
  return {
    kind: 'allowed',
    writes: {
      task: writesContract(row.base),
      rosterRow: registers(row.base) ? row.target.instanceId : null,
      role: setsRole(row.base) ? { instanceId: row.typedInstance, state: row.base === 'no-role' ? 'none' : 'role' } : null,
      relay: row.replyTo ? { from: row.replyTo.instanceId, to: row.typedInstance } : null,
      note: has(row, 'note'),
      grant: has(row, 'auto-yes') ? { key: `${tool}/${row.typedInstance}`, answerMode: row.existingGrant ? 'careful' : row.autoYesTerms.answerMode, durationMs: row.autoYesTerms.durationMs } : null,
    },
    typed: { tool, instanceId: row.typedInstance },
    judged: { target: tool, ...(row.replyTo ? { relay: { from: row.replyTo.tool, to: tool } } : {}) },
  };
}

function interruptVerdict(row: RowFields): Expected {
  const interrupt = row.interrupt;
  if (interrupt.kind !== 'h-S2') return verdictOf(row);
  // Not a target: S2 reads the declaration again (I3c) and judges it.
  if (interrupt.input === 'declaration') return verdictOf({ ...row, declaration: 'none' });
  // C3b: only the roster's revision moved (an instance no end is).
  if (interrupt.input === 'unrelated-roster') return ROSTER_CHANGED;
  // C3: the target or a reply-to end is not S1's candidate any more (§4.2 (a), H1 12-10).
  return TARGET_CHANGED;
}

const HOOKS: Record<Interrupt['kind'], TableRow['hooks']> = {
  'h-S1-stop': { reached: ['h-S1'], notReached: ['h-S2'] }, 'h-S2': { reached: ['h-S2'], notReached: ['h-S3'] },
  's0-first': { reached: [], notReached: ['h-S1', 'h-S2'] }, 'h-S3': { reached: ['h-S3'], notReached: [] },
  'h-S3b': { reached: ['h-S3b'], notReached: [] }, none: { reached: [], notReached: [] },
};

function row(fields: RowFields, label: string): TableRow {
  const mods = fields.modifiers.length > 0 ? ` +${fields.modifiers.join('+')}` : '';
  const decl = fields.declaration === 'api-key' ? ' [api-key]' : '';
  const named = fields.target.instanceId === '' ? '(default)' : fields.target.instanceId;
  return {
    ...fields,
    name: `${label}: ${fields.base}${mods} → ${named}(${fields.targetTool}) from ${fields.origin}${decl}`,
    hooks: HOOKS[fields.interrupt.kind],
    expected: interruptVerdict(fields),
  };
}

const plain = {
  declaration: 'none' as const, worktreeDefault: 'codex' as const, rosterFull: false, mem: 'on' as const,
  existingGrant: false, shutdown: false, existingRole: null, autoYesTerms: { durationMs: 3_600_000, answerMode: 'recommended' as const },
  interrupt: { kind: 'none' } as const,
};
const replyToOf = (modifiers: readonly Modifier[], tool: Tool = 'claude'): TableRow['replyTo'] =>
  modifiers.includes('reply-to') ? { instanceId: tool === 'antigravity' ? FIXTURE.replyToAntigravity : FIXTURE.replyTo, tool } : undefined;

/** Every row of the new route's table (design §6.1). */
export function sendOperationRows(): TableRow[] {
  const rows: TableRow[] = [];
  const add = (fields: RowFields, label: string): void => void rows.push(row(fields, label));
  const combos = BASE_OPS.flatMap((base) => modifierSets().map((modifiers) => ({ base, modifiers })));
  const withModifier = (modifier: Modifier) => combos.filter(({ modifiers }) => modifiers.includes(modifier));

  // 宛先の方針: antigravity, no declaration, from everyone but a person (with --reply-to, rule 0 first: U2).
  for (const { base, modifiers } of combos) for (const origin of ORIGINS.filter((o) => !isHuman(o))) add({ ...plain, base, modifiers, origin, ...targetOf(base, 'antigravity'), replyTo: replyToOf(modifiers), family: 'target-policy' }, 'target-policy');
  // relay の規則 0: the reply-to end is antigravity; every origin.
  for (const { base, modifiers } of withModifier('reply-to')) for (const origin of ORIGINS) add({ ...plain, base, modifiers, origin, ...targetOf(base, toolFor('codex', modifiers)), replyTo: replyToOf(modifiers, 'antigravity'), family: 'relay-rule0' }, 'relay-rule0');
  // Auto-Yes の方針: a person may send to antigravity, nobody may arm Auto-Yes on it (with a relay, rule 0 first).
  for (const { base, modifiers } of withModifier('auto-yes')) for (const origin of HUMAN_ORIGINS) add({ ...plain, base, modifiers, origin, ...targetOf(base, 'antigravity'), replyTo: replyToOf(modifiers), family: 'auto-yes-policy' }, 'auto-yes-policy');
  // relay の方針以外 (C5): the self relay, RELAY_SELF_TARGET.
  for (const { base, modifiers } of withModifier('reply-to')) {
    const targeted = targetOf(base, toolFor('codex', modifiers));
    add({ ...plain, base, modifiers, origin: 'terminal', ...targeted, replyTo: { instanceId: targeted.typedInstance, tool: targeted.targetTool }, family: 'relay-non-policy' }, 'relay-non-policy');
  }
  // 名簿 (C6): --register on a full roster.
  for (const { base, modifiers } of combos.filter(({ base }) => registers(base))) add({ ...plain, rosterFull: true, base, modifiers, origin: 'terminal', ...targetOf(base, toolFor('codex', modifiers)), replyTo: replyToOf(modifiers), family: 'roster' }, 'roster');
  // mem (C4): --note with mem off (`disabled`) and at its limit (`limit_exceeded`).
  for (const mem of ['off', 'limit'] as const) for (const { base, modifiers } of withModifier('note')) add({ ...plain, mem, base, modifiers, origin: 'session', ...targetOf(base, toolFor('codex', modifiers)), replyTo: replyToOf(modifiers), family: 'mem' }, `mem ${mem}`);
  for (const base of BASE_OPS) {
    // Auto-Yes の shutdown (§4.2 (b) 3).
    add({ ...plain, shutdown: true, base, modifiers: ['auto-yes'], origin: 'terminal', ...targetOf(base, 'codex'), family: 'shutdown' }, 'shutdown');
    // 既存の grant (onlyIfOff): refused by rule 0 it stays as it was; allowed it stays on.
    add({ ...plain, existingGrant: true, base, modifiers: ['reply-to', 'auto-yes'], origin: 'terminal', ...targetOf(base, 'codex'), replyTo: replyToOf(['reply-to'], 'antigravity'), family: 'existing-grant' }, 'existing-grant refused');
    add({ ...plain, existingGrant: true, base, modifiers: ['auto-yes'], origin: 'terminal', ...targetOf(base, 'codex'), family: 'existing-grant' }, 'existing-grant allowed');
  }
  // ロールの条件の競合 (today's PUT /instances/roles): the target holds `none`, the operation sets a role.
  for (const base of ['role', 'contract-role'] as const) {
    add({ ...plain, existingRole: 'none', base, modifiers: [], origin: 'terminal', ...targetOf(base, 'codex'), family: 'role-conflict' }, 'role-conflict allowed');
    add({ ...plain, existingRole: 'none', base, modifiers: ['reply-to'], origin: 'terminal', ...targetOf(base, 'codex'), replyTo: replyToOf(['reply-to'], 'antigravity'), family: 'role-conflict' }, 'role-conflict refused');
  }
  // Auto-Yes の条件: the terms reach the grant.
  for (const durationMs of [3_600_000, 86_400_000]) for (const answerMode of ['recommended', 'careful'] as const) add({ ...plain, autoYesTerms: { durationMs, answerMode }, base: 'send', modifiers: ['auto-yes'], origin: 'terminal', ...targetOf('send', 'codex'), family: 'auto-yes-terms' }, `auto-yes-terms ${durationMs / 3_600_000}h ${answerMode}`);
  // 拒否なし: codex (claude for --model), every origin. The negative control of the table.
  for (const { base, modifiers } of combos) for (const origin of ORIGINS) add({ ...plain, base, modifiers, origin, ...targetOf(base, toolFor('codex', modifiers)), replyTo: replyToOf(modifiers), family: 'none' }, 'allowed');
  // 申告あり (folded): one all-allowed row per base, antigravity from an agent, every writing modifier.
  const allWriting: Modifier[] = ['reply-to', 'auto-yes', 'note'];
  for (const base of BASE_OPS) add({ ...plain, declaration: 'api-key', base, modifiers: allWriting, origin: 'agent', ...targetOf(base, 'antigravity'), replyTo: replyToOf(allWriting), family: 'declared' }, 'declared');
  // 割り込み (§6.1, §4.3), on `--contract --reply-to --auto-yes` from an agent (no `expect`: U4).
  const interruptBase = { ...plain, base: 'contract' as const, modifiers: ['reply-to', 'auto-yes'] as Modifier[], origin: 'agent' as const, family: 'interrupt' as const, replyTo: replyToOf(['reply-to']) };
  const byDefault = { target: { instanceId: '' }, targetTool: 'codex' as const, typedInstance: 'codex' };
  for (const input of ['roster-tool', 'default', 'reply-to-roster'] as const) {
    const targeted = input === 'default' ? byDefault : targetOf('contract', 'codex');
    for (const direction of ['to-deny', 'to-other'] as const) add({ ...interruptBase, ...targeted, interrupt: { kind: 'h-S2', input, direction } }, `h-S2 ${input} ${direction}`);
    const refusing: RowFields = input === 'reply-to-roster'
      ? { ...interruptBase, ...targeted, replyTo: replyToOf(['reply-to'], 'antigravity'), interrupt: { kind: 's0-first', input } }
      : { ...interruptBase, ...targetOf('contract', 'antigravity'), ...(input === 'default' ? { target: { instanceId: '' }, typedInstance: 'antigravity', worktreeDefault: 'antigravity' as const } : {}), interrupt: { kind: 's0-first', input } };
    add(refusing, `S0 refuses before h-S2 (${input})`);
  }
  add({ ...interruptBase, ...targetOf('contract', 'antigravity'), declaration: 'api-key', interrupt: { kind: 'h-S2', input: 'declaration', direction: 'to-deny' } }, 'h-S2 declaration to-deny');
  add({ ...interruptBase, ...targetOf('contract', 'antigravity'), interrupt: { kind: 's0-first', input: 'declaration' } }, 'S0 refuses before h-S2 (declaration)');
  add({ ...interruptBase, ...targetOf('contract', 'codex'), interrupt: { kind: 'h-S3' } }, 'h-S3 the roster tool turns antigravity after the launch (U7: partial)');
  add({ ...interruptBase, ...targetOf('contract', 'codex'), interrupt: { kind: 'h-S3b' } }, 'h-S3b the reply-to end turns antigravity after the keys');
  // C3b: `--register --role` whose `expect.rosterRevision` is stale because h-S2 added an instance no end is.
  add({ ...plain, base: 'register-role', modifiers: ['reply-to'], origin: 'terminal', ...targetOf('register-role', 'codex'), replyTo: replyToOf(['reply-to']), interrupt: { kind: 'h-S2', input: 'unrelated-roster', direction: 'to-other' }, family: 'roster-revision' }, 'C3b roster revision only');
  // S1 の「書き込み無し」: stop at h-S1, every base with every writing modifier.
  for (const base of BASE_OPS) add({ ...plain, base, modifiers: allWriting, origin: 'session', ...targetOf(base, 'codex'), replyTo: replyToOf(allWriting), interrupt: { kind: 'h-S1-stop' }, family: 's1-writes-nothing' }, 'S1 writes nothing');
  // 解決の食い違い (N1, I2a): an ad-hoc id + --agent antigravity + --reply-to, with and without --register.
  for (const base of ['send', 'register'] as const) {
    for (const origin of ORIGINS) add({ ...plain, base, modifiers: ['reply-to'], origin, target: { instanceId: FIXTURE.adHoc, agent: 'antigravity' }, targetTool: 'antigravity', typedInstance: FIXTURE.adHoc, replyTo: replyToOf(['reply-to']), family: 'mismatch' }, 'mismatch');
    // Control: --agent codex with the default claude — allowed, and `to` judged as codex (U1's `policy.relay.to`).
    add({ ...plain, worktreeDefault: 'claude', base, modifiers: ['reply-to'], origin: 'agent', target: { instanceId: FIXTURE.adHoc, agent: 'codex' }, targetTool: 'codex', typedInstance: FIXTURE.adHoc, replyTo: replyToOf(['reply-to']), family: 'mismatch' }, 'mismatch control');
  }
  // 端の解決の失敗: the reply-to end's roster read throws (C15).
  add({ ...plain, base: 'send', modifiers: ['reply-to'], origin: 'agent', ...targetOf('send', 'codex'), replyTo: replyToOf(['reply-to']), rosterFault: FIXTURE.replyTo, family: 'endpoint-unresolved' }, 'endpoint-unresolved');
  return rows;
}

/**
 * The body of `POST /api/worktrees/:id/send-operation` for a row (§4.1). `roleId` is the
 * fixture's role; `rosterRevision` the roster's revision read before the operation, sent as
 * `expect.rosterRevision` by the `--register --role` rows only (what today's CLI sends).
 */
export function sendOperationBody(row: Pick<TableRow, 'origin' | 'base' | 'target' | 'targetTool' | 'replyTo' | 'modifiers' | 'autoYesTerms'>, roleId: string, rosterRevision?: string): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (row.origin !== 'legacy') Object.assign(body, { origin: row.origin, originEvidence: 'test:send-operation-table-4466' });
  if (writesContract(row.base)) body.contract = { path: FIXTURE.contractPath };
  else body.message = FIXTURE.message;
  if (row.target.instanceId !== '') body.target = { instanceId: row.target.instanceId, ...(row.target.agent ? { agent: row.target.agent } : {}) };
  if (registers(row.base)) body.register = { alias: null };
  if (setsRole(row.base)) body.role = row.base === 'no-role' ? { state: 'none' } : { state: 'role', roleId };
  if (row.base === 'register-role' && rosterRevision !== undefined) body.expect = { rosterRevision };
  if (row.replyTo) body.replyTo = { worktreeId: FIXTURE.worktreeId, instanceId: row.replyTo.instanceId, allowRelayChain: false };
  if (has(row, 'auto-yes')) {
    const afterSend = has(row, 'model') && row.targetTool !== 'claude';
    body.autoYes = { durationMs: row.autoYesTerms.durationMs, timing: afterSend ? 'after-send' : 'before-send', onlyIfOff: true, answerMode: row.autoYesTerms.answerMode, stopPattern: null };
  }
  if (has(row, 'note') && row.replyTo) body.note = { text: FIXTURE.noteText, author: { worktreeId: FIXTURE.worktreeId, instanceId: row.replyTo.instanceId } };
  if (has(row, 'model')) body.model = row.targetTool === 'antigravity' ? FIXTURE.antigravityModel : FIXTURE.claudeModel;
  if (has(row, 'new-conversation')) body.newConversation = true;
  if (has(row, 'no-brief')) body.brief = 'skip';
  if (has(row, 'with-brief')) body.brief = 'force';
  return body;
}
