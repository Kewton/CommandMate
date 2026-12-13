/**
 * Issue #4622 item 2: the shapes the r4 static count of `send-choke-point-static-4604.test.ts` did not see.
 *
 * The r4 count reads every reference to a sender only inside the tile and the composer, and everywhere
 * else only the *call* forms. Four regressions passed it (review 4604-r4 b ran MS3・MS4, review a read the
 * other two):
 *
 * - MS3: a sender held as a value in another file (`export const quickSend = worktreeApi.sendMessage;`) and
 *   called outside the tile's gate (`quickSend(...)`) — {@link valueReferences}.
 * - MS4: a new child of `src/components/sessions/` calling `useOptimisticPaneMessages(` (an ungated send
 *   layer), imported by the tile — {@link paneLayerCalls} against {@link PINNED_PANE_LAYER_CALLS}.
 * - Alias: `const usePane = useOptimisticPaneMessages` (the `(` form misses it) — {@link valueReferences}.
 * - Order: the composer's `postThroughGate` POSTs before (or without) its `checkGate` — {@link gateOrder}.
 *
 * Also the tile's wiring past `isSendHeld={`: the function it hands the composer is the one its own gate asks,
 * and that one reads the tile's record of holds (`staleHoldsRef.current`) — {@link tileWiring}.
 *
 * Every rule reads the sources it is handed (no file of the repository is written: a test hands a mutated
 * copy as a string). An empty input, or one without the files the rules anchor on, is a violation — a
 * scan that finds nothing to read must never read as clean.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export interface SourceFile {
  /** Repository-relative path with `/` (e.g. `src/components/sessions/SessionTile.tsx`). */
  file: string;
  source: string;
}

export const TILE_FILE = 'src/components/sessions/SessionTile.tsx';
export const COMPOSER_FILE = 'src/components/worktree/MessageInput.tsx';

/**
 * The calls of the worktree screen's optimistic layer (`useOptimisticPaneMessages(`), by file: the two panes of
 * the worktree screen (PC and phone). Its own declaration is not a call. Any other caller is a new send layer
 * that skips the tile's gate.
 */
export const PINNED_PANE_LAYER_CALLS: Record<string, number> = {
  'src/components/worktree/MobileTerminalTab.tsx': 1,
  'src/components/worktree/TerminalSplitPaneContent.tsx': 1,
};

/** Every `.ts` / `.tsx` file under `<root>/src`, read (CLI and API routes skipped: their `/send` are not the page's). */
export function readSrcFiles(root: string): SourceFile[] {
  const out: SourceFile[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(name)) {
        const file = relative(root, path).split('\\').join('/');
        if (file.startsWith('src/cli/') || file.startsWith('src/app/api/')) continue;
        out.push({ file, source: readFileSync(path, 'utf8') });
      }
    }
  };
  walk(join(root, 'src'));
  return out;
}

/** The source with its comments blanked (same length, so offsets stay). */
export function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, lead: string) => lead + ' '.repeat(m.length - lead.length));
}

/** Plain string literals blanked ('…' and "…"; a template keeps its text). */
function stripStrings(code: string): string {
  return code.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, (m) => m[0] + ' '.repeat(m.length - 2) + m[0]);
}

function importSpans(code: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const re = /^(?:import|export)\s[^;]*?from\s*['"][^'"]+['"];?/gm;
  for (let m = re.exec(code); m; m = re.exec(code)) spans.push([m.index, m.index + m[0].length]);
  return spans;
}

const lineOf = (code: string, index: number) => code.slice(0, index).split('\n').length;

/**
 * A sender read as a value — not called on the spot, not imported, not declared, not a type (`typeof`). Each
 * such place lets a later call skip the gate under another name.
 */
