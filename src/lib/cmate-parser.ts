/**
 * CMATE.md Parser
 * Issue #294: Schedule execution feature
 *
 * Parses CMATE.md files (Markdown table format) from worktree root directories.
 * Provides a generic table parser and a specialized schedule section parser.
 *
 * Security:
 * - Path traversal prevention (realpath + worktree directory validation)
 * - Unicode control character sanitization
 * - Name validation with strict pattern matching
 * - Cron expression validation
 */

import { realpath, readFile } from 'fs/promises';
import path from 'path';
import type { ScheduleEntry, CmateConfig } from '@/types/cmate';
import { isCliToolType } from '@/lib/cli-tools/types';
import { parseAndValidateCliToolColumn } from '@/lib/cmate-cli-tool-parser';
import {
  COMMAND_CODE_DIRECT_WRITE_TOOLS_DENIED,
  COMMAND_CODE_PRINT_GATED_TOOLS,
  isCommandCodeDirectWriteToolsDenied,
  isScheduleEnabled,
} from '@/lib/cmate-validator';
import {
  CLAUDE_PERMISSIONS,
  CODEX_SANDBOXES,
  COPILOT_PERMISSIONS,
  ANTIGRAVITY_PERMISSIONS,
  COMMAND_CODE_SCHEDULE_PERMISSIONS,
  OPENCODE_V2_PERMISSIONS,
  DEFAULT_PERMISSIONS,
  isScheduleSupportedCliTool,
} from '@/config/schedule-config';
import {
  CMATE_FILENAME,
  NAME_PATTERN,
  MAX_CRON_EXPRESSION_LENGTH,
  MAX_SCHEDULE_ENTRIES,
  sanitizeContent,
  isValidCronExpression,
} from '@/config/cmate-constants';
import { createLogger } from '@/lib/logger';

const logger = createLogger('cmate-parser');

// Re-export shared constants for backward compatibility
export {
  CMATE_FILENAME,
  NAME_PATTERN,
  MAX_CRON_EXPRESSION_LENGTH,
  MAX_SCHEDULE_ENTRIES,
  isValidCronExpression,
};


/** Minimum cron interval pattern (every minute) */
export const MIN_CRON_INTERVAL = '* * * * *';

// =============================================================================
// Sanitization
// =============================================================================

/**
 * Remove Unicode control characters from a string.
 * Preserves tabs (\t), newlines (\n), and carriage returns (\r).
 *
 * @param content - Raw string to sanitize
 * @returns Sanitized string with control characters removed
 */
export function sanitizeMessageContent(content: string): string {
  return sanitizeContent(content);
}

// =============================================================================
// Path Validation
// =============================================================================

/**
 * Validate that a CMATE.md file path is within the expected worktree directory.
 * Prevents path traversal attacks by resolving symlinks and verifying containment.
 *
 * @param filePath - Path to CMATE.md file
 * @param worktreeDir - Expected worktree directory
 * @returns true if path is valid and within worktree directory
 * @throws Error if path traversal is detected
 */
export async function validateCmatePath(
  filePath: string,
  worktreeDir: string
): Promise<boolean> {
  const realFilePath = await realpath(filePath);
  const realWorktreeDir = await realpath(worktreeDir);

  // Ensure the file is within the worktree directory
  if (
    !realFilePath.startsWith(realWorktreeDir + path.sep) &&
    realFilePath !== path.join(realWorktreeDir, CMATE_FILENAME)
  ) {
    throw Object.assign(
      new Error(
        `Path traversal detected: ${filePath} is not within ${worktreeDir}`
      ),
      { code: 'CMATE_OUTSIDE_WORKTREE' }
    );
  }

  return true;
}

// =============================================================================
// Generic Markdown Table Parser
// =============================================================================

/**
 * Parse a CMATE.md file into a generic structure.
 * Returns a Map where keys are section names (from ## headers)
 * and values are arrays of row data (each row is an array of cell values).
 *
 * [S1-010] Generic design: returns Map<string, string[][]>
 *
 * @param content - Raw CMATE.md file content
 * @returns Map of section name to table rows
 */
