/**
 * Issue #4673 (design v2 §2-1): the key's type module `src/types/send-operation-key.ts` — the agreed
 * shape (`SEND_OPERATION_KEY_PATTERN`, PM 11-29 Q1) is the instance creation key's (#4132,
 * `INSTANCE_CREATION_KEY_PATTERN`), and `newSendOperationKey()` makes a key of that shape, a new one
 * each time.
 *
 * The module does not exist before the fix, so it is imported by a path held in a variable (the
 * file stays type-checked, and fails at the import: red). The same import of an existing module is
 * the setup check that the variable path resolves through the `@/` alias.
 *
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { INSTANCE_CREATION_KEY_PATTERN } from '@/types/agent-roles';

interface SendOperationKeyModule {
  SEND_OPERATION_KEY_PATTERN: RegExp;
  newSendOperationKey: () => string;
}

const KEY_MODULE = '@/types/send-operation-key';
const loadKeyModule = async (): Promise<SendOperationKeyModule> =>
  (await import(/* @vite-ignore */ KEY_MODULE)) as SendOperationKeyModule;

describe('[#4673 §2-1] the send operation key type module', () => {
  it('(setup check) a module path in a variable resolves through @/ (one this file does not import)', async () => {
    const path = '@/config/session-starting-config';
    const loaded = (await import(/* @vite-ignore */ path)) as { SESSION_STARTING_GRACE_MS: number };
    expect(loaded.SESSION_STARTING_GRACE_MS).toBe(5_000);
  });

  it('SEND_OPERATION_KEY_PATTERN is the instance creation key\'s shape', async () => {
    const { SEND_OPERATION_KEY_PATTERN } = await loadKeyModule();
    expect(SEND_OPERATION_KEY_PATTERN.source).toBe(INSTANCE_CREATION_KEY_PATTERN.source);
    expect(SEND_OPERATION_KEY_PATTERN.flags).toBe(INSTANCE_CREATION_KEY_PATTERN.flags);
    expect(SEND_OPERATION_KEY_PATTERN.source).toBe('^[A-Za-z0-9_-]{16,128}$');
  });

  it('newSendOperationKey() makes a key of that shape, a new one each time', async () => {
    const { SEND_OPERATION_KEY_PATTERN, newSendOperationKey } = await loadKeyModule();
    const keys = Array.from({ length: 50 }, () => newSendOperationKey());
    for (const key of keys) expect(key).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('newSendOperationKey() is 16 random bytes: 32 lowercase hex characters', async () => {
    const { newSendOperationKey } = await loadKeyModule();
    for (let i = 0; i < 20; i += 1) expect(newSendOperationKey()).toMatch(/^[0-9a-f]{32}$/);
  });
});
