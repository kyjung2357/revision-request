'use strict';
// Exercise the actual custom PDF editor host without launching VS Code or a PDF viewer.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {fileURLToPath, pathToFileURL} = require('node:url');
const Module = require('node:module');
const {test} = require('node:test');
const root = path.resolve(__dirname, '..');
const scratch = path.join(root, '.codex-test-pdf-provider');
const A = 'a'.repeat(64), B = 'b'.repeat(64), C = 'c'.repeat(64);
class Uri {
  constructor(value) {this.value = new URL(value); this.scheme = this.value.protocol.slice(0, -1); this.path = decodeURIComponent(this.value.pathname); this.fsPath = this.scheme === 'file' ? fileURLToPath(this.value) : this.path;}
  toString() {return this.value.href;}
  static file(value) {return new Uri(pathToFileURL(path.resolve(value)).href);}
  static joinPath(uri, ...parts) {return Uri.file(path.join(uri.fsPath, ...parts));}
}
class Emitter {
  listeners = new Set();
  event = listener => {this.listeners.add(listener); return {dispose: () => this.listeners.delete(listener)};};
  async fire(value) {await Promise.all([...this.listeners].map(listener => listener(value)));}
}
class Panel {
  disposed = false; received = new Emitter(); closed = new Emitter();
  onDidDispose = this.closed.event;
  webview = {
    options: {}, html: '', cspSource: 'vscode-webview:', messages: [],
    asWebviewUri: uri => uri,
    onDidReceiveMessage: this.received.event,
    postMessage: async message => {this.webview.messages.push(message); return this.sendResult ?? true;},
  };
  async send(message) {await this.received.fire(message);}
  dispose() {if (!this.disposed) {this.disposed = true; void this.closed.fire();}}
}
let current;
const vscode = {Uri, ViewColumn: {Beside:-2}, commands: {executeCommand: async (...args) => current.commands.push(args)},
  window: {showErrorMessage(message) {current.errors.push(message);}, showWarningMessage(message) {current.warnings.push(message);}}, workspace: {
  get isTrusted() {return current.trusted;},
  getWorkspaceFolder(uri) {
    if (current.claimEveryPath) return {uri: current.workspace};
    const relative = path.relative(current.workspace.fsPath, uri.fsPath);
    return uri.scheme === 'file' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
      ? {uri: current.workspace} : undefined;
  },
}};
const originalLoad = Module._load;
Module._load = function(name, parent, main) {return name === 'vscode' ? vscode : originalLoad.call(this, name, parent, main);};
require('tsx/cjs');
const {ReviewPdfEditor, PDF_REVIEW_VIEW} = require('../src/reviewPdfEditor.ts');
const {SourcePdfViewer} = require('../src/latexNavigation.ts');
Module._load = originalLoad;
const deferred = () => {let resolve, reject; const promise = new Promise((yes, no) => {resolve = yes; reject = no;}); return {promise, resolve, reject};};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) {const deadline = Date.now() + 3000; while (!predicate()) {if (Date.now() > deadline) assert.fail('Timed out waiting for host event'); await sleep(5);}}
function snapshot(hash = A, decisions = {'change-0': 'pending', 'change-1': 'ignored'}) {
  return {bytes: Buffer.from('%PDF-provider-test-' + hash[0]), review: {pdfHash: hash,
    overview: {pages: [{width: 526, height: 500}], markers: [{entryId: 'change-0', page: 0, top: 0.3, height: 0.02}]},
    manifest: {format: 'revision-request-pdf', exportId: 'provider-test', path: 'sample.tex', entries: [{id: 'change-0', index: 0}, {id: 'change-1', index: 1}]}, decisions}};
}
async function setup(t, options = {}) {
  assert.match(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), /^\.codex-\*\/$/m);
  fs.mkdirSync(scratch, {recursive: true});
  const folder = fs.mkdtempSync(path.join(scratch, 'host-')), workspace = path.join(folder, 'workspace');
  fs.mkdirSync(workspace);
  current = {workspace: Uri.file(workspace), trusted: options.trusted !== false, errors: [], warnings: [], commands: []};
  const uri = Uri.joinPath(current.workspace, 'sample.tex.rr.pdf'), panel = new Panel(), changed = [];
  const store = {
    state: snapshot(), loads: [], knownHashes: [], saves: [], flushes: [],
    async load(filename, knownPdfHash) {
      this.loads.push(filename); this.knownHashes.push(knownPdfHash);
      const latest = this.onLoad ? await this.onLoad(filename) : this.state;
      return latest.review.pdfHash === knownPdfHash ? undefined : latest;
    },
    async saveDecision(...args) {
      this.saves.push(args);
      if (this.onSave) return this.onSave(...args);
      assert.equal(args[1], this.state.review.pdfHash);
      this.state = snapshot(this.state.review.pdfHash === A ? B : C, {...this.state.review.decisions, [args[2]]: args[3]});
      return this.state;
    },
    async flush(filename) {this.flushes.push(filename); if (this.onFlush) await this.onFlush(filename);},
  };
  const editor = new ReviewPdfEditor(Uri.file(root), changedUri => changed.push(changedUri.toString()), store, options.openChange);
  t.after(() => {editor.dispose(); const resolved = path.resolve(folder); assert.equal(path.dirname(resolved), scratch); fs.rmSync(resolved, {recursive: true, force: true});});
  const document = await editor.openCustomDocument(uri);
  await editor.resolveCustomEditor(document, panel);
  if (options.ready !== false) await panel.send({type: 'ready'});
  const messages = type => panel.webview.messages.filter(message => message.type === type);
  const choice = (overrides = {}) => ({type: 'saveDecision', sequence: 1, expectedPdfHash: store.state.review.pdfHash, entryId: 'change-0', decision: 'accepted', ...overrides});
  return {editor, store, panel, uri, document, changed, folder, workspace, messages, choice};
}

