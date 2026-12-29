import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ReviewState, CompletionPrompt } from '../src/extension';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { BridgeMethod, McpStatus } from '../src/mcpTypes';
import type { McpBridge } from '../src/mcpBridge';
import { createRequestFromSnapshots } from '../src/createRequest';
import type { McpDiagnosticReport } from '../src/mcpDiagnostics';
import { PDFDocument } from 'pdf-lib';
import { createPortableReviewPdf, readPortableReviewPdf } from '../src/portableReviewPdf';
import { proposalIdentity, resolveRequest } from '../src/request';

interface ExtensionApi {
  getReadyCount(): number;
  getMcpDiagnostics(workspaceUri?: vscode.Uri): Promise<McpDiagnosticReport>;
  getMcpConfiguration(workspaceUri?: vscode.Uri): Promise<{json: {mcpServers: {revision_request: {command: string; args: string[]; env: Record<string, string>}}}; instanceId: string}>;
  mcpHandler(method: BridgeMethod, args: Record<string, unknown>, workspaceUri: string): Promise<unknown>;
  testCreateMcpLifecycle(start: () => Promise<McpBridge>): {ensure(republish?: boolean): Promise<McpBridge>; dispose(): Promise<void>};
  testDeactivate(): Promise<void>;
  testRunExclusive<T>(action: () => Promise<T>): Promise<T>;
  testFailNextRequestWriteAfterSave(): void;
  testRestorePreview(panel: vscode.WebviewPanel, state: unknown): Promise<void>;
  getState(uri: vscode.Uri): Promise<ReviewState>;
  decide(uri: vscode.Uri, file: string, hunk: string | undefined,
    decision: 'accepted' | 'ignored', revision: string): Promise<{completionPrompt: CompletionPrompt} | undefined>;
  decideNotebookCell(uri: vscode.Uri, file: string, group: string,
    decision: 'pending' | 'accepted' | 'ignored', revision: string): Promise<unknown>;
  decideNotebookLine(uri: vscode.Uri, file: string, group: string, action: string,
    decision: 'pending' | 'accepted' | 'ignored', revision: string): Promise<unknown>;
  resolveCompletion(uri: vscode.Uri, completionId: string, revision: string, deleteRequest: boolean, rememberChoice: boolean, deletePdf?: boolean): Promise<{deleted: boolean}>;
  deleteRequest(uri: vscode.Uri): Promise<void>;
  generateReviewPdf(uri: vscode.Uri, revision: string): Promise<void>;
  testConfirmNextPdfBuild(): void;
  testNavigateOriginal(uri: vscode.Uri, file: string, id: string, revision: string, column: vscode.ViewColumn, pdf: boolean): Promise<unknown>;
  importPdfReview(uri: vscode.Uri, revision: string): Promise<{completionPrompt: CompletionPrompt} | undefined>;
  applyPdfReview(uri: vscode.Uri, revision: string, pdfHash: string): Promise<{completionPrompt: CompletionPrompt} | undefined>;
  undo(uri: vscode.Uri, file: string, hunk: string, revision: string): Promise<void>;
  editPending(uri: vscode.Uri, file: string, hunk: string, draft: string, revision: string): Promise<{changed: boolean; revision: string}>;
}

interface Fixture {
  request: vscode.Uri;
  target: vscode.Uri;
  relative: string;
  before: string;
  after: string;
}

