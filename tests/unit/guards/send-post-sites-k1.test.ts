/**
 * K1-I3 (Issue #4638, k1-send-answer-readers.md §4-1): the places that POST `/api/worktrees/:id/send`
 * are fixed by an allowlist, read off the syntax (TypeScript's parser, `.mjs` too) — not by a grep of
 * the word. A new one is red until its row says which reader reads its answer; the K1 readers' table
 * (`tests/unit/lib/send-outcome/send-answer-readers-k1.test.ts`) then has a column for it.
 *
 * Range: this keeps out the call someone adds by accident — every string or template literal is
 * read, with a `scheme://host` before the path allowed (#4638 review a P2-2). A URL hidden on
 * purpose (string concatenation, a function that returns it, config) is out of range — see
 * `tests/unit/lib/send-outcome/send-post-sites-k1.ts`.
 *
 * @vitest-environment node
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SEND_POST_EXCLUDED,
  SEND_POST_SCAN_ROOTS,
  SEND_POST_SITES,
  isSendUrlText,
  scanSendPostSites,
  sendPostSitesIn,
  siteKey,
  type SendPostSite,
} from '../lib/send-outcome/send-post-sites-k1';

const REPO_ROOT = process.cwd();

/** The sites found that the allowlist does not name, and the allowlist's rows not found. */
function compare(found: readonly SendPostSite[]): { unlisted: string[]; missing: string[] } {
  const allowed = new Set(SEND_POST_SITES.map(siteKey));
  const seen = new Set(found.map(siteKey));
  return {
    unlisted: [...seen].filter((key) => !allowed.has(key)),
    missing: [...allowed].filter((key) => !seen.has(key)),
  };
}

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A copy of the repository's sites in a tmpdir, plus `extra` files (path → text). */
function treeWith(extra: Record<string, string>): string {
  const base = mkdtempSync(join(tmpdir(), 'send-post-sites-k1-'));
  temps.push(base);
  const files: Record<string, string> = {
    'src/lib/api-client.ts': 'export const worktreeApi = { sendMessage: async (id: string) => fetchApi(`/api/worktrees/${id}/send`, {}) };',
    'src/lib/new-task/send-new-task.ts': 'export async function sendNewTask() { return withinDeadline(async () => request(`${base}/send`, {})); }',
    'src/lib/handoff/screen-client.ts': 'export const handoffApi = { sendText: (w: string) => call(`/api/worktrees/${encodeURIComponent(w)}/send`, {}) };',
    'src/cli/commands/message-dispatch.ts': 'export async function postMessage(c: unknown, w: string) { return postOnce(c, `/api/worktrees/${w}/send`, {}); }',
    'scripts/flow/relay-io.mjs': "export async function sendNotice(pm) { return call('POST', `/api/worktrees/${q(pm.worktreeId)}/send`, {}); }",
    ...extra,
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(base, file, '..'), { recursive: true });
    writeFileSync(join(base, file), text);
  }
  return base;
}

