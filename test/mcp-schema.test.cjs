'use strict';
// Exercise the source MCP server and schemas without building a stdio bundle.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const {Client} = require('@modelcontextprotocol/sdk/client/index.js');
const {InMemoryTransport} = require('@modelcontextprotocol/sdk/inMemory.js');
const {AjvJsonSchemaValidator} = require('@modelcontextprotocol/sdk/validation/ajv-provider.js');
const previousMarkdown = require.extensions['.md'];
require.extensions['.md'] = (module, filename) => {module.exports = fs.readFileSync(filename, 'utf8');};
require('tsx/cjs');
let createMcpServer;
try {({createMcpServer} = require('../src/mcpServer.ts'));}
finally {
  if (previousMarkdown) require.extensions['.md'] = previousMarkdown;
  else delete require.extensions['.md'];
}
const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '../schemas/revision-request.schema.json'), 'utf8'));
const validate = new AjvJsonSchemaValidator().getValidator(schema);
const request = entry => ({path: 'source.py', request: [{line: 2, status: 'pending', ...entry}]});

test('saved request schema accepts LF blocks, optional reasons, and multiline insertion/deletion', () => {
  for (const entry of [
    {before: 'old\nline', after: 'new\nblock'},
    {before: null, after: 'first\nsecond', reason: ''},
    {before: 'first\nsecond', after: null},
    {before: 'old\n', after: 'new'},
  ]) assert.equal(validate(request(entry)).valid, true);
  for (const value of ['old\rline', 'old\r\nline', 'old\r']) {
    assert.equal(validate(request({before: value, after: 'new'})).valid, false);
    assert.equal(validate(request({before: 'old', after: value})).valid, false);
  }
  assert.equal(validate(request({before: null, after: null})).valid, false);
  assert.equal(validate(request({before: 'old', after: 'new', reason: null})).valid, false);
});

test('saved request tags allow numbering only while pending and preserve the private Undo snapshot', () => {
  const valid = entry => validate(request({before:'old', after:'new', ...entry})).valid;
  const tags = ['move-1', 'custom-label'];
  assert.ok(!valid({tags}));
  assert.ok(!valid({before:null, tags}));
  assert.ok(!valid({after:null, tags}));
  assert.ok(valid({tags:['add']}));
  assert.ok(valid({before:'old\nline', tags}));
  assert.ok(valid({after:'new\nline', tags}));
  assert.ok(!valid({status:'accepted',tags:['move'],undoTags:['move','move-1']}));
  assert.ok(valid({status:'accepted',after:'new\nline',tags:['move'],undoTags:['move','move-1']}));
  assert.ok(!valid({status:'ignored', tags:['move-1']}));
  assert.ok(!valid({status:'accepted', tags:['move-1']}));
  assert.ok(!valid({undoTags:['move-1']}));
  assert.ok(!valid({tags:['same','same']}));
});

test('review tag tools and tagged entries require the feature and never accept agent-supplied approval or Undo data', async t => {
  const features = ['pending-amendments','proposal-validation','amendment-validation','multiline-blocks'];
  const older = await connected(t, features);
  const {client, calls} = await connected(t, [...features, 'review-tags']);
  const tools = (await client.listTools()).tools;
  assert.equal(tools.find(t => t.name === 'rr_list_tag_types').annotations.readOnlyHint, true);
  assert.equal(tools.find(t => t.name === 'rr_update_tag_types').annotations.destructiveHint, true);
  assert.match(client.getInstructions(), /move-1/);
  const base = {path:'file.tex', expectedHash:'a'.repeat(64)};
  const entry = {line:1, before:'alpha', after:'beta\nmore', tags:['move-1','설명-수정']};
  const update = {requestId:'stored', revision:'b'.repeat(64)};
  for (const [method, args] of [
    ['list_tag_types', {}], ['update_tag_types', {add:['proof-edit'],remove:['add']}],
    ['validate_request', {...base,request:[entry]}], ['create_request', {...base,clientRequestId:'tagged',request:[entry]}],
    ['validate_update', {...update, tags:[{entryIndex:0,tags:[]}]}],
    ['update_request', {...update, tags:[{entryIndex:0,tags:['move-1']}]}],
    ['update_request', {...update, add:[entry]}], ['update_request', {...update,replace:[{...entry,entryIndex:0}]}]
  ]) {
    const command = {name:'rr_'+method,arguments:args};
    assert.equal((await older.client.callTool(command)).structuredContent.error.code, 'UNSUPPORTED_FEATURE');
    assert.notEqual((await client.callTool(command)).isError, true);
    assert.deepEqual(calls.at(-1), {method,args});
  }
  assert.deepEqual(older.calls, []);
  const count = calls.length;
  for (const [name,args] of [
    ['rr_validate_request',{...base,request:[{...entry,after:'beta'}]}],
    ['rr_update_request',{...update,add:[{...entry,after:null}]}],
    ['rr_update_request',{...update,replace:[{...entry,entryIndex:0,after:'beta'}]}],
    ['rr_update_tag_types',{add:['move-1']}],
    ['rr_update_tag_types',{add:['proof'],approved:true}],
    ['rr_validate_request',{...base,request:[{...entry,undoTags:['move-1']}]}],
    ['rr_update_request',{...update,tags:[{entryIndex:0,tags:['move-1','move-1']}]}],
    ['rr_update_request',{...update,replace:[{...entry,entryIndex:0,tags:['add-0']}]}]
  ]) assert.equal((await client.callTool({name,arguments:args})).structuredContent.error.code, 'INVALID_ARGUMENTS');
  assert.equal(calls.length, count);
});

