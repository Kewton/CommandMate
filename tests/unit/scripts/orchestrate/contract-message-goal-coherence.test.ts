/**
 * The message a worker actually receives — the product's contract preamble and the
 * /orchestrate goal template, read together (Issue #4653).
 *
 * Twice the two halves of one send disagreed: the preamble
 * (`src/lib/tasks/contract-message.ts` `composeContractMessage`) said "these
 * commands must all succeed" and listed `node scripts/run-related-unit-tests.mjs`,
 * while the goal (`scripts/orchestrate/templates/goal.md` step 4) said "do not run
 * it" (#4651; the first time was the `verify exit <n>` return line, #4574). Each
 * half had its own test and each test read only its own half, so this file builds
 * the whole message the way a send does:
 *
 *   contract.mjs `buildContract` (the real goal.md, the default gates and
 *   `unit-related`) → YAML → the real contract parser → `composeContractMessage`
 *   with the real `.commandmate/verify.yaml`.
 *
 * The table: rows are `verify.runBy` (unset / `agent` / `sender`) × the gate
 * commands `resolveGateCommands` resolves; columns are the preamble's word
 * (「成功すること」 or 「実行しない」) and whether a command the goal forbids is
 * the object of 「成功すること」 anywhere in the message.
 *
 * The preamble row is read by the structure `composeContractMessage` writes (a
 * `- ` row ending in the resolved commands joined by ` / `), and the forbidden
 * commands are read from contract.mjs' `WORKER_FORBIDDEN_COMMANDS`, never parsed
 * out of the template's prose. A row that needs a piece #4653 has not added yet
 * reads it inside its own `it`, so each red row names its own reason instead of
 * one failed import turning the whole file red.
 *
 * Nothing here writes to the repository; the real files are only read.
 *
 * @vitest-environment node
 */

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as contractTool from '../../../../scripts/orchestrate/contract.mjs';
import {
  GOAL_TEMPLATE,
  MAX_GOAL_LENGTH,
  UNIT_RELATED_GATE,
  buildContract,
  contractYaml,
  normalizeConfig,
  readTemplate,
} from '../../../../scripts/orchestrate/contract.mjs';
import { DONE_LINE_RE, DONE_LINE_VERDICT } from '../../../../scripts/orchestrate/wait-verify.mjs';
import {
  composeContractMessage,
  resolveGateCommands,
  validateContractAgainstVerifyConfig,
} from '@/lib/tasks/contract-message';
import { MAX_GOAL_LENGTH as PARSER_MAX_GOAL_LENGTH, parseTaskContract, type TaskContract } from '@/lib/tasks/contract-parser';
import { loadVerifyConfig, type VerifyConfig } from '@/lib/verification/verify-config';

const REPO = path.resolve(__dirname, '../../../..');
const ISSUE = 4653;

/** What `composeContractMessage` puts between the preamble and the goal. */
const TASK_HEADING = '\n\n## タスク\n';
const SUCCESS_WORD = '成功すること';
const NOT_RUN_WORD = '実行しない';

/** The command #4651's worker was told both to pass and not to run (the positive control). */
const OBSERVED_4651_COMMAND = 'node scripts/run-related-unit-tests.mjs';

/**
 * The preamble of a contract with no `verify.runBy`, generated from this config
 * against the real verify.yaml, as `composeContractMessage` writes it on develop
 * 878cb282f (before #4653). Acceptance 1 of #4653: a contract that does not write
 * `runBy` must keep this text to the character — the general user's send.
 */
