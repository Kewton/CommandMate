/**
 * Issue #5062: the E2E server must not read or write the real `~/.commandmate` state.
 * This catches a setting or a site added and forgotten; deliberate obfuscation is out of scope.
 * Not seen: a constant imported from another file, a path function (`getConfigDir()`), or a second use of a constant in the same file.
 *
 * `playwright.config.ts` is read as a syntax tree, never imported (it mkdirs and runs git).
 *
 * @vitest-environment node
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { walkTree } from '@tests/helpers/tolerant-walk';
import { E2E_STATE_ROWS, HOME_COMMANDMATE_SITES, buildE2EStateEnv, type E2EStateRow } from '@tests/e2e/fixtures/e2e-state-env';

const ROOT = path.resolve(__dirname, '../../..');
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');
const HOME = '/home/someone';
const STATE = `${HOME}/.commandmate-e2e`;

const SOURCES: Record<string, string> = { 'server.ts': read('server.ts') };
walkTree(path.join(ROOT, 'src'), (full, name) => {
  if (/\.tsx?$/.test(name)) SOURCES[path.relative(ROOT, full)] = fs.readFileSync(full, 'utf8');
});

const parse = (text: string): ts.SourceFile => ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true);
const nodes = (root: ts.Node): ts.Node[] => {
  const found: ts.Node[] = [root];
  root.forEachChild((child) => void found.push(...nodes(child)));
  return found;
};

/** Literals naming a home `.commandmate`, in a file that can reach the home directory (`$HOME` in a script too). */
function countHomeSites(text: string): number {
  const all = nodes(parse(text));
  const home = all.some((n) => ts.isIdentifier(n) && /^(homedir|homeDir|home|HOME)$/.test(n.text));
  return all.filter((n) => {
    if (!ts.isStringLiteralLike(n) && !ts.isTemplateHead(n) && !ts.isTemplateMiddleOrTemplateTail(n)) return false;
    if (/\$\{?HOME\}?\/\.commandmate/.test(n.text)) return true;
    return home && !/\s/.test(n.text) && /(^|\/)\.commandmate(\/|$)/.test(n.text);
  }).length;
}

/** Parsed once per text: the row-by-row test asks once per row. */
const siteCounts = new Map<string, number>();
const homeSites = (text: string): number => siteCounts.get(text) ?? siteCounts.set(text, countHomeSites(text)).get(text)!;

/** Red 1: a setting or a home `.commandmate` site that neither table knows. */
function unknownPlaces(sources: Record<string, string>, rows: readonly E2EStateRow[]): string[] {
  const known = new Set(rows.map((row) => row.name));
  const expected = new Map(HOME_COMMANDMATE_SITES.map(([file, count]) => [file, count]));
  const red: string[] = [];
  for (const [file, text] of Object.entries(sources)) {
    for (const [name] of text.matchAll(/\b(CM_[A-Z0-9_]*_(DIR|FILE|PATH|ROOT)|(CODEX|COPILOT)_HOME)\b/g)) {
      if (!known.has(name)) red.push(`${file}: ${name} is not listed`);
    }
    const count = text.includes('.commandmate') ? homeSites(text) : 0;
    if (count !== (expected.get(file) ?? 0)) red.push(`${file}: ${count} home .commandmate site(s), listed ${expected.get(file) ?? 0}`);
  }
  return red;
}

const isUnder = (base: string, value: string): boolean => {
  const rest = path.relative(base, value);
  return rest !== '..' && !rest.startsWith(`..${path.sep}`);
};

/** Red 2: a value the E2E server needs that is missing, or neither under the state dir nor under tmp. */
function unsafeValues(env: Record<string, string>): string[] {
  const red = E2E_STATE_ROWS.filter((row) => !row.keep).flatMap(({ name }) => {
    const value = env[name];
    if (!value || !path.isAbsolute(value)) return [`${name} is not an absolute path`];
    if (isUnder(`${HOME}/.commandmate`, value)) return [`${name} is under the real ~/.commandmate`];
    return isUnder(STATE, value) || isUnder('/tmp', value) ? [] : [`${name} is outside the E2E state dir and tmp`];
  });
  return 'CM_READ_MODE' in env ? [...red, 'CM_READ_MODE is set'] : red;
}

