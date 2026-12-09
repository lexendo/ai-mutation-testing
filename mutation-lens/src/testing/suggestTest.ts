import * as vscode from 'vscode';
import type { MutationProposal, MutationScope } from '../model/mutationProposal';
import { buildTestSuggestionMessages, findTestLine, findTestTargets, parseTestSuggestion, type TestSuggestion } from '../model/testSuggestion';
import { requestMutationJson, resolveMutationModel, type ModelChoice } from '../model/vscodeModel';
import { assertMutationSourceCurrent, runWorkspaceMutation } from '../mutation/workspaceMutation';
import { runWorkspaceTests } from './capturedTestCommand';
import { readWorkspaceTestContext } from './testContext';

export async function suggestAndVerifyTest(options: {
  workspace: string;
  scope: MutationScope;
  command: string;
  proposal: MutationProposal;
  modelChoice: ModelChoice;
  token: vscode.CancellationToken;
  output: vscode.OutputChannel;
  onModelReady: (modelName: string) => void;
  onSuggestion: (suggestion: TestSuggestion) => void;
  onMutantStart: () => void;
}): Promise<TestSuggestion> {
  const { workspace, scope, command, proposal, modelChoice, token, output } = options;
  await assertMutationSourceCurrent(workspace, scope);
  if (token.isCancellationRequested) throw new vscode.CancellationError();
  const files = await readWorkspaceTestContext(workspace, scope.file, 'suggestion');
  const targets = findTestTargets(scope.file, files);
  if (!targets.length) {
    throw new Error('No discovered test file imports a function from this source file, node:test, and strictEqual.');
  }
  const model = await resolveMutationModel(modelChoice);
  options.onModelReady(model.name);
  const messages = buildTestSuggestionMessages({ ...scope, ...proposal }, targets);
  const response = await requestMutationJson(model, messages, token);
  const suggestion = parseTestSuggestion(response, targets);
  if (token.isCancellationRequested) throw new vscode.CancellationError();
  await assertMutationSourceCurrent(workspace, scope);
  options.onSuggestion(suggestion);

  const result = await runWorkspaceMutation(workspace, scope, {
    addedTest: suggestion,
    isCancelled: () => token.isCancellationRequested,
    propose: async () => proposal,
    runTests: (cwd, phase) => {
      if (phase === 'mutant') options.onMutantStart();
      return runWorkspaceTests(command, cwd, phase, token, output);
    },
  });
  if (token.isCancellationRequested) throw new vscode.CancellationError();
  if (result.baseline.status !== 'passed') {
    throw new Error('The proposed test did not pass on the original code. See Output → Mutation Lens.');
  }
  if (result.mutant?.status !== 'failed' || result.mutant.failedTests.length !== 1 ||
      result.mutant.failedTests[0] !== suggestion.title) {
    throw new Error('The runner did not confirm this exact test as the failure. See Output → Mutation Lens.');
  }
  return suggestion;
}

export async function addSuggestedTest(
  folder: vscode.WorkspaceFolder,
  source: { file: string; source: string },
  suggestion: TestSuggestion
): Promise<number | undefined> {
  const [sourceDocument, testDocument] = await Promise.all([
    vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, source.file)),
    vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, suggestion.file)),
  ]);
  if (sourceDocument.isDirty || testDocument.isDirty ||
      sourceDocument.getText() !== source.source || testDocument.getText() !== suggestion.original) {
    throw new Error('The source or test file changed. Save your changes and verify a new suggestion before adding it.');
  }

  const edit = new vscode.WorkspaceEdit();
  edit.insert(testDocument.uri, testDocument.positionAt(suggestion.original.length), suggestion.append);
  if (!await vscode.workspace.applyEdit(edit)) throw new Error('VS Code could not insert the suggested test.');
  if (!await testDocument.save()) throw new Error('The test was inserted in the editor. Save the file to keep it on disk.');
  return findTestLine(suggestion.file, testDocument.getText(), suggestion.title);
}