const GOLDEN_PREAMBLE_WITHOUT_RUN_BY = [
  '## 実行契約',
  '- 変更してよいのは次のパスのみ: tests/unit/tasks/contract-message.test.ts, changelog.d/4653.md',
  '- 作業完了後は必ず commit すること（未 commit の作業は未完了とみなされる）',
  '- 完了条件: 次の検証コマンドがすべて成功すること: ' +
    [
      'work-evidence（commit が存在すること。未 commit の変更は作業証跡として数えない）',
      'scope（変更ファイルが scope.allow の内側に収まっていること）',
      'env-clean（タスク開始時に在ったポート・tmux セッション・$HOME / ~/.commandmate 直下のエントリが、増えても減っても不合格）',
      'npm run lint',
      'node scripts/run-lint-sh-if-changed.mjs --base origin/develop',
      'NODE_OPTIONS=--max-old-space-size=6144 npx tsc --noEmit',
      'node scripts/run-related-unit-tests.mjs --base origin/develop',
    ].join(' / '),
].join('\n');

/**
 * The generated contract's preamble (`verify.runBy: sender`) for the same config,
 * to the character (review s14-b P2: two words alone let 「実行しないが、すべて通ること」
 * through). The gate row names the gates as the sender's verdict and scopes
 * 「実行しない」 to the gate run, so the self-check goal.md step 4 asks for is not
 * forbidden by it (review s14-a P1, I6). Wording approved by the PM (#4653 s14 t3).
 */
const GOLDEN_PREAMBLE_SENDER = [
  '## 実行契約',
  '- 変更してよいのは次のパスのみ: tests/unit/tasks/contract-message.test.ts, changelog.d/4653.md',
  '- 作業完了後は必ず commit すること（未 commit の作業は未完了とみなされる）',
  '- 完了の裁定: 返しの後に送り手が次の検証ゲートを流す（ゲートとしてはあなたは実行しない。自己確認はタスクの手順のコマンドだけ）: ' +
    [
      'work-evidence（commit が存在すること。未 commit の変更は作業証跡として数えない）',
      'scope（変更ファイルが scope.allow の内側に収まっていること）',
      'env-clean（タスク開始時に在ったポート・tmux セッション・$HOME / ~/.commandmate 直下のエントリが、増えても減っても不合格）',
      'npm run lint',
      'node scripts/run-lint-sh-if-changed.mjs --base origin/develop',
      'NODE_OPTIONS=--max-old-space-size=6144 npx tsc --noEmit',
      'node scripts/run-related-unit-tests.mjs --base origin/develop',
    ].join(' / '),
].join('\n');

/**
 * The self-check goal.md step 4 names ("確認に使うコマンドは … `npm run lint`、`npx tsc --noEmit` だけにする"),
 * as observed in b1f325c5b's goal — the positive control for I6, independent of the constant.
 */
const OBSERVED_SELF_CHECK_COMMANDS = ['npm run lint', 'npx tsc --noEmit'];
/** How a gate row says 「実行しない」 about the gate run only, leaving the self-check in force. */
const GATE_SCOPED_NOT_RUN = 'ゲートとしてはあなたは実行しない';
const SELF_CHECK_WORD = '自己確認';

type RunBy = 'agent' | 'sender';

/** The orchestrator's config for one Issue, with the default gates (lint-sh is added from verify.yaml). */
function orchestrateConfig(extra: Record<string, unknown> = {}) {
  // normalizeConfig's JSDoc names only `baseDir` (unused here: no issueBodyFile),
  // while the code also reads `worktree` (the runbook's `--worktree`), which adds
  // lint-sh from the real verify.yaml as a generated contract has it.
  const options = { baseDir: REPO, worktree: REPO };
  return normalizeConfig(
    {
      issue: ISSUE,
      title: '契約の送信の前文と雛形の食い違い',
      kind: 'bug',
      agent: 'claude',
      model: 'opus',
      scope: ['tests/unit/tasks/contract-message.test.ts'],
      ...extra,
    },
    options
  );
}

function verifyConfig(): VerifyConfig {
  const config = loadVerifyConfig(REPO);
  if (!config) throw new Error(`${REPO}/.commandmate/verify.yaml is missing`);
  return config;
}

