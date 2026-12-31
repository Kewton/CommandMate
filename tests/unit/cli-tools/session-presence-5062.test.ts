/**
 * What tmux says about an instance's session, asked by both of its names
 * (Issue #5062, row 11b).
 *
 * The sweep of OpenCode V2 deletes on `absent`, so `absent` has to mean that
 * neither today's name nor the legacy one is there. A session under the legacy
 * name only is `unknown`: that name carries no namespace, so whose it is cannot
 * be told.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resolveLegacySessionName,
  resolveSessionName,
  setActiveSessionNamespace,
} from '@/lib/cli-tools/session-name';
import { probeInstanceSession, type SessionPresence } from '@/lib/cli-tools/session-presence';
import {
  clearLegacyAliasesForTests,
  dropLegacyAliasByLegacyName,
  registerLegacyAlias,
} from '@/lib/tmux/legacy-session-alias';

const probeSession = vi.hoisted(() => vi.fn<(name: string) => Promise<SessionPresence>>());
vi.mock('@/lib/tmux/tmux', () => ({ probeSession }));

const WORKTREE = 'wt-5062-presence';
const INSTANCE = 'opencode-v2-2';
const ask = (): Promise<SessionPresence> => probeInstanceSession('opencode-v2', WORKTREE, INSTANCE);
const asked = (): string[] => probeSession.mock.calls.map(([name]) => name);

beforeEach(() => {
  probeSession.mockReset();
  clearLegacyAliasesForTests();
  setActiveSessionNamespace('a1b2c3d4');
});

afterEach(() => {
  clearLegacyAliasesForTests();
  setActiveSessionNamespace(null);
});

describe('probeInstanceSession (Issue #5062)', () => {
  const today = `mcbd-a1b2c3d4-opencode-v2-${WORKTREE}-2`;
  const legacy = `mcbd-opencode-v2-${WORKTREE}-2`;

  it.each<[SessionPresence, SessionPresence, SessionPresence, string[]]>([
    // today's name, legacy name -> answer, names asked
    ['present', 'present', 'present', [today]],
    ['present', 'absent', 'present', [today]],
    ['present', 'unknown', 'present', [today]],
    ['unknown', 'present', 'unknown', [today]],
    ['unknown', 'absent', 'unknown', [today]],
    ['unknown', 'unknown', 'unknown', [today]],
    ['absent', 'present', 'unknown', [today, legacy]],
    ['absent', 'absent', 'absent', [today, legacy]],
    ['absent', 'unknown', 'unknown', [today, legacy]],
  ])('today’s name %s, legacy name %s: %s', async (todayIs, legacyIs, answer, names) => {
    probeSession.mockImplementation(async (name) => (name === today ? todayIs : legacyIs));
    expect(await ask()).toBe(answer);
    expect(asked()).toEqual(names);
  });

  it.each<SessionPresence>(['present', 'absent', 'unknown'])(
    'asks once when there is no namespace and the two names are one: %s',
    async (presence) => {
      setActiveSessionNamespace(null);
      probeSession.mockResolvedValue(presence);
      expect(await ask()).toBe(presence);
      expect(asked()).toEqual([legacy]);
    }
  );

  it('asks once about an adopted legacy session, whose alias goes when it is absent', async () => {
    registerLegacyAlias(today, legacy);
    // What the real one does on `absent`: the name resolves differently afterwards.
    probeSession.mockImplementation(async (name) => {
      dropLegacyAliasByLegacyName(name);
      return 'absent';
    });
    expect(resolveSessionName('opencode-v2', WORKTREE, INSTANCE)).toBe(legacy);
    expect(await ask()).toBe('absent');
    expect(asked()).toEqual([resolveLegacySessionName('opencode-v2', WORKTREE, INSTANCE)]);
    expect(resolveSessionName('opencode-v2', WORKTREE, INSTANCE)).toBe(today);
  });
});