test('a source PDF opens beside Preview, reuses its renderer and never accepts a review decision', async t => {
  const {workspace, store} = await setup(t);
  const pdfPath = path.join(workspace, 'paper.pdf');
  fs.writeFileSync(pdfPath, '%PDF-first');
  const panel = new Panel(), reveals = [], opens = [], reads = [];
  panel.reveal = (...args) => reveals.push(args);
  const previous = vscode.window.createWebviewPanel;
  vscode.window.createWebviewPanel = (...args) => {opens.push(args); return panel;};
  const source = new SourcePdfViewer(Uri.file(root), async file => {
    reads.push(file); return fs.promises.readFile(file);
  }, async input => ({pdfPath, location: {page: input.line, x: 81, y: 202}}));
  t.after(() => {source.dispose(); vscode.window.createWebviewPanel = previous;});
  const open = (line, validate = async () => true) => source.open({line}, 2, validate);
  await open(1, async () => false);
  assert.equal(opens.length, 0);
  await open(2);
  await open(3);
  assert.equal(opens.length, 1);
  assert.deepEqual(opens[0].slice(0, 3), ['revisionRequest.sourcePdf', 'paper.pdf', {viewColumn: 2, preserveFocus: true}]);
  assert.equal(panel.webview.messages.length, 0);
  await panel.send({type: 'ready', path: 'other.pdf'});
  const first = panel.webview.messages.at(-1);
  assert.equal(first.type, 'sourcePdf');
  assert.equal(first.location.page, 3);
  assert.equal(Buffer.from(first.base64, 'base64').toString(), '%PDF-first');
  const before = reads.length;
  await open(4);
  assert.deepEqual(reveals.at(-1), [2, true]);
  const next = panel.webview.messages.at(-1);
  assert.equal(next.type, 'sourceLocation');
  assert.equal(next.pdfHash, first.pdfHash);
  assert.equal(next.base64, undefined);
  assert.equal(next.location.page, 4);
  assert.equal(reads.length, before);
  await panel.send({type: 'saveDecision', entryId: 'change-0', decision: 'accepted'});
  assert.equal(store.saves.length, 0);
  fs.writeFileSync(pdfPath, '%PDF-rebuilt');
  await open(5);
  const changed = panel.webview.messages.at(-1);
  assert.equal(changed.type, 'sourcePdf');
  assert.notEqual(changed.pdfHash, first.pdfHash);
  assert.ok(reads.every(file => file === pdfPath));
  fs.writeFileSync(pdfPath, '%PDF-third');
  await open(6, async () => { panel.dispose(); return true; });
  assert.equal(opens.length, 1, 'a closed PDF stays closed after an asynchronous lookup');
});