/** The line `contractYaml` writes for the generated contract's `verify.runBy`. */
const GENERATED_RUN_BY_LINE = '  runBy: sender\n';

/**
 * The bytes `contract.mjs generate` writes (`contractYaml`), parsed by the real
 * contract parser — not a re-serialization of buildContract's object (review s14-b P3).
 */
function parseGenerated(config = orchestrateConfig()): TaskContract {
  return parseTaskContract(contractYaml(config), `issue-${ISSUE}.yaml`);
}

/**
 * The generated contract with `verify.runBy` set to one table row, by editing the
 * one `runBy` line of the generated YAML. `undefined` removes the line — a
 * contract written without it.
 */
function contractFor(runBy: RunBy | undefined, config = orchestrateConfig()): TaskContract {
  const yaml = contractYaml(config);
  expect(yaml.split(GENERATED_RUN_BY_LINE).length - 1, 'the generated YAML has one `runBy: sender` line').toBe(1);
  const edited = yaml.replace(GENERATED_RUN_BY_LINE, runBy === undefined ? '' : `  runBy: ${runBy}\n`);
  return parseTaskContract(edited, `issue-${ISSUE}.yaml`);
}

/** The whole message a send composes, after the send-time cross-check accepted the contract. */
function messageOf(contract: TaskContract, config: VerifyConfig): string {
  expect(validateContractAgainstVerifyConfig(contract, config)).toEqual([]);
  return composeContractMessage(contract, config);
}

/**
 * The preamble row that carries the gate commands, read by its structure: the one
 * `- ` row of the preamble ending in `: ` + the resolved commands joined by ` / `.
 * `head` is everything before the commands (the row's own words).
 */
function criterionRow(message: string, commands: string[]): { head: string; preamble: string } {
  const preamble = message.slice(0, message.indexOf(TASK_HEADING));
  expect(preamble.length, 'the message has no "## タスク" heading after the preamble').toBeGreaterThan(0);
  const tail = commands.join(' / ');
  const rows = preamble.split('\n').filter((line) => line.startsWith('- ') && line.endsWith(`: ${tail}`));
  expect(rows, `exactly one preamble row lists the resolved gate commands (${tail})`).toHaveLength(1);
  return { head: rows[0].slice(0, -tail.length), preamble };
}

/**
 * Every command the message names as the object of 「成功すること」: the
 * criterion row's commands when its head carries the word, plus the rest of any
 * other line after the word (a decision or a goal line that says it again).
 */
function successObjects(message: string, commands: string[]): string[] {
  const { head } = criterionRow(message, commands);
  const objects = head.includes(SUCCESS_WORD) ? [...commands] : [];
  for (const line of message.split('\n')) {
    const at = line.indexOf(SUCCESS_WORD);
    if (at === -1 || line.startsWith(head)) continue;
    objects.push(line.slice(at + SUCCESS_WORD.length));
  }
  return objects;
}

/**
 * Self-check commands the gate row tells the agent not to run without scoping it
 * to the gate run (I6): the row's head says 「実行しない」, lists a self-check
 * command, and does not say both that it means the gate run and that the
 * self-check stays. A command counts when it is the self-check command or starts
 * with it followed by a space.
 */
function selfCheckToldNotToRun(message: string, commands: string[], selfCheck: string[]): string[] {
  const { head } = criterionRow(message, commands);
  if (!head.includes(NOT_RUN_WORD)) return [];
  if (head.includes(GATE_SCOPED_NOT_RUN) && head.includes(SELF_CHECK_WORD)) return [];
  return selfCheck.filter((check) => commands.some((command) => command === check || command.startsWith(`${check} `)));
}

/** Forbidden commands that the message nevertheless asks to succeed. */
function forbiddenAskedToSucceed(message: string, commands: string[], forbidden: string[]): string[] {
  const objects = successObjects(message, commands);
  return forbidden.filter((command) => objects.some((object) => object.includes(command)));
}

