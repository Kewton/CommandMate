/**
 * Issue #4962 I4: the operation keys on a chat_messages row survive every read
 * mouth. The table is the 12 read mouths × the number of stored keys (none,
 * one, two); the expectation is in `./message-operation-keys-4962.oracle`
 * (which imports nothing from src/). Before the column and the reads are added,
 * every row fails in setup because `chat_messages.operation_keys` does not exist.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { defineTableTest } from '@tests/helpers/table-test';
import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree } from '@/lib/db';
import {
  findMessageByRequestId,
  findUnkeyedUserMessages,
  findUserMessageByOperationKey,
  getActiveMessageWithRowId,
  getLastMessage,
  getLastUserMessage,
  getLastUserMessageForInstance,
  getLatestOpenPromptMessage,
  getMessageById,
  getMessages,
  getMessagesAfterRowId,
  getMessagesByDateRange,
  markPendingPromptsAsAnswered,
} from '@/lib/db/chat-db';
import type { ChatMessage } from '@/types/models';
import {
  expectedObservation,
  KEYS_STATES,
  KEY_1,
  MOUTHS,
  storedKeys,
  type KeysState,
  type Mouth,
  type Observation,
} from './message-operation-keys-4962.oracle';

const PROMPT_DATA = JSON.stringify({
  type: 'yes_no',
  question: 'q',
  options: ['yes', 'no'],
  status: 'pending',
});

let db: Database.Database;

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
  upsertWorktree(db, {
    id: 'wt-1',
    name: 'wt-1',
    path: '/path/wt-1',
    repositoryPath: '/repo',
    repositoryName: 'Repo',
  });
});

afterEach(() => {
  db.close();
});

/** Insert the one seed row this table reads, as the read mouths need it. */
function seed(mouth: Mouth, keys: KeysState): void {
  const prompt = mouth === 'markPendingPromptsAsAnswered' || mouth === 'getLatestOpenPromptMessage';
  const stored = storedKeys(keys);
  db.prepare(
    `INSERT INTO chat_messages
       (id, worktree_id, role, content, timestamp, request_id, message_type, prompt_data,
        cli_tool_id, instance_id, archived, operation_keys)
     VALUES ('m-1', 'wt-1', ?, 'x', 5000, ?, ?, ?, 'claude', 'claude', 0, ?)`
  ).run(
    prompt ? 'assistant' : 'user',
    mouth === 'findMessageByRequestId' ? 'req-4962' : null,
    prompt ? 'prompt' : 'normal',
    prompt ? PROMPT_DATA : null,
    stored.length === 0 ? null : stored.join(' ')
  );
}

function observe(message: ChatMessage): Observation {
  return {
    hasField: 'operationKeys' in message,
    operationKeys:
      (message as ChatMessage & { operationKeys?: string[] }).operationKeys ?? null,
  };
}

function requireRow(message: ChatMessage | null, label: string): ChatMessage {
  if (!message || message.id !== 'm-1') throw new Error(`${label}: expected row m-1`);
  return message;
}

function exactlyOne(rows: ChatMessage[], label: string): ChatMessage {
  if (rows.length !== 1 || rows[0].id !== 'm-1') {
    throw new Error(`${label}: expected exactly one row m-1, got ${JSON.stringify(rows.map((row) => row.id))}`);
  }
  return rows[0];
}