export function parseCmateFile(content: string): CmateConfig {
  const result: CmateConfig = new Map();
  const lines = content.split('\n');

  let currentSection: string | null = null;
  let headerParsed = false;
  let separatorParsed = false;

  for (const line of lines) {
    const trimmed = line.trim();

    // Detect section headers (## SectionName)
    const headerMatch = trimmed.match(/^##\s+(.+)$/);
    if (headerMatch) {
      currentSection = headerMatch[1].trim();
      headerParsed = false;
      separatorParsed = false;
      if (!result.has(currentSection)) {
        result.set(currentSection, []);
      }
      continue;
    }

    // Skip empty lines
    if (!trimmed) {
      continue;
    }

    // Skip non-table lines
    if (!trimmed.startsWith('|')) {
      continue;
    }

    if (!currentSection) {
      continue;
    }

    // Parse table row
    if (!headerParsed) {
      // First row is header - skip it
      headerParsed = true;
      continue;
    }

    if (!separatorParsed) {
      // Second row is separator (|---|---|) - skip it
      if (trimmed.match(/^\|[\s-:|]+\|$/)) {
        separatorParsed = true;
        continue;
      }
      // If it's not a separator, treat it as data
      separatorParsed = true;
    }

    // Parse data row
    const cells = trimmed
      .split('|')
      .slice(1, -1) // Remove leading and trailing empty strings from split
      .map((cell) => cell.trim());

    if (cells.length > 0) {
      result.get(currentSection)!.push(cells);
    }
  }

  return result;
}

// =============================================================================
// Schedule Section Parser
// =============================================================================

/**
 * Parse the Schedules section of a CMATE.md file into typed ScheduleEntry objects.
 *
 * Expected table format:
 * | Name | Cron | Message | CLI Tool | Enabled |
 * |------|------|---------|----------|---------|
 * | daily-review | 0 9 * * * | Review code changes | claude | true |
 *
 * Issue #2044: the CLI Tool cell may carry opencode's run options, e.g.
 * `opencode --agent plan --variant high`. See `cmate-cli-tool-parser.ts`.
 *
 * Entries with invalid names, cron expressions, or missing required fields
 * are silently skipped with a console.warn.
 *
 * @param rows - Raw table rows from parseCmateFile() for the Schedules section
 * @returns Array of validated ScheduleEntry objects
 */
export function parseSchedulesSection(rows: string[][]): ScheduleEntry[] {
  const entries: ScheduleEntry[] = [];

  for (const row of rows) {
    if (entries.length >= MAX_SCHEDULE_ENTRIES) {
      logger.warn('maximum-schedule-entries');
      break;
    }

    // Minimum required columns: Name, Cron, Message
    if (row.length < 3) {
      logger.warn('parse:insufficient-columns', { columnCount: row.length });
      continue;
    }

    const [name, cronExpression, message, rawCliTool, enabledStr, permissionStr] = row;

    // Validate name
    const sanitizedName = sanitizeMessageContent(name);
    if (!NAME_PATTERN.test(sanitizedName)) {
      logger.warn('parse:invalid-name', { name: sanitizedName });
      continue;
    }

    // Validate cron expression
    if (!isValidCronExpression(cronExpression)) {
      logger.warn('parse:invalid-cron', { name: sanitizedName, cron: cronExpression });
      continue;
    }

    // Sanitize message
    const sanitizedMessage = sanitizeMessageContent(message);
    if (!sanitizedMessage) {
      logger.warn('parse:empty-message', { name: sanitizedName });
      continue;
    }

    // Parse enabled (default: true)
    const enabled = isScheduleEnabled(enabledStr);

    // Parse and validate CLI tool column via shared pipeline (DR1-007)
    const { result: parsed, errors: cliToolErrors } = parseAndValidateCliToolColumn(rawCliTool || '');
    if (cliToolErrors.length > 0) {
      logger.warn('parse:invalid-cli-tool-column', { name: sanitizedName, errors: cliToolErrors });
      continue;
    }

    // Validate CLI tool ID [SEC-002]
    const resolvedCliToolId = parsed.cliToolId;
    if (!isCliToolType(resolvedCliToolId)) {
      logger.warn('parse:invalid-cli-tool', { name: sanitizedName, cliToolId: resolvedCliToolId });
      continue;
    }
    // Issue #2934: registered but not schedulable (SCHEDULE_UNSUPPORTED_CLI_TOOLS,
    // empty since #2974). Skipped like an unknown tool, so no run is built for it.
    if (!isScheduleSupportedCliTool(resolvedCliToolId)) {
      logger.warn('parse:unsupported-cli-tool', { name: sanitizedName, cliToolId: resolvedCliToolId });
      continue;
    }
    const defaultPermission = DEFAULT_PERMISSIONS[resolvedCliToolId] ?? '';
    let permission = permissionStr?.trim() || defaultPermission;

    // Validate permission against allowed values
    let allowedValues: readonly string[];
    switch (resolvedCliToolId) {
      case 'claude':
        allowedValues = CLAUDE_PERMISSIONS;
        break;
      case 'codex':
        allowedValues = CODEX_SANDBOXES;
        break;
      case 'copilot':
        allowedValues = COPILOT_PERMISSIONS;
        break;
      case 'antigravity':
        allowedValues = ANTIGRAVITY_PERMISSIONS;
        break;
      // Issue #2250: its own case, not a fall-through. #1914's rule is that a
      // tool with a permission vocabulary names itself here; inheriting the
      // no-flag branch would silently blank a valid `plan` / `auto-accept` cell.
      //
      // Issue #2454: the column vocabulary is the six-value
      // COMMAND_CODE_SCHEDULE_PERMISSIONS, not the five `--permission-mode`
      // choices. An empty cell therefore resolves to `yolo` through
      // `defaultPermission` above, which is the only value that lifts
      // `commandcode -p`'s print gate -- with any of the five modes the write
      // tools the agent calls directly are rejected while the run still
      // reports success (Issue #2576 warns about those rows below).
      case 'command-code':
        allowedValues = COMMAND_CODE_SCHEDULE_PERMISSIONS;
        break;
      // Issue #2974: `default` (no flag) / `auto` (`--auto`). An empty cell
      // resolves to `default`, so an `ask` rule fails the run rather than being
      // approved unattended.
      case 'opencode-v2':
        allowedValues = OPENCODE_V2_PERMISSIONS;
        break;
      case 'gemini':
      case 'vibe-local':
      case 'opencode':
      // Issue #1914: `default` sits with the no-flag tools, not with claude.
      // It used to resolve to CLAUDE_PERMISSIONS, so `opencode` -- which has no
      // permission flag at all -- accepted `acceptEdits`/`bypassPermissions`
      // and handed them to a CLI that has no such option. A tool added to
      // CLI_TOOL_IDS without its own case above now inherits "no permission
      // flags" instead of Claude's --permission-mode vocabulary.
      default:
        // No permission flags for these tools; only empty string is valid
        allowedValues = [];
        if (permission) {
          logger.warn('parse:permission-ignored', { name: sanitizedName, cliToolId: resolvedCliToolId, permission });
          permission = '';
        }
        break;
    }
    if (allowedValues.length > 0 && permission && !allowedValues.includes(permission)) {
      logger.warn('parse:invalid-permission', { name: sanitizedName, cliToolId: resolvedCliToolId, permission, defaultPermission });
      permission = defaultPermission;
    }

    // Issue #2576: CMATE.md edited by hand never shows the dialog note, so the
    // one reader every schedule goes through says it here. A warning, not a
    // skip -- a run that only reports its final answer is a legitimate use.
    // Disabled rows do not run, so they are not warned about (the same rule as
    // `collectScheduleWarnings`). schedule-manager re-parses when CMATE.md's
    // mtime changes (and when its mtime cache is empty, e.g. at startup), not on
    // every sync, so this does not repeat every minute. Issue #5042: the
    // exception is a branch whose DB write keeps failing -- it is re-parsed on
    // every pass, so this warning repeats too.
    //
    // Dependency direction: this server-only module imports the fs-free
    // cmate-validator, never the reverse -- the validator is bundled into
    // client components.
    if (enabled && isCommandCodeDirectWriteToolsDenied(resolvedCliToolId, permission)) {
      logger.warn('parse:command-code-direct-write-tools-denied', {
        code: COMMAND_CODE_DIRECT_WRITE_TOOLS_DENIED,
        name: sanitizedName,
        cliToolId: resolvedCliToolId,
        permission,
        deniedTools: [...COMMAND_CODE_PRINT_GATED_TOOLS],
      });
    }

    entries.push({
      name: sanitizedName,
      cronExpression: cronExpression.trim(),
      message: sanitizedMessage,
      cliToolId: resolvedCliToolId,
      enabled,
      permission,
      // Issue #2044: the opencode run options ride alongside the model. The
      // parser copies whatever `parseAndValidateCliToolColumn()` filled and
      // does not re-gate on the tool id — that gate lives in the column parser
      // (TOOLS_WITH_RUN_OPTIONS), and duplicating it here is how the copilot
      // model gate ended up in two places and drifted (#1914).
      model: parsed.model,
      agent: parsed.agent,
      variant: parsed.variant,
      continueSession: parsed.continueSession,
      title: parsed.title,
    });
  }

  return entries;
}

/**
 * Read and parse a CMATE.md file from a worktree directory.
 *
 * @param worktreeDir - Path to the worktree directory
 * @returns Parsed CmateConfig, or null if the file doesn't exist
 * @throws Error if path traversal is detected
 */
export async function readCmateFile(worktreeDir: string): Promise<CmateConfig | null> {
  const filePath = path.join(worktreeDir, CMATE_FILENAME);

  try {
    // Validate path before reading
    await validateCmatePath(filePath, worktreeDir);
    const content = await readFile(filePath, 'utf-8');
    return parseCmateFile(content);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return null;
    }
    throw error;
  }
}
