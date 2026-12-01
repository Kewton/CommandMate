/**
 * Unit tests for contract → agent message composition (Issue #1545, Phase 2-1).
 *
 * Canonical spec: docs/design/task-contract.md §5
 *
 * The preamble must name real commands. A test that only checked "the message
 * contains the gate ids" would pass for a message that told the agent nothing
 * about what would actually be run.
 *
 * @vitest-environment node
 */

import { describe, it, expect } from 'vitest';
import {
  composeContractMessage,
  REQUIRE_COMMIT_SOURCE_CONFIG,
  REQUIRE_COMMIT_SOURCE_CONTRACT,
  resolveContractGateIds,
  resolveGateCommands,
  resolveRequireCommit,
  validateContractAgainstVerifyConfig,
} from '@/lib/tasks/contract-message';
import { parseTaskContract, type TaskContract } from '@/lib/tasks/contract-parser';
import { DEFAULT_MAX_LOG_TAIL_BYTES, DEFAULT_TIMEOUT_SEC, type VerifyConfig } from '@/lib/verification/verify-config';

const CONFIG: VerifyConfig = {
  version: 1,
  gates: [
    { id: 'lint', command: 'npm run lint', timeoutSec: DEFAULT_TIMEOUT_SEC },
    { id: 'unit', command: 'npm run test:unit', timeoutSec: DEFAULT_TIMEOUT_SEC },
  ],
  options: {
    baseRef: 'origin/develop',
    skipInPrimaryCheckout: true,
    maxLogTailBytes: DEFAULT_MAX_LOG_TAIL_BYTES,
    requireCommit: false,
    // #1740: a required field, so this fixture has to state it. `false` is the
    // parser's default, so every assertion in this suite is unchanged.
    requireEnvClean: false,
  },
};

/** The same repository, with the commit requirement declared repository-wide. */
const CONFIG_REQUIRING_COMMIT: VerifyConfig = {
  ...CONFIG,
  options: { ...CONFIG.options, requireCommit: true },
};

/** The sentence the gate can actually enforce when a commit is required. */
const COMMIT_REQUIRED = '必ず commit すること（未 commit の作業は未完了とみなされる）';
/** ...and when it is not. Asserted as a pair so neither can appear alone. */
const COMMIT_NOT_ENFORCED = 'commit の有無そのものは検査されない';

function contract(extra = ''): TaskContract {
  return parseTaskContract(
    `version: 1
title: t
goal: |
  Implement the loader.
scope:
  allow: ["src/lib/tasks/**", "tests/unit/tasks/**"]
${extra}`,
    'task.yaml'
  );
}

