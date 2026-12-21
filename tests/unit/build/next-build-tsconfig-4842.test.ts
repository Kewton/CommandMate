/**
 * Issue #4842: `next build` type-checks only product code via tsconfig.build.json,
 * while the CI Type Check keeps the root tsconfig.json scope.
 * 範囲はうっかりの変更。意図的な難読化（引用符で包んだ echo など）は範囲外
 *
 * @vitest-environment node
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { PHASE_PRODUCTION_BUILD } from 'next/constants';
import { writeConfigurationDefaults } from 'next/dist/lib/typescript/writeConfigurationDefaults';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const TSCONFIG_PATH = path.join(REPO_ROOT, 'tsconfig.json');
const BUILD_TSCONFIG_PATH = path.join(REPO_ROOT, 'tsconfig.build.json');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');

const requireRepo = createRequire(PACKAGE_JSON_PATH);

interface NextConfigWithTypescript {
  distDir?: unknown;
  typescript?: { tsconfigPath?: unknown; ignoreBuildErrors?: unknown };
}

function repoNextConfig(): NextConfigWithTypescript {
  const loadConfig = requireRepo('./next.config.js') as (
    phase: string,
  ) => NextConfigWithTypescript;
  return loadConfig(PHASE_PRODUCTION_BUILD);
}

function nextConfigViolations(config: NextConfigWithTypescript): string[] {
  const violations: string[] = [];
  if ('distDir' in config) {
    violations.push('next.config.js must not set distDir');
  }
  if (config.typescript?.tsconfigPath !== 'tsconfig.build.json') {
    violations.push('typescript.tsconfigPath must be "tsconfig.build.json"');
  }
  const ignoreBuildErrors = config.typescript?.ignoreBuildErrors;
  if (ignoreBuildErrors !== undefined && ignoreBuildErrors !== false) {
    violations.push('typescript.ignoreBuildErrors must be absent or false');
  }
  return violations;
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'next-build-tsconfig-4842-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function readRawConfig(configPath: string): Record<string, unknown> {
  const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
  if (error) {
    throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  }
  return config as Record<string, unknown>;
}

function parseConfig(configPath: string): ts.ParsedCommandLine {
  return ts.parseJsonConfigFileContent(
    readRawConfig(configPath),
    ts.sys,
    path.dirname(configPath),
  );
}

function normalizedRelative(baseDir: string, fileName: string): string {
  return path.relative(baseDir, fileName).split(path.sep).join('/');
}

function listProgramFiles(configPath: string, baseDir: string = REPO_ROOT): string[] {
  const parsed = parseConfig(configPath);
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
  return program
    .getSourceFiles()
    .map((sourceFile) => normalizedRelative(baseDir, fs.realpathSync(sourceFile.fileName)))
    .sort();
}

let cachedBuildFiles: string[] | undefined;
function buildProgramFiles(): string[] {
  if (cachedBuildFiles === undefined) {
    cachedBuildFiles = listProgramFiles(BUILD_TSCONFIG_PATH);
  }
  return cachedBuildFiles;
}

let cachedGitSrcFiles: string[] | undefined;
function gitTrackedSrcFiles(): string[] {
  if (cachedGitSrcFiles === undefined) {
    const output = execFileSync('git', ['ls-files', ':(glob)src/**/*.ts', ':(glob)src/**/*.tsx'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    cachedGitSrcFiles = output
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((file) => file.split(path.sep).join('/'));
  }
  return cachedGitSrcFiles;
}

function missingFrom(files: string[], expected: string[]): string[] {
  const present = new Set(files);
  return expected.filter((file) => !present.has(file));
}

function productExpectedFiles(): string[] {
  return [...gitTrackedSrcFiles(), 'server.ts'];
}

function rootFileViolations(rootFiles: string[]): string[] {
  return rootFiles.filter((file) => {
    if (file === 'next-env.d.ts' || file === 'server.ts') return false;
    return !file.startsWith('src/') && !file.startsWith('.next/types/');
  });
}

function writeTempBuildConfig(
  dir: string,
  mutate: (raw: Record<string, unknown>) => void = () => {},
): string {
  fs.copyFileSync(TSCONFIG_PATH, path.join(dir, 'tsconfig.json'));
  for (const entry of ['src', 'server.ts', 'next-env.d.ts', '.next', 'vitest.config.ts', 'playwright.config.ts']) {
    const target = path.join(REPO_ROOT, entry);
    if (!fs.existsSync(target)) continue;
    fs.symlinkSync(target, path.join(dir, entry), fs.statSync(target).isDirectory() ? 'dir' : 'file');
  }
  const raw = JSON.parse(JSON.stringify(readRawConfig(BUILD_TSCONFIG_PATH))) as Record<string, unknown>;
  mutate(raw);
  const buildPath = path.join(dir, 'tsconfig.build.json');
  fs.writeFileSync(buildPath, JSON.stringify(raw, null, 2) + '\n');
  return buildPath;
}

