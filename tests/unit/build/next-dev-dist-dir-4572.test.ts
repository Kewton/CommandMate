/**
 * Issue #4572 (PR-1): the development server must use its own distDir so that
 * `npm run dev` and e2e never rewrite the production `.next`.
 *
 * @vitest-environment node
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import ts from 'typescript';
import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_EXPORT,
  PHASE_INFO,
  PHASE_PRODUCTION_BUILD,
  PHASE_PRODUCTION_SERVER,
  PHASE_TEST,
} from 'next/constants';
import { writeConfigurationDefaults } from 'next/dist/lib/typescript/writeConfigurationDefaults';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const NEXT_CONFIG_PATH = path.join(REPO_ROOT, 'next.config.js');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');
const TSCONFIG_PATH = path.join(REPO_ROOT, 'tsconfig.json');
const TSCONFIG_BUILD_PATH = path.join(REPO_ROOT, 'tsconfig.build.json');
const TSCONFIG_DEV_PATH = path.join(REPO_ROOT, 'tsconfig.dev.json');
const PLAYWRIGHT_CONFIG_PATH = path.join(REPO_ROOT, 'playwright.config.ts');

const requireRepo = createRequire(PACKAGE_JSON_PATH);

interface PackageJsonShape {
  version: string;
  scripts?: Record<string, string>;
  files?: string[];
}

const packageJson = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8')) as PackageJsonShape;

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'next-dev-dist-dir-4572-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type NextConfigShape = Record<string, unknown>;
type NextConfigFactory = (phase: string) => NextConfigShape;

function asConfigFactory(loaded: unknown, source: string): NextConfigFactory {
  if (typeof loaded !== 'function') {
    throw new Error(`${source} must export a phase function (got ${typeof loaded})`);
  }
  return loaded as NextConfigFactory;
}

function loadRepoNextConfigFactory(): NextConfigFactory {
  return asConfigFactory(requireRepo('./next.config.js'), 'next.config.js');
}

function loadConfigFactoryFrom(filePath: string): NextConfigFactory {
  return asConfigFactory(createRequire(filePath)(filePath), filePath);
}

const EXPECTED_HEADERS: unknown[] = [
  {
    source: '/:path*',
    headers: [
      { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'X-XSS-Protection', value: '1; mode=block' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
      {
        key: 'Content-Security-Policy',
        value:
          "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data:; font-src 'self' data:; connect-src 'self' data: ws: wss:; frame-src 'self' blob:; frame-ancestors 'self'",
      },
    ],
  },
  {
    source: '/api/:path*',
    headers: [{ key: 'Cache-Control', value: 'no-store' }],
  },
];

function legacyBuildConfig(): Record<string, unknown> {
  return {
    env: { NEXT_PUBLIC_APP_VERSION: packageJson.version },
    eslint: { ignoreDuringBuilds: true },
    experimental: { serverActions: { bodySizeLimit: '105mb' } },
    headers: EXPECTED_HEADERS,
    reactStrictMode: true,
    skipTrailingSlashRedirect: true,
    typescript: { tsconfigPath: 'tsconfig.build.json' },
    webpack: '<function>',
  };
}

async function normalizeNextConfig(config: NextConfigShape): Promise<Record<string, unknown>> {
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(config).sort()) {
    const value = config[key];
    if (key === 'headers' && typeof value === 'function') {
      normalized[key] = await (value as () => Promise<unknown>)();
    } else if (typeof value === 'function') {
      normalized[key] = '<function>';
    } else {
      normalized[key] = value;
    }
  }
  return normalized;
}

function legacyConfigViolations(normalized: Record<string, unknown>): string[] {
  const expected = legacyBuildConfig();
  const violations: string[] = [];
  const actualKeys = Object.keys(normalized).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (actualKeys.length !== expectedKeys.length) {
    violations.push(`expected ${expectedKeys.length} keys, got ${actualKeys.length}`);
  }
  for (const key of expectedKeys) {
    if (!(key in normalized)) violations.push(`missing key: ${key}`);
  }
  for (const key of actualKeys) {
    if (!(key in expected)) violations.push(`unexpected key: ${key}`);
  }
  if (!isDeepStrictEqual(normalized, expected)) {
    violations.push('config differs from the pre-change config');
  }
  return violations;
}

describe('Issue #4572 T1 (I1): the development phase uses .next-dev', () => {
  it('direct call of next.config.js for PHASE_DEVELOPMENT_SERVER sets distDir .next-dev', () => {
    const config = loadRepoNextConfigFactory()(PHASE_DEVELOPMENT_SERVER);
    expect(config.distDir).toBe('.next-dev');
    const typescript = config.typescript as { tsconfigPath?: unknown } | undefined;
    expect(typescript?.tsconfigPath).toBe('tsconfig.dev.json');
  });

  it('Next loadConfig(PHASE_DEVELOPMENT_SERVER, dir) reads the same values', async () => {
    const loader = requireRepo('next/dist/server/config') as {
      default: (
        phase: string,
        dir: string,
        options?: { silent?: boolean },
      ) => Promise<{ distDir: string; typescript?: { tsconfigPath?: string } }>;
    };
    const config = await loader.default(PHASE_DEVELOPMENT_SERVER, REPO_ROOT, { silent: true });
    expect(config.distDir).toBe('.next-dev');
    expect(config.typescript?.tsconfigPath).toBe('tsconfig.dev.json');
  }, 30_000);

  it('keeps distDir .next-dev when NODE_ENV=production is inherited', () => {
    const script = [
      `const loaded = require(${JSON.stringify(NEXT_CONFIG_PATH)});`,
      `const constants = require(${JSON.stringify(requireRepo.resolve('next/constants'))});`,
      `const config = typeof loaded === 'function' ? loaded(constants.PHASE_DEVELOPMENT_SERVER) : loaded;`,
      `process.stdout.write(String(config && config.distDir));`,
    ].join('\n');
    const output = execFileSync(process.execPath, ['-e', script], {
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_ENV: 'production' },
      encoding: 'utf8',
    });
    expect(output).toBe('.next-dev');
  });
});

const DEV_SCRIPT = 'NODE_ENV=development tsx server.ts';

function devScriptViolations(script: string | undefined): string[] {
  if (typeof script !== 'string') return ['package.json scripts.dev is missing'];
  if (script !== DEV_SCRIPT) {
    return [`scripts.dev must be exactly ${JSON.stringify(DEV_SCRIPT)} (got ${JSON.stringify(script)})`];
  }
  return [];
}

function runDevScriptWithFakeTsx(script: string): string | undefined {
  const dir = makeTempDir();
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir);
  const capturePath = path.join(dir, 'node-env.txt');
  const fakeTsxPath = path.join(binDir, 'tsx');
  fs.writeFileSync(
    fakeTsxPath,
    '#!/bin/sh\nprintf "%s" "$NODE_ENV" > "$CM_FAKE_TSX_CAPTURE"\n',
    { mode: 0o755 },
  );
  const result = spawnSync('/bin/sh', ['-c', script], {
    cwd: dir,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      CM_FAKE_TSX_CAPTURE: capturePath,
    },
    encoding: 'utf8',
  });
  expect(result.status, result.stderr).toBe(0);
  return fs.existsSync(capturePath) ? fs.readFileSync(capturePath, 'utf8') : undefined;
}

describe('Issue #4572 T2 (I1): npm run dev forces dev mode even when NODE_ENV=production is inherited', () => {
  it('package.json scripts.dev is exactly NODE_ENV=development tsx server.ts', () => {
    expect(devScriptViolations(packageJson.scripts?.dev)).toEqual([]);
    expect(packageJson.scripts?.dev).toBe(DEV_SCRIPT);
  });

  it('passes NODE_ENV=development to tsx when the parent has NODE_ENV=production', () => {
    const script = packageJson.scripts?.dev;
    expect(typeof script).toBe('string');
    expect(runDevScriptWithFakeTsx(script as string)).toBe('development');
  });

  it('control: a dev script without NODE_ENV=development leaks the inherited production env', () => {
    expect(devScriptViolations('tsx server.ts')).not.toEqual([]);
    expect(runDevScriptWithFakeTsx('tsx server.ts')).toBe('production');
  });
});

const NON_DEV_PHASES = [
  { label: 'build/lint (PHASE_PRODUCTION_BUILD)', phase: PHASE_PRODUCTION_BUILD },
  { label: 'production server (PHASE_PRODUCTION_SERVER)', phase: PHASE_PRODUCTION_SERVER },
  { label: 'export (PHASE_EXPORT)', phase: PHASE_EXPORT },
  { label: 'test (PHASE_TEST)', phase: PHASE_TEST },
  { label: 'info (PHASE_INFO)', phase: PHASE_INFO },
];

describe('Issue #4572 T3 (I3): build, production, export and lint keep the exact pre-change config', () => {
  it.each(NON_DEV_PHASES)('$label phase equals the pre-change config in full', async ({ phase }) => {
    const config = loadRepoNextConfigFactory()(phase);
    expect('distDir' in config).toBe(false);
    const normalized = await normalizeNextConfig(config);
    expect(legacyConfigViolations(normalized)).toEqual([]);
    expect(normalized).toEqual(legacyBuildConfig());
    expect(Object.keys(normalized).length).toBe(Object.keys(legacyBuildConfig()).length);
  });

  it('control: attaching distDir to every phase is rejected', async () => {
    const config = loadRepoNextConfigFactory()(PHASE_PRODUCTION_BUILD);
    const mutated = { ...config, distDir: '.next-dev' };
    const normalized = await normalizeNextConfig(mutated);
    expect('distDir' in mutated).toBe(true);
    expect(legacyConfigViolations(normalized)).not.toEqual([]);
  });

  it('control: passing a function to withNextIntl loses the config (webpack only)', async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, 'next.config.js');
    const pluginPath = requireRepo.resolve('next-intl/plugin');
    fs.writeFileSync(
      configPath,
      [
        `const createNextIntlPlugin = require(${JSON.stringify(pluginPath)});`,
        `const withNextIntl = createNextIntlPlugin('./src/i18n.ts');`,
        `const base = { env: { NEXT_PUBLIC_APP_VERSION: '0.0.0' }, tsconfig: {}, typescript: { tsconfigPath: 'tsconfig.build.json' }, async headers() { return []; } };`,
        `module.exports = (phase) => withNextIntl((p) => base);`,
      ].join('\n'),
    );
    const wrong = loadConfigFactoryFrom(configPath)(PHASE_PRODUCTION_BUILD);
    expect(Object.keys(wrong)).toEqual(['webpack']);
    expect(legacyConfigViolations(await normalizeNextConfig(wrong))).not.toEqual([]);
  });
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function differencePaths(a: unknown, b: unknown, prefix = ''): string[] {
  if (isDeepStrictEqual(a, b)) return [];
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    const differences: string[] = [];
    for (const key of keys) {
      const nextPrefix = prefix ? `${prefix}.${key}` : key;
      if (!(key in a) || !(key in b)) {
        differences.push(nextPrefix);
      } else {
        differences.push(...differencePaths(a[key], b[key], nextPrefix));
      }
    }
    return differences;
  }
  return [prefix || '<root>'];
}

describe('Issue #4572 T4 (I3): dev differs from build only in distDir and typescript.tsconfigPath', () => {
  it('lists exactly those two differences and keeps headers, env and bodySizeLimit', async () => {
    const factory = loadRepoNextConfigFactory();
    const dev = await normalizeNextConfig(factory(PHASE_DEVELOPMENT_SERVER));
    const build = await normalizeNextConfig(factory(PHASE_PRODUCTION_BUILD));

    expect(differencePaths(dev, build)).toEqual(['distDir', 'typescript.tsconfigPath']);
    expect(dev.headers).toEqual(EXPECTED_HEADERS);
    expect(dev.env).toEqual(build.env);
    const experimental = dev.experimental as
      | { serverActions?: { bodySizeLimit?: unknown } }
      | undefined;
    expect(experimental?.serverActions?.bodySizeLimit).toBe('105mb');
  });

  it('control: an extra env change is reported by the same difference function', async () => {
    const factory = loadRepoNextConfigFactory();
    const dev = await normalizeNextConfig(factory(PHASE_DEVELOPMENT_SERVER));
    const build = await normalizeNextConfig(factory(PHASE_PRODUCTION_BUILD));
    const mutated = {
      ...dev,
      env: { ...(dev.env as Record<string, unknown>), EXTRA: '1' },
    };
    expect(differencePaths(mutated, build)).toContain('env.EXTRA');
  });
});

function readRawConfig(configPath: string): Record<string, unknown> {
  const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
  if (error) {
    throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  }
  return config as Record<string, unknown>;
}

async function writeDefaultsOutcome(
  targetFileName: string,
  distDir: string,
): Promise<{ targetChanged: boolean; parentChanged: boolean }> {
  const dir = makeTempDir();
  const parentPath = path.join(dir, 'tsconfig.json');
  const targetPath = path.join(dir, targetFileName);
  fs.copyFileSync(TSCONFIG_PATH, parentPath);
  fs.copyFileSync(path.join(REPO_ROOT, targetFileName), targetPath);
  const beforeTarget = fs.readFileSync(targetPath);
  const beforeParent = fs.readFileSync(parentPath);

  await writeConfigurationDefaults(ts, targetPath, false, true, distDir, false);

  return {
    targetChanged: !fs.readFileSync(targetPath).equals(beforeTarget),
    parentChanged: !fs.readFileSync(parentPath).equals(beforeParent),
  };
}

describe('Issue #4572 T5 (I4): dev uses tsconfig.dev.json and does not rewrite tracked tsconfig files', () => {
  it('tsconfig.dev.json mirrors tsconfig.build.json with .next-dev/types', () => {
    const rawDev = readRawConfig(TSCONFIG_DEV_PATH);
    const rawBuild = readRawConfig(TSCONFIG_BUILD_PATH);
    expect(rawDev.extends).toBe(rawBuild.extends);
    expect(rawDev.exclude).toEqual(rawBuild.exclude);
    expect(rawDev.compilerOptions).toBeUndefined();
    const buildInclude = rawBuild.include as string[];
    const expectedInclude = buildInclude.map((entry) =>
      entry === '.next/types/**/*.ts' ? '.next-dev/types/**/*.ts' : entry,
    );
    expect(expectedInclude).toContain('.next-dev/types/**/*.ts');
    expect(rawDev.include).toEqual(expectedInclude);
  });

  it('writeConfigurationDefaults with dev values leaves tsconfig.dev.json and tsconfig.json byte-identical', async () => {
    const devConfig = loadRepoNextConfigFactory()(PHASE_DEVELOPMENT_SERVER);
    const outcome = await writeDefaultsOutcome('tsconfig.dev.json', String(devConfig.distDir));
    expect(outcome).toEqual({ targetChanged: false, parentChanged: false });
  }, 30_000);

  it('control: writeConfigurationDefaults rewrites tsconfig.build.json when given the dev distDir', async () => {
    const devConfig = loadRepoNextConfigFactory()(PHASE_DEVELOPMENT_SERVER);
    const outcome = await writeDefaultsOutcome('tsconfig.build.json', String(devConfig.distDir));
    expect(outcome.targetChanged).toBe(true);
  }, 30_000);
});

