import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as net from 'node:net';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BridgeClient, callBridge, startMcpBridge } from '../src/mcpBridge';
import { BRIDGE_MAX_BYTES, type BridgeManifest, type BridgeMethod, type BridgeResponse, type McpHandler } from '../src/mcpTypes';
import { MAX_MCP_WORKSPACES, uniqueWorkspaceUris, workspaceKey } from '../src/mcpWorkspaces';

const root = path.resolve(__dirname, '..');
const scratch = path.join(root, '.codex-test');
const workspace = pathToFileURL(path.join(scratch, 'mcp-workspace')).href;
const otherWorkspace = pathToFileURL(path.join(scratch, 'mcp-other-workspace')).href;
const hasCode = (code: string) => (error: unknown) => Boolean(error && typeof error === 'object' && 'code' in error && error.code === code);

async function registry(t: TestContext): Promise<string> {
  const ignore = await fs.readFile(path.join(root, '.gitignore'), 'utf8');
  assert.ok(ignore.split(/\r?\n/).some(line => /^\/?\.codex-\*\/?$/.test(line.trim())), 'Temporary MCP paths must be ignored.');
  await fs.mkdir(scratch, { recursive: true });
  const directory = await fs.mkdtemp(path.join(scratch, 'mcp-'));
  t.after(async () => {
    assert.ok(path.resolve(directory).startsWith(path.resolve(scratch) + path.sep));
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}
async function bridge(t: TestContext, directory: string, handler: McpHandler, uri = workspace) {
  const server = await startMcpBridge({ registryDir: directory,
    workspaces: () => [{ uri, name: 'MCP isolated fixture' }], handler });
  t.after(() => server.dispose());
  const manifest = JSON.parse(await fs.readFile(path.join(directory, server.instanceId + '.json'), 'utf8')) as BridgeManifest;
  return { server, manifest };
}
async function raw(manifest: BridgeManifest, frame: string | Buffer): Promise<BridgeResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: manifest.port });
    let buffer = '', finished = false;
    const finish = (error?: Error, response?: BridgeResponse) => {
      if (finished) return;
      finished = true; socket.destroy();
      if (error) reject(error); else resolve(response!);
    };
    socket.setTimeout(10_000, () => finish(new Error('Local bridge test timed out')));
    socket.once('error', error => finish(error));
    socket.once('connect', () => socket.write(frame));
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try { finish(undefined, JSON.parse(buffer.slice(0, newline)) as BridgeResponse); }
      catch (error) { finish(error as Error); }
    });
    socket.once('end', () => { if (!finished) finish(new Error('Bridge closed without a response')); });
  });
}
function frame(manifest: BridgeManifest, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ id: randomUUID(), version: 1, instanceId: manifest.instanceId, token: manifest.token,
    workspaceUri: workspace, method: 'capabilities', args: {}, ...overrides }) + '\n';
}

test('authenticated bridge dispatches only to the explicitly selected workspace', async t => {
  const directory = await registry(t);
  const received: { method: BridgeMethod; args: Record<string, unknown>; uri: string }[] = [];
  const { manifest } = await bridge(t, directory, async (method, args, uri) => {
    received.push({ method, args, uri }); return { method, args, workspaceUri: uri };
  });
  assert.deepEqual(await callBridge(manifest, workspace, 'read_target', { path: 'sample.tex' }),
    { method: 'read_target', args: { path: 'sample.tex' }, workspaceUri: workspace });
  await assert.rejects(callBridge(manifest, otherWorkspace, 'read_target', { path: 'sample.tex' }), hasCode('WORKSPACE_UNAVAILABLE'));
  assert.equal(received.length, 1, 'A wrong workspace must never reach the application handler');
});

test('invalid authentication, instance, protocol and unknown methods cannot reach the handler', async t => {
  const directory = await registry(t); let calls = 0;
  const { manifest } = await bridge(t, directory, async () => { calls++; return {}; });
  await assert.rejects(callBridge({ ...manifest, token: 'x'.repeat(43) }, workspace, 'capabilities'), hasCode('UNAUTHORIZED'));
  await assert.rejects(callBridge({ ...manifest, instanceId: randomUUID() }, workspace, 'capabilities'), hasCode('UNAUTHORIZED'));
  for (const overrides of [{ method: 'execute_command' }, { version: 99 }, { args: [] }]) {
    const response = await raw(manifest, frame(manifest, overrides));
    assert.equal(response.error?.code, 'INVALID_MESSAGE');
  }
  assert.equal(calls, 0, 'Rejected bridge frames must not dispatch any application method');
});

test('server enforces the frame bound even when a raw client bypasses the SDK', async t => {
  const directory = await registry(t); let calls = 0;
  const { manifest } = await bridge(t, directory, async () => { calls++; return {}; });
  const response = await raw(manifest, Buffer.alloc(BRIDGE_MAX_BYTES + 1, 65));
  assert.equal(response.error?.code, 'MESSAGE_TOO_LARGE');
  assert.equal(calls, 0);
});

