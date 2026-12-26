/**
 * Tests outside the goal that pin files a contract's scope changes (Issue #4985).
 *
 * Read only: this module never writes, never runs a child process, and reads
 * files only inside the worktree given to it. It reports what it can see on
 * stderr of `contract.mjs generate`; a hit never changes the contract, its
 * exit code or the gates.
 *
 * Imported names are only `node:*` and `./glob-path.mjs` (guards/table-seal-branches-4664).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { expandBraces, hasBalancedBraces, matchesPath } from './glob-path.mjs';

const TEST_FILE = /\.(?:test|spec|oracle)\.tsx?$/;
const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist']);
const EXCLUDED_PREFIXES = ['changelog.d/', 'dev-reports/', '.commandmate/tasks/'];
const MAX_GLOB_FILES = 40;
const TEXT_BYTES_LIMIT = 1024 * 1024;

const NOT_SHOWN =
  'フォルダごと読む試験、複数のファイルをまとめた hash、組み立てたパス、関数や表の名前だけで固定する試験、import だけの試験、根の印が無く相対のパスで読む試験、正規表現や 12 字より短い字だけで固定する試験、toBeLessThan・toBeLessThanOrEqual でも bytes・size・byteLength(…) と 4 桁以上の数の比べでもない大きさの上限（byteLength の括弧の中に括弧が在る物を含む）は、ここに出ない。0 件は『無い』ではない';
const NOT_FOUND = '見つからなかった（無い事の証拠ではない）';

const isExcludedPath = (rel) =>
  EXCLUDED_PREFIXES.some((prefix) => rel === prefix.replace(/\/$/, '') || rel.startsWith(prefix));

function readError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').trim();
}

function normalizeScopePattern(pattern) {
  if (pattern.includes('\0')) return null;
  if (path.posix.isAbsolute(pattern) || /^[A-Za-z]:\//.test(pattern)) return null;
  const segments = pattern.split('/');
  if (segments.includes('..')) return null;
  let value = pattern;
  while (value.startsWith('./')) value = value.slice(2);
  value = value.replace(/\/+$/, '');
  if (value === '') return null;
  return value;
}

function hasGlobSegment(segment) {
  return segment.includes('*') || segment.includes('?');
}

function literalHead(segments) {
  let at = 0;
  while (at < segments.length && !hasGlobSegment(segments[at])) at += 1;
  return { head: segments.slice(0, at), rest: segments.slice(at) };
}

/** lstat every segment under root without following a symlink; stops at the first symlink or missing part. */
function inspectHead(root, head, skippedLinks) {
  let current = root;
  let stat = null;
  for (let i = 0; i < head.length; i += 1) {
    const segment = head[i];
    current = path.join(current, segment);
    let next;
    try {
      next = fs.lstatSync(current);
    } catch (error) {
      if (error && error.code === 'ENOENT') return { kind: 'missing' };
      throw error;
    }
    const rel = head.slice(0, i + 1).join('/');
    if (next.isSymbolicLink()) {
      skippedLinks.add(rel);
      return { kind: 'symlink' };
    }
    if (i < head.length - 1 && !next.isDirectory()) return { kind: 'missing' };
    stat = next;
  }
  return { kind: 'ok', stat };
}

function walkFiles(root, startRel, skippedLinks, visit) {
  const stack = [startRel];
  while (stack.length > 0) {
    const relDir = stack.pop();
    const entries = fs.readdirSync(relDir ? path.join(root, relDir) : root, { withFileTypes: true });
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        skippedLinks.add(rel);
        continue;
      }
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(rel);
      } else if (entry.isFile()) {
        visit(rel);
      }
    }
  }
}

