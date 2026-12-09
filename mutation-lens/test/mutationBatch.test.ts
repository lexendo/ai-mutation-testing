import { deepStrictEqual, equal, match, rejects } from 'node:assert/strict';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareMutationBlocks } from '../src/model/mutationContext';
import { parseMutationProposal } from '../src/model/mutationProposal';
import { selectModelMutations } from '../src/model/selectMutation';
import { runWorkspaceMutations } from '../src/mutation/workspaceMutation';

const source = 'export function eligible(n: number) { return n >= 5; }';
const input = { file: 'price.ts', source, ranges: [{ start: 0, end: source.length }] };
const blocks = prepareMutationBlocks([input]);
const answer = (blockId: number, replacement: string) => ({
  blockId, original: 'n >= 5', replacement, reason: 'Changes which boundary inputs qualify.',
});
const passed = { status: 'passed' as const, failedTests: [] as [] };

test('one Auto request keeps valid proposals and skips invalid and previously tried edits', async () => {
  const tried = parseMutationProposal(JSON.stringify({
    original: 'n >= 5', replacement: 'n >= 6', reason: 'Move the threshold.',
  }), blocks[0]);
  const requests: string[] = [];
  const result = await selectModelMutations(blocks, [], new Map([[tried.editKey, tried]]), 10, {
    maxInputTokens: 10_000,
    countTokens: async (prompt) => prompt.length,
    request: async ([instructions]) => {
      requests.push(instructions);
      return JSON.stringify({ mutations: [
        answer(1, 'n >= 6'), answer(1, 'n > 5'), answer(1, ')'), answer(1, 'n > 5'), answer(1, 'n >= 4'),
      ] });
    },
  });
  equal(requests.length, 1);
  match(requests[0], /up to 10/i);
  deepStrictEqual(result.nominations.map(({ proposal }) => proposal.after), [
    'export function eligible(n: number) { return n > 5; }',
    'export function eligible(n: number) { return n >= 4; }',
  ]);
  equal(result.rejected.length, 3);
});

test('Auto ranks 12 candidates from two batches and caps the run at 10', async () => {
  const second = { ...input, file: 'quantity.ts' };
  const batches = prepareMutationBlocks([input, second]);
  const requests: string[] = [];
  const result = await selectModelMutations(batches, [], new Map(), 10, {
    maxInputTokens: 1,
    countTokens: async (prompt) => {
      const payload = JSON.parse(prompt.slice(prompt.indexOf('\n\n') + 2));
      return payload.blocks?.length ?? 1;
    },
    request: async ([, data]) => {
      const payload = JSON.parse(data);
      if (payload.choices) {
        requests.push('rank');
        return JSON.stringify({ candidateIds: [12, 11, 10, 9, 8, 7, 6, 5, 4, 3] });
      }
      const [block] = payload.blocks;
      requests.push(block.file);
      return JSON.stringify({ mutations: [6, 7, 8, 9, 10, 11].map((n) => answer(block.id, 'n >= ' + n)) });
    },
  });
  deepStrictEqual(requests, ['price.ts', 'quantity.ts', 'rank']);
  equal(result.nominations.length, 10);
  equal(result.nominations[0].scope.file, 'quantity.ts');
  match(result.nominations[0].proposal.after, /n >= 11/);
});

test('an empty nomination is a successful search with no mutations to run', async () => {
  const result = await selectModelMutations(blocks, [], new Map(), 10, {
    maxInputTokens: 10_000,
    countTokens: async (prompt) => prompt.length,
    request: async () => '{"mutations":[]}',
  });
  deepStrictEqual(result.nominations, []);
  deepStrictEqual(result.rejected, []);
});

test('a batch runs the baseline once, restores source between mutants and stops on cancellation', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'lens-batch-'));
  const file = join(workspace, input.file);
  const other = { file: 'other.ts', source: source.replace('eligible', 'allowed') };
  const otherFile = join(workspace, other.file);
  t.after(async () => {
    await unlink(file);
    await unlink(otherFile);
    await rmdir(workspace);
  });
  await writeFile(file, source);
  await writeFile(otherFile, other.source);
  const seen: string[][] = [];
  let directory = '';
  let cancelled = false;
  const proposal = (file: string, original: string, value: number) => ({
    file, updatedSource: original.replace('>= 5', '>= ' + value),
    before: '>= 5', after: '>= ' + value, reason: 'Move the threshold.',
  });
  const result = await runWorkspaceMutations(workspace, [input, other], {
    isCancelled: () => cancelled,
    propose: async () => [proposal(input.file, source, 6), proposal(other.file, other.source, 7), proposal(input.file, source, 8)],
    runTests: async (cwd, phase) => {
      directory = cwd;
      seen.push([phase, await readFile(join(cwd, input.file), 'utf8'), await readFile(join(cwd, other.file), 'utf8')]);
      if (seen.length === 3) {
        cancelled = true;
        return { status: 'interrupted' };
      }
      return passed;
    },
  });
  deepStrictEqual(seen, [
    ['baseline', source, other.source],
    ['mutant', source.replace('>= 5', '>= 6'), other.source],
    ['mutant', source, other.source.replace('>= 5', '>= 7')],
  ]);
  deepStrictEqual(result.mutants, [passed, { status: 'interrupted' }]);
  equal(await readFile(file, 'utf8'), source);
  equal(await readFile(otherFile, 'utf8'), other.source);
  await rejects(readFile(join(directory, input.file)), { code: 'ENOENT' });
});