test('source PDF reloads after a missed startup or failed delivery and keeps the newest jump', async t => {
  const {workspace} = await setup(t);
  const pdfPath = path.join(workspace, 'source.pdf');
  fs.writeFileSync(pdfPath, '%PDF-source');
  const panel = new Panel(), reveals = [], seen = [];
  panel.visible = true;
  panel.reveal = (...args) => reveals.push(args);
  const previous = vscode.window.createWebviewPanel;
  vscode.window.createWebviewPanel = () => panel;
  const source = new SourcePdfViewer(Uri.file(root), file => fs.promises.readFile(file),
    async input => ({pdfPath, location: {page: input.line, x: 20, y: 70}}));
  t.after(() => {source.dispose(); vscode.window.createWebviewPanel = previous;});
  const jump = line => source.open({line}, vscode.ViewColumn.Beside, async () => true);
  const timer = t.mock.method(global, 'setTimeout', (callback, delay) => {
    assert.equal(delay, 5000);
    seen.push(callback);
    return {};
  });
  await jump(1);
  const html = panel.webview.html;
  seen.shift()();
  assert.notEqual(panel.webview.html, html);
  timer.mock.restore();
  panel.sendResult = false;
  await panel.send({type:'ready'});
  assert.deepEqual(panel.webview.messages.map(m => m.type), ['sourcePdf', 'sourcePdf']);
  assert.match(current.errors[0], /PDF viewer/);
  panel.sendResult = true;
  await jump(2);
  const initial = panel.webview.messages.at(-1);
  assert.equal(initial.type, 'sourcePdf');
  assert.equal(initial.location.page, 2);
  assert.equal(Buffer.from(initial.base64, 'base64').toString(), '%PDF-source');
  assert.deepEqual(reveals.at(-1), [vscode.ViewColumn.Beside, true]);
  panel.sendResult = false;
  await jump(3);
  assert.equal(panel.webview.messages.at(-1).type, 'sourceLocation');
  panel.sendResult = true;
  await jump(4);
  assert.equal(panel.webview.messages.at(-1).type, 'sourcePdf');
  const sent = [];
  panel.webview.postMessage = async m => {sent.push(m.location.page); return sent.length > 1;};
  const earlier = jump(5);
  await until(() => sent.length === 1);
  await jump(6);
  await earlier;
  assert.deepEqual(sent, [5,6]);
  await panel.send({type:'ready'});
  assert.deepEqual(sent, [5,6,6]);
});

test('an already visible review PDF reuses the custom editor beside Preview across windows', async t => {
  const {editor, panel, store, uri} = await setup(t, {ready:false});
  panel.visible = true;
  panel.viewColumn = 4;
  store.state.review.manifest.proposalIdentity = A;
  await panel.send({type:'ready'});
  await editor.revealChange(uri, {hunkId:'change-0',entryIndex:0,requestIdentity:A}, vscode.ViewColumn.Beside);
  assert.deepEqual(current.commands, [['vscode.openWith',uri,PDF_REVIEW_VIEW,
    {preview:false,preserveFocus:true,viewColumn:vscode.ViewColumn.Beside}]]);
  assert.equal(panel.webview.messages.at(-1).type, 'revealReviewChange');
  assert.equal(store.loads.length, 1);
  await panel.send({type:'ready'});
  assert.deepEqual(panel.webview.messages.slice(-2).map(m=>m.type), ['pdfState','revealReviewChange']);
  assert.equal(panel.webview.messages.at(-1).entryId, 'change-0');
  store.state.review.manifest.exportId = 'new-document';
  await panel.send({type:'ready'});
  assert.equal(panel.webview.messages.at(-1).type, 'pdfState');
  assert.deepEqual(store.saves, []);
});

test('Explorer uses the review editor for *.rr.pdf without claiming ordinary PDF files', () => {
  const {customEditors, configurationDefaults} = require('../package.json').contributes;
  const editor = customEditors.find(entry => entry.viewType === PDF_REVIEW_VIEW);
  assert.equal(editor.priority, 'default');
  assert.deepEqual(editor.selector, [{filenamePattern: '*.rr.pdf'}]);
  assert.deepEqual(configurationDefaults['workbench.editorAssociations'], {'*.rr.pdf': PDF_REVIEW_VIEW});
});

