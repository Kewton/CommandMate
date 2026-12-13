/**
 * #4559 PR-3b (design v4 §2.3, §3 (i)): the independent reading of the values to inject — the same rules as the
 * leader's `check-values-4559-pr3b.py`, a different way from the enumerator's. After a call site, within the same
 * function (12 lines at most), the lines that split the answer (`case` arms, `[ "$X" = <word> ]`, `= unknown:`) are read
 * for the ANSWER WORDS (missing, absent, gone, exists, corrupt, unknown, …) and errno literals; each word maps to the errno
 * that makes it. The values injected at a site are the union of the two readings.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Site } from './lock-bash-fault-enum-4559';

export const VALUE_FILES: Record<string, string> = {
  'verify-run.sh': '.claude/skills/cmate-verify/scripts/verify-run.sh',
  'machine-lock.sh': 'scripts/lib/machine-lock.sh',
  'run-lock.sh': 'scripts/uat/run-lock.sh',
  'lib.sh': 'scripts/agent-health/product/lib.sh',
};
/** an observer's answer word → the errno that makes it */
export const WORD_ERRNO: Record<string, string> = {
  missing: 'ENOENT',
  absent: 'ENOENT',
  gone: 'ESRCH',
  exists: 'EEXIST',
  corrupt: 'EINVAL',
  unknown: 'EIO',
  ownerless: 'ENOENT',
  EPERM: 'EPERM',
};

/** The errnos the answer at `site` is split by (read from the caller's lines after the call). */
export function independentValues(repo: string, sites: Site[], source: Partial<Record<string, string>> = {}): Map<string, string[]> {
  const src: Record<string, string[]> = {};
  for (const [f, rel] of Object.entries(VALUE_FILES)) src[f] = (source[rel] ?? fs.readFileSync(path.join(repo, rel), 'utf8')).split('\n');
  const out = new Map<string, string[]>();
  for (const s of sites) {
    const [f, ln] = s;
    const L = src[f];
    const got = new Set<string>();
    const i = ln - 1;
    for (let j = i; j < Math.min(i + 12, L.length); j++) {
      const t = L[j].trim();
      if (j > i && (L[j].startsWith('}') || /^\s*lock_(obs|test_obs|rmdir)_?[a-z_]* [a-z]/.test(L[j]))) break;
      for (const m of t.matchAll(/(?:^|[\s(|"=])([a-z]+|EPERM)(?:\)|\\b|[|*"])/g)) {
        const w = m[1];
        if (w in WORD_ERRNO && /(case|\[|\)|=)/.test(t)) got.add(WORD_ERRNO[w]);
      }
      for (const e of t.match(/\bE[A-Z]{2,}\b/g) ?? []) if (e !== 'EUNKNOWN') got.add(e);
    }
    out.set(s.join('|'), [...got].sort());
  }
  return out;
}
