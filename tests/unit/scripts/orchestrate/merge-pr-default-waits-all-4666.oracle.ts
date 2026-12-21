/**
 * The reference reading of "merge-pr waits for the whole CI by default" (Issue #4666).
 *
 * It does not import merge-pr.mjs: the check names come from .github/workflows/ci-pr.yml (each
 * job's `name`, once per combination of its matrix), and the rule is written out here as the
 * brief states it —
 *
 *   - a `fail` or `cancel` check: not merged (exit 1);
 *   - otherwise a check that is not `pass` / `skipping`, or a workflow check that has not
 *     registered: waited for, and not merged (exit 124 at --ci-timeout);
 *   - otherwise merged (exit 0), and the `ci` record says `last=all-pass`.
 *
 * How merge-pr was called (no flag / `--last`, alone / in the middle / at the end of a `--queue`)
 * does not change the answer: that is the point of #4666 (I1, I2, I5).
 */

import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

export type CheckState =
  | 'all-pass'
  | 'some-pending'
  | 'one-fail'
  | 'e2e-pending'
  | 'required-unregistered'
  | 'pass-and-skipping';

export interface PlainCheck {
  name: string;
  bucket: string;
}

/** What one row observes of the PR it is about. */
export interface MergeOutcome {
  merged: boolean;
  exit: number;
  /** The names in `(waiting for …)` when CI did not settle; [] otherwise. */
  waiting: string[];
  /** `last=` of the `ci` ok record: its value, `-` for a record without it, null for no record. */
  ciLast: string | null;
}

const WORKFLOW = path.resolve(__dirname, '../../../../.github/workflows/ci-pr.yml');

/** The check names ci-pr.yml registers, in the workflow's order. */
export function workflowCheckNames(): string[] {
  const workflow = parse(fs.readFileSync(WORKFLOW, 'utf-8'));
  const names: string[] = [];
  for (const [id, job] of Object.entries<{ name?: string; strategy?: { matrix?: Record<string, unknown[]> } }>(workflow.jobs)) {
    const matrix = job.strategy?.matrix ?? {};
    if ('include' in matrix || 'exclude' in matrix) throw new Error(`${id}: matrix include / exclude is not expanded here`);
    let expanded = [job.name ?? id];
    for (const [key, values] of Object.entries(matrix)) {
      expanded = expanded.flatMap((name) => values.map((value) => name.replaceAll(`\${{ matrix.${key} }}`, String(value))));
    }
    names.push(...expanded);
  }
  return names;
}

const E2E = ['E2E Tests (shard 1/3)', 'E2E Tests (shard 2/3)', 'E2E Tests (shard 3/3)', 'E2E Tests'];
const SOME_PENDING = ['Unit Tests (shard 2/12)', 'Integration Tests'];
const FAILING = 'Security Audit';
const UNREGISTERED = 'Route export guard';

/** The checks `gh pr checks` answers for a state: the whole workflow, changed only where the state says. */
export function checksOf(state: CheckState): PlainCheck[] {
  const all = workflowCheckNames();
  const bucket = (name: string): string => {
    if (state === 'some-pending' && SOME_PENDING.includes(name)) return 'pending';
    if (state === 'one-fail' && name === FAILING) return 'fail';
    if (state === 'e2e-pending' && E2E.includes(name)) return 'pending';
    if (state === 'pass-and-skipping' && E2E.includes(name)) return 'skipping';
    return 'pass';
  };
  return all.filter((name) => !(state === 'required-unregistered' && name === UNREGISTERED)).map((name) => ({ name, bucket: bucket(name) }));
}

/** The answer for a row. Only the check state decides it. */
export function defaultWaitsAllOracle(row: Record<string, unknown>): MergeOutcome {
  const checks = checksOf(row.checks as CheckState);
  if (checks.some((check) => check.bucket === 'fail' || check.bucket === 'cancel')) {
    return { merged: false, exit: 1, waiting: [], ciLast: null };
  }
  const unsettled = checks.filter((check) => check.bucket !== 'pass' && check.bucket !== 'skipping').map((check) => check.name);
  const unregistered = workflowCheckNames()
    .filter((name) => !checks.some((check) => check.name === name))
    .map((name) => `${name} (not registered)`);
  const waiting = [...unsettled, ...unregistered];
  if (waiting.length > 0) return { merged: false, exit: 124, waiting, ciLast: null };
  return { merged: true, exit: 0, waiting: [], ciLast: 'all-pass' };
}
