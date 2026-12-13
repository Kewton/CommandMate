/**
 * Issue #4466 PR0: the rows of the send-operation table, generated from the axes of
 * `docs/design/send-atomic-4466.md` §6.1 (第 3.2 版), with what each row expects. Pure data.
 *
 * The expectation is the design's text only: a refused operation leaves nothing (I1). The policy
 * refusals come before the others (I9): the relay's rule 0, then the target's tool policy, then
 * Auto-Yes's (§4.2 (b), U2); then the relay's own rules (C5), the shutdown, the roster (C6, 400
 * `invalid_request` by U3), the role setting, mem (C4). A policy refusal answers `policy.stage`
 * and the copy of the origin sent (§6.1). An allowed operation answers `policy.target.tool` and,
 * with a relay, `policy.relay.from` / `.to` (U1). S2 (a): a target or reply-to end changed since
 * S1 is 409 `SEND_TARGET_CHANGED`, `sendOutcome: 'not_sent'`, exit 34 (C3); the roster revision
 * alone (`expect.rosterRevision`) is 409 `roster_changed`, exit 31 (C3b).
 *
 * ## Not expected here (the design does not say; PM to decide, §8.3)
 *  - U4: the `reason` / `target` / `current` / `requestId` of S2 (a)'s 409, and which wins when the
 *    target and the revision differ at once (no row makes both differ: the rows that send `expect`
 *    get no target change; C3b moves an instance no end is; the CLI's K1 changes another worktree).
 *  - U5: `relay-request-parent` when S2 rolls back (no row reads the log). U7: whether S3 goes
 *    through #4534's fence (the h-S3 row expects only nothing typed into the tool it turned to).
 *  - Undecided values (null): `policy.tool` / `.endpoint` / `.operation`'s values; the shutdown's
 *    status, code and exit; the role setting's refusal; C5's status; mem's status (C4: its exit).
 *  - K1 with the default changed (§1): whether the new path answers C3, rule 0 or allows (I2a
 *    judges `to` by the tool typed) is open; only today's defect is pinned (the CLI rows).
 *
 * ## The axes, and the one reduction (§6.1, P5)
 * Crossed in full: the base (7) × the writing modifiers' subsets (`--reply-to`, `--auto-yes`, `--note` needing `--reply-to`:
 * 6) × `--model` (2) × `--new-conversation` (2) × the brief (none, `--no-brief`, `--with-brief`: 3) = 504, each from the
 * origins its family is refused or allowed from (`--model` on codex is a CLI usage error: those rows send to claude).
 * Folded: only the declaration (`api-key`), to one all-allowed row per base. Every cross-policy
 * pair has rows where a policy refuses first: the existing grant, the shutdown, the role conflict,
 * the self relay, the full roster (and a bad id), the role setting, mem off / at its limit, and
 * Auto-Yes with a relay. The h-S2 interrupts run on every base × writing subset they apply to.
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
export type Modifier = (typeof WRITING_MODIFIERS)[number] | 'model' | 'new-conversation' | 'no-brief' | 'with-brief';
export type Tool = 'codex' | 'antigravity' | 'claude';
export type Family =
  | 'target-policy' | 'relay-rule0' | 'auto-yes-policy' | 'relay-non-policy' | 'roster' | 'roster-id' | 'role-refused' | 'mem'
  | 'shutdown' | 'existing-grant' | 'role-conflict' | 'auto-yes-terms' | 'none' | 'declared'
  | 'interrupt' | 'roster-revision' | 'mismatch' | 'endpoint-unresolved' | 's1-writes-nothing';
/** The inputs h-S2 changes; `unrelated-roster` adds an instance no end is (C3b: the revision alone moves). */
export type InterruptInput = 'roster-tool' | 'default' | 'reply-to-roster' | 'declaration' | 'unrelated-roster';

/**
 * §6.1 「割り込み」. `h-S2` `to-deny` / `to-other`: from the allowing value to a refusing / another
 * allowing one (the declaration: api-key → none). `s0-first`: the refusing value would be turned
 * allowing at h-S2, but S0 refuses first (I9).
 */
export type Interrupt =
  | { kind: 'none' | 'h-S3' | 'h-S3b' | 'h-S1-stop' }
  | { kind: 'h-S2'; input: InterruptInput; direction: 'to-deny' | 'to-other' }
  | { kind: 's0-first'; input: InterruptInput };

