"use strict";
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {test, before} = require('node:test');
const {build} = require('esbuild');
const {Client} = require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport} = require('@modelcontextprotocol/sdk/client/stdio.js');
require('tsx/cjs');
const {startMcpBridge} = require('../src/mcpBridge.ts');
const {CURRENT_COMPATIBILITY} = require('../src/mcpCompatibility.ts');
const {syncPlugin} = require('../scripts/sync-plugin.cjs');
const {readPluginMetadata} = require('../plugin/scripts/launch-mcp.cjs');
const {configurationPath, parseConfiguration, readConfiguration, saveConfiguration,
  configurationSnapshot, updateConfiguration} = require('../plugin/scripts/connection.cjs');
const root = path.resolve(__dirname, '..');
const plugin = path.join(root, 'plugin');
let scratch, adapter, originalWorkspace;
let counter = 0;
before(async () => {
  assert.match(await fs.readFile(path.join(root, '.gitignore'), 'utf8'), /(^|\n)\.codex-\*\//);
  await fs.mkdir(path.join(root, '.codex-test'), {recursive: true});
  scratch = await fs.mkdtemp(path.join(root, '.codex-test', 'plugin-'));
  adapter = path.join(scratch, 'mcp-server.cjs');
  originalWorkspace = path.join(scratch, 'original workspace');
  await fs.mkdir(originalWorkspace);
  await build({entryPoints: [path.join(root, 'src/mcpServer.ts')], outfile: adapter, bundle: true,
    platform: 'node', format: 'cjs', loader: {'.md': 'text'}, logLevel: 'silent'});
});
function configuration(workspace = originalWorkspace, registry = path.join(scratch, 'registry')) {
  return {mcpServers: {revision_request: {command: process.execPath,
    args: [adapter, '--registry-dir', registry, '--workspace', pathToFileURL(workspace).href],
    env: {ELECTRON_RUN_AS_NODE: '1'}}}};
}
function location() {return path.join(scratch, 'connection-' + (++counter), 'mcp.json');}
function run(script, args = [], input = '', env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {cwd: root, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe']});
    let stdout = '', stderr = '';
    child.stdout.on('data', bytes => {stdout += bytes;});
    child.stderr.on('data', bytes => {stderr += bytes;});
    child.once('error', reject);
    child.once('close', code => resolve({code, stdout, stderr}));
    child.stdin.end(input);
  });
}
test('configuration keeps only the explicitly selected generated MCP entry', async () => {
  const input = configuration();
  input.mcpServers.unrelated = {command: 'not-run'};
  const filename = location();
  await saveConfiguration(JSON.stringify(input), filename);
  const stored = JSON.parse(await fs.readFile(filename, 'utf8'));
  assert.deepEqual(Object.keys(stored.mcpServers), ['revision_request']);
  assert.deepEqual(stored.mcpServers.revision_request, input.mcpServers.revision_request);
  const parsed = await readConfiguration(filename);
  assert.equal(parsed.workspace, originalWorkspace);
  assert.equal(configurationPath(undefined, {REVISION_REQUEST_MCP_CONFIG: filename}), filename);
  assert.throws(() => configurationPath('relative.json'), /absolute/);
});
test('configuration rejects malformed, shell-like, unrelated, or unpinned entries', () => {
  const make = () => structuredClone(configuration());
  assert.throws(() => parseConfiguration('not JSON'), /Generic JSON/);
  assert.throws(() => parseConfiguration(JSON.stringify({mcpServers: {other: {command: process.execPath}}})), /generated/);
  for (const mutate of [
    value => {value.command = 'node';},
    value => {value.args[0] = 'relative.cjs';},
    value => {value.args = ['-e', 'process.exit(0)'];},
    value => {value.args[2] = 'relative-registry';},
    value => {value.args[4] = 'https://example.com/workspace';},
    value => {value.args[4] += '#different';},
    value => {value.args.push('--guess-workspace');},
    value => {value.env.ELECTRON_RUN_AS_NODE = '0';},
    value => {value.env.EXTRA = 'not-generated';},
  ]) {
    const input = make(); mutate(input.mcpServers.revision_request);
    assert.throws(() => parseConfiguration(JSON.stringify(input)));
  }
});
test('configuration never switches a workspace without explicit replacement', async () => {
  const filename = location();
  await saveConfiguration(JSON.stringify(configuration()), filename);
  const original = await fs.readFile(filename);
  const second = path.join(scratch, 'second workspace'); await fs.mkdir(second);
  const input = JSON.stringify(configuration(second));
  await assert.rejects(saveConfiguration(input, filename), /--replace/);
  assert.deepEqual(await fs.readFile(filename), original);
  await saveConfiguration(input, filename, true);
  assert.equal((await readConfiguration(filename)).workspace, second);
});
test('missing runtime or workspace cannot replace a working connection', async () => {
  const filename = location(); await saveConfiguration(JSON.stringify(configuration()), filename);
  const original = await fs.readFile(filename);
  for (const field of ['runtime', 'workspace']) {
    const input = configuration();
    if (field === 'runtime') input.mcpServers.revision_request.command = path.join(scratch, 'missing-runtime');
    else input.mcpServers.revision_request.args[4] = pathToFileURL(path.join(scratch, 'missing-workspace')).href;
    await assert.rejects(saveConfiguration(JSON.stringify(input), filename, true), /unavailable/);
    assert.deepEqual(await fs.readFile(filename), original);
  }
});
test('setup accepts stdin and checks paths without launching the configured program', async () => {
  const filename = location(), marker = path.join(scratch, 'must-not-run.txt');
  const fakeAdapter = path.join(scratch, 'not-executed', 'rr-mcp.cjs');
  await fs.mkdir(path.dirname(fakeAdapter));
  await fs.writeFile(fakeAdapter, 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "executed");');
  const input = configuration(); input.mcpServers.revision_request.args[0] = fakeAdapter;
  const command = path.join(plugin, 'scripts', 'configure.cjs');
  const saved = await run(command, ['--stdin', '--config', filename], JSON.stringify(input));
  assert.equal(saved.code, 0, saved.stderr);
  const checked = await run(command, ['--check', '--config', filename]);
  assert.equal(checked.code, 0, checked.stderr);
  assert.match(checked.stdout, /does not verify a live/);
  await assert.rejects(fs.stat(marker), {code: 'ENOENT'});
});
test('an unconfigured launcher fails clearly without contaminating protocol stdout', async () => {
  const result = await run(path.join(plugin, 'scripts', 'launch-mcp.cjs'), ['--config', location()]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /not configured/);
});
test('copied plugin launcher carries real MCP protocol to only its configured workspace', async t => {
  const registry = path.join(scratch, 'live-registry');
  const workspaceUri = pathToFileURL(originalWorkspace).href;
  let decisions = 0, creates = 0;
  const bridge = await startMcpBridge({registryDir: registry,
    workspaces: () => [{uri: workspaceUri, name: 'Isolated plugin test'}],
    handler: async (method, args, uri) => {
      assert.equal(uri, workspaceUri);
      if (method === 'capabilities') return {allowAgentDecisions: false, workspaceUri: uri, ...CURRENT_COMPATIBILITY};
      if (method === 'list_requests') return {requests: [], workspaceUri: uri};
      if (method === 'read_target') return {path: args.path, content: 'x + x\n', hash: 'a'.repeat(64)};
      if (method === 'create_request') {creates++; return {requestId: 'test-request', status: 'pending'};}
      if (method === 'decide' || method === 'undo') {decisions++; throw new Error('Decision must not dispatch.');}
      throw new Error('Unexpected operation ' + method);
    }});
  t.after(() => bridge.dispose());
  const filename = location(); await saveConfiguration(JSON.stringify(configuration(originalWorkspace, registry)), filename);
  const installed = path.join(scratch, 'installed plugin with spaces');
  await fs.cp(path.join(plugin, 'scripts'), path.join(installed, 'scripts'), {recursive: true});
  for (const name of ['plugin.json', 'compatibility.json']) await fs.copyFile(path.join(plugin, name), path.join(installed, name));
  const transport = new StdioClientTransport({command: process.execPath,
    args: [path.join(installed, 'scripts', 'launch-mcp.cjs'), '--config', filename], stderr: 'pipe'});
  let stderr = ''; transport.stderr?.on('data', bytes => {stderr += bytes;});
  const client = new Client({name: 'revision-request-plugin-test', version: '1.0.0'});
  t.after(() => client.close());
  await client.connect(transport);
  const names = (await client.listTools()).tools.map(tool => tool.name);
  assert.ok(names.includes('rr_create_request'));
  assert.ok(!names.includes('rr_decide') && !names.includes('rr_undo'));
  const listed = await client.callTool({name: 'rr_list_requests', arguments: {}});
  assert.equal(listed.structuredContent.workspaceUri, workspaceUri);
  assert.equal((await client.callTool({name: 'rr_read_target', arguments: {path: 'source.txt'}})).structuredContent.hash, 'a'.repeat(64));
  const created = await client.callTool({name: 'rr_create_request', arguments: {
    path: 'source.txt', expectedHash: 'a'.repeat(64), clientRequestId: 'plugin-proposal',
    request: [{line: 1, before: 'x + x', after: 'x * x', reason: 'Multiply.'}],
  }});
  assert.equal(created.structuredContent.status, 'pending'); assert.equal(creates, 1);
  for (const name of ['rr_decide', 'rr_undo']) {
    const result = await client.callTool({name, arguments: {requestId: 'test-request', revision: 'a'.repeat(64), hunkId: 'change', decision: 'accepted'}});
    assert.equal(result.isError, true);
  }
  assert.equal(decisions, 0);
  bridge.dispose();
  const guide = await client.callTool({name: 'rr_get_format', arguments: {}});
  assert.equal(guide.isError, undefined);
  assert.ok(guide.structuredContent.guide.includes('before'));
  assert.equal(stderr, '', 'Successful protocol output must have no setup chatter.');
});