/**
 * The commands goal.md tells a worker not to run, from the tool's constant.
 * Read inside each `it` (not imported by name) so its absence fails only the
 * rows that need it, with this message.
 */
function workerForbiddenCommands(): string[] {
  const value = (contractTool as unknown as Record<string, unknown>).WORKER_FORBIDDEN_COMMANDS;
  expect(
    Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'string' && entry !== ''),
    'scripts/orchestrate/contract.mjs exports WORKER_FORBIDDEN_COMMANDS, a non-empty list of the commands ' +
      'goal.md step 4 tells a worker not to run (#4653 adds it; the template is filled from it)'
  ).toBe(true);
  return value as string[];
}

/** The self-check commands goal.md step 4 names, from the tool's constant (read like WORKER_FORBIDDEN_COMMANDS). */
function workerSelfCheckCommands(): string[] {
  const value = (contractTool as unknown as Record<string, unknown>).WORKER_SELF_CHECK_COMMANDS;
  expect(
    Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'string' && entry !== ''),
    'scripts/orchestrate/contract.mjs exports WORKER_SELF_CHECK_COMMANDS, a non-empty list of the commands ' +
      'goal.md step 4 tells a worker to use for its self-check (#4653 s14 t3 adds it; the template is filled from it)'
  ).toBe(true);
  return value as string[];
}

describe('#4653 the table: verify.runBy × the resolved gate commands, read from the sent message', () => {
  const ROWS: Array<{ runBy: RunBy | undefined; row: string; success: boolean; notRun: boolean; forbiddenAskedToSucceed: boolean }> = [
    // The general user's contract and every contract written before #4653: unchanged (acceptance 1).
    { runBy: undefined, row: 'runBy unset', success: true, notRun: false, forbiddenAskedToSucceed: true },
    // Explicit agent = the default, word for word.
    { runBy: 'agent', row: 'runBy: agent', success: true, notRun: false, forbiddenAskedToSucceed: true },
    // The orchestrator's contract: the sender runs the gates after the return (acceptance 2).
    { runBy: 'sender', row: 'runBy: sender', success: false, notRun: true, forbiddenAskedToSucceed: false },
  ];

  it.each(ROWS)('$row: the preamble row lists the same commands resolveGateCommands resolves, with the row\'s word', ({ runBy, success, notRun }) => {
    const config = verifyConfig();
    const contract = contractFor(runBy);
    const commands = resolveGateCommands(contract, config);
    expect(commands).toContain(`${OBSERVED_4651_COMMAND} --base origin/develop`);

    const { head } = criterionRow(messageOf(contract, config), commands);
    expect({ success: head.includes(SUCCESS_WORD), notRun: head.includes(NOT_RUN_WORD) }, `head: ${head}`).toEqual({
      success,
      notRun,
    });
  });

  it.each(ROWS)('$row: whether a command the goal forbids is the object of 「成功すること」', ({ runBy, forbiddenAskedToSucceed: expected }) => {
    const config = verifyConfig();
    const contract = contractFor(runBy);
    const message = messageOf(contract, config);
    const asked = forbiddenAskedToSucceed(message, resolveGateCommands(contract, config), workerForbiddenCommands());
    expect(asked.length > 0, `forbidden commands asked to succeed: ${asked.join(', ') || 'none'}`).toBe(expected);
  });
});

describe('#4653 I1: no command the message says not to run is one it says must succeed', () => {
  it('positive control: the checker finds #4651\'s shape in a contract without runBy (the preamble names unit-related, the goal forbids it)', () => {
    const config = verifyConfig();
    const contract = contractFor(undefined);
    const message = messageOf(contract, config);
    expect(message).toContain(NOT_RUN_WORD);
    expect(forbiddenAskedToSucceed(message, resolveGateCommands(contract, config), [OBSERVED_4651_COMMAND])).toEqual([
      OBSERVED_4651_COMMAND,
    ]);
  });

  it('the message for the contract buildContract generates asks none of WORKER_FORBIDDEN_COMMANDS to succeed', () => {
    const config = verifyConfig();
    const contract = parseGenerated();
    const message = messageOf(contract, config);
    const forbidden = workerForbiddenCommands();
    expect(forbiddenAskedToSucceed(message, resolveGateCommands(contract, config), forbidden)).toEqual([]);
  });
});