/** Red 3: `webServer.env` does not spread the built env, or changes it afterwards. */
function configFaults(text: string): string[] {
  const all = nodes(parse(text));
  const initializer = (name: string): string =>
    all.find((n): n is ts.VariableDeclaration => ts.isVariableDeclaration(n) && n.name.getText() === name)?.initializer?.getText() ?? '';
  const red: string[] = [];
  if (initializer('E2E_STATE_DIR') !== "path.join(os.homedir(), '.commandmate-e2e')") red.push('E2E_STATE_DIR moved');
  if (initializer('E2E_STATE_ENV') !== 'buildE2EStateEnv(E2E_STATE_DIR, os.tmpdir())') red.push('E2E_STATE_ENV is not built from the list');
  const property = (from: ts.Node[], name: string) =>
    from.find((n): n is ts.PropertyAssignment => ts.isPropertyAssignment(n) && n.name.getText() === name);
  const server = property(all, 'webServer');
  const env = server && property(nodes(server), 'env');
  if (!env || !ts.isObjectLiteralExpression(env.initializer)) return [...red, 'no webServer.env'];
  const elements = env.initializer.properties;
  const at = elements.findIndex((e) => ts.isSpreadAssignment(e) && e.expression.getText() === 'E2E_STATE_ENV');
  if (at < 0) red.push('E2E_STATE_ENV is not spread');
  const listed = new Set(E2E_STATE_ROWS.map((row) => row.name));
  elements.forEach((element, index) => {
    const inner = nodes(element);
    const keys = inner.flatMap((n) =>
      ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n) ? [ts.isStringLiteral(n.name) ? n.name.text : n.name.getText()] : []
    );
    if (keys.includes('CM_READ_MODE')) red.push('CM_READ_MODE is set');
    if (index === at) return;
    for (const key of keys) if (listed.has(key)) red.push(`${key} is written outside the list`);
    const opaque = keys.length === 0 || inner.slice(1).some(ts.isSpreadAssignment);
    if (index > at && ts.isSpreadAssignment(element) && opaque) red.push('an unreadable spread follows the list');
  });
  return red;
}

/** Red 3 too: the UAT and Vitest columns say what those two really do. */
function columnFaults(runServer: string, setup: string): string[] {
  const line = runServer.replace(/\\\n\s*/g, ' ').split('\n').find((l) => l.includes('env -i') && l.includes('$SERVER_ENTRY')) ?? '';
  return E2E_STATE_ROWS.flatMap((row) => [
    ...(new RegExp(`\\s${row.name}=`).test(line) === row.uat ? [] : [`${row.name}: uat`]),
    ...(new RegExp(`^(?!\\s*(//|\\*)).*\\benv\\.${row.name} = |^delete process\\.env\\.${row.name};|env\\[${row.name.slice(3)}_ENV\\] = `, 'm').test(setup) === row.vitest ? [] : [`${row.name}: vitest`]),
  ]);
}

const CONFIG = read('playwright.config.ts');
const SPREAD = '...E2E_STATE_ENV,';

describe('Issue #5062: the E2E server state is moved away from the real one', () => {
  it('knows every place setting and every home .commandmate site', () => {
    expect(unknownPlaces(SOURCES, E2E_STATE_ROWS)).toEqual([]);
    expect(E2E_STATE_ROWS.filter((row) => !row.e2e !== !!row.keep)).toEqual([]);
  });

  it('builds a value outside ~/.commandmate for every setting it moves', () => {
    expect(unsafeValues(buildE2EStateEnv(STATE, '/tmp'))).toEqual([]);
  });

  it('is spread into webServer.env, and matches UAT and Vitest', () => {
    expect(configFaults(CONFIG)).toEqual([]);
    expect(columnFaults(read('scripts/uat/run-server.sh'), read('tests/setup.ts') + read('tests/helpers/test-db-isolation.ts'))).toEqual([]);
  });
});