const VALUE_FORMS: Array<[string, RegExp]> = [
  ['worktreeApi.sendMessage as a value', /worktreeApi\s*(?:\?\.|\.)\s*sendMessage\b(?!\s*(?:\?\.)?\()/g],
  ['handoffApi.sendText as a value', /handoffApi\s*(?:\?\.|\.)\s*sendText\b(?!\s*(?:\?\.)?\()/g],
  ['sendMessageForHandoffPage as a value', /\bsendMessageForHandoffPage\b(?!\s*(?:\?\.)?\()/g],
  ['useOptimisticPaneMessages as a value', /\buseOptimisticPaneMessages\b(?!\s*\()/g],
  ["['sendMessage'] by index", /\[\s*['"`]sendMessage['"`]\s*\]/g],
  ['sendMessage destructured from worktreeApi', /\{[^{}]*\bsendMessage\b[^{}]*\}\s*=\s*worktreeApi\b/g],
];

/** MS3 and the alias: every place under `src/` a sender is held as a value. */
export function valueReferences(files: readonly SourceFile[]): string[] {
  const found: string[] = [];
  for (const { file, source } of files) {
    const raw = stripComments(source);
    const code = stripStrings(raw);
    const imports = importSpans(raw);
    for (const [form, re] of VALUE_FORMS) {
      const text = form.includes('by index') ? raw : code;
      re.lastIndex = 0;
      for (let m = re.exec(text); m; m = re.exec(text)) {
        if (imports.some(([s, e]) => m!.index >= s && m!.index < e)) continue;
        const before = text.slice(Math.max(0, m.index - 30), m.index);
        if (/(?:function|typeof)\s+$/.test(before)) continue;
        found.push(`${file}:${lineOf(text, m.index)} ${form}`);
      }
    }
  }
  return found;
}

/** MS4: the calls of `useOptimisticPaneMessages(` by file (its declaration is not one). */
export function paneLayerCalls(files: readonly SourceFile[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { file, source } of files) {
    const code = stripStrings(stripComments(source));
    const re = /\buseOptimisticPaneMessages\s*\(/g;
    for (let m = re.exec(code); m; m = re.exec(code)) {
      if (/function\s+$/.test(code.slice(Math.max(0, m.index - 20), m.index))) continue;
      counts[file] = (counts[file] ?? 0) + 1;
    }
  }
  return counts;
}

/** The text of `const <name> = …` up to the next declaration at the same indentation (or the file's end). */
function declaration(code: string, name: string): string | null {
  const re = new RegExp(`^([ \\t]*)const\\s+${name}\\s*=`, 'm');
  const m = re.exec(code);
  if (!m) return null;
  const indent = m[1];
  const rest = code.slice(m.index + m[0].length);
  const next = new RegExp(`\\n${indent}(?:const|let|function|return)\\b`).exec(rest);
  return code.slice(m.index, m.index + m[0].length + (next ? next.index : rest.length));
}

/** The composer's sender positions a POST leaves by (the forms rule 1 of the r4 count names). */
const POST_FORMS = /\bsendMessageForHandoffPage\s*\(|\bworktreeApi\b|\bhandoffApi\b|\/send(?:[`'"?])/g;

/** The order: inside `postThroughGate`, `checkGate(` comes first, and before every POST position. */
export function gateOrder(composer: string | undefined): string[] {
  if (composer === undefined) return [`no ${COMPOSER_FILE}`];
  const code = stripComments(composer);
  const body = declaration(code, 'postThroughGate');
  if (body === null) return ['no postThroughGate'];
  const gate = body.search(/\bcheckGate\s*\(/);
  POST_FORMS.lastIndex = 0;
  const posts: number[] = [];
  for (let m = POST_FORMS.exec(body); m; m = POST_FORMS.exec(body)) posts.push(m.index);
  if (posts.length === 0) return ['postThroughGate has no POST position'];
  if (gate < 0) return ['postThroughGate does not call checkGate'];
  return posts.filter((p) => p < gate).map((p) => `POST position before checkGate at offset ${p}`);
}

/** The tile hands the composer the function its gate asks, and that function reads the tile's record of holds. */
export function tileWiring(tile: string | undefined): string[] {
  if (tile === undefined) return [`no ${TILE_FILE}`];
  const code = stripComments(tile);
  const handed = /\bisSendHeld=\{\s*(\w+)\s*\}/.exec(code);
  if (!handed) return ['isSendHeld={…} not handed as a name'];
  const name = handed[1];
  const found: string[] = [];
  const held = declaration(code, name);
  if (held === null) found.push(`no declaration of ${name}`);
  else if (!/\bstaleHoldsRef\.current\b/.test(held)) found.push(`${name} does not read staleHoldsRef.current`);
  const gate = declaration(code, 'sendThroughStaleTargetGate');
  if (gate === null) found.push('no sendThroughStaleTargetGate');
  else if (!new RegExp(`\\b${name}\\s*\\(`).test(gate)) found.push(`sendThroughStaleTargetGate does not ask ${name}`);
  return found;
}

function sameCounts(actual: Record<string, number>, pinned: Record<string, number>): string[] {
  const found: string[] = [];
  for (const file of new Set([...Object.keys(actual), ...Object.keys(pinned)])) {
    if ((actual[file] ?? 0) !== (pinned[file] ?? 0)) {
      found.push(`useOptimisticPaneMessages( in ${file}: ${actual[file] ?? 0}, pinned ${pinned[file] ?? 0}`);
    }
  }
  return found;
}

/** Every rule over one set of sources; [] only when each rule had something to read and found nothing wrong. */
export function scanSenderShapes(files: readonly SourceFile[]): string[] {
  if (files.length === 0) return ['nothing scanned'];
  const byFile = new Map(files.map((f) => [f.file, f.source]));
  return [
    ...valueReferences(files),
    ...sameCounts(paneLayerCalls(files), PINNED_PANE_LAYER_CALLS),
    ...gateOrder(byFile.get(COMPOSER_FILE)),
    ...tileWiring(byFile.get(TILE_FILE)),
  ];
}

/** The four mutants of item 2 (and the empty scan), applied to a copy of the sources — never to the files. */
export type SenderMutant = 'none' | 'MS3' | 'MS4' | 'alias' | 'checkGate-order' | 'empty-scan';

export function applySenderMutant(files: readonly SourceFile[], mutant: SenderMutant): SourceFile[] {
  const copy = files.map((f) => ({ ...f }));
  const edit = (file: string, change: (source: string) => string) => {
    const target = copy.find((f) => f.file === file);
    if (!target) throw new Error(`mutant ${mutant}: no ${file}`);
    const next = change(target.source);
    if (next === target.source) throw new Error(`mutant ${mutant}: ${file} unchanged`);
    target.source = next;
  };
  switch (mutant) {
    case 'none':
      return copy;
    case 'empty-scan':
      return [];
    case 'MS3':
      copy.push({
        file: 'src/lib/quick-send.ts',
        source: "import { worktreeApi } from '@/lib/api-client';\nexport const quickSend = worktreeApi.sendMessage;\n",
      });
      copy.push({
        file: 'src/components/sessions/QuickSendButton.tsx',
        source:
          "import { quickSend } from '@/lib/quick-send';\nexport function QuickSendButton({ id }: { id: string }) {\n  return <button onClick={() => void quickSend(id, 'hi', { cliToolId: 'claude' })} />;\n}\n",
      });
      return copy;
    case 'MS4':
      copy.push({
        file: 'src/components/sessions/SessionPaneChild.tsx',
        source:
          "import { useOptimisticPaneMessages } from '@/hooks/useOptimisticPaneMessages';\nexport function SessionPaneChild(props: Props) {\n  const pane = useOptimisticPaneMessages({ worktreeId: props.id });\n  return null;\n}\n",
      });
      edit(TILE_FILE, (s) => `import { SessionPaneChild } from './SessionPaneChild';\n${s}`);
      return copy;
    case 'alias':
      edit(TILE_FILE, (s) =>
        s.replace(
          /\n(\s*)const sendThroughStaleTargetGate\b/,
          '\n$1const usePane = useOptimisticPaneMessages;\n$1const sendThroughStaleTargetGate',
        ),
      );
      return copy;
    case 'checkGate-order':
      edit(COMPOSER_FILE, (s) =>
        s.replace(
          /(const gate = checkGate\(key, unreadableYes\);\s*if \(gate === null\) return \{ sent: false \};\s*)(const created = await sendMessageForHandoffPage\([^;]*;)/,
          '$2\n    $1',
        ),
      );
      return copy;
  }
}
