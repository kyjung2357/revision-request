'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {test} = require('node:test');
const {Client} = require('@modelcontextprotocol/sdk/client/index.js');
const {InMemoryTransport} = require('@modelcontextprotocol/sdk/inMemory.js');
require('tsx/cjs');
const {CURRENT_COMPATIBILITY, compatibilityWarnings, pluginFromEnvironment} = require('../src/mcpCompatibility.ts');
const {McpBridgeError} = require('../src/mcpTypes.ts');
const previous = require.extensions['.md'];
require.extensions['.md'] = (module, name) => { module.exports = fs.readFileSync(name, 'utf8'); };
let createMcpServer, diagnoseMcpConnection;
try { ({createMcpServer, diagnoseMcpConnection} = require('../src/mcpServer.ts')); }
finally { if (previous) require.extensions['.md'] = previous; else delete require.extensions['.md']; }
const fixtureWorkspace = require('node:url').pathToFileURL(require('node:path').resolve('.codex-test', 'mcp-compatibility')).href;
const plugin = {...CURRENT_COMPATIBILITY};
const caps = {extensionVersion: CURRENT_COMPATIBILITY.version, features: CURRENT_COMPATIBILITY.features,
  formatGuideSha256: CURRENT_COMPATIBILITY.formatGuideSha256, workspaceUri:fixtureWorkspace, allowAgentDecisions:false};

test('compatibility distinguishes matching releases, older features, and same-version stale guides', () => {
  assert.deepEqual(compatibilityWarnings(CURRENT_COMPATIBILITY), []);
  assert.match(compatibilityWarnings({version:'0.1.2',features:[]}).join(' '), /versions differ/);
  assert.match(compatibilityWarnings({version:'0.1.2',features:[]}).join(' '), /multiline-blocks/);
  assert.match(compatibilityWarnings({...CURRENT_COMPATIBILITY,formatGuideSha256:'0'.repeat(64)}).join(' '), /guides differ/);
  assert.match(compatibilityWarnings({}).join(' '), /not reported/);
  assert.deepEqual(pluginFromEnvironment(JSON.stringify(plugin)), plugin);
  for (const raw of ['{}','[]','bad',JSON.stringify({...plugin,version:'secret\nvalue'}),JSON.stringify({...plugin,features:['<html>']})]) {
    assert.equal(pluginFromEnvironment(raw), undefined);
  }
});

test('offline diagnostics returns actionable status without leaking raw errors or mutating files', async () => {
  let calls = 0;
  const report = await diagnoseMcpConnection({call:async method => {calls++; assert.equal(method,'capabilities'); throw new Error('credential-secret');}}, {workspaceUri:fixtureWorkspace,plugin});
  assert.equal(calls,1); assert.equal(report.bridge.status,'unavailable');
  assert.ok(report.nextSteps.length); assert.ok(!JSON.stringify(report).includes('credential-secret'));
  assert.match(report.clientToolExposure,/Not checked/);
});

test('real MCP discovery reports observed client metadata and exposes diagnosis without decision tools', async t => {
  const reports = [];
  const bridge = {call:async (method,args) => {
    if (method === 'capabilities') return caps;
    if (method === 'client_status') {reports.push(args); return {recorded:true};}
    throw new Error('Unexpected mutation ' + method);
  }};
  const server = createMcpServer(bridge,{workspaceUri:fixtureWorkspace,plugin});
  const client = new Client({name:'diagnostic-client',version:'1.0.0'});
  const [left,right] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(right),client.connect(left)]);
  t.after(async()=>{await client.close();await server.close();});
  const tools = (await client.listTools()).tools.map(item=>item.name);
  assert.ok(tools.includes('rr_diagnose')); assert.ok(!tools.includes('rr_decide'));
  for (let i=0;i<50 && !reports.some(item=>item.stage==='tools_listed');i++) await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(reports.some(item=>item.stage==='tools_listed' && item.name==='diagnostic-client' && item.plugin.version===plugin.version));
  const result = await client.callTool({name:'rr_diagnose',arguments:{}});
  assert.equal(result.isError,undefined);
  assert.equal(result.structuredContent.bridge.status,'connected');
  assert.deepEqual(result.structuredContent.warnings,[]);
  assert.match(result.structuredContent.clientToolExposure,/successfully called/);
  const format = (await client.callTool({name:'rr_get_format',arguments:{}})).structuredContent;
  assert.deepEqual(format.compatibility.adapter,CURRENT_COMPATIBILITY);
  assert.equal(Object.hasOwn(format.example,'version'),false);
});

test('explicit lack of multiline support blocks creation before the host writes', async t => {
  let creates=0;
  const bridge={call:async(method)=>{
    if(method==='capabilities')return {...caps,features:[]};
    if(method==='client_status')return {recorded:true};
    if(method==='create_request'){creates++;return {status:'pending'};}
    throw new McpBridgeError('UNKNOWN_METHOD','unknown');
  }};
  const server=createMcpServer(bridge,{plugin});
  const client=new Client({name:'feature-test',version:'1.0.0'});
  const [left,right]=InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(right),client.connect(left)]);
  t.after(async()=>{await client.close();await server.close();});
  const result=await client.callTool({name:'rr_create_request',arguments:{path:'test.txt',expectedHash:'a'.repeat(64),clientRequestId:'one',request:[{line:1,before:null,after:'a\nb'}]}});
  assert.equal(result.isError,true); assert.equal(creates,0);
  assert.match(result.content[0].text,/UNSUPPORTED_FEATURE/);
});


