/**
 * Issue #5002: `npm run db:init` runs before the server in build-and-start.sh,
 * so what the server refuses or copies first must reach it unchanged.
 */

import { spawn, spawnSync } from 'node:child_process';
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

/** The database and what stands beside it, as a power cut leaves them. */
function copyAs(name: string, from: string, beside: '-wal' | '-journal'): string {
  const file = join(dir, name);
  copyFileSync(from, file);
  copyFileSync(`${from}${beside}`, `${file}${beside}`);
  return file;
}

const COMMAND = [join(ROOT, 'node_modules/tsx/dist/cli.mjs'), join(ROOT, 'scripts/init-db.ts')];
const INDEX = 'idx_messages_worktree_time';

const LEFT_TO_SERVER =
  'The database already exists, so nothing was changed here. The server updates it when it starts, if it needs to.';
const UPDATE_CHECKOUT = 'In a git checkout, update the checkout instead: git pull && npm install, then run this again.';

/** Without the setting that beforeAll makes for this file's own migrations. */
function envFor(file: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CM_DB_PATH: file };
  delete env.CM_DB_SKIP_MIGRATION_BACKUP;
  return env;
}

/**
 * Run db:init while another connection holds the write lock, and let that one end with `sql`.
 * It ends a second after the line db:init prints right before its first look.
 */
async function dbInitUnderLock(file: string, begin: string, end: string): Promise<unknown> {
  const other = new Database(file);
  other.pragma('journal_mode = WAL');
  other.exec(`BEGIN IMMEDIATE; ${begin}`);
  const child = spawn(process.execPath, COMMAND, { cwd: ROOT, env: envFor(file) });
  let ending: NodeJS.Timeout | undefined;
  child.stdout.on('data', (text: Buffer) => {
    if (String(text).includes('Database path')) ending ??= setTimeout(() => other.exec(end), 1000);
  });
  const status = await new Promise((resolve) => child.on('close', resolve));
  other.close();
  return status;
}

