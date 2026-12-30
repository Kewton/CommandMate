/**
 * Issue #5002: `npm run db:init` runs before the server in build-and-start.sh,
 * so what the server refuses or copies first must reach it unchanged.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { migrations } from '@/lib/db/migrations';
import { CURRENT_SCHEMA_VERSION, runMigrations } from '@/lib/db/migrations/runner';

const ROOT = join(__dirname, '../../..');
let dir: string;

/** A database as the server leaves it at `version`. Rollback journal, so its bytes are all in one file. */
function databaseAt(version: number): string {
  const file = join(dir, `v${version}.sqlite`);
  const db = new Database(file);
  runMigrations(db, migrations.filter((migration) => migration.version <= version));
  db.close();
  return file;
}

function write(file: string, sql: string): string {
  const db = new Database(file);
  db.exec(sql);
  db.close();
  return file;
}

function dbInit(file: string): { status: number | null; out: string; err: string } {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [join(ROOT, 'node_modules/tsx/dist/cli.mjs'), join(ROOT, 'scripts/init-db.ts')],
    { cwd: ROOT, env: { ...process.env, CM_DB_PATH: file }, encoding: 'utf8', timeout: 30_000 }
  );
  return { status, out: stdout, err: stderr };
}

function namesIn(file: string): string[] {
  const db = new Database(file, { readonly: true });
  const rows = db.prepare('SELECT name FROM sqlite_master ORDER BY name').all() as Array<{ name: string }>;
  db.close();
  return rows.map(({ name }) => name);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'init-db-5002-'));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.stubEnv('CM_DB_SKIP_MIGRATION_BACKUP', '1');
});

afterAll(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('db:init は、サーバーが断る DB と移行の前の DB を変えない (Issue #5002)', () => {
  it('新しい版の DB は、サーバーと同じ理由と次の一手を出して 78 で終わり、1 バイトも変えない', () => {
    const file = join(dir, 'newer.sqlite');
    copyFileSync(databaseAt(CURRENT_SCHEMA_VERSION), file);
    write(file, `INSERT INTO schema_version VALUES (${CURRENT_SCHEMA_VERSION + 1}, 'future', 1)`);
    const before = readFileSync(file);

    const { status, out, err } = dbInit(file);

    expect(status).toBe(78);
    expect(err).toContain(`Reason: This database (schema v${CURRENT_SCHEMA_VERSION + 1}) was created by a newer version`);
    expect(err).toContain(`Database: ${file}`);
    expect(err).toContain('Next step: Run `commandmate update`');
    expect(out).not.toContain('initialized successfully');
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it.each([
    ['1 つ前の版', () => databaseAt(CURRENT_SCHEMA_VERSION - 1)],
    ['archived の列がまだ無い版', () => databaseAt(10)],
    ['版の表が無く、ほかの表が在る', () => write(join(dir, 'other.sqlite'), 'CREATE TABLE notes (text TEXT)')],
  ])('%s の DB は、サーバーに任せて 0 で終わり、1 バイトも変えない', (_name, make) => {
    const file = make();
    const before = readFileSync(file);

    const { status, out } = dbInit(file);

    expect(status).toBe(0);
    expect(out).toContain('The server updates it when it starts, after taking a copy.');
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('DB でないファイルは 78 で終わり、変えない', () => {
    const file = join(dir, 'text.sqlite');
    writeFileSync(file, 'not a database\n'.repeat(500));
    const before = readFileSync(file);

    const { status, err } = dbInit(file);

    expect(status).toBe(78);
    expect(err).toContain('SQLITE_NOTADB');
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('[対照] 無い DB は作り、今の版の DB は今までどおり索引を足す', () => {
    const fresh = join(dir, 'fresh.sqlite');
    expect(dbInit(fresh)).toMatchObject({ status: 0, err: '' });
    expect(existsSync(fresh)).toBe(true);
    expect(namesIn(fresh)).toEqual(expect.arrayContaining(['chat_messages', 'session_states', 'worktrees']));

    const current = databaseAt(CURRENT_SCHEMA_VERSION);
    expect(dbInit(current)).toMatchObject({ status: 0, err: '' });
    expect(namesIn(current)).toContain('idx_messages_worktree_time');
  });

  it('build-and-start.sh は、db:init が断ったら 1 で終わり、ビルドも起動もしない', () => {
    const project = join(dir, 'project');
    const bin = join(dir, 'bin');
    const calls = join(dir, 'npm-calls');
    mkdirSync(bin);
    cpSync(join(ROOT, 'scripts/lib'), join(project, 'scripts/lib'), { recursive: true });
    for (const name of ['build-and-start.sh', 'load-env.sh']) {
      copyFileSync(join(ROOT, 'scripts', name), join(project, 'scripts', name));
    }
    writeFileSync(join(bin, 'npm'), `#!/bin/bash\necho "$*" >> "${calls}"\n[ "$2" != db:init ] || exit 78\n`, { mode: 0o755 });

    const { status } = spawnSync('/bin/bash', [join(project, 'scripts/build-and-start.sh'), '--daemon'], {
      cwd: project,
      env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: dir, CM_PORT: '39517' } as unknown as NodeJS.ProcessEnv,
      timeout: 30_000,
    });

    expect({ status, calls: readFileSync(calls, 'utf8') }).toEqual({ status: 1, calls: 'run db:init\n' });
  });
});