test('Preview opens the corresponding RR PDF to the right, waits for ready and reuses it without saving', async t => {
  const {editor, panel, uri, store, document} = await setup(t, {ready: false});
  panel.dispose();
  store.state.review.manifest.proposalIdentity = A;
  store.state.review.manifest.entries[1].index = 7;
  const reveals = [], pdf = new Panel();
  pdf.reveal = (...args) => reveals.push(args);
  const location = {hunkId: 'change-1', entryIndex: 7, requestIdentity: A};
  await editor.revealChange(uri, location, 3);
  assert.deepEqual(current.commands, [['vscode.openWith', uri, PDF_REVIEW_VIEW, {preview: false, preserveFocus: true, viewColumn: 3}]]);
  await editor.resolveCustomEditor(document, pdf);
  assert.deepEqual(pdf.webview.messages, []);
  await pdf.send({type: 'ready'});
  assert.deepEqual(pdf.webview.messages.map(m => m.type), ['pdfState', 'revealReviewChange']);
  assert.deepEqual(pdf.webview.messages.at(-1), {type: 'revealReviewChange', exportId: 'provider-test', entryId: 'change-1'});
  await editor.revealChange(uri, {...location, hunkId: 'change-0', entryIndex: 0}, 4);
  assert.deepEqual(reveals, [[4, true]]);
  assert.equal(pdf.webview.messages.at(-1).entryId, 'change-0');
  for (const incorrect of [{entryIndex: 1}, {requestIdentity: B}, {hunkId: 'absent'}]) {
    await editor.revealChange(uri, {...location, ...incorrect}, 4);
  }
  assert.equal(current.warnings.length, 3);
  assert.equal(pdf.webview.messages.filter(m=>m.type==='revealReviewChange').length, 2);
  const notices=pdf.webview.messages.filter(m=>m.type==='pdfNavigationNotice');
  assert.equal(notices.length, 3);
  assert.match(notices[1].notice, /earlier review/);
  assert.equal(store.loads.length, 1);
  assert.deepEqual(store.saves, []);
  assert.deepEqual(store.flushes, []);
});

test('a missing PDF viewer handshake restarts once, then reports the problem without discarding decisions', async t => {
  const {editor, panel, uri, store, messages} = await setup(t, {ready:false});
  panel.visible = true;
  const timers = [];
  t.mock.method(global, 'setTimeout', (callback, delay) => {
    assert.equal(delay, 5000);
    timers.push(callback);
    return {};
  });
  // Simulate a newly constructed panel for which neither the HTML nor the ready event arrived.
  panel.dispose();
  const next = new Panel();
  next.visible = true;
  await editor.resolveCustomEditor({uri}, next);
  const first = next.webview.html;
  timers.shift()();
  assert.notEqual(next.webview.html, first);
  timers.shift()();
  assert.equal(timers.length, 0);
  assert.match(current.errors[0], /did not start/);
  assert.equal(store.loads.length, 0);
  await editor.revealChange(uri, {hunkId:'change-0',entryIndex:0,requestIdentity:A}, 2);
  assert.equal(timers.length, 1);
  store.state.review.manifest.proposalIdentity = A;
  await next.send({type:'ready'});
  const ready = next.webview.html;
  timers.shift()();
  assert.equal(next.webview.html, ready);
  assert.deepEqual(next.webview.messages.map(m => m.type), ['pdfState','revealReviewChange']);
  assert.deepEqual(store.saves, []);
  assert.deepEqual(messages('pdfState'), []);
});

test('a lost initial PDF message retries the full document before revealing once', async t => {
  const {editor, panel, uri, store} = await setup(t, {ready:false});
  panel.visible = true;
  store.state.review.manifest.proposalIdentity = A;
  const location = {hunkId:'change-1',entryIndex:1,requestIdentity:A};
  await editor.revealChange(uri, location, 2);
  const sent = [];
  panel.webview.postMessage = async message => {
    sent.push(message.type);
    if (sent.length === 1) throw new Error('View is being reattached');
    return true;
  };
  await panel.send({type:'ready'});
  assert.deepEqual(sent, ['pdfState','pdfState','revealReviewChange']);
  assert.equal(store.loads.length, 1);
  assert.deepEqual(current.errors, []);
  assert.deepEqual(store.saves, []);
});

test('a failed delivery never leaves a cached empty PDF and the next jump loads again', async t => {
  const {editor, panel, uri, store, messages} = await setup(t, {ready:false});
  panel.visible = true;
  store.state.review.manifest.proposalIdentity = A;
  const location = {hunkId:'change-0',entryIndex:0,requestIdentity:A};
  panel.sendResult = false;
  await editor.revealChange(uri, location, 2);
  await panel.send({type:'ready'});
  assert.equal(messages('pdfState').length, 2);
  assert.equal(messages('revealReviewChange').length, 0);
  assert.match(current.errors[0], /PDF viewer/);
  panel.sendResult = true;
  await editor.revealChange(uri, location, 2);
  assert.equal(store.loads.length, 2);
  assert.deepEqual(panel.webview.messages.slice(-2).map(m=>m.type), ['pdfState','revealReviewChange']);
  assert.deepEqual(store.saves, []);
});

