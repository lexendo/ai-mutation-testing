import { deepStrictEqual, equal, match } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { readWorkingTreeChanges } from '../src/git/workingTreeDiff';
import { describeMutationBlocks, prepareMutationBlocks } from '../src/model/mutationContext';
import { selectModelMutations } from '../src/model/selectMutation';
import { runWorkspaceMutation } from '../src/mutation/workspaceMutation';
import { describeGitChanges } from '../src/sidebar/gitChangesPreview';

test('Git changes include staged, unstaged and untracked code with exact ranges', async () => {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'lens-git-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  try {
    git('init', '--quiet');
    git('config', 'core.autocrlf', 'false');
    await mkdir(join(root, 'src'));
    await writeFile(join(root, '.gitignore'), 'ignored.ts\n');
    await writeFile(join(root, 'src', 'a.ts'), 'function a() {\n  const n = 1;\n  return n;\n}\n');
    await writeFile(join(root, 'src', 'removed.ts'), 'export const n = 2;\n');
    await writeFile(join(root, 'src', 'renamed.ts'), 'export const renamed = "kept";\n');
    git('add', '.');
    git('-c', 'user.name=Lens Test', '-c', 'user.email=lens@example.invalid', 'commit', '-qm', 'Baseline');
    await writeFile(join(root, 'src', 'a.ts'), 'function a() {\n  const n = 2;\n  return n;\n}\n');
    git('add', 'src/a.ts');
    await writeFile(join(root, 'src', 'a.ts'), 'function a() {\n  const n = 2;\n  return n + 1;\n}\n');
    await writeFile(join(root, 'src', 'b space.ts'), 'export const label = "new";\n');
    await writeFile(join(root, 'ignored.ts'), 'export const ignored = true;\n');
    await writeFile(join(root, 'src', 'a.test.ts'), 'export const test = true;\n');
    git('rm', '-q', 'src/removed.ts');
    git('mv', 'src/renamed.ts', 'src/new-name.ts');

    const changes = await readWorkingTreeChanges(root);
    deepStrictEqual(changes.map(({ file }) => file), ['src/a.ts', 'src/b space.ts']);
    const [tracked, added] = changes;
    deepStrictEqual(tracked.ranges.map(({ start, end }) => tracked.source.slice(start, end)),
      ['  const n = 2;\n  return n + 1;\n']);
    equal(tracked.ranges[0].previous, '  const n = 1;\n  return n;');
    equal(added.source.slice(added.ranges[0].start, added.ranges[0].end), added.source);
    deepStrictEqual(describeGitChanges(changes), [
      { file: 'src/a.ts', hunks: [{ firstLine: 2, lastLine: 3, before: '  const n = 1;\n  return n;',
        after: '  const n = 2;\n  return n + 1;' }] },
      { file: 'src/b space.ts', hunks: [{ firstLine: 1, lastLine: 1, before: '', after: 'export const label = "new";' }] },
    ]);
    deepStrictEqual((await readWorkingTreeChanges(join(root, 'src'))).map(({ file }) => file),
      ['a.ts', 'b space.ts']);

    const blocks = prepareMutationBlocks(changes);
    let runs = 0;
    const result = await runWorkspaceMutation(root, changes, {
      runTests: async (cwd, phase) => {
        runs++;
        equal(await readFile(join(cwd, tracked.file), 'utf8'), tracked.source);
        equal(await readFile(join(cwd, added.file), 'utf8'), phase === 'baseline'
          ? added.source : 'export const label = "mutated";\n');
        return { status: 'passed', failedTests: [] };
      },
      propose: async () => {
        const { nominations: [selected] } = await selectModelMutations(blocks, [], new Map(), 1, {
          maxInputTokens: 10_000,
          countTokens: async (message) => message.length,
          request: async () => JSON.stringify({ mutations: [{
            blockId: blocks.find(({ file }) => file === added.file)!.id,
            original: '"new"', replacement: '"mutated"', reason: 'Changes the label.',
          }] }),
        });
        return { ...selected.proposal, file: selected.scope.file };
      },
    });
    equal(runs, 2);
    equal(result.mutant?.status, 'passed');
    equal(await readFile(join(root, added.file), 'utf8'), added.source);
  } finally {
    if (dirname(resolve(root)) === parent) await rm(root, { recursive: true, force: true });
  }
});