test('a stuck observation cannot delay a successful proposal response', async t => {
  let release;
  const stalled = new Promise(resolve => { release = resolve; });
  const bridge = {call:async(method)=>{
    if(method==='capabilities')return caps;
    if(method==='client_status')return stalled;
    if(method==='create_request')return {status:'pending'};
    throw new Error('Unexpected call');
  }};
  const server=createMcpServer(bridge,{plugin});
  const client=new Client({name:'slow-observation',version:'1.0.0'});
  const [left,right]=InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(right),client.connect(left)]);
  t.after(async()=>{release({recorded:true});await client.close();await server.close();});
  const result=await Promise.race([
    client.callTool({name:'rr_create_request',arguments:{path:'test.txt',expectedHash:'a'.repeat(64),clientRequestId:'one',request:[{line:1,before:'old',after:'new'}]}}),
    new Promise(resolve=>{ const timer=setTimeout(()=>resolve('timed out'),500);timer.unref(); }),
  ]);
  assert.notEqual(result,'timed out');
  assert.equal(result.structuredContent.status,'pending');
});

test('scoped calls report client activity only to their selected workspace', async t => {
  const {pathToFileURL} = require('node:url');
  const path = require('node:path');
  const workspaces = ['observer-a', 'observer-b'].map(name =>
    pathToFileURL(path.resolve('.codex-test', name)).href);
  const reports = [];
  const reads = [];
  const routes = workspaces.map(workspaceUri => ({workspaceUri, bridge: {call: async (method, args) => {
    if (method === 'capabilities') return {...caps, workspaceUri};
    if (method === 'client_status') {
      reports.push({workspaceUri, ...args});
      return {recorded: true};
    }
    if (method === 'read_target') {reads.push(workspaceUri); return {path: args.path, content: workspaceUri};}
    throw new Error('Unexpected observation fixture operation: ' + method);
  }}}));
  const server = createMcpServer(routes[0].bridge, {workspaces: routes, plugin});
  const client = new Client({name: 'scoped-observation-client', version: '1.0.0'});
  const [left, right] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(right), client.connect(left)]);
  t.after(async () => {await client.close(); await server.close();});
  const waitFor = async predicate => {
    for (let i = 0; i < 50 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(predicate(), 'Expected workspace observation did not arrive');
    // Fixture reports finish immediately; drain the observer's remaining promise chain
    // so a mistakenly scheduled report to the other root cannot evade the assertion.
    await new Promise(resolve => setImmediate(resolve));
  };
  await waitFor(() => workspaces.every(uri => reports.some(row => row.workspaceUri === uri && row.stage === 'initialized')));
  await client.listTools();
  await waitFor(() => workspaces.every(uri => reports.some(row => row.workspaceUri === uri && row.stage === 'tools_listed')));
  reports.length = 0;
  const toolReports = () => reports.filter(row => row.stage === 'tool_called');

  for (let index = 0; index < workspaces.length; index++) {
    const result = await client.callTool({name: 'rr_read_target', arguments: {path: 'same.py', workspaceUri: workspaces[index]}});
    assert.notEqual(result.isError, true);
    await waitFor(() => toolReports().some(row => row.workspaceUri === workspaces[index]));
    assert.deepEqual(toolReports().map(row => row.workspaceUri), workspaces.slice(0, index + 1),
      'A successful scoped call must not report activity in any other registered workspace');
  }
  assert.deepEqual(reads, workspaces);
  const diagnosis = await client.callTool({name: 'rr_diagnose', arguments: {workspaceUri: workspaces[0]}});
  assert.equal(diagnosis.structuredContent.workspaceUri, workspaces[0]);
  await waitFor(() => toolReports().filter(row => row.workspaceUri === workspaces[0]).length === 2);
  assert.deepEqual(toolReports().map(row => row.workspaceUri), [...workspaces, workspaces[0]],
    'Explicit diagnostics must also observe only the requested workspace');
  assert.ok(toolReports().every(row => row.name === 'scoped-observation-client' && row.plugin.version === plugin.version));

  reports.length = 0;
  const aggregate = await client.callTool({name: 'rr_diagnose', arguments: {}});
  assert.equal(aggregate.structuredContent.workspaces.length, 2);
  await waitFor(() => workspaces.every(uri => toolReports().some(row => row.workspaceUri === uri)));
  assert.deepEqual(toolReports().map(row => row.workspaceUri).sort(), [...workspaces].sort(),
    'Aggregate diagnostics intentionally observes all registered workspaces');
});

test('format is local, connection errors survive cached decisions, and old hosts refuse unsupported options',async t=>{
  let probes = 0, failure;
  const server=createMcpServer({call:async method=>{
    if(method==='capabilities') {
      probes++;
      if (failure) throw new McpBridgeError(failure,'Probe failed');
      return {...caps,features:[],allowAgentDecisions:true};
    }
    if(method==='client_status') return {};
    throw new Error('Unexpected dispatch');
  }},{workspaceUri:fixtureWorkspace,plugin});
  const client=new Client({name:'older-host',version:'1.0.0'});
  const [left,right]=InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(right),client.connect(left)]);
  t.after(async()=>{await client.close();await server.close();});
  await client.listTools();
  await new Promise(resolve=>setImmediate(resolve));
  const before=probes;
  await client.callTool({name:'rr_get_format',arguments:{}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(probes,before);
  const unsupported=await client.callTool({name:'rr_read_target',arguments:{path:'paper.tex',startLine:30}});
  assert.equal(unsupported.structuredContent.error.code,'UNSUPPORTED_FEATURE');
  for (failure of ['AMBIGUOUS_WORKSPACE','WORKSPACE_UNAVAILABLE','BRIDGE_TIMEOUT']) {
    const result=await client.callTool({name:'rr_decide',arguments:{requestId:'test',revision:'a'.repeat(64),decision:'ignored'}});
    assert.equal(result.structuredContent.error.code,failure);
  }
});
