import { deepStrictEqual, equal, rejects } from 'node:assert/strict';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseMutationProposal } from '../src/model/mutationProposal';
import { MutationHistory } from '../src/mutation/mutationHistory';
import { assertMutationSourceCurrent } from '../src/mutation/workspaceMutation';

const source = 'export const eligible = (amount: number) => amount >= 5;';
const scope = { file: 'price.ts', source, start: 0, end: source.length };
const baseline = { status: 'passed' as const, passed: 2, failedTests: [] as [] };

function proposal(replacement: string) {
  return parseMutationProposal(JSON.stringify({ original: '>=', replacement, reason: 'Change the boundary.' }), scope);
}

test('opening an older mutation retrieves its original edit, command and outcome', () => {
  const history = new MutationHistory();
  const older = history.record('editor selection', {
    scope, proposal: proposal('>'), command: 'npm test -- pricing', baseline, mutant: baseline,
    modelSummary: 'Pricing scope',
  });
  const newer = history.record('Git changes', {
    scope, proposal: proposal('<'), command: 'npm test', baseline,
    mutant: { status: 'failed', passed: 1, failedTests: ['accepts a large order'] },
    modelSummary: 'Git scope',
  });

  deepStrictEqual(history.list().map(({ id }) => id), [newer.id, older.id]);
  const reopened = history.get(older.id);
  equal(reopened?.command, 'npm test -- pricing');
  equal(reopened?.scope.source, source);
  equal(reopened?.proposal.updatedSource, 'export const eligible = (amount: number) => amount > 5;');
  equal(reopened?.mutant.status, 'passed');
  deepStrictEqual(history.get(newer.id)?.mutant, { status: 'failed', passed: 1, failedTests: ['accepts a large order'] });
  deepStrictEqual([...history.tried('editor selection').keys()], [older.proposal.editKey]);
});

test('reset forgets entries and tried edits without reusing stale result IDs', () => {
  const history = new MutationHistory();
  const record = {
    scope, proposal: proposal('>'), command: 'npm test', baseline, mutant: baseline, modelSummary: 'Pricing scope',
  };
  const previous = history.record('editor selection', record);
  history.record('Git changes', record);

  history.clear();

  deepStrictEqual(history.list(), []);
  equal(history.tried('editor selection').size, 0);
  equal(history.tried('Git changes').size, 0);
  equal(history.get(previous.id), undefined);
  const retried = history.record('editor selection', record);
  equal(history.get(previous.id), undefined);
  equal(history.get(retried.id)?.proposal.editKey, previous.proposal.editKey);
});

test('a saved source change or removal makes a recorded mutation stale', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'lens-history-'));
  const file = join(workspace, scope.file);
  t.after(async () => {
    await unlink(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await rmdir(workspace);
  });
  await writeFile(file, source);
  await assertMutationSourceCurrent(workspace, scope);
  await writeFile(file, source.replace('5', '7'));
  await rejects(assertMutationSourceCurrent(workspace, scope), /price\.ts.*rerun the mutation/i);
  await unlink(file);
  await rejects(assertMutationSourceCurrent(workspace, scope), /price\.ts.*rerun the mutation/i);
});
