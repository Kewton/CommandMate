/**
 * Issue #5072: OpenCode V2 2.5.1 and later trim what `{file:…}` holds, so the
 * `system` its server answers is the launch's instructions without the leading and
 * trailing whitespace. A role through a real `BaseCLITool.startSession`, a real
 * database and real files in a temporary directory; tmux is mocked and the server's
 * answers are made up. No `opencode2` runs.
 *
 * Positive controls: T1, T3, T4, T5, the reversed T12 and T13 are red without the
 * trim. Negative: when the comparison always says "the same", T7–T10, T11's empty
 * and whitespace-only texts and the unreversed T12 are red. T11's other five are
 * turned away before the comparison, and that is what they test.
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { runMigrations } from '@/lib/db/db-migrations';
import { createRepository } from '@/lib/db/db-repository';
import { createAgentRole, getLatestRoleLaunchRecords, setSystemRoleDefault } from '@/lib/db/agent-roles-db';
import { setAgentInstances } from '@/lib/db/agent-instances-db';
import { buildInstanceRoleSettings } from '@/lib/agent-roles/management';
import type { RoleComposition } from '@/lib/agent-roles/adapters';
import { beginAgentSession, buildAgentLaunchCommandLine } from '@/lib/session/agent-session-lifecycle';
import {
  getLaunchRoleEvidence,
  resetLaunchRoleStateForTest,
  setLaunchRoleDatabaseForTest,
} from '@/lib/session/role-launch';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import { BaseCLITool } from '@/lib/cli-tools/base';
import type { CLIToolType } from '@/lib/cli-tools/types';

const pane = vi.hoisted(() => ({ exists: false, cwd: '' }));

vi.mock('@/lib/tmux/tmux', () => ({
  hasSession: vi.fn(async () => pane.exists),
  capturePane: vi.fn(async () => ''),
  killSession: vi.fn(async () => {
    pane.exists = false;
    return true;
  }),
  createSession: vi.fn(async () => {
    pane.exists = true;
  }),
  reconcileSessionGeometry: vi.fn(async () => false),
  getSessionWorkingDirectory: vi.fn(async () => pane.cwd),
  sendSpecialKey: vi.fn(async () => undefined),
  exactTarget: (name: string) => `=${name}:`,
}));
vi.mock('@/lib/tmux/session-ownership', () => ({
  assertSessionNotForeign: vi.fn(async () => undefined),
}));
vi.mock('@/lib/cli-tools/session-liveness', () => ({
  probeSessionLiveness: vi.fn(async () => ({ alive: true, reason: 'test' })),
}));

const WT = 'wt-5072';
const BODY = 'ROLE_BODY_MARKER: speak like a marketer.';

/** The shape every driver has: build a line, and answer for its own server. */
class TestTool extends BaseCLITool {
  readonly name: string;
  readonly command: string;
  /** Read after the launch, so it can be made from the file that launch wrote. */
  answer: () => unknown = () => null;
  /** What the server answered, once it was asked. */
  answered: unknown[] = [];

  constructor(readonly id: CLIToolType) {
    super();
    this.name = id;
    this.command = id === 'opencode-v2' ? 'opencode2' : id;
  }

  async sendMessage(): Promise<void> {}
  async killSession(): Promise<void> {
    pane.exists = false;
  }
  protected async readServerConfig(): Promise<unknown> {
    const config = this.answer();
    this.answered.push(config);
    return config;
  }
  protected async launchSession(worktreeId: string, worktreePath: string, instanceId?: string): Promise<void> {
    const target = { worktreeId, cliToolId: this.id, instanceId };
    beginAgentSession(target);
    buildAgentLaunchCommandLine({ target, executablePath: this.command, worktreePath });
    pane.exists = true;
  }
}