test('discovery refuses ambiguous windows and explicit instance selection is stable', async t => {
  const directory = await registry(t);
  const first = await bridge(t, directory, async (method, _args, uri) => ({ method, workspaceUri: uri, window: 'first' }));
  await bridge(t, directory, async (method, _args, uri) => ({ method, workspaceUri: uri, window: 'second' }));
  await assert.rejects(new BridgeClient({ registryDir: directory, workspaceUri: workspace }).call('capabilities'), hasCode('AMBIGUOUS_WORKSPACE'));
  const selected = new BridgeClient({ registryDir: directory, workspaceUri: workspace, instanceId: first.server.instanceId });
  assert.deepEqual(await selected.call('read_target', { path: 'sample.tex' }),
    { method: 'read_target', workspaceUri: workspace, window: 'first' });
  await assert.rejects(new BridgeClient({ registryDir: directory, workspaceUri: otherWorkspace }).call('capabilities'), hasCode('WORKSPACE_UNAVAILABLE'));
  await assert.rejects(new BridgeClient({ registryDir: directory, workspaceUri: workspace, instanceId: randomUUID() }).call('capabilities'), hasCode('WORKSPACE_UNAVAILABLE'));
});

test('discovery checks matching windows after 128 unrelated records and ignores stale instances', async t => {
  const directory = await registry(t);
  const {manifest} = await bridge(t, directory, async (_method, _args, uri) => ({workspaceUri: uri}));
  await Promise.all(Array.from({length: 129}, (_, index) => {
    const instanceId = String(index).padStart(36, '0');
    const entry = {...manifest, instanceId, workspaces: [{name: 'Unrelated', uri: otherWorkspace}]};
    return fs.writeFile(path.join(directory, instanceId + '.json'), JSON.stringify(entry));
  }));
  // A port reused by a newer window no longer authenticates the old manifest.
  const stale = {...manifest, instanceId: randomUUID()};
  await fs.writeFile(path.join(directory, stale.instanceId + '.json'), JSON.stringify(stale));
  const client = new BridgeClient({registryDir: directory, workspaceUri: workspace});
  assert.deepEqual(await client.call('capabilities'), {workspaceUri: workspace});
  await bridge(t, directory, async (_method, _args, uri) => ({workspaceUri: uri}), workspace + '/');
  await assert.rejects(client.call('create_request'), hasCode('AMBIGUOUS_WORKSPACE'));
});

test('after a restart the host removes dead registrations beyond the legacy 128-file cutoff without touching live windows', async t => {
  const directory = await registry(t);
  const peer = await bridge(t, directory, async (_method, _args, uri) => ({workspaceUri:uri}), otherWorkspace);
  const exited = await promisify(execFile)(process.execPath, ['-p', 'process.pid'], {windowsHide:true});
  const pid = Number(exited.stdout.trim());
  assert.throws(() => process.kill(pid, 0), hasCode('ESRCH'));
  const stale = Array.from({length: 182}, (_, i) => '00000000-0000-4000-8000-' + String(i).padStart(12,'0'));
  await Promise.all(stale.map(instanceId => fs.writeFile(path.join(directory, instanceId + '.json'),
    JSON.stringify({...peer.manifest, pid, instanceId, workspaces:[{name:'Previous workspace', uri:workspace}]}))));
  const malformed = randomUUID() + '.json', mismatched = randomUUID() + '.json';
  await fs.writeFile(path.join(directory, malformed), '{');
  await fs.writeFile(path.join(directory, mismatched), JSON.stringify({...peer.manifest, pid}));
  const client = await multiWorkspaceClient(t, directory);
  const diagnose = async () => (await client.callTool({name:'rr_diagnose', arguments:{workspaceUri:workspace}})).structuredContent as WorkspaceReport;
  const handler: McpHandler = async (method, _args, uri) =>
    method === 'capabilities' ? {workspaceUri:uri} : {requests:[]};
  const live = await bridge(t, directory, handler);
  const remaining = await fs.readdir(directory);
  assert.deepEqual(remaining.sort(), [peer.server.instanceId + '.json',live.server.instanceId + '.json',malformed,mismatched].sort());
  assert.ok(remaining.slice(0,128).includes(live.server.instanceId + '.json'));
  assert.equal((await diagnose()).bridge.status, 'connected');
  await live.server.dispose();
  assert.equal((await diagnose()).bridge.code, 'WORKSPACE_UNAVAILABLE');
  const restarted = await bridge(t, directory, handler);
  assert.notEqual(restarted.server.instanceId, live.server.instanceId);
  assert.equal((await diagnose()).bridge.status, 'connected');
  const list = await client.callTool({name:'rr_list_requests', arguments:{workspaceUri:workspace}});
  assert.notEqual(list.isError, true);
  assert.deepEqual((list.structuredContent as {requests: unknown[]}).requests, []);
});

test('republication restores a lost registry and awaited disposal drains every queued publish', async t => {
  const directory = await registry(t);
  const {server} = await bridge(t, directory, async (_method, _args, uri) => ({workspaceUri:uri}));
  const file = path.join(directory, server.instanceId + '.json');
  await fs.unlink(file);
  await fs.rmdir(directory);
  await server.publish();
  const client = new BridgeClient({registryDir:directory, workspaceUri:workspace});
  assert.deepEqual(await client.call('capabilities'), {workspaceUri:workspace});
  const publications = [server.publish(),server.publish()];
  const stopped = server.dispose();
  assert.equal(server.dispose(), stopped, 'VS Code disposal and deactivate await the same cleanup');
  await stopped;
  await Promise.all(publications);
  await server.publish();
  assert.deepEqual(await fs.readdir(directory), []);
});

