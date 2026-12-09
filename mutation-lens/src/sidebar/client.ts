declare function acquireVsCodeApi(): {
  postMessage(message: import('./protocol').SidebarRequest): void;
};

(() => {
  type SidebarState = import('./protocol').SidebarState;
  type RunMessage = import('./protocol').RunMessage;
  type SourceLocation = import('./protocol').SourceLocation;
  type GitChangesPreview = import('./protocol').GitChangesPreview;

  const vscode = acquireVsCodeApi();
  const empty = element('empty');
  const gitChanges = element<HTMLButtonElement>('test-current-changes');
  const runControls = element('run-controls');
  const command = element<HTMLInputElement>('test-command');
  const runSettings = element<HTMLDialogElement>('run-settings');
  const settingsForm = element<HTMLFormElement>('settings-form');
  const openSettings = element<HTMLButtonElement>('open-settings');
  const closeSettings = element<HTMLButtonElement>('close-settings');
  const settingsSummary = element('settings-summary');
  const runStatus = element('run-status');
  const runButton = element<HTMLButtonElement>('run-mutations');
  const mutationMode = element<HTMLSelectElement>('mutation-mode');
  const cancel = element<HTMLButtonElement>('cancel');
  const notice = element('notice');
  const results = element('results');
  const mutationDetail = element('mutation-detail');
  const scopePreview = element<HTMLDetailsElement>('scope-preview');
  const scopePreviewLabel = element('scope-preview-label');
  const recordedCommand = element('recorded-command');
  const recordedCommandText = element('recorded-command-text');
  const location = element('location');
  const selectionHeading = element('selection-heading');
  const snippetPreview = element('snippet-preview');
  const snippet = element('snippet');
  const gitPreviewStatus = element('git-changes-status');
  const gitFiles = element('git-change-files');
  const chooseModel = element<HTMLButtonElement>('choose-model');
  const selectedModel = element('selected-model');
  const baselineRow = element('baseline-row');
  const baseline = element('baseline');
  const baselineTests = element('baseline-tests');
  const modelRow = element('model-row');
  const model = element('model');
  const proposal = element('proposal');
  const proposalBefore = element('proposal-before');
  const proposalAfter = element('proposal-after');
  const proposalReason = element('proposal-reason');
  const mutationRow = element('mutation-row');
  const mutation = element('mutation');
  const mutationTests = element('mutation-tests');
  const batchStatus = element('mutation-batch-status');
  const history = element<HTMLDetailsElement>('mutation-history');
  const historySummary = element('mutation-history-summary');
  const historyList = element('mutation-history-list');
  const currentList = element('current-mutation-list');
  const resetHistory = element<HTMLButtonElement>('reset-history');
  const runDetails = element<HTMLDetailsElement>('run-details');
  const skippedProposals = element('skipped-proposals');
  const modelRunDetails = element('model-run-details');
  const modelRunMetrics = element('model-run-metrics');
  const modelRequestBreakdown = element('model-request-breakdown');
  const modelBlockDetails = element<HTMLDetailsElement>('model-block-details');
  const modelBlockSummary = element('model-block-summary');
  const modelBlockList = element('model-block-list');
  const mutationRunRow = element('mutation-run-row');
  const mutationRunStatus = element('mutation-run-status');
  const suggestTest = element<HTMLButtonElement>('suggest-test');
  const suggestionRow = element('test-suggestion-row');
  const suggestionStatus = element('test-suggestion-status');
  const suggestionPreview = element('test-suggestion-preview');
  const suggestionLocation = element('test-suggestion-location');
  const suggestionCode = element('test-suggestion-code');
  const addTest = element<HTMLButtonElement>('add-test');
  let selectionId: number | undefined;
  let activeMutationId: number | undefined;
  let gitPreviewRevision: number | undefined;
  let historyLayout = '';
  let modelDetailsLayout = '';
  let settingsModelName = '';
  let savedCommand = '';

  window.addEventListener('message', (event: MessageEvent<SidebarState>) => {
    const state = event.data;
    const selection = state.selection;
    empty.hidden = Boolean(selection);
    runControls.hidden = !selection;
    if (selectionId !== selection?.id) {
      selectionId = selection?.id;
      if (runSettings.open) runSettings.close();
      mutationMode.value = state.mutationMode ?? 'single';
      scopePreview.open = false;
      history.open = false;
      runDetails.open = false;
    }
    savedCommand = state.command;
    activeMutationId = state.activeMutationId;
    const readingChanges = state.gitChanges?.status === 'loading';
    gitChanges.disabled = state.busy || readingChanges;
    openSettings.hidden = !selection?.modelAvailable;
    openSettings.disabled = state.busy;
    if (selection?.kind === 'editor') {
      selectionHeading.textContent = 'Selected code';
      scopePreviewLabel.textContent = 'Show code';
      scopePreview.hidden = false;
      snippetPreview.hidden = false;
      const lines = selection.firstLine === selection.lastLine
        ? `line ${selection.firstLine}`
        : `lines ${selection.firstLine}–${selection.lastLine}`;
      location.replaceChildren(locationLink(
        { file: selection.file, line: selection.firstLine },
        `${selection.file} · ${lines}`
      ));
      snippet.textContent = selection.snippet;
    } else if (selection?.kind === 'git') {
      selectionHeading.textContent = 'Git changes vs HEAD';
      scopePreviewLabel.textContent = 'Show changes';
      const files = state.gitChanges?.status === 'ready' ? state.gitChanges.files.length : 0;
      location.textContent = files > 0
        ? `${selection.folder} · ${files} changed ${files === 1 ? 'file' : 'files'}`
        : selection.folder;
      scopePreview.hidden = files === 0;
      snippetPreview.hidden = true;
    }
    renderGitChanges(state.gitChanges);
    command.disabled = state.busy;
    chooseModel.disabled = state.busy;
    selectedModel.textContent = state.selectedModel
      ? `${state.selectedModel.name} · ${state.selectedModel.vendor}`
      : 'No model selected';
    settingsModelName = selection?.modelAvailable ? state.selectedModel?.name ?? 'No model selected' : '';
    updateSettingsSummary();
    runButton.hidden = !selection?.modelAvailable;
    runButton.disabled = state.busy || readingChanges;
    mutationMode.hidden = !selection?.modelAvailable;
    mutationMode.disabled = state.busy || readingChanges;
    cancel.hidden = !state.busy;
    notice.hidden = !state.notice;
    notice.textContent = state.notice ?? '';
    renderRunFeedback(state);
    renderMutationDetail(state);
    renderHistory(state);
  });

  function renderRunFeedback(state: SidebarState): void {
    const { baseline: baselineStatus, model: modelStatus, mutation: mutationStatus } = state;
    const batch = state.batch?.status;
    const blocking = [batch, modelStatus, baselineStatus].find(
      (message) => message?.tone === 'error' || message?.tone === 'warning'
    );
    const status = state.busy
      ? [mutationStatus, modelStatus, baselineStatus].find((message) => message?.tone === 'neutral')
      : blocking ?? (!state.batch && !modelStatus ? baselineStatus : undefined);
    updateMessage(runStatus, runStatus, status);
    updateMessage(baselineRow, baseline, state.recordedRun?.baseline ?? baselineStatus, baselineTests);
    updateMessage(modelRow, model, state.recordedRun?.model ?? modelStatus);
    renderModelRunDetails(state.recordedRun?.modelDetails ?? state.modelDetails);
    const viewingEarlier = state.activeMutationId !== undefined &&
      !state.currentRunMutationIds?.includes(state.activeMutationId);
    updateMessage(mutationRunRow, mutationRunStatus, viewingEarlier ? mutationStatus : batch);
    runDetails.hidden = baselineRow.hidden && modelRow.hidden && mutationRunRow.hidden;
    results.hidden = !state.mutationHistory?.length && (!state.batch || state.busy || batch?.tone !== 'neutral');
    batchStatus.hidden = state.busy || batch?.tone !== 'neutral';
    batchStatus.textContent = batch?.text ?? '';
  }

  function renderModelRunDetails(details?: SidebarState['modelDetails']): void {
    modelRunDetails.hidden = !details;
    const layout = details ? JSON.stringify([selectionId, details]) : '';
    if (modelDetailsLayout === layout) return;
    modelDetailsLayout = layout;
    if (!details) {
      modelBlockList.replaceChildren();
      modelBlockDetails.open = false;
      return;
    }

    const batches = details.batchBlockIds.length;
    modelRunMetrics.textContent = [
      countLabel(details.testFiles, 'test file') + ' in context',
      countLabel(batches, 'batch', 'batches'),
      countLabel(details.requests, 'model request'),
    ].join(' · ');
    const breakdown = [];
    if (details.rankingRequests) breakdown.push(countLabel(details.rankingRequests, 'ranking request'));
    if (details.retries) breakdown.push(countLabel(details.retries, 'retry', 'retries'));
    modelRequestBreakdown.hidden = !breakdown.length;
    modelRequestBreakdown.textContent = breakdown.length ? `Includes ${breakdown.join(' · ')}` : '';
    skippedProposals.hidden = !details.skipped;
    modelBlockSummary.textContent = `Code blocks (${details.blocks.length})`;
    const batchByBlock = new Map(details.batchBlockIds.flatMap((ids, index) => ids.map((id) => [id, index + 1] as const)));
    const contextLabels = { function: 'Whole function', statement: 'Enclosing statement', fragment: 'Code fragment' };
    modelBlockList.replaceChildren(...details.blocks.map((block) => {
      const item = document.createElement('li');
      const file = document.createElement('span');
      file.textContent = block.file;
      const context = document.createElement('p');
      context.className = 'hint';
      context.textContent = contextLabels[block.context] + (block.includesSignature ? ' + function signature' : '') +
        (batches > 1 ? ` · Batch ${batchByBlock.get(block.id)}` : '');
      const editable = document.createElement('p');
      editable.append('Editable ');
      block.ranges.forEach(({ firstLine, lastLine }, index) => {
        if (index) editable.append(', ');
        const label = firstLine === lastLine ? `line ${firstLine}` : `lines ${firstLine}–${lastLine}`;
        editable.append(locationLink({ file: block.file, line: firstLine }, label));
      });
      item.append(file, context, editable);
      return item;
    }));
  }

  function countLabel(count: number, singular: string, plural = singular + 's'): string {
    return `${count} ${count === 1 ? singular : plural}`;
  }

  function renderMutationDetail(state: SidebarState): void {
    mutationDetail.hidden = state.activeMutationId === undefined;
    recordedCommand.hidden = !state.recordedCommand;
    recordedCommandText.textContent = state.recordedCommand ?? '';
    proposal.hidden = !state.proposal;
    proposalBefore.hidden = !state.proposal?.before;
    proposalAfter.hidden = !state.proposal?.after;
    proposalBefore.textContent = state.proposal ? diffText('−', state.proposal.before) : '';
    proposalAfter.textContent = state.proposal ? diffText('+', state.proposal.after) : '';
    proposalReason.textContent = state.proposal?.reason ?? '';
    updateMessage(mutationRow, mutation, state.mutation, mutationTests);
    suggestTest.hidden = !state.canSuggestTest;
    suggestTest.disabled = state.busy;
    updateMessage(suggestionRow, suggestionStatus, state.suggestionStatus);
    suggestionPreview.hidden = !state.suggestedTest;
    suggestionLocation.replaceChildren(...(state.suggestedTest ? [locationLink(state.suggestedTest)] : []));
    suggestionCode.textContent = state.suggestedTest?.code ?? '';
    addTest.hidden = !state.canAddTest;
    addTest.disabled = state.busy;
  }

  settingsForm.addEventListener('submit', (event) => {
    event.preventDefault();
    command.value = command.value.trim();
    if (selectionId === undefined || !settingsForm.reportValidity()) return;
    savedCommand = command.value;
    updateSettingsSummary();
    vscode.postMessage({ type: 'save-test-command', selectionId, command: savedCommand });
    runSettings.close();
  });
  openSettings.addEventListener('click', showSettings);
  closeSettings.addEventListener('click', () => runSettings.close());
  runButton.addEventListener('click', runMutations);
  gitChanges.addEventListener('click', () => vscode.postMessage({ type: 'select-git-changes' }));
  resetHistory.addEventListener('click', () => {
    if (selectionId !== undefined) vscode.postMessage({ type: 'reset-history', selectionId });
  });
  chooseModel.addEventListener('click', () => vscode.postMessage({ type: 'choose-model' }));
  suggestTest.addEventListener('click', () => mutationAction('suggest-test', activeMutationId));
  addTest.addEventListener('click', () => mutationAction('add-test', activeMutationId));
  cancel.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
  vscode.postMessage({ type: 'ready' });

  function updateSettingsSummary(): void {
    settingsSummary.textContent = settingsModelName
      ? `${savedCommand || 'No test command'} · ${settingsModelName}`
      : '';
    settingsSummary.hidden = !settingsModelName;
  }

  function showSettings(): void {
    if (openSettings.disabled || runSettings.open) return;
    command.value = savedCommand;
    runSettings.showModal();
  }

  function runMutations(): void {
    if (selectionId === undefined) return;
    if (!savedCommand) {
      showSettings();
      return;
    }
    vscode.postMessage({
      type: 'run', command: savedCommand, selectionId,
      mutationMode: mutationMode.value === 'auto' ? 'auto' : 'single',
    });
  }

  function mutationAction(type: 'toggle-mutation' | 'suggest-test' | 'add-test', mutationId: number | undefined): void {
    if (selectionId !== undefined && mutationId !== undefined) {
      vscode.postMessage({ type, selectionId, mutationId });
    }
  }

  function renderGitChanges(preview?: GitChangesPreview): void {
    if (preview?.status !== 'ready') {
      gitPreviewRevision = undefined;
      gitFiles.replaceChildren();
      gitPreviewStatus.textContent = preview?.status === 'loading' ? 'Reading saved changes…' : preview?.message ?? '';
      gitPreviewStatus.hidden = !preview;
      gitPreviewStatus.dataset.tone = preview?.status === 'error' ? 'error' : 'neutral';
      return;
    }
    if (gitPreviewRevision === preview.revision) return;
    gitPreviewRevision = preview.revision;
    const files = preview.files.length;
    const sections = preview.files.reduce((count, file) => count + file.hunks.length, 0);
    gitPreviewStatus.dataset.tone = 'neutral';
    gitPreviewStatus.hidden = files > 0;
    gitPreviewStatus.textContent = files
      ? `${files} ${files === 1 ? 'file' : 'files'} · ${sections} changed ${sections === 1 ? 'section' : 'sections'}`
      : 'No saved TypeScript or JavaScript source additions or edits against HEAD.';
    const expandedPaths = new Set(Array.from(gitFiles.querySelectorAll<HTMLDetailsElement>('details[open]'),
      (details) => details.dataset.gitPath));
    gitFiles.replaceChildren(...preview.files.map(({ file, hunks }) => {
      const details = document.createElement('details');
      details.dataset.gitPath = file;
      const summary = document.createElement('summary');
      summary.textContent = `${file} · ${hunks.length}`;
      details.append(summary);
      details.open = expandedPaths.has(file);
      if (details.open) populate();
      else details.addEventListener('toggle', populate);
      return details;

      function populate(): void {
        if (!details.open) return;
        details.removeEventListener('toggle', populate);
        for (const { firstLine, lastLine, before, after } of hunks) {
          const label = firstLine === lastLine ? `Line ${firstLine}` : `Lines ${firstLine}–${lastLine}`;
          const patch = document.createElement('pre');
          patch.tabIndex = 0;
          patch.setAttribute('aria-label', `Changes in ${file}, ${label.toLowerCase()}`);
          const code = document.createElement('code');
          if (before) code.append(gitDiffLines('diff-before', '−', before));
          code.append(gitDiffLines('diff-after', '+', after));
          patch.append(code);
          details.append(locationLink({ file, line: firstLine }, label), patch);
        }
      }
    }));
  }

  function gitDiffLines(className: string, marker: string, code: string): HTMLElement {
    const lines = document.createElement('span');
    lines.className = className;
    lines.textContent = diffText(marker, code);
    return lines;
  }

  function diffText(marker: string, code: string): string {
    return code.split(/\r?\n/).map((line) => `${marker} ${line}`).join('\n');
  }

  function renderHistory(state: SidebarState): void {
    const tried = state.mutationHistory ?? [];
    const currentIds = state.currentRunMutationIds ?? [];
    const layout = JSON.stringify([selectionId, state.activeMutationId, state.busy, currentIds, tried.map(({ id }) => id)]);
    resetHistory.disabled = state.busy;
    if (historyLayout === layout) return;
    historyLayout = layout;

    const entries = new Map(tried.map((entry) => [entry.id, entry]));
    const current = currentIds.flatMap((id) => entries.get(id) ?? []);
    const currentSet = new Set(currentIds);
    const earlier = tried.filter(({ id }) => !currentSet.has(id));
    history.hidden = !earlier.length;
    if (!earlier.length) history.open = false;
    historySummary.textContent = `Earlier results (${earlier.length})`;
    resetHistory.hidden = !tried.length;
    currentList.hidden = !current.length;
    const focused = document.activeElement instanceof HTMLButtonElement
      ? document.activeElement.dataset.historyControl : undefined;
    let restoredFocus: HTMLButtonElement | undefined;
    let activeItem: HTMLElement | undefined;
    currentList.replaceChildren(...current.map(resultRow));
    historyList.replaceChildren(...earlier.map(resultRow));
    (activeItem ?? results).append(mutationDetail);
    restoredFocus?.focus({ preventScroll: true });

    function resultRow(entry: (typeof tried)[number]): HTMLElement {
      const { id, outcome } = entry;
      const item = document.createElement('li');
      const file = locationLink(entry, '↗');
      file.className += ' result-location';
      file.setAttribute('aria-label', file.title);
      file.dataset.historyControl = `file-${id}`;
      const header = document.createElement('div');
      header.className = 'result-row';
      const name = document.createElement('span');
      name.className = 'result-path';
      name.textContent = `${entry.file}:${entry.line}`;
      const status = document.createElement('span');
      status.className = 'history-outcome';
      status.dataset.outcome = outcome.toLowerCase();
      status.textContent = outcome;
      const details = document.createElement('button');
      details.type = 'button';
      details.className = 'history-entry';
      details.dataset.historyControl = `details-${id}`;
      details.disabled = state.busy;
      const active = id === state.activeMutationId;
      details.setAttribute('aria-label',
        `${active ? 'Collapse' : 'Expand'} ${outcome.toLowerCase()} mutation at ${entry.file}, line ${entry.line}`);
      details.setAttribute('aria-expanded', String(active));
      if (active) {
        activeItem = item;
        if (!currentSet.has(id)) history.open = true;
      }
      details.setAttribute('aria-controls', 'mutation-detail');
      details.append(name, status);
      details.addEventListener('click', () => mutationAction('toggle-mutation', id));
      restoredFocus ??= [file, details].find((button) => button.dataset.historyControl === focused);
      header.append(details, file);
      item.append(header);
      return item;
    }
  }

  function locationLink({ file, line }: SourceLocation, label?: string): HTMLButtonElement {
    const button = document.createElement('button');
    const target = line === undefined ? file : `${file}:${line}`;
    const scope = selectionId;
    button.type = 'button';
    button.className = 'location-link';
    button.textContent = label ?? target;
    button.title = `Open ${target}`;
    button.addEventListener('click', () => {
      if (scope !== undefined) vscode.postMessage({ type: 'open-location', selectionId: scope, file, line });
    });
    return button;
  }

  function updateMessage(row: HTMLElement, text: HTMLElement, message?: RunMessage, list?: HTMLElement): void {
    row.hidden = !message;
    text.textContent = message?.text ?? '';
    text.dataset.tone = message?.tone ?? 'neutral';
    if (list) {
      const items = (message?.failedTests ?? []).map((name, index) => {
        const item = document.createElement('li');
        const target = message?.failedTestLocations?.[index];
        item.append(target ? locationLink(target, name) : name);
        return item;
      });
      list.replaceChildren(...items);
      list.hidden = !items.length;
    }
  }

  function element<T extends HTMLElement = HTMLElement>(id: string): T {
    const found = document.getElementById(id);
    if (!found) throw new Error(`Missing sidebar element: ${id}`);
    return found as T;
  }
})();