test('plugin release references and versions come from the canonical extension sources', async () => {
  assert.deepEqual((await syncPlugin({check: true})).changed, []);
  const normalize = text => text.replace(/\r\n?/g, '\n');
  const guide = normalize(await fs.readFile(path.join(root, 'docs/FORMAT.md'), 'utf8'));
  assert.equal(normalize(await fs.readFile(path.join(plugin, 'skills/revision-request/references/format.md'), 'utf8')), guide);
  assert.equal(normalize(await fs.readFile(path.join(plugin, 'skills/revision-request/references/schema.json'), 'utf8')),
    normalize(await fs.readFile(path.join(root, 'schemas/revision-request.schema.json'), 'utf8')));
  const meta = await readPluginMetadata();
  assert.equal(meta.version, require('../package.json').version);
  assert.equal(meta.formatGuideSha256, createHash('sha256').update(guide).digest('hex'));
  assert.deepEqual(meta.features, require('../compatibility.json').features);
  for (const name of ['plugin.json', '.codex-plugin/plugin.json']) {
    const doc = JSON.parse(await fs.readFile(path.join(plugin, name), 'utf8'));
    assert.equal(doc.version, meta.version);
    const presentation = doc.extensions?.['com.openai']?.interface ?? doc.interface;
    assert.ok(presentation.shortDescription.length <= 30);
  }
});

