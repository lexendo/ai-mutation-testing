import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, relative } from 'node:path';
import * as vscode from 'vscode';
import { readWorkingTreeChanges } from '../git/workingTreeDiff';
import type { MutationInput } from '../model/mutationContext';
import type { TestSuggestion } from '../model/testSuggestion';
import { pickMutationModel, type ModelChoice } from '../model/vscodeModel';
import { MutationHistory, type MutationHistoryEntry } from '../mutation/mutationHistory';
import { autoMutationLimit, runModelMutation } from '../mutation/runModelMutation';
import { isSupportedSource, isTestFile } from '../mutation/workspaceMutation';
import { addSuggestedTest, suggestAndVerifyTest } from '../testing/suggestTest';
import type { ReportedTestResult } from '../testing/testReport';
import { describeGitChanges } from './gitChangesPreview';
import type { MutationMode, RunMessage, SelectionPreview, SidebarRequest, SidebarState, SourceLocation } from './protocol';

export const sidebarId = 'mutationLens.sidebar';
const maxCommandLength = 2_000;
const modelKey = 'mutationLens.selectedModel';
const mutationModeKey = 'mutationLens.mutationMode';

interface SelectedCode {
  preview: SelectionPreview;
  folder: vscode.WorkspaceFolder;
  settingsKey: string;
  modelInput?: MutationInput;
}

interface TestFollowUp {
  suggestedTest?: SidebarState['suggestedTest'];
  suggestionStatus?: RunMessage;
  verifiedTest?: TestSuggestion;
  added?: boolean;
}