describe('Issue #4842 T1: next build scope drops tests/ and scripts/ (acceptance 1)', () => {
  it('tsconfig.build.json selects no tests/ or scripts/ files and resolves no tests/ files', () => {
    const rootFiles = parseConfig(BUILD_TSCONFIG_PATH).fileNames.map((file) =>
      normalizedRelative(REPO_ROOT, file),
    );
    expect(rootFiles.filter((file) => file.startsWith('tests/'))).toEqual([]);
    expect(rootFiles.filter((file) => file.startsWith('scripts/'))).toEqual([]);
    expect(rootFileViolations(rootFiles)).toEqual([]);

    const files = buildProgramFiles();
    expect(files.filter((file) => file.startsWith('tests/'))).toEqual([]);
    // Product code imports this one script module (src/lib/agent-health/run-lock.ts),
    // so the program's import graph loads it even though `include` selects no scripts/ files.
    expect(files.filter((file) => file.startsWith('scripts/'))).toEqual([
      'scripts/orchestrate/machine-lock-sync.mjs',
    ]);
  }, 30_000);

  it('control: the same resolver finds tests/ files when pointed at tsconfig.json', () => {
    const files = listProgramFiles(TSCONFIG_PATH);
    expect(files.filter((file) => file.startsWith('tests/')).length).toBeGreaterThan(0);
  }, 30_000);

  it('control: adding vitest.config.ts to include is rejected', () => {
    const dir = makeTempDir();
    const buildPath = writeTempBuildConfig(dir, (raw) => {
      const include = Array.isArray(raw.include) ? (raw.include as unknown[]) : [];
      raw.include = [...include, 'vitest.config.ts'];
    });
    const rootFiles = parseConfig(buildPath).fileNames.map((file) => normalizedRelative(dir, file));
    expect(rootFileViolations(rootFiles)).toEqual(['vitest.config.ts']);
  });
});

describe('Issue #4842 T2: next build still type-checks every product src file (acceptance 1, 3)', () => {
  it('resolves every git-tracked src/**/*.ts and src/**/*.tsx file', () => {
    const expected = productExpectedFiles();
    expect(expected.length).toBeGreaterThan(0);
    expect(expected).toContain('server.ts');
    expect(missingFrom(buildProgramFiles(), expected)).toEqual([]);
  }, 60_000);

  it('control: removing one src file from the list is detected', () => {
    const expected = productExpectedFiles();
    const dropped = expected[0];
    const filesWithoutOne = buildProgramFiles().filter((file) => file !== dropped);
    expect(missingFrom(filesWithoutOne, expected)).toEqual([dropped]);
  });

  it('control: a copy excluding src/middleware.ts is detected by T2', () => {
    const dir = makeTempDir();
    const buildPath = writeTempBuildConfig(dir, (raw) => {
      const exclude = Array.isArray(raw.exclude) ? (raw.exclude as unknown[]) : [];
      raw.exclude = [...exclude, 'src/middleware.ts'];
    });
    expect(missingFrom(listProgramFiles(buildPath), productExpectedFiles())).toEqual([
      'src/middleware.ts',
    ]);
  }, 60_000);
});

function buildConfigShapeViolations(raw: Record<string, unknown>): string[] {
  const violations: string[] = [];
  if (raw.extends !== './tsconfig.json') {
    violations.push(`extends must be "./tsconfig.json" (got ${JSON.stringify(raw.extends)})`);
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'compilerOptions')) {
    violations.push('compilerOptions must not be declared');
  }
  return violations;
}

function comparableCompilerOptions(configPath: string): Record<string, unknown> {
  const options = { ...parseConfig(configPath).options } as Record<string, unknown>;
  delete options.configFilePath;
  return options;
}

describe('Issue #4842 T3: shared compilerOptions via extends (acceptance 5)', () => {
  it('tsconfig.build.json only extends tsconfig.json and declares no compilerOptions', () => {
    expect(buildConfigShapeViolations(readRawConfig(BUILD_TSCONFIG_PATH))).toEqual([]);
  });

  it('resolves the same compilerOptions as tsconfig.json', () => {
    expect(comparableCompilerOptions(BUILD_TSCONFIG_PATH)).toEqual(
      comparableCompilerOptions(TSCONFIG_PATH),
    );
  });

  it('control: a copy declaring one compilerOptions key is rejected', () => {
    const dir = makeTempDir();
    const copyPath = path.join(dir, 'tsconfig.build.json');
    fs.writeFileSync(
      copyPath,
      JSON.stringify({ ...readRawConfig(BUILD_TSCONFIG_PATH), compilerOptions: { strict: true } }),
    );
    expect(buildConfigShapeViolations(readRawConfig(copyPath))).not.toEqual([]);
  });
});

