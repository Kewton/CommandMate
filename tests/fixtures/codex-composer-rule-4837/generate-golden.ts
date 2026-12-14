/**
 * Wrote `old-form-golden.json`, once, from the code BEFORE the #4837 fix.
 *
 *   npx tsx --tsconfig tsconfig.json tests/fixtures/codex-composer-rule-4837/generate-golden.ts
 *
 * It refuses when the golden already exists or `src/` differs from HEAD, and no
 * test calls it: a golden that can be rewritten from the fixed code proves
 * nothing. To re-check the committed file, run it in a checkout of
 * `generatedFrom` with this directory copied in and the golden left out.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { BUILT_FRAMES, frameByName, readEveryMouth, type GoldenTool, type OldFormGolden } from './old-form';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const GOLDEN = path.join(__dirname, 'old-form-golden.json');
const git = (...args: string[]): string => execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();

async function main(): Promise<void> {
  if (existsSync(GOLDEN)) throw new Error(`${GOLDEN} exists; it is written once (Issue #4837)`);
  if (git('status', '--porcelain', '--', 'src') !== '') throw new Error('src/ differs from HEAD');

  const captures = git('ls-files', 'tests')
    .split('\n')
    .filter((file) => /\.(txt|capture|ansi)$/.test(file))
    .map((file) => file.slice('tests/'.length));
  const names: Record<GoldenTool, string[]> = {
    codex: [...captures.filter((file) => file.includes('codex')), ...Object.keys(BUILT_FRAMES)],
    claude: captures.filter((file) => /(^|\/)claude-(first-send|live-1879|live-2468|live-2486|agent|idle-numbered|interrupted)/.test(file) && !file.includes('codex')),
  };

  const frames: OldFormGolden['frames'] = [];
  for (const tool of ['codex', 'claude'] as const) {
    for (const frame of names[tool]) {
      frames.push({ tool, frame, answers: await readEveryMouth(frameByName(frame), tool) });
    }
  }
  const golden: OldFormGolden = {
    generatedFrom: git('rev-parse', 'HEAD'),
    script: 'tests/fixtures/codex-composer-rule-4837/generate-golden.ts',
    frameCount: { codex: names.codex.length, claude: names.claude.length },
    mouths: Object.keys(frames[0].answers),
    frames,
  };
  writeFileSync(GOLDEN, `${JSON.stringify(golden, null, 1)}\n`, { flag: 'wx' });
  process.stdout.write(`${frames.length} frames from ${golden.generatedFrom}\n`);
}

// Only when run by hand: two sweeps under `tests/unit/lib/detection/` import every `.ts` fixture.
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === __filename) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
