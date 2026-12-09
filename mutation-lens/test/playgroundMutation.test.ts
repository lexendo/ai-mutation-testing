import { deepStrictEqual, equal, rejects } from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseMutationProposal } from '../src/model/mutationProposal';
import { findTestTargets, parseTestSuggestion } from '../src/model/testSuggestion';
import { runWorkspaceMutation } from '../src/mutation/workspaceMutation';
import { captureTestCommand } from '../src/testing/capturedTestCommand';

const file = 'pricing.mjs';
const testFile = 'pricing.test.mjs';
const pricing = 'export function qualifiesForFreeShipping(subtotalInCents) { return subtotalInCents >= 5_000; }\n';
const pricingTests = [
  "import { test } from 'node:test';",
  "import { strictEqual } from 'node:assert/strict';",
  "import { qualifiesForFreeShipping } from './pricing.mjs';",
  "test('a small order pays for shipping', () => strictEqual(qualifiesForFreeShipping(4000), false));",
  '',
].join('\n');

async function createPricingFixture(t: TestContext): Promise<string> {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'lens-pricing-'));
  t.after(async () => {
    if (dirname(resolve(root)) === parent) await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, file), pricing);
  await writeFile(join(root, testFile), pricingTests);
  return root;
}

test('a failed baseline skips the model and removes the temporary copy', async (t) => {
  const playground = await createPricingFixture(t);
  const original = join(playground, file);
  const source = await readFile(original, 'utf8');
  let runs = 0;
  let workDir: string | undefined;
  const failed = { status: 'failed', passed: 2, failedTests: ['already failing'] } as const;
  const result = await runWorkspaceMutation(playground, { file, source }, {
    runTests: async (cwd, phase) => {
      workDir = cwd;
      runs++;
      equal(phase, 'baseline');
      equal(await readFile(join(cwd, file), 'utf8'), source);
      return { ...failed, failedTests: [...failed.failedTests] };
    },
    propose: async () => { throw new Error('The model should not be called'); },
  });
  deepStrictEqual(result, { baseline: failed });
  equal(runs, 1);
  await rejects(readFile(join(workDir!, file)), { code: 'ENOENT' });
});

test('the fixture suite reports the suggested test failing only on the mutation', async (t) => {
  const playground = await createPricingFixture(t);
  const original = join(playground, file);
  const source = await readFile(original, 'utf8');
  const expression = 'subtotalInCents >= 5_000';
  const start = source.indexOf(expression);
  const scope = { file, source, start, end: start + expression.length };
  const order: string[] = [];
  let workDir: string | undefined;
  const testBefore = await readFile(join(playground, testFile), 'utf8');
  const proposedTitle = 'Verify the exact shipping boundary in the isolated run';
  const addedTest = parseTestSuggestion(JSON.stringify({
    file: testFile, title: proposedTitle, function: 'qualifiesForFreeShipping', args: [5000], expected: true,
  }), findTestTargets(file, [{ file: testFile, content: testBefore }]));
  const result = await runWorkspaceMutation(playground, { file, source }, {
    addedTest,
    propose: async () => {
      order.push('model');
      return parseMutationProposal(JSON.stringify({
        original: expression,
        replacement: 'Math.floor(subtotalInCents / 100) > 50',
        reason: 'Moving the comparison to whole euros changes the free-shipping boundary.',
      }), scope);
    },
    runTests: async (cwd, phase) => {
      workDir = cwd;
      order.push(phase);
      const result = await captureTestCommand('node --test pricing.test.mjs', cwd);
      equal(await readFile(original, 'utf8'), source);
      return result;
    },
  });
  deepStrictEqual(order, ['baseline', 'model', 'mutant']);
  equal(result.baseline.status, 'passed');
  equal(result.mutant?.status, 'failed');
  equal(result.mutant?.status === 'failed' && result.mutant.failedTests.includes(proposedTitle), true);
  equal(await readFile(join(playground, testFile), 'utf8'), testBefore);
  await rejects(readFile(join(workDir!, file)), { code: 'ENOENT' });
});

test('a changed file is rejected before any test task starts', async (t) => {
  const playground = await createPricingFixture(t);
  const original = join(playground, file);
  const source = await readFile(original, 'utf8');
  await rejects(runWorkspaceMutation(playground, { file, source: source + '\n' }, {
    runTests: async () => { throw new Error('A task should not start'); },
    propose: async () => { throw new Error('The model should not be called'); },
  }), /source changed/i);
});

test('an independent Git repository uses its existing command and layout without a helper', async () => {
  const parent = resolve(tmpdir());
  const repo = await mkdtemp(join(parent, 'ml-external-repo-'));
  try {
    const init = spawnSync('git', ['init', '--quiet'], { cwd: repo, encoding: 'utf8' });
    equal(init.status, 0, init.stderr);
    const file = 'library/limit.js';
    const source = 'module.exports = (x) => x >= 10;\n';
    const testFile = 'checks/limit.test.js';
    const tests = [
      "const { test } = require('node:test');",
      "const { strictEqual } = require('node:assert/strict');",
      "const qualifies = require('../library/limit');",
      "test('the exact limit qualifies', () => strictEqual(qualifies(10), true));",
      '',
    ].join('\n');
    await mkdir(join(repo, 'library'));
    await mkdir(join(repo, 'checks'));
    await writeFile(join(repo, file), source);
    await writeFile(join(repo, testFile), tests);
    const command = 'node --test checks/limit.test.js';
    const result = await runWorkspaceMutation(repo, { file, source }, {
      runTests: (cwd) => captureTestCommand(command, cwd),
      propose: async () => ({ updatedSource: source.replace('>=', '>'), before: '>=', after: '>', reason: 'Boundary.' }),
    });
    deepStrictEqual(result.baseline, { status: 'passed', passed: 1, failedTests: [] });
    deepStrictEqual(result.mutant, {
      status: 'failed', passed: 0, failedTests: ['the exact limit qualifies'],
      failedTestLocations: [{ file: testFile, line: 4 }],
    });
    equal(await readFile(join(repo, file), 'utf8'), source);
    equal(await readFile(join(repo, testFile), 'utf8'), tests);
  } finally {
    if (dirname(resolve(repo)) === parent) await rm(repo, { recursive: true, force: true });
  }
});