describe('#4653 I2: the generated contract is runBy: sender, and its preamble says the sender runs the gates', () => {
  it('buildContract writes verify.runBy: sender (acceptance 2)', () => {
    expect(buildContract(orchestrateConfig()).verify).toMatchObject({ runBy: 'sender' });
  });

  it('the preamble of the generated contract has no 「成功すること」 and its gate row says 「実行しない」', () => {
    const config = verifyConfig();
    const contract = parseGenerated();
    const { head, preamble } = criterionRow(messageOf(contract, config), resolveGateCommands(contract, config));
    expect(preamble).not.toContain(SUCCESS_WORD);
    expect(head).toContain(NOT_RUN_WORD);
  });
});

describe('#4653 I3: goal.md does not spell the forbidden commands or the return line itself (acceptance 4)', () => {
  // readTemplate drops the `#!` note lines, which never reach a goal.
  const template = readTemplate(GOAL_TEMPLATE);

  it('the forbidden commands come from WORKER_FORBIDDEN_COMMANDS: absent from the template, present in the generated goal', () => {
    const forbidden = workerForbiddenCommands();
    const goal = buildContract(orchestrateConfig()).goal;
    expect(forbidden.filter((command) => template.includes(command)), 'written out in goal.md').toEqual([]);
    expect(forbidden.filter((command) => !goal.includes(command)), 'missing from the generated goal').toEqual([]);
  });

  it('the return line is filled in from the tool, not written in the template as `DONE: #…`', () => {
    expect(template).not.toContain('DONE: #');
  });
});

describe('#4653 I4: the return line the generated goal asks for is one DONE_LINE_RE reads (acceptance 5)', () => {
  it('the DONE form on the goal\'s last line, filled with a sha and an exit code, matches DONE_LINE_RE', () => {
    const goal = buildContract(orchestrateConfig()).goal;
    const last = goal.split('\n').at(-1) ?? '';
    const forms = [...last.matchAll(/`([^`]+)`/g)].map((match) => match[1]).filter((form) => form.startsWith('DONE:'));
    expect(forms, `the DONE form on the last line: ${last}`).toHaveLength(1);
    expect(forms[0]).toContain(`#${ISSUE} `);

    const filled = forms[0].replace('<sha>', '0123abc').replace('<n>', '0');
    expect(filled).toMatch(DONE_LINE_RE);
    expect(DONE_LINE_RE.exec(filled)?.[1]).toBe('0123abc');
  });
});

describe('#4653 I5: a contract without runBy sends today\'s message to the character (acceptance 1)', () => {
  it('negative control: the preamble matches the golden taken from develop before #4653, and the goal follows unchanged', () => {
    const contract = contractFor(undefined);
    const message = messageOf(contract, verifyConfig());
    expect(message.slice(0, message.indexOf(TASK_HEADING))).toBe(GOLDEN_PREAMBLE_WITHOUT_RUN_BY);
    expect(message).toBe(`${GOLDEN_PREAMBLE_WITHOUT_RUN_BY}${TASK_HEADING}${contract.goal}`);
  });

  it('runBy: agent sends the same message as runBy unset', () => {
    const config = verifyConfig();
    expect(messageOf(contractFor('agent'), config)).toBe(messageOf(contractFor(undefined), config));
  });
});

describe('#4653 the generated goal stays inside the goal bound (#4626)', () => {
  it('is at most MAX_GOAL_LENGTH characters, the same bound the contract parser applies', () => {
    const goal = buildContract(orchestrateConfig()).goal;
    expect(MAX_GOAL_LENGTH).toBe(PARSER_MAX_GOAL_LENGTH);
    expect(goal.length).toBeLessThanOrEqual(MAX_GOAL_LENGTH);
  });
});

