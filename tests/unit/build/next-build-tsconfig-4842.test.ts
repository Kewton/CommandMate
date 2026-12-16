/**
 * Issue #4842: `next build` type-checks only product code via tsconfig.build.json,
 * while the CI Type Check keeps the root tsconfig.json scope.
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
import { writeConfigurationDefaults } from 'next/dist/lib/typescript/writeConfigurationDefaults';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const TSCONFIG_PATH = path.join(REPO_ROOT, 'tsconfig.json');
const BUILD_TSCONFIG_PATH = path.join(REPO_ROOT, 'tsconfig.build.json');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');

const requireRepo = createRequire(PACKAGE_JSON_PATH);

interface NextConfigWithTypescript {
  distDir?: string;
  typescript?: { tsconfigPath?: string; ignoreBuildErrors?: boolean };
}

function repoNextConfig(): NextConfigWithTypescript {
  return requireRepo('./next.config.js') as NextConfigWithTypescript;
}

function distDirOf(config: NextConfigWithTypescript): string {
  return config.distDir ?? '.next';
}

function nextDistDir(): string {
  return distDirOf(repoNextConfig());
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

async function runNextWriteConfigurationDefaults(
  buildPath: string,
  distDir: string,
): Promise<void> {
  await writeConfigurationDefaults(ts, buildPath, false, true, distDir, false);
}

describe('Issue #4842 T4: next build does not rewrite tsconfig.build.json (acceptance 5)', () => {
  it('leaves tsconfig.build.json byte-for-byte unchanged', async () => {
    const dir = makeTempDir();
    const parentPath = path.join(dir, 'tsconfig.json');
    fs.copyFileSync(TSCONFIG_PATH, parentPath);
    const buildPath = path.join(dir, 'tsconfig.build.json');
    fs.copyFileSync(BUILD_TSCONFIG_PATH, buildPath);
    const beforeBuild = fs.readFileSync(buildPath);
    const beforeParent = fs.readFileSync(parentPath);

    await runNextWriteConfigurationDefaults(buildPath, nextDistDir());

    expect(fs.readFileSync(buildPath).equals(beforeBuild)).toBe(true);
    expect(fs.readFileSync(parentPath).equals(beforeParent)).toBe(true);
  }, 30_000);

  it('control: a copy missing .next/types/**/*.ts in include is rewritten', async () => {
    const dir = makeTempDir();
    fs.copyFileSync(TSCONFIG_PATH, path.join(dir, 'tsconfig.json'));
    const buildPath = path.join(dir, 'tsconfig.build.json');
    const raw = readRawConfig(BUILD_TSCONFIG_PATH);
    const include = Array.isArray(raw.include) ? (raw.include as unknown[]) : [];
    fs.writeFileSync(
      buildPath,
      JSON.stringify({ ...raw, include: include.filter((entry) => entry !== '.next/types/**/*.ts') }, null, 2) +
        '\n',
    );
    const before = fs.readFileSync(buildPath);

    await runNextWriteConfigurationDefaults(buildPath, nextDistDir());

    expect(fs.readFileSync(buildPath).equals(before)).toBe(false);
  }, 30_000);

  it('control: a custom distDir rewrites tsconfig.build.json', async () => {
    const dir = makeTempDir();
    fs.copyFileSync(TSCONFIG_PATH, path.join(dir, 'tsconfig.json'));
    const buildPath = path.join(dir, 'tsconfig.build.json');
    fs.copyFileSync(BUILD_TSCONFIG_PATH, buildPath);
    const before = fs.readFileSync(buildPath);
    const distDir = distDirOf({ distDir: 'build-output' });
    expect(distDir).toBe('build-output');

    await runNextWriteConfigurationDefaults(buildPath, distDir);

    expect(fs.readFileSync(buildPath).equals(before)).toBe(false);
  }, 30_000);
});

function scriptSegments(script: string): string[] {
  return script.split('&&').map((segment) => segment.trim());
}

function buildScriptViolations(scripts: Record<string, string>): string[] {
  const violations: string[] = [];
  if (!scriptSegments(scripts.prepublishOnly ?? '').includes('npm run build:all')) {
    violations.push('prepublishOnly must run "npm run build:all" as its own && segment');
  }
  if (!scriptSegments(scripts['build:all'] ?? '').includes('npm run build')) {
    violations.push('build:all must run "npm run build" as its own && segment');
  }
  const buildSegments = scriptSegments(scripts.build ?? '');
  if (buildSegments.length !== 1 || buildSegments[0] !== 'NODE_ENV=production next build') {
    violations.push(
      `build must be "NODE_ENV=production next build" with no overrides (got "${scripts.build ?? ''}")`,
    );
  }
  return violations;
}

describe('Issue #4842 T5: next.config.js and prepublishOnly use tsconfig.build.json (acceptance 6, INV-2)', () => {
  it('next.config.js sets typescript.tsconfigPath and does not ignore build errors', () => {
    const config = requireRepo('./next.config.js') as NextConfigWithTypescript;
    expect(config.typescript?.tsconfigPath).toBe('tsconfig.build.json');
    expect(config.typescript?.ignoreBuildErrors).not.toBe(true);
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
