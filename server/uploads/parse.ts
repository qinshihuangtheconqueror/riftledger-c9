/**
 * Bounded upload parser for GRID file downloads (JSON / JSONL).
 * Limits come from UPLOAD_LIMITS; nesting depth is checked by an iterative text scan *before*
 * JSON.parse so hostile deeply-nested payloads never reach the recursive parser.
 */
import { UPLOAD_LIMITS } from '../../src/domain/constants.js';

export type UploadFormat = 'JSON' | 'JSONL';

export type UploadErrorCode =
  | 'UPLOAD_TOO_LARGE'
  | 'UPLOAD_TOO_MANY_LINES'
  | 'UPLOAD_LINE_TOO_LARGE'
  | 'UPLOAD_EMPTY'
  | 'UPLOAD_MALFORMED_JSON'
  | 'UPLOAD_MALFORMED_JSONL'
  | 'UPLOAD_TOO_DEEP'
  | 'UPLOAD_UNSUPPORTED_TYPE';

export type UploadParseResult =
  | { readonly ok: true; readonly format: 'JSON'; readonly value: unknown; readonly bytes: number }
  | { readonly ok: true; readonly format: 'JSONL'; readonly lines: readonly unknown[]; readonly bytes: number }
  | { readonly ok: false; readonly status: 400 | 413; readonly code: UploadErrorCode; readonly message: string };

const fail = (status: 400 | 413, code: UploadErrorCode, message: string): UploadParseResult => ({ ok: false, status, code, message });

/**
 * Maximum bracket nesting of a JSON text, computed iteratively (string-aware, escape-aware).
 * Stops early once `limit` is exceeded.
 */
export function measureJsonDepth(text: string, limit: number = Number.POSITIVE_INFINITY): number {
  let depth = 0;
  let max = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (inString) {
      if (ch === 0x5c) i += 1; // backslash: skip escaped char
      else if (ch === 0x22) inString = false;
      continue;
    }
    if (ch === 0x22) inString = true;
    else if (ch === 0x7b || ch === 0x5b) {
      depth += 1;
      if (depth > max) {
        max = depth;
        if (max > limit) return max;
      }
    } else if (ch === 0x7d || ch === 0x5d) depth = Math.max(0, depth - 1);
  }
  return max;
}

function detectFormat(filename: string, content: string): UploadFormat | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.jsonl') || lower.endsWith('.ndjson')) return 'JSONL';
  if (lower.endsWith('.json')) return 'JSON';
  if (lower.includes('.') && !lower.endsWith('.txt')) return null;
  // No/neutral extension: a document whose first non-blank line is not standalone JSON => try JSON first.
  const trimmed = content.trimStart();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? '';
  try {
    JSON.parse(firstLine);
    return trimmed.includes('\n') ? 'JSONL' : 'JSON';
  } catch {
    return 'JSON';
  }
}

function parseJsonDocument(content: string, bytes: number): UploadParseResult {
  if (measureJsonDepth(content, UPLOAD_LIMITS.MAX_JSON_DEPTH) > UPLOAD_LIMITS.MAX_JSON_DEPTH) {
    return fail(400, 'UPLOAD_TOO_DEEP', `JSON nesting exceeds ${UPLOAD_LIMITS.MAX_JSON_DEPTH} levels.`);
  }
  try {
    return { ok: true, format: 'JSON', value: JSON.parse(content) as unknown, bytes };
  } catch {
    return fail(400, 'UPLOAD_MALFORMED_JSON', 'File is not valid JSON.');
  }
}

function parseJsonLines(content: string, bytes: number): UploadParseResult {
  const rawLines = content.split(/\r?\n/);
  const nonEmpty = rawLines.filter((l) => l.trim().length > 0).length;
  if (nonEmpty > UPLOAD_LIMITS.MAX_JSONL_LINES) {
    return fail(413, 'UPLOAD_TOO_MANY_LINES', `JSONL has ${nonEmpty} lines; the limit is ${UPLOAD_LIMITS.MAX_JSONL_LINES}.`);
  }
  const lines: unknown[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i] ?? '';
    if (line.trim().length === 0) continue;
    if (Buffer.byteLength(line, 'utf8') > UPLOAD_LIMITS.MAX_LINE_BYTES) {
      return fail(413, 'UPLOAD_LINE_TOO_LARGE', `JSONL line ${i + 1} exceeds ${UPLOAD_LIMITS.MAX_LINE_BYTES} bytes.`);
    }
    if (measureJsonDepth(line, UPLOAD_LIMITS.MAX_JSON_DEPTH) > UPLOAD_LIMITS.MAX_JSON_DEPTH) {
      return fail(400, 'UPLOAD_TOO_DEEP', `JSONL line ${i + 1} nesting exceeds ${UPLOAD_LIMITS.MAX_JSON_DEPTH} levels.`);
    }
    try {
      lines.push(JSON.parse(line) as unknown);
    } catch {
      return fail(400, 'UPLOAD_MALFORMED_JSONL', `JSONL line ${i + 1} is not valid JSON.`);
    }
  }
  if (lines.length === 0) return fail(400, 'UPLOAD_EMPTY', 'JSONL file contains no events.');
  return { ok: true, format: 'JSONL', lines, bytes };
}

export function parseUpload(filename: string, content: string): UploadParseResult {
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > UPLOAD_LIMITS.MAX_BYTES) {
    return fail(413, 'UPLOAD_TOO_LARGE', `Upload is ${bytes} bytes; the limit is ${UPLOAD_LIMITS.MAX_BYTES}.`);
  }
  if (content.trim().length === 0) return fail(400, 'UPLOAD_EMPTY', 'Upload is empty.');
  const format = detectFormat(filename, content);
  if (format === null) return fail(400, 'UPLOAD_UNSUPPORTED_TYPE', 'Only GRID .json and .jsonl files are supported.');
  return format === 'JSON' ? parseJsonDocument(content, bytes) : parseJsonLines(content, bytes);
}