test('a newer jump supersedes an undelivered reveal without moving a visible PDF', async t => {
  const {editor, panel, uri, store} = await setup(t, {ready:false});
  panel.visible = true;
  store.state.review.manifest.proposalIdentity = A;
  await panel.send({type:'ready'});
  const sent = [];
  panel.webview.postMessage = async message => { sent.push(message.entryId); return sent.length > 1; };
  const first = editor.revealChange(uri, {hunkId:'change-0',entryIndex:0,requestIdentity:A}, 2);
  await until(()=>sent.length===1);
  await editor.revealChange(uri, {hunkId:'change-1',entryIndex:1,requestIdentity:A}, 2);
  await first;
  assert.deepEqual(sent, ['change-0','change-1']);
  assert.equal(store.loads.length, 1);
  assert.deepEqual(current.errors, []);
});

test('Go to .rr binds the clicked entry to the loaded export and adjacent request without saving', async t => {
  const jumps = [];
  const {panel, uri, store} = await setup(t, {ready: false, openChange: async (request, location) => jumps.push([request.fsPath, location])});
  store.state.review.manifest.proposalIdentity = A;
  store.state.review.manifest.entries[1].index = 7;
  panel.viewColumn = 2;
  const jump = {type: 'openReviewChange', exportId: 'provider-test', entryId: 'change-1'};
  await panel.send(jump);
  await panel.send({type: 'ready'});
  await panel.send({...jump, entryId: 'unknown'});
  await panel.send({...jump, exportId: 'stale'});
  await panel.send({...jump, path: 'elsewhere.tex.rr'});
  assert.equal(current.errors.length, 4);
  assert.deepEqual(jumps, []);
  await panel.send(jump);
  assert.deepEqual(jumps, [[uri.fsPath.slice(0, -4), {hunkId: 'change-1', entryIndex: 7, requestIdentity: A, pdfColumn: 2}]]);
  assert.deepEqual(store.saves, []);
  assert.equal(store.loads.length, 1);
});

test('ready loads the document bytes, verified manifest and existing choices into a local-only webview', async t => {
  const {panel, store, uri, messages} = await setup(t);
  assert.equal(PDF_REVIEW_VIEW, 'revisionRequest.pdfReview');
  assert.deepEqual(store.loads, [uri.fsPath], 'Only one parser is needed to open the review');
  assert.equal(messages('pdfState').length, 1);
  const state = messages('pdfState')[0];
  assert.deepEqual(Buffer.from(state.base64, 'base64'), store.state.bytes);
  assert.deepEqual(state.manifest, store.state.review.manifest);
  assert.deepEqual(state.overview, store.state.review.overview);
  assert.deepEqual(state.decisions, {'change-0': 'pending', 'change-1': 'ignored'});
  assert.equal(state.pdfHash, A); assert.equal(state.readOnly, false);
  assert.equal(panel.webview.options.enableScripts, true);
  assert.equal(panel.webview.options.localResourceRoots.length, 3);
  for (const uri of panel.webview.options.localResourceRoots) assert.ok(uri.fsPath.startsWith(root + path.sep));
  assert.match(panel.webview.html, /default-src 'none'/);
  assert.doesNotMatch(panel.webview.html, /%PDF-provider-test/);
});

test('valid decisions persist only to the opened document and acknowledge the new hash before notifying the request', async t => {
  const {panel, store, uri, changed, messages, choice} = await setup(t);
  await panel.send(choice());
  assert.deepEqual(store.saves, [[uri.fsPath, A, 'change-0', 'accepted', false]]);
  assert.deepEqual(messages('pdfSaved'), [{type: 'pdfSaved', sequence: 1, pdfHash: B, decisions: {'change-0': 'accepted', 'change-1': 'ignored'}}]);
  assert.deepEqual(changed, [uri.toString()]);
  await panel.send(choice({sequence: 2, decision: 'pending'}));
  assert.deepEqual(store.saves[1], [uri.fsPath, B, 'change-0', 'pending', false]);
  assert.equal(messages('pdfSaved')[1].pdfHash, C);
});

test('Accept up to here forwards only a validated true flag', async t => {
  const {panel, store, uri, choice} = await setup(t);
  await panel.send(choice({through: true}));
  assert.deepEqual(store.saves, [[uri.fsPath, A, 'change-0', 'accepted', true]]);
});