describe('Issue #5062: each forgotten step is red', () => {
  const env = buildE2EStateEnv(STATE, '/tmp');
  const added = (text: string) => unknownPlaces({ ...SOURCES, 'src/lib/added.ts': text }, E2E_STATE_ROWS);

  it('a row taken out of the list', () => {
    const rows = E2E_STATE_ROWS.filter((row) => row.name !== 'CM_OPENCODE_V2_DIR');
    expect(unknownPlaces(SOURCES, rows).join()).toContain('CM_OPENCODE_V2_DIR is not listed');
  });

  it('any single row taken out of the list', () => {
    const silent = E2E_STATE_ROWS.filter((row) => unknownPlaces(SOURCES, E2E_STATE_ROWS.filter((r) => r !== row)).length === 0);
    expect(silent.map((row) => row.name)).toEqual([]);
  });

  it('every way of writing the home .commandmate', () => {
    for (const text of [
      "join(homedir(), '.commandmate/new.json');",
      '`${homedir()}/.commandmate/new.json`;',
      "const script = 'cat \"$HOME/.commandmate/new\"';", "const braced = 'cat \"${HOME}/.commandmate/new\"';",
      "join(process.env.HOME ?? '', '.commandmate', 'new');", "(home: string) => join(home, '.commandmate');",
    ]) {
      expect(added(text), text).toHaveLength(1);
    }
  });

  it('a setting, or a home site, nobody listed', () => {
    expect(added('process.env.CM_NEW_STATE_DIR;')).toEqual(['src/lib/added.ts: CM_NEW_STATE_DIR is not listed']);
    expect(added("join(homedir(), '.commandmate', 'new');")).toHaveLength(1);
    const file = 'src/lib/session/opencode-session-store.ts';
    const second = `${SOURCES[file]}\njoin(homedir(), '.commandmate', 'second');`;
    expect(unknownPlaces({ ...SOURCES, [file]: second }, E2E_STATE_ROWS)).toHaveLength(1);
  });

  it('the spread removed, or overwritten after it', () => {
    expect(CONFIG).toContain(SPREAD);
    expect(configFaults(CONFIG.replace(SPREAD, ''))).toContain('E2E_STATE_ENV is not spread');
    expect(configFaults(CONFIG.replace(SPREAD, `${SPREAD} CM_LOG_DIR: 'x',`))).toEqual(['CM_LOG_DIR is written outside the list']);
    expect(configFaults(CONFIG.replace(SPREAD, `${SPREAD} ...process.env,`))).toEqual(['an unreadable spread follows the list']);
    const nested = CONFIG.replace(SPREAD, `${SPREAD} ...{ A: '1', ...process.env },`);
    expect(configFaults(nested)).toEqual(['an unreadable spread follows the list']);
    const quoted = CONFIG.replace(SPREAD, `${SPREAD} 'CM_LOG_DIR': 'x', 'CM_READ_MODE': 'off',`);
    expect(configFaults(quoted)).toEqual(['CM_LOG_DIR is written outside the list', 'CM_READ_MODE is set']);
    expect(Object.isFrozen(env)).toBe(true);
  });

  it('a value under ~/.commandmate, a missing one, or CM_READ_MODE', () => {
    expect(unsafeValues({ ...env, CM_FLOW_DIR: `${HOME}/.commandmate/flow` })).toEqual(['CM_FLOW_DIR is under the real ~/.commandmate']);
    expect(unsafeValues({ ...env, CM_FLOW_DIR: '' })).toEqual(['CM_FLOW_DIR is not an absolute path']);
    expect(unsafeValues({ ...env, CM_READ_MODE: 'off' })).toEqual(['CM_READ_MODE is set']);
    expect(unsafeValues({ ...env, CODEX_HOME: `${HOME}/.codex` })).toEqual(['CODEX_HOME is outside the E2E state dir and tmp']);
  });
});
