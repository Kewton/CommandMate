/**
 * Issue #5062: the E2E server must not read or write the real `~/.commandmate` state.
 * This catches a setting or a site added and forgotten; deliberate obfuscation is out of scope.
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

/** `join(<home>, '.commandmate', …)`, the name written out or held in a constant. */
function homeSites(text: string): number {
  const all = nodes(parse(text));
  const names = new Set(["'.commandmate'"]);
  for (const node of all) {
    if (ts.isVariableDeclaration(node) && node.initializer?.getText() === "'.commandmate'") names.add(node.name.getText());
  }
  return all.filter(
    (node) =>
      ts.isCallExpression(node) &&
      /home(dir)?(\(\))?$/i.test(node.arguments[0]?.getText() ?? '') &&
      names.has(node.arguments[1]?.getText() ?? '')
  ).length;
}

/** Red 1: a setting or a home `.commandmate` site that neither table knows. */
function unknownPlaces(sources: Record<string, string>, rows: readonly E2EStateRow[]): string[] {
  const known = new Set(rows.map((row) => row.name));
  const expected = new Map(HOME_COMMANDMATE_SITES.map(([file, count]) => [file, count]));
  const red: string[] = [];
  for (const [file, text] of Object.entries(sources)) {
    for (const [name] of text.matchAll(/\bCM_[A-Z0-9_]*_(DIR|FILE|PATH|ROOT)\b/g)) {
      if (!known.has(name)) red.push(`${file}: ${name} is not listed`);
    }
    const count = text.includes('.commandmate') ? homeSites(text) : 0;
    if (count !== (expected.get(file) ?? 0)) red.push(`${file}: ${count} home .commandmate site(s), listed ${expected.get(file) ?? 0}`);
  }
  return red;
}

/** Red 2: a value the E2E server needs that is missing or points at real state. */
function unsafeValues(env: Record<string, string>): string[] {
  const red = E2E_STATE_ROWS.filter((row) => !row.keep).flatMap(({ name }) => {
    const value = env[name];
    if (!value || !path.isAbsolute(value)) return [`${name} is not an absolute path`];
    const inside = path.relative(`${HOME}/.commandmate`, value);
    return inside === '..' || inside.startsWith(`..${path.sep}`) ? [] : [`${name} is under the real ~/.commandmate`];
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
    const keys = nodes(element).flatMap((n) => (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n) ? [n.name.getText()] : []));
    if (keys.includes('CM_READ_MODE')) red.push('CM_READ_MODE is set');
    if (index === at) return;
    for (const key of keys) if (listed.has(key)) red.push(`${key} is written outside the list`);
    if (index > at && ts.isSpreadAssignment(element) && keys.length === 0) red.push('an unreadable spread follows the list');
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
  });

  it('a value under ~/.commandmate, a missing one, or CM_READ_MODE', () => {
    expect(unsafeValues({ ...env, CM_FLOW_DIR: `${HOME}/.commandmate/flow` })).toEqual(['CM_FLOW_DIR is under the real ~/.commandmate']);
    expect(unsafeValues({ ...env, CM_FLOW_DIR: '' })).toEqual(['CM_FLOW_DIR is not an absolute path']);
    expect(unsafeValues({ ...env, CM_READ_MODE: 'off' })).toEqual(['CM_READ_MODE is set']);
  });
});
