/**
 * The table check (step 7) as notes, outside the judge (Issue #4664 PR-2b α; r6.5 §1-1, r6.1 §2-2
 * `readTableNotes`).
 *
 * On a branch table-judge.mjs judgeFacts found ok with a table (not a waiver), precheck writes to its
 * log whether the table test calls the mouth and imports its oracle, whether the first own commit is
 * the table alone, whether later changes to the oracle's closure carry `table-change:`, and whether
 * every writer is named — table-contract.mjs `tableCheck`, PR-2a's step 7. Each note is ok / ng /
 * unknown (a reader that failed). A note never changes the verdict, the seal nor the record: it is
 * not part of the judging code (table-read.mjs and table-judge.mjs import nothing from here).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tableCheck } from './table-contract.mjs';

function defaultRun(command, args, { cwd } = {}) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.js', '.mjs', '.cjs', '/index.ts', '/index.js'];
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g;

/** The readers of tableCheck on `worktree` (its HEAD: precheck refuses a dirty tree). */
function readersOf(run, worktree) {
  const git = (args) => {
    const out = run('git', ['-C', worktree, ...args]);
    if (!out || out.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${String(out?.stderr ?? '').trim()}`);
    return String(out.stdout ?? '');
  };
  const readFile = (file) => {
    try {
      return fs.readFileSync(path.join(worktree, file), 'utf8');
    } catch (error) {
      if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return null;
      throw error;
    }
  };
  const listFiles = (under) => git(['ls-files', '-z', ...(under === '' || under === '.' ? [] : ['--', under])]).split('\0').filter(Boolean);
  const importsOf = (file) => {
    const text = readFile(file);
    if (text === null) throw new Error(`${file} is not in the working tree`);
    const found = [];
    for (const match of text.matchAll(SPECIFIER)) {
      const spec = match[1];
      const target = spec.startsWith('@tests/')
        ? `tests/${spec.slice('@tests/'.length)}`
        : spec.startsWith('.')
          ? path.posix.normalize(path.posix.join(path.posix.dirname(file), spec))
          : null;
      if (target === null) continue;
      const stem = target.replace(/\.(?:[cm]?js)$/, '');
      const hit = [target, stem].flatMap((base) => RESOLVE_SUFFIXES.map((suffix) => base + suffix)).find((candidate) => fs.existsSync(path.join(worktree, candidate)));
      if (hit && !found.includes(hit)) found.push(hit);
    }
    return found;
  };
  return { git, readFile, listFiles, importsOf };
}

/**
 * The notes of the table check for a judged branch, or [] when there is nothing to check (not ok,
 * a waiver, no table). Never throws: a reader that fails is the one note `table-check: unknown`.
 *
 * @param {{ run?: typeof defaultRun, worktree: string, facts: Record<string, any>,
 *   judged: { verdict: string, waived?: string } | null }} input
 * @returns {Array<{ code: string, state: 'ok' | 'ng' | 'unknown', details: string[] }>}
 */
export function readTableNotes({ run = defaultRun, worktree, facts, judged }) {
  const table = facts?.sidecar?.value?.table ?? null;
  const own = (facts?.history ?? []).filter((row) => row.length === 2);
  if (!judged || judged.verdict !== 'ok' || (judged.waived !== undefined && judged.waived !== null) || !table || own.length === 0) return [];
  try {
    const found = tableCheck(readersOf(run, worktree), table, own[0][0]);
    if (found.length === 0) return [{ code: 'table-check', state: 'ok', details: [] }];
    return found.map((reason) => ({ code: reason.code, state: 'ng', details: [reason.message] }));
  } catch (error) {
    return [{ code: 'table-check', state: 'unknown', details: [error instanceof Error ? error.message : String(error)] }];
  }
}
