/**
 * The worktree in OpenCode V2's GET queries (Issue #4754).
 *
 * V2 takes it as `location[directory]=`. The V1 form `?directory=` was measured
 * to be ignored on `/api/config`, which then answers for the server's default
 * worktree (X here). The fake server ignores it on every route, so there a
 * question about another worktree (Y) is answered with X's data.
 *
 * The fake servers listen on 127.0.0.1 (a port the OS picks) and read the raw
 * query themselves.
 */

// @vitest-environment node
import { readFileSync } from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchOpencodeV2Config } from '@/lib/hooks/sources/opencode-v2/client';
import { fetchOpencodeV2LiveCommands } from '@/lib/hooks/sources/opencode-v2/commands';
import { waitForOpencodeV2ModelListed } from '@/lib/cli-tools/opencode-v2-model';

const PASSWORD = 'pw-4754';
const X = '/srv/x';
const Y = '/srv/y';
/** Past the 20 s the model wait allows: one request of the fake server ends it. */
const PAST_DEADLINE_MS = 25_000;

const ONLY_X = { providerID: 'prov', id: 'only-x', variant: 'max' };
const ONLY_Y = { providerID: 'prov', id: 'only-y', variant: 'max' };

/**
 * - `lenient`: ignores a parameter it does not know (the real server).
 * - `strict`: answers 400 to one.
 * - `old`: does not know `location` at all.
 */
type Kind = 'lenient' | 'strict' | 'old';
type Failure = 'unauthorized' | 'broken-json' | 'hang';

interface Seen {
  route: string;
  rawQuery: string;
  /** The `location[directory]` the server read, or null. */
  asked: string | null;
  status: number;
}

interface Fake {
  port: number;
  seen: Seen[];
  close(): Promise<void>;
}

const open: Fake[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(open.splice(0).map((fake) => fake.close()));
});

/** A raw query as a server reads it: `+` is a space, then percent-decoding. */
function readQuery(raw: string): [string, string][] {
  const decode = (s: string): string => decodeURIComponent(s.replace(/\+/g, ' '));
  return raw
    .split('&')
    .filter((part) => part !== '')
    .map((part) => {
      const at = part.indexOf('=');
      return at < 0 ? [decode(part), ''] : [decode(part.slice(0, at)), decode(part.slice(at + 1))];
    });
}

