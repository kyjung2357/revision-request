import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {findLatexRoot} from './latexReviewPdf';

interface SourcePdfInput {
  workspaceRoot: string;
  targetPath: string;
  source: string;
  line: number;
  outDir?: string;
  jobname?: string;
  auxDir?: string;
}
interface SourcePdfResult {
  pdfPath: string;
  location?: {page: number; x: number; y: number; stalePhrase?: string};
  notice?: string;
}

function inside(root: string, file: string) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function regularFile(root: string, file: string): Promise<string | undefined> {
  if (!inside(root, file)) throw new Error('The original PDF and its SyncTeX files must be inside the workspace.');
  try {
    const actual = await fs.realpath(file);
    if (!inside(root, actual) || !(await fs.lstat(file)).isFile()) throw new Error('Expected a regular file inside the workspace.');
    return actual;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function outputPaths(input: SourcePdfInput, root: string) {
  const {dir, name, base} = path.parse(root);
  const doc = path.join(dir, name);
  const values: Record<string, string> = {
    DIR: dir, DIR_W32: dir, DOC: doc, DOC_W32: doc, DOC_EXT: root, DOC_EXT_W32: root,
    DOCFILE: name, DOCFILE_EXT: base, WORKSPACE_FOLDER: input.workspaceRoot,
    RELATIVE_DIR: path.relative(input.workspaceRoot, dir), RELATIVE_DOC: path.relative(input.workspaceRoot, doc)
  };
  const expand = (value: string) => value.replace(/%([A-Z_0-9]+)%/g, (token: string, key: string) => {
    if (!(key in values)) throw new Error('Unsupported LaTeX Workshop output placeholder: ' + token);
    return values[key];
  });
  const out = path.resolve(dir, expand(input.outDir || '%DIR%'));
  values.OUTDIR = values.OUTDIR_W32 = out;
  const job = expand(input.jobname || name);
  if (!job || /[\\/:\0\r\n]/.test(job) || /\.rr$/i.test(job)) throw new Error('Choose a local original PDF job name.');
  return {pdf: path.join(out, job + '.pdf'), auxiliary: () => path.resolve(dir, expand(input.auxDir || '%OUTDIR%'))};
}

// Never run a workspace-local executable, even when a relative PATH entry or
// a symbolic link would otherwise win the system command lookup.
async function synctexTool(workspace: string) {
  const windows = process.platform === 'win32';
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(dir) || inside(workspace, dir)) continue;
    try {
      const file = await fs.realpath(path.join(dir, windows ? 'synctex.exe' : 'synctex'));
      if (inside(workspace, file) || !(await fs.stat(file)).isFile()) continue;
      await fs.access(file, constants.X_OK);
      return file;
    } catch { /* No usable installation in this directory. */ }
  }
}

// After accepting earlier changes the saved line number can be ahead of
// the last build. Send only a short prose prefix, never TeX commands or comments.
function prosePrefix(input: SourcePdfInput): string {
  const line = input.source.split(/\r\n?|\n/, input.line)[input.line - 1] ?? '';
  const prose = line.slice(0, 512).replace(/\$[^$]+\$/g, ' ').split(/[\\%{}$]/, 1)[0];
  const words = prose.normalize('NFKC').match(/\p{L}{2,}/gu)?.slice(0, 5) ?? [];
  const prefix = words.join(' ');
  return words.length >= 4 && prefix.length >= 20 && prefix.length <= 100 ? prefix : '';
}

async function locateLine(input: SourcePdfInput, pdfPath: string, auxiliary: string): Promise<SourcePdfResult> {
  const {dir, name} = path.parse(pdfPath);
  // Some SyncTeX versions delete older duplicate records. Only query an
  // unambiguous, regular sidecar and never ask a viewer command to run.
  const records = new Set<string>();
  for (const folder of new Set([dir, auxiliary])) {
    for (const ext of ['.synctex.gz', '.synctex']) {
      const file = await regularFile(input.workspaceRoot, path.join(folder, name + ext));
      if (file) records.add(file);
    }
  }
  if (!records.size) return {pdfPath, notice: 'No SyncTeX data found. Compile the original with -synctex=1 to jump to this line.'};
  if (records.size !== 1) return {pdfPath, notice: 'Multiple SyncTeX files found. Opened the original PDF without a line jump.'};
  const tool = await synctexTool(input.workspaceRoot);
  if (!tool) return {pdfPath, notice: 'SyncTeX is unavailable on PATH. Opened the original PDF without a line jump.'};
  const args = ['view', '-i', input.line + ':0:' + input.targetPath, '-o', pdfPath];
  const recordDir = path.dirname([...records][0]);
  if (path.relative(dir, recordDir)) args.push('-d', recordDir);
  const {stdout} = await promisify(execFile)(tool, args, {
    cwd: path.dirname(tool), shell: false, windowsHide: true, timeout: 5000, killSignal: 'SIGKILL',
    maxBuffer: 256 * 1024, encoding: 'utf8'
  });
  const match = /^Page:\s*(\d+)\s+x:\s*([-+.\deE]+)\s+y:\s*([-+.\deE]+)\s*$/m.exec(stdout);
  if (match) {
    const [page, x, y] = match.slice(1).map(Number);
    if (Number.isSafeInteger(page) && page > 0 && Number.isFinite(x) && Number.isFinite(y)) {
      const [source, record] = await Promise.all([fs.stat(input.targetPath), fs.stat([...records][0])]);
      if (source.mtimeMs > record.mtimeMs) {
        return {pdfPath, location: {page, x, y, stalePhrase: prosePrefix(input)}};
      }
      return {pdfPath, location: {page, x, y}};
    }
  }
  return {pdfPath, notice: 'SyncTeX did not locate line ' + input.line + '. Opened the original PDF.'};
}

/** Resolve the already-built original without opening an editor or compiling the project. */
export async function locateSourcePdf(input: SourcePdfInput): Promise<SourcePdfResult> {
  const workspaceRoot = await fs.realpath(input.workspaceRoot);
  const targetPath = await fs.realpath(input.targetPath);
  if (!inside(workspaceRoot, targetPath) || !/\.(tex|ltx|latex)$/i.test(targetPath) || !(await fs.stat(targetPath)).isFile()) {
    throw new Error('Choose a LaTeX source inside the workspace.');
  }
  const normalized = {...input, workspaceRoot, targetPath};
  const root = await findLatexRoot({...normalized, workspaceOnly: true});
  const paths = outputPaths(normalized, root);
  const pdfPath = await regularFile(workspaceRoot, paths.pdf);
  if (!pdfPath) throw new Error('Original PDF not found: ' + paths.pdf + '. Compile the original document or check the LaTeX Workshop output settings.');
  const handle = await fs.open(pdfPath, 'r');
  try {
    const header = Buffer.alloc(1024);
    await handle.read(header, 0, header.length, 0);
    if (!header.includes('%PDF-')) throw new Error('The original output file is not a PDF.');
  } finally { await handle.close(); }
  if (!Number.isSafeInteger(input.line) || input.line < 1) return {pdfPath, notice: 'No original source line available.'};
  try { return await locateLine(normalized, pdfPath, paths.auxiliary()); }
  catch { return {pdfPath, notice: 'SyncTeX lookup failed. Opened the original PDF without a line jump.'}; }
}