function collectTests(root, skippedLinks) {
  const testsDir = path.join(root, 'tests');
  let stat;
  try {
    stat = fs.lstatSync(testsDir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  if (stat.isSymbolicLink()) {
    skippedLinks.add('tests');
    return [];
  }
  if (!stat.isDirectory()) return [];
  const found = [];
  const stack = ['tests'];
  while (stack.length > 0) {
    const relDir = stack.pop();
    const entries = fs.readdirSync(path.join(root, relDir), { withFileTypes: true });
    for (const entry of entries) {
      const rel = `${relDir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        skippedLinks.add(rel);
        continue;
      }
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(rel);
      } else if (entry.isFile() && TEST_FILE.test(rel)) {
        found.push(rel);
      }
    }
  }
  return found.sort();
}

function expandScope(root, scope, skippedLinks) {
  const matched = new Set();
  let missing = 0;
  let unsafe = 0;
  let overLimit = 0;
  for (const pattern of scope) {
    if (typeof pattern !== 'string') continue;
    const alternatives = hasBalancedBraces(pattern) ? expandBraces(pattern) : [pattern];
    if (alternatives === null) {
      unsafe += 1;
      continue;
    }
    const patternFiles = new Set();
    for (const rawAlternative of alternatives) {
      const alternative = normalizeScopePattern(rawAlternative);
      if (alternative === null) {
        unsafe += 1;
        continue;
      }
      if (isExcludedPath(alternative) || TEST_FILE.test(alternative)) continue;
      const segments = alternative.split('/');
      const { head, rest } = literalHead(segments);
      const headRel = head.join('/');
      if (headRel && isExcludedPath(headRel)) continue;
      const looked = inspectHead(root, head, skippedLinks);
      if (looked.kind === 'symlink') continue;
      const hasGlob = rest.length > 0;
      if (looked.kind === 'missing') {
        if (!hasGlob && !isExcludedPath(alternative) && !TEST_FILE.test(alternative)) missing += 1;
        continue;
      }
      if (!hasGlob) {
        if (looked.stat === null) continue;
        if (looked.stat.isFile()) {
          if (matchesPath(alternative, alternative)) patternFiles.add(alternative);
        } else if (looked.stat.isDirectory()) {
          walkFiles(root, headRel, skippedLinks, (rel) => {
            if (matchesPath(alternative, rel)) patternFiles.add(rel);
          });
        }
        continue;
      }
      if (looked.stat !== null && !looked.stat.isDirectory()) continue;
      walkFiles(root, headRel, skippedLinks, (rel) => {
        if (matchesPath(alternative, rel)) patternFiles.add(rel);
      });
    }
    if (patternFiles.size > MAX_GLOB_FILES) {
      overLimit += 1;
      continue;
    }
    for (const rel of patternFiles) matched.add(rel);
  }
  const files = [...matched].filter((rel) => !isExcludedPath(rel) && !TEST_FILE.test(rel)).sort();
  return { files, missing, unsafe, overLimit };
}

function scanSource(source) {
  const chars = source.split('');
  const tokens = [];
  const blank = (start, end) => {
    for (let at = start; at < end; at += 1) {
      if (chars[at] !== '\n' && chars[at] !== '\r') chars[at] = ' ';
    }
  };
  let at = 0;
  const length = source.length;
  while (at < length) {
    const ch = source[at];
    if (ch === '/' && source[at + 1] === '/') {
      const start = at;
      at += 2;
      while (at < length && source[at] !== '\n' && source[at] !== '\r') at += 1;
      blank(start, at);
      continue;
    }
    if (ch === '/' && source[at + 1] === '*') {
      const start = at;
      at += 2;
      while (at < length && !(source[at] === '*' && source[at + 1] === '/')) at += 1;
      if (at < length) at += 2;
      blank(start, at);
      continue;
    }
    if (ch === "'" || ch === '"') {
      const start = at;
      at += 1;
      let closed = false;
      while (at < length) {
        const c = source[at];
        if (c === '\\') {
          at += 2;
          continue;
        }
        if (c === ch) {
          closed = true;
          break;
        }
        if (c === '\n' || c === '\r') break;
        at += 1;
      }
      const raw = source.slice(start + 1, at);
      const end = closed ? at + 1 : at;
      tokens.push({ start, end, quote: ch, raw, value: decodeEscapes(raw), hasSub: false, template: false });
      at = end;
      continue;
    }
    if (ch === '`') {
      const start = at;
      at += 1;
      let closed = false;
      let hasSub = false;
      while (at < length) {
        const c = source[at];
        if (c === '\\') {
          at += 2;
          continue;
        }
        if (c === '`') {
          closed = true;
          break;
        }
        if (c === '$' && source[at + 1] === '{') {
          hasSub = true;
          at += 2;
          let depth = 1;
          while (at < length && depth > 0) {
            const inner = source[at];
            if (inner === '\\') {
              at += 2;
              continue;
            }
            if (inner === '/' && source[at + 1] === '/') {
              at += 2;
              while (at < length && source[at] !== '\n' && source[at] !== '\r') at += 1;
              continue;
            }
            if (inner === '/' && source[at + 1] === '*') {
              at += 2;
              while (at < length && !(source[at] === '*' && source[at + 1] === '/')) at += 1;
              if (at < length) at += 2;
              continue;
            }
            if (inner === '/') {
              const next = skipRegexLiteral(source, at);
              if (next !== -1) {
                at = next;
                continue;
              }
            }
            if (inner === "'" || inner === '"' || inner === '`') {
              const quote = inner;
              at += 1;
              while (at < length) {
                if (source[at] === '\\') {
                  at += 2;
                  continue;
                }
                if (source[at] === quote) {
                  at += 1;
                  break;
                }
                at += 1;
              }
              continue;
            }
            if (inner === '{') depth += 1;
            else if (inner === '}') depth -= 1;
            at += 1;
          }
          continue;
        }
        at += 1;
      }
      const raw = source.slice(start + 1, at);
      const end = closed ? at + 1 : at;
      tokens.push({ start, end, quote: '`', raw, value: hasSub ? '' : decodeEscapes(raw), hasSub, template: true });
      at = end;
      continue;
    }
    if (ch === '/') {
      const next = skipRegexLiteral(source, at);
      if (next !== -1) {
        at = next;
        continue;
      }
    }
    at += 1;
  }

  const base = chars.join('');
  const cleanedChars = base.split('');
  const values = [];
  const seenValues = new Set();
  for (const token of tokens) {
    const before = base.slice(Math.max(0, token.start - 300), token.start).replace(/\s+$/, '');
    const specifier =
      /(?:^|[^\w$])from$/.test(before) ||
      /(?:^|[^\w$])import$/.test(before) ||
      /(?:^|[^\w$])import\s*\($/.test(before) ||
      /(?:^|[^\w$])require\s*\($/.test(before) ||
      /(?:^|[^\w$])(?:vi|vitest)\s*\.\s*(?:mock|doMock|unmock)\s*\($/.test(before);
    if (specifier) {
      for (let pos = token.start; pos < token.end; pos += 1) {
        if (cleanedChars[pos] !== '\n' && cleanedChars[pos] !== '\r') cleanedChars[pos] = ' ';
      }
      token.excluded = true;
      continue;
    }
    token.excluded = false;
    if (token.hasSub) continue;
    if (token.raw.includes('\n') || token.raw.includes('\r')) continue;
    if (token.value.length < 12) continue;
    if (!seenValues.has(token.value)) {
      seenValues.add(token.value);
      values.push(token.value);
    }
  }
  const cleaned = cleanedChars.join('');
  const bareConnectors = importedBareConnectors(base);
  const masked = maskStringTokens(cleanedChars, tokens);
  const connectors = analyzeConnectorCalls(masked, tokens, bareConnectors);
  const pathChars = cleanedChars.slice();
  for (const token of connectors.hidden) {
    for (let pos = token.start; pos < token.end; pos += 1) {
      if (pathChars[pos] !== '\n' && pathChars[pos] !== '\r') pathChars[pos] = ' ';
    }
  }
  const pathText = pathChars.join('');
  const codeChars = cleanedChars.slice();
  for (const token of tokens) {
    for (let pos = token.start; pos < token.end; pos += 1) {
      if (codeChars[pos] !== '\n' && codeChars[pos] !== '\r') codeChars[pos] = ' ';
    }
  }
  const code = codeChars.join('');
  return {
    cleaned,
    pathText,
    code,
    values,
    joinPaths: connectors.joinPaths,
    numbers: extractNumbers(code),
    sizeLimits: sizeComparisonLimits(code),
    hasRoot: /process\s*\.\s*cwd\s*\(\s*\)|__dirname|\bimport\s*\.\s*meta\b/.test(code),
    hasSize: /\.size\b|\bbyteLength\b/.test(code),
    hasToBeLessThan: /\btoBeLessThan(?:OrEqual)?\b/.test(code),
  };
}

function looksLikeRegexStart(source, at) {
  let probe = at - 1;
  while (probe >= 0 && /\s/.test(source[probe])) probe -= 1;
  if (probe < 0) return true;
  const before = source[probe];
  if ('([{:;,=!?&|+-*%^~<>'.includes(before)) return true;
  if (before === '>' && source[probe - 1] === '=') return true;
  let wordEnd = probe;
  while (wordEnd >= 0 && /[A-Za-z0-9_$]/.test(source[wordEnd])) wordEnd -= 1;
  const word = source.slice(wordEnd + 1, probe + 1);
  return ['return', 'case', 'throw', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'yield', 'await'].includes(word);
}

function skipRegexLiteral(source, at) {
  if (!looksLikeRegexStart(source, at)) return -1;
  let probe = at + 1;
  let inClass = false;
  while (probe < source.length) {
    const c = source[probe];
    if (c === '\\') {
      probe += 2;
      continue;
    }
    if (c === '\n' || c === '\r') return -1;
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      probe += 1;
      while (probe < source.length && /[A-Za-z]/.test(source[probe])) probe += 1;
      return probe;
    }
    probe += 1;
  }
  return -1;
}

function decodeEscapes(raw) {
  let out = '';
  for (let at = 0; at < raw.length; at += 1) {
    const c = raw[at];
    if (c !== '\\') {
      out += c;
      continue;
    }
    at += 1;
    if (at >= raw.length) break;
    const escape = raw[at];
    if (escape === 'n') out += '\n';
    else if (escape === 'r') out += '\r';
    else if (escape === 't') out += '\t';
    else if (escape === 'b') out += '\b';
    else if (escape === 'f') out += '\f';
    else if (escape === 'v') out += '\v';
    else if (escape === '0') out += '\0';
    else if (escape === 'x' && /^[0-9a-fA-F]{2}$/.test(raw.slice(at + 1, at + 3))) {
      out += String.fromCharCode(parseInt(raw.slice(at + 1, at + 3), 16));
      at += 2;
    } else if (escape === 'u') {
      if (raw[at + 1] === '{') {
        const close = raw.indexOf('}', at + 2);
        if (close !== -1) {
          const code = parseInt(raw.slice(at + 2, close), 16);
          if (!Number.isNaN(code)) out += String.fromCodePoint(code);
          at = close;
        }
      } else if (/^[0-9a-fA-F]{4}$/.test(raw.slice(at + 1, at + 5))) {
        out += String.fromCharCode(parseInt(raw.slice(at + 1, at + 5), 16));
        at += 4;
      }
    } else if (escape === '\n') {
      // line continuation
    } else if (escape === '\r') {
      if (raw[at + 1] === '\n') at += 1;
    } else {
      out += escape;
    }
  }
  return out;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function importedBareConnectors(base) {
  const names = new Set();
  const pattern = /\bimport\s*(?:type\s+)?\{([^}]*)\}\s*from\s*(['"])([^'"]+)\2/g;
  for (const match of base.matchAll(pattern)) {
    const moduleName = match[3];
    if (moduleName !== 'path' && moduleName !== 'node:path') continue;
    for (const rawPiece of match[1].split(',')) {
      const piece = rawPiece.trim().replace(/^type\s+/, '');
      if (piece === '') continue;
      const parts = piece.split(/\s+as\s+/);
      const imported = parts[0].trim();
      const local = (parts[1] ?? imported).trim();
      if ((imported === 'join' || imported === 'resolve') && /^[A-Za-z_$][\w$]*$/.test(local)) names.add(local);
    }
  }
  return names;
}

function maskStringTokens(cleanedChars, tokens) {
  const masked = cleanedChars.slice();
  for (const token of tokens) {
    if (token.excluded) continue;
    const length = token.end - token.start;
    if (length < 2) continue;
    masked[token.start] = token.quote;
    masked[token.end - 1] = token.quote;
    for (let pos = token.start + 1; pos < token.end - 1; pos += 1) {
      if (masked[pos] !== '\n' && masked[pos] !== '\r') masked[pos] = 'x';
    }
  }
  return masked.join('');
}

function connectorCallStarts(masked, bareNames) {
  const patterns = [
    /(?<![\w$.])path\s*\.\s*posix\s*\.\s*(?:join|resolve)\s*\(/g,
    /(?<![\w$.])path\s*\.\s*(?:join|resolve)\s*\(/g,
  ];
  for (const name of bareNames) {
    patterns.push(new RegExp(`(?<![\\w$.])${escapeRegExp(name)}\\s*\\(`, 'g'));
  }
  const opens = new Set();
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(masked)) !== null) {
      opens.add(match.index + match[0].length - 1);
    }
  }
  return [...opens].sort((left, right) => left - right);
}

function splitCallArgs(masked, open, close) {
  const ranges = [];
  let depth = 0;
  let start = open + 1;
  const push = (from, to) => {
    let begin = from;
    let end = to;
    while (begin < end && /\s/.test(masked[begin])) begin += 1;
    while (end > begin && /\s/.test(masked[end - 1])) end -= 1;
    if (end > begin) ranges.push({ start: begin, end });
  };
  for (let at = open + 1; at < close; at += 1) {
    const c = masked[at];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if (c === ',' && depth === 0) {
      push(start, at);
      start = at + 1;
    }
  }
  push(start, close);
  return ranges;
}

function templateHeadSuffix(raw) {
  if (!raw.startsWith('${')) return null;
  let depth = 1;
  let at = 2;
  while (at < raw.length && depth > 0) {
    const c = raw[at];
    if (c === '\\') {
      at += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      at += 1;
      while (at < raw.length) {
        if (raw[at] === '\\') {
          at += 2;
          continue;
        }
        if (raw[at] === quote) {
          at += 1;
          break;
        }
        at += 1;
      }
      continue;
    }
    if (c === '{') depth += 1;
    else if (c === '}') depth -= 1;
    at += 1;
  }
  if (depth !== 0) return null;
  if (raw[at] !== '/') return null;
  const rest = raw.slice(at + 1);
  if (rest.includes('${')) return null;
  return decodeEscapes(rest);
}

function normalizeConnectorPath(values) {
  const joined = values.join('/');
  if (joined === '') return null;
  const normalized = path.posix.normalize(joined).replace(/^\/+/, '');
  const pieces = normalized.split('/');
  while (pieces.length > 0 && (pieces[0] === '..' || pieces[0] === '.' || pieces[0] === '')) pieces.shift();
  const result = pieces.join('/');
  if (result === '' || result === '.') return null;
  return result;
}

function analyzeConnectorCalls(masked, tokens, bareNames) {
  const joinPaths = new Set();
  const hidden = new Set();
  const tokenAt = new Map();
  for (const token of tokens) {
    if (!token.excluded) tokenAt.set(`${token.start}:${token.end}`, token);
  }
  for (const open of connectorCallStarts(masked, bareNames)) {
    let depth = 0;
    let close = -1;
    for (let at = open; at < masked.length; at += 1) {
      const c = masked[at];
      if (c === '(') depth += 1;
      else if (c === ')') {
        depth -= 1;
        if (depth === 0) {
          close = at;
          break;
        }
      }
    }
    if (close === -1) continue;
    const contributions = [];
    for (const range of splitCallArgs(masked, open, close)) {
      const token = tokenAt.get(`${range.start}:${range.end}`);
      if (!token) {
        contributions.push(null);
        continue;
      }
      hidden.add(token);
      if (token.template && token.hasSub) contributions.push(templateHeadSuffix(token.raw));
      else contributions.push(token.value);
    }
    let first = -1;
    for (let at = 0; at < contributions.length; at += 1) {
      if (contributions[at] !== null) {
        first = at;
        break;
      }
    }
    if (first === -1) continue;
    const run = [];
    for (let at = first; at < contributions.length; at += 1) {
      if (contributions[at] === null) break;
      run.push(contributions[at]);
    }
    if (run.length === 0) continue;
    const normalized = normalizeConnectorPath(run);
    if (normalized !== null) joinPaths.add(normalized);
  }
  return { joinPaths, hidden };
}

function extractNumbers(code) {
  const numbers = [];
  const pattern = /(?<![\w$])\d[\d_]*(?:\.\d[\d_]*)?/g;
  let match;
  while ((match = pattern.exec(code)) !== null) {
    const value = Number(match[0].replace(/_/g, ''));
    if (Number.isFinite(value)) numbers.push(value);
  }
  return numbers;
}

function sizeComparisonLimits(code) {
  const constants = new Map();
  for (const match of code.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*(\d[\d_]*)\s*;?/g)) {
    constants.set(match[1], Number(match[2].replace(/_/g, '')));
  }
  const limits = new Set();
  const compare = /(?:(?<![\w$])(?:[\w$]+\.)?(?:bytes|size)\b|(?<![\w$])byteLength\s*\([^()]*\))\s*(?:<=|>=|<|>)\s*(\d[\d_]*|[A-Z][A-Z0-9_]*)/g;
  for (const match of code.matchAll(compare)) {
    const operand = match[1];
    if (/^\d/.test(operand)) {
      const digits = operand.replace(/_/g, '');
      if (digits.length >= 4) limits.add(Number(digits));
    } else if (constants.has(operand)) {
      limits.add(constants.get(operand));
    }
  }
  return [...limits];
}

function prefixAllowsPath(before) {
  if (before.length === 0) return true;
  const last = before[before.length - 1];
  if (last === "'" || last === '"' || last === '`' || /\s/.test(last)) return true;
  if (before.endsWith('./') || before.endsWith('../')) return true;
  return /\$\{[^{}]*\}\/$/.test(before);
}

function suffixAllowsPath(after) {
  if (after.length === 0) return true;
  const next = after[0];
  if (/[\w-]/.test(next)) return false;
  if (next === '.' && after.length > 1 && /[A-Za-z0-9]/.test(after[1])) return false;
  return true;
}

function namedInText(text, rel) {
  let from = 0;
  while (from <= text.length) {
    const index = text.indexOf(rel, from);
    if (index === -1) return false;
    if (prefixAllowsPath(text.slice(0, index)) && suffixAllowsPath(text.slice(index + rel.length))) return true;
    from = index + 1;
  }
  return false;
}

function pathNamed(test, rel) {
  return test.joinPaths.has(rel) || namedInText(test.pathText, rel);
}

function qualifiesAsTextString(value, rel) {
  if (value === rel) return false;
  if (rel.endsWith(`/${value}`)) return false;
  let rest = value;
  while (rest.startsWith('./')) rest = rest.slice(2);
  while (rest.startsWith('../')) rest = rest.slice(3);
  rest = rest.replace(/^\$\{[^{}]*\}\//, '');
  while (rest.startsWith('./') || rest.startsWith('../')) {
    if (rest.startsWith('./')) rest = rest.slice(2);
    else rest = rest.slice(3);
  }
  return rest !== rel;
}

function sizeLimit(numbers, size) {
  let found = null;
  for (const value of numbers) {
    if (value < size) continue;
    if (value * 100 > size * 115) continue;
    if (found === null || value < found) found = value;
  }
  return found;
}

function mentionedTest(rel, scope, goal) {
  const base = rel.split('/').pop() ?? rel;
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`(?<![\\w.-])${escaped}(?![\\w-])`).test(goal)) return true;
  return scope.some((pattern) => {
    if (typeof pattern !== 'string') return false;
    try {
      return matchesPath(pattern, rel);
    } catch {
      return false;
    }
  });
}

/**
 * @param {{ issue?: number, scope?: string[] } | undefined} config
 * @param {{ worktree?: string, goal?: string }} [options]
 * @returns {string[]}
 */
export function scopePins(config, { worktree, goal = '' } = {}) {
  const issue = config && typeof config === 'object' ? config.issue : undefined;
  const at = `contract: pins: #${issue}:`;
  try {
    if (typeof worktree !== 'string' || worktree === '') {
      return [`${at} 調べていない: --worktree が無い`];
    }
    const root = path.resolve(worktree);
    let rootStat;
    try {
      rootStat = fs.lstatSync(root);
    } catch (error) {
      if (error && error.code === 'ENOENT') return [`${at} 調べていない: worktree が無い`];
      throw error;
    }
    if (!rootStat.isDirectory()) return [`${at} 調べていない: worktree がフォルダではない`];
    const skippedLinks = new Set();
    const testFiles = collectTests(root, skippedLinks);
    if (testFiles.length === 0) return [`${at} 調べていない: tests/ に試験が無い`];
    const scope = Array.isArray(config?.scope) ? config.scope : [];
    const goalText = typeof goal === 'string' ? goal : '';
    const expansion = expandScope(root, scope, skippedLinks);
    const files = [];
    let textSkipped = 0;
    for (const rel of expansion.files) {
      const buffer = fs.readFileSync(path.join(root, rel));
      const size = buffer.length;
      const sha = createHash('sha256').update(buffer).digest('hex');
      const skipText = size > TEXT_BYTES_LIMIT || buffer.includes(0);
      if (skipText) textSkipped += 1;
      files.push({ rel, size, sha, text: skipText ? null : buffer.toString('utf8') });
    }
    let largeTests = 0;
    const allTests = testFiles.map((rel) => {
      const bytes = fs.readFileSync(path.join(root, rel));
      const tooLarge = bytes.length > TEXT_BYTES_LIMIT;
      if (tooLarge) largeTests += 1;
      const source = tooLarge ? '' : bytes.toString('utf8');
      return { rel, source, tooLarge, isMentioned: mentionedTest(rel, scope, goalText) };
    });
    const mentioned = allTests.filter((test) => test.isMentioned).length;
    const shaList = files.map((file) => file.sha);
    const names = [...new Set(files.map((file) => path.posix.basename(file.rel)))].filter((name) => name !== '');
    const tests = allTests
      .filter(({ source, tooLarge }) => !tooLarge && (names.some((name) => source.includes(name)) || shaList.some((sha) => source.includes(sha))))
      .map(({ rel, source, isMentioned }) => ({ rel, isMentioned, ...scanSource(source) }));
    let nameOnly = 0;
    let anyHit = false;
    const shaHits = [];
    const sizeHits = [];
    const textHits = new Map();
    for (const test of tests) {
      const isMentioned = test.isMentioned;
      for (const file of files) {
        if (test.cleaned.includes(file.sha)) {
          anyHit = true;
          if (!isMentioned) shaHits.push({ file: file.rel, test: test.rel });
          continue;
        }
        if (!pathNamed(test, file.rel)) continue;
        if (test.hasRoot && test.hasSize && (test.hasToBeLessThan || test.sizeLimits.length > 0)) {
          let limit = test.hasToBeLessThan ? sizeLimit(test.numbers, file.size) : null;
          if (limit === null && test.sizeLimits.length > 0) limit = sizeLimit(test.sizeLimits, file.size);
          if (limit !== null) {
            anyHit = true;
            sizeHits.push({
              file: file.rel,
              test: test.rel,
              limit,
              size: file.size,
              remaining: limit - file.size,
              isMentioned,
            });
            continue;
          }
        }
        if (file.text !== null && test.hasRoot) {
          const matched = test.values.some(
            (value) => qualifiesAsTextString(value, file.rel) && file.text.includes(value)
          );
          if (matched) {
            anyHit = true;
            if (!isMentioned) {
              if (!textHits.has(file.rel)) textHits.set(file.rel, new Set());
              textHits.get(file.rel).add(test.rel);
            }
            continue;
          }
        }
        anyHit = true;
        nameOnly += 1;
      }
    }
    const notExpanded = expansion.unsafe + expansion.overLimit + skippedLinks.size;
    const unmentioned = testFiles.length - mentioned;
    const lines = [
      `${at} 引いたファイル=${files.length} まだ無いファイル=${expansion.missing} 引いていない=${notExpanded} 見た試験=${testFiles.length} 言及の無い試験=${unmentioned} 言及の在る試験=${mentioned} 名前だけ=${nameOnly} 飛ばした=${textSkipped} 大きい試験=${largeTests}（1 MB 超または NUL を含むファイルは [text] を見ない）`,
    ];
    shaHits.sort((left, right) => (left.file + left.test < right.file + right.test ? -1 : 1));
    for (const hit of shaHits) lines.push(`${at} [sha] ${hit.file} — ${hit.test}`);
    sizeHits.sort((left, right) => (left.file + left.test < right.file + right.test ? -1 : 1));
    for (const hit of sizeHits) {
      lines.push(
        `${at} [size] ${hit.file} 上限 ${hit.limit}・今 ${hit.size}・残り ${hit.remaining} bytes — ${hit.test}${hit.isMentioned ? '（言及あり）' : ''}`
      );
    }
    for (const file of [...textHits.keys()].sort()) {
      lines.push(`${at} [text] ${file} — ${[...textHits.get(file)].sort().join(', ')}`);
    }
    if (!anyHit) lines.push(`${at} ${NOT_FOUND}`);
    lines.push(`${at} ${NOT_SHOWN}`);
    return lines;
  } catch (error) {
    return [`${at} 調べていない: ${readError(error)}`];
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let lines;
  try {
    const input = JSON.parse(process.argv[2] ?? 'null');
    lines = scopePins(input, { worktree: input?.worktree, goal: input?.goal });
  } catch (error) {
    lines = [`contract: pins: #undefined: 調べていない: ${readError(error)}`];
  }
  process.stdout.write(JSON.stringify(lines));
}
