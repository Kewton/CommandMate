/**
 * `src/hooks/useAutoYes.ts` reaches no server-only module (Issue #3748).
 *
 * ## What happened
 *
 * `useAutoYes` runs in the client bundle (`worktrees/[id]/page.tsx` →
 * `WorktreeDetailRefactored` → `useWorktreeDetailController` → `useAutoYes`).
 * #3748 had it import the server's confirm-page predicate, which reaches
 * `detection/tools/frame` → `cli-patterns` → `logger` → `env` →
 * `db/db-path-resolver` → `fs`. Every unit test, lint and tsc passed; `next
 * build` failed with `Module not found: Can't resolve 'fs'`, and the local
 * verify gates do not run the build.
 *
 * ## The rule
 *
 * The files `useAutoYes.ts` reaches through value imports (relative and `@/`,
 * `import … from`, `export … from`, `import(…)`, `require(…)`; `import type`
 * is erased and not followed) include none of `src/lib/logger.ts`,
 * `src/lib/env.ts`, `src/lib/db/**`, and none of them names `fs` / `node:fs`.
 *
 * @vitest-environment node
 */

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, statSync } from 'fs';
import { dirname, join, relative, resolve } from 'path';
import { walkTree } from '@tests/helpers/tolerant-walk';

const REPO_ROOT = process.cwd();
const SRC = join(REPO_ROOT, 'src');

/** Value imports; `import type` / `export type` lines are skipped by the caller. */
const SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;
const TYPE_ONLY = /^\s*(?:import|export)\s+type\s/;

function resolveModule(fromFile: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith('@/')) base = join(SRC, specifier.slice(2));
  else if (specifier.startsWith('.')) base = resolve(dirname(fromFile), specifier);
  else return null; // a package: not ours to walk
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Each file statement whose specifier is spelled on one line or across a multi-line `{ … }`. */
function valueSpecifiers(source: string): string[] {
  const out: string[] = [];
  // Join a multi-line import onto one line so TYPE_ONLY sees its head.
  const statements = source.split(/;\s*\n|\n(?=\s*(?:import|export)\b)/);
  for (const statement of statements) {
    if (TYPE_ONLY.test(statement)) continue;
    for (const match of statement.matchAll(SPECIFIER)) out.push(match[1]);
  }
  return out;
}

interface Walk {
  files: Set<string>;
  bareFs: string[];
}

function walk(entry: string): Walk {
  const files = new Set<string>();
  const bareFs: string[] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (files.has(file)) continue;
    files.add(file);
    for (const specifier of valueSpecifiers(readFileSync(file, 'utf-8'))) {
      if (specifier === 'fs' || specifier === 'node:fs' || specifier.startsWith('fs/') || specifier.startsWith('node:fs/')) {
        bareFs.push(relative(REPO_ROOT, file));
        continue;
      }
      const next = resolveModule(file, specifier);
      if (next) queue.push(next);
    }
  }
  return { files, bareFs };
}

function serverOnly(files: Set<string>): string[] {
  return [...files]
    .map((f) => relative(REPO_ROOT, f))
    .filter(
      (f) => f === 'src/lib/logger.ts' || f === 'src/lib/env.ts' || f.startsWith('src/lib/db/'),
    )
    .sort();
}

describe('useAutoYes reaches no server-only module (Issue #3748)', () => {
  it('陽性対照: the walker finds logger → env → fs from the server confirm-page predicate', () => {
    const { files } = walk(join(SRC, 'lib/polling/auto-yes-confirm-page.ts'));
    expect(serverOnly(files)).toEqual(
      expect.arrayContaining(['src/lib/logger.ts', 'src/lib/env.ts']),
    );
    expect(walk(join(SRC, 'lib/db/db-path-resolver.ts')).bareFs).not.toEqual([]);
  });

  it('陽性対照: a type-only import is not followed, a mixed one is', () => {
    expect(valueSpecifiers("import type { A } from '@/lib/logger';\n")).toEqual([]);
    expect(valueSpecifiers("import {\n  type A,\n  b,\n} from '@/lib/logger';\n")).toEqual([
      '@/lib/logger',
    ]);
    expect(valueSpecifiers("export { x } from './a';\nconst m = await import('./b');\n")).toEqual([
      './a',
      './b',
    ]);
  });

  it('useAutoYes.ts and what it imports reach no logger / env / db / fs', () => {
    // Issue #3821: the hook answers nothing any more and imports nothing of
    // value, so the walk also starts at the client modules that carry Auto-Yes
    // on the browser side now — the answer panel's gate and the decision it
    // reads — and at the client-bundled module it used to import, to keep the
    // size check below from passing on an empty walk. The four reach 6 files
    // now, one more than that check asks for.
    const files = new Set<string>();
    const bareFs: string[] = [];
    for (const entry of [
      'hooks/useAutoYes.ts',
      'components/worktree/prompt-answer.ts',
      'types/auto-yes-decision.ts',
      'lib/polling/auto-yes-confirm-shape.ts',
    ]) {
      const walked = walk(join(SRC, entry));
      walked.files.forEach((f) => files.add(f));
      bareFs.push(...walked.bareFs);
    }
    expect(files.size).toBeGreaterThan(5);
    expect(serverOnly(files)).toEqual([]);
    expect(bareFs).toEqual([]);
  });
});

/**
 * Issue #3823: `auto-yes-resolver` reads the operator's setting through
 * `auto-yes-dialog-gate`, which reaches the logger, so neither may reach the
 * browser. Walked from every `'use client'` file of `src/`, not from the modules
 * this Issue knows.
 */