test('sync check detects version and guide drift without rewriting, then sync repairs it idempotently', async () => {
  const fixture = path.join(scratch, 'sync-fixture');
  const inputs = ['package.json', 'compatibility.json', 'docs/FORMAT.md', 'schemas/revision-request.schema.json',
    'plugin/plugin.json', 'plugin/.codex-plugin/plugin.json'];
  for (const name of inputs) {
    await fs.mkdir(path.dirname(path.join(fixture, name)), {recursive: true});
    await fs.copyFile(path.join(root, name), path.join(fixture, name));
  }
  await syncPlugin({root: fixture});
  const manifestPath = path.join(fixture, 'package.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  manifest.version = '0.1.99';
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const guidePath = path.join(fixture, 'docs/FORMAT.md');
  await fs.appendFile(guidePath, '\r\nUpdated canonical guide.\r\n');
  const pluginPath = path.join(fixture, 'plugin/plugin.json');
  const previousManifest = await fs.readFile(pluginPath);
  const previousGuide = await fs.readFile(path.join(fixture, 'plugin/skills/revision-request/references/format.md'));
  await assert.rejects(syncPlugin({root: fixture, check: true}), /out of sync.*plugin\/plugin.json.*format.md/);
  assert.deepEqual(await fs.readFile(pluginPath), previousManifest);
  assert.deepEqual(await fs.readFile(path.join(fixture, 'plugin/skills/revision-request/references/format.md')), previousGuide);
  const result = await syncPlugin({root: fixture});
  assert.equal(result.version, '0.1.99');
  assert.ok(result.changed.includes('plugin/compatibility.json'));
  assert.equal(JSON.parse(await fs.readFile(pluginPath, 'utf8')).version, '0.1.99');
  const expectedGuide = (await fs.readFile(guidePath, 'utf8')).replace(/\r\n?/g, '\n');
  assert.equal(await fs.readFile(path.join(fixture, 'plugin/skills/revision-request/references/format.md'), 'utf8'), expectedGuide);
  assert.equal(JSON.parse(await fs.readFile(path.join(fixture, 'plugin/compatibility.json'), 'utf8')).formatGuideSha256,
    createHash('sha256').update(expectedGuide).digest('hex'));
  assert.deepEqual((await syncPlugin({root: fixture})).changed, []);
  assert.deepEqual((await syncPlugin({root: fixture, check: true})).changed, []);
  await fs.writeFile(path.join(fixture, 'plugin/skills/revision-request/references/schema.json'), '{}\n');
  await assert.rejects(syncPlugin({root: fixture, check: true}), /schema.json/);
  await fs.writeFile(path.join(fixture, 'compatibility.json'), JSON.stringify({features: ['duplicate', 'duplicate']}));
  await assert.rejects(syncPlugin({root: fixture}), /unique/);
});

test('launcher forwards only its own metadata and diagnosis flag without changing connection settings', async () => {
  const installed = path.join(scratch, 'metadata plugin');
  await fs.cp(path.join(plugin, 'scripts'), path.join(installed, 'scripts'), {recursive: true});
  for (const name of ['plugin.json', 'compatibility.json']) await fs.copyFile(path.join(plugin, name), path.join(installed, name));
  const fakeAdapter = path.join(scratch, 'metadata-adapter', 'rr-mcp.cjs');
  await fs.mkdir(path.dirname(fakeAdapter));
  await fs.writeFile(fakeAdapter, 'process.stdout.write(JSON.stringify({args: process.argv.slice(2), metadata: process.env.RR_PLUGIN_METADATA ?? null, electron: process.env.ELECTRON_RUN_AS_NODE}));');
  const config = configuration(); config.mcpServers.revision_request.args[0] = fakeAdapter;
  const filename = location(); await saveConfiguration(JSON.stringify(config), filename);
  const previous = await fs.readFile(filename);
  const launcher = path.join(installed, 'scripts/launch-mcp.cjs');
  const env = {...process.env, RR_PLUGIN_METADATA: JSON.stringify({version: 'old inherited value'})};
  const result = await run(launcher, ['--config', filename, '--diagnose'], '', env);
  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.args, [...config.mcpServers.revision_request.args.slice(1), '--diagnose']);
  assert.deepEqual(JSON.parse(output.metadata), await readPluginMetadata(installed));
  assert.equal(output.electron, '1');
  assert.deepEqual(await fs.readFile(filename), previous);
  await fs.writeFile(path.join(installed, 'compatibility.json'), '{broken');
  assert.equal(await readPluginMetadata(installed), undefined);
  const legacy = await run(launcher, ['--config', filename], '', env);
  assert.equal(legacy.code, 0, legacy.stderr);
  assert.equal(JSON.parse(legacy.stdout).metadata, null, 'Incomplete packages must not reuse inherited plugin identity.');
  assert.deepEqual(await fs.readFile(filename), previous);
});

