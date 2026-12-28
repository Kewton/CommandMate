/**
 * The `remote` session record (Issue #1937, R9. Design §6.3).
 *
 * The reader is the interesting half. `remote stop` acts on what this returns,
 * and §6.3-4 says it must do NOTHING when the record is missing or unusable —
 * because the alternative is aiming a Tailscale Serve teardown at configuration
 * the user created, which cannot be restored. So "unreadable" has to be a
 * `null` the caller cannot mistake for a partially-populated record, and every
 * field a teardown reads is validated rather than cast.
 *
 * @vitest-environment node
 */

import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync, statSync, writeFileSync, chmodSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { vi } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { basename } from 'path';

/** Issue #5020: which step of replacing the record fails. Null passes everything through. */
const recordFault = vi.hoisted(() => ({ step: null as 'write' | 'rename' | null }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const isRecord = (path: unknown): boolean =>
    typeof path === 'string' && basename(path).startsWith('remote.json');
  const failure = (): Error => Object.assign(new Error('EIO: fake failure'), { code: 'EIO' });
  const replaced = {
    ...actual,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      if (recordFault.step === 'write' && isRecord(args[0])) {
        // A write that fails half way: the file is there, and cut short.
        actual.writeFileSync(args[0], '{"schemaVersion": 1, "prov');
        throw failure();
      }
      return actual.writeFileSync(...args);
    }) as typeof actual.writeFileSync,
    renameSync: ((...args: Parameters<typeof actual.renameSync>) => {
      if (recordFault.step === 'rename' && isRecord(args[1])) throw failure();
      return actual.renameSync(...args);
    }) as typeof actual.renameSync,
  };
  return { ...replaced, default: replaced };
});

import {
  REMOTE_STATE_FILE_MODE,
  REMOTE_STATE_FILE_NAME,
  REMOTE_STATE_SCHEMA_VERSION,
  isRemoteState,
  readRemoteState,
  removeRemoteState,
  writeRemoteState,
  type RemoteState,
} from '../../../../src/cli/utils/remote-state';

const dir = mkdtempSync(join(tmpdir(), 'cm-remote-state-1937-'));
const statePath = join(dir, REMOTE_STATE_FILE_NAME);

function validState(overrides: Partial<RemoteState> = {}): RemoteState {
  return {
    schemaVersion: REMOTE_STATE_SCHEMA_VERSION,
    provider: 'cloudflare-quick',
    url: 'https://random-words.trycloudflare.com',
    startedAt: '2026-08-29T00:00:00.000Z',
    expiresAt: 1_800_000_000_000,
    pairing: { filePath: join(dir, 'remote-pairing.json'), expiresAt: 1_700_000_000_000 },
    handle: {
      provider: 'cloudflare-quick',
      url: 'https://random-words.trycloudflare.com',
      owned: { pid: 5150, revert: null },
      preexisting: null,
    },
    server: { pid: 4242, port: 3000 },
    ...overrides,
  };
}

describe('remote state file', () => {
  afterEach(() => {
    removeRemoteState(statePath);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips a session record', () => {
    const state = validState();
    writeRemoteState(state, statePath);

    expect(readRemoteState(statePath)).toEqual(state);
  });

  it('writes 0600, and repairs the mode of a file left readable', () => {
    // It names a public URL that reaches this machine. `writeFileSync`'s mode
    // only applies at creation, so an overwrite has to re-chmod.
    writeFileSync(statePath, '{}', { mode: 0o644 });
    chmodSync(statePath, 0o644);
    expect(statSync(statePath).mode & 0o777).toBe(0o644);

    writeRemoteState(validState(), statePath);

    expect(statSync(statePath).mode & 0o777).toBe(REMOTE_STATE_FILE_MODE);
    expect(REMOTE_STATE_FILE_MODE).toBe(0o600);
  });

  it('answers null for absent, unparseable and wrong-schema alike', () => {
    expect(readRemoteState(statePath)).toBeNull();

    writeFileSync(statePath, 'not json at all', { mode: 0o600 });
    expect(readRemoteState(statePath)).toBeNull();

    writeRemoteState({ ...validState(), schemaVersion: 99 }, statePath);
    expect(readRemoteState(statePath)).toBeNull();
  });

  it.each([
    ['provider', { provider: 'ngrok' }],
    ['url', { url: '' }],
    ['expiresAt', { expiresAt: Number.NaN }],
    ['pairing', { pairing: { filePath: '', expiresAt: 1 } }],
    ['server', { server: { pid: 'nope', port: 3000 } }],
    ['handle', { handle: { provider: 'cloudflare-quick', url: 'https://x' } }],
  ])('rejects a record with a bad %s', (_field, override) => {
    // Each of these is read by a teardown. Accepting one and acting on it is
    // worse than refusing the whole record and telling the user nothing is known.
    expect(isRemoteState({ ...validState(), ...override })).toBe(false);
  });

  it('accepts a handle whose preexisting snapshot has provider-specific shape', () => {
    // `preexisting` is `unknown` in the interface on purpose: how the snapshot
    // is taken is the Provider's business, and `planStop()` narrows it itself.
    expect(
      isRemoteState(
        validState({
          handle: {
            provider: 'tailscale-serve',
            url: 'https://host.ts.net',
            owned: { pid: null, revert: { 'https://host.ts.net': 'off' } },
            preexisting: { keys: ['https://other.ts.net'], raw: { anything: true } },
          },
        })
      )
    ).toBe(true);
  });

  it('removes idempotently', () => {
    writeRemoteState(validState(), statePath);
    removeRemoteState(statePath);
    expect(existsSync(statePath)).toBe(false);

    expect(() => removeRemoteState(statePath)).not.toThrow();
  });
});

