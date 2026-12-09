import { createHash } from 'node:crypto';
import ts from 'typescript';

export interface MutationScope {
  file: string;
  source: string;
  start: number;
  end: number;
  ranges?: readonly { start: number; end: number }[];
}

export interface MutationProposal {
  updatedSource: string;
  before: string;
  after: string;
  reason: string;
}

export interface ValidatedMutation extends MutationProposal {
  editKey: string;
  line: number;
}

export function parseMutationProposal(
  response: string, scope: MutationScope, tried?: ReadonlySet<string>
): ValidatedMutation {
  const value = readProposalJson(response.trim());
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('The model must return exactly one mutation object.');
  }
  const { original, replacement, reason } = value as Record<string, unknown>;
  if (typeof original !== 'string' || !original.trim() || typeof replacement !== 'string' ||
      typeof reason !== 'string' || !reason.trim() || reason.length > 400 || Object.keys(value).length !== 3) {
    throw new Error('The model must return original code, a replacement, and a short reason.');
  }

  const { file, source } = scope;
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const originalCode = original.replace(/\r?\n/g, eol);
  const replacementCode = replacement.replace(/\r?\n/g, eol);
  let start: number | undefined;
  for (const range of scope.ranges ?? [scope]) {
    const selectedCode = source.slice(range.start, range.end);
    const offset = selectedCode.indexOf(originalCode);
    if (offset === -1) continue;
    if (start !== undefined || selectedCode.indexOf(originalCode, offset + 1) !== -1) {
      throw new Error('The original code matches multiple places. Include enough code to identify one place.');
    }
    start = range.start + offset;
  }
  if (start === undefined) throw new Error('The original code must match text inside the allowed edit range.');
  if (originalCode === replacementCode) throw new Error('The replacement must change the original code.');

  const end = start + originalCode.length;
  const updatedSource = source.slice(0, start) + replacementCode + source.slice(end);
  const editKey = createHash('sha256').update(JSON.stringify([file, updatedSource])).digest('hex');
  if (tried?.has(editKey)) throw new Error('This mutation was already tried. Propose a different behavior change.');

  const { diagnostics } = ts.transpileModule(updatedSource, {
    fileName: file,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve },
  });
  const syntaxError = diagnostics?.find(({ category }) => category === ts.DiagnosticCategory.Error);
  if (syntaxError) {
    throw new Error(`The mutation produces invalid syntax. ${ts.flattenDiagnosticMessageText(syntaxError.messageText, ' ')}`);
  }

  let firstChange = 0;
  const sharedLength = Math.min(originalCode.length, replacementCode.length);
  while (firstChange < sharedLength && originalCode[firstChange] === replacementCode[firstChange]) firstChange++;
  const preview = lineAround(source, start, end);
  const left = Math.max(preview.start, start - 120);
  const right = Math.min(preview.end, end + 120);
  return {
    editKey,
    line: source.slice(0, start + firstChange).split(/\r\n|\r|\n/).length,
    updatedSource,
    before: source.slice(left, right),
    after: source.slice(left, start) + replacementCode + source.slice(end, right),
    reason: reason.trim(),
  };
}

export async function requestValidatedProposal<T>(
  parse: (response: string) => T,
  request: (validationError?: string) => Promise<string>
): Promise<T> {
  const first = await request();
  try {
    return parse(first);
  } catch (error) {
    const second = await request(error instanceof Error ? error.message : String(error));
    try {
      return parse(second);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`The model proposal was rejected after two attempts. ${detail}`);
    }
  }
}

export function readProposalJson(text: string): unknown {
  try { return JSON.parse(text); } catch { /* The model may wrap JSON in Markdown or prose. */ }

  const objects: unknown[] = [];
  let start = 0;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"' && depth > 0) {
      quoted = true;
    } else if (character === '{') {
      if (depth++ === 0) start = index;
    } else if (character === '}' && depth > 0 && --depth === 0) {
      try { objects.push(JSON.parse(text.slice(start, index + 1))); } catch { /* Ignore non-JSON braces. */ }
    }
  }
  if (objects.length === 1 && depth === 0) return objects[0];
  if (objects.length > 1) throw new Error('The model returned multiple JSON objects. Exactly one is required.');
  throw new Error(text ? 'The model did not return a valid JSON mutation.' : 'The model returned no response text.');
}

function lineAround(source: string, start: number, end: number): { start: number; end: number } {
  const next = source.indexOf('\n', end);
  return {
    start: start === 0 ? 0 : source.lastIndexOf('\n', start - 1) + 1,
    end: next === -1 ? source.length : next,
  };
}