test('the Git preview keeps separate change ranges and reports their current CRLF line numbers', () => {
  const source = 'function f() {\r\n  const a = 1;\r\n  const keep = 2;\r\n  return a + keep;\r\n}';
  const first = source.indexOf('  const a');
  const second = source.indexOf('  return');
  deepStrictEqual(describeGitChanges([{
    file: 'f.ts', source, ranges: [
      { start: first, end: source.indexOf('  const keep'), previous: '  const a = 0;' },
      { start: second, end: source.indexOf('}'), previous: '  return a;' },
    ],
  }]), [{ file: 'f.ts', hunks: [
    { firstLine: 2, lastLine: 2, before: '  const a = 0;', after: '  const a = 1;' },
    { firstLine: 4, lastLine: 4, before: '  return a;', after: '  return a + keep;' },
  ] }]);
});

test('two changes in one function expose its context and keep the gap between them read-only', async () => {
  const source = 'function f() {\n  const a = 1;\n  const keep = 2;\n  return a + keep;\n}\n';
  const changed = ['  const a = 1;', '  return a + keep;'];
  const blocks = prepareMutationBlocks([{
    file: 'f.ts', source, ranges: changed.map((code) => ({
      start: source.indexOf(code), end: source.indexOf(code) + code.length,
    })),
  }]);
  equal(blocks.length, 1);
  equal(blocks[0].code, source.trimEnd());
  const selection = await selectModelMutations(blocks, [], new Map(), 1, {
    maxInputTokens: 10_000,
    countTokens: async (message) => message.length,
    request: async () => JSON.stringify({ mutations: [{
      blockId: blocks[0].id, original: 'const keep = 2', replacement: 'const keep = 3', reason: 'Change the gap.',
    }] }),
  });
  equal(selection.nominations.length, 0);
  match(selection.rejected[0], /inside.*range/i);
});

test('each fitting batch nominates one mutation and only the final choice is returned', async () => {
  const source = 'export function first() { return 1; }\nexport function second() { return 2; }\n';
  const blocks = prepareMutationBlocks([{ file: 'functions.ts', source, ranges: [{ start: 0, end: source.length }] }]);
  equal(blocks.length, 2);
  const requests: number[][] = [];
  const batches: number[][] = [];
  const progress: number[] = [];
  const tests = [{ file: 'functions.test.ts', content: '// keep the entire test context' }];
  const { nominations: [selected] } = await selectModelMutations(blocks, tests, new Map(), 1, {
    maxInputTokens: 1,
    countTokens: async (message) => {
      const payload = JSON.parse(message.slice(message.indexOf('\n\n') + 2));
      return payload.blocks?.length ?? 1;
    },
    request: async ([, input]) => {
      const payload = JSON.parse(input);
      deepStrictEqual(payload.tests, tests);
      if (payload.choices) {
        requests.push(payload.choices.map(({ candidateId }: { candidateId: number }) => candidateId));
        return '{"candidateIds":[2]}';
      }
      const [block] = payload.blocks;
      requests.push([block.id]);
      return JSON.stringify({ mutations: [{
        blockId: block.id, original: 'return ' + block.id, replacement: 'return 0', reason: 'Changes the result.',
      }] });
    },
    onBatch: (ids) => batches.push(ids),
    onProgress: (reviewed) => progress.push(reviewed),
  });
  deepStrictEqual(requests, [[1], [2], [1, 2]]);
  deepStrictEqual(batches, [[1], [2]]);
  deepStrictEqual(progress, [1, 2]);
  equal(selected.proposal.updatedSource,
    'export function first() { return 1; }\nexport function second() { return 0; }\n');
});

test('a change in a large function includes its signature and the affected statement', () => {
  const changed = '  return discount >= 25;';
  const source = 'function eligible(discount: number) {\n' + '  discount += 1;\n'.repeat(500) + changed + '\n}\n';
  const start = source.indexOf(changed);
  const [block] = prepareMutationBlocks([{
    file: 'large.ts', source, ranges: [{ start, end: start + changed.length }],
  }]);
  equal(block.signature, 'function eligible(discount: number)');
  equal(block.code, 'return discount >= 25;');
  deepStrictEqual(describeMutationBlocks([block])[0], {
    id: 1, file: 'large.ts', context: 'statement', includesSignature: true,
    ranges: [{ firstLine: 502, lastLine: 502 }],
  });
});

test('block details identify the editable ranges inside a shared CRLF function context', () => {
  const source = 'function f() {\r\n  const n = 1;\r\n  const unchanged = 2;\r\n  return n;\r\n}\r\n';
  const ranges = ['  const n = 1;\r\n', '  return n;\r\n'].map((text) => {
    const start = source.indexOf(text);
    return { start, end: start + text.length };
  });
  deepStrictEqual(describeMutationBlocks(prepareMutationBlocks([{ file: 'f.ts', source, ranges }])), [{
    id: 1, file: 'f.ts', context: 'function', includesSignature: false,
    ranges: [{ firstLine: 2, lastLine: 2 }, { firstLine: 4, lastLine: 4 }],
  }]);
});