describe('公開の途中の記録と、記録の置き換え（Issue #5020）', () => {
  const ownDir = mkdtempSync(join(tmpdir(), 'cm-remote-state-5020-'));
  const target = join(ownDir, 'remote.json');

  /** A record of a session still being opened, as it is found on disk. */
  function openingRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      ...validState(),
      opening: true,
      url: '',
      handle: {
        provider: 'cloudflare-quick',
        url: '',
        owned: { pid: 5150, revert: null },
        preexisting: null,
      },
      ...overrides,
    };
  }

  function handleWith(url: string, owned: Record<string, unknown>): Record<string, unknown> {
    return { provider: 'cloudflare-quick', url, owned, preexisting: null };
  }

  /** Write a record, and say what the attempt came to. */
  function tryWrite(state: RemoteState): string {
    try {
      writeRemoteState(state, target);
      return '書けた';
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  afterEach(() => {
    recordFault.step = null;
    for (const name of readdirSync(ownDir)) rmSync(join(ownDir, name), { force: true });
  });

  afterAll(() => {
    rmSync(ownDir, { recursive: true, force: true });
  });

  for (const [label, step] of [
    ['rename', 'rename'],
    ['書き', 'write'],
  ] as const) {
    it(`[先に赤] 置き換えの途中で${label}が失敗しても、前の記録が元の字のまま読め、一時ファイルが残らない`, () => {
      writeRemoteState(validState(), target);
      const before = readFileSync(target, 'utf8');

      recordFault.step = step;
      const attempt = tryWrite(validState({ url: 'https://another.trycloudflare.com' }));
      recordFault.step = null;

      expect({
        attempt,
        text: existsSync(target) ? readFileSync(target, 'utf8') : '記録なし',
        url: readRemoteState(target)?.url ?? '読めない',
        files: readdirSync(ownDir),
      }).toStrictEqual({
        attempt: 'EIO: fake failure',
        text: before,
        url: 'https://random-words.trycloudflare.com',
        files: ['remote.json'],
      });
    });
  }

  it('[対照] 記録を置き換えた後に在るのは、0600 の新しい記録だけ', () => {
    writeRemoteState(validState(), target);
    const attempt = tryWrite(validState({ url: 'https://another.trycloudflare.com' }));
    expect({
      attempt,
      url: readRemoteState(target)?.url,
      mode: statSync(target).mode & 0o777,
      files: readdirSync(ownDir),
    }).toStrictEqual({
      attempt: '書けた',
      url: 'https://another.trycloudflare.com',
      mode: 0o600,
      files: ['remote.json'],
    });
  });

  it('[先に赤] 閉じる物の在る途中の記録だけを、空の URL のまま受ける', () => {
    const verdicts = {
      '番号が在る': openingRecord(),
      '戻すキーが在る': openingRecord({
        provider: 'tailscale-serve',
        handle: {
          ...handleWith('', { pid: null, revert: { 'fake.ts.net:443/': 'http://127.0.0.1:39000' } }),
          provider: 'tailscale-serve',
        },
      }),
      '閉じる物が無い': openingRecord({ handle: handleWith('', { pid: null, revert: null }) }),
      '戻すキーが 0 個': openingRecord({ handle: handleWith('', { pid: null, revert: {} }) }),
      '途中の印が無いのに URL が空': (() => {
        const { opening: _opening, ...rest } = openingRecord();
        return rest;
      })(),
    };
    expect(
      Object.fromEntries(
        Object.entries(verdicts).map(([name, record]) => [name, isRemoteState(record)])
      )
    ).toStrictEqual({
      '番号が在る': true,
      '戻すキーが在る': true,
      '閉じる物が無い': false,
      '戻すキーが 0 個': false,
      '途中の印が無いのに URL が空': false,
    });
  });

  it('[先に赤] 途中の印は、無いか true の時だけ受ける', () => {
    const url = 'https://random-words.trycloudflare.com';
    const withMark = (opening: unknown): Record<string, unknown> => ({ ...validState(), url, opening });
    expect({
      無い: isRemoteState(validState()),
      true: isRemoteState(withMark(true)),
      false: isRemoteState(withMark(false)),
      字: isRemoteState(withMark('true')),
      null: isRemoteState(withMark(null)),
    }).toStrictEqual({ 無い: true, true: true, false: false, 字: false, null: false });
  });

  it('[先に赤] 途中の記録を書いて読み直すと、同じ中身で、印も残る', () => {
    const record: unknown = openingRecord();
    const attempt = tryWrite(record as RemoteState);
    const read: unknown = readRemoteState(target);
    expect({ attempt, read }).toStrictEqual({ attempt: '書けた', read: record });
  });

  it('[対照] 途中の印の無い古い記録を、そのままの中身で読む', () => {
    const { server, ...rest } = validState();
    const old = { ...rest, server: { pid: server.pid, port: server.port } };
    writeFileSync(target, `${JSON.stringify(old)}\n`, { mode: 0o600 });
    expect(readRemoteState(target)).toStrictEqual(old);
  });
});