function sameObservation(a: Observation, b: Observation, label: string): Observation {
  if (a.hasField !== b.hasField || JSON.stringify(a.operationKeys) !== JSON.stringify(b.operationKeys)) {
    throw new Error(`${label}: the two reads disagree: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
  }
  return a;
}

function run(row: Record<string, unknown>): Observation {
  const mouth = row.mouth as Mouth;
  const keys = row.keys as KeysState;
  seed(mouth, keys);
  switch (mouth) {
    case 'getMessages': {
      const a = observe(exactlyOne(getMessages(db, 'wt-1'), 'getMessages'));
      const b = observe(exactlyOne(getMessages(db, 'wt-1', { limitUnit: 'pairs' }), 'getMessages pairs'));
      return sameObservation(a, b, 'getMessages');
    }
    case 'getLastUserMessage':
      return observe(requireRow(getLastUserMessage(db, 'wt-1'), 'getLastUserMessage'));
    case 'findMessageByRequestId':
      return observe(requireRow(findMessageByRequestId(db, 'wt-1', 'req-4962'), 'findMessageByRequestId'));
    case 'findUserMessageByOperationKey': {
      const stored = storedKeys(keys);
      if (stored.length === 0) {
        // This mouth finds a row by its key: a row with no keys must not be found.
        const found = findUserMessageByOperationKey(db, 'wt-1', KEY_1);
        if (found) throw new Error(`findUserMessageByOperationKey: found ${found.id} by a key it does not have`);
        return { hasField: false, operationKeys: null };
      }
      const seen = stored.map((key) =>
        observe(requireRow(findUserMessageByOperationKey(db, 'wt-1', key), `findUserMessageByOperationKey ${key}`))
      );
      return seen.reduce((a, b) => sameObservation(a, b, 'findUserMessageByOperationKey'));
    }
    case 'findUnkeyedUserMessages':
      return observe(
        exactlyOne(
          findUnkeyedUserMessages(db, {
            worktreeId: 'wt-1',
            cliToolId: 'claude',
            instanceId: 'claude',
            fromMs: 0,
            toMs: 10000,
          }),
          'findUnkeyedUserMessages'
        )
      );
    case 'getLastMessage':
      return observe(requireRow(getLastMessage(db, 'wt-1'), 'getLastMessage'));
    case 'getMessagesByDateRange':
      return observe(
        exactlyOne(
          getMessagesByDateRange(db, { after: new Date(0), before: new Date(10000) }),
          'getMessagesByDateRange'
        )
      );
    case 'getMessageById':
      return observe(requireRow(getMessageById(db, 'm-1'), 'getMessageById'));
    case 'markPendingPromptsAsAnswered': {
      const seen: ChatMessage[] = [];
      markPendingPromptsAsAnswered(db, 'wt-1', 'claude', 'claude', (message) => {
        seen.push(message);
      });
      return observe(exactlyOne(seen, 'markPendingPromptsAsAnswered'));
    }
    case 'rowid': {
      const active = getActiveMessageWithRowId(db, 'm-1');
      if (!active || active.message.id !== 'm-1') {
        throw new Error('rowid: getActiveMessageWithRowId did not return m-1');
      }
      const a = observe(active.message);
      const b = observe(exactlyOne(getMessagesAfterRowId(db, 'wt-1', 0, 10).map((entry) => entry.message), 'getMessagesAfterRowId'));
      return sameObservation(a, b, 'rowid');
    }
    case 'getLastUserMessageForInstance':
      return observe(
        requireRow(getLastUserMessageForInstance(db, 'wt-1', 'claude', 'claude'), 'getLastUserMessageForInstance')
      );
    case 'getLatestOpenPromptMessage':
      return observe(
        requireRow(getLatestOpenPromptMessage(db, 'wt-1', 'claude', 'claude'), 'getLatestOpenPromptMessage')
      );
    default: {
      const unreachable: never = mouth;
      throw new Error(`unknown mouth: ${String(unreachable)}`);
    }
  }
}

defineTableTest<Observation>({
  name: '[#4962 I4] every chat_messages read mouth returns the stored operation keys in order',
  axes: {
    mouth: {
      values: MOUTHS,
      neutral: 'getMessages',
      alike: MOUTHS.filter((mouth) => mouth !== 'getMessages').map((value) => ({
        value,
        reason: 'every read mouth gives the same row the same keys (I4)',
      })),
    },
    keys: {
      values: KEYS_STATES,
      neutral: 'none',
    },
  },
  oracle: expectedObservation,
  run: (row) => run(row),
});

describe('[#4962 I4] the hand-written chat_messages column lists', () => {
  it('there are exactly 12 lines naming instance_id, archived, and every one names operation_keys', () => {
    const source = readFileSync(path.resolve(process.cwd(), 'src/lib/db/chat-db.ts'), 'utf8');
    const selecting = source
      .split('\n')
      .map((text, index) => ({ text, line: index + 1 }))
      .filter(({ text }) => text.includes('instance_id, archived'));
    expect(selecting).toHaveLength(12);
    const missing = selecting
      .filter(({ text }) => !text.includes('operation_keys'))
      .map(({ line }) => line);
    expect(missing).toEqual([]);
  });
});
