import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {readPortableReviewAnchors} from './portableReviewPdf';
import {adaptLatexReviewMarkup, deletedReviewDisplay, deletedReviewPassage, displayTailReplacement, isReviewInlineCommand, isReviewMathAtom, isReviewStatement, markReviewDeletion, separateReviewDisplays} from './latexReviewMarkup';
import {displayMathDelta, fractionArgumentDelta, inlineMathDelta, maxBlockLength} from './latexMathDelta';
import {neutralizeReviewInk, sourceOnlyChange} from './latexReviewRules';
import type {CompiledReviewPdf, LatexReviewPdfInput, PdfReviewAnchor, PdfReviewSourceEntry, PdfCompilationProgressReporter} from './pdfReviewTypes';

const MAX_TEXT = 5 * 1024 * 1024;
const MAX_FILES = 1000;
const MAX_PROJECT = 250 * 1024 * 1024;
const MAX_OUTPUT = 25 * 1024 * 1024;
const MAX_PDF = 50 * 1024 * 1024;
const idPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const inside = (base: string, value: string) => {const relative=path.relative(base,value);return relative===''||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative));};
const texPath = (value: string) => value.split(path.sep).join('/');
const withoutComments = (value: string) => value.replace(/(?<!\\)%[^\r\n]*/g,'');
const maskedText = (value: string) => value.replace(/[^\r\n]/g,' ');
function maskNonCode(value:string):string {
  return value.replace(/\\begin\s*\{(verbatim\*?|Verbatim|lstlisting|minted)\}[\s\S]*?\\end\s*\{\1\}/g,maskedText)
    .replace(/\\(?:verb\*?|lstinline)(?:\[[^\]]*\])?([^\w\s])[^\r\n]*?\1/g,maskedText)
    .replace(/(?<!\\)%[^\r\n]*/g,maskedText);
}
const hasDocument = (value: string) => /\\documentclass(?:\[[^\]]*\])?\s*\{/.test(maskNonCode(value));

// These math symbols take no optional argument. A following '[' can begin
// a half-open interval, which latexdiff otherwise scans for a matching ']'.
const intervalOperators = new Set(['in', 'notin', 'to', 'mapsto', 'rightarrow', 'longrightarrow',
  'subset', 'subseteq', 'supset', 'supseteq']);

// Look for [a,b) at the current level. A comma or closing parenthesis inside
// a function argument must not turn a closed interval into a half-open one.
// Bound the lookahead so malformed input cannot cause a long regex backtrack.
function halfOpenInterval(code: string, start: number): boolean {
  let depth = 0, comma = false;
  const limit = Math.min(code.length, start + 1024);
  for (let i = start + 1; i < limit; i++) {
    const c = code[i];
    if (c === '\\') {
      const escaped = code[++i];
      if (escaped === ')' || escaped === ']' || escaped === '\\') return false;
    } else if (c === '$' || c === '&') return false;
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (!depth) return comma && c === ')';
      depth--;
    } else if (!depth && c === ',') comma = true;
  }
  return false;
}

