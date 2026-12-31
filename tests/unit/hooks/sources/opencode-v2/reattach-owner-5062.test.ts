/**
 * The OpenCode V2 startup sweep deletes only what this CommandMate wrote and
 * nothing uses any more (Issue #5062).
 *
 * Two CommandMate servers of one OS user share `~/.commandmate/opencode-v2/`.
 * A server asks tmux with session names that carry its own namespace, so the
 * other server's live instances read as "no session" and lost their password
 * and port. The password file therefore says whose it is (`owner=<namespace>`
 * on its second line), and the sweep deletes on one answer only: the mark is
 * ours, tmux said the session is absent, and nothing on the port accepts the
 * password.
 *
 * Nothing here leaves the test: the state directory is a sandbox
 * (`CM_OPENCODE_V2_DIR`), `child_process` is a fake tmux, and `fetch` is
 * replaced in every test, so no request reaches a real port. Contents of a
 * password file are compared as digests or booleans, so a failure prints none.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';
import { defineTableTest } from '@tests/helpers/table-test';
import { fakeTmux } from '@tests/unit/guards/fake-tmux-child-process';
import {
  resolveLegacySessionName,
  resolveSessionName,
  setActiveSessionNamespace,
} from '@/lib/cli-tools/session-name';
import { clearLegacyAliasesForTests } from '@/lib/tmux/legacy-session-alias';
import {
  readPersistedOpencodeV2Ports,
  rememberOpencodeV2Port,
  resetOpencodeV2PortAssignments,
} from '@/lib/hooks/sources/opencode-v2/ports';
import {
  reattachOpencodeV2EventStreams,
  type OpencodeV2ReattachReport,
} from '@/lib/hooks/sources/opencode-v2/reattach';
import { resumeOpencodeV2EventStream } from '@/lib/hooks/sources/opencode-v2/runtime';
import {
  OPENCODE_V2_DIR_ENV,
  ensureOpencodeV2StateDir,
  getOpencodeV2PasswordFilePath,
  opencodeV2KeyOf,
  writeOpencodeV2Password,
} from '@/lib/hooks/sources/opencode-v2/secrets';
import {
  isOpencodeV2Subscribed,
  resetOpencodeV2Subscriptions,
} from '@/lib/hooks/sources/opencode-v2/subscription';
import type { AgentInstanceRef } from '@/lib/hooks/sources/types';
import {
  MARKS,
  PANES,
  SERVERS,
  TABLE_BYSTANDER_FILE,
  TABLE_WORKTREE_ID,
  sweepOracle,
  type Mark,
  type Pane,
  type ServerAnswer,
  type SweepObservation,
} from './reattach-owner-5062.oracle';

const h = vi.hoisted(() => ({
  /** Every log call of every module, in order. */
  logs: [] as { level: string; module: string; action: string; data?: Record<string, unknown> }[],
  fault: {
    /** Runs right after `ports.json` was rewritten or removed. */
    afterPortsWrite: null as (() => void) | null,
    /** `statSync` throws for these paths. */
    stat: (_path: string): boolean => false,
    /** `rmSync` throws for these paths. */
    rm: (_path: string): boolean => false,
  },
}));

vi.mock('child_process', async (importOriginal) =>
  (await import('@tests/unit/guards/fake-tmux-child-process')).fakeChildProcess(importOriginal)
);

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const refusal = (path: unknown): Error =>
    Object.assign(new Error(`EACCES: permission denied, '${String(path)}'`), { code: 'EACCES' });
  const wrote = (path: unknown): void => {
    const hook = h.fault.afterPortsWrite;
    if (hook === null || !String(path).endsWith('/ports.json')) return;
    h.fault.afterPortsWrite = null;
    hook();
  };
  const replaced = {
    statSync: ((...args: Parameters<typeof actual.statSync>) => {
      if (h.fault.stat(String(args[0]))) throw refusal(args[0]);
      return actual.statSync(...args);
    }) as typeof actual.statSync,
    rmSync: ((...args: Parameters<typeof actual.rmSync>) => {
      if (h.fault.rm(String(args[0]))) throw refusal(args[0]);
      actual.rmSync(...args);
      wrote(args[0]);
    }) as typeof actual.rmSync,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      actual.writeFileSync(...args);
      wrote(args[0]);
    }) as typeof actual.writeFileSync,
  };
  return { ...actual, ...replaced, default: { ...actual, ...replaced } };
});

vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>();
  const createLogger = (module: string): import('@/lib/logger').Logger => {
    const at = (level: string) => (action: string, data?: Record<string, unknown>) => {
      h.logs.push({ level, module, action, data });
    };
    const logger: import('@/lib/logger').Logger = {
      debug: at('debug'),
      info: at('info'),
      warn: at('warn'),
      error: at('error'),
      withContext: () => logger,
    };
    return logger;
  };
  return { ...actual, createLogger };
});

/** The worktree lookup of the sweep's default wiring: every worktree is where {@link pathOf} says. */
vi.mock('@/lib/db/db-instance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/db-instance')>()),
  getDbInstance: () => ({}),
}));
vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db')>()),
  getDbInstance: () => ({}),
  getWorktreeById: (_db: unknown, id: string) => ({ id, path: `/repos/${id}` }),
}));

/** The namespaces of two CommandMate servers on one machine. */
const NS_X = 'a1b2c3d4';
const NS_Y = '0f0f0f0f';
const PORT = 4310;

let dir: string;
let requests: string[];

function slot(worktreeId: string): AgentInstanceRef {
  return { worktreeId, cliToolId: 'opencode-v2', instanceId: 'opencode-v2' };
}

function pathOf(worktreeId: string): string {
  return `/repos/${worktreeId}`;
}

/** A password-shaped value of its own per worktree. */
function secretOf(worktreeId: string): string {
  return createHash('sha256').update(`5062:${worktreeId}`).digest('base64url');
}

function digest(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Digest of every file in the state directory (a directory reads as `dir`). */
function snapshot(): Record<string, string> {
  const root = ensureOpencodeV2StateDir();
  return Object.fromEntries(
    readdirSync(root, { withFileTypes: true }).map((entry) => [
      entry.name,
      entry.isDirectory() ? 'dir' : digest(join(root, entry.name)),
    ])
  );
}

/**
 * Write a password file by hand. Its time is put back, so a file written over it
 * within one tick of a coarse file-system clock still has another time.
 */
function writeMarked(target: AgentInstanceRef, afterPassword: string): void {
  ensureOpencodeV2StateDir();
  const path = getOpencodeV2PasswordFilePath(target);
  writeFileSync(path, `${secretOf(target.worktreeId)}\n${afterPassword}`, { mode: 0o600 });
  utimesSync(path, 1_700_000_000, 1_700_000_000);
}

const ownedBy = (namespace: string): string => `owner=${namespace}\n`;

function hasPasswordFile(target: AgentInstanceRef): boolean {
  return Object.keys(snapshot()).includes(basename(getOpencodeV2PasswordFilePath(target)));
}

function hasPort(target: AgentInstanceRef): boolean {
  return opencodeV2KeyOf(target) in readPersistedOpencodeV2Ports();
}

type Answer<T> = T | ((target: AgentInstanceRef) => T | Promise<T>);

function answerOf<T>(answer: Answer<T>, target: AgentInstanceRef): T | Promise<T> {
  return typeof answer === 'function'
    ? (answer as (target: AgentInstanceRef) => T | Promise<T>)(target)
    : answer;
}

/**
 * Collaborators of one sweep, recording whom they were asked about. `resume`
 * answers as the real one does for an instance with no password: false.
 */
function collaborators(options: { pane: Answer<Pane>; server?: Answer<boolean> }) {
  const asked = { pane: [] as string[], server: [] as string[] };
  const deps = {
    probePane: async (target: AgentInstanceRef): Promise<Pane> => {
      asked.pane.push(target.worktreeId);
      return answerOf(options.pane, target);
    },
    isServerOurs: async (target: AgentInstanceRef, _port: number): Promise<boolean> => {
      asked.server.push(target.worktreeId);
      return answerOf(options.server ?? false, target);
    },
    resolveWorktreePath: (worktreeId: string): string | null => pathOf(worktreeId),
    resume: vi.fn(async (target: AgentInstanceRef, _path: string): Promise<boolean> => hasPasswordFile(target)),
  };
  return { deps, asked };
}

/**
 * The data of the sweep's completion record, or null when it was not written at
 * `info`: production logs from `info` up, and the counts are nowhere else.
 */
function completion(): Record<string, unknown> | null {
  const records = h.logs.filter(
    (entry) => entry.level === 'info' && entry.action === 'opencode-v2-reattach-complete'
  );
  return records.length === 1 ? (records[0].data ?? {}) : null;
}

function kept(): SweepObservation['kept'] {
  const data = completion() ?? {};
  return {
    keptOther: Number(data.keptOther ?? 0),
    keptUnmarked: Number(data.keptUnmarked ?? 0),
    keptUnknown: Number(data.keptUnknown ?? 0),
  };
}

const NOTHING_KEPT = { keptOther: 0, keptUnmarked: 0, keptUnknown: 0 };

/** Replace `fetch`, recording every request. The default is a closed port. */
function stubFetch(respond: (path: string, init?: RequestInit) => Response | Promise<Response>): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(`${url.port}${url.pathname}`);
    return respond(url.pathname, init);
  });
}

