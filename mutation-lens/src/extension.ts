import * as vscode from 'vscode';
import { MutationSidebar, sidebarId } from './sidebar/mutationSidebar';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Mutation Lens');
  const sidebar = new MutationSidebar(context.extensionUri, context.workspaceState, output);
  context.subscriptions.push(
    sidebar,
    output,
    vscode.window.registerWebviewViewProvider(sidebarId, sidebar),
    vscode.commands.registerCommand(
      'mutationLens.testSelection',
      () => sidebar.selectCode()
    ),
    vscode.commands.registerCommand(
      'mutationLens.testCurrentChanges',
      () => sidebar.selectGitChanges()
    )
  );
}