describe('no client file reaches the Auto-Yes resolver or its gate (Issue #3823)', () => {
  const RESOLVER = 'src/lib/polling/auto-yes-resolver.ts';
  const GATE = 'src/lib/polling/auto-yes-dialog-gate.ts';
  /** 392 when this was written; far fewer means the files were not found. */
  const MIN_CLIENT_FILES = 300;

  /** The directive, which may stand after the file's own comments. */
  const USE_CLIENT = /^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*['"]use client['"]/;

  /**
   * `source` without its comment lines: `valueSpecifiers` reads an
   * `import … from '…'` quoted in a comment as one. A line that goes on after the
   * comment's end is kept, and so is one that starts with `* as `, the second
   * line of an `import` broken there, so no import of the file's own is lost.
   */
  function withoutCommentLines(source: string): string {
    return source
      .split('\n')
      .filter((line) => !/^\s*(?:\/\/|(?:\/\*|\*(?!\/|\s*as\s))(?!.*\*\/\s*\S))/.test(line))
      .join('\n');
  }

  interface ClientWalk {
    clients: number;
    /** Repository-relative. */
    files: Set<string>;
    bareFs: string[];
  }

  /** The value imports of every client file, followed. `madeUp`: files that are not on disk, by path. */
  function walkFromClients(madeUp: Readonly<Record<string, string>> = {}): ClientWalk {
    const sources = new Map<string, string>();
    walkTree(SRC, (full, name, stat) => {
      if (stat.isFile() && /\.tsx?$/.test(name)) sources.set(full, readFileSync(full, 'utf-8'));
    });
    for (const [file, source] of Object.entries(madeUp)) sources.set(join(REPO_ROOT, file), source);

    const clients = [...sources].filter(([, source]) => USE_CLIENT.test(source)).map(([file]) => file);
    const files = new Set<string>();
    const bareFs: string[] = [];
    const queue = [...clients];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (files.has(file)) continue;
      files.add(file);
      const source = sources.get(file) ?? readFileSync(file, 'utf-8');
      for (const specifier of valueSpecifiers(withoutCommentLines(source))) {
        if (/^(?:node:)?fs(?:\/|$)/.test(specifier)) {
          bareFs.push(relative(REPO_ROOT, file));
          continue;
        }
        const next = resolveModule(file, specifier);
        if (next) queue.push(next);
      }
    }
    return { clients: clients.length, files: new Set([...files].map((f) => relative(REPO_ROOT, f))), bareFs };
  }

  const serverOnlyIn = (walked: ClientWalk): string[] =>
    serverOnly(new Set([...walked.files].map((f) => join(REPO_ROOT, f))));

  it('the resolver, the gate, logger / env / db and fs are reached from none of them', () => {
    const walked = walkFromClients();
    expect(walked.clients).toBeGreaterThanOrEqual(MIN_CLIENT_FILES);
    expect([RESOLVER, GATE].filter((file) => walked.files.has(file))).toEqual([]);
    expect(serverOnlyIn(walked)).toEqual([]);
    expect(walked.bareFs).toEqual([]);
  });

  it('陽性対照: both modules are where the check above looks for them', () => {
    expect([RESOLVER, GATE].filter((file) => !existsSync(join(REPO_ROOT, file)))).toEqual([]);
  });

  it.each([
    ['the resolver', RESOLVER, '@/lib/polling/auto-yes-resolver'],
    ['the gate', GATE, '@/lib/polling/auto-yes-dialog-gate'],
    ['the logger', 'src/lib/logger.ts', '@/lib/logger'],
  ])('陽性対照: a client file that imports %s is found', (_name, target, specifier) => {
    const walked = walkFromClients({
      'src/components/made-up-3823.tsx': `/**\n * A component.\n */\n\n'use client';\n\nimport { x } from '${specifier}';\n`,
    });
    expect(walked.files.has(target)).toBe(true);
    // Each of the three is the logger or leads to it and, through env, to `fs`.
    expect(serverOnlyIn(walked)).toContain('src/lib/logger.ts');
    expect(walked.bareFs).not.toEqual([]);
  });

  it('陽性対照: so is one that gets there through a file of its own', () => {
    const walked = walkFromClients({
      'src/components/made-up-3823.tsx': `'use client';\nexport { y } from '@/lib/polling/auto-yes-policy';\n`,
    });
    expect(walked.files.has(RESOLVER)).toBe(true);
  });

  it('陽性対照: an import under, after or beside a comment is read, one inside it is not', () => {
    const source = [
      '/**',
      " * import { a } from './in-a-block';",
      ' */',
      "import { b } from './under-a-block';",
      "// import { c } from './in-a-line';",
      "import { d } from './under-a-line';",
      "/* why */ import { e } from './beside';",
      '/*',
      " * why */ import { f } from './after-the-end';",
      'import',
      "  * as g from './namespace-on-its-own-line';",
      '',
    ].join('\n');
    expect(valueSpecifiers(withoutCommentLines(source))).toEqual([
      './under-a-block',
      './under-a-line',
      './beside',
      './after-the-end',
      './namespace-on-its-own-line',
    ]);
  });

  it('陽性対照: the directive is seen after comments, and not inside one', () => {
    const first = (source: string): boolean => USE_CLIENT.test(source);
    expect(first("'use client';\n")).toBe(true);
    expect(first('/**\n * A hook.\n */\n\n// eslint-disable-next-line\n"use client";\n')).toBe(true);
    expect(first("/**\n * 'use client' is not stated here.\n */\nexport const a = 1;\n")).toBe(false);
  });
});