let dir: string;
let worktreePath: string;
let db: Database.Database;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-role-launch-5072-'));
  worktreePath = path.join(dir, 'worktree');
  const rootPath = path.join(dir, 'root');
  fs.mkdirSync(worktreePath);
  fs.mkdirSync(rootPath);
  db = new Database(':memory:');
  runMigrations(db);
  db.prepare(
    `INSERT INTO worktrees (id, name, path, repository_path, repository_name) VALUES (?, ?, ?, ?, 'repo')`
  ).run(WT, WT, worktreePath, rootPath);
  createRepository(db, { name: 'repo', path: rootPath, cloneSource: 'local' });
  setLaunchRoleDatabaseForTest(db);
  resetSessionLaunchFlightsForTest();
  pane.exists = false;
  pane.cwd = worktreePath;
  vi.stubEnv('CM_AGENT_HOOKS_INJECT', '0');
  vi.stubEnv('CM_AGENT_ROLE_ARTIFACTS_DIR', path.join(dir, 'data'));
  vi.stubEnv('XDG_CONFIG_HOME', path.join(dir, 'config'));
  vi.stubEnv('HOME', path.join(dir, 'home'));
  vi.stubEnv('OPENCODE_CONFIG_CONTENT', '');
});

afterEach(() => {
  resetLaunchRoleStateForTest();
  resetSessionLaunchFlightsForTest();
  vi.unstubAllEnvs();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function records(cliTool: CLIToolType) {
  return getLatestRoleLaunchRecords(db, WT, cliTool);
}

function assignRole(cliTool: CLIToolType, name: string, body: string): string {
  const roleId = createAgentRole(db, { name, body }).id;
  setSystemRoleDefault(db, cliTool, roleId);
  return roleId;
}

function artifactText(cliTool: CLIToolType): string {
  return fs.readFileSync(records(cliTool).requested?.artifactPath as string, 'utf8');
}

/** One new launch of the current default role, with the server answering from its file. */
async function launch(cliTool: CLIToolType, answer: (file: string) => unknown): Promise<TestTool> {
  pane.exists = false;
  const instance = new TestTool(cliTool);
  instance.answer = () => answer(artifactText(cliTool));
  await instance.startSession(WT, worktreePath);
  // A "not launched" means nothing unless the server was asked and did answer.
  expect(instance.answered).toHaveLength(1);
  return instance;
}

/** A launch of a V2 role with this body; the file is checked to carry it to the last byte. */
async function launchV2(body: string, answer: (file: string) => unknown): Promise<void> {
  assignRole('opencode-v2', 'Marketer', body);
  await launch('opencode-v2', answer);
  expect(artifactText('opencode-v2').endsWith(body)).toBe(true);
}

const launched = () => records('opencode-v2').launched;

/** The shape 2.0.18 really answers: its sources, weakest first (measured, #4115). */
const v2Sources = (system: unknown) => [
  { type: 'document', path: '/h/.config/opencode/opencode.jsonc', info: { model: 'm', providers: {} } },
  { type: 'directory', path: '/h/.config/opencode' },
  { type: 'document', info: { agents: { build: { system } } } },
];
const stronger = (system: unknown) => ({ type: 'document', info: { agents: { build: { system } } } });

/** As OpenCode 2.5.1 and later answer: the whole file, trimmed. */
const trimmed = (file: string) => v2Sources(file.trim());

/** `file.trim()` with one change, checked to be a change. */
function changed(file: string, from: string, to: string): unknown {
  const text = file.trim();
  expect(text).toContain(from);
  return v2Sources(text.replace(from, to));
}

describe('OpenCode V2: the answer is compared with both ends trimmed', () => {
  it('T1: a body ending in LF, answered trimmed, is launched', async () => {
    await launchV2(`${BODY}\n`, trimmed);
    expect(launched()?.artifactPath).toBe(records('opencode-v2').requested?.artifactPath);
  });

  it('T2: a body ending in LF, answered as it is (2.0.18), is launched', async () => {
    await launchV2(`${BODY}\n`, (file) => v2Sources(file));
    expect(launched()).not.toBeNull();
  });

  it('T3: a body ending in CRLF, answered trimmed, is launched', async () => {
    await launchV2(`${BODY}\r\n`, trimmed);
    expect(launched()).not.toBeNull();
  });

  it('T4: spaces, tabs and newlines before and after the body, answered trimmed, is launched', async () => {
    const lead = ' \t\n  ';
    await launchV2(`${lead}${BODY} \t\n \n`, (file) => {
      // The body's own leading whitespace is in the middle of the file, and stays.
      expect(file.trim()).toContain(`\n\n${lead}${BODY}`);
      return trimmed(file);
    });
    expect(launched()).not.toBeNull();
  });

  it('T5: a body ending in an ideographic space, answered trimmed, is launched', async () => {
    await launchV2(`${BODY}\u3000`, trimmed);
    expect(launched()).not.toBeNull();
  });

  it('T6: a body with no newline, answered as it is, is launched', async () => {
    await launchV2(BODY, (file) => v2Sources(file));
    expect(launched()).not.toBeNull();
  });
});

describe('OpenCode V2: what is not the same stays unknown', () => {
  it('T7: one letter differs in the middle', async () => {
    await launchV2(`${BODY}\n`, (file) => changed(file, 'marketer', 'markoter'));
    expect(launched()).toBeNull();
  });

  it('T8: only the number of spaces in the middle differs', async () => {
    await launchV2(`${BODY}\n`, (file) => changed(file, 'like a', 'like  a'));
    expect(launched()).toBeNull();
  });

  it('T9: a CRLF in the middle came back as LF', async () => {
    await launchV2('line one\r\nline two\n', (file) => changed(file, 'line one\r\nline two', 'line one\nline two'));
    expect(launched()).toBeNull();
  });

  it('T10: the text of another role', async () => {
    assignRole('opencode-v2', 'Other', 'Another role entirely.\n');
    await launch('opencode-v2', () => null);
    const other = artifactText('opencode-v2');

    await launchV2(`${BODY}\n`, () => trimmed(other));
    expect(artifactText('opencode-v2').trim()).not.toBe(other.trim());
    expect(launched()).toBeNull();
  });

  it.each<[string, (file: string) => unknown]>([
    ['an empty text', () => v2Sources('')],
    ['whitespace only', () => v2Sources(' \r\n\t\u3000')],
    ['a number', () => v2Sources(42)],
    ['an object holding the text', (file) => v2Sources({ text: file.trim() })],
    ['a null system', () => v2Sources(null)],
    ['one object and not an array', (file) => stronger(file.trim())],
    ['null', () => null],
  ])('T11: an answer that cannot be read: %s', async (_label, answer) => {
    await launchV2(`${BODY}\n`, answer);
    expect(launched()).toBeNull();
  });

  it('T12: the right text in a weaker source, another in the strongest', async () => {
    await launchV2(`${BODY}\n`, (file) => [...trimmed(file), stronger('stronger')]);
    expect(launched()).toBeNull();
  });

  it('T12: reversed, another text in a weaker source and the right one in the strongest', async () => {
    await launchV2(`${BODY}\n`, (file) => [...v2Sources('weaker'), stronger(file.trim())]);
    expect(launched()).not.toBeNull();
  });
});

describe('what follows from `launched`', () => {
  it('T13: after a trimmed answer confirmed, changing the default role is restart pending', async () => {
    setAgentInstances(db, WT, [{ id: 'opencode-v2', cliTool: 'opencode-v2', alias: 'primary', order: 0 }]);
    const pending = async () => {
      const settings = await buildInstanceRoleSettings(db, WT, {
        loadComposition: async (): Promise<RoleComposition> => ({ opencodeV2EffectiveAgent: 'build' }),
        currentGeneration: (cliToolId, instanceId) =>
          getLaunchRoleEvidence({ worktreeId: WT, cliToolId, instanceId })?.sessionGeneration ?? null,
      });
      return settings.instances.find((entry) => entry.instanceId === 'opencode-v2')?.application.restartPending;
    };

    await launchV2(`${BODY}\n`, trimmed);
    expect(await pending()).toBe('no');

    assignRole('opencode-v2', 'Other', 'Another role entirely.\n');
    expect(await pending()).toBe('yes');
  });
});

describe('OpenCode V1 is as it was: the path, not the text', () => {
  it('T14: its server listing the generated path confirms', async () => {
    assignRole('opencode', 'Marketer', `${BODY}\n`);
    await launch('opencode', () => ({ instructions: [records('opencode').requested?.artifactPath] }));
    expect(records('opencode').launched).not.toBeNull();
  });

  it('T14: its server not listing the generated path does not, whatever the text', async () => {
    assignRole('opencode', 'Marketer', `${BODY}\n`);
    await launch('opencode', (file) => ({ instructions: ['/other/instructions.md', file.trim()] }));
    expect(records('opencode').launched).toBeNull();
  });
});
