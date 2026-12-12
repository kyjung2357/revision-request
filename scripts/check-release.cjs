'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {buffer} = require('node:stream/consumers');
const {crc32} = require('node:zlib');
const {openPromise} = require('yauzl');
const {syncPlugin} = require('./sync-plugin.cjs');

// Compare the actual published bytes without extracting or running either archive.
async function verifyArchive(filename, expected) {
  const label = path.basename(filename);
  const archive = await openPromise(filename, {strictFileNames: true});
  const seen = new Set();
  for await (const entry of archive.eachEntry()) {
    const name = entry.fileName;
    const description = label + ' / ' + name;
    assert(!seen.has(name), 'Duplicate release file: ' + description);
    seen.add(name);
    assert(expected.has(name), 'Unexpected release file: ' + description);
    const content = await buffer(await archive.openReadStreamPromise(entry));
    assert.equal(crc32(content), entry.crc32, 'Invalid ZIP checksum: ' + description);
    const reference = expected.get(name);
    if (typeof reference === 'function') reference(content.toString('utf8'));
    else assert(content.equals(await fs.readFile(reference)), 'Release bytes differ from ' + reference + ' in ' + description);
  }
  const missing = [...expected.keys()].filter(name => !seen.has(name));
  assert(!missing.length, 'Missing release files in ' + label + ': ' + missing.join(', '));
  return seen.size;
}

async function includeDirectory(expected, directory, prefix, include = () => true) {
  for (const item of await fs.readdir(directory, {withFileTypes: true})) {
    const name = prefix + item.name;
    const source = path.join(directory, item.name);
    if (item.isDirectory()) await includeDirectory(expected, source, name + '/', include);
    else if (include(item.name)) {
      assert(item.isFile(), 'Release sources must be regular files: ' + source);
      expected.set(name, source);
    }
  }
}

async function checkRelease({root = path.resolve(__dirname, '..'), vsix, pluginZip} = {}) {
  // Check the owning package identity, feature list, normalized guide hash and
  // schema before comparing every plugin file, including hidden Codex files.
  await syncPlugin({root, check: true});
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const artifacts = path.join(root, '.codex-artifacts');
  const build = path.join(root, '.codex-build');
  const id = manifest.name + '-' + manifest.version;
  const pluginFiles = new Map();
  await includeDirectory(pluginFiles, path.join(root, 'plugin'), '');
  for (const name of ['plugin.json', '.codex-plugin/plugin.json', 'compatibility.json', 'mcp.json', '.mcp.json',
    'scripts/connection.cjs', 'scripts/configure.cjs', 'scripts/launch-mcp.cjs', 'skills/revision-request/SKILL.md',
    'skills/setup/SKILL.md', 'skills/revision-request/references/format.md', 'skills/revision-request/references/schema.json',
    'assets/logo.png', 'README.md', 'LICENSE']) {
    assert(pluginFiles.has(name), 'Missing plugin source: ' + name);
  }
  for (const name of ['mcp.json', '.mcp.json']) {
    const launcher = JSON.parse(await fs.readFile(pluginFiles.get(name), 'utf8')).mcpServers?.revision_request;
    assert.equal(launcher?.command, 'node', 'Missing plugin launcher in ' + name);
    assert.deepEqual(launcher.args, ['${PLUGIN_ROOT}/scripts/launch-mcp.cjs'], 'Unexpected launcher path in ' + name);
  }
  const extensionFiles = new Map();
  for (const name of ['extension.js', 'mcp-server.cjs', 'pdf-review-worker.cjs', 'review-highlight.js', 'notebook-markdown.js']) {
    extensionFiles.set('extension/dist/' + name, path.join(build, name));
  }
  await includeDirectory(extensionFiles, path.join(build, 'pdfjs'), 'extension/dist/pdfjs/');
  for (const name of ['docs', 'schemas', 'syntaxes']) {
    await includeDirectory(extensionFiles, path.join(root, name), 'extension/' + name + '/');
  }
  await includeDirectory(extensionFiles, path.join(root, 'media'), 'extension/media/', name => /\.(css|gif|js|png|svg|tex)$/.test(name));
  extensionFiles.set('extension/language-configuration.json', path.join(root, 'language-configuration.json'));
  extensionFiles.set('extension/LICENSE.txt', path.join(root, 'LICENSE'));
  extensionFiles.set('extension/THIRD_PARTY_NOTICES.txt', path.join(build, 'THIRD_PARTY_NOTICES.txt'));
  const dependencies = JSON.parse(await fs.readFile(path.join(build, 'bundled-dependencies.json'), 'utf8'));
  for (const pkg of dependencies.packages) {
    for (const bundle of pkg.bundles) bundle.file = bundle.file.replace(/^\.codex-build\//, 'dist/');
  }
  extensionFiles.set('extension/bundled-dependencies.json', text => assert.deepEqual(JSON.parse(text), dependencies));
  const {scripts, devDependencies, ...published} = manifest;
  published.main = './dist/extension.js';
  extensionFiles.set('extension/package.json', text => assert.deepEqual(JSON.parse(text), published, 'VSIX package.json differs from the release manifest.'));
  extensionFiles.set('extension.vsixmanifest', text => {
    const identity = text.match(/<Identity\s+([^>]+)>/)?.[1] ?? '';
    const attributes = Object.fromEntries([...identity.matchAll(/\b(\w+)="([^"]*)"/g)].map(([, key, value]) => [key, value]));
    assert.equal(attributes.Id, manifest.name, 'VSIX name mismatch');
    assert.equal(attributes.Version, manifest.version, 'VSIX version mismatch');
    assert.equal(attributes.Publisher, manifest.publisher, 'VSIX publisher mismatch');
  });
  // VSCE generates the content type declarations and rewrites Markdown links.
  extensionFiles.set('[Content_Types].xml', text => assert(text.includes('<Types '), 'Invalid VSIX content types.'));
  extensionFiles.set('extension/readme.md', text => assert(text.includes(manifest.displayName), 'Missing extension README heading.'));
  const vsixCount = await verifyArchive(vsix ?? path.join(artifacts, id + '.vsix'), extensionFiles);
  const pluginCount = await verifyArchive(pluginZip ?? path.join(artifacts, manifest.name + '-plugin-' + manifest.version + '.zip'), pluginFiles);
  console.log('Verified ' + id + ' (' + vsixCount + ' VSIX files, ' + pluginCount + ' plugin files).');
}
module.exports = {checkRelease};
if (require.main === module) checkRelease().catch(error => {console.error(error.message); process.exitCode = 1;});