function refuseConnection(): never {
  throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
}

/** An OpenCode V2 server that accepts any password and keeps its event stream open. */
function healthyServer(path: string, init?: RequestInit): Response {
  if (path !== '/api/event') {
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(': heartbeat\n\n'));
      init?.signal?.addEventListener('abort', () => controller.close(), { once: true });
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

beforeEach(() => {
  dir = makeTempDir('cm-5062-owner-');
  vi.stubEnv(OPENCODE_V2_DIR_ENV, join(dir, 'opencode-v2'));
  requests = [];
  stubFetch(refuseConnection);
  resetOpencodeV2PortAssignments();
  clearLegacyAliasesForTests();
  fakeTmux.reset();
  setActiveSessionNamespace(NS_X);
  h.logs.length = 0;
});

afterEach(() => {
  h.fault.afterPortsWrite = null;
  h.fault.stat = () => false;
  h.fault.rm = () => false;
  resetOpencodeV2Subscriptions();
  resetOpencodeV2PortAssignments();
  clearLegacyAliasesForTests();
  setActiveSessionNamespace(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  removeTempDir(dir);
});

describe('two CommandMate servers with different namespaces (Issue #5062)', () => {
  const first = slot('wt-5062-a');
  const second = slot('wt-5062-b');

  /** Server X launches two instances; what it wrote is what the real writer writes. */
  function launchTwoAsX(): Record<string, string> {
    setActiveSessionNamespace(NS_X);
    for (const [index, target] of [first, second].entries()) {
      rememberOpencodeV2Port(target, PORT + index, pathOf(target.worktreeId));
      writeOpencodeV2Password(target);
    }
    resetOpencodeV2PortAssignments();
    return snapshot();
  }

  it('row 1: the sweep of server Y leaves the files of server X as they are', async () => {
    const before = launchTwoAsX();
    setActiveSessionNamespace(NS_Y);

    const report = await reattachOpencodeV2EventStreams(collaborators({ pane: 'absent' }).deps);

    expect(report).toEqual({ known: 2, candidates: 0, reattached: 0, swept: 0 });
    expect(snapshot()).toEqual(before);
    expect(kept()).toEqual({ ...NOTHING_KEPT, keptOther: 2 });
  });

  it('row 2: server X still sweeps its own instances whose session is gone', async () => {
    launchTwoAsX();

    const report = await reattachOpencodeV2EventStreams(collaborators({ pane: 'absent' }).deps);

    expect(report).toEqual({ known: 2, candidates: 0, reattached: 0, swept: 2 });
    expect(snapshot()).toEqual({});
    expect(kept()).toEqual(NOTHING_KEPT);
  });
});

describe('what the sweep cannot tell it keeps (Issue #5062)', () => {
  const target = slot('wt-5062-one');

  function place(afterPassword: string | null): Record<string, string> {
    rememberOpencodeV2Port(target, PORT, pathOf(target.worktreeId), 1);
    resetOpencodeV2PortAssignments();
    if (afterPassword !== null) writeMarked(target, afterPassword);
    return snapshot();
  }

  it('row 3: our own instance, when tmux gave no answer', async () => {
    const before = place(ownedBy(NS_X));
    const report = await reattachOpencodeV2EventStreams(collaborators({ pane: 'unknown' }).deps);
    expect(report.swept).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(kept()).toEqual({ ...NOTHING_KEPT, keptUnknown: 1 });
  });

  it('row 3: our own instance, when asking tmux threw — and the next one is still swept', async () => {
    place(ownedBy(NS_X));
    const gone = slot('wt-5062-gone');
    writeMarked(gone, ownedBy(NS_X));
    const { deps } = collaborators({
      pane: (asked) => {
        if (asked.worktreeId === target.worktreeId) throw new Error('tmux could not be asked');
        return 'absent';
      },
    });

    const report = await reattachOpencodeV2EventStreams(deps);

    expect(report).toEqual({ known: 2, candidates: 0, reattached: 0, swept: 1 });
    expect([hasPasswordFile(target), hasPort(target), hasPasswordFile(gone)]).toEqual([true, true, false]);
    expect(kept()).toEqual({ ...NOTHING_KEPT, keptUnknown: 1 });
  });

  it.each([
    ['no second line', ''],
    ['an empty mark', 'owner=\n'],
    ['upper case', `owner=${NS_X.toUpperCase()}\n`],
    ['nine digits', `owner=${NS_X}0\n`],
    ['seven digits', `owner=${NS_X.slice(1)}\n`],
    ['a space before', ` owner=${NS_X}\n`],
    ['a space after', `owner=${NS_X} \n`],
    ['a carriage return after', `owner=${NS_X}\r\n`],
    ['another word before', `xowner=${NS_X}\n`],
    ['the mark on the third line', `\nowner=${NS_X}\n`],
  ])('row 4: a file with no readable mark (%s), when the session is absent', async (_name, afterPassword) => {
    const before = place(afterPassword);
    const report = await reattachOpencodeV2EventStreams(collaborators({ pane: 'absent' }).deps);
    expect(report.swept).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(kept()).toEqual({ ...NOTHING_KEPT, keptUnmarked: 1 });
  });

  it('row 5: a marked file while this server has no namespace, when the session is absent', async () => {
    setActiveSessionNamespace(null);
    const before = place(ownedBy(NS_X));
    const report = await reattachOpencodeV2EventStreams(collaborators({ pane: 'absent' }).deps);
    expect(report.swept).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(kept()).toEqual({ ...NOTHING_KEPT, keptOther: 1 });
  });

  it('row 5: … and it is not joined when a session of that name is there', async () => {
    setActiveSessionNamespace(null);
    place(ownedBy(NS_X));
    const { deps } = collaborators({ pane: 'present' });
    const report = await reattachOpencodeV2EventStreams(deps);
    expect(deps.resume).not.toHaveBeenCalled();
    expect(report.candidates).toBe(0);
    expect(kept()).toEqual({ ...NOTHING_KEPT, keptOther: 1 });
  });

  it('row 6: a port with no password file, when the session is absent', async () => {
    const before = place(null);
    const report = await reattachOpencodeV2EventStreams(collaborators({ pane: 'absent' }).deps);
    expect(report.swept).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(kept()).toEqual({ ...NOTHING_KEPT, keptUnmarked: 1 });
  });

  it('row 7: an unmarked file of a live session is joined, as right after an update', async () => {
    place('');
    const { deps } = collaborators({ pane: 'present' });
    const report = await reattachOpencodeV2EventStreams(deps);
    expect(deps.resume.mock.calls).toEqual([[target, pathOf(target.worktreeId)]]);
    expect(report).toEqual({ known: 1, candidates: 1, reattached: 1, swept: 0 });
    expect(kept()).toEqual(NOTHING_KEPT);
  });

  it('row 8: another server’s instance is not joined, and nobody is asked about it', async () => {
    const before = place(ownedBy(NS_Y));
    const { deps, asked } = collaborators({ pane: 'present', server: true });
    const report = await reattachOpencodeV2EventStreams(deps);
    expect(deps.resume).not.toHaveBeenCalled();
    expect(report).toEqual({ known: 1, candidates: 0, reattached: 0, swept: 0 });
    expect(kept()).toEqual({ ...NOTHING_KEPT, keptOther: 1 });
    expect(asked).toEqual({ pane: [], server: [] });
    expect(snapshot()).toEqual(before);
  });
});

defineTableTest<SweepObservation>({
  name: 'row 9: mark x tmux x server on the port (Issue #5062)',
  axes: {
    mark: { values: MARKS, neutral: 'own' },
    pane: { values: PANES, neutral: 'absent' },
    server: { values: SERVERS, neutral: 'not-ours' },
  },
  oracle: sweepOracle,
  run: async (row) => {
    const mark = row.mark as Mark;
    const target = slot(TABLE_WORKTREE_ID);
    rememberOpencodeV2Port(target, PORT, pathOf(target.worktreeId), 1);
    resetOpencodeV2PortAssignments();
    if (mark === 'own') writeMarked(target, ownedBy(NS_X));
    if (mark === 'other') writeMarked(target, ownedBy(NS_Y));
    if (mark === 'none') writeMarked(target, '');
    writeFileSync(join(ensureOpencodeV2StateDir(), TABLE_BYSTANDER_FILE), 'x', { mode: 0o600 });
    const before = snapshot();

    const { deps } = collaborators({
      pane: row.pane as Pane,
      server: (row.server as ServerAnswer) === 'ours',
    });
    const report = await reattachOpencodeV2EventStreams(deps);

    const after = snapshot();
    return {
      files: Object.fromEntries(Object.entries(after).map(([name, value]) => [name, value === before[name]])),
      report: { ...report },
      kept: kept(),
      resumed: deps.resume.mock.calls.map(([asked]) => asked.worktreeId),
    };
  },
});

describe('row 10: only what was judged is deleted (Issue #5062)', () => {
  const target = slot('wt-5062-race');
  const path = pathOf(target.worktreeId);

  function place(options: { port: boolean } = { port: true }): void {
    writeMarked(target, ownedBy(NS_X));
    if (options.port) rememberOpencodeV2Port(target, PORT, path, 1);
    resetOpencodeV2PortAssignments();
  }

  /** Another server's launch of an instance of the same name. */
  function launchedByAnother(): void {
    const mine = getOpencodeV2PasswordFilePath(target);
    writeFileSync(mine, `${secretOf('another')}\n${ownedBy(NS_Y)}`, { mode: 0o600 });
  }

  /** This server's own relaunch: the mark is the same, the password is not. */
  function relaunchedByUs(): void {
    const mine = getOpencodeV2PasswordFilePath(target);
    writeFileSync(mine, `${secretOf('relaunch')}\n${ownedBy(NS_X)}`, { mode: 0o600 });
  }

  const CHANGES: [string, () => void][] = [
    ['(a) another server wrote its own file', launchedByAnother],
    ['(b) this server relaunched the instance', relaunchedByUs],
    ['(c) the port changed', () => rememberOpencodeV2Port(target, PORT + 1, path, 1)],
    ['(c) the port was assigned again', () => rememberOpencodeV2Port(target, PORT, path, 2)],
  ];

  for (const [name, change] of CHANGES) {
    for (const during of ['tmux', 'the server on the port'] as const) {
      it(`${name} while ${during} was asked`, async () => {
        place();
        let changed: Record<string, string> | null = null;
        const changeOnce = (): void => {
          change();
          changed = snapshot();
        };
        const { deps } = collaborators({
          pane: () => {
            if (during === 'tmux') changeOnce();
            return 'absent';
          },
          server: () => {
            if (during !== 'tmux') changeOnce();
            return false;
          },
        });

        const report = await reattachOpencodeV2EventStreams(deps);

        expect([hasPasswordFile(target), hasPort(target)]).toEqual([true, true]);
        expect(snapshot()).toEqual(changed);
        expect(report.swept).toBe(0);
        expect(kept()).toEqual({ ...NOTHING_KEPT, keptUnknown: 1 });
      });
    }
  }

  it('(c) a port was assigned where there was none', async () => {
    place({ port: false });
    const { deps } = collaborators({
      pane: () => {
        rememberOpencodeV2Port(target, PORT, path, 2);
        return 'absent';
      },
    });
    const report = await reattachOpencodeV2EventStreams(deps);
    expect([hasPasswordFile(target), hasPort(target)]).toEqual([true, true]);
    expect(report.swept).toBe(0);
    expect(kept()).toEqual({ ...NOTHING_KEPT, keptUnknown: 1 });
  });

  it.each([
    ['another server’s', launchedByAnother],
    ['this server’s own', relaunchedByUs],
  ])('(d) %s new file, written right after the port was dropped, stays', async (_name, relaunch) => {
    place();
    let written: string | null = null;
    h.fault.afterPortsWrite = () => {
      relaunch();
      written = digest(getOpencodeV2PasswordFilePath(target));
    };

    const report = await reattachOpencodeV2EventStreams(collaborators({ pane: 'absent' }).deps);

    expect(written).not.toBeNull();
    expect(hasPasswordFile(target)).toBe(true);
    expect(digest(getOpencodeV2PasswordFilePath(target)) === written).toBe(true);
    expect(report.swept).toBe(0);
    expect(kept()).toEqual({ ...NOTHING_KEPT, keptUnknown: 1 });
  });

  it('(e) a file whose identity cannot be read is not taken for the same file', async () => {
    place();
    const before = snapshot();
    h.fault.stat = (asked) => asked.endsWith('.pw');

    const report = await reattachOpencodeV2EventStreams(collaborators({ pane: 'absent' }).deps);

    expect(snapshot()).toEqual(before);
    expect(report.swept).toBe(0);
    expect(kept()).toEqual({ ...NOTHING_KEPT, keptUnknown: 1 });
  });
});

describe('row 11: the default wiring, down to the tmux process (Issue #5062)', () => {
  const target = slot('wt-5062-wired');

  function place(): Record<string, string> {
    rememberOpencodeV2Port(target, PORT, pathOf(target.worktreeId), 1);
    resetOpencodeV2PortAssignments();
    writeMarked(target, ownedBy(NS_X));
    return snapshot();
  }

  function sessionsAskedFor(): (string | null)[] {
    return fakeTmux
      .all()
      .filter((invocation) => invocation.subcommand === 'has-session')
      .map((invocation) => invocation.target);
  }

  it('keeps an instance whose session runs under its legacy name, and does not join it', async () => {
    const before = place();
    const today = resolveSessionName('opencode-v2', target.worktreeId, target.instanceId);
    const legacy = resolveLegacySessionName('opencode-v2', target.worktreeId, target.instanceId);
    expect(today).not.toBe(legacy);
    fakeTmux.addSession(legacy, pathOf(target.worktreeId));
    stubFetch(healthyServer);

    const report = await reattachOpencodeV2EventStreams();

    expect(report).toEqual({ known: 1, candidates: 0, reattached: 0, swept: 0 });
    expect(snapshot()).toEqual(before);
    expect(kept()).toEqual({ ...NOTHING_KEPT, keptUnknown: 1 });
    expect(requests).toEqual([]);
    expect(isOpencodeV2Subscribed(target)).toBe(false);
    expect(sessionsAskedFor()).toEqual([today, legacy]);
  }, 30_000);

  it('joins an instance whose session is there', async () => {
    const before = place();
    fakeTmux.addSession(
      resolveSessionName('opencode-v2', target.worktreeId, target.instanceId),
      pathOf(target.worktreeId)
    );
    stubFetch(healthyServer);

    const report = await reattachOpencodeV2EventStreams();

    expect(report).toEqual({ known: 1, candidates: 1, reattached: 1, swept: 0 });
    expect(isOpencodeV2Subscribed(target)).toBe(true);
    expect(snapshot()).toEqual(before);
  }, 30_000);

  it('asks for, and joins, an instance other than the primary by its own name', async () => {
    const second: AgentInstanceRef = { ...target, instanceId: 'opencode-v2-2' };
    rememberOpencodeV2Port(second, PORT, pathOf(second.worktreeId), 1);
    resetOpencodeV2PortAssignments();
    writeMarked(second, ownedBy(NS_X));
    const name = `mcbd-${NS_X}-opencode-v2-${second.worktreeId}-2`;
    fakeTmux.addSession(name, pathOf(second.worktreeId));
    stubFetch(healthyServer);

    const report = await reattachOpencodeV2EventStreams();

    expect(report).toEqual({ known: 1, candidates: 1, reattached: 1, swept: 0 });
    expect(sessionsAskedFor()).toEqual([name]);
    expect(isOpencodeV2Subscribed(second)).toBe(true);
  }, 30_000);

  it('row 16: keeps an instance whose server still accepts its password', async () => {
    const before = place();
    stubFetch(healthyServer);

    const report = await reattachOpencodeV2EventStreams();

    expect(report).toEqual({ known: 1, candidates: 0, reattached: 0, swept: 0 });
    expect(snapshot()).toEqual(before);
    expect(kept()).toEqual({ ...NOTHING_KEPT, keptUnknown: 1 });
    expect(requests).toEqual([`${PORT}/openapi.json`]);
    expect(isOpencodeV2Subscribed(target)).toBe(false);
  }, 30_000);

  it.each<[string, () => Response]>([
    ['refuses the password', () => new Response('', { status: 401 })],
    ['is not there', refuseConnection],
  ])('row 16: sweeps an instance whose server %s', async (_name, respond) => {
    place();
    stubFetch(respond);

    const report = await reattachOpencodeV2EventStreams();

    expect(report).toEqual({ known: 1, candidates: 0, reattached: 0, swept: 1 });
    expect(snapshot()).toEqual({});
    expect(kept()).toEqual(NOTHING_KEPT);
  }, 30_000);
});

describe('row 12: resumeOpencodeV2EventStream asks whose file it is (Issue #5062)', () => {
  const target = slot('wt-5062-resume');

  function place(afterPassword: string): void {
    rememberOpencodeV2Port(target, PORT, pathOf(target.worktreeId), 1);
    resetOpencodeV2PortAssignments();
    writeMarked(target, afterPassword);
    stubFetch(healthyServer);
  }

  it.each<[string, string, string | null]>([
    ['another server’s file', ownedBy(NS_Y), NS_X],
    ['a marked file while this server has no namespace', ownedBy(NS_X), null],
  ])('%s is not joined, and its server is not asked', async (_name, afterPassword, namespace) => {
    setActiveSessionNamespace(namespace);
    place(afterPassword);
    expect(await resumeOpencodeV2EventStream(target, pathOf(target.worktreeId))).toBe(false);
    expect(requests).toEqual([]);
    expect(isOpencodeV2Subscribed(target)).toBe(false);
  });

  it.each([
    ['our own file', ownedBy(NS_X)],
    ['an unmarked file', ''],
  ])('%s is joined as before', async (_name, afterPassword) => {
    place(afterPassword);
    expect(await resumeOpencodeV2EventStream(target, pathOf(target.worktreeId))).toBe(true);
    expect(requests).toContain(`${PORT}/openapi.json`);
    expect(isOpencodeV2Subscribed(target)).toBe(true);
  });
});

describe('row 12: … but only before it is joined (Issue #5062)', () => {
  /** Until the subscription has made the requests it opens with. */
  async function requestsSettled(): Promise<void> {
    await vi.waitFor(() => expect(requests).toContain(`${PORT}/api/event`));
    for (let seen = -1; seen !== requests.length; ) {
      seen = requests.length;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  it('answers true for a stream that is open, whoever wrote the file since, and asks nobody', async () => {
    const target = slot('wt-5062-joined');
    const path = pathOf(target.worktreeId);
    rememberOpencodeV2Port(target, PORT, path, 1);
    resetOpencodeV2PortAssignments();
    writeMarked(target, ownedBy(NS_X));
    stubFetch(healthyServer);
    expect(await resumeOpencodeV2EventStream(target, path)).toBe(true);
    await requestsSettled();
    writeMarked(target, ownedBy(NS_Y));
    const before = [...requests];

    expect(await resumeOpencodeV2EventStream(target, path)).toBe(true);

    expect(requests).toEqual(before);
    expect(isOpencodeV2Subscribed(target)).toBe(true);
  });
});

describe('what the sweep says, and what it asks (Issue #5062)', () => {
  /** Every way the sweep can end, one instance each. */
  const slots = {
    live: slot('wt-5062-live'),
    dead: slot('wt-5062-dead'),
    deadNoPort: slot('wt-5062-dead-no-port'),
    served: slot('wt-5062-served'),
    silent: slot('wt-5062-silent'),
    other: slot('wt-5062-other'),
    unmarked: slot('wt-5062-unmarked'),
    portOnly: slot('wt-5062-port-only'),
  };

  function placeAll(): void {
    let port = PORT;
    for (const [name, target] of Object.entries(slots)) {
      if (name !== 'deadNoPort') rememberOpencodeV2Port(target, port++, pathOf(target.worktreeId), 1);
      if (name === 'portOnly') continue;
      if (name === 'unmarked') writeMarked(target, '');
      else writeMarked(target, ownedBy(name === 'other' ? NS_Y : NS_X));
    }
    resetOpencodeV2PortAssignments();
  }

  function answers() {
    return collaborators({
      pane: ({ worktreeId }) => {
        if (worktreeId === slots.live.worktreeId) return 'present';
        return worktreeId === slots.silent.worktreeId ? 'unknown' : 'absent';
      },
      server: ({ worktreeId }) => worktreeId === slots.served.worktreeId,
    });
  }

  /** No password, worktree name or path in anything the sweep returned or logged. */
  function expectNothingLeaked(report: OpencodeV2ReattachReport, targets: AgentInstanceRef[]): void {
    const said = JSON.stringify([report, h.logs]);
    for (const target of targets) {
      expect(said.includes(secretOf(target.worktreeId))).toBe(false);
      expect(said.includes(target.worktreeId)).toBe(false);
    }
    expect(said.includes(dir)).toBe(false);
    expect(said.includes(NS_X) || said.includes(NS_Y)).toBe(false);
  }

  it('row 15: the completion record accounts for every known instance, in numbers only', async () => {
    placeAll();
    const report = await reattachOpencodeV2EventStreams(answers().deps);

    expect(report).toEqual({ known: 8, candidates: 1, reattached: 1, swept: 2 });
    expect(completion()).toEqual({
      known: 8,
      candidates: 1,
      reattached: 1,
      swept: 2,
      keptOther: 1,
      keptUnmarked: 2,
      keptUnknown: 2,
    });
    expectNothingLeaked(report, Object.values(slots));
  });

  it('row 16: tmux is not asked about another server’s, nor a port unless it can decide', async () => {
    placeAll();
    const { deps, asked } = answers();
    await reattachOpencodeV2EventStreams(deps);

    expect(asked.pane.sort()).toEqual(
      Object.values(slots)
        .filter((target) => target !== slots.other)
        .map((target) => target.worktreeId)
        .sort()
    );
    expect(asked.server.sort()).toEqual([slots.dead.worktreeId, slots.served.worktreeId]);
  });

  it('row 16: an instance is kept when asking the server on its port threw', async () => {
    placeAll();
    const { deps } = collaborators({
      pane: 'absent',
      server: () => {
        throw new Error('the server could not be asked');
      },
    });
    const report = await reattachOpencodeV2EventStreams(deps);

    expect([hasPasswordFile(slots.dead), hasPort(slots.dead)]).toEqual([true, true]);
    expect(deps.resume).not.toHaveBeenCalled();
    // Only the one with no port, where there is nobody to ask.
    expect(report.swept).toBe(1);
    expect(kept()).toEqual({ keptOther: 1, keptUnmarked: 2, keptUnknown: 4 });
  });

  it('row 15: a password file that is a directory is kept, and its path is not logged', async () => {
    const target = slot('wt-5062-directory');
    ensureOpencodeV2StateDir();
    mkdirSync(getOpencodeV2PasswordFilePath(target));
    const report = await reattachOpencodeV2EventStreams(collaborators({ pane: 'absent' }).deps);

    expect(report).toEqual({ known: 1, candidates: 0, reattached: 0, swept: 0 });
    expect(hasPasswordFile(target)).toBe(true);
    expect(kept()).toEqual({ ...NOTHING_KEPT, keptUnmarked: 1 });
    expectNothingLeaked(report, [target]);
  });

  it('row 17: one file that cannot be deleted does not stop the others', async () => {
    const stuck = slot('wt-5062-stuck');
    const gone = slot('wt-5062-gone');
    for (const [index, target] of [stuck, gone].entries()) {
      rememberOpencodeV2Port(target, PORT + index, pathOf(target.worktreeId), 1);
      writeMarked(target, ownedBy(NS_X));
    }
    resetOpencodeV2PortAssignments();
    h.fault.rm = (path) => path === getOpencodeV2PasswordFilePath(stuck);

    const report = await reattachOpencodeV2EventStreams(collaborators({ pane: 'absent' }).deps);

    expect(report).toEqual({ known: 2, candidates: 0, reattached: 0, swept: 1 });
    // The mark outlives the port, so the next start can finish the job.
    expect([hasPasswordFile(stuck), hasPort(stuck)]).toEqual([true, false]);
    expect([hasPasswordFile(gone), hasPort(gone)]).toEqual([false, false]);
    expect(kept()).toEqual({ ...NOTHING_KEPT, keptUnknown: 1 });
    expect(JSON.stringify(h.logs)).toContain('EACCES');
    expectNothingLeaked(report, [stuck, gone]);
  });

  it('row 17: a live instance that cannot be joined is counted once and does not stop the others', async () => {
    const noPath = slot('wt-5062-no-path');
    const noStream = slot('wt-5062-no-stream');
    const gone = slot('wt-5062-gone');
    for (const target of [noPath, noStream, gone]) writeMarked(target, ownedBy(NS_X));
    const { deps } = collaborators({
      pane: ({ worktreeId }) => (worktreeId === gone.worktreeId ? 'absent' : 'present'),
    });
    deps.resolveWorktreePath = (worktreeId) => {
      if (worktreeId === noPath.worktreeId) throw new Error(`no row for ${worktreeId}`);
      return pathOf(worktreeId);
    };
    deps.resume.mockRejectedValue(new Error(`no stream at ${pathOf(noStream.worktreeId)}`));

    const report = await reattachOpencodeV2EventStreams(deps);

    expect(report).toEqual({ known: 3, candidates: 2, reattached: 0, swept: 1 });
    expect(completion()).not.toBeNull();
    expect(kept()).toEqual(NOTHING_KEPT);
    expect([hasPasswordFile(noPath), hasPasswordFile(noStream), hasPasswordFile(gone)]).toEqual([true, true, false]);
    expectNothingLeaked(report, [noPath, noStream, gone]);
  });
});
