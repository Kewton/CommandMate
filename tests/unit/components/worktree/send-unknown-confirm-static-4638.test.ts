/**
 * Issue #4638 S15 t3 T-ε (reinstruct-4638-term-s15-t3.md, enabler-4638-samekind.md §3 I-2′ 2): the yes to
 * sending an unknown text again is held in one place — the composer's one "confirmed for" of the entry asked
 * about ({its key, text, target}), moved onto the send it was given for. Not a true/false of the composer
 * (same-kind list line 8: the check was made for one text and skipped the next), and not a module-level
 * Set / Map that outlives the send's row (line 14: a second in-page memory of one fact).
 *
 * Red before the fix (3fc48ac7b): `resendConfirmedRef = useRef(false)` / `[resendConfirmed, …] = useState(false)`
 * in MessageInput.tsx and `const confirmedPaneResends = new Set<string>()` in message-draft.ts (μ9).
 * The checker itself is pinned on samples written under `os.tmpdir()` (a positive and a negative control).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../../../..');
const FILES = [
  'src/lib/drafts/message-draft.ts',
  'src/components/worktree/MessageInput.tsx',
  'src/hooks/useOptimisticPaneMessages.ts',
] as const;

/** Module-level (column 0) `const|let|var <name> = new Set|Map|WeakSet|WeakMap` whose name is about a confirmation. */
function moduleConfirmCollections(source: string): string[] {
  const found: string[] = [];
  const re = /^(?:export\s+)?(?:const|let|var)\s+(\w+)\s*(?::[^=]+)?=\s*new\s+(?:Weak)?(?:Set|Map)\b/gm;
  for (const match of source.matchAll(re)) {
    if (/confirm/i.test(match[1]!)) found.push(match[1]!);
  }
  return found;
}

/** A `useRef` / `useState` of a boolean (`false` / `true`, or `<boolean>`) held under a "confirmed" name. */
function booleanConfirmedMemories(source: string): string[] {
  const found: string[] = [];
  const ref = /\bconst\s+(\w*[Cc]onfirmed\w*)\s*=\s*useRef(?:<\s*boolean\s*>)?\(\s*(?:true|false)\s*\)/g;
  const refTyped = /\bconst\s+(\w*[Cc]onfirmed\w*)\s*=\s*useRef<\s*boolean\s*>\(/g;
  const state = /\bconst\s+\[\s*(\w*[Cc]onfirmed\w*)\s*,\s*\w+\s*\]\s*=\s*useState(?:<\s*boolean\s*>)?\(\s*(?:true|false)\s*\)/g;
  for (const re of [ref, refTyped, state]) {
    for (const match of source.matchAll(re)) found.push(match[1]!);
  }
  return [...new Set(found)];
}

const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('[#4638 S15 t3 T-ε・I-2′ 2] the yes is no module Set / Map and no true/false of the composer (μ9)', () => {
  it.each(FILES)('%s: no module-level Set / Map holds a confirmation', (file) => {
    expect(moduleConfirmCollections(read(file))).toEqual([]);
  });

  it('MessageInput.tsx: no "confirmed" ref or state is a true/false (the yes names the entry it is for)', () => {
    expect(booleanConfirmedMemories(read('src/components/worktree/MessageInput.tsx'))).toEqual([]);
  });

  it('useOptimisticPaneMessages.ts: no "confirmed" ref or state is a true/false', () => {
    expect(booleanConfirmedMemories(read('src/hooks/useOptimisticPaneMessages.ts'))).toEqual([]);
  });
});

describe('[#4638 S15 t3 T-ε] the checker on samples (controls, written under os.tmpdir())', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir !== null) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  });
  const sample = (name: string, body: string): string => {
    dir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'cm-4638-static-'));
    const file = path.join(dir, name);
    fs.writeFileSync(file, body);
    return fs.readFileSync(file, 'utf8');
  };

  it('(positive) the shapes of 3fc48ac7b are found', () => {
    const lib = sample('lib.ts', 'const draftAppendListeners = new Map<string, Set<() => void>>();\nconst confirmedPaneResends = new Set<string>();\nexport let confirmedThings: Map<string, string> = new Map();\n');
    expect(moduleConfirmCollections(lib)).toEqual(['confirmedPaneResends', 'confirmedThings']);
    const ui = sample('ui.tsx', [
      '  const [confirmingResend, setConfirmingResend] = useState(false);',
      '  const [resendConfirmed, setResendConfirmed] = useState(false);',
      '  const resendConfirmedRef = useRef(false);',
      '  const otherConfirmedRef = useRef<boolean>(initial);',
    ].join('\n'));
    expect(booleanConfirmedMemories(ui)).toEqual(['resendConfirmedRef', 'otherConfirmedRef', 'resendConfirmed']);
  });

  it('(negative) a yes that names its entry, listeners, a question flag and a local Set are not found', () => {
    const lib = sample('lib.ts', 'const sendMarkListeners = new Map<string, Set<() => void>>();\nfunction f() {\n  const confirmedLocal = new Set<string>();\n  return confirmedLocal;\n}\n');
    expect(moduleConfirmCollections(lib)).toEqual([]);
    const ui = sample('ui.tsx', [
      '  const [confirmingResend, setConfirmingResend] = useState(false);',
      '  const confirmedForRef = useRef<{ key: string; text: string; target: string } | null>(null);',
      '  const retargetConfirmedRef = useRef<string | null>(null);',
    ].join('\n'));
    expect(booleanConfirmedMemories(ui)).toEqual([]);
  });
});