interface PlaywrightWebServer {
  command?: string;
  nodeEnv?: string;
}

function propertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function readStaticString(node: ts.Expression | undefined): string | undefined {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return undefined;
}

function readPlaywrightWebServer(sourceText: string): PlaywrightWebServer {
  const sourceFile = ts.createSourceFile(
    'playwright.config.ts',
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  let result: PlaywrightWebServer = {};

  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      propertyName(node.name) === 'webServer' &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const property of node.initializer.properties) {
        if (!ts.isPropertyAssignment(property)) continue;
        const name = propertyName(property.name);
        if (name === 'command') {
          result = { ...result, command: readStaticString(property.initializer) };
        }
        if (name === 'env' && ts.isObjectLiteralExpression(property.initializer)) {
          for (const envProperty of property.initializer.properties) {
            if (
              ts.isPropertyAssignment(envProperty) &&
              propertyName(envProperty.name) === 'NODE_ENV'
            ) {
              result = { ...result, nodeEnv: readStaticString(envProperty.initializer) };
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return result;
}

function playwrightWebServerViolations(webServer: PlaywrightWebServer): string[] {
  const violations: string[] = [];
  if (webServer.command !== 'npm run dev') {
    violations.push(
      `webServer.command must be "npm run dev" (got ${JSON.stringify(webServer.command)})`,
    );
  }
  if (webServer.nodeEnv !== 'development') {
    violations.push(
      `webServer.env.NODE_ENV must be "development" (got ${JSON.stringify(webServer.nodeEnv)})`,
    );
  }
  return violations;
}

describe('Issue #4572 T6 (acceptance 2): e2e keeps its dev server on NODE_ENV=development', () => {
  it('playwright.config.ts pins webServer.command and webServer.env.NODE_ENV', () => {
    const source = fs.readFileSync(PLAYWRIGHT_CONFIG_PATH, 'utf8');
    const webServer = readPlaywrightWebServer(source);
    expect(playwrightWebServerViolations(webServer)).toEqual([]);
    expect(webServer).toEqual({ command: 'npm run dev', nodeEnv: 'development' });
  });

  it('control: changing NODE_ENV to production in a copy fails the same check', () => {
    const source = fs.readFileSync(PLAYWRIGHT_CONFIG_PATH, 'utf8');
    const mutated = source.replace("NODE_ENV: 'development'", "NODE_ENV: 'production'");
    expect(mutated).not.toBe(source);
    expect(playwrightWebServerViolations(readPlaywrightWebServer(mutated))).not.toEqual([]);
  });
});

function isGitIgnored(target: string): boolean {
  const result = spawnSync('git', ['check-ignore', '-q', '--no-index', target], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(
      `git check-ignore failed for ${target}: status=${result.status} ${result.stderr}`,
    );
  }
  return result.status === 0;
}

function publishedFilesViolations(files: readonly string[]): string[] {
  return files.filter((entry) => entry.includes('.next-dev'));
}

describe('Issue #4572 T7: .next-dev is neither committed nor published', () => {
  it('git ignores .next-dev/x while .next/x stays ignored and a normal path is not', () => {
    expect(isGitIgnored('.next-dev/x')).toBe(true);
    expect(isGitIgnored('.next/x')).toBe(true);
    expect(isGitIgnored('src/index.ts')).toBe(false);
  });

  it('package.json files does not include .next-dev', () => {
    const files = packageJson.files ?? [];
    expect(publishedFilesViolations(files)).toEqual([]);
    expect(files).not.toContain('.next-dev/');
    expect(publishedFilesViolations(['.next/', '.next-dev/'])).not.toEqual([]);
  });
});
