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
    .map((sourceFile) => normalizedRelative(baseDir, sourceFile.fileName))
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
    const output = execFileSync('git', ['ls-files', 'src/**/*.ts', 'src/**/*.tsx'], {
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

describe('Issue #4842 T1: next build scope drops tests/ and scripts/ (acceptance 1)', () => {
  it('tsconfig.build.json selects no tests/ or scripts/ files and resolves no tests/ files', () => {
    const rootFiles = parseConfig(BUILD_TSCONFIG_PATH).fileNames.map((file) =>
      normalizedRelative(REPO_ROOT, file),
    );
    expect(rootFiles.filter((file) => file.startsWith('tests/'))).toEqual([]);
    expect(rootFiles.filter((file) => file.startsWith('scripts/'))).toEqual([]);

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
});

describe('Issue #4842 T2: next build still type-checks every product src file (acceptance 1, 3)', () => {
  it('resolves every git-tracked src/**/*.ts and src/**/*.tsx file', () => {
    const expected = gitTrackedSrcFiles();
    expect(expected.length).toBeGreaterThan(0);
    expect(missingFrom(buildProgramFiles(), expected)).toEqual([]);
  }, 60_000);

  it('control: removing one src file from the list is detected', () => {
    const expected = gitTrackedSrcFiles();
    const dropped = expected[0];
    const filesWithoutOne = buildProgramFiles().filter((file) => file !== dropped);
    expect(missingFrom(filesWithoutOne, expected)).toEqual([dropped]);
  });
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

async function runNextWriteConfigurationDefaults(buildPath: string): Promise<void> {
  await writeConfigurationDefaults(ts, buildPath, false, true, '.next', false);
}

describe('Issue #4842 T4: next build does not rewrite tsconfig.build.json (acceptance 5)', () => {
  it('leaves tsconfig.build.json byte-for-byte unchanged', async () => {
    const dir = makeTempDir();
    fs.copyFileSync(TSCONFIG_PATH, path.join(dir, 'tsconfig.json'));
    const buildPath = path.join(dir, 'tsconfig.build.json');
    fs.copyFileSync(BUILD_TSCONFIG_PATH, buildPath);
    const before = fs.readFileSync(buildPath);

    await runNextWriteConfigurationDefaults(buildPath);

    expect(fs.readFileSync(buildPath).equals(before)).toBe(true);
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

    await runNextWriteConfigurationDefaults(buildPath);

    expect(fs.readFileSync(buildPath).equals(before)).toBe(false);
  }, 30_000);
});

interface NextConfigWithTypescript {
  typescript?: { tsconfigPath?: string; ignoreBuildErrors?: boolean };
}

function buildScriptViolations(scripts: Record<string, string>): string[] {
  const violations: string[] = [];
  const prepublishOnly = scripts.prepublishOnly ?? '';
  if (!/\bnpm run build:all\b/.test(prepublishOnly)) {
    violations.push('prepublishOnly must run build:all');
  }
  const buildAll = scripts['build:all'] ?? '';
  if (!/\bnpm run build\b/.test(buildAll)) {
    violations.push('build:all must run build');
  }
  const build = (scripts.build ?? '').trim();
  const command = build.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*/, '');
  if (command !== 'next build') {
    violations.push(`build must be a bare "next build" with no overrides (got "${build}")`);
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
});
