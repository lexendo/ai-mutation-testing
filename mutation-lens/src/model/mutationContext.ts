import ts from 'typescript';
import type { MutationScope } from './mutationProposal';
import type { MutationBlockDetails } from './runDiagnostics';

export interface MutationRange {
  start: number;
  end: number;
  previous?: string;
}

export interface MutationInput {
  file: string;
  source: string;
  ranges: readonly MutationRange[];
}

export interface MutationBlock extends MutationScope {
  id: number;
  code: string;
  signature?: string;
  contextKind: MutationBlockDetails['context'];
  ranges: MutationRange[];
}

const maxCodeLength = 6_000;
const maxSelectionChunk = 3_000;

export function prepareMutationBlocks(inputs: readonly MutationInput[]): MutationBlock[] {
  const blocks: MutationBlock[] = [];
  for (const { file, source, ranges } of inputs) {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    const functions: { start: number; end: number; body: number }[] = [];
    function collect(node: ts.Node): void {
      if (ts.isFunctionLike(node) && 'body' in node && node.body) {
        functions.push({ start: node.getStart(tree), end: node.end, body: node.body.getStart(tree) });
      }
      ts.forEachChild(node, collect);
    }
    collect(tree);
    functions.reverse();
    const boundaries = [...new Set(functions.flatMap(({ start, end }) => [start, end]))].sort((a, b) => a - b);
    const byContext = new Map<string, MutationBlock>();
    for (const range of ranges) {
      // Keep short functions whole, even when they contain nested functions.
      const containing = functions.find(({ start, end }) =>
        containsSelection(source, range, start, end));
      const cuts = containing && containing.end - containing.start <= maxCodeLength
        ? []
        : boundaries.filter((offset) => range.start < offset && offset < range.end);
      let start = range.start;
      for (const limit of [...cuts, range.end]) {
        while (start < limit) {
          let end = limit;
          if (end - start > maxCodeLength) {
            end = start + maxSelectionChunk;
            const newline = source.lastIndexOf('\n', end - 1);
            if (newline >= start) end = newline + 1;
          }
          const selection = { start, end, previous: range.previous?.slice(0, 800) };
          if (source.slice(start, end).trim()) {
            const fn = functions.find((candidate) =>
              containsSelection(source, selection, candidate.start, candidate.end));
            const wholeFunction = fn && fn.end - fn.start <= maxCodeLength ? fn : undefined;
            const context = wholeFunction ?? enclosingStatement(tree, selection) ?? selection;
            const contextKind = wholeFunction ? 'function' : context === selection ? 'fragment' : 'statement';
            const signature = fn && context !== fn ? source.slice(fn.start, fn.body).trim().slice(0, 800) : undefined;
            const key = JSON.stringify([context.start, context.end, signature]);
            let block = byContext.get(key);
            if (!block) {
              block = {
                id: blocks.length + 1, file, source,
                start: Math.min(start, context.start), end: Math.max(end, context.end),
                code: source.slice(context.start, context.end), signature, contextKind, ranges: [],
              };
              byContext.set(key, block);
              blocks.push(block);
            }
            block.start = Math.min(block.start, start);
            block.end = Math.max(block.end, end);
            block.ranges.push(selection);
          }
          start = end;
        }
      }
    }
  }
  return blocks;
}

export function describeMutationBlocks(blocks: readonly MutationBlock[]): MutationBlockDetails[] {
  const startsByFile = new Map<string, number[]>();
  return blocks.map(({ id, file, source, contextKind, signature, ranges }) => {
    let starts = startsByFile.get(file);
    if (!starts) {
      starts = [0];
      for (const match of source.matchAll(/\r\n|[\r\n\u2028\u2029]/g)) starts.push(match.index! + match[0].length);
      startsByFile.set(file, starts);
    }

    return {
      id, file, context: contextKind, includesSignature: Boolean(signature),
      ranges: ranges.map(({ start, end }) => ({
        firstLine: lineAtOffset(starts, start),
        lastLine: lineAtOffset(starts, end - 1),
      })),
    };
  });
}

function lineAtOffset(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] <= offset) low = middle;
    else high = middle;
  }
  return low + 1;
}

function containsSelection(source: string, range: MutationRange, start: number, end: number): boolean {
  return range.start < end && range.end > start
    && (range.start >= start || !source.slice(range.start, start).trim())
    && (range.end <= end || !source.slice(end, range.end).trim());
}

function enclosingStatement(tree: ts.SourceFile, selection: MutationRange): { start: number; end: number } | undefined {
  let context: { start: number; end: number } | undefined;
  function visit(node: ts.Node): void {
    if (!containsSelection(tree.text, selection, node.getFullStart(), node.end)) return;
    if (ts.isStatement(node) && !ts.isBlock(node) && node.end - node.getStart(tree) <= maxCodeLength) {
      context = { start: node.getStart(tree), end: node.end };
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return context;
}