test('a matching window that times out blocks writes instead of routing to its faster peer', async t => {
  const directory = await registry(t);
  let writes = 0, slowProbes = 0;
  await bridge(t, directory, async (method, _args, uri) => {
    if (method !== 'capabilities') writes++;
    return {workspaceUri: uri};
  });
  await bridge(t, directory, async (method, _args, uri, signal) => {
    if (method !== 'capabilities') writes++;
    slowProbes++;
    await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), {once: true}));
    return {workspaceUri: uri};
  });
  const client = new BridgeClient({registryDir: directory, workspaceUri: workspace});
  await assert.rejects(client.call('create_request', {}, 500), hasCode('BRIDGE_TIMEOUT'));
  assert.equal(slowProbes, 1);
  assert.equal(writes, 0);
});

test('disconnect cancels a queued write in the host', {timeout: 5000}, async t => {
  const directory = await registry(t);
  let entered!: () => void, released!: () => void, writes = 0;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const stopped = new Promise<void>(resolve => { released = resolve; });
  await bridge(t, directory, async (method, _args, uri, signal) => {
    if (method === 'capabilities') return {workspaceUri: uri};
    entered();
    await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), {once: true}));
    if (!signal!.aborted) writes++;
    released();
    return {};
  });
  const controller = new AbortController();
  const client = new BridgeClient({registryDir: directory, workspaceUri: workspace});
  const pending = assert.rejects(client.call('create_request', {}, 30_000, controller.signal), hasCode('REQUEST_CANCELLED'));
  await started;
  controller.abort();
  await Promise.all([pending, stopped]);
  assert.equal(writes, 0);
});

test('the host rejects expired frames and aborts queued work at the client deadline', async t => {
  const directory = await registry(t);
  let entered = 0, aborted = 0;
  const {manifest} = await bridge(t, directory, async (_method, _args, _uri, signal) => {
    entered++;
    await new Promise<void>(resolve => signal!.addEventListener('abort', () => {aborted++; resolve();}, {once: true}));
    return {};
  });
  const expired = await raw(manifest, frame(manifest, {deadlineMs: Date.now() - 1}));
  assert.equal(expired.error?.code, 'BRIDGE_TIMEOUT');
  assert.equal(entered, 0);
  const queued = await raw(manifest, frame(manifest, {deadlineMs: Date.now() + 500}));
  assert.equal(queued.error?.code, 'BRIDGE_TIMEOUT');
  assert.equal(entered, 1);
  assert.equal(aborted, 1);
});

test('workspace publication changes are honored instead of falling back to another folder', async t => {
  const directory = await registry(t); let current = workspace;
  const server = await startMcpBridge({ registryDir: directory,
    workspaces: () => [{ uri: current, name: 'Changing fixture' }],
    handler: async (_method, _args, uri) => ({ workspaceUri: uri }) });
  t.after(() => server.dispose());
  const client = new BridgeClient({ registryDir: directory, workspaceUri: workspace });
  assert.deepEqual(await client.call('capabilities'), { workspaceUri: workspace });
  current = otherWorkspace; await server.publish();
  await assert.rejects(client.call('capabilities'), hasCode('WORKSPACE_UNAVAILABLE'));
  assert.deepEqual(await new BridgeClient({ registryDir: directory, workspaceUri: otherWorkspace }).call('capabilities'),
    { workspaceUri: otherWorkspace });
});

