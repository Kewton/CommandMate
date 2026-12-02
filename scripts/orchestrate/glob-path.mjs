/**
 * Scope globs as the scope gate reads them (src/lib/verification/scope-gate-glob.ts), for the
 * orchestrate scripts (Issue #4664 PR-2a: moved out of contract.mjs, plus `matchesPath`).
 *
 * - `**` as a whole segment crosses directories, zero of them too; `*` and `?` never cross `/`.
 * - `{a,b}` is alternation, nestable; unbalanced braces are literal.
 * - `[` and `]` are literal (`src/app/api/worktrees/[id]/…`).
 * - A pattern that matches a directory matches everything beneath it (`src/lib` = `src/lib/**`).
 *
 * A .mjs cannot import the TS matcher at run time; the table-contract test compares the two.
 */

export const MAX_BRACE_EXPANSIONS = 1024;

/**
 * `{a,b}` written out, nested too, or null past the limit. Unbalanced braces are literal,
 * as in the scope gate (src/lib/verification/scope-gate-glob.ts).
 */
export function expandBraces(pattern) {
  const done = [];
  const queue = [pattern];
  while (queue.length > 0) {
    const current = queue.pop();
    const open = current.indexOf('{');
    let depth = 0;
    let close = -1;
    const commas = [];
    for (let i = open; open !== -1 && i < current.length; i++) {
      if (current[i] === '{') depth += 1;
      else if (current[i] === '}' && --depth === 0) {
        close = i;
        break;
      } else if (current[i] === ',' && depth === 1) commas.push(i);
    }
    if (close === -1) {
      done.push(current);
    } else {
      const cuts = [open, ...commas, close];
      for (let i = 0; i < cuts.length - 1; i++) {
        queue.push(`${current.slice(0, open)}${current.slice(cuts[i] + 1, cuts[i + 1])}${current.slice(close + 1)}`);
      }
    }
    if (done.length + queue.length > MAX_BRACE_EXPANSIONS) return null;
  }
  return done;
}

export function hasBalancedBraces(pattern) {
  let depth = 0;
  for (const char of pattern) {
    if (char === '{') depth += 1;
    else if (char === '}' && --depth < 0) return false;
  }
  return depth === 0;
}

/** One path segment of a scope glob, with `*` and `?` as the scope gate reads them. */
export function segmentMatches(segment, name) {
  const source = segment.replace(/\*+|\?|[.+^${}()|[\]\\]/g, (token) => {
    if (token[0] === '*') return '[^/]*';
    return token === '?' ? '[^/]' : `\\${token}`;
  });
  return new RegExp(`^${source}$`).test(name);
}

const GLOBSTAR = /^\*{2,}$/;

/**
 * Whether the pattern `segments` (no braces) match the path `names`. `**` stands for zero or more
 * segments; a pattern used up before the path is a directory, which matches everything beneath it.
 */
function segmentsMatch(segments, names) {
  const seen = new Map();
  const at = (s, n) => {
    const key = `${s},${n}`;
    if (seen.has(key)) return seen.get(key);
    let result;
    if (s === segments.length) result = n > 0;
    else if (GLOBSTAR.test(segments[s])) result = at(s + 1, n) || (n < names.length && at(s, n + 1));
    else result = n < names.length && segmentMatches(segments[s], names[n]) && at(s + 1, n + 1);
    seen.set(key, result);
    return result;
  };
  return at(0, 0);
}

/**
 * Whether a repository-relative POSIX `file` is matched by the scope glob `pattern`. A pattern
 * too wide to write out matches nothing here (callers name their patterns; none is that wide).
 */
export function matchesPath(pattern, file) {
  const trimmed = pattern.replace(/\/+$/, '');
  const alternatives = hasBalancedBraces(trimmed) ? expandBraces(trimmed) : [trimmed];
  if (alternatives === null) return false;
  const names = file.split('/');
  return alternatives.some((alternative) => segmentsMatch(alternative.split('/'), names));
}