describe('#4653 the table, more gate sets: the 2-4-2 escape hatch (unit) and a refactor (lint / typecheck)', () => {
  const GATE_SETS: Array<{ set: string; extra: Record<string, unknown>; resolvesForbidden: boolean }> = [
    // The default gates: unit-related resolves to a forbidden command.
    { set: 'default gates', extra: {}, resolvesForbidden: true },
    // The escape hatch: `npm run test:unit` is WORKER_FORBIDDEN_COMMANDS[0].
    {
      set: 'gates [lint, typecheck, unit]',
      extra: {
        gates: ['lint', 'typecheck', 'unit'],
        unitReason: { kind: 'rename', why: '試験の模型: $row: I1 — whether a forbidden command resolves, and whether it is asked to succeed' },
      },
      resolvesForbidden: true,
    },
    // A refactor: nothing forbidden resolves, so I1 has nothing to find here — named, not passed by accident.
    { set: 'refactor', extra: { kind: 'refactor', refactor: { mergesCopies: false } }, resolvesForbidden: false },
  ];
  const RUN_BYS: Array<RunBy | undefined> = [undefined, 'agent', 'sender'];
  const ROWS = GATE_SETS.flatMap((gateSet) =>
    RUN_BYS.map((runBy) => ({
      ...gateSet,
      runBy,
      row: `${gateSet.set} × runBy ${runBy ?? 'unset'}`,
      forbiddenAskedToSucceed: gateSet.resolvesForbidden && runBy !== 'sender',
    }))
  );

  it.each(ROWS)('$row: I1 — whether a forbidden command resolves, and whether it is asked to succeed', ({ runBy, extra, resolvesForbidden, forbiddenAskedToSucceed: expected }) => {
    const config = verifyConfig();
    const contract = contractFor(runBy, orchestrateConfig(extra));
    const commands = resolveGateCommands(contract, config);
    const forbidden = workerForbiddenCommands();
    const resolved = forbidden.filter((command) => commands.some((gate) => gate === command || gate.startsWith(`${command} `)));
    expect(resolved.length > 0, `forbidden commands among the gates: ${resolved.join(', ') || 'none'}`).toBe(resolvesForbidden);
    const asked = forbiddenAskedToSucceed(messageOf(contract, config), commands, forbidden);
    expect(asked.length > 0, `forbidden commands asked to succeed: ${asked.join(', ') || 'none'}`).toBe(expected);
  });

  it.each(ROWS)('$row: I6 — no self-check command is told 「実行しない」 unconditionally', ({ runBy, extra }) => {
    const config = verifyConfig();
    const contract = contractFor(runBy, orchestrateConfig(extra));
    const commands = resolveGateCommands(contract, config);
    const selfCheck = workerSelfCheckCommands();
    // Not vacuous: every gate set lists at least one self-check command (lint, typecheck).
    expect(selfCheck.filter((check) => commands.includes(check)).length).toBeGreaterThan(0);
    expect(selfCheckToldNotToRun(messageOf(contract, config), commands, selfCheck)).toEqual([]);
  });
});