test('bundled stdio adapter speaks real SDK protocol, validates tools and revokes cached decision calls', async t => {
  const directory = await registry(t); let allowed = false, decisions = 0, reads = 0, creates = 0;
  const { server } = await bridge(t, directory, async (method, args, uri) => {
    if (method === 'capabilities') return {workspaceUri: uri, allowAgentDecisions: allowed};
    if (method === 'create_request') { creates++; return {status: 'pending', input: args}; }
    if (method === 'read_target') { reads++; return {path: args.path, content: '한글 😀\r\nsource', hash: 'a'.repeat(64)}; }
    if (method === 'decide' || method === 'undo') { assert.equal(allowed, true); decisions++; return {status: 'pending'}; }
    throw new Error('Unexpected fake-host operation: ' + method);
  });
  const transport = new StdioClientTransport({command: process.execPath,
    args: [path.join(root, '.codex-build', 'mcp-server.cjs'), '--registry-dir', directory, '--workspace', workspace], stderr: 'pipe'});
  let stderr = ''; transport.stderr?.on('data', chunk => { stderr += String(chunk); });
  const client = new Client({name: 'rr-stdio-transport-test', version: '1.0.0'});
  t.after(() => client.close());
  await client.connect(transport);
  try {
    const names = (await client.listTools()).tools.map(tool => tool.name);
    assert.ok(names.includes('rr_get_format')); assert.ok(names.includes('rr_read_target'));
    assert.equal(names.includes('rr_decide'), false); assert.equal(names.includes('rr_undo'), false);
    const read = await client.callTool({name: 'rr_read_target', arguments: {path: 'source.tex'}});
    assert.deepEqual(read.structuredContent, {path: 'source.tex', content: '한글 😀\r\nsource', hash: 'a'.repeat(64)});
    assert.equal(reads, 1);
    for (const args of [{}, {path: 'source.tex', workspaceUri: otherWorkspace}]) {
      const invalid = await client.callTool({name: 'rr_read_target', arguments: args});
      assert.equal(invalid.isError, true, 'Missing required input or an unregistered workspace must fail before dispatch');
    }
    assert.equal(reads, 1);
    const explicit = await client.callTool({name: 'rr_read_target', arguments: {path: 'source.tex', workspaceUri: workspace}});
    assert.deepEqual(explicit.structuredContent, read.structuredContent, 'Explicit single-root routing preserves the legacy response shape');
    assert.equal(reads, 2);
    const create = {path: 'source.tex', expectedHash: 'a'.repeat(64), clientRequestId: 'snippet-fixture', request: [{line: 1, before: 'old', after: 'new', reason: 'Reason'}]};
    assert.notEqual((await client.callTool({name: 'rr_create_request', arguments: create})).isError, true);
    assert.equal(creates, 1);
    for (const entry of [{line: 2, before: null, after: ''}, {line: 1, before: 'old', after: null},
      {line: 1, before: 'old\nline', after: 'new\nblock'}, {line: 2, before: null, after: 'first\nsecond', reason: ''},
      {line: 1, before: 'old\nline', after: null}, {line: 1, before: 'old\n', after: 'new'}]) {
      assert.notEqual((await client.callTool({name: 'rr_create_request', arguments: {...create, request: [entry]}})).isError, true);
    }
    assert.equal(creates, 7);
    for (const invalid of [
      {...create, request: [{...create.request[0], status: 'accepted'}]},
      {...create, request: [{...create.request[0], status: 'pending'}]},
      {...create, time: '2026-11-10T00:00:00Z'},
      {...create, request: [{before: 'old', after: 'new'}]},
      {...create, request: [{line: 0, before: 'old', after: 'new'}]},
      {...create, request: [{line: 1.5, before: 'old', after: 'new'}]},
      {...create, request: [{line: 1, before: 'old\rline', after: 'new'}]},
      {...create, request: [{line: 1, before: 'old\r\nline', after: 'new'}]},
      {...create, request: [{line: 1, before: 'old', after: 'new\r\n'}]},
      {...create, request: [{line: 1, before: 'old', after: 'new\rline'}]},
      {...create, request: [{line: 1, before: null, after: null}]},
      {...create, after: 'legacy full file'},
      {...create, title: 'Legacy title'},
    ]) assert.equal((await client.callTool({name: 'rr_create_request', arguments: invalid})).isError, true);
    assert.equal(creates, 7, 'Invalid line edits, status/time injection and unsupported fields never reach the host');
    assert.equal((await client.callTool({name: 'rr_create_request', arguments: {path: 'source.tex', expectedHash: 'a'.repeat(64), clientRequestId: 'unsupported-shape', after: 'full replacement', title: 'Unsupported'}})).isError, true);
    assert.equal(creates, 7);
    const args = {requestId: 'fixture-id', revision: 'a'.repeat(64), hunkId: 'fixture-hunk'};
    assert.equal((await client.callTool({name: 'rr_decide', arguments: {...args, decision: 'accepted'}})).isError, true);
    assert.equal((await client.callTool({name: 'rr_undo', arguments: args})).isError, true);
    assert.equal(decisions, 0);
    allowed = true;
    const enabled = (await client.listTools()).tools.map(tool => tool.name);
    assert.ok(enabled.includes('rr_decide')); assert.ok(enabled.includes('rr_undo'));
    assert.notEqual((await client.callTool({name: 'rr_decide', arguments: {...args, decision: 'accepted'}})).isError, true);
    assert.notEqual((await client.callTool({name: 'rr_undo', arguments: args})).isError, true);
    assert.equal(decisions, 2);
    allowed = false;
    assert.equal((await client.callTool({name: 'rr_decide', arguments: {...args, decision: 'ignored'}})).isError, true);
    assert.equal((await client.callTool({name: 'rr_undo', arguments: args})).isError, true);
    assert.equal(decisions, 2, 'Cached tools must recheck current permission before dispatch');
    const resources = await client.listResources();
    assert.deepEqual(resources.resources.map(item => item.uri), ['rr://format', 'rr://schema']);
    for (const resource of resources.resources) {
      const content = await client.readResource({uri: resource.uri}); assert.ok(content.contents.length > 0);
    }
    server.dispose();
    const guide = await client.callTool({name: 'rr_get_format', arguments: {}});
    assert.notEqual(guide.isError, true);
    assert.equal((guide.structuredContent as {language: string}).language, 'en');
    assert.equal((await client.callTool({name: 'rr_get_format', arguments: {language: 'ko'}})).isError, true);
    const format = guide.structuredContent as {example: Record<string, unknown>; schema: {properties: Record<string, unknown>; required: string[]}};
    assert.equal('formatVersion' in format, false);
    assert.equal('version' in format.example, false);
    assert.equal('version' in format.schema.properties, false);
    assert.deepEqual(format.schema.required, ['path', 'request']);
    assert.equal((await client.callTool({name: 'rr_get_format', arguments: {version: 1}})).isError, true);
    const schemaResource = await client.readResource({uri: 'rr://schema'});
    const content = schemaResource.contents[0]!;
    assert.ok('text' in content);
    assert.deepEqual(JSON.parse(String(content.text)), format.schema);
    await assert.rejects(client.readResource({uri: 'rr://format/v1'}), /Unknown Revision Request resource/);
    await assert.rejects(client.readResource({uri: 'rr://format/ko'}), /Unknown Revision Request resource/);
    assert.equal((await client.callTool({name: 'rr_read_target', arguments: {path: 'source.tex'}})).isError, true,
      'Source operations fail closed when the owning VS Code instance disappears');
  } catch (error) {
    if (stderr) console.error(stderr);
    throw error;
  }
});

