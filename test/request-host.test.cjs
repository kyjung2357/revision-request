'use strict';
// Source-only ReviewService integration: tsx transpiles in memory, with a small
// VS Code API double and real disposable files. No extension bundle is built.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const syncFs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const Module = require('node:module');
const {test, before} = require('node:test');
const root = path.resolve(__dirname, '..');
let scratch;
const documents = new Map();
const notebookDocuments = [];
const notebookNavigations = [];
const sourceWrites = [];
const sourceNavigations = [];
const pdfCommands = [];
const settings = new Map([['autoDeleteCompleted', false], ['skipCompletedDeleteConfirmation', false]]);
let sourceFault;
class Uri {
  constructor(filePath) { this.fsPath = path.resolve(filePath); this.path = this.fsPath.replaceAll('\\', '/'); this.scheme = 'file'; }
  toString() { return pathToFileURL(this.fsPath).href; }
  static file(filePath) { return new Uri(filePath); }
  static parse(value) { return new Uri(require('node:url').fileURLToPath(value)); }
  static joinPath(uri, ...parts) { return new Uri(path.join(uri.fsPath, ...parts)); }
}
const vscode = {
  RelativePattern: class {constructor(base, pattern) {this.base = base; this.pattern = pattern;}},
  Uri, ViewColumn: {Active: -1, Beside: -2, Nine: 9}, TextEditorRevealType: {InCenter: 1},
  RelativePattern: class {constructor(base, pattern) {this.base = base; this.pattern = pattern;}},
  Position: class {constructor(line, character) {this.line = line; this.character = character;}},
  Range: class {constructor(start, end) {this.start = start; this.end = end;}},
  ConfigurationTarget: {Global: 1, Workspace: 2, WorkspaceFolder: 3},
  EventEmitter: class {
    listeners = new Set();
    event = listener => {this.listeners.add(listener); return {dispose: () => this.listeners.delete(listener)};};
    fire(value) {for (const listener of this.listeners) listener(value);}
    dispose() {this.listeners.clear();}
  },
  TabInputText: class {},
  TabInputWebview: class {constructor(viewType){this.viewType=viewType;}},
  workspace: {
    isTrusted: true,
    findFiles: async () => [],
    get workspaceFolders() { return scratch ? [{uri: Uri.file(scratch), name: 'request-test'}] : []; },
    get textDocuments() { return [...documents.values()]; },
    get notebookDocuments() { return notebookDocuments; },
    async openNotebookDocument(uri) {
      let document = notebookDocuments.find(document => document.uri.toString() === uri.toString());
      if (!document) {document = {uri, isDirty: false}; notebookDocuments.push(document);}
      return document;
    },
    getWorkspaceFolder(uri) { return scratch && !path.relative(scratch, uri.fsPath).startsWith('..') ? {uri: Uri.file(scratch), name: 'request-test'} : undefined; },
    getConfiguration() { return {
      get: (key, fallback) => settings.has(key) ? settings.get(key) : fallback,
      inspect: key => ({globalValue: settings.get(key)}),
      update: async (key, value) => {settings.set(key, value);}
    }; },
    async openTextDocument(uri) {
      if (!documents.has(uri.toString())) documents.set(uri.toString(), {
        uri, isDirty: false, isClosed: false, languageId: /\.(tex|ltx|latex)$/i.test(uri.fsPath) ? 'latex' : 'plaintext',
        getText() {return this.staleText ?? syncFs.readFileSync(uri.fsPath, 'utf8').replace(/^\uFEFF/, '');},
        get lineCount() {return this.getText().split(/\r\n|\r|\n/).length;}
      });
      return documents.get(uri.toString());
    },
    fs: {
      readFile: uri => fs.readFile(uri.fsPath),
      async writeFile(uri, bytes) {
        const isSource = !uri.fsPath.endsWith('.rr');
        if (isSource) {
          if (sourceFault?.path === uri.fsPath && sourceFault.when === 'before') {sourceFault = undefined; throw new Error('Injected source failure before write');}
          sourceWrites.push(uri.fsPath);
        }
        await fs.writeFile(uri.fsPath, bytes);
        if (isSource && sourceFault?.path === uri.fsPath && sourceFault.when === 'after') {sourceFault = undefined; throw new Error('Injected source failure after write');}
      },
      delete: uri => fs.unlink(uri.fsPath)
    }
  },
  commands: {async executeCommand(command, ...args) {pdfCommands.push({command, args});}},
  window: {tabGroups: {all: [], close: async () => true}, showWarningMessage: (_message, _options, action) => action === 'Build PDF' ? action : undefined,
    async showNotebookDocument(document, options) {
      const editor = {notebook: document, options}; notebookNavigations.push(editor); return editor;
    },
    async showTextDocument(document, options) {
      const navigation = {document, options}; sourceNavigations.push(navigation);
      const editor = {document, viewColumn: options.viewColumn === -1 ? 2 : options.viewColumn, selection: options.selection, revealRange: (range, type) => {navigation.reveal = {range, type};}};
      if (!options.preserveFocus) vscode.window.activeTextEditor = editor;
      return editor;
    }
  },
};
const load = Module._load;
Module._load = function(name, parent, main) { return name === 'vscode' ? vscode : load.call(this, name, parent, main); };
require('tsx/cjs');
const {ReviewService} = require('../src/extension.ts');
const {McpHost} = require('../src/mcpHost.ts');
const {findDirtyFile, findRevisionRequests} = require('../src/workspaceFiles.ts');
Module._load = load;
function context() {
  const values = new Map();
  return {extensionUri: Uri.file(root), globalStorageUri: Uri.file(path.join(scratch, '.codex-storage')), workspaceState: {get: (key, fallback) => values.has(key) ? structuredClone(values.get(key)) : fallback,
    update: async (key, value) => {if (value === undefined) values.delete(key); else values.set(key, structuredClone(value));},
    keys: () => [...values.keys()]}};
}
function service(state = context(), requestFault = {remaining: 0, when: 'before'}, pdfTools) {
  return {state, requestFault, api: new ReviewService(state, async (uri, bytes) => {
    if (requestFault.remaining > 0 && requestFault.when === 'before') {requestFault.remaining--; throw new Error('Injected RR failure before write');}
    const previous = requestFault.lagMilliseconds ? await fs.readFile(uri.fsPath, 'utf8') : undefined;
    await fs.writeFile(uri.fsPath, bytes);
    if (requestFault.remaining > 0 && requestFault.when === 'after') {
      if (requestFault.lagMilliseconds) {
        const document = documents.get(uri.toString());
        document.staleText = previous.replace(/^\uFEFF/, '');
        setTimeout(() => {delete document.staleText;}, requestFault.lagMilliseconds);
      }
      requestFault.remaining--; throw new Error('Injected RR failure after write');
    }
  }, pdfTools)};
}
let serial = 0;
async function fixture(beforeText = 'one\ncontext\nthree\n', entries = [{line: 1, before: 'one', after: 'ONE', status: 'pending'}, {line: 3, before: 'three', after: 'THREE', status: 'pending'}], withTime = true, extension = 'txt') {
  const folder = 'case-' + (++serial);
  await fs.mkdir(path.join(scratch, folder));
  const relative = folder + '/source.' + extension;
  const target = Uri.file(path.join(scratch, relative));
  const request = Uri.file(target.fsPath + '.rr');
  const value = {path: relative, ...(withTime ? {time: '2026-11-10T00:00:00Z'} : {}), request: entries};
  await fs.writeFile(target.fsPath, beforeText);
  await fs.writeFile(request.fsPath, JSON.stringify(value, null, 2) + '\n');
  return {request, target, relative, before: beforeText};
}
const read = uri => fs.readFile(uri.fsPath, 'utf8');
const statuses = async item => JSON.parse(await read(item.request)).request.map(entry => entry.status);
const journals = state => state.workspaceState.keys().filter(key => key.endsWith('.transaction'));
async function ready(api, item) {const state = await api.getState(item.request); assert.equal(state.error, undefined, state.error); assert.equal(state.verified, true, state.verificationIssue); return state;}
before(async () => {
  assert.match(await fs.readFile(path.join(root, '.gitignore'), 'utf8'), /(^|\n)\.codex-\*\//);
  await fs.mkdir(path.join(root, '.codex-test'), {recursive: true});
  scratch = await fs.mkdtemp(path.join(root, '.codex-test', 'request-host-'));
  console.log('Source-host fixtures: ' + scratch);
});
test('Statuses persist, revisions change, and opening never writes original', async () => {
  const item = await fixture(); const {api} = service(); const initialWrites = sourceWrites.length;
  let state = await ready(api, item); assert.equal(sourceWrites.length, initialWrites); assert.deepEqual(await statuses(item), ['pending', 'pending']);
  const initialRevision = state.revision;
  await api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision);
  assert.equal(await read(item.target), 'ONE\ncontext\nthree\n'); assert.deepEqual(await statuses(item), ['accepted', 'pending']);
  state = await ready(api, item); assert.notEqual(state.revision, initialRevision);
  await assert.rejects(api.decide(item.request, item.relative, state.files[0].hunks[1].id, 'ignored', initialRevision), /request changed/i);
  await api.decide(item.request, item.relative, state.files[0].hunks[1].id, 'ignored', state.revision);
  state = await ready(api, item); assert.equal(state.closed, true); assert.deepEqual(await statuses(item), ['accepted', 'ignored']);
  await api.undo(item.request, item.relative, state.files[0].hunks[0].id, state.revision);
  assert.equal(await read(item.target), item.before); assert.deepEqual(await statuses(item), ['pending', 'ignored']);
});
test('Clean rebuilds portable pending positions from accepted blocks and saved manual edits without writing the target', async () => {
  const item = await fixture('\uFEFFone\r\ntwo\r\nmiddle value\r\nuntouched\r\nstay\r\nlast', [
    {line: 6, before: 'last', after: 'LAST', status: 'pending', reason: 'end', extra: [3]},
    {line: 1, before: 'one\ntwo', after: null, status: 'pending'},
    {line: 5, before: 'stay', after: 'other', status: 'pending'},
    {line: 4, before: null, after: 'new1\nnew2', status: 'pending'},
    {line: 3, before: 'value', after: 'replacement', status: 'pending', reason: 'compact'}
  ]);
  const raw = JSON.parse(await read(item.request));
  raw.extra = {edition: 2};
  await fs.writeFile(item.request.fsPath, '\uFEFF' + JSON.stringify(raw, null, 2).replace(/\n/g, '\r\n') + '\r\n');
  const {api, state: storage} = service();
  for (const [index, decision] of [[1, 'accepted'], [2, 'ignored'], [3, 'accepted']]) {
    const state = await ready(api, item), hunk = state.files[0].hunks.find(h => h.entryIndex === index);
    await api.decide(item.request, item.relative, hunk.id, decision, state.revision);
  }
  const manual = '\uFEFFmiddle value\r\nnew1\r\nnew2\r\nextra\r\nuntouched\r\nstay\r\nlast';
  await fs.writeFile(item.target.fsPath, manual);
  const state = await ready(api, item), writes = sourceWrites.length;
  await api.cleanRequest(item.request, item.relative, state.revision);
  const text = await read(item.request);
  assert.ok(text.startsWith('\uFEFF') && !/[^\r]\n/.test(text));
  assert.deepEqual(JSON.parse(text.slice(1)), {...raw, request: [
    {...raw.request[0], line: 7}, {...raw.request[4], line: 1}
  ]});
  assert.equal(await read(item.target), manual);
  assert.equal(sourceWrites.length, writes);
  const cleaned = await ready(service(storage).api, item);
  assert.notEqual(cleaned.revision, state.revision);
  assert.deepEqual(cleaned.files[0].hunks.map(h => [h.oldStart, h.decision]), [[1, 'pending'], [7, 'pending']]);
  await assert.rejects(api.undoFile(item.request, item.relative, state.revision), /changed/i);
  const cold = service().api;
  const reopened = await ready(cold, item);
  await cold.decide(item.request, item.relative, undefined, 'accepted', reopened.revision);
  assert.equal(await read(item.target), manual.replace('value', 'replacement').replace('last', 'LAST'));
  await cold.undoFile(item.request, item.relative, (await ready(cold, item)).revision);
  assert.equal(await read(item.target), manual, 'Undo cannot resurrect decisions removed by Clean');
});

test('Clean distinguishes insertions before and after an accepted insertion at the same anchor', async () => {
  const item = await fixture('base\n', ['first', 'kept', 'third'].map(after =>
    ({line: 1, before: null, after, status: 'pending'})));
  const {api, state: storage} = service();
  const first = await ready(api, item);
  await api.decide(item.request, item.relative, first.files[0].hunks[1].id, 'accepted', first.revision);
  const accepted = await ready(api, item);
  await api.editPending(item.request, item.relative, accepted.files[0].hunks[2].id, 'edited third', accepted.revision);
  await api.cleanRequest(item.request, item.relative, (await ready(api, item)).revision);
  assert.equal(await read(item.target), 'kept\nbase\n');
  const refreshed = await ready(service(storage).api, item);
  assert.deepEqual(refreshed.files[0].hunks.map(h => h.editedInReview), [undefined, true]);
  const cold = service().api;
  const reopened = await ready(cold, item);
  assert.deepEqual(reopened.files[0].hunks.map(h => h.oldStart), [1, 2]);
  await cold.decide(item.request, item.relative, undefined, 'accepted', reopened.revision);
  assert.equal(await read(item.target), 'first\nkept\nedited third\nbase\n');
});

test('Clean retains an empty .rr after all decisions and invalidates the old completion prompt', async () => {
  const item = await fixture(), {api} = service();
  let state = await ready(api, item);
  await api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision);
  state = await ready(api, item);
  const {completionPrompt} = await api.decide(item.request, item.relative, state.files[0].hunks[1].id, 'ignored', state.revision);
  const before = JSON.parse(await read(item.request)), writes = sourceWrites.length;
  await api.cleanRequest(item.request, item.relative, (await ready(api, item)).revision);
  await assert.rejects(api.resolveCompletion(item.request, completionPrompt.completionId, completionPrompt.revision, true, false));
  assert.deepEqual(JSON.parse(await read(item.request)), {...before, request: []});
  assert.equal((await ready(service().api, item)).files[0].hunks.length, 0);
  assert.equal(await read(item.target), 'ONE\ncontext\nthree\n');
  assert.equal(sourceWrites.length, writes);
});

test('Clean skips pending-only requests and refuses stale, wrong-target, dirty, untrusted and conflicting changes', async () => {
  const item = await fixture(), {api, state: storage, requestFault} = service();
  const first = await ready(api, item), writes = sourceWrites.length;
  const run = (state, file = item.relative) => api.cleanRequest(item.request, file, state.revision);
  requestFault.remaining = 1;
  await run(first);
  assert.equal(requestFault.remaining, 1, 'No request write when there are no reviewed entries');
  requestFault.remaining = 0;
  await api.decide(item.request, item.relative, first.files[0].hunks[0].id, 'ignored', first.revision);
  const state = await ready(api, item), text = await read(item.request);
  await assert.rejects(run(first), /changed/i);
  await assert.rejects(run(state, 'other.txt'));
  for (const uri of [item.request, item.target]) {
    const document = await vscode.workspace.openTextDocument(uri);
    document.isDirty = true;
    try { await assert.rejects(run(state), /save|unsaved|dirty|verified/i); }
    finally { document.isDirty = false; }
  }
  vscode.workspace.isTrusted = false;
  try { await assert.rejects(run(state), /trust/i); }
  finally { vscode.workspace.isTrusted = true; }
  const manual = 'one\ncontext\noverlapping edit\n';
  await fs.writeFile(item.target.fsPath, manual);
  const conflict = await ready(api, item);
  assert.ok(conflict.files[0].hunks[1].conflict);
  await assert.rejects(run(conflict));
  assert.equal(await read(item.request), text);
  assert.equal(await read(item.target), manual);
  assert.equal(sourceWrites.length, writes);
  assert.deepEqual(journals(storage), []);
});

test('Clean recovers interrupted request writes on either side of the commit without replaying the source', async () => {
  const item = await fixture(), {api, state: storage, requestFault} = service();
  const first = await ready(api, item);
  await api.decide(item.request, item.relative, first.files[0].hunks[0].id, 'accepted', first.revision);
  const state = await ready(api, item), text = await read(item.request), writes = sourceWrites.length;
  requestFault.remaining = 1;
  await assert.rejects(api.cleanRequest(item.request, item.relative, state.revision), /Injected RR/);
  assert.equal(await read(item.request), text);
  requestFault.when = 'after';
  requestFault.remaining = 1;
  await api.cleanRequest(item.request, item.relative, (await ready(api, item)).revision);
  assert.deepEqual(await statuses(item), ['pending']);
  assert.equal((await ready(service(storage).api, item)).files[0].hunks[0].oldStart, 3);
  assert.equal(await read(item.target), 'ONE\ncontext\nthree\n');
  assert.equal(sourceWrites.length, writes);
  assert.deepEqual(journals(storage), []);
});

test('Clean reopens a Git-backed request against the current source after accepted blocks', async () => {
  const {requestFingerprint} = require('../src/core.ts');
  const item = await fixture(), {api, state: storage} = service();
  // Use the same creation metadata as rememberGitOriginal without invoking Git.
  const raw = await api.readRequest(item.request);
  await storage.workspaceState.update(api.gitOriginalKey(item.request, raw.generation), {
    path: item.relative, hash: requestFingerprint(item.before), commit: 'a'.repeat(40)
  });
  const first = await ready(api, item);
  await api.decide(item.request, item.relative, first.files[0].hunks[0].id, 'accepted', first.revision);
  await api.cleanRequest(item.request, item.relative, (await ready(api, item)).revision);
  const restart = service(storage).api;
  const state = await ready(restart, item);
  assert.deepEqual(state.files[0].hunks.map(h => h.decision), ['pending']);
  await restart.decide(item.request, item.relative, undefined, 'accepted', state.revision);
  assert.equal(await read(item.target), 'ONE\ncontext\nTHREE\n');
});

test('Preview replace commits only pending after tokens once and keeps compact context and prior decisions', async () => {
  const item = await fixture('\uFEFFone\r\nskip\r\n\u{1F600} key old\r\nend key\r\ngone\r\n', [
    {line: 6, before: null, after: 'key\nkey', status: 'pending'},
    {line: 1, before: 'one', after: 'key', status: 'pending'},
    {line: 5, before: 'gone', after: null, status: 'pending'},
    {line: 3, before: 'old\nend', after: 'key\nkey', status: 'pending', extra: 2, reason: 'key'},
    {line: 2, before: 'skip', after: 'key', status: 'pending'}
  ], true, 'tex');
  await fs.writeFile(item.request.fsPath, '\uFEFF' + (await read(item.request)).replace(/\n/g, '\r\n'));
  const {api, state: storage} = service();
  for (const [index, decision] of [[0, 'accepted'], [1, 'ignored']]) {
    const state = await ready(api, item);
    await api.decide(item.request, item.relative, state.files[0].hunks[index].id, decision, state.revision);
  }
  const state = await ready(api, item), hunks = state.files[0].hunks;
  assert.deepEqual(hunks.map(h => h.proposalRange), [undefined, undefined, {start: 7, end: 14}, undefined, {start: 0, end: 7}]);
  const raw = await read(item.request), source = await read(item.target), writes = sourceWrites.length;
  const write = api.writeRequest.bind(api);
  let saves = 0;
  api.writeRequest = (...args) => { saves++; return write(...args); };
  const compact = {hunkId: hunks[2].id, draft: '\u{1F600} key $1\n\\beta key'};
  const inserted = {hunkId: hunks[4].id, draft: 'key\n$1'};
  const replace = edits => api.replacePending(item.request, item.relative, state.revision, edits);
  for (const invalid of [0, 1, 3]) {
    await assert.rejects(replace([inserted, {hunkId: hunks[invalid].id, draft: 'bad'}]), /pending/);
  }
  await assert.rejects(replace([inserted, {...compact, draft: 'bad key'}]), /surrounding original/);
  await assert.rejects(replace([inserted, {...compact, draft: '\u{1F600} key bad'}]), /surrounding original/);
  assert.equal(saves, 0);
  await replace([compact, inserted]);
  assert.equal(saves, 1);
  assert.equal(await read(item.request), raw.replace('"key\\nkey"', () => JSON.stringify('key\n$1'))
    .replace('"key\\nkey"', () => JSON.stringify('$1\n\\beta')));
  assert.equal(await read(item.target), source);
  assert.equal(sourceWrites.length, writes);
  await assert.rejects(replace([compact]), /request changed/i);
  const restart = service(storage).api;
  const updated = await ready(restart, item);
  assert.deepEqual(updated.files[0].hunks.map(h => h.editedInReview), [undefined, undefined, true, undefined, true]);
  assert.deepEqual(updated.files[0].hunks[2].proposalRange, {start: 7, end: 15});
  await restart.undo(item.request, item.relative, hunks[0].id, updated.revision);
  assert.equal(await read(item.target), item.before);
});

test('Preview replace drops only restored proposals and follows surviving IDs across source edits', async () => {
  const item = await fixture('one\ncontext\nthree\nend', [
    {line: 4, before: 'end', after: 'END', status: 'pending'},
    {line: 5, before: null, after: 'tail', status: 'pending'},
    {line: 1, before: 'one', after: 'ONE', status: 'pending'},
    {line: 3, before: 'three', after: 'THREE', status: 'pending'}
  ]);
  const {api} = service();
  await ready(api, item);
  const manual = 'preface\n' + item.before;
  await fs.writeFile(item.target.fsPath, manual);
  const state = await ready(api, item), [one, three, end, tail] = state.files[0].hunks;
  assert.deepEqual(tail.proposalRange, {start: 0, end: 4});
  await api.replacePending(item.request, item.relative, state.revision, [
    {hunkId: one.id, draft: 'one'}, {hunkId: tail.id, draft: 'new'}, {hunkId: end.id, draft: 'end'}
  ]);
  const updated = await ready(api, item);
  assert.deepEqual(updated.files[0].hunks.map(h => [h.oldStart, h.draftAfter, h.editedInReview]),
    [[4, 'THREE', undefined], [6, 'new', true]]);
  assert.equal(updated.files[0].hunks[0].id, three.id);
  assert.equal(await read(item.target), manual);
  await api.decide(item.request, item.relative, undefined, 'accepted', updated.revision);
  assert.equal(await read(item.target), 'preface\none\ncontext\nTHREE\nend\nnew');
});

test('Preview replace rejects stale, conflicting, malformed and untrusted batches without partial writes', async () => {
  const item = await fixture(), {api, requestFault, state: storage} = service();
  const state = await ready(api, item), [first, last] = state.files[0].hunks;
  const edits = [{hunkId: first.id, draft: 'good'}, {hunkId: last.id, draft: 'also good'}];
  const raw = await read(item.request), writes = sourceWrites.length;
  const run = (batch = edits, revision = state.revision) => api.replacePending(item.request, item.relative, revision, batch);
  await assert.rejects(run([edits[0], edits[0]]), /distinct pending/);
  await assert.rejects(run([edits[0], {...edits[1], draft: '\uD800'}]), /Unicode/);
  await assert.rejects(run([edits[0], {...edits[1], status: 'accepted'}]), /Invalid/);
  await assert.rejects(run([edits[0], {...edits[1], hunkId: 'unknown'}]), /distinct pending/);
  vscode.workspace.isTrusted = false;
  try { await assert.rejects(run(), /Trust/); } finally { vscode.workspace.isTrusted = true; }
  requestFault.remaining = 1;
  await assert.rejects(run(), /Injected RR/);
  await fs.writeFile(item.target.fsPath, 'one\ncontext\nmanual\n');
  await assert.rejects(run(), /request changed/i);
  const changed = await ready(api, item);
  assert.ok(changed.files[0].hunks[1].conflict);
  assert.equal(changed.files[0].hunks[1].proposalRange, undefined);
  await assert.rejects(run(edits, changed.revision));
  assert.deepEqual(journals(storage), []);
  assert.equal(await read(item.request), raw);
  assert.equal(sourceWrites.length, writes);
});

test('Preview replace never offers raw notebook JSON as proposal text', async () => {
  const before = '{"nbformat":4,"nbformat_minor":5,"metadata":{},"cells":[]}';
  const item = await fixture(before, [{line: 1, before: '"nbformat_minor":5', after: '"nbformat_minor":4', status: 'pending'}], true, 'ipynb');
  const {api} = service(), state = await ready(api, item), hunk = state.files[0].hunks[0];
  assert.equal(hunk.proposalRange, undefined);
  await assert.rejects(api.replacePending(item.request, item.relative, state.revision, [{hunkId: hunk.id, draft: before}]), /text proposal/);
});

test('missing creation time is added once from file creation without modifying original', async () => {
  const item = await fixture(undefined, undefined, false); const {api} = service(); const count = sourceWrites.length;
  await ready(api, item); const created = JSON.parse(await read(item.request)).time; assert.ok(Number.isFinite(Date.parse(created)));
  const raw = await read(item.request); await ready(api, item); assert.equal(await read(item.request), raw); assert.equal(sourceWrites.length, count);
});
test('accepted deletion baseline survives restart and a different pending entry edit', async () => {
  const item = await fixture('remove\ncontext\nold\n', [{line: 1, before: 'remove', after: null, status: 'pending'}, {line: 3, before: 'old', after: 'new', status: 'pending'}]);
  const first = service(); let state = await ready(first.api, item);
  await first.api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision);
  const restarted = service(first.state); state = await ready(restarted.api, item);
  const pending = state.files[0].hunks.find(hunk => hunk.decision === 'pending');
  await restarted.api.editPending(item.request, item.relative, pending.id, 'edited', state.revision);
  state = await ready(service(first.state).api, item); assert.equal(await read(item.target), 'context\nold\n');
  assert.deepEqual(await statuses(item), ['accepted', 'pending']); assert.equal(state.files[0].hunks.find(hunk => hunk.decision === 'pending').after, 'edited\n');
  await restarted.api.undo(item.request, item.relative, state.files[0].hunks[0].id, state.revision); assert.equal(await read(item.target), item.before);
});
test('source failure before write keeps both files and clears a wholly uncommitted journal', async () => {
  const item = await fixture(); const {api, state: contextState} = service(); const state = await ready(api, item); const raw = await read(item.request);
  sourceFault = {path: item.target.fsPath, when: 'before'};
  await assert.rejects(api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision), /Injected source failure/);
  assert.equal(await read(item.request), raw); assert.equal(await read(item.target), item.before); assert.equal(journals(contextState).length, 0);
});
test('source write that commits then rejects reconciles status without replaying source', async () => {
  const item = await fixture(); const {api} = service(); const state = await ready(api, item); const count = sourceWrites.length;
  sourceFault = {path: item.target.fsPath, when: 'after'};
  await api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision);
  assert.equal(sourceWrites.length, count + 1); assert.deepEqual(await statuses(item), ['accepted', 'pending']); await ready(api, item);
});
test('RR failure after source commit survives restart; preview repairs only RR metadata', async () => {
  const item = await fixture(); const first = service(); const state = await ready(first.api, item);
  first.requestFault.remaining = Infinity; const count = sourceWrites.length;
  await assert.rejects(first.api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision), /Injected RR failure/);
  assert.equal(await read(item.target), 'ONE\ncontext\nthree\n'); assert.deepEqual(await statuses(item), ['pending', 'pending']); assert.equal(journals(first.state).length, 1);
  await ready(service(first.state).api, item);
  assert.equal(sourceWrites.length, count + 1, 'Restart/open must not replay or roll back the original write');
  assert.deepEqual(await statuses(item), ['accepted', 'pending']); assert.equal(journals(first.state).length, 0);
});
test('RR write that commits then rejects waits for a lagging clean model before reporting actual status', async () => {
  const item = await fixture(); const created = service(); const state = await ready(created.api, item);
  created.requestFault.remaining = 1; created.requestFault.when = 'after'; created.requestFault.lagMilliseconds = 100;
  await created.api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'ignored', state.revision);
  assert.deepEqual(await statuses(item), ['ignored', 'pending']); assert.equal(await read(item.target), item.before); assert.equal(journals(created.state).length, 0);
});
test('recovery refuses an externally changed source and never overwrites it', async () => {
  const item = await fixture(); const created = service(); const state = await ready(created.api, item);
  created.requestFault.remaining = Infinity;
  await assert.rejects(created.api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision));
  await fs.writeFile(item.target.fsPath, 'USER EDIT\n'); const count = sourceWrites.length;
  const after = await service(created.state).api.getState(item.request);
  assert.equal(after.verified, false); assert.ok(after.error); assert.equal(await read(item.target), 'USER EDIT\n'); assert.equal(sourceWrites.length, count); assert.equal(journals(created.state).length, 1);
});
test('closed unresolved imports are summaries, not verified completion; valid accepted imports verify', async () => {
  const unresolved = await fixture('context\n', [{line: 1, before: 'deleted', after: 'missing-after', status: 'accepted'}]);
  const state = await service().api.getState(unresolved.request); assert.equal(state.closed, true); assert.equal(state.error, undefined); assert.equal(state.verified, false); assert.equal(state.files.length, 0);
  const deleted = await fixture('context\n', [{line: 1, before: 'deleted', after: null, status: 'accepted'}]);
  const unavailable = await service().api.getState(deleted.request);
  assert.equal(unavailable.closed, true); assert.equal(unavailable.verified, false); assert.equal(unavailable.files.length, 0);
  const valid = await fixture('new\n', [{line: 1, before: 'old', after: 'new', status: 'accepted'}]);
  const resolved = await ready(service().api, valid); assert.equal(resolved.closed, true); assert.equal(await read(valid.target), 'new\n');
});
test('external status tampering cannot make an unchanged source verified/complete', async () => {
  const item = await fixture(); const {api} = service(); await ready(api, item);
  const raw = JSON.parse(await read(item.request)); raw.request.forEach(entry => {entry.status = 'accepted';});
  await fs.writeFile(item.request.fsPath, JSON.stringify(raw)); const state = await api.getState(item.request);
  assert.equal(state.closed, true); assert.equal(state.verified, false); assert.ok(state.verificationIssue); assert.equal(state.files.length, 0, 'Tampered decisions cannot produce a verified comparison'); assert.equal(await read(item.target), item.before);
});

test('Ignore and Undo ignored persist status without a source write', async () => {
  const item = await fixture(); const {api} = service(); let state = await ready(api, item); const count = sourceWrites.length;
  await api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'ignored', state.revision);
  state = await ready(api, item); await api.undo(item.request, item.relative, state.files[0].hunks[0].id, state.revision);
  assert.deepEqual(await statuses(item), ['pending', 'pending']); assert.equal(sourceWrites.length, count); assert.equal(await read(item.target), item.before);
});

test('retained or failed deletion keeps baselines; successful manual deletion clears every identity cache', async () => {
  const item = await fixture(); const created = service(); let state = await ready(created.api, item);
  await created.api.editPending(item.request, item.relative, state.files[0].hunks[0].id, 'EDITED', state.revision);
  const retained = created.state.workspaceState.keys(); assert.ok(retained.filter(key => key.includes('.baseline.')).length >= 2);
  const originalDelete = vscode.workspace.fs.delete;
  vscode.workspace.fs.delete = async () => {throw new Error('Injected delete refusal');};
  try {await assert.rejects(created.api.deleteRequest(item.request), /delete refusal/);}
  finally {vscode.workspace.fs.delete = originalDelete;}
  assert.deepEqual(created.state.workspaceState.keys(), retained); assert.equal(await read(item.target), item.before);
  await created.api.deleteRequest(item.request);
  assert.deepEqual(created.state.workspaceState.keys(), []); assert.equal(await read(item.target), item.before);
});
test('manual deletion clears an interrupted journal without rolling back the already written original', async () => {
  const item = await fixture(); const created = service(); const state = await ready(created.api, item);
  created.requestFault.remaining = Infinity;
  await assert.rejects(created.api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision));
  assert.equal(journals(created.state).length, 1); const saved = await read(item.target); const count = sourceWrites.length;
  await created.api.deleteRequest(item.request);
  assert.deepEqual(created.state.workspaceState.keys(), []); assert.equal(await read(item.target), saved); assert.equal(sourceWrites.length, count);
});
test('automatic deletion clears caches even when its post-delete receipt update fails', async () => {
  const item = await fixture(); const created = service(); let state = await ready(created.api, item);
  created.api.setCompletionRecorder(async (_uri, cleanup) => {if (cleanup === 'deleted') throw new Error('Injected receipt failure');});
  settings.set('autoDeleteCompleted', true); settings.set('skipCompletedDeleteConfirmation', true);
  try {
    await created.api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'ignored', state.revision);
    state = await ready(created.api, item);
    await created.api.decide(item.request, item.relative, state.files[0].hunks[1].id, 'ignored', state.revision);
    await assert.rejects(fs.stat(item.request.fsPath), {code: 'ENOENT'});
    assert.deepEqual(created.state.workspaceState.keys(), []); assert.equal(await read(item.target), item.before);
  } finally {settings.set('autoDeleteCompleted', false); settings.set('skipCompletedDeleteConfirmation', false);}
});

for (const decision of ['accepted', 'ignored']) for (const deleteRequest of [false, true]) for (const rememberChoice of [false, true]) {
  test(`final individual ${decision} confirms ${deleteRequest ? 'deletion' : 'retention'} with remember=${rememberChoice}`, async () => {
    const item = await fixture('old\n', [{line: 1, before: 'old', after: 'new', status: 'pending'}]);
    const {api} = service(), receipts = [];
    api.setCompletionRecorder(async (_uri, cleanup) => {receipts.push(cleanup);});
    settings.set('autoDeleteCompleted', true);
    try {
      const state = await ready(api, item);
      const result = await api.decide(item.request, item.relative, state.files[0].hunks[0].id, decision, state.revision);
      const prompt = result.completionPrompt, completed = await ready(api, item);
      assert.ok(prompt.completionId); assert.equal(prompt.revision, completed.revision);
      assert.equal(prompt.requestName, path.basename(item.request.fsPath));
      assert.deepEqual(await statuses(item), [decision]); assert.deepEqual(receipts, ['retained']);
      const expected = decision === 'accepted' ? 'new\n' : 'old\n';
      assert.equal(await read(item.target), expected);
      const writes = sourceWrites.length;
      assert.deepEqual(await api.resolveCompletion(item.request, prompt.completionId, prompt.revision, deleteRequest, rememberChoice), {deleted: deleteRequest});
      if (deleteRequest) await assert.rejects(fs.stat(item.request.fsPath), {code: 'ENOENT'});
      else assert.deepEqual(await statuses(item), [decision]);
      assert.equal(await read(item.target), expected); assert.equal(sourceWrites.length, writes);
      assert.deepEqual(receipts, deleteRequest ? ['retained', 'deleted'] : ['retained']);
      assert.equal(settings.get('skipCompletedDeleteConfirmation'), rememberChoice);
      assert.equal(settings.get('autoDeleteCompleted'), rememberChoice ? deleteRequest : true);
    } finally {settings.set('autoDeleteCompleted', false); settings.set('skipCompletedDeleteConfirmation', false);}
  });
}

async function completedWithPdf(kind = 'file') {
  const item = await fixture('old\n', [{line:1, before:'old', after:'new', status:'pending'}], true, 'tex');
  const {api} = service();
  const pdf = Uri.file(item.request.fsPath + '.pdf');
  if (kind === 'file' || kind === 'large') await fs.writeFile(pdf.fsPath, '%PDF-companion');
  if (kind === 'large') await fs.truncate(pdf.fsPath, 50 * 1024 * 1024 + 1);
  if (kind === 'linked') {
    const other = path.join(path.dirname(pdf.fsPath), 'other.pdf');
    await fs.writeFile(other, '%PDF-linked');
    await fs.link(other, pdf.fsPath);
  }
  const state = await ready(api,item);
  const {completionPrompt: prompt} = await api.decide(item.request, item.relative, undefined, 'ignored', state.revision);
  const finish = (yes, deletePdf) => api.resolveCompletion(item.request, prompt.completionId, prompt.revision, yes, false, deletePdf);
  return {item, api, pdf, prompt, finish};
}

test('completion offers only an existing independent companion and cannot trash a later file or a hard link', async () => {
  for (const kind of ['absent', 'linked']) {
    const {item,pdf,prompt,finish} = await completedWithPdf(kind);
    assert.equal(prompt.pdfName, undefined);
    if (kind === 'absent') await fs.writeFile(pdf.fsPath, '%PDF-later');
    await assert.rejects(finish(true,true), /No review PDF was offered/);
    assert.deepEqual(await statuses(item), ['ignored']);
    await finish(true);
    assert.equal(await read(pdf), kind === 'absent' ? '%PDF-later' : '%PDF-linked');
  }
});

test('completion can offer a large companion without importing it', async () => {
  const {prompt, pdf, finish} = await completedWithPdf('large');
  assert.equal(prompt.pdfName, path.basename(pdf.fsPath));
  await finish(true,true);
  await assert.rejects(fs.stat(pdf.fsPath), {code:'ENOENT'});
});

test('only explicit Yes with deletePdf trashes the companion, never the original or its compiled PDF', async t => {
  const trash = [], original = vscode.workspace.fs.delete;
  t.mock.method(vscode.workspace.fs, 'delete', async (uri, options) => {
    assert.deepEqual(options, {recursive:false, useTrash:true});
    trash.push(uri.fsPath);
    await original(uri, options);
  });
  for (const [yes, deletePdf] of [[false,true], [true,undefined], [true,true]]) {
    const {item,api,pdf,prompt,finish} = await completedWithPdf();
    assert.equal(prompt.pdfName,'source.tex.rr.pdf');
    assert.deepEqual(Object.keys(prompt).sort(),['completionId','pdfName','requestName','revision']);
    const compiled = Uri.file(item.target.fsPath.replace(/\.tex$/, '.pdf'));
    await fs.writeFile(compiled.fsPath, '%PDF-original');
    const flushed = [];
    api.setPdfReviewFlush(async uri => {flushed.push(uri.fsPath);});
    await assert.rejects(finish(true, 'true'), /Invalid completed-request choice/);
    assert.deepEqual(await finish(yes,deletePdf),{deleted:yes});
    assert.deepEqual(flushed,yes && deletePdf ? [pdf.fsPath] : []);
    assert.deepEqual(trash.splice(0),yes ? [item.request.fsPath,...(deletePdf ? [pdf.fsPath] : [])] : []);
    if (!yes || !deletePdf) assert.equal(await read(pdf),'%PDF-companion');
    assert.equal(await read(compiled),'%PDF-original');
    assert.equal(await read(item.target),item.before);
  }
});

test('checked PDF cleanup rechecks pending saves, dirty editors, file replacement and request deletion failures', async t => {
  const {item,api,pdf,finish} = await completedWithPdf();
  api.setPdfReviewFlush(async () => {throw new Error('PDF save failed');});
  await assert.rejects(finish(true,true), /PDF save failed/);
  api.setPdfReviewFlush(async () => {});
  const dirty = await vscode.workspace.openTextDocument(pdf);
  dirty.isDirty = true;
  try {await assert.rejects(finish(true,true), /unsaved edits/);}
  finally {dirty.isDirty = false;}
  const refuse = t.mock.method(vscode.workspace.fs, 'delete', async () => {throw new Error('Cannot trash request');});
  await assert.rejects(finish(true,true), /Cannot trash request/);
  refuse.mock.restore();
  assert.equal(await read(pdf), '%PDF-companion');
  api.setPdfReviewFlush(async () => fs.writeFile(pdf.fsPath,'%PDF-replacement'));
  await assert.rejects(finish(true,true), /PDF changed/);
  assert.deepEqual(await statuses(item),['ignored']);
  await finish(true,false);
  assert.equal(await read(pdf),'%PDF-replacement');
});

test('a PDF replaced while trashing the request survives and triggers a partial cleanup warning', async t => {
  const {item,api,pdf,finish} = await completedWithPdf();
  const original = vscode.workspace.fs.delete, warnings = [], receipts = [];
  api.setCompletionRecorder(async (_uri, cleanup) => {receipts.push(cleanup);});
  t.mock.method(vscode.window, 'showWarningMessage', message => warnings.push(message));
  t.mock.method(vscode.workspace.fs, 'delete', async (uri, options) => {
    assert.equal(uri.fsPath,item.request.fsPath);
    await original(uri,options);
    await fs.writeFile(pdf.fsPath, '%PDF-new-version');
  });
  assert.deepEqual(await finish(true,true), {deleted:true});
  assert.deepEqual(receipts,['deleted']);
  assert.match(warnings[0], /review PDF could not be deleted/);
  assert.equal(await read(pdf),'%PDF-new-version');
});

test('individual completion waits for the last pending entry and Undo invalidates its prompt without prompting', async () => {
  const item = await fixture(), {api} = service(), receipts = [];
  api.setCompletionRecorder(async (_uri, cleanup) => {receipts.push(cleanup);});
  let state = await ready(api, item);
  assert.equal(await api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision), undefined);
  assert.deepEqual(receipts, []);
  state = await ready(api, item);
  const {completionPrompt: first} = await api.decide(item.request, item.relative, state.files[0].hunks[1].id, 'ignored', state.revision);
  state = await ready(api, item); await ready(api, item);
  assert.deepEqual(receipts, ['retained'], 'Reopening a completed request must not start completion again');
  assert.equal(await api.undo(item.request, item.relative, state.files[0].hunks[1].id, state.revision), undefined);
  await assert.rejects(api.resolveCompletion(item.request, first.completionId, first.revision, true, false), /no longer current|pending|changed/);
  state = await ready(api, item);
  const {completionPrompt: second} = await api.decide(item.request, item.relative, state.files[0].hunks[1].id, 'accepted', state.revision);
  assert.notEqual(second.completionId, first.completionId);
  await api.resolveCompletion(item.request, second.completionId, second.revision, false, false);
  assert.deepEqual(await statuses(item), ['accepted', 'accepted']);
});

for (const action of ['decide', 'editAndAccept']) for (const autoDelete of [false, true]) {
  test(`${action} final action respects skipped confirmation and autoDelete=${autoDelete}`, async () => {
    const item = await fixture('old\n', [{line: 1, before: 'old', after: 'new', status: 'pending'}]);
    const {api} = service(), state = await ready(api, item);
    settings.set('skipCompletedDeleteConfirmation', true); settings.set('autoDeleteCompleted', autoDelete);
    try {
      const result = action === 'decide'
        ? await api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision)
        : await api.editAndAccept(item.request, item.relative, state.files[0].hunks[0].id, 'edited', state.revision);
      assert.equal(result?.completionPrompt, undefined);
      if (autoDelete) await assert.rejects(fs.stat(item.request.fsPath), {code: 'ENOENT'});
      else assert.deepEqual(await statuses(item), ['accepted']);
      assert.equal(await read(item.target), action === 'decide' ? 'new\n' : 'edited\n');
    } finally {settings.set('autoDeleteCompleted', false); settings.set('skipCompletedDeleteConfirmation', false);}
  });
}

for (const autoDelete of [false, true]) test(`agent final decisions do not prompt and retain autoDelete=${autoDelete}`, async () => {
  const item = await fixture('old\n', [{line: 1, before: 'old', after: 'new', status: 'pending'}]);
  const {api} = service(), state = await ready(api, item);
  settings.set('autoDeleteCompleted', autoDelete); settings.set('mcp.allowAgentDecisions', true);
  try {
    assert.equal(await api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision, 'agent'), undefined);
    if (autoDelete) await assert.rejects(fs.stat(item.request.fsPath), {code: 'ENOENT'});
    else assert.deepEqual(await statuses(item), ['accepted']);
    assert.equal(await read(item.target), 'new\n');
  } finally {settings.set('autoDeleteCompleted', false); settings.delete('mcp.allowAgentDecisions');}
});

for (const action of ['decide', 'editAndAccept']) test(`${action} completion record failure keeps the request without a prompt or deletion`, async () => {
  const item = await fixture('old\n', [{line: 1, before: 'old', after: 'new', status: 'pending'}]);
  const {api} = service(), state = await ready(api, item);
  api.setCompletionRecorder(async () => {throw Error('Injected receipt failure');});
  settings.set('autoDeleteCompleted', true);
  try {
    const result = action === 'decide'
      ? await api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision)
      : await api.editAndAccept(item.request, item.relative, state.files[0].hunks[0].id, 'edited', state.revision);
    assert.equal(result?.completionPrompt, undefined); assert.deepEqual(await statuses(item), ['accepted']);
    assert.equal(await read(item.target), action === 'decide' ? 'new\n' : 'edited\n');
  } finally {settings.set('autoDeleteCompleted', false);}
});

test('line selects the original row while snippets contain only the changed character', async () => {
  const item = await fixture('let x = 1;\nlet x = 1;\n', [{line: 2, before: '1', after: '2', reason: 'Second row only', status: 'pending'}]);
  const {api} = service(); let state = await ready(api, item);
  assert.equal(state.files[0].hunks[0].oldStart, 2);
  await api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision);
  assert.equal(await read(item.target), 'let x = 1;\nlet x = 2;\n');
  state = await ready(api, item);
  await api.undo(item.request, item.relative, state.files[0].hunks[0].id, state.revision);
  assert.equal(await read(item.target), item.before);
});

test('EOF append previews one row while writing the required separator and preserving Undo', async () => {
  const item = await fixture('A', [{line: 2, before: null, after: 'B', status: 'pending'}]);
  const {api} = service(); let state = await ready(api, item);
  const initial = state.files[0].hunks[0];
  assert.equal(initial.after, 'B'); assert.equal(initial.oldLines, 0); assert.equal(initial.newLines, 1);
  await api.editPending(item.request, item.relative, initial.id, 'C', state.revision);
  assert.equal(await read(item.target), 'A');
  assert.equal(JSON.parse(await read(item.request)).request[0].after, 'C');
  state = await ready(api, item);
  assert.equal(state.files[0].hunks[0].after, 'C');
  await api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision);
  assert.equal(await read(item.target), 'A\nC');
  state = await ready(api, item);
  await api.undo(item.request, item.relative, state.files[0].hunks[0].id, state.revision);
  assert.equal(await read(item.target), 'A');
});

test('BOM stays outside first-row insertion and deletion while preview offsets omit its marker', async () => {
  for (const entry of [{line: 1, before: null, after: 'X', status: 'pending'}, {line: 1, before: 'A', after: null, status: 'pending'}]) {
    const item = await fixture('\uFEFFA\nB\n', [entry]); const {api} = service(); let state = await ready(api, item);
    assert.equal(state.files[0].before, 'A\nB\n'); assert.equal(state.files[0].currentText, 'A\nB\n');
    assert.equal(state.files[0].hunks[0].start, 0);
    assert.equal(state.files[0].hunks[0].before.includes('\uFEFF'), false);
    assert.equal(state.files[0].hunks[0].after.includes('\uFEFF'), false);
    await api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision);
    assert.equal(await read(item.target), entry.before === null ? '\uFEFFX\nA\nB\n' : '\uFEFFB\n');
    state = await ready(api, item);
    await api.undo(item.request, item.relative, state.files[0].hunks[0].id, state.revision);
    assert.equal(await read(item.target), item.before);
  }
});

test('insertion and replacement at one original row retain independent buttons and reasons', async () => {
  const item = await fixture('A\n', [
    {line: 1, before: null, after: 'X', reason: 'Insert before A', status: 'pending'},
    {line: 1, before: 'A', after: 'B', reason: 'Replace A', status: 'pending'},
  ]);
  const {api} = service(); let state = await ready(api, item);
  assert.deepEqual(state.files[0].hunks.map(hunk => [hunk.oldStart, hunk.explanation]), [[1, 'Insert before A'], [1, 'Replace A']]);
  const [inserted, replaced] = state.files[0].hunks;
  assert.notEqual(inserted.id, replaced.id);
  await api.decide(item.request, item.relative, inserted.id, 'accepted', state.revision);
  state = await ready(api, item); assert.equal(await read(item.target), 'X\nA\n');
  await api.decide(item.request, item.relative, replaced.id, 'ignored', state.revision);
  state = await ready(api, item);
  assert.deepEqual(state.files[0].hunks.map(hunk => hunk.decision), ['accepted', 'ignored']);
  assert.equal(await read(item.target), 'X\nA\n');
});


function listMcpFixture(t, item, created) {
  const host = new McpHost(created.state, created.api, async () => {}, () => settings.get('mcp.allowAgentDecisions') === true);
  const oldFind = vscode.workspace.findFiles;
  vscode.workspace.findFiles = async () => [item.request];
  t.after(() => {vscode.workspace.findFiles = oldFind;});
  return (method, args = {}) => host.handler(method, args, Uri.file(scratch).toString());
}

test('MCP amendment validation uses the update plan without writing history, the source or the request', async t => {
  const item = await fixture(undefined, [
    {line:1,before:'one',after:'ONE',status:'ignored'}, {line:3,before:'three',after:'THREE',status:'pending'}
  ],false), created = service(), {state} = created;
  const call = listMcpFixture(t, item, created), initial = (await call('list_requests')).requests[0];
  const {requestId, revision} = await call('get_request', {requestId: initial.requestId});
  const args = {requestId, revision, replace:[{entryIndex:1,line:3,before:'three',after:'third'}],
    add:[{line:2,before:'context',after:'middle'}]};
  const text = await read(item.request), writes = sourceWrites.length, update = state.workspaceState.update;
  let preview;
  state.workspaceState.update = async () => {throw new Error('Validation attempted a workspace write');};
  try {
    preview = await call('validate_update',args);
    assert.equal(preview.valid, true, JSON.stringify(preview));
    assert.deepEqual(preview.errors, []);
    for (const [change, code] of [
      [{revision:'a'.repeat(64)},'REQUEST_CHANGED'], [{remove:[0]},'NOT_PENDING'],
      [{add:[{line:1,before:'one',after:'again'}]},'OVERLAPPING_ENTRIES'],
      [{add:[{line:2,before:'missing',after:'new'}]},'BEFORE_MISMATCH'],
      [{repairOf:'not-a-repair'},'INVALID_ARGUMENT'],
    ]) {
      const result = await call('validate_update',{...args,...change});
      assert.equal(result.valid,false); assert.equal(result.errors[0].code,code,JSON.stringify(result));
    }
    for (const uri of [item.target,item.request]) {
      const dirty = await vscode.workspace.openTextDocument(uri);
      dirty.isDirty = true;
      try {
        for (const method of ['validate_update','update_request']) {
          await assert.rejects(call(method,args), e => e.code === 'DIRTY_DOCUMENT' &&
            e.message.includes(path.basename(uri.fsPath)) && e.message.includes('revision'));
        }
      } finally {dirty.isDirty=false;}
    }
    assert.equal(await read(item.request),text);
    assert.equal(await read(item.target),item.before);
  } finally {state.workspaceState.update = update;}
  const result = await call('update_request',args);
  assert.deepEqual([result.pending,result.ignored],[2,1]);
  assert.equal(preview.serializedBytes,Buffer.byteLength(await read(item.request)));
  assert.equal(await read(item.target),item.before); assert.equal(sourceWrites.length,writes);
});

test('MCP amendment validation supports a fresh empty request and detects saved source changes before update', async t => {
  const item = await fixture(undefined,[],false), created = service();
  const empty = '\uFEFF' + (await read(item.request)).replace(/\n/g,'\r\n');
  await fs.writeFile(item.request.fsPath,empty);
  const call = listMcpFixture(t,item,created);
  const {requestId,revision,status} = (await call('list_requests')).requests[0];
  assert.equal(status,'pending');
  const args = {requestId,revision,add:[{line:2,before:'context',after:'next context'}]};
  const check = await call('validate_update',args);
  assert.equal(check.valid,true,JSON.stringify(check));
  assert.equal(await read(item.request),empty);
  const current = await call('update_request',args);
  assert.deepEqual([current.pending,current.accepted,current.ignored],[1,0,0]);
  const saved = await read(item.request);
  assert.ok(saved.startsWith('\uFEFF'));
  assert.equal(check.serializedBytes,Buffer.byteLength(saved));
  const followup = {requestId:current.requestId,revision:current.revision,reasons:[{entryIndex:0,reason:'Explain this'}]};
  assert.equal((await call('validate_update',followup)).valid,true);
  const manual = 'heading\n' + item.before;
  await fs.writeFile(item.target.fsPath,manual);
  await assert.rejects(call('update_request',followup),e=>e.code==='REQUEST_CHANGED');
  assert.equal(await read(item.request),saved); assert.equal(await read(item.target),manual);
  const fresh = await call('get_request',{requestId:current.requestId});
  const retry = {...followup,revision:fresh.revision};
  assert.equal((await call('validate_update',retry)).valid,true);
  assert.equal((await call('update_request',retry)).pending,1);
  assert.equal(await read(item.target),manual);
});

test('Start new review retains the exact previous request and accepts fresh additions on the saved manual edit', async t => {
  const item = await fixture(), created = service(), {api} = created;
  const warning = vscode.window.showWarningMessage;
  t.after(() => {vscode.window.showWarningMessage=warning;});
  const call = listMcpFixture(t, item, created);
  let view = await ready(api,item);
  await api.decide(item.request,item.relative,view.files[0].hunks[0].id,'accepted',view.revision);
  view = await ready(api,item);
  await api.decide(item.request,item.relative,view.files[0].hunks[1].id,'ignored',view.revision);
  const saved = 'Manual replacement.\ncontext\nthree\n';
  await fs.writeFile(item.target.fsPath,saved);
  const old = await read(item.request), writes = sourceWrites.length;
  const completed = (await call('list_requests')).requests[0];
  const add = [{line:1,before:'Manual replacement.',after:'Next draft.'}];
  const args = {requestId:completed.requestId,revision:completed.revision,add};
  assert.equal(completed.status,'completed');
  await assert.rejects(call('update_request',args),e=>e.code==='NOT_PENDING');
  assert.equal((await call('validate_update',args)).errors[0].code,'NOT_PENDING');
  const start = () => api.startNewReview(item.request,item.relative,completed.revision);
  assert.equal(await start(),undefined,'Dismissing the prompt cancels the reset');
  assert.equal(await read(item.request),old);
  vscode.window.showWarningMessage = async (_message,options,choice) => {
    assert.ok(options.modal); assert.match(options.detail,/\.rr-history/); return choice;
  };
  const history = await start();
  assert.equal(path.extname(history),'.rr-history');
  assert.equal(await fs.readFile(history,'utf8'),old);
  assert.deepEqual(await statuses(item),[]);
  const next = (await call('list_requests')).requests[0];
  assert.notEqual(next.revision,completed.revision);
  const update = {requestId:next.requestId,revision:next.revision,add};
  const preview = await call('validate_update',update);
  assert.equal(preview.valid,true,JSON.stringify(preview));
  assert.equal((await call('update_request',update)).pending,1);
  assert.equal((await ready(service(created.state).api,item)).files[0].hunks[0].before,'Manual replacement.\n');
  assert.equal(await fs.readFile(history,'utf8'),old);
  assert.equal(await read(item.target),saved); assert.equal(sourceWrites.length,writes);
});

test('Start new review refuses pending, stale and dirty inputs and retains the prior request on a race or write failure', async t => {
  const warning = vscode.window.showWarningMessage;
  vscode.window.showWarningMessage = async (_message,_options,choice) => choice;
  t.after(() => {vscode.window.showWarningMessage=warning;});
  for (const problem of ['pending','stale','dirty-rr','dirty-source','race','write','empty']) {
    const item = await fixture(undefined,problem === 'pending' ? undefined : []);
    const {api,state,requestFault} = service();
    const view = await ready(api,item), old = await read(item.request);
    const start = () => api.startNewReview(item.request,item.relative,problem === 'stale' ? 'stale' : view.revision);
    let dirty;
    if (problem.startsWith('dirty')) {
      dirty = await vscode.workspace.openTextDocument(problem === 'dirty-rr' ? item.request : item.target);
      dirty.isDirty = true;
    }
    if (problem === 'race') {
      const commit = api.commitReview.bind(api);
      api.commitReview = async (...args) => {await fs.writeFile(item.target.fsPath,'later edit\n'); return commit(...args);};
    }
    if (problem === 'write') requestFault.remaining = 1;
    try {
      if (problem === 'empty') {
        const file = await start(); assert.equal(await fs.readFile(file,'utf8'),old);
        assert.notEqual((await ready(api,item)).revision,view.revision);
      } else {
        await assert.rejects(start());
        assert.equal(await read(item.request),old);
      }
    } finally {if (dirty) dirty.isDirty=false;}
    assert.equal(await read(item.target),problem === 'race' ? 'later edit\n' : item.before);
    assert.deepEqual(journals(state),[]);
  }
});

test('MCP discovery and polling preserve saved files, even with missing time or an outstanding transaction', async t => {
  const item = await fixture(undefined, undefined, false);
  const failure = {remaining: 0, when: 'before'};
  const created = service(undefined, failure);
  const call = listMcpFixture(t, item, created);
  const original = await read(item.request);
  const listed = (await call('list_requests')).requests[0];
  assert.equal(listed.pending, 2);
  await call('get_request_status', {requestId: listed.requestId});
  assert.equal(await read(item.request), original);
  assert.equal(await read(item.target), item.before);

  const state = await ready(created.api, item);
  failure.remaining = Infinity;
  await assert.rejects(created.api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision), /Injected/);
  failure.remaining = 0;
  const interrupted = [await read(item.target), await read(item.request)];
  assert.equal(journals(created.state).length, 1);
  const stalled = await call('get_request_status', {requestId: listed.requestId});
  assert.ok(['stale', 'unavailable'].includes(stalled.status));
  await call('list_requests');
  assert.deepEqual([await read(item.target), await read(item.request)], interrupted);
  assert.equal(journals(created.state).length, 1);
  await ready(created.api, item);
  assert.equal(journals(created.state).length, 0);
});

test('deleting a review edited back to the original records only its own zero-decision outcome', async t => {
  const item = await fixture('old\n', [{line: 1, before: 'old', after: 'new', status: 'pending'}]);
  const created = service(), call = listMcpFixture(t, item, created);
  const initial = (await call('list_requests')).requests[0];
  const hunk = initial.hunks[0].id;
  const {completionPrompt} = await created.api.decide(item.request, item.relative, hunk, 'accepted', initial.revision);
  await created.api.resolveCompletion(item.request, completionPrompt.completionId, completionPrompt.revision, false, false);
  await created.api.undo(item.request, item.relative, hunk, completionPrompt.revision);
  assert.equal(created.state.workspaceState.get('mcp.requestRegistry.v1').find(r => r.requestId === initial.requestId).receipt, undefined);
  const reopened = await call('get_request_status', {requestId: initial.requestId});
  const {completionPrompt: final} = await created.api.editAndAccept(item.request, item.relative, hunk, 'old', reopened.revision);
  const edited = (await call('list_requests')).requests[0];
  assert.notEqual(edited.requestId, initial.requestId);
  assert.equal(edited.status, 'completed');
  await created.api.resolveCompletion(item.request, final.completionId, final.revision, true, false);
  assert.equal((await call('get_request_status', {requestId: initial.requestId})).status, 'unavailable');
  const receipt = await call('get_request_status', {requestId: edited.requestId});
  assert.deepEqual([receipt.status, receipt.cleanup, receipt.accepted, receipt.ignored, receipt.pending], ['completed', 'deleted', 0, 0, 0]);
  assert.equal(await read(item.target), 'old\n');
});

test('review metadata keeps JSON indices and original coordinates after decisions and a rebase', async () => {
  const item = await fixture('a\nb\nc\n', [
    {line: 3, before: 'c', after: null, status: 'pending'},
    {line: 1, before: null, after: 'insert', status: 'pending'},
    {line: 2, before: 'b', after: 'B\nB2', status: 'pending'}
  ]);
  const {api} = service();
  const describe = state => state.files[0].hunks.map(h =>
    [h.entryIndex, h.originalLine, h.operation, h.originalLineCount, h.proposedLineCount]);
  const state = await ready(api, item);
  assert.deepEqual(describe(state), [[1, 1, 'insert', 0, 1], [2, 2, 'replace', 1, 2], [0, 3, 'delete', 1, 0]]);
  await api.decide(item.request, item.relative, undefined, 'accepted', state.revision);
  await fs.writeFile(item.target.fsPath, 'heading\n' + await read(item.target));
  const after = await ready(api, item);
  assert.deepEqual(describe(after), describe(state));
  assert.equal(after.files[0].hunks[2].oldLines, 0);
  assert.equal(after.files[0].hunks[2].oldStart, 6);
});

test('cancelled agent decisions, Undo and amendments never run after leaving the queue', async t => {
  settings.set('mcp.allowAgentDecisions', true);
  t.after(() => settings.delete('mcp.allowAgentDecisions'));
  const {api, state: storage} = service(), item = await fixture();
  const first = await ready(api, item), [a, b] = first.files[0].hunks;
  await api.decide(item.request, item.relative, a.id, 'accepted', first.revision);
  const state = await ready(api, item), raw = await read(item.request), saved = await read(item.target);
  const writes = sourceWrites.length, gate = pdfProgressGate(), blocked = api.runExclusive(() => gate.promise);
  const controller = new AbortController(), {signal} = controller;
  try {
    const pending = [
      api.decide(item.request, item.relative, b.id, 'accepted', state.revision, 'agent', signal),
      api.undo(item.request, item.relative, a.id, state.revision, 'agent', signal),
      api.amendPending(item.request, item.relative, state.revision, [{entryIndex: 1, line: 3, before: 'three', after: '3'}], signal)
    ];
    controller.abort(new Error('Bridge disconnected'));
    await Promise.all(pending.map(promise => assert.rejects(promise, /Bridge disconnected/)));
  } finally { gate.resolve(); await blocked; }
  await api.runExclusive(async () => {});
  assert.equal(sourceWrites.length, writes); assert.equal(await read(item.target), saved);
  assert.equal(await read(item.request), raw); assert.deepEqual(journals(storage), []);
});

test('late cancellation removes an uncommitted journal, but does not abandon a committed source', async t => {
  settings.set('mcp.allowAgentDecisions', true);
  t.after(() => settings.delete('mcp.allowAgentDecisions'));
  for (const decision of ['accepted', 'ignored', 'amend']) {
    const item = await fixture(), {api, state: storage} = service();
    const state = await ready(api, item), raw = await read(item.request), writes = sourceWrites.length;
    const controller = new AbortController(), update = storage.workspaceState.update;
    storage.workspaceState.update = async (key, value) => {
      await update(key, value);
      if (key.endsWith('.transaction') && value) controller.abort(new Error('Bridge disconnected'));
    };
    const pending = decision === 'amend'
      ? api.amendPending(item.request, item.relative, state.revision, [{entryIndex: 0, line: 1, before: 'one', after: '1'}], controller.signal)
      : api.decide(item.request, item.relative, state.files[0].hunks[0].id, decision, state.revision, 'agent', controller.signal);
    await assert.rejects(pending, /Bridge disconnected/);
    assert.equal(sourceWrites.length, writes); assert.equal(await read(item.target), item.before);
    assert.equal(await read(item.request), raw); assert.deepEqual(journals(storage), []);
  }
  const item = await fixture(), {api, state: storage} = service();
  const state = await ready(api, item), controller = new AbortController(), write = vscode.workspace.fs.writeFile;
  vscode.workspace.fs.writeFile = async (...args) => { await write(...args); controller.abort(); };
  try { await api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision, 'agent', controller.signal); }
  finally { vscode.workspace.fs.writeFile = write; }
  assert.equal(await read(item.target), 'ONE\ncontext\nthree\n');
  assert.deepEqual(await statuses(item), ['accepted', 'pending']); assert.deepEqual(journals(storage), []);
});

test('an agent cancellation during the last JSON check leaves Ignore and Undo untouched', async t => {
  settings.set('mcp.allowAgentDecisions', true);
  t.after(() => settings.delete('mcp.allowAgentDecisions'));
  for (const undo of [false, true]) {
    const item = await fixture(), {api, state: storage} = service();
    const first = await ready(api, item), id = first.files[0].hunks[0].id;
    if (undo) await api.decide(item.request, item.relative, id, 'ignored', first.revision);
    const state = await ready(api, item), raw = await read(item.request), controller = new AbortController();
    const check = api.assertRawRequest.bind(api), write = api.writeRawRequest.bind(api);
    api.writeRawRequest = (...args) => {
      api.assertRawRequest = async (...args) => {
        await check(...args);
        controller.abort(new Error('Connection lost'));
      };
      return write(...args);
    };
    await assert.rejects(undo ? api.undo(item.request, item.relative, id, state.revision, 'agent', controller.signal)
      : api.decide(item.request, item.relative, id, 'ignored', state.revision, 'agent', controller.signal), /Connection lost/);
    assert.equal(await read(item.request), raw); assert.equal(await read(item.target), item.before);
    assert.deepEqual(journals(storage), []);
  }
});

test('reviewer draft provenance survives decisions, rebase, restart and only unchanged MCP entries', async () => {
  const item = await fixture(), {api, state: storage} = service();
  const markers = state => state.files[0].hunks.map(hunk => hunk.editedInReview);
  let state = await ready(api, item);
  assert.deepEqual(markers(state), [undefined, undefined]);
  await api.editPending(item.request, item.relative, state.files[0].hunks[0].id, 'edited first', state.revision);
  state = await ready(api, item);
  assert.deepEqual(markers(state), [true, undefined]);
  await api.editAndAccept(item.request, item.relative, state.files[0].hunks[1].id, 'edited third', state.revision);
  await fs.writeFile(item.target.fsPath, 'heading\none\ncontext\nedited third\n');
  const restarted = service(storage).api;
  state = await ready(restarted, item);
  assert.deepEqual(markers(state), [true, true]);
  await restarted.undo(item.request, item.relative, state.files[0].hunks[1].id, state.revision);
  state = await ready(restarted, item);
  assert.deepEqual(markers(state), [true, true]);
  await restarted.amendPending(item.request, item.relative, state.revision, [
    {entryIndex: 0, line: 1, before: 'one', after: 'revised by agent'},
    {entryIndex: 1, line: 3, before: 'three', after: 'edited third'}
  ]);
  state = await ready(restarted, item);
  assert.deepEqual(markers(state), [undefined, true]);
  await restarted.amendPending(item.request, item.relative, state.revision, [
    {entryIndex: 0, line: 1, before: 'one', after: 'revised by agent'},
    {entryIndex: 1, line: 3, before: 'three', after: 'edited third', reason: 'Explain the existing draft.'}
  ]);
  state = await ready(restarted, item);
  assert.deepEqual(markers(state), [undefined, true], 'An explanation alone preserves the human draft marker.');
  assert.equal(state.files[0].hunks[1].explanation, 'Explain the existing draft.');
  await restarted.amendPending(item.request, item.relative, state.revision, [
    {entryIndex: 0, line: 1, before: 'one', after: 'revised by agent'}
  ]);
  state = await ready(restarted, item);
  assert.deepEqual(markers(state), [undefined]);
  assert.equal(await read(item.target), 'heading\none\ncontext\nthree\n');
  assert.ok(JSON.parse(await read(item.request)).request.every(entry => !Object.hasOwn(entry, 'editedInReview')));
});

test('an unedited Accept keeps the original provenance and removing a draft cannot mark its neighbor', async () => {
  const item = await fixture(), {api} = service();
  let state = await ready(api, item);
  await api.editPending(item.request, item.relative, state.files[0].hunks[0].id, 'one', state.revision);
  state = await ready(api, item);
  assert.equal(state.files[0].hunks.length, 1);
  await api.editAndAccept(item.request, item.relative, state.files[0].hunks[0].id, 'THREE', state.revision);
  assert.equal((await ready(api, item)).files[0].hunks[0].editedInReview, undefined);
});

test('agent decisions refuse late changes even outside the selected entry', async t => {
  settings.set('mcp.allowAgentDecisions', true);
  t.after(() => settings.delete('mcp.allowAgentDecisions'));
  const item = await fixture(), {api} = service(), state = await ready(api, item);
  const manual = 'heading\n' + item.before, raw = await read(item.request), commit = api.commitReview.bind(api);
  api.commitReview = async (...args) => { await fs.writeFile(item.target.fsPath, manual); return commit(...args); };
  await assert.rejects(api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision, 'agent'), /original changed/i);
  assert.equal(await read(item.target), manual); assert.equal(await read(item.request), raw);
});

test('amending pending proposals retains earlier decisions, manual edits, metadata and Undo across restart', async () => {
  const item = await fixture('a\nstable\nnote\nb\nc\nd\ne\n', [
    {line: 5, before: 'c', after: 'C', reason: 'old', status: 'pending', extra: {manual: true}},
    {line: 1, before: 'a', after: null, status: 'pending', extra: 'reviewed'},
    {line: 4, before: 'b', after: 'B', status: 'pending'},
    {line: 6, before: 'd', after: 'D', status: 'pending'}
  ]);
  const original = JSON.parse(await read(item.request)); original.extra = {edition: 1};
  await fs.writeFile(item.request.fsPath, '\uFEFF' + JSON.stringify(original, null, 2).replace(/\n/g, '\r\n') + '\r\n');
  const {api, state: storage} = service();
  let state = await ready(api, item);
  await api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision);
  state = await ready(api, item);
  await api.decide(item.request, item.relative, state.files[0].hunks[1].id, 'ignored', state.revision);
  const saved = 'stable\nupdated note\nnew line\nb\nc\nd\ne\n';
  await fs.writeFile(item.target.fsPath, saved);
  state = await ready(api, item);
  const writes = sourceWrites.length;
  await api.amendPending(item.request, item.relative, state.revision, [
    {entryIndex: 0, line: 5, before: 'c', after: 'changed', reason: 'updated'},
    {line: 7, before: 'e', after: 'new'}
  ]);
  const text = await read(item.request), request = JSON.parse(text.slice(1));
  assert.ok(text.startsWith('\uFEFF')); assert.ok(!/[^\r]\n/.test(text));
  assert.deepEqual(request.extra, original.extra); assert.equal(request.time, original.time);
  assert.deepEqual(request.request, [
    {...original.request[0], after: 'changed', reason: 'updated'}, {...original.request[1], status: 'accepted'},
    {...original.request[2], status: 'ignored'}, {line: 7, before: 'e', after: 'new', status: 'pending'}
  ]);
  assert.equal(await read(item.target), saved); assert.equal(sourceWrites.length, writes);
  const restarted = service(storage).api, amended = await ready(restarted, item);
  assert.notEqual(amended.revision, state.revision);
  assert.equal(amended.files[0].hunks.at(-1).oldStart, 7);
  await restarted.undo(item.request, item.relative, amended.files[0].hunks[0].id, amended.revision);
  assert.equal(await read(item.target), 'a\n' + saved);
});

test('amending protects decided entries and rejects stale, dirty, overlapping, conflicting and empty proposals', async () => {
  const item = await fixture(), {api} = service();
  let state = await ready(api, item);
  await api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'ignored', state.revision);
  state = await ready(api, item);
  const raw = await read(item.request), writes = sourceWrites.length;
  const replacement = {entryIndex: 1, line: 3, before: 'three', after: '3'};
  const amend = (entries, revision = state.revision) => api.amendPending(item.request, item.relative, revision, entries);
  await assert.rejects(amend([replacement], 'stale'), /request changed/i);
  await assert.rejects(amend([]), /pending entry/);
  await assert.rejects(amend([{...replacement, entryIndex: 0}]), /pending entry/);
  await assert.rejects(amend([replacement, replacement]), /pending entry/);
  await assert.rejects(amend([replacement, {line: 1, before: 'one', after: '1'}]), /overlap/);
  await assert.rejects(amend([{...replacement, after: 'three'}]), /pending change/);
  const document = await vscode.workspace.openTextDocument(item.target);
  document.isDirty = true;
  try { await assert.rejects(amend([replacement]), /unsaved|verified original/); }
  finally { document.isDirty = false; }
  const manual = 'one\nchanged context\nthree\n';
  await fs.writeFile(item.target.fsPath, manual);
  state = await ready(api, item);
  await assert.rejects(amend([replacement, {line: 2, before: 'context', after: 'new'}]), /original changed/);
  assert.equal(await read(item.request), raw); assert.equal(await read(item.target), manual); assert.equal(sourceWrites.length, writes);
});

test('amending validates the final notebook before journaling or writing', async () => {
  const before = '{"nbformat":4,"nbformat_minor":5,"metadata":{},"cells":[]}';
  const item = await fixture(before, [{line: 1, before: '"nbformat_minor":5', after: '"nbformat_minor":4', status: 'pending'}], true, 'ipynb');
  const {api, state: storage} = service(), state = await ready(api, item), raw = await read(item.request);
  await assert.rejects(api.amendPending(item.request, item.relative, state.revision,
    [{entryIndex: 0, line: 1, before: '"nbformat":4', after: '"nbformat":3'}]), /valid Jupyter notebooks/);
  assert.deepEqual(journals(storage), []); assert.equal(await read(item.request), raw); assert.equal(await read(item.target), before);
});

test('authorized MCP decisions can use the observed revision of a request without a timestamp', async t => {
  const item = await fixture(undefined, undefined, false);
  const call = listMcpFixture(t, item, service());
  settings.set('mcp.allowAgentDecisions', true);
  t.after(() => {settings.delete('mcp.allowAgentDecisions');});
  const initial = (await call('list_requests')).requests[0], hunkId = initial.hunks[0].id;
  const accepted = await call('decide', {requestId: initial.requestId, hunkId, revision: initial.revision, decision: 'accepted'});
  assert.deepEqual([accepted.accepted, accepted.pending], [1, 1]);
  const undone = await call('undo', {requestId: initial.requestId, hunkId, revision: accepted.revision});
  assert.equal(undone.pending, 2);
  assert.equal(await read(item.target), item.before);
});

test('the MCP guide examples validate, create, amend and explain exactly the illustrated changes', async () => {
  const guide = (await fs.readFile(path.join(root,'docs/MCP.md'),'utf8')).replace(/\r\n/g, '\n');
  const blocks = [...guide.matchAll(/^```json\n([\s\S]*?)\n```/gm)].map(m => JSON.parse(m[1]));
  const source = guide.match(/^```python\n([\s\S]*?\n)```/m)[1];
  const validation = blocks.find(b => b.request && !b.clientRequestId);
  const creation = blocks.find(b => b.request && b.clientRequestId);
  const {api, state} = service(), host = new McpHost(state, api, async () => {}, () => false);
  const call = (name, args) => host.handler(name, args, Uri.file(scratch).toString());
  const save = async (relative, text) => {
    const target = path.join(scratch, relative);
    assert.ok(path.resolve(target).startsWith(scratch + path.sep));
    await fs.mkdir(path.dirname(target), {recursive:true});
    await fs.writeFile(target, text, {flag:'wx'});
  };
  await save('src/math.py', source);
  assert.equal((await call('validate_request',validation)).valid, true);
  const made = await call('create_request', creation);
  const amend = (current, example) => call('update_request',
    {...example, requestId:current.requestId, revision:current.revision});
  const amended = await amend(made, blocks.find(b => b.replace));
  const reasons = blocks.find(b => b.reasons);
  const explained = await amend(amended, reasons);
  const live = await call('get_request', {requestId:explained.requestId});
  assert.deepEqual(live.entries.map(e => [e.line,e.after]), [[2,'x ** 2'],[8,'x * 2']]);
  assert.equal(live.entries[0].reason, reasons.reasons[0].reason);
  assert.equal(await fs.readFile(path.join(scratch,'src/math.py'),'utf8'), source);
  await save('paper/section.tex', 'The function is continuous.\n');
  await save('paper/section.proposed.tex', 'The function is Lipschitz continuous.\n');
  const compared = await call('create_request_from_files', blocks.find(b => b.proposedPath));
  assert.equal(compared.pending, 1);
});

test('real MCP host persists omitted reasons without changing legacy empty-reason retry hashes', async () => {
  const folder = 'mcp-case-' + (++serial); await fs.mkdir(path.join(scratch, folder));
  const relative = folder + '/source.txt', target = Uri.file(path.join(scratch, relative));
  const source = 'old\nline\n'; await fs.writeFile(target.fsPath, source);
  const {api, state: stateContext} = service(), writesBefore = sourceWrites.length;
  const host = new McpHost(stateContext, api, async () => {}, () => false);
  const workspace = Uri.file(scratch).toString();
  const readTarget = await host.handler('read_target', {path: relative}, workspace);
  const entries = [{line: 1, before: 'old', after: 'NEW'}, {line: 2, before: 'line', after: 'LINE', reason: ''}];
  const args = {path: relative, expectedHash: readTarget.hash, clientRequestId: 'omitted-reason-fixture', request: entries};
  const created = await host.handler('create_request', args, workspace);
  const requestPath = path.join(scratch, relative + '.rr'), savedText = await fs.readFile(requestPath, 'utf8');
  const saved = JSON.parse(savedText);
  assert.equal(Object.hasOwn(saved.request[0], 'reason'), false);
  assert.equal(Object.hasOwn(saved.request[1], 'reason'), true); assert.equal(saved.request[1].reason, '');
  assert.equal(await read(target), source); assert.equal(sourceWrites.length, writesBefore);
  const expectedLegacyHash = require('node:crypto').createHash('sha256').update(JSON.stringify({path: relative, expectedHash: readTarget.hash,
    request: entries.map(entry => ({line: entry.line, before: entry.before, after: entry.after, reason: entry.reason ?? '', status: 'pending'}))})).digest('hex');
  const record = stateContext.workspaceState.get('mcp.requestRegistry.v1').find(item => item.requestId === created.requestId);
  assert.equal(record.inputHash, expectedLegacyHash);
  const retry = await host.handler('create_request', {...args, request: entries.map(({reason, ...entry}) => ({...entry, ...(reason === undefined ? {reason: ''} : {})}))}, workspace);
  assert.equal(retry.requestId, created.requestId); assert.equal(await fs.readFile(requestPath, 'utf8'), savedText);
  const changedReason = entries.map(entry => ({...entry, reason: 'Different proposal'}));
  await assert.rejects(host.handler('create_request', {...args, request: changedReason}, workspace), error => error.code === 'IDEMPOTENCY_CONFLICT');
});


test('collapsing mixed-EOL blocks are refused before source or request writes', async () => {
  const item = await fixture('middle\rlast\ntail', [{line: 1, before: 'middle\nlast', after: '\n', status: 'pending'}]);
  const {api, state: contextState} = service(), targetBefore = await read(item.target), requestBefore = await read(item.request);
  const writesBefore = sourceWrites.length, state = await api.getState(item.request);
  assert.match(state.error, /merge separate CR and LF/); assert.equal(state.verified, false);
  await assert.rejects(api.decide(item.request, item.relative, 'unresolved', 'accepted', state.revision), /merge separate CR and LF/);
  assert.equal(await read(item.target), targetBefore); assert.equal(await read(item.request), requestBefore);
  assert.equal(sourceWrites.length, writesBefore); assert.equal(journals(contextState).length, 0);
});

test('cached multiline Undo after restart preserves mixed EOL bytes exactly', async () => {
  const item = await fixture('middle\rlast\ntail', [{line: 1, before: 'middle\nlast', after: 'MIDDLE\nLAST', status: 'pending'}]);
  const initial = service(); let state = await ready(initial.api, item);
  await initial.api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision);
  assert.equal(await read(item.target), 'MIDDLE\rLAST\ntail');
  const restarted = service(initial.state); state = await ready(restarted.api, item);
  await restarted.api.undo(item.request, item.relative, state.files[0].hunks[0].id, state.revision);
  assert.equal(await read(item.target), item.before); assert.deepEqual(await statuses(item), ['pending']);
});


async function comparisonFixture(options = {}) {
  const folder = 'mcp-files-' + (++serial); await fs.mkdir(path.join(scratch, folder));
  const extension = options.extension ?? 'txt';
  const originalPath = folder + '/source.' + extension, proposedPath = folder + '/source.proposed.' + extension;
  const original = Uri.file(path.join(scratch,originalPath)), proposed = Uri.file(path.join(scratch,proposedPath));
  const before = Buffer.from(options.before ?? '\uFEFFone\r\ntwo\r\nkeep\r\n');
  const after = Buffer.from(options.after ?? '\uFEFFONE\r\nTWO\r\nkeep\r\nadded\r\n');
  await fs.writeFile(original.fsPath,before); await fs.writeFile(proposed.fsPath,after);
  const {api,state:stateContext}=service();
  const host=new McpHost(stateContext,api,async()=>{assert.fail('Creation must not open the preview automatically');},()=>false);
  const workspace=Uri.file(scratch).toString();
  const readOriginal=await host.handler('read_target',{path:originalPath},workspace);
  const readProposed=await host.handler('read_target',{path:proposedPath},workspace);
  const args={path:originalPath,proposedPath,expectedHash:readOriginal.hash,expectedProposedHash:readProposed.hash,clientRequestId:'files-'+serial};
  return {original,proposed,before,after,api,host,workspace,args,output:original.fsPath+'.rr'};
}
const codeIs=code=>error=>error.code===code;
async function noComparisonOutput(item) { await assert.rejects(fs.stat(item.output),{code:'ENOENT'}); }

test('MCP reports retained and renamed requests for the same original and both creation tools preserve them', async t => {
  const item = await comparisonFixture({before: 'old\n', after: 'new\n'});
  const call = (method, args) => item.host.handler(method, args, item.workspace);
  const originals = await call('read_target', {path: item.args.path});
  assert.deepEqual(originals.existingRequestPaths, []);
  const moved = path.dirname(item.args.path) + '/review/' + path.basename(item.output);
  const renamed = path.dirname(moved) + '/round-two.rr';
  const other = path.dirname(moved) + '/other.rr';
  await fs.mkdir(path.join(scratch, path.dirname(moved)));
  const retained = JSON.stringify({path: item.args.path, request: [{line: 1, before: 'old', after: 'new', status: 'ignored'}]});
  for (const name of [moved, renamed]) await fs.writeFile(path.join(scratch, name), retained);
  await fs.writeFile(path.join(scratch, other), JSON.stringify({path: 'unrelated.txt', request: []}));
  const find = vscode.workspace.findFiles;
  vscode.workspace.findFiles = async () => [other, moved, renamed].map(name => Uri.file(path.join(scratch, name)));
  t.after(() => {vscode.workspace.findFiles = find;});
  const existing = [moved, renamed].sort();
  assert.deepEqual((await call('read_target', {path: item.args.path})).existingRequestPaths, existing);
  assert.deepEqual((await call('read_target', {path: item.args.proposedPath})).existingRequestPaths, []);
  const conflict = error => error.code === 'REQUEST_EXISTS' && existing.every(name => error.message.includes(name)) && /ask/i.test(error.message);
  await assert.rejects(call('create_request_from_files', item.args), conflict);
  await assert.rejects(call('create_request', {path: item.args.path, expectedHash: originals.hash, clientRequestId: 'second',
    request: [{line: 1, before: 'old', after: 'second'}]}), conflict);
  await noComparisonOutput(item);
  for (const name of existing) assert.equal(await fs.readFile(path.join(scratch, name), 'utf8'), retained);
});

test('MCP compares two saved files into grouped pending requests and keeps both input bytes unchanged',async()=>{
  const item=await comparisonFixture(), writesBefore=sourceWrites.length;
  const made=await item.host.handler('create_request_from_files',item.args,item.workspace);
  assert.equal(made.status,'pending'); assert.equal(made.pending,2);
  const text=await fs.readFile(item.output,'utf8'), request=JSON.parse(text);
  assert.equal(request.path,item.args.path); assert.ok(request.time);
  assert.ok(request.request.every(entry=>entry.status==='pending' && !Object.hasOwn(entry,'reason')));
  assert.ok(request.request[0].before.includes('\n'));
  const {resolveRequest}=require('../src/request.ts');
  assert.equal(resolveRequest(request,item.before.toString()).file.after,item.after.toString());
  assert.deepEqual(await fs.readFile(item.original.fsPath),item.before);
  assert.deepEqual(await fs.readFile(item.proposed.fsPath),item.after);
  assert.equal(sourceWrites.length,writesBefore);
  const status=await item.host.handler('get_request_status',{requestId:made.requestId},item.workspace);
  assert.equal(status.requestId,made.requestId); assert.equal(status.pending,2);
  const retry=await item.host.handler('create_request_from_files',item.args,item.workspace);
  assert.equal(retry.requestId,made.requestId); assert.equal(await fs.readFile(item.output,'utf8'),text);
  await assert.rejects(item.host.handler('create_request_from_files',{...item.args,reason:'Different intent'},item.workspace),codeIs('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(item.host.handler('create_request_from_files',{...item.args,clientRequestId:'another-'+serial},item.workspace),codeIs('REQUEST_EXISTS'));
  assert.equal(await fs.readFile(item.output,'utf8'),text);
  const state=await item.api.getState(Uri.file(item.output));
  await item.api.decide(Uri.file(item.output),item.args.path,state.files[0].hunks[0].id,'accepted',state.revision);
  const reviewed=await item.host.handler('create_request_from_files',item.args,item.workspace);
  assert.equal(reviewed.requestId,made.requestId); assert.equal(reviewed.accepted,1,'Retry retrieves existing human decisions without regenerating from a changed source');
});

test('MCP file comparison separates LaTeX prose and equations and reviews each insertion independently', async () => {
  const blocks = [
    'Introduce the first equation.',
    '\\begin{equation*}\na = b\n\\end{equation*}',
    'Introduce the second equation.',
    '\\begin{equation*}\nc = d\n\\end{equation*}'
  ];
  const saved = selected => '\uFEFFheading\r\n' + selected.map(block => block.replaceAll('\n', '\r\n') + '\r\n').join('') + 'tail\r\n';
  const item = await comparisonFixture({extension: 'tex', before: saved([]), after: saved(blocks)});
  const writesBefore = sourceWrites.length;
  const made = await item.host.handler('create_request_from_files', item.args, item.workspace);
  assert.equal(made.pending, 4);
  const request = JSON.parse(await fs.readFile(item.output, 'utf8'));
  assert.deepEqual(request.request.map(({line, before, after}) => ({line, before, after})),
    blocks.map(after => ({line: 2, before: null, after})));
  const {resolveRequest} = require('../src/request.ts');
  assert.equal(resolveRequest(request, item.before.toString()).file.after, item.after.toString());
  assert.deepEqual(await fs.readFile(item.original.fsPath), item.before);
  assert.deepEqual(await fs.readFile(item.proposed.fsPath), item.after);
  assert.equal(sourceWrites.length, writesBefore);

  const review = {request: Uri.file(item.output), target: item.original, relative: item.args.path};
  let state = await ready(item.api, review);
  await item.api.decide(review.request, review.relative, state.files[0].hunks[1].id, 'accepted', state.revision);
  assert.equal(await read(item.original), saved([blocks[1]]));
  state = await ready(item.api, review);
  await item.api.decide(review.request, review.relative, state.files[0].hunks[3].id, 'accepted', state.revision);
  assert.equal(await read(item.original), saved([blocks[1], blocks[3]]));
  assert.deepEqual(await statuses(review), ['pending', 'accepted', 'pending', 'accepted']);

  state = await ready(item.api, review);
  await item.api.undo(review.request, review.relative, state.files[0].hunks[1].id, state.revision);
  assert.equal(await read(item.original), saved([blocks[3]]));
  assert.deepEqual(await statuses(review), ['pending', 'pending', 'pending', 'accepted']);
  assert.deepEqual(await fs.readFile(item.proposed.fsPath), item.after);
  const status = await item.host.handler('get_request_status', {requestId: made.requestId}, item.workspace);
  assert.equal(status.pending, 3); assert.equal(status.accepted, 1);
});

test('MCP file comparison rejects stale hashes, dirty inputs/output, identical files, and unknown fields',async()=>{
  for(const field of ['expectedHash','expectedProposedHash']) {
    const item=await comparisonFixture();
    await assert.rejects(item.host.handler('create_request_from_files',{...item.args,[field]:'0'.repeat(64)},item.workspace),codeIs(field==='expectedHash'?'STALE_TARGET':'STALE_PROPOSED'));
    await noComparisonOutput(item);
  }
  for(const target of ['original','proposed','output']) {
    const item=await comparisonFixture(); const uri=target==='output'?Uri.file(item.output):item[target];
    documents.set(uri.toString(),{uri,isDirty:true,getText:()=> 'unsaved'});
    try {await assert.rejects(item.host.handler('create_request_from_files',item.args,item.workspace),codeIs('DIRTY_DOCUMENT'));}
    finally {documents.delete(uri.toString());}
    await noComparisonOutput(item);
  }
  const item=await comparisonFixture();
  await assert.rejects(item.host.handler('create_request_from_files',{...item.args,proposedPath:item.args.path,expectedProposedHash:item.args.expectedHash},item.workspace),codeIs('SAME_FILE'));
  await assert.rejects(item.host.handler('create_request_from_files',{...item.args,status:'accepted'},item.workspace),codeIs('INVALID_ARGUMENT'));
  await fs.writeFile(item.proposed.fsPath,item.before);
  await assert.rejects(item.host.handler('create_request_from_files',{...item.args,expectedProposedHash:item.args.expectedHash},item.workspace),codeIs('NO_CHANGES'));
  await noComparisonOutput(item);
});

test('MCP file comparison stays inside the selected workspace and detects dirty aliases and late modified-copy edits',async()=>{
  const item=await comparisonFixture();
  for(const proposedPath of ['../outside.txt',item.proposed.fsPath,'.git/config']) {
    await assert.rejects(item.host.handler('create_request_from_files',{...item.args,proposedPath},item.workspace));
    await noComparisonOutput(item);
  }
  const alias=Uri.file(path.join(path.dirname(item.proposed.fsPath),'hardlink.txt'));
  await fs.link(item.proposed.fsPath,alias.fsPath);
  documents.set(alias.toString(),{uri:alias,isDirty:true,getText:()=> 'unsaved alias'});
  try {await assert.rejects(item.host.handler('create_request_from_files',item.args,item.workspace),codeIs('DIRTY_DOCUMENT'));}
  finally {documents.delete(alias.toString());}
  await noComparisonOutput(item);
  const originalRead=item.host.readTarget.bind(item.host); let reads=0;
  item.host.readTarget=async(folder,filePath)=>{
    const result=await originalRead(folder,filePath);
    if(filePath===item.args.proposedPath && ++reads===1) await fs.writeFile(item.proposed.fsPath,'changed later\n');
    return result;
  };
  await assert.rejects(item.host.handler('create_request_from_files',item.args,item.workspace),codeIs('STALE_PROPOSED'));
  await noComparisonOutput(item);
  assert.deepEqual(await fs.readFile(item.original.fsPath),item.before);
});

test('editAndAccept commits an unchanged draft directly as accepted with no intermediate pending write', async () => {
  const item = await fixture(), records = [], stored = context();
  const api = new ReviewService(stored, async (uri, bytes) => {records.push(JSON.parse(Buffer.from(bytes).toString('utf8'))); await fs.writeFile(uri.fsPath, bytes);});
  const state = await ready(api, item), count = sourceWrites.length;
  const result = await api.editAndAccept(item.request, item.relative, state.files[0].hunks[0].id, 'ONE', state.revision);
  assert.equal(result.changed, true); assert.notEqual(result.revision, state.revision);
  assert.equal(result.completionPrompt, undefined, 'A remaining pending entry must not prompt');
  assert.equal(await read(item.target), 'ONE\ncontext\nthree\n');
  assert.deepEqual(await statuses(item), ['accepted', 'pending']);
  assert.equal(records.length, 1); assert.equal(records[0].request[0].status, 'accepted');
  assert.equal(sourceWrites.length, count + 1); assert.equal(journals(stored).length, 0);
});

test('editAndAccept commits the current multiline draft and Undo preserves other accepted entries', async () => {
  const item = await fixture(), created = service(); let state = await ready(created.api, item);
  await created.api.decide(item.request, item.relative, state.files[0].hunks[1].id, 'accepted', state.revision);
  state = await ready(created.api, item);
  const result = await created.api.editAndAccept(item.request, item.relative, state.files[0].hunks[0].id, 'edited first\nedited second', state.revision);
  assert.equal(await read(item.target), 'edited first\nedited second\ncontext\nTHREE\n');
  assert.deepEqual(await statuses(item), ['accepted', 'accepted']);
  state = await ready(service(created.state).api, item); assert.equal(result.revision, state.revision);
  const entry = JSON.parse(await read(item.request)).request[0];
  assert.equal(entry.after.includes('edited first\nedited second'), true);
  await created.api.undo(item.request, item.relative, state.files[0].hunks[0].id, state.revision);
  assert.equal(await read(item.target), 'one\ncontext\nTHREE\n');
  assert.deepEqual(await statuses(item), ['pending', 'accepted']);
});

test('editAndAccept removes a draft restored to the original without accepting the next entry', async () => {
  const item = await fixture(), created = service(), count = sourceWrites.length;
  const state = await ready(created.api, item);
  await created.api.editAndAccept(item.request, item.relative, state.files[0].hunks[0].id, 'one', state.revision);
  const entries = JSON.parse(await read(item.request)).request;
  assert.equal(entries.length, 1); assert.equal(entries[0].line, 3); assert.equal(entries[0].status, 'pending');
  assert.equal(await read(item.target), item.before); assert.equal(sourceWrites.length, count);
  const solo = await fixture('old\n', [{line: 1, before: 'old', after: 'new', status: 'pending'}]);
  const single = await ready(created.api, solo);
  settings.set('autoDeleteCompleted', true);
  try {
    const result = await created.api.editAndAccept(solo.request, solo.relative, single.files[0].hunks[0].id, 'old', single.revision);
    assert.deepEqual(await statuses(solo), []); assert.equal(await read(solo.target), 'old\n');
    assert.ok(result.completionPrompt, 'Accept removing the final pending entry still confirms deletion');
    const prompt = result.completionPrompt;
    await created.api.resolveCompletion(solo.request, prompt.completionId, prompt.revision, true, false);
    await assert.rejects(fs.stat(solo.request.fsPath), {code: 'ENOENT'});
    assert.equal(await read(solo.target), 'old\n');
  } finally {settings.set('autoDeleteCompleted', false);}
});

test('editAndAccept rejects stale request/source, dirty models, untrusted workspaces and invalid drafts before writes', async () => {
  for (const kind of ['request', 'source', 'dirty-source', 'dirty-request', 'untrusted', 'invalid-draft']) {
    const item = await fixture(), created = service(); const state = await ready(created.api, item);
    let dirty;
    if (kind === 'request') await fs.appendFile(item.request.fsPath, ' ');
    if (kind === 'source') await fs.writeFile(item.target.fsPath, 'EXTERNAL\n');
    if (kind.startsWith('dirty-')) {dirty = await vscode.workspace.openTextDocument(kind === 'dirty-source' ? item.target : item.request); dirty.isDirty = true;}
    const raw = await read(item.request), target = await read(item.target), count = sourceWrites.length;
    if (kind === 'untrusted') vscode.workspace.isTrusted = false;
    try {
      await assert.rejects(created.api.editAndAccept(item.request, item.relative, state.files[0].hunks[0].id,
        kind === 'invalid-draft' ? 'bad\0draft' : 'EDITED', state.revision), /changed|unsaved|Save|Trust|NUL/);
      assert.equal(await read(item.request), raw, kind); assert.equal(await read(item.target), target, kind);
      assert.equal(sourceWrites.length, count, kind); assert.equal(journals(created.state).length, 0, kind);
    } finally {if (dirty) dirty.isDirty = false; vscode.workspace.isTrusted = true;}
  }
});

test('editAndAccept source failure before writing preserves both files and a retry uses the same draft', async () => {
  const item = await fixture(), created = service(); const state = await ready(created.api, item), raw = await read(item.request);
  sourceFault = {path: item.target.fsPath, when: 'before'};
  await assert.rejects(created.api.editAndAccept(item.request, item.relative, state.files[0].hunks[0].id, 'EDITED', state.revision), /Injected source failure/);
  assert.equal(await read(item.request), raw); assert.equal(await read(item.target), item.before);
  assert.equal(journals(created.state).length, 0);
  await created.api.editAndAccept(item.request, item.relative, state.files[0].hunks[0].id, 'EDITED', state.revision);
  assert.equal(await read(item.target), 'EDITED\ncontext\nthree\n'); assert.deepEqual(await statuses(item), ['accepted', 'pending']);
});

test('editAndAccept RR failure retains the combined draft and decision journal for exact restart recovery', async () => {
  const item = await fixture(), created = service(); const state = await ready(created.api, item);
  created.requestFault.remaining = Infinity;
  await assert.rejects(created.api.editAndAccept(item.request, item.relative, state.files[0].hunks[0].id, 'EDITED\nSECOND', state.revision), /Injected RR failure/);
  assert.equal(await read(item.target), 'EDITED\nSECOND\ncontext\nthree\n');
  assert.deepEqual(await statuses(item), ['pending', 'pending']); assert.equal(journals(created.state).length, 1);
  const count = sourceWrites.length;
  const recovered = service(created.state); await ready(recovered.api, item);
  assert.equal(sourceWrites.length, count); assert.deepEqual(await statuses(item), ['accepted', 'pending']);
  assert.equal(journals(created.state).length, 0);
  assert.equal(JSON.parse(await read(item.request)).request[0].after, 'EDITED\nSECOND');
});

test('editAndAccept final completion confirms deletion after recording the edited accepted proposal', async () => {
  const item = await fixture('old\n', [{line: 1, before: 'old', after: 'new', status: 'pending'}]);
  const created = service(), receipts = [];
  created.api.setCompletionRecorder(async (_uri, cleanup) => {receipts.push(cleanup);});
  const state = await ready(created.api, item);
  settings.set('autoDeleteCompleted', true);
  try {
    const result = await created.api.editAndAccept(item.request, item.relative, state.files[0].hunks[0].id, 'edited', state.revision);
    assert.ok(result.completionPrompt); assert.equal(result.changed, true);
    assert.equal(await read(item.target), 'edited\n'); assert.deepEqual(await statuses(item), ['accepted']);
    assert.equal((await ready(created.api, item)).files[0].hunks[0].after, 'edited\n');
    assert.deepEqual(receipts, ['retained']);
    const prompt = result.completionPrompt; assert.equal(prompt.revision, result.revision);
    await created.api.resolveCompletion(item.request, prompt.completionId, prompt.revision, true, false);
    await assert.rejects(fs.stat(item.request.fsPath), {code: 'ENOENT'});
    assert.deepEqual(receipts, ['retained', 'deleted']); assert.deepEqual(created.state.workspaceState.keys(), []);
  } finally {settings.set('autoDeleteCompleted', false);}
});

test('opening an empty request or editing away its final entry does not start completion', async () => {
  const empty = await fixture('old\n', []), {api} = service(), receipts = [];
  api.setCompletionRecorder(async (_uri, cleanup) => {receipts.push(cleanup);});
  await ready(api, empty);
  const item = await fixture('old\n', [{line: 1, before: 'old', after: 'new', status: 'pending'}]);
  const state = await ready(api, item);
  const result = await api.editPending(item.request, item.relative, state.files[0].hunks[0].id, 'old', state.revision);
  assert.equal(result.completionPrompt, undefined); assert.deepEqual(await statuses(item), []);
  await ready(api, item); assert.deepEqual(receipts, []); assert.equal(await read(item.target), 'old\n');
});

test('review state validates and refreshes the configurable edit acceptance shortcut', async () => {
  const item = await fixture(), {api} = service();
  try {
    settings.delete('acceptShortcut'); assert.equal((await ready(api, item)).acceptShortcut, 'ctrlEnter');
    for (const choice of ['ctrlEnter', 'altEnter', 'tab', 'shiftTab', 'none']) {
      settings.set('acceptShortcut', choice); assert.equal((await ready(api, item)).acceptShortcut, choice);
    }
    for (const invalid of ['invalid', null, 42]) {
      settings.set('acceptShortcut', invalid); assert.equal((await ready(api, item)).acceptShortcut, 'ctrlEnter');
    }
  } finally {settings.delete('acceptShortcut');}
});


test('preview highlighting dispatches by the target language without changing request or source', async () => {
  for (const extension of ['tex', 'ltx', 'LaTeX', 'py']) {
    const item = await fixture('f(a)\n', [{line: 1, before: 'a', after: 'b', status: 'pending'}], true, extension);
    const originalRequest = await read(item.request), originalSource = await read(item.target);
    const {api} = service(), writesBefore = sourceWrites.length;
    const state = await ready(api, item), hunk = state.files[0].hunks[0], inline = hunk.inlineChanges[0];
    const changed = side => inline[side].filter(segment => segment.changed).map(segment => segment.text);
    assert.deepEqual(changed('before'), [extension === 'py' ? 'a' : '(a)']);
    assert.deepEqual(changed('after'), [extension === 'py' ? 'b' : '(b)']);
    assert.equal(inline.before.map(segment => segment.text).join(''), 'f(a)');
    assert.equal(inline.after.map(segment => segment.text).join(''), 'f(b)');
    const refreshed = await ready(api, item);
    assert.equal(refreshed.files[0].hunks[0].id, hunk.id, 'Presentation rules do not change review identity');
    assert.equal(await read(item.target), originalSource);
    assert.equal(await read(item.request), originalRequest);
    assert.equal(sourceWrites.length, writesBefore, 'Computing language-specific highlights never writes the source');
  }
});

test('preview uses full Markdown context and updates it after real review decisions', async () => {
  const item = await fixture('~~~unknown\na[i+1]\n~~~\n', [
    {line: 1, before: 'unknown', after: 'python', status: 'pending'},
    {line: 2, before: '1', after: '2', status: 'pending'}
  ], true, 'md');
  const {api} = service();
  let state = await ready(api, item);
  const highlights = () => state.files[0].hunks[1].inlineChanges[0].after.filter(part => part.changed).map(part => part.text);
  assert.deepEqual(highlights(), ['a[i+2]']);
  const firstId = state.files[0].hunks[0].id, secondId = state.files[0].hunks[1].id;
  await api.decide(item.request, item.relative, firstId, 'accepted', state.revision);
  state = await ready(api, item); assert.deepEqual(highlights(), ['2']);
  assert.equal(state.files[0].hunks[1].id, secondId);
  await api.undo(item.request, item.relative, firstId, state.revision);
  state = await ready(api, item); assert.deepEqual(highlights(), ['a[i+2]']);
  await api.decide(item.request, item.relative, firstId, 'ignored', state.revision);
  state = await ready(api, item); assert.deepEqual(highlights(), ['a[i+2]']);
  assert.equal(await read(item.target), item.before, 'Review context never applies pending text');
});

test('preview preserves string and comment context that begins outside a pending block', async () => {
  for (const [extension, opening, closing] of [['py','value = """','"""'], ['ts','/*','*/']]) {
    const item = await fixture(opening+'\na[i+1]\n'+closing+'\na[i+1]\n', [
      {line:2,before:'1',after:'2',status:'pending'}, {line:4,before:'1',after:'2',status:'pending'}
    ], true, extension);
    const {api} = service(), state = await ready(api,item);
    const values=state.files[0].hunks.map(hunk=>hunk.inlineChanges[0].after.filter(part=>part.changed).map(part=>part.text));
    assert.deepEqual(values,[['a[i+2]'],['2']]);
    assert.equal(await read(item.target),item.before);
  }
});

test('Git creation baselines block duplicate additions and survive restart, CRLF review and Undo', async () => {
  const run = require('node:util').promisify(require('node:child_process').execFile);
  const {listGitFileHistory} = require('../src/gitOriginal.ts');
  const env={...process.env};for(const key of Object.keys(env))if(key.startsWith('GIT_'))delete env[key];
  for(const ending of ['\n','\r\n']) {
    const baseline='start'+ending+'end'+ending, modified='start'+ending+'new'+ending+'end'+ending;
    const item=await fixture(modified,[{line:2,before:null,after:'new',status:'pending'}]);
    const repository=path.dirname(item.target.fsPath);
    const git=async(...args)=>(await run('git',['-C',repository,'-c','core.autocrlf=false',...args],
      {encoding:'utf8',windowsHide:true,timeout:10000,env})).stdout;
    await git('init','-q');await git('config','user.name','Revision Test');await git('config','user.email','test@example.invalid');
    await fs.writeFile(item.target.fsPath,'start\nend\n');
    await git('add','--',path.basename(item.target.fsPath));await git('commit','-q','-m','Original baseline');
    await fs.writeFile(item.target.fsPath,modified);
    const [original]=await listGitFileHistory(scratch,item.target.fsPath);
    assert.ok(original);
    const first=service();
    // Simulate a read that races creation metadata; it must not establish a wrong permanent baseline.
    const premature=await ready(first.api,item), id=premature.files[0].hunks[0].id;
    await first.api.rememberGitOriginal(item.request,original);
    const blocked=await first.api.getState(item.request);
    assert.equal(blocked.verified,false);assert.match(blocked.error,/Git commit.*matches that version/);
    const writes=sourceWrites.length;
    await assert.rejects(first.api.decide(item.request,item.relative,id,'accepted',blocked.revision),/Git commit/);
    assert.equal(sourceWrites.length,writes);assert.equal(await read(item.target),modified);
    const restarted=service(first.state);
    assert.equal((await restarted.api.getState(item.request)).verified,false,'Origin guard persists through extension restart');
    await fs.writeFile(item.target.fsPath,baseline);
    let state=await ready(restarted.api,item);
    // A Git origin with only its baseline retained must still require an exact
    // target match; legacy ordinary-request bootstrap cannot relax that origin.
    for(const key of first.state.workspaceState.keys().filter(key=>key.includes('.source.')))await first.state.workspaceState.update(key,undefined);
    const grayChanged=baseline+'unrelated manual context'+ending,raw=await read(item.request),beforeWrites=sourceWrites.length;
    await fs.writeFile(item.target.fsPath,grayChanged);
    const mismatched=await service(first.state).api.getState(item.request);
    assert.equal(mismatched.verified,false);assert.ok(mismatched.error||mismatched.verificationIssue);
    assert.equal(await read(item.target),grayChanged);assert.equal(await read(item.request),raw);assert.equal(sourceWrites.length,beforeWrites);
    await fs.writeFile(item.target.fsPath,baseline);state=await ready(restarted.api,item);
    const currentId=state.files[0].hunks[0].id;
    await restarted.api.decide(item.request,item.relative,currentId,'accepted',state.revision);
    assert.equal(await read(item.target),modified,'The added line appears exactly once with actual target line endings');
    state=await ready(restarted.api,item);
    await restarted.api.undo(item.request,item.relative,currentId,state.revision);
    assert.equal(await read(item.target),baseline);
    const pending=await ready(restarted.api,item);
    await restarted.api.editPending(item.request,item.relative,pending.files[0].hunks[0].id,'other',pending.revision);
    await ready(restarted.api,item);
    await restarted.api.deleteRequest(item.request);
    assert.deepEqual(first.state.workspaceState.keys(),[],'Deletion removes both baseline and Git-origin records');
    assert.equal(await read(item.target),baseline);
  }
});

test('review menu keeps original Python lines as comments and writes only on Accept', async () => {
  const item = await fixture('value = 1\n', [{line:1,before:'1',after:'2',status:'pending'}], true, 'py');
  const {api,state:contextState} = service(), state = await ready(api,item), hunk = state.files[0].hunks[0];
  const originalRequest = await read(item.request), writeCount = sourceWrites.length;
  const capabilities = await api.reviewActions(item.request,item.relative,hunk.id,'value = 2 + 3',state.revision);
  assert.deepEqual(capabilities,[{id:'comment',label:'Keep original as comments',enabled:true}]);
  const result = await api.transformDraft(item.request,item.relative,hunk.id,'value = 2 + 3',state.revision,'comment');
  assert.equal(result.draft,'# value = 1\nvalue = 2 + 3');
  assert.equal(await read(item.request),originalRequest);
  assert.equal(await read(item.target),item.before); assert.equal(sourceWrites.length,writeCount);
  await api.editAndAccept(item.request,item.relative,hunk.id,result.draft,state.revision);
  assert.equal(await read(item.target),'# value = 1\nvalue = 2 + 3\n');
  assert.deepEqual(await statuses(item),['accepted']);
  const reopened = service(contextState).api, accepted = await ready(reopened,item);
  await reopened.undo(item.request,item.relative,accepted.files[0].hunks[0].id,accepted.revision);
  assert.equal(await read(item.target),item.before);
  assert.deepEqual(await statuses(item),['pending']);
});

test('review menu refuses stale, resolved, dirty, untrusted and removed operations without writes', async () => {
  const item = await fixture('value = 1\n', [{line:1,before:'1',after:'2',status:'pending'}], true, 'py');
  const {api} = service(), state = await ready(api,item), hunk = state.files[0].hunks[0], raw = await read(item.request);
  const writeCount = sourceWrites.length;
  await assert.rejects(api.transformDraft(item.request,item.relative,hunk.id,'value = 2','stale','comment'),/request changed/i);
  for (const action of ['markAdded','markRemoved','invented']) {
    await assert.rejects(api.transformDraft(item.request,item.relative,hunk.id,'value = 2',state.revision,action),/Unknown proposal action/);
  }
  const targetDocument = await vscode.workspace.openTextDocument(item.target);
  targetDocument.isDirty = true;
  try { await assert.rejects(api.transformDraft(item.request,item.relative,hunk.id,'value = 2',state.revision,'comment'),/unsaved edits/); }
  finally {targetDocument.isDirty = false;}
  const requestDocument = await vscode.workspace.openTextDocument(item.request);
  requestDocument.isDirty = true;
  try { await assert.rejects(api.reviewActions(item.request,item.relative,hunk.id,'value = 2',state.revision),/Save the .rr request/); }
  finally {requestDocument.isDirty = false;}
  vscode.workspace.isTrusted = false;
  try {
    await assert.rejects(api.reviewActions(item.request,item.relative,hunk.id,'value = 2',state.revision),/Trust/);
    await assert.rejects(api.transformDraft(item.request,item.relative,hunk.id,'value = 2',state.revision,'comment'),/Trust/);
  } finally {vscode.workspace.isTrusted = true;}
  assert.equal(await read(item.request),raw); assert.equal(await read(item.target),item.before);
  assert.equal(sourceWrites.length,writeCount);
  await api.decide(item.request,item.relative,hunk.id,'ignored',state.revision);
  const ignored = await ready(api,item);
  await assert.rejects(api.reviewActions(item.request,item.relative,ignored.files[0].hunks[0].id,'value = 2',ignored.revision),/pending/);
});

test('TeX math lines keep their original labels in comments and proposed lines active without setup', async () => {
  const oldLines = '  x &= 1, \\\\\n  y &= 2.\\label{eq:old}';
  const proposed = '  x &= 3, \\\\\n  y &= 4.\\label{eq:new}';
  const original = '\\begin{align}\n' + oldLines + '\n\\end{align}\n';
  const item = await fixture(original,[{line:2,before:oldLines,after:proposed,status:'pending'}],true,'tex');
  const {api} = service(), state = await ready(api,item), hunk = state.files[0].hunks[0];
  const raw = await read(item.request), files = await fs.readdir(path.dirname(item.target.fsPath));
  const result = await api.transformDraft(item.request,item.relative,hunk.id,proposed,state.revision,'comment');
  const commented = '  % x &= 1, \\\\\n  % y &= 2.\\label{eq:old}';
  assert.equal(result.draft,commented + '\n' + proposed);
  assert.equal(await read(item.request),raw); assert.equal(await read(item.target),original);
  assert.deepEqual(await fs.readdir(path.dirname(item.target.fsPath)),files,'The menu creates no macro or import files');
  await api.editAndAccept(item.request,item.relative,hunk.id,result.draft,state.revision);
  assert.equal(await read(item.target),'\\begin{align}\n' + commented + '\n' + proposed + '\n\\end{align}\n');
  const accepted = await ready(api,item);
  await api.undo(item.request,item.relative,accepted.files[0].hunks[0].id,accepted.revision);
  assert.equal(await read(item.target),original);
});

test('comment availability distinguishes inserted content from an existing blank line', async () => {
  const inserted = await fixture('tail\n',[{line:1,before:null,after:'value = 2',status:'pending'}],true,'py');
  const {api} = service(); let state = await ready(api,inserted), hunk = state.files[0].hunks[0];
  const actions = await api.reviewActions(inserted.request,inserted.relative,hunk.id,'value = 2',state.revision);
  assert.equal(actions.length,1); assert.equal(actions[0].enabled,false);
  await assert.rejects(api.transformDraft(inserted.request,inserted.relative,hunk.id,'value = 2',state.revision,'comment'),/original/i);
  const blank = await fixture('\ntail\n',[{line:1,before:'',after:'value = 2',status:'pending'}],true,'py');
  state = await ready(api,blank); hunk = state.files[0].hunks[0];
  const transformed = await api.transformDraft(blank.request,blank.relative,hunk.id,'value = 2',state.revision,'comment');
  assert.equal(transformed.draft,'#\nvalue = 2');
  assert.equal(await read(inserted.target),inserted.before); assert.equal(await read(blank.target),blank.before);
});

test('deletion retains the original full line as a comment and can be undone exactly', async () => {
  const item = await fixture('value = 1\ntail\n',[{line:1,before:'value = 1',after:null,status:'pending'}],true,'py');
  const {api} = service(), state = await ready(api,item), hunk = state.files[0].hunks[0];
  const result = await api.transformDraft(item.request,item.relative,hunk.id,'',state.revision,'comment');
  assert.equal(result.draft,'# value = 1'); assert.equal(await read(item.target),item.before);
  await api.editAndAccept(item.request,item.relative,hunk.id,result.draft,state.revision);
  assert.equal(await read(item.target),'# value = 1\ntail\n');
  const accepted = await ready(api,item);
  await api.undo(item.request,item.relative,accepted.files[0].hunks[0].id,accepted.revision);
  assert.equal(await read(item.target),item.before);
});

test('an empty replacement draft keeps its active blank line after the original comments', async () => {
  for (const after of ['', 'value = 2']) {
    const item = await fixture('value = 1\ntail\n',[{line:1,before:'value = 1',after,status:'pending'}],true,'py');
    const {api} = service(), state = await ready(api,item), hunk = state.files[0].hunks[0];
    const raw = await read(item.request);
    const result = await api.transformDraft(item.request,item.relative,hunk.id,'',state.revision,'comment');
    assert.equal(result.draft,'# value = 1\n');
    assert.equal(await read(item.request),raw); assert.equal(await read(item.target),item.before);
    await api.editAndAccept(item.request,item.relative,hunk.id,result.draft,state.revision);
    assert.equal(await read(item.target),'# value = 1\n\ntail\n');
    const accepted = await ready(api,item);
    await api.undo(item.request,item.relative,accepted.files[0].hunks[0].id,accepted.revision);
    assert.equal(await read(item.target),item.before);
  }
});

test('original comments preserve UTF-8 BOM, line endings and final-newline state through Accept and Undo', async () => {
  for (const ending of ['\n','\r\n','']) {
    const item = await fixture('\uFEFFvalue = 1' + ending,[{line:1,before:'1',after:'2',status:'pending'}],true,'py');
    const {api} = service(), state = await ready(api,item), hunk = state.files[0].hunks[0];
    const result = await api.transformDraft(item.request,item.relative,hunk.id,'value = 2',state.revision,'comment');
    assert.equal(result.draft,'# value = 1\nvalue = 2'); assert.equal(await read(item.target),item.before);
    await api.editAndAccept(item.request,item.relative,hunk.id,result.draft,state.revision);
    assert.equal(await read(item.target),'\uFEFF# value = 1' + (ending || '\n') + 'value = 2' + ending);
    const accepted = await ready(api,item);
    await api.undo(item.request,item.relative,accepted.files[0].hunks[0].id,accepted.revision);
    assert.equal(await read(item.target),item.before);
  }
});


test('original-line navigation accounts only for earlier accepted edits including same-anchor insertion', async () => {
  const item = await fixture('drop\nexpand\nkeep\nfocus\nlast\n', [
    {line:1,before:'drop',after:null,status:'pending'},
    {line:2,before:'expand',after:'one\ntwo\nthree',status:'pending'},
    {line:3,before:'keep',after:'ignored\nextra',status:'pending'},
    {line:4,before:null,after:'insert a\ninsert b',status:'pending'},
    {line:4,before:'focus',after:'FOCUS',status:'pending'}
  ]);
  const {api} = service(); let state = await ready(api,item);
  for(const [index,decision] of [[0,'accepted'],[1,'accepted'],[2,'ignored'],[3,'accepted']]) {
    await api.decide(item.request,item.relative,state.files[0].hunks[index].id,decision,state.revision);
    state = await ready(api,item);
  }
  const beforeSource=await read(item.target),beforeRequest=await read(item.request),writes=sourceWrites.length;
  await api.openTargetLine(item.request,item.relative,state.files[0].hunks[4].id,state.revision);
  const navigation=sourceNavigations.at(-1),selection=navigation.options.selection;
  assert.equal(navigation.document.uri.toString(),item.target.toString());
  assert.deepEqual([selection.start.line,selection.start.character,selection.end.line,selection.end.character],[6,0,6,0]);
  assert.equal(navigation.document.getText().split('\n')[selection.start.line],'focus');
  assert.equal(navigation.options.preserveFocus,true);assert.equal(navigation.options.preview,false);
  assert.equal(navigation.options.viewColumn,vscode.ViewColumn.Beside);
  assert.deepEqual(navigation.reveal,{range:selection,type:vscode.TextEditorRevealType.InCenter});
  assert.equal(await read(item.target),beforeSource);assert.equal(await read(item.request),beforeRequest);assert.equal(sourceWrites.length,writes);
});

test('original-line navigation works with BOM and all line endings without requiring workspace write trust', async () => {
  for(const ending of ['\n','\r\n','\r']) {
    const item=await fixture('\uFEFFhead'+ending+'focus'+ending,[{line:2,before:'focus',after:'FOCUS',status:'pending'}]);
    const {api}=service(),state=await ready(api,item);
    vscode.workspace.isTrusted=false;
    try {await api.openTargetLine(item.request,item.relative,state.files[0].hunks[0].id,state.revision);}
    finally {vscode.workspace.isTrusted=true;}
    assert.equal(sourceNavigations.at(-1).options.selection.start.line,1);
    assert.equal(await read(item.target),item.before);
  }
});

test('original-line navigation refuses stale requests, source mismatches, dirty buffers and unavailable original rows', async () => {
  for(const kind of ['revision','source','dirty-source','dirty-request','stale-model','unknown-hunk','unknown-file','pre-decision-revision']) {
    const item=await fixture();
    const {api}=service();let state=await ready(api,item),hunkId=state.files[0].hunks[0].id,dirty;
    if(kind==='source')await fs.writeFile(item.target.fsPath,'external\n'+item.before);
    if(kind.startsWith('dirty-')) {dirty=await vscode.workspace.openTextDocument(kind==='dirty-source'?item.target:item.request);dirty.isDirty=true;}
    if(kind==='stale-model') {dirty=await vscode.workspace.openTextDocument(item.target);dirty.staleText='outdated model';}
    if(kind==='pre-decision-revision') await api.decide(item.request,item.relative,hunkId,'ignored',state.revision);
    const beforeSource=await read(item.target),beforeRequest=await read(item.request),opens=sourceNavigations.length,writes=sourceWrites.length;
    try {
      await assert.rejects(api.openTargetLine(item.request,kind==='unknown-file'?'../outside.txt':item.relative,
        kind==='unknown-hunk'?'missing':hunkId,kind==='revision'?'obsolete':state.revision),
        /request changed|original has changed|unsaved|Save the .rr|original changed|existing original line|Unknown request file/i);
      assert.equal(sourceNavigations.length,opens);assert.equal(sourceWrites.length,writes);
      assert.equal(await read(item.target),beforeSource);assert.equal(await read(item.request),beforeRequest);
    } finally {if(dirty){dirty.isDirty=false;delete dirty.staleText;}}
  }
});

test('external gray edits preserve request bytes and IDs, shift current lines, and survive Accept Undo and restart', async () => {
  const item=await fixture(), first=service();let state=await ready(first.api,item);
  const ids=state.files[0].hunks.map(h=>h.id), raw=await read(item.request), oldRevision=state.revision, oldRawRevision=state.rawRevision;
  const manual='heading\none\ncontext revised manually\nextra context\nthree\n';
  await fs.writeFile(item.target.fsPath,manual);
  state=await ready(first.api,item);
  assert.equal(await read(item.request),raw);assert.equal(state.rawRevision,oldRawRevision);
  assert.notEqual(state.revision,oldRevision);assert.deepEqual(state.files[0].hunks.map(h=>h.id),ids);
  assert.deepEqual(state.files[0].hunks.map(h=>h.oldStart),[2,5]);assert.ok(state.files[0].hunks.every(h=>!h.conflict));
  await assert.rejects(first.api.decide(item.request,item.relative,ids[1],'accepted',oldRevision),/request changed/i);
  const restarted=service(first.state).api;state=await ready(restarted,item);
  await restarted.openTargetLine(item.request,item.relative,ids[1],state.revision);
  assert.equal(sourceNavigations.at(-1).options.selection.start.line,4);
  const comparison=await restarted.snapshots(item.request,item.relative,state.revision);
  assert.equal(comparison.before,manual);assert.equal(comparison.after,manual.replace('one\n','ONE\n').replace('three\n','THREE\n'));
  await restarted.decide(item.request,item.relative,ids[1],'accepted',state.revision);state=await ready(restarted,item);
  assert.equal(await read(item.target),manual.replace('three\n','THREE\n'));
  await restarted.undo(item.request,item.relative,ids[1],state.revision);
  assert.equal(await read(item.target),manual);assert.deepEqual(JSON.parse(await read(item.request)).request.map(e=>e.line),[1,3]);
});

test('external pending overlap blocks only that Accept while unrelated decisions and explicit conflict Ignore preserve the source', async () => {
  const item=await fixture(),{api}=service();let state=await ready(api,item);const ids=state.files[0].hunks.map(h=>h.id);
  const manual='manually replaced\ncontext\nthree\n';await fs.writeFile(item.target.fsPath,manual);state=await ready(api,item);
  assert.ok(state.files[0].hunks[0].conflict);assert.equal(state.files[0].hunks[1].conflict,undefined);assert.equal(state.files[0].issue,undefined);
  const raw=await read(item.request),writes=sourceWrites.length;
  await assert.rejects(api.decide(item.request,item.relative,undefined,'accepted',state.revision),/original changed|pending block|ambiguous/i);
  await assert.rejects(api.editAndAccept(item.request,item.relative,ids[0],'edited',state.revision),/original changed|pending block|ambiguous/i);
  assert.equal(await read(item.request),raw);assert.equal(sourceWrites.length,writes);
  await api.decide(item.request,item.relative,ids[1],'accepted',state.revision);state=await ready(api,item);
  assert.equal(await read(item.target),manual.replace('three\n','THREE\n'));assert.equal(state.closed,false);
  const approvedSource=await read(item.target);await api.decide(item.request,item.relative,ids[0],'ignored',state.revision);state=await ready(api,item);
  assert.equal(await read(item.target),approvedSource);assert.deepEqual(await statuses(item),['ignored','accepted']);
  assert.ok(state.files[0].hunks[0].undoBlocked);assert.equal(state.closed,true);
  await assert.rejects(api.undo(item.request,item.relative,ids[0],state.revision),/Undo is unavailable/i);
  await api.undo(item.request,item.relative,ids[1],state.revision);assert.equal(await read(item.target),manual);
});

test('file refresh reads the latest saved source and updates 131 proposals in one request write', async () => {
  const rows = Array.from({length:131}, (_,i) => 'row ' + i);
  const source = lines => lines.map((value,i) => value + '\nseparator ' + i + '\n').join('');
  const entries = rows.map((value, i) => ({line:2*i+1, before:value, after:'new '+i, reason:'why '+i, status:'pending'}));
  const item = await fixture(source(rows), entries);
  const state = context();
  let writes = 0;
  const api = new ReviewService(state, async (uri, bytes) => { writes++; await fs.writeFile(uri.fsPath, bytes); });
  const old = await ready(api, item);
  const manual = rows.map((value,i) => value + ' saved' + (i === 0 ? '\nextra' : ''));
  await fs.writeFile(item.target.fsPath, source(manual));
  const count = sourceWrites.length;
  assert.equal(await api.refreshOriginal(item.request, item.relative, undefined, old.rawRevision), 0);
  assert.equal(writes, 1);
  assert.equal(sourceWrites.length, count);
  assert.equal(await read(item.target), source(manual));
  assert.equal(journals(state).length, 0);
  assert.deepEqual(JSON.parse(await read(item.request)).request, entries.map((entry,i) => ({
    ...entry, before:manual[i], line:entry.line + Number(i>0)
  })));
  const refreshed = await ready(api, item);
  assert.ok(refreshed.files[0].hunks.every(hunk => !hunk.conflict));
  await api.refreshOriginal(item.request, item.relative, undefined, refreshed.rawRevision);
  assert.equal(writes, 1, 'an unchanged second click does not rewrite the request');
  await assert.rejects(api.refreshOriginal(item.request, item.relative, undefined, old.rawRevision), /request changed/);
  const reopened = service(state).api;
  const current = await ready(reopened, item);
  const id = current.files[0].hunks[130].id;
  await reopened.decide(item.request, item.relative, id, 'accepted', current.revision);
  assert.equal(await read(item.target), source(manual).replace('row 130 saved', 'new 130'));
  await reopened.undo(item.request, item.relative, id, (await ready(reopened, item)).revision);
  assert.equal(await read(item.target), source(manual));
});

test('refresh original updates only the selected .rr entry and Undo restores the saved manual source', async () => {
  const proposed = 'const rate = 2;';
  const item = await fixture('header\nkeep\nconst rate = 1;\ncontext\nthree\nlast\n', [
    {line: 3, before: '1', after: '2', reason: 'Update the rate.', status: 'pending'},
    {line: 5, before: 'three', after: 'THREE', status: 'pending'},
  ]);
  const created = service();
  let state = await ready(created.api, item);
  await created.api.decide(item.request, item.relative, state.files[0].hunks[1].id, 'accepted', state.revision);
  state = await ready(created.api, item);
  const oldRaw = state.rawRevision, pendingId = state.files[0].hunks[0].id;
  const before = JSON.parse(await read(item.request));
  const manual = 'header edited\nkeep\nconst rate = 10;\ncontext\nTHREE\nlast\n';
  await fs.writeFile(item.target.fsPath, manual);
  const writes = sourceWrites.length;

  // The source changed since the preview was painted. The .rr token still
  // identifies the same proposal and the refresh uses the latest saved source.
  await created.api.refreshOriginal(item.request, item.relative, pendingId, oldRaw);
  assert.equal(await read(item.target), manual);
  assert.equal(sourceWrites.length, writes);
  assert.equal(journals(created.state).length, 0);
  const refreshed = JSON.parse(await read(item.request));
  assert.deepEqual(refreshed.request[1], before.request[1]);
  assert.equal(refreshed.request[0].reason, before.request[0].reason);
  assert.equal(refreshed.request[0].status, 'pending');
  assert.equal(refreshed.request[0].before, 'const rate = 10;');

  const restarted = service(created.state).api;
  state = await ready(restarted, item);
  assert.notEqual(state.rawRevision, oldRaw);
  const [pending, approved] = state.files[0].hunks;
  assert.equal(pending.before, 'const rate = 10;\n');
  assert.equal(pending.after, proposed + '\n');
  assert.equal(pending.conflict, undefined);
  assert.equal(approved.decision, 'accepted');
  assert.equal(approved.undoBlocked, undefined);

  await restarted.decide(item.request, item.relative, pending.id, 'accepted', state.revision);
  assert.equal(await read(item.target), manual.replace('const rate = 10;', proposed));
  state = await ready(restarted, item);
  await restarted.undo(item.request, item.relative, state.files[0].hunks[0].id, state.revision);
  assert.equal(await read(item.target), manual);
  state = await ready(restarted, item);
  await restarted.undo(item.request, item.relative, state.files[0].hunks[1].id, state.revision);
  assert.equal(await read(item.target), manual.replace('THREE', 'three'));
});

test('refresh original is a no-op for unchanged source and refuses stale, dirty, untrusted or resolved changes', async t => {
  const item = await fixture(), created = service();
  let state = await ready(created.api, item);
  let first = state.files[0].hunks[0];
  const originalRequest = await read(item.request), writeCount = sourceWrites.length;
  created.requestFault.remaining = 1; // An unchanged refresh must not even attempt to write.
  await created.api.refreshOriginal(item.request, item.relative, first.id, state.rawRevision);
  assert.equal(created.requestFault.remaining, 1);
  await assert.rejects(created.api.refreshOriginal(item.request, item.relative, first.id, '0'.repeat(64)), /request changed|stale/i);
  created.requestFault.remaining = 0;

  const target = await vscode.workspace.openTextDocument(item.target);
  target.isDirty = true;
  t.after(() => {target.isDirty = false; vscode.workspace.isTrusted = true;});
  await assert.rejects(created.api.refreshOriginal(item.request, item.relative, first.id, state.rawRevision), /unsaved|save/i);
  target.isDirty = false;
  vscode.workspace.isTrusted = false;
  await assert.rejects(created.api.refreshOriginal(item.request, item.relative, first.id, state.rawRevision), /trust/i);
  vscode.workspace.isTrusted = true;
  assert.equal(await read(item.request), originalRequest);
  assert.equal(await read(item.target), item.before);
  assert.equal(sourceWrites.length, writeCount);

  await created.api.decide(item.request, item.relative, first.id, 'ignored', state.revision);
  state = await ready(created.api, item);
  first = state.files[0].hunks[0];
  const reviewedRequest = await read(item.request);
  await assert.rejects(created.api.refreshOriginal(item.request, item.relative, first.id, state.rawRevision), /pending/i);
  assert.equal(await read(item.request), reviewedRequest);
  assert.equal(sourceWrites.length, writeCount);
});

test('refresh original recovers cleanly when .rr saving fails before or after committing its new baseline', async () => {
  const item = await fixture(), created = service();
  let state = await ready(created.api, item);
  const manual = 'manual saved value\ncontext\nthree\n';
  await fs.writeFile(item.target.fsPath, manual);
  const writes = sourceWrites.length, raw = await read(item.request), id = state.files[0].hunks[0].id;
  created.requestFault.remaining = 1;
  await assert.rejects(created.api.refreshOriginal(item.request, item.relative, id, state.rawRevision), /Injected RR failure/);
  assert.equal(await read(item.request), raw);
  assert.equal(await read(item.target), manual);
  assert.equal(journals(created.state).length, 0);

  state = await ready(service(created.state).api, item);
  assert.ok(state.files[0].hunks[0].conflict);
  created.requestFault.remaining = 1;
  created.requestFault.when = 'after';
  await created.api.refreshOriginal(item.request, item.relative, id, state.rawRevision);
  assert.equal(created.requestFault.remaining, 0);
  assert.equal(journals(created.state).length, 0);
  state = await ready(service(created.state).api, item);
  assert.equal(state.files[0].hunks[0].before, 'manual saved value\n');
  assert.equal(state.files[0].hunks[0].after, 'ONE\n');
  assert.equal(state.files[0].hunks[0].conflict, undefined);
  assert.deepEqual(await statuses(item), ['pending', 'pending']);
  assert.equal(await read(item.target), manual);
  assert.equal(sourceWrites.length, writes);
});

test('external edits to decided gray text retain statuses and block only affected Undo', async () => {
  for(const decision of ['accepted','ignored']) {
    const item=await fixture(),created=service();let state=await ready(created.api,item);const ids=state.files[0].hunks.map(h=>h.id);
    await created.api.decide(item.request,item.relative,ids[0],decision,state.revision);
    await fs.writeFile(item.target.fsPath,'manual decided text\ncontext\nthree\n');
    const restarted=service(created.state).api;state=await ready(restarted,item);
    assert.equal(state.files[0].hunks[0].decision,decision);assert.ok(state.files[0].hunks[0].undoBlocked);
    assert.equal(state.files[0].hunks[0].before,'manual decided text\n');assert.equal(state.files[0].hunks[0].after,'manual decided text\n');
    await assert.rejects(restarted.undo(item.request,item.relative,ids[0],state.revision),/Undo is unavailable/i);
    await restarted.decide(item.request,item.relative,ids[1],'accepted',state.revision);
    assert.equal(await read(item.target),'manual decided text\ncontext\nTHREE\n');
  }
});

test('external gray edits survive editing a proposal and removing a no-op without deciding its neighbor', async () => {
  const item=await fixture(),created=service();let state=await ready(created.api,item);
  await fs.writeFile(item.target.fsPath,'heading\none\ncontext changed\nthree\n');state=await ready(created.api,item);
  await created.api.editPending(item.request,item.relative,state.files[0].hunks[1].id,'edited third',state.revision);
  let api=service(created.state).api;state=await ready(api,item);
  await api.editAndAccept(item.request,item.relative,state.files[0].hunks[0].id,'one',state.revision);
  state=await ready(api,item);assert.equal(state.files[0].hunks.length,1);assert.equal(state.files[0].hunks[0].decision,'pending');
  assert.equal(await read(item.target),'heading\none\ncontext changed\nthree\n');
  await api.editAndAccept(item.request,item.relative,state.files[0].hunks[0].id,'final third',state.revision);
  assert.equal(await read(item.target),'heading\none\ncontext changed\nfinal third\n');
});

test('workspace-wide and folder-scoped discovery exclude temporary revision requests', async t => {
  const folder = vscode.workspace.workspaceFolders[0];
  const calls = [];
  const oldFind = vscode.workspace.findFiles;
  vscode.workspace.findFiles = async (include, exclude, limit) => {calls.push({include, exclude, limit}); return [];};
  t.after(() => {vscode.workspace.findFiles = oldFind;});
  await findRevisionRequests(1000);
  await findRevisionRequests(1000, folder);
  assert.equal(calls[0].include, '**/*.rr');
  assert.equal(calls[1].include.base, folder);
  assert.equal(calls[1].include.pattern, calls[0].include);
  for (const {exclude, limit} of calls) {
    assert.equal(limit, 1000);
    assert.equal(path.matchesGlob('drafts/.codex-examples/proof.tex.rr', exclude), true);
    assert.equal(path.matchesGlob('.codex-performance/example.md.rr', exclude), true);
    assert.equal(path.matchesGlob('drafts/proof.tex.rr', exclude), false);
  }
});

async function openOriginalAlias(item, t) {
  const aliasFolder = path.join(scratch, 'alias-' + serial);
  await fs.symlink(path.dirname(item.target.fsPath), aliasFolder, process.platform === 'win32' ? 'junction' : 'dir');
  const alias = Uri.file(path.join(aliasFolder, path.basename(item.target.fsPath)));
  t.after(() => {documents.delete(alias.toString());});
  return vscode.workspace.openTextDocument(alias);
}

test('a dirty original opened through a directory alias blocks Accept and preserves both saved files', async t => {
  const item = await fixture(), {api} = service();
  const state = await ready(api, item), requestBefore = await read(item.request);
  const document = await openOriginalAlias(item, t);
  // A save also needs to refresh when the alias was already dirty at activation.
  assert.equal(await api.shouldRefreshAlias(document, true), true);
  document.isDirty = true;
  assert.equal(await api.shouldRefreshAlias(document), true);
  assert.equal(await api.shouldRefreshAlias(document), false, 'Typing again does not resolve the same alias.');
  assert.match((await api.getState(item.request)).verificationIssue, /unsaved/i);
  await assert.rejects(api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision), /unsaved/i);
  assert.equal(await read(item.target), item.before);
  assert.equal(await read(item.request), requestBefore);
  document.isDirty = false;
  assert.equal(await api.shouldRefreshAlias(document), true);
  assert.equal((await ready(api, item)).revision, state.revision);
});

test('a directory alias becoming dirty during the final identity checks preserves previous source edits through recovery', async t => {
  const item = await fixture(), {api, state: storage} = service();
  await ready(api, item);
  const saved = 'manual heading\n' + item.before;
  await fs.writeFile(item.target.fsPath, saved);
  const view = await ready(api, item), raw = await read(item.request);
  const alias = await openOriginalAlias(item, t);
  const update = storage.workspaceState.update;
  storage.workspaceState.update = async (key, value) => {
    await update(key, value);
    if (key.endsWith('.transaction') && value) alias.isDirty = true;
  };
  const id = view.files[0].hunks[0].id;
  await assert.rejects(api.decide(item.request, item.relative, id, 'accepted', view.revision), /original changed/i);
  assert.equal((await api.getState(item.request)).verified, false);
  assert.equal(await read(item.target), saved);
  assert.equal(await read(item.request), raw);
  alias.isDirty = false;
  storage.workspaceState.update = update;
  api.changed(true);
  const recovered = await ready(api, item);
  assert.equal(journals(storage).length, 0);
  assert.equal(await read(item.target), saved);
  assert.equal(await read(item.request), raw);
  await api.decide(item.request, item.relative, id, 'accepted', recovered.revision);
  assert.equal(await read(item.target), saved.replace('one\n', 'ONE\n'));
});

test('the file identity check observes an alias dirtied while an unrelated editor is being checked', async t => {
  const item = await fixture(), alias = await openOriginalAlias(item, t);
  const other = await vscode.workspace.openTextDocument(item.request);
  other.isDirty = true;
  const realpath = fs.realpath;
  t.after(() => {fs.realpath = realpath; other.isDirty = false;});
  fs.realpath = async (name, ...args) => {
    if (name === other.uri.fsPath) alias.isDirty = true;
    return realpath(name, ...args);
  };
  assert.equal(await findDirtyFile(item.target.fsPath), alias);
});

test('source tracking first opened with an unsaved original adopts later gray edits without changing request bytes', async () => {
  const item=await fixture(),created=service(),document=await vscode.workspace.openTextDocument(item.target);
  const manual='heading\none\ncontext edited manually\nextra context\nthree\n',raw=await read(item.request),writes=sourceWrites.length;
  document.isDirty=true;document.staleText=manual;
  try {
    const paused=await created.api.getState(item.request);
    assert.equal(paused.verified,false);assert.match(paused.verificationIssue,/unsaved/i);
    assert.equal(await read(item.target),item.before,'Opening must not save the dirty editor');
    assert.equal(await read(item.request),raw);
    await fs.writeFile(item.target.fsPath,manual);
  } finally {document.isDirty=false;delete document.staleText;}
  const api=service(created.state).api;let state=await ready(api,item);
  assert.equal(state.files[0].issue,undefined);assert.ok(state.files[0].hunks.every(h=>!h.conflict));
  assert.deepEqual(state.files[0].hunks.map(h=>h.oldStart),[2,5]);
  assert.equal(await read(item.request),raw);assert.equal(sourceWrites.length,writes);
  const id=state.files[0].hunks[1].id;
  await api.decide(item.request,item.relative,id,'accepted',state.revision);state=await ready(api,item);
  assert.equal(await read(item.target),manual.replace('three\n','THREE\n'));
  await api.undo(item.request,item.relative,id,state.revision);
  assert.equal(await read(item.target),manual);assert.deepEqual(await statuses(item),['pending','pending']);
});

test('source tracking first opened dirty keeps later red overlap local to its pending block', async () => {
  const item=await fixture(),created=service(),document=await vscode.workspace.openTextDocument(item.target);
  const manual='manually rewritten original\ncontext\nthree\n';document.isDirty=true;document.staleText=manual;
  try {
    const paused=await created.api.getState(item.request);assert.equal(paused.verified,false);assert.match(paused.verificationIssue,/unsaved/i);
    await fs.writeFile(item.target.fsPath,manual);
  } finally {document.isDirty=false;delete document.staleText;}
  const api=service(created.state).api;let state=await ready(api,item);const ids=state.files[0].hunks.map(h=>h.id);
  assert.equal(state.files[0].issue,undefined);assert.ok(state.files[0].hunks[0].conflict);assert.equal(state.files[0].hunks[1].conflict,undefined);
  const raw=await read(item.request),writes=sourceWrites.length;
  await assert.rejects(api.decide(item.request,item.relative,ids[0],'accepted',state.revision),/changed inside|pending block|ambiguous/i);
  assert.equal(await read(item.request),raw);assert.equal(sourceWrites.length,writes);assert.equal(await read(item.target),manual);
  await api.decide(item.request,item.relative,ids[1],'accepted',state.revision);state=await ready(api,item);
  await api.decide(item.request,item.relative,ids[0],'ignored',state.revision);
  assert.deepEqual(await statuses(item),['ignored','accepted']);assert.equal(await read(item.target),manual.replace('three\n','THREE\n'));
});

test('source tracking recovers a legacy pending baseline without source tracking but does not relocate an unknown import', async () => {
  const item=await fixture(),created=service();const original=await ready(created.api,item),raw=await read(item.request);
  const keys=created.state.workspaceState.keys().filter(key=>key.includes('.source.'));assert.equal(keys.length,1);
  for(const key of keys)await created.state.workspaceState.update(key,undefined);
  const manual='heading\none\nchanged gray context\nthree\n';await fs.writeFile(item.target.fsPath,manual);
  const restarted=service(created.state).api;const state=await ready(restarted,item);
  assert.deepEqual(state.files[0].hunks.map(h=>h.id),original.files[0].hunks.map(h=>h.id));
  assert.deepEqual(state.files[0].hunks.map(h=>h.oldStart),[2,4]);assert.ok(state.files[0].hunks.every(h=>!h.conflict));
  assert.equal(await read(item.request),raw);assert.equal(await read(item.target),manual);
  const unknown=await service().api.getState(item.request);
  assert.equal(unknown.verified,false);assert.ok(unknown.error||unknown.verificationIssue,'An imported mismatch cannot acquire a baseline by relocating itself');
  await restarted.decide(item.request,item.relative,state.files[0].hunks[0].id,'accepted',state.revision);
  assert.equal(await read(item.target),manual.replace('one\n','ONE\n'));
});

test('source tracking migration cannot turn hand-written reviewed statuses into verified review authority', async () => {
  for(const decision of ['accepted','ignored']) {
    const item=await fixture(),created=service();await ready(created.api,item);
    for(const key of created.state.workspaceState.keys().filter(key=>key.includes('.source.')))await created.state.workspaceState.update(key,undefined);
    const changed=JSON.parse(await read(item.request));changed.request.forEach(entry=>{entry.status=decision;});
    await fs.writeFile(item.request.fsPath,JSON.stringify(changed));
    const manual='one\nmanual gray context\nthree\n';await fs.writeFile(item.target.fsPath,manual);
    const raw=await read(item.request),writes=sourceWrites.length;
    const state=await service(created.state).api.getState(item.request);
    assert.equal(state.verified,false);assert.ok(state.error||state.verificationIssue);
    assert.equal(await read(item.target),manual);assert.equal(await read(item.request),raw);assert.equal(sourceWrites.length,writes);
  }
});

test('source tracking retries one saved gray edit during load or between load and inspection without writes', async () => {
  for(const changeAfterRead of [1,2]) {
    const item=await fixture(),created=service();const old=await ready(created.api,item),raw=await read(item.request),writes=sourceWrites.length;
    const manual='heading\none\nchanged context\nthree\n',readFile=vscode.workspace.fs.readFile;let reads=0,injected=false,state;
    vscode.workspace.fs.readFile=async uri=>{
      const bytes=await readFile(uri);
      if(uri.fsPath===item.target.fsPath&&++reads===changeAfterRead){injected=true;await fs.writeFile(item.target.fsPath,manual);}
      return bytes;
    };
    try {state=await ready(created.api,item);} finally {vscode.workspace.fs.readFile=readFile;}
    assert.equal(injected,true);assert.ok(reads<30,'A stable edit should settle after bounded retries');
    assert.notEqual(state.revision,old.revision);assert.equal(state.files[0].before,manual);
    assert.deepEqual(state.files[0].hunks.map(h=>h.oldStart),[2,4]);assert.ok(state.files[0].hunks.every(h=>!h.conflict));
    assert.equal(await read(item.request),raw);assert.equal(await read(item.target),manual);assert.equal(sourceWrites.length,writes);
    await created.api.decide(item.request,item.relative,state.files[0].hunks[1].id,'accepted',state.revision);
    assert.equal(await read(item.target),manual.replace('three\n','THREE\n'));
  }
});

test('source tracking bounds refresh retries while the source keeps changing and recovers once it settles', async () => {
  const item=await fixture(),created=service();await ready(created.api,item);
  const raw=await read(item.request),writes=sourceWrites.length,readFile=vscode.workspace.fs.readFile;let reads=0,state;
  vscode.workspace.fs.readFile=async uri=>{
    const bytes=await readFile(uri);
    if(uri.fsPath===item.target.fsPath){if(++reads>40)throw Error('Test stopped an unbounded refresh');await fs.writeFile(item.target.fsPath,'one\nmanual context '+reads+'\nthree\n');}
    return bytes;
  };
  try {state=await created.api.getState(item.request);} finally {vscode.workspace.fs.readFile=readFile;}
  assert.equal(state.verified,false);assert.ok(state.error||state.verificationIssue);assert.ok(reads<=30,'Continuous writes must not cause unbounded retry');
  assert.equal(sourceWrites.length,writes);assert.equal(await read(item.request),raw);
  state=await ready(created.api,item);assert.equal(state.files[0].issue,undefined);assert.ok(state.files[0].hunks.every(h=>!h.conflict));
  assert.equal(await read(item.target),'one\nmanual context '+reads+'\nthree\n');
});

test('source tracking adopts a gray edit before committing an already selected Accept without dropping that edit', async () => {
  const item=await fixture(),created=service();const state=await ready(created.api,item),id=state.files[0].hunks[1].id;
  const manual='heading\none\nmanual context\nthree\n',commit=created.api.commitReview.bind(created.api);let injected=false;
  // Inject after the action validated its preview revision, before the guarded
  // transaction inspects the source. This models saving in another editor.
  created.api.commitReview=async(...args)=>{created.api.commitReview=commit;injected=true;await fs.writeFile(item.target.fsPath,manual);return commit(...args);};
  await created.api.decide(item.request,item.relative,id,'accepted',state.revision);
  assert.equal(injected,true);assert.deepEqual(await statuses(item),['pending','accepted']);
  assert.equal(await read(item.target),manual.replace('three\n','THREE\n'));assert.equal(journals(created.state).length,0);
  const latest=await ready(created.api,item);await created.api.undo(item.request,item.relative,id,latest.revision);
  assert.equal(await read(item.target),manual);
});

test('source tracking rejects a selected red edit before commit and leaves other pending blocks available', async () => {
  const item=await fixture(),created=service();const state=await ready(created.api,item),ids=state.files[0].hunks.map(h=>h.id);
  const manual='one\ncontext\nmanually changed selected original\n',raw=await read(item.request),writes=sourceWrites.length;
  const commit=created.api.commitReview.bind(created.api);
  created.api.commitReview=async(...args)=>{created.api.commitReview=commit;await fs.writeFile(item.target.fsPath,manual);return commit(...args);};
  await assert.rejects(created.api.decide(item.request,item.relative,ids[1],'accepted',state.revision),/changed inside|pending block|ambiguous/i);
  assert.equal(await read(item.request),raw);assert.equal(await read(item.target),manual);assert.equal(sourceWrites.length,writes);
  const latest=await ready(created.api,item);assert.equal(latest.files[0].issue,undefined);
  assert.equal(latest.files[0].hunks[0].conflict,undefined);assert.ok(latest.files[0].hunks[1].conflict);
  await created.api.decide(item.request,item.relative,ids[0],'accepted',latest.revision);
  assert.equal(await read(item.target),manual.replace('one\n','ONE\n'));assert.deepEqual(await statuses(item),['accepted','pending']);
});

test('external dirty original pauses synchronization until save and unknown imports never relocate themselves', async () => {
  const item=await fixture(),created=service();let state=await ready(created.api,item);const old=state.revision;
  const document=await vscode.workspace.openTextDocument(item.target);document.isDirty=true;
  try {
    const paused=await created.api.getState(item.request);assert.equal(paused.verified,false);assert.match(paused.files[0].issue,/unsaved/i);
    await assert.rejects(created.api.decide(item.request,item.relative,state.files[0].hunks[0].id,'accepted',old),/unsaved/i);
    await fs.writeFile(item.target.fsPath,'header\n'+item.before);
  } finally {document.isDirty=false;}
  state=await ready(created.api,item);assert.equal(state.files[0].hunks[0].oldStart,2);assert.notEqual(state.revision,old);
  const imported=await service().api.getState(item.request);assert.equal(imported.verified,false);assert.ok(imported.error);assert.equal(await read(item.target),'header\n'+item.before);
});

test('external source updates serialize with refresh and a late edit prevents source writes', async () => {
  const item=await fixture(),created=service();let state=await ready(created.api,item);
  await fs.writeFile(item.target.fsPath,'heading\n'+item.before);
  const views=await Promise.all(Array.from({length:5},()=>created.api.getState(item.request)));
  assert.ok(views.every(view=>view.verified));assert.equal(new Set(views.map(view=>view.revision)).size,1);
  state=views[0];const source=await read(item.target),request=await read(item.request),writes=sourceWrites.length;
  const update=created.state.workspaceState.update;let injected=false;
  created.state.workspaceState.update=async(key,value)=>{
    await update(key,value);
    if(!injected&&key.endsWith('.transaction')&&value){injected=true;await fs.writeFile(item.target.fsPath,source+'late edit\n');}
  };
  await assert.rejects(created.api.decide(item.request,item.relative,state.files[0].hunks[0].id,'accepted',state.revision),/original changed/i);
  assert.equal(sourceWrites.length,writes);assert.equal(await read(item.request),request);assert.equal(await read(item.target),source+'late edit\n');
  assert.equal(journals(created.state).length,0,'A prepared transaction that never wrote either file must not trap later review');
  const recovered=await ready(created.api,item);assert.equal(recovered.files[0].issue,undefined);assert.ok(recovered.files[0].hunks.every(h=>!h.conflict));
});

test('external gray edits survive interrupted accepted write and exact metadata-only recovery', async () => {
  const item=await fixture(),created=service();let state=await ready(created.api,item);
  const manual='heading\none\nmanual context\nthree\n';await fs.writeFile(item.target.fsPath,manual);state=await ready(created.api,item);
  created.requestFault.remaining=2;const writes=sourceWrites.length;
  await assert.rejects(created.api.decide(item.request,item.relative,state.files[0].hunks[0].id,'accepted',state.revision),/Injected RR/);
  assert.equal(await read(item.target),manual.replace('one\n','ONE\n'));assert.equal(journals(created.state).length,1);
  state=await ready(service(created.state).api,item);
  assert.deepEqual(await statuses(item),['accepted','pending']);assert.equal(journals(created.state).length,0);assert.equal(sourceWrites.length,writes+1);
  assert.equal(state.files[0].before,manual.replace('one\n','ONE\n'));
});


test('warm parsing and projection caches still reject changed JSON, dirty buffers and pending source conflicts', async () => {
  const item = await fixture(); const {api} = service();
  const original = await ready(api, item);
  await ready(api, item); await ready(api, item);
  const raw = await read(item.request), writes = sourceWrites.length;
  await fs.writeFile(item.request.fsPath, raw.replace('"ONE"', '"NEW"'));
  await assert.rejects(api.decide(item.request, item.relative, original.files[0].hunks[0].id, 'accepted', original.revision), /request changed/i);
  let latest = await ready(api, item);
  assert.notEqual(latest.revision, original.revision);
  assert.equal(latest.files[0].hunks[0].after, 'NEW\n');
  const document = await vscode.workspace.openTextDocument(item.target); document.isDirty = true;
  const dirty = await api.getState(item.request); assert.equal(dirty.verified, false); assert.match(dirty.verificationIssue, /unsaved/i);
  await assert.rejects(api.decide(item.request, item.relative, latest.files[0].hunks[0].id, 'accepted', latest.revision), /unsaved/i);
  document.isDirty = false;
  await fs.writeFile(item.target.fsPath, 'manual\ncontext\nthree\n');
  latest = await ready(api, item); assert.ok(latest.files[0].hunks[0].conflict);
  await assert.rejects(api.decide(item.request, item.relative, latest.files[0].hunks[0].id, 'accepted', latest.revision), /changed inside|conflict/i);
  assert.equal(sourceWrites.length, writes); assert.equal(await read(item.target), 'manual\ncontext\nthree\n');
  await fs.writeFile(item.request.fsPath, '{invalid');
  assert.match((await api.getState(item.request)).error, /JSON syntax error/);
});

test('inactive review snapshots leave the hot memento and restore after restart', async () => {
  const item = await fixture(), created = service();
  const original = await read(item.request);
  const first = await ready(created.api, item);
  const initialKeys = created.state.workspaceState.keys();
  const previous = initialKeys.map(k => created.state.workspaceState.get(k));
  await created.api.editPending(item.request, item.relative, first.files[0].hunks[0].id, 'Edited', first.revision);
  const edited = await read(item.request);
  // Adopt legacy state in place. Only the confirmed saved request is active.
  const storage = Uri.file(path.join(scratch, '.codex-history', 'migration'));
  created.state.storageUri = storage;
  const state = created.state.workspaceState;
  const restarted = service(created.state).api;
  let current = await ready(restarted, item);
  assert.equal(current.files[0].hunks[0].after, 'Edited\n');
  assert.equal(initialKeys.length, 2);
  for (const k of initialKeys) assert.match(state.get(k).archive, /^[a-f0-9]{64}$/);
  const count = () => state.keys().filter(k => !state.get(k)?.archive).length;
  assert.equal(count(), 2);
  await fs.writeFile(item.request.fsPath, original);
  current = await ready(service(created.state).api, item);
  assert.equal(current.revision, first.revision);
  assert.deepEqual(initialKeys.map(k => state.get(k)), previous);
  assert.equal(count(), 2);
  await fs.writeFile(item.request.fsPath, edited);
  current = await ready(restarted, item);
  const folder = path.join(storage.fsPath, 'review-history', restarted.reviewPrefix(item.request).split('.')[1]);
  const unused = path.join(folder, 'keep.txt');
  await fs.writeFile(unused, 'keep');
  assert.equal(await read(item.target), item.before);
  await restarted.deleteRequest(item.request);
  assert.deepEqual(state.keys(), []);
  assert.deepEqual(await fs.readdir(folder), ['keep.txt']);
});

test('an unavailable archive keeps the original inline, and corrupt history blocks writes', async () => {
  const item = await fixture(), {api,state} = service();
  const old = await read(item.request), first = await ready(api,item);
  const baseline = state.workspaceState.keys().find(k => k.includes('.baseline.'));
  state.storageUri = item.target; // A regular file cannot host an archive directory.
  await api.editPending(item.request,item.relative,first.files[0].hunks[0].id,'Revised',first.revision);
  await ready(api,item);
  assert.equal(state.workspaceState.get(baseline),item.before);
  state.storageUri = Uri.file(path.join(scratch,'.codex-history','corrupt'));
  await ready(api,item);
  const ref=state.workspaceState.get(baseline);
  const filename=path.join(state.storageUri.fsPath,'review-history',baseline.split('.')[1],ref.archive+'.gz');
  await fs.writeFile(filename,'bad data');
  await fs.writeFile(item.request.fsPath,old);
  await assert.rejects(api.decide(item.request,item.relative,first.files[0].hunks[0].id,'accepted',first.revision),/archived review/);
  assert.deepEqual(state.workspaceState.get(baseline),ref);
  assert.equal(await read(item.request),old);
  assert.equal(await read(item.target),item.before);
  assert.equal(journals(state).length,0);
});

test('a nonfinal Accept reuses the prepared request and avoids a redundant full reload before refresh',async t=>{
  const item=await fixture(), {api}=service();
  const view=await ready(api,item), reads={rr:0,source:0};
  const readFile=vscode.workspace.fs.readFile;
  t.mock.method(vscode.workspace.fs,'readFile',async uri=>{
    reads[uri.fsPath===item.request.fsPath?'rr':'source']++;
    return readFile(uri);
  });
  await api.decide(item.request,item.relative,view.files[0].hunks[0].id,'accepted',view.revision);
  const updated=await ready(api,item);
  assert.equal(updated.files[0].hunks[0].decision,'accepted');
  assert.ok(reads.rr<=8 && reads.source<=9,JSON.stringify(reads));
  assert.equal(await read(item.target),'ONE\ncontext\nthree\n');
});

test('decisions retain their persisted baseline without rewriting it and new proposal generations still survive restart', async () => {
  const item = await fixture(), state = context(), updates = [];
  const update = state.workspaceState.update;
  state.workspaceState.update = async (key, value) => {updates.push(key); await update(key, value);};
  const {api} = service(state); let view = await ready(api, item);
  updates.length = 0;
  await api.decide(item.request, item.relative, view.files[0].hunks[0].id, 'accepted', view.revision);
  assert.equal(updates.filter(key => key.includes('.baseline.')).length, 0, 'A status-only action has no immutable baseline storage roundtrip');
  assert.equal(updates.filter(key => key.endsWith('.transaction')).length, 2, 'Journal creation and cleanup still both persist');
  assert.equal(updates.filter(key => key.includes('.source.')).length, 1, 'The new tracked source still persists before journal cleanup');
  view = await ready(api, item); updates.length = 0;
  await api.editPending(item.request, item.relative, view.files[0].hunks[1].id, 'revised', view.revision);
  assert.equal(updates.filter(key => key.includes('.baseline.')).length, 1, 'A new proposal generation gets its own persisted baseline');
  view = await ready(service(state).api, item);
  assert.deepEqual(view.files[0].hunks.map(hunk => hunk.decision), ['accepted', 'pending']);
  assert.equal(view.files[0].hunks[1].after, 'revised\n');
  assert.equal(await read(item.target), 'ONE\ncontext\nthree\n');
});


test('acceptThrough accepts the inclusive visual prefix once while preserving reviewed and later entries', async () => {
  const before='one\ntwo\nthree\nfour\nfive\nsix\n';
  const entries=[5,1,4,2,3,6].map(line=>({line,before:['one','two','three','four','five','six'][line-1],after:['ONE','TWO','THREE','FOUR','FIVE','SIX'][line-1],status:'pending'}));
  const item=await fixture(before,entries),{api}=service();let state=await ready(api,item);
  const at=line=>state.files[0].hunks.find(h=>h.oldStart===line);
  await api.decide(item.request,item.relative,at(1).id,'accepted',state.revision);state=await ready(api,item);
  await api.decide(item.request,item.relative,at(2).id,'ignored',state.revision);state=await ready(api,item);
  const writes=sourceWrites.length;
  const result=await api.acceptThrough(item.request,item.relative,at(4).id,state.revision);
  assert.equal(sourceWrites.length-writes,1,'The whole prefix uses one source write');
  assert.equal(await read(item.target),'ONE\ntwo\nTHREE\nFOUR\nfive\nsix\n');
  assert.deepEqual(await statuses(item),['pending','accepted','accepted','ignored','accepted','pending']);
  assert.equal(result.completionPrompt,undefined);assert.equal(result.changed,true);
});

test('acceptThrough respects array order for insertions sharing a source anchor', async () => {
  const item=await fixture('head\nanchor\ntail\n',[
    {line:2,before:null,after:'first',status:'pending'},
    {line:2,before:null,after:'second',status:'pending'},
    {line:2,before:'anchor',after:'ANCHOR',status:'pending'},
    {line:3,before:'tail',after:'TAIL',status:'pending'}]);
  const {api}=service(),state=await ready(api,item);
  const anchor=state.files[0].hunks.find(h=>h.index===1);
  await api.acceptThrough(item.request,item.relative,anchor.id,state.revision);
  assert.equal(await read(item.target),'head\nfirst\nsecond\nanchor\ntail\n');
  assert.deepEqual(await statuses(item),['accepted','accepted','pending','pending']);
});

test('acceptThrough preserves adopted gray edits and prompts only when the selected prefix completes review', async () => {
  const item=await fixture();const {api}=service();let state=await ready(api,item);
  await fs.writeFile(item.target.fsPath,'header\none\ncontext\nthree\nmanual footer\n');state=await ready(api,item);
  const result=await api.acceptThrough(item.request,item.relative,state.files[0].hunks.at(-1).id,state.revision);
  assert.equal(await read(item.target),'header\nONE\ncontext\nTHREE\nmanual footer\n');
  assert.deepEqual(await statuses(item),['accepted','accepted']);
  assert.ok(result.completionPrompt);assert.equal(result.completionPrompt.revision,result.revision);
});

test('acceptThrough rejects a conflict in the prefix without partially accepting safe entries', async () => {
  const item=await fixture();const {api}=service();let state=await ready(api,item);
  await fs.writeFile(item.target.fsPath,'manual\ncontext\nthree\n');state=await ready(api,item);
  assert.ok(state.files[0].hunks[0].conflict);
  const raw=await read(item.request),source=await read(item.target),writes=sourceWrites.length;
  await assert.rejects(api.acceptThrough(item.request,item.relative,state.files[0].hunks[1].id,state.revision),/original changed|pending block|ambiguous/i);
  assert.equal(await read(item.request),raw);assert.equal(await read(item.target),source);assert.equal(sourceWrites.length,writes);
});

test('acceptThrough ignores later conflicts outside its selected prefix', async () => {
  const item=await fixture();const {api}=service();let state=await ready(api,item);
  await fs.writeFile(item.target.fsPath,'one\ncontext\nmanual\n');state=await ready(api,item);
  assert.ok(state.files[0].hunks[1].conflict);
  await api.acceptThrough(item.request,item.relative,state.files[0].hunks[0].id,state.revision);
  assert.equal(await read(item.target),'ONE\ncontext\nmanual\n');assert.deepEqual(await statuses(item),['accepted','pending']);
});

test('acceptThrough rejects stale, dirty, untrusted, missing and resolved anchors without writes', async () => {
  for(const kind of ['request','source','dirty-source','dirty-request','untrusted','missing','resolved','invalid-draft']) {
    const item=await fixture(),{api}=service();let state=await ready(api,item);let anchor=state.files[0].hunks[0].id;
    if(kind==='resolved'){await api.decide(item.request,item.relative,anchor,'ignored',state.revision);state=await ready(api,item);}
    if(kind==='request')await fs.appendFile(item.request.fsPath,' ');
    if(kind==='source')await fs.writeFile(item.target.fsPath,'manual\ncontext\nthree\n');
    if(kind==='dirty-source')(await vscode.workspace.openTextDocument(item.target)).isDirty=true;
    if(kind==='dirty-request')(await vscode.workspace.openTextDocument(item.request)).isDirty=true;
    if(kind==='untrusted')vscode.workspace.isTrusted=false;
    if(kind==='missing')anchor='absent';
    const raw=await read(item.request),source=await read(item.target),writes=sourceWrites.length;
    try {await assert.rejects(api.acceptThrough(item.request,item.relative,anchor,state.revision,kind==='invalid-draft'?'bad\0text':undefined));}
    finally {vscode.workspace.isTrusted=true;}
    assert.equal(await read(item.request),raw,kind);assert.equal(await read(item.target),source,kind);assert.equal(sourceWrites.length,writes,kind);
  }
});

test('acceptThrough atomically includes the current multiline draft and keeps other accepted changes on Undo', async () => {
  const item=await fixture('one\ntwo\nthree\nfour\n',[
    {line:1,before:'one',after:'ONE',status:'pending'},
    {line:2,before:'two',after:'TWO',status:'pending'},
    {line:4,before:'four',after:'FOUR',status:'pending'}]);
  const {api}=service();let state=await ready(api,item);const writes=sourceWrites.length;
  await api.acceptThrough(item.request,item.relative,state.files[0].hunks[1].id,state.revision,'edited\nsecond');
  assert.equal(sourceWrites.length-writes,1);assert.equal(await read(item.target),'ONE\nedited\nsecond\nthree\nfour\n');
  assert.deepEqual(await statuses(item),['accepted','accepted','pending']);state=await ready(api,item);
  await api.undo(item.request,item.relative,state.files[0].hunks.find(h=>h.index===1).id,state.revision);
  assert.equal(await read(item.target),'ONE\ntwo\nthree\nfour\n');assert.deepEqual(await statuses(item),['accepted','pending','pending']);
});

test('acceptThrough no-op draft removal remaps unordered JSON indices without deciding the shifted later entry', async () => {
  const item=await fixture('one\ntwo\nthree\nfour\n',[
    {line:3,before:'three',after:'THREE',status:'pending'},
    {line:1,before:'one',after:'ONE',status:'pending'},
    {line:2,before:'two',after:'TWO',status:'pending'},
    {line:4,before:'four',after:'FOUR',status:'pending'}]);
  const {api}=service();const state=await ready(api,item);
  await api.acceptThrough(item.request,item.relative,state.files[0].hunks.find(h=>h.oldStart===3).id,state.revision,'three');
  assert.equal(await read(item.target),'ONE\nTWO\nthree\nfour\n');assert.deepEqual(await statuses(item),['accepted','accepted','pending']);
  assert.deepEqual(JSON.parse(await read(item.request)).request.map(entry=>entry.line),[1,2,4]);
  const solo=await fixture('old\n',[{line:1,before:'old',after:'new',status:'pending'}]);const initial=await ready(api,solo),writes=sourceWrites.length;
  const result=await api.acceptThrough(solo.request,solo.relative,initial.files[0].hunks[0].id,initial.revision,'old');
  assert.ok(result.completionPrompt);assert.deepEqual(await statuses(solo),[]);assert.equal(sourceWrites.length,writes);assert.equal(await read(solo.target),'old\n');
});

test('acceptThrough recovers an interrupted prefix status save without replaying source changes', async () => {
  const item=await fixture(),created=service();const initial=await ready(created.api,item),writes=sourceWrites.length;
  created.requestFault.remaining=2;
  await assert.rejects(created.api.acceptThrough(item.request,item.relative,initial.files[0].hunks[1].id,initial.revision),/Injected RR failure/);
  assert.equal(await read(item.target),'ONE\ncontext\nTHREE\n');assert.equal(sourceWrites.length-writes,1);
  const restarted=service(created.state);await ready(restarted.api,item);
  assert.deepEqual(await statuses(item),['accepted','accepted']);assert.equal(sourceWrites.length-writes,1);assert.equal(journals(created.state).length,0);
});


async function assertReviewNavigation(api, item, state, expectedLines) {
  const raw = await read(item.request), source = await read(item.target), writes = sourceWrites.length;
  const jumps = [];
  api.sourcePdfs.open = async (input, column, validate) => {
    assert.equal(await validate(), true);
    assert.equal(input.targetPath, item.target.fsPath);
    assert.equal(column, 4);
    jumps.push(input.line);
  };
  const hunks = state.files[0].hunks;
  assert.equal(hunks.length, expectedLines.length);
  for (const [index, hunk] of hunks.entries()) {
    const opens = sourceNavigations.length;
    await api.openTargetPdf(item.request, item.relative, hunk.id, state.revision, 4);
    assert.equal(sourceNavigations.length, opens, 'PDF navigation leaves TeX closed');
    await api.openTargetLine(item.request, item.relative, hunk.id, state.revision, 4);
    const {options} = sourceNavigations.at(-1);
    assert.equal(options.selection.start.line + 1, expectedLines[index]);
    assert.equal(options.preserveFocus, true);
  }
  assert.deepEqual(jumps, expectedLines);
  assert.equal(await read(item.request), raw);
  assert.equal(await read(item.target), source);
  assert.equal(sourceWrites.length, writes);
}

test('resolved TeX and PDF links follow the saved ranges through closure, reload and manual edits', async () => {
  const item = await fixture('head\nexpand\nkeep\ndrop\ntail\n', [
    {line:2, before:'expand', after:'one\ntwo', status:'pending'},
    {line:3, before:null, after:'insert a\ninsert b', status:'pending'},
    {line:3, before:'keep', after:'other', status:'pending'},
    {line:4, before:'drop', after:null, status:'pending'},
    {line:5, before:'tail', after:null, status:'pending'}
  ], true, 'tex');
  const first = service();
  let state = await ready(first.api, item);
  const ids = state.files[0].hunks.map(h => h.id);
  for (const [index, decision] of ['accepted','accepted','ignored','accepted','ignored'].entries()) {
    await first.api.decide(item.request, item.relative, ids[index], decision, state.revision);
    state = await ready(first.api, item);
    if (index === 3) await assertReviewNavigation(first.api, item, state, [2,4,6,7,7]);
  }
  const {api} = service(first.state);
  await fs.writeFile(item.target.fsPath, 'manual\nhead\none\ntwo\ninsert a\ninsert b\nrevised keep\ntail\n');
  state = await ready(api, item);
  assert.equal(state.closed, true);
  assert.ok(state.files[0].hunks[2].undoBlocked);
  await assertReviewNavigation(api, item, state, [3,5,7,8,8]);
});

test('resolved navigation retains numbered tags for appended lines and empty anchors at EOF', async () => {
  for (const [before, line, remove, decision, expected] of [
    ['first\nlast\n', 3, null, 'accepted', 3], ['first\nlast', 3, null, 'accepted', 3],
    ['\uFEFFfirst\r\nlast', 3, null, 'accepted', 3], ['first\nlast', 3, null, 'ignored', 2],
    ['first\nlast\n', 3, null, 'ignored', 2], ['first\nlast\n', 2, 'last', 'accepted', 1],
    ['first\nlast', 2, 'last', 'accepted', 1], ['last\n', 1, 'last', 'accepted', 1]
  ]) {
    const item = await fixture(before, [{line, before:remove, after:remove ? null : 'one\ntwo',
      status:'pending', tags:['move-1']}], true, 'tex');
    const {api} = service();
    const initial = await ready(api, item);
    assert.deepEqual(initial.files[0].hunks[0].tags, ['move-1']);
    assert.equal(initial.files[0].hunks[0].displayTags, undefined);
    await api.decide(item.request, item.relative, initial.files[0].hunks[0].id, decision, initial.revision);
    const state = await ready(api, item);
    assert.equal(state.closed, true);
    assert.deepEqual(state.files[0].hunks[0].displayTags, ['move-1']);
    assert.equal(state.files[0].hunks[0].tags, undefined);
    assert.ok(!JSON.stringify(state).includes('undoTags'));
    await assertReviewNavigation(api, item, state, [expected]);
  }
});

test('pure insertions open TeX and PDF at the same source position, including appends and an empty file', async () => {
  for (const [before, insertAt, expected] of [
    ['first\nlast\n', 1, 1], ['\uFEFFfirst\r\nlast\r\n', 2, 2],
    ['first\nlast\n', 3, 2], ['first\nlast', 3, 2], ['', 1, 1]
  ]) {
    const item = await fixture(before, [{line: insertAt, before: null, after: 'one\ntwo', status: 'pending'}], true, 'tex');
    const {api} = service(), state = await ready(api, item), id = state.files[0].hunks[0].id;
    const raw = await read(item.request), opens = sourceNavigations.length, writes = sourceWrites.length, jumps = [];
    api.sourcePdfs.open = async (input, column, validate) => {
      assert.equal(await validate(), true);
      jumps.push([input.targetPath, input.line, column]);
    };
    await api.openTargetPdf(item.request, item.relative, id, state.revision, 4);
    assert.deepEqual(jumps, [[item.target.fsPath, expected, 4]]);
    assert.equal(sourceNavigations.length, opens, 'PDF must not show a source editor');
    await api.openTargetLine(item.request, item.relative, id, state.revision, 4);
    const {options} = sourceNavigations.at(-1);
    assert.equal(options.selection.start.line, expected - 1);
    assert.equal(options.viewColumn, 4);
    assert.equal(options.preserveFocus, true);
    assert.equal(await read(item.target), before);
    assert.equal(await read(item.request), raw);
    assert.equal(sourceWrites.length, writes);
  }
});

test('insertion navigation follows earlier approvals and manual edits before and after Clean', async () => {
  const item = await fixture('head\nmiddle\ntail\n', [
    {line:1,before:'head',after:'one\ntwo',status:'pending'},
    {line:3,before:null,after:'new',status:'pending'}
  ], true, 'tex');
  const {api} = service();
  const initial = await ready(api, item);
  await api.decide(item.request, item.relative, initial.files[0].hunks[0].id, 'accepted', initial.revision);
  await fs.writeFile(item.target.fsPath, 'manual\n' + await read(item.target));
  const check = async () => {
    const state = await ready(api, item), id = state.files[0].hunks.at(-1).id, jumps = [];
    api.sourcePdfs.open = async input => jumps.push(input.line);
    await api.openTargetPdf(item.request, item.relative, id, state.revision);
    assert.deepEqual(jumps, [5]);
    await api.openTargetLine(item.request, item.relative, id, state.revision);
    assert.equal(sourceNavigations.at(-1).options.selection.start.line, 4);
    return state.revision;
  };
  await api.cleanRequest(item.request, item.relative, await check());
  await check();
});

test('PDF navigation sends the mapped original line to the adjacent viewer without opening TeX', async () => {
  const item = await fixture('head\nold\ncontext\nfocus\n', [
    {line: 2, before: 'old', after: 'new\nextra', status: 'pending'},
    {line: 4, before: 'focus', after: 'FOCUS', status: 'pending'}], true, 'tex');
  const first = service();
  let state = await ready(first.api, item);
  await first.api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision);
  await fs.writeFile(item.target.fsPath, 'manual header\n' + await read(item.target));
  await ready(first.api, item);
  const {api} = service(first.state);
  state = await ready(api, item);
  const raw = await read(item.request), source = await read(item.target), writes = sourceWrites.length;
  const commands = pdfCommands.length, opens = sourceNavigations.length, shown = [];
  api.sourcePdfs.open = async (input, column, validate) => {
    assert.equal(await validate(), true);
    shown.push({input, column});
  };
  const id = state.files[0].hunks[1].id;
  await api.openTargetPdf(item.request, item.relative, id, state.revision);
  assert.equal(shown.length, 1);
  const {input, column} = shown[0];
  assert.equal(column, vscode.ViewColumn.Beside);
  assert.equal(input.workspaceRoot, scratch);
  assert.equal(input.targetPath, item.target.fsPath);
  assert.equal(input.source, source);
  assert.equal(input.line, 6, 'SyncTeX uses a 1-based line after accepted and external edits');
  assert.equal(source.split('\n')[input.line - 1], 'focus');
  assert.equal(sourceNavigations.length, opens, 'even a temporary TeX tab would replace the preview');
  assert.equal(pdfCommands.length, commands, 'no Workshop command, build or viewer switch');
  await api.openTargetLine(item.request, item.relative, id, state.revision, 4);
  assert.equal(sourceNavigations.length, opens + 1);
  const {options} = sourceNavigations.at(-1);
  assert.equal(options.selection.start.line, input.line - 1);
  assert.equal(options.viewColumn, 4); assert.equal(options.preserveFocus, true); assert.equal(options.preview, false);
  assert.equal(shown.length, 1, 'TeX navigation never opens the PDF viewer');
  assert.equal(sourceWrites.length, writes);
  assert.equal(await read(item.request), raw); assert.equal(await read(item.target), source);
});

test('PDF navigation still waiting for SyncTeX cannot replace a later TeX selection', async () => {
  const item = await fixture(undefined, undefined, true, 'tex'), {api} = service(), state = await ready(api, item);
  const [first, second] = state.files[0].hunks;
  const started = pdfProgressGate(), release = pdfProgressGate(), opens = sourceNavigations.length;
  let showPdf;
  api.sourcePdfs.open = async (_input, _column, validate) => {
    started.resolve();
    await release.promise;
    showPdf = await validate();
  };
  const pending = api.openTargetPdf(item.request, item.relative, first.id, state.revision, 3);
  try {
    await Promise.race([started.promise, pending.then(() => assert.fail('Viewer was never reached'))]);
    await api.openTargetLine(item.request, item.relative, second.id, state.revision, 3);
  } finally {release.resolve(); await pending;}
  assert.equal(showPdf, false);
  assert.equal(sourceNavigations.length, opens + 1);
  assert.equal(sourceNavigations.at(-1).options.selection.start.line, 2);
});

test('PDF navigation requires a trusted LaTeX target before resolving a PDF', async () => {
  for (const kind of ['untrusted', 'not-tex', 'language']) {
    const item = await fixture(undefined, undefined, true, kind === 'not-tex' ? 'py' : 'tex');
    const {api} = service(), state = await ready(api, item);
    const raw = await read(item.request), source = await read(item.target), start = pdfCommands.length, opens = sourceNavigations.length;
    api.sourcePdfs.open = async () => assert.fail('Invalid navigation reached the PDF viewer');
    vscode.workspace.isTrusted = kind !== 'untrusted';
    if (kind === 'language') (await vscode.workspace.openTextDocument(item.target)).languageId = 'plaintext';
    try {
      await assert.rejects(api.openTargetPdf(item.request, item.relative, state.files[0].hunks[0].id, state.revision),
        /Trust this workspace|LaTeX source files only|LaTeX language mode/);
    } finally {vscode.workspace.isTrusted = true;}
    assert.equal(pdfCommands.length, start); assert.equal(sourceNavigations.length, opens);
    assert.equal(await read(item.request), raw); assert.equal(await read(item.target), source);
  }
});

test('PDF navigation shares original-line guards and never dispatches commands for invalid requests', async () => {
  for(const kind of ['revision','source','dirty-source','dirty-request','stale-model','unknown-hunk','unknown-file','pre-decision-revision']) {
    const item=await fixture(undefined,undefined,true,'tex');
    const {api}=service();let state=await ready(api,item),hunkId=state.files[0].hunks[0].id,dirty;
    if(kind==='source')await fs.writeFile(item.target.fsPath,'external\n'+item.before);
    if(kind.startsWith('dirty-')) {dirty=await vscode.workspace.openTextDocument(kind==='dirty-source'?item.target:item.request);dirty.isDirty=true;}
    if(kind==='stale-model') {dirty=await vscode.workspace.openTextDocument(item.target);dirty.staleText='outdated model';}
    if(kind==='pre-decision-revision') await api.decide(item.request,item.relative,hunkId,'ignored',state.revision);
    const raw=await read(item.request),source=await read(item.target),start=pdfCommands.length,opens=sourceNavigations.length;
    api.sourcePdfs.open = async () => assert.fail('Invalid navigation reached the PDF viewer');
    try {
      await assert.rejects(api.openTargetPdf(item.request,kind==='unknown-file'?'../outside.tex':item.relative,
        kind==='unknown-hunk'?'missing':hunkId,kind==='revision'?'obsolete':state.revision),
        /request changed|original has changed|unsaved|Save the .rr|original changed|existing original line|Unknown request file/i);
    } finally {if(dirty){dirty.isDirty=false;delete dirty.staleText;}}
    assert.equal(pdfCommands.length,start);assert.equal(sourceNavigations.length,opens);
    assert.equal(await read(item.request),raw);assert.equal(await read(item.target),source);
  }
});

test('PDF navigation rechecks the source, request and trust before displaying the result without a TeX fallback', async () => {
  for (const kind of ['source', 'request', 'dirty', 'untrusted', 'view-error', 'synctex-error']) {
    const item = await fixture(undefined, undefined, true, 'tex'), {api} = service(), state = await ready(api, item);
    const start = pdfCommands.length, writes = sourceWrites.length, opens = sourceNavigations.length;
    let shown = false;
    api.sourcePdfs.open = async (_input, _column, validate) => {
      if (kind === 'source') await fs.writeFile(item.target.fsPath, 'external\n' + item.before);
      if (kind === 'request') {
        const raw = JSON.parse(await read(item.request));
        raw.request[0].after = 'changed';
        await fs.writeFile(item.request.fsPath, JSON.stringify(raw));
      }
      if (kind === 'dirty') (await vscode.workspace.openTextDocument(item.target)).isDirty = true;
      if (kind === 'untrusted') vscode.workspace.isTrusted = false;
      if (kind === 'view-error') throw Error('PDF unavailable');
      if (kind === 'synctex-error') throw Error('SyncTeX unavailable');
      await validate();
      shown = true;
    };
    try {
      await assert.rejects(api.openTargetPdf(item.request, item.relative, state.files[0].hunks[0].id, state.revision),
        /request changed|original (?:has )?changed|unsaved|trust|PDF unavailable|SyncTeX unavailable/i);
    } finally {
      vscode.workspace.isTrusted = true;
      const document = documents.get(item.target.toString());
      if (document) document.isDirty = false;
    }
    assert.equal(shown, false); assert.equal(pdfCommands.length, start);
    assert.equal(sourceNavigations.length, opens); assert.equal(sourceWrites.length, writes);
  }
});

// Host tests exercise real source/RR/sidecar files; compiler/form internals have
// their own artifact tests and are injected here to make transaction faults exact.
async function automaticPdfFixture(t, hooks = {}, confirm = async () => 'Allow for This Folder') {
  const item = await fixture(undefined, undefined, false, 'tex');
  const fake = fakePdfTools(hooks), created = service(undefined, undefined, fake.tools);
  const host = new McpHost(created.state, created.api, async () => {}, () => false);
  const warning = vscode.window.showWarningMessage, find = vscode.workspace.findFiles;
  vscode.window.showWarningMessage = confirm;
  vscode.workspace.findFiles = async () => [item.request];
  t.after(() => {vscode.window.showWarningMessage = warning; vscode.workspace.findFiles = find; created.api.dispose();});
  const call = (method, args = {}) => host.handler(method, args, Uri.file(scratch).toString());
  const {requestId, revision} = (await call('list_requests')).requests[0];
  return {item, created, host, call, args: {requestId, revision}, calls: fake.calls, tools: fake.tools};
}

async function waitForPdf(call, {buildId}, done = result => result.status !== 'running') {
  const start = Date.now();
  while (Date.now() - start < 60000) {
    const job = await call('get_pdf_build', {buildId});
    if (done(job)) return job;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('PDF job did not settle');
}

test('MCP PDF omissions report original zero-based indices and the visible change number', async t => {
  const {item, call, args, tools} = await automaticPdfFixture(t);
  const compile = tools.compile, original = await read(item.request);
  tools.compile = async (...input) => {
    const result = await compile(...input);
    return {...result, anchors: result.anchors.slice(0, 1), omittedEntryIds: [result.anchors[1].entryId]};
  };
  const result = await waitForPdf(call, await call('generate_pdf', args));
  assert.equal(result.status, 'created', result.error);
  assert.equal(result.anchorCount, 1);
  assert.equal(result.omittedCount, 1);
  assert.deepEqual(result.omittedEntryIndexes, [1]);
  assert.match(result.warnings[0], /Skipped change 2\b.*\.rr.*pending/i);
  assert.equal(await read(item.request), original);
  assert.equal(await read(item.target), item.before);
});

test('MCP PDF returns immediately, asks once, deduplicates and opens only its own unchanged PDF', async t => {
  let resolve, prompts = 0;
  const {item, created, call, args, calls} = await automaticPdfFixture(t, {}, () => {
    prompts++;
    return new Promise(done => {resolve = done;});
  });
  const before = await read(item.request);
  assert.equal((await call('capabilities')).automaticPdfBuilds, 'ask');
  await assert.rejects(call('generate_pdf', {...args, revision: 'a'.repeat(64)}), {code: 'REQUEST_CHANGED'});
  await assert.rejects(call('generate_pdf', {...args, confirm: true}), {code: 'INVALID_ARGUMENT'});
  const start = await call('generate_pdf', args);
  assert.equal(start.status, 'running');
  await waitForPdf(call, start, job => job.stage === 'confirming' && resolve);
  assert.equal((await call('generate_pdf', args)).buildId, start.buildId);
  assert.equal(created.api.getPdfGenerationProgress(item.request).buildId, start.buildId);
  assert.equal(calls.compile.length, 0);
  await assert.rejects(call('open_pdf_review', {buildId: start.buildId}), {code: 'PDF_NOT_READY'});
  resolve('Allow for This Folder');
  const result = await waitForPdf(call, start);
  assert.equal(result.status, 'created', result.error);
  assert.equal(result.pdfPath, item.relative + '.rr.pdf');
  assert.equal(result.anchorCount, 2);
  assert.equal(result.omittedCount, 0);
  assert.deepEqual(result.omittedEntryIndexes, []);
  assert.equal((await call('capabilities')).automaticPdfBuilds, 'allowed');
  assert.equal((await call('open_pdf_review', {buildId: start.buildId})).opened, true);
  assert.equal(pdfCommands.at(-1).command, 'vscode.openWith');
  const again = await waitForPdf(call, await call('generate_pdf', args));
  assert.equal(again.status, 'created', again.error);
  assert.equal(prompts, 1);
  assert.equal(calls.compile.length, 2);
  await assert.rejects(call('open_pdf_review', {buildId: start.buildId}), /changed/);
  const file = item.request.fsPath + '.pdf';
  const returned = JSON.parse(await fs.readFile(file, 'utf8'));
  returned.decisions[returned.manifest.entries[0].id] = 'accepted';
  await fs.writeFile(file, JSON.stringify(returned));
  const blocked = await waitForPdf(call, await call('generate_pdf', args));
  assert.equal(blocked.status, 'failed');
  assert.equal(blocked.canRetry, false);
  assert.match(blocked.error, /existing PDF/);
  assert.equal(calls.compile.length, 2);
  assert.equal(await fs.readFile(file, 'utf8'), JSON.stringify(returned));
  assert.equal(await read(item.request), before);
  assert.equal(await read(item.target), item.before);
});

test('MCP PDF refusal, deferred consent and cancellation never escalate or relaunch a stopped job', async t => {
  let resolve;
  const {item, calls, call, args, created} = await automaticPdfFixture(t, {}, () => new Promise(done => {resolve = done;}));
  const first = await call('generate_pdf', args);
  const {buildId} = first;
  await waitForPdf(call, first, job => job.stage === 'confirming' && resolve);
  await assert.rejects(call('get_pdf_build', {buildId: 'unknown'}), {code:'UNKNOWN_PDF_BUILD'});
  await call('cancel_pdf_build', {buildId});
  assert.equal((await waitForPdf(call, first)).status, 'cancelled');
  resolve('Allow for This Folder');
  await new Promise(done => setImmediate(done));
  assert.equal((await call('capabilities')).automaticPdfBuilds, 'ask');
  assert.equal(created.api.isPdfGenerationActive(), false);
  await assert.rejects(call('generate_pdf', {...args, retryOf: buildId}), {code:'PDF_RETRY_UNAVAILABLE'});
  vscode.window.showWarningMessage = async () => 'Disable';
  assert.equal((await waitForPdf(call, await call('generate_pdf', args))).status, 'cancelled');
  await assert.rejects(call('generate_pdf', args), {code:'PDF_AUTOMATION_DISABLED'});
  assert.equal(calls.compile.length, 0);
  await assert.rejects(fs.stat(item.request.fsPath + '.pdf'), {code:'ENOENT'});
});

test('MCP PDF keeps bounded logs, diagnoses the right entry and caps comparison retries', async t => {
  const {item, call, args, calls} = await automaticPdfFixture(t, {compile: async (_input, report, _signal, log) => {
    report({stage:'diffing', message:'Comparing'});
    log('x'.repeat(70000));
    throw Error('latexdiff could not preserve the review boundaries for change 2 at source line 3.');
  }});
  let job = await waitForPdf(call, await call('generate_pdf', args));
  assert.equal(job.status, 'failed');
  assert.match(job.log, /Earlier build output omitted/);
  assert.ok(job.log.length < 66000);
  assert.deepEqual(job.diagnostic, {kind:'comparison', action:'retry_comparison', changeNumber:2, sourceLine:3, entryIndex:1});
  for (let n = 1; n <= 3; ++n) {
    assert.equal(job.canRetry, true);
    const retry = {...args, retryOf: job.buildId};
    job = await waitForPdf(call, await call('generate_pdf', retry));
    assert.equal((await call('generate_pdf', retry)).buildId, job.buildId);
    assert.equal(job.attempt, n + 1);
  }
  assert.equal(job.canRetry, false);
  assert.equal(job.retriesLeft, 0);
  await assert.rejects(call('generate_pdf', {...args, retryOf: job.buildId}), {code:'PDF_RETRY_UNAVAILABLE'});
  assert.deepEqual(calls.compile.map(x => x.recoveryAttempt), [undefined, 1, 2, 3]);
  assert.deepEqual(calls.compile.map(x => x.recoveryEntry), [undefined, 1, 1, 1]);
  assert.ok(calls.compile.every(x => x.autoRecover === false), 'MCP retries must not start a nested UI retry loop');
  assert.equal(await read(item.target), item.before);
  assert.deepEqual(await statuses(item), ['pending','pending']);
});

test('MCP PDF reports the original position when comparison retries are exhausted', async t => {
  const message = 'latexdiff split a LaTeX environment or math delimiter in change 2 at source line 3.';
  const {item, call, args, calls} = await automaticPdfFixture(t, {compile: async (input, report) => {
    report({stage:'diffing', message:'Comparing'});
    if (!input.recoveryAttempt) throw Error(message);
    throw Error('No distinct safe comparison remains. ' + message);
  }});
  const first = await waitForPdf(call, await call('generate_pdf', args));
  const job = await waitForPdf(call, await call('generate_pdf', {...args, retryOf:first.buildId}));
  assert.equal(job.status, 'failed');
  assert.deepEqual(job.diagnostic, {kind:'comparison', action:'stop', changeNumber:2, sourceLine:3, entryIndex:1});
  assert.equal(job.canRetry, false);
  assert.ok(job.log.includes(message));
  assert.equal(calls.compile[0].failedComparisons, calls.compile[1].failedComparisons);
  await assert.rejects(call('generate_pdf', {...args, retryOf:job.buildId}), {code:'PDF_RETRY_UNAVAILABLE'});
  assert.equal(calls.compile.length, 2);
  assert.equal(await read(item.target), item.before);
  assert.deepEqual(await statuses(item), ['pending','pending']);
});

test('MCP PDF resumes a verified correction with fresh request identity, revision and unchanged decisions', async t => {
  const {item, call, args} = await automaticPdfFixture(t, {compile: async (input, report) => {
    report({stage:'compiling', message:'Compiling'});
    if (!input.recoveryAttempt) throw Error('Compiler error in change 2 at source line 3. review.tex:412: Undefined control sequence.');
    assert.equal(input.entries[1].after, 'Fixed\n');
  }});
  const failed = await waitForPdf(call, await call('generate_pdf', args));
  assert.equal(failed.diagnostic.action, 'inspect_tex');
  assert.equal(failed.diagnostic.reviewLine, 412);
  assert.equal(failed.diagnostic.sourceLine, 3);
  const repair = {...args, repairOf:failed.buildId};
  const before = await read(item.request);
  for (const invalid of [
    {remove:[1]}, {replace:[{entryIndex:0,line:1,before:'one',after:'Other'}]},
    {replace:[{entryIndex:1,line:3,before:'three',after:null}]},
    {replace:[{entryIndex:1,line:3,before:'three',after:'Fixed',reason:'Changed'}]},
    {replace:[{entryIndex:1,line:3,before:'three',after:'Fixed'}],remove:[0]},
  ]) await assert.rejects(call('update_request', {...repair,...invalid}), {code:'PDF_REPAIR_UNAVAILABLE'});
  assert.equal(await read(item.request), before);
  const updated = await call('update_request', {...repair, replace:[{entryIndex:1, line:3, before:'three', after:'Fixed'}]});
  assert.notEqual(updated.requestId, args.requestId);
  const result = await waitForPdf(call, await call('generate_pdf', {requestId:updated.requestId,
    revision:updated.revision, retryOf:failed.buildId}));
  assert.equal(result.status, 'created', result.error);
  assert.equal(result.anchorCount, 2);
  assert.equal(result.attempt, 2);
  assert.equal(await read(item.target), item.before);
  assert.deepEqual(await statuses(item), ['pending','pending']);
  assert.equal(JSON.parse(await read(item.request)).request[0].after, 'ONE');
});

test('MCP PDF permission is local to the selected folder and revocation stops an active build', async t => {
  let started;
  const active = new Promise(done => {started = done;});
  const {call, args, host, item} = await automaticPdfFixture(t, {compile: async (_input, report, signal) => {
    report({stage:'diffing',message:'Comparing'});
    started();
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once:true}));
  }});
  const job = await call('generate_pdf', args);
  await active;
  assert.equal(host.pdfBuilds.permission('file:///another-folder'), 'ask');
  assert.throws(() => host.pdfBuilds.status('file:///another-folder', job.buildId, true), {code:'UNKNOWN_PDF_BUILD'});
  assert.equal((await call('get_pdf_build', {buildId:job.buildId})).cancellable, true);
  vscode.window.showWarningMessage = async () => 'Disable';
  await host.pdfBuilds.manage();
  assert.equal((await waitForPdf(call, job)).status, 'cancelled');
  assert.equal((await call('capabilities')).automaticPdfBuilds, 'disabled');
  await assert.rejects(fs.stat(item.request.fsPath + '.pdf'), {code:'ENOENT'});
});

test('MCP PDF ignores source-provided locations when the renderer cannot identify one changed entry', async t => {
  const {call, args, item} = await automaticPdfFixture(t, {compile: async (_input, report) => {
    report({stage:'compiling',message:'Compiling'});
    throw Error('pdflatex failed. review.tex:84: text says change 2 at source line 3.');
  }});
  const result = await waitForPdf(call, await call('generate_pdf', args));
  assert.equal(result.diagnostic.reviewLine, 84);
  assert.equal(result.diagnostic.entryIndex, undefined);
  const original = await read(item.request);
  await assert.rejects(call('update_request', {...args,repairOf:result.buildId,
    replace:[{entryIndex:1,line:3,before:'three',after:'Fixed'}]}), {code:'PDF_REPAIR_UNAVAILABLE'});
  assert.equal(await read(item.request), original);
});

test('MCP PDF over stdio recovers an erroneous pending LaTeX suggestion and opens a verified PDF',
  {skip:process.env.RR_TEST_LATEX !== '1'}, async t => {
  const {Client} = require('@modelcontextprotocol/sdk/client/index.js');
  const {StdioClientTransport} = require('@modelcontextprotocol/sdk/client/stdio.js');
  const {startMcpBridge} = require('../src/mcpBridge.ts');
  const {readPortableReviewPdf} = require('../src/portableReviewPdf.ts');
  const folder = Uri.file(scratch).toString(), directory = await fs.mkdtemp(path.join(scratch, 'registry-'));
  const original = '\\documentclass{article}\n\\begin{document}\nEarlier sentence.\nNext sentence.\n\\end{document}\n';
  const target = path.join(scratch,'workflow.tex');
  await fs.writeFile(target, original);
  const created = service();
  const host = new McpHost(created.state, created.api, async () => {}, () => false);
  const warning = vscode.window.showWarningMessage;
  let prompts = 0;
  vscode.window.showWarningMessage = async () => {prompts++; return 'Allow for This Folder';};
  const bridge = await startMcpBridge({registryDir:directory, workspaces:() => [{uri:folder, name:'Review'}], handler:host.handler});
  const adapter = path.join(scratch, 'mcp-server.cjs');
  await require('esbuild').build({entryPoints:[path.join(root,'src','mcpServer.ts')], platform:'node',
    bundle:true, outfile:adapter, loader:{'.md':'text'}});
  const transport = new StdioClientTransport({command:process.execPath,
    args:[adapter,'--registry-dir',directory,'--workspace',folder], stderr:'pipe'});
  transport.stderr?.on('data', chunk => t.diagnostic(String(chunk).slice(0, 500)));
  const client = new Client({name:'rr-pdf-roundtrip',version:'1.0.0'});
  t.after(async () => {
    vscode.window.showWarningMessage = warning;
    await client.close(); await bridge.dispose(); created.api.dispose();
  });
  await client.connect(transport);
  const call = async (name, args) => {
    const reply = await client.callTool({name:'rr_' + name, arguments:args});
    assert.ok(!reply.isError, JSON.stringify(reply.structuredContent));
    return reply.structuredContent;
  };
  const {hash} = await call('read_target', {path:'workflow.tex'});
  const first = await call('create_request', {path:'workflow.tex', expectedHash:hash, clientRequestId:'recover-test',
    request:[{line:3,before:'Earlier sentence.',after:'Revised \\textbff{sentence}.',reason:'Emphasize the word.'}]});
  const token = ({requestId,revision}) => ({requestId,revision});
  const failed = await waitForPdf(call, await call('generate_pdf', token(first)));
  assert.equal(failed.status, 'failed', JSON.stringify(failed));
  assert.equal(failed.diagnostic.action, 'inspect_tex', failed.error);
  assert.match(failed.log, /Undefined control sequence/);
  assert.equal(failed.canRetry, true);
  await assert.rejects(fs.stat(target + '.rr.pdf'), {code:'ENOENT'});
  const verified = await call('get_request', {requestId:first.requestId});
  assert.equal(verified.entries[0].after, 'Revised \\textbff{sentence}.');
  const amended = await call('update_request', {...token(verified),repairOf:failed.buildId,
    replace:[{entryIndex:0,line:3,before:'Earlier sentence.',after:'Revised \\textbf{sentence}.'}]});
  const saved = await call('get_request', {requestId:amended.requestId});
  assert.equal(saved.entries[0].reason,'Emphasize the word.');
  const ok = await waitForPdf(call, await call('generate_pdf', {...token(saved), retryOf:failed.buildId}));
  assert.equal(ok.status,'created',ok.error);
  assert.equal(ok.anchorCount,1);
  assert.equal(prompts,1);
  assert.equal((await call('open_pdf_review',{buildId:ok.buildId})).opened,true);
  const result = await readPortableReviewPdf(await fs.readFile(target + '.rr.pdf'));
  assert.equal(result.overview.markers.length,1);
  assert.equal(result.decisions[saved.hunks[0].id],'pending');
  assert.equal(await fs.readFile(target,'utf8'),original);
});

function fakePdfTools(hooks = {}) {
  const calls = {compile: [], read: 0};
  const tools = {
    async compile(input, onProgress, signal, onLog) {
      calls.compile.push(input);
      await hooks.compile?.(input, onProgress, signal, onLog);
      const anchors = input.entries.map((entry, index) => ({entryId: entry.id, page: 0, x: 1, y: 100 - index}));
      return {pdf: Buffer.from('compiled'), anchors, warnings: ['Host test compiler']};
    },
    async create(_pdf, manifest, anchors, _padding, signal) {
      await hooks.create?.(signal);
      assert.deepEqual(anchors.map(item => item.entryId), manifest.entries.map(item => item.id));
      return Buffer.from(JSON.stringify({manifest, decisions: Object.fromEntries(manifest.entries.map(entry => [entry.id, 'pending']))}));
    },
    async read(bytes) {calls.read++; await hooks.read?.(); const value = JSON.parse(Buffer.from(bytes).toString('utf8')); return {...value, pdfHash: require('node:crypto').createHash('sha256').update(bytes).digest('hex')};}
  };
  return {tools, calls};
}
async function readReady(api, item) {
  const state = await ready(api, item);
  await api.readPdfReview(item.request, state.revision);
  return ready(api, item);
}
async function pdfFixture(hooks, entries, beforeText) {
  const item = await fixture(beforeText, entries, true, 'tex');
  const fake = fakePdfTools(hooks), created = service(undefined, undefined, fake.tools);
  let state = await ready(created.api, item);
  await created.api.generateReviewPdf(item.request, state.revision);
  state = await readReady(created.api, item);
  return {...item, ...created, ...fake, preview: state};
}
async function setPdfDecisions(item, decisions, shouldRead = true) {
  const filename = item.request.fsPath + '.pdf', value = JSON.parse(await fs.readFile(filename, 'utf8'));
  for (const [index, entry] of value.manifest.entries.entries()) value.decisions[entry.id] = decisions[index];
  await fs.writeFile(filename, JSON.stringify(value));
  if (shouldRead) await readReady(item.api, item);
  return value;
}

test('PDF export inserts at a shared line before replacing it and retains original change numbers', async () => {
  const source = '\\begin{document}\nold\n\\end{document}\n';
  const item = await pdfFixture({}, [
    {line: 2, before: 'old', after: 'new', status: 'pending'},
    {line: 2, before: null, after: 'insert one', status: 'pending'},
    {line: 2, before: null, after: 'insert two', status: 'pending'},
  ], source);
  const {entries} = item.calls.compile[0];
  assert.deepEqual(entries.map(e => e.index), [1, 2, 0]);
  const {after} = require('../src/latexReviewPdf.ts').prepareReviewSources(source, entries);
  assert.equal(after.replace(/\\RRpdf(?:anchor|end)\{[^}]+\}/g, ''),
    '\\begin{document}\ninsert one\ninsert two\nnew\n\\end{document}\n');
  const {manifest} = JSON.parse(await fs.readFile(item.request.fsPath + '.pdf', 'utf8'));
  assert.deepEqual(manifest.entries.map(e => e.index), [1, 2, 0]);
  assert.equal(await read(item.target), source);
});

test('PDF export preserves source and local statuses without implicitly importing its pending entries', async () => {
  const item = await fixture(undefined, undefined, true, 'tex'), fake = fakePdfTools(), created = service(undefined, undefined, fake.tools);
  let state = await ready(created.api, item);
  await created.api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision);
  state = await ready(created.api, item);
  const source = await read(item.target), raw = await read(item.request), count = sourceWrites.length;
  await created.api.generateReviewPdf(item.request, state.revision);
  state = await ready(created.api, item);
  assert.equal(await read(item.target), source); assert.equal(await read(item.request), raw); assert.equal(sourceWrites.length, count);
  assert.equal(fake.calls.compile.length, 1); assert.equal(fake.calls.compile[0].source, source);
  assert.equal(fake.calls.compile[0].entries.length, 1); assert.equal(fake.calls.compile[0].entries[0].index, 1);
  assert.equal(state.pdfReview.available, true); assert.equal(state.pdfReview.imported, false); assert.equal(state.pdfReview.pending, undefined); assert.equal(state.pdfReview.canApply, false);
  assert.equal(state.pdfReview.error, undefined, state.pdfReview.error);
  await ready(created.api, item); assert.equal(fake.calls.read, 0, 'opening and refreshing never parse PDF bytes');
  await created.api.readPdfReview(item.request, state.revision); assert.equal(fake.calls.read, 1, 'manual Import reads exact form bytes');
  state = await ready(created.api, item); assert.equal(state.pdfReview.imported, true); assert.equal(state.pdfReview.pending, 1);
  await ready(created.api, item); assert.equal(fake.calls.read, 1, 'refresh uses only the explicitly imported snapshot');
  const artifact = JSON.parse(await fs.readFile(item.request.fsPath + '.pdf', 'utf8'));
  assert.deepEqual(artifact.manifest.request.request.map(entry => entry.status), ['pending']);
  assert.equal(artifact.manifest.entries[0].originalDecision, 'pending');
  assert.equal((await fs.readdir(path.join(created.state.globalStorageUri.fsPath, '.codex-pdf-review'))).length, 0, 'owned compiler scratch is removed');
});

test('invalid or complete PDF omissions preserve the previous PDF and local review', async () => {
  const item = await pdfFixture(), filename = item.request.fsPath + '.pdf';
  const prior = await fs.readFile(filename), original = await read(item.request), compile = item.tools.compile;
  for (const omitted of [ids => ids, ids => [ids[0], ids[0]], () => ['missing']]) {
    item.tools.compile = async (...args) => {
      const result = await compile(...args);
      const omittedEntryIds = omitted(result.anchors.map(a => a.entryId));
      return {...result, omittedEntryIds, anchors: result.anchors.filter(a => !omittedEntryIds.includes(a.entryId))};
    };
    await assert.rejects(item.api.generateReviewPdf(item.request, (await ready(item.api, item)).revision),
      /No changes could be included|Unknown or duplicate omitted/i);
    assert.deepEqual(await fs.readFile(filename), prior);
    assert.equal(await read(item.request), original);
    assert.equal(await read(item.target), item.before);
  }
});

for (const completed of [false, true]) test('PDF omissions stay pending after accepting every exported change and importing ' +
  (completed ? 'with prior decisions' : 'from an all-pending request'), async () => {
  const {PDFDocument} = require('pdf-lib');
  const {createPortableReviewPdf, readPortableReviewPdf, updatePortableReviewPdfDecision} = require('../src/portableReviewPdf.ts');
  // The omitted second source line is the first change in the .rr.
  const local = [
    {line: 2, before: 'two', after: 'omitted proposal', status: 'pending', reason: 'omitted explanation'},
    {line: 3, before: 'three', after: 'THREE', status: 'pending', reason: 'public three'},
    {line: 1, before: 'one', after: 'ONE', status: 'pending', reason: 'public one'}
  ];
  if (completed) local.push(
    {line: 4, before: 'private old', after: 'FOUR', status: 'accepted', reason: 'private accepted'},
    {line: 5, before: 'five', after: 'private alternative', status: 'ignored', reason: 'private ignored'});
  const tail = completed ? 'FOUR\nfive\n' : '';
  const item = await fixture('one\ntwo\nthree\n' + tail, local, true, 'tex');
  const original = await read(item.request), warning = 'Host test compiler';
  let ids;
  // Replace only TeX compilation. Exercise the host, real PDF worker, bulk choice and disk-backed import.
  const tools = {
    create: createPortableReviewPdf, read: readPortableReviewPdf,
    async compile({entries}) {
      assert.deepEqual(entries.map(entry => entry.index), [2, 0, 1]);
      ids = entries.map(entry => entry.id);
      const pdf = await PDFDocument.create();
      pdf.addPage([400, 500]);
      const anchors = [ids[0], ids[2]].map((entryId, i) => ({entryId, page: 0, x: 40, y: 400 - i * 45}));
      return {pdf: await pdf.save(), anchors, omittedEntryIds: [ids[1]], warnings: [warning]};
    }
  };
  const created = service(undefined, undefined, tools), finished = [];
  created.api.onDidFinishPdfGeneration(event => finished.push(event));
  await created.api.generateReviewPdf(item.request, (await ready(created.api, item)).revision);
  assert.equal(finished.at(-1).outcome, 'created');
  assert.match(finished.at(-1).warnings[0], /Skipped change 1\b.*\.rr.*pending/i);
  assert.ok(finished.at(-1).warnings.includes(warning));
  assert.equal(await read(item.request), original);
  assert.equal(await read(item.target), item.before);
  const filename = item.request.fsPath + '.pdf', bytes = await fs.readFile(filename);
  const {manifest, decisions, overview} = await readPortableReviewPdf(bytes);
  assert.equal(manifest.formatVersion, 2);
  assert.deepEqual(manifest.entries.map(e => [e.id, e.index]), [[ids[0], 2], [ids[2], 1]]);
  assert.deepEqual(manifest.request.request, [local[2], local[1]]);
  assert.doesNotMatch(JSON.stringify(manifest), /omitted|private/);
  assert.deepEqual(overview.markers.map(m => m.entryId), [ids[0], ids[2]]);
  assert.deepEqual(Object.keys(decisions).sort(), [ids[0], ids[2]].sort());
  const pdf = await PDFDocument.load(bytes);
  const names = pdf.getForm().getFields().map(field => field.getName());
  assert.equal(names.length, 4);
  assert.ok(names.every(name => !name.includes(ids[1])));
  const accepted = await updatePortableReviewPdfDecision(bytes, ids[2], 'accepted', true);
  assert.deepEqual(Object.values(accepted.review.decisions), ['accepted', 'accepted']);
  await fs.writeFile(filename, accepted.bytes);
  const api = service(created.state, undefined, tools).api, count = sourceWrites.length;
  assert.equal(await api.importPdfReview(item.request, (await ready(api, item)).revision), undefined);
  assert.equal(await read(item.target), 'ONE\ntwo\nTHREE\n' + tail);
  const saved = await read(item.request);
  assert.deepEqual(JSON.parse(saved).request, local.map((entry, i) =>
    i === 1 || i === 2 ? {...entry, status: 'accepted'} : entry));
  const state = await ready(api, item);
  assert.equal(state.closed, false);
  assert.equal(state.pdfReview.applied, true);
  assert.equal(await api.importPdfReview(item.request, state.revision), undefined);
  assert.equal(await read(item.request), saved);
  assert.equal(sourceWrites.length, count + 1);
});

test('a pending-only PDF preserves original change numbers and imports sparse choices after restart', async () => {
  const {PDFDocument} = require('pdf-lib');
  const {createPortableReviewPdf, readPortableReviewPdf} = require('../src/portableReviewPdf.ts');
  const local = [
    {line: 1, before: 'private old', after: 'ONE', status: 'accepted', reason: 'private accepted', tags: ['add'], undoTags: ['move-7', 'add']},
    {line: 4, before: 'four', after: 'FOUR', status: 'pending', reason: 'public four', tags: ['delete']},
    {line: 3, before: 'three', after: 'private alternative', status: 'ignored', reason: 'private ignored'},
    {line: 2, before: 'two', after: 'TWO', status: 'pending', reason: 'public two'}
  ];
  const item = await fixture('ONE\ntwo\nthree\nfour\n', local, true, 'tex');
  // Keep the real PDF worker and host import. Only replace the native TeX compiler.
  const tools = {
    create: createPortableReviewPdf, read: readPortableReviewPdf,
    async compile({entries}) {
      assert.deepEqual(entries.map(entry => entry.index), [3, 1]);
      const pdf = await PDFDocument.create();
      pdf.addPage([400, 500]);
      const anchors = entries.map((entry, i) => ({entryId: entry.id, page: 0, x: 40, y: 400 - i * 45}));
      return {pdf: await pdf.save(), anchors, warnings: []};
    }
  };
  const created = service(undefined, undefined, tools);
  await created.api.generateReviewPdf(item.request, (await ready(created.api, item)).revision);
  const filename = item.request.fsPath + '.pdf', bytes = await fs.readFile(filename);
  const {manifest} = await readPortableReviewPdf(bytes);
  assert.equal(manifest.formatVersion, 2);
  assert.deepEqual(manifest.entries.map(entry => [entry.index, entry.reason]), [[3, 'public two'], [1, 'public four']]);
  assert.deepEqual(manifest.request.request.map(entry => entry.status), ['pending', 'pending']);
  assert.doesNotMatch(JSON.stringify(manifest), /private|"tags"|"undoTags"|move-7/);
  assert.deepEqual(JSON.parse(await read(item.request)).request, local);
  const pdf = await PDFDocument.load(bytes);
  for (const entry of manifest.entries) {
    pdf.getForm().getRadioGroup('RRDecision_' + manifest.exportId + '_' + entry.id).select(entry.index === 3 ? 'accepted' : 'ignored');
  }
  await fs.writeFile(filename, await pdf.save({updateFieldAppearances: false}));
  const api = service(created.state, undefined, tools).api, count = sourceWrites.length;
  const result = await api.importPdfReview(item.request, (await ready(api, item)).revision);
  assert.ok(result?.completionPrompt);
  assert.equal(await read(item.target), 'ONE\nTWO\nthree\nfour\n');
  const saved = await read(item.request);
  assert.deepEqual(JSON.parse(saved).request, [local[0], {...local[1], status: 'ignored'}, local[2], {...local[3], status: 'accepted'}]);
  assert.equal(await api.importPdfReview(item.request, (await ready(api, item)).revision), undefined);
  assert.equal(await read(item.request), saved);
  assert.equal(sourceWrites.length, count + 1);
});

test('Import rejects a pending-only PDF if a hidden ignored change has since been reopened', async () => {
  const item = await pdfFixture({}, [
    {line: 1, before: 'one', after: 'ONE', status: 'ignored'},
    {line: 3, before: 'three', after: 'THREE', status: 'pending'}
  ]);
  await setPdfDecisions(item, ['accepted'], false);
  await item.api.undo(item.request, item.relative, item.preview.files[0].hunks[0].id, item.preview.revision);
  const state = await ready(item.api, item);
  await assert.rejects(item.api.importPdfReview(item.request, state.revision), /changed|match|different/i);
  assert.deepEqual(await statuses(item), ['pending', 'pending']);
  assert.equal(await read(item.target), item.before);
});

test('an internal read-only PDF snapshot does not apply; compatibility Apply commits once and survives restart', async () => {
  const item = await pdfFixture(); const raw = await read(item.request), count = sourceWrites.length;
  await setPdfDecisions(item, ['accepted', 'ignored']);
  let state = await ready(item.api, item);
  assert.equal(state.pdfReview.accepted, 1); assert.equal(state.pdfReview.ignored, 1); assert.equal(state.pdfReview.pending, 0);
  assert.equal(state.pdfReview.canApply, true); assert.equal(state.pdfReview.applied, false);
  await item.api.readPdfReview(item.request, state.revision);
  assert.equal(await read(item.target), item.before); assert.equal(await read(item.request), raw); assert.equal(sourceWrites.length, count);
  const result = await item.api.applyPdfReview(item.request, state.revision, state.pdfReview.pdfHash);
  assert.ok(result.completionPrompt); assert.equal(await read(item.target), 'ONE\ncontext\nthree\n');
  assert.deepEqual(await statuses(item), ['accepted', 'ignored']); assert.equal(sourceWrites.length, count + 1);
  const restarted = service(item.state, undefined, item.tools).api;
  state = await ready(restarted, item); assert.equal(state.pdfReview.imported, false);
  state = await readReady(restarted, item); assert.equal(state.pdfReview.applied, true); assert.equal(state.pdfReview.canApply, false);
  assert.equal(await restarted.applyPdfReview(item.request, state.revision, state.pdfReview.pdfHash), undefined);
  assert.equal(sourceWrites.length, count + 1, 'the same applied export must never replay source writes');
});

test('partial compatibility Apply keeps pending entries and a changed PDF hash cannot replay stale decisions', async () => {
  const item = await pdfFixture(); await setPdfDecisions(item, ['accepted', 'pending']);
  let state = await ready(item.api, item);
  assert.equal(await item.api.applyPdfReview(item.request, state.revision, state.pdfReview.pdfHash), undefined);
  assert.equal(await read(item.target), 'ONE\ncontext\nthree\n'); assert.deepEqual(await statuses(item), ['accepted', 'pending']);
  await setPdfDecisions(item, ['accepted', 'ignored']); state = await ready(item.api, item);
  const raw = await read(item.request), source = await read(item.target);
  await setPdfDecisions(item, ['ignored', 'accepted'], false);
  await assert.rejects(item.api.applyPdfReview(item.request, state.revision, state.pdfReview.pdfHash), /PDF changed/);
  assert.equal(await read(item.target), source); assert.equal(await read(item.request), raw);
});

test('PDF identity checks reject unrelated source edits while ordinary unaffected pending review still works', async () => {
  const item = await pdfFixture(); await setPdfDecisions(item, ['accepted', 'ignored']);
  const updated = item.before.replace('context', 'manually revised context'); await fs.writeFile(item.target.fsPath, updated);
  let state = await ready(item.api, item);
  assert.match(state.pdfReview.error, /original or local review decisions changed/); assert.equal(state.pdfReview.canApply, false);
  await assert.rejects(item.api.applyPdfReview(item.request, state.revision, state.pdfReview.pdfHash), /changed since|not been imported/);
  assert.equal(await read(item.target), updated); assert.deepEqual(await statuses(item), ['pending', 'pending']);
  await item.api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision);
  assert.equal(await read(item.target), updated.replace('one', 'ONE'));
});

test('local decisions and edited proposal generations cannot be overwritten by an older PDF', async () => {
  for (const mode of ['decision', 'proposal']) {
    const item = await pdfFixture(); await setPdfDecisions(item, ['accepted', 'accepted']);
    let state = await ready(item.api, item);
    if (mode === 'decision') await item.api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'ignored', state.revision);
    else await item.api.editPending(item.request, item.relative, state.files[0].hunks[0].id, 'OTHER', state.revision);
    state = await ready(item.api, item); const raw = await read(item.request);
    assert.ok(state.pdfReview.error); assert.equal(state.pdfReview.canApply, false);
    await assert.rejects(item.api.applyPdfReview(item.request, state.revision, state.pdfReview.pdfHash));
    assert.equal(await read(item.request), raw); assert.equal(await read(item.target), item.before);
  }
});

test('foreign and flattened PDFs fail only PDF review; source previews remain usable', async () => {
  const item = await pdfFixture(); const original = await fs.readFile(item.request.fsPath + '.pdf');
  const foreign = JSON.parse(original); foreign.manifest.exportId = 'another-export'; await fs.writeFile(item.request.fsPath + '.pdf', JSON.stringify(foreign));
  let state = await ready(item.api, item); assert.equal(state.pdfReview.imported, false); assert.equal(state.error, undefined);
  await assert.rejects(item.api.readPdfReview(item.request, state.revision), /does not match/);
  await fs.writeFile(item.request.fsPath + '.pdf', '%PDF-1.7 flattened without review fields');
  state = await ready(item.api, item); assert.equal(state.pdfReview.imported, false); assert.equal(state.error, undefined);
  await assert.rejects(item.api.readPdfReview(item.request, state.revision));
  await fs.writeFile(item.request.fsPath + '.pdf', original);
  const unrelated = service(undefined, undefined, item.tools).api;
  state = await ready(unrelated, item); assert.equal(state.pdfReview.imported, false);
  await assert.rejects(unrelated.readPdfReview(item.request, state.revision), /does not match/, 'PDF embedded claims are not local export authority');
});

test('Generate rebuilds an existing companion at the same path and preserves the old review on cancellation or failure', async () => {
  let fail = false; const item = await pdfFixture({compile: () => {if (fail) throw Error('Compile failure');}});
  await setPdfDecisions(item, ['accepted', 'ignored']); let state = await ready(item.api, item);
  const bytes = await fs.readFile(item.request.fsPath + '.pdf'), warning = vscode.window.showWarningMessage;
  const prompts = []; vscode.window.showWarningMessage = async (...args) => {prompts.push(args); return undefined;};
  try {
    await item.api.generateReviewPdf(item.request, state.revision);
    assert.deepEqual(await fs.readFile(item.request.fsPath + '.pdf'), bytes); assert.equal(item.calls.compile.length, 1);
    assert.equal(prompts[0][1].modal, true); assert.equal(prompts[0][2], 'Build PDF');
    assert.match(prompts[0][1].detail, /saved review decisions discarded/);
    vscode.window.showWarningMessage = async () => 'Build PDF'; fail = true;
    await assert.rejects(item.api.generateReviewPdf(item.request, state.revision), /Compile failure/);
    assert.deepEqual(await fs.readFile(item.request.fsPath + '.pdf'), bytes);
    state = await ready(item.api, item); assert.equal(state.pdfReview.canApply, true);
    fail = false; await item.api.generateReviewPdf(item.request, state.revision);
    assert.equal(item.calls.compile.length, 3);
    assert.notDeepEqual(await fs.readFile(item.request.fsPath + '.pdf'), bytes);
    state = await ready(item.api, item); assert.equal(state.pdfReview.imported, false);
    state = await readReady(item.api, item); assert.equal(state.pdfReview.pending, 2); assert.equal(state.pdfReview.accepted, 0);
  } finally {vscode.window.showWarningMessage = warning;}
});

test('generation rechecks source, request, and companion after compilation without overwriting newer work', async () => {
  for (const mode of ['source', 'request', 'companion']) {
    const item = await fixture(undefined, undefined, true, 'tex');
    const fake = fakePdfTools({compile: async () => {
      if (mode === 'source') await fs.writeFile(item.target.fsPath, item.before.replace('context', 'new context'));
      else if (mode === 'request') await fs.appendFile(item.request.fsPath, ' ');
      else await fs.writeFile(item.request.fsPath + '.pdf', 'new incoming PDF');
    }}), {api} = service(undefined, undefined, fake.tools), state = await ready(api, item), count = sourceWrites.length;
    await assert.rejects(api.generateReviewPdf(item.request, state.revision), /changed/);
    assert.equal(sourceWrites.length, count);
    if (mode === 'companion') assert.equal(await fs.readFile(item.request.fsPath + '.pdf', 'utf8'), 'new incoming PDF');
    else await assert.rejects(fs.stat(item.request.fsPath + '.pdf'), {code: 'ENOENT'});
  }
});

test('generation rejects untrusted, unsupported, dirty, conflicted, and empty requests', async () => {
  const item = await fixture(undefined, undefined, true, 'tex'), fake = fakePdfTools(), {api} = service(undefined, undefined, fake.tools);
  let state = await ready(api, item); vscode.workspace.isTrusted = false;
  try {await assert.rejects(api.generateReviewPdf(item.request, state.revision), /Trust/);} finally {vscode.workspace.isTrusted = true;}
  const targetDoc = await vscode.workspace.openTextDocument(item.target); targetDoc.isDirty = true;
  try {await assert.rejects(api.generateReviewPdf(item.request, state.revision), /[Ss]ave|unsaved/);} finally {targetDoc.isDirty = false;}
  await fs.writeFile(item.target.fsPath, item.before.replace('one', 'conflicting'));
  state = await ready(api, item); await assert.rejects(api.generateReviewPdf(item.request, state.revision), /conflicts/);
  const empty = await fixture('nothing\n', [], true, 'tex'); state = await ready(api, empty);
  await assert.rejects(api.generateReviewPdf(empty.request, state.revision), /no pending/);
  const text = await fixture(); state = await ready(api, text); assert.equal(state.pdfReview.supported, false);
  await assert.rejects(api.generateReviewPdf(text.request, state.revision), /LaTeX/);
  assert.equal(fake.calls.compile.length, 0);
});

test('PDF apply uses existing source/RR recovery and its receipt prevents replay after a failed status write', async () => {
  const item = await pdfFixture(); await setPdfDecisions(item, ['accepted', 'ignored']);
  const state = await ready(item.api, item), count = sourceWrites.length; item.requestFault.remaining = Infinity;
  await assert.rejects(item.api.applyPdfReview(item.request, state.revision, state.pdfReview.pdfHash), /Injected RR failure/);
  assert.equal(await read(item.target), 'ONE\ncontext\nthree\n'); assert.deepEqual(await statuses(item), ['pending', 'pending']);
  const restarted = service(item.state, undefined, item.tools).api, recovered = await readReady(restarted, item);
  assert.deepEqual(await statuses(item), ['accepted', 'ignored']); assert.equal(recovered.pdfReview.applied, true);
  await restarted.applyPdfReview(item.request, recovered.revision, recovered.pdfReview.pdfHash);
  assert.equal(sourceWrites.length, count + 1);
});

test('failed source apply can retry without marking imported decisions applied', async () => {
  const item = await pdfFixture(); await setPdfDecisions(item, ['accepted', 'ignored']); let state = await ready(item.api, item);
  sourceFault = {path: item.target.fsPath, when: 'before'};
  await assert.rejects(item.api.applyPdfReview(item.request, state.revision, state.pdfReview.pdfHash), /Injected source failure/);
  state = await ready(item.api, item); assert.equal(state.pdfReview.applied, false); assert.equal(state.pdfReview.canApply, true);
  await item.api.applyPdfReview(item.request, state.revision, state.pdfReview.pdfHash);
  assert.deepEqual(await statuses(item), ['accepted', 'ignored']);
});

test('changed PDF choices cannot overwrite newer local source after an earlier import', async () => {
  const item = await pdfFixture(); await setPdfDecisions(item, ['accepted', 'ignored']); let state = await ready(item.api, item);
  await item.api.applyPdfReview(item.request, state.revision, state.pdfReview.pdfHash);
  const modified = (await read(item.target)).replace('context', 'new local context');
  await fs.writeFile(item.target.fsPath, modified);
  await setPdfDecisions(item, ['ignored', 'accepted'], false); state = await ready(item.api, item);
  const raw = await read(item.request), count = sourceWrites.length;
  await assert.rejects(item.api.importPdfReview(item.request, state.revision), /changed|match|different/i);
  assert.equal(await read(item.request), raw); assert.equal(await read(item.target), modified);
  assert.equal(sourceWrites.length, count);
});

test('hard-linked companion PDF cannot be read as authority or overwritten', async () => {
  const item = await fixture(undefined, undefined, true, 'tex'), fake = fakePdfTools(), {api} = service(undefined, undefined, fake.tools);
  const victim = path.join(scratch, 'do-not-overwrite-' + serial + '.pdf'); await fs.writeFile(victim, 'precious PDF');
  await fs.link(victim, item.request.fsPath + '.pdf'); const state = await ready(api, item);
  assert.match(state.pdfReview.error, /regular, unlinked/);
  await assert.rejects(api.generateReviewPdf(item.request, state.revision), /regular, unlinked/);
  assert.equal(await fs.readFile(victim, 'utf8'), 'precious PDF');
});


test('real PDF AcroForm outcomes bind to the retained export and apply through the host transaction', async () => {
  const {PDFDocument} = require('pdf-lib'), {createPortableReviewPdf, readPortableReviewPdf} = require('../src/portableReviewPdf.ts');
  const item = await fixture(undefined, undefined, true, 'tex');
  const tools = {
    create: createPortableReviewPdf, read: readPortableReviewPdf,
    async compile(input) {const pdf = await PDFDocument.create(); pdf.addPage([595, 842]); return {pdf: await pdf.save(), anchors: input.entries.map((entry, index) => ({entryId: entry.id, page: 0, x: 30, y: 720 - index * 80})), warnings: []};}
  };
  const created = service(undefined, undefined, tools); let state = await ready(created.api, item);
  await created.api.generateReviewPdf(item.request, state.revision);
  state = await readReady(created.api, item); assert.equal(state.pdfReview.error, undefined, state.pdfReview.error); assert.equal(state.pdfReview.pending, 2);
  const filename = item.request.fsPath + '.pdf', doc = await PDFDocument.load(await fs.readFile(filename));
  const groups = doc.getForm().getFields().filter(field => field.getName().startsWith('RRDecision_'));
  assert.equal(groups.length, 2); groups[0].select('accepted'); groups[1].select('ignored'); await fs.writeFile(filename, await doc.save());
  state = await ready(created.api, item);
  const count = sourceWrites.length; await created.api.importPdfReview(item.request, state.revision);
  assert.equal(await read(item.target), 'ONE\ncontext\nthree\n'); assert.deepEqual(await statuses(item), ['accepted', 'ignored']); assert.equal(sourceWrites.length, count + 1);
  assert.equal((await ready(created.api, item)).pdfReview.applied, true);
});


test('PDF export metadata and late-file failures preserve the previous companion and export authority', async () => {
  const item = await pdfFixture(); await setPdfDecisions(item, ['accepted', 'ignored']); let state = await ready(item.api, item);
  const filename = item.request.fsPath + '.pdf', previous = await fs.readFile(filename), update = item.state.workspaceState.update;
  const warning = vscode.window.showWarningMessage; vscode.window.showWarningMessage = async () => 'Build PDF';
  try {
    item.state.workspaceState.update = async (key, value) => {if (key.endsWith('pdf-export')) throw Error('Export metadata unavailable'); return update(key, value);};
    await assert.rejects(item.api.generateReviewPdf(item.request, state.revision), /metadata unavailable/);
    assert.deepEqual(await fs.readFile(filename), previous);
    item.state.workspaceState.update = update;
    state = await ready(item.api, item); assert.equal(state.pdfReview.canApply, true, state.pdfReview.error);
    let replaced = false;
    item.state.workspaceState.update = async (key, value) => {
      await update(key, value);
      if (key.endsWith('pdf-export') && !replaced) {replaced = true; await fs.writeFile(filename, 'new externally returned review');}
    };
    await assert.rejects(item.api.generateReviewPdf(item.request, state.revision), /companion PDF.*changed/);
    assert.equal(await fs.readFile(filename, 'utf8'), 'new externally returned review');
    item.state.workspaceState.update = update;
    await fs.writeFile(filename, previous); state = await readReady(item.api, item); assert.equal(state.pdfReview.canApply, true, state.pdfReview.error);
    assert.equal((await fs.readdir(path.dirname(filename))).some(name => name.startsWith('.codex-pdf-review-')), false);
  } finally {item.state.workspaceState.update = update; vscode.window.showWarningMessage = warning;}
});


test('preview and watcher only inspect PDF metadata; explicit Import alone refreshes decisions', async () => {
  const item = await pdfFixture(), filename = item.request.fsPath + '.pdf';
  const originalOpen = fs.open; let pdfReads = 0;
  fs.open = async (file, ...args) => {if (file === filename) pdfReads++; return originalOpen.call(fs, file, ...args);};
  try {
    let state = await ready(item.api, item); await ready(item.api, item);
    assert.equal(pdfReads, 0);
    await item.api.readPdfReview(item.request, state.revision); assert.equal(pdfReads, 1);
    item.api.pdfChanged(Uri.file(filename)); state = await ready(item.api, item);
    assert.equal(pdfReads, 1, 'a delayed watcher event never reads or discards the same imported snapshot');
    assert.equal(state.pdfReview.imported, true);
    await setPdfDecisions(item, ['accepted', 'ignored'], false); pdfReads = 0;
    item.api.pdfChanged(Uri.file(filename)); state = await ready(item.api, item);
    assert.equal(pdfReads, 0); assert.equal(state.pdfReview.imported, false); assert.equal(state.pdfReview.canApply, false);
    assert.equal(state.pdfReview.accepted, undefined);
    await ready(item.api, item); assert.equal(pdfReads, 0);
    state = await readReady(item.api, item); assert.equal(pdfReads, 1); assert.equal(state.pdfReview.canApply, true);
    await item.api.applyPdfReview(item.request, state.revision, state.pdfReview.pdfHash);
    assert.ok(pdfReads >= 3, 'Apply rereads imported bytes and the final replacement guard');
  } finally {fs.open = originalOpen;}
});


test('real compiler skips the middle change and bulk PDF import leaves it pending',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const {readPortableReviewPdf, updatePortableReviewPdfDecision} = require('../src/portableReviewPdf.ts');
    const lines = ['\\documentclass{article}', '\\begin{document}', 'First.', 'Middle.', 'Last.', '\\end{document}', ''];
    const changes = ['First revision.', 'Bad \\undefinedRRCommand{} text.', 'Last revision.'].map((after, i) =>
      ({line: i + 3, before: lines[i+2], after, status: 'pending', reason: 'Reason ' + (i+1)}));
    const item = await fixture(lines.join('\n'), changes, true, 'tex'), created = service();
    await created.api.generateReviewPdf(item.request, (await ready(created.api, item)).revision);
    const filename = item.request.fsPath + '.pdf', bytes = await fs.readFile(filename);
    const {manifest} = await readPortableReviewPdf(bytes);
    assert.deepEqual(manifest.entries.map(e => e.index), [0, 2]);
    assert.deepEqual(manifest.request.request, [changes[0], changes[2]]);
    const accepted = await updatePortableReviewPdfDecision(bytes, manifest.entries[1].id, 'accepted', true);
    await fs.writeFile(filename, accepted.bytes);
    const api = service(created.state).api;
    await api.importPdfReview(item.request, (await ready(api, item)).revision);
    assert.deepEqual(await statuses(item), ['accepted', 'pending', 'accepted']);
    assert.equal(await read(item.target), lines.join('\n').replace('First.', changes[0].after).replace('Last.', changes[2].after));
    assert.equal((await ready(api, item)).closed, false);
  });

test('real compiler, portable PDF, reopen import and host Apply round-trip a grouped math example', {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const {PDFDocument} = require('pdf-lib'), {readPortableReviewPdf} = require('../src/portableReviewPdf.ts');
  const {resolveRequest} = require('../src/request.ts');
  const source = (await fs.readFile(path.join(root, 'examples', 'multiline-demo.tex'), 'utf8'))
    .replace('amsmath,amssymb}', 'amsmath,amssymb,host-smoke-style}');
  const request = JSON.parse(await fs.readFile(path.join(root, 'examples', 'multiline-demo.tex.rr'), 'utf8'));
  const item = await fixture(source, request.request, true, 'tex'), created = service();
  const dependency = path.join(path.dirname(item.target.fsPath), 'host-smoke-style.sty');
  const dependencyBytes = Buffer.from('\\NeedsTeXFormat{LaTeX2e}\n\\ProvidesPackage{host-smoke-style}[2026/11/15 Host smoke]\n\\newcommand{\\hostsmokemarker}{Unchanged dependency}\n');
  await fs.writeFile(dependency, dependencyBytes);
  let state = await ready(created.api, item); const raw = await read(item.request), writeCount = sourceWrites.length;
  await created.api.generateReviewPdf(item.request, state.revision);
  const filename = item.request.fsPath + '.pdf', unreviewed = await fs.readFile(filename);
  assert.equal(await read(item.target), source); assert.equal(await read(item.request), raw); assert.equal(sourceWrites.length, writeCount);
  assert.deepEqual(await fs.readFile(dependency), dependencyBytes);
  const parsed = await readPortableReviewPdf(unreviewed); assert.equal(parsed.manifest.entries.length, request.request.length);
  assert.ok(Object.values(parsed.decisions).every(value => value === 'pending'));
  const doc = await PDFDocument.load(unreviewed), reviewedRequest = structuredClone(parsed.manifest.request);
  for (const entry of parsed.manifest.entries) {
    const choice = entry.index % 3 === 1 ? 'ignored' : 'accepted';
    doc.getForm().getRadioGroup('RRDecision_' + parsed.manifest.exportId + '_' + entry.id).select(choice);
    reviewedRequest.request[entry.index].status = choice;
  }
  await fs.writeFile(filename, await doc.save());
  const restarted = service(created.state).api; state = await readReady(restarted, item);
  assert.equal(state.pdfReview.canApply, true, state.pdfReview.error); assert.equal(state.pdfReview.pending, 0); assert.equal(state.pdfReview.applied, false);
  assert.equal(await read(item.target), source); assert.equal(await read(item.request), raw); assert.equal(sourceWrites.length, writeCount);
  const expected = resolveRequest(reviewedRequest, source, source).expectedTarget;
  const result = await restarted.applyPdfReview(item.request, state.revision, state.pdfReview.pdfHash); assert.ok(result.completionPrompt);
  assert.deepEqual(await fs.readFile(item.target.fsPath), Buffer.from(expected, 'utf8')); assert.deepEqual(await fs.readFile(dependency), dependencyBytes);
  assert.deepEqual(await statuses(item), reviewedRequest.request.map(entry => entry.status)); assert.equal(sourceWrites.length, writeCount + 1);
  state = await readReady(service(created.state).api, item); assert.equal(state.pdfReview.applied, true);
  await restarted.applyPdfReview(item.request, state.revision, state.pdfReview.pdfHash); assert.equal(sourceWrites.length, writeCount + 1);
  await fs.writeFile(path.join(root, '.codex-test', 'last-host-pdf-smoke.json'), JSON.stringify({pdf: filename, source: item.target.fsPath,
    request: item.request.fsPath, dependency, entries: parsed.manifest.entries.length, pages: doc.getPageCount(), warnings: state.pdfReview.warnings}, null, 2));
  console.log('Combined host PDF smoke: ' + filename);
});


test('regeneration on a filesystem without hard links leaves the original companion at its live path', async () => {
  const item = await pdfFixture(), state = await ready(item.api, item), filename = item.request.fsPath + '.pdf';
  const previous = await fs.readFile(filename), originalLink = fs.link, warning = vscode.window.showWarningMessage;
  vscode.window.showWarningMessage = async () => 'Build PDF';
  fs.link = async () => {throw new Error('Hard links unavailable');};
  try {
    await assert.rejects(item.api.generateReviewPdf(item.request, state.revision), /existing PDF is still in place/);
  } finally {fs.link = originalLink; vscode.window.showWarningMessage = warning;}
  assert.deepEqual(await fs.readFile(filename), previous);
  assert.equal((await fs.readdir(path.dirname(filename))).some(name => name.startsWith('.codex-pdf-review-')), false);
});

test('regeneration preserves a PDF replaced after the final check instead of installing over it', async () => {
  const item = await pdfFixture(), state = await ready(item.api, item), filename = item.request.fsPath + '.pdf';
  const originalRename = fs.rename, warning = vscode.window.showWarningMessage;
  vscode.window.showWarningMessage = async () => 'Build PDF'; let displaced = false;
  fs.rename = async (from, to) => {
    if (from === filename && !displaced) {displaced = true; await fs.writeFile(filename, 'returned review at final rename');}
    return originalRename.call(fs, from, to);
  };
  try {
    await assert.rejects(item.api.generateReviewPdf(item.request, state.revision), /replaced during export/);
    assert.equal(await fs.readFile(filename, 'utf8'), 'returned review at final rename');
    assert.equal((await fs.readdir(path.dirname(filename))).some(name => name.startsWith('.codex-pdf-review-')), false, 'restored displaced PDF needs no retained backup');
  } finally {fs.rename = originalRename; vscode.window.showWarningMessage = warning;}
});

test('regeneration keeps both PDFs if another returned file arrives after old-file displacement', async () => {
  const item = await pdfFixture(), state = await ready(item.api, item), filename = item.request.fsPath + '.pdf';
  const previous = await fs.readFile(filename), originalLink = fs.link, warning = vscode.window.showWarningMessage;
  vscode.window.showWarningMessage = async () => 'Build PDF'; let raced = false;
  fs.link = async (from, to) => {
    if (to === filename && path.basename(from) === 'review.pdf' && !raced) {raced = true; await fs.writeFile(filename, 'new returned review after displacement');}
    return originalLink.call(fs, from, to);
  };
  try {
    await assert.rejects(item.api.generateReviewPdf(item.request, state.revision), /displaced PDF was kept at/);
    assert.equal(await fs.readFile(filename, 'utf8'), 'new returned review after displacement');
    const directories = (await fs.readdir(path.dirname(filename))).filter(name => name.startsWith('.codex-pdf-review-'));
    assert.equal(directories.length, 1);
    assert.deepEqual(await fs.readFile(path.join(path.dirname(filename), directories[0], 'previous.pdf')), previous, 'recognized old review remains recoverable without overwriting the new one');
    assert.equal(await read(item.target), item.before); assert.deepEqual(await statuses(item), ['pending', 'pending']);
  } finally {fs.link = originalLink; vscode.window.showWarningMessage = warning;}
});


test('desktop vscode-userdata storage compiles locally while remote storage is refused', async () => {
  const item = await fixture(undefined, undefined, true, 'tex'), fake = fakePdfTools(), saved = context();
  saved.globalStorageUri.scheme = 'vscode-userdata'; const {api} = service(saved, undefined, fake.tools), state = await ready(api, item);
  await api.generateReviewPdf(item.request, state.revision); assert.equal((await ready(api, item)).pdfReview.available, true);
  const remote = await fixture(undefined, undefined, true, 'tex'), remoteContext = context(); remoteContext.globalStorageUri.scheme = 'vscode-remote';
  const other = service(remoteContext, undefined, fake.tools).api;
  await assert.rejects(other.generateReviewPdf(remote.request, (await ready(other, remote)).revision), /Local extension storage/);
});


test('hard-linked originals cannot write outside the workspace during review', async () => {
  const item = await fixture(), {api} = service(), state = await ready(api, item);
  const sentinel = path.join(path.dirname(scratch), 'outside-source-' + path.basename(scratch) + '.txt');
  await fs.writeFile(sentinel, item.before);
  await fs.unlink(item.target.fsPath); await fs.link(sentinel, item.target.fsPath);
  const requestBefore = await read(item.request), writes = sourceWrites.length;
  await assert.rejects(api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision), /hard.link|unlinked/i);
  assert.equal(await fs.readFile(sentinel, 'utf8'), item.before);
  assert.equal(await read(item.request), requestBefore); assert.equal(sourceWrites.length, writes);
});

test('hard-linked requests cannot write creation metadata or decisions outside the workspace', async () => {
  const item = await fixture(undefined, undefined, false), {api} = service();
  const raw = await read(item.request), sentinel = path.join(path.dirname(scratch), 'outside-request-' + path.basename(scratch) + '.rr');
  await fs.writeFile(sentinel, raw);
  await fs.unlink(item.request.fsPath); await fs.link(sentinel, item.request.fsPath);
  const state = await api.getState(item.request);
  assert.match(state.error, /hard.link|unlinked/i);
  assert.equal(await fs.readFile(sentinel, 'utf8'), raw);
  assert.equal(await read(item.target), item.before);
});


test('PDF import bounds a file that grows after its size check without parsing changed bytes', async () => {
  const item = await pdfFixture(), filename = item.request.fsPath + '.pdf', state = await ready(item.api, item);
  const initial = await fs.readFile(filename), originalOpen = fs.open, parserCalls = item.calls.read;
  let maxRead = 0, changed = false, closed = false;
  fs.open = async (file, ...args) => {
    const handle = await originalOpen.call(fs, file, ...args);
    if (file === filename) {
      const originalRead = handle.read.bind(handle), originalClose = handle.close.bind(handle);
      handle.read = async (...readArgs) => {
        maxRead = Math.max(maxRead, readArgs[2]);
        if (!changed) {changed = true; await fs.appendFile(filename, Buffer.alloc(1024 * 1024, 32));}
        return originalRead(...readArgs);
      };
      handle.close = async () => {closed = true; return originalClose();};
    }
    return handle;
  };
  try {
    await assert.rejects(item.api.readPdfReview(item.request, state.revision), /changed while reading/);
    assert.equal(changed, true); assert.ok(maxRead <= initial.length + 1); assert.equal(closed, true);
    assert.equal(item.calls.read, parserCalls, 'changed bytes never reach the PDF parser');
    assert.equal(await read(item.target), item.before); assert.deepEqual(await statuses(item), ['pending', 'pending']);
  } finally {fs.open = originalOpen;}
});

test('PDF import rejects a path replaced after opening even if the open file remains readable', async () => {
  const item = await pdfFixture(), filename = item.request.fsPath + '.pdf', state = await ready(item.api, item);
  const originalOpen = fs.open, originalBytes = await fs.readFile(filename), parserCalls = item.calls.read;
  let replaced = false;
  fs.open = async (file, ...args) => {
    const handle = await originalOpen.call(fs, file, ...args);
    if (file === filename && !replaced) {
      replaced = true;
      await fs.rename(filename, filename + '.saved');
      await fs.writeFile(filename, originalBytes);
    }
    return handle;
  };
  try {
    await assert.rejects(item.api.readPdfReview(item.request, state.revision), /changed while (reading|opening)/);
    assert.equal(replaced, true); assert.equal(item.calls.read, parserCalls);
    assert.equal(await read(item.target), item.before); assert.deepEqual(await statuses(item), ['pending', 'pending']);
  } finally {fs.open = originalOpen;}
});


test('every PDF export requires explicit local compiler consent and cancellation starts no tools', async () => {
  const item = await fixture(undefined, undefined, true, 'tex'), fake = fakePdfTools(), created = service(undefined, undefined, fake.tools);
  const state = await ready(created.api, item), raw = await read(item.request), warning = vscode.window.showWarningMessage;
  const prompts = []; vscode.window.showWarningMessage = async (...args) => {prompts.push(args); return undefined;};
  try {
    await created.api.generateReviewPdf(item.request, state.revision);
    assert.equal(prompts.length, 1); assert.equal(prompts[0][0], 'Build this review PDF?');
    assert.equal(prompts[0][1].modal, true); assert.equal(prompts[0][2], 'Build PDF');
    assert.ok(prompts[0][1].detail.includes(path.basename(item.request.fsPath)));
    assert.ok(prompts[0][1].detail.includes(item.relative));
    assert.match(prompts[0][1].detail, /runs the proposed LaTeX using local tools/);
    assert.equal(fake.calls.compile.length, 0); assert.equal(await read(item.target), item.before); assert.equal(await read(item.request), raw);
    assert.equal(created.state.workspaceState.keys().some(key => key.endsWith('pdf-export')), false);
    await assert.rejects(fs.access(item.request.fsPath + '.pdf'), {code: 'ENOENT'});
    vscode.window.showWarningMessage = async (...args) => {prompts.push(args); return 'Build PDF';};
    await created.api.generateReviewPdf(item.request, state.revision);
    await created.api.generateReviewPdf(item.request, state.revision);
    assert.equal(prompts.length, 3, 'confirmation is never remembered'); assert.equal(fake.calls.compile.length, 2);
    assert.match(prompts[2][1].detail, /decisions discarded/);
  } finally {vscode.window.showWarningMessage = warning;}
});

test('source, request, trust, and returned-PDF changes while confirmation is open never reach the compiler', async () => {
  for (const mutation of ['source', 'request', 'trust', 'pdf']) {
    const item = await fixture(undefined, undefined, true, 'tex'), fake = fakePdfTools(), {api} = service(undefined, undefined, fake.tools);
    const state = await ready(api, item), warning = vscode.window.showWarningMessage;
    vscode.window.showWarningMessage = async () => {
      if (mutation === 'source') await fs.writeFile(item.target.fsPath, 'new external source');
      if (mutation === 'request') {const request = JSON.parse(await read(item.request)); request.request[0].after = 'changed after consent'; await fs.writeFile(item.request.fsPath, JSON.stringify(request));}
      if (mutation === 'trust') vscode.workspace.isTrusted = false;
      if (mutation === 'pdf') await fs.writeFile(item.request.fsPath + '.pdf', 'new returned review');
      return 'Build PDF';
    };
    try {
      await assert.rejects(api.generateReviewPdf(item.request, state.revision), /changed|no longer matches/i, mutation);
      assert.equal(fake.calls.compile.length, 0, mutation);
      if (mutation === 'source') assert.equal(await read(item.target), 'new external source');
      else assert.equal(await read(item.target), item.before);
      if (mutation === 'pdf') assert.equal(await fs.readFile(item.request.fsPath + '.pdf', 'utf8'), 'new returned review');
    } finally {vscode.window.showWarningMessage = warning; vscode.workspace.isTrusted = true;}
  }
});


test('a known PDF hash never authorizes Apply until an explicit Import in this service session', async () => {
  const item = await fixture(undefined, undefined, true, 'tex'), fake = fakePdfTools(), created = service(undefined, undefined, fake.tools);
  let state = await ready(created.api, item);
  await created.api.generateReviewPdf(item.request, state.revision);
  const filename = item.request.fsPath + '.pdf';
  const value = JSON.parse(await fs.readFile(filename, 'utf8'));
  for (const entry of value.manifest.entries) value.decisions[entry.id] = 'accepted';
  await fs.writeFile(filename, JSON.stringify(value));
  const hash = require('node:crypto').createHash('sha256').update(await fs.readFile(filename)).digest('hex');
  created.api.pdfChanged(Uri.file(filename));
  state = await ready(created.api, item); await ready(created.api, item);
  assert.equal(fake.calls.read, 0); assert.equal(state.pdfReview.available, true); assert.equal(state.pdfReview.imported, false);
  assert.equal(state.pdfReview.accepted, undefined); assert.equal(state.pdfReview.pdfHash, undefined); assert.equal(state.pdfReview.canApply, false);
  await assert.rejects(created.api.applyPdfReview(item.request, state.revision, hash), /not been imported/);
  assert.equal(fake.calls.read, 0, 'an unsolicited Apply must not parse or import the PDF');
  assert.equal(await read(item.target), item.before); assert.deepEqual(await statuses(item), ['pending', 'pending']);
  state = await readReady(created.api, item); assert.equal(state.pdfReview.canApply, true); assert.equal(state.pdfReview.pdfHash, hash);
  const restarted = service(created.state, undefined, fake.tools).api;
  state = await ready(restarted, item); assert.equal(state.pdfReview.imported, false);
  await assert.rejects(restarted.applyPdfReview(item.request, state.revision, hash), /not been imported/);
  state = await readReady(restarted, item);
  await restarted.applyPdfReview(item.request, state.revision, state.pdfReview.pdfHash);
  assert.deepEqual(await statuses(item), ['accepted', 'accepted']);
});

test('a newer RR can generate a replacement PDF without importing stale PDF choices', async () => {
  const item = await pdfFixture(); await setPdfDecisions(item, ['accepted', 'ignored']);
  let state = await ready(item.api, item);
  await item.api.editPending(item.request, item.relative, state.files[0].hunks[0].id, 'NEW PROPOSAL', state.revision);
  state = await ready(item.api, item); assert.equal(state.pdfReview.imported, false); assert.equal(state.pdfReview.canApply, false);
  const raw = await read(item.request), reads = item.calls.read;
  await item.api.generateReviewPdf(item.request, state.revision);
  state = await ready(item.api, item);
  assert.equal(state.pdfReview.available, true); assert.equal(state.pdfReview.imported, false); assert.equal(state.pdfReview.accepted, undefined);
  assert.equal(item.calls.read, reads, 'generation never imports the previous or newly generated form');
  const exported = JSON.parse(await fs.readFile(item.request.fsPath + '.pdf', 'utf8'));
  assert.equal(exported.manifest.request.request[0].after, 'NEW PROPOSAL');
  assert.deepEqual(Object.values(exported.decisions), ['pending', 'pending']);
  assert.equal(await read(item.request), raw); assert.equal(await read(item.target), item.before);
});


test('Manual group accepts a move and seven references in one write, then undoes only those nine changes', async () => {
  const refs = Array.from({length:7}, (_,i) => 'See ' + i + ': \\ref{old}.');
  const lines = ['\\begin{enumerate}', '\\item A\\label{old}', '\\item B', '\\end{enumerate}', ...refs, 'keep', 'no', 'later'];
  const entries = [
    {line:2,before:lines[1],after:null}, {line:4,before:null,after:'\\item A\\label{new}'},
    ...refs.map((_,i) => ({line:i+5,before:'old',after:'new'})),
    ...lines.slice(-3).map((line,i) => ({line:12+i,before:line,after:line.toUpperCase()}))
  ].map(entry => ({...entry,status:'pending'}));
  const item = await fixture(lines.join('\n')+'\n', entries, true, 'tex');
  const {api} = service();
  const sync = () => ready(api,item);
  let state = await sync();
  const ids = state.files[0].hunks.map(h => h.id);
  await api.decide(item.request,item.relative,ids[9],'accepted',state.revision);
  state = await sync();
  await api.decide(item.request,item.relative,ids[10],'ignored',state.revision);
  state = await sync();
  const original = await read(item.target), writes = sourceWrites.length;
  const decide = (choice,selection) => api.decideGroup(item.request,item.relative,choice,selection,state.revision);
  await assert.rejects(decide('accepted',[ids[0],ids[9]]), /changed/);
  await assert.rejects(decide('ignored',[ids[1],ids[10]]), /changed/);
  await decide('accepted',ids.slice(0,9).reverse());
  state = await sync();
  assert.equal(sourceWrites.length,writes+1);
  assert.deepEqual(await statuses(item),[...Array(9).fill('accepted'),'accepted','ignored','pending']);
  assert.equal(await read(item.target),[lines[0],lines[2],entries[1].after,lines[3],...refs.map(s=>s.replace('old','new')),'KEEP','no','later',''].join('\n'));
  assert.equal(state.lastGroup.count,9);
  await assert.rejects(decide('pending','forged'), /no longer current/);
  await assert.rejects(decide('pending',ids.slice(0,2)), /Invalid group/);
  await decide('pending',state.lastGroup.id);
  assert.equal((await sync()).lastGroup,undefined);
  assert.equal(sourceWrites.length,writes+2);
  assert.equal(await read(item.target),original);
  assert.deepEqual(await statuses(item),[...Array(9).fill('pending'),'accepted','ignored','pending']);
});

test('Manual group can undo a completed Ignore and preserves the separator on an unterminated append', async () => {
  const item = await fixture('one\r\ntwo',[
    {line:1,before:'one',after:'ONE',status:'pending'},
    {line:3,before:null,after:'three',status:'pending'}
  ]);
  const {api} = service();
  let state = await ready(api,item);
  const ids = state.files[0].hunks.map(h => h.id);
  assert.equal(state.files[0].hunks[1].applyAfter,'\r\nthree');
  for (const choice of ['ignored','accepted']) {
    const result = await api.decideGroup(item.request,item.relative,choice,ids,state.revision);
    assert.ok(result.completionPrompt);
    await api.resolveCompletion(item.request,result.completionPrompt.completionId,result.completionPrompt.revision,false,false);
    state = await ready(api,item);
    assert.equal(state.closed,true);
    assert.equal(await read(item.target),choice === 'accepted' ? 'ONE\r\ntwo\r\nthree' : item.before);
    assert.deepEqual(await statuses(item),[choice,choice]);
    await api.decideGroup(item.request,item.relative,'pending',state.lastGroup.id,state.revision);
    state = await ready(api,item);
    assert.equal(state.closed,false);
    assert.equal(await read(item.target),item.before);
    assert.deepEqual(await statuses(item),['pending','pending']);
  }
});

test('MCP returns fresh numbers across pages and links the exact pending entries in Preview', async () => {
  const {api,state} = service(), workspace = Uri.file(scratch).toString();
  const host = new McpHost(state, api, async () => {}, () => false);
  const call = (method,args) => host.handler(method,args,workspace);
  const relative = 'linked-tags.tex', source = 'A\nB\nC\n';
  const target = Uri.file(path.join(scratch,relative)), request = Uri.file(target.fsPath + '.rr');
  await fs.writeFile(target.fsPath,source);
  const {hash} = await call('read_target',{path: relative});
  const {requestId} = await call('create_request',{path:relative,expectedHash:hash,clientRequestId:'linked-tags',
    request:[{line:1,before:'A',after:'a',tags:['move-1']},
      {line:2,before:'B',after:null,reason:'Relocate'}, {line:4,before:null,after:'B'}]});
  const first = await ready(api,{request});
  await api.decide(request,relative,first.files[0].hunks[0].id,'ignored',first.revision);
  const page = await call('get_request',{requestId,offset:1,limit:1});
  assert.equal(page.entries.length,1);
  assert.equal(page.nextTagNumbers.move,2);
  const link = 'move-' + page.nextTagNumbers.move;
  const edit = {requestId,revision:page.revision,tags:[{entryIndex:1,tags:[link]},{entryIndex:2,tags:[link]}]};
  assert.equal((await call('validate_update',edit)).valid,true);
  const result = await call('update_request',edit);
  assert.equal(result.requestId,requestId);
  const live = await call('get_request',{requestId});
  assert.equal(live.nextTagNumbers.move,3);
  assert.equal(live.entries[1].reason,'Relocate');
  assert.deepEqual(live.hunks.map(h=>h.tags),[undefined,['move-2'],['move-2']]);
  assert.equal(JSON.stringify(live).includes('undoTags'),false);
  assert.equal(JSON.stringify(live).includes('displayTags'),false);
  await api.undo(request,relative,first.files[0].hunks[0].id,live.revision);
  const restored = await ready(api,{request});
  assert.deepEqual(restored.files[0].hunks.map(h=>h.tags),[['move-1'],['move-2'],['move-2']]);
  await assert.rejects(call('update_request',edit), {code:'REQUEST_CHANGED'});
  assert.equal(await read(target),source);
});

test('Tag amendments keep a partially applied PDF usable without allowing stale decisions', async () => {
  const item = await pdfFixture();
  await setPdfDecisions(item,['accepted','pending']);
  const apply = async () => {
    const state = await readReady(item.api,item);
    await item.api.applyPdfReview(item.request,state.revision,state.pdfReview.pdfHash);
  };
  await apply();
  const after = await ready(item.api,item);
  const tag = async (revision,n) => item.api.amendPending(item.request,item.relative,revision,[
    {entryIndex:1,line:3,before:'three',after:'THREE',tags:['add-'+n]}
  ]);
  await tag(after.revision,1);
  await setPdfDecisions(item,['accepted','ignored']);
  await apply();
  assert.deepEqual(await statuses(item),['accepted','ignored']);
  const state = await ready(item.api,item);
  await item.api.undo(item.request,item.relative,state.files[0].hunks[1].id,state.revision);
  await tag((await ready(item.api,item)).revision,2);
  await assert.rejects(apply(),/original or local review decisions changed/i);
  assert.deepEqual(await statuses(item),['accepted','pending']);
});

test('Tags follow a move pair through partial decisions, reload, Group, Undo and Clean', async () => {
  const item = await fixture('A\nB\nC\n', [
    {line:4, before:null, after:'A', status:'pending', tags:['move-1','add']},
    {line:1, before:'A', after:null, status:'pending', tags:['delete','move-1']},
    {line:2, before:'B', after:'BB', status:'pending', tags:['add-1']}
  ], true, 'tex');
  const first = service();
  let state = await ready(first.api, item);
  const ids = state.files[0].hunks.map(h => h.id);
  const tags = () => state.files[0].hunks.map(h => h.tags);
  const visibleTags = () => state.files[0].hunks.map(h => h.displayTags ?? h.tags);
  const original = [['delete','move-1'], ['add-1'], ['move-1','add']];
  assert.deepEqual(tags(), original);
  await first.api.decide(item.request, item.relative, ids[0], 'ignored', state.revision);
  const {api} = service(first.state);
  state = await ready(api, item);
  assert.deepEqual(tags(), [['delete'], ['add-1'], ['move-1','add']]);
  assert.deepEqual(visibleTags(), original);
  assert.ok(!JSON.stringify(state).includes('undoTags'));
  await api.undo(item.request, item.relative, ids[0], state.revision);
  state = await ready(api, item);
  assert.deepEqual(tags(), original);
  const groupIds = state.files[0].hunks.filter(h => h.tags.includes('move-1')).map(h => h.id);
  await api.decideGroup(item.request, item.relative, 'accepted', groupIds, state.revision);
  state = await ready(api, item);
  assert.equal(await read(item.target), 'B\nC\nA\n');
  assert.deepEqual(tags(), [['delete'], ['add-1'], ['add']]);
  assert.deepEqual(visibleTags(), original);
  const group = state.lastGroup.id;
  const body = {line:2, before:'B', after:'BB', entryIndex:2, tags:['add-2']};
  await api.amendPending(item.request, item.relative, state.revision, [body]);
  state = await ready(api, item);
  assert.equal(state.lastGroup.id, group);
  await api.decideGroup(item.request, item.relative, 'pending', group, state.revision);
  state = await ready(api, item);
  assert.equal(await read(item.target), item.before);
  assert.deepEqual(tags(), [original[0], ['add-2'], original[2]]);
  await api.decideGroup(item.request, item.relative, 'ignored', groupIds, state.revision);
  state = await ready(api, item);
  await api.cleanRequest(item.request, item.relative, state.revision);
  const saved = JSON.parse(await read(item.request));
  assert.deepEqual(saved.request.map(e => e.tags), [['add-2']]);
  assert.equal(JSON.stringify(saved).includes('undoTags'), false);
  assert.equal(await read(item.target), item.before);
});

test('Tag-only amendments preserve draft identity, extension fields and source, including a denied late permission check', async () => {
  const item = await fixture('one\r\ntwo\r\n', [
    {line:1, before:'one', after:'ONE', status:'pending', additional:{key:'extra'}},
    {line:2, before:'two', after:'TWO', status:'pending', tags:['add']}
  ]);
  const {api,state:storage} = service();
  const readRR = () => read(item.request);
  await fs.writeFile(item.request.fsPath, '\uFEFF'+(await readRR()).replace(/\n/g,'\r\n'));
  let state = await ready(api, item);
  await api.editPending(item.request, item.relative, state.files[0].hunks[0].id, 'edited', state.revision);
  state = await ready(api, item);
  const before = await readRR(), writes = sourceWrites.length;
  const entries = JSON.parse(before.slice(1)).request.map(({line,before,after,reason}, entryIndex) =>
    ({line,before,after,reason,entryIndex,tags: entryIndex ? [] : ['move-3']}));
  const args = [item.request,item.relative,state.revision,entries];
  const invalid = [...args.slice(0,3), [{...entries[0],tags:['move-3','add']}, entries[1]]];
  await assert.rejects(api.validatePending(...invalid), /at most one tag/);
  await assert.rejects(api.amendPending(...invalid), /at most one tag/);
  await api.validatePending(...args);
  assert.equal(await readRR(), before);
  await assert.rejects(api.amendPending(...args, undefined, () => {throw Error('Tag type removed.');}), /type removed/);
  assert.equal(await readRR(), before);
  assert.deepEqual(journals(storage), []);
  await api.amendPending(...args);
  const next = await ready(api, item);
  assert.notEqual(next.revision,state.revision);
  assert.equal(next.requestIdentity,state.requestIdentity);
  assert.deepEqual(next.files[0].hunks.map(h=>h.id),state.files[0].hunks.map(h=>h.id));
  assert.deepEqual(next.files[0].hunks.map(h=>h.tags),[['move-3'],undefined]);
  assert.equal(next.files[0].hunks[0].editedInReview,true);
  const raw = await readRR();
  assert.ok(raw.startsWith('\uFEFF') && !/(?<!\r)\n/.test(raw));
  assert.deepEqual(JSON.parse(raw.slice(1)).request[0].additional,{key:'extra'});
  await assert.rejects(api.amendPending(...args),/changed/i);
  await assert.rejects(api.amendPending(item.request,item.relative,next.revision,entries),/does not change/);
  const [{tags,...keep},second] = entries;
  await api.amendPending(item.request,item.relative,next.revision,[{...keep,reason:'why'}, {...second,after:'second',tags:['add-4']}]);
  const edited = await ready(api, item);
  assert.deepEqual(edited.files[0].hunks.map(h=>h.tags),[['move-3'],['add-4']]);
  assert.equal(edited.files[0].hunks[0].editedInReview,true);
  assert.equal(await read(item.target),item.before);
  assert.equal(sourceWrites.length,writes);
});

test('Review PDF keeps tags and undo history local and applies decisions to the latest tag-only revision', async () => {
  const item = await pdfFixture({},[
    {line:1, before:'one', after:'ONE\nnew line', status:'pending', tags:['move-3','delete']},
    {line:3, before:'three', after:'THREE', status:'pending', tags:['move-3']}
  ]);
  const artifact = await setPdfDecisions(item,['accepted','ignored']);
  assert.ok(!JSON.stringify(artifact.manifest).includes('move-3'));
  const pending = JSON.parse(await read(item.request)).request.map(({status,...entry},entryIndex) =>
    ({...entry,entryIndex,tags:entryIndex ? ['move-4'] : ['delete','move-4']}));
  await item.api.amendPending(item.request,item.relative,item.preview.revision,pending);
  let state = await readReady(item.api, item);
  assert.equal(state.pdfReview.canApply,true,state.pdfReview.error);
  await item.api.applyPdfReview(item.request, state.revision, state.pdfReview.pdfHash);
  state = await ready(item.api,item);
  assert.deepEqual(state.files[0].hunks.map(h=>h.tags),[['delete'],undefined]);
  assert.deepEqual(state.files[0].hunks.map(h=>h.displayTags),[['delete','move-4'],['move-4']]);
  await item.api.undoFile(item.request,item.relative,state.revision);
  state = await ready(item.api,item);
  assert.deepEqual(state.files[0].hunks.map(h=>h.tags),[['delete','move-4'],['move-4']]);
  assert.equal(await read(item.target),item.before);
});

test('Manual group rejects stale, conflicting and partial choices without applying a subset', async () => {
  const item = await fixture(), {api,state:storage} = service();
  const before = await ready(api,item), ids = before.files[0].hunks.map(h => h.id);
  const submit = (selection,revision=before.revision) => api.decideGroup(item.request,item.relative,'accepted',selection,revision);
  const raw = await read(item.request);
  for (const selection of [[ids[0]], [ids[0],ids[0]], [ids[0],'missing']]) await assert.rejects(submit(selection));
  sourceFault = {path:item.target.fsPath,when:'before'};
  await assert.rejects(submit(ids),/Injected source failure/);
  assert.equal(await read(item.target),item.before);
  assert.equal(journals(storage).length,0);
  const manual = item.before.replace('three','manual');
  await fs.writeFile(item.target.fsPath,manual);
  await assert.rejects(submit(ids),/select again/);
  const state = await ready(api,item);
  assert.ok(state.files[0].hunks[1].conflict);
  await assert.rejects(submit(ids,state.revision),/changed inside/);
  assert.equal(await read(item.target),manual);
  assert.equal(await read(item.request),raw);
});

test('Manual group recovers a failed RR write together and rejects Undo after direct edits', async () => {
  const item = await fixture(), {api,requestFault} = service();
  let state = await ready(api,item);
  const ids = state.files[0].hunks.map(h => h.id), writes = sourceWrites.length;
  requestFault.remaining = 1;
  await api.decideGroup(item.request,item.relative,'accepted',ids,state.revision);
  assert.equal(sourceWrites.length,writes+1);
  assert.deepEqual(await statuses(item),['accepted','accepted']);
  state = await ready(api,item);
  await fs.writeFile(item.target.fsPath,'manual\ncontext\nTHREE\n');
  const updated = await ready(api,item);
  assert.equal(updated.lastGroup,undefined);
  for (const revision of [state.revision,updated.revision]) {
    await assert.rejects(api.decideGroup(item.request,item.relative,'pending',state.lastGroup.id,revision));
  }
  assert.deepEqual(await statuses(item),['accepted','accepted']);
  assert.equal(await read(item.target),'manual\ncontext\nTHREE\n');
});

test('Accept all preserves ignored choices by default and can explicitly include them in one write', async t => {
  t.after(() => settings.delete('acceptAllScope'));
  for (const option of [undefined, {includeIgnored:false,rememberScope:true},
      {includeIgnored:true,rememberScope:false}, {includeIgnored:true,rememberScope:true}]) {
    settings.delete('acceptAllScope');
    const item = await fixture('one\ncontext\nthree\nmore\nfive\n',[
      {line:1,before:'one',after:'ONE',status:'pending'},
      {line:3,before:'three',after:'THREE',status:'pending'},
      {line:5,before:'five',after:'FIVE',status:'pending'}
    ]);
    const {api, state: saved} = service();
    let state = await ready(api,item);
    assert.equal(state.acceptAllScope,'ask');
    const [first,second] = state.files[0].hunks;
    await api.decide(item.request,item.relative,first.id,'accepted',state.revision);
    state = await ready(api,item);
    await api.decide(item.request,item.relative,second.id,'ignored',state.revision);
    state = await ready(api,item);
    const start = sourceWrites.length;
    const result = await api.decide(item.request,item.relative,undefined,'accepted',state.revision,'user',undefined,option);
    assert.ok(result.completionPrompt);
    assert.equal(sourceWrites.length,start+1);
    assert.deepEqual(await statuses(item),['accepted',option?.includeIgnored?'accepted':'ignored','accepted']);
    assert.equal(await read(item.target),option?.includeIgnored?'ONE\ncontext\nTHREE\nmore\nFIVE\n':'ONE\ncontext\nthree\nmore\nFIVE\n');
    state = await ready(api,item);
    assert.equal(state.acceptAllScope,option?.rememberScope?(option.includeIgnored?'includeIgnored':'pending'):'ask');
    await assert.rejects(api.decide(item.request,item.relative,undefined,'accepted',state.revision,'user',undefined,
      {includeIgnored:true,rememberScope:true}),/no pending changes/i);
    assert.equal(journals(saved).length,0);
  }
});

test('Accept all scope cannot be reused by an agent, single-row action, stale revision or manual conflict', async t => {
  const item = await fixture(), {api} = service();
  const option = {includeIgnored:true,rememberScope:true};
  const before = await ready(api,item);
  const [first,second] = before.files[0].hunks;
  await api.decide(item.request,item.relative,first.id,'ignored',before.revision);
  const state = await ready(api,item);
  const decide = (id, revision, origin='user') => api.decide(item.request,item.relative,id,'accepted',revision,origin,undefined,option);
  settings.set('mcp.allowAgentDecisions',true);
  t.after(()=>{settings.delete('mcp.allowAgentDecisions');settings.delete('acceptAllScope');});
  await assert.rejects(decide(undefined,state.revision,'agent'),/Only Accept all/);
  await assert.rejects(decide(second.id,state.revision),/Only Accept all/);
  await assert.rejects(decide(undefined,before.revision),/request changed/i);
  const manual = 'manually edited\ncontext\nthree\n';
  await fs.writeFile(item.target.fsPath,manual);
  const changed = await ready(api,item);
  assert.ok(changed.files[0].hunks[0].undoBlocked);
  await assert.rejects(decide(undefined,changed.revision),/Undo is unavailable/i);
  assert.equal(settings.has('acceptAllScope'),false);
  assert.deepEqual(await statuses(item),['ignored','pending']);
  assert.equal(await read(item.target),manual);
  await api.decide(item.request,item.relative,undefined,'accepted',changed.revision);
  assert.equal(await read(item.target),'manually edited\ncontext\nTHREE\n');
  assert.deepEqual(await statuses(item),['ignored','accepted']);
});

test('Accept all remembered inclusion never changes the pending-only MCP bulk operation', async t => {
  const item = await fixture(), created = service(), call = listMcpFixture(t,item,created);
  let state = await ready(created.api,item);
  await created.api.decide(item.request,item.relative,state.files[0].hunks[0].id,'ignored',state.revision);
  settings.set('mcp.allowAgentDecisions',true);
  settings.set('acceptAllScope','includeIgnored');
  t.after(()=>{settings.delete('mcp.allowAgentDecisions');settings.delete('acceptAllScope');});
  const {requestId,revision} = (await call('list_requests')).requests[0];
  await call('decide',{requestId,revision,decision:'accepted'});
  assert.deepEqual(await statuses(item),['ignored','accepted']);
  assert.equal(await read(item.target),'one\ncontext\nTHREE\n');
});

test('Pending all restores mixed replacements additions and deletions in one write while preserving unrelated edits', async () => {
  const before = 'header\nold first\nold second\nkeep\ndelete me\nignore me\npending me\nfooter\n';
  const entries = [
    {line:2,before:'old first\nold second',after:'new first\nnew second\nnew third',status:'pending'},
    {line:4,before:null,after:'inserted a\ninserted b',status:'pending'},
    {line:5,before:'delete me',after:null,status:'pending'},
    {line:6,before:'ignore me',after:'ignored proposal',status:'pending'},
    {line:7,before:'pending me',after:'pending proposal',status:'pending'},
  ];
  const item = await fixture(before,entries), created = service();
  let state = await ready(created.api,item); const ids = state.files[0].hunks.map(hunk => hunk.id);
  for (const [index,decision] of [[0,'accepted'],[1,'accepted'],[2,'accepted'],[3,'ignored']]) {
    await created.api.decide(item.request,item.relative,ids[index],decision,state.revision); state = await ready(created.api,item);
  }
  await fs.writeFile(item.target.fsPath,(await read(item.target)).replace('header\n','user header\n'));
  state = await ready(created.api,item);
  const writes = sourceWrites.length, revision = state.revision;
  assert.equal(await created.api.undoFile(item.request,item.relative,revision),undefined);
  assert.equal(sourceWrites.length,writes+1,'All approved source changes are restored by one transaction');
  assert.equal(await read(item.target),before.replace('header\n','user header\n'));
  assert.deepEqual(await statuses(item),entries.map(()=>'pending'));
  assert.deepEqual(JSON.parse(await read(item.request)).request.map(entry=>entry.line),entries.map(entry=>entry.line));
  state = await ready(service(created.state).api,item);
  assert.equal(state.closed,false); assert.notEqual(state.revision,revision);
  assert.deepEqual(state.files[0].hunks.map(hunk=>hunk.id),ids);
  assert.equal(journals(created.state).length,0);
});

test('Pending all reopens ignored requests without a source write or a completion prompt and invalidates the old prompt', async () => {
  const item=await fixture(),{api}=service(); let state=await ready(api,item); let completions=0;
  api.setCompletionRecorder(async()=>{completions++;});
  const completed=await api.decide(item.request,item.relative,undefined,'ignored',state.revision);
  assert.ok(completed.completionPrompt); assert.equal(completions,1);
  state=await ready(api,item); const writes=sourceWrites.length;
  assert.equal(await api.undoFile(item.request,item.relative,state.revision),undefined);
  assert.equal(sourceWrites.length,writes); assert.equal(completions,1);
  assert.deepEqual(await statuses(item),['pending','pending']); assert.equal(await read(item.target),item.before);
  const prompt=completed.completionPrompt;
  await assert.rejects(api.resolveCompletion(item.request,prompt.completionId,prompt.revision,true,false),/no longer current/);
  assert.equal((await ready(api,item)).closed,false);
});

test('Pending all rejects stale dirty untrusted and empty actions without changing either file', async () => {
  for (const kind of ['stale','dirty-source','dirty-request','untrusted','no-reviewed','unknown-file']) {
    const item=await fixture(),{api}=service(); let state=await ready(api,item);
    if(kind!=='no-reviewed') {await api.decide(item.request,item.relative,state.files[0].hunks[0].id,'accepted',state.revision);state=await ready(api,item);}
    let dirty;
    if(kind.startsWith('dirty-')) {dirty=await vscode.workspace.openTextDocument(kind==='dirty-source'?item.target:item.request);dirty.isDirty=true;}
    if(kind==='untrusted')vscode.workspace.isTrusted=false;
    const raw=await read(item.request),source=await read(item.target),writes=sourceWrites.length;
    try {
      await assert.rejects(api.undoFile(item.request,kind==='unknown-file'?'outside.txt':item.relative,kind==='stale'?'obsolete':state.revision),
        /request changed|unsaved|Save the .rr|Trust this workspace|no accepted or ignored|not part of the request/i);
      assert.equal(await read(item.request),raw);assert.equal(await read(item.target),source);assert.equal(sourceWrites.length,writes);
    } finally {if(dirty)dirty.isDirty=false;vscode.workspace.isTrusted=true;}
  }
});

test('Pending all cannot partially reset a review when an accepted or ignored block has manual changes', async () => {
  for (const blockedDecision of ['accepted','ignored']) {
    const item=await fixture(),created=service();let state=await ready(created.api,item);
    const ids=state.files[0].hunks.map(h=>h.id);
    await created.api.decide(item.request,item.relative,ids[0],'accepted',state.revision);state=await ready(created.api,item);
    await created.api.decide(item.request,item.relative,ids[1],blockedDecision,state.revision);
    await fs.writeFile(item.target.fsPath,'ONE\ncontext\nmanual changed review\n');
    state=await ready(created.api,item); assert.ok(state.files[0].hunks[1].undoBlocked);
    const source=await read(item.target),raw=await read(item.request),writes=sourceWrites.length;
    await assert.rejects(created.api.undoFile(item.request,item.relative,state.revision),/Undo is unavailable/i);
    assert.equal(await read(item.target),source);assert.equal(await read(item.request),raw);assert.equal(sourceWrites.length,writes);
    assert.equal(journals(created.state).length,0);
  }
});

test('Pending all preserves an unrelated pending conflict and its manual source', async () => {
  const item=await fixture(),{api}=service();let state=await ready(api,item);
  await api.decide(item.request,item.relative,state.files[0].hunks[0].id,'accepted',state.revision);
  await fs.writeFile(item.target.fsPath,'ONE\ncontext\nmanual pending replacement\n');state=await ready(api,item);
  assert.ok(state.files[0].hunks[1].conflict);
  await api.undoFile(item.request,item.relative,state.revision);
  assert.equal(await read(item.target),'one\ncontext\nmanual pending replacement\n');
  assert.deepEqual(await statuses(item),['pending','pending']);
  assert.ok((await ready(api,item)).files[0].hunks[1].conflict);
});

test('Pending all source-write failure leaves every decision intact', async () => {
  const item=await fixture(),created=service();let state=await ready(created.api,item);
  await created.api.decide(item.request,item.relative,undefined,'accepted',state.revision);state=await ready(created.api,item);
  const raw=await read(item.request),source=await read(item.target);
  sourceFault={path:item.target.fsPath,when:'before'};
  await assert.rejects(created.api.undoFile(item.request,item.relative,state.revision),/Injected source failure/);
  assert.equal(await read(item.request),raw);assert.equal(await read(item.target),source);
  assert.deepEqual(await statuses(item),['accepted','accepted']);assert.equal(journals(created.state).length,0);
});


test('PDF navigation forwards project output settings to the requested group, independent of Workshop viewer preference', async () => {
  const item = await fixture(undefined, undefined, true, 'tex'), {api} = service(), state = await ready(api, item);
  const opens = sourceNavigations.length, start = pdfCommands.length, shown = [];
  const config = {'latex.outDir': '%DIR%/out', 'latex.auxDir': 'auxiliary', 'latex.jobname': 'article', 'view.pdf.viewer': 'external'};
  for (const [key, value] of Object.entries(config)) settings.set(key, value);
  api.sourcePdfs.open = async (input, column, validate) => {
    assert.equal(await validate(), true);
    shown.push([input.targetPath, input.line, input.outDir, input.auxDir, input.jobname, column]);
  };
  try {
    for (const hunk of state.files[0].hunks) await api.openTargetPdf(item.request, item.relative, hunk.id, state.revision, 5);
  } finally {for (const key of Object.keys(config)) settings.delete(key);}
  assert.deepEqual(shown, [1, 3].map(line => [item.target.fsPath, line, '%DIR%/out', 'auxiliary', 'article', 5]));
  assert.equal(sourceNavigations.length, opens); assert.equal(pdfCommands.length, start);
});

function pdfProgressGate() {
  let resolve; const promise = new Promise(done => {resolve = done;}); return {promise, resolve};
}

test('PDF progress spans confirmation and deferred compiler passes with one stable start time', async () => {
  const item = await fixture(undefined, undefined, true, 'tex');
  const prompted = pdfProgressGate(), consent = pdfProgressGate(), compiling = pdfProgressGate(), finishCompile = pdfProgressGate();
  let compilerReport;
  const fake = fakePdfTools({compile: async (_input, report) => {
    compilerReport = report;
    report({stage: 'diffing', message: 'Generating comparison…'});
    report({stage: 'compiling', message: 'Compiling PDF — pass 1 of 3…'});
    compiling.resolve();
    await finishCompile.promise;
  }});
  const {api} = service(undefined, undefined, fake.tools), state = await ready(api, item), events = [];
  api.onDidChangePdfGeneration(event => events.push({kind: 'progress', ...event}));
  api.onDidFinishPdfGeneration(event => events.push({kind: 'result', ...event}));
  let refreshes = 0; api.onDidChange(() => {refreshes++;});
  const warning = vscode.window.showWarningMessage;
  vscode.window.showWarningMessage = async () => {prompted.resolve(); return consent.promise;};
  try {
    const pending = api.generateReviewPdf(item.request, state.revision);
    await prompted.promise;
    const first = api.getPdfGenerationProgress(item.request);
    assert.equal(first.stage, 'confirming'); assert.equal(api.busy, true);
    assert.equal(first.cancellable, true); assert.ok(first.buildId);
    assert.ok(Number.isFinite(first.startedAt)); assert.ok(first.startedAt <= Date.now());
    assert.equal(api.getPdfGenerationProgress(Uri.file(item.request.fsPath + '.other')), undefined);
    first.message = 'mutated copy';
    assert.notEqual(api.getPdfGenerationProgress(item.request).message, first.message);
    assert.equal(api.isPdfGenerationActive(), true);
    consent.resolve('Build PDF'); await compiling.promise;
    assert.equal(api.isPdfGenerationActive(), true);
    const compilingState = api.getPdfGenerationProgress(item.request), previousRefreshes = refreshes;
    assert.match(compilingState.message, /pass 1/); assert.equal(compilingState.startedAt, first.startedAt);
    assert.equal(compilingState.cancellable, true); assert.equal(compilingState.buildId, first.buildId);
    compilerReport({stage: 'compiling', message: 'Compiling PDF — pass 2 of 3…'});
    assert.match(api.getPdfGenerationProgress(item.request).message, /pass 2/);
    assert.equal(refreshes, previousRefreshes, 'compiler stages do not trigger full review refreshes');
    finishCompile.resolve(); await pending;
    assert.equal(api.isPdfGenerationActive(), false);
    assert.equal(api.busy, false); assert.equal(api.getPdfGenerationProgress(item.request), undefined);
    assert.ok(events.filter(event => event.progress).every(event => event.uri.toString() === item.request.toString() && event.progress.startedAt === first.startedAt));
    assert.deepEqual(events.filter(event => event.progress).slice(-2).map(event => event.progress.stage), ['annotating', 'saving']);
    assert.equal(events.at(-2).progress, null); assert.equal(events.at(-1).outcome, 'created');
    assert.deepEqual(events.at(-1).warnings, ['Host test compiler']);
    assert.equal(events.find(event => event.progress?.stage === 'saving').progress.cancellable, false, 'the final save transaction cannot be cancelled');
    assert.equal(await read(item.target), item.before);
  } finally {consent.resolve('Build PDF'); finishCompile.resolve(); vscode.window.showWarningMessage = warning;}
});

for (const phase of ['queued', 'confirming']) test('Stop settles a ' + phase + ' PDF build without waiting for permission or the queue', async () => {
  const item = await pdfFixture(), {api, request, calls} = item;
  await setPdfDecisions(item, ['accepted', 'ignored']);
  const {revision} = await ready(api, item), pdf = await fs.readFile(request.fsPath + '.pdf');
  const raw = await read(request), count = calls.compile.length, buildId = require('node:crypto').randomUUID();
  const release = pdfProgressGate(), prompted = pdfProgressGate(), results = [];
  api.onDidFinishPdfGeneration(result => results.push([result.buildId, result.outcome]));
  const warning = vscode.window.showWarningMessage;
  const blocker = phase === 'queued' ? api.runExclusive(() => release.promise) : undefined;
  vscode.window.showWarningMessage = () => {prompted.resolve(); return release.promise;};
  let timeout;
  try {
    const pending = api.generateReviewPdf(request, revision, buildId);
    assert.equal(api.getPdfGenerationProgress(request)?.buildId, buildId, 'Stop is available immediately');
    if (phase === 'confirming') {
      await Promise.race([prompted.promise, pending.then(() => assert.fail('No build confirmation'))]);
      assert.equal(api.getPdfGenerationProgress(request).stage, 'confirming');
    }
    assert.equal(api.cancelReviewPdf(request, buildId), true);
    await Promise.race([pending, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(Error('Stop waited for ' + phase)), 2000);
    })]);
    assert.equal(api.busy, phase === 'queued', 'only the unrelated transaction may still own the lock');
    assert.equal(api.getPdfGenerationProgress(request), undefined);
    assert.deepEqual(results, [[buildId, 'cancelled']]);
  } finally {
    clearTimeout(timeout);
    vscode.window.showWarningMessage = warning;
    release.resolve('Build PDF'); // A late confirmation must never authorize the stopped build.
    await blocker;
  }
  await api.runExclusive(async () => {}); // Drain the cancelled queue entry.
  assert.equal(calls.compile.length, count);
  assert.deepEqual(await fs.readFile(request.fsPath + '.pdf'), pdf);
  assert.equal(await read(request), raw); assert.equal(await read(item.target), item.before);
  await api.generateReviewPdf(request, revision);
  assert.equal(calls.compile.length, count + 1);
  assert.deepEqual(results.map(([, outcome]) => outcome), ['cancelled', 'created']);
});

for (const stage of ['diffing', 'annotating']) test('PDF cancellation during ' + stage + ' keeps the saved review and releases the next build', async () => {
  const hooks = {}, item = await pdfFixture(hooks);
  const {api, request, state: {workspaceState}} = item;
  await setPdfDecisions(item, ['accepted', 'ignored']);
  const {revision} = await ready(api, item), filename = request.fsPath + '.pdf';
  const pdf = await fs.readFile(filename), raw = await read(request);
  const key = workspaceState.keys().find(key => key.endsWith('pdf-export'));
  const metadata = workspaceState.get(key);
  assert.ok(metadata);
  const started = pdfProgressGate(), release = pdfProgressGate(), results = [];
  api.onDidFinishPdfGeneration(result => results.push(result));
  hooks.compile = async (_input, report, signal) => {
    report({stage: 'diffing', message: 'Comparing LaTeX'});
    if (stage === 'diffing') {
      started.resolve(signal); await release.promise;
      signal.throwIfAborted();
    }
  };
  hooks.create = async signal => {
    started.resolve(signal); await release.promise;
    // Simulate a worker that returned bytes as cancellation arrived.
  };
  const pending = api.generateReviewPdf(request, revision);
  let buildId;
  try {
    const signal = await Promise.race([started.promise, pending.then(() => assert.fail('Build ended before ' + stage))]);
    const active = api.getPdfGenerationProgress(request);
    buildId = active.buildId;
    assert.ok(buildId); assert.equal(active.stage, stage); assert.equal(active.cancellable, true);
    assert.equal(api.cancelReviewPdf(Uri.file(request.fsPath + '.other'), buildId), false);
    assert.equal(api.cancelReviewPdf(request, buildId + '-stale'), false);
    assert.equal(signal.aborted, false);
    assert.equal(api.cancelReviewPdf(request, buildId), true);
    assert.equal(signal.aborted, true);
    assert.equal(api.getPdfGenerationProgress(request).stage, 'cancelling');
    assert.equal(api.cancelReviewPdf(request, buildId), false);
    assert.equal(api.busy, true, 'keep the transaction locked until cleanup');
  } finally {release.resolve(); await pending;}
  assert.equal(api.busy, false); assert.equal(api.getPdfGenerationProgress(request), undefined);
  assert.deepEqual(results.map(result => result.outcome), ['cancelled']);
  assert.equal(results[0].buildId, buildId); assert.equal(results[0].error, undefined);
  assert.equal(await read(item.target), item.before); assert.equal(await read(request), raw);
  assert.deepEqual(await fs.readFile(filename), pdf); assert.deepEqual(workspaceState.get(key), metadata);
  await assert.rejects(fs.access(item.calls.compile.at(-1).outputDirectory), {code: 'ENOENT'});
  assert.equal((await ready(api, item)).pdfReview.canApply, true);
  hooks.compile = (_input, _report, signal) => {
    assert.notEqual(api.getPdfGenerationProgress(request).buildId, buildId);
    assert.equal(api.cancelReviewPdf(request, buildId), false);
    assert.equal(signal.aborted, false);
  };
  await api.generateReviewPdf(request, revision);
  assert.equal(results.at(-1).outcome, 'created');
  assert.notDeepEqual(await fs.readFile(filename), pdf);
});

test('PDF compiler failure keeps diagnostic output tied to the failed build', async () => {
  const item = await fixture(undefined, undefined, true, 'tex');
  const fake = fakePdfTools({compile: (_input, report, _signal, log) => {
    report({stage: 'compiling', message: 'Compiling PDF pass 1'});
    log('Oldest output ' + 'x'.repeat(128 * 1024));
    log('pdflatex: ! Undefined control sequence.\n');
    log('l.42 \\missingMacro');
    throw Error('Compiler failed at review.tex:42');
  }});
  const {api} = service(undefined, undefined, fake.tools), {revision} = await ready(api, item);
  const events = [];
  api.onDidFinishPdfGeneration(event => events.push(event));
  await assert.rejects(api.generateReviewPdf(item.request, revision), /Compiler failed at review.tex:42/);
  assert.equal(events.length, 1);
  const [result] = events;
  assert.equal(result.outcome, 'failed'); assert.ok(result.buildId);
  assert.equal(result.stage, 'compiling');
  assert.ok(result.log.length < 70 * 1024);
  assert.match(result.log, /earlier build output omitted/i);
  assert.doesNotMatch(result.log, /Oldest output/);
  assert.match(result.error, /review\.tex:42/);
  assert.match(result.log, /Undefined control sequence\.[\s\S]*l\.42 \\missingMacro/);
  assert.match(result.log, /Compiler failed at review\.tex:42/);
});

for (const outcome of ['cancelled', 'compile failure', 'stale request']) test('PDF progress clears after ' + outcome, async () => {
  const item = await fixture(undefined, undefined, true, 'tex');
  const fake = fakePdfTools({compile: async () => {if (outcome === 'compile failure') throw Error('Progress compile failure');}});
  const {api} = service(undefined, undefined, fake.tools), state = await ready(api, item), events = [];
  api.onDidChangePdfGeneration(event => events.push({kind: 'progress', ...event}));
  api.onDidFinishPdfGeneration(event => events.push({kind: 'result', ...event}));
  const warning = vscode.window.showWarningMessage;
  if (outcome === 'cancelled') vscode.window.showWarningMessage = async () => undefined;
  try {
    const action = api.generateReviewPdf(item.request, outcome === 'stale request' ? 'outdated' : state.revision);
    if (outcome === 'cancelled') await action;
    else await assert.rejects(action, outcome === 'compile failure' ? /Progress compile failure/ : /request changed/);
    assert.equal(api.getPdfGenerationProgress(item.request), undefined); assert.equal(api.busy, false);
    assert.equal(events.at(-2).progress, null);
    assert.equal(events.at(-1).outcome, outcome === 'cancelled' ? 'cancelled' : 'failed');
    if (outcome !== 'cancelled') assert.match(events.at(-1).error, outcome === 'compile failure' ? /Progress compile failure/ : /request changed/);
    if (outcome !== 'compile failure') assert.equal(fake.calls.compile.length, 0);
    await assert.rejects(fs.access(item.request.fsPath + '.pdf'), {code: 'ENOENT'});
  } finally {vscode.window.showWarningMessage = warning;}
});


test('Import directly applies accepted and ignored PDF decisions in one source transaction', async () => {
  const item = await pdfFixture(); await setPdfDecisions(item, ['accepted', 'ignored'], false);
  const state = await ready(item.api, item), count = sourceWrites.length;
  const result = await item.api.importPdfReview(item.request, state.revision);
  assert.ok(result?.completionPrompt, 'Finishing the review preserves the usual cleanup question');
  assert.equal(await read(item.target), 'ONE\ncontext\nthree\n');
  assert.deepEqual(await statuses(item), ['accepted', 'ignored']);
  assert.equal(sourceWrites.length, count + 1);
  const after = await ready(item.api, item);
  assert.equal(after.pdfReview.imported, true); assert.equal(after.pdfReview.applied, true);
  assert.equal(after.pdfReview.pending, 0); assert.equal(after.pdfReview.canApply, false);
});

test('partial Import applies decided entries, then later Import completes the same export', async () => {
  const item = await pdfFixture(); await setPdfDecisions(item, ['accepted', 'pending'], false);
  let state = await ready(item.api, item); const count = sourceWrites.length;
  assert.equal(await item.api.importPdfReview(item.request, state.revision), undefined);
  assert.equal(await read(item.target), 'ONE\ncontext\nthree\n');
  assert.deepEqual(await statuses(item), ['accepted', 'pending']);
  state = await ready(item.api, item); assert.equal(state.pdfReview.pending, 1); assert.equal(state.pdfReview.accepted, 1);
  await setPdfDecisions(item, ['accepted', 'accepted'], false);
  state = await ready(item.api, item);
  const result = await item.api.importPdfReview(item.request, state.revision);
  assert.ok(result?.completionPrompt);
  assert.equal(await read(item.target), 'ONE\ncontext\nTHREE\n');
  assert.deepEqual(await statuses(item), ['accepted', 'accepted']);
  assert.equal(sourceWrites.length, count + 2);
});

test('later Import can revise previous PDF choices and return entries to pending against an unchanged receipt', async () => {
  const item = await pdfFixture(); await setPdfDecisions(item, ['accepted', 'ignored'], false);
  let state = await ready(item.api, item); await item.api.importPdfReview(item.request, state.revision);
  await setPdfDecisions(item, ['ignored', 'accepted'], false); state = await ready(item.api, item);
  await item.api.importPdfReview(item.request, state.revision);
  assert.equal(await read(item.target), 'one\ncontext\nTHREE\n');
  assert.deepEqual(await statuses(item), ['ignored', 'accepted']);
  await setPdfDecisions(item, ['pending', 'pending'], false); state = await ready(item.api, item);
  assert.equal(await item.api.importPdfReview(item.request, state.revision), undefined);
  assert.equal(await read(item.target), item.before); assert.deepEqual(await statuses(item), ['pending', 'pending']);
});

test('repeated Import and restart preserve the same decisions without replaying writes or completion prompts', async () => {
  const item = await pdfFixture(); const rawPending = await read(item.request), count = sourceWrites.length;
  let state = await ready(item.api, item);
  assert.equal(await item.api.importPdfReview(item.request, state.revision), undefined);
  assert.equal(sourceWrites.length, count); assert.equal(await read(item.request), rawPending);
  await setPdfDecisions(item, ['accepted', 'ignored'], false); state = await ready(item.api, item);
  await item.api.importPdfReview(item.request, state.revision);
  const raw = await read(item.request), source = await read(item.target), afterCount = sourceWrites.length;
  state = await ready(item.api, item);
  assert.equal(await item.api.importPdfReview(item.request, state.revision), undefined);
  const restarted = service(item.state, undefined, item.tools).api;
  state = await ready(restarted, item);
  assert.equal(await restarted.importPdfReview(item.request, state.revision), undefined);
  assert.equal(await read(item.request), raw); assert.equal(await read(item.target), source);
  assert.equal(sourceWrites.length, afterCount);
});

test('Preview PDF navigation checks the current .rr identity without reading or importing form choices', async () => {
  const item = await pdfFixture(), reveals = [];
  item.api.setPdfReviewReveal(async (...args) => {reveals.push(args);});
  await setPdfDecisions(item, ['ignored', 'accepted'], false);
  const first = await ready(item.api, item);
  await item.api.decide(item.request, item.relative, first.files[0].hunks[0].id, 'accepted', first.revision);
  const state = await ready(item.api, item), raw = await read(item.request), source = await read(item.target);
  const pdf = item.request.fsPath + '.pdf', bytes = await fs.readFile(pdf), reads = item.calls.read;
  const navigate = (...args) => item.api.openPdfReviewChange(item.request, ...args);
  for (const hunk of state.files[0].hunks) {
    await navigate(item.relative, hunk.id, state.revision, 2);
    assert.deepEqual(reveals.pop(), [Uri.file(pdf), {hunkId: hunk.id, entryIndex: hunk.entryIndex, requestIdentity: state.requestIdentity}, 2]);
  }
  const id = state.files[0].hunks[0].id;
  await assert.rejects(navigate(item.relative, id, first.revision, 2), /request changed/i);
  await assert.rejects(navigate('../elsewhere.tex', id, state.revision, 2), /existing change/i);
  await assert.rejects(navigate(item.relative, '__proto__', state.revision, 2), /existing change/i);
  assert.equal(item.calls.read, reads);
  assert.equal(await read(item.request), raw);
  assert.equal(await read(item.target), source);
  assert.deepEqual(await fs.readFile(pdf), bytes);
  await fs.unlink(pdf);
  await assert.rejects(navigate(item.relative, id, state.revision, 2), /No companion review PDF/);
  assert.deepEqual(reveals, []);
});

test('Import waits for this companion viewer to flush selections before reading or applying the PDF', async () => {
  const item = await pdfFixture(); let release, entered;
  const gate = new Promise(resolve => {release = resolve;}), started = new Promise(resolve => {entered = resolve;});
  item.api.setPdfReviewFlush(async uri => {
    assert.equal(uri.toString(), Uri.file(item.request.fsPath + '.pdf').toString());
    entered(); await gate;
    await setPdfDecisions(item, ['accepted', 'ignored'], false);
  });
  const state = await ready(item.api, item), reads = item.calls.read, count = sourceWrites.length;
  const importing = item.api.importPdfReview(item.request, state.revision);
  await started;
  try {
    assert.equal(item.calls.read, reads, 'Unsaved viewer choices are flushed before form bytes are parsed');
    assert.equal(sourceWrites.length, count); assert.deepEqual(await statuses(item), ['pending', 'pending']);
  } finally {release();}
  await importing;
  assert.ok(item.calls.read > reads);
  assert.equal(await read(item.target), 'ONE\ncontext\nthree\n'); assert.deepEqual(await statuses(item), ['accepted', 'ignored']);
});

test('a failed viewer flush aborts Import before reading or writing source decisions', async () => {
  const item = await pdfFixture(); await setPdfDecisions(item, ['accepted', 'ignored'], false);
  item.api.setPdfReviewFlush(async () => {throw Error('Pending PDF selections could not be saved');});
  const state = await ready(item.api, item), raw = await read(item.request), reads = item.calls.read, count = sourceWrites.length;
  await assert.rejects(item.api.importPdfReview(item.request, state.revision), /could not be saved/);
  assert.equal(item.calls.read, reads); assert.equal(sourceWrites.length, count);
  assert.equal(await read(item.target), item.before); assert.equal(await read(item.request), raw); assert.equal(item.api.busy, false);
});

test('Import refuses untrusted workspaces before flushing or applying saved decisions', async () => {
  const item = await pdfFixture(); await setPdfDecisions(item, ['accepted', 'ignored'], false);
  let flushes = 0; item.api.setPdfReviewFlush(async () => {flushes++;});
  const state = await ready(item.api, item), raw = await read(item.request), count = sourceWrites.length;
  vscode.workspace.isTrusted = false;
  try {await assert.rejects(item.api.importPdfReview(item.request, state.revision), /Trust/);}
  finally {vscode.workspace.isTrusted = true;}
  assert.equal(flushes, 0); assert.equal(sourceWrites.length, count);
  assert.equal(await read(item.target), item.before); assert.equal(await read(item.request), raw);
});

test('Import rejects changed local decisions after an earlier PDF application', async () => {
  const item = await pdfFixture(); await setPdfDecisions(item, ['accepted', 'pending'], false);
  let state = await ready(item.api, item); await item.api.importPdfReview(item.request, state.revision);
  state = await ready(item.api, item);
  await item.api.decide(item.request, item.relative, state.files[0].hunks[1].id, 'ignored', state.revision);
  await setPdfDecisions(item, ['accepted', 'accepted'], false); state = await ready(item.api, item);
  const raw = await read(item.request), source = await read(item.target), count = sourceWrites.length;
  await assert.rejects(item.api.importPdfReview(item.request, state.revision), /changed|match|different/i);
  assert.equal(await read(item.request), raw); assert.equal(await read(item.target), source); assert.equal(sourceWrites.length, count);
});

test('failed automatic Import can retry source application without losing the saved PDF review', async () => {
  const item = await pdfFixture(); await setPdfDecisions(item, ['accepted', 'ignored'], false);
  let state = await ready(item.api, item); sourceFault = {path: item.target.fsPath, when: 'before'};
  await assert.rejects(item.api.importPdfReview(item.request, state.revision), /Injected source failure/);
  assert.equal(await read(item.target), item.before); assert.deepEqual(await statuses(item), ['pending', 'pending']);
  state = await ready(item.api, item); await item.api.importPdfReview(item.request, state.revision);
  assert.equal(await read(item.target), 'ONE\ncontext\nthree\n'); assert.deepEqual(await statuses(item), ['accepted', 'ignored']);
});

function notebookSource() {
  const code = (id, source) => ({cell_type: 'code', execution_count: null, id, metadata: {}, outputs: [], source});
  return {cells: [code('first', ['x = 1\n', 'middle = 0\n', 'print(x)\n']), code('second', ['y = 2\n']),
    {cell_type: 'markdown', id: 'gray', metadata: {}, source: ['Untouched note\n']}],
    metadata: {}, nbformat: 4, nbformat_minor: 5};
}
const notebookText = value => JSON.stringify(value, null, 2) + '\n';
async function notebookFixture() {
  const original = notebookSource(), proposed = structuredClone(original);
  proposed.cells[0].source[0] = 'x = 10\n'; proposed.cells[0].source[2] = 'print(x + 1)\n';
  proposed.cells[1].source[0] = 'y = 20\n';
  const before = notebookText(original), after = notebookText(proposed);
  const {createRequestFromSnapshots} = require('../src/createRequest.ts');
  const entries = createRequestFromSnapshots('source.ipynb', before, after).request;
  return {...await fixture(before, entries, true, 'ipynb'), original, proposed, after};
}
function notebookGroup(state, source) {
  const notebook = state.files[0].notebook;
  assert.equal(notebook.issue, undefined, notebook.issue);
  const row = notebook.cells.find(cell => cell.before?.source === source || cell.after?.source === source);
  assert.ok(row?.groupId, 'Expected a notebook cell review group');
  return notebook.groups.find(group => group.id === row.groupId);
}

test('notebook cell decisions group separated JSON fragments and preserve other cell choices through Undo', async () => {
  const item = await notebookFixture(), {api} = service(); let state = await ready(api, item);
  const first = notebookGroup(state, item.original.cells[0].source.join(''));
  const second = notebookGroup(state, item.original.cells[1].source.join(''));
  assert.equal(state.files[0].notebook.groups.length, 2); assert.equal(first.hunkIds.length, 2);
  assert.ok(state.files[0].hunks.every(hunk => hunk.inlineChanges === undefined));
  const count = sourceWrites.length;
  assert.equal(await api.decideNotebookCell(item.request, item.relative, first.id, 'accepted', state.revision), undefined);
  assert.equal(sourceWrites.length, count + 1); assert.deepEqual(await statuses(item), ['accepted', 'accepted', 'pending']);
  const partial = structuredClone(item.original); partial.cells[0] = item.proposed.cells[0];
  assert.deepEqual(JSON.parse(await read(item.target)), partial);
  state = await ready(api, item);
  assert.equal(notebookGroup(state, item.original.cells[0].source.join('')).decision, 'accepted');
  const completed = await api.decideNotebookCell(item.request, item.relative, second.id, 'accepted', state.revision);
  assert.ok(completed.completionPrompt); assert.equal(await read(item.target), item.after);
  state = await ready(api, item);
  await api.decideNotebookCell(item.request, item.relative, first.id, 'pending', state.revision);
  const undone = structuredClone(item.original); undone.cells[1] = item.proposed.cells[1];
  assert.deepEqual(JSON.parse(await read(item.target)), undone);
  assert.deepEqual(await statuses(item), ['pending', 'pending', 'accepted']);
  state = await ready(api, item); assert.equal(state.closed, false);
  assert.equal(notebookGroup(state, item.original.cells[0].source.join('')).decision, 'pending');
});

test('notebook structural cell insertion commits atomically and all raw decisions reject invalid JSON intermediates', async () => {
  const original = notebookSource(); original.cells = [original.cells[0]];
  const before = notebookText(original), lines = before.split('\n');
  const closing = lines.indexOf('    }'); assert.ok(closing > 0);
  const added = {cell_type: 'markdown', id: 'new-cell', metadata: {}, source: ['Added cell\n']};
  const block = JSON.stringify(added, null, 2).split('\n').map(line => '    ' + line).join('\n');
  const item = await fixture(before, [
    {line: closing + 1, before: '}', after: '},', status: 'pending'},
    {line: closing + 2, before: null, after: block, status: 'pending'}
  ], true, 'ipynb');
  const created = service(); let state = await ready(created.api, item);
  const notebook = state.files[0].notebook;
  assert.equal(notebook.issue, undefined, notebook.issue); assert.equal(notebook.groups.length, 1);
  assert.equal(notebook.groups[0].hunkIds.length, 2);
  const raw = await read(item.request), count = sourceWrites.length;
  await assert.rejects(created.api.decide(item.request, item.relative, state.files[0].hunks[0].id, 'accepted', state.revision), /valid Jupyter notebooks/);
  assert.equal(await read(item.target), before); assert.equal(await read(item.request), raw); assert.equal(sourceWrites.length, count);
  assert.equal(journals(created.state).length, 0);
  await created.api.decideNotebookCell(item.request, item.relative, notebook.groups[0].id, 'accepted', state.revision);
  assert.equal(sourceWrites.length, count + 1); assert.deepEqual(JSON.parse(await read(item.target)).cells, [...original.cells, added]);
  state = await ready(created.api, item); const acceptedRequest = await read(item.request);
  await assert.rejects(created.api.undo(item.request, item.relative, state.files[0].hunks[0].id, state.revision), /valid Jupyter notebooks/);
  assert.equal(await read(item.request), acceptedRequest); assert.equal(sourceWrites.length, count + 1);
  await created.api.decideNotebookCell(item.request, item.relative, notebook.groups[0].id, 'pending', state.revision);
  assert.equal(await read(item.target), before); assert.deepEqual(await statuses(item), ['pending', 'pending']);
});

test('notebook dirty native editor blocks cell review and raw source writes without a dirty text document', async () => {
  const item = await notebookFixture(), {api} = service(); const state = await ready(api, item);
  const group = notebookGroup(state, item.original.cells[0].source.join(''));
  const native = await vscode.workspace.openNotebookDocument(item.target); native.isDirty = true;
  const raw = await read(item.request), count = sourceWrites.length;
  try {
    assert.equal(await findDirtyFile(item.target.fsPath), native);
    await assert.rejects(api.decideNotebookCell(item.request, item.relative, group.id, 'accepted', state.revision), /unsaved/);
    await assert.rejects(api.decide(item.request, item.relative, undefined, 'accepted', state.revision), /unsaved/);
    assert.equal(await read(item.target), item.before); assert.equal(await read(item.request), raw);
    assert.equal(sourceWrites.length, count);
  } finally {native.isDirty = false;}
});

test('notebook current untouched cells remain current after gray rebase and survive cell Accept and Undo', async () => {
  const item = await notebookFixture(), {api} = service(); let state = await ready(api, item);
  const group = notebookGroup(state, item.original.cells[0].source.join(''));
  const changed = structuredClone(item.original); changed.cells[2].source = ['User edited this note\n'];
  await fs.writeFile(item.target.fsPath, notebookText(changed));
  state = await ready(api, item);
  const untouched = state.files[0].notebook.cells.find(cell => cell.before?.source === 'User edited this note\n');
  assert.ok(untouched); assert.equal(untouched.after.source, untouched.before.source); assert.equal(untouched.groupId, undefined);
  assert.equal(notebookGroup(state, item.original.cells[0].source.join('')).id, group.id);
  await api.decideNotebookCell(item.request, item.relative, group.id, 'accepted', state.revision);
  state = await ready(api, item);
  assert.equal(JSON.parse(await read(item.target)).cells[2].source[0], 'User edited this note\n');
  await api.decideNotebookCell(item.request, item.relative, group.id, 'pending', state.revision);
  assert.equal(await read(item.target), notebookText(changed));
});

test('notebook cell guards reject unknown stale untrusted actions and bulk review preserves mixed choices', async () => {
  const item = await notebookFixture(), {api} = service(); let state = await ready(api, item);
  const group = notebookGroup(state, item.original.cells[0].source.join(''));
  const raw = await read(item.request), count = sourceWrites.length;
  await assert.rejects(api.decideNotebookCell(item.request, item.relative, 'unknown-cell', 'accepted', state.revision), /Unknown notebook/);
  await assert.rejects(api.decideNotebookCell(item.request, item.relative, group.id, 'pending', state.revision), /still pending/);
  vscode.workspace.isTrusted = false;
  try {await assert.rejects(api.decideNotebookCell(item.request, item.relative, group.id, 'accepted', state.revision), /Trust/);}
  finally {vscode.workspace.isTrusted = true;}
  assert.equal(await read(item.request), raw); assert.equal(sourceWrites.length, count);
  const stale = state.revision;
  await api.decide(item.request, item.relative, group.hunkIds[0], 'ignored', state.revision);
  state = await ready(api, item);
  assert.equal(notebookGroup(state, item.original.cells[0].source.join('')).decision, 'mixed');
  await assert.rejects(api.decideNotebookCell(item.request, item.relative, group.id, 'accepted', stale), /request changed/);
  await api.decideNotebookCell(item.request, item.relative, group.id, 'accepted', state.revision);
  assert.deepEqual(await statuses(item), ['ignored', 'accepted', 'pending']);
  state = await ready(api, item);
  await api.decideNotebookCell(item.request, item.relative, group.id, 'pending', state.revision);
  assert.deepEqual(await statuses(item), ['pending', 'pending', 'pending']); assert.equal(await read(item.target), item.before);
});

test('notebook cell Accept aborts on selected conflicts while Ignore preserves manual source', async () => {
  const item = await notebookFixture(), {api} = service(); let state = await ready(api, item);
  const group = notebookGroup(state, item.original.cells[0].source.join(''));
  const changed = structuredClone(item.original); changed.cells[0].source[0] = 'x = 100\n';
  await fs.writeFile(item.target.fsPath, notebookText(changed));
  state = await ready(api, item); const raw = await read(item.request), count = sourceWrites.length;
  assert.ok(notebookGroup(state, item.original.cells[0].source.join('')).conflict);
  await assert.rejects(api.decideNotebookCell(item.request, item.relative, group.id, 'accepted', state.revision), /changed inside/);
  assert.equal(await read(item.request), raw); assert.equal(sourceWrites.length, count);
  await api.decideNotebookCell(item.request, item.relative, group.id, 'ignored', state.revision);
  assert.equal(await read(item.target), notebookText(changed)); assert.deepEqual(await statuses(item), ['ignored', 'ignored', 'pending']);
  state = await ready(api, item);
  await assert.rejects(api.decideNotebookCell(item.request, item.relative, group.id, 'pending', state.revision), /Undo is unavailable/);
});

test('notebook original filename opens the native notebook editor', async () => {
  const item = await notebookFixture(), {api} = service(); await ready(api, item);
  const count = sourceNavigations.length, opened = notebookNavigations.length;
  const editor = await api.openTarget(item.request, item.relative, {preserveFocus: false});
  assert.equal(sourceNavigations.length, count); assert.equal(notebookNavigations.length, opened + 1);
  assert.equal(editor.notebook.uri.toString(), item.target.toString());
  assert.equal(editor.options.preserveFocus, false); assert.equal(editor.options.preview, false);
});

function notebookLine(state, originalLine) {
  const notebook = state.files[0].notebook; assert.equal(notebook.issue, undefined, notebook.issue);
  for (const cell of notebook.cells) {
    const row = cell.sourceRows?.find(row => row.before === originalLine);
    if (row?.actionId) {
      const action = cell.sourceActions.find(action => action.id === row.actionId);
      assert.ok(action); return {groupId: cell.groupId, actionId: action.id, action};
    }
  }
  assert.fail('Expected a notebook source action for ' + originalLine);
}
async function multilineNotebookFixture(crlf = false) {
  const original = notebookSource(), proposed = structuredClone(original);
  proposed.cells[0].source = ['x = 10000\n', 'middle = 20\n', 'print(x + middle)\n'];
  proposed.cells[1].source[0] = 'y = 200\n';
  const before = (crlf ? '\uFEFF' : '') + notebookText(original).replace(/\n/g, crlf ? '\r\n' : '\n');
  const after = (crlf ? '\uFEFF' : '') + notebookText(proposed).replace(/\n/g, crlf ? '\r\n' : '\n');
  const {createRequestFromSnapshots} = require('../src/createRequest.ts');
  const entries = createRequestFromSnapshots('source.ipynb', before, after).request;
  assert.equal(entries.length, 2); assert.ok(entries[0].before.includes('\n'));
  const item = await fixture(before, entries, true, 'ipynb');
  const raw = JSON.parse(await read(item.request)); raw.request[0].reason = 'Review these source lines.'; raw.request[0].customNote = 'preserve this field';
  await fs.writeFile(item.request.fsPath, JSON.stringify(raw, null, 2) + '\n');
  return {...item, after, original, proposed};
}

test('notebook source lines decide separately and cell bulk touches only remaining pending entries', async () => {
  const item = await notebookFixture(), {api} = service(); let state = await ready(api, item);
  let line = notebookLine(state, 'x = 1');
  await api.decideNotebookLine(item.request, item.relative, line.groupId, line.actionId, 'ignored', state.revision);
  state = await ready(api, item); line = notebookLine(state, 'print(x)');
  const count = sourceWrites.length;
  await api.decideNotebookCell(item.request, item.relative, line.groupId, 'accepted', state.revision);
  assert.equal(sourceWrites.length, count + 1); assert.deepEqual(await statuses(item), ['ignored', 'accepted', 'pending']);
  const expected = structuredClone(item.original); expected.cells[0].source[2] = item.proposed.cells[0].source[2];
  assert.equal(await read(item.target), notebookText(expected));
  state = await ready(api, item); line = notebookLine(state, 'print(x)');
  await api.decideNotebookLine(item.request, item.relative, line.groupId, line.actionId, 'pending', state.revision);
  assert.equal(await read(item.target), item.before); assert.deepEqual(await statuses(item), ['ignored', 'pending', 'pending']);
});

test('notebook virtual line Accept splits one multiline RR entry in one transaction and preserves exact proposal and Undo', async () => {
  const item = await multilineNotebookFixture(true), storage = context(), writes = [];
  const api = new ReviewService(storage, async (uri, bytes) => {writes.push(bytes.toString('utf8')); await fs.writeFile(uri.fsPath, bytes);});
  let state = await ready(api, item), line = notebookLine(state, 'middle = 0');
  assert.ok(line.action.split); assert.equal(line.action.kind, 'line');
  const count = sourceWrites.length;
  await api.decideNotebookLine(item.request, item.relative, line.groupId, line.actionId, 'accepted', state.revision);
  assert.equal(sourceWrites.length, count + 1); assert.equal(writes.length, 1);
  assert.deepEqual(await statuses(item), ['pending', 'accepted', 'pending', 'pending']);
  const expected = item.before.replace(JSON.stringify('middle = 0\n'), JSON.stringify('middle = 20\n'));
  assert.equal(await read(item.target), expected);
  const saved = JSON.parse(await read(item.request));
  assert.ok(saved.request.slice(0, 3).every(entry => entry.customNote === 'preserve this field' && entry.reason === 'Review these source lines.'));
  const {parseRequestDocument, resolveRequest} = require('../src/request.ts');
  assert.equal(resolveRequest(parseRequestDocument(await read(item.request)), '', item.before).file.after, item.after);
  const restarted = service(storage).api; state = await ready(restarted, item); line = notebookLine(state, 'middle = 0');
  assert.equal(line.action.split, undefined); assert.equal(line.action.decision, 'accepted');
  await restarted.decideNotebookLine(item.request, item.relative, line.groupId, line.actionId, 'pending', state.revision);
  assert.equal(await read(item.target), item.before); assert.deepEqual(await statuses(item), ['pending', 'pending', 'pending', 'pending']);
});

test('notebook virtual line Ignore persists independent statuses without writing the source and preserves gray edits', async () => {
  const item = await multilineNotebookFixture(), {api} = service(); let state = await ready(api, item);
  const original = JSON.parse(item.before); original.cells[2].source = ['Manually updated context\n'];
  await fs.writeFile(item.target.fsPath, notebookText(original));
  state = await ready(api, item); let line = notebookLine(state, 'middle = 0'); const count = sourceWrites.length;
  await api.decideNotebookLine(item.request, item.relative, line.groupId, line.actionId, 'ignored', state.revision);
  assert.equal(sourceWrites.length, count); assert.equal(await read(item.target), notebookText(original));
  assert.deepEqual(await statuses(item), ['pending', 'ignored', 'pending', 'pending']);
  state = await ready(api, item); line = notebookLine(state, 'x = 1');
  await api.decideNotebookCell(item.request, item.relative, line.groupId, 'accepted', state.revision);
  const expected = structuredClone(original); expected.cells[0].source[0] = item.proposed.cells[0].source[0]; expected.cells[0].source[2] = item.proposed.cells[0].source[2];
  assert.equal(await read(item.target), notebookText(expected));
  assert.deepEqual(await statuses(item), ['accepted', 'ignored', 'accepted', 'pending']);
});

test('notebook source line Undo splits a globally accepted multiline parent using accepted row offsets', async () => {
  const item = await multilineNotebookFixture(), {api} = service(); let state = await ready(api, item);
  await api.decide(item.request, item.relative, undefined, 'accepted', state.revision);
  state = await ready(api, item); const line = notebookLine(state, 'print(x)');
  assert.ok(line.action.split); assert.equal(line.action.decision, 'accepted');
  const count = sourceWrites.length;
  await api.decideNotebookLine(item.request, item.relative, line.groupId, line.actionId, 'pending', state.revision);
  const expected = structuredClone(item.proposed); expected.cells[0].source[2] = item.original.cells[0].source[2];
  assert.equal(await read(item.target), notebookText(expected)); assert.equal(sourceWrites.length, count + 1);
  assert.deepEqual(await statuses(item), ['accepted', 'accepted', 'pending', 'accepted']);
});

test('notebook virtual line failures preserve unsplit source and request and recover a committed split without replaying writes', async () => {
  const item = await multilineNotebookFixture(), created = service(); let state = await ready(created.api, item);
  let line = notebookLine(state, 'middle = 0'); const raw = await read(item.request), count = sourceWrites.length;
  sourceFault = {path: item.target.fsPath, when: 'before'};
  await assert.rejects(created.api.decideNotebookLine(item.request, item.relative, line.groupId, line.actionId, 'accepted', state.revision), /Injected source failure/);
  assert.equal(await read(item.target), item.before); assert.equal(await read(item.request), raw); assert.equal(journals(created.state).length, 0);
  state = await ready(created.api, item); line = notebookLine(state, 'middle = 0');
  created.requestFault.remaining = 2;
  await assert.rejects(created.api.decideNotebookLine(item.request, item.relative, line.groupId, line.actionId, 'accepted', state.revision), /Injected RR failure/);
  assert.equal(sourceWrites.length, count + 1); assert.equal(await read(item.request), raw); assert.equal(journals(created.state).length, 1);
  state = await ready(service(created.state).api, item);
  assert.equal(sourceWrites.length, count + 1); assert.deepEqual(await statuses(item), ['pending', 'accepted', 'pending', 'pending']);
  assert.equal(notebookLine(state, 'middle = 0').action.decision, 'accepted');
});

test('notebook source line guards reject wrong cell stale dirty and untrusted actions before splitting', async () => {
  const item = await multilineNotebookFixture(), {api} = service(); const state = await ready(api, item), line = notebookLine(state, 'middle = 0');
  const other = notebookLine(state, 'y = 2'), raw = await read(item.request), count = sourceWrites.length;
  await assert.rejects(api.decideNotebookLine(item.request, item.relative, other.groupId, line.actionId, 'accepted', state.revision), /Unknown notebook source/);
  await assert.rejects(api.decideNotebookLine(item.request, item.relative, line.groupId, line.actionId, 'accepted', 'stale'), /request changed/);
  await assert.rejects(api.decideNotebookLine(item.request, item.relative, line.groupId, line.actionId, 'pending', state.revision), /still pending/);
  const native = await vscode.workspace.openNotebookDocument(item.target); native.isDirty = true;
  try {await assert.rejects(api.decideNotebookLine(item.request, item.relative, line.groupId, line.actionId, 'accepted', state.revision), /unsaved/);}
  finally {native.isDirty = false;}
  vscode.workspace.isTrusted = false;
  try {await assert.rejects(api.decideNotebookLine(item.request, item.relative, line.groupId, line.actionId, 'accepted', state.revision), /Trust/);}
  finally {vscode.workspace.isTrusted = true;}
  assert.equal(await read(item.request), raw); assert.equal(await read(item.target), item.before); assert.equal(sourceWrites.length, count);
});

test('notebook compact source strings expose one real block decision instead of fictitious independent lines', async () => {
  const original = notebookSource(), proposed = structuredClone(original);
  original.cells[0].source = 'x = 1\ny = 2\n'; proposed.cells[0].source = 'x = 10\ny = 20\n';
  const before = notebookText(original), after = notebookText(proposed);
  const {createRequestFromSnapshots} = require('../src/createRequest.ts');
  const item = await fixture(before, createRequestFromSnapshots('source.ipynb', before, after).request, true, 'ipynb');
  const {api} = service(); let state = await ready(api, item); const first = notebookLine(state, 'x = 1'), second = notebookLine(state, 'y = 2');
  assert.equal(first.actionId, second.actionId); assert.equal(first.action.kind, 'block'); assert.equal(first.action.split, undefined);
  const count = sourceWrites.length;
  await api.decideNotebookLine(item.request, item.relative, first.groupId, first.actionId, 'accepted', state.revision);
  assert.equal(await read(item.target), after); assert.equal(sourceWrites.length, count + 1); assert.deepEqual(await statuses(item), ['accepted']);
});
