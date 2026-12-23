'use strict';
// MCP-only transport/state binding tests. Source rebase and file writes are
// covered separately by ReviewService integration tests.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {pathToFileURL, fileURLToPath} = require('node:url');
const Module = require('node:module');
const {test, before} = require('node:test');
const root = path.resolve(__dirname, '..');
let scratch, current;
const hash = text => createHash('sha256').update(text).digest('hex');
class Uri {
  constructor(value) {this.fsPath = path.resolve(value); this.scheme = 'file';}
  toString() {return pathToFileURL(this.fsPath).href;}
  static file(value) {return new Uri(value);}
  static parse(value) {return new Uri(fileURLToPath(value));}
}
const vscode = {
  Uri, RelativePattern: class {},
  window: {showWarningMessage: (...args) => current.confirm(...args)},
  workspace: {
    isTrusted: true,
    get workspaceFolders() {return [{uri: current.folder, name: 'Fixture'}];},
    get textDocuments() {return [];},
    get notebookDocuments() {return current.notebooks ?? [];},
    getWorkspaceFolder(uri) {
      const relative = path.relative(current.folder.fsPath, uri.fsPath);
      return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? {uri: current.folder, name: 'Fixture'} : undefined;
    },
    findFiles: async () => current.files ?? [current.request],
  }
};
const originalLoad = Module._load;
Module._load = function(name, parent, main) {return name === 'vscode' ? vscode : originalLoad.call(this, name, parent, main);};
require('tsx/cjs');
const {McpHost} = require('../src/mcpHost.ts');
Module._load = originalLoad;
before(async () => {
  assert.match(await fs.readFile(path.join(root, '.gitignore'), 'utf8'), /(^|\n)\.codex-\*\//);
  await fs.mkdir(path.join(root, '.codex-test'), {recursive: true});
  scratch = await fs.mkdtemp(path.join(root, '.codex-test', 'mcp-rebase-'));
});
let serial = 0;
async function setup() {
  const folder = Uri.file(path.join(scratch, String(++serial)));
  await fs.mkdir(folder.fsPath);
  const request = Uri.file(path.join(folder.fsPath, 'source.txt.rr'));
  const text = JSON.stringify({path: 'source.txt', time: '2026-11-10T00:00:00Z', request: [
    {line: 1, before: 'one', after: 'ONE', status: 'pending'},
    {line: 3, before: 'three', after: 'THREE', status: 'pending'},
    {line: 5, before: 'five', after: 'FIVE', status: 'accepted'}
  ]}, null, 2) + '\n';
  await fs.writeFile(request.fsPath, text);
  await fs.writeFile(path.join(folder.fsPath, 'source.txt'), 'one\ncontext\nthree\ncontext\nFIVE\n');
  const rawRevision = hash(text), values = new Map();
  current = {folder, request, allowed: false, calls: [], writes: 0, views: 0,
    state: {type: 'state', rawRevision, revision: hash(rawRevision + ':source-1'), verified: true,
      files: [{path: 'source.txt', before: 'one\ncontext\nthree\ncontext\nFIVE\n', hunks: [
        {id: 'first', oldStart: 1, newStart: 1, oldLines: 1, newLines: 1, decision: 'pending'},
        {id: 'second', oldStart: 3, newStart: 3, oldLines: 1, newLines: 1, decision: 'pending'},
        {id: 'reviewed', oldStart: 5, newStart: 5, oldLines: 1, newLines: 1, decision: 'accepted'}
      ]}]}}
  const context = {workspaceState: {
    get: (key, fallback) => values.has(key) ? structuredClone(values.get(key)) : fallback,
    update: async (key, value) => {current.writes++; values.set(key, structuredClone(value));}
  }};
  const service = {setCompletionRecorder() {}, getState: async () => {current.views++; return structuredClone(current.state);},
    isPdfGenerationActive: () => !!current.pdf, runExclusive: async fn => fn(),
    decide: async (...args) => {current.calls.push({method: 'decide', args});},
    undo: async (...args) => {current.calls.push({method: 'undo', args});}
  };
  const host = new McpHost(context, service, async () => {}, () => current.allowed);
  const call = (method, args = {}) => host.handler(method, args, folder.toString());
  const {requests} = await call('list_requests');
  assert.equal(requests.length, 1);
  return {call, listed: requests[0], text, host};
}

test('tag types require explicit local approval per folder including removal of default types', async () => {
  const {host, call, text} = await setup();
  const prompts = [];
  let response;
  current.confirm = (...args) => {prompts.push(args); return response;};
  const original = {builtIn:['move','add','delete'],custom:[]};
  const change = {add:['proof-fix'], remove:['delete']};
  const writes = current.writes;
  assert.deepEqual(await call('list_tag_types'), original);
  assert.deepEqual(await call('update_tag_types',{add:['move']}), original);
  for (const invalid of [{...change,approved:true}, {add:['move-1']}, {add:['a'],remove:['a']}, {remove:[]}, {}]) {
    await assert.rejects(call('update_tag_types',invalid), e => e.code === 'INVALID_ARGUMENT');
  }
  assert.equal(prompts.length, 0);
  current.allowed = true; // Decision permission is independent.
  await assert.rejects(call('update_tag_types', change), e => e.code === 'TAG_TYPES_DENIED');
  assert.equal(current.writes, writes);
  assert.equal(prompts[0][1].modal, true);
  assert.ok(prompts[0][1].detail.includes(current.folder.fsPath));
  assert.match(prompts[0][1].detail, /proof-fix[\s\S]+delete/);
  response = 'Allow';
  const changed = {builtIn:['move','add'],custom:['proof-fix']};
  assert.deepEqual(await call('update_tag_types', change), changed);
  const restart = new McpHost(host.context, host.service, async () => {}, () => false);
  const saved = current.folder;
  assert.deepEqual(await restart.handler('list_tag_types', {}, saved.toString()), changed);
  current.folder = Uri.file(path.join(scratch, 'other'));
  assert.deepEqual(await restart.handler('list_tag_types', {}, current.folder.toString()), original);
  current.folder = saved;
  assert.deepEqual(await call('update_tag_types', {remove:['proof-fix'], add:['delete']}), original);
  assert.equal(prompts.length, 3);
  assert.equal(await fs.readFile(current.request.fsPath, 'utf8'), text);
});

test('cancellation, concurrent prompts and lost trust cannot grant tag types', async () => {
  const {host,call} = await setup();
  const writes = current.writes;
  let finish;
  current.confirm = () => new Promise(resolve => {finish = resolve;});
  const abort = new AbortController();
  const pending = host.handler('update_tag_types',{add:['proof']},current.folder.toString(),abort.signal);
  await assert.rejects(call('update_tag_types',{add:['extra']}), e => e.code === 'BUSY');
  abort.abort();
  finish('Allow');
  await assert.rejects(pending,{name:'AbortError'});
  current.confirm = () => {vscode.workspace.isTrusted = false;return 'Allow';};
  try { await assert.rejects(call('update_tag_types',{add:['proof']}), e => e.code === 'UNTRUSTED_WORKSPACE'); }
  finally { vscode.workspace.isTrusted = true; }
  assert.equal(current.writes,writes);
});

test('create validates registered tags, idempotent retries and same-tag movement pairs', async () => {
  const {host,call} = await setup();
  const source = 'one\ntwo\n';
  const original = path.join(current.folder.fsPath,'pair.tex');
  await fs.writeFile(original,source);
  const base = {path:'pair.tex',expectedHash:hash(source)};
  const proposed = name => [{line:1,before:'one',after:null,tags:[name]},
    {line:3,before:null,after:'one',tags:[name]}];
  let prompts = 0;
  current.confirm = () => {prompts++;return 'Allow';};
  assert.equal((await call('validate_request',{...base,request:proposed('move-1')})).valid,true);
  const extra = {...base,request:proposed('move-1')};
  extra.request[0].tags.push('delete');
  assert.match((await call('validate_request',extra)).errors[0].message, /at most one tag/);
  await assert.rejects(call('create_request',{...extra,clientRequestId:'extra-tags'}), /at most one tag/);
  const bad = {...base,request:proposed('proof-1')};
  assert.equal((await call('validate_request',bad)).errors[0].code,'UNKNOWN_TAG_TYPE');
  const create = {...bad,clientRequestId:'with-tags'};
  await assert.rejects(call('create_request',create), e => e.code === 'UNKNOWN_TAG_TYPE');
  await assert.rejects(fs.stat(original+'.rr'), {code:'ENOENT'});
  assert.equal(prompts,0);
  await call('update_tag_types',{add:['proof']});
  host.service.changed = () => {};
  host.service.getState = async uri => {
    const text = await fs.readFile(uri.fsPath,'utf8');
    return {revision:hash(text),verified:true,files:[{hunks:JSON.parse(text).request.map(({tags,status},i)=>
      ({id:String(i),decision:status,entryIndex:i,tags}))}]};
  };
  const created = await call('create_request',create);
  assert.equal(created.pending,2);
  assert.deepEqual(created.hunks.map(h=>h.tags),[['proof-1'],['proof-1']]);
  assert.equal(prompts,1);
  const raw = await fs.readFile(original+'.rr','utf8');
  await call('update_tag_types',{remove:['proof']});
  assert.equal((await call('create_request',create)).requestId,created.requestId);
  await assert.rejects(call('create_request',{...create,request:proposed('move-1')}), e => e.code === 'IDEMPOTENCY_CONFLICT');
  assert.equal(await fs.readFile(original+'.rr','utf8'),raw);
  assert.equal(await fs.readFile(original,'utf8'),source);
});

test('pending tag amendments preserve explanations, user edits and unregistered prior tags without exposing Undo data', async () => {
  const {host,call,listed,text} = await setup();
  const doc = JSON.parse(text);
  doc.request[0].tags = ['carried-3'];
  doc.request[2].tags = ['delete'];
  doc.request[2].undoTags = ['delete','move-1'];
  const raw = JSON.stringify(doc);
  await fs.writeFile(current.request.fsPath,raw);
  current.state.rawRevision = hash(raw);
  current.state.revision = hash(raw+'v2');
  current.state.files[0].hunks.forEach((h,i)=>{h.entryIndex=i;h.tags=doc.request[i].tags;});
  current.state.files[0].hunks[0].editedInReview = true;
  const requestId = listed.requestId;
  const inspect = await call('get_request',{requestId});
  assert.deepEqual(inspect.entries[2].tags,['delete']);
  assert.deepEqual(inspect.hunks[0].tags,['carried-3']);
  assert.ok(!JSON.stringify(inspect).includes('undoTags'));
  const summary = await call('list_requests',{summary:true});
  assert.equal(summary.requests[0].requestId,requestId);
  assert.ok(!JSON.stringify(summary).includes('undoTags'));
  const key = {requestId,revision:inspect.revision};
  const tags = [{entryIndex:0,tags:['move-2']},{entryIndex:1,tags:['move-2']}];
  const tooMany = {...key,tags:[...tags.slice(0,1),{entryIndex:1,tags:['add','move-2']}]};
  const issue = (await call('validate_update',tooMany)).errors[0];
  assert.equal(issue.entryIndex,1);
  assert.match(issue.message,/at most one tag/);
  await assert.rejects(call('update_request',tooMany), /at most one tag/);
  assert.equal(await fs.readFile(current.request.fsPath,'utf8'),raw);
  const invalid = {entryIndex:1,tags:['carried-3']};
  for (const updates of [{tags:[invalid]},{replace:[{...doc.request[1],status:undefined,...invalid}]},
    {add:[{line:6,before:null,after:'more',tags:['unknown-1']}]}]) {
    // As on the wire, omit absent properties.
    const args = JSON.parse(JSON.stringify({...key,...updates}));
    assert.equal((await call('validate_update',args)).errors[0].code,'UNKNOWN_TAG_TYPE');
    await assert.rejects(call('update_request',args), e => e.code === 'UNKNOWN_TAG_TYPE');
  }
  await assert.rejects(call('update_request',{...key,tags:[{entryIndex:2,tags:[]}]}), e => e.code === 'NOT_PENDING');
  await assert.rejects(call('update_request',{...key,tags,remove:[1]}), e => e.code === 'INVALID_ARGUMENT');
  const {pendingChanges} = require('../src/mcpProposals.ts');
  const block = {line:1,before:'one',after:'ONE\nmore',tags:['add','move-1'],status:'pending'};
  const single = {line:1,before:'one',after:'ONE',entryIndex:0};
  assert.throws(() => pendingChanges({path:doc.path,request:[block]},{replace:[single]}), /at most one tag/);
  assert.doesNotThrow(() => pendingChanges({path:doc.path,request:[block]},{replace:[{...single,tags:['move-1']}]}));
  const legacy = {...block,after:'ONE'};
  assert.deepEqual(pendingChanges({path:doc.path,request:[legacy]}, {add:[{line:2,before:null,after:'more'}]})[0].tags, legacy.tags);
  const changes = pendingChanges(doc,{tags});
  host.service.validatePending = async (uri,file,revision,entries) => {
    assert.deepEqual(entries,changes);
    return {review:{hunks:[],decisions:{}},serializedBytes:raw.length};
  };
  assert.equal((await call('validate_update',{...key,tags})).valid,true);
  host.service.changed = () => {};
  let committed = false;
  host.service.amendPending = async (uri,file,revision,entries,signal,check) => {
    check();
    assert.deepEqual(entries,changes);
    committed = true;
  };
  await call('update_request',{...key,tags});
  assert.ok(committed);
  doc.request[0].reason='keep';
  assert.deepEqual(pendingChanges(doc,{tags:[{entryIndex:0,tags:[]} ]})[0],
    {entryIndex:0,line:1,before:'one',after:'ONE',reason:'keep',tags:[]});
  assert.deepEqual(pendingChanges(doc,{reasons:[{entryIndex:0,reason:'new'}]})[0].tags,['carried-3']);
  assert.deepEqual(pendingChanges(doc,{replace:[{entryIndex:0,line:1,before:'one',after:'new'}]})[0].tags,['carried-3']);
  assert.equal(await fs.readFile(current.request.fsPath,'utf8'),raw);
});

test('MCP binds raw JSON independently and returns source-aware review revisions with stable request IDs', async () => {
  const {call, listed, text} = await setup();
  assert.equal(listed.status, 'pending');
  assert.equal(listed.rawRevision, hash(text));
  assert.equal(listed.revision, current.state.revision);
  assert.notEqual(listed.revision, listed.rawRevision);
  current.state.revision = hash(listed.rawRevision + ':source-2');
  current.state.files[0].hunks[1].oldStart = 6;
  current.state.files[0].hunks[1].newStart = 6;
  const refreshed = await call('get_request_status', {requestId: listed.requestId});
  const {requests} = await call('list_requests');
  assert.equal(refreshed.status, 'pending');
  assert.equal(refreshed.requestId, listed.requestId);
  assert.equal(requests[0].requestId, listed.requestId);
  assert.equal(refreshed.rawRevision, listed.rawRevision);
  assert.notEqual(refreshed.revision, listed.revision);
  assert.equal(refreshed.hunks[1].oldStart, 6);
});

test('MCP reports per-item conflicts without globally blocking unrelated decisions or explicit Ignore', async () => {
  const {call, listed} = await setup();
  current.allowed = true;
  current.state.files[0].hunks[0].conflict = 'The original block was edited.';
  current.state.files[0].hunks[2].undoBlocked = 'Manually edited after review.';
  const status = await call('get_request_status', {requestId: listed.requestId});
  assert.equal(status.status, 'pending');
  assert.equal(status.issue, undefined);
  assert.equal(status.pending, 2);
  assert.equal(status.hunks[0].conflict, 'The original block was edited.');
  assert.equal(status.hunks[2].undoBlocked, 'Manually edited after review.');
  await call('decide', {requestId: listed.requestId, hunkId: 'first', decision: 'ignored', revision: status.revision});
  await call('decide', {requestId: listed.requestId, hunkId: 'second', decision: 'accepted', revision: status.revision});
  assert.deepEqual(current.calls.map(item => [item.args[2], item.args[3], item.args[4], item.args[5]]), [
    ['first', 'ignored', status.revision, 'agent'], ['second', 'accepted', status.revision, 'agent']
  ]);
});

test('MCP rejects old review tokens and raw JSON hashes for decisions and retains default permission denial', async () => {
  const {call, listed} = await setup();
  const args = {requestId: listed.requestId, hunkId: 'first', decision: 'accepted', revision: listed.revision};
  await assert.rejects(call('decide', args), error => error.code === 'AGENT_DECISIONS_DISABLED');
  assert.equal(current.calls.length, 0);
  current.allowed = true;
  current.state.revision = hash(listed.rawRevision + ':source-2');
  for (const revision of [listed.revision, listed.rawRevision]) {
    await assert.rejects(call('decide', {...args, revision}), error => error.code === 'REQUEST_CHANGED');
    await assert.rejects(call('undo', {requestId: listed.requestId, hunkId: 'first', revision}), error => error.code === 'REQUEST_CHANGED');
  }
  assert.equal(current.calls.length, 0);
  await call('decide', {...args, revision: current.state.revision});
  assert.equal(current.calls[0].args[4], current.state.revision);
  assert.equal(current.calls[0].args[5], 'agent');
});

test('MCP still rejects a mismatched saved JSON revision even if the source-aware token is available', async () => {
  const {call, listed} = await setup();
  current.state.rawRevision = hash('wrong JSON');
  const result = await call('get_request_status', {requestId: listed.requestId});
  assert.equal(result.status, 'unavailable');
  assert.match(result.issue, /request changed/i);
  assert.equal(current.calls.length, 0);
});
test('summary pages report malformed requests without loading targets or repeatedly storing the registry', async () => {
  const {call, listed, text} = await setup();
  const at = name => Uri.file(path.join(current.folder.fsPath,name));
  const a = at('a.txt.rr'), b = at('b.txt.rr'), c = at('c.txt.rr');
  await fs.writeFile(a.fsPath,text.replace('source.txt','a.txt'));
  await fs.writeFile(b.fsPath,text.replace('source.txt','b.txt'));
  await fs.writeFile(c.fsPath,'{');
  current.files = [b,current.request,c,a];
  current.views = current.writes = 0;
  const page1 = await call('list_requests',{summary:true,limit:2});
  assert.equal(page1.nextOffset,2);
  assert.equal(page1.total,4);
  assert.deepEqual(page1.requests.map(row=>row.path),['a.txt','b.txt']);
  assert.equal(current.writes,1);
  const page2 = await call('list_requests',{summary:true,offset:2,limit:2});
  assert.equal(page2.requests[0].requestId,listed.requestId);
  assert.equal(page2.requests[0].pending,2);
  assert.equal(page2.requests[0].verified,false);
  assert.equal(page2.errors[0].requestPath,'c.txt.rr');
  assert.equal(page2.nextOffset,undefined);
  await call('list_requests',{summary:true});
  assert.equal(current.writes,1);
  assert.equal(current.views,0);
});

test('read_target caches request paths but notices changed, moved and invalidated requests', async () => {
  const {call,host} = await setup();
  const other = Uri.file(path.join(current.folder.fsPath,'other.txt.rr'));
  await fs.writeFile(other.fsPath,JSON.stringify({path:'other.txt'}));
  current.files = [other];
  let reads = 0;
  const read = host.readRequestFile.bind(host);
  host.readRequestFile = async (...args) => {reads++; return read(...args);};
  const run = async ()=>(await call('read_target',{path:'source.txt'})).existingRequestPaths;
  await run(); await run(); assert.equal(reads,1);
  await fs.writeFile(other.fsPath,JSON.stringify({path:'source.txt'}));
  assert.deepEqual(await run(),['other.txt.rr','source.txt.rr']);
  host.invalidateRequest(other); await run(); assert.equal(reads,3);
  current.files = [];
  assert.deepEqual(await run(),['source.txt.rr']);
});

test('busy PDF and dirty notebook copies block creation and invalid notebooks are never published', async () => {
  const {call} = await setup();
  const file = name=>path.join(current.folder.fsPath,name);
  const source = '{"nbformat":4,"nbformat_minor":4,"cells":[],"metadata":{}}';
  const proposed = source.replace('minor":4','minor":5');
  await fs.writeFile(file('a.ipynb'),source);
  await fs.writeFile(file('b.ipynb'),proposed);
  const args={path:'a.ipynb',proposedPath:'b.ipynb',expectedHash:hash(source),expectedProposedHash:hash(proposed),clientRequestId:'compare'};
  current.notebooks = [{uri:Uri.file(file('b.ipynb')),isDirty:true}];
  for (const [method,input] of [['read_target',{path:'b.ipynb'}],['search_target',{path:'b.ipynb',query:'cells'}],['create_request_from_files',args]]) {
    await assert.rejects(call(method,input),e=>e.code==='DIRTY_DOCUMENT');
  }
  current.notebooks = [];
  const bad={path:'a.ipynb',expectedHash:hash(source),request:[{line:1,before:'"nbformat":4',after:'"nbformat":3'}]};
  const validation=await call('validate_request',bad);
  assert.equal(validation.errors[0].code,'INVALID_NOTEBOOK');
  await assert.rejects(call('create_request',{...bad,clientRequestId:'bad'}),e=>e.code==='INVALID_NOTEBOOK');
  current.pdf = true;
  for (const method of ['create_request','create_request_from_files','update_request','decide','undo']) {
    await assert.rejects(call(method,args),e=>e.code==='BUSY');
  }
  await assert.rejects(fs.stat(file('a.ipynb.rr')),{code:'ENOENT'});
});

test('validation rejects final pretty JSON over the size limit before the output is opened', async () => {
  const {call}=await setup();
  const pathName = path.join(current.folder.fsPath,'big.txt');
  const source = 'x\n'.repeat(419);
  await fs.writeFile(pathName,source);
  const request = Array.from({length:419},(_,i)=>({line:i+1,before:'x',after:'y',reason:'r'.repeat(49960)}));
  const args = {path:'big.txt',expectedHash:hash(source),request};
  const report = await call('validate_request',args);
  assert.equal(report.valid,false);
  assert.equal(report.errors[0].code,'REQUEST_TOO_LARGE');
  await assert.rejects(call('create_request',{...args,clientRequestId:'oversize'}), /20 MiB/);
  await assert.rejects(fs.stat(pathName+'.rr'),{code:'ENOENT'});
});

test('discovery retains the current page and never revives a superseded ID on an A-B-A edit', async () => {
  const {host,call,listed,text} = await setup();
  const key='mcp.requestRegistry.v1';
  const original=host.context.workspaceState.get(key)[0];
  await host.context.workspaceState.update(key,[original,...Array.from({length:999},(_,i)=>({
    ...original, uri:original.uri+'.'+i,requestId:'old-'+i,createdAt:original.createdAt+1
  }))]);
  const extra=Uri.file(path.join(current.folder.fsPath,'extra.txt.rr'));
  await fs.writeFile(extra.fsPath,text.replace('source.txt','extra.txt'));
  current.files=[current.request,extra];
  const page=await call('list_requests',{summary:true});
  assert.equal(page.requests.length,2);
  const retained = host.context.workspaceState.get(key);
  assert.equal(retained.length,1000);
  for(const req of page.requests) assert.ok(retained.some(r=>r.requestId===req.requestId));
  // Old IDs can expire at capacity. Keep room to test supersession separately.
  await host.context.workspaceState.update(key,[original]);
  current.files=[current.request];
  await fs.writeFile(current.request.fsPath,text.replace('ONE','Another'));
  const b=(await call('list_requests',{summary:true})).requests[0].requestId;
  await fs.writeFile(current.request.fsPath,text);
  const a=(await call('list_requests',{summary:true})).requests[0].requestId;
  assert.equal(new Set([listed.requestId,b,a]).size,3);
  assert.equal((await call('get_request_status',{requestId:listed.requestId})).status,'unavailable');
});
test('literal search uses original offsets and parse previews preserve Unicode',()=>{
  const {searchTarget,readRange}=require('../src/mcpText.ts');
  const source={content:'İ'.repeat(200)+'needle[1].\r\nNEEDLE21',hash:'h',path:'x'};
  const {matches}=searchTarget(source,{query:'NEEDLE[1].',caseSensitive:false});
  assert.equal(matches.length,1);
  assert.ok(matches[0].text.endsWith('needle[1].'));
  const bom=readRange({...source,content:'\ufeff'},{includeLineNumbers:true});
  assert.equal(bom.totalLines,0);
  assert.equal(bom.content,'\ufeff');
  const {validationIssue}=require('../src/mcpProposals.ts');
  const actual=validationIssue(new Error('Request 1.before'),'a'.repeat(511)+'😀',[{line:1}]).actual;
  assert.equal(Buffer.from(actual).toString(),actual);
});
