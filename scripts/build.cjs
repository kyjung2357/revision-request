const path = require('node:path');
const fs = require('node:fs/promises');
const { build } = require('esbuild');
const vm = require('node:vm');
const { isBuiltin } = require('node:module');
const { syncPlugin } = require('./sync-plugin.cjs');
const { writeThirdPartyNotices } = require('./third-party-notices.cjs');

async function buildAll() {
  const root = path.resolve(__dirname, '..');
  await syncPlugin({root});
  // jsonc-parser's UMD factory forwards require, which prevents bundling its
  // relative imports. Its ESM entry makes every parser dependency explicit.
  const jsoncEntry = path.join(path.dirname(require.resolve('jsonc-parser/package.json')), 'lib/esm/main.js');
  const common = { absWorkingDir: root, bundle: true, platform: 'node', format: 'cjs', logLevel: 'info',
    metafile: true, alias: {'jsonc-parser': jsoncEntry} };
  const results = await Promise.all([
    build({ ...common, entryPoints: [path.join(root, 'src/extension.ts')],
      outfile: path.join(root, '.codex-build/extension.js'), external: ['vscode'] }),
    build({ ...common, entryPoints: [path.join(root, 'src/mcpServer.ts')],
      outfile: path.join(root, '.codex-build/mcp-server.cjs'), loader: { '.md': 'text' } }),
    build({ ...common, entryPoints: [path.join(root, 'src/pdfReviewWorker.ts')],
      outfile: path.join(root, '.codex-build/pdf-review-worker.cjs') }),
    build({ ...common, platform: 'browser', format: 'iife', globalName: 'RRHighlight',
      entryPoints: [path.join(root, 'src/reviewHighlight.ts')],
      outfile: path.join(root, '.codex-build/review-highlight.js') }),
    build({ ...common, platform: 'browser', format: 'iife', globalName: 'rrNotebookMarkdown', minify: true,
      entryPoints: [path.join(root, 'src/notebookMarkdown.ts')],
      outfile: path.join(root, '.codex-build/notebook-markdown.js') }),
  ]);
  // Exercise the emitted entry point so forwarded/dynamic requires cannot pass
  // a source-only test and then prevent every command from registering.
  const entry = path.join(root, '.codex-build/extension.js');
  const extensionModule = {exports: {}};
  vm.runInNewContext(await fs.readFile(entry, 'utf8'), {
    module: extensionModule, exports: extensionModule.exports,
    __filename: entry, __dirname: path.dirname(entry),
    Buffer, process, console, TextDecoder, TextEncoder, setTimeout, clearTimeout, setInterval, clearInterval,
    require(id) {
      if (id === 'vscode') return {};
      if (isBuiltin(id)) return require(id);
      throw new Error('Unbundled extension runtime import: ' + id);
    },
  }, {filename: entry, timeout: 5000});
  if (typeof extensionModule.exports.activate !== 'function' || typeof extensionModule.exports.deactivate !== 'function') {
    throw new Error('The extension bundle must export activate and deactivate.');
  }
  // Ship the maintained PDF.js renderer locally; the webview never downloads code.
  const pdfRoot = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const pdfOut = path.join(root, '.codex-build', 'pdfjs');
  await fs.mkdir(pdfOut, {recursive:true});
  const assets = [['legacy/build/pdf.min.mjs','pdf.mjs'], ['legacy/build/pdf.worker.min.mjs','pdf.worker.mjs'],
    ['LICENSE','LICENSE'], ['cmaps','cmaps'], ['standard_fonts','standard_fonts'], ['wasm','wasm']];
  const staticOutputs = {};
  async function copyAsset(source, target) {
    const stat = await fs.stat(source);
    if (stat.isDirectory()) {
      await fs.mkdir(target,{recursive:true});
      for (const name of await fs.readdir(source)) await copyAsset(path.join(source,name),path.join(target,name));
    } else {
      await fs.copyFile(source,target);
      staticOutputs[path.relative(root,target)] = {inputs:{[path.relative(root,source)]:{bytesInOutput:stat.size}}};
    }
  }
  for (const [source,target] of assets) await copyAsset(path.join(pdfRoot,source),path.join(pdfOut,target));
  await writeThirdPartyNotices({ root, outDir: path.join(root, '.codex-build'),
    metafiles: [...results.map(result => result.metafile), {outputs:staticOutputs}] });
}
module.exports = { buildAll };
if (require.main === module) buildAll().catch(error => { console.error(error); process.exitCode = 1; });