export async function run(): Promise<void> {
  const workspace = vscode.workspace.workspaceFolders?.[0]?.uri;
  assert.ok(workspace, 'An isolated fixture workspace must be open.');
  const extension = vscode.extensions.getExtension<ExtensionApi>('kyjung2357.revision-request');
  assert.ok(extension, 'The actual development extension must be registered.');
  const api = await extension.activate();
  assert.equal(typeof api.getState, 'function');
  assert.equal(typeof api.decide, 'function');
  assert.equal(typeof api.undo, 'function');
  assert.equal(vscode.workspace.isTrusted, true, 'The isolated test workspace must be trusted.');
  const outcomes: { name: string; passed: boolean; error?: string }[] = [];

  async function fixture(name: string, before: string, after: string, extension = '.tex'): Promise<Fixture> {
    const relative = name + extension;
    const target = vscode.Uri.joinPath(workspace!, relative);
    const request = vscode.Uri.joinPath(workspace!, relative + '.rr');
    await vscode.workspace.fs.writeFile(target, Buffer.from(before, 'utf8'));
    await vscode.workspace.fs.writeFile(request, Buffer.from(JSON.stringify(createRequestFromSnapshots(relative, before, after), null, 2), 'utf8'));
    return { request, target, relative, before, after };
  }
  const bytes = async (uri: vscode.Uri) => Buffer.from(await vscode.workspace.fs.readFile(uri));
  const latestRevision = async (uri: vscode.Uri) => (await api.getState(uri)).revision;
  async function ready(item: Fixture) {
    let state = await api.getState(item.request);
    const deadline = Date.now() + 5000;
    while (state.error?.includes('changed while loading') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25)); state = await api.getState(item.request);
    }
    assert.equal(state.error, undefined, state.error);
    assert.equal(state.files.length, 1);
    assert.equal(state.files[0]!.issue, undefined, state.files[0]!.issue);
    return state;
  }
  async function check(name: string, test: () => Promise<void>) {
    try {
      await test();
      outcomes.push({name, passed: true});
      console.log('PASS ' + name);
    } catch (error) {
      const detail = error instanceof Error ? error.stack ?? error.message : String(error);
      outcomes.push({name, passed: false, error: detail});
      console.error('FAIL ' + name + '\n' + detail);
    }
  }

  await check('The activated extension registers Open Preview and loads a real notebook review webview', async () => {
    const commands = await vscode.commands.getCommands(true);
    assert.ok(commands.includes('revisionRequest.manageAutomaticPdfBuilds'));
    assert.ok(commands.includes('revisionRequest.openPreview'),
      'Open Preview must be registered by the actual activated bundle, not only declared in package.json.');
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7XkAAAAASUVORK5CYII=';
    const markdownBefore = '# Notebook preview\n\nThe energy is $x^2$.\n';
    const markdownAfter = '# Notebook preview\n\nThe energy is $x^3$.\n';
    const notebook = (markdown: string, code: string) => JSON.stringify({
      nbformat: 4, nbformat_minor: 5, metadata: {},
      cells: [
        {id: 'markdown', cell_type: 'markdown', metadata: {}, source: [markdown]},
        {id: 'code', cell_type: 'code', metadata: {}, execution_count: 1, source: [code],
          outputs: [{output_type: 'display_data', metadata: {}, data: {'image/png': png}}]},
      ],
    }, null, 2) + '\n';
    const item = await fixture('notebook-activation', notebook(markdownBefore, 'print(1)\n'),
      notebook(markdownAfter, 'print(2)\n'), '.ipynb');
    const original = await bytes(item.target);
    const request = await bytes(item.request);
    const readyBefore = api.getReadyCount();
    try {
      await vscode.commands.executeCommand('revisionRequest.openPreview', item.request);
      const deadline = Date.now() + 10000;
      while (api.getReadyCount() <= readyBefore && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(api.getReadyCount() > readyBefore, 'The real notebook webview must load and send its ready handshake.');
      assert.ok(vscode.window.tabGroups.all.some(group => group.tabs.some(tab =>
        tab.input instanceof vscode.TabInputWebview && tab.label === path.basename(item.request.fsPath) + ' — Preview')),
      'Open Preview must create a genuine notebook review webview tab.');
      const state = await ready(item);
      const review = state.files[0]!.notebook;
      assert.ok(review, 'The real extension must project notebook cells instead of falling back to raw JSON.');
      assert.equal(review.issue, undefined, review.issue);
      assert.equal(review.cells.length, 2);
      const markdown = review.cells.find(cell => cell.before?.kind === 'markdown');
      assert.ok(markdown);
      assert.equal(markdown.before!.source, markdownBefore);
      assert.equal(markdown.after!.source, markdownAfter);
      const code = review.cells.find(cell => cell.before?.kind === 'code');
      assert.ok(code);
      assert.equal(code.before!.source, 'print(1)\n');
      assert.equal(code.after!.source, 'print(2)\n');
      for (const cell of [code.before!, code.after!]) {
        assert.ok(cell.outputs?.some(output => output.kind === 'image' && output.mime === 'image/png' && output.base64 === png),
          'The projected notebook must retain the saved image output without running cells.');
      }
      assert.ok(review.groups.length > 0 && review.groups.every(group => group.decision === 'pending'));
      assert.deepEqual(await bytes(item.target), original, 'Opening a notebook review must not modify its source.');
      assert.deepEqual(await bytes(item.request), request, 'Opening a notebook review must not decide or rewrite its proposals.');
    } finally {
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
  });

  await check('Notebook source lines persist independently through splitting, cell bulk review, and Undo', async () => {
    const notebook = (source: string[]) => JSON.stringify({nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [
      {id: 'code', cell_type: 'code', metadata: {}, execution_count: null, outputs: [], source},
    ]}, null, 2) + '\n';
    const original = ['a = 1\n', 'b = 2\n', 'c = 3\n'];
    const proposed = ['a = 4\n', 'b = 5\n', 'c = 6\n'];
    const item = await fixture('notebook-line-decisions', notebook(original), notebook(proposed), '.ipynb');
    const rawRequest = await bytes(item.request);
    let state = await ready(item);
    let cell = state.files[0]!.notebook!.cells[0]!;
    assert.equal(cell.sourceActions!.length, 3);
    assert.deepEqual(await bytes(item.request), rawRequest, 'Opening must not split the stored request.');
    await api.decideNotebookLine(item.request, item.relative, cell.groupId!, cell.sourceActions![1]!.id, 'accepted', state.revision);
    assert.deepEqual(JSON.parse((await bytes(item.target)).toString()).cells[0].source, [original[0], proposed[1], original[2]]);
    assert.deepEqual(JSON.parse((await bytes(item.request)).toString()).request.map((entry: {status: string}) => entry.status), ['pending', 'accepted', 'pending']);
    state = await ready(item); cell = state.files[0]!.notebook!.cells[0]!;
    await api.decideNotebookLine(item.request, item.relative, cell.groupId!, cell.sourceActions![0]!.id, 'ignored', state.revision);
    state = await ready(item); cell = state.files[0]!.notebook!.cells[0]!;
    await api.decideNotebookCell(item.request, item.relative, cell.groupId!, 'accepted', state.revision);
    assert.deepEqual(JSON.parse((await bytes(item.target)).toString()).cells[0].source, [original[0], proposed[1], proposed[2]]);
    assert.deepEqual(JSON.parse((await bytes(item.request)).toString()).request.map((entry: {status: string}) => entry.status), ['ignored', 'accepted', 'accepted']);
    state = await ready(item); cell = state.files[0]!.notebook!.cells[0]!;
    await api.decideNotebookLine(item.request, item.relative, cell.groupId!, cell.sourceActions![2]!.id, 'pending', state.revision);
    assert.deepEqual(JSON.parse((await bytes(item.target)).toString()).cells[0].source, [original[0], proposed[1], original[2]]);
    state = await ready(item);
    assert.deepEqual(state.files[0]!.notebook!.cells[0]!.sourceActions!.map(action => action.decision), ['ignored', 'accepted', 'pending']);
  });

  await check('MCP diagnostics command authenticates this workspace without changing source, proposals, or decision permissions', async () => {
    const item = await fixture('mcp-diagnostics-readonly', 'unchanged source\n', 'proposal only\n');
    const targetBefore = await bytes(item.target);
    const requestBefore = await bytes(item.request);
    const permissionBefore = vscode.workspace.getConfiguration('revisionRequest').inspect('mcp.allowAgentDecisions');
    assert.ok(extension.packageJSON.contributes.commands.some((command: {command: string}) => command.command === 'revisionRequest.diagnoseMcp'));
    const report = await vscode.commands.executeCommand<McpDiagnosticReport>('revisionRequest.diagnoseMcp', workspace);
    assert.ok(report);
    assert.equal(report.workspaceUri, workspace!.toString());
    assert.equal(report.extensionVersion, extension.packageJSON.version);
    assert.equal(report.checks.find(check => check.stage === 'Adapter')?.status, 'ok');
    assert.equal(report.checks.find(check => check.stage === 'Bridge')?.status, 'ok');
    assert.equal(report.checks.find(check => check.stage === 'Agent tool discovery')?.status, 'unknown');
    assert.deepEqual(await bytes(item.target), targetBefore);
    assert.deepEqual(await bytes(item.request), requestBefore);
    assert.deepEqual(vscode.workspace.getConfiguration('revisionRequest').inspect('mcp.allowAgentDecisions'), permissionBefore);
    const unavailable = await api.getMcpDiagnostics(vscode.Uri.joinPath(workspace!, 'not-a-workspace-folder'));
    assert.equal(unavailable.workspaceUri, undefined);
    assert.equal(unavailable.checks.find(check => check.stage === 'Workspace')?.status, 'blocked');
  });

  async function testBridgeRecord() {
    const configuration = await api.getMcpConfiguration(workspace);
    const {args} = configuration.json.mcpServers.revision_request;
    assert.equal(args[1], '--registry-dir');
    const scratch = path.dirname(workspace!.fsPath);
    assert.equal(path.basename(scratch), '.codex-test');
    const relative = path.relative(scratch, args[2]!);
    assert.ok(!path.isAbsolute(relative) && relative.startsWith('profile-'), 'Use the isolated Extension Host profile only.');
    assert.match(configuration.instanceId, /^[a-f0-9-]{36}$/);
    const filename = path.join(args[2]!, configuration.instanceId + '.json');
    const record = JSON.parse(await fs.readFile(filename, 'utf8'));
    assert.equal(record.instanceId, configuration.instanceId);
    assert.equal(record.pid, process.pid);
    assert.ok(record.workspaces.some((root: {uri: string}) => root.uri === workspace!.toString()));
    return filename;
  }
  await check('Copying MCP configuration republishes a missing window record without changing the instance', async () => {
    const filename = await testBridgeRecord();
    await fs.unlink(filename);
    const offline = await api.getMcpDiagnostics(workspace);
    assert.equal(offline.checks.find(check => check.stage === 'Bridge')?.status, 'blocked');
    await assert.rejects(fs.stat(filename), {code: 'ENOENT'}, 'Diagnostics must stay read-only.');
    assert.equal(await testBridgeRecord(), filename);
    const recovered = await api.getMcpDiagnostics(workspace);
    assert.equal(recovered.checks.find(check => check.stage === 'Bridge')?.status, 'ok');
    assert.equal(recovered.checks.find(check => check.stage === 'Workspace routing')?.status, 'ok');
  });
  await check('A folder change during the first MCP publication is replayed on the same bridge', async () => {
    let release!: () => void;
    const writing = new Promise<void>(resolve => {release = resolve;});
    let folders = ['first'], published: string[] = [], starts = 0;
    const lifecycle = api.testCreateMcpLifecycle(async () => {
      starts++;
      const snapshot = folders;
      await writing;
      published = snapshot;
      return {instanceId: 'test', registryDir: 'in-memory', async publish() {published = folders;}, async dispose() {}};
    });
    const activation = lifecycle.ensure();
    folders = ['first', 'second'];
    const changed = lifecycle.ensure(true);
    release();
    const [initial, refreshed] = await Promise.all([activation, changed]);
    assert.equal(starts, 1);
    assert.equal(initial, refreshed);
    assert.deepEqual(published, folders);
    await lifecycle.dispose();
  });
  await check('Shutdown waits for an in-flight MCP start and shares one asynchronous disposal', async () => {
    let finishStart!: () => void, finishCleanup!: () => void;
    const starting = new Promise<void>(resolve => {finishStart = resolve;});
    const cleanup = new Promise<void>(resolve => {finishCleanup = resolve;});
    let disposals = 0, stopped = false;
    const lifecycle = api.testCreateMcpLifecycle(async () => {
      await starting;
      return {instanceId: 'test', registryDir: 'in-memory', async publish() {assert.fail('Published during shutdown');},
        async dispose() {disposals++; await cleanup;}};
    });
    const activation = assert.rejects(lifecycle.ensure(), /shutting down/);
    const event = assert.rejects(lifecycle.ensure(true), /shutting down/);
    const shutdown = lifecycle.dispose();
    assert.equal(lifecycle.dispose(), shutdown);
    void shutdown.then(() => {stopped = true;});
    finishStart();
    await Promise.all([activation, event]);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(disposals, 1);
    assert.equal(stopped, false);
    finishCleanup();
    await shutdown;
    assert.equal(stopped, true);
    await assert.rejects(lifecycle.ensure(), /shutting down/);
  });

  await check('RR language keeps JSON schema, completion and formatting without changing ordinary JSON or icon theme', async () => {
    const iconThemeBefore = vscode.workspace.getConfiguration('workbench').get<string | null>('iconTheme');
    const language = extension.packageJSON.contributes.languages.find((item: {id: string}) => item.id === 'revision-request');
    assert.ok(language.extensions.includes('.rr'));
    assert.equal(language.icon.light, './media/rr-file-icon.svg');
    assert.equal(language.icon.dark, './media/rr-file-icon.svg');
    assert.ok(extension.packageJSON.extensionDependencies.includes('vscode.json-language-features'));
    assert.ok(vscode.extensions.getExtension('vscode.json-language-features')?.isActive,
      'The real built-in JSON extension must be active as a dependency.');
    const schemaUri = vscode.Uri.joinPath(workspace!, 'schema-check.tex.rr');
    const schemaText = JSON.stringify({
      path: 'schema-check.tex', request: [{line: 1, before: 'before', after: 'after', status: 'invalid'}],
    });
    await vscode.workspace.fs.writeFile(schemaUri, Buffer.from(schemaText));
    const document = await vscode.workspace.openTextDocument(schemaUri);
    assert.equal(document.languageId, 'revision-request');
    await vscode.window.showTextDocument(document, {preview: false});
    const statusPosition = document.positionAt(schemaText.indexOf('invalid'));
    const diagnosticDeadline = Date.now() + 20000;
    const statusDiagnostics = () => vscode.languages.getDiagnostics(schemaUri)
      .filter(diagnostic => diagnostic.range.contains(statusPosition) && diagnostic.severity <= vscode.DiagnosticSeverity.Warning);
    while (statusDiagnostics().length === 0 && Date.now() < diagnosticDeadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(statusDiagnostics().some(diagnostic => /pending|accepted|ignored/.test(diagnostic.message)),
      'The bundled RR schema must reject invalid status through the built-in JSON language server. Diagnostics: ' +
      JSON.stringify(vscode.languages.getDiagnostics(schemaUri).map(diagnostic => ({message: diagnostic.message, range: diagnostic.range}))));
    const formatting = await vscode.commands.executeCommand<vscode.TextEdit[]>(
      'vscode.executeFormatDocumentProvider', schemaUri, {tabSize: 2, insertSpaces: true});
    assert.ok(formatting?.length, 'The built-in JSON formatter must also register for RR documents.');
    let formatted = schemaText;
    for (const edit of [...formatting!].sort((a, b) => document.offsetAt(b.range.start) - document.offsetAt(a.range.start))) {
      formatted = formatted.slice(0, document.offsetAt(edit.range.start)) + edit.newText +
        formatted.slice(document.offsetAt(edit.range.end));
    }
    assert.ok(formatted.includes('\n'));
    assert.deepEqual(JSON.parse(formatted), JSON.parse(schemaText));
    assert.deepEqual(await bytes(schemaUri), Buffer.from(schemaText), 'Requesting formatting must not save source bytes.');

    const completionUri = vscode.Uri.joinPath(workspace!, 'completion-check.tex.rr');
    await vscode.workspace.fs.writeFile(completionUri, Buffer.from('{\n  \n}\n'));
    assert.equal((await vscode.workspace.openTextDocument(completionUri)).languageId, 'revision-request');
    const completion = await vscode.commands.executeCommand<vscode.CompletionList>(
      'vscode.executeCompletionItemProvider', completionUri, new vscode.Position(1, 2));
    const labels = completion?.items.map(item => typeof item.label === 'string' ? item.label : item.label.label) ?? [];
    assert.ok(labels.some(label => label.includes('path')), 'RR schema properties must appear in completion.');
    assert.ok(labels.some(label => label.includes('request')));
    assert.equal(labels.some(label => label.includes('version')), false);

    const ordinaryUri = vscode.Uri.joinPath(workspace!, 'ordinary.json');
    await vscode.workspace.fs.writeFile(ordinaryUri, Buffer.from('{"ordinary":true}'));
    assert.equal((await vscode.workspace.openTextDocument(ordinaryUri)).languageId, 'json');
    const ordinaryFormatting = await vscode.commands.executeCommand<vscode.TextEdit[]>(
      'vscode.executeFormatDocumentProvider', ordinaryUri, {tabSize: 2, insertSpaces: true});
    assert.ok(ordinaryFormatting?.length, 'Ordinary JSON formatting must remain available.');
    assert.equal(vscode.workspace.getConfiguration('workbench').get('iconTheme'), iconThemeBefore,
      'Registering an RR language icon must not switch the active file-icon theme.');
  });

  await check('Opening RR JSON source and its in-place comparison then ignoring changes never writes the target', async () => {
    const item = await fixture('preview-ignore', 'alpha\r\nbeta\r\ngamma', 'ALPHA\r\nbeta\r\nGAMMA');
    const original = await bytes(item.target);
    const sourceBefore = await bytes(item.request);
    const readyBefore = api.getReadyCount();
    await vscode.commands.executeCommand('vscode.open', item.request);
    assert.ok(vscode.window.tabGroups.all.some(group => group.tabs.some(tab =>
      tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === item.request.toString())),
      'The .rr file must open as ordinary JSON source.');
    const reviewColumn = vscode.window.tabGroups.activeTabGroup.viewColumn;
    const groupsBefore = vscode.window.tabGroups.all.length;
    await vscode.commands.executeCommand('revisionRequest.openPreview', item.request);
    const readyDeadline = Date.now() + 10000;
    while (api.getReadyCount() <= readyBefore && Date.now() < readyDeadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(api.getReadyCount() > readyBefore, 'The real webview script must load and send its ready handshake.');
    const activePreview = () => {
      const group = vscode.window.tabGroups.activeTabGroup;
      return group.viewColumn === reviewColumn &&
        group.activeTab?.input instanceof vscode.TabInputWebview &&
        group.activeTab.label === path.basename(item.request.fsPath) + ' — Preview';
    };
    const layoutDeadline = Date.now() + 5000;
    while (!activePreview() && Date.now() < layoutDeadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(activePreview(), 'The live side-by-side preview must open in the current editor column.');
    assert.equal(vscode.window.tabGroups.all.length, groupsBefore,
      'Preview must not split the native editor layout.');
    assert.equal(vscode.window.tabGroups.all.some(group => group.tabs.some(tab =>
      tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === item.target.toString())), false,
      'The comparison displays both texts inside its panel; it must not automatically open the native target.');
    const layoutMenu = extension.packageJSON.contributes.menus['editor/title'].find((item: {command: string}) => item.command === 'revisionRequest.toggleLayout');
    assert.equal(layoutMenu.when, 'activeWebviewPanelId == revisionRequest.review');
    assert.match(layoutMenu.group, /^navigation/);
    await vscode.commands.executeCommand('revisionRequest.toggleLayout', vscode.Uri.parse('webview-panel:webview-panel/webview-revisionRequest.review-layout'));
    await vscode.commands.executeCommand('revisionRequest.toggleLayout', vscode.Uri.parse('webview-panel:webview-panel/webview-revisionRequest.review-layout'));
    assert.deepEqual(await bytes(item.target), original, 'Changing the comparison layout never writes the original.');
    let state = await ready(item);
    assert.equal(state.files[0]!.hunks.length, 2);
    assert.deepEqual(await bytes(item.target), original);
    await api.decide(item.request, item.relative, state.files[0]!.hunks[0]!.id, 'ignored', await latestRevision(item.request));
    state = await ready(item);
    assert.equal(state.files[0]!.hunks[0]!.decision, 'ignored');
    assert.equal(state.files[0]!.hunks[1]!.decision, 'pending');
    const contextActions = extension.packageJSON.contributes.menus['explorer/context'] as {command: string; when: string}[];
    for (const command of ['revisionRequest.openDiff', 'revisionRequest.openSource']) {
      assert.ok(contextActions.some(action => action.command === command && action.when === 'resourceExtname == .rr'),
        command + ' must be available from the .rr Explorer context menu.');
    }
    await vscode.commands.executeCommand('revisionRequest.openDiff', item.request);
    const diffDeadline = Date.now() + 5000;
    while (!(vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff) && Date.now() < diffDeadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const diff = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    assert.ok(diff instanceof vscode.TabInputTextDiff, 'Native diff must open a genuine VS Code comparison.');
    assert.equal((await vscode.workspace.openTextDocument(diff.original)).getText(), item.before);
    assert.equal((await vscode.workspace.openTextDocument(diff.modified)).getText(), 'alpha\r\nbeta\r\nGAMMA',
      'The comparison must include pending edits while excluding the ignored first change.');
    assert.deepEqual(await bytes(item.target), original);
    await api.decide(item.request, item.relative, undefined, 'ignored', await latestRevision(item.request));
    assert.deepEqual(await bytes(item.target), original);
    assert.notDeepEqual(await bytes(item.request), sourceBefore, 'Decisions must persist in the .rr request.');
    assert.deepEqual(JSON.parse((await bytes(item.request)).toString('utf8')).request.map((entry: {status: string}) => entry.status), ['ignored', 'ignored']);
  });

  await check('Original PDF and TeX share the right group while Preview keeps focus', async () => {
    const before = '\\documentclass{article}\n\\begin{document}\nOld line.\n\\end{document}\n';
    const item = await fixture('side-navigation', before, before.replace('Old line.', 'New line.'));
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText('Old line.');
    const pdfName = 'side-navigation.pdf';
    await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(workspace!, pdfName), await pdf.save());
    const state = await ready(item);
    await vscode.commands.executeCommand('revisionRequest.openPreview', item.request);
    const groups = vscode.window.tabGroups;
    const title = path.basename(item.request.fsPath) + ' — Preview';
    const preview = () => groups.activeTabGroup.activeTab?.label === title;
    const wait = async (condition: () => boolean) => {
      const until = Date.now() + 7000;
      while (!condition() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 40));
      assert.ok(condition(), JSON.stringify(groups.all.map(g => [g.viewColumn, g.isActive, g.activeTab?.label])));
    };
    await wait(preview);
    const left = groups.activeTabGroup.viewColumn, right = left + 1;
    const side = () => groups.all.find(g => g.viewColumn === right);
    const hasSource = (tab: vscode.Tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === item.target.toString();
    let showedSource = false;
    const watcher = groups.onDidChangeTabs(event => { if (event.opened.some(hasSource)) showedSource = true; });
    const go = (pdf: boolean) => api.testNavigateOriginal(item.request, item.relative, state.files[0]!.hunks[0]!.id, state.revision, vscode.ViewColumn.Beside, pdf);
    try {
      await go(true);
      await wait(() => preview() && side()?.activeTab?.label === pdfName);
      assert.equal(showedSource, false);
      assert.equal(groups.all.some(g => g.tabs.some(hasSource)), false);
      await go(false);
      await wait(() => preview() && Boolean(side()?.activeTab && hasSource(side()!.activeTab!)));
      assert.equal(vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === item.target.toString())?.selection.active.line, 2);
      await go(true);
      await wait(() => preview() && side()?.activeTab?.label === pdfName);
      assert.equal(groups.all.flatMap(g => g.tabs).filter(tab => tab.label === pdfName).length, 1);
      assert.equal(groups.activeTabGroup.viewColumn, left);
      assert.equal((await bytes(item.target)).toString(), before);
    } finally {
      watcher.dispose();
      await groups.close(groups.all.flatMap(g => g.tabs).filter(tab => hasSource(tab) || tab.label === pdfName || tab.label === title), true);
    }
  });

  await check('Explorer selects the RR PDF editor over a generic PDF association and honors an exact override', async () => {
    const config = vscode.workspace.getConfiguration('workbench');
    const previous = config.inspect<Record<string, string>>('editorAssociations')?.workspaceValue;
    const generic = {...previous, '*.pdf': 'default'};
    const file = vscode.Uri.joinPath(workspace!, 'review-opener.tex.rr.pdf');
    const ordinary = vscode.Uri.joinPath(workspace!, 'review-opener.pdf');
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText('Example proposal');
    const source = await pdf.save();
    const request = createRequestFromSnapshots('review-opener.tex', 'Old text\n', 'New text\n');
    const review = await createPortableReviewPdf(source, {
      format: 'revision-request-pdf', formatVersion: 1, exportId: 'opener-test', createdAt: new Date().toISOString(),
      path: request.path, proposalIdentity: proposalIdentity(request), sourceHash: createHash('sha256').update('Old text\n').digest('hex'), request,
      entries: [{id: 'entry', index: 0, originalDecision: 'pending'}],
    }, [{entryId: 'entry', page: 0, x: 40, y: 100}]);
    await vscode.workspace.fs.writeFile(file, review);
    await vscode.workspace.fs.writeFile(ordinary, source);
    const open = async (uri: vscode.Uri, expected: string) => {
      await vscode.commands.executeCommand('vscode.open', uri);
      const groups = vscode.window.tabGroups;
      const deadline = Date.now() + 5000;
      while (groups.activeTabGroup.activeTab?.label !== path.basename(uri.fsPath) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      const tab = groups.activeTabGroup.activeTab;
      assert.ok(tab && tab.label === path.basename(uri.fsPath));
      try {
        const input = tab.input;
        assert.equal(input instanceof vscode.TabInputCustom ? input.viewType : input instanceof vscode.TabInputText ? 'default' : undefined, expected);
      } finally { await groups.close(tab); }
    };
    try {
      // Let VS Code resolve each editor as it would in Explorer. Avoid vscode.openWith.
      await open(file, 'revisionRequest.pdfReview');
      await config.update('editorAssociations', generic, vscode.ConfigurationTarget.Workspace);
      await open(file, 'revisionRequest.pdfReview');
      await open(ordinary, 'default');
      await config.update('editorAssociations', {...generic, '*.rr.pdf': 'default'}, vscode.ConfigurationTarget.Workspace);
      await open(file, 'default');
      assert.deepEqual(await bytes(file), Buffer.from(review));
    } finally {
      await config.update('editorAssociations', previous, vscode.ConfigurationTarget.Workspace);
    }
  });

  await check('Partial approvals change only selected groups, in either order', async () => {
    const item = await fixture('partial-accept',
      'one\ntwo\nthree\nfour\nfive\n',
      'ONE\ntwo\nthree\nfour\nFIVE\n');
    let state = await ready(item);
    const hunks = state.files[0]!.hunks;
    assert.equal(hunks.length, 2);
    await api.decide(item.request, item.relative, hunks[1]!.id, 'accepted', await latestRevision(item.request));
    assert.deepEqual(await bytes(item.target), Buffer.from('one\ntwo\nthree\nfour\nFIVE\n'));
    state = await ready(item);
    assert.equal(state.files[0]!.hunks[0]!.decision, 'pending');
    assert.equal(state.files[0]!.hunks[1]!.decision, 'accepted');
    await api.decide(item.request, item.relative, hunks[0]!.id, 'accepted', await latestRevision(item.request));
    assert.deepEqual(await bytes(item.target), Buffer.from(item.after));
    state = await ready(item);
    assert.ok(state.files[0]!.hunks.every(hunk => hunk.decision === 'accepted'));
    await assert.rejects(api.decide(item.request, item.relative, hunks[0]!.id, 'accepted', state.revision),
      /no pending changes/i);
    assert.deepEqual(await bytes(item.target), Buffer.from(item.after));
  });

  await check('An independently edited original is refused and never overwritten', async () => {
    const item = await fixture('stale-target', 'original\n', 'proposal\n');
    const state = await ready(item);
    const intervening = Buffer.from('user edit after proposal\n');
    await vscode.workspace.fs.writeFile(item.target, intervening);
    const originalRequest = await bytes(item.request);
    await assert.rejects(api.decide(item.request, item.relative, undefined, 'accepted', state.revision), /request changed/i);
    assert.deepEqual(await bytes(item.target), intervening);
    const blocked = await api.getState(item.request);
    assert.notEqual(blocked.revision, state.revision, 'Source tracking invalidates stale action revisions.');
    assert.equal(blocked.rawRevision, state.rawRevision, 'External source edits do not rewrite the request.');
    assert.equal(blocked.files[0]!.issue, undefined, 'The source conflict belongs to this pending block.');
    assert.match(blocked.files[0]!.hunks[0]!.conflict ?? '', /changed inside this pending block/i);
    assert.equal(blocked.files[0]!.hunks[0]!.decision, 'pending');
    await assert.rejects(api.decide(item.request, item.relative, undefined, 'accepted', blocked.revision), /changed inside this pending block/i);
    assert.deepEqual(await bytes(item.target), intervening); assert.deepEqual(await bytes(item.request), originalRequest);
  });

  await check('A dirty unsaved target editor is refused and its disk content stays unchanged', async () => {
    const item = await fixture('dirty-editor', 'saved original\n', 'proposal\n');
    const state = await ready(item);
    const document = await vscode.workspace.openTextDocument(item.target);
    const editor = await vscode.window.showTextDocument(document);
    try {
      const edited = await editor.edit(builder => builder.insert(new vscode.Position(0, 0), 'unsaved '));
      assert.equal(edited, true);
      assert.equal(document.isDirty, true);
      await assert.rejects(api.decide(item.request, item.relative, undefined, 'accepted', state.revision),
        /unsaved edits/i);
      assert.equal(document.getText(), 'unsaved saved original\n');
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
    } finally {
      await vscode.window.showTextDocument(document);
      await vscode.commands.executeCommand('workbench.action.files.revert');
    }
    assert.equal(document.isDirty, false);
  });

  await check('A changed .rr revision invalidates an approval from the old comparison', async () => {
    const item = await fixture('stale-request', 'saved original\n', 'proposal\n');
    const old = await ready(item);
    const requestDocument = await vscode.workspace.openTextDocument(item.request);
    const request = JSON.parse(requestDocument.getText());
    request.request[0].after = 'a different proposal';
    const edit = new vscode.WorkspaceEdit();
    edit.replace(item.request, new vscode.Range(new vscode.Position(0, 0),
      requestDocument.positionAt(requestDocument.getText().length)), JSON.stringify(request, null, 2));
    assert.equal(await vscode.workspace.applyEdit(edit), true);
    assert.equal(await requestDocument.save(), true);
    const fresh = await ready(item);
    assert.notEqual(fresh.revision, old.revision);
    await assert.rejects(api.decide(item.request, item.relative, undefined, 'accepted', old.revision),
      /request changed/i);
    assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
    assert.ok(fresh.files[0]!.hunks.every(hunk => hunk.decision === 'pending'));
  });

  await check('Accepting preserves UTF-8 BOM, CRLF, Unicode and absence of a final newline', async () => {
    const item = await fixture('bom-crlf',
      '\uFEFF첫째 😀\r\nold\r\nlast',
      '\uFEFF첫째 😀\r\nnew\r\nlast');
    const state = await ready(item);
    const original = await bytes(item.target);
    assert.deepEqual(original.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
    await api.decide(item.request, item.relative, undefined, 'accepted', await latestRevision(item.request));
    assert.deepEqual(await bytes(item.target), Buffer.from(item.after, 'utf8'));
    assert.equal((await ready(item)).files[0]!.hunks[0]!.decision, 'accepted');
  });

  await check('Saved RR fingerprints tolerate editor EOL normalization while retaining decisions, dirty guards and completion cleanup', async () => {
    const config = vscode.workspace.getConfiguration('revisionRequest');
    const previousCleanup = config.inspect<boolean>('autoDeleteCompleted')?.workspaceValue;
    await config.update('autoDeleteCompleted', false, vscode.ConfigurationTarget.Workspace);
    try {
      for (const style of ['lf', 'crlf', 'mixed'] as const) {
        const item = await fixture('request-eol-' + style, '\uFEFFold\r\ncontext\r\nlast', '\uFEFFNEW\r\ncontext\r\nLAST');
        const json = (await bytes(item.request)).toString('utf8');
        const savedText = style === 'lf' ? json : style === 'crlf' ? json.replace(/\n/g, '\r\n') :
          '\uFEFF' + json.replace(/\n/g, '\r\n') + '\n';
        const originalRequest = Buffer.from(savedText);
        await vscode.workspace.fs.writeFile(item.request, originalRequest);
        const document = await vscode.workspace.openTextDocument(item.request);
        let state = await ready(item);
        const savedHash = createHash('sha256').update(savedText.replace(/^\uFEFF/, '')).digest('hex');
        assert.equal(state.rawRevision, savedHash, 'Raw revision must hash saved JSON, excluding only its optional BOM.');
        assert.notEqual(state.revision, state.rawRevision, 'Decision revision also binds the tracked source.');
        assert.equal((await ready(item)).revision, state.revision, 'An unchanged tracked source retains a stable action revision.');
        if (style === 'mixed') {
          assert.notEqual(createHash('sha256').update(document.getText()).digest('hex'), savedHash,
            'This fixture must reproduce the actual mixed-EOL text-model mismatch.');
          const edit = new vscode.WorkspaceEdit(); edit.insert(item.request, new vscode.Position(0, 0), ' ');
          assert.equal(await vscode.workspace.applyEdit(edit), true);
          try {
            assert.equal(document.isDirty, true);
            await assert.rejects(api.decide(item.request, item.relative, undefined, 'ignored', state.revision), /save the \.rr|request changed/i);
            assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
          } finally {
            await vscode.window.showTextDocument(document);
            await vscode.commands.executeCommand('workbench.action.files.revert');
          }
        } else {
          assert.equal(createHash('sha256').update(document.getText()).digest('hex'), savedHash,
            'Uniform LF/CRLF requests retain their existing fingerprint convention.');
        }
        const [first, last] = state.files[0]!.hunks;
        assert.ok(first && last);
        await api.decide(item.request, item.relative, first.id, 'ignored', await latestRevision(item.request));
        state = await ready(item);
        assert.equal(state.files[0]!.hunks[0]!.decision, 'ignored');
        assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
        await api.undo(item.request, item.relative, first.id, await latestRevision(item.request));
        await api.decide(item.request, item.relative, last.id, 'accepted', await latestRevision(item.request));
        state = await ready(item);
        assert.equal(state.files[0]!.hunks[1]!.decision, 'accepted');
        assert.deepEqual(await bytes(item.target), Buffer.from('\uFEFFold\r\ncontext\r\nLAST'));
        await api.undo(item.request, item.relative, last.id, await latestRevision(item.request));
        assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
        assert.deepEqual(await bytes(item.request), originalRequest, 'Review must not rewrite request whitespace or its BOM.');
        if (style === 'mixed') {
          await config.update('autoDeleteCompleted', true, vscode.ConfigurationTarget.Workspace);
          const completion = (await api.decide(item.request, item.relative, undefined, 'accepted', await latestRevision(item.request)))?.completionPrompt;
          assert.ok(completion, 'Batch completion asks before deleting a mixed-EOL request.');
          await api.resolveCompletion(item.request, completion.completionId, completion.revision, true, false);
          assert.deepEqual(await bytes(item.target), Buffer.from(item.after));
          await assert.rejects(async () => vscode.workspace.fs.stat(item.request), 'A completed mixed-EOL request must still be cleaned up.');
        }
      }
    } finally { await config.update('autoDeleteCompleted', previousCleanup, vscode.ConfigurationTarget.Workspace); }
  });

  await check('Editing a pending block changes only its RR token and preserves resolved decisions, source bytes and Undo', async () => {
    assert.equal(typeof api.editPending, 'function');
    const config = vscode.workspace.getConfiguration('revisionRequest');
    const previousCleanup = config.inspect<boolean>('autoDeleteCompleted')?.workspaceValue;
    await config.update('autoDeleteCompleted', false, vscode.ConfigurationTarget.Workspace);
    try {
      const item = await fixture('pending-draft', 'first\ncontext 1\nmiddle\ncontext 2\nlast\n', 'FIRST\ncontext 1\nMIDDLE\ncontext 2\nLAST\n');
      const base = (await bytes(item.request)).toString('utf8');
      const raw = '\uFEFF' + base.replace('{\n', '{\r\n  "opaque":{"huge":900719925474099312345,"keep":"exact"},\n');
      await vscode.workspace.fs.writeFile(item.request, Buffer.from(raw));
      let state = await ready(item);
      const [first, middle, last] = state.files[0]!.hunks;
      assert.ok(first && middle && last);
      await api.decide(item.request, item.relative, first.id, 'accepted', await latestRevision(item.request));
      await api.decide(item.request, item.relative, last.id, 'ignored', await latestRevision(item.request));
      state = await ready(item);
      const original = await bytes(item.target);
      const pendingDraft = 'EDITED MIDDLE';
      await assert.rejects(api.editPending(item.request, item.relative, middle.id, 'invalid\0text', state.revision), /NUL/i);
      const beforeDraft = (await bytes(item.request)).toString('utf8');
      const edited = await api.editPending(item.request, item.relative, middle.id, pendingDraft, await latestRevision(item.request));
      assert.equal(edited.changed, true); assert.notEqual(edited.revision, state.revision);
      assert.deepEqual(await bytes(item.target), original);
      assert.deepEqual(await bytes(item.request), Buffer.from(beforeDraft.replace(JSON.stringify('MIDDLE'), JSON.stringify('EDITED MIDDLE'))),
        'All bytes outside the after token, including unknown numeric metadata and BOM, must survive.');
      const oldRevision = state.revision;
      state = await ready(item);
      assert.equal(state.revision, edited.revision);
      assert.equal(state.files[0]!.hunks.find(hunk => hunk.id === first.id)?.decision, 'accepted');
      assert.equal(state.files[0]!.hunks.find(hunk => hunk.id === last.id)?.decision, 'ignored');
      const pending = state.files[0]!.hunks.find(hunk => hunk.decision === 'pending');
      assert.ok(pending);
      await assert.rejects(api.editPending(item.request, item.relative, pending.id, 'stale\n', oldRevision), /request changed/i);
      await assert.rejects(api.editPending(item.request, item.relative, first.id, 'resolved\n', state.revision), /pending|resolved/i);
      await assert.rejects(api.editPending(item.request, item.relative, last.id, 'resolved\n', state.revision), /pending|resolved/i);
      const beforeNoop = await bytes(item.request);
      assert.deepEqual(await api.editPending(item.request, item.relative, pending.id, pending.draftAfter ?? pending.after.replace(/\n$/, ''), await latestRevision(item.request)),
        {changed: false, revision: state.revision});
      assert.deepEqual(await bytes(item.request), beforeNoop);
      await api.decide(item.request, item.relative, pending.id, 'accepted', await latestRevision(item.request));
      assert.deepEqual(await bytes(item.target), Buffer.from('FIRST\ncontext 1\nEDITED MIDDLE\ncontext 2\nlast\n'));
      await api.undo(item.request, item.relative, pending.id, await latestRevision(item.request));
      assert.deepEqual(await bytes(item.target), original, 'Undo restores only the edited block and keeps the prior acceptance.');
      await config.update('autoDeleteCompleted', true, vscode.ConfigurationTarget.Workspace);
      await api.editPending(item.request, item.relative, pending.id, pending.before.replace(/\r\n|\r/g, '\n').replace(/\n$/, ''), await latestRevision(item.request));
      state = await ready(item);
      assert.ok(state.files[0]!.hunks.every(hunk => hunk.decision !== 'pending'));
      await vscode.workspace.fs.stat(item.request); // Editing away the last pending change does not auto-delete.
      assert.deepEqual(await bytes(item.target), original);
    } finally { await config.update('autoDeleteCompleted', previousCleanup, vscode.ConfigurationTarget.Workspace); }
  });

  await check('Multiline groups remain atomic through exact draft editing, partial decisions and Undo with CRLF and BOM', async () => {
    const before = '\uFEFFheading\r\nold A\r\nold B\r\nanchor\r\nobsolete A\r\nobsolete B\r\nlast';
    const item = await fixture('multiline-blocks', before, before, '.py');
    await vscode.workspace.fs.writeFile(item.request, Buffer.from(JSON.stringify({path: item.relative, request: [
      {line: 2, before: 'old A\nold B', after: 'new A\nnew B', status: 'pending'},
      {line: 4, before: null, after: 'inserted A\ninserted B', reason: '', status: 'pending'},
      {line: 5, before: 'obsolete A\nobsolete B', after: null, status: 'pending'}
    ]})));
    let state = await ready(item);
    assert.equal(state.files[0]!.hunks.length, 3, 'One request entry produces one review group, regardless of line count.');
    assert.ok(state.files[0]!.hunks.every(hunk => !hunk.explanation));
    const replacement = state.files[0]!.hunks[0]!;
    const draft = 'edited A\nedited B\nedited C\n';
    await api.editPending(item.request, item.relative, replacement.id, draft, state.revision);
    assert.deepEqual(await bytes(item.target), Buffer.from(before), 'Saving the grouped draft cannot modify source.');
    state = await ready(item);
    const [changed, inserted, removed] = state.files[0]!.hunks;
    assert.ok(changed && inserted && removed);
    assert.equal(changed.draftAfter, draft, 'The displayed trailing blank line is preserved exactly.');
    await api.decide(item.request, item.relative, inserted.id, 'accepted', state.revision);
    assert.deepEqual(await bytes(item.target), Buffer.from(before.replace('anchor', 'inserted A\r\ninserted B\r\nanchor')));
    await api.decide(item.request, item.relative, changed.id, 'accepted', await latestRevision(item.request));
    const replacementText = 'edited A\r\nedited B\r\nedited C\r\n\r\n';
    const replaced = before.replace('old A\r\nold B\r\n', replacementText);
    assert.deepEqual(await bytes(item.target), Buffer.from(replaced.replace('anchor', 'inserted A\r\ninserted B\r\nanchor')));
    await api.undo(item.request, item.relative, inserted.id, await latestRevision(item.request));
    assert.deepEqual(await bytes(item.target), Buffer.from(replaced));
    await api.decide(item.request, item.relative, removed.id, 'accepted', await latestRevision(item.request));
    assert.deepEqual(await bytes(item.target), Buffer.from(replaced.replace('obsolete A\r\nobsolete B\r\n', '')));
    await api.undo(item.request, item.relative, changed.id, await latestRevision(item.request));
    assert.deepEqual(await bytes(item.target), Buffer.from(before.replace('obsolete A\r\nobsolete B\r\n', '')));
    await api.undo(item.request, item.relative, removed.id, await latestRevision(item.request));
    assert.deepEqual(await bytes(item.target), Buffer.from(before), 'Undo restores exact bytes without disturbing other decisions.');
  });

  await check('Pending draft saves reject dirty editors and independently changed originals or request revisions', async () => {
    const item = await fixture('pending-edit-guards', 'old\n', 'proposed\n');
    const state = await ready(item);
    const hunk = state.files[0]!.hunks[0]!;
    const requestBytes = await bytes(item.request);
    for (const uri of [item.target, item.request]) {
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document);
      assert.equal(await editor.edit(builder => builder.insert(new vscode.Position(0, 0), ' ')), true);
      try {
        assert.equal(document.isDirty, true);
        await assert.rejects(api.editPending(item.request, item.relative, hunk.id, 'edited\n', state.revision), /unsaved|save the \.rr|request changed/i);
        assert.deepEqual(await bytes(item.request), requestBytes);
        assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
      } finally {
        await vscode.window.showTextDocument(document);
        await vscode.commands.executeCommand('workbench.action.files.revert');
      }
    }
    await vscode.workspace.fs.writeFile(item.target, Buffer.from('external edit\n'));
    await assert.rejects(api.editPending(item.request, item.relative, hunk.id, 'edited\n', state.revision), /request changed/i);
    const conflicting = await ready(item);
    assert.notEqual(conflicting.revision, state.revision); assert.equal(conflicting.rawRevision, state.rawRevision);
    assert.match(conflicting.files[0]!.hunks[0]!.conflict ?? '', /changed inside this pending block/i);
    await assert.rejects(api.editPending(item.request, item.relative, hunk.id, 'edited\n', conflicting.revision), /changed inside this pending block/i);
    assert.deepEqual(await bytes(item.request), requestBytes);
    assert.deepEqual(await bytes(item.target), Buffer.from('external edit\n'));
    await vscode.workspace.fs.writeFile(item.target, Buffer.from(item.before));
    const document = await vscode.workspace.openTextDocument(item.request);
    const editor = await vscode.window.showTextDocument(document);
    assert.equal(await editor.edit(builder => builder.insert(new vscode.Position(0, 0), ' ')), true);
    assert.equal(await document.save(), true);
    const changedRequest = await bytes(item.request);
    await assert.rejects(api.editPending(item.request, item.relative, hunk.id, 'edited\n', state.revision), /request changed/i);
    assert.deepEqual(await bytes(item.request), changedRequest);
    assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
  });

  await check('A proposal write that commits then rejects retains resolved decisions through its recovery fingerprints', async () => {
    assert.equal(typeof api.testFailNextRequestWriteAfterSave, 'function');
    const item = await fixture('pending-edit-write-failure', 'first\ncontext\nlast\n', 'FIRST\ncontext\nLAST\n');
    let state = await ready(item);
    const [first, last] = state.files[0]!.hunks;
    assert.ok(first && last);
    await api.decide(item.request, item.relative, first.id, 'accepted', await latestRevision(item.request));
    const original = await bytes(item.target);
    api.testFailNextRequestWriteAfterSave();
    await api.editPending(item.request, item.relative, last.id, 'EDITED', await latestRevision(item.request));
    assert.equal(JSON.parse((await bytes(item.request)).toString('utf8')).request[1].after, 'EDITED');
    const deadline = Date.now() + 5000;
    do {
      state = await api.getState(item.request);
      if (!state.error) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    assert.equal(state.error, undefined, state.error);
    assert.equal(state.files[0]!.issue, undefined, state.files[0]!.issue);
    assert.equal(state.files[0]!.hunks.find(hunk => hunk.id === first.id)?.decision, 'accepted');
    assert.deepEqual(await bytes(item.target), original);
    const pending = state.files[0]!.hunks.find(hunk => hunk.decision === 'pending');
    assert.ok(pending);
    await api.decide(item.request, item.relative, pending.id, 'accepted', await latestRevision(item.request));
    assert.deepEqual(await bytes(item.target), Buffer.from('FIRST\ncontext\nEDITED\n'));
  });

  await check('Approval bypasses save-time formatting, trimming and final-newline insertion', async () => {
    const item = await fixture('save-participants', 'before  \r\nlast  ', 'after  \r\nlast  ');
    const state = await ready(item);
    const document = await vscode.workspace.openTextDocument(item.target);
    const files = vscode.workspace.getConfiguration('files', item.target);
    const editor = vscode.workspace.getConfiguration('editor', item.target);
    const previous = {
      final: files.inspect<boolean>('insertFinalNewline')?.workspaceFolderValue,
      trim: files.inspect<boolean>('trimTrailingWhitespace')?.workspaceFolderValue,
      format: editor.inspect<boolean>('formatOnSave')?.workspaceFolderValue,
      formatter: editor.inspect<string>('defaultFormatter')?.workspaceFolderValue,
    };
    let formattingCalls = 0;
    const formatter = vscode.languages.registerDocumentFormattingEditProvider({
      scheme: 'file', language: document.languageId, pattern: '**/save-participants.tex',
    }, {
      provideDocumentFormattingEdits() {
        formattingCalls++;
        return [vscode.TextEdit.insert(new vscode.Position(0, 0), 'UNAPPROVED FORMATTER EDIT\r\n')];
      },
    });
    try {
      await files.update('insertFinalNewline', true, vscode.ConfigurationTarget.WorkspaceFolder);
      await files.update('trimTrailingWhitespace', true, vscode.ConfigurationTarget.WorkspaceFolder);
      await editor.update('formatOnSave', true, vscode.ConfigurationTarget.WorkspaceFolder);
      await editor.update('defaultFormatter', 'kyjung2357.revision-request', vscode.ConfigurationTarget.WorkspaceFolder);
      const edits = await vscode.commands.executeCommand<vscode.TextEdit[]>(
        'vscode.executeFormatDocumentProvider', item.target, {tabSize: 2, insertSpaces: true});
      assert.ok(edits?.some(edit => edit.newText.includes('UNAPPROVED FORMATTER EDIT')),
        'The deliberately mutating formatter must actually be registered.');
      formattingCalls = 0;
      await api.decide(item.request, item.relative, undefined, 'accepted', await latestRevision(item.request));
      assert.equal(formattingCalls, 0, 'Approval must not invoke a save-time formatter.');
      assert.deepEqual(await bytes(item.target), Buffer.from(item.after),
        'Only the reviewed text may be saved, including its trailing spaces and missing final newline.');
      assert.equal((await ready(item)).files[0]!.hunks[0]!.decision, 'accepted');
      await api.undo(item.request, item.relative, state.files[0]!.hunks[0]!.id, await latestRevision(item.request));
      assert.equal(formattingCalls, 0, 'Undo must not invoke save-time formatters either.');
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before),
        'Undo must preserve original trailing whitespace and absent final newline.');
      assert.equal((await ready(item)).files[0]!.hunks[0]!.decision, 'pending');
    } finally {
      formatter.dispose();
      await files.update('insertFinalNewline', previous.final, vscode.ConfigurationTarget.WorkspaceFolder);
      await files.update('trimTrailingWhitespace', previous.trim, vscode.ConfigurationTarget.WorkspaceFolder);
      await editor.update('formatOnSave', previous.format, vscode.ConfigurationTarget.WorkspaceFolder);
      await editor.update('defaultFormatter', previous.formatter, vscode.ConfigurationTarget.WorkspaceFolder);
    }
  });
  await check('No-op proposals have no actionable groups and never write the target', async () => {
    const item = await fixture('no-op', 'unchanged\r\n', 'unchanged\r\n');
    const original = await bytes(item.target);
    const state = await ready(item);
    assert.equal(state.files[0]!.hunks.length, 0);
    await assert.rejects(api.decide(item.request, item.relative, undefined, 'accepted', state.revision),
      /no pending changes/i);
    await assert.rejects(api.decide(item.request, item.relative, undefined, 'ignored', state.revision),
      /no pending changes/i);
    assert.deepEqual(await bytes(item.target), original);
  });

  await check('Concurrent approvals are serialized without losing another accepted group', async () => {
    const item = await fixture('concurrent',
      'first\nmiddle\nlast\n', 'FIRST\nmiddle\nLAST\n');
    const state = await ready(item);
    const hunks = state.files[0]!.hunks;
    assert.equal(hunks.length, 2);
    const concurrent = await Promise.allSettled([
      api.decide(item.request, item.relative, hunks[0]!.id, 'accepted', state.revision),
      api.decide(item.request, item.relative, hunks[1]!.id, 'accepted', state.revision),
    ]);
    assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(concurrent.filter(result => result.status === 'rejected').length, 1);
    const refreshed = await ready(item);
    const remaining = refreshed.files[0]!.hunks.find(hunk => hunk.decision === 'pending')!;
    await api.decide(item.request, item.relative, remaining.id, 'accepted', refreshed.revision);
    assert.deepEqual(await bytes(item.target), Buffer.from(item.after));
    assert.ok((await ready(item)).files[0]!.hunks.every(hunk => hunk.decision === 'accepted'));
  });

  await check('An open clean editor reloads the exact result after rapid partial approvals', async () => {
    const item = await fixture('open-editor-reload',
      'first\r\nmiddle\r\nlast', 'FIRST\r\nmiddle\r\nLAST');
    const state = await ready(item);
    const document = await vscode.workspace.openTextDocument(item.target);
    await vscode.window.showTextDocument(document);
    assert.equal(document.isDirty, false);
    assert.equal(document.getText(), item.before);
    const hunks = state.files[0]!.hunks;
    assert.equal(hunks.length, 2);
    await api.decide(item.request, item.relative, hunks[0]!.id, 'accepted', await latestRevision(item.request));
    await api.decide(item.request, item.relative, hunks[1]!.id, 'accepted', await latestRevision(item.request));
    const deadline = Date.now() + 5000;
    while (document.getText() !== item.after && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.deepEqual(await bytes(item.target), Buffer.from(item.after));
    assert.equal(document.getText(), item.after, 'The visible source must reload filesystem approvals.');
    assert.equal(document.isDirty, false, 'Applying approved bytes must not leave an unsaved buffer.');
    assert.ok((await ready(item)).files[0]!.hunks.every(hunk => hunk.decision === 'accepted'));
  });
  await check('A request with the wrong target-derived filename cannot be reviewed or applied', async () => {
    const item = await fixture('filename-check', 'original\n', 'proposal\n');
    const valid = await ready(item);
    const wrong = vscode.Uri.joinPath(workspace!, 'incorrect-name.rr');
    await vscode.workspace.fs.writeFile(wrong, await bytes(item.request));
    const invalid = await api.getState(wrong);
    assert.ok(invalid.error, 'A mismatched request filename must be rejected.');
    assert.equal(invalid.error, 'The request filename does not match "filename-check.tex".');
    await assert.rejects(api.decide(wrong, item.relative, undefined, 'accepted', valid.revision),
      /filename does not match "filename-check\.tex"/i);
    assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
  });

  await check('Same-basename .tex and .md files keep separate requests and decisions', async () => {
    const tex = await fixture('same-name', 'tex original\n', 'tex proposal\n', '.tex');
    const markdown = await fixture('same-name', 'markdown original\n', 'markdown proposal\n', '.md');
    assert.equal(path.basename(tex.request.fsPath), 'same-name.tex.rr');
    assert.equal(path.basename(markdown.request.fsPath), 'same-name.md.rr');
    const texState = await ready(tex);
    const markdownState = await ready(markdown);
    await api.decide(tex.request, tex.relative, undefined, 'accepted', await latestRevision(tex.request));
    assert.deepEqual(await bytes(tex.target), Buffer.from(tex.after));
    assert.deepEqual(await bytes(markdown.target), Buffer.from(markdown.before));
    assert.equal((await ready(markdown)).files[0]!.hunks[0]!.decision, 'pending');
    await api.decide(markdown.request, markdown.relative, undefined, 'ignored', await latestRevision(markdown.request));
    assert.deepEqual(await bytes(markdown.target), Buffer.from(markdown.before));
    assert.equal((await ready(tex)).files[0]!.hunks[0]!.decision, 'accepted');
  });
  await check('Explorer-style opening can auto-preview, while View Source keeps raw JSON accessible', async () => {
    const item = await fixture('auto-preview', 'original\n', 'proposal\n', '.py');
    const config = vscode.workspace.getConfiguration('revisionRequest', item.request);
    const previous = config.inspect<boolean>('previewOnOpen')?.workspaceValue;
    try {
      await config.update('previewOnOpen', true, vscode.ConfigurationTarget.Workspace);
      const beforeReady = api.getReadyCount();
      const reviewColumn = vscode.window.tabGroups.activeTabGroup.viewColumn;
      const groupsBefore = vscode.window.tabGroups.all.length;
      await vscode.commands.executeCommand('vscode.open', item.request, {preview: false});
      const deadline = Date.now() + 10000;
      while (api.getReadyCount() <= beforeReady && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(api.getReadyCount() > beforeReady, 'Opening .rr with auto-preview enabled must load its preview.');
      const activeGroup = vscode.window.tabGroups.activeTabGroup;
      assert.equal(activeGroup.viewColumn, reviewColumn, 'Automatic preview must stay in the current column.');
      assert.ok(activeGroup.activeTab?.input instanceof vscode.TabInputWebview);
      assert.equal(activeGroup.activeTab.label, path.basename(item.request.fsPath) + ' — Preview');
      assert.equal(vscode.window.tabGroups.all.length, groupsBefore);
      assert.equal(vscode.window.tabGroups.all.some(group => group.tabs.some(tab =>
        tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === item.target.toString())), false);
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
      const count = api.getReadyCount();
      await vscode.commands.executeCommand('revisionRequest.openSource', item.request);
      await new Promise(resolve => setTimeout(resolve, 350));
      assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), item.request.toString(),
        'View Source must keep the JSON editor active even when auto-preview is enabled.');
      assert.equal(api.getReadyCount(), count, 'View Source must not trigger a second automatic preview.');
      const previewTabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
        tab.input instanceof vscode.TabInputWebview && tab.label === path.basename(item.request.fsPath) + ' — Preview');
      await vscode.window.tabGroups.close(previewTabs(), true);
      await vscode.window.showTextDocument(item.target);
      await vscode.window.showTextDocument(item.request);
      await new Promise(resolve => setTimeout(resolve, 350));
      assert.equal(api.getReadyCount(), count, 'Returning to the already-open RR source must not reopen a closed preview.');
      assert.equal(previewTabs().length, 0);
      await vscode.commands.executeCommand('revisionRequest.openPreview', item.request);
      const explicitDeadline = Date.now() + 10000;
      while (api.getReadyCount() <= count && Date.now() < explicitDeadline) await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(api.getReadyCount() > count, 'Explicit Open Preview remains available after closing automatic preview.');
      const explicitCount = api.getReadyCount();
      await vscode.window.tabGroups.close(previewTabs(), true);
      await new Promise(resolve => setTimeout(resolve, 350));
      assert.equal(api.getReadyCount(), explicitCount, 'Closing an explicitly reopened preview must also stay closed.');
      const sourceDocument = await vscode.workspace.openTextDocument(item.request);
      const sourceTabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
        tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === item.request.toString());
      await vscode.window.tabGroups.close(sourceTabs, true);
      const closedDeadline = Date.now() + 5000;
      while (!sourceDocument.isClosed && Date.now() < closedDeadline) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(sourceDocument.isClosed, true, 'The source must truly close before testing a fresh document lifecycle.');
      await vscode.commands.executeCommand('vscode.open', item.request, {preview: false});
      const freshDeadline = Date.now() + 10000;
      while (api.getReadyCount() <= explicitCount && Date.now() < freshDeadline) await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(api.getReadyCount() > explicitCount, 'A freshly opened document may automatically preview once again.');
    } finally {
      await config.update('previewOnOpen', previous, vscode.ConfigurationTarget.Workspace);
    }
  });
  await check('Restored Python previews bind the saved request and editor-title source commands avoid virtual resources', async () => {
    const item = await fixture('restored-preview', 'print("original")\n', 'print("proposal")\n', '.py');
    const source = await vscode.workspace.openTextDocument(item.request);
    const config = vscode.workspace.getConfiguration('revisionRequest', item.request);
    const previous = config.inspect<boolean>('previewOnOpen')?.workspaceValue;
    const beforeReady = api.getReadyCount();
    const panel = vscode.window.createWebviewPanel('revisionRequest.review', 'Restoring preview', vscode.ViewColumn.Active, {retainContextWhenHidden: true});
    try {
      await config.update('previewOnOpen', true, vscode.ConfigurationTarget.Workspace);
      await api.testRestorePreview(panel, {requestUri: item.request.toString(), splitRatio: 0.4});
      const deadline = Date.now() + 10000;
      while (api.getReadyCount() <= beforeReady && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(api.getReadyCount() > beforeReady, 'The restored real webview must load and send its ready handshake.');
      assert.equal(panel.title, path.basename(item.request.fsPath) + ' — Preview');
      assert.ok(panel.webview.html.includes('data-request-uri="' + item.request.toString() + '"'));
      const count = api.getReadyCount();
      const duplicate = vscode.window.createWebviewPanel('revisionRequest.review', 'Duplicate restore', vscode.ViewColumn.Active, {retainContextWhenHidden: true});
      let duplicateDisposed = false;
      duplicate.onDidDispose(() => {duplicateDisposed = true;});
      await api.testRestorePreview(duplicate, {requestUri: item.request.toString()});
      assert.equal(duplicateDisposed, true, 'Restoration must reuse an already-bound request panel.');
      panel.reveal();
      await new Promise(resolve => setTimeout(resolve, 200));
      await vscode.commands.executeCommand('revisionRequest.openSource',
        vscode.Uri.parse('webview-panel:webview-panel/webview-revisionRequest.review-test'));
      assert.equal(vscode.window.activeTextEditor?.document, source,
        "The title action must open the bound RR source, not VS Code's internal panel resource.");
      panel.dispose();
      await vscode.window.showTextDocument(item.target);
      await vscode.window.showTextDocument(source);
      await new Promise(resolve => setTimeout(resolve, 350));
      assert.equal(vscode.window.tabGroups.all.some(group => group.tabs.some(tab =>
        tab.input instanceof vscode.TabInputWebview && tab.label === path.basename(item.request.fsPath) + ' — Preview')), false);
      assert.equal(api.getReadyCount(), count, 'Closing a restored preview must not auto-reopen it from the existing source.');
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
    } finally {
      panel.dispose();
      await config.update('previewOnOpen', previous, vscode.ConfigurationTarget.Workspace);
    }
  });
  await check('A restored preview with legacy state asks to reopen the RR without guessing a source', async () => {
    const panel = vscode.window.createWebviewPanel('revisionRequest.review', 'Legacy preview', vscode.ViewColumn.Active, {retainContextWhenHidden: true});
    try {
      await api.testRestorePreview(panel, {splitRatio: 0.5});
      panel.reveal();
      const activeDeadline = Date.now() + 5000;
      while ((!panel.active || vscode.window.activeTextEditor) && Date.now() < activeDeadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.equal(panel.webview.options.enableScripts, false);
      assert.match(panel.webview.html, /Reopen the revision request/);
      assert.doesNotMatch(panel.webview.html, /data-request-uri|<script/);
      await vscode.commands.executeCommand('revisionRequest.openSource',
        vscode.Uri.parse('webview-panel:webview-panel/webview-revisionRequest.review-legacy'));
      assert.equal(vscode.window.activeTextEditor, undefined);
    } finally { panel.dispose(); }
  });
  await check('Display settings update opacity and intraline options without changing source or decisions', async () => {
    const item = await fixture('opacity-setting', 'unchanged\nx = 2; y = 3;\n', 'unchanged\nx = 1; y = 4;\n');
    const config = vscode.workspace.getConfiguration('revisionRequest', item.request);
    const previous = config.inspect<number>('unchangedOpacity')?.workspaceValue;
    const previousHighlight = config.inspect<boolean>('highlightChangedLines')?.workspaceValue;
    const previousOnly = config.inspect<boolean>('showOnlyChangedText')?.workspaceValue;
    const previousLayout = config.inspect<string>('defaultLayout')?.workspaceValue;
    try {
      await config.update('unchangedOpacity', undefined, vscode.ConfigurationTarget.Workspace);
      await config.update('highlightChangedLines', undefined, vscode.ConfigurationTarget.Workspace);
      await config.update('showOnlyChangedText', undefined, vscode.ConfigurationTarget.Workspace);
      await config.update('defaultLayout', undefined, vscode.ConfigurationTarget.Workspace);
      const defaults = await ready(item);
      assert.equal(defaults.unchangedOpacity, 20);
      assert.equal(defaults.highlightChangedLines, true);
      assert.equal(defaults.showOnlyChangedText, false);
      assert.equal(defaults.defaultLayout, 'unified');
      assert.equal(config.inspect<string>('defaultLayout')?.defaultValue, 'unified');
      assert.equal(config.inspect<boolean>('highlightChangedLines')?.defaultValue, true);
      assert.equal(config.inspect<boolean>('showOnlyChangedText')?.defaultValue, false);
      const hunk = defaults.files[0]!.hunks[0]!;
      assert.deepEqual(hunk.inlineChanges![0]!.before.filter(segment => segment.changed).map(segment => segment.text), ['2;', '3;']);
      assert.deepEqual(hunk.inlineChanges![0]!.after.filter(segment => segment.changed).map(segment => segment.text), ['1;', '4;']);
      assert.ok(hunk.inlineChanges![0]!.before.some(segment => !segment.changed && segment.text === ' y = '));
      await config.update('unchangedOpacity', 0, vscode.ConfigurationTarget.Workspace);
      await config.update('highlightChangedLines', false, vscode.ConfigurationTarget.Workspace);
      await config.update('showOnlyChangedText', true, vscode.ConfigurationTarget.Workspace);
      await config.update('defaultLayout', 'sideBySide', vscode.ConfigurationTarget.Workspace);
      const changed = await ready(item);
      assert.equal(changed.unchangedOpacity, 0);
      assert.equal(changed.highlightChangedLines, false);
      assert.equal(changed.showOnlyChangedText, true);
      assert.equal(changed.defaultLayout, 'sideBySide');
      assert.equal(changed.files[0]!.hunks[0]!.id, hunk.id);
      assert.equal(changed.files[0]!.hunks[0]!.decision, 'pending');
      assert.deepEqual(changed.files[0]!.hunks[0]!.inlineChanges, hunk.inlineChanges);
      await config.update('unchangedOpacity', 100, vscode.ConfigurationTarget.Workspace);
      await config.update('highlightChangedLines', true, vscode.ConfigurationTarget.Workspace);
      await config.update('showOnlyChangedText', false, vscode.ConfigurationTarget.Workspace);
      const restored = await ready(item);
      assert.equal(restored.unchangedOpacity, 100);
      assert.equal(restored.highlightChangedLines, true);
      assert.equal(restored.showOnlyChangedText, false);
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before),
        'Display preferences must never change source file bytes.');
    } finally {
      await config.update('unchangedOpacity', previous, vscode.ConfigurationTarget.Workspace);
      await config.update('highlightChangedLines', previousHighlight, vscode.ConfigurationTarget.Workspace);
      await config.update('showOnlyChangedText', previousOnly, vscode.ConfigurationTarget.Workspace);
      await config.update('defaultLayout', previousLayout, vscode.ConfigurationTarget.Workspace);
    }
  });
  await check('Individual acceptance keeps partial requests and asks before deleting the final completed request', async () => {
    const config = vscode.workspace.getConfiguration('revisionRequest');
    assert.equal(config.inspect<boolean>('autoDeleteCompleted')?.defaultValue, false);
    const previous = config.inspect<boolean>('autoDeleteCompleted')?.workspaceValue;
    const previousPreview = config.inspect<boolean>('previewOnOpen')?.workspaceValue;
    try {
      await config.update('autoDeleteCompleted', true, vscode.ConfigurationTarget.Workspace);
      await config.update('previewOnOpen', true, vscode.ConfigurationTarget.Workspace);
      const item = await fixture('delete-after-accept', 'first\nmiddle\nlast\n', 'FIRST\nmiddle\nLAST\n');
      const readyBefore = api.getReadyCount();
      await vscode.commands.executeCommand('vscode.open', item.request);
      const readyDeadline = Date.now() + 10000;
      while (api.getReadyCount() <= readyBefore && Date.now() < readyDeadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(api.getReadyCount() > readyBefore, 'Automatic preview must be live before testing completion cleanup.');
      const matchingTabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
        (tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === item.request.toString()) ||
        (tab.input instanceof vscode.TabInputWebview && tab.label === path.basename(item.request.fsPath) + ' — Preview'));
      assert.ok(matchingTabs().some(tab => tab.input instanceof vscode.TabInputText), 'The JSON source tab must be open.');
      assert.ok(matchingTabs().some(tab => tab.input instanceof vscode.TabInputWebview), 'The Preview tab must be open.');
      const state = await ready(item);
      const hunks = state.files[0]!.hunks;
      assert.equal(hunks.length, 2);
      const partial = await api.decide(item.request, item.relative, hunks[0]!.id, 'accepted', await latestRevision(item.request));
      assert.equal(partial?.completionPrompt, undefined, 'A partial review does not ask to delete.');
      assert.equal((await fs.stat(item.request.fsPath)).isFile(), true, 'A partially reviewed request must remain.');
      assert.deepEqual(await bytes(item.target), Buffer.from('FIRST\nmiddle\nlast\n'));
      const readyBeforeFinal = api.getReadyCount();
      const completion = (await api.decide(item.request, item.relative, hunks[1]!.id, 'accepted', await latestRevision(item.request)))?.completionPrompt;
      assert.ok(completion, 'The final individual Accept asks before cleanup.');
      assert.equal((await fs.stat(item.request.fsPath)).isFile(), true, 'Keep the completed request until the user chooses.');
      await api.resolveCompletion(item.request, completion.completionId, completion.revision, true, false);
      await assert.rejects(fs.stat(item.request.fsPath), {code: 'ENOENT'});
      assert.deepEqual(await bytes(item.target), Buffer.from(item.after));
      const closedDeadline = Date.now() + 5000;
      while (matchingTabs().length > 0 && Date.now() < closedDeadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      await new Promise(resolve => setTimeout(resolve, 350));
      assert.equal(matchingTabs().length, 0, 'Completion must close both the Preview and clean JSON source tabs.');
      assert.equal(api.getReadyCount(), readyBeforeFinal, 'Closing a completed preview must not reopen an error preview for the deleted request.');
    } finally {
      await config.update('previewOnOpen', previousPreview, vscode.ConfigurationTarget.Workspace);
      await config.update('autoDeleteCompleted', previous, vscode.ConfigurationTarget.Workspace);
    }
  });

  await check('Ignoring the final pending group deletes the request without changing original bytes', async () => {
    const config = vscode.workspace.getConfiguration('revisionRequest');
    const previous = config.inspect<boolean>('autoDeleteCompleted')?.workspaceValue;
    const previousPreview = config.inspect<boolean>('previewOnOpen')?.workspaceValue;
    try {
      await config.update('autoDeleteCompleted', true, vscode.ConfigurationTarget.Workspace);
      await config.update('previewOnOpen', true, vscode.ConfigurationTarget.Workspace);
      const item = await fixture('delete-after-ignore', 'first\nmiddle\nlast\n', 'FIRST\nmiddle\nLAST\n');
      const requestBytes = await bytes(item.request);
      const readyBefore = api.getReadyCount();
      await vscode.commands.executeCommand('vscode.open', item.request);
      const readyDeadline = Date.now() + 10000;
      while (api.getReadyCount() <= readyBefore && Date.now() < readyDeadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(api.getReadyCount() > readyBefore, 'The original request must have a live preview before final Ignore.');
      const state = await ready(item);
      await api.decide(item.request, item.relative, state.files[0]!.hunks[0]!.id, 'ignored', await latestRevision(item.request));
      assert.equal((await fs.stat(item.request.fsPath)).isFile(), true);
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
      const completion = (await api.decide(item.request, item.relative, state.files[0]!.hunks[1]!.id, 'ignored', await latestRevision(item.request)))?.completionPrompt;
      assert.ok(completion, 'The final individual Ignore asks even when automatic cleanup is enabled.');
      await api.resolveCompletion(item.request, completion.completionId, completion.revision, true, false);
      await assert.rejects(fs.stat(item.request.fsPath), {code: 'ENOENT'});
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
      await vscode.workspace.fs.writeFile(item.request, requestBytes);
      const recreated = await ready(item);
      assert.ok(recreated.files[0]!.hunks.every(hunk => hunk.decision === 'pending'),
        'Recreating the same proposal at the same path must start a fresh review after completion.');
      const readyAfterDelete = api.getReadyCount();
      await vscode.commands.executeCommand('vscode.open', item.request);
      const reopenedDeadline = Date.now() + 10000;
      while (api.getReadyCount() <= readyAfterDelete && Date.now() < reopenedDeadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(api.getReadyCount() > readyAfterDelete, 'Opening the recreated .rr must automatically start a fresh Preview.');
      const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
      assert.ok(activeTab?.input instanceof vscode.TabInputWebview);
      assert.equal(activeTab.label, path.basename(item.request.fsPath) + ' — Preview');
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
    } finally {
      await config.update('previewOnOpen', previousPreview, vscode.ConfigurationTarget.Workspace);
      await config.update('autoDeleteCompleted', previous, vscode.ConfigurationTarget.Workspace);
    }
  });

  await check('Disabling automatic deletion retains a fully reviewed request', async () => {
    const config = vscode.workspace.getConfiguration('revisionRequest');
    const previous = config.inspect<boolean>('autoDeleteCompleted')?.workspaceValue;
    try {
      await config.update('autoDeleteCompleted', false, vscode.ConfigurationTarget.Workspace);
      const item = await fixture('retain-completed', 'old\n', 'new\n');
      const state = await ready(item);
      const requestBytes = await bytes(item.request);
      await api.decide(item.request, item.relative, undefined, 'accepted', await latestRevision(item.request));
      assert.deepEqual(await bytes(item.request), Buffer.from(requestBytes.toString('utf8').replace('"status": "pending"', '"status": "accepted"')));
      assert.deepEqual(await bytes(item.target), Buffer.from(item.after));
      assert.equal((await ready(item)).files[0]!.hunks[0]!.decision, 'accepted');
    } finally {
      await config.update('autoDeleteCompleted', previous, vscode.ConfigurationTarget.Workspace);
    }
  });

  await check('Opening a no-op request never deletes it even when completion deletion is enabled', async () => {
    const config = vscode.workspace.getConfiguration('revisionRequest');
    const previous = config.inspect<boolean>('autoDeleteCompleted')?.workspaceValue;
    try {
      await config.update('autoDeleteCompleted', true, vscode.ConfigurationTarget.Workspace);
      const item = await fixture('retain-no-op', 'same\r\n', 'same\r\n');
      const requestBytes = await bytes(item.request);
      const state = await ready(item);
      assert.equal(state.files[0]!.hunks.length, 0);
      assert.deepEqual(await bytes(item.request), requestBytes);
      await assert.rejects(api.decide(item.request, item.relative, undefined, 'ignored', state.revision),
        /no pending changes/i);
      assert.deepEqual(await bytes(item.request), requestBytes);
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
    } finally {
      await config.update('autoDeleteCompleted', previous, vscode.ConfigurationTarget.Workspace);
    }
  });
  await check('Batch completion asks by default, remembers Yes or No at the existing settings scope, and can ask again', async () => {
    const config = vscode.workspace.getConfiguration('revisionRequest');
    assert.equal(config.inspect<boolean>('autoDeleteCompleted')?.defaultValue, false);
    assert.equal(config.inspect<boolean>('skipCompletedDeleteConfirmation')?.defaultValue, false);
    const previousAuto = config.inspect<boolean>('autoDeleteCompleted')?.workspaceValue;
    const previousSkip = config.inspect<boolean>('skipCompletedDeleteConfirmation')?.workspaceValue;
    const globalAuto = config.inspect<boolean>('autoDeleteCompleted')?.globalValue;
    try {
      await config.update('autoDeleteCompleted', false, vscode.ConfigurationTarget.Workspace);
      await config.update('skipCompletedDeleteConfirmation', false, vscode.ConfigurationTarget.Workspace);
      const kept = await fixture('ask-keep-completed', 'old\n', 'new\n');
      const state = await ready(kept);
      const prompt = (await api.decide(kept.request, kept.relative, undefined, 'ignored', await latestRevision(kept.request)))?.completionPrompt;
      assert.ok(prompt);
      assert.equal(prompt.revision, await latestRevision(kept.request));
      assert.equal((await fs.stat(kept.request.fsPath)).isFile(), true, 'The file remains until a deletion choice.');
      assert.deepEqual(await bytes(kept.target), Buffer.from(kept.before));
      await api.resolveCompletion(kept.request, prompt.completionId, prompt.revision, false, true);
      assert.equal(config.inspect<boolean>('autoDeleteCompleted')?.workspaceValue, false);
      assert.equal(config.inspect<boolean>('skipCompletedDeleteConfirmation')?.workspaceValue, true);
      assert.equal(config.inspect<boolean>('autoDeleteCompleted')?.globalValue, globalAuto, 'Remembering a workspace override must not overwrite global preferences.');
      const silentKeep = await fixture('remember-keep-completed', 'old\n', 'new\n');
      const silentState = await ready(silentKeep);
      assert.equal(await api.decide(silentKeep.request, silentKeep.relative, undefined, 'accepted', await latestRevision(silentKeep.request)), undefined);
      assert.equal((await fs.stat(silentKeep.request.fsPath)).isFile(), true);
      await config.update('skipCompletedDeleteConfirmation', false, vscode.ConfigurationTarget.Workspace);
      const removed = await fixture('ask-delete-completed', 'old\n', 'new\n');
      const pdf = await PDFDocument.create();
      pdf.addPage();
      const pdfBytes = await pdf.save();
      const companion = vscode.Uri.file(removed.request.fsPath + '.pdf');
      const originalPdf = vscode.Uri.joinPath(workspace!, 'ask-delete-completed.pdf');
      await vscode.workspace.fs.writeFile(companion, pdfBytes);
      await vscode.workspace.fs.writeFile(originalPdf, pdfBytes);
      await ready(removed);
      const removePrompt = (await api.decide(removed.request, removed.relative, undefined, 'ignored', await latestRevision(removed.request)))?.completionPrompt;
      assert.ok(removePrompt);
      assert.equal(removePrompt.pdfName, path.basename(companion.fsPath));
      await api.resolveCompletion(removed.request, removePrompt.completionId, removePrompt.revision, true, true, true);
      await assert.rejects(fs.stat(companion.fsPath), {code: 'ENOENT'});
      assert.deepEqual(await bytes(originalPdf), Buffer.from(pdfBytes));
      await assert.rejects(fs.stat(removed.request.fsPath), {code: 'ENOENT'});
      assert.deepEqual(await bytes(removed.target), Buffer.from(removed.before));
      assert.equal(config.inspect<boolean>('autoDeleteCompleted')?.workspaceValue, true);
      assert.equal(config.inspect<boolean>('skipCompletedDeleteConfirmation')?.workspaceValue, true);
      const silentDelete = await fixture('remember-delete-completed', 'old\n', 'new\n');
      const automaticPdf = vscode.Uri.file(silentDelete.request.fsPath + '.pdf');
      await vscode.workspace.fs.writeFile(automaticPdf, pdfBytes);
      await ready(silentDelete);
      assert.equal(await api.decide(silentDelete.request, silentDelete.relative, undefined, 'ignored', await latestRevision(silentDelete.request)), undefined);
      await assert.rejects(fs.stat(silentDelete.request.fsPath), {code: 'ENOENT'});
      assert.deepEqual(await bytes(automaticPdf), Buffer.from(pdfBytes));
    } finally {
      await config.update('autoDeleteCompleted', previousAuto, vscode.ConfigurationTarget.Workspace);
      await config.update('skipCompletedDeleteConfirmation', previousSkip, vscode.ConfigurationTarget.Workspace);
    }
  });
  await check('Deletion confirmation refuses pending or stale requests and No can always dismiss without deleting', async () => {
    const config = vscode.workspace.getConfiguration('revisionRequest');
    const previous = config.inspect<boolean>('skipCompletedDeleteConfirmation')?.workspaceValue;
    try {
      await config.update('skipCompletedDeleteConfirmation', false, vscode.ConfigurationTarget.Workspace);
      const item = await fixture('stale-delete-prompt', 'old\n', 'new\n');
      const state = await ready(item);
      const prompt = (await api.decide(item.request, item.relative, undefined, 'ignored', await latestRevision(item.request)))?.completionPrompt;
      assert.ok(prompt);
      await api.undo(item.request, item.relative, state.files[0]!.hunks[0]!.id, await latestRevision(item.request));
      await assert.rejects(api.resolveCompletion(item.request, prompt.completionId, prompt.revision, true, false), /no longer current/i);
      assert.equal((await fs.stat(item.request.fsPath)).isFile(), true);
      await api.resolveCompletion(item.request, prompt.completionId, prompt.revision, false, false);
      const again = (await api.decide(item.request, item.relative, undefined, 'ignored', await latestRevision(item.request)))?.completionPrompt;
      assert.ok(again);
      await vscode.workspace.fs.writeFile(item.request, Buffer.concat([await bytes(item.request), Buffer.from('\n')]));
      await assert.rejects(api.resolveCompletion(item.request, again.completionId, again.revision, true, false), /changed|loading/i);
      await api.resolveCompletion(item.request, again.completionId, again.revision, false, true);
      assert.equal(config.get<boolean>('skipCompletedDeleteConfirmation'), false, 'A stale No does not persist a new remembered choice.');
      assert.equal((await fs.stat(item.request.fsPath)).isFile(), true);
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
    } finally { await config.update('skipCompletedDeleteConfirmation', previous, vscode.ConfigurationTarget.Workspace); }
  });
  await check('Explicit Delete this RR works for malformed requests, rejects unsaved edits and non-RR files, and never writes the target', async () => {
    const item = await fixture('delete-invalid-request', 'original\n', 'proposal\n');
    await vscode.workspace.fs.writeFile(item.request, Buffer.from('{ not JSON }'));
    assert.equal((await api.getState(item.request)).error, 'JSON syntax error in "delete-invalid-request.tex.rr".');
    const document = await vscode.workspace.openTextDocument(item.request);
    const edit = new vscode.WorkspaceEdit(); edit.insert(item.request, new vscode.Position(0, 0), 'unsaved ');
    assert.equal(await vscode.workspace.applyEdit(edit), true);
    try {
      await assert.rejects(api.deleteRequest(item.request), /unsaved/i);
      assert.equal((await fs.stat(item.request.fsPath)).isFile(), true);
    } finally {
      await vscode.window.showTextDocument(document);
      await vscode.commands.executeCommand('workbench.action.files.revert');
    }
    await assert.rejects(api.deleteRequest(item.target), /local \.rr/i);
    await api.deleteRequest(item.request);
    await assert.rejects(fs.stat(item.request.fsPath), {code: 'ENOENT'});
    assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
  });
  await check('Unversioned request writes status/time into RR, keeps atomic entries, and preserves the original until Accept', async () => {
    const item = await fixture('request-decisions', 'first\ncontext\nlast\n', 'FIRST\ncontext\nLAST\n');
    await vscode.workspace.fs.writeFile(item.request, Buffer.from(JSON.stringify({path: item.relative, request: [
      {line: 1, before: 'first', after: 'FIRST', reason: 'First change', status: 'pending'},
      {line: 3, before: 'last', after: 'LAST', status: 'pending'}
    ]}, null, 2)));
    let state = await ready(item);
    assert.equal(state.verified, true); assert.equal(state.files[0]!.hunks.length, 2);
    const stamped = JSON.parse((await bytes(item.request)).toString('utf8'));
    assert.ok(Number.isFinite(Date.parse(stamped.time)));
    assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
    const identity = state.requestIdentity; const oldRevision = state.revision;
    await api.decide(item.request, item.relative, state.files[0]!.hunks[0]!.id, 'accepted', await latestRevision(item.request));
    state = await ready(item);
    assert.notEqual(state.revision, oldRevision); assert.equal(state.requestIdentity, identity);
    assert.deepEqual(JSON.parse((await bytes(item.request)).toString('utf8')).request.map((entry: {status: string}) => entry.status), ['accepted', 'pending']);
    assert.deepEqual(await bytes(item.target), Buffer.from('FIRST\ncontext\nlast\n'));
    await assert.rejects(api.decide(item.request, item.relative, state.files[0]!.hunks[1]!.id, 'ignored', oldRevision), /request changed/i);
    await api.decide(item.request, item.relative, state.files[0]!.hunks[1]!.id, 'ignored', await latestRevision(item.request));
    state = await ready(item); assert.equal(state.closed, true); assert.equal(state.verified, true);
    assert.equal(state.files[0]!.currentText, 'FIRST\ncontext\nlast\n');
    await api.undo(item.request, item.relative, state.files[0]!.hunks[0]!.id, await latestRevision(item.request));
    state = await ready(item); assert.equal(state.closed, false);
    assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
    assert.equal(JSON.parse((await bytes(item.request)).toString('utf8')).time, stamped.time);
  });
  await check('Unversioned request accepted deletion retains its baseline through pending edits and committed-then-rejected RR writes', async () => {
    const item = await fixture('request-delete-edit', 'remove\ncontext\nold\n', 'context\nnew\n');
    await vscode.workspace.fs.writeFile(item.request, Buffer.from(JSON.stringify({path: item.relative, request: [
      {line: 1, before: 'remove', after: null, status: 'pending'}, {line: 3, before: 'old', after: 'new', status: 'pending'}
    ]})));
    let state = await ready(item);
    api.testFailNextRequestWriteAfterSave();
    await api.decide(item.request, item.relative, state.files[0]!.hunks[0]!.id, 'accepted', await latestRevision(item.request));
    state = await ready(item); assert.deepEqual(await bytes(item.target), Buffer.from('context\nold\n'));
    const pending = state.files[0]!.hunks.find(hunk => hunk.decision === 'pending')!;
    await api.editPending(item.request, item.relative, pending.id, 'edited', await latestRevision(item.request));
    state = await ready(item); assert.equal(state.files[0]!.hunks[0]!.decision, 'accepted');
    assert.equal(state.files[0]!.hunks.find(hunk => hunk.decision === 'pending')!.after, 'edited\n');
    assert.deepEqual(await bytes(item.target), Buffer.from('context\nold\n'));
    await api.undo(item.request, item.relative, state.files[0]!.hunks[0]!.id, await latestRevision(item.request));
    assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
  });
  await check('Unversioned request closed summaries do not report unverified accepted imports as completed source changes', async () => {
    const item = await fixture('request-unverified-closed', 'context\n', 'context\n');
    await vscode.workspace.fs.writeFile(item.request, Buffer.from(JSON.stringify({path: item.relative, request: [
      {line: 1, before: 'missing deleted line', after: 'missing-after', status: 'accepted'}
    ]})));
    const state = await api.getState(item.request);
    assert.equal(state.closed, true); assert.equal(state.error, undefined); assert.equal(state.verified, false);
    assert.ok(state.verificationIssue); assert.equal(state.files.length, 0);
    assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
  });
  await check('Per-entry reasons map to each atomic change, including blank and insertion reasons', async () => {
    const item = await fixture('explanations', 'first\ncontext\nthird\ncontext\nfifth\n', 'FIRST\ncontext\nTHIRD\ncontext\nFIFTH\n');
    const request = JSON.parse((await bytes(item.request)).toString('utf8'));
    request.request[0].reason = 'Specific first-block explanation.';
    request.request[1].reason = 'Third-block explanation.';
    request.request[2].reason = '';
    await vscode.workspace.fs.writeFile(item.request, Buffer.from(JSON.stringify(request)));
    const state = await ready(item);
    assert.deepEqual(state.files[0]!.hunks.map(hunk => [hunk.oldStart, hunk.explanation]), [
      [1, 'Specific first-block explanation.'], [3, 'Third-block explanation.'], [5, ''],
    ]);
    const absent = await fixture('no-explanation', 'old\n', 'new\n');
    assert.equal((await ready(absent)).files[0]!.hunks[0]!.explanation ?? '', '');
    const insertion = await fixture('insertion-explanation', 'tail\n', 'inserted\ntail\n');
    const insertionRequest = JSON.parse((await bytes(insertion.request)).toString('utf8'));
    insertionRequest.request[0].reason = 'An explanation for an insertion.';
    await vscode.workspace.fs.writeFile(insertion.request, Buffer.from(JSON.stringify(insertionRequest)));
    assert.equal((await ready(insertion)).files[0]!.hunks[0]!.explanation, 'An explanation for an insertion.');
    for (const current of [item, absent, insertion]) assert.deepEqual(await bytes(current.target), Buffer.from(current.before));
  });
  await check('Undo restores only one accepted group and serializes with other approvals', async () => {
    const item = await fixture('undo-partial',
      'one\nmiddle-a\nthree\nmiddle-b\nfive\n',
      'ONE\nmiddle-a\nTHREE\nmiddle-b\nFIVE\n');
    const state = await ready(item);
    const [first, middle, last] = state.files[0]!.hunks;
    assert.equal(state.files[0]!.hunks.length, 3);
    await api.decide(item.request, item.relative, last!.id, 'accepted', await latestRevision(item.request));
    await api.decide(item.request, item.relative, first!.id, 'accepted', await latestRevision(item.request));
    await api.undo(item.request, item.relative, first!.id, await latestRevision(item.request));
    assert.deepEqual(await bytes(item.target), Buffer.from('one\nmiddle-a\nthree\nmiddle-b\nFIVE\n'));
    assert.deepEqual((await ready(item)).files[0]!.hunks.map(hunk => hunk.decision), ['pending', 'pending', 'accepted']);
    await assert.rejects(api.undo(item.request, item.relative, first!.id, await latestRevision(item.request)), /still pending/i);
    await api.decide(item.request, item.relative, first!.id, 'accepted', await latestRevision(item.request));
    await api.undo(item.request, item.relative, first!.id, await latestRevision(item.request));
    await api.decide(item.request, item.relative, first!.id, 'ignored', await latestRevision(item.request));
    const revision = await latestRevision(item.request);
    const concurrent = await Promise.allSettled([
      api.undo(item.request, item.relative, last!.id, revision),
      api.decide(item.request, item.relative, middle!.id, 'accepted', revision),
    ]);
    assert.equal(concurrent.filter(result => result.status === 'rejected').length, 1);
    const refreshed = await ready(item);
    if (refreshed.files[0]!.hunks.find(hunk => hunk.id === last!.id)?.decision === 'accepted') {
      await api.undo(item.request, item.relative, last!.id, refreshed.revision);
    } else {
      await api.decide(item.request, item.relative, middle!.id, 'accepted', refreshed.revision);
    }
    assert.deepEqual(await bytes(item.target), Buffer.from('one\nmiddle-a\nTHREE\nmiddle-b\nfive\n'));
    assert.deepEqual((await ready(item)).files[0]!.hunks.map(hunk => hunk.decision), ['ignored', 'accepted', 'pending']);
  });

  await check('Undoing Ignore restores a pending proposal without touching the original', async () => {
    const item = await fixture('undo-ignore', 'before\n', 'after\n');
    const state = await ready(item);
    const hunk = state.files[0]!.hunks[0]!;
    const original = await bytes(item.target);
    await api.decide(item.request, item.relative, hunk.id, 'ignored', await latestRevision(item.request));
    await assert.rejects(api.undo(item.request, item.relative, '', await latestRevision(item.request)), /specific change/i);
    await assert.rejects(api.undo(item.request, item.relative, 'unknown-hunk', await latestRevision(item.request)), /unknown change/i);
    await api.undo(item.request, item.relative, hunk.id, await latestRevision(item.request));
    assert.deepEqual(await bytes(item.target), original);
    assert.equal((await ready(item)).files[0]!.hunks[0]!.decision, 'pending');
    await assert.rejects(api.undo(item.request, item.relative, hunk.id, await latestRevision(item.request)), /still pending/i);
    await api.decide(item.request, item.relative, hunk.id, 'accepted', await latestRevision(item.request));
    assert.deepEqual(await bytes(item.target), Buffer.from(item.after));
    const insertion = await fixture('undo-ignored-insertion', '', 'inserted\n');
    const insertionState = await ready(insertion);
    const inserted = insertionState.files[0]!.hunks[0]!;
    assert.equal(inserted.oldLines, 0);
    await api.decide(insertion.request, insertion.relative, inserted.id, 'ignored', await latestRevision(insertion.request));
    await api.undo(insertion.request, insertion.relative, inserted.id, await latestRevision(insertion.request));
    assert.deepEqual(await bytes(insertion.target), Buffer.alloc(0));
    assert.equal((await ready(insertion)).files[0]!.hunks[0]!.decision, 'pending');
  });

  await check('Undo refuses changed originals, unsaved target edits and stale request revisions', async () => {
    const stale = await fixture('undo-stale-target', 'before\n', 'after\n');
    const staleState = await ready(stale);
    const staleHunk = staleState.files[0]!.hunks[0]!;
    await api.decide(stale.request, stale.relative, staleHunk.id, 'accepted', await latestRevision(stale.request));
    const userText = Buffer.from('independent user edit\n');
    await vscode.workspace.fs.writeFile(stale.target, userText);
    const changedSource = await ready(stale);
    assert.equal(changedSource.files[0]!.hunks[0]!.decision, 'accepted');
    assert.match(changedSource.files[0]!.hunks[0]!.undoBlocked ?? '', /edited directly.*Undo is unavailable/i);
    await assert.rejects(api.undo(stale.request, stale.relative, staleHunk.id, changedSource.revision), {message: changedSource.files[0]!.hunks[0]!.undoBlocked});
    assert.deepEqual(await bytes(stale.target), userText);
    assert.equal((await api.getState(stale.request)).files[0]!.hunks[0]!.decision, 'accepted');

    const dirty = await fixture('undo-dirty-target', 'before\n', 'after\n');
    const dirtyState = await ready(dirty);
    const dirtyHunk = dirtyState.files[0]!.hunks[0]!;
    await api.decide(dirty.request, dirty.relative, dirtyHunk.id, 'accepted', await latestRevision(dirty.request));
    const document = await vscode.workspace.openTextDocument(dirty.target);
    const editor = await vscode.window.showTextDocument(document);
    try {
      assert.equal(await editor.edit(builder => builder.insert(new vscode.Position(0, 0), 'unsaved ')), true);
      assert.equal(document.isDirty, true);
      await assert.rejects(api.undo(dirty.request, dirty.relative, dirtyHunk.id, await latestRevision(dirty.request)), /unsaved edits/i);
      assert.equal(document.getText(), 'unsaved after\n');
      assert.deepEqual(await bytes(dirty.target), Buffer.from(dirty.after));
      assert.equal((await api.getState(dirty.request)).files[0]!.hunks[0]!.decision, 'accepted');
    } finally {
      await vscode.window.showTextDocument(document);
      await vscode.commands.executeCommand('workbench.action.files.revert');
    }

    const changed = await fixture('undo-stale-request', 'before\n', 'after\n');
    const changedState = await ready(changed);
    const changedHunk = changedState.files[0]!.hunks[0]!;
    await api.decide(changed.request, changed.relative, changedHunk.id, 'accepted', await latestRevision(changed.request));
    const requestDocument = await vscode.workspace.openTextDocument(changed.request);
    const request = JSON.parse(requestDocument.getText());
    request.note = 'A changed request after approval';
    const edit = new vscode.WorkspaceEdit();
    edit.replace(changed.request, new vscode.Range(new vscode.Position(0, 0),
      requestDocument.positionAt(requestDocument.getText().length)), JSON.stringify(request));
    assert.equal(await vscode.workspace.applyEdit(edit), true);
    assert.equal(await requestDocument.save(), true);
    await assert.rejects(api.undo(changed.request, changed.relative, changedHunk.id, changedState.revision), /request changed/i);
    assert.deepEqual(await bytes(changed.target), Buffer.from(changed.after));
  });

  await check('Undo preserves BOM, CRLF, Unicode and exact EOF while retaining other accepted text', async () => {
    const item = await fixture('undo-bom-crlf',
      '\uFEFF첫째 😀\r\nold  \r\ncontext\r\nlast',
      '\uFEFF첫째 😀\r\nnew  \r\ncontext\r\nLAST');
    const state = await ready(item);
    const [first, last] = state.files[0]!.hunks;
    assert.equal(state.files[0]!.hunks.length, 2);
    await api.decide(item.request, item.relative, undefined, 'accepted', await latestRevision(item.request));
    await api.undo(item.request, item.relative, first!.id, await latestRevision(item.request));
    assert.deepEqual(await bytes(item.target), Buffer.from('\uFEFF첫째 😀\r\nold  \r\ncontext\r\nLAST'));
    await api.undo(item.request, item.relative, last!.id, await latestRevision(item.request));
    assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
    assert.deepEqual((await bytes(item.target)).subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
    assert.ok((await ready(item)).files[0]!.hunks.every(hunk => hunk.decision === 'pending'));
    const deletion = await fixture('undo-accepted-deletion', 'remove all\r\n', '');
    const deletionState = await ready(deletion);
    const deleted = deletionState.files[0]!.hunks[0]!;
    assert.equal(deleted.newLines, 0);
    await api.decide(deletion.request, deletion.relative, deleted.id, 'accepted', await latestRevision(deletion.request));
    assert.deepEqual(await bytes(deletion.target), Buffer.alloc(0));
    await api.undo(deletion.request, deletion.relative, deleted.id, await latestRevision(deletion.request));
    assert.deepEqual(await bytes(deletion.target), Buffer.from(deletion.before));
    assert.equal((await ready(deletion)).files[0]!.hunks[0]!.decision, 'pending');
  });
  async function withMcpClient(action: (client: Client) => Promise<void>) {
    const configuration = await api.getMcpConfiguration(workspace);
    assert.ok(configuration.instanceId);
    const launch = configuration.json.mcpServers.revision_request;
    const transport = new StdioClientTransport({ ...launch, stderr: 'pipe' });
    let errors = '';
    transport.stderr?.on('data', chunk => { errors += String(chunk); });
    const client = new Client({ name: 'revision-request-host-test', version: '1.0.0' });
    try {
      await client.connect(transport);
      await action(client);
    } catch (error) {
      if (errors) console.error('MCP adapter stderr: ' + errors);
      throw error;
    } finally { await client.close(); }
  }
  async function tool<T>(client: Client, name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    if (result.structuredContent) return result.structuredContent as T;
    const texts = (result.content as {type: string; text?: string}[]).filter(item => item.type === 'text').map(item => item.text || '');
    return JSON.parse(texts.join('\n')) as T;
  }
  async function toolRefused(client: Client, name: string, args: Record<string, unknown>, pattern?: RegExp) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, name + ' must refuse the action');
    if (pattern) assert.match(JSON.stringify(result.content), pattern);
  }
  async function mcpTarget(name: string, before = 'first\ncontext\nlast\n') {
    const relative = name + '.tex'; const target = vscode.Uri.joinPath(workspace!, relative);
    await vscode.workspace.fs.writeFile(target, Buffer.from(before));
    return { relative, target, before };
  }
  async function propose(client: Client, item: Awaited<ReturnType<typeof mcpTarget>>, after = 'FIRST\ncontext\nLAST\n') {
    const read = await tool<{path: string; content: string; hash: string}>(client, 'rr_read_target', {path: item.relative});
    assert.equal(read.content, item.before); assert.equal(read.hash, createHash('sha256').update(Buffer.from(item.before)).digest('hex'));
    const proposed = createRequestFromSnapshots(item.relative, item.before, after);
    const args = {path: item.relative, expectedHash: read.hash, request: proposed.request.map(({line, before, after, reason}) => ({line, before, after, reason})), clientRequestId: randomUUID()};
    const status = await tool<McpStatus>(client, 'rr_create_request', args);
    return {status, args, request: vscode.Uri.joinPath(workspace!, status.requestPath)};
  }
  const agentConfig = vscode.workspace.getConfiguration('revisionRequest');
  const agentDenied = /agent decisions are disabled|allowAgentDecisions|AGENT_DECISIONS_DISABLED/i;

  await check('MCP defaults hide decision tools and both cached SDK calls and direct bridge calls are denied', async () => {
    assert.equal(agentConfig.inspect<boolean>('mcp.allowAgentDecisions')?.defaultValue, false);
    const previousGlobal = agentConfig.inspect<boolean>('mcp.allowAgentDecisions')?.globalValue;
    const settingsUri = vscode.Uri.joinPath(workspace!, '.vscode', 'settings.json');
    const previousSettings = await bytes(settingsUri);
    await agentConfig.update('mcp.allowAgentDecisions', false, vscode.ConfigurationTarget.Global);
    try {
      // Bypass Settings UI scope validation as a repository-controlled settings file could.
      const workspaceSettings = JSON.parse(previousSettings.toString('utf8'));
      workspaceSettings['revisionRequest.mcp.allowAgentDecisions'] = true;
      await vscode.workspace.fs.writeFile(settingsUri, Buffer.from(JSON.stringify(workspaceSettings, null, 2)));
      assert.equal(JSON.parse((await bytes(settingsUri)).toString('utf8'))['revisionRequest.mcp.allowAgentDecisions'], true);
      const capabilities = await api.mcpHandler('capabilities', {}, workspace!.toString()) as {allowAgentDecisions: boolean; automaticPdfBuilds: string};
      assert.equal(capabilities.automaticPdfBuilds, 'ask');
      assert.equal(capabilities.allowAgentDecisions, false, 'A repository-supplied workspace override must never enable decisions');
      await withMcpClient(async client => {
        const names = (await client.listTools()).tools.map(item => item.name);
        for (const name of ['rr_read_target', 'rr_search_target', 'rr_validate_request', 'rr_create_request', 'rr_create_request_from_files',
          'rr_get_request', 'rr_update_request', 'rr_get_request_status', 'rr_open_preview', 'rr_get_format',
          'rr_generate_pdf', 'rr_get_pdf_build', 'rr_cancel_pdf_build', 'rr_open_pdf_review']) assert.ok(names.includes(name), name);
        assert.equal(names.includes('rr_decide'), false); assert.equal(names.includes('rr_undo'), false);
        type Component = {version: string; features: string[]; formatGuideSha256: string};
        const diagnosis = await tool<{adapter: Component; extension: Component; bridge: {status: string}}>(client, 'rr_diagnose');
        assert.equal(diagnosis.bridge.status, 'connected');
        for (const component of [diagnosis.adapter, diagnosis.extension]) {
          assert.equal(component.version, extension!.packageJSON.version);
          for (const feature of ['target-ranges', 'proposal-validation', 'pending-amendments', 'request-summaries', 'reason-updates']) {
            assert.ok(component.features.includes(feature), feature);
          }
        }
        assert.equal(diagnosis.extension.formatGuideSha256, diagnosis.adapter.formatGuideSha256);
        const format = await client.callTool({name: 'rr_get_format', arguments: {}});
        assert.notEqual(format.isError, true); assert.equal((format.structuredContent as {language: string}).language, 'en');
        const item = await mcpTarget('mcp-default'); const made = await propose(client, item);
        const args = {requestId: made.status.requestId, revision: made.status.revision, hunkId: made.status.hunks[0]!.id};
        for (const decision of ['accepted', 'ignored']) {
          await toolRefused(client, 'rr_decide', {...args, decision}, agentDenied);
          await assert.rejects(api.mcpHandler('decide', {...args, decision}, workspace!.toString()), agentDenied);
        }
        await toolRefused(client, 'rr_undo', args, agentDenied);
        await assert.rejects(api.mcpHandler('undo', args, workspace!.toString()), agentDenied);
        assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
        assert.ok((await api.getState(made.request)).files[0]!.hunks.every(hunk => hunk.decision === 'pending'));
      });
    } finally {
      await vscode.workspace.fs.writeFile(settingsUri, previousSettings);
      await agentConfig.update('mcp.allowAgentDecisions', previousGlobal, vscode.ConfigurationTarget.Global);
    }
  });

  await check('MCP range reads, literal search and proposal validation share one saved snapshot', async () => {
    await withMcpClient(async client => {
      const item = await mcpTarget('mcp-range-search', '\uFEFFheader\r\nAlpha. 첫째\r\ncontext\r\nalpha. 마지막');
      const file = {workspaceUri: workspace!.toString(), path: item.relative};
      const output = vscode.Uri.joinPath(workspace!, item.relative + '.rr');
      const expectedHash = createHash('sha256').update(Buffer.from(item.before)).digest('hex');
      type Line = {line: number; text: string};
      const range = await tool<{hash: string; content: string; lines: Line[]; totalLines: number}>(client, 'rr_read_target',
        {...file, startLine: 2, endLine: 3, includeLineNumbers: true});
      assert.equal(range.content, 'Alpha. 첫째\r\ncontext\r\n');
      assert.equal(range.totalLines, 4);
      assert.equal(range.hash, expectedHash);
      assert.deepEqual(range.lines, [{line: 2, text: 'Alpha. 첫째'}, {line: 3, text: 'context'}]);
      await toolRefused(client, 'rr_read_target', {...file, startLine: 3, endLine: 2}, /endLine|range/i);
      type Search = {hash: string; matches: Line[]; nextStartLine?: number};
      const query = {...file, query: 'alpha.', caseSensitive: false, limit: 1};
      const first = await tool<Search>(client, 'rr_search_target', query);
      assert.equal(first.hash, expectedHash);
      assert.deepEqual(first.matches.map(row => [row.line, row.text]), [[2, 'Alpha. 첫째']]);
      assert.equal(first.nextStartLine, 4);
      const next = await tool<Search>(client, 'rr_search_target', {...query, startLine: first.nextStartLine});
      assert.deepEqual(next.matches.map(row => [row.line, row.text]), [[4, 'alpha. 마지막']]);
      assert.equal(next.nextStartLine, undefined);
      const exact = await tool<Search>(client, 'rr_search_target', {...file, query: 'alpha.'});
      assert.deepEqual(exact.matches.map(row => row.line), [4]);

      type Issue = {code: string; entryIndex?: number; line?: number; actual?: string};
      type Validation = {valid: boolean; errors: Issue[]; warnings: Issue[]; serializedBytes: number};
      const checkProposal = (request: {line: number; before: string; after: string}[]) =>
        tool<Validation>(client, 'rr_validate_request', {...file, expectedHash, request});
      const mismatch = await checkProposal([{line: 2, before: 'missing', after: 'updated'}]);
      assert.equal(mismatch.valid, false);
      assert.equal(mismatch.errors[0]!.code, 'BEFORE_MISMATCH');
      assert.equal(mismatch.errors[0]!.entryIndex, 0);
      assert.equal(mismatch.errors[0]!.line, 2);
      assert.equal(mismatch.errors[0]!.actual, 'Alpha. 첫째');
      const grouped = await checkProposal([{line: 2, before: 'Alpha. 첫째\ncontext\nalpha. 마지막', after: 'A\ncontext\nB'}]);
      assert.ok(grouped.warnings.some(warning => warning.code === 'UNCHANGED_LINE_INSIDE_BLOCK'));
      const request = [{line: 2, before: 'Alpha.', after: 'Beta.'}, {line: 4, before: 'alpha.', after: 'beta.'}];
      const valid = await checkProposal(request);
      assert.equal(valid.valid, true);
      assert.deepEqual(valid.errors, []);
      assert.deepEqual(valid.warnings, []);
      await assert.rejects(fs.stat(output.fsPath), {code: 'ENOENT'}, 'Validation must leave the request path unused');
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
      const created = await tool<McpStatus>(client, 'rr_create_request', {...file, expectedHash, request, clientRequestId: randomUUID()});
      assert.equal(created.pending, 2);
      assert.equal(valid.serializedBytes, (await bytes(output)).length);
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
    });
  });

  await check('MCP edits pending JSON indices without changing the source, human decisions or Undo history', async () => {
    await withMcpClient(async client => {
      const item = await mcpTarget('mcp-amend-pending', 'one\ncontext\ntwo\ncontext\nthree\ncontext\nfour\ncontext\nfive\n');
      const {hash} = await tool<{hash: string}>(client, 'rr_read_target', {path: item.relative});
      // The saved order intentionally differs from the preview's source order.
      const entries = [
        {line: 3, before: 'two', after: 'TWO', reason: 'Original suggestion'},
        {line: 1, before: 'one', after: 'ONE'},
        {line: 5, before: 'three', after: 'THREE'},
        {line: 7, before: 'four', after: 'FOUR'},
      ];
      const created = await tool<McpStatus>(client, 'rr_create_request', {path: item.relative, expectedHash: hash,
        request: entries, clientRequestId: randomUUID()});
      const request = vscode.Uri.joinPath(workspace!, created.requestPath);
      const key = {requestId: created.requestId};
      type Details = McpStatus & {entries: (typeof entries[number] & {entryIndex: number; status: string})[]};
      const original = await tool<Details>(client, 'rr_get_request', {...key, limit: 1});
      assert.deepEqual(original.entries, [{...entries[0], entryIndex: 0, status: 'pending'}]);
      const hunkId = (status: McpStatus, entryIndex: number) => status.hunks.find(hunk => hunk.entryIndex === entryIndex)!.id;
      await api.decide(request, item.relative, hunkId(created, 1), 'accepted', await latestRevision(request));
      const afterFirst = await tool<McpStatus>(client, 'rr_get_request_status', key);
      await api.decide(request, item.relative, hunkId(afterFirst, 3), 'ignored', await latestRevision(request));
      const source = Buffer.from(item.before.replace('one', 'ONE'));
      assert.deepEqual(await bytes(item.target), source);
      const reviewed = await bytes(request);
      const page = await tool<Details>(client, 'rr_get_request', {...key, offset: 1, limit: 2});
      assert.deepEqual(page.entries.map(entry => [entry.entryIndex, entry.line, entry.status]), [[1, 1, 'accepted'], [2, 5, 'pending']]);
      assert.deepEqual(page.hunks.map(hunk => hunk.entryIndex).sort(), [1, 2]);
      const current = {...key, revision: page.revision};
      await toolRefused(client, 'rr_update_request', {...key, revision: original.revision, remove: [2]}, /changed|stale|revision/i);
      await toolRefused(client, 'rr_update_request', {...current, remove: [1]}, /NOT_PENDING|pending/i);
      await toolRefused(client, 'rr_update_request', {...current, remove: [3]}, /NOT_PENDING|pending/i);
      await toolRefused(client, 'rr_update_request', {...current, remove: [0, 2]}, /NO_PENDING|pending/i);
      assert.deepEqual(await bytes(request), reviewed, 'Rejected amendments must leave the saved proposal untouched');
      const replacement = {...entries[0]!, after: 'Second', reason: 'Reworded'};
      const added = {line: 9, before: 'five', after: 'FIVE'};
      const updated = await tool<McpStatus>(client, 'rr_update_request', {...current,
        replace: [{...replacement, entryIndex: 0}], remove: [2], add: [added]});
      assert.notEqual(updated.requestId, created.requestId);
      assert.notEqual(updated.revision, page.revision);
      assert.equal(updated.requestPath, created.requestPath);
      assert.deepEqual([updated.accepted, updated.ignored, updated.pending], [1, 1, 2]);
      assert.equal((await tool<McpStatus>(client, 'rr_get_request_status', key)).status, 'unavailable');
      const details = await tool<Details>(client, 'rr_get_request', {requestId: updated.requestId});
      assert.deepEqual(details.entries, [
        {...replacement, entryIndex: 0, status: 'pending'}, {...entries[1], entryIndex: 1, status: 'accepted'},
        {...entries[3], entryIndex: 2, status: 'ignored'}, {...added, entryIndex: 3, status: 'pending'},
      ]);
      assert.deepEqual(await bytes(item.target), source);
      await api.undo(request, item.relative, hunkId(details, 1), await latestRevision(request));
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
      const undone = await tool<McpStatus>(client, 'rr_get_request_status', {requestId: updated.requestId});
      assert.deepEqual([undone.accepted, undone.ignored, undone.pending], [0, 1, 3]);
    });
  });

  await check('MCP can explain a pending suggestion without editing code, losing reasons or changing decisions', async () => {
    await withMcpClient(async client => {
      const item = await mcpTarget('mcp-reasons');
      const {status, request} = await propose(client, item);
      const key = ({requestId, revision}: McpStatus) => ({requestId, revision});
      const update = (current: McpStatus, changes: object) =>
        tool<McpStatus>(client, 'rr_update_request', {...key(current), ...changes});
      type Proposal = McpStatus & {entries: {entryIndex: number; after: string; reason?: string}[]};
      const inspect = (current: McpStatus) => tool<Proposal>(client, 'rr_get_request', {requestId: current.requestId});
      const reason = '이 문단에서 정의한 기호를 유지합니다.\nUse <x> literally.';
      const reasons = [{entryIndex: 0, reason}];
      const original = await bytes(request);
      for (const changes of [{reasons: []}, {reasons: [{entryIndex: 0}]}, {reasons: [{entryIndex: 0, reason: null}]},
        {reasons: [{entryIndex: 0, reason: '한'.repeat(17000)}]}, {reasons, remove: [0]},
        {reasons: [{entryIndex: 0, reason, after: 'unexpected'}]}]) {
        await toolRefused(client, 'rr_update_request', {...key(status), ...changes});
      }
      assert.deepEqual(await bytes(request), original);
      const explained = await update(status, {reasons});
      assert.notEqual(explained.requestId, status.requestId);
      assert.deepEqual(explained.hunks.map(hunk => hunk.hasReason), [true, false]);
      const saved = JSON.parse((await bytes(request)).toString('utf8'));
      const expected = JSON.parse(original.toString('utf8'));
      expected.request[0].reason = reason;
      assert.deepEqual(saved, expected);
      assert.equal((await inspect(explained)).entries[0]!.reason, reason);
      assert.equal((await api.getState(request)).files[0]!.hunks[0]!.explanation, reason);
      const revised = await update(explained, {replace: [{entryIndex: 0, line: 1, before: 'first', after: 'First'}]});
      assert.equal((await inspect(revised)).entries[0]!.reason, reason);
      const cleared = await update(revised, {reasons: [{entryIndex: 0, reason: ''}]});
      assert.equal(cleared.hunks[0]!.hasReason, false);
      assert.equal((await inspect(cleared)).entries[0]!.reason, '');
      await api.decide(request, item.relative, cleared.hunks[1]!.id, 'ignored', await latestRevision(request));
      const pending = await inspect(cleared);
      await toolRefused(client, 'rr_update_request', {...key(pending), reasons: [{entryIndex: 1, reason}]}, /NOT_PENDING/);
      const final = await update(pending, {reasons});
      assert.deepEqual([final.pending, final.ignored, final.accepted], [1, 1, 0]);
      assert.equal((await inspect(final)).entries[0]!.after, 'First');
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
    });
  });

  await check('Bundled MCP creates one multiline decision without a reason or source mutation', async () => {
    await withMcpClient(async client => {
      const item = await mcpTarget('mcp-multiline', '\uFEFFheader\r\ntail');
      const read = await tool<{hash: string}>(client, 'rr_read_target', {path: item.relative});
      const after = 'First inserted line.\nSecond inserted line.\n';
      const status = await tool<McpStatus>(client, 'rr_create_request', {
        path: item.relative, expectedHash: read.hash, clientRequestId: randomUUID(),
        request: [{line: 2, before: null, after}]
      });
      const request = vscode.Uri.joinPath(workspace!, status.requestPath);
      const stored = JSON.parse((await bytes(request)).toString('utf8'));
      assert.equal(stored.request.length, 1); assert.equal(stored.request[0].after, after);
      assert.equal('reason' in stored.request[0], false);
      assert.equal(status.hunks.length, 1); assert.equal(status.pending, 1);
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
      await api.decide(request, item.relative, status.hunks[0]!.id, 'accepted', await latestRevision(request));
      assert.deepEqual(await bytes(item.target), Buffer.from('\uFEFFheader\r\nFirst inserted line.\r\nSecond inserted line.\r\n\r\ntail'));
      await api.undo(request, item.relative, status.hunks[0]!.id, await latestRevision(request));
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
    });
  });

  await check('Bundled MCP compares saved files, groups adjacent edits and keeps both inputs unchanged', async () => {
    await withMcpClient(async client => {
      const item = await mcpTarget('mcp-from-files', '\uFEFFheader\r\nold\r\ncontext\r\nlast\r\n');
      const proposedPath = 'mcp-from-files.proposed.tex';
      const proposed = vscode.Uri.joinPath(workspace!, proposedPath);
      const after = '\uFEFFheader\r\nNew first line.\r\nNew second line.\r\ncontext\r\nLAST\r\n';
      await vscode.workspace.fs.writeFile(proposed, Buffer.from(after));
      const originalRead = await tool<{content: string; hash: string}>(client, 'rr_read_target', {path: item.relative});
      const proposedRead = await tool<{content: string; hash: string}>(client, 'rr_read_target', {path: proposedPath});
      assert.equal(originalRead.content, item.before); assert.equal(proposedRead.content, after);
      const args = {path: item.relative, proposedPath, expectedHash: originalRead.hash,
        expectedProposedHash: proposedRead.hash, clientRequestId: randomUUID()};
      await toolRefused(client, 'rr_create_request_from_files', {...args, expectedProposedHash: '0'.repeat(64)}, /STALE_PROPOSED|modified copy changed/i);
      const status = await tool<McpStatus>(client, 'rr_create_request_from_files', args);
      assert.equal(status.pending, 2); assert.equal(status.accepted, 0); assert.equal(status.ignored, 0);
      const request = vscode.Uri.joinPath(workspace!, status.requestPath);
      const initialBytes = await bytes(request);
      const stored = JSON.parse(initialBytes.toString('utf8'));
      assert.equal(stored.path, item.relative); assert.ok(Number.isFinite(Date.parse(stored.time)));
      assert.equal(stored.request.length, 2);
      assert.ok(stored.request.some((entry: {after: string | null}) => entry.after?.includes('\n')));
      assert.ok(stored.request.every((entry: {status: string; reason?: string}) => entry.status === 'pending' && !('reason' in entry)));
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
      assert.deepEqual(await bytes(proposed), Buffer.from(after));
      const listed = await tool<McpStatus>(client, 'rr_get_request_status', {requestId: status.requestId});
      assert.equal(listed.requestId, status.requestId); assert.equal(listed.pending, 2);
      assert.equal((await tool<McpStatus>(client, 'rr_create_request_from_files', args)).requestId, status.requestId);
      assert.deepEqual(await bytes(request), initialBytes, 'An identical retry must not rewrite the request.');
      await toolRefused(client, 'rr_create_request_from_files', {...args, clientRequestId: randomUUID()}, /REQUEST_EXISTS|already exists/i);
      await api.decide(request, item.relative, undefined, 'accepted', await latestRevision(request));
      assert.deepEqual(await bytes(item.target), Buffer.from(after), 'The generated entries must reproduce the modified copy exactly.');
      assert.deepEqual(await bytes(proposed), Buffer.from(after));
      const completed = await tool<McpStatus>(client, 'rr_create_request_from_files', args);
      assert.equal(completed.requestId, status.requestId); assert.equal(completed.accepted, 2);
      assert.equal(completed.pending, 0);
    });
  });

  await check('MCP creation always starts pending and its requestId survives human status changes and Undo', async () => {
    await withMcpClient(async client => {
      const item = await mcpTarget('mcp-request-status');
      const read = await tool<{hash: string}>(client, 'rr_read_target', {path: item.relative});
      const entries = [{line: 1, before: 'first', after: 'FIRST', reason: 'First proposal'}, {line: 3, before: 'last', after: 'LAST'}];
      const args = {path: item.relative, expectedHash: read.hash, clientRequestId: randomUUID(), request: entries};
      const created = await tool<McpStatus>(client, 'rr_create_request', args);
      const request = vscode.Uri.joinPath(workspace!, created.requestPath);
      const json = JSON.parse((await bytes(request)).toString('utf8'));
      assert.equal('version' in json, false); assert.ok(Number.isFinite(Date.parse(json.time)));
      assert.deepEqual(json.request.map((entry: {status: string}) => entry.status), ['pending', 'pending']);
      assert.equal('reason' in json.request[1], false, 'MCP does not invent an omitted explanation.');
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
      assert.equal((await tool<McpStatus>(client, 'rr_create_request', args)).requestId, created.requestId);
      assert.equal((await tool<McpStatus>(client, 'rr_create_request', {...args, request: entries.map(entry => ({...entry, reason: entry.reason ?? ''}))})).requestId, created.requestId, 'Omitted and empty reasons are equivalent for an identical retry.');
      await api.decide(request, item.relative, created.hunks[0]!.id, 'accepted', await latestRevision(request));
      let status = await tool<McpStatus>(client, 'rr_get_request_status', {requestId: created.requestId});
      assert.equal(status.requestId, created.requestId); assert.equal(status.accepted, 1); assert.equal(status.pending, 1);
      assert.notEqual(status.revision, created.revision);
      await api.undo(request, item.relative, status.hunks[0]!.id, await latestRevision(request));
      status = await tool<McpStatus>(client, 'rr_get_request_status', {requestId: created.requestId});
      assert.equal(status.requestId, created.requestId); assert.equal(status.pending, 2); assert.equal(status.accepted, 0);
      await api.decide(request, item.relative, status.hunks[0]!.id, 'ignored', await latestRevision(request));
      status = await tool<McpStatus>(client, 'rr_get_request_status', {requestId: created.requestId});
      await api.decide(request, item.relative, status.hunks[1]!.id, 'accepted', await latestRevision(request));
      status = await tool<McpStatus>(client, 'rr_get_request_status', {requestId: created.requestId});
      assert.equal(status.requestId, created.requestId); assert.equal(status.status, 'completed');
      assert.equal(status.ignored, 1); assert.equal(status.accepted, 1); assert.equal(status.cleanup, 'retained');
      assert.deepEqual(await bytes(item.target), Buffer.from('first\ncontext\nLAST\n'));
      const injected = await mcpTarget('mcp-request-status-injection');
      const injectedRead = await tool<{hash: string}>(client, 'rr_read_target', {path: injected.relative});
      const injection = {path: injected.relative, expectedHash: injectedRead.hash, clientRequestId: randomUUID(), request: [{...entries[0], status: 'accepted'}]};
      await toolRefused(client, 'rr_create_request', injection, /status|propert|argument|pending/i);
      await assert.rejects(api.mcpHandler('create_request', injection, workspace!.toString()), /status|pending/i);
      assert.deepEqual(await bytes(injected.target), Buffer.from(injected.before));
      await assert.rejects(fs.stat(vscode.Uri.joinPath(workspace!, injected.relative + '.rr').fsPath), {code: 'ENOENT'});
    });
  });
  await check('MCP never treats manually missing or externally falsified status as verified completion', async () => {
    await withMcpClient(async client => {
      const item = await mcpTarget('mcp-request-unverified');
      const read = await tool<{hash: string}>(client, 'rr_read_target', {path: item.relative});
      const created = await tool<McpStatus>(client, 'rr_create_request', {path: item.relative, expectedHash: read.hash, clientRequestId: randomUUID(),
        request: [{line: 1, before: 'first', after: 'FIRST'}]});
      const request = vscode.Uri.joinPath(workspace!, created.requestPath);
      const json = JSON.parse((await bytes(request)).toString('utf8')); json.request[0].status = 'accepted';
      await vscode.workspace.fs.writeFile(request, Buffer.from(JSON.stringify(json)));
      const stale = await tool<McpStatus>(client, 'rr_get_request_status', {requestId: created.requestId});
      assert.equal(stale.status, 'stale'); assert.notEqual(stale.cleanup, 'deleted');
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
      await api.deleteRequest(request);
      const missing = await tool<McpStatus>(client, 'rr_get_request_status', {requestId: created.requestId});
      assert.equal(missing.status, 'unavailable'); assert.notEqual(missing.cleanup, 'deleted');
    });
  });
  await check('MCP creation is byte-safe and retry-idempotent while stale hashes, existing requests, paths and dirty sources are refused', async () => {
    await withMcpClient(async client => {
      const item = await mcpTarget('mcp-create', '\uFEFFfirst\r\ncontext\r\nlast');
      const made = await propose(client, item, '\uFEFFFIRST\r\ncontext\r\nLAST');
      const originalRequest = await bytes(made.request);
      const again = await tool<McpStatus>(client, 'rr_create_request', made.args);
      assert.equal(again.requestId, made.status.requestId); assert.deepEqual(await bytes(made.request), originalRequest);
      await toolRefused(client, 'rr_create_request', {...made.args, clientRequestId: randomUUID()}, /exist|request/i);
      await toolRefused(client, 'rr_create_request', {...made.args, request: [{line: 1, before: 'first', after: 'A different retry'}]}, /id|retry|request/i);
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before)); assert.deepEqual(await bytes(made.request), originalRequest);
      for (const invalidPath of ['../escape.tex', '/absolute.tex', 'nested/../escape.tex']) {
        await toolRefused(client, 'rr_read_target', {path: invalidPath}, /path|relative|workspace|travers/i);
        await toolRefused(client, 'rr_create_request', {...made.args, path: invalidPath, clientRequestId: randomUUID()}, /path|relative|workspace|travers/i);
      }
      const stale = await mcpTarget('mcp-stale');
      const read = await tool<{hash: string}>(client, 'rr_read_target', {path: stale.relative});
      const manual = 'Manually changed since reading\n'; await vscode.workspace.fs.writeFile(stale.target, Buffer.from(manual));
      await toolRefused(client, 'rr_create_request', {path: stale.relative, expectedHash: read.hash, request: [{line: 1, before: 'first', after: 'new'}], clientRequestId: randomUUID()}, /changed|hash|stale/i);
      assert.deepEqual(await bytes(stale.target), Buffer.from(manual));
      await assert.rejects(async () => vscode.workspace.fs.stat(vscode.Uri.joinPath(workspace!, stale.relative + '.rr')));
      const dirty = await mcpTarget('mcp-dirty');
      const clean = await tool<{hash: string}>(client, 'rr_read_target', {path: dirty.relative});
      const document = await vscode.workspace.openTextDocument(dirty.target);
      await vscode.window.showTextDocument(document);
      const edit = new vscode.WorkspaceEdit(); edit.insert(dirty.target, new vscode.Position(0, 0), 'Unsaved\n');
      assert.equal(await vscode.workspace.applyEdit(edit), true); assert.equal(document.isDirty, true);
      try {
        await toolRefused(client, 'rr_read_target', {path: dirty.relative}, /unsaved|dirty/i);
        await toolRefused(client, 'rr_create_request', {path: dirty.relative, expectedHash: clean.hash, request: [{line: 1, before: 'first', after: 'new'}], clientRequestId: randomUUID()}, /unsaved|dirty/i);
        assert.deepEqual(await bytes(dirty.target), Buffer.from(dirty.before));
        assert.ok(document.getText().startsWith('Unsaved'));
      } finally { await vscode.commands.executeCommand('workbench.action.files.revert'); }
    });
  });

  await check('Real MCP adapter reads and creates a proposal then tracks native decisions through completed-request deletion', async () => {
    const previous = agentConfig.inspect<boolean>('autoDeleteCompleted')?.workspaceValue;
    await agentConfig.update('autoDeleteCompleted', true, vscode.ConfigurationTarget.Workspace);
    try {
      await withMcpClient(async client => {
        const item = await mcpTarget('mcp-completion'); const made = await propose(client, item);
        assert.equal(made.status.status, 'pending'); assert.equal(made.status.pending, 2);
        assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
        const listed = await tool<{requests: McpStatus[]}>(client, 'rr_list_requests');
        assert.ok(listed.requests.some(request => request.requestId === made.status.requestId));
        const readyBefore = api.getReadyCount(); await tool<McpStatus>(client, 'rr_open_preview', {requestId: made.status.requestId});
        const deadline = Date.now() + 10000;
        while (api.getReadyCount() <= readyBefore && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
        assert.ok(api.getReadyCount() > readyBefore, 'MCP open_preview must open the actual webview');
        await api.decide(made.request, item.relative, made.status.hunks[0]!.id, 'accepted', await latestRevision(made.request));
        const afterAccepted = Buffer.from('FIRST\ncontext\nlast\n'); assert.deepEqual(await bytes(item.target), afterAccepted);
        const partial = await tool<McpStatus>(client, 'rr_get_request_status', {requestId: made.status.requestId});
        assert.equal(partial.accepted, 1); assert.equal(partial.pending, 1);
        const completion = (await api.decide(made.request, item.relative, made.status.hunks[1]!.id, 'ignored', await latestRevision(made.request)))?.completionPrompt;
        assert.ok(completion, 'The final individual decision waits for the user to confirm request deletion.');
        const beforeCleanup = await tool<McpStatus>(client, 'rr_get_request_status', {requestId: made.status.requestId});
        assert.equal(beforeCleanup.status, 'completed'); assert.equal(beforeCleanup.cleanup, 'retained');
        await vscode.workspace.fs.stat(made.request); assert.deepEqual(await bytes(item.target), afterAccepted);
        await api.resolveCompletion(made.request, completion.completionId, completion.revision, true, false);
        const complete = await tool<McpStatus>(client, 'rr_get_request_status', {requestId: made.status.requestId});
        assert.equal(complete.status, 'completed'); assert.equal(complete.cleanup, 'deleted');
        assert.equal(complete.accepted, 1); assert.equal(complete.ignored, 1); assert.equal(complete.pending, 0);
        assert.deepEqual(complete.hunks.map(hunk => [hunk.entryIndex, hunk.originalLine, hunk.operation,
          hunk.originalLineCount, hunk.proposedLineCount, hunk.decision]), [
          [0, 1, 'replace', 1, 1, 'accepted'], [1, 3, 'replace', 1, 1, 'ignored']
        ], 'A deleted completion receipt retains the original locations and operations.');
        await toolRefused(client, 'rr_get_request', {requestId: complete.requestId}, /unavailable|deleted|live/i);
        const retained = await tool<{requests: McpStatus[]}>(client, 'rr_list_requests', {includeCompleted: true});
        assert.ok(retained.requests.some(request => request.requestId === complete.requestId && request.status === 'completed'));
        await assert.rejects(async () => vscode.workspace.fs.stat(made.request)); assert.deepEqual(await bytes(item.target), afterAccepted);
        const replay = await tool<McpStatus>(client, 'rr_create_request', made.args);
        assert.equal(replay.requestId, complete.requestId); assert.equal(replay.status, 'completed');
        await assert.rejects(async () => vscode.workspace.fs.stat(made.request), 'A retry must not recreate a completed request');
      });
    } finally { await agentConfig.update('autoDeleteCompleted', previous, vscode.ConfigurationTarget.Workspace); }
  });

  await check('MCP distinguishes a manually missing request from completed review receipts', async () => {
    await withMcpClient(async client => {
      const item = await mcpTarget('mcp-missing'); const made = await propose(client, item);
      await api.deleteRequest(made.request);
      const missing = await tool<McpStatus>(client, 'rr_get_request_status', {requestId: made.status.requestId});
      assert.equal(missing.status, 'unavailable'); assert.notEqual(missing.cleanup, 'deleted');
      assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
    });
  });

  await check('Only user-level permission enables agent decisions and revocation blocks cached calls without blocking native decisions', async () => {
    const previous = agentConfig.inspect<boolean>('mcp.allowAgentDecisions')?.globalValue;
    try {
      await agentConfig.update('mcp.allowAgentDecisions', false, vscode.ConfigurationTarget.Global);
      await withMcpClient(async client => {
        assert.equal((await client.listTools()).tools.some(tool => tool.name === 'rr_decide'), false);
        const item = await mcpTarget('mcp-permission'); const made = await propose(client, item);
        const args = {requestId: made.status.requestId, revision: made.status.revision, hunkId: made.status.hunks[0]!.id};
        await agentConfig.update('mcp.allowAgentDecisions', true, vscode.ConfigurationTarget.Global);
        const names = (await client.listTools()).tools.map(tool => tool.name);
        assert.ok(names.includes('rr_decide')); assert.ok(names.includes('rr_undo'));
        await tool<McpStatus>(client, 'rr_decide', {...args, revision: await latestRevision(made.request), decision: 'accepted'});
        assert.deepEqual(await bytes(item.target), Buffer.from('FIRST\ncontext\nlast\n'));
        await tool<McpStatus>(client, 'rr_undo', {...args, revision: await latestRevision(made.request)}); assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
        await tool<McpStatus>(client, 'rr_decide', {...args, revision: await latestRevision(made.request), decision: 'ignored'});
        assert.deepEqual(await bytes(item.target), Buffer.from(item.before)); await tool<McpStatus>(client, 'rr_undo', {...args, revision: await latestRevision(made.request)});
        await agentConfig.update('mcp.allowAgentDecisions', false, vscode.ConfigurationTarget.Global);
        await toolRefused(client, 'rr_decide', {...args, decision: 'accepted'}, agentDenied);
        await toolRefused(client, 'rr_undo', args, agentDenied);
        await assert.rejects(api.mcpHandler('decide', {...args, decision: 'ignored'}, workspace!.toString()), agentDenied);
        await api.decide(made.request, item.relative, made.status.hunks[0]!.id, 'ignored', await latestRevision(made.request));
        assert.equal((await api.getState(made.request)).files[0]!.hunks[0]!.decision, 'ignored');
        await api.undo(made.request, item.relative, made.status.hunks[0]!.id, await latestRevision(made.request));
        assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
        assert.equal((await api.getState(made.request)).files[0]!.hunks[0]!.decision, 'pending');
      });
    } finally { await agentConfig.update('mcp.allowAgentDecisions', previous, vscode.ConfigurationTarget.Global); }
  });

  await check('Queued agent work is refused after permission is revoked before it can mutate the source', async () => {
    assert.equal(typeof api.testRunExclusive, 'function', 'The barrier exists only in the real Test extension mode');
    const previous = agentConfig.inspect<boolean>('mcp.allowAgentDecisions')?.globalValue;
    let release: (() => void) | undefined;
    try {
      await agentConfig.update('mcp.allowAgentDecisions', true, vscode.ConfigurationTarget.Global);
      await withMcpClient(async client => {
        const item = await mcpTarget('mcp-queued'); const made = await propose(client, item);
        let entered!: () => void; const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
        const held = api.testRunExclusive(() => { entered(); return new Promise<void>(resolve => { release = resolve; }); });
        await enteredPromise;
        const queued = api.mcpHandler('decide', {requestId: made.status.requestId, revision: made.status.revision,
          hunkId: made.status.hunks[0]!.id, decision: 'accepted'}, workspace!.toString());
        const refusal = assert.rejects(queued, agentDenied);
        await new Promise(resolve => setTimeout(resolve, 50));
        await agentConfig.update('mcp.allowAgentDecisions', false, vscode.ConfigurationTarget.Global);
        release!(); release = undefined; await held; await refusal;
        assert.deepEqual(await bytes(item.target), Buffer.from(item.before));
        assert.ok((await api.getState(made.request)).files[0]!.hunks.every(hunk => hunk.decision === 'pending'));
      });
    } finally { release?.(); await agentConfig.update('mcp.allowAgentDecisions', previous, vscode.ConfigurationTarget.Global); }
  });
  if (process.env.RR_TEST_LATEX === '1') await check('Bundled PDF compiler and portable form import apply reviewed decisions in one action', async () => {
    assert.equal(typeof api.generateReviewPdf, 'function');
    assert.equal(typeof api.importPdfReview, 'function');
    assert.equal(typeof api.applyPdfReview, 'function');
    const source = (await fs.readFile(path.join(extension.extensionPath, 'examples', 'multiline-demo.tex'), 'utf8'))
      .replace('amsmath,amssymb}', 'amsmath,amssymb,pdf-host-smoke}');
    const sample = JSON.parse(await fs.readFile(path.join(extension.extensionPath, 'examples', 'multiline-demo.tex.rr'), 'utf8'));
    const item = await fixture('portable-pdf-smoke', source, source);
    await vscode.workspace.fs.writeFile(item.request, Buffer.from(JSON.stringify({...sample, path: item.relative}, null, 2)));
    const dependency = vscode.Uri.joinPath(workspace, 'pdf-host-smoke.sty');
    const dependencyBytes = Buffer.from('\\NeedsTeXFormat{LaTeX2e}\n\\ProvidesPackage{pdf-host-smoke}[2026/11/15 Bundled smoke]\n\\newcommand{\\pdfhostsmoke}{Unchanged dependency}\n');
    await vscode.workspace.fs.writeFile(dependency, dependencyBytes);
    let state = await ready(item); const sourceBytes = await bytes(item.target), requestBytes = await bytes(item.request);
    api.testConfirmNextPdfBuild();
    await api.generateReviewPdf(item.request, state.revision);
    assert.deepEqual(await bytes(item.target), sourceBytes); assert.deepEqual(await bytes(item.request), requestBytes);
    assert.deepEqual(await bytes(dependency), dependencyBytes);
    const companion = vscode.Uri.file(item.request.fsPath + '.pdf'), exported = await readPortableReviewPdf(await bytes(companion));
    assert.equal(exported.manifest.entries.length, sample.request.length); assert.equal(exported.manifest.entries.length, 12);
    assert.ok(Object.values(exported.decisions).every(value => value === 'pending'));
    state = await ready(item); assert.equal(state.pdfReview?.available, true); assert.equal(state.pdfReview.imported, false);
    assert.equal(state.pdfReview.pending, undefined); assert.equal(state.pdfReview.canApply, false);
    await assert.rejects(api.applyPdfReview(item.request, state.revision, exported.pdfHash), /[Ii]mport/);
    await api.importPdfReview(item.request, state.revision);
    state = await ready(item); assert.equal(state.pdfReview?.pending, 12); assert.equal(state.pdfReview.imported, true); assert.equal(state.pdfReview.error, undefined);
    const doc = await PDFDocument.load(await bytes(companion)), reviewed = structuredClone(exported.manifest.request);
    for (const entry of exported.manifest.entries) {
      const decision = entry.index % 3 === 1 ? 'ignored' : 'accepted';
      doc.getForm().getRadioGroup('RRDecision_' + exported.manifest.exportId + '_' + entry.id).select(decision);
      reviewed.request[entry.index]!.status = decision;
    }
    await vscode.workspace.fs.writeFile(companion, await doc.save());
    await vscode.commands.executeCommand('revisionRequest.openPreview', item.request);
    state = await ready(item); assert.equal(state.pdfReview?.imported, false); assert.equal(state.pdfReview.pending, undefined);
    assert.equal(state.pdfReview.canApply, false);
    const applied = await api.importPdfReview(item.request, state.revision); assert.ok(applied?.completionPrompt);
    state = await ready(item); assert.equal(state.pdfReview?.imported, true); assert.equal(state.pdfReview.canApply, false, state.pdfReview.error); assert.equal(state.pdfReview.pending, 0);
    assert.equal(state.pdfReview.accepted, 8); assert.equal(state.pdfReview.ignored, 4); assert.equal(state.pdfReview.applied, true);
    const expected = resolveRequest(reviewed, source, source).expectedTarget;
    assert.deepEqual(await bytes(item.target), Buffer.from(expected, 'utf8')); assert.deepEqual(await bytes(dependency), dependencyBytes);
    const stored = JSON.parse((await bytes(item.request)).toString('utf8'));
    assert.deepEqual(stored.request.map((entry: {status: string}) => entry.status), reviewed.request.map(entry => entry.status));
    state = await ready(item); assert.equal(state.pdfReview?.applied, true); assert.equal(state.pdfReview.canApply, false);
    const after = await bytes(item.target), saved = await bytes(item.request);
    assert.equal(await api.importPdfReview(item.request, state.revision), undefined);
    assert.deepEqual(await bytes(item.target), after); assert.deepEqual(await bytes(item.request), saved);
    await fs.writeFile(path.join(workspace.fsPath, 'pdf-smoke.json'), JSON.stringify({pdf: companion.fsPath,
      source: item.target.fsPath, request: item.request.fsPath, dependency: dependency.fsPath, entries: 12, accepted: 8, ignored: 4,
      pages: doc.getPageCount(), warnings: state.pdfReview.warnings}, null, 2));
  });
  if (process.env.RR_PREVIEW !== '1') await check('Extension deactivation finishes removing its MCP record before resolving', async () => {
    const filename = await testBridgeRecord();
    const shutdown = api.testDeactivate();
    assert.equal(api.testDeactivate(), shutdown);
    await shutdown;
    await assert.rejects(fs.stat(filename), {code: 'ENOENT'});
    await assert.rejects(api.getMcpConfiguration(workspace), /shutting down/);
  });
  const result = {
    vscodeVersion: vscode.version,
    extensionVersion: extension.packageJSON.version,
    workspace: workspace.fsPath,
    passed: outcomes.filter(test => test.passed).length,
    failed: outcomes.filter(test => !test.passed).length,
    tests: outcomes,
  };
  const report = process.env.RR_TEST_REPORT || path.join(workspace.fsPath, 'results.json');
  await fs.writeFile(report, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({passed: result.passed, failed: result.failed, vscodeVersion: result.vscodeVersion}));
  if (result.failed) throw new Error(result.failed + ' real Extension Host test(s) failed. See ' + report);
  if (process.env.RR_PREVIEW === '1') {
    await vscode.workspace.getConfiguration('revisionRequest').update('autoDeleteCompleted', true, vscode.ConfigurationTarget.Workspace);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    const commands = new Set(await vscode.commands.getCommands(true));
    for (const command of ['workbench.action.editorLayoutSingle', 'workbench.action.closePanel', 'workbench.action.closeAuxiliaryBar']) {
      if (commands.has(command)) await vscode.commands.executeCommand(command);
    }
    const demoBefore = "\\section{A sample argument}\nLet \\(x > 0\\).\nWe use the following estimate:\n\\[\n  f(x) \\leq 2x.\n\\]\n\nThe argument applies to positive values of \\(x\\).\nThe equality case follows from the definition.\n\n\\section{Conclusion}\nThis proves the claim for \\(x > 0\\).\n";
    const demoAfter = "\\section{A sample argument}\nLet \\(x \\geq 0\\).\nWe use the following estimate:\n\\[\n  f(x) \\leq x.\n\\]\n\nThe argument applies to nonnegative values of \\(x\\).\nThe equality case follows from the definition.\n\n\\section{Conclusion}\nThis proves the claim for \\(x \\geq 0\\).\n";
    const demo = await fixture('visual-preview', demoBefore, demoAfter);
    const requestDocument = await vscode.workspace.openTextDocument(demo.request);
    const proposal = JSON.parse(requestDocument.getText());
    const reasons = [
      'The boundary value x = 0 satisfies the same assumptions, so include it in the domain.',
      'The sharper estimate uses coefficient 1. This comment belongs only to this change.', '',
      'Keep the conclusion consistent with the revised domain.',
    ];
    proposal.request.forEach((entry: {reason?: string}, index: number) => {entry.reason = reasons[index];});
    const requestEdit = new vscode.WorkspaceEdit();
    requestEdit.replace(demo.request, new vscode.Range(new vscode.Position(0, 0),
      requestDocument.positionAt(requestDocument.getText().length)), JSON.stringify(proposal, null, 2));
    await vscode.workspace.applyEdit(requestEdit);
    await requestDocument.save();
    const beforeReady = api.getReadyCount();
    await vscode.commands.executeCommand('vscode.open', demo.request);
    await vscode.commands.executeCommand('revisionRequest.openPreview', demo.request);
    const deadline = Date.now() + 10000;
    while (api.getReadyCount() <= beforeReady && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(api.getReadyCount() > beforeReady, 'The preview webview must be running.');
    await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
    const stopFile = path.join(workspace.fsPath, '.rr-preview-done');
    const holdMs = 600000;
    console.log('RR_PREVIEW_READY ' + JSON.stringify({
      workspace: workspace.fsPath, request: demo.request.fsPath, target: demo.target.fsPath,
      readyCount: api.getReadyCount(), holdMs, stopFile,
    }));
    const previewDeadline = Date.now() + holdMs;
    while (Date.now() < previewDeadline) {
      if (await fs.stat(stopFile).then(() => true, () => false)) break;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
}