describe('[#4638 K1-I3] negative control first: a new /send POST turns the guard red', () => {
  it('(control) the copied sites alone match the allowlist', () => {
    expect(compare(scanSendPostSites(treeWith({})))).toEqual({ unlisted: [], missing: [] });
  });

  it.each([
    ['a .ts with fetch(url) first', 'src/lib/new-reader.ts', 'export async function resend(id: string) { return fetch(`/api/worktrees/${id}/send`, { method: "POST" }); }', 'src/lib/new-reader.ts#resend fetch(…/send)'],
    ['a .tsx component', 'src/components/NewBox.tsx', 'export function NewBox() { const go = () => fetch(`/api/worktrees/${"x"}/send`); return <button onClick={go} />; }', 'src/components/NewBox.tsx#go fetch(…/send)'],
    ['a .mjs with the url second', 'scripts/flow/other-io.mjs', "export async function poke(pm) { return call('POST', `/api/worktrees/${pm}/send`); }", 'scripts/flow/other-io.mjs#poke call(…/send)'],
    ['a plain string url with a query', 'scripts/x.mjs', "const send = async () => fetch('/api/worktrees/wt/send?x=1');", 'scripts/x.mjs#send fetch(…/send)'],
  ])('%s', (_name, file, text, key) => {
    expect(compare(scanSendPostSites(treeWith({ [file]: text })))).toEqual({ unlisted: [key], missing: [] });
  });

  // #4638 review a P2-2・b P3 (disposition 3): the ordinary ways to write the POST, each red too.
  it.each([
    ['an absolute URL literal (scheme://host before the path)', 'scripts/abs.mjs', 'export async function ping(port, id) { return fetch(`http://localhost:${port}/api/worktrees/${id}/send`, { method: "POST" }); }', 'scripts/abs.mjs#ping fetch(…/send)'],
    ['new URL(…) as the request', 'src/lib/via-url.ts', 'export async function viaUrl(id: string, base: string) { return fetch(new URL(`/api/worktrees/${id}/send`, base), { method: "POST" }); }', 'src/lib/via-url.ts#viaUrl new URL(…/send)'],
    ['a local const just before the call', 'src/lib/via-const.ts', 'export async function viaConst(id: string) { const url = `/api/worktrees/${id}/send`; return fetch(url, { method: "POST" }); }', 'src/lib/via-const.ts#viaConst <literal>(…/send)'],
    ['an options object { url: … }', 'src/lib/via-options.ts', 'export async function viaOptions(id: string) { return request({ url: `/api/worktrees/${id}/send`, method: "POST" }); }', 'src/lib/via-options.ts#viaOptions request(…/send)'],
  ])('%s', (_name, file, text, key) => {
    expect(compare(scanSendPostSites(treeWith({ [file]: text })))).toEqual({ unlisted: [key], missing: [] });
  });

  it('the URL rule, by text: a scheme://host before the path is allowed (#4638 disposition 3)', () => {
    expect(['http://localhost:${}/api/worktrees/${}/send', 'https://example.test/api/worktrees/x/send?a=1', 'http://127.0.0.1:3000/send'].map(isSendUrlText))
      .toEqual([true, true, true]);
    expect(['http://localhost:${}/api/worktrees/${}/sends', 'https://example.test/send/x', 'http://send', 'mailto:send'].map(isSendUrlText))
      .toEqual([false, false, false, false]);
  });

  it('a site moved into another function is red too (the function names the site)', () => {
    const base = treeWith({
      'src/lib/api-client.ts': 'export const worktreeApi = { sendOther: async (id: string) => fetchApi(`/api/worktrees/${id}/send`, {}) };',
    });
    expect(compare(scanSendPostSites(base))).toEqual({
      unlisted: ['src/lib/api-client.ts#sendOther fetchApi(…/send)'],
      missing: ['src/lib/api-client.ts#sendMessage fetchApi(…/send)'],
    });
  });

  it('(control) a comment, a log name and another route are not sites', () => {
    const text = [
      '/** POST `/api/worktrees/:id/send` */',
      "// fetch('/api/worktrees/x/send')",
      "const logger = createLogger('api/send');",
      'export const a = () => fetch(`/api/worktrees/${"x"}/respond`);',
      'export const b = () => fetch(`/api/worktrees/${"x"}/send-later`);',
      'export const c = () => fetch(`/api/worktrees/${"x"}/sender`);',
    ].join('\n');
    expect(sendPostSitesIn('src/lib/quiet.ts', text)).toEqual([]);
  });

  it('the URL rule, by text', () => {
    expect(['/api/worktrees/${}/send', '${}/send', '/send', '/api/worktrees/x/send?a=1'].map(isSendUrlText)).toEqual([true, true, true, true]);
    expect(['api/send', '/api/worktrees/${}/sends', '/send/x', 'send', '${}/resend'].map(isSendUrlText)).toEqual([false, false, false, false, false]);
  });
});

describe('[#4638 K1-I3] the repository: every /send POST is on the allowlist', () => {
  it('scans src and scripts', () => {
    expect(SEND_POST_SCAN_ROOTS).toEqual(['src', 'scripts']);
  });

  it('the sites found are exactly the allowlist (one per reader R1–R5)', () => {
    const found = scanSendPostSites(REPO_ROOT);
    expect(compare(found)).toEqual({ unlisted: [], missing: [] });
    expect(found).toHaveLength(SEND_POST_SITES.length);
    expect(SEND_POST_SITES.map((site) => site.reader)).toEqual(['R1', 'R2', 'R3', 'R4', 'R5']);
  });

  it.each(SEND_POST_EXCLUDED.map((entry) => [entry.file, entry] as const))(
    'excluded by name, not missed: %s',
    (_file, entry) => {
      const found = scanSendPostSites(REPO_ROOT, [entry.file.slice(0, entry.file.lastIndexOf('/'))])
        .filter((site) => site.file === entry.file);
      expect(found, entry.why).toHaveLength(entry.sites);
      expect(SEND_POST_SCAN_ROOTS.some((root) => entry.file.startsWith(`${root}/`))).toBe(false);
    },
  );
});
