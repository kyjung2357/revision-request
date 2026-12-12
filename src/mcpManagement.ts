import * as vscode from 'vscode';

// The extension bundles this same helper used by the standalone plugin CLI.
// Never execute a command taken from the saved configuration.
interface Connection {workspaces: string[]; workspaceUris: string[]; command: string; args: string[]}
type Edit = 'add' | 'remove' | 'refresh-runtime';
type Action = Edit | 'diagnose';
interface WorkspaceItem extends vscode.QuickPickItem {folder?: vscode.WorkspaceFolder; registeredUri?: string}
const helper: {
  configurationPath(): string;
  configurationSnapshot(filename: string): Promise<{entry?: Connection; signature: string | null}>;
  parseConfiguration(text: string): Connection;
  workspaceIndex(entry: Connection, uri: string): number;
  validatePaths(entry: Connection, options: {allowUnavailableWorkspaces: boolean}): Promise<void>;
  updateConfiguration(filename: string, change: {mode: Edit; text?: string; workspaceUri?: string;
    disconnect?: boolean; expectedSignature: string | null}): Promise<Connection | undefined>;
} = require('../plugin/scripts/connection.cjs');
const labels: Record<Action, string> = {
  add: 'Connect to Codex', remove: 'Remove MCP Workspace',
  'refresh-runtime': 'Refresh Runtime Paths', diagnose: 'Check MCP Compatibility'
};
function choices(entry?: Connection): WorkspaceItem[] {
  const items: WorkspaceItem[] = entry?.workspaces.map((label, index) => ({
    label, description: 'Registered • Closed in this window', registeredUri: entry.workspaceUris[index]
  })) ?? [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder.uri.scheme !== 'file' || folder.uri.authority) continue;
    const index = entry ? helper.workspaceIndex(entry, folder.uri.toString()) : -1;
    const label = folder.uri.fsPath;
    if (index >= 0) items[index] = {...items[index], label, folder, description: 'Registered • Open'};
    else items.push({label, folder, description: 'Open • Not registered'});
  }
  return items;
}
function actions(item: WorkspaceItem): Action[] {
  const available: Action[] = [];
  if (item.folder && item.registeredUri) available.push('diagnose', 'refresh-runtime');
  else if (item.folder) available.push('add', 'diagnose');
  if (item.registeredUri) available.push('remove');
  return available;
}

export function registerMcpManagement(context: vscode.ExtensionContext,
  getMcpConfiguration: (workspaceUri?: vscode.Uri) => Promise<{json: unknown}>): void {
  async function manage(action?: Action) {
    if (vscode.env.remoteName) throw new Error('Use a local VS Code window to manage the desktop plugin connection.');
    const filename = helper.configurationPath();
    const {entry, signature} = await helper.configurationSnapshot(filename);
    const roots = choices(entry);
    const items = roots.filter(item => !action || actions(item).includes(action));
    if (!items.length) {
      if (action === 'remove') throw new Error('No plugin workspaces are registered.');
      if (action === 'add' && entry && roots.some(item => item.folder)) {
        void vscode.window.showInformationMessage('All open local folders are already registered. Use Manage MCP Workspaces to check them or refresh runtime paths.');
        return;
      }
      throw new Error('Open the intended local workspace in VS Code first.');
    }
    const selected = await vscode.window.showQuickPick(items, {
      title: 'Revision Request • ' + (action ? labels[action] : 'Manage MCP Workspaces'),
      placeHolder: 'Choose a workspace • ' + filename, matchOnDescription: true
    });
    if (!selected) return;
    if (!action) {
      const choice = await vscode.window.showQuickPick(actions(selected).map(value => ({label: labels[value], value})),
        {title: selected.label, placeHolder: 'Choose an action for this workspace'});
      if (!choice) return;
      action = choice.value;
    }
    if (action === 'diagnose') {
      const report = await vscode.commands.executeCommand('revisionRequest.diagnoseMcp', selected.folder!.uri);
      if (!selected.registeredUri || !entry) {
        void vscode.window.showWarningMessage('This folder is absent from the local plugin configuration. Use Connect to Codex to register it.');
      } else {
        try { await helper.validatePaths(entry, {allowUnavailableWorkspaces: true}); }
        catch { void vscode.window.showWarningMessage('Saved runtime or adapter paths are unavailable. Use Manage MCP Workspaces → Refresh Runtime Paths.'); }
      }
      return report;
    }
    const disconnect = action === 'remove' && entry?.workspaces.length === 1;
    const button = disconnect ? 'Disconnect Plugin' : labels[action];
    let text: string | undefined;
    let effect: string;
    if (action === 'remove') {
      effect = (disconnect ? 'This removes the last registration and deletes the saved plugin connection.' :
        'This removes only this registration.') + ' Workspace files stay in place. Restart the plugin MCP server to end prior access.';
    } else {
      if (!vscode.workspace.isTrusted) throw new Error('Open a trusted local workspace before registering or refreshing a connection.');
      const uri = selected.folder!.uri;
      text = JSON.stringify((await getMcpConfiguration(uri)).json);
      const incoming = helper.parseConfiguration(text);
      if (incoming.workspaces.length !== 1 || helper.workspaceIndex(incoming, uri.toString()) !== 0) {
        throw new Error('The generated configuration does not match the selected workspace.');
      }
      effect = action === 'add'
        ? 'The Revision Request plugin can read saved text files and propose changes in this folder. Existing registrations stay in place.'
        : 'Update runtime, adapter and registry paths for all registered folders. Existing registrations stay in place.\n' +
          [incoming.command, incoming.args[0], incoming.args[2]].join('\n');
      if (action === 'add' && entry?.workspaces.length === 1) {
        effect += '\n\nAdding a second folder requires a plugin with multi-workspace support. Update older launchers first or they may fail to start.';
      }
    }
    const answer = await vscode.window.showWarningMessage(button + '?',
      {modal: true, detail: selected.label + '\n\n' + effect + '\n\nShared plugin settings\n' + filename}, button);
    if (answer !== button) return;
    if (action !== 'remove' && (!vscode.workspace.isTrusted ||
      !vscode.workspace.workspaceFolders?.some(folder => folder.uri.toString() === selected.folder!.uri.toString()))) {
      throw new Error('The selected folder is no longer open in a trusted workspace. Check the folder and try again.');
    }
    await helper.updateConfiguration(filename, {mode: action, expectedSignature: signature,
      workspaceUri: selected.registeredUri, text, disconnect});
    void vscode.window.showInformationMessage(action === 'remove'
      ? 'Registration removed. Restart the plugin MCP server to end prior access.'
      : 'Plugin settings saved. Reconnect the Revision Request MCP server, then verify the folder with rr_list_workspaces.');
  }
  function register(id: string, action?: Action) {
    context.subscriptions.push(vscode.commands.registerCommand('revisionRequest.' + id, async () => {
      try { return await manage(action); }
      catch (error) { void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Could not manage MCP workspaces.'); }
    }));
  }
  register('manageMcpWorkspaces');
  register('connectToCodex', 'add');
  register('removeMcpWorkspace', 'remove');
  register('checkMcpCompatibility', 'diagnose');
}