export type Stage = 'target' | 'relay' | 'auto-yes';
export type Expected =
  /** null: the design names none (status: any 4xx / 5xx). `stage`: a policy refusal (with the origin's copy). */
  | { kind: 'refused'; status: number | null; codes: readonly string[] | null; stage?: Stage; sendOutcome?: 'not_sent'; exit: number | null }
  | {
      kind: 'allowed';
      writes: {
        task: boolean; rosterRow: string | null; role: { instanceId: string; state: 'role' | 'none' } | null; note: boolean;
        /** `requesterTool`: `session_relays.requester_tool`, the `from` end's roster tool (§6.1 第 3.2 版). */
        relay: { from: string; to: string; requesterTool: Tool } | null;
        grant: { key: string; answerMode: 'recommended' | 'careful'; durationMs: number } | null;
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
 * the target's role before (the role-conflict fixture). `badRole`: the role named does not exist.
 * `rosterFault`: an instance whose roster read throws.
 */
export interface TableRow {
  name: string; family: Family; base: BaseOp; modifiers: readonly Modifier[]; origin: Origin;
  declaration: 'none' | 'api-key'; worktreeDefault: Tool;
  target: { instanceId: string; agent?: Tool }; targetTool: Tool; typedInstance: string;
  replyTo?: { instanceId: string; tool: Tool };
  rosterFull: boolean; mem: 'on' | 'off' | 'limit'; existingGrant: boolean; shutdown: boolean; existingRole: 'none' | null; badRole?: true;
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
/** An instance id the roster refuses (C6 「上限・id」, `INSTANCE_ID_PATTERN`). */
export const BAD_INSTANCE_ID = 'Bad Id!';

type Refused = Extract<Expected, { kind: 'refused' }>;
const refused = (status: number | null, codes: readonly string[] | null, exit: number | null, more: Partial<Refused> = {}): Refused => ({ kind: 'refused', status, codes, exit, ...more });
const TARGET_CHANGED = refused(409, ['SEND_TARGET_CHANGED'], EXIT.targetChanged, { sendOutcome: 'not_sent' });
const ROSTER_CHANGED = refused(409, ['roster_changed'], EXIT.conflict);
const policyRefusal = (stage: Stage, code: string): Refused => refused(409, [code], EXIT.policy, { stage });

/** Every modifier set: the 6 subsets of the writing three × `--model` × `--new-conversation` × the brief. */
export function modifierSets(): Modifier[][] {
  const subsets: Modifier[][] = [];
  for (let mask = 0; mask < 1 << WRITING_MODIFIERS.length; mask += 1) {
    const set = WRITING_MODIFIERS.filter((_m, bit) => (mask >> bit) & 1);
    if (!set.includes('note') || set.includes('reply-to')) subsets.push(set);
  }
  const plains = [[], ['model']].flatMap((m): Modifier[][] => [m as Modifier[], [...m, 'new-conversation'] as Modifier[]])
    .flatMap((m): Modifier[][] => [m, [...m, 'no-brief'], [...m, 'with-brief']]);
  return subsets.flatMap((set) => plains.map((plain): Modifier[] => [...set, ...plain]));
}

const toolFor = (intended: Tool, modifiers: readonly Modifier[]): Tool => (modifiers.includes('model') && intended === 'codex' ? 'claude' : intended);

function targetOf(base: BaseOp, tool: Tool): Pick<TableRow, 'target' | 'targetTool' | 'typedInstance'> {
  if (registers(base)) return { target: { instanceId: FIXTURE.adHoc, agent: tool }, targetTool: tool, typedInstance: FIXTURE.adHoc };
  return { target: { instanceId: FIXTURE.instanceOf[tool] }, targetTool: tool, typedInstance: FIXTURE.instanceOf[tool] };
}

/** The verdict without an interrupt, in the order of the header. */
export function verdictOf(row: RowFields): Expected {
  if (row.interrupt.kind === 'h-S1-stop') return { kind: 'stopped' };
  if (row.interrupt.kind === 'h-S3') return { kind: 'open-u7', neverTypedInto: 'antigravity' };
  const restricted = (tool: Tool): boolean => tool === 'antigravity' && row.declaration !== 'api-key';
  if (row.replyTo) {
    if (row.rosterFault === row.replyTo.instanceId) return refused(503, ['RELAY_ENDPOINT_UNRESOLVED'], EXIT.unexpected); // C15, H4
    // U2: rule 0 first. I2a: `to` is the tool typed into, `from` the roster's.
    if (restricted(row.replyTo.tool) || restricted(row.targetTool)) return policyRefusal('relay', 'RELAY_TOOL_POLICY_DENIED');
  }
  if (restricted(row.targetTool) && !isHuman(row.origin)) return policyRefusal('target', 'TOOL_POLICY_DENIED');
  if (has(row, 'auto-yes') && restricted(row.targetTool)) return policyRefusal('auto-yes', 'TOOL_POLICY_DENIED');
  if (row.replyTo && row.replyTo.instanceId === row.typedInstance) return refused(null, ['RELAY_SELF_TARGET'], EXIT.usage); // C5
  if (has(row, 'auto-yes') && row.shutdown) return refused(null, null, null); // I3a, §6.3
  if (registers(row.base) && (row.rosterFull || row.target.instanceId === BAD_INSTANCE_ID)) return refused(ROSTER_LIMIT_REFUSAL.status, [ROSTER_LIMIT_REFUSAL.code], EXIT.usage);
  if (row.badRole) return refused(null, null, null); // §4.2 (b) 5, §6.3
  if (has(row, 'note') && row.mem !== 'on') {
    const code = row.mem === 'off' ? 'disabled' : 'limit_exceeded';
    return refused(null, [code], MEM_EXIT[code]);
  }
  const tool = row.targetTool;
  return {
    kind: 'allowed',
    writes: {
      task: writesContract(row.base),
      rosterRow: registers(row.base) ? row.target.instanceId : null,
      role: setsRole(row.base) ? { instanceId: row.typedInstance, state: row.base === 'no-role' ? 'none' : 'role' } : null,
      note: has(row, 'note'),
      relay: row.replyTo ? { from: row.replyTo.instanceId, to: row.typedInstance, requesterTool: row.replyTo.tool } : null,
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
  const expected = interruptVerdict(fields);
  // An h-S2 row the re-judgment allows goes on to S3.
  const hooks = expected.kind === 'allowed' && fields.interrupt.kind === 'h-S2' ? { reached: ['h-S2'] as SendOperationHookPoint[], notReached: [] } : HOOKS[fields.interrupt.kind];
  return { ...fields, name: `${label}: ${fields.base}${mods} → ${named}(${fields.targetTool}) from ${fields.origin}${decl}`, hooks, expected };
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
  const writing = combos.filter(({ modifiers }) => modifiers.every((m) => (WRITING_MODIFIERS as readonly string[]).includes(m)));
  const withModifier = (modifier: Modifier) => combos.filter(({ modifiers }) => modifiers.includes(modifier));
  /** A non-policy family's row (codex, claude for --model, from `origin`), and the same to antigravity from `policyOrigin`: a policy refuses first (I9). */
  const crossed = (family: Family, origin: Origin, policyOrigin: Origin, base: BaseOp, modifiers: Modifier[], fields: (own: ReturnType<typeof targetOf>) => Partial<RowFields> = () => ({})): void => {
    for (const tool of [toolFor('codex', modifiers), 'antigravity'] as const) {
      const [own, first] = [targetOf(base, tool), tool === 'antigravity'];
      const extra = fields(own);
      const label = `${family}${extra.mem ? ` ${extra.mem}` : ''}${first ? ' (policy first)' : ''}`;
      add({ ...plain, ...own, replyTo: replyToOf(modifiers), base, modifiers, ...extra, origin: first ? policyOrigin : origin, family }, label);
    }
  };

  // 宛先の方針: antigravity, no declaration, from everyone but a person (with --reply-to, rule 0 first: U2).
  for (const { base, modifiers } of combos) for (const origin of ORIGINS.filter((o) => !isHuman(o))) add({ ...plain, base, modifiers, origin, ...targetOf(base, 'antigravity'), replyTo: replyToOf(modifiers), family: 'target-policy' }, 'target-policy');
  // relay の規則 0: the reply-to end is antigravity; every origin.
  for (const { base, modifiers } of withModifier('reply-to')) for (const origin of ORIGINS) add({ ...plain, base, modifiers, origin, ...targetOf(base, toolFor('codex', modifiers)), replyTo: replyToOf(modifiers, 'antigravity'), family: 'relay-rule0' }, 'relay-rule0');
  // Auto-Yes の方針: a person may send to antigravity, nobody may arm Auto-Yes on it (with a relay, rule 0 first).
  for (const { base, modifiers } of withModifier('auto-yes')) for (const origin of HUMAN_ORIGINS) add({ ...plain, base, modifiers, origin, ...targetOf(base, 'antigravity'), replyTo: replyToOf(modifiers), family: 'auto-yes-policy' }, 'auto-yes-policy');
  // relay の方針以外 (C5): the self relay (to antigravity: rule 0 first).
  for (const { base, modifiers } of withModifier('reply-to')) crossed('relay-non-policy', 'terminal', 'terminal', base, modifiers, (own) => ({ replyTo: { instanceId: own.typedInstance, tool: own.targetTool } }));
  for (const { base, modifiers } of combos) {
    if (registers(base)) {
      // 名簿 (C6): --register on a full roster, and an id the roster refuses (from an agent to antigravity: the policy first).
      crossed('roster', 'terminal', 'agent', base, modifiers, () => ({ rosterFull: true }));
      crossed('roster-id', 'terminal', 'agent', base, modifiers, (own) => ({ target: { ...own.target, instanceId: BAD_INSTANCE_ID }, typedInstance: BAD_INSTANCE_ID }));
    }
    // ロールの設定の拒否 (§4.2 (b) 5, §6.3): a role that does not exist.
    if (setsRole(base) && base !== 'no-role') crossed('role-refused', 'terminal', 'agent', base, modifiers, () => ({ badRole: true }));
    // mem (C4): --note with mem off (`disabled`) and at its limit (`limit_exceeded`).
    if (modifiers.includes('note')) for (const mem of ['off', 'limit'] as const) crossed('mem', 'session', 'session', base, modifiers, () => ({ mem }));
  }
  for (const base of BASE_OPS) {
    // Auto-Yes の shutdown (§4.2 (b) 3; to antigravity, Auto-Yes's policy first).
    crossed('shutdown', 'terminal', 'terminal', base, ['auto-yes'], () => ({ shutdown: true }));
    // 既存の grant (onlyIfOff): refused by rule 0 it stays as it was; allowed it stays on.
    add({ ...plain, existingGrant: true, base, modifiers: ['reply-to', 'auto-yes'], origin: 'terminal', ...targetOf(base, 'codex'), replyTo: replyToOf(['reply-to'], 'antigravity'), family: 'existing-grant' }, 'existing-grant refused');
    add({ ...plain, existingGrant: true, base, modifiers: ['auto-yes'], origin: 'terminal', ...targetOf(base, 'codex'), family: 'existing-grant' }, 'existing-grant allowed');
  }
  // ロールの条件の競合 (today's PUT /instances/roles): the target holds `none`, the operation sets a role.
  for (const base of ['role', 'contract-role'] as const) for (const refusing of [false, true]) add({ ...plain, existingRole: 'none', base, modifiers: refusing ? ['reply-to'] : [], origin: 'terminal', ...targetOf(base, 'codex'), replyTo: refusing ? replyToOf(['reply-to'], 'antigravity') : undefined, family: 'role-conflict' }, `role-conflict ${refusing ? 'refused' : 'allowed'}`);
  // Auto-Yes の条件: the terms reach the grant.
  for (const durationMs of [3_600_000, 86_400_000]) for (const answerMode of ['recommended', 'careful'] as const) add({ ...plain, autoYesTerms: { durationMs, answerMode }, base: 'send', modifiers: ['auto-yes'], origin: 'terminal', ...targetOf('send', 'codex'), family: 'auto-yes-terms' }, `auto-yes-terms ${durationMs / 3_600_000}h ${answerMode}`);
  // 拒否なし: codex (claude for --model), every origin. The negative control of the table.
  for (const { base, modifiers } of combos) for (const origin of ORIGINS) add({ ...plain, base, modifiers, origin, ...targetOf(base, toolFor('codex', modifiers)), replyTo: replyToOf(modifiers), family: 'none' }, 'allowed');
  // 申告あり (folded): one all-allowed row per base, antigravity from an agent, every writing modifier.
  const allWriting: Modifier[] = ['reply-to', 'auto-yes', 'note'];
  for (const base of BASE_OPS) add({ ...plain, declaration: 'api-key', base, modifiers: allWriting, origin: 'agent', ...targetOf(base, 'antigravity'), replyTo: replyToOf(allWriting), family: 'declared' }, 'declared');
  // 割り込み h-S2 (§6.1, §4.3) on every base × writing subset: the declaration lifted (from an agent and a
  // person); the roster tool, the default (send / contract) and the reply-to end where the base sends no `expect` (U4).
  const interrupt = { ...plain, family: 'interrupt' as const };
  for (const { base, modifiers } of writing) {
    const replyTo = replyToOf(modifiers);
    for (const origin of ['agent', 'terminal'] as const) add({ ...interrupt, base, modifiers, origin, ...targetOf(base, 'antigravity'), replyTo, declaration: 'api-key', interrupt: { kind: 'h-S2', input: 'declaration', direction: 'to-deny' } }, 'h-S2 declaration lifted');
    const inputs = base === 'register-role' ? [] : (['roster-tool', 'reply-to-roster', 'default'] as const).filter((input) =>
      (input !== 'roster-tool' || !registers(base)) && (input !== 'reply-to-roster' || replyTo) && (input !== 'default' || base === 'send' || base === 'contract'));
    for (const input of inputs) {
      const targeted = input === 'default' ? { target: { instanceId: '' }, targetTool: 'codex' as const, typedInstance: 'codex' } : targetOf(base, 'codex');
      for (const direction of ['to-deny', 'to-other'] as const) add({ ...interrupt, base, modifiers, origin: 'agent', ...targeted, replyTo, interrupt: { kind: 'h-S2', input, direction } }, `h-S2 ${input} ${direction}`);
    }
  }
  // S0 refuses before h-S2 would turn the refusing value allowing (I9); h-S3 / h-S3b; on `--contract --reply-to --auto-yes`.
  const shape = { ...interrupt, base: 'contract' as const, modifiers: ['reply-to', 'auto-yes'] as Modifier[], origin: 'agent' as const, replyTo: replyToOf(['reply-to']) };
  add({ ...shape, ...targetOf('contract', 'antigravity'), interrupt: { kind: 's0-first', input: 'roster-tool' } }, 'S0 refuses before h-S2 (roster-tool)');
  add({ ...shape, ...targetOf('contract', 'antigravity'), target: { instanceId: '' }, typedInstance: 'antigravity', worktreeDefault: 'antigravity', interrupt: { kind: 's0-first', input: 'default' } }, 'S0 refuses before h-S2 (default)');
  add({ ...shape, ...targetOf('contract', 'codex'), replyTo: replyToOf(['reply-to'], 'antigravity'), interrupt: { kind: 's0-first', input: 'reply-to-roster' } }, 'S0 refuses before h-S2 (reply-to-roster)');
  add({ ...shape, ...targetOf('contract', 'antigravity'), interrupt: { kind: 's0-first', input: 'declaration' } }, 'S0 refuses before h-S2 (declaration)');
  add({ ...shape, ...targetOf('contract', 'codex'), interrupt: { kind: 'h-S3' } }, 'h-S3 the roster tool turns antigravity after the launch (U7: partial)');
  add({ ...shape, ...targetOf('contract', 'codex'), interrupt: { kind: 'h-S3b' } }, 'h-S3b the reply-to end turns antigravity after the keys');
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
export function sendOperationBody(row: Pick<TableRow, 'origin' | 'base' | 'target' | 'targetTool' | 'replyTo' | 'modifiers' | 'autoYesTerms' | 'badRole'>, roleId: string, rosterRevision?: string): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (row.origin !== 'legacy') Object.assign(body, { origin: row.origin, originEvidence: 'test:send-operation-table-4466' });
  if (writesContract(row.base)) body.contract = { path: FIXTURE.contractPath };
  else body.message = FIXTURE.message;
  if (row.target.instanceId !== '') body.target = { instanceId: row.target.instanceId, ...(row.target.agent ? { agent: row.target.agent } : {}) };
  if (registers(row.base)) body.register = { alias: null };
  if (setsRole(row.base)) body.role = row.base === 'no-role' ? { state: 'none' } : { state: 'role', roleId: row.badRole ? 'no-such-role-4466' : roleId };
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
