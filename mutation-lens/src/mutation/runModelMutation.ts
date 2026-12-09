import * as vscode from 'vscode';
import { describeMutationBlocks, prepareMutationBlocks, type MutationInput } from '../model/mutationContext';
import type { PreviousMutation } from '../model/mutationPrompt';
import { selectModelMutations, type MutationNomination } from '../model/selectMutation';
import type { ModelRunDetails } from '../model/runDiagnostics';
import { requestMutationJson, resolveMutationModel, type ModelChoice } from '../model/vscodeModel';
import { runWorkspaceTests } from '../testing/capturedTestCommand';
import { readWorkspaceTestContext } from '../testing/testContext';
import type { ReportedTestResult } from '../testing/testReport';
import { runWorkspaceMutations } from './workspaceMutation';

export const autoMutationLimit = 10;
type PlannedMutation = MutationNomination['proposal'] & { file: string; nomination: MutationNomination };

export async function runModelMutation(options: {
  workspace: string;
  inputs: readonly MutationInput[];
  command: string;
  modelChoice: ModelChoice;
  tried: ReadonlyMap<string, PreviousMutation>;
  limit: number;
  token: vscode.CancellationToken;
  output: vscode.OutputChannel;
  onBaseline: (result: ReportedTestResult) => void;
  onModelProgress: (text: string) => void;
  onPlan: (summary: string, details: ModelRunDetails) => void;
  onMutantStart: (nomination: MutationNomination, index: number, total: number) => void;
  onMutantResult: (nomination: MutationNomination, result: ReportedTestResult, baseline: ReportedTestResult) => void;
}) {
  const { workspace, inputs, command, modelChoice, tried, token, output } = options;
  const blocks = prepareMutationBlocks(inputs);
  if (!blocks.length) throw new Error('There is no added or modified TypeScript or JavaScript code to mutate.');
  return runWorkspaceMutations<PlannedMutation>(workspace, inputs, {
    onBaseline: options.onBaseline,
    isCancelled: () => token.isCancellationRequested,
    runTests: (cwd, phase) => runWorkspaceTests(command, cwd, phase, token, output, workspace),
    onMutantStart: ({ nomination }, index, total) => options.onMutantStart(nomination, index, total),
    onMutantResult: ({ nomination }, result, baseline) => options.onMutantResult(nomination, result, baseline),
    propose: async (cwd) => {
      options.onModelProgress('Preparing context for the model…');
      const tests = await readWorkspaceTestContext(cwd, inputs[0].file);
      const model = await resolveMutationModel(modelChoice);
      const responseLength = options.limit * 4_000;
      let reviewed = 0;
      let requests = 0;
      let rankingRequests = 0;
      let retries = 0;
      const batchBlockIds: number[][] = [];
      const countTokens = (message: string) => model.countTokens(vscode.LanguageModelChatMessage.User(message), token);
      const { nominations, rejected } = await selectModelMutations(blocks, tests, tried, options.limit, {
        maxInputTokens: model.maxInputTokens,
        countTokens,
        onBatch: (ids) => batchBlockIds.push(ids),
        request: async (messages, validationError) => {
          const ranking = reviewed === blocks.length;
          requests++;
          if (ranking) rankingRequests++;
          if (validationError) retries++;
          options.onModelProgress(!ranking
            ? model.name + ' is reviewing code blocks (' + reviewed + '/' + blocks.length + ')…'
            : model.name + ' is choosing among the proposed mutations…');
          if (validationError) {
            const retry = [...messages, 'The response was rejected. ' + validationError];
            if (await countTokens(retry.join('\n\n')) <= model.maxInputTokens) {
              return requestMutationJson(model, retry, token, responseLength);
            }
          }
          return requestMutationJson(model, messages, token, responseLength);
        },
        onProgress: (count) => { reviewed = count; },
      });
      for (const reason of rejected) output.appendLine(`[model] Skipped ${reason}`);
      if (rejected.length && !nominations.length) output.show(true);
      const selected = nominations.length;
      const summary = `${model.name} selected ${selected} ${selected === 1 ? 'mutation' : 'mutations'} to test.`;
      options.onPlan(summary, {
        batchBlockIds, blocks: describeMutationBlocks(blocks), testFiles: tests.length,
        requests, rankingRequests, retries, selected, skipped: rejected.length > 0,
      });
      return nominations.map((nomination) => ({
        ...nomination.proposal,
        file: nomination.scope.file,
        nomination,
      }));
    },
  });
}