test('closing during rapid choices drains their host queue before import', async t => {
  const {editor, store, panel, uri, choice} = await setup(t);
  const write = deferred();
  store.onSave = async (_file, hash, id, decision) => {
    assert.equal(hash, store.state.review.pdfHash);
    if (id === 'change-0') await write.promise;
    store.state = snapshot(hash === A ? B : C, {...store.state.review.decisions, [id]: decision});
    return store.state;
  };
  const first = panel.send(choice()), second = panel.send(choice({sequence: 2, afterSequence: 1, entryId: 'change-1', decision: 'accepted'}));
  panel.dispose();
  let flushed = false;
  const flushing = editor.flush(uri).then(() => {flushed = true;});
  await until(() => store.saves.length === 1);
  assert.equal(flushed, false);
  write.resolve();
  await Promise.all([first, second, flushing]);
  assert.deepEqual(store.saves.map(([, hash]) => hash), [A, B]);
  assert.deepEqual(store.state.review.decisions, {'change-0': 'accepted', 'change-1': 'accepted'});
});

test('a failed queued choice blocks later writes and import after the tab closes', async t => {
  const {editor, store, panel, uri, choice} = await setup(t);
  const write = deferred();
  store.onSave = () => write.promise;
  const first = panel.send(choice()), second = panel.send(choice({sequence: 2, afterSequence: 1, entryId: 'change-1'}));
  panel.dispose();
  const flushing = assert.rejects(editor.flush(uri), /PDF changed externally/);
  await until(() => store.saves.length === 1);
  write.reject(new Error('PDF changed externally'));
  await Promise.all([first, second, flushing]);
  assert.equal(store.saves.length, 1);
  assert.deepEqual(store.flushes, []);
  assert.equal(current.errors.length, 1);
  await assert.rejects(editor.flush(uri), /PDF changed externally/);
});

test('forged metadata, unsupported fields and malformed decisions cannot choose a path or reach the store', async t => {
  const {panel, store, messages, choice} = await setup(t);
  const invalid = [
    {uri: 'file:///outside.tex.rr.pdf'}, {filename: '../other.pdf'}, {path: 'other.pdf'}, {manifest: {}},
    {sequence: 0}, {sequence: 1.5}, {sequence: Number.MAX_SAFE_INTEGER + 1}, {sequence: '1'},
    {expectedPdfHash: 'not-a-hash'}, {expectedPdfHash: 'A'.repeat(64)}, {expectedPdfHash: A + 'a'},
    {entryId: ''}, {entryId: 'x'.repeat(129)}, {entryId: null}, {decision: 'approve'}, {decision: null},
    {through: 'true'}, {through: true, decision: 'ignored'}, {through: true, decision: 'pending'},
  ];
  for (const overrides of invalid) await panel.send(choice(overrides));
  assert.equal(store.saves.length, 0);
  assert.equal(messages('pdfSaveError').length, invalid.length);
  assert.ok(messages('pdfSaveError').every(message => message.error === 'Invalid PDF review choice.'));
});

test('untrusted workspaces are readable but cannot save, including trust revoked after ready', async t => {
  const {panel, store, messages, choice} = await setup(t, {trusted: false});
  assert.equal(messages('pdfState')[0].readOnly, true);
  await panel.send(choice());
  assert.match(messages('pdfSaveError')[0].error, /Trust this workspace/);
  current.trusted = true;
  await panel.send({type: 'ready'});
  assert.equal(messages('pdfState')[1].readOnly, false);
  current.trusted = false;
  await panel.send(choice({sequence: 2}));
  assert.match(messages('pdfSaveError')[1].error, /Trust this workspace/);
  assert.equal(store.saves.length, 0);
});

test('not-ready and stale-hash decisions are rejected without writing', async t => {
  const {panel, store, messages, choice} = await setup(t, {ready: false});
  await panel.send(choice());
  await panel.send({type: 'ready'});
  await panel.send(choice({sequence: 2, expectedPdfHash: B}));
  assert.equal(store.saves.length, 0);
  assert.equal(messages('pdfSaveError').length, 2);
  assert.ok(messages('pdfSaveError').every(message => /out of date/.test(message.error)));
});