type WorkspaceReport = {workspaceUri: string; bridge: {status: string; code?: string}};
type WorkspaceList = {requiresWorkspaceUri: boolean; workspaces: WorkspaceReport[]};

function toolError(result: Awaited<ReturnType<Client['callTool']>>, code: string) {
  assert.equal(result.isError, true);
  assert.equal((result.structuredContent as {error?: {code: string}})?.error?.code, code);
}

async function multiWorkspaceClient(t: TestContext, directory: string) {
  const transport = new StdioClientTransport({command: process.execPath,
    args: [path.join(root, '.codex-build', 'mcp-server.cjs'), '--registry-dir', directory,
      '--workspace-mode', 'explicit', '--workspace', workspace, '--workspace', otherWorkspace], stderr: 'pipe'});
  let stderr = '';
  transport.stderr?.on('data', chunk => {stderr += String(chunk);});
  const client = new Client({name: 'rr-multi-workspace-test', version: '1.0.0'});
  t.after(async () => {await client.close(); if (stderr) t.diagnostic(stderr);});
  await client.connect(transport);
  return client;
}

test('stdio binds review PDF jobs, recovery and diagnostics to the selected workspace without decision permissions', async t => {
  const directory = await registry(t);
  const calls: {method: BridgeMethod; args: Record<string, unknown>}[] = [];
  const buildId = randomUUID(), retryId = randomUUID();
  const original = {requestId: 'proposal', revision: 'b'.repeat(64)};
  const revised = {requestId: 'revised', revision: 'c'.repeat(64), retryOf: buildId};
  const handler: McpHandler = async (method, args, uri) => {
    if (method === 'capabilities') return {workspaceUri: uri, allowAgentDecisions: false,
      features: uri === workspace ? ['review-pdf'] : [], automaticPdfBuilds: uri === workspace ? 'allowed' : undefined};
    assert.equal(uri, workspace);
    assert.equal(Object.hasOwn(args, 'workspaceUri'), false);
    calls.push({method, args});
    if (method === 'generate_pdf') return {buildId: args.retryOf ? retryId : buildId, status: 'running'};
    if (method === 'get_pdf_build') return args.buildId === buildId
      ? {status: 'failed', log: 'synthetic compiler error', diagnostic: {action: 'inspect_tex', entryIndex: 1}}
      : {status: 'created', anchorCount: 2};
    if (method === 'open_pdf_review') return {opened: true};
    if (method === 'cancel_pdf_build') return {cancelled: false};
    throw new Error('Unexpected job call ' + method);
  };
  await bridge(t, directory, handler, workspace);
  await bridge(t, directory, handler, otherWorkspace);
  const client = await multiWorkspaceClient(t, directory);
  const tools = (await client.listTools()).tools;
  assert.ok(tools.some(tool => tool.name === 'rr_generate_pdf'));
  assert.ok(!tools.some(tool => tool.name === 'rr_decide'));
  const diagnosis = await client.callTool({name: 'rr_diagnose', arguments: {workspaceUri: workspace}});
  assert.equal((diagnosis.structuredContent as {extension: {automaticPdfBuilds: string}}).extension.automaticPdfBuilds, 'allowed');
  const jobs = [
    {name: 'rr_generate_pdf', args: original, expected: {buildId, status: 'running'}},
    {name: 'rr_get_pdf_build', args: {buildId}, expected: {status: 'failed', log: 'synthetic compiler error', diagnostic: {action: 'inspect_tex', entryIndex: 1}}},
    {name: 'rr_generate_pdf', args: revised, expected: {buildId: retryId, status: 'running'}},
    {name: 'rr_get_pdf_build', args: {buildId: retryId}, expected: {status: 'created', anchorCount: 2}},
    {name: 'rr_open_pdf_review', args: {buildId: retryId}, expected: {opened: true}},
    {name: 'rr_cancel_pdf_build', args: {buildId}, expected: {cancelled: false}},
  ];
  for (const {name, args, expected} of jobs) {
    toolError(await client.callTool({name, arguments: args}), 'WORKSPACE_REQUIRED');
    toolError(await client.callTool({name, arguments: {...args, workspaceUri: otherWorkspace}}), 'UNSUPPORTED_FEATURE');
    const response = await client.callTool({name, arguments: {...args, workspaceUri: workspace}});
    assert.deepEqual(response.structuredContent, {...expected, workspaceUri: workspace});
  }
  assert.deepEqual(calls, jobs.map(({name, args}) => ({method: name.slice(3), args})));
});

