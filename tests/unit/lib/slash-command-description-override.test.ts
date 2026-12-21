/**
 * Per-entry descriptionKey overrides, end to end (Issue #1704).
 *
 * Six commands (`/btw` `/copy` `/ide` `/rename` `/stop` `/theme`) exist on both
 * claude and codex as separate catalog entries that shared one `descriptionKey`.
 * The tools mean different things by them, so the reconcile could not keep
 * either sentence and wrote the command *name* as the description — v0.21.2
 * shipped a palette reading "/btw — btw" until a human rewrote all six by hand.
 *
 * The fix is that `descriptionKey` is a value the catalog owns rather than one
 * derived from the command name. This file walks the whole chain the fix has to
 * survive: engine mints the key → runner writes the dictionary → catalog entry
 * becomes a SlashCommand → the renderer resolves it back to that tool's text.
 *
 * @vitest-environment node
 */

import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';
import { reconcileCatalog, toolDescriptionKeyFor } from '@/lib/slash-command-reconcile/engine';
import {
  applyLocaleAdditions,
  lookupNestedValue,
  type LocaleDictionary,
} from '@/lib/slash-command-reconcile/locale';
import { resolveCommandDescription } from '@/lib/slash-command-format';
import { STANDARD_COMMANDS, toStandardCommand } from '@/lib/standard-commands';
import catalogJson from '@/config/slash-commands-catalog.json';
import type { ProviderResult, SlashCommandsCatalog } from '@/lib/slash-command-reconcile/types';
import type { SlashCommand } from '@/types/slash-commands';

const CLAUDE_BTW = 'Ask a quick side question in an ephemeral fork';
const CODEX_BTW = 'send a message to the model out of band';

function emptyCatalog(): SlashCommandsCatalog {
  return { frequentlyUsed: {}, commands: [] };
}

function source(tool: string, description: string): ProviderResult {
  return { tool, ok: true, commands: [{ name: 'btw', description }], warnings: [] };
}

/** Turn a catalog entry into the SlashCommand shape the renderer receives. */
function asSlashCommand(entry: { name: string; descriptionKey?: string }): SlashCommand {
  return {
    name: entry.name,
    descriptionKey: entry.descriptionKey,
    category: 'standard-util',
    isStandard: true,
    source: 'standard',
    filePath: '',
  };
}

describe('descriptionKey override, engine → dictionary → renderer', () => {
  it('lets claude and codex keep their own description for one command name', () => {
    const result = reconcileCatalog(
      emptyCatalog(),
      [source('claude', CLAUDE_BTW), source('codex', CODEX_BTW)],
      { exclusions: [] }
    );

    // 1. The engine mints a tool-scoped key per entry.
    const entries = result.catalog.commands.filter((c) => c.name === 'btw');
    expect(entries.map((c) => c.descriptionKey)).toEqual([
      toolDescriptionKeyFor('btw', 'claude'),
      toolDescriptionKeyFor('btw', 'codex'),
    ]);

    // 2. The runner writes those keys into the shipped dictionaries. This is the
    //    same helper scripts/refresh-slash-command-catalog.ts uses, so a key the
    //    engine invents and a key the file can hold cannot drift apart.
    const en = applyLocaleAdditions({} as LocaleDictionary, result.localeAdditions, (a) => a.en);
    const ja = applyLocaleAdditions({} as LocaleDictionary, result.localeAdditions, (a) => a.ja);

    // 3. The renderer resolves each entry through its own key and gets that
    //    tool's sentence — not the other tool's, and not the command name.
    const t = (key: string) => lookupNestedValue(en, key) ?? key;
    const descriptions = entries.map((entry) => resolveCommandDescription(asSlashCommand(entry), t));

    expect(descriptions).toEqual([CLAUDE_BTW, CODEX_BTW]);
    expect(descriptions[0]).not.toBe(descriptions[1]);
    expect(descriptions).not.toContain('btw');

    // ja gets its usual review placeholder per tool, not one shared placeholder.
    expect(lookupNestedValue(ja, toolDescriptionKeyFor('btw', 'claude'))).toBe(
      `[要レビュー] ${CLAUDE_BTW}`
    );
    expect(lookupNestedValue(ja, toolDescriptionKeyFor('btw', 'codex'))).toBe(
      `[要レビュー] ${CODEX_BTW}`
    );
  });

  it('nests the split under the command name, leaving no stale flat string behind', () => {
    const result = reconcileCatalog(
      emptyCatalog(),
      [source('claude', CLAUDE_BTW), source('codex', CODEX_BTW)],
      { exclusions: [] }
    );
    const en = applyLocaleAdditions({} as LocaleDictionary, result.localeAdditions, (a) => a.en);

    expect(en).toEqual({
      slashCommands: {
        descriptions: { btw: { claude: CLAUDE_BTW, codex: CODEX_BTW } },
      },
    });
    // A JSON object cannot be a string at the same path, so the shared key must
    // be gone rather than merely unused — this is why a split moves both sides.
    expect(lookupNestedValue(en, 'slashCommands.descriptions.btw')).toBeUndefined();
  });

  it('leaves an uncontested command on the single shared key', () => {
    const shared = 'Choose the color theme';
    const result = reconcileCatalog(
      emptyCatalog(),
      [
        { tool: 'claude', ok: true, commands: [{ name: 'theme', description: shared }], warnings: [] },
        { tool: 'codex', ok: true, commands: [{ name: 'theme', description: shared }], warnings: [] },
      ],
      { exclusions: [] }
    );
    const en = applyLocaleAdditions({} as LocaleDictionary, result.localeAdditions, (a) => a.en);

    expect(en).toEqual({ slashCommands: { descriptions: { theme: shared } } });
  });
});