describe('validateContractAgainstVerifyConfig', () => {
  it('accepts a contract that names no gates', () => {
    expect(validateContractAgainstVerifyConfig(contract(), CONFIG)).toEqual([]);
  });

  it('accepts declared gate ids and the built-in gates', () => {
    // The built-ins cannot appear in verify.yaml (RESERVED_GATE_IDS rejects
    // them), so a contract naming one has to be accepted from this list alone.
    const issues = validateContractAgainstVerifyConfig(
      contract('verify:\n  gates: [work-evidence, scope, lint]\n'),
      CONFIG
    );
    expect(issues).toEqual([]);
  });

  it('rejects a gate id that verify.yaml does not declare', () => {
    const issues = validateContractAgainstVerifyConfig(
      contract('verify:\n  gates: [lint, e2e]\n'),
      CONFIG
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('unknown gate id(s) e2e');
    expect(issues[0]).toContain('lint');
  });

  it('rejects declared gates when the worktree has no verify.yaml at all', () => {
    const issues = validateContractAgainstVerifyConfig(contract('verify:\n  gates: [lint]\n'), null);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('.commandmate/verify.yaml');
    expect(issues[0]).toContain('cannot be resolved');
  });

  it('accepts a gate-less contract even without verify.yaml (scope-only contracts)', () => {
    expect(validateContractAgainstVerifyConfig(contract(), null)).toEqual([]);
  });

  // Issue #1791: a contract may carry gate definitions of its own. The
  // cross-check is what keeps that from becoming a silent second verify.yaml.
  describe('verify.gateDefinitions (Issue #1791)', () => {
    const DEFINES_REPRO =
      'verify:\n  gates: [lint, issue-1791-repro]\n' +
      '  gateDefinitions:\n    - id: issue-1791-repro\n      command: "node repro.mjs"\n';

    it('accepts gates naming an id the contract itself defines', () => {
      expect(validateContractAgainstVerifyConfig(contract(DEFINES_REPRO), CONFIG)).toEqual([]);
    });

    it('rejects a definition that redefines a gate verify.yaml already declares', () => {
      // Accepting it would let one delegation replace the repository's own
      // definition of passing, under an id the report spells identically.
      const issues = validateContractAgainstVerifyConfig(
        contract(
          'verify:\n  gates: [lint]\n  gateDefinitions:\n    - id: lint\n      command: "true"\n'
        ),
        CONFIG
      );
      expect(issues).toHaveLength(1);
      expect(issues[0]).toContain('verify.gateDefinitions: gate id(s) lint are already declared');
      expect(issues[0]).toContain('.commandmate/verify.yaml');
    });

    it('rejects definitions when the worktree has no verify.yaml to run them under', () => {
      // The runner refuses to start a run at all without a config, so the
      // contract would declare a criterion nothing could ever evaluate.
      const issues = validateContractAgainstVerifyConfig(contract(DEFINES_REPRO), null);
      expect(issues.some((issue) => issue.includes('verify.gateDefinitions: declared'))).toBe(true);
      expect(issues.some((issue) => issue.includes('no verification run can execute them'))).toBe(
        true
      );
    });

    it('still rejects an id that neither verify.yaml nor the contract declares', () => {
      const issues = validateContractAgainstVerifyConfig(
        contract(
          'verify:\n  gates: [lint, issue-1791-repro, e2e]\n' +
            '  gateDefinitions:\n    - id: issue-1791-repro\n      command: "node repro.mjs"\n'
        ),
        CONFIG
      );
      expect(issues).toHaveLength(1);
      expect(issues[0]).toContain('unknown gate id(s) e2e');
      // The message says where each id *could* have come from, so a typo in a
      // contract gate id is not mistaken for a missing verify.yaml entry.
      expect(issues[0]).toContain('in verify.gateDefinitions: issue-1791-repro');
    });

    it('reads a contract stored before the field existed as defining no gates', () => {
      // tasks.contract_json is JSON.parse'd straight back into a TaskContract,
      // so a row written before #1791 has no gateDefinitions key at all.
      const legacy = contract('verify:\n  gates: [lint]\n');
      delete (legacy.verify as { gateDefinitions?: unknown }).gateDefinitions;

      expect(validateContractAgainstVerifyConfig(legacy, CONFIG)).toEqual([]);
      expect(resolveGateCommands(legacy, CONFIG)).toContain('npm run lint');
    });
  });
});

describe('resolveContractGateIds', () => {
  it('returns null for a contract that names no gates', () => {
    expect(resolveContractGateIds(contract())).toBeNull();
  });

  it('adds the built-in gates when the contract requires them but forgot to list them', () => {
    // A contract that says requireWorkEvidence / requireScopeClean while listing
    // only [lint] would otherwise declare rules no gate checks.
    expect(resolveContractGateIds(contract('verify:\n  gates: [lint]\n'))).toEqual([
      'work-evidence',
      'scope',
      'lint',
    ]);
  });

  it('does not duplicate a built-in gate the contract already lists', () => {
    expect(
      resolveContractGateIds(contract('verify:\n  gates: [work-evidence, lint]\n'))
    ).toEqual(['work-evidence', 'scope', 'lint']);
  });

  it('lists the built-in gates in execution order, not in the order the contract typed them', () => {
    // The list is what resolveGateCommands turns into "the commands that will
    // run, in order", so a contract's typing order must not misreport the run.
    expect(
      resolveContractGateIds(contract('verify:\n  gates: [lint, scope, work-evidence]\n'))
    ).toEqual(['work-evidence', 'scope', 'lint']);
  });

  it('keeps a built-in the contract listed even when its success flag is off', () => {
    expect(
      resolveContractGateIds(
        contract('verify:\n  gates: [scope, lint]\nsuccess:\n  requireWorkEvidence: false\n')
      )
    ).toEqual(['scope', 'lint']);
  });

  it('leaves the list alone when neither built-in gate is required', () => {
    expect(
      resolveContractGateIds(
        contract(
          'verify:\n  gates: [lint]\nsuccess:\n  requireWorkEvidence: false\n  requireScopeClean: false\n'
        )
      )
    ).toEqual(['lint']);
  });

  it('adds only the built-in gate whose flag is set', () => {
    expect(
      resolveContractGateIds(
        contract('verify:\n  gates: [lint]\nsuccess:\n  requireWorkEvidence: false\n')
      )
    ).toEqual(['scope', 'lint']);
    expect(
      resolveContractGateIds(
        contract('verify:\n  gates: [lint]\nsuccess:\n  requireScopeClean: false\n')
      )
    ).toEqual(['work-evidence', 'lint']);
  });
});

describe('resolveGateCommands', () => {
  it('expands the selected gate ids into their commands, in the declared order', () => {
    expect(
      resolveGateCommands(
        contract(
          'verify:\n  gates: [unit, lint]\nsuccess:\n  requireWorkEvidence: false\n  requireScopeClean: false\n'
        ),
        CONFIG
      )
    ).toEqual(['npm run test:unit', 'npm run lint']);
  });

  it('expands an omitted gates list into the built-in gates plus every gate', () => {
    const commands = resolveGateCommands(contract(), CONFIG);
    expect(commands[0]).toContain('work-evidence');
    expect(commands[1]).toContain('scope');
    expect(commands.slice(2)).toEqual(['npm run lint', 'npm run test:unit']);
  });

  it('names the required built-in gates even when the contract omitted them', () => {
    const commands = resolveGateCommands(contract('verify:\n  gates: [lint]\n'), CONFIG);
    expect(commands[0]).toContain('work-evidence');
    expect(commands[1]).toContain('scope');
    expect(commands[2]).toBe('npm run lint');
  });

  it('names the contract-defined gate by its real command (Issue #1791)', () => {
    // A gate id the agent cannot look up anywhere — verify.yaml does not
    // declare it — would make the completion criterion unevaluatable, which is
    // the whole reason this line spells out commands.
    const commands = resolveGateCommands(
      contract(
        'verify:\n  gates: [lint, issue-1791-repro]\n' +
          '  gateDefinitions:\n    - id: issue-1791-repro\n      command: "node repro.mjs"\n' +
          'success:\n  requireWorkEvidence: false\n  requireScopeClean: false\n'
      ),
      CONFIG
    );
    expect(commands).toEqual(['npm run lint', 'node repro.mjs']);
  });

  it('appends contract-defined gates after every verify.yaml gate when gates is omitted', () => {
    // The order the run will take: the repository's own criteria first, the
    // Issue-specific one after.
    const commands = resolveGateCommands(
      contract(
        'verify:\n  gateDefinitions:\n    - id: issue-1791-repro\n      command: "node repro.mjs"\n' +
          'success:\n  requireScopeClean: false\n'
      ),
      CONFIG
    );
    expect(commands[0]).toContain('work-evidence');
    expect(commands.slice(1)).toEqual(['npm run lint', 'npm run test:unit', 'node repro.mjs']);
  });

  it('leaves the scope gate unnamed when the contract does not require a clean scope', () => {
    // Naming a gate that will skip would tell the agent a completion criterion
    // the run does not apply.
    const commands = resolveGateCommands(
      contract('success:\n  requireScopeClean: false\n'),
      CONFIG
    );
    expect(commands.some((command) => command.includes('scope'))).toBe(false);
    expect(commands.slice(1)).toEqual(['npm run lint', 'npm run test:unit']);
  });
});

describe('composeContractMessage', () => {
  it('states the allowed paths, the commit obligation, the real commands, then the goal', () => {
    const message = composeContractMessage(contract('verify:\n  gates: [lint]\n'), CONFIG);

    expect(message).toContain('## 実行契約');
    expect(message).toContain('- 変更してよいのは次のパスのみ: src/lib/tasks/**, tests/unit/tasks/**');
    expect(message).toContain('作業完了後は commit すること');
    expect(message).toContain('npm run lint');
    expect(message).toContain('## タスク\nImplement the loader.');
    // The goal must come last: everything above it is the frame it is read in.
    expect(message.indexOf('## 実行契約')).toBeLessThan(message.indexOf('## タスク'));
  });

  it('omits the deny line when the contract declares no deny patterns', () => {
    expect(composeContractMessage(contract(), CONFIG)).not.toContain('変更してはならないパス');
  });

  it('states the deny paths when they are declared', () => {
    const withDeny = parseTaskContract(
      `version: 1
title: t
goal: g
scope:
  allow: ["src/**"]
  deny: ["src/generated/**"]
`,
      'task.yaml'
    );
    expect(composeContractMessage(withDeny, CONFIG)).toContain(
      '- 変更してはならないパス: src/generated/**'
    );
  });

  it('says the path restriction is absent rather than pretending there is one', () => {
    const unscoped = parseTaskContract(
      'version: 1\ntitle: t\ngoal: g\nsuccess:\n  requireScopeClean: false\n',
      'task.yaml'
    );
    const message = composeContractMessage(unscoped, CONFIG);
    expect(message).toContain('- 変更パスの制限: なし');
    expect(message).not.toContain('変更してよいのは次のパスのみ');
  });

  it('does not claim a completion criterion when the repository declares no gates', () => {
    const message = composeContractMessage(contract(), null);
    expect(message).toContain('検証ゲートが宣言されていない');
    expect(message).not.toContain('次の検証コマンドがすべて成功すること');
  });
});

/**
 * Issue #1642: the preamble is a claim about what the run will do, so it has to
 * be derived from the same inputs the run is. This block is the whole point of
 * the Issue — before it, the "必ず commit" line was a constant while the gate
 * passed on `commits=0 uncommitted=1`, and the Epic #1585 acceptance run
 * recorded a Codex worker collecting `exit 0` over work it never committed.
 *
 * The matrix and its adjudication counterpart live in
 * tests/unit/verification/gate-runner-task-contract.test.ts; keep them in step.
 */
describe('the commit requirement: declaration matches adjudication', () => {
  const requiring = (extra = '') =>
    contract(`success:\n  requireCommit: true\n${extra}`);

  describe('resolveRequireCommit is an OR, not a precedence rule', () => {
    it('is off when neither side declares it', () => {
      expect(resolveRequireCommit(contract(), CONFIG)).toEqual({ required: false, sources: [] });
    });

    it('is on when only the contract declares it', () => {
      expect(resolveRequireCommit(requiring(), CONFIG)).toEqual({
        required: true,
        sources: [REQUIRE_COMMIT_SOURCE_CONTRACT],
      });
    });

    it('is on when only verify.yaml declares it', () => {
      expect(resolveRequireCommit(contract(), CONFIG_REQUIRING_COMMIT)).toEqual({
        required: true,
        sources: [REQUIRE_COMMIT_SOURCE_CONFIG],
      });
    });

    it('stays on when the contract says false and verify.yaml says true', () => {
      // The direction that matters: a delegation cannot relax a rule the
      // repository set, or the D-4 hole reopens one contract at a time.
      const relaxing = contract('success:\n  requireCommit: false\n');
      expect(resolveRequireCommit(relaxing, CONFIG_REQUIRING_COMMIT)).toEqual({
        required: true,
        sources: [REQUIRE_COMMIT_SOURCE_CONFIG],
      });
    });

    it('names both declarations when both are set', () => {
      expect(resolveRequireCommit(requiring(), CONFIG_REQUIRING_COMMIT).sources).toEqual([
        REQUIRE_COMMIT_SOURCE_CONFIG,
        REQUIRE_COMMIT_SOURCE_CONTRACT,
      ]);
    });

    it('handles a run with no contract and no config at all', () => {
      expect(resolveRequireCommit(null, null).required).toBe(false);
    });
  });

  describe('the preamble sentence', () => {
    it('promises only what the gate enforces when neither side requires a commit', () => {
      const message = composeContractMessage(contract(), CONFIG);
      expect(message).toContain(COMMIT_NOT_ENFORCED);
      expect(message).not.toContain(COMMIT_REQUIRED);
    });

    it('declares the commit obligation when the contract requires it', () => {
      const message = composeContractMessage(requiring(), CONFIG);
      expect(message).toContain(COMMIT_REQUIRED);
      expect(message).not.toContain(COMMIT_NOT_ENFORCED);
    });

    it('declares it when verify.yaml requires it, even for a silent contract', () => {
      const message = composeContractMessage(contract(), CONFIG_REQUIRING_COMMIT);
      expect(message).toContain(COMMIT_REQUIRED);
      expect(message).not.toContain(COMMIT_NOT_ENFORCED);
    });

    it('declares it when the contract says false but verify.yaml says true', () => {
      const message = composeContractMessage(
        contract('success:\n  requireCommit: false\n'),
        CONFIG_REQUIRING_COMMIT
      );
      expect(message).toContain(COMMIT_REQUIRED);
    });

    it('keeps saying it when the repository declares no gates at all', () => {
      // resolveGateCommands returns nothing without a config, but the obligation
      // is the contract's own and must not vanish with the command list.
      const message = composeContractMessage(requiring(), null);
      expect(message).toContain(COMMIT_REQUIRED);
      expect(message).toContain('検証ゲートが宣言されていない');
    });
  });

  describe('the work-evidence gate label', () => {
    it('reads "commit or uncommitted change" while no commit is required', () => {
      const [workEvidence] = resolveGateCommands(contract(), CONFIG);
      expect(workEvidence).toBe('work-evidence（commit または未 commit の変更が存在すること）');
    });

    it('reads "a commit exists" once one is required', () => {
      const [workEvidence] = resolveGateCommands(requiring(), CONFIG);
      expect(workEvidence).toBe(
        'work-evidence（commit が存在すること。未 commit の変更は作業証跡として数えない）'
      );
    });

    it('follows verify.yaml too, not only the contract', () => {
      const [workEvidence] = resolveGateCommands(contract(), CONFIG_REQUIRING_COMMIT);
      expect(workEvidence).toContain('未 commit の変更は作業証跡として数えない');
    });

    it('applies to an explicitly named work-evidence gate as well as a defaulted one', () => {
      // Two code paths produce the label (the named-gates branch and the
      // "every gate" branch); a fix to one only would leave the other lying.
      const [workEvidence] = resolveGateCommands(
        requiring('verify:\n  gates: [work-evidence, lint]\n'),
        CONFIG
      );
      expect(workEvidence).toContain('未 commit の変更は作業証跡として数えない');
    });
  });
});

/**
 * Issue #4653: who runs the gates — the agent itself (the default, and the only
 * reading before #4653) or the sender after the agent returns
 * (`verify.runBy: sender`, which /orchestrate's contracts write). The command
 * list comes from the same `resolveGateCommands` in both forms, so the row the
 * agent reads and the verdict the run reaches still cannot disagree (§5); only
 * the row's own words change. The whole sent message, goal template included, is
 * pinned in tests/unit/scripts/orchestrate/contract-message-goal-coherence.test.ts.
 */
describe('verify.runBy: the two forms of the completion row (Issue #4653)', () => {
  const GATES = 'verify:\n  gates: [lint, unit]\n';
  const withRunBy = (runBy: string) => contract(`verify:\n  gates: [lint, unit]\n  runBy: ${runBy}\n`);

  /** The preamble row ending in the resolved commands, split into its words and its commands. */
  function gateRow(message: string, commands: string[]): { head: string; others: string[] } {
    const preamble = message.slice(0, message.indexOf('\n\n## タスク\n')).split('\n');
    const tail = commands.join(' / ');
    const at = preamble.findIndex((line) => line.startsWith('- ') && line.endsWith(`: ${tail}`));
    expect(at, `no preamble row lists ${tail}`).toBeGreaterThanOrEqual(0);
    return { head: preamble[at].slice(0, -tail.length), others: preamble.filter((_, index) => index !== at) };
  }

  it('leaves a contract without runBy on the agent wording (negative control: today\'s row)', () => {
    const message = composeContractMessage(contract(GATES), CONFIG);
    expect(message).toContain(
      '- 完了条件: 次の検証コマンドがすべて成功すること: work-evidence（commit または未 commit の変更が存在すること） / ' +
        'scope（変更ファイルが scope.allow の内側に収まっていること） / npm run lint / npm run test:unit'
    );
  });

  it('runBy: agent writes exactly the message a contract without runBy gets', () => {
    expect(composeContractMessage(withRunBy('agent'), CONFIG)).toBe(composeContractMessage(contract(GATES), CONFIG));
  });

  it('runBy: sender names the same commands, says the agent does not run them, and never says 「成功すること」', () => {
    const sender = withRunBy('sender');
    const commands = resolveGateCommands(sender, CONFIG);
    expect(commands).toEqual(resolveGateCommands(contract(GATES), CONFIG));

    const message = composeContractMessage(sender, CONFIG);
    const { head } = gateRow(message, commands);
    expect(head).toContain('実行しない');
    expect(message.slice(0, message.indexOf('\n\n## タスク\n'))).not.toContain('成功すること');
  });

  it('runBy: sender changes only the gate row: scope, commit obligation and goal read as for the agent', () => {
    const agentMessage = composeContractMessage(contract(GATES), CONFIG);
    const senderMessage = composeContractMessage(withRunBy('sender'), CONFIG);
    const commands = resolveGateCommands(contract(GATES), CONFIG);

    expect(gateRow(senderMessage, commands).others).toEqual(gateRow(agentMessage, commands).others);
    expect(senderMessage.slice(senderMessage.indexOf('\n\n## タスク\n'))).toBe(
      agentMessage.slice(agentMessage.indexOf('\n\n## タスク\n'))
    );
  });
});

/**
 * Issue #4653 (s14 t3, reviews a P1 / b P2·P3): the rows the runBy change wrote or
 * moved, pinned to the character. Two words alone let a sender row that says
 * 「実行しないが、すべて通ること」 through, and a substring of the no-gates row let
 * one character of it change.
 */
describe('verify.runBy: the gate rows to the character (Issue #4653)', () => {
  const SENDER_ROW =
    '- 完了の裁定: 返しの後に送り手が次の検証ゲートを流す（ゲートとしてはあなたは実行しない。自己確認はタスクの手順のコマンドだけ）: ' +
    'work-evidence（commit または未 commit の変更が存在すること） / scope（変更ファイルが scope.allow の内側に収まっていること） / ' +
    'npm run lint / npm run test:unit';
  const NO_GATES_ROW = '- 完了条件: .commandmate/verify.yaml に検証ゲートが宣言されていないため、検証コマンドは無い';

  /** The preamble rows, one per line. */
  const rowsOf = (message: string): string[] => message.slice(0, message.indexOf('\n\n## タスク\n')).split('\n');

  it('runBy: sender writes the whole gate row: the sender runs the gates, the agent keeps its self-check', () => {
    const sender = contract('verify:\n  gates: [lint, unit]\n  runBy: sender\n');
    expect(rowsOf(composeContractMessage(sender, CONFIG))).toContain(SENDER_ROW);
  });

  it('runBy: sender with no gates declared writes the same no-gates row as the agent', () => {
    const sender = contract('verify:\n  runBy: sender\n');
    expect(rowsOf(composeContractMessage(sender, null))).toContain(NO_GATES_ROW);
    expect(composeContractMessage(sender, null)).toBe(composeContractMessage(contract(), null));
  });

  it('a contract without runBy and no gates declared writes the whole no-gates row', () => {
    expect(rowsOf(composeContractMessage(contract(), null))).toContain(NO_GATES_ROW);
  });
});
