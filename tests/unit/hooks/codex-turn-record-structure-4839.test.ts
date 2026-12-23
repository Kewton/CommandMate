/**
 * Issue #4839 (PR-2a), acceptance 9e and 9f, read off the source: nobody reads the
 * record yet, and nothing of this feature writes to the database.
 *
 * PR-2b wires the readers; it replaces the first claim with the list of the files
 * that may import `turn-record`.
 *
 * @vitest-environment node
 */

import { readFileSync } from 'fs';
import { join, relative, sep } from 'path';
import ts from 'typescript';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { judgeCodexTurn, parseCodexTurnMarks } from '@/lib/hooks/sources/codex/turn-record';
import { walkTree } from '../../helpers/tolerant-walk';

const RECORD = 'src/lib/hooks/sources/codex/turn-record.ts';
const BINDING = 'src/lib/session/codex-turn-binding.ts';
const read = (file: string): string => readFileSync(join(process.cwd(), file), 'utf8');
/**
 * The text without its comments. Whole-line comments go first: one that says
 * `lib/tmux/**` would otherwise open a block that swallows the imports below it.
 */
const code = (text: string): string => text.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

/** Every `.ts` and `.tsx` file under `src/`, as a path from the repository's root. */
const files: string[] = [];
walkTree(join(process.cwd(), 'src'), (full, name, stat) => {
  if (stat.isFile() && /\.(ts|tsx)$/.test(name)) files.push(relative(process.cwd(), full).split(sep).join('/'));
});

/** Whether the text loads the module: `import`, `export … from`, `import()`, `require()`, read by the compiler. */
const loads = (text: string, module: string): boolean =>
  text.includes(module) &&
  ts
    .preProcessFile(text, true, true)
    .importedFiles.some(({ fileName }) => fileName.replace(/\.[cm]?[jt]s$/, '').split('/').pop() === module);

const naming = (module: string): string[] => files.filter((file) => loads(read(file), module)).sort();

describe('[#4839] the reading of imports itself', () => {
  const FROM = '@/lib/hooks/sources/codex/turn-record';
  it.each([
    [`import { a } from '${FROM}';`],
    [`import type { A } from "${FROM}";`],
    [`import '${FROM}.js';`],
    [`export * from './turn-record';`],
    [`const a = await import(\n  '${FROM}'\n);`],
    [`const a = require('${FROM}');`],
    [`const a = require('./turn-record.js');`],
  ])('sees %s', (text) => {
    expect(loads(text, 'turn-record')).toBe(true);
  });

  it.each([[`// import { a } from '${FROM}';`], [`/* require('${FROM}') */`], [`import { a } from './turn-recorder';`]])(
    'does not see %s',
    (text) => {
      expect(loads(text, 'turn-record')).toBe(false);
    }
  );

  // Both files have a line comment that names a `/**` glob above some of their imports.
  it.each(['src/lib/session/worktree-status-helper.ts', 'src/lib/session/cli-session.ts'])(
    'sees one between any two imports of %s',
    (file) => {
      const text = read(file);
      const starts = [...text.matchAll(/^import /gm)].map((match) => match.index);
      expect(starts.length).toBeGreaterThan(5);
      const missed = starts.filter(
        (at) => !loads(`${text.slice(0, at)}import { readCodexTurn } from '${FROM}';\n${text.slice(at)}`, 'turn-record')
      );
      expect(missed).toEqual([]);
      expect(code(text)).toContain(text.slice(starts[starts.length - 1]).split('\n', 1)[0]);
    }
  );
});

describe('[#4839 9f] who reads the record', () => {
  it('no file of src/ imports turn-record: not the status, the relay, the poller nor wait', () => {
    expect(files.length).toBeGreaterThan(500);
    expect(files).toContain(RECORD);
    expect(naming('turn-record')).toEqual([]);
  });

  it('the binding is reached only from the four places that write it', () => {
    expect(naming('codex-turn-binding')).toEqual([
      'src/app/api/worktrees/[id]/terminal/route.ts',
      'src/lib/hooks/agent-event-intake.ts',
      'src/lib/session/agent-session-lifecycle.ts',
      'src/lib/session/send-user-message.ts',
    ]);
  });

  it('and nobody resolves it yet', () => {
    expect(files.filter((file) => file !== BINDING && code(read(file)).includes('resolveCodexTurnBinding'))).toEqual([]);
  });
});

