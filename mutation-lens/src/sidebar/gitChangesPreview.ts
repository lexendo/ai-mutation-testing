import type { MutationInput } from '../model/mutationContext';
import type { GitChangeFile } from './protocol';

export function describeGitChanges(inputs: readonly MutationInput[]): GitChangeFile[] {
  return inputs.map(({ file, source, ranges }) => {
    let line = 1;
    let offset = 0;
    // Git returns the ranges in file order. Count each segment just once.
    const hunks = ranges.map(({ start, end, previous }) => {
      const firstLine = line + lineBreaks(source.slice(offset, start));
      const after = source.slice(start, end).replace(/\r?\n$/, '');
      const lastLine = firstLine + lineBreaks(after);
      line = lastLine + (source[end - 1] === '\n' ? 1 : 0);
      offset = end;
      return { firstLine, lastLine, before: previous ?? '', after };
    });
    return { file, hunks };
  });
}

function lineBreaks(text: string): number {
  return text.match(/\n/g)?.length ?? 0;
}