test('multi-workspace stdio routes concurrent requests independently and isolates unavailable or ambiguous roots', async t => {
  const directory = await registry(t);
  const calls: {owner: string; method: BridgeMethod; args: Record<string, unknown>}[] = [];
  const handler = (owner: string, expectedUri: string): McpHandler => async (method, args, uri) => {
    assert.equal(uri, expectedUri);
    assert.equal(Object.hasOwn(args, 'workspaceUri'), false, 'The selector must not reach host arguments');
    if (method === 'capabilities') return {workspaceUri: uri, allowAgentDecisions: false};
    calls.push({owner, method, args});
    await new Promise<void>(resolve => setImmediate(resolve));
    if (method === 'read_target') return {owner, path: args.path, content: owner + ' source', hash: owner.toLowerCase().repeat(64)};
    if (method === 'create_request' || method === 'create_request_from_files') return {owner, requestId: 'same-id', status: 'pending', input: args};
    if (method === 'list_requests') return {owner, requests: [{requestId: 'same-id'}]};
    if (method === 'get_request_status' || method === 'open_preview') return {owner, requestId: args.requestId};
    throw new Error('Unexpected multi-workspace fixture method: ' + method);
  };
  const a = await bridge(t, directory, handler('A', workspace), workspace);
  await bridge(t, directory, handler('B', otherWorkspace), otherWorkspace);
  const client = await multiWorkspaceClient(t, directory);
  const names = (await client.listTools()).tools.map(tool => tool.name);
  assert.ok(names.includes('rr_list_workspaces'));
  assert.equal(names.includes('rr_decide'), false);
  const listed = await client.callTool({name: 'rr_list_workspaces', arguments: {}});
  const report = listed.structuredContent as WorkspaceList;
  assert.equal(report.requiresWorkspaceUri, true);
  assert.deepEqual(report.workspaces.map(row => [row.workspaceUri, row.bridge.status]),
    [[workspace, 'connected'], [otherWorkspace, 'connected']]);
  const aggregate = await client.callTool({name: 'rr_diagnose', arguments: {}});
  assert.deepEqual(aggregate.structuredContent, listed.structuredContent);
  const one = await client.callTool({name: 'rr_diagnose', arguments: {workspaceUri: otherWorkspace}});
  assert.equal((one.structuredContent as WorkspaceReport).workspaceUri, otherWorkspace);
  assert.equal((one.structuredContent as WorkspaceReport).bridge.status, 'connected');
  assert.equal(Object.hasOwn(one.structuredContent!, 'workspaces'), false);

  const create = {path: 'same.py', expectedHash: 'a'.repeat(64), clientRequestId: 'same-client-id',
    request: [{line: 1, before: 'old', after: 'new'}]};
  const scopedCalls: {name: string; arguments: Record<string, unknown>}[] = [
    {name: 'rr_read_target', arguments: {path: 'same.py'}},
    {name: 'rr_create_request', arguments: create},
    {name: 'rr_create_request_from_files', arguments: {path: 'same.py', proposedPath: 'same.proposed.py',
      expectedHash: 'a'.repeat(64), expectedProposedHash: 'b'.repeat(64), clientRequestId: 'same-client-id'}},
    {name: 'rr_list_requests', arguments: {}},
    {name: 'rr_get_request_status', arguments: {requestId: 'same-id'}},
    {name: 'rr_open_preview', arguments: {requestId: 'same-id'}},
    {name: 'rr_decide', arguments: {requestId: 'same-id', revision: 'a'.repeat(64), hunkId: 'same-hunk', decision: 'accepted'}},
    {name: 'rr_undo', arguments: {requestId: 'same-id', revision: 'a'.repeat(64), hunkId: 'same-hunk'}},
  ];
  const unregistered = pathToFileURL(path.join(scratch, 'not-registered')).href;
  for (const call of scopedCalls) {
    toolError(await client.callTool(call), 'WORKSPACE_REQUIRED');
    toolError(await client.callTool({...call, arguments: {...call.arguments, workspaceUri: unregistered}}), 'WORKSPACE_NOT_CONFIGURED');
  }
  assert.equal(calls.length, 0, 'Missing and unknown selectors cannot dispatch source, review, or decision operations');
  for (const workspaceUri of ['https://example.com', 'file:///tmp/project?other=1', 'file:///tmp/project#other']) {
    toolError(await client.callTool({name: 'rr_read_target', arguments: {path: 'same.py', workspaceUri}}), 'INVALID_WORKSPACE');
  }
  assert.equal(calls.length, 0);

  const requests = Array.from({length: 4}, () => [
    {name: 'rr_read_target', arguments: {path: 'same.py'}},
    {name: 'rr_create_request', arguments: create},
  ]).flat().flatMap(call => [
    {owner: 'A', workspaceUri: workspace, call}, {owner: 'B', workspaceUri: otherWorkspace, call},
  ]);
  const results = await Promise.all(requests.map(async ({owner, workspaceUri, call}) => {
    const response = await client.callTool({...call, arguments: {...call.arguments, workspaceUri}});
    assert.notEqual(response.isError, true);
    const value = response.structuredContent as {owner: string; workspaceUri: string; content?: string; requestId?: string};
    assert.equal(value.owner, owner); assert.equal(value.workspaceUri, workspaceUri);
    if (call.name === 'rr_read_target') assert.equal(value.content, owner + ' source');
    else assert.equal(value.requestId, 'same-id');
    return value;
  }));
  assert.equal(results.length, 16);
  assert.equal(calls.length, 16);
  for (const owner of ['A', 'B']) {
    assert.equal(calls.filter(call => call.owner === owner && call.method === 'read_target').length, 4);
    assert.equal(calls.filter(call => call.owner === owner && call.method === 'create_request').length, 4);
  }
  for (const call of scopedCalls.slice(2, 6)) {
    const responses = await Promise.all([workspace, otherWorkspace].map(workspaceUri =>
      client.callTool({...call, arguments: {...call.arguments, workspaceUri}})));
    assert.deepEqual(responses.map(response => (response.structuredContent as {owner: string}).owner), ['A', 'B'],
      'The same request ID and relative paths must resolve separately in each root');
  }
  const alias = await client.callTool({name: 'rr_read_target', arguments: {path: 'same.py', workspaceUri: workspace + '/'}});
  assert.notEqual(alias.isError, true);
  assert.equal((alias.structuredContent as {workspaceUri: string}).workspaceUri, workspace, 'Equivalent input URIs return the registered spelling');
  const beforeUnavailable = calls.length;

  a.server.dispose();
  toolError(await client.callTool({name: 'rr_read_target', arguments: {path: 'same.py', workspaceUri: workspace}}), 'WORKSPACE_UNAVAILABLE');
  assert.equal(calls.length, beforeUnavailable, 'An unavailable selected root must not fall back to B');
  const availableB = await client.callTool({name: 'rr_read_target', arguments: {path: 'same.py', workspaceUri: otherWorkspace}});
  assert.equal((availableB.structuredContent as {owner: string}).owner, 'B');
  const offline = (await client.callTool({name: 'rr_list_workspaces', arguments: {}})).structuredContent as WorkspaceList;
  assert.deepEqual(offline.workspaces.map(row => [row.workspaceUri, row.bridge.status, row.bridge.code]),
    [[workspace, 'unavailable', 'WORKSPACE_UNAVAILABLE'], [otherWorkspace, 'connected', undefined]]);

  await bridge(t, directory, handler('A', workspace), workspace);
  const duplicate = await bridge(t, directory, handler('duplicate-A', workspace), workspace);
  const beforeAmbiguous = calls.length;
  toolError(await client.callTool({name: 'rr_read_target', arguments: {path: 'same.py', workspaceUri: workspace}}), 'AMBIGUOUS_WORKSPACE');
  assert.equal(calls.length, beforeAmbiguous, 'Neither duplicate A window nor B may receive the ambiguous operation');
  const ambiguous = (await client.callTool({name: 'rr_diagnose', arguments: {}})).structuredContent as WorkspaceList;
  assert.deepEqual(ambiguous.workspaces.map(row => [row.bridge.status, row.bridge.code]),
    [['unavailable', 'AMBIGUOUS_WORKSPACE'], ['connected', undefined]]);
  const healthy = await client.callTool({name: 'rr_read_target', arguments: {path: 'same.py', workspaceUri: otherWorkspace}});
  assert.equal((healthy.structuredContent as {owner: string}).owner, 'B');
  duplicate.server.dispose();
  const recovered = await client.callTool({name: 'rr_read_target', arguments: {path: 'same.py', workspaceUri: workspace}});
  assert.equal((recovered.structuredContent as {owner: string}).owner, 'A');
  toolError(await client.callTool({name: 'rr_read_target', arguments: {path: 'same.py'}}), 'WORKSPACE_REQUIRED');
});