describe('[#4839 9e] the database is only read', () => {
  // `.exec(` is a regular expression's here; `db.exec(` is not.
  const WRITE = /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)\b|\.(prepare|run|transaction)\(|\bdb\w*\.exec\(/;

  it('neither new module holds SQL, and the binding takes one reader from the ledger', () => {
    expect(code(read(RECORD))).not.toMatch(WRITE);
    expect(code(read(BINDING))).not.toMatch(WRITE);
    expect(/import \{([^}]*)\} from '@\/lib\/db\/session-brief-db'/.exec(read(BINDING))?.[1].trim()).toBe('readBoundaryConversation');
    expect(/import \{([^}]*)\} from '@\/lib\/session\/session-boundary'/.exec(read(BINDING))?.[1].trim()).toBe('resolveBoundaryDatabase');
    expect(code(read(RECORD))).not.toMatch(/lib\/db\//);
  });

  it('that reader holds no SQL of its own: it reads the rows the ledger already lists', () => {
    const source = code(read('src/lib/db/session-brief-db.ts'));
    const start = source.indexOf('export function readBoundaryConversation');
    const body = source.slice(start, source.indexOf('\nexport ', start + 1));
    expect(start).toBeGreaterThan(-1);
    expect(body).toContain('listRetainedBoundaries(');
    expect(body).not.toMatch(/\bSELECT\b/);
    expect(body).not.toMatch(WRITE);
  });
});

describe('[#4839] the lines of a record are judged in one place', () => {
  type Handed = NonNullable<Parameters<typeof judgeCodexTurn>[0]>;
  type ListsIn<T> = { [K in keyof T]-?: T[K] extends readonly unknown[] ? K : never }[keyof T];
  type TurnOf<T> = T extends { turns: ReadonlyMap<string, infer Turn> } ? Turn : 'no table of turns';

  it('the judge is handed a table of turns, and no list of marks', () => {
    expectTypeOf<ListsIn<Handed>>().toEqualTypeOf<never>();
    expectTypeOf<keyof TurnOf<Handed>>().toEqualTypeOf<'startedAt' | 'ended' | 'settlesPrompt' | 'settlesBefore'>();
    const line = JSON.stringify({ timestamp: '2027-01-01T00:00:00Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'A' } });
    const table = parseCodexTurnMarks(`${line}\n`, true);
    expect(Object.values(table).filter((value) => Array.isArray(value))).toEqual([]);
    const open = { startedAt: null, ended: false, settlesPrompt: false, settlesBefore: null };
    expect(table).toMatchObject({ last: 'A', turns: new Map([['A', open]]) });
  });

  it('and reads neither a place, a kind nor a root id', () => {
    const source = code(read(RECORD));
    const start = source.indexOf('\nfunction judge(');
    expect(start).toBeGreaterThan(-1);
    expect(source.slice(start, source.indexOf('\n}', start))).not.toMatch(/\b(index|lastEnd|kind|rootTurnId|unreadable)\b/);
  });
});

describe('[#4839 N1] three answers', () => {
  it('the union has no "closed" and no "unknown", and no line of the code answers one', () => {
    const source = code(read(RECORD));
    const union = /export type CodexTurnAnswer =([^;]*);/.exec(source)?.[1] ?? '';
    expect([...union.matchAll(/'([^']*)'/g)].map((match) => match[1])).toEqual(['open', 'waiting', 'no_record']);
    expect(source).not.toMatch(/(['"`])(closed|unknown)\1/);
  });
});

describe('[#4839 B5, B15] what the record reader does not use', () => {
  it('no transcript path of a hook, no locator of the history, no log', () => {
    const source = code(read(RECORD));
    expect(source).not.toMatch(/transcript_path|locateCodexRollout|findCodexRolloutPath|createLogger|console\./);
  });
});
