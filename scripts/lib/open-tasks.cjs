/**
 * The tasks whose verification is not finished (Issue #5054), for scripts/check-open-tasks.sh.
 *
 *   node open-tasks.cjs db-path <checkout>
 *   node open-tasks.cjs judge <db> <none|using|unknown> <port> <why>
 *
 * The database is opened read-only. `judge` exits 0 to go on and 1 to stop.
 *
 * | what is there                                          | used / unknown | nobody uses it |
 * |--------------------------------------------------------|----------------|----------------|
 * | a running verification                                 | stop           | named, go on   |
 * | an open task with a baseline, not superseded           | stop           | named, go on   |
 * | a pending task without one, made in the last 60 s      | stop           | named, go on   |
 * | a failed / not_started task with one, not superseded   | one line       | one line       |
 * | anything else                                          | nothing        | nothing        |
 * | the database cannot be read                            | stop           | said, go on    |
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const TASK_STATUSES = ['pending', 'running', 'waiting_input', 'verifying', 'succeeded', 'failed', 'not_started', 'cancelled'];
const OPEN = ['pending', 'running', 'waiting_input', 'verifying'];
const FAILED = ['failed', 'not_started'];
const ENDED_RUNS = ['passed', 'failed', 'not_started', 'error', 'cancelled'];
const REGISTERING_MS = 60_000;

/** The server's order (src/lib/env.ts). */
function dbPath(root, env) {
  const named = env.CM_DB_PATH ?? env.MCBD_DB_PATH;
  return path.resolve(root, named || env.DATABASE_PATH || 'data/cm.db');
}

/** Titles and IDs come from the database: one line each. */
const clean = (text) => String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').slice(0, 80);

/** Whether env-snapshots/<task>.json is beside the path the server was given, or beside the file it links to. */
function baselines(file) {
  const names = new Set();
  for (const dir of new Set([file, fs.realpathSync(file)].map((one) => path.join(path.dirname(one), 'env-snapshots')))) {
    try {
      for (const name of fs.readdirSync(dir)) names.add(name);
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`基準の控えの置き場を読めません (${error.code}): ${dir}`);
    }
  }
  return (task) => names.has(`${task.id}.json`);
}

function read(file) {
  let db;
  try {
    const Database = require('better-sqlite3');
    db = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') throw new Error(`better-sqlite3 がありません（${error.code}）。npm install してから流し直してください`);
    // No code: `bindings` could not find the built part.
    if (error.code === 'ERR_DLOPEN_FAILED' || (!error.code && /Could not locate the bindings file/.test(error.message))) {
      throw new Error(
        `better-sqlite3 を読めません（無いか Node の版が違う: ${error.code ?? '部品がありません'}）。まずサーバーと同じ Node で流し直し、` +
          'それでもだめならサーバーを止めてから npm rebuild better-sqlite3'
      );
    }
    throw error;
  }
  try {
    return {
      tasks: db.prepare('SELECT rowid AS n, id, worktree_id, cli_tool_id, instance_id, title, status, created_at FROM tasks').all(),
      runs: db
        .prepare(`SELECT id, worktree_id, task_id, status FROM verification_runs WHERE status NOT IN (${ENDED_RUNS.map(() => '?').join(',')})`)
        .all(...ENDED_RUNS),
    };
  } finally {
    db.close();
  }
}

/** What stands in the way (`blockers`), what is only told (`failed`), and what could not be read. */
function classify({ tasks: allTasks, runs: allRuns }, hasBaseline, now) {
  const live = (row) => !String(row.worktree_id).startsWith('archived:');
  const tasks = allTasks.filter(live);
  const runs = allRuns.filter(live);
  // No instance is the primary one, whose ID is the tool's.
  const seat = (task) => JSON.stringify([task.worktree_id, task.cli_tool_id, task.instance_id ?? task.cli_tool_id]);
  const newer = (a, b) => a.created_at > b.created_at || (a.created_at === b.created_at && a.n > b.n);
  const superseded = (task) =>
    tasks.some((other) => seat(other) === seat(task) && newer(other, task) && other.status !== 'cancelled' && hasBaseline(other));
  const item = (task, what) => ({ token: task.id.slice(0, 8), id: task.id, worktree: task.worktree_id, what, title: task.title });

  const blockers = [];
  const failed = [];
  const unread = [];
  for (const run of runs) {
    if (run.status !== 'running') {
      unread.push(`知らない検証の状態です: ${clean(run.status)}`);
      continue;
    }
    const task = tasks.find((one) => one.id === run.task_id);
    blockers.push({
      token: `run:${run.id}`,
      worktree: run.worktree_id,
      what: run.task_id ? `走っている検証 (task ${String(run.task_id).slice(0, 8)})` : '走っている検証',
      title: task?.title,
    });
  }
  for (const task of tasks) {
    if (!TASK_STATUSES.includes(task.status)) unread.push(`知らない task の状態です: ${clean(task.status)}`);
    else if (OPEN.includes(task.status) && hasBaseline(task)) {
      if (!superseded(task)) blockers.push(item(task, task.status));
    } else if (task.status === 'pending' && now - task.created_at <= REGISTERING_MS) {
      blockers.push(item(task, 'pending（登録の途中）'));
    } else if (FAILED.includes(task.status) && hasBaseline(task) && !superseded(task)) {
      failed.push(item(task, task.status));
    }
  }
  return { blockers, failed, unread: [...new Set(unread)] };
}