test('multi-workspace decision discovery never grants another root permission and cached calls observe revocation', async t => {
  const directory = await registry(t);
  const allowed = new Map([[workspace, false], [otherWorkspace, true]]);
  const decisions: {uri: string; method: BridgeMethod; args: Record<string, unknown>}[] = [];
  for (const uri of [workspace, otherWorkspace]) {
    await bridge(t, directory, async (method, args, selected) => {
      assert.equal(selected, uri);
      if (method === 'capabilities') return {workspaceUri: uri, allowAgentDecisions: allowed.get(uri)};
      assert.ok(method === 'decide' || method === 'undo');
      assert.equal(allowed.get(uri), true, 'The selected root, not any other registered root, must grant permission');
      assert.equal(Object.hasOwn(args, 'workspaceUri'), false);
      decisions.push({uri, method, args});
      return {requestId: args.requestId, status: 'pending'};
    }, uri);
  }
  const client = await multiWorkspaceClient(t, directory);
  let names = (await client.listTools()).tools.map(tool => tool.name);
  assert.ok(names.includes('rr_decide')); assert.ok(names.includes('rr_undo'));
  const args = {requestId: 'same-id', revision: 'a'.repeat(64), hunkId: 'same-hunk'};
  const calls = [
    {name: 'rr_decide', arguments: {...args, decision: 'accepted'}},
    {name: 'rr_undo', arguments: args},
  ];
  for (const call of calls) {
    toolError(await client.callTool({...call, arguments: {...call.arguments, workspaceUri: workspace}}), 'AGENT_DECISIONS_DISABLED');
    const result = await client.callTool({...call, arguments: {...call.arguments, workspaceUri: otherWorkspace}});
    assert.notEqual(result.isError, true); assert.equal((result.structuredContent as {workspaceUri: string}).workspaceUri, otherWorkspace);
  }
  assert.deepEqual(decisions.map(call => [call.uri, call.method]), [[otherWorkspace, 'decide'], [otherWorkspace, 'undo']]);
  allowed.set(workspace, true); allowed.set(otherWorkspace, false);
  for (const call of calls) {
    toolError(await client.callTool({...call, arguments: {...call.arguments, workspaceUri: otherWorkspace}}), 'AGENT_DECISIONS_DISABLED');
    assert.notEqual((await client.callTool({...call, arguments: {...call.arguments, workspaceUri: workspace}})).isError, true);
  }
  assert.deepEqual(decisions.slice(2).map(call => [call.uri, call.method]), [[workspace, 'decide'], [workspace, 'undo']]);
  allowed.set(workspace, false);
  names = (await client.listTools()).tools.map(tool => tool.name);
  assert.equal(names.includes('rr_decide'), false); assert.equal(names.includes('rr_undo'), false);
  for (const call of calls) for (const uri of [workspace, otherWorkspace]) {
    toolError(await client.callTool({...call, arguments: {...call.arguments, workspaceUri: uri}}), 'AGENT_DECISIONS_DISABLED');
  }
  assert.equal(decisions.length, 4, 'Previously discovered decision tools must not bypass current per-root permission');
});