export class MutationSidebar implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private selection?: SelectedCode;
  private nextSelectionId = 0;
  private nextGitPreviewRevision = 0;
  private gitPreviewAbort?: AbortController;
  private state: SidebarState = { command: '', busy: false };
  private cancellation?: vscode.CancellationTokenSource;
  private choosingModel = false;
  private readonly histories = new Map<string, MutationHistory>();
  private readonly followUps = new WeakMap<MutationHistoryEntry, TestFollowUp>();

  private historyFor(folder: vscode.WorkspaceFolder): MutationHistory {
    const key = folder.uri.toString();
    let history = this.histories.get(key);
    if (!history) {
      history = new MutationHistory();
      this.histories.set(key, history);
    }
    return history;
  }

  private historyItems(folder: vscode.WorkspaceFolder): SidebarState['mutationHistory'] {
    return this.historyFor(folder).list().map(({ id, scope, proposal, mutant }) => ({
      id,
      file: scope.file,
      line: proposal.line,
      before: proposal.before,
      after: proposal.after,
      outcome: mutant.status === 'passed' ? 'Survived' : mutant.status === 'failed' ? 'Caught' : 'Unverified',
    }));
  }

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly workspaceState: vscode.Memento,
    private readonly testOutput: vscode.OutputChannel
  ) {
    this.state.selectedModel = workspaceState.get<ModelChoice>(modelKey);
    this.state.mutationMode = workspaceState.get<string>(mutationModeKey) === 'auto' ? 'auto' : 'single';
  }

  async resolveWebviewView(view: vscode.WebviewView): Promise<void> {
    this.view = view;
    const assets = vscode.Uri.joinPath(this.extensionUri, 'media');
    const scripts = vscode.Uri.joinPath(this.extensionUri, 'dist', 'sidebar');
    view.webview.options = { enableScripts: true, localResourceRoots: [assets, scripts] };
    const messages = view.webview.onDidReceiveMessage((message: unknown) => {
      this.receive(message);
    });
    view.onDidDispose(() => {
      messages.dispose();
      if (this.view === view) this.view = undefined;
    });

    const template = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(assets, 'sidebar.html'));
    const nonce = randomUUID();
    view.webview.html = Buffer.from(template).toString('utf8')
      .replaceAll('{{cspSource}}', view.webview.cspSource)
      .replaceAll('{{nonce}}', nonce)
      .replace('{{styleUri}}', view.webview.asWebviewUri(vscode.Uri.joinPath(assets, 'sidebar.css')).toString())
      .replace('{{scriptUri}}', view.webview.asWebviewUri(vscode.Uri.joinPath(scripts, 'client.js')).toString());
  }

  async selectCode(): Promise<void> {
    if (this.state.busy) {
      await vscode.window.showWarningMessage('Mutation Lens: Wait for the current run or cancel it.');
      return;
    }
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) {
      await vscode.window.showWarningMessage('Mutation Lens: Select some code first.');
      return;
    }
    const { document, selection } = editor;
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    if (!folder) {
      await vscode.window.showWarningMessage('Mutation Lens: Open the project folder before running tests.');
      return;
    }

    const file = relative(folder.uri.fsPath, document.uri.fsPath).replaceAll('\\', '/');
    const canMutate = folder.uri.scheme === 'file' && document.uri.scheme === 'file'
      && isSupportedSource(file) && !isTestFile(file);
    const modelInput = canMutate ? {
      file, source: document.getText(),
      ranges: [{ start: document.offsetAt(selection.start), end: document.offsetAt(selection.end) }],
    } : undefined;
    const preview: SelectionPreview = {
      kind: 'editor',
      id: ++this.nextSelectionId,
      file,
      firstLine: selection.start.line + 1,
      lastLine: selection.end.line > selection.start.line && selection.end.character === 0
        ? selection.end.line
        : selection.end.line + 1,
      snippet: document.getText(selection),
      modelAvailable: canMutate,
    };
    await this.setSelection(folder, preview, modelInput);
  }

  async selectGitChanges(): Promise<void> {
    if (this.state.busy || !vscode.workspace.isTrusted) return;
    const editor = vscode.window.activeTextEditor;
    const activeFolder = editor && vscode.workspace.getWorkspaceFolder(editor.document.uri);
    const localFolders = vscode.workspace.workspaceFolders?.filter(({ uri }) => uri.scheme === 'file') ?? [];
    if (!localFolders.length) {
      await vscode.window.showWarningMessage('Mutation Lens: Open a local Git workspace folder first.');
      return;
    }
    const previouslySelected = this.selection;
    const folder = activeFolder?.uri.scheme === 'file' ? activeFolder
      : localFolders.length === 1 ? localFolders[0]
        : await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Choose a workspace for Git changes' });
    if (!folder || folder.uri.scheme !== 'file' || this.state.busy || this.selection !== previouslySelected) return;
    const preview: SelectionPreview = {
      kind: 'git', id: ++this.nextSelectionId, folder: folder.name, modelAvailable: true,
    };
    await this.setSelection(folder, preview);
    if (this.selection?.preview !== preview) return;
    const controller = new AbortController();
    this.gitPreviewAbort = controller;
    try {
      const inputs = await readWorkingTreeChanges(folder.uri.fsPath, controller.signal);
      if (!controller.signal.aborted) this.showGitChanges(inputs);
    } catch (error) {
      if (!controller.signal.aborted) {
        this.update({ gitChanges: {
          status: 'error',
          message: `Could not read saved changes against HEAD. ${error instanceof Error ? error.message : String(error)}`,
        } });
      }
    } finally {
      if (this.gitPreviewAbort === controller) this.gitPreviewAbort = undefined;
    }
  }

  private showGitChanges(inputs: readonly MutationInput[]): void {
    this.update({ gitChanges: {
      status: 'ready',
      revision: ++this.nextGitPreviewRevision,
      files: describeGitChanges(inputs),
    } });
  }

  private async setSelection(
    folder: vscode.WorkspaceFolder, preview: SelectionPreview, modelInput?: MutationInput
  ): Promise<void> {
    const settingsKey = `testCommand:${folder.uri.toString()}`;
    this.gitPreviewAbort?.abort();
    this.selection = { preview, folder, settingsKey, modelInput };
    this.state = {
      selection: preview,
      mutationHistory: this.historyItems(folder),
      command: this.workspaceState.get<string>(settingsKey) ?? 'npm run test',
      busy: false,
      notice: preview.modelAvailable ? undefined : 'Select TypeScript or JavaScript source code to run mutation tests.',
      mutationMode: this.state.mutationMode,
      gitChanges: preview.kind === 'git' ? { status: 'loading' } : undefined,
      selectedModel: this.state.selectedModel,
    };
    await vscode.commands.executeCommand(`${sidebarId}.focus`);
    this.publish();
  }

  dispose(): void {
    this.cancellation?.cancel();
    this.gitPreviewAbort?.abort();
  }

  private receive(message: unknown): void {
    if (typeof message !== 'object' || message === null || !('type' in message)) return;
    const request = message as Partial<SidebarRequest>;
    if (request.type === 'ready') {
      this.publish();
    } else if (request.type === 'select-git-changes') {
      void this.selectGitChanges();
    } else if (request.type === 'choose-model') {
      void this.chooseModel();
    } else if (request.type === 'reset-history' && request.selectionId === this.selection?.preview.id) {
      this.resetHistory();
    } else if (request.type === 'toggle-mutation' || request.type === 'suggest-test' || request.type === 'add-test') {
      const selection = this.selection;
      if (!selection || this.state.busy || selection.preview.id !== request.selectionId ||
          typeof request.mutationId !== 'number') return;
      const entry = this.historyFor(selection.folder).get(request.mutationId);
      if (!entry) return;
      if (request.type === 'toggle-mutation') {
        this.toggleMutation(entry);
      } else if (this.state.activeMutationId === entry.id) {
        if (request.type === 'suggest-test') void this.suggestTest(selection.folder, entry);
        else void this.addTest(selection.folder, entry);
      }
    } else if (request.type === 'open-location' && typeof request.file === 'string'
        && (request.line === undefined || (Number.isSafeInteger(request.line) && request.line > 0))
        && request.selectionId === this.selection?.preview.id) {
      void this.openLocation({ file: request.file, line: request.line });
    } else if (request.type === 'cancel') {
      this.cancellation?.cancel();
    } else if (request.type === 'save-test-command' && typeof request.command === 'string'
        && request.selectionId === this.selection?.preview.id) {
      void this.saveTestCommand(request.command);
    } else if (request.type === 'run' && typeof request.command === 'string'
        && (request.mutationMode === undefined || request.mutationMode === 'single' || request.mutationMode === 'auto')
        && request.selectionId === this.selection?.preview.id) {
      void this.run(request.command, request.mutationMode ?? 'single');
    }
  }

  private toggleMutation(entry: MutationHistoryEntry): void {
    if (this.state.activeMutationId !== entry.id) {
      this.showMutation(entry, true);
      return;
    }

    this.update({
      activeMutationId: undefined,
      recordedCommand: undefined,
      recordedRun: undefined,
      proposal: undefined,
      mutation: undefined,
      canSuggestTest: false,
      suggestedTest: undefined,
      suggestionStatus: undefined,
      canAddTest: false,
    });
  }

  private resetHistory(): void {
    const selection = this.selection;
    if (!selection || this.state.busy || !this.state.mutationHistory?.length) return;
    this.historyFor(selection.folder).clear();
    this.update({
      mutationHistory: [],
      currentRunMutationIds: undefined,
      activeMutationId: undefined,
      recordedCommand: undefined,
      recordedRun: undefined,
      baseline: undefined,
      model: undefined,
      modelDetails: undefined,
      proposal: undefined,
      mutation: undefined,
      batch: undefined,
      canSuggestTest: false,
      suggestedTest: undefined,
      suggestionStatus: undefined,
      canAddTest: false,
      notice: undefined,
    });
  }

  private async openLocation({ file, line }: SourceLocation): Promise<void> {
    const selection = this.selection;
    if (!selection || !file || file.includes('\0') || isAbsolute(file) ||
        file.split(/[\\/]/).includes('..')) return;
    const { preview, folder } = selection;
    const { proposal, suggestedTest, mutationHistory, baseline, mutation, gitChanges } = this.state;
    const locations = [
      preview.kind === 'editor' ? { file: preview.file, line: preview.firstLine } : undefined,
      proposal, suggestedTest, ...(mutationHistory ?? []),
      ...(baseline?.failedTestLocations ?? []), ...(mutation?.failedTestLocations ?? []),
    ];
    const changedFile = gitChanges?.status === 'ready' && gitChanges.files.find((entry) => entry.file === file);
    const gitLocation = changedFile && changedFile.hunks.some(({ firstLine }) => firstLine === line);
    const modelDetails = this.state.recordedRun?.modelDetails ?? this.state.modelDetails;
    const contextLocation = modelDetails?.blocks.some((block) =>
      block.file === file && block.ranges.some(({ firstLine }) => firstLine === line));
    if (!gitLocation && !contextLocation && !locations.some((location) => location?.file === file && location.line === line)) return;

    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, file));
      if (this.selection !== selection) return;
      const row = line === undefined ? undefined : document.lineAt(Math.min(line, document.lineCount) - 1);
      const start = row?.range.start;
      await vscode.window.showTextDocument(document, { selection: start && new vscode.Range(start, start) });
    } catch (error) {
      if (this.selection === selection) {
        this.update({ notice: `Could not open ${file}: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
  }

  private async chooseModel(): Promise<void> {
    if (this.state.busy || this.choosingModel || !vscode.workspace.isTrusted) return;
    this.choosingModel = true;
    try {
      const selectedModel = await pickMutationModel();
      if (!selectedModel) return;
      await this.workspaceState.update(modelKey, selectedModel);
      this.update({ selectedModel, notice: undefined });
    } catch (error) {
      this.update({ notice: error instanceof Error ? error.message : String(error) });
    } finally {
      this.choosingModel = false;
    }
  }

  private validateTestCommand(input: string): string | undefined {
    const command = input.trim();
    if (command && command.length <= maxCommandLength && !/[\r\n\0]/.test(command)) return command;
    this.update({ notice: 'Enter a test command on one line.' });
  }

  private async saveTestCommand(input: string): Promise<void> {
    const selection = this.selection;
    if (this.state.busy || !selection || !vscode.workspace.isTrusted) return;
    const command = this.validateTestCommand(input);
    if (!command) return;
    this.update({ command, notice: undefined });
    try {
      await this.workspaceState.update(selection.settingsKey, command);
    } catch (error) {
      if (selection === this.selection) {
        this.update({ notice: `Could not save the test command. ${error instanceof Error ? error.message : String(error)}` });
      }
    }
  }

  private async run(input: string, mutationMode: MutationMode): Promise<void> {
    const selection = this.selection;
    if (this.state.busy || this.choosingModel || !selection || !vscode.workspace.isTrusted) return;
    if (this.state.gitChanges?.status === 'loading') return;
    const command = this.validateTestCommand(input);
    if (!command) return;
    if (!selection.preview.modelAvailable) {
      this.update({ notice: 'For model runs, select a local TypeScript or JavaScript source file.' });
      return;
    }
    if (!this.state.selectedModel) {
      await this.chooseModel();
      if (selection !== this.selection || this.state.busy || !this.state.selectedModel) return;
    }
    const modelChoice = this.state.selectedModel;
    const cancellation = new vscode.CancellationTokenSource();
    this.cancellation = cancellation;
    this.update({
      command,
      mutationMode,
      busy: true,
      baseline: { tone: 'neutral', text: selection.preview.kind === 'git'
        ? 'Reading saved changes against HEAD…' : 'Running tests…' },
      model: undefined,
      modelDetails: undefined,
      proposal: undefined,
      mutation: undefined,
      batch: undefined,
      currentRunMutationIds: undefined,
      activeMutationId: undefined,
      recordedCommand: undefined,
      recordedRun: undefined,
      canSuggestTest: false,
      suggestedTest: undefined,
      suggestionStatus: undefined,
      canAddTest: false,
      notice: undefined,
    });

    try {
      await this.workspaceState.update(selection.settingsKey, command);
      await this.workspaceState.update(mutationModeKey, mutationMode);
      const inputs = selection.preview.kind === 'git'
        ? await readSavedGitChanges(selection.folder.uri.fsPath, cancellation.token)
        : selection.modelInput ? [selection.modelInput] : [];
      if (selection.preview.kind === 'git') this.showGitChanges(inputs);
      const limit = mutationMode === 'auto' ? autoMutationLimit : 1;
      await this.runAndDisplayMutation(command, selection.folder, inputs, modelChoice, limit, cancellation.token);
    } catch (error) {
      const cancelled = cancellation.token.isCancellationRequested;
      const reason = cancelled ? 'Run cancelled.' : (error instanceof Error ? error.message : String(error));
      const status = { tone: cancelled ? 'warning' as const : 'error' as const, text: reason };
      if (this.state.batch) {
        this.update({
          batch: { ...this.state.batch, status },
          ...(this.state.activeMutationId === undefined && { mutation: status }),
        });
      } else if (this.state.mutation) {
        this.update({ mutation: status });
      } else if (this.state.model) {
        this.update({ model: status });
      } else {
        this.update({ baseline: status });
      }
    } finally {
      cancellation.dispose();
      this.cancellation = undefined;
      this.update({ busy: false });
    }
  }

  private async runAndDisplayMutation(
    command: string,
    folder: vscode.WorkspaceFolder,
    inputs: readonly MutationInput[],
    modelChoice: ModelChoice,
    limit: number,
    token: vscode.CancellationToken
  ): Promise<void> {
    if (!inputs.length) throw new Error('No saved TypeScript or JavaScript source additions or edits against HEAD.');
    const history = this.historyFor(folder);
    const scopeKey = createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
    let modelSummary = '';
    let planned = 0;
    let firstSurvivor: MutationHistoryEntry | undefined;
    let lastCompleted: MutationHistoryEntry | undefined;
    const outcomes = { passed: 0, failed: 0, unverified: 0 };
    this.update({ baseline: { tone: 'neutral', text: 'Running tests…' } });
    const result = await runModelMutation({
      workspace: folder.uri.fsPath, inputs, command, modelChoice, token,
      limit, tried: history.tried(scopeKey), output: this.testOutput,
      onBaseline: (baseline) => this.update({ baseline: describeTestResult(baseline, 'baseline') }),
      onModelProgress: (text) => this.update({ model: { tone: 'neutral', text } }),
      onPlan: (summary, modelDetails) => {
        modelSummary = summary;
        planned = modelDetails.selected;
        this.update({ model: { tone: 'success', text: summary }, modelDetails });
      },
      onMutantStart: ({ scope, proposal }, index, total) => {
        const { line, before, after, reason } = proposal;
        this.update({
          activeMutationId: undefined,
          proposal: { file: scope.file, line, before, after, reason },
          mutation: { tone: 'neutral', text: `Testing mutation ${index} of ${total}…` },
          batch: { total, status: { tone: 'neutral', text: `Testing mutation ${index} of ${total}…` } },
          canSuggestTest: false,
        });
      },
      onMutantResult: ({ scope, proposal }, mutant, baseline) => {
        if (mutant.status === 'interrupted') {
          this.update({ mutation: describeTestResult(mutant, 'mutant') });
          return;
        }
        outcomes[mutant.status]++;
        const entry = history.record(scopeKey, {
          scope, command, proposal, baseline, mutant, modelSummary, modelDetails: this.state.modelDetails,
        });
        if (mutant.status === 'passed') firstSurvivor ??= entry;
        lastCompleted = entry;
        this.showMutation(entry, false, {
          mutationHistory: this.historyItems(folder),
          currentRunMutationIds: [...(this.state.currentRunMutationIds ?? []), entry.id],
        });
      },
    });
    if (result.baseline.status !== 'passed') return;

    const tested = outcomes.passed + outcomes.failed + outcomes.unverified;
    const interrupted = token.isCancellationRequested || result.mutants.some(({ status }) => status === 'interrupted');
    const counts = `${outcomes.failed} caught · ${outcomes.passed} survived · ${outcomes.unverified} unverified`;
    const summary = interrupted
      ? `Run interrupted · ${tested}/${planned} tested`
      : planned > 0 ? `${tested} tested · ${counts}` : 'No new mutations to test.';
    const completed: Partial<SidebarState> = {
      batch: {
        total: planned,
        status: { tone: interrupted ? 'warning' : 'neutral', text: summary },
      },
    };
    const preferred = firstSurvivor ?? lastCompleted;
    if (preferred) this.showMutation(preferred, false, completed);
    else this.update(completed);
  }

  private showMutation(
    entry: MutationHistoryEntry, reopened: boolean, changes: Partial<SidebarState> = {}
  ): void {
    const { scope, proposal, baseline, mutant } = entry;
    const { line, before, after, reason } = proposal;
    this.update({
      ...changes,
      activeMutationId: entry.id,
      recordedCommand: reopened ? entry.command : undefined,
      recordedRun: reopened ? {
        baseline: describeTestResult(baseline, 'baseline'),
        model: { tone: 'success', text: entry.modelSummary },
        modelDetails: entry.modelDetails,
      } : undefined,
      proposal: { file: scope.file, line, before, after, reason },
      mutation: describeTestResult(mutant, 'mutant'),
      notice: undefined,
      ...this.followUpState(entry),
    });
  }

  private followUpState(entry: MutationHistoryEntry): Partial<SidebarState> {
    const followUp = this.followUps.get(entry);
    return {
      canSuggestTest: entry.mutant.status === 'passed' && !followUp?.added,
      canAddTest: Boolean(followUp?.verifiedTest),
      suggestedTest: followUp?.suggestedTest,
      suggestionStatus: followUp?.suggestionStatus,
    };
  }

  private updateFollowUp(entry: MutationHistoryEntry, change: Partial<TestFollowUp>): void {
    this.followUps.set(entry, { ...this.followUps.get(entry), ...change });
    this.update(this.followUpState(entry));
  }

  private async suggestTest(folder: vscode.WorkspaceFolder, entry: MutationHistoryEntry): Promise<void> {
    const choice = this.state.selectedModel;
    if (entry.mutant.status !== 'passed' || this.followUps.get(entry)?.added || !choice ||
        !vscode.workspace.isTrusted) return;
    const cancellation = new vscode.CancellationTokenSource();
    const { token } = cancellation;
    this.cancellation = cancellation;
    this.update({ busy: true });
    this.updateFollowUp(entry, {
      verifiedTest: undefined, suggestedTest: undefined,
      suggestionStatus: { tone: 'neutral', text: 'Finding eligible test files…' },
    });
    try {
      const { scope, command, proposal } = entry;
      const uri = vscode.Uri.joinPath(folder.uri, scope.file);
      if (vscode.workspace.textDocuments.some((document) =>
        document.isDirty && document.uri.scheme === uri.scheme && relative(document.uri.fsPath, uri.fsPath) === ''
      )) {
        throw new Error(`${scope.file} has unsaved edits. Save your changes and rerun the mutation before suggesting a test.`);
      }
      const verifiedTest = await suggestAndVerifyTest({
        workspace: folder.uri.fsPath, scope, command, proposal, modelChoice: choice, token, output: this.testOutput,
        onModelReady: (name) => this.updateFollowUp(entry, {
          suggestionStatus: { tone: 'neutral', text: `Asking ${name} for a test…` },
        }),
        onSuggestion: ({ file, line, code }) => this.updateFollowUp(entry, {
          suggestedTest: { file, line, code },
          suggestionStatus: { tone: 'neutral', text: 'Verifying the test on the original code…' },
        }),
        onMutantStart: () => this.updateFollowUp(entry, {
          suggestionStatus: { tone: 'neutral', text: 'Verifying that the test fails on the mutation…' },
        }),
      });
      this.updateFollowUp(entry, {
        verifiedTest,
        suggestionStatus: { tone: 'success', text: 'Verified. It passes on the original and fails on the mutation.' },
      });
    } catch (error) {
      this.updateFollowUp(entry, { suggestionStatus: token.isCancellationRequested
        ? { tone: 'warning', text: 'Test suggestion cancelled.' }
        : { tone: 'error', text: error instanceof Error ? error.message : String(error) },
      });
    } finally {
      cancellation.dispose();
      this.cancellation = undefined;
      this.update({ busy: false });
    }
  }

  private async addTest(folder: vscode.WorkspaceFolder, entry: MutationHistoryEntry): Promise<void> {
    const test = this.followUps.get(entry)?.verifiedTest;
    if (!test || !vscode.workspace.isTrusted) return;
    this.update({ busy: true, canAddTest: false });
    try {
      const line = await addSuggestedTest(folder, entry.scope, test);
      this.updateFollowUp(entry, {
        added: true,
        verifiedTest: undefined,
        suggestedTest: { file: test.file, line, code: test.code },
        suggestionStatus: { tone: 'success', text: 'Test added.' },
      });
    } catch (error) {
      this.updateFollowUp(entry, {
        verifiedTest: undefined,
        suggestionStatus: { tone: 'error', text: error instanceof Error ? error.message : String(error) },
      });
    } finally {
      this.update({ busy: false });
    }
  }

  private update(change: Partial<SidebarState>): void {
    this.state = { ...this.state, ...change };
    this.publish();
  }

  private publish(): void {
    void this.view?.webview.postMessage(this.state);
  }
}

async function readSavedGitChanges(workspace: string, token: vscode.CancellationToken): Promise<MutationInput[]> {
  const controller = new AbortController();
  const listener = token.onCancellationRequested(() => controller.abort());
  if (token.isCancellationRequested) controller.abort();
  try {
    return await readWorkingTreeChanges(workspace, controller.signal);
  } finally {
    listener.dispose();
  }
}

function describeTestResult(result: ReportedTestResult, phase: 'baseline' | 'mutant'): RunMessage {
  switch (result.status) {
    case 'passed':
      return phase === 'baseline'
        ? { tone: 'success', text: result.passed === undefined ? 'Test command passed.' : `All ${result.passed} tests passed.` }
        : { tone: 'warning', text: result.passed === undefined
          ? 'Mutation survived. The test command passed.'
          : `Mutation survived. All ${result.passed} tests passed.` };
    case 'failed':
      return {
        tone: phase === 'baseline' ? 'error' : 'success',
        text: phase === 'baseline'
          ? 'Baseline tests failed. The model was not called.'
          : 'Mutation caught. The following tests failed after the change.',
        failedTests: result.failedTests,
        failedTestLocations: result.failedTestLocations,
      };
    case 'interrupted':
      return { tone: 'warning', text: 'The test run was interrupted.' };
    case 'unverified':
      return { tone: 'warning', text: `Test result unverified (exit code ${result.exitCode}). See Output → Mutation Lens for details.` };
  }
}
