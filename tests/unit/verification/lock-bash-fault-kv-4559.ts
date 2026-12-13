/**
 * #4559 PR-3b (design v4 §2.8 kv): the TS key=value owner codec of run-lock.ts (`KV_CODEC`, the codec the sync JS core is
 * given for run-lock and supervisor.lock). It is not exported: its object literal is read out of run-lock.ts as it is and
 * compiled with esbuild, so a row runs the reader and the writer the TS runs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { transformSync } from 'esbuild';

export interface KvCodec {
  parse: (text: string) => Record<string, unknown>;
  format: (record: Record<string, unknown>) => string;
}

export function loadKvCodec(repo: string): KvCodec {
  const src = fs.readFileSync(path.join(repo, 'src/lib/agent-health/run-lock.ts'), 'utf8');
  const body = /\nconst KV_CODEC = (\{[\s\S]*?\n\});\n/.exec(src)?.[1];
  if (!body) throw new Error('KV_CODEC not found in run-lock.ts');
  const js = transformSync(`(${body})`, { loader: 'ts' }).code.trim().replace(/;$/, '');
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function('os', `return ${js};`)(os) as KvCodec;
}
