/**
 * Issue #4775 (PR2): the CLI's copy of the OpenCode V2 `--model` validator
 * (`src/cli/config/model-validation.ts`, kept free of server imports) must answer exactly as the
 * server's (`src/lib/cli-tools/opencode-v2-model.ts`), the way `model-validation-sync.test.ts`
 * holds the other three copies together.
 */

import { describe, expect, it } from 'vitest';
import {
  MAX_OPENCODE_V2_MODEL_NAME_LENGTH as CLI_MAX,
  OPENCODE_V2_MODEL_PATTERN as CLI_PATTERN,
  validateOpencodeV2ModelName as cliValidate,
} from '@/cli/config/model-validation';
import {
  MAX_OPENCODE_V2_MODEL_NAME_LENGTH,
  OPENCODE_V2_MODEL_PATTERN,
  parseOpencodeV2Model,
  validateOpencodeV2ModelName,
} from '@/lib/cli-tools/opencode-v2-model';

const SAMPLES = [
  'opencode-go/deepseek-v4.1-flash#max',
  'openrouter/anthropic/claude-x#high',
  'opencode-go/deepseek-v4.1-flash',
  'deepseek-v4.1-flash',
  'opencode-go/deepseek#max#low',
  '/model#max',
  'p/m#',
  'p/m#max\n',
  `p/${'m'.repeat(130)}#max`,
  '',
];

describe('OpenCode V2 --model validation: the CLI copy is the server\'s (Issue #4775)', () => {
  it('has the same pattern and the same limit', () => {
    expect(CLI_PATTERN.source).toBe(OPENCODE_V2_MODEL_PATTERN.source);
    expect(CLI_MAX).toBe(MAX_OPENCODE_V2_MODEL_NAME_LENGTH);
  });

  it.each(SAMPLES)('answers %j the same', (value) => {
    expect(cliValidate(value)).toEqual(validateOpencodeV2ModelName(value));
  });

  it('parses the provider at the first slash and requires the variant', () => {
    expect(parseOpencodeV2Model('openrouter/anthropic/claude-x#high')).toEqual({ providerID: 'openrouter', id: 'anthropic/claude-x', variant: 'high' });
    expect(parseOpencodeV2Model('opencode-go/deepseek-v4.1-flash')).toBeNull();
  });
});
