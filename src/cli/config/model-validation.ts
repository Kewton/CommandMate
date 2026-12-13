/**
 * Model Validation (CLI subset copy)
 * Issue #588: Subset of cmate-cli-tool-parser.ts for CLI build (DR2-002)
 * Issue #989: Added Antigravity model name validation (Phase B)
 * Issue #2771: Added Claude model name validation
 *
 * This file duplicates MODEL_NAME_PATTERN, MAX_MODEL_NAME_LENGTH,
 * ANTIGRAVITY_MODEL_NAME_PATTERN, MAX_ANTIGRAVITY_MODEL_NAME_LENGTH,
 * validateCopilotModelName, and validateAntigravityModelName from the
 * server-side module to avoid importing server-only dependencies in the CLI build.
 *
 * Cross-validation test: tests/unit/cli/config/model-validation-sync.test.ts
 * ensures these values stay in sync with the canonical source.
 */

/**
 * Copilot model name allowed pattern.
 * Must match copilot-constants.ts MODEL_NAME_PATTERN exactly.
 */
export const MODEL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9\-._/:]*$/;

/**
 * Maximum model name length.
 * Must match copilot-constants.ts MAX_MODEL_NAME_LENGTH exactly.
 */
export const MAX_MODEL_NAME_LENGTH = 128;

/**
 * Validate a Copilot model name (reject approach).
 * Must produce identical results to cmate-cli-tool-parser.ts validateCopilotModelName().
 *
 * @param modelName - Model name to validate
 * @returns Validation result
 */
export function validateCopilotModelName(modelName: string): { valid: boolean; reason?: string } {
  if (/[\x00-\x1f\x7f]/.test(modelName)) {
    return { valid: false, reason: 'Model name contains control characters' };
  }
  if (modelName.trim() === '') {
    return { valid: false, reason: 'Model name must not be empty' };
  }
  if (!MODEL_NAME_PATTERN.test(modelName)) {
    return { valid: false, reason: 'Model name contains invalid characters' };
  }
  if (modelName.length > MAX_MODEL_NAME_LENGTH) {
    return { valid: false, reason: `Model name exceeds ${MAX_MODEL_NAME_LENGTH} characters` };
  }
  return { valid: true };
}

/**
 * Antigravity model name allowed pattern (CLI subset copy).
 * Must match antigravity-constants.ts ANTIGRAVITY_MODEL_NAME_PATTERN exactly.
 */
export const ANTIGRAVITY_MODEL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9 ()./_-]*$/;

/**
 * Maximum Antigravity model name length.
 * Must match antigravity-constants.ts MAX_ANTIGRAVITY_MODEL_NAME_LENGTH exactly.
 */
export const MAX_ANTIGRAVITY_MODEL_NAME_LENGTH = 128;

/**
 * Validate an Antigravity model name (reject approach).
 * Must produce identical results to cmate-cli-tool-parser.ts validateAntigravityModelName().
 *
 * @param modelName - Model name to validate
 * @returns Validation result
 */
export function validateAntigravityModelName(modelName: string): { valid: boolean; reason?: string } {
  if (/[\x00-\x1f\x7f]/.test(modelName)) {
    return { valid: false, reason: 'Model name contains control characters' };
  }
  if (modelName.trim() === '') {
    return { valid: false, reason: 'Model name must not be empty' };
  }
  if (!ANTIGRAVITY_MODEL_NAME_PATTERN.test(modelName)) {
    return { valid: false, reason: 'Model name contains invalid characters' };
  }
  if (modelName.length > MAX_ANTIGRAVITY_MODEL_NAME_LENGTH) {
    return { valid: false, reason: `Model name exceeds ${MAX_ANTIGRAVITY_MODEL_NAME_LENGTH} characters` };
  }
  return { valid: true };
}

/**
 * OpenCode V2 model value pattern (CLI subset copy, Issue #4775 PR2):
 * `providerID/modelID#variant`, the variant required.
 * Must match opencode-v2-model.ts OPENCODE_V2_MODEL_PATTERN exactly.
 */
export const OPENCODE_V2_MODEL_PATTERN = /^([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._:/@+-]*)#([A-Za-z0-9][A-Za-z0-9._-]*)$/;

/**
 * Maximum OpenCode V2 model value length.
 * Must match opencode-v2-model.ts MAX_OPENCODE_V2_MODEL_NAME_LENGTH exactly.
 */
export const MAX_OPENCODE_V2_MODEL_NAME_LENGTH = 128;

/**
 * Validate an OpenCode V2 model value (reject approach).
 * Must produce identical results to opencode-v2-model.ts validateOpencodeV2ModelName().
 *
 * @param modelName - Model value to validate
 * @returns Validation result
 */
export function validateOpencodeV2ModelName(modelName: string): { valid: boolean; reason?: string } {
  if (/[\x00-\x1f\x7f]/.test(modelName)) {
    return { valid: false, reason: 'Model name contains control characters' };
  }
  if (modelName.length > MAX_OPENCODE_V2_MODEL_NAME_LENGTH) {
    return { valid: false, reason: `Model name exceeds ${MAX_OPENCODE_V2_MODEL_NAME_LENGTH} characters` };
  }
  if (!OPENCODE_V2_MODEL_PATTERN.test(modelName)) {
    return {
      valid: false,
      reason: 'OpenCode V2 model must be <providerID>/<modelID>#<variant> (for example opencode-go/deepseek-v4.1-flash#max; the variant is required)',
    };
  }
  return { valid: true };
}

/**
 * Claude model name allowed pattern (CLI subset copy).
 * Must match claude-constants.ts CLAUDE_MODEL_NAME_PATTERN exactly.
 */
export const CLAUDE_MODEL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9\-._/:@[\]]*$/;

/**
 * Maximum Claude model name length.
 * Must match claude-constants.ts MAX_CLAUDE_MODEL_NAME_LENGTH exactly.
 */
export const MAX_CLAUDE_MODEL_NAME_LENGTH = 128;

/**
 * Validate a Claude model name (reject approach).
 * Must produce identical results to cmate-cli-tool-parser.ts validateClaudeModelName().
 *
 * @param modelName - Model name to validate
 * @returns Validation result
 */
export function validateClaudeModelName(modelName: string): { valid: boolean; reason?: string } {
  if (/[\x00-\x1f\x7f]/.test(modelName)) {
    return { valid: false, reason: 'Model name contains control characters' };
  }
  if (modelName.trim() === '') {
    return { valid: false, reason: 'Model name must not be empty' };
  }
  if (!CLAUDE_MODEL_NAME_PATTERN.test(modelName)) {
    return { valid: false, reason: 'Model name contains invalid characters' };
  }
  if (modelName.length > MAX_CLAUDE_MODEL_NAME_LENGTH) {
    return { valid: false, reason: `Model name exceeds ${MAX_CLAUDE_MODEL_NAME_LENGTH} characters` };
  }
  return { valid: true };
}
