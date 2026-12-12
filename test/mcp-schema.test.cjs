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

async function connected(t) {
  const calls = [];
  const server = createMcpServer({call: async (method, args) => {
    if (method === 'capabilities') return {allowAgentDecisions: false};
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