test('configuration parses repeated roots and keeps an optional instance pin last', async () => {
  const second = path.join(scratch, 'multiple # percent% 한글 workspace'); await fs.mkdir(second);
  const input = configuration(), entry = input.mcpServers.revision_request;
  const originalUri = entry.args[4], secondUri = pathToFileURL(second).href;
  entry.args.push('--workspace', secondUri, '--instance-id', '12345678-1234-1234-1234-123456789abc');
  const parsed = parseConfiguration(JSON.stringify(input));
  assert.deepEqual(parsed.args, entry.args);
  assert.equal(parsed.workspace, originalWorkspace);
  assert.deepEqual(parsed.workspaces, [originalWorkspace, second]);
  assert.deepEqual(parsed.workspaceUris, [originalUri, secondUri]);
  const filename = location(); await saveConfiguration(JSON.stringify(input), filename);
  assert.deepEqual((await readConfiguration(filename)).args, entry.args);
  entry.args.splice(5, 0, '--workspace', originalUri + '/');
  assert.deepEqual(parseConfiguration(JSON.stringify(input)).args, parsed.args, 'Canonical duplicate roots do not multiply scope.');
});

test('setup --add creates missing settings, appends two roots, and duplicate adds are byte-idempotent', async () => {
  const filename = location(), command = path.join(plugin, 'scripts/configure.cjs');
  const firstInput = JSON.stringify(configuration());
  const first = await run(command, ['--stdin', '--config', filename, '--add'], firstInput);
  assert.equal(first.code, 0, first.stderr);
  const added = [];
  for (const name of ['added workspace one', 'added workspace two']) {
    const directory = path.join(scratch, name); await fs.mkdir(directory); added.push(directory);
    const result = await run(command, ['--stdin', '--config', filename, '--add'], JSON.stringify(configuration(directory)));
    assert.equal(result.code, 0, result.stderr);
  }
  const parsed = await readConfiguration(filename);
  assert.deepEqual(parsed.workspaces, [originalWorkspace, ...added]);
  assert.deepEqual(parsed.args.slice(0, 5), configuration().mcpServers.revision_request.args);
  const before = await fs.readFile(filename);
  const duplicate = configuration();
  duplicate.mcpServers.revision_request.args[4] = duplicate.mcpServers.revision_request.args[4].replace('original', '%6friginal') + '/';
  await saveConfiguration(JSON.stringify(duplicate), filename, false, true);
  assert.deepEqual(await fs.readFile(filename), before);
  const checked = await run(command, ['--check', '--config', filename]);
  assert.equal(checked.code, 0, checked.stderr);
  assert.match(checked.stdout, /Workspaces \(3\)/);
  for (const uri of parsed.workspaceUris) assert.ok(checked.stdout.includes(uri));
  const help = await run(command, ['--help']); assert.match(help.stdout, /--add/); assert.match(help.stdout, /workspaceUri/);
  await saveConfiguration(JSON.stringify(configuration(added[0])), filename, true);
  assert.deepEqual((await readConfiguration(filename)).workspaces, [added[0]], '--replace replaces the entire set.');
});