test('save failures produce a correlated error and permit retry against the last acknowledged hash', async t => {
  const {panel, store, changed, messages, choice} = await setup(t);
  store.onSave = async () => {throw new Error('PDF changed on disk');};
  await panel.send(choice({sequence: 7}));
  assert.deepEqual(messages('pdfSaveError'), [{type: 'pdfSaveError', sequence: 7, error: 'PDF changed on disk'}]);
  assert.equal(messages('pdfSaved').length, 0); assert.deepEqual(changed, []);
  delete store.onSave;
  await panel.send(choice({sequence: 8}));
  assert.equal(messages('pdfSaved')[0].sequence, 8);
  assert.equal(store.saves[1][1], A);
});

test('load failures are reported and do not allow decisions from an uninitialized document', async t => {
  const {panel, store, messages, choice} = await setup(t, {ready: false});
  store.onLoad = async () => {throw new Error('Invalid review PDF');};
  await panel.send({type: 'ready'});
  assert.deepEqual(messages('pdfError'), [{type: 'pdfError', error: 'Invalid review PDF'}]);
  assert.equal(messages('pdfState').length, 0);
  await panel.send(choice());
  assert.equal(store.saves.length, 0);
});

test('flush waits for the matching client reply and then the durable store flush', async t => {
  const {editor, store, panel, uri, messages} = await setup(t);
  const disk = deferred(); store.onFlush = () => disk.promise;
  let completed = false;
  const flushing = editor.flush(uri).then(() => {completed = true;});
  await until(() => messages('flush').length === 1);
  const requestId = messages('flush')[0].requestId;
  await panel.send({type: 'flushed', requestId: 'unrelated', ok: true});
  await sleep(10);
  assert.deepEqual(store.flushes, []); assert.equal(completed, false);
  await panel.send({type: 'flushed', requestId, ok: true});
  await until(() => store.flushes.length === 1);
  assert.deepEqual(store.flushes, [uri.fsPath]); assert.equal(completed, false);
  disk.resolve(); await flushing;
  assert.equal(completed, true);
});

test('a dirty client save failure rejects import flush without proceeding to the store', async t => {
  const {editor, store, panel, uri, messages} = await setup(t);
  const flushing = editor.flush(uri), rejected = assert.rejects(flushing, /Resolve the unsaved PDF choice/);
  await until(() => messages('flush').length === 1);
  await panel.send({type: 'flushed', requestId: messages('flush')[0].requestId, ok: false, error: 'Resolve the unsaved PDF choice'});
  await rejected; assert.deepEqual(store.flushes, []);
});

test('a store flush failure prevents successful import even when the client reports saved', async t => {
  const {editor, store, panel, uri, messages} = await setup(t);
  store.onFlush = async () => {throw new Error('The last PDF write failed');};
  const rejected = assert.rejects(editor.flush(uri), /last PDF write failed/);
  await until(() => messages('flush').length === 1);
  await panel.send({type: 'flushed', requestId: messages('flush')[0].requestId, ok: true});
  await rejected; assert.deepEqual(store.flushes, [uri.fsPath]);
});

test('flush without an open ready client still checks the store', async t => {
  const {editor, store, panel, uri, messages} = await setup(t, {ready: false});
  await editor.flush(uri);
  assert.deepEqual(store.flushes, [uri.fsPath]); assert.deepEqual(messages('flush'), []);
  panel.dispose(); await editor.flush(uri);
  assert.deepEqual(store.flushes, [uri.fsPath, uri.fsPath]);
});

test('closing the panel rejects its pending flush instead of importing unsaved choices', async t => {
  const {editor, store, panel, uri, messages} = await setup(t);
  const rejected = assert.rejects(editor.flush(uri), /PDF view closed before saving finished/);
  await until(() => messages('flush').length === 1);
  panel.dispose(); await rejected;
  assert.deepEqual(store.flushes, []);
});

test('failed delivery of a flush request rejects immediately and does not import', async t => {
  const {editor, store, panel, uri} = await setup(t);
  panel.sendResult = false;
  await assert.rejects(editor.flush(uri), /PDF view is unavailable/);
  assert.deepEqual(store.flushes, []);
});

test('own save watcher events cannot replace the client state or reset existing decisions', async t => {
  const {editor, store, panel, uri, messages, choice} = await setup(t);
  const write = deferred();
  store.onSave = () => write.promise;
  const saving = panel.send(choice());
  await until(() => store.saves.length === 1);
  editor.pdfChanged(uri); await sleep(130);
  assert.equal(store.loads.length, 1, 'Do not reload in the middle of a save');
  store.state = snapshot(B, {'change-0': 'accepted', 'change-1': 'ignored'});
  write.resolve(store.state); await saving;
  editor.pdfChanged(uri); await sleep(150);
  assert.deepEqual(store.knownHashes, [undefined, B], 'A late watcher event checks the saved hash');
  assert.equal(messages('pdfState').length, 1, 'An own-save hash must not repaint or replace the client queue');
  store.state = snapshot(C, {'change-0': 'ignored', 'change-1': 'ignored'});
  editor.pdfChanged(uri); await until(() => messages('pdfState').length === 2);
  assert.equal(messages('pdfState')[1].pdfHash, C);
});