describe('#4653 I6: the message does not tell the agent not to run the self-check the goal asks for (review s14-a P1)', () => {
  it('positive control: the generated goal asks for `npm run lint` and `npx tsc --noEmit`, and the sender row does not forbid them unconditionally', () => {
    const config = verifyConfig();
    const contract = parseGenerated();
    for (const command of OBSERVED_SELF_CHECK_COMMANDS) expect(contract.goal).toContain(`\`${command}\``);
    const commands = resolveGateCommands(contract, config);
    expect(selfCheckToldNotToRun(messageOf(contract, config), commands, OBSERVED_SELF_CHECK_COMMANDS)).toEqual([]);
  });

  it('the checker finds the shape: a row 「（あなたはこれらを実行しない）」 over lint / typecheck is reported', () => {
    const commands = ['npm run lint', 'npx tsc --noEmit'];
    const message = `## 実行契約\n- 完了の裁定: 返しの後に送り手が次の検証ゲートを流す（あなたはこれらを実行しない）: ${commands.join(' / ')}${TASK_HEADING}goal`;
    expect(selfCheckToldNotToRun(message, commands, OBSERVED_SELF_CHECK_COMMANDS)).toEqual(OBSERVED_SELF_CHECK_COMMANDS);
  });

  it('WORKER_SELF_CHECK_COMMANDS is the step-4 list, filled into the goal rather than written in goal.md', () => {
    const selfCheck = workerSelfCheckCommands();
    expect(selfCheck).toEqual(['L=$(mktemp) && node scripts/run-related-unit-tests.mjs --list-selfcheck --base origin/develop > "$L" && [ "$(tail -n 1 "$L")" = tests/unit/docs ] && xargs npx vitest run < "$L"', 'npm run lint', 'npx tsc --noEmit']);
    const template = readTemplate(GOAL_TEMPLATE);
    expect(selfCheck.filter((command) => template.includes(command)), 'written out in goal.md').toEqual([]);
    expect(buildContract(orchestrateConfig()).goal).toContain(
      '4. 確認に使うコマンドは `L=$(mktemp) && node scripts/run-related-unit-tests.mjs --list-selfcheck --base origin/develop > "$L" && [ "$(tail -n 1 "$L")" = tests/unit/docs ] && xargs npx vitest run < "$L"`、`npm run lint`、`npx tsc --noEmit` だけにする（**ガードのテスト `tests/unit/guards` は必ず含める**）。'
    );
  });
});

describe('#4653 the sender preamble to the character (review s14-b P2)', () => {
  it('the generated contract (runBy: sender) sends GOLDEN_PREAMBLE_SENDER, then the goal unchanged', () => {
    const contract = parseGenerated();
    const message = messageOf(contract, verifyConfig());
    expect(message.slice(0, message.indexOf(TASK_HEADING))).toBe(GOLDEN_PREAMBLE_SENDER);
    expect(message).toBe(`${GOLDEN_PREAMBLE_SENDER}${TASK_HEADING}${contract.goal}`);
  });
});

describe('#4653 I3, the verdict word: goal.md does not spell DONE_LINE_VERDICT either (review s14-b P3)', () => {
  it('the template has no `verify exit`; the generated goal has it from the tool', () => {
    expect(readTemplate(GOAL_TEMPLATE)).not.toContain(DONE_LINE_VERDICT);
    expect(buildContract(orchestrateConfig()).goal).toContain(`${DONE_LINE_VERDICT} <n>`);
  });
});

describe('#4653 WORKER_FORBIDDEN_COMMANDS is pinned and covers the gates that run the suite (review s14-b P3)', () => {
  it('is exactly the three commands goal.md step 4 forbids', () => {
    expect(workerForbiddenCommands()).toEqual([
      'npm run test:unit',
      'npx vitest run tests/unit',
      'node scripts/run-related-unit-tests.mjs --base',
      'node scripts/run-related-unit-tests.mjs --write-baseline',
    ]);
  });

  it('the commands the unit and unit-related gates resolve to each start with an entry of the list', () => {
    const forbidden = workerForbiddenCommands();
    const unit = verifyConfig().gates.find((gate) => gate.id === 'unit');
    expect(unit, 'verify.yaml declares the unit gate').toBeDefined();
    for (const command of [unit!.command, UNIT_RELATED_GATE.command]) {
      expect(
        forbidden.some((entry) => command === entry || command.startsWith(`${entry} `)),
        `${command} is forbidden by WORKER_FORBIDDEN_COMMANDS`
      ).toBe(true);
    }
  });
});