test('workspace URI normalization accepts local aliases, rejects malformed selectors, and bounds unique roots', () => {
  const aliases = [workspace, workspace + '/', workspace.replace('mcp-workspace', '%6dcp-workspace')];
  if (process.platform === 'win32') aliases.push(workspace.toUpperCase());
  assert.deepEqual(uniqueWorkspaceUris(aliases), [workspace]);
  for (const alias of aliases) assert.equal(workspaceKey(alias), workspaceKey(workspace));
  const roots = Array.from({length: MAX_MCP_WORKSPACES}, (_, i) => pathToFileURL(path.join(scratch, 'workspace-' + i)).href);
  assert.equal(uniqueWorkspaceUris([...roots, ...roots]).length, MAX_MCP_WORKSPACES);
  assert.throws(() => uniqueWorkspaceUris([]), hasCode('INVALID_WORKSPACE'));
  assert.throws(() => uniqueWorkspaceUris([...roots, workspace]), hasCode('INVALID_WORKSPACE'));
  for (const uri of ['relative', 'https://example.com/project', 'file://remote/share/project', 'file://localhost/tmp/project',
    workspace + '?', workspace + '#', workspace + '\\alias', workspace + ' alias',
    'file:///tmp/project?query=1', 'file:///tmp/project#fragment', 'file:///tmp/%00project', 'file:///tmp/%ZZ', 'file:///tmp/' + 'a'.repeat(4096)]) {
    assert.throws(() => workspaceKey(uri), hasCode('INVALID_WORKSPACE'), uri);
  }
});

test('bundled adapter bounds repeatable workspace startup arguments before serving requests', async t => {
  const directory = await registry(t);
  const run = promisify(execFile);
  const adapter = path.join(root, '.codex-build', 'mcp-server.cjs');
  const diagnosis = await run(process.execPath, [adapter, '--registry-dir', directory,
    '--workspace-mode', 'explicit', '--workspace', workspace, '--workspace', workspace + '/', '--diagnose'], {timeout: 10_000, windowsHide: true});
  const single = JSON.parse(diagnosis.stdout) as WorkspaceReport;
  assert.equal(single.workspaceUri, workspace);
  assert.equal(single.bridge.code, 'WORKSPACE_UNAVAILABLE');
  assert.equal(Object.hasOwn(single, 'workspaces'), false, 'Equivalent roots collapse to the legacy single-root mode');
  const roots = Array.from({length: MAX_MCP_WORKSPACES + 1}, (_, i) => pathToFileURL(path.join(scratch, 'startup-' + i)).href);
  for (const configured of [roots, ['https://example.com/project'], ['file:///tmp/project#fragment']]) {
    await assert.rejects(run(process.execPath, [adapter, '--registry-dir', directory,
      '--workspace-mode', 'explicit', ...configured.flatMap(uri => ['--workspace', uri]), '--diagnose'], {timeout: 10_000, windowsHide: true}),
    (error: unknown) => {
      const failure = error as Error & {code?: number; stdout?: string; stderr?: string; killed?: boolean};
      assert.equal(failure.code, 1); assert.equal(failure.killed, false);
      assert.equal(failure.stdout, '');
      assert.match(failure.stderr ?? '', /Configure between 1 and 16|Use a local file URI/);
      return true;
    });
  }
});
