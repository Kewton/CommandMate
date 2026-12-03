/**
 * The standalone terminal page's toolbar, pair by pair (#4707-3, review r2 P3-2).
 *
 * `terminal-page-tools-4707.test.tsx` filters the buttons by the labels it
 * expects and presses only the two OpenCode buttons, so a Codex button whose id
 * became `gemini`, or a seventh button with an unknown label, left it green.
 * Here the toolbar's buttons are taken as ONE group (the parent of the `Claude`
 * button), each is pressed in order, and the `cliToolId` the page hands
 * `TerminalComponent` (the stub writes it to `data-cli-tool-id`) is read after
 * the press. The full ordered list of `[label, cliToolId]` pairs is compared
 * exactly against Q3's six: Claude/claude, Codex/codex, Gemini/gemini,
 * OpenCode/opencode, OpenCode V2/opencode-v2, Bash/bash.
 *
 * Negative controls: mutated copies of the page (an id swapped, a seventh
 * button) are written under `os.tmpdir()` — the repository's file is never
 * touched — imported, read the same way, and must come out unequal.
 *
 * Runs in the node environment: a module outside the project (the os.tmpdir()
 * copy) can only be imported there, with jsdom set up by hand (as
 * `mem-page-scroll-4521.test.tsx` does).
 *
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { builtinEnvironments } from 'vitest/runtime';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import React, { Suspense } from 'react';

// The page dynamic-imports the xterm terminal with `ssr: false`; the stub keeps
// the renderer out of jsdom and writes the `cliToolId` it was handed to the DOM.
vi.mock('@/components/Terminal', () => ({
  TerminalComponent: ({ cliToolId }: { cliToolId: string }) =>
    React.createElement('div', { 'data-testid': 'terminal-component', 'data-cli-tool-id': cliToolId }),
}));
vi.mock('@/lib/tmux/tmux-control-mode-flags', () => ({
  isTmuxControlModeEnabledForClient: () => false,
}));
vi.mock('@/contexts/PcDisplaySizeContext', () => ({
  usePcDisplaySizeContext: () => ({ size: 'medium' }),
}));
vi.mock('@/hooks/usePcDisplaySize', () => ({
  getTerminalFontSize: () => 14,
}));

const PAGE_SOURCE = path.resolve(__dirname, '../../../../src/app/worktrees/[id]/terminal/page.tsx');

/** The exact toolbar the page must draw: `[label, cliToolId]`, in order (Q3). */
const EXPECTED_TOOLBAR: ReadonlyArray<readonly [string, string]> = [
  ['Claude', 'claude'],
  ['Codex', 'codex'],
  ['Gemini', 'gemini'],
  ['OpenCode', 'opencode'],
  ['OpenCode V2', 'opencode-v2'],
  ['Bash', 'bash'],
];

/** The first mount of a `next/dynamic` island resolves slower than the default patience. */
const WAIT = { timeout: 3000 } as const;

type PageComponent = (props: { params: Promise<{ id: string }> }) => React.ReactElement;

// One promise, created once and already marked fulfilled the way React's
// `use()` records a settled thenable, so the page reads it without suspending.
// (Under this hand-built jsdom the retry after a first suspension is never
// scheduled, and the page would sit on its Suspense fallback.)
const PARAMS_VALUE = { id: 'wt-4707' };
const PARAMS = Object.assign(Promise.resolve(PARAMS_VALUE), {
  status: 'fulfilled' as const,
  value: PARAMS_VALUE,
});

let rtl: typeof import('@testing-library/react');
let TerminalPage: PageComponent;
let teardownDom: (() => unknown) | null = null;
beforeAll(async () => {
  const env = await builtinEnvironments.jsdom.setup(globalThis, {});
  teardownDom = () => env.teardown(globalThis);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  rtl = await import('@testing-library/react');
  // Imported only once jsdom is up: `next/dynamic` decides at module load
  // whether it runs in a browser, and `ssr: false` never resolves otherwise.
  TerminalPage = (await import('@/app/worktrees/[id]/terminal/page')).default as PageComponent;
});

afterAll(async () => {
  await teardownDom?.();
});

const tempDirs: string[] = [];
afterEach(() => {
  rtl.cleanup();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * Render `Page`, take every button of the tool selector as one group (the
 * parent of the `Claude` button), press each in order and read the `cliToolId`
 * the page hands `TerminalComponent` after the press.
 */
async function readToolbar(Page: PageComponent): Promise<Array<[string, string]>> {
  rtl.render(
    React.createElement(
      Suspense,
      { fallback: React.createElement('div', { 'data-testid': 'loading' }) },
      React.createElement(Page, { params: PARAMS }),
    ),
  );
  await rtl.act(async () => {
    await PARAMS;
  });
  const claude = await rtl.waitFor(() => {
    const button = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Claude');
    if (button === undefined) throw new Error('no tool button labelled Claude');
    return button;
  }, WAIT);
  const group = claude.parentElement;
  if (group === null) throw new Error('the Claude button has no parent group');
  const pairs: Array<[string, string]> = [];
  for (const button of Array.from(group.querySelectorAll('button'))) {
    rtl.fireEvent.click(button);
    const label = button.textContent?.trim() ?? '';
    const id = await rtl.waitFor(() => {
      const value = rtl.screen.getByTestId('terminal-component').getAttribute('data-cli-tool-id');
      if (value === null) throw new Error('TerminalComponent has no cliToolId yet');
      // The status bar prints `{selectedTool.toUpperCase()} Session`: wait for
      // the press to land before reading the stub.
      rtl.screen.getByText(`${value.toUpperCase()} Session`);
      return value;
    }, WAIT);
    pairs.push([label, id]);
  }
  return pairs;
}

/** A copy of the real page with `mutate` applied, written under `os.tmpdir()` and imported. */
async function mutatedPage(mutate: (source: string) => string): Promise<PageComponent> {
  const original = fs.readFileSync(PAGE_SOURCE, 'utf-8');
  const mutated = mutate(original);
  expect(mutated, 'the mutation must change the page').not.toBe(original);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-4707-page-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'page.tsx');
  fs.writeFileSync(file, mutated);
  return ((await import(/* @vite-ignore */ pathToFileURL(file).href)) as { default: PageComponent }).default;
}

describe('[#4707-3] the standalone terminal page toolbar, pair by pair (review r2 P3-2)', () => {
  it('draws exactly these [label, cliToolId] pairs, in order', async () => {
    expect(await readToolbar(TerminalPage)).toEqual(EXPECTED_TOOLBAR);
  });

  it('negative control: a Codex button whose id became gemini is caught', async () => {
    const Page = await mutatedPage((source) =>
      source.replace("{ id: 'codex', name: 'Codex',", "{ id: 'gemini', name: 'Codex',"),
    );
    const pairs = await readToolbar(Page);
    expect(pairs[1]).toEqual(['Codex', 'gemini']);
    expect(pairs).not.toEqual(EXPECTED_TOOLBAR);
  });

  it('negative control: a seventh button with an unknown label is caught', async () => {
    const Page = await mutatedPage((source) =>
      source.replace(
        "    { id: 'bash', name: 'Bash',",
        "    { id: 'copilot', name: 'Pilot', Icon: Bot, color: 'bg-gray-600' },\n    { id: 'bash', name: 'Bash',",
      ),
    );
    const pairs = await readToolbar(Page);
    expect(pairs).toHaveLength(7);
    expect(pairs).not.toEqual(EXPECTED_TOOLBAR);
  });
});