function dbInit(file: string): { status: number | null; out: string; err: string } {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    COMMAND,
    { cwd: ROOT, env: envFor(file), encoding: 'utf8', timeout: 30_000 }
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

    expect(readFileSync(file).equals(before)).toBe(true);
    expect(status).toBe(78);
    expect(err).toContain(`Reason: This database (schema v${CURRENT_SCHEMA_VERSION + 1}) was created by a newer version`);
    expect(err).toContain(`Database: ${file}`);
    expect(err).toContain('Next step: Run `commandmate update`');
    expect(err.trimEnd().split('\n').at(-1)).toBe(UPDATE_CHECKOUT);
    expect(out).not.toContain('initialized successfully');
  });

  it.each([
    ['1 つ前の版', () => databaseAt(CURRENT_SCHEMA_VERSION - 1)],
    ['archived の列がまだ無い版', () => databaseAt(10)],
    ['版の表が無く、ほかの表が在る', () => write(join(dir, 'other.sqlite'), 'CREATE TABLE notes (text TEXT)')],
  ])('%s の DB は、サーバーに任せて 0 で終わり、1 バイトも変えない', (_name, make) => {
    const file = make();
    const before = readFileSync(file);

    const { status, out } = dbInit(file);

    expect(readFileSync(file).equals(before)).toBe(true);
    expect(status).toBe(0);
    expect(out).toContain(LEFT_TO_SERVER);
  });

  it('DB でないファイルは 78 で終わり、変えない', () => {
    const file = join(dir, 'text.sqlite');
    writeFileSync(file, 'not a database\n'.repeat(500));
    const before = readFileSync(file);

    const { status, err } = dbInit(file);

    expect(readFileSync(file).equals(before)).toBe(true);
    expect(status).toBe(78);
    expect(err).toContain('SQLITE_NOTADB');
    expect(err).not.toContain(UPDATE_CHECKOUT);
  });

  it('新しい版が -wal にだけ在る DB も断り、本体と -wal を 1 バイトも変えない', () => {
    const source = join(dir, 'wal-source.sqlite');
    copyFileSync(databaseAt(CURRENT_SCHEMA_VERSION), source);
    const writer = new Database(source);
    writer.pragma('journal_mode = WAL');
    writer.prepare('INSERT INTO schema_version VALUES (?, ?, 1)').run(CURRENT_SCHEMA_VERSION + 1, 'future');
    const file = copyAs('wal.sqlite', source, '-wal');
    writer.close();
    const before = [readFileSync(file), readFileSync(`${file}-wal`)];

    const { status } = dbInit(file);

    expect(readFileSync(file).equals(before[0])).toBe(true);
    expect(readFileSync(`${file}-wal`).equals(before[1])).toBe(true);
    expect(status).toBe(78);
  });

  it('書き込みの途中で切れた DB（-journal が残る）は、変えずにサーバーに任せ、サーバーの開き方で元に戻る', () => {
    const source = join(dir, 'journal-source.sqlite');
    copyFileSync(databaseAt(CURRENT_SCHEMA_VERSION), source);
    const writer = new Database(source);
    writer.pragma('cache_size = 1'); // Pages reach the file before the commit.
    writer.exec('BEGIN; CREATE TABLE half (text TEXT)');
    const insert = writer.prepare('INSERT INTO half VALUES (?)');
    for (let row = 0; row < 200; row += 1) insert.run('x'.repeat(1000));
    const file = copyAs('journal.sqlite', source, '-journal');
    writer.exec('ROLLBACK');
    writer.close();
    const before = [readFileSync(file), readFileSync(`${file}-journal`)];
    expect(() => namesIn(file)).toThrow(expect.objectContaining({ code: 'SQLITE_READONLY_ROLLBACK' }));

    const { status, out } = dbInit(file);

    expect(readFileSync(file).equals(before[0])).toBe(true);
    expect(readFileSync(`${file}-journal`).equals(before[1])).toBe(true);
    expect(status).toBe(0);
    expect(out).toContain(LEFT_TO_SERVER);
    const server = new Database(file);
    runMigrations(server, migrations);
    server.close();
    expect(namesIn(file)).not.toContain('half');
  });

  it('版を見た後、書く前に新しい版になった DB も断り、索引を足さない', async () => {
    const file = join(dir, 'race.sqlite');
    copyFileSync(databaseAt(CURRENT_SCHEMA_VERSION), file);
    // A commit that comes before the first look only makes this the plain newer case.
    const newer = `INSERT INTO schema_version VALUES (${CURRENT_SCHEMA_VERSION + 1}, 'future', 1)`;
    const status = await dbInitUnderLock(file, newer, 'COMMIT');

    expect(namesIn(file)).not.toContain(INDEX);
    expect(status).toBe(78);
  });

  it('[対照] 書きの錠を短く持たれた DB は、放されるのを待って 0 で終わる', async () => {
    const file = join(dir, 'lock.sqlite');
    copyFileSync(databaseAt(CURRENT_SCHEMA_VERSION), file);

    expect(await dbInitUnderLock(file, 'DELETE FROM schema_version', 'ROLLBACK')).toBe(0);
    expect(namesIn(file)).toContain(INDEX);
  });

  it('今の版で一部が壊れた DB は 78 で終わり、途中までの書き込みを残さない', () => {
    const file = join(dir, 'part-broken.sqlite');
    copyFileSync(databaseAt(CURRENT_SCHEMA_VERSION), file);
    write(file, 'DROP INDEX idx_worktrees_updated_at');
    const db = new Database(file, { readonly: true });
    const page = db.pragma('page_size', { simple: true }) as number;
    const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'chat_messages'").get() as {
      rootpage: number;
    };
    db.close();
    const before = readFileSync(file).fill(0x5a, (rootpage - 1) * page, rootpage * page);
    writeFileSync(file, before);

    const { status, err } = dbInit(file);

    expect(readFileSync(file).equals(before)).toBe(true);
    expect(status).toBe(78);
    expect(err).toContain('SQLITE_CORRUPT');
  });

  it('[対照] 無い DB は作り、今の版の DB は今までどおり索引を足す', () => {
    const fresh = join(dir, 'fresh.sqlite');
    expect(dbInit(fresh)).toMatchObject({ status: 0, err: '' });
    expect(existsSync(fresh)).toBe(true);
    expect(namesIn(fresh)).toEqual(expect.arrayContaining(['chat_messages', 'session_states', 'worktrees']));

    const current = databaseAt(CURRENT_SCHEMA_VERSION);
    expect(dbInit(current)).toMatchObject({ status: 0, err: '' });
    expect(namesIn(current)).toContain(INDEX);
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