/** `clockStepMs` moves the (faked) clock on each `/api/model` request. */
async function startFake(
  kind: Kind,
  options: { other?: string; failure?: Failure; clockStepMs?: number } = {}
): Promise<Fake> {
  const other = options.other ?? Y;
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    const at = url.indexOf('?');
    const route = at < 0 ? url : url.slice(0, at);
    const rawQuery = at < 0 ? '' : url.slice(at + 1);
    const params = readQuery(rawQuery);
    const asked = params.find(([name]) => name === 'location[directory]')?.[1] ?? null;
    const record: Seen = { route, rawQuery, asked, status: 200 };
    seen.push(record);
    if (route === '/api/model' && vi.isFakeTimers()) {
      vi.setSystemTime(Date.now() + (options.clockStepMs ?? PAST_DEADLINE_MS));
    }
    const send = (status: number, body: string): void => {
      record.status = status;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body);
    };
    if (options.failure === 'hang') return;
    if (options.failure === 'unauthorized') return send(401, '{}');
    if (options.failure === 'broken-json') return send(200, '{"data":[');
    if (kind === 'strict' && params.some(([name]) => name !== 'location[directory]')) return send(400, '{}');
    const directory = kind !== 'old' && asked === other ? other : X;
    const model = directory === X ? ONLY_X : ONLY_Y;
    const name = directory === X ? 'in-x' : 'in-other';
    const bodies: Record<string, unknown> = {
      '/api/config': [{ type: 'document', info: { directory } }],
      '/api/model': {
        data: [{ id: model.id, providerID: model.providerID, variants: [{ id: model.variant }] }],
      },
      '/api/command': { data: [{ name: `${name}-command`, description: '' }] },
      '/api/skill': { data: [{ id: `${name}-skill`, description: '' }] },
    };
    send(200, JSON.stringify(bodies[route] ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const fake: Fake = {
    port: (server.address() as AddressInfo).port,
    seen,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  open.push(fake);
  return fake;
}

const configOf = (directory: string): unknown => [{ type: 'document', info: { directory } }];

const readConfig = (fake: Fake, directory: string): Promise<unknown> =>
  fetchOpencodeV2Config(fake.port, PASSWORD, directory);

/** The model wait under a faked clock (only `Date`: the sockets and timers stay real). */
function listed(port: number, want: typeof ONLY_X, directory: string): Promise<boolean> {
  vi.useFakeTimers({ toFake: ['Date'] });
  return waitForOpencodeV2ModelListed({ port, password: PASSWORD, directory }, want, Date.now());
}

const readCommands = (fake: Fake, directory?: string) =>
  fetchOpencodeV2LiveCommands({ port: fake.port, password: PASSWORD, directory });

describe('the worktree in OpenCode V2 GET queries (Issue #4754)', () => {
  it('reads the config of the worktree asked about from a server that ignores unknown parameters', async () => {
    const fake = await startFake('lenient');
    expect(await readConfig(fake, Y)).toEqual(configOf(Y));
  });

  it('finds a model listed only for the worktree asked about', async () => {
    const fake = await startFake('lenient');
    expect(await listed(fake.port, ONLY_Y, Y)).toBe(true);
  });

  it('is read by a server that answers 400 to a parameter it does not know', async () => {
    const fake = await startFake('strict');
    expect(await readConfig(fake, Y)).toEqual(configOf(Y));
    expect(await listed(fake.port, ONLY_Y, Y)).toBe(true);
    expect(fake.seen.map((s) => s.status)).toEqual([200, 200]);
  });

  describe.each([
    ['a space', '/srv/work tree'],
    ['Japanese', '/srv/作業木'],
    ['&', '/srv/a&b=c'],
    ['#', '/srv/a#b'],
    ['+', '/srv/a+b'],
    ['%', '/srv/100%/a%20b'],
  ])('a path holding %s', (_label, directory) => {
    it('reaches the server as it is, for the config', async () => {
      const fake = await startFake('lenient', { other: directory });
      expect(await readConfig(fake, directory)).toEqual(configOf(directory));
      expect(fake.seen[0].asked).toBe(directory);
    });

    it('reaches the server as it is, for the model list', async () => {
      const fake = await startFake('lenient', { other: directory });
      expect(await listed(fake.port, ONLY_Y, directory)).toBe(true);
      expect(fake.seen[0].asked).toBe(directory);
    });

    it('reaches the server as it is, for the commands and Skills', async () => {
      const fake = await startFake('lenient', { other: directory });
      const result = await readCommands(fake, directory);
      expect(result.ok && result.commands.map((c) => c.name).sort()).toEqual([
        'in-other-command',
        'in-other-skill',
      ]);
      expect(fake.seen.map((s) => s.asked)).toEqual([directory, directory]);
    });
  });

  it('sends a space as %20, not +', async () => {
    const directory = '/srv/work tree';
    const raw = 'location%5Bdirectory%5D=%2Fsrv%2Fwork%20tree';
    const fake = await startFake('lenient', { other: directory });
    await readConfig(fake, directory);
    await listed(fake.port, ONLY_Y, directory);
    await readCommands(fake, directory);
    expect(fake.seen.map((s) => s.rawQuery)).toEqual([raw, raw, raw, raw]);
  });

  it('does not list a model that only the default worktree has', async () => {
    const fake = await startFake('lenient');
    expect(await listed(fake.port, ONLY_X, Y)).toBe(false);
  });

  it('adds no parameter to the commands and Skills when there is no worktree', async () => {
    const fake = await startFake('lenient');
    expect((await readCommands(fake)).ok).toBe(true);
    expect(fake.seen.map((s) => s.rawQuery)).toEqual(['', '']);
  });

  describe.each(['unauthorized', 'broken-json', 'hang'] as const)('a server that fails: %s', (failure) => {
    // `hang` waits out the real timeouts.
    it('gives a null config and no listed model', async () => {
      // A hang costs a real timeout per request, so its first one ends the wait.
      const clockStepMs = failure === 'hang' ? PAST_DEADLINE_MS : 9_000;
      const fake = await startFake('lenient', { failure, clockStepMs });
      expect(await readConfig(fake, Y)).toBeNull();
      expect(await listed(fake.port, ONLY_Y, Y)).toBe(false);
      const asked = fake.seen.filter((s) => s.route === '/api/model');
      expect(asked).toHaveLength(failure === 'hang' ? 1 : 3);
    }, 20_000);
  });

  it('gives a null config and no listed model when nothing listens', async () => {
    const fake = await startFake('lenient');
    await fake.close();
    expect(await readConfig(fake, Y)).toBeNull();
    vi.useFakeTimers({ toFake: ['Date'] });
    const server = { port: fake.port, password: PASSWORD, directory: Y };
    expect(await waitForOpencodeV2ModelListed(server, ONLY_Y, Date.now() - PAST_DEADLINE_MS)).toBe(false);
  });

  it('keeps asking while the model is not listed and the 20 s have not passed', async () => {
    const fake = await startFake('lenient', { clockStepMs: 9_000 });
    expect(await listed(fake.port, ONLY_X, Y)).toBe(false);
    expect(fake.seen).toHaveLength(3);
  });

  it('reads the default worktree from a server that does not know `location`', async () => {
    const fake = await startFake('old');
    expect(await readConfig(fake, Y)).toEqual(configOf(X));
    expect(await listed(fake.port, ONLY_X, Y)).toBe(true);
  });

  it('builds the parameter in client.ts only, and never in the V1 form', () => {
    const files = [
      'src/lib/hooks/sources/opencode-v2/client.ts',
      'src/lib/hooks/sources/opencode-v2/commands.ts',
      'src/lib/cli-tools/opencode-v2-model.ts',
    ];
    const sources = files.map((file) => readFileSync(path.join(process.cwd(), file), 'utf8'));
    for (const source of sources) expect(source).not.toMatch(/[?&]directory=/);
    const builds = sources.map((source) => {
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
      return code.split('location[directory]').length - 1;
    });
    expect(builds).toEqual([1, 0, 0]);
  });
});