async function writeConfigurationDefaultsOutcome(
  buildConfig: Record<string, unknown>,
): Promise<{ buildChanged: boolean; parentChanged: boolean }> {
  const dir = makeTempDir();
  const parentPath = path.join(dir, 'tsconfig.json');
  const buildPath = path.join(dir, 'tsconfig.build.json');
  fs.copyFileSync(TSCONFIG_PATH, parentPath);
  fs.writeFileSync(buildPath, JSON.stringify(buildConfig, null, 2) + '\n');
  const beforeBuild = fs.readFileSync(buildPath);
  const beforeParent = fs.readFileSync(parentPath);

  await writeConfigurationDefaults(ts, buildPath, false, true, '.next', false);

  return {
    buildChanged: !fs.readFileSync(buildPath).equals(beforeBuild),
    parentChanged: !fs.readFileSync(parentPath).equals(beforeParent),
  };
}

function copiedBuildConfig(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(readRawConfig(BUILD_TSCONFIG_PATH))) as Record<string, unknown>;
}

describe('Issue #4842 T4: next build does not rewrite tsconfig.build.json (acceptance 5)', () => {
  it('next.config.js has no distDir so next build uses the default .next', () => {
    expect(nextConfigViolations(repoNextConfig())).toEqual([]);
  });

  it('control: a copy of next.config.js with distDir set is rejected', () => {
    const config = { ...repoNextConfig(), distDir: 'build-output' };
    expect(nextConfigViolations(config)).not.toEqual([]);
  });

  it('leaves tsconfig.build.json byte-for-byte unchanged', async () => {
    const outcome = await writeConfigurationDefaultsOutcome(copiedBuildConfig());

    expect(outcome.buildChanged).toBe(false);
    expect(outcome.parentChanged).toBe(false);
  }, 30_000);

  it('control: a copy missing .next/types/**/*.ts in include is rewritten', async () => {
    const buildConfig = copiedBuildConfig();
    const include = Array.isArray(buildConfig.include) ? (buildConfig.include as unknown[]) : [];
    buildConfig.include = include.filter((entry) => entry !== '.next/types/**/*.ts');

    const outcome = await writeConfigurationDefaultsOutcome(buildConfig);

    expect(outcome.buildChanged).toBe(true);
  }, 30_000);
});

function buildScriptViolations(scripts: Record<string, unknown>): string[] {
  const violations: string[] = [];
  if (scripts.prepublishOnly !== 'npm run build:all') {
    violations.push(
      `prepublishOnly must equal "npm run build:all" (got ${JSON.stringify(scripts.prepublishOnly)})`,
    );
  }
  if (scripts['build:all'] !== 'npm run build && npm run build:cli && npm run build:server') {
    violations.push(
      `build:all must equal "npm run build && npm run build:cli && npm run build:server" (got ${JSON.stringify(scripts['build:all'])})`,
    );
  }
  if (scripts.build !== 'NODE_ENV=production next build') {
    violations.push(
      `build must equal "NODE_ENV=production next build" (got ${JSON.stringify(scripts.build)})`,
    );
  }
  return violations;
}

describe('Issue #4842 T5: next.config.js and prepublishOnly use tsconfig.build.json (acceptance 6, INV-2)', () => {
  it('next.config.js sets typescript.tsconfigPath and does not ignore build errors', () => {
    const config = repoNextConfig();
    expect(nextConfigViolations(config)).toEqual([]);
    expect(config.typescript?.tsconfigPath).toBe('tsconfig.build.json');
  });

  it('control: ignoreBuildErrors "true" is rejected', () => {
    const base = repoNextConfig();
    const config = { ...base, typescript: { ...base.typescript, ignoreBuildErrors: 'true' } };
    expect(nextConfigViolations(config)).not.toEqual([]);
  });

  it('control: ignoreBuildErrors 1 is rejected', () => {
    const base = repoNextConfig();
    const config = { ...base, typescript: { ...base.typescript, ignoreBuildErrors: 1 } };
    expect(nextConfigViolations(config)).not.toEqual([]);
  });

  it('control: ignoreBuildErrors true is rejected', () => {
    const base = repoNextConfig();
    const config = { ...base, typescript: { ...base.typescript, ignoreBuildErrors: true } };
    expect(nextConfigViolations(config)).not.toEqual([]);
  });

  it('prepublishOnly reaches a bare next build through build:all -> build', () => {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(buildScriptViolations(pkg.scripts ?? {})).toEqual([]);
  });

  it('control: a build script with a --tsconfig override is rejected', () => {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(
      buildScriptViolations({
        ...pkg.scripts,
        build: 'NODE_ENV=production next build --tsconfig tsconfig.json',
      }),
    ).not.toEqual([]);
  });

  it('control: a prepublishOnly that only echoes build:all is rejected', () => {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(
      buildScriptViolations({
        ...pkg.scripts,
        prepublishOnly: 'echo npm run build:all',
      }),
    ).not.toEqual([]);
  });

  it('control: a prepublishOnly that echoes a quoted build:all chain is rejected', () => {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(
      buildScriptViolations({
        ...pkg.scripts,
        prepublishOnly: "echo 'head && npm run build:all && tail'",
      }),
    ).not.toEqual([]);
  });

  it('control: a build:all without npm run build is rejected', () => {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(
      buildScriptViolations({
        ...pkg.scripts,
        'build:all': 'npm run build:cli && npm run build:server',
      }),
    ).not.toEqual([]);
  });
});
