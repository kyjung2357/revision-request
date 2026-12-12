"use strict";
const fs = require('node:fs/promises');
const {parseArgs} = require('node:util');
const {MAX_CONFIG_BYTES, configurationPath, readConfiguration, updateConfiguration} = require('./connection.cjs');
async function readStdin() {
  const chunks = []; let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_CONFIG_BYTES) throw new Error('The connection JSON exceeds 64 KiB.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
function describeWorkspaces(entry) {
  return (entry.workspaceUris.length === 1 ? 'Workspace: ' : 'Workspaces (' + entry.workspaceUris.length + '):\n') + entry.workspaceUris.join('\n');
}
async function main() {
  const {values} = parseArgs({options: {
    from: {type: 'string'}, stdin: {type: 'boolean'}, config: {type: 'string'},
    remove: {type: 'string', multiple: true}, disconnect: {type: 'boolean'}, 'refresh-runtime': {type: 'boolean'},
    replace: {type: 'boolean'}, add: {type: 'boolean'}, check: {type: 'boolean'}, help: {type: 'boolean', short: 'h'},
  }, strict: true, allowPositionals: false});
  if (values.help) {
    process.stdout.write('Configure the Revision Request plugin from VS Code Generic JSON.\n\n' +
      'node configure.cjs --from <json-file> [--config <absolute-path>] [--add | --replace | --refresh-runtime]\n' +
      'node configure.cjs --stdin [--config <absolute-path>] [--add | --replace | --refresh-runtime]\n' +
      'node configure.cjs --remove <workspaceUri> [--disconnect] [--config <absolute-path>]\n' +
      'node configure.cjs --check [--config <absolute-path>]\n\n' +
      '--add registers up to 16 workspaces using the same runtime, adapter, registry, environment, and instance pin.\n' +
      '--remove drops one registration. The last removal requires --disconnect and deletes the saved plugin connection.\n' +
      '--refresh-runtime updates the runtime, adapter and registry paths from one registered root, keeping all registrations.\n' +
      '--replace explicitly replaces the entire saved connection and all its workspaces.\n' +
      'With multiple registered workspaces, MCP calls must name workspaceUri; no workspace is selected automatically.\n' +
      'Default: ~/.revision-request/mcp.json (or REVISION_REQUEST_MCP_CONFIG).\n' +
      'This saves connection settings only; it does not install the plugin or change AI client settings.\n');
    return;
  }
  const actions = ['add', 'replace', 'refresh-runtime', 'remove', 'check'].filter(name => values[name]);
  if (actions.length > 1) throw new Error('Configuration actions cannot be combined. Choose one of --add, --replace, --refresh-runtime, --remove or --check.');
  const mode = actions[0] ?? 'create';
  if (values.disconnect && !values.remove) throw new Error('--disconnect requires --remove <workspaceUri>.');
  const filename = configurationPath(values.config);
  if ((values.check || values.remove) && (values.from !== undefined || values.stdin)) throw new Error('--' + mode + ' cannot be combined with input.');
  if (values.remove) {
    if (values.remove.length !== 1) throw new Error('Remove exactly one workspace URI at a time.');
    const entry = await updateConfiguration(filename, {mode, workspaceUri: values.remove[0], disconnect: values.disconnect});
    process.stdout.write((entry ? 'Saved ' + filename + '\n' + describeWorkspaces(entry) : 'Removed the saved plugin connection.') +
      '\nRestart the plugin MCP server to end access through the previous configuration.\n');
    return;
  }
  if (values.check) {
    const entry = await readConfiguration(filename);
    process.stdout.write('Connection settings are valid.\n' + describeWorkspaces(entry) + '\nThis does not verify a live VS Code bridge for any workspace. Run launch-mcp.cjs --diagnose, or call rr_diagnose with workspaceUri after reconnecting.\n');
    return;
  }
  if (Boolean(values.from) === Boolean(values.stdin)) throw new Error('Provide exactly one of --from <json-file> or --stdin.');
  let text;
  if (values.from) {
    const info = await fs.stat(values.from);
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES) throw new Error('Use a regular Generic JSON file no larger than 64 KiB.');
    text = await fs.readFile(values.from, 'utf8');
  } else text = await readStdin();
  const entry = await updateConfiguration(filename, {mode, text});
  process.stdout.write('Saved ' + filename + '\n' + describeWorkspaces(entry) + '\nReconnect the plugin MCP server, then use rr_list_workspaces to verify registered workspace access.\n');
}
if (require.main === module) void main().catch(error => {process.stderr.write('Revision Request setup: ' + error.message + '\n'); process.exitCode = 1;});