async function connected(t, features) {
  const calls = [];
  const server = createMcpServer({call: async (method, args) => {
    if (method === 'capabilities') return {allowAgentDecisions: false, features};
    calls.push({method, args}); return {status: 'pending', input: args};
  }});
  const client = new Client({name: 'rr-source-schema-test', version: '1.0.0'});
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {await client.close(); await server.close();});
  return {client, calls};
}

test('MCP forwards each LF block as one entry without inventing a reason and rejects CR before dispatch', async t => {
  const {client, calls} = await connected(t);
  const base = {path: 'source.py', expectedHash: 'a'.repeat(64), clientRequestId: 'multiline-fixture'};
  for (const entry of [
    {line: 2, before: 'old\nline', after: 'new\nblock'},
    {line: 2, before: null, after: 'first\nsecond', reason: ''},
    {line: 2, before: 'first\nsecond', after: null},
  ]) {
    const result = await client.callTool({name: 'rr_create_request', arguments: {...base, request: [entry]}});
    assert.notEqual(result.isError, true);
    assert.deepEqual(calls.at(-1), {method: 'create_request', args: {...base, request: [entry]}});
  }
  assert.equal(calls.length, 3);
  for (const entry of [
    {line: 2, before: 'old\rline', after: 'new'},
    {line: 2, before: 'old', after: 'new\r\nblock'},
    {line: 2, before: null, after: null},
    {line: 2, before: 'old', after: 'new', status: 'pending'},
  ]) assert.equal((await client.callTool({name: 'rr_create_request', arguments: {...base, request: [entry]}})).isError, true);
  assert.equal(calls.length, 3, 'Invalid entries never reach the workspace host');
});

test('authoring tools explain when to set reason and guard changes on older servers', async t => {
  const {client, calls} = await connected(t);
  const tools = (await client.listTools()).tools;
  for (const name of ['rr_validate_request', 'rr_create_request', 'rr_create_request_from_files', 'rr_update_request']) {
    const {description} = tools.find(tool => tool.name === name);
    assert.match(description, /When the user requests explanations, include one for every change in scope/);
    assert.match(description, /never in source comments/);
  }
  const response = await client.callTool({name:'rr_update_request', arguments:{
    requestId:'saved', revision:'a'.repeat(64), reasons:[{entryIndex:0, reason:'Why it matters.'}]
  }});
  assert.equal(response.structuredContent.error.code, 'UNSUPPORTED_FEATURE');
  assert.deepEqual(calls, []);
});

test('rr_validate_update is read-only, guards older hosts and excludes repair and extra fields', async t => {
  const {client,calls}=await connected(t);
  const name='rr_validate_update',args={requestId:'proposal',revision:'a'.repeat(64),add:[{line:1,before:'a',after:'b'}]};
  const tools=(await client.listTools()).tools;
  assert.equal(tools.find(tool=>tool.name===name).annotations.readOnlyHint,true);
  assert.equal((await client.callTool({name,arguments:args})).structuredContent.error.code,'UNSUPPORTED_FEATURE');
  for(const invalid of [{...args,repairOf:require('node:crypto').randomUUID()},{...args,revision:'stale'},{...args,force:true}]) {
    assert.equal((await client.callTool({name,arguments:invalid})).structuredContent.error.code,'INVALID_ARGUMENTS');
  }
  assert.deepEqual(calls,[]);
  assert.match(client.getInstructions(),/without asking again/);
  const current=await connected(t,['amendment-validation']);
  assert.notEqual((await current.client.callTool({name, arguments:args})).isError,true);
  assert.deepEqual(current.calls,[{method:'validate_update',args}]);
});

test('review PDF tools require the correct identity, reject overrides and fail closed on legacy hosts', async t => {
  const {client, calls} = await connected(t);
  const tools = (await client.listTools()).tools;
  const requestId = 'request', revision = 'b'.repeat(64), buildId = require('node:crypto').randomUUID();
  const start = {requestId, revision};
  const names = ['rr_generate_pdf', 'rr_get_pdf_build', 'rr_cancel_pdf_build', 'rr_open_pdf_review'];
  assert.match(client.getInstructions(), /rr_generate_pdf.*rr_get_pdf_build.*rr_open_pdf_review/);
  for (const name of names) {
    const tool = tools.find(item => item.name === name);
    assert.equal(tool.annotations.readOnlyHint, name === 'rr_get_pdf_build');
    assert.equal(tool.annotations.idempotentHint, name !== 'rr_generate_pdf');
    const args = name === 'rr_generate_pdf' ? start : {buildId};
    const old = await client.callTool({name, arguments: args});
    assert.equal(old.structuredContent.error.code, 'UNSUPPORTED_FEATURE');
    const invalid = name === 'rr_generate_pdf'
      ? [{requestId}, {revision}, {...start, revision: 'bad'}, {...start, retryOf: 'invalid'},
        {...start, buildId}, {...start, force: true}, {...start, command: 'latex'}, {...start, automaticPdfBuilds: 'allowed'}]
      : [{buildId: 'bad'}, {buildId: buildId + '\n'}, {buildId, requestId}, {buildId, retryOf: buildId}];
    for (const bad of [{}, {...args, path: 'paper.tex'}, ...invalid]) {
      const result = await client.callTool({name, arguments: bad});
      assert.equal(result.structuredContent.error.code, 'INVALID_ARGUMENTS', name);
    }
  }
  assert.deepEqual(calls, []);
});

