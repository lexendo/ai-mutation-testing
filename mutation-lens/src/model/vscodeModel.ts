import * as vscode from 'vscode';
import type { SidebarState } from '../sidebar/protocol';

const modelTimeoutMs = 60_000;
const defaultResponseLength = 4_000;
export type ModelChoice = NonNullable<SidebarState['selectedModel']>;

export async function pickMutationModel(): Promise<ModelChoice | undefined> {
  const models = await vscode.lm.selectChatModels();
  if (!models.length) {
    throw new Error('VS Code did not expose any model to Mutation Lens. Check Chat: Manage Language Models in this window.');
  }
  const picked = await vscode.window.showQuickPick(
    models.map(({ id, name, vendor }) => ({ label: name, description: vendor, detail: id, id, name, vendor })),
    { title: 'Mutation Lens: Choose model', matchOnDescription: true, matchOnDetail: true }
  );
  if (picked) return { id: picked.id, name: picked.name, vendor: picked.vendor };
}

export async function resolveMutationModel(choice: ModelChoice): Promise<vscode.LanguageModelChat> {
  const models = await vscode.lm.selectChatModels({ id: choice.id, vendor: choice.vendor });
  const model = models.find(({ id, vendor }) => id === choice.id && vendor === choice.vendor);
  if (!model) throw new Error(`${choice.name} (${choice.vendor}) is no longer available. Choose a model again.`);
  return model;
}

export async function requestMutationJson(
  model: vscode.LanguageModelChat,
  messages: readonly string[],
  token: vscode.CancellationToken,
  maxResponseLength = defaultResponseLength
): Promise<string> {
  if (token.isCancellationRequested) throw new vscode.CancellationError();
  const request = new vscode.CancellationTokenSource();
  let rejectStop!: (reason: Error) => void;
  const stop = new Promise<never>((_, reject) => { rejectStop = reject; });
  const cancellation = token.onCancellationRequested(() => {
    rejectStop(new vscode.CancellationError());
    request.cancel();
  });
  const timer = setTimeout(() => {
    rejectStop(new Error('The model did not respond in 60 seconds. Try again.'));
    request.cancel();
  }, modelTimeoutMs);

  try {
    return await Promise.race([streamResponse(model, messages, request.token, maxResponseLength), stop]);
  } finally {
    clearTimeout(timer);
    cancellation.dispose();
    request.cancel();
    request.dispose();
  }
}

async function streamResponse(
  model: vscode.LanguageModelChat,
  messages: readonly string[],
  token: vscode.CancellationToken,
  maxResponseLength: number
): Promise<string> {
  const response = await model.sendRequest(
    [vscode.LanguageModelChatMessage.User(messages.join('\n\n'))], {}, token
  );
  let result = '';
  for await (const fragment of response.text) {
    if (token.isCancellationRequested) throw new vscode.CancellationError();
    result += fragment;
    if (result.length > maxResponseLength) throw new Error('The model response exceeded the mutation proposal size limit.');
  }
  if (!result.trim()) {
    throw new Error(`${model.name} (${model.vendor}) returned no text through the VS Code model API. Choose another model or check the provider in this window.`);
  }
  return result;
}