const named = (one) => `${one.token}  作業木 ${clean(one.worktree)}  ${one.what}${one.title ? `  ${clean(one.title)}` : ''}`;

function judge(file, use, port, why, env, say) {
  const unknown = use === 'unknown' && why ? [why] : [];
  // Who has the database open, when no server on the port accounts for it.
  const holders = () => use === 'using' && why && say(`  ${why}`);
  let found = { blockers: [], failed: [], unread: [] };
  const missing = !fs.existsSync(file);
  if (!missing) {
    try {
      found = classify(read(file), baselines(file), Date.now());
      unknown.push(...found.unread);
    } catch (error) {
      unknown.push(`DB を読めません: ${clean(error.code ?? '')} ${String(error.message).replace(/\s+/g, ' ').slice(0, 300)}`);
    }
  }
  const { blockers, failed } = found;
  const note = () => {
    if (failed.length === 0) return;
    const list = failed.map((one) => `${one.token} (${clean(one.worktree)})`).join(', ');
    say(
      `NOTE: 検証が不合格で終わった task ${failed.length} 件: ${list}。` +
        '直した後に同じ基準で検証し直すと、env-clean が赤になり得ます。その予定が在れば進めないでください'
    );
  };
  const seen = () => say(`見た DB: ${file}`);
  const cancel = (items) => {
    const tasks = items.filter((one) => one.id);
    if (tasks.length === 0) return;
    say('捨てた task は外せます（この DB を使っているサーバーのポートで打ちます。認証が在れば token を付け、https なら https にします）:');
    for (const one of tasks) say(`  curl -X POST http://localhost:${port}/api/tasks/${clean(one.id)}/cancel`);
  };

  // Nobody uses the database: nothing is held up, so that a server that went down can be brought back.
  if (use === 'none') {
    if (unknown.length > 0) {
      for (const reason of unknown) say(`WARNING: 検証の終わっていない作業の有無を確かめられませんでした（${reason}）`);
    }
    if (blockers.length > 0) {
      say('NOTE: この DB を使っているサーバーは無いので進みます。検証の終わっていない作業:');
      for (const one of blockers) say(`  ${named(one)}`);
    }
    note();
    cancel(failed);
    if (missing) say(`DB のファイルが無いので task は無いと読みました: ${file}`);
    else if (unknown.length + blockers.length + failed.length > 0) seen();
    return 0;
  }

  const held = [...blockers.map((one) => one.token), ...(unknown.length > 0 ? ['unknown'] : [])];
  if (held.length === 0) {
    note();
    cancel(failed);
    if (failed.length > 0) {
      holders();
      seen();
    }
    return 0;
  }
  const given = new Set(String(env.CM_REBUILD_OVER_TASKS ?? '').split(',').map((token) => token.trim()));
  if (held.every((token) => given.has(token))) {
    for (const one of blockers) say(`WARNING: 検証の終わっていない作業を承知で進めます: ${named(one)}`);
    for (const reason of unknown) say(`WARNING: 確かめられないことを承知で進めます: unknown  ${reason}`);
    note();
    cancel(failed);
    holders();
    seen();
    return 0;
  }
  say(
    blockers.length > 0
      ? 'ERROR: サーバーを止めていません。検証の終わっていない作業があります（作り直すと、その検証の env-clean が不合格になります）:'
      : 'ERROR: サーバーを止めていません。検証の終わっていない作業の有無を確かめられません:'
  );
  for (const one of blockers) say(`  ${named(one)}`);
  for (const reason of unknown) say(`  unknown  確かめられません: ${reason}`);
  holders();
  note();
  say(`${blockers.length > 0 ? '検証が終わるのを待ってください。' : ''}承知で進める時は、同じ呼び出しに次の値を付けます:`);
  say(`  CM_REBUILD_OVER_TASKS=${held.join(',')}`);
  cancel([...blockers, ...failed]);
  seen();
  return 1;
}

function main([mode, ...args]) {
  if (mode === 'db-path') {
    process.stdout.write(`${dbPath(args[0], process.env)}\n`);
    return 0;
  }
  const [file, use, port, why] = args;
  return judge(file, use, port, why, process.env, (line) => process.stderr.write(`${line}\n`));
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { TASK_STATUSES, ENDED_RUNS };
