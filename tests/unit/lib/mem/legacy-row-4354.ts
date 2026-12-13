/**
 * A decision as a store before Issue #4354 PR1c held it (I6), made by a direct INSERT (re-instruction
 * 1, codex P2-4・P2-10): no destination, its condition as given (none, or an unmarked `at`), its
 * author's columns copied from an item that author wrote (`templateId`, any kind), so ownership,
 * incarnations and the branch are the ones a real write gave. Its own id, version 1, `open`, and the
 * columns' defaults and CHECKs are the database's — the INSERT goes through them as it is.
 */
import type Database from 'better-sqlite3';
import { randomUUID } from 'crypto';

export interface LegacyDecision {
  text: string;
  /** The stored JSON, or null (none). */
  closeWhen?: string | null;
  key?: string | null;
  fingerprint?: string | null;
  /** created_at / updated_at; the template's when omitted. */
  at?: number;
}

export function insertLegacyDecision(db: Database.Database, templateId: string, row: LegacyDecision): string {
  const columns = (db.prepare('PRAGMA table_info(mem_items)').all() as Array<{ name: string }>).map((column) => column.name);
  const id = randomUUID();
  const given: Record<string, unknown> = {
    id,
    kind: 'decision',
    state: 'open',
    text: row.text,
    close_when: row.closeWhen ?? null,
    promote_to: null,
    quote: null,
    quote_at: null,
    evidence: '[]',
    version: 1,
    closed_at: null,
    close_reason: null,
    close_note: null,
    idempotency_key: row.key ?? null,
    request_fingerprint: row.fingerprint ?? null,
    ...(row.at !== undefined ? { created_at: row.at, updated_at: row.at } : {}),
  };
  const select = columns.map((name) => (name in given ? `@${name}` : `"${name}"`)).join(', ');
  db.prepare(`INSERT INTO mem_items (${columns.map((name) => `"${name}"`).join(', ')}) SELECT ${select} FROM mem_items WHERE id = @template`).run({
    ...Object.fromEntries(Object.entries(given).filter(([name]) => columns.includes(name))),
    template: templateId,
  });
  return id;
}