// Fine math markup can separate scripts from their braced arguments or close a
// change between the two arguments of a fraction. Remove their insignificant
// whitespace only inside marked math on the disposable comparison copies.
function normalizeMathForDiff(source: string): string {
  if (!/(?<!\\)[_^]\s+\{|\}\s+\{|\\[A-Za-z]+\[/.test(source)) return source;
  const tokens = /\\(?:begin|end)\s*\{(?:math|displaymath|equation|align(?:at)?|flalign|gather|multline|eqnarray)\*?\}|\\[()[\]]|\$\$?|\\RRpdf(anchor|end)\{[A-Za-z0-9_-]+\}|\\([td]?frac)[ \t]*(?:\r?\n[ \t]*)?\{|\\([A-Za-z]+)(?=\[)|\\[\s\S]|[_^][ \t]*(?:\r?\n[ \t]*)?(?=\{)|[{}]/g;
  const code = maskNonCode(source);
  const numeratorGroups: boolean[] = [];
  const beforeDenominator = /[ \t]*(?:\r?\n[ \t]*)?(?=\{)/y;
  let math = false, marked = false, copied = 0;
  const output: string[] = [];
  for (const token of code.matchAll(tokens)) {
    const value = token[0];
    if (token[1]) { marked = token[1] === 'anchor'; numeratorGroups.length = 0; }
    else if (token[3]) {
      const end = token.index! + value.length;
      if (!math || !intervalOperators.has(token[3]) || !halfOpenInterval(code, end)) continue;
      // TeX ignores whitespace after a control word. Protect unchanged math
      // too, since latexdiff tokenizes the entire document before matching.
      output.push(source.slice(copied, end), ' ');
      copied = end;
    }
    else if (value.startsWith('\\begin') || value === '\\(' || value === '\\[') math = true;
    else if (value.startsWith('\\end') || value === '\\)' || value === '\\]') math = false;
    else if (value.startsWith('$')) math = !math;
    else if (token[2] && ((math && marked) || numeratorGroups.length)) numeratorGroups.push(math && marked);
    else if (value === '{' && numeratorGroups.length) numeratorGroups.push(false);
    else if (value === '}' && numeratorGroups.pop()) {
      const end = token.index! + 1;
      beforeDenominator.lastIndex = end;
      // Consult the original text so comments and paragraph breaks stay intact.
      const gap = beforeDenominator.exec(source)?.[0];
      if (gap) {
        output.push(source.slice(copied, end));
        copied = end + gap.length;
      }
    }
    else if (math && marked && value.length > 1 && (value[0] === '_' || value[0] === '^') && source.startsWith(value, token.index)) {
      // The original must also contain only whitespace, since comments are masked.
      output.push(source.slice(copied, token.index! + 1));
      copied = token.index! + value.length;
    }
  }
  if (!output.length) return source;
  output.push(source.slice(copied));
  return output.join('');
}


// Defense in depth, not a TeX sandbox. Existing project macros are executable
// code, and can expose capabilities under arbitrary names. The host must ask
// for explicit trust in the proposed LaTeX before every local PDF build.
const restrictedProposalCommand = /\\(?:input|include|includeonly|subfile|import|subimport|includefrom|subincludefrom|inputfrom|subinputfrom|usepackage|RequirePackage|documentclass|LoadClass|bibliography|bibliographystyle|addbibresource|addglobalbib|addsectionbib|includegraphics|graphicspath|DeclareGraphicsExtensions|DeclareGraphicsRule|verbatiminput|VerbatimInput|lstinputlisting|inputminted|includepdf|externaldocument|openin|openout|closein|closeout|read|readline|write|immediate|directlua|latelua|luaexec|luadirect|luafunction|pdfextension|pdfvariable|pdffeedback|pdfobj|pdfrefobj|pdfannot|pdfstartlink|pdfoutline|pdfcatalog|pdfnames|pdfinfo|pdftrailer|pdfmdfivesum|pdffiledump|pdffilesize|pdffilemoddate|special|catcode|lccode|uccode|csname|endcsname|scantokens|expandafter|expanded|lowercase|uppercase|let|futurelet|def|gdef|edef|xdef|newcommand|renewcommand|providecommand|DeclareRobustCommand|newenvironment|renewenvironment|NewDocumentCommand|RenewDocumentCommand|ProvideDocumentCommand|DeclareDocumentCommand|NewDocumentEnvironment|RenewDocumentEnvironment|ExplSyntaxOn|makeatletter|everyjob|everyeof|everypar|everymath|everydisplay|output|shipout|loop|repeat|endlinechar|escapechar|newlinechar|chardef|mathchardef|countdef|dimendef|skipdef|toksdef)(?![A-Za-z])/;
function checkProposalCode(value:string):void {
  // Check the whole edited physical line, including unchanged command prefixes:
  // a compact fragment replacing "frac" with "input" must not bypass this.
  const code=withoutComments(value);
  if(code.includes('^^')||restrictedProposalCommand.test(code))throw new Error('PDF review cannot introduce file access, executable TeX primitives, or macro definitions. Review this change in the source preview.');
}

/** Read a regular file through one handle with a hard allocation bound. */
async function readBounded(file:string,maximum:number,description:string,signal?:AbortSignal):Promise<Buffer> {
  signal?.throwIfAborted();
  const handle=await fs.open(file,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW));
  try {
    const stat=await handle.stat();if(!stat.isFile()||stat.size>maximum)throw new Error(description+' exceeds the PDF review size limit or is not a regular file.');
    const chunks:Buffer[]=[];let total=0;
    while(true){signal?.throwIfAborted();const chunk=Buffer.allocUnsafe(Math.min(64*1024,maximum-total+1));const {bytesRead}=await handle.read(chunk,0,chunk.length,null);if(!bytesRead)break;total+=bytesRead;if(total>maximum)throw new Error(description+' exceeds the PDF review size limit.');chunks.push(chunk.subarray(0,bytesRead));}
    return Buffer.concat(chunks,total);
  } finally {await handle.close();}
}

/** Restrict native tools without changing the user's TeX installation/config. */
function toolEnvironment():NodeJS.ProcessEnv {
  const env:NodeJS.ProcessEnv={...process.env};
  for(const key of Object.keys(env))if(/^(?:PERL|LUA_INIT|LUA_PATH|LUA_CPATH|TEXINPUTS|BIBINPUTS|BSTINPUTS|TEXMFCNF|TEXMFOUTPUT|TEXFORMATS|TEXMFSCRIPTS)/i.test(key)||/^MIKTEX_.*(?:ALLOWUNSAFE|SHELLCOMMANDMODE|ENABLEINSTALLER)/i.test(key))delete env[key];
  Object.assign(env,{LC_ALL:'C',LANG:'C',openout_any:'p',openin_any:'p',shell_escape:'f',MIKTEX_ENABLE_INSTALLER:'0'});
  // MiKTeX resolves application-specific environment values before registry/INI
  // settings. Supply each supported engine tag as well as the general setting.
  // TeX Live 2026 no longer enforces openin_any: these are not OS confinement.
  for(const tag of ['','PDFLATEX_','PDFTEX_','LATEX_','TEX_','XELATEX_','XETEX_','LUALATEX_','LUATEX_','MIKTEX_','BIBTEX_']) {
    env['MIKTEX_'+tag+'CORE_ALLOWUNSAFEINPUTFILES']='false';
    env['MIKTEX_'+tag+'CORE_ALLOWUNSAFEOUTPUTFILES']='false';
    env['MIKTEX_'+tag+'CORE_SHELLCOMMANDMODE']='Forbidden';
  }
  return env;
}

function* literalLabels(text: string) {
  const token = /\\label(\[[\w.:-]+\])?\s*\{([\w.:-]+)\}|\\[\s\S]/g;
  for (const match of maskNonCode(text).matchAll(token)) {
    if (match[2] && text.startsWith(match[0], match.index)) {
      yield {at: match.index, command: match[0], type: match[1], key: match[2]};
    }
  }
}

// Keep \item, display openings and adjacent text outside the guards so
// latexdiff still sees the complete environment.
function labelRename(before: string, after: string) {
  function parts(text: string) {
    const [label, extra] = literalLabels(text);
    if (!label || extra) return;
    return {...label, prefix: text.slice(0, label.at), suffix: text.slice(label.at + label.command.length)};
  }
  const old = parts(before), next = parts(after);
  if (!old || !next || old.key === next.key || old.type !== next.type) return;
  const same = (a: string, b: string) => a === b || (!a.trim() && !b.trim());
  if (same(old.prefix, next.prefix) && same(old.suffix, next.suffix)) return {old, next};
}

/** Both snapshots contain the same stable boundaries, so a PDF control always refers to one .rr entry. */
export function prepareReviewSources(source: string, entries: PdfReviewSourceEntry[]): {before: string; after: string} {
  if (Buffer.byteLength(source,'utf8')>MAX_TEXT || source.includes('\0')) throw new Error('The LaTeX source exceeds the review size limit or contains NUL.');
  if (!entries.length || entries.length>10000) throw new Error('Choose at least one pending change for PDF review (maximum 10000).');
  const ids=new Set<string>();let position=0,before='',after='',proposedBytes=Buffer.byteLength(source,'utf8');
  const body=source.search(/\\begin\s*\{document\}/);
  for(const entry of entries) {
    if(!idPattern.test(entry.id)||ids.has(entry.id))throw new Error('PDF review needs unique stable change IDs.');ids.add(entry.id);
    if(!Number.isSafeInteger(entry.start)||!Number.isSafeInteger(entry.end)||entry.start<position||entry.end<entry.start||entry.end>source.length)throw new Error('PDF review changes overlap or share a physical source line.');
    if(source.slice(entry.start,entry.end)!==entry.before)throw new Error('The source no longer matches a PDF review change.');
    if(body>=0&&entry.start<body+'\\begin{document}'.length)throw new Error('Changes in the LaTeX preamble must be reviewed in the source preview.');
    if(!withoutComments(entry.before+entry.after).trim())throw new Error('Comment-only or whitespace-only changes must be reviewed in the source preview.');
    // Mark the physical line boundary, never the middle of a TeX command token.
    // The replacement itself remains the exact compact fragment from the .rr.
    const lineStart=entry.start===0?0:source.lastIndexOf('\n',entry.start-1)+1;
    const endsAtBoundary=entry.end===0||source[entry.end-1]==='\n';
    const newline=source.indexOf('\n',entry.end);
    const lineEnd=endsAtBoundary?entry.end:newline<0?source.length:newline+1;
    if(lineStart<position)throw new Error('PDF review entries on the same physical line must first be merged in the source preview.');
    if(/(?<!\\)%/.test(source.slice(lineStart,entry.start)))throw new Error('Comment-only changes must be reviewed in the source preview.');
    proposedBytes+=Buffer.byteLength(entry.after,'utf8')-Buffer.byteLength(entry.before,'utf8');if(proposedBytes>MAX_TEXT)throw new Error('The proposed LaTeX exceeds the PDF review size limit.');
    const fullBefore=source.slice(lineStart,lineEnd),fullAfter=source.slice(lineStart,entry.start)+entry.after+source.slice(entry.end,lineEnd);
    checkProposalCode(fullAfter);
    const visible=withoutComments(fullBefore+'\n'+fullAfter);
    if(/\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand|def|gdef|newenvironment|renewenvironment)\b/.test(visible))throw new Error('Macro definition changes must be reviewed in the source preview.');
    const sourceOnly = sourceOnlyChange(fullBefore, fullAfter);
    const rename = sourceOnly === 'Label' ? labelRename(fullBefore, fullAfter) : undefined;
    if (sourceOnly && !rename) throw new Error(sourceOnly + '-only changes must be reviewed in the source preview (change ' + (entry.index + 1) + ').');
    const head='\\RRpdfanchor{'+entry.id+'}',tail='\\RRpdfend{'+entry.id+'}';
    const prefix = source.slice(position,lineStart);
    before += prefix + (rename ? rename.old.prefix + head + rename.old.command + tail + rename.old.suffix : head + fullBefore + tail);
    after += prefix + (rename ? rename.next.prefix + head + rename.next.command + tail + rename.next.suffix : head + fullAfter + tail);
    position=lineEnd;
  }
  return {before:before+source.slice(position),after:after+source.slice(position)};
}

type BuildContext = {signal?: AbortSignal; report: PdfCompilationProgressReporter; onLog?: (text: string) => void};
const LOG_TAIL = 16 * 1024;
function logTail(text: string) {
  if (Buffer.byteLength(text) <= LOG_TAIL) return text.trimEnd();
  return '[earlier output omitted]\n' + Buffer.from(text.slice(-LOG_TAIL)).subarray(-LOG_TAIL).toString('utf8').trimEnd();
}

// A TeX log can be arbitrarily large. Read only the end of a regular file in
// the disposable output directory, never a symlink or a hard-linked input.
async function logCompilerFailure(cwd: string, onLog: (text: string) => void) {
  try {
    const file = path.join(cwd, 'review.log');
    const info = await fs.lstat(file);
    if (!info.isFile() || info.nlink !== 1 || !info.size) return;
    const handle = await fs.open(file, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== info.dev || stat.ino !== info.ino) return;
      const buffer = Buffer.alloc(Math.min(LOG_TAIL, stat.size));
      const {bytesRead} = await handle.read(buffer, 0, buffer.length, stat.size - buffer.length);
      onLog('[review.log]' + (stat.size > LOG_TAIL ? ' [earlier output omitted]' : '') + '\n' + buffer.toString('utf8', 0, bytesRead).trimEnd());
    } finally { await handle.close(); }
  } catch { /* A missing or unreadable log must not obscure the compiler error. */ }
}

async function run(command:string,args:string[],cwd:string,build:BuildContext,timeout=120000,env=toolEnvironment()):Promise<{stdout:string;stderr:string}> {
  const {signal, onLog} = build;
  signal?.throwIfAborted();
  const tool = path.basename(command);
  // Do not log snapshot paths or the comparison's stdout, which is a complete manuscript.
  const comparison = /^latexdiff(?:-fast)?(?:\.exe)?$/i.test(tool);
  const title = [tool, ...args.filter(arg => arg === '--version' || arg.startsWith('--math-markup='))].join(' ');
  const started = Date.now();
  onLog?.('[' + title + '] Started');
  signal?.throwIfAborted();
  return new Promise<{stdout:string;stderr:string}>((resolve,reject)=>{
    const child=spawn(command,args,{cwd,windowsHide:true,shell:false,detached:process.platform!=='win32',env,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='',size=0,settled=false,stopping:Error|undefined;
    const finish=(error?:Error)=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (onLog) {
        const status = signal?.aborted ? 'Cancelled' : stopping?.message ??
          (child.exitCode !== null ? 'Exit ' + child.exitCode : child.signalCode ?? error?.message ?? 'Finished');
        onLog('[' + title + '] ' + status + ' after ' + ((Date.now()-started)/1000).toFixed(2) + ' s');
        if (!comparison && stdout) onLog('[stdout]\n' + logTail(stdout));
        if (stderr) onLog('[stderr]\n' + logTail(stderr));
      }
      if (signal?.aborted) reject(signal.reason);
      else if (error) reject(error);
      else resolve({stdout,stderr});
    };
    const stop=(error:Error)=>{
      if(stopping||settled)return;stopping=error;
      if(!child.pid){finish(error);return;}
      try {
        if(process.platform==='win32'){
          // Use Windows' own utility, never a similarly named workspace file.
          const killer=spawn(path.join(process.env.SystemRoot||'C:/Windows','System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{windowsHide:true,shell:false,stdio:'ignore'});
          killer.on('error',()=>{child.kill();});
          killer.on('close',code=>{if(code!==0)child.kill();});
        } else process.kill(-child.pid,'SIGKILL');
      }catch{child.kill();}
      // Resolve only on child close, after handles/pipes are closed, so the
      // caller cannot remove the snapshot while its compiler is still alive.
    };
    const timer=setTimeout(()=>stop(new Error(tool+' timed out after '+(timeout/1000)+' seconds while building the review PDF.')),timeout);
    // Like a timeout, cancellation must stop the whole process tree (including
    // Perl/diff) and wait for close before the snapshot can be removed.
    const abort=()=>stop(new Error('PDF generation cancelled.'));
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort',abort,{once:true});
    for(const [stream,name] of [[child.stdout,'stdout'],[child.stderr,'stderr']] as const)stream?.on('data',(chunk:Buffer)=>{if(stopping)return;size+=chunk.length;if(size>MAX_OUTPUT){stop(new Error(tool+' produced too much output.'));return;}if(name==='stdout')stdout+=chunk.toString('utf8');else stderr+=chunk.toString('utf8');});
    let processError: Error | undefined;
    child.on('error', error => {
      processError = new Error((error as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'PDF review requires '+tool+' on PATH. Install a LaTeX distribution with latexdiff.'
        : tool+': '+error.message);
    });
    child.on('close', code => {
      if (stopping || processError) return finish(stopping ?? processError);
      if (code === 0) return finish();
      const lines = (comparison ? stderr : stdout+'\n'+stderr).split(/\r?\n/);
      const useful = lines.filter(line=>/^!|Error|error|Undefined|Missing|Fatal|not found|\.tex:\d+/.test(line));
      const detail = logTail((useful.length ? useful.slice(-8) : lines.slice(-10)).join('\n')).trim();
      finish(new Error(tool+' could not build the review PDF. '+(detail || 'Exit '+(code ?? child.signalCode))));
    });
  }).catch(async error => {
    if (onLog && !signal?.aborted && args.includes('review.tex')) await logCompilerFailure(cwd, onLog);
    throw error;
  });
}
async function exists(file:string){try{return (await fs.stat(file)).isFile();}catch{return false;}}
async function resolveLiteral(raw:string,from:string,rootDir:string,extensions:string[],graphicDirs:string[],signal?:AbortSignal):Promise<string|undefined>{
  if(!raw||/[\\#{}\0]/.test(raw.replace(/\\/g,process.platform==='win32'?'/':'\\'))||raw.startsWith('|'))return undefined;
  const roots=path.isAbsolute(raw)?['']:[rootDir,path.dirname(from),...graphicDirs];
  for(const base of roots){const stem=path.resolve(base,raw);for(const extension of ['',...extensions]){signal?.throwIfAborted();const item=stem+extension;if(await exists(item))return fs.realpath(item);}}
  return undefined;
}
interface Reference {start:number;end:number;target:string;kind:'text'|'asset'}
async function references(source:string,from:string,rootDir:string,graphicDirs:string[],signal?:AbortSignal):Promise<Reference[]> {
  const result:Reference[]=[];
  const clean=maskNonCode(source);
  for(const match of clean.matchAll(/\\graphicspath\s*\{((?:\s*\{[^}]*\})+)\s*\}/g))for(const item of match[1]!.matchAll(/\{([^}]*)\}/g))graphicDirs.push(path.resolve(rootDir,item[1]!));
  const pattern=/\\(input|include|subfile|includegraphics|bibliography|addbibresource|bibliographystyle|usepackage|RequirePackage|documentclass)(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g;
  for(const match of clean.matchAll(pattern)) {
    const command=match[1]!,raw=match[2]!,start=match.index!+match[0].lastIndexOf('{')+1;
    const extensions=command==='includegraphics'?['.pdf','.png','.jpg','.jpeg','.eps']:command==='bibliography'||command==='addbibresource'?['.bib']:command==='bibliographystyle'?['.bst']:command==='documentclass'?['.cls']:command==='usepackage'||command==='RequirePackage'?['.sty']:['.tex'];
    const items=(command==='bibliography'||command==='usepackage'||command==='RequirePackage')?raw.split(','):[raw];let cursor=0;
    for(const value of items){const trimmed=value.trim(),offset=value.indexOf(trimmed);const target=await resolveLiteral(trimmed,from,rootDir,extensions,graphicDirs,signal);if(target)result.push({start:start+cursor+offset,end:start+cursor+offset+trimmed.length,target,kind:/\.(tex|txt)$/i.test(target)?'text':'asset'});cursor+=value.length+1;}
  }
  // \input filename (without braces), used by older manuscripts.
  for(const match of clean.matchAll(/\\input[ \t]+([^\s{}%]+)/g)){const raw=match[1]!,target=await resolveLiteral(raw,from,rootDir,['.tex'],[],signal);if(target)result.push({start:match.index!+match[0].lastIndexOf(raw),end:match.index!+match[0].length,target,kind:'text'});}
  return result;
}

export async function findLatexRoot(input:Pick<LatexReviewPdfInput,'workspaceRoot'|'targetPath'|'source'> & {workspaceOnly?:boolean},signal?:AbortSignal):Promise<string>{
  signal?.throwIfAborted();
  const directive=input.source.split(/\r?\n/).slice(0,30).map(line=>/^\s*%\s*!TEX\s+root\s*=\s*(.+?)\s*$/i.exec(line)).find(Boolean);
  // A subfiles document can have both its own document class and an explicit parent for preview.
  if((!input.workspaceOnly || !directive) && hasDocument(input.source))return input.targetPath;
  if(directive){const candidate=path.resolve(path.dirname(input.targetPath),directive[1]!.replace(/^"(.*)"$/, '$1'));if(!inside(input.workspaceRoot,candidate)||!(await exists(candidate)))throw new Error('The LaTeX root directive must point to an existing file inside this workspace.');const resolved=await fs.realpath(candidate);if(!inside(input.workspaceRoot,resolved))throw new Error('The LaTeX root directive must not escape the workspace through a symbolic link.');return resolved;}
  const candidates:string[]=[];let dir=path.dirname(input.targetPath);
  while(inside(input.workspaceRoot,dir)){
    for(const item of await fs.readdir(dir,{withFileTypes:true})){if(!item.isFile()||!/\.(tex|ltx|latex)$/i.test(item.name))continue;const candidate=path.join(dir,item.name);if(candidate===input.targetPath)continue;const value=(await readBounded(candidate,MAX_TEXT,'LaTeX root',signal)).toString('utf8');if(hasDocument(value))candidates.push(candidate);if(candidates.length>MAX_FILES)throw new Error('The LaTeX project exceeds the PDF review dependency limit.');}
    if(dir===input.workspaceRoot)break;dir=path.dirname(dir);
  }
  const matches:string[]=[];
  for(const candidate of candidates){const queue=[candidate],seen=new Set<string>();while(queue.length&&seen.size<MAX_FILES){const file=queue.shift()!;if(seen.has(file))continue;seen.add(file);if(file===input.targetPath){matches.push(candidate);break;}const value=(await readBounded(file,MAX_TEXT,'LaTeX dependency',signal)).toString('utf8');for(const ref of await references(value,file,path.dirname(candidate),[],signal))if(ref.kind==='text'&&(!input.workspaceOnly||inside(input.workspaceRoot,ref.target)))queue.push(ref.target);}}
  if(matches.length!==1)throw new Error('Choose one LaTeX root with a % !TEX root = ... directive before generating this subfile review.');
  return matches[0]!;
}

async function readEpsConversion(file:string,eps:Buffer,maximum:number,signal?:AbortSignal):Promise<{file:string;bytes:Buffer}> {
  const converted=file.replace(/\.eps$/i,'-eps-converted-to.pdf');
  const hint='EPS figure "'+path.basename(file)+'" needs a current "'+path.basename(converted)+'". Compile the original document to convert the figure, then generate the review PDF again.';
  let epsStat, pdfStat;
  try { [epsStat,pdfStat]=await Promise.all([fs.stat(file),fs.lstat(converted)]); }
  catch(error) {if((error as NodeJS.ErrnoException).code==='ENOENT')throw new Error(hint);throw error;}
  if(!pdfStat.isFile()||pdfStat.isSymbolicLink())throw new Error('The EPS conversion must be a regular, non-symbolic-link PDF: '+path.basename(converted));
  if(pdfStat.mtimeMs<epsStat.mtimeMs)throw new Error(hint);
  const bytes=await readBounded(converted,Math.min(MAX_PDF,maximum),'EPS conversion PDF',signal);
  if(bytes.subarray(0,5).toString('ascii')!=='%PDF-')throw new Error('Invalid EPS conversion PDF. '+hint);
  // An image editor may save while the two snapshots are prepared. Do not pair
  // a PDF with EPS bytes from a different revision or a partially written PDF.
  const [currentEps,currentPdfStat]=await Promise.all([readBounded(file,eps.length,'EPS figure',signal),fs.lstat(converted)]);
  if(!currentEps.equals(eps)||currentPdfStat.isSymbolicLink()||!currentPdfStat.isFile()||
      currentPdfStat.dev!==pdfStat.dev||currentPdfStat.ino!==pdfStat.ino||currentPdfStat.size!==pdfStat.size||
      currentPdfStat.mtimeMs!==pdfStat.mtimeMs||currentPdfStat.ctimeMs!==pdfStat.ctimeMs) {
    throw new Error('The EPS figure or its conversion changed while preparing the review. Try again after saving.');
  }
  return {file:converted,bytes};
}

async function makeSnapshot(root:string,input:LatexReviewPdfInput,source:string,snapshot:string,assets:string,frozenInputs:Map<string,Buffer>,epsConversions:Map<string,Buffer>,signal?:AbortSignal,allowedInputs?:ReadonlySet<string>):Promise<string>{
  const queue=[root],done=new Map<string,string>(),graphicDirs:string[]=[];let total=0;
  const assetPath=(file:string)=>path.join(assets,createHash('sha256').update(file).digest('hex').slice(0,16),path.basename(file).replace(/\.eps$/i,'-eps-converted-to.pdf'));
  const localPath=(file:string)=>path.join(snapshot,inside(input.workspaceRoot,file)?path.relative(input.workspaceRoot,file):path.join('_external',createHash('sha256').update(file).digest('hex').slice(0,16),path.basename(file)));
  while(queue.length){signal?.throwIfAborted();const file=queue.shift()!;if(done.has(file))continue;if(allowedInputs&&!allowedInputs.has(file))throw new Error('The proposed LaTeX introduces a dependency outside the original project snapshot. Review this change in the source preview.');if(done.size+epsConversions.size>=MAX_FILES)throw new Error('The LaTeX project exceeds the PDF review dependency limit.');
    // Share exact dependency bytes across both sides, even if the user edits a
    // root, macro, or asset while the disposable snapshots are being prepared.
    let raw:Buffer;
    if(file===input.targetPath)raw=Buffer.from(source,'utf8');
    else {
      const frozen=frozenInputs.get(file);
      if(frozen)raw=frozen;
      else {
        raw=await readBounded(file,Math.min(/\.(tex|ltx|latex|sty|cls|txt)$/i.test(file)?MAX_TEXT:MAX_PROJECT,MAX_PROJECT-total),'LaTeX dependency',signal);frozenInputs.set(file,raw);
      }
    }
    total+=raw.length;if(total>MAX_PROJECT)throw new Error('The LaTeX project exceeds the PDF review size limit.');
    const textFile=/\.(tex|ltx|latex|sty|cls|txt)$/i.test(file);let content=raw;
    const destination=textFile?localPath(file):assetPath(file);done.set(file,destination);
    if(/\.eps$/i.test(file)) {
      // TeX runs with shell escape disabled. Reuse only a fresh conversion from
      // the trusted original; never execute PostScript or enable shell escape.
      let pdf=epsConversions.get(file);
      if(!pdf) {
        if(done.size+epsConversions.size>=MAX_FILES)throw new Error('The LaTeX project exceeds the PDF review dependency limit.');
        const converted=await readEpsConversion(file,raw,MAX_PROJECT-total,signal);
        const key=await fs.realpath(converted.file),previous=frozenInputs.get(key);
        if(previous&&!previous.equals(converted.bytes))throw new Error('The EPS conversion changed after it was copied for this review. Try again after saving.');
        pdf=converted.bytes;epsConversions.set(file,pdf);frozenInputs.set(key,pdf);
      }
      total+=pdf.length;if(total>MAX_PROJECT)throw new Error('The LaTeX project exceeds the PDF review size limit.');
      content=pdf;
    }
    if(textFile){let text=raw.toString('utf8');const refs=await references(text,file,path.dirname(root),graphicDirs,signal);for(const ref of refs.sort((a,b)=>b.start-a.start)){if(allowedInputs&&!allowedInputs.has(ref.target))throw new Error('The proposed LaTeX introduces a dependency outside the original project snapshot. Review this change in the source preview.');queue.push(ref.target);const target=/\.(tex|ltx|latex|sty|cls|txt)$/i.test(ref.target)?localPath(ref.target):assetPath(ref.target);let replacement=texPath(path.relative(/\.(tex|ltx|latex|txt)$/i.test(ref.target)&&!/\.(sty|cls)$/i.test(file)?path.dirname(localPath(root)):path.dirname(assets),target));if(/\.(sty|cls|bst)$/i.test(ref.target))replacement=replacement.replace(/\.(sty|cls|bst)$/i,'');text=text.slice(0,ref.start)+replacement+text.slice(ref.end);}
      // --flatten also tokenizes TeX files outside the edited target.
      if (file !== input.targetPath && /\.(tex|ltx|latex)$/i.test(file)) text = normalizeMathForDiff(text);
      content=Buffer.from(text,'utf8');
    }
    await fs.mkdir(path.dirname(destination),{recursive:true});await fs.writeFile(destination,content,{signal});
  }
  if(!done.has(input.targetPath))throw new Error('The selected LaTeX root does not include the request target.');
  return done.get(root)!;
}

/** Read stable destinations, not text matching or approximate line heights. */
export async function readReviewAnchors(bytes:Uint8Array,ids:string[],signal?:AbortSignal):Promise<PdfReviewAnchor[]> {
  return readPortableReviewAnchors(bytes,ids,signal);
}

function misplacedReviewBoundary(body: string, entries: PdfReviewSourceEntry[]): PdfReviewSourceEntry | undefined {
  const markers = body.matchAll(/\\RRpdf(anchor|end)(?![A-Za-z])(?:\{([A-Za-z0-9_-]{1,100})\})?/g);
  for (const entry of entries) {
    for (const kind of ['anchor', 'end']) {
      const marker = markers.next().value;
      if (!marker || marker[1] !== kind || marker[2] !== entry.id) return entry;
    }
  }
  return markers.next().done ? undefined : entries[entries.length - 1];
}

// Keep line-based anchors out of the mandatory arguments TeX is about to
// scan. Match both braced groups before moving anything. Only known math
// commands participate, so a following ordinary group is never assumed to
// be an argument. Comments and verbatim are masked at their original offsets.
interface MathArgument {body: string; remaining?: number}

function positionMathMarkers(source: string) {
  const code = maskNonCode(source);
  const token = /\\([td]?frac|[td]?binom|overset|underset|stackrel)(?![A-Za-z@])|\\[\s\S]|[{}]/g;
  const open = /\s*(?:(\\RRpdfend\{[\w-]+\})\s*)?(?:(\\RRpdfanchor\{[\w-]+\})\s*)?\{/dy;
  type Group = {start: number; gap: RegExpExecArray; previous?: {start: number; gap: RegExpExecArray; close: number}};
  const stack: (Group | undefined)[] = [];
  const edits: {start: number; end: number; text: string}[] = [];
  const args = new Map<string, MathArgument>();

  function place(gap: RegExpExecArray, first: boolean) {
    const [, tail = '', head = ''] = gap;
    if (!tail && !head) return;
    const start = gap.index, end = start + gap[0].length;
    // Slice the actual whitespace and comments, never the masked text.
    let between = source.slice(start, end);
    for (const span of [gap.indices![2], gap.indices![1]]) {
      if (span) between = between.slice(0, span[0] - start) + between.slice(span[1] - start);
    }
    if (first) edits.push({start, end, text: between + tail + head});
    else edits.push({start: start - 1, end, text: tail + '}' + between + head});
  }

  let match: RegExpExecArray | null;
  while ((match = token.exec(code))) {
    if (match[0] === '{') { stack.push(undefined); continue; }
    const arg = match[0] === '}' ? stack.pop() : undefined;
    if (arg?.previous) {
      const {previous: first, start, gap} = arg;
      place(first.gap, true);
      place(gap, false);
      if (first.close - first.start <= maxBlockLength) {
        const body = source.slice(first.start, first.close);
        if (first.gap[2]) args.set(first.gap[2], {body});
        // Marker relocation preserves the length of the complete call.
        if (gap[1]) args.set(gap[1], {body, remaining: match.index + 1 - first.close - gap[1].length});
      }
      if (gap[2] && match.index - start <= maxBlockLength) args.set(gap[2], {body: source.slice(start, match.index)});
    } else if (match[1] || arg) {
      open.lastIndex = token.lastIndex;
      const gap = open.exec(code);
      if (!gap) continue;
      token.lastIndex = open.lastIndex;
      stack.push({start: token.lastIndex, gap, previous: arg && {...arg, close: match.index}});
    }
  }
  const parts: string[] = [];
  let copied = 0;
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    parts.push(source.slice(copied, edit.start), edit.text);
    copied = edit.end;
  }
  return {text: parts.join('') + source.slice(copied), args};
}

// Switching fraction styles changes the entire call. A second proposal
// can own the denominator. Retain its anchor only in the added copy, and
// require both guards to survive before restoring either part.
function fractionCall(source: string, context: string, arg: MathArgument, tail: ComparisonToken, adjacent?: ComparisonToken) {
  const command = /\\[dt]?frac\s*\{$/.exec(context)?.[0];
  if (!command || !arg.remaining || arg.remaining + arg.body.length > maxBlockLength) return;
  const start = tail.at - arg.body.length - command.length;
  const end = tail.at + tail.original.length + arg.remaining;
  const rest = source.slice(tail.at + tail.original.length, end);
  const anchor = /^\}\s*\{(\\RRpdfanchor\{[\w-]+\})/.exec(rest)?.[1];
  if (anchor && (adjacent?.original !== anchor || adjacent.at !== end - rest.length + rest.indexOf(anchor))) return;
  const call = command + arg.body + (anchor ? rest.replace(anchor, '') : rest);
  if (!isReviewMathAtom(call) || restrictedProposalCommand.test(call) || call.includes('^^')) return;
  return {command, call, anchor, start, end};
}

// A single line can change both a prefix and the numerator, or span
// two different fractions. Guard only the complete argument adjacent to
// each marker. The rest of the line still needs its own comparison.
function guardMathArguments(before: string, after: string, left: ComparisonToken[], right: ComparisonToken[],
  oldArgs: Map<string, MathArgument>, newArgs: Map<string, MathArgument>) {
  for (let i = 0; i < left.length; i++) {
    const a = left[i]!, b = right[i]!, marker = a.original;
    const from = oldArgs.get(marker), to = newArgs.get(marker);
    if (!from || !to || a.rendered !== undefined) continue;
    const old = from.body, next = to.body;
    const head = marker.startsWith('\\RRpdfanchor');
    // A wrapped inline expression may put a delimiter between the two
    // markers. Its position is independent of the physical line boundary.
    const step = head ? 1 : -1;
    let other = i + step;
    while (left[other]?.inline) other += step;
    const end = left[other], otherEnd = right[other];
    if (!end || !otherEnd || end.entry !== a.entry) continue;
    function outside(source: string, t: ComparisonToken, neighbor: ComparisonToken, body: string) {
      const start = head ? t.at + marker.length : t.at - body.length;
      const stop = start + body.length;
      if (!source.startsWith(body, start)) return;
      if (head && stop <= neighbor.at) return source.slice(stop, neighbor.at);
      if (!head && start >= neighbor.at + neighbor.original.length) return source.slice(neighbor.at + neighbor.original.length, start);
    }
    const context = outside(before, a, end, old), proposed = outside(after, b, otherEnd, next);
    if (context === undefined || proposed === undefined) continue;
    if (!head && context !== proposed) {
      const prev = fractionCall(before, context, from, a, left[i + 1]);
      const curr = fractionCall(after, proposed, to, b, right[i + 1]);
      if (prev && curr && prev.command !== curr.command && prev.anchor === curr.anchor) {
        const adjacent = prev.anchor !== undefined;
        a.at = prev.start;
        b.at = curr.start;
        a.original = before.slice(a.at, adjacent ? left[i + 1]!.at : prev.end);
        b.original = after.slice(b.at, adjacent ? right[i + 1]!.at : curr.end);
        const deleted = '\\RRdelmath{' + prev.call + '}\\,';
        if (adjacent) {
          const c = left[i + 1]!, d = right[i + 1]!;
          c.original = before.slice(c.at, prev.end);
          d.original = after.slice(d.at, curr.end);
          a.rendered = deleted + '\\RRadd{' + b.original;
          c.rendered = d.original + '}';
        } else {
          a.rendered = deleted + '\\RRadd{' + curr.call + '}' + marker;
        }
        continue;
      }
    }
    if (old === next) continue;
    if ([old, next].some(part => part.length > maxBlockLength || restrictedProposalCommand.test(part) || part.includes('^^'))) continue;
    let delta = fractionArgumentDelta(old, next);
    if (delta === undefined && isReviewMathAtom(old) && isReviewMathAtom(next)) {
      delta = '\\RRdelmath{' + old + '}\\,\\RRadd{' + next + '}';
    }
    if (delta === undefined) continue;
    if (!head) { a.at -= old.length; b.at -= next.length; }
    a.original = before.slice(a.at, a.at + old.length + marker.length);
    b.original = after.slice(b.at, b.at + next.length + marker.length);
    a.rendered = head ? marker + delta : delta + marker;
    // When only the argument changed, restore both markers next to it.
    // Both guards still have to survive latexdiff in their original order.
    if (context === proposed && end.rendered === undefined) {
      a.rendered = head ? a.rendered + end.original : end.original + a.rendered;
      end.rendered = '';
    }
  }
}

interface ComparisonToken {at: number; original: string; marked: string; entry: number; rendered?: string; displayEnd?: string; inline?: 'open' | 'close'}

// latexdiff may align a repeated phrase across a neighboring equation, treating
// destinations as changed text. Give each boundary two extra, unique matching
// tokens in the disposable copies. Only exact, ordered matches may be removed.
function comparisonTokens(source: string, entryCount: number): ComparisonToken[] {
  const tokens: ComparisonToken[] = [];
  let inline: {at: number; delimiter: string; first: number} | undefined;
  let count = 0;
  let display: {name: string; start: number} | undefined;
  const syntax = /\\RRpdf(anchor|end)\{([A-Za-z0-9_-]+)\}|\\(begin|end)\s*\{(equation\*?|displaymath)\}|\\[\s\S]|\$\$?/g;
  for (const match of maskNonCode(source).matchAll(syntax)) {
    const original = match[0], at = match.index!;
    if (match[1]) {
      if (count >= entryCount * 2) throw new Error('The source contains conflicting PDF review boundaries.');
      const key = match[1];
      const marked = original + '\\RRpdfguard{' + key + '0' + match[2] + '}\\RRpdfguard{' + key + '1' + match[2] + '}';
      tokens.push({at, original, marked, entry: Math.floor(count++ / 2)});
    } else if (match[3] === 'begin' || original === '\\[') {
      display = {name: match[4] ?? '[]', start: at + original.length};
    } else if (match[3] === 'end' || original === '\\]') {
      const last = tokens.at(-1);
      if (display && display.name === (match[4] ?? '[]') && last && last.at >= display.start &&
          last.original.startsWith('\\RRpdfend{') && !source.slice(last.at + last.original.length, at).trim()) {
        last.displayEnd = display.name;
      }
      display = undefined;
    } else if (!inline && (original === '$' || original === '\\(')) {
      inline = {at, delimiter: original, first: tokens.length};
    } else if (inline && original === (inline.delimiter === '$' ? '$' : '\\)')) {
      // Inline math is one opaque word to latexdiff. If it crosses a boundary,
      // diff it like a display, restoring its original delimiters before TeX.
      if (tokens.length > inline.first) {
        const entry = tokens[inline.first]!.entry;
        tokens.push({at: inline.at, original: inline.delimiter, marked: '\\begin{equation*}\\RRpdfguard{open' + count + '}', entry, inline: 'open'},
          {at, original, marked: '\\RRpdfguard{close' + count + '}\\end{equation*}', entry, inline: 'close'});
      }
      inline = undefined;
    }
  }
  return tokens.sort((a, b) => a.at - b.at);
}

function labelCounts(source: string) {
  const result = new Map<string, number>();
  for (const {key} of literalLabels(source)) result.set(key, (result.get(key) ?? 0) + 1);
  return result;
}

// Isolate one deleted definition from one live definition, whether the
// label moved (1 -> 1) or the proposal removes a duplicate (2 -> 1).
// Multiple deleted targets are ambiguous. Keep them subject to validation.
function deletedLabelNames(before: string, after: string, deleted: string) {
  const old = labelCounts(before), current = labelCounts(after), names = new Map<string, string>();
  for (const [name, removed] of labelCounts(deleted)) {
    const count = old.get(name);
    if (removed !== 1 || (count !== 1 && count !== 2) || current.get(name) !== 1) continue;
    const replacement = 'rrdeleted:' + name;
    if (!old.has(replacement) && !current.has(replacement)) {
      names.set(name, replacement);
    }
  }
  return names;
}

function* referenceKeys(source: string) {
  const references = /\\(?:[cC]ref|ref|eqref|pageref|[aA]utoref|[vV]ref|labelcref|labelcpageref)\*?\s*\{([\w.,: \t\r\n-]+)\}|\\[\s\S]/g;
  for (const match of maskNonCode(source).matchAll(references)) {
    for (const key of match[1]?.split(',') ?? []) yield key.trim();
  }
}

// A removed standalone equation normally loses its number. Keep a private
// target only when both the definition and all its references disappear.
function retiredEquationKeys(before: string, after: string) {
  const old = labelCounts(before), current = labelCounts(after);
  const keys = new Set(referenceKeys(before));
  for (const name of referenceKeys(after)) keys.delete(name);
  for (const name of keys) {
    if (old.get(name) !== 1 || current.has(name) || old.has('rrdeleted:' + name) || current.has('rrdeleted:' + name)) keys.delete(name);
  }
  return keys;
}

interface LabelRename {oldKey: string; newKey: string}

// A deleted reference can still use a retired key. An old key reused in
// the proposal must retain its own number, including chains and swaps.
function reviewLabelAliases(before: string, after: string, changes: Map<number, LabelRename>) {
  const aliases = new Map<string, string>(), stale = new Set<string>();
  if (changes.size) {
    const old = labelCounts(before), current = labelCounts(after);
    for (const {oldKey, newKey} of changes.values()) {
      if (old.get(oldKey) === 1 && !current.has(oldKey) && current.get(newKey) === 1) aliases.set(oldKey, newKey);
    }
    // Warn about surviving references in the proposal, independently of
    // the review-only aliases used to print them in the comparison.
    for (const key of referenceKeys(after)) if (aliases.has(key)) stale.add(key);
  }
  return {
    preamble: [...aliases].map(([oldKey, newKey]) => '\\RRpdfalias{' + oldKey + '}{' + newKey + '}\n').join(''),
    stale: [...stale],
  };
}

// Matching shared phrases across a new theorem and a separately deleted one
// can swallow the boundary between them. Likewise an equation and an alignment
// have incompatible cells. Compare guarded destinations as one token in both cases.
// Both must survive verbatim before the original block can be restored.
function isolateBlocks(before: string, after: string, left: ComparisonToken[], right: ComparisonToken[],
  labelEntries: Map<number, LabelRename>) {
  const first: ComparisonToken[] = [], second: ComparisonToken[] = [];
  const deletions: string[] = [];
  const numbered = new Map<string, string>();
  let retired: Set<string> | undefined;
  for (let i = 0; i < left.length; i++) {
    const a = left[i]!, b = right[i]!, end = left[i + 1], otherEnd = right[i + 1];
    const block = a.original.startsWith('\\RRpdfanchor{') && end?.original.startsWith('\\RRpdfend{');
    // Coarse mode replaces a changed equation wholesale, duplicating any
    // destination inside it. If a boundary cuts off just one changed command,
    // guard that command with its two neighbors and keep the shared math once.
    const edge = (a.original.startsWith('\\RRpdfanchor{') && end?.inline === 'close') ||
      (a.inline === 'open' && end?.original.startsWith('\\RRpdfend{'));
    if ((block || edge) && end && otherEnd && a.rendered === undefined && end.rendered === undefined) {
      const old = before.slice(a.at + a.original.length, end.at);
      const next = after.slice(b.at + b.original.length, otherEnd.at);
      const safe = ![old, next].some(part => restrictedProposalCommand.test(part) || part.includes('^^'));
      const statement = block && (!old || !next) && isReviewStatement(old || next);
      // Compare isolated math before passing the surrounding prose to latexdiff.
      // A removed numbered display needs its delimiters, but not its live label.
      let content: string | undefined;
      let privateNumber = false;
      const rename = safe && block && old.startsWith('\\label') ? labelRename(old, next) : undefined;
      if (rename && rename.old.command === old && rename.next.command === next) {
        content = next;
        labelEntries.set(a.entry, {oldKey: rename.old.key, newKey: rename.next.key});
      }
      if (safe && block && old && content === undefined) {
        content = !next.trim() ? deletedReviewDisplay(old)
          : displayMathDelta(old, next) ?? inlineMathDelta(old, next);
        if (content === undefined && end.displayEnd && end.displayEnd === otherEnd.displayEnd) {
          content = displayTailReplacement(old, next);
        }
        const passage = !next.trim() && content === undefined ? deletedReviewPassage(old) : undefined;
        if (passage && !passage.numbered) {
          content = markReviewDeletion(passage.body);
          deletions.push(passage.body);
        }
        if (passage?.numbered || (content && !next.trim() && /^\s*\\begin\{equation\}/.test(old) &&
            !/\\(?:tag|nonumber|notag)\b|\\begin\{cases\}/.test(old))) {
          const [label, extra] = literalLabels(old);
          if (label && !extra && (retired ??= retiredEquationKeys(before, after)).has(label.key)) {
            numbered.set(label.key, 'rrdeleted:' + label.key);
            content = markReviewDeletion(passage?.body ?? old);
            privateNumber = true;
          }
        }
      }
      if (safe && content === undefined && (statement ||
          (edge && old.trim() !== next.trim() && isReviewInlineCommand(old) && isReviewInlineCommand(next)) ||
          (block && old && next && separateReviewDisplays(old, next)))) {
        content = (old ? markReviewDeletion(old) : '') + (next ? '\\RRadd{' + next + '}' : '');
        if (old) deletions.push(old);
      }
      if (content !== undefined) {
        // A theorem can break to the next page after a vertical destination.
        // Queue the anchor on its first paragraph, including its heading.
        const anchor = statement ? '\\par\\RRpdfwithtext{' + a.original + '}' : a.original;
        let rendered = anchor + content + end.original;
        if (privateNumber) rendered = '\\RRpdfdeletedequation{' + rendered + '}';
        const marked = a.marked + end.marked;
        first.push({...a, original: a.original + old + end.original, marked, rendered});
        second.push({...b, original: b.original + next + otherEnd.original, marked});
        i++;
        continue;
      }
    }
    first.push(a);
    second.push(b);
  }
  const labels = deletions.length ? deletedLabelNames(before, after, deletions.join('\n')) : new Map<string, string>();
  for (const [key, name] of numbered) labels.set(key, name);
  // Otherwise latexdiff can consume a following TeX group as another argument
  // of the last guard, even when the group spans many other review entries.
  // The separator is part of the exact token checked by restoreComparison.
  const group = /\s*[\[{]/y;
  function followedByGroup(source: string, token: ComparisonToken) {
    group.lastIndex = token.at + token.original.length;
    return group.test(source);
  }
  for (let i = 0; i < first.length; i++) {
    const a = first[i]!, b = second[i]!;
    if (a.marked.endsWith('\\end{equation*}') || !(followedByGroup(before, a) || followedByGroup(after, b))) continue;
    a.marked += '.';
    b.marked += '.';
  }
  return [first, second, labels.size ? labels : undefined] as const;
}

// A large braced paragraph can make latexdiff spend minutes matching a
// single unchanged argument. Only isolate complete, standalone body groups.
// Keep dependencies visible to the snapshot builder and to --flatten.
function largeContextGroups(source: string) {
  const minimum = 8 * 1024;
  const groups: {at: number; original: string; boundary: number}[] = [];
  if (source.length < minimum) return groups;
  const code = maskNonCode(source);
  const document = /\\begin\s*\{document\}/.exec(code);
  const start = document ? document.index + document[0].length : 0;
  let depth = 0, at = -1, boundary = 0;
  const syntax = /\\RRpdf(?:anchor|end)\{[\w-]+\}|\\[\s\S]|[{}]/g;
  syntax.lastIndex = start;
  for (const match of code.matchAll(syntax)) {
    const token = match[0];
    if (token.startsWith('\\RRpdf')) {
      boundary++;
      at = -1;
    } else if (token === '{') {
      if (depth++ === 0 && boundary % 2 === 0) at = match.index;
    } else if (token === '}' && depth > 0 && --depth === 0 && at >= 0) {
      const end = match.index + 1;
      if (end - at < minimum || !standaloneGroup(source, at, end)) continue;
      const original = source.slice(at, end);
      if (original.includes('\\RRpdf') || original.includes('^^') || restrictedProposalCommand.test(original) ||
          /\\(?:begin|end)\s*\{document\}/.test(original)) continue;
      groups.push({at, original, boundary});
    }
  }
  return groups;
}

function standaloneGroup(source: string, at: number, end: number) {
  const line = source.lastIndexOf('\n', at - 1) + 1;
  // Require a paragraph break before the group so it cannot be the next
  // argument of a command on the preceding line.
  return /^[ \t]*$/.test(source.slice(line, at)) &&
    (!line || /^(?:\\RRpdfend\{[\w-]+\})?[ \t\r]*$/.test(source.slice(source.lastIndexOf('\n', line - 2) + 1, line - 1))) &&
    /^[ \t]*(?:\r?\n|$)/.test(source.slice(end));
}

function markComparison(source: string, tokens: ComparisonToken[]): string {
  if (!tokens.length) return source;
  const parts: string[] = [];
  let start = 0;
  for (const token of tokens) {
    if (token.at < start) throw new Error('The LaTeX comparison contains overlapping review boundaries.');
    parts.push(source.slice(start, token.at), token.marked);
    start = token.at + token.original.length;
  }
  return parts.join('') + source.slice(start);
}

function restoreComparison(body: string, tokens: ComparisonToken[]): {text: string; invalid?: number} {
  if (!tokens.length) return {text: body};
  const active = maskNonCode(body);
  const parts: string[] = [];
  let start = 0;
  for (const token of tokens) {
    const at = body.indexOf('\\RRpdfguard', start) - token.marked.indexOf('\\RRpdfguard');
    if (at < start || !active.startsWith(token.marked, at)) return {text: body, invalid: token.entry};
    // Never expand a shared paragraph inside a deletion, insertion or other macro.
    if (token.marked.startsWith('\\RRpdfguard{context') &&
        (!/^[ \t]*$/.test(body.slice(body.lastIndexOf('\n', at - 1) + 1, at)) ||
         !/^[ \t]*(?:\r?\n|$)/.test(body.slice(at + token.marked.length)))) return {text: body, invalid: token.entry};
    parts.push(body.slice(start, at), token.rendered ?? token.original);
    start = at + token.marked.length;
  }
  if (body.includes('\\RRpdfguard', start)) return {text: body, invalid: tokens.at(-1)!.entry};
  return {text: parts.join('') + body.slice(start)};
}

/** Prepare only the disposable comparison copies. Validate the generated text
 * before adapting the markup or passing it to any TeX engine. */
export function prepareLatexdiffComparison(marked: {before: string; after: string}, entries: PdfReviewSourceEntry[]) {
  const prepare = (source: string) => normalizeMathForDiff(neutralizeReviewInk(source, maskNonCode(source)));
  const {text: before, args: oldArgs} = positionMathMarkers(prepare(marked.before));
  const {text: after, args: newArgs} = positionMathMarkers(prepare(marked.after));
  // Compact request fragments may omit delimiters on the same physical line.
  const hasMath = /\$|\\[()\[\]]|\\begin\s*\{(?:equation|align|gather|multline|displaymath|math|eqnarray|flalign)/;
  const groups = largeContextGroups(before);
  const protect = groups.length || oldArgs.size || newArgs.size || hasMath.test(before) || hasMath.test(after) || /\\RRpdfanchor\{[\w-]+\}\\label\b/.test(before) ||
    entries.some(entry => [entry.before, entry.after].some(side => /^\s*(?:\\begin\s*\{|[\[{])/.test(side)));
  const left = protect ? comparisonTokens(before, entries.length) : [];
  const right = protect ? comparisonTokens(after, entries.length) : [];
  // Only reinterpret delimiters around the same boundaries on both sides.
  const matched = left.length === right.length && left.every((token, i) =>
    token.original === right[i]!.original && token.marked === right[i]!.marked);
  const labelEntries = new Map<number, LabelRename>();
  if (matched) guardMathArguments(before, after, left, right, oldArgs, newArgs);
  const [from, to, labels] = matched ? isolateBlocks(before, after, left, right, labelEntries) : [[], [], undefined];
  // Pair by occurrence and by review boundary, including repeated passages.
  // Reuse the ordered guard checks for loss, duplication and commented tokens.
  if (matched && groups.length) {
    const other = largeContextGroups(after);
    if (groups.length === other.length) {
      for (const [i, a] of groups.entries()) {
        const b = other[i]!;
        if (a.boundary !== b.boundary || a.original !== b.original) continue;
        const marked = '\\RRpdfguard{context' + i + '}';
        const entry = Math.min(a.boundary / 2, entries.length - 1);
        from.push({at: a.at, original: a.original, marked, entry});
        to.push({at: b.at, original: b.original, marked, entry});
      }
      from.sort((a, b) => a.at - b.at);
      to.sort((a, b) => a.at - b.at);
    }
  }
  return {
    labelEntries,
    aliases: reviewLabelAliases(before, after, labelEntries),
    before: markComparison(before, from),
    after: markComparison(after, to),
    restore(body: string) {
      const {text, invalid} = restoreComparison(body, from);
      const code = maskNonCode(text);
      const misplaced = misplacedReviewBoundary(code, entries) ??
        (invalid === undefined ? undefined : entries[invalid] ?? entries[0]);
      return {text, code, misplaced, labels};
    },
  };
}
type RestoreComparison = ReturnType<typeof prepareLatexdiffComparison>['restore'];

function attachReviewAnchors(tex: string, code: string): string {
  // Destinations and label writes alone do not cause TeX to ship a page.
  // Give a document containing only labels a page for its review controls.
  if (code.includes('\\label') && !code.replace(/\\(?:begin|end)\s*\{document\}|\\RRpdf(?:anchor|end)\{[\w-]+\}|\\label(?:\[[\w.:-]+\])?\s*\{[\w.:-]+\}/g, '').trim()) {
    return tex.replace(/\\begin\s*\{document\}/, '$&\\null');
  }
  // A destination just before a display lands on the preceding line of prose.
  // Keep the validated boundary in place, but emit its destination at the
  // beginning of the first math row, including inside a deleted display.
  const anchor = /\\RRpdfanchor\{[A-Za-z0-9_-]+\}/g;
  const display = /\s*(?:\\DIF(?:add|del)begin\s*)?(?:\\(?:RRadd|RRdelblock|DIFadd)\{\s*)?\\begin\s*\{(?:equation\*?|align\*?|multline\*?|gather\*?|displaymath)\}/y;
  const prose = /[ \t]*(?:\\DIF(?:add|del)begin[ \t]*)?(?:\\(?:DIF(?:add|del)|RRdelblock)\{\s*)?\p{L}{2}/uy;
  const pieces: string[] = [];
  let start = 0;
  for (const match of code.matchAll(anchor)) {
    const end = match.index + match[0].length;
    display.lastIndex = prose.lastIndex = end;
    if (display.test(code)) {
      pieces.push(tex.slice(start, match.index), '\\RRpdfwithdisplay{' + match[0] + '}',
        tex.slice(end, display.lastIndex), '\\RRpdfplacedestination ');
      start = display.lastIndex;
    } else if (prose.test(code)) {
      pieces.push(tex.slice(start, match.index), '\\RRpdfwithtext{' + match[0] + '}');
      start = end;
    }
  }
  return pieces.join('') + tex.slice(start);
}

// Fine markup can close \DIFadd or \DIFdel after a numerator and leave the
// denominator outside. Inspect the generated groups before choosing that markup.
function splitFractionAt(body: string): number | undefined {
  const groups: ('other' | 'markup' | 'numerator')[] = [];
  const tokens = /\\(DIFadd|DIFdel|[dt]?frac)(?![A-Za-z@])\s*\{|\\(?:[A-Za-z@]+|[\s\S])|[{}]/g;
  const closesGroup = /\s*\}/y;
  for (const token of body.matchAll(tokens)) {
    if (token[1]) groups.push(token[1].startsWith('DIF') ? 'markup' : 'numerator');
    else if (token[0] === '{') groups.push('other');
    else if (token[0] === '}' && groups.pop() === 'numerator' && groups.at(-1) === 'markup') {
      closesGroup.lastIndex = token.index! + 1;
      if (closesGroup.test(body)) return token.index;
    }
  }
}

// latexdiff-fast delegates its long sequences to the native diff tool. Use the
// variant from the same TeX installation, and keep its PATH local to this child.
export async function findFastLatexdiff(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<{command: string; env: NodeJS.ProcessEnv} | undefined> {
  const windows = process.platform === 'win32';
  const key = Object.keys(env).find(name => windows ? name.toLowerCase() === 'path' : name === 'PATH');
  if (!key) return;
  const dirs = (env[key] ?? '').split(path.delimiter).map(dir => dir.replace(/^"(.*)"$/, '$1')).filter(dir => path.isAbsolute(dir));
  const suffix = windows ? '.exe' : '';
  async function locate(name: string, locations: string[]) {
    for (const dir of locations) {
      signal?.throwIfAborted();
      const candidate = path.join(dir, name + suffix);
      try {
        await fs.access(candidate, constants.X_OK);
        if ((await fs.stat(candidate)).isFile()) return candidate;
      } catch { /* Continue searching the configured tool path. */ }
    }
  }
  const standard = await locate('latexdiff', dirs);
  const command = standard && await locate('latexdiff-fast', [path.dirname(standard)]);
  if (!command) return;
  if (!await locate('diff', dirs)) {
    if (!windows) return;
    const git = await locate('git', dirs);
    if (!git) return;
    const usrBin = path.resolve(path.dirname(git), '..', 'usr', 'bin');
    if (!await locate('diff', [usrBin])) return;
    dirs.push(usrBin); // Keep the configured Perl ahead of Git's bundled programs.
  }
  return {command, env: {...env, [key]: dirs.join(path.delimiter)}};
}

async function reviewComparison(before: string, after: string, output: string, preamble: string,
  input: LatexReviewPdfInput, build: BuildContext,
  command: string, env: NodeJS.ProcessEnv, restore: RestoreComparison): Promise<string> {
  // Fine markup can match fragments of separate deleted and retained displays.
  // Coarse markup compares each display as a unit before diffing its contents.
  for (const mode of ['fine', 'coarse']) {
    build.report({stage: 'diffing', message: mode === 'fine' ? 'Generating the marked-up LaTeX comparison…' :
      'Comparing equations separately to preserve their structure and review positions…'});
    const {stdout} = await run(command, ['--encoding=utf8', '--no-label', '--flatten', '--math-markup=' + mode,
      '--graphics-markup=both', '--exclude-safecmd=RRpdfanchor,RRpdfend', '--append-context2cmd=RRpdfanchor,RRpdfend',
      // latexdiff's generic citation pattern omits stars, as do its standard
      // reference patterns. The isolated renderer protects these complete calls.
      // Keep accent and fraction calls in active deletion markup. In
      // particular, latexdiff may otherwise comment out an entire \dfrac,
      // including any paired delimiters in its arguments.
      '--append-safecmd=(?:cite|citep|citet|citealt|citealp|citenum|citeauthor|citefullauthor|citeyear|citeyearpar|citetalias|citepalias|Citep|Citet|Citealt|Citealp|Citeauthor)\\*?,(?:ref|pageref|autoref)\\*' +
        ',widehat,widetilde,hat,vec,tilde,bar,dot,ddot,dddot,ddddot,frac,dfrac,tfrac',
      '--config=MINWORDSBLOCK=0', before, after], output, build, 120000, env);
    const code = maskNonCode(stdout);
    const bodyStart = code.search(/\\begin\s*\{document\}/);
    if (bodyStart < 0) throw new Error('latexdiff did not produce a complete LaTeX document.');
    const {text, code: body, misplaced, labels} = restore(stdout.slice(bodyStart));
    const adapted = adaptLatexReviewMarkup(text, labels);
    const unsafeAt = adapted.unsafeAt ?? splitFractionAt(body);
    if (!misplaced && unsafeAt === undefined) {
      const marked = attachReviewAnchors(adapted.text, maskNonCode(adapted.text));
      return stdout.slice(0, bodyStart) + preamble + '\n' + marked;
    }
    if (mode === 'coarse') {
      if (!misplaced && unsafeAt !== undefined) {
        const markers = body.slice(0, unsafeAt).matchAll(/\\RRpdfanchor\{([A-Za-z0-9_-]+)\}/g);
        let id: string | undefined;
        for (const marker of markers) id = marker[1];
        const entry = input.entries.find(entry => entry.id === id) ?? input.entries[0]!;
        const line = input.source.slice(0, entry.start).split('\n').length;
        throw new Error('latexdiff split a LaTeX environment or math delimiter in change ' + (entry.index + 1) +
          ' at source line ' + line + '. Review this change in the source preview.');
      }
      const line = input.source.slice(0, misplaced!.start).split('\n').length;
      throw new Error('latexdiff could not preserve the review boundaries for change ' + (misplaced!.index + 1) +
        ' at source line ' + line + '. Review this change in the source preview.');
    }
  }
  throw new Error('latexdiff could not produce a valid review comparison.');
}

async function writeReviewComparison(before: string, after: string, output: string, preamble: string,
  input: LatexReviewPdfInput, restore: RestoreComparison, build: BuildContext): Promise<string> {
  const env = toolEnvironment();
  const fast = await findFastLatexdiff(env, build.signal);
  let tex: string | undefined;
  if (fast) {
    try { tex = await reviewComparison(before, after, output, preamble, input, build, fast.command, fast.env, restore); }
    catch {
      build.signal?.throwIfAborted();
      build.onLog?.('Fast comparison failed. Retrying with latexdiff.');
    }
  }
  tex ??= await reviewComparison(before, after, output, preamble, input, build, 'latexdiff', env, restore);
  await fs.writeFile(path.join(output, 'review.tex'), tex, {encoding: 'utf8', signal: build.signal});
  return tex;
}

// TeX leaves ink outside the media box when old and new equations share
// a row. Reserve space only where a diagnostic line has a verified marker.
// Page numbers in the log can restart and need not be PDF page indices.
export function displayRightPadding(tex: string, log: string, anchors: PdfReviewAnchor[]): Record<number, number> {
  const widths = new Map<number, number>(), padding: Record<number, number> = {};
  for (const match of log.matchAll(/^Overfull \\hbox \((\d+(?:\.\d+)?)pt too wide\) detected at line (\d+)/gm)) {
    const line = Number(match[2]), width = Number(match[1]);
    if (width > 0 && Number.isFinite(width)) widths.set(line, Math.max(width, widths.get(line) ?? 0));
  }
  if (!widths.size) return padding;
  const pages = new Map(anchors.map(anchor => [anchor.entryId, anchor.page]));
  let line = 1;
  for (const token of maskNonCode(tex).matchAll(/\r\n?|\n|\\RRpdf(?:anchor|end)\{([A-Za-z0-9_-]+)\}/g)) {
    if (!token[1]) { line++; continue; }
    const width = widths.get(line), page = pages.get(token[1]);
    if (width && page !== undefined) {
      // Convert TeX points to PDF points. Cap extra space at ten inches.
      padding[page] = Math.max(padding[page] ?? 0, Math.min(720, Math.ceil(width * 72 / 72.27)));
    }
  }
  return padding;
}

// Compare the files TeX writes for later passes, including package-defined
// extensions. An unavailable or oversized recorder falls back to all three passes.
async function feedbackDigest(output: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const records = (await readBounded(path.join(output, 'review.fls'), MAX_OUTPUT, 'LaTeX recorder',signal)).toString('utf8');
    const files = new Set<string>();
    let recordedOutput = false;
    for (const match of records.matchAll(/^OUTPUT (.+)$/gm)) {
      const filename = path.resolve(output, match[1]!.trimEnd());
      if (path.dirname(filename) !== output) return undefined;
      const name = path.basename(filename);
      if (name === 'review.pdf' || name === 'review.xdv') { recordedOutput = true; continue; }
      if (['review.log', 'review.fls', 'review.synctex', 'review.synctex.gz'].includes(name)) continue;
      files.add(filename);
      if (files.size > MAX_FILES) return undefined;
    }
    if (!recordedOutput) return undefined;
    const digest = createHash('sha256');
    let remaining = MAX_OUTPUT;
    for (const filename of [...files].sort()) {
      const info = await fs.lstat(filename);
      if (!info.isFile() || info.nlink !== 1 || info.size > remaining) return undefined;
      const bytes = await readBounded(filename, remaining, 'LaTeX auxiliary file',signal);
      remaining -= bytes.length;
      digest.update(path.basename(filename) + '\0' + bytes.length + '\0').update(bytes);
    }
    return digest.digest('hex');
  } catch { signal?.throwIfAborted(); return undefined; }
}

// A duplicate label can affect references, but does not invalidate a PDF or its
// review anchors. The comparison may contain labels from either version.
function duplicateLabelWarnings(log: string): string[] {
  const flat = log.replace(/\r?\n/g, ''); // TeX can wrap the key or diagnostic.
  const names = new Set<string>();
  for (const match of flat.matchAll(/LaTeX Warning: Label \x60([^\x60]{1,512}?)' multiply defined\./g)) {
    names.add(match[1]!);
  }
  if (!names.size && !flat.includes('There were multiply-defined labels')) return [];
  // Collapse cleveref's companion records only when the base key is also present.
  const keys = [...names].filter(key => !key.endsWith('@cref') || !names.has(key.slice(0, -5)));
  const risk = 'Some reference numbers or links may be incorrect.';
  const heading = keys.length === 1 ? 'Duplicate label' : 'Duplicate labels';
  const list = keys.slice(0, 100).join(', ') + (keys.length > 100 ? ', …' : '');
  if (!list) return [heading + ' in the review PDF. ' + risk];
  if (list.length <= 160) return [heading + ' (' + list + '). ' + risk];
  return [heading + ' in the review PDF. ' + risk, heading + ': ' + list];
}

/** Build a disposable project. Never write to the target, request, or their dependencies. */
export async function generateLatexReviewPdf(input:LatexReviewPdfInput,onProgress?:PdfCompilationProgressReporter,
  signal?:AbortSignal,onLog?:(text:string)=>void):Promise<CompiledReviewPdf>{
  const build: BuildContext = {
    signal,
    report(progress) {
      signal?.throwIfAborted();
      onProgress?.(progress);
      signal?.throwIfAborted();
    },
    onLog: onLog && (text => {
      try { onLog(text); } catch { /* Logging must not interfere with the build. */ }
    })
  };
  build.report({stage: 'preparing', message: 'Copying LaTeX sources and dependencies…'});
  const rootDir=await fs.realpath(input.workspaceRoot),target=await fs.realpath(input.targetPath);
  if(!inside(rootDir,target)||!/\.(tex|ltx|latex)$/i.test(target))throw new Error('PDF review requires a LaTeX target inside the workspace.');
  const output=path.resolve(input.outputDirectory);if(/[{}%#\r\n]/.test(output+target))throw new Error('This project path contains characters that cannot be represented safely in a review TeX file.');if(inside(output,target)||output===rootDir||!output.split(path.sep).some(part=>part.startsWith('.codex-')))throw new Error('PDF review output must use a separate .codex- temporary directory.');
  await fs.mkdir(output,{recursive:true});if((await fs.readdir(output)).length)throw new Error('PDF review needs a fresh temporary output directory.');
  const normalized={...input,workspaceRoot:rootDir,targetPath:target};
  const marked=prepareReviewSources(input.source,input.entries),root=await findLatexRoot(normalized,signal);
  const rootBytes=root===target?Buffer.from(input.source,'utf8'):await readBounded(root,MAX_TEXT,'LaTeX root',signal);
  const frozenInputs=new Map<string,Buffer>([[root,rootBytes]]),epsConversions=new Map<string,Buffer>();
  const rootText=rootBytes.toString('utf8');
  if(/\\(?:newcommand|renewcommand|providecommand)\s*\{?\\DIF(?:add|del)/.test(rootText))throw new Error('An existing latexdiff document cannot be used as a fresh review source.');
  const comparison = prepareLatexdiffComparison(marked, input.entries);
  const before=await makeSnapshot(root,normalized,comparison.before,path.join(output,'before'),path.join(output,'assets'),frozenInputs,epsConversions,signal);
  const after=await makeSnapshot(root,normalized,comparison.after,path.join(output,'after'),path.join(output,'assets'),frozenInputs,epsConversions,signal,new Set([target,...frozenInputs.keys()]));
  const preamble=(await Promise.all(['review-preamble.tex', 'review-markup.tex'].map(file=>
    fs.readFile(path.join(__dirname,'..','media',file),'utf8')))).join('\n');
  const reviewTex = await writeReviewComparison(before, after, output, preamble + '\n' + comparison.aliases.preamble, input, comparison.restore, build);
  const program=/^\s*%\s*!TEX\s+(?:program|TS-program)\s*=\s*([\w-]+)/im.exec(rootText)?.[1]?.toLowerCase()??'pdflatex';
  const engine=program==='xelatex'||program==='lualatex'?program:program==='pdflatex'||program==='latexmk'?'pdflatex':undefined;
  if(!engine)throw new Error('PDF review supports pdflatex, xelatex, or lualatex root directives.');
  // A published manuscript may ship only its compiled bibliography. When the
  // database is available, build from the review's own citations instead.
  const bbl = root.replace(/\.[^.]+$/, '.bbl');
  const hasDatabase = [...frozenInputs.keys()].some(file => /\.bib$/i.test(file));
  const useExistingBibliography = !hasDatabase && await exists(bbl);
  if (useExistingBibliography) {
    await fs.writeFile(path.join(output, 'review.bbl'), await readBounded(bbl, MAX_TEXT, 'Bibliography',signal));
  }
  build.report({stage: 'compiling', message: 'Checking the LaTeX compiler…'});
  const version=await run(engine,['--version'],output,build,15000);
  const options=[...(/MiKTeX/i.test(version.stdout+version.stderr)?['-disable-installer']:[]),'-no-shell-escape','-recorder','-interaction=nonstopmode','-halt-on-error','-file-line-error','-synctex=0','review.tex'];
  let log = '', previousFeedback: string | undefined;
  for (let pass = 1; pass <= 3; pass++) {
    build.report({stage: 'compiling', message: 'Compiling PDF — pass '+pass+'…'});
    const built=await run(engine,options,output,build);log=built.stdout+'\n'+built.stderr;
    if(pass===1 && !useExistingBibliography){
      const aux = path.join(output, 'review.aux');
      const bibliography = await exists(path.join(output, 'review.bcf')) ? 'biber' :
        await exists(aux) && /^\\bibdata\{/m.test((await readBounded(aux,MAX_OUTPUT,'LaTeX bibliography metadata',signal)).toString('utf8')) ? 'bibtex' : undefined;
      if(bibliography){
        build.report({stage: 'compiling', message: 'Building the bibliography…'});
        await run(bibliography,['review'],output,build);
      }
    }
    if (pass < 3) {
      const feedback = await feedbackDigest(output,signal);
      // TeX wraps package paths mid-word, including "rerunfilecheck.sty".
      const rerunRequested = /(?:\bre-?run|\(re\)run)[ \t]+(?:to\b|for\b|(?:\(La\)|(?:pdf|xe|lua)?la)?tex\b)|\brun (?:La)?TeX again\b|undefined (?:references|citations)\b/i.test(log);
      if (feedback !== undefined && feedback === previousFeedback && !rerunRequested) break;
      previousFeedback = feedback;
    }
  }
  const pdf=new Uint8Array(await readBounded(path.join(output,'review.pdf'),MAX_PDF,'Generated PDF',signal));
  build.report({stage: 'annotating', message: 'Locating changes in the compiled PDF…'});
  const anchors=await readReviewAnchors(pdf,input.entries.map(entry=>entry.id),signal);
  signal?.throwIfAborted();
  for (const index of comparison.labelEntries.keys()) anchors[index].structureOnly = true;
  const duplicates = duplicateLabelWarnings(log);
  const warnings=[...new Set(log.split(/\r?\n/).filter(line=>/(?:LaTeX|Package).*Warning:|Overfull \\hbox/.test(line)
    && !(duplicates.length && /LaTeX Warning: (?:Label \x60|There were multiply-defined labels)/.test(line))))].slice(0,30);
  if(useExistingBibliography) warnings.unshift('Used the existing bibliography because no local bibliography database was found.');
  if(/(?:Citation|Reference)\b[^\r\n]*\bundefined\b|undefined (?:references|citations)\b/i.test(log)) {
    warnings.unshift('Some references or citations are unresolved in the review PDF.');
  }
  if (comparison.aliases.stale.length) {
    warnings.unshift('The proposal still uses old label names. Check the references before applying these changes. The review PDF resolves ' +
      comparison.aliases.stale.slice(0, 10).join(', ') + (comparison.aliases.stale.length > 10 ? ', …' : ''));
  }
  // Only the first warning is visible before expanding the compiler details.
  warnings.unshift(...duplicates);
  return {pdf,anchors,warnings,rightPadding: displayRightPadding(reviewTex, log, anchors)};
}