describe('the bundled catalog carries descriptionKey through verbatim', () => {
  // The override only works if standard-commands.ts passes the authored key
  // along instead of re-deriving it from the name. Until Issue #1767 no shipped
  // entry overrode anything, so this had to be checked on a synthetic entry;
  // /agents and /import now override for real (see the shipped-override test
  // below), and this stays as the minimal statement of the property.
  it('does not re-derive the key from the command name', () => {
    const overridden = toStandardCommand({
      name: 'btw',
      descriptionKey: toolDescriptionKeyFor('btw', 'codex'),
      category: 'standard-util',
      cliTools: ['codex'],
      isStandard: true,
      source: 'standard',
    });
    expect(overridden.descriptionKey).toBe('slashCommands.descriptions.btw.codex');
  });

  it('reconstructs every bundled entry with the key the catalog authored', () => {
    const raw = (catalogJson as SlashCommandsCatalog).commands;
    expect(STANDARD_COMMANDS.map((c) => c.descriptionKey)).toEqual(
      raw.map((entry) => entry.descriptionKey)
    );
  });

  // Issue #1767: the first shipped overrides. /agents and /import each exist on
  // claude and on another tool with genuinely different meanings, so both names
  // became per-tool objects in the dictionary. Resolution here goes through
  // lookupNestedValue — path traversal, the way next-intl resolves a dotted key —
  // rather than the flattened map the other guards use, because a dictionary that
  // stored "agents.claude" as one literal key would satisfy a flat lookup and
  // still render the raw key in the palette.
  it('resolves every shipped tool-scoped override against the real dictionaries', () => {
    const overridden = (catalogJson as SlashCommandsCatalog).commands.filter(
      (entry) => (entry.descriptionKey ?? '').split('.').length > 3
    );
    // Sorted so the pin survives entries being appended to the catalog; the
    // point is which names are split, not where they sit in the file.
    // Issue #1913 added 30 of these: /exit /login /logout /feedback /skills
    // /init /agent /plugin /memory /app /debug. Each one is a case where a tool
    // that joined the catalog means something different by the same command
    // name, so the flat key had to become a per-tool object and every claimant
    // had to be rewritten onto its own leaf.
    // Issue #2024: codex 0.149.0 dropped /agent (so `agent.codex` is gone) and
    // gained /agents (so `agents` grew a third leaf) plus /cd, whose codex
    // meaning differs from claude's — the first split this file records that a
    // *human* had to perform, because the engine refuses to split a key an
    // earlier release already translated.
    // Issue #2253: command-code claims a leaf on the nine names that were
    // already split (/agents /exit /feedback /import /init /login /logout
    // /memory /skills). Each is a name it means something of its own by —
    // "Exit Command Code", "Manage Command Code memory", "Log in to Command
    // Code or a provider" — and a split key cannot be re-flattened, so joining
    // is the only way in for a tool that arrives after the split.
    // catalog-reconcile 2026-09-06 (no issue; the Phase 1.5 leftover of the
    // v0.31.1 release): claude docs 2.1.261 gained /design, a name command-code
    // already held under the flat key. The two are different tools — Command
    // Code's is a "design partner for auditing, building, composing, and
    // shipping UI", claude's drafts artboards on a canvas and publishes them as
    // a Claude Design artifact — so `--check` reported a description-conflict
    // and the flat key was split by hand into `design.command-code` (the
    // shipped wording, unchanged) and `design.claude`.
    // catalog-reconcile 2026-09-12 (no issue; the Phase 1.5 leftover of the
    // v0.34.0 release, PR #2497): codex 0.154.0 added /worktree, a name
    // command-code already held under the flat key. The two are different
    // tools — codex starts or continues a conversation in a new worktree,
    // Command Code's creates, lists or switches git worktrees — so `--check`
    // reported a description-conflict and the flat key was split by hand into
    // `worktree.command-code` (the shipped wording, unchanged) and
    // `worktree.codex`.
    // Issue #2914 (the Phase 1.5 leftover of the v0.42.0 release): codex
    // 0.157.1 added /voice and /tui, names claude (and, for /voice, copilot)
    // already held under flat keys. codex's /voice also picks a voice through
    // `/voice settings` and its /tui chooses the TUI mode for the next launch,
    // so `--check` reported a description-conflict on both and the flat keys
    // were split by hand into `voice.claude` / `voice.copilot` / `tui.claude`
    // (the shipped wording, unchanged) plus `voice.codex` and `tui.codex`.
    // Issue #2922: agy 1.2.12 was read for the first time since 1.1.3 and adds
    // 33 commands. It takes its own leaf on the names that were already split
    // (/agents /exit /feedback /logout /skills /voice), and three flat keys are
    // split by hand because the shipped sentence is wrong for agy:
    // /keybindings (claude opens a shortcuts file), /remote-control (claude's
    // names claude.ai) and /title (codex configures title items). /learn is
    // split too: Command Code's opens a browser learn hub, agy's saves lessons
    // as skills or rules.
    // Issue #2944: OpenCode V2 (opencode2 2.0.18) takes its own leaf on the
    // names that were already split (/agents /cd /debug /exit /init /skills),
    // and four flat keys are split by hand because the shipped sentence is
    // wrong for v2: /open (agy opens a file; v2 opens a session or project),
    // /quit ("Exit Codex CLI"), /reload (Command Code restarts to apply an
    // update; v2 reloads configuration) and /settings (copilot also shows and
    // sets a single value). The existing claimant keeps its wording on its leaf.
    // Issue #3998: claude 2.1.312 added /restart, a name copilot already held
    // under the flat key. claude's restarts Claude Code, resumes the session and
    // applies an installed update; copilot's restarts the CLI keeping the
    // session — so `--check` reported a description-conflict and the flat key
    // was split by hand into `restart.copilot` (the shipped wording, unchanged)
    // and `restart.claude`.
    // Release prep for 0.62.0: claude 2.1.346 added /changelog (browse and search
    // the release notes), a name copilot, command-code and antigravity already
    // held ("Display the changelog for CLI versions") — split by hand into
    // `changelog.{claude,copilot,command-code,antigravity}`, shipped wording kept.
    // Release prep for 0.63.0: the claude docs table (read 2026-12-21) added /project
    // (set the claude.ai Project for this session's usage reports), a name
    // opencode-v2 already held ("Open a session or project") — split by hand into
    // `project.{claude,opencode-v2}`, shipped wording kept.
    expect(overridden.map((e) => e.descriptionKey).sort()).toEqual([
      'slashCommands.descriptions.agent.copilot',
      'slashCommands.descriptions.agents.antigravity',
      'slashCommands.descriptions.agents.claude',
      'slashCommands.descriptions.agents.codex',
      'slashCommands.descriptions.agents.command-code',
      'slashCommands.descriptions.agents.opencode',
      'slashCommands.descriptions.agents.opencode-v2',
      'slashCommands.descriptions.app.codex',
      'slashCommands.descriptions.app.copilot',
      'slashCommands.descriptions.cd.claude',
      'slashCommands.descriptions.cd.codex',
      'slashCommands.descriptions.cd.opencode-v2',
      'slashCommands.descriptions.changelog.antigravity',
      'slashCommands.descriptions.changelog.claude',
      'slashCommands.descriptions.changelog.command-code',
      'slashCommands.descriptions.changelog.copilot',
      'slashCommands.descriptions.debug.claude',
      'slashCommands.descriptions.debug.opencode',
      'slashCommands.descriptions.debug.opencode-v2',
      'slashCommands.descriptions.design.claude',
      'slashCommands.descriptions.design.command-code',
      'slashCommands.descriptions.exit.antigravity',
      'slashCommands.descriptions.exit.claude',
      'slashCommands.descriptions.exit.codex',
      'slashCommands.descriptions.exit.command-code',
      'slashCommands.descriptions.exit.copilot',
      'slashCommands.descriptions.exit.opencode',
      'slashCommands.descriptions.exit.opencode-v2',
      'slashCommands.descriptions.feedback.antigravity',
      'slashCommands.descriptions.feedback.claude',
      'slashCommands.descriptions.feedback.codex',
      'slashCommands.descriptions.feedback.command-code',
      'slashCommands.descriptions.feedback.copilot',
      'slashCommands.descriptions.import.claude',
      'slashCommands.descriptions.import.codex',
      'slashCommands.descriptions.import.command-code',
      'slashCommands.descriptions.init.claude',
      'slashCommands.descriptions.init.codex',
      'slashCommands.descriptions.init.command-code',
      'slashCommands.descriptions.init.copilot',
      'slashCommands.descriptions.init.opencode',
      'slashCommands.descriptions.init.opencode-v2',
      'slashCommands.descriptions.keybindings.antigravity',
      'slashCommands.descriptions.keybindings.claude',
      'slashCommands.descriptions.learn.antigravity',
      'slashCommands.descriptions.learn.command-code',
      'slashCommands.descriptions.login.claude',
      'slashCommands.descriptions.login.command-code',
      'slashCommands.descriptions.login.copilot',
      'slashCommands.descriptions.logout.antigravity',
      'slashCommands.descriptions.logout.claude',
      'slashCommands.descriptions.logout.codex',
      'slashCommands.descriptions.logout.command-code',
      'slashCommands.descriptions.logout.copilot',
      'slashCommands.descriptions.memory.claude',
      'slashCommands.descriptions.memory.command-code',
      'slashCommands.descriptions.memory.copilot',
      'slashCommands.descriptions.open.antigravity',
      'slashCommands.descriptions.open.opencode-v2',
      'slashCommands.descriptions.plugin.claude',
      'slashCommands.descriptions.plugin.copilot',
      'slashCommands.descriptions.project.claude',
      'slashCommands.descriptions.project.opencode-v2',
      'slashCommands.descriptions.quit.codex',
      'slashCommands.descriptions.quit.opencode-v2',
      'slashCommands.descriptions.recap.claude',
      'slashCommands.descriptions.recap.codex',
      'slashCommands.descriptions.reload.command-code',
      'slashCommands.descriptions.reload.opencode-v2',
      'slashCommands.descriptions.remote-control.antigravity',
      'slashCommands.descriptions.remote-control.claude',
      'slashCommands.descriptions.restart.claude',
      'slashCommands.descriptions.restart.copilot',
      'slashCommands.descriptions.settings.copilot',
      'slashCommands.descriptions.settings.opencode-v2',
      'slashCommands.descriptions.skills.antigravity',
      'slashCommands.descriptions.skills.claude',
      'slashCommands.descriptions.skills.codex',
      'slashCommands.descriptions.skills.command-code',
      'slashCommands.descriptions.skills.copilot',
      'slashCommands.descriptions.skills.opencode',
      'slashCommands.descriptions.skills.opencode-v2',
      'slashCommands.descriptions.title.antigravity',
      'slashCommands.descriptions.title.codex',
      'slashCommands.descriptions.tui.claude',
      'slashCommands.descriptions.tui.codex',
      'slashCommands.descriptions.voice.antigravity',
      'slashCommands.descriptions.voice.claude',
      'slashCommands.descriptions.voice.codex',
      'slashCommands.descriptions.voice.copilot',
      'slashCommands.descriptions.worktree.codex',
      'slashCommands.descriptions.worktree.command-code',
    ]);

    for (const locale of ['en', 'ja'] as const) {
      const dict = JSON.parse(
        fs.readFileSync(path.resolve(__dirname, `../../../locales/${locale}/worktree.json`), 'utf8')
      );
      for (const entry of overridden) {
        const text = resolveCommandDescription(asSlashCommand(entry), (key) =>
          lookupNestedValue(dict, key) ?? key
        );
        expect(text, `${locale} cannot resolve ${entry.descriptionKey}`).not.toBe(
          entry.descriptionKey
        );
        expect(text.length).toBeGreaterThan(0);
      }
    }
  });

  // Issue #2162: the decision this file records is not always a split. All
  // three claimants of /copy (claude, codex, copilot) were re-read against the
  // sources their attestations name, and they mean the same action on the same
  // object — put the model's latest output on the clipboard:
  //
  //   claude   docs `/copy [N]` — "Copy the last assistant response to clipboard"
  //   codex    slash_command.rs @ rust-v0.151.0 — "copy the last response, code block, or quote"
  //   copilot  `copilot help commands` 1.0.80 — "Copy the last response to the clipboard"
  //
  // What differs is only how far the selection may narrow (an [N] argument and a
  // code-block picker on claude, code blocks and quotes on codex, neither on
  // copilot) — the same kind of per-tool affordance the flat keys for /compact,
  // /resume and /diff already absorb. So the fix was to correct the one shared
  // sentence, not to split the key: it had been written from codex 0.149.1's
  // "copy last response as markdown", which rust-v0.151.0 retracted and which
  // neither claude nor copilot ever claimed. This pins both halves of that
  // decision, so a refresh cannot quietly split /copy or restore the markdown
  // claim without a human passing back through here.
  //
  // Issue #2253 adds a fourth claimant and leaves the decision standing:
  // command-code 1.40.1's own menu row reads "Copy the last response to the
  // clipboard", which is the shared sentence word for word.
  it('keeps /copy on one shared key, with no single-tool claim in the sentence', () => {
    const claimants = (catalogJson as SlashCommandsCatalog).commands.filter(
      (entry) => entry.name === 'copy'
    );
    expect(claimants.map((entry) => (entry.cliTools ?? []).join(','))).toEqual([
      'claude',
      'codex',
      'copilot',
      'command-code',
      'antigravity',
    ]);
    expect([...new Set(claimants.map((entry) => entry.descriptionKey))]).toEqual([
      'slashCommands.descriptions.copy',
    ]);

    for (const locale of ['en', 'ja'] as const) {
      const dict = JSON.parse(
        fs.readFileSync(path.resolve(__dirname, `../../../locales/${locale}/worktree.json`), 'utf8')
      );
      // Defined means it is still a flat string: lookupNestedValue returns
      // undefined for an object, which is what a split would leave here.
      const text = lookupNestedValue(dict, 'slashCommands.descriptions.copy');
      expect(text, `${locale} lost the shared /copy string`).toBeDefined();
      expect(text as string).not.toMatch(/markdown/i);
      // And every claimant still renders it, rather than the raw key.
      for (const entry of claimants) {
        expect(
          resolveCommandDescription(asSlashCommand(entry), (key) => lookupNestedValue(dict, key) ?? key)
        ).toBe(text);
      }
    }
  });

  it('resolves a synthetic overridden key through the renderer', () => {
    const overridden = asSlashCommand({
      name: 'btw',
      descriptionKey: toolDescriptionKeyFor('btw', 'codex'),
    });
    const dict = applyLocaleAdditions({} as LocaleDictionary, [
      { key: toolDescriptionKeyFor('btw', 'codex'), en: CODEX_BTW, ja: CODEX_BTW },
    ], (a) => a.en);

    expect(resolveCommandDescription(overridden, (key) => lookupNestedValue(dict, key) ?? key)).toBe(
      CODEX_BTW
    );
  });
});