test('a load begun before a completed save cannot overwrite the new acknowledged state', async t => {
  const {editor, store, panel, uri, messages, choice} = await setup(t);
  const loading = deferred(), oldSnapshot = store.state;
  store.onLoad = () => loading.promise;
  editor.pdfChanged(uri);
  await until(() => store.loads.length === 2);
  await panel.send(choice());
  assert.equal(messages('pdfSaved')[0].pdfHash, B);
  loading.resolve(oldSnapshot); await sleep(20);
  assert.equal(messages('pdfState').length, 1, 'A stale load must not resend the pre-save bytes');
  await panel.send(choice({sequence: 2, decision: 'ignored'}));
  assert.equal(messages('pdfSaved').length, 2, 'The next choice must use the new acknowledged hash');
});

test('a second external change during a pending watcher read is checked after it settles', async t => {
  const {editor, store, uri, messages} = await setup(t);
  const loading = deferred();
  store.onLoad = () => loading.promise;
  editor.pdfChanged(uri);
  await until(() => store.loads.length === 2);
  store.state = snapshot(C);
  editor.pdfChanged(uri); await sleep(140);
  delete store.onLoad;
  loading.resolve(snapshot(A));
  await until(() => messages('pdfState').length === 2);
  assert.equal(messages('pdfState')[1].pdfHash, C);
});

test('dispose suppresses late load responses and cancels scheduled watcher reloads', async t => {
  const {editor, store, panel, uri, messages} = await setup(t, {ready: false});
  const loading = deferred(); store.onLoad = () => loading.promise;
  const ready = panel.send({type: 'ready'});
  await until(() => store.loads.length === 1);
  editor.pdfChanged(uri); panel.dispose();
  loading.resolve(store.state); await ready; await sleep(130);
  assert.equal(messages('pdfState').length, 0);
  assert.equal(store.loads.length, 1);
});

test('only local RR PDFs inside the real workspace and outside Git metadata can be opened', async t => {
  const {editor, store, workspace, folder} = await setup(t);
  const before = store.loads.length;
  await assert.rejects(editor.openCustomDocument(Uri.file(path.join(workspace, 'plain.pdf'))), /local workspace/);
  await assert.rejects(editor.openCustomDocument(new Uri('https://example.com/sample.rr.pdf')), /local workspace/);
  const outside = path.join(folder, 'outside'); fs.mkdirSync(outside);
  await assert.rejects(editor.openCustomDocument(Uri.file(path.join(outside, 'sample.rr.pdf'))), /local workspace/);
  const metadata = path.join(workspace, '.git'); fs.mkdirSync(metadata);
  await assert.rejects(editor.openCustomDocument(Uri.file(path.join(metadata, 'sample.rr.pdf'))), /outside Git metadata/);
  current.claimEveryPath = true;
  await assert.rejects(editor.openCustomDocument(Uri.file(path.join(outside, 'sample.rr.pdf'))), /remain inside the workspace/);
  assert.equal(store.loads.length, before);
});

test('a failed stale load cannot hide a successful save behind an obsolete PDF error', async t => {
  const {editor, store, panel, uri, messages, choice} = await setup(t);
  const loading = deferred(); store.onLoad = () => loading.promise;
  editor.pdfChanged(uri); await until(() => store.loads.length === 2);
  await panel.send(choice());
  loading.reject(new Error('Obsolete load failed')); await sleep(20);
  assert.equal(messages('pdfSaved')[0].pdfHash, B);
  assert.deepEqual(messages('pdfError'), []);
  await panel.send(choice({sequence: 2, decision: 'ignored'}));
  assert.equal(messages('pdfSaved').length, 2);
});

test('a rejected webview delivery also aborts flush without reading stale disk choices', async t => {
  const {editor, store, panel, uri} = await setup(t);
  panel.webview.postMessage = async () => {throw new Error('Webview disconnected');};
  await assert.rejects(editor.flush(uri), /Webview disconnected/);
  assert.deepEqual(store.flushes, []);
});