test('adding rejects incompatible transports, instance pins and invalid roots without changing saved bytes', async () => {
  const filename = location(); await saveConfiguration(JSON.stringify(configuration()), filename);
  const previous = await fs.readFile(filename);
  const alternateRuntime = path.join(scratch, 'other-runtime'); await fs.writeFile(alternateRuntime, '');
  const alternateAdapter = path.join(scratch, 'alternate-adapter', 'rr-mcp.cjs');
  await fs.mkdir(path.dirname(alternateAdapter)); await fs.writeFile(alternateAdapter, '');
  const notDirectory = path.join(scratch, 'not-a-workspace'); await fs.writeFile(notDirectory, '');
  for (const mutate of [
    value => {value.command = alternateRuntime;},
    value => {value.args[0] = alternateAdapter;},
    value => {value.args[2] = path.join(scratch, 'different-registry');},
    value => {value.args.push('--instance-id', '12345678-1234-1234-1234-123456789abc');},
    value => {value.env.EXTRA = 'unsupported';},
    value => {value.args.push('--workspace', pathToFileURL(path.join(scratch, 'missing-added-root')).href);},
    value => {value.args.push('--workspace', pathToFileURL(notDirectory).href);},
  ]) {
    const input = configuration(); mutate(input.mcpServers.revision_request);
    await assert.rejects(saveConfiguration(JSON.stringify(input), filename, false, true));
    assert.deepEqual(await fs.readFile(filename), previous);
  }
  await assert.rejects(saveConfiguration(JSON.stringify(configuration()), filename, true, true), /cannot be combined/);
  assert.deepEqual(await fs.readFile(filename), previous);
  const command = path.join(plugin, 'scripts/configure.cjs');
  for (const args of [['--stdin', '--add', '--replace'], ['--check', '--add']]) {
    const result = await run(command, [...args, '--config', filename], JSON.stringify(configuration()));
    assert.equal(result.code, 1); assert.match(result.stderr, /cannot be combined/);
    assert.deepEqual(await fs.readFile(filename), previous);
  }
  const pinned = configuration(); pinned.mcpServers.revision_request.args.push('--instance-id', '12345678-1234-1234-1234-123456789abc');
  await saveConfiguration(JSON.stringify(pinned), filename, true);
  const pinnedBytes = await fs.readFile(filename);
  await assert.rejects(saveConfiguration(JSON.stringify(configuration()), filename, false, true), /instance pin/);
  assert.deepEqual(await fs.readFile(filename), pinnedBytes);
  const second = path.join(scratch, 'pinned added workspace'); await fs.mkdir(second);
  const secondPinned = configuration(second);
  secondPinned.mcpServers.revision_request.args.push('--instance-id', '12345678-1234-1234-1234-123456789abc');
  const merged = await saveConfiguration(JSON.stringify(secondPinned), filename, false, true);
  assert.deepEqual(merged.args.slice(-2), pinned.mcpServers.revision_request.args.slice(-2));
  assert.deepEqual(merged.workspaces, [originalWorkspace, second]);
});

test('configuration rejects URI hosts, malformed encoding, queries, fragments and invalid argument ordering', () => {
  for (const uri of [
    'file://remote-server/share', 'file://localhost/C:/workspace', 'file://user:pass@host/root',
    'file:///workspace?query=1', 'file:///workspace?', 'file:///workspace#fragment', 'file:///workspace#',
    'file:///broken%ZZ', 'file:///encoded%2Fslash', 'file:///encoded%00null',
    'file:///unescaped space', 'file:///back\\slash', ' file:///workspace',
  ]) {
    const input = configuration(); input.mcpServers.revision_request.args[4] = uri;
    assert.throws(() => parseConfiguration(JSON.stringify(input)), /local file URI/, uri);
  }
  for (const extra of [
    ['--workspace'], ['--instance-id', '12345678-1234-1234-1234-123456789abc', '--workspace', 'file:///root'],
    ['--workspace', '--instance-id'], ['--registry-dir', 'file:///root'], ['--instance-id', 'invalid'],
  ]) {
    const input = configuration(); input.mcpServers.revision_request.args.push(...extra);
    assert.throws(() => parseConfiguration(JSON.stringify(input)));
  }
  const empty = configuration(); empty.mcpServers.revision_request.args = empty.mcpServers.revision_request.args.slice(0, 3);
  assert.throws(() => parseConfiguration(JSON.stringify(empty)));
});

test('configuration caps distinct roots at sixteen including additions and preserves all existing roots', async () => {
  const directories = [originalWorkspace];
  for (let index = 1; index <= 16; index++) {
    const directory = path.join(scratch, 'bounded-root-' + index); await fs.mkdir(directory); directories.push(directory);
  }
  const input = configuration(), entry = input.mcpServers.revision_request;
  for (const directory of directories.slice(1, 16)) entry.args.push('--workspace', pathToFileURL(directory).href);
  const filename = location(); await saveConfiguration(JSON.stringify(input), filename);
  assert.equal((await readConfiguration(filename)).workspaces.length, 16);
  const previous = await fs.readFile(filename);
  await saveConfiguration(JSON.stringify(configuration()), filename, false, true);
  assert.deepEqual(await fs.readFile(filename), previous);
  await assert.rejects(saveConfiguration(JSON.stringify(configuration(directories[16])), filename, false, true), /16 distinct/);
  assert.deepEqual(await fs.readFile(filename), previous);
  entry.args.push('--workspace', pathToFileURL(directories[16]).href);
  assert.throws(() => parseConfiguration(JSON.stringify(input)), /16 distinct/);
});