test('format tool and schema resource publish the same multiline contract', async t => {
  const {client} = await connected(t);
  const result = await client.callTool({name: 'rr_get_format', arguments: {}});
  assert.notEqual(result.isError, true);
  const format = result.structuredContent;
  assert.match(format.guide, /smallest independently reviewable change/);
  assert.match(format.guide, /An unchanged line is a hard boundary/);
  assert.match(format.guide, /split whenever even one unchanged line lies between edits/);
  assert.match(format.guide, /Keep prose, display math, and neighboring LaTeX environments separate/);
  assert.match(format.guide, /A completely inserted or deleted block may stay together/);
  assert.match(format.guide, /CR.*rejected/);
  assert.match(format.guide, /Omit it or use/);
  assert.ok(format.example.request[0].before.includes('\n'));
  assert.equal(Object.hasOwn(format.example.request[0], 'reason'), false);
  const resource = await client.readResource({uri: 'rr://schema'});
  assert.deepEqual(JSON.parse(resource.contents[0].text), schema);
  assert.deepEqual(format.schema, schema);
  assert.equal(validate(format.example).valid, true);
});


test('file-comparison creation is discoverable and requires both exact input hashes', async t => {
  const {client, calls} = await connected(t);
  const tool = (await client.listTools()).tools.find(tool => tool.name === 'rr_create_request_from_files');
  assert.ok(tool); assert.match(tool.description, /separately saved modified copy/);
  const args = {path:'source.py',proposedPath:'source.proposed.py',expectedHash:'a'.repeat(64),expectedProposedHash:'b'.repeat(64),clientRequestId:'snapshot-fixture'};
  const result = await client.callTool({name:tool.name,arguments:args});
  assert.notEqual(result.isError,true);
  assert.deepEqual(calls.at(-1),{method:'create_request_from_files',args});
  for (const invalid of [
    {...args,expectedProposedHash:undefined}, {...args,expectedHash:'bad'}, {...args,proposedPath:undefined},
    {...args,status:'accepted'}, {...args,reason:null}, {...args,output:'outside.rr'},
  ]) assert.equal((await client.callTool({name:tool.name,arguments:invalid})).isError,true);
  assert.equal(calls.length,1,'Invalid comparison requests must not reach the host');
});

test('multi-workspace schemas expose selectors only on scoped tools and reject invalid selectors before dispatch', async t => {
  const {pathToFileURL} = require('node:url');
  const workspaces = ['first', 'second'].map(name => pathToFileURL(path.join(__dirname, '..', '.codex-test', name)).href);
  const calls = [];
  const routes = workspaces.map(workspaceUri => ({workspaceUri, bridge: {call: async (method, args) => {
    if (method === 'capabilities') return {workspaceUri, allowAgentDecisions: true};
    calls.push({workspaceUri, method, args}); return {input: args};
  }}}));
  const server = createMcpServer(routes[0].bridge, {workspaces: routes});
  const client = new Client({name: 'rr-workspace-schema-test', version: '1.0.0'});
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {await client.close(); await server.close();});
  const tools = (await client.listTools()).tools;
  assert.ok(tools.some(tool => tool.name === 'rr_list_workspaces'));
  assert.ok(tools.some(tool => tool.name === 'rr_decide'));
  for (const tool of tools) {
    const scoped = tool.name !== 'rr_get_format' && tool.name !== 'rr_list_workspaces';
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'workspaceUri'), scoped, tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
  }
  for (const workspaceUri of ['', null, 1, [], {}, 'a'.repeat(4097)]) {
    const result = await client.callTool({name: 'rr_read_target', arguments: {path: 'same.py', workspaceUri}});
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, 'INVALID_ARGUMENTS');
  }
  for (const name of ['rr_list_workspaces', 'rr_get_format']) {
    const result = await client.callTool({name, arguments: {workspaceUri: workspaces[0]}});
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, 'INVALID_ARGUMENTS');
  }
  assert.equal(calls.length, 0);
  const result = await client.callTool({name: 'rr_read_target', arguments: {path: 'same.py', workspaceUri: workspaces[1]}});
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.structuredContent, {input: {path: 'same.py'}, workspaceUri: workspaces[1]});
  assert.deepEqual(calls, [{workspaceUri: workspaces[1], method: 'read_target', args: {path: 'same.py'}}]);
});
