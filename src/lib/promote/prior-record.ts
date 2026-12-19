/**
 * Whether a destination already has the same text as a decision (Issue #4354 PR3a, design
 * `docs/design/mem-approval-4354.md` §4.3).
 *
 * Pure: no database, clock, filesystem, environment or child process is read, and the module
 * imports nothing. The caller reads the destination and passes its content here. Only an exact
 * normalized substring of 20 code points or more counts; a similar or reworded text does not.
 *
 * @module lib/promote/prior-record
 */

export interface PriorRecordSource {
  location: string;
  content: string;
}

export interface PriorRecordMatch {
  field: 'text' | 'quote';
  location: string;
  line: number;
}

export interface PriorRecordResult {
  matches: PriorRecordMatch[];
  checkedSources: number;
}

const MIN_CODE_POINTS = 20;

interface NormalizedContent {
  text: string;
  lineAtUnit: number[];
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

/**
 * R2-R4: NFC, trim each line's edges, collapse each run of JS `\s` (newlines, tabs, full-width
 * spaces, NBSP included) to one ASCII space, then trim both ends. Tracks the original line of
 * every output code unit so a match's start can be reported in the original content's lines.
 */
function normalizeWithLines(value: string): NormalizedContent {
  const nfc = value.normalize('NFC');
  const rawLines = nfc.split('\n');
  const chars: string[] = [];
  const lineOf: number[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    for (const char of trimmed) {
      chars.push(char);
      lineOf.push(i + 1);
    }
    if (i < rawLines.length - 1) {
      chars.push('\n');
      lineOf.push(i + 1);
    }
  }

  const text: string[] = [];
  const lineAtUnit: number[] = [];
  let previousWasSpace = false;
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i];
    if (/\s/.test(char)) {
      if (previousWasSpace) continue;
      previousWasSpace = true;
      if (text.length > 0) {
        text.push(' ');
        lineAtUnit.push(lineOf[i]);
      }
      continue;
    }
    previousWasSpace = false;
    text.push(char);
    for (let unit = 0; unit < char.length; unit += 1) {
      lineAtUnit.push(lineOf[i]);
    }
  }
  if (text[text.length - 1] === ' ') {
    text.pop();
    lineAtUnit.pop();
  }
  return { text: text.join(''), lineAtUnit };
}

export function normalizeForPriorRecord(value: string): string {
  return normalizeWithLines(value).text;
}

interface PriorField {
  field: 'text' | 'quote';
  normalized: string;
}

export function findPriorRecord(
  decision: { text: string; quote?: string | null },
  sources: readonly PriorRecordSource[]
): PriorRecordResult {
  const fields: PriorField[] = [];
  const text = normalizeForPriorRecord(decision.text);
  if (codePointLength(text) >= MIN_CODE_POINTS) {
    fields.push({ field: 'text', normalized: text });
  }
  if (decision.quote != null) {
    const quote = normalizeForPriorRecord(decision.quote);
    if (codePointLength(quote) >= MIN_CODE_POINTS) {
      fields.push({ field: 'quote', normalized: quote });
    }
  }

  const matches: PriorRecordMatch[] = [];
  if (fields.length > 0) {
    for (const source of sources) {
      const content = normalizeWithLines(source.content);
      for (const field of fields) {
        const index = content.text.indexOf(field.normalized);
        if (index < 0) continue;
        matches.push({ field: field.field, location: source.location, line: content.lineAtUnit[index] ?? 1 });
      }
    }
  }
  return { matches, checkedSources: sources.length };
}