test('concurrent setup additions serialize without losing either registered root', async () => {
  const filename = location(); await saveConfiguration(JSON.stringify(configuration()), filename);
  const directories = [path.join(scratch, 'concurrent one'), path.join(scratch, 'concurrent two')];
  await Promise.all(directories.map(directory => fs.mkdir(directory)));
  await Promise.all(directories.map(directory => saveConfiguration(JSON.stringify(configuration(directory)), filename, false, true)));
  const actual = (await readConfiguration(filename)).workspaces;
  assert.equal(actual[0], originalWorkspace);
  assert.deepEqual(new Set(actual), new Set([originalWorkspace, ...directories]));
  assert.deepEqual(await fs.readdir(path.dirname(filename)), ['mcp.json'], 'Completed saves leave neither staging files nor locks.');
});

test('launcher forwards every registered URI and optional instance pin verbatim for diagnosis', async () => {
  const fakeAdapter = path.join(scratch, 'multi-launch-adapter', 'rr-mcp.cjs');
  await fs.mkdir(path.dirname(fakeAdapter));
  await fs.writeFile(fakeAdapter, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  const second = path.join(scratch, 'launcher encoded # percent% space'); await fs.mkdir(second);
  const config = configuration(); config.mcpServers.revision_request.args[0] = fakeAdapter;
  config.mcpServers.revision_request.args.push('--workspace', pathToFileURL(second).href, '--instance-id', '12345678-1234-1234-1234-123456789abc');
  const filename = location(); await saveConfiguration(JSON.stringify(config), filename);
  const previous = await fs.readFile(filename);
  const result = await run(path.join(plugin, 'scripts/launch-mcp.cjs'), ['--config', filename, '--diagnose']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [...config.mcpServers.revision_request.args.slice(1), '--workspace-mode', 'explicit', '--diagnose']);
  assert.deepEqual(await fs.readFile(filename), previous);
});

test('multi-workspace launch refuses older adapters instead of silently selecting the last root', async () => {
  const fakeAdapter = path.join(scratch, 'legacy-adapter', 'rr-mcp.cjs');
  await fs.mkdir(path.dirname(fakeAdapter));
  await fs.writeFile(fakeAdapter, 'const {values} = require("node:util").parseArgs({options:{"registry-dir":{type:"string"}, workspace:{type:"string"}, "instance-id":{type:"string"}, diagnose:{type:"boolean"}},strict:true}); process.stdout.write(values.workspace);');
  const second = path.join(scratch, 'legacy guard second root'); await fs.mkdir(second);
  const input = configuration(); input.mcpServers.revision_request.args[0] = fakeAdapter;
  const filename = location(); await saveConfiguration(JSON.stringify(input), filename);
  const launcher = path.join(plugin, 'scripts/launch-mcp.cjs');
  const single = await run(launcher, ['--config', filename]);
  assert.equal(single.code, 0, single.stderr);
  assert.equal(single.stdout, input.mcpServers.revision_request.args[4]);
  input.mcpServers.revision_request.args.push('--workspace', pathToFileURL(second).href);
  await saveConfiguration(JSON.stringify(input), filename, true);
  for (const flags of [[], ['--diagnose']]) {
    const multi = await run(launcher, ['--config', filename, ...flags]);
    assert.notEqual(multi.code, 0); assert.equal(multi.stdout, '');
    assert.match(multi.stderr, /workspace-mode/);
  }
});

test('a missing registered directory does not prevent launch or registering another valid root', async () => {
  const fakeAdapter = path.join(scratch, 'unavailable-root-adapter', 'rr-mcp.cjs');
  await fs.mkdir(path.dirname(fakeAdapter));
  await fs.writeFile(fakeAdapter, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  const missing = path.join(scratch, 'root removed after setup'); await fs.mkdir(missing);
  const input = configuration(); input.mcpServers.revision_request.args[0] = fakeAdapter;
  input.mcpServers.revision_request.args.push('--workspace', pathToFileURL(missing).href);
  const filename = location(); await saveConfiguration(JSON.stringify(input), filename);
  await fs.rmdir(missing);
  await assert.rejects(readConfiguration(filename), /unavailable/, 'Explicit --check retains strict directory validation.');
  const launcher = path.join(plugin, 'scripts/launch-mcp.cjs');
  const launched = await run(launcher, ['--config', filename]);
  assert.equal(launched.code, 0, launched.stderr);
  assert.deepEqual(JSON.parse(launched.stdout), [...input.mcpServers.revision_request.args.slice(1), '--workspace-mode', 'explicit']);
  const third = path.join(scratch, 'added after old root disappeared'); await fs.mkdir(third);
  const addition = configuration(third); addition.mcpServers.revision_request.args[0] = fakeAdapter;
  const added = await saveConfiguration(JSON.stringify(addition), filename, false, true);
  assert.deepEqual(added.workspaces, [originalWorkspace, missing, third]);
  assert.deepEqual((await readConfiguration(filename, {allowUnavailableWorkspaces: true})).workspaces, added.workspaces);
});

test('remove targets only one registered URI and requires explicit disconnect for the final registration', async () => {
  const filename = location(), command = path.join(plugin, 'scripts/configure.cjs');
  const second = path.join(scratch, 'removable 한글 % #'); await fs.mkdir(second);
  const secondUri = pathToFileURL(second).href, firstUri = pathToFileURL(originalWorkspace).href;
  const input = configuration();
  const pin = ['--instance-id', '12345678-1234-1234-1234-123456789abc'];
  input.mcpServers.revision_request.args.push('--workspace', secondUri, ...pin);
  await saveConfiguration(JSON.stringify(input), filename);
  await fs.rmdir(second);
  const before = await fs.readFile(filename);
  for (const args of [['--remove', firstUri, '--disconnect'], ['--remove', firstUri, '--remove', secondUri],
    ['--remove', secondUri, '--stdin'], ['--remove', secondUri, '--replace'], ['--remove', secondUri, '--check'],
    ['--remove', pathToFileURL(scratch).href], ['--remove', 'relative/file'], ['--disconnect']]) {
    const result = await run(command, ['--config', filename, ...args]);
    assert.equal(result.code, 1);
    assert.deepEqual(await fs.readFile(filename), before);
  }
  const removed = await run(command, ['--config', filename, '--remove', secondUri + '/']);
  assert.equal(removed.code, 0, removed.stderr);
  assert.deepEqual((await readConfiguration(filename)).args, [...configuration().mcpServers.revision_request.args, ...pin]);
  const remaining = await fs.readFile(filename);
  const last = await run(command, ['--config', filename, '--remove', firstUri]);
  assert.equal(last.code, 1);
  assert.match(last.stderr, /--disconnect/);
  assert.deepEqual(await fs.readFile(filename), remaining);
  const disconnected = await run(command, ['--config', filename, '--remove', firstUri, '--disconnect']);
  assert.equal(disconnected.code, 0, disconnected.stderr);
  assert.deepEqual(await fs.readdir(path.dirname(filename)), []);
  assert.ok((await fs.stat(originalWorkspace)).isDirectory());
});

test('refresh-runtime repairs missing runtime and adapter paths, preserving offline roots, order and instance pin', async () => {
  const filename = location(), command = path.join(plugin, 'scripts/configure.cjs');
  const old = configuration(), previous = old.mcpServers.revision_request;
  previous.command = path.join(scratch, 'obsolete runtime');
  previous.args[0] = path.join(scratch, 'obsolete', 'rr-mcp.cjs');
  previous.args.push('--workspace', pathToFileURL(path.join(scratch, 'offline')).href, '--instance-id', '12345678-1234-1234-1234-123456789abc');
  await fs.mkdir(path.dirname(filename)); await fs.writeFile(filename, JSON.stringify(old));
  const before = await fs.readFile(filename);
  const changedPin = configuration();
  changedPin.mcpServers.revision_request.args.push('--instance-id', 'cccccccc-1234-1234-1234-123456789abc');
  for (const input of [configuration(scratch), changedPin, old]) {
    const result = await run(command, ['--config', filename, '--refresh-runtime', '--stdin'], JSON.stringify(input));
    assert.equal(result.code, 1);
    assert.deepEqual(await fs.readFile(filename), before);
  }
  const current = configuration(originalWorkspace, path.join(scratch, 'new registry'));
  const repaired = await run(command, ['--config', filename, '--refresh-runtime', '--stdin'], JSON.stringify(current));
  assert.equal(repaired.code, 0, repaired.stderr);
  const saved = await readConfiguration(filename, {allowUnavailableWorkspaces: true});
  assert.deepEqual(saved.args, [...current.mcpServers.revision_request.args.slice(0, 3), ...previous.args.slice(3)]);
  assert.equal(saved.command, process.execPath);
});

test('management rejects stale selections and avoids deleting unrelated configuration', async () => {
  const filename = location(), workspaceUri = pathToFileURL(originalWorkspace).href;
  await saveConfiguration(JSON.stringify(configuration()), filename);
  const {signature} = await configurationSnapshot(filename);
  await saveConfiguration(JSON.stringify(configuration(scratch)), filename, false, true);
  const after = await fs.readFile(filename);
  await assert.rejects(updateConfiguration(filename, {mode: 'remove', workspaceUri, expectedSignature: signature}), /changed while/);
  assert.deepEqual(await fs.readFile(filename), after);
  const shared = configuration(); shared.mcpServers.another = {command: 'not-used'};
  await fs.writeFile(filename, JSON.stringify(shared));
  await assert.rejects(updateConfiguration(filename, {mode: 'remove', workspaceUri, disconnect: true}), /additional settings/);
  assert.deepEqual(JSON.parse(await fs.readFile(filename, 'utf8')), shared);
});

test('Windows sharing retries recheck the original before replacing the registration file',
  {skip: process.platform !== 'win32'}, async t => {
    const filename = location(), input = JSON.stringify(configuration(scratch));
    await saveConfiguration(JSON.stringify(configuration()), filename);
    const rename = fs.rename;
    let busy = true, replaceOutside = false;
    t.mock.method(fs, 'rename', async (source, destination) => {
      if (destination !== filename || !busy) return rename(source, destination);
      busy = false;
      if (replaceOutside) await fs.writeFile(filename, 'externally edited');
      throw Object.assign(new Error('busy'), {code: 'EPERM'});
    });
    await saveConfiguration(input, filename, false, true);
    assert.deepEqual((await readConfiguration(filename)).workspaces, [originalWorkspace, scratch]);
    busy = true; replaceOutside = true;
    await assert.rejects(saveConfiguration(input, filename, true), /changed during setup/);
    assert.equal(await fs.readFile(filename, 'utf8'), 'externally edited');
  });

test('VS Code commands manage only the confirmed root and check compatibility without launching the plugin', async t => {
  const Module = require('node:module');
  const filename = location(), commands = new Map(), errors = [], diagnoses = [], confirmations = [], messages = [];
  const other = path.join(scratch, 'another workspace'); await fs.mkdir(other);
  const folders = [originalWorkspace, other].map(fsPath => ({uri: {fsPath, scheme: 'file', toString: () => pathToFileURL(fsPath).href}}));
  let selected = originalWorkspace, confirm = false, closeFolder = false;
  const vscode = {
    env: {}, workspace: {isTrusted: true, workspaceFolders: folders},
    commands: {registerCommand(id, handler) {commands.set(id, handler); return {dispose() {}};},
      async executeCommand(id, uri) {diagnoses.push([id, uri.fsPath]);}},
    window: {
      async showQuickPick(items) {return items.find(item => item.label === selected || item.value === 'refresh-runtime');},
      async showWarningMessage(message, options, button) {
        if (options?.modal) confirmations.push(options.detail);
        if (closeFolder) vscode.workspace.workspaceFolders = [];
        return confirm ? button : undefined;
      },
      showErrorMessage(message) {errors.push(message);}, showInformationMessage(message) {messages.push(message);}
    }
  };
  const load = Module._load;
  let register;
  try {
    Module._load = function(name, parent, main) {return name === 'vscode' ? vscode : load.call(this, name, parent, main);};
    register = require('../src/mcpManagement.ts').registerMcpManagement;
  } finally { Module._load = load; }
  const previous = process.env.REVISION_REQUEST_MCP_CONFIG;
  process.env.REVISION_REQUEST_MCP_CONFIG = filename;
  t.after(() => {
    if (previous === undefined) delete process.env.REVISION_REQUEST_MCP_CONFIG;
    else process.env.REVISION_REQUEST_MCP_CONFIG = previous;
  });
  register({subscriptions: []}, async uri => ({json: configuration(uri.fsPath)}));
  const invoke = id => commands.get('revisionRequest.' + id)();
  await invoke('connectToCodex');
  assert.equal((await configurationSnapshot(filename)).entry, undefined, 'Dismissed confirmation must not connect.');
  confirm = true;
  vscode.workspace.isTrusted = false; await invoke('connectToCodex');
  assert.match(errors.shift(), /trusted/);
  assert.equal((await configurationSnapshot(filename)).entry, undefined);
  vscode.workspace.isTrusted = true; closeFolder = true;
  await invoke('connectToCodex');
  assert.match(errors.shift(), /no longer open/);
  assert.equal((await configurationSnapshot(filename)).entry, undefined);
  closeFolder = false; vscode.workspace.workspaceFolders = folders;
  await invoke('connectToCodex');
  assert.deepEqual((await readConfiguration(filename)).workspaces, [originalWorkspace]);
  selected = other; await invoke('connectToCodex');
  assert.match(confirmations.at(-1), /multi-workspace support/);
  assert.deepEqual((await readConfiguration(filename)).workspaces, [originalWorkspace, other]);
  const before = await fs.readFile(filename);
  await invoke('checkMcpCompatibility');
  assert.deepEqual(diagnoses, [['revisionRequest.diagnoseMcp', other]]);
  assert.deepEqual(await fs.readFile(filename), before);
  await invoke('manageMcpWorkspaces');
  assert.deepEqual(await fs.readFile(filename), before);
  confirm = false; await invoke('removeMcpWorkspace');
  assert.deepEqual(await fs.readFile(filename), before);
  confirm = true; selected = originalWorkspace; await invoke('removeMcpWorkspace');
  assert.deepEqual((await readConfiguration(filename)).workspaces, [other]);
  selected = other; await invoke('removeMcpWorkspace');
  assert.equal((await configurationSnapshot(filename)).entry, undefined);
  assert.match(confirmations.at(-1), /last registration/);
  assert.ok(confirmations.every(detail => detail.includes(filename)));
  assert.deepEqual(errors, []);
});
