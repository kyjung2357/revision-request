import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {readPortableReviewAnchors} from './portableReviewPdf';
import {adaptLatexReviewMarkup, completeDisplayBody, lostMathGrouping, balancedDelimiters, deletedReviewBody, deletedReviewDisplay, reviewDisplayKind, deletedReviewPassage, displayTailReplacement, intactMathAtom, isReviewInlineCommand, isReviewItemRun, isReviewMathAtom, isReviewStatement, markReviewDeletion, safeDisplayFragment, separateReviewDisplays} from './latexReviewMarkup';
import {completeReviewMath, displayBodyMathDelta, displayMathDelta, fractionArgumentDelta, inlineMathDelta, maxBlockLength} from './latexMathDelta';
import {isStructureOnlyChange, neutralizeReviewInk, sourceOnlyChange} from './latexReviewRules';
import {columnChange} from './latexReviewTable';
import {comparisonExhausted, PdfEntryFailure, type CompiledReviewPdf, type FailedComparisons, type LatexReviewPdfInput,
  type PdfReviewAnchor, type PdfReviewSourceEntry, type PdfCompilationProgressReporter} from './pdfReviewTypes';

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
// code, and can expose capabilities under arbitrary names. The host must
// verify user consent for proposed LaTeX before every local PDF build.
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
export function prepareReviewSources(source: string, entries: PdfReviewSourceEntry[], omitted?: Set<string>): {before: string; after: string} {
  if (Buffer.byteLength(source,'utf8')>MAX_TEXT || source.includes('\0')) throw new Error('The LaTeX source exceeds the review size limit or contains NUL.');
  if (!entries.length || entries.length>10000) throw new Error('Choose at least one pending change for PDF review (maximum 10000).');
  const ids=new Set<string>();let position=0,before='',after='',proposedBytes=Buffer.byteLength(source,'utf8');
  const body=source.search(/\\begin\s*\{document\}/);
  for(const entry of entries) {
    if(!idPattern.test(entry.id)||ids.has(entry.id))throw new Error('PDF review needs unique stable change IDs.');ids.add(entry.id);
    if(!Number.isSafeInteger(entry.start)||!Number.isSafeInteger(entry.end)||entry.start<position||entry.end<entry.start||entry.end>source.length)throw new Error('PDF review changes overlap or share a physical source line.');
    if(source.slice(entry.start,entry.end)!==entry.before)throw new Error('The source no longer matches a PDF review change.');
    const preamble = body >= 0 && entry.start < body + '\\begin{document}'.length;
    if (preamble && !omitted) throw new Error('Changes in the LaTeX preamble must be reviewed in the source preview.');
    // Mark the physical line boundary, never the middle of a TeX command token.
    // The replacement itself remains the exact compact fragment from the .rr.
    const lineStart=entry.start===0?0:source.lastIndexOf('\n',entry.start-1)+1;
    const endsAtBoundary=entry.end===0||source[entry.end-1]==='\n';
    const newline=source.indexOf('\n',entry.end);
    const lineEnd=endsAtBoundary?entry.end:newline<0?source.length:newline+1;
    if(lineStart<position)throw new Error('PDF review entries on the same physical line must first be merged in the source preview.');
    const invisible = !withoutComments(entry.before + '\n' + entry.after).trim() || /(?<!\\)%/.test(source.slice(lineStart,entry.start));
    if (invisible && !omitted) throw new Error('Comment-only or whitespace-only changes must be reviewed in the source preview.');
    proposedBytes+=Buffer.byteLength(entry.after,'utf8')-Buffer.byteLength(entry.before,'utf8');if(proposedBytes>MAX_TEXT)throw new Error('The proposed LaTeX exceeds the PDF review size limit.');
    const fullBefore=source.slice(lineStart,lineEnd),fullAfter=source.slice(lineStart,entry.start)+entry.after+source.slice(entry.end,lineEnd);
    // Omitted preamble lines are always copied verbatim from the original.
    // Validate every body proposal, including compact edits on command lines.
    if (!preamble) {
      checkProposalCode(fullAfter);
      const visible=withoutComments(fullBefore+'\n'+fullAfter);
      if(/\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand|def|gdef|newenvironment|renewenvironment)\b/.test(visible))throw new Error('Macro definition changes must be reviewed in the source preview.');
    }
    const sourceOnly = sourceOnlyChange(fullBefore, fullAfter);
    const rename = sourceOnly === 'Label' ? labelRename(fullBefore, fullAfter) : undefined;
    if (preamble || invisible || (sourceOnly && !rename)) {
      if (!omitted) throw new Error(sourceOnly + '-only changes must be reviewed in the source preview (change ' + (entry.index + 1) + ').');
      omitted.add(entry.id);
      before += source.slice(position, lineEnd);
      after += source.slice(position, lineEnd);
      position = lineEnd;
      continue;
    }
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

class ToolTimeoutError extends Error {}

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
    const timer=setTimeout(()=>stop(new ToolTimeoutError(tool+' timed out after '+(timeout/1000)+' seconds while building the review PDF.')),timeout);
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

function misplacedReviewBoundary(body: string, entries: PdfReviewSourceEntry[], raw?: string): PdfReviewSourceEntry | undefined {
  const markers = body.matchAll(/\\RRpdf(anchor|end)(?![A-Za-z])(?:\{([A-Za-z0-9_-]{1,100})\})?/g);
  for (const entry of entries) {
    const start = markers.next().value, end = markers.next().value;
    if (!start || start[1] !== 'anchor' || start[2] !== entry.id ||
        !end || end[1] !== 'end' || end[2] !== entry.id) return entry;
    // A pair of valid destinations can still surround only commented-out TeX.
    // Never offer a decision for a deletion latexdiff silently discarded.
    if (raw && !entry.after.trim()) {
      const from = start.index + start[0].length;
      if (/%DIFDELCMD\s*</.test(raw.slice(from, end.index)) &&
          !body.slice(from, end.index).replace(/\\DIFdel(?:begin|end)(?:FL)?\b/g, '').trim() &&
          !isStructureOnlyChange(entry.before, entry.after)) return entry;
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

interface ComparisonToken {
  at: number; original: string; marked: string; entry: number; rendered?: string;
  displayStart?: string; displayEnd?: string; displayLabel?: string;
  inline?: 'open' | 'close';
  blockPart?: 'display' | 'table' | 'next';
}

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
      // A literal label on the opening line is metadata, not part of the
      // expression. Keep it live outside the guarded body on both sides.
      const prefix = display && key === 'anchor' ? source.slice(display.start, at).trim() : undefined;
      const displayLabel = display?.name === 'equation' && prefix && /^\\label\{[\w.:-]+\}$/.test(prefix) ? prefix : undefined;
      const displayStart = prefix === '' || displayLabel ? display?.name : undefined;
      tokens.push({at, original, marked, entry: Math.floor(count++ / 2), displayStart, displayLabel});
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

type ContextGroup = {at: number; original: string; boundary: number};
const plainProse = /^[\p{L}\p{M}\p{N} \r\n\t.,;:!?'“”‘’"()–—-]+$/u;

// A recovery pass can hide complete text lines from word matching. A line
// inside a macro argument, an alignment, or a larger formula is not prose.
// Only take matching boundaries in both copies. Unknown environments stay
// on the normal comparison path.
function recoveryContext(source: string, groups: ContextGroup[], attempt: number, blockPositions?: Set<number>,
  displayStarts?: Set<number>, tableStarts?: Set<number>) {
  const code = maskNonCode(source);
  const document = /\\begin\s*\{document\}/.exec(code);
  const eligible = new Set<number>();
  const syntax = /\\RRpdf(anchor|end|guard)\{[\w-]+\}|\\(begin|end)\s*\{([^{}]+)\}|\\DIF(?:add|del)(begin|end)(?:FL)?\b|\\[\s\S]|\$\$?|[{}]|\r?\n[ \t]*\r?\n/g;
  const environments: string[] = [];
  let boundary = 0, depth = 0, closing = '', paragraph = -1, ink = false, diffDepth = 0;
  syntax.lastIndex = document ? document.index + document[0].length : 0;
  for (const match of code.matchAll(syntax)) {
    const token = match[0];
    if (match[4]) {
      diffDepth += match[4] === 'begin' ? 1 : -1;
    } else if (match[1]) {
      if (!diffDepth && depth === (ink ? 1 : 0) && !closing) {
        const prose = /^(?:theorem|proposition|corollary|lemma|example|remark|definition|proof)$/;
        if (environments.every(name => prose.test(name))) {
          if (match[1] === 'anchor') eligible.add(boundary / 2);
          if (match[1] === 'guard') blockPositions?.add(match.index);
        }
        if (displayStarts && match[1] === 'anchor' && environments.every(name =>
            prose.test(name) || /^(?:enumerate|itemize|description)$/.test(name))) displayStarts.add(match.index);
        if (tableStarts && match[1] === 'anchor' && environments.every(name =>
            /^(?:table\*?|center)$/.test(name))) tableStarts.add(match.index);
      }
      if (match[1] === 'guard') continue;
      boundary++;
      paragraph = -1;
    } else if (token.startsWith('\n') || token.startsWith('\r')) {
      if (attempt < 2) continue;
      // Complete unchanged paragraphs bounded by blank lines. No commands,
      // groups, references, dependencies, review markers or math are hidden.
      if (paragraph >= 0 && match.index - paragraph >= 2048) {
        const original = source.slice(paragraph, match.index);
        if (plainProse.test(original) && original.trim()) groups.push({at: paragraph, original, boundary});
      }
      paragraph = !depth && !closing && !environments.length && !(boundary % 2)
        ? match.index + token.length : -1;
    } else if (match[2] === 'begin') {
      if (environments.length >= 32) break;
      environments.push(match[3]);
    } else if (match[2] === 'end') {
      if (environments.pop() !== match[3]) break;
    } else if (token === '{') {
      // Only see through a standalone correction-ink wrapper neutralized by
      // neutralizeReviewInk. Nested groups and command arguments remain opaque.
      if (!depth && !closing && source.startsWith('{\\relax{}', match.index)) {
        const line = source.lastIndexOf('\n', match.index - 1) + 1;
        ink = /^[ \t]*(?:\\RRpdfend\{[\w-]+\}[ \t]*)?$/.test(source.slice(line, match.index)) &&
          (!line || !/\\[a-zA-Z@]+[ \t\r]*$/.test(code.slice(source.lastIndexOf('\n', line - 2) + 1, line - 1)));
      }
      depth++;
    } else if (token === '}') {
      if (--depth < 0) break;
      if (!depth) ink = false;
    } else if (token === closing) closing = '';
    else if (!closing && (token === '$' || token === '$$')) closing = token;
    else if (token === '\\(' || token === '\\[') closing = token === '\\(' ? '\\)' : '\\]';
  }
  return eligible;
}

function proseWithMath(text: string, validMath: (body: string) => boolean) {
  return !text.includes('$$') && plainProse.test(text.replace(/\$([^$\r\n]+)\$|\\(?:[cC]ref|ref|eqref)\*?\{[\w.,: -]+\}/g,
    (token, math) => !math || validMath(math) ? 'X' : token));
}

// A deleted paragraph can reappear inside a later list item. Matching those
// words across changes would swallow the intervening review destinations.
function deletedProse(text: string, wrapped: boolean) {
  if (text.length > maxBlockLength) return false;
  const body = text.trim();
  return (wrapped || body.includes('\n')) && /^\p{L}/u.test(body) && !/\n[ \t]*\r?\n/.test(body) &&
    proseWithMath(body, intactMathAtom);
}

// Never mask a partial formula, a literal, or a macro with unknown arity.
// Complete inline math and literal references are supported on later retries.
function recoveryLine(text: string, attempt: number) {
  if (/[\r\n]/.test(text.replace(/\r?\n$/, ''))) return false;
  const line = text.trim();
  if (!line) return true;
  if (!/^\p{L}/u.test(line)) return false;
  if (plainProse.test(line)) return true;
  return attempt >= 2 && proseWithMath(line, completeReviewMath);
}

function recoveryDisplay(text: string) {
  const match = /^\\begin\{(displaymath|equation\*?)\}([\s\S]+)\\end\{\1\}$/.exec(text.trim());
  if (!match) return;
  const [label, extra] = literalLabels(match[2]);
  if (extra || (label && (match[1] !== 'equation' ||
      !(match[2].trimStart().startsWith(label.command) || match[2].trimEnd().endsWith(label.command))))) return;
  const expression = label ? match[2].replace(label.command, ' ') : match[2];
  if (completeReviewMath(expression)) return {kind: match[1], label: label?.command};
}

function recoverWholeEntry(old: string, next: string, attempt: number): string | undefined {
  if (old.length > maxBlockLength || next.length > maxBlockLength || old.trim() === next.trim()) return;
  if (recoveryLine(old, attempt) && recoveryLine(next, attempt)) {
    const text = next || old, trailing = text.slice(text.trimEnd().length);
    // Keep shared words unmarked. Never split an inline formula or reference
    // just because a word in an argument matches one in the other version.
    const tokens = (line: string) => line.trimEnd().match(/\$[^$]+\$|\\\w+\*?\{[^{}]*\}|\s+|[^\s$\\]+/g) ?? [];
    const a = tokens(old), b = tokens(next);
    if (a.join('') !== old.trimEnd() || b.join('') !== next.trimEnd()) return;
    let start = 0, stop = a.length, other = b.length;
    while (start < stop && start < other && a[start] === b[start]) start++;
    while (start < stop && start < other && a[stop - 1] === b[other - 1]) { stop--; other--; }
    const removed = start < stop ? markReviewDeletion(a.slice(start, stop).join('')) : '';
    const added = start < other ? '\\RRadd{' + b.slice(start, other).join('') + '}' : '';
    return b.slice(0, start).join('') + removed + (removed && added ? ' ' : '') + added + b.slice(other).join('') + trailing;
  }
  // A complete inserted display has no old formula to match. Keep every
  // command and live label inside one addition; never wrap a partial row.
  if (!old.trim() || !next.trim()) {
    const display = /^\s*\\\[([\s\S]+)\\\]\s*$/.exec(old.trim() ? old : next);
    if (display && completeReviewMath(display[1])) {
      return old.trim() ? markReviewDeletion(old) : '\\RRadd{' + next + '}';
    }
  }
  if (!old.trim() && !/[%$]|\\(?:DIF\w*|RRpdf\w*)\b/.test(next) && balancedDelimiters(next)) {
    const name = reviewDisplayKind(next);
    if (name && name !== 'cases') return '\\RRadd{' + next + '}';
  }
  if (attempt !== 3) return;
  // Keep a numbered display and its live label only once. The old equation
  // becomes a struck unnumbered display, never an extra live counter.
  const from = recoveryDisplay(old), to = recoveryDisplay(next);
  if (!from || !to || from.kind !== to.kind || from.label !== to.label) return;
  const removed = deletedReviewDisplay(old);
  if (removed) return removed + '\\RRadd{' + next + '}';
}

// Compare the number of automatic items before each boundary in the two
// snapshots. Applying only their difference to the live counter preserves
// enumitem's start/resume options, the document's label format and nesting.
function enumeratePositions(source: string) {
  const positions = new Map<string, number>();
  const stack: {name: string; count: number; depth: number}[] = [];
  const code = maskNonCode(source);
  let depth = 0;
  const syntax = /\\(begin|end)\s*\{(enumerate|itemize|description)\}|\\RRpdfanchor\{([\w-]+)\}|\\item(?![a-zA-Z@]|\s*\[)|\\[\s\S]|[{}]/g;
  for (const match of code.matchAll(syntax)) {
    if (match[0] === '{') { depth++; continue; }
    if (match[0] === '}') { depth--; continue; }
    if (match[1] === 'begin') {
      stack.push({name: match[2], count: 0, depth});
    } else if (match[1] === 'end') {
      if (stack.pop()?.name !== match[2]) return new Map<string, number>();
    } else {
      const list = stack.at(-1);
      if (list?.name !== 'enumerate' || depth !== list.depth) continue;
      if (match[3]) positions.set(match[3], list.count);
      else if (match[0] === '\\item') list.count++;
    }
  }
  return positions;
}

// A request may replace every row but leave the align* delimiters outside
// its boundaries. Only borrow the immediately enclosing pair when each cell
// is independently valid, keeping the original row and column structure.
function wholeAlignment(source: string, open: ComparisonToken, close: ComparisonToken, body: string) {
  if (body.length > maxBlockLength || !body.includes('&')) return;
  const prefix = /\\begin\{align\*\}\s*$/.exec(source.slice(Math.max(0, open.at - 100), open.at))?.[0];
  const end = close.at + close.original.length;
  const suffix = /^\s*\\end\{align\*\}/.exec(source.slice(end, end + 100))?.[0];
  if (!prefix || !suffix || !body.split(/\\\\|&/).every(cell => !cell.trim() || completeDisplayBody(cell))) return;
  const at = open.at - prefix.length;
  return {at, original: source.slice(at, end + suffix.length), display: prefix + body + suffix};
}

const displayOpening = /^\s*\\begin\s*\{((?:align|equation)\*?)\}/;

// Changing both delimiters in separate entries makes coarse latexdiff copy
// every interior marker into both versions. Recognize only a single complete
// display whose opening and closing commands belong to different entries.
function splitDisplay(source: string, tokens: ComparisonToken[], start: number) {
  const parts: {body: string; gap: string; head: ComparisonToken; tail: ComparisonToken}[] = [];
  for (let i = start; i + 1 < tokens.length; i += 2) {
    const head = tokens[i], tail = tokens[i + 1];
    if (tail.at + tail.original.length - tokens[start].at > maxBlockLength ||
        head.rendered !== undefined || tail.rendered !== undefined ||
        !/^\\RRpdfanchor\{[\w-]+\}$/.test(head.original) || !/^\\RRpdfend\{[\w-]+\}$/.test(tail.original)) return;
    const previous = tokens[i - 1];
    const gap = i === start ? '' : source.slice(previous.at + previous.original.length, head.at);
    const body = source.slice(head.at + head.original.length, tail.at);
    if (!safeDisplayFragment(gap) || !safeDisplayFragment(body) ||
        /\\(?:begin|end)\s*\{(?:align|equation)\*?\}/.test(gap)) return;
    parts.push({body, gap, head, tail});
    if (!/\\end\s*\{(?:align|equation)\*?\}/.test(body)) continue;
    if (i === start) return;
    const display = parts.map(p => p.gap + p.body).join('');
    if (restrictedProposalCommand.test(display) || /[%$]|\^\^|\n[ \t]*\r?\n|\\(?:DIF|RRpdf|(?:short)?intertext\b)/.test(display) ||
        !reviewDisplayKind(display)) return;
    return {parts, display};
  }
}

function displayPositions(source: string) {
  const positions = new Set<number>();
  recoveryContext(source, [], 1, undefined, positions);
  return positions;
}

function tablePositions(source: string) {
  const positions = new Set<number>();
  recoveryContext(source, [], 1, undefined, undefined, positions);
  return positions;
}

function tableTokens(source: string, tokens: ComparisonToken[], start: number, length: number, parts: string[]) {
  const end = tokens[start].at + length;
  const table = source.slice(tokens[start].at, end);
  if (restrictedProposalCommand.test(table) ||
      /%|\^\^|\\(?:DIF|RR(?!pdf(?:anchor|end)\{)|(?:label|verb|lstinline|multicolumn|multirow|omit|noalign|span|cr|intertext|footnote(?:mark|text)?|(?:refstep|step|addto|set)counter)\b)/.test(table)) return;
  const result: ComparisonToken[] = [];
  for (const [j, rendered] of parts.entries()) {
    const i = start + 2*j, head = tokens[i], tail = tokens[i+1];
    const stop = j + 1 === parts.length ? end : tokens[i+2]?.at;
    if (!head || !tail || !stop || stop > end || tail.at + tail.original.length > stop ||
        head.rendered !== undefined || tail.rendered !== undefined ||
        !/^\\RRpdfanchor\{[\w-]+\}$/.test(head.original) || !/^\\RRpdfend\{[\w-]+\}$/.test(tail.original) ||
        !rendered.includes(head.original) || !rendered.includes(tail.original)) return;
    result.push({...head, original: source.slice(head.at, stop), marked: head.marked + tail.marked,
      rendered, blockPart: j ? 'next' : 'table'});
  }
  const following = tokens[start + 2*parts.length];
  if (!following || following.at >= end) return result;
}

// Matching shared phrases across a new theorem and a separately deleted one
// can swallow the boundary between them. Likewise an equation and an alignment
// have incompatible cells. Compare guarded destinations as one token in both cases.
// Both must survive verbatim before the original block can be restored.
function isolateBlocks(before: string, after: string, left: ComparisonToken[], right: ComparisonToken[],
  labelEntries: Map<number, LabelRename>, recovery?: {attempt: number; old: Set<number>; next: Set<number>; focus?: Set<number>}) {
  const first: ComparisonToken[] = [], second: ComparisonToken[] = [];
  const deletions: string[] = [];
  let oldLists: Map<string, number> | undefined, newLists: Map<string, number> | undefined;
  const numbered = new Map<string, string>();
  let retired: Set<string> | undefined;
  let prosePositions = recovery?.old;
  let oldDisplays: Set<number> | undefined, newDisplays: Set<number> | undefined;
  let oldTables: Set<number> | undefined, newTables: Set<number> | undefined;
  for (let i = 0; i < left.length; i++) {
    const a = left[i]!, b = right[i]!, end = left[i + 1], otherEnd = right[i + 1];
    const block = a.original.startsWith('\\RRpdfanchor{') && end?.original.startsWith('\\RRpdfend{');
    // Coarse mode replaces a changed equation wholesale, duplicating any
    // destination inside it. If a boundary cuts off just one changed command,
    // guard that command with its two neighbors and keep the shared math once.
    const edge = (a.original.startsWith('\\RRpdfanchor{') && end?.inline === 'close') ||
      (a.inline === 'open' && end?.original.startsWith('\\RRpdfend{'));
    if ((block || edge) && end && otherEnd && a.rendered === undefined && end.rendered === undefined) {
      const original = before.slice(a.at + a.original.length, end.at);
      const next = after.slice(b.at + b.original.length, otherEnd.at);
      const safe = ![original, next].some(part => restrictedProposalCommand.test(part) || part.includes('^^'));
      const old = safe && block && !next.trim() ? deletedReviewBody(original) : original;
      if (safe && block && /^\s*\\begin\s*\{tabular\*?\}/.test(old) &&
          (oldTables ??= tablePositions(before)).has(a.at) && (newTables ??= tablePositions(after)).has(b.at)) {
        const change = columnChange(before.slice(a.at, a.at + maxBlockLength), after.slice(b.at, b.at + maxBlockLength));
        if (change) {
          const from = tableTokens(before, left, i, change.beforeLength, change.parts);
          const to = tableTokens(after, right, i, change.afterLength, change.parts);
          if (from && to) {
            first.push(...from);
            second.push(...to);
            i += 2 * from.length - 1;
            continue;
          }
        }
      }
      const fromKind = block && displayOpening.exec(old)?.[1], toKind = block && displayOpening.exec(next)?.[1];
      if (safe && fromKind && toKind && fromKind !== toKind) {
        const from = splitDisplay(before, left, i), to = splitDisplay(after, right, i);
        const removed = from && deletedReviewDisplay(from.display);
        if (from && to && removed && from.parts.length === to.parts.length &&
            from.parts.every((part, j) => part.gap === to.parts[j].gap) &&
            (oldDisplays ??= displayPositions(before)).has(a.at) && (newDisplays ??= displayPositions(after)).has(b.at)) {
          // The old display has no live labels or counters. Emit the first
          // destination there and keep every other pair in the proposed math.
          for (const [j, {head: other, tail: last, body, gap}] of to.parts.entries()) {
            const {head, tail} = from.parts[j];
            const rename = labelRename(from.parts[j].body, body);
            if (rename) labelEntries.set(head.entry, {oldKey: rename.old.key, newKey: rename.next.key});
            const prefix = j === 0 ? head.original + removed + '\\RRadd{'
              : gap + '\\RRpdfwithdisplay{' + head.original + '}\\RRpdfplacedestination ';
            const rendered = prefix + body + (j === to.parts.length - 1 ? '}' : '') + tail.original;
            const marked = head.marked + tail.marked;
            const at = head.at - gap.length, otherAt = other.at - gap.length;
            first.push({...head, at, original: before.slice(at, tail.at + tail.original.length), marked, rendered,
              blockPart: j === 0 ? 'display' : 'next'});
            second.push({...other, at: otherAt, original: after.slice(otherAt, last.at + last.original.length), marked});
          }
          i += 2 * to.parts.length - 1;
          continue;
        }
      }
      if (safe && block && recovery && (!recovery.focus || recovery.focus.has(a.entry))) {
        const from = wholeAlignment(before, a, end, old), to = wholeAlignment(after, b, otherEnd, next);
        if (from && to) {
          const rendered = a.original + markReviewDeletion(from.display) + '\\RRadd{' + to.display + '}' + end.original;
          const marked = a.marked + end.marked;
          first.push({...a, at:from.at, original:from.original, marked, rendered});
          second.push({...b, at:to.at, original:to.original, marked});
          i++;
          continue;
        }
      }
      const statement = block && (!old.trim() || !next.trim()) && isReviewStatement(old.trim() ? old : next);
      // Compare isolated math before passing the surrounding prose to latexdiff.
      // A removed numbered display needs its delimiters, but not its live label.
      let content: string | undefined;
      let privateNumber = false, itemRun = false;
      if (safe && block && (!old.trim() || !next.trim()) && isReviewItemRun(old.trim() ? old : next)) {
        const id = a.original.slice('\\RRpdfanchor{'.length, -1);
        const from = (oldLists ??= enumeratePositions(before)).get(id);
        const to = (newLists ??= enumeratePositions(after)).get(id);
        if (from !== undefined && to !== undefined) {
          itemRun = true;
          if (old.trim()) {
            content = '\\RRpdfdeleteditems{' + (from - to) + '}{' + markReviewDeletion(old) + '}';
            privateNumber = /\\begin\s*\{(?:equation|align|multline)\}/.test(maskNonCode(old));
            deletions.push(old);
          } else content = '\\RRadd{' + next + '}';
        }
      }
      const rename = safe && block && old.startsWith('\\label') ? labelRename(old, next) : undefined;
      if (rename && rename.old.command === old && rename.next.command === next) {
        content = next;
        labelEntries.set(a.entry, {oldKey: rename.old.key, newKey: rename.next.key});
      }
      if (safe && block && old && content === undefined) {
        content = !next.trim() ? deletedReviewDisplay(old)
          : displayMathDelta(old, next) ?? inlineMathDelta(old, next);
        if (content === undefined && !next.trim() && deletedProse(old, old !== original) &&
            (prosePositions ??= recoveryContext(before, [], 1)).has(a.entry)) {
          content = markReviewDeletion(old);
        }
        // A deleted display can end just before the closing brace of an
        // enclosing color group. Guard only the complete equation and leave
        // the brace visible to latexdiff. Otherwise its label stays active
        // inside a deleted display and can shadow the surviving equation.
        if (content === undefined && !next && old === original && old.length <= maxBlockLength && /\\end\{equation\}\s*\}\s*$/.test(old)) {
          const formula = old.slice(0, old.trimEnd().length - 1);
          const removed = deletedReviewDisplay(formula);
          if (removed) {
            first.push({...a, original: a.original + formula, rendered: a.original + removed});
            second.push(b);
            continue;
          }
        }
        if (content === undefined && end.displayEnd && end.displayEnd === otherEnd.displayEnd) {
          // Coarse mode can otherwise align prose across the display and
          // emit the same destinations in both a deleted and an added copy.
          if (a.displayLabel && a.displayLabel === b.displayLabel &&
              a.displayStart === end.displayEnd && b.displayStart === end.displayEnd) {
            content = displayBodyMathDelta(old, next);
          }
          content ??= displayTailReplacement(old, next);
          if (content === undefined && recovery && (!recovery.focus || recovery.focus.has(a.entry)) &&
              a.displayLabel === b.displayLabel && a.displayStart === end.displayEnd && b.displayStart === end.displayEnd) {
            content = displayTailReplacement(old, next, true);
          }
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
        content = (old.trim() ? markReviewDeletion(old) : old) + (next.trim() ? '\\RRadd{' + next + '}' : next);
        if (old.trim()) deletions.push(old);
      }
      const eligible = safe && block && recovery && recovery.old.has(a.entry) && recovery.next.has(a.entry) &&
        (!recovery.focus || recovery.focus.has(a.entry));
      if (eligible && content === undefined) content = recoverWholeEntry(old, next, recovery.attempt);
      if (content !== undefined) {
        // An item or theorem can break to the next page after a vertical
        // destination. Put the anchor on the first paragraph itself.
        const anchor = statement || itemRun ? '\\par\\RRpdfwithtext{' + a.original + '}' : a.original;
        let rendered = anchor + content + end.original;
        if (privateNumber) rendered = '\\RRpdfdeletedequation{' + rendered + '}';
        // A failed entry and its immediate neighbors can be aligned as one
        // token per change. Restore the original ID pair and both sides only
        // if every guard survives exactly once, active and in source order.
        const marked = eligible && recovery.focus && recovery.attempt >= 2
          ? '\\RRpdfguard{block' + a.entry + '}' : a.marked + end.marked;
        first.push({...a, original: a.original + original + end.original, marked, rendered});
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
  // For a key swap, a deleted citation must still point to the item that
  // originally owned the key. Rename it once, never chase a chain of swaps.
  if (labelEntries.size) {
    const old = labelCounts(before), current = labelCounts(after);
    for (const {oldKey, newKey} of labelEntries.values()) {
      if (old.get(oldKey) === 1 && current.get(oldKey) === 1 && current.get(newKey) === 1 && !labels.has(oldKey)) {
        labels.set(oldKey, newKey);
      }
    }
  }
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
function largeContextGroups(source: string, minimum: number) {
  const groups: ContextGroup[] = [];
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
  // Even an intact guard cannot be expanded inside a latexdiff command,
  // macro argument or partial formula. Recheck its output context.
  const blockPositions = new Set<number>();
  if (tokens.some(t => t.marked.startsWith('\\RRpdfguard{block'))) recoveryContext(body, [], 1, blockPositions);
  const displays = tokens.some(t => t.blockPart === 'display') ? displayPositions(body) : undefined;
  const tables = tokens.some(t => t.blockPart === 'table') ? tablePositions(body) : undefined;
  const parts: string[] = [];
  let start = 0;
  for (const token of tokens) {
    const at = body.indexOf('\\RRpdfguard', start) - token.marked.indexOf('\\RRpdfguard');
    if (at < start || !active.startsWith(token.marked, at)) return {text: body, invalid: token.entry};
    // Never reassemble a display or alignment across inserted text or inside a diff command.
    if ((token.blockPart === 'display' && !displays?.has(at)) || (token.blockPart === 'table' && !tables?.has(at)) ||
        (token.blockPart === 'next' && at !== start))
      return {text: body, invalid: token.entry};
    if (token.marked.startsWith('\\RRpdfguard{block') &&
        (!blockPositions.has(at) || body.startsWith(token.marked, at + token.marked.length))) {
      return {text: body, invalid: token.entry};
    }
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
export function prepareLatexdiffComparison(marked: {before: string; after: string}, entries: PdfReviewSourceEntry[],
  recoveryAttempt = 0, recoveryEntry?: number, priorFailures: number[] = []) {
  if (!Number.isInteger(recoveryAttempt) || recoveryAttempt < 0 || recoveryAttempt > 3) {
    throw new Error('Invalid PDF comparison recovery attempt.');
  }
  const prepare = (source: string) => normalizeMathForDiff(neutralizeReviewInk(source, maskNonCode(source)));
  const {text: before, args: oldArgs} = positionMathMarkers(prepare(marked.before));
  const {text: after, args: newArgs} = positionMathMarkers(prepare(marked.after));
  // Compact request fragments may omit delimiters on the same physical line.
  const hasMath = /\$|\\[()\[\]]|\\begin\s*\{(?:equation|align|gather|multline|displaymath|math|eqnarray|flalign)/;
  const minimum = recoveryAttempt ? 1024 : 8 * 1024;
  const groups = largeContextGroups(before, minimum);
  const other = groups.length || recoveryAttempt ? largeContextGroups(after, minimum) : [];
  // Diagnostics use the original request index, which may skip resolved
  // entries. Only expand the retry around short gaps in the pending list.
  const focus = recoveryEntry === undefined ? undefined : new Set<number>();
  if (focus) {
    const at = entries.findIndex(entry => entry.index === recoveryEntry);
    if (at < 0) throw new Error('The failed PDF entry is no longer pending.');
    // A newly isolated formula can reveal another failure far away.
    // Keep all previously identified changes protected in the same build.
    const previous = new Set(priorFailures);
    for (const [index, entry] of entries.entries()) if (previous.has(entry.index)) focus.add(index);
    focus.add(at);
    for (const direction of [-1, 1]) {
      for (let step = 1; step < recoveryAttempt; step++) {
        const index = at + direction * step;
        const neighbor = entries[index], prior = entries[index - direction];
        if (!neighbor || (direction > 0 ? neighbor.start - prior.end : prior.start - neighbor.end) > 512) break;
        focus.add(index);
      }
    }
  }
  const recovery = recoveryAttempt ? {attempt: recoveryAttempt, focus,
    old: recoveryContext(before, groups, recoveryAttempt), next: recoveryContext(after, other, recoveryAttempt)} : undefined;
  const protect = recovery || /\\RRpdfanchor\{[\w-]+\}\s*\\(?:item\b|reviewadd\b|begin\s*\{tabular\*?\})/.test(before) ||
    /\\RRpdfanchor\{[\w-]+\}\s*\\item\b/.test(after) || groups.length || oldArgs.size || newArgs.size || hasMath.test(before) || hasMath.test(after) || /\\RRpdfanchor\{[\w-]+\}\\label\b/.test(before) ||
    entries.some(entry => [entry.before, entry.after].some(side => /^\s*(?:\\begin\s*\{|[\[{])/.test(side)));
  const left = protect ? comparisonTokens(before, entries.length) : [];
  const right = protect ? comparisonTokens(after, entries.length) : [];
  // Only reinterpret delimiters around the same boundaries on both sides.
  const matched = left.length === right.length && left.every((token, i) =>
    token.original === right[i]!.original && token.marked === right[i]!.marked);
  const labelEntries = new Map<number, LabelRename>();
  if (matched) guardMathArguments(before, after, left, right, oldArgs, newArgs);
  const [from, to, labels] = matched ? isolateBlocks(before, after, left, right, labelEntries, recovery) : [[], [], undefined];
  // Pair by occurrence and by review boundary, including repeated passages.
  // Reuse the ordered guard checks for loss, duplication and commented tokens.
  if (matched && groups.length) {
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
  // A split display or resized table was protected as a complete structure.
  // Restoring just one delimiter or the old column count would break its peers.
  const linked = new Map<string, string[]>();
  let block: string[] | undefined;
  for (const token of from) {
    if (token.blockPart !== 'next') block = token.blockPart ? [] : undefined;
    if (block) {
      const id = entries[token.entry].id;
      block.push(id);
      linked.set(id, block);
    }
  }
  return {
    labelEntries, linked,
    tableEntries: from.filter(t => t.blockPart === 'table').map(t => t.entry),
    aliases: reviewLabelAliases(before, after, labelEntries),
    before: markComparison(before, from),
    after: markComparison(after, to),
    restore(body: string) {
      const {text, invalid} = restoreComparison(body, from);
      const code = maskNonCode(text);
      // An invalid guard leaves every compacted entry unrestored. Diagnose
      // the broken guard itself, not the first intentionally hidden ID.
      const misplaced = invalid === undefined ? misplacedReviewBoundary(code, entries, text) : entries[invalid] ?? entries[0];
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
  const display = /\s*(?:\\DIF(?:add|del)begin\s*)?(?:\\(?:RRadd|RRdelblock|DIFadd)\{\s*)?(?:\\begin\s*\{(?:equation\*?|align\*?|multline\*?|gather\*?|displaymath)\}|\\\[)/y;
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

class ComparisonFailure extends Error {
  constructor(message: string, readonly entryIndex?: number, readonly related: number[] = []) { super(message); }
}

// A comparison can lose delimiters in several distant changes. Collect all
// affected IDs in the same pass while the boundary order is still verified.
function damagedMathEntries(text: string, code: string, entries: PdfReviewSourceEntry[]): number[] {
  const failed = new Set<string>();
  let active: string | undefined;
  for (const match of text.matchAll(/\\RRpdf(anchor|end)\{([\w-]+)\}|%DIFDELCMD/g)) {
    if (match[1]) {
      if (code.startsWith(match[0], match.index)) active = match[1] === 'anchor' ? match[2] : undefined;
    } else if (active && lostMathGrouping(text, match.index)) failed.add(active);
  }
  return entries.filter(entry => failed.has(entry.id)).map(entry => entry.index);
}

async function reviewComparison(before: string, after: string, output: string, preamble: string,
  input: LatexReviewPdfInput, build: BuildContext,
  command: string, env: NodeJS.ProcessEnv, restore: RestoreComparison): Promise<string> {
  // Fine markup can match fragments of separate deleted and retained displays.
  // Coarse markup compares each display as a unit before diffing its contents.
  for (const mode of input.recoveryAttempt ? ['coarse'] : ['fine', 'coarse']) {
    build.report({stage: 'diffing', message: input.recoveryAttempt ? 'Recovering the comparison (step ' + input.recoveryAttempt + ' of 3)…' :
      mode === 'fine' ? 'Generating the marked-up LaTeX comparison…' :
      'Comparing equations separately to preserve their structure and review positions…'});
    const {stdout} = await run(command, ['--encoding=utf8', '--no-label', '--flatten', '--math-markup=' + mode,
      '--graphics-markup=both', '--exclude-safecmd=RRpdfanchor,RRpdfend', '--append-context2cmd=RRpdfanchor,RRpdfend',
      // Keep inline additions visible when their containing sentence is
      // deleted. Otherwise latexdiff comments out the entire argument.
      '--append-textcmd=reviewadd',
      // latexdiff's generic citation pattern omits stars, as do its standard
      // reference patterns. The isolated renderer protects these complete calls.
      // Keep accent and fraction calls in active deletion markup. In
      // particular, latexdiff may otherwise comment out an entire \dfrac,
      // including any paired delimiters in its arguments.
      '--append-safecmd=(?:cite|citep|citet|citealt|citealp|citenum|citeauthor|citefullauthor|citeyear|citeyearpar|citetalias|citepalias|Citep|Citet|Citealt|Citealp|Citeauthor)\\*?,(?:ref|pageref|autoref)\\*' +
        ',widehat,widetilde,hat,vec,tilde,bar,dot,ddot,dddot,ddddot,frac,dfrac,tfrac',
      '--config=MINWORDSBLOCK=0', before, after], output, build, input.recoveryAttempt ? 30000 : 120000, env);
    const code = maskNonCode(stdout);
    const bodyStart = code.search(/\\begin\s*\{document\}/);
    if (bodyStart < 0) throw new Error('latexdiff did not produce a complete LaTeX document.');
    const {text, code: body, misplaced: invalid, labels} = restore(stdout.slice(bodyStart));
    const adapted = adaptLatexReviewMarkup(text, labels);
    const misplaced = invalid ?? (adapted.text === text ? undefined :
      misplacedReviewBoundary(maskNonCode(adapted.text), input.entries));
    const unsafeAt = adapted.unsafeAt ?? splitFractionAt(body);
    if (!misplaced && unsafeAt === undefined) {
      const marked = attachReviewAnchors(adapted.text, maskNonCode(adapted.text));
      return stdout.slice(0, bodyStart) + preamble + '\n' + marked;
    }
    let entry = misplaced;
    if (!entry && unsafeAt !== undefined) {
      // A broken delimiter between changes belongs to neither neighbor.
      // Never attribute it to the previous closed change or the first entry.
      let active: string | undefined;
      for (const marker of body.slice(0, unsafeAt).matchAll(/\\RRpdf(anchor|end)\{([\w-]+)\}/g)) {
        active = marker[1] === 'anchor' ? marker[2] : undefined;
      }
      entry = input.entries.find(candidate => candidate.id === active);
    }
    const reason = misplaced ? 'latexdiff could not preserve the review boundaries for'
      : 'latexdiff split a LaTeX environment or math delimiter in';
    const location = entry ? 'change ' + (entry.index + 1) + ' at source line ' +
      input.source.slice(0, entry.start).split('\n').length : 'an unmarked region';
    const message = reason + ' ' + location + '.';
    build.onLog?.('[' + mode + '] Comparison validation failed. ' + message);
    if (mode === 'coarse') {
      const related = misplaced ? [] : damagedMathEntries(text, body, input.entries);
      if (related.length > 1) build.onLog?.('Damaged math in changes ' + related.map(index => index + 1).join(', ') + '.');
      throw new ComparisonFailure(message + ' Review the source preview.', entry?.index, related);
    }
  }
  throw new Error('latexdiff could not produce a valid review comparison.');
}

async function writeReviewComparison(before: string, after: string, output: string, preamble: string,
  input: LatexReviewPdfInput, restore: RestoreComparison, build: BuildContext): Promise<string> {
  const env = toolEnvironment();
  // Targeted retries follow a failed standard comparison. Do not replay
  // the fast tool (or a missing Windows diff dependency) on every pass.
  const fast = input.recoveryAttempt && input.recoveryEntry !== undefined
    ? undefined : await findFastLatexdiff(env, build.signal);
  let tex: string | undefined;
  if (fast) {
    try { tex = await reviewComparison(before, after, output, preamble, input, build, fast.command, fast.env, restore); }
    catch (error) {
      build.signal?.throwIfAborted();
      if (input.recoveryAttempt && error instanceof ToolTimeoutError) throw error;
      build.onLog?.(error instanceof ComparisonFailure
        ? 'Fast comparison output failed validation. Retrying with standard latexdiff.'
        : 'Fast comparison failed. Retrying with latexdiff.');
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

// A compiler line is in the disposable review, not in the original. Only
// report an entry when exactly one active interval touches that line.
function compilerLocation(error: unknown, tex: string, input: LatexReviewPdfInput) {
  if (!(error instanceof Error)) return error;
  if (error instanceof ToolTimeoutError || /file .+ not found|I can't find file|cannot (?:open|write)|capacity exceeded|Emergency stop/i.test(error.message)) return error;
  const number = Number(/(?:^|\s)(?:\.\/)?review\.tex:(\d+):/im.exec(error.message)?.[1]);
  if (!Number.isSafeInteger(number) || number < 1) return error;
  const code = maskNonCode(tex);
  let start = 0;
  for (let line = 1; line < number; line++) {
    start = code.indexOf('\n', start) + 1;
    if (!start) return error;
  }
  const end = code.indexOf('\n', start);
  // The end of the preceding physical line is often emitted immediately
  // before the next anchor. It typesets nothing and cannot own this line.
  const lineText = code.slice(start, end < 0 ? undefined : end);
  const preceding = /^[ \t]*\\RRpdfend\{[\w-]+\}(?=[ \t]*(?:\\RRpdf(?:withtext|withdisplay|deletedequation)\{)*\\RRpdfanchor\{)/.exec(lineText);
  if (preceding) start += preceding[0].length;
  // amsmath reads an alignment as a whole. A diagnostic at its closing
  // delimiter identifies a change only if the alignment has a single owner.
  const closing = /^\s*(?:\\RRpdfend\{[\w-]+\}\s*)?\\end\{(align\*?|gather\*?|multline\*?)\}\s*$/.exec(lineText);
  if (closing) {
    const open = code.lastIndexOf('\\begin{' + closing[1] + '}', start);
    if (open < 0 || code.lastIndexOf('\\end{' + closing[1] + '}', start - 1) > open) return error;
    const owners = new Set([...code.slice(open, end < 0 ? undefined : end)
      .matchAll(/\\RRpdf(?:anchor|end)\{([\w-]+)\}/g)].map(m => m[1]));
    if (owners.size > 1) return error;
    if (owners.size === 1) {
      const entry = input.entries.find(item => owners.has(item.id));
      if (entry) return compilerEntryError(error, input, entry);
    }
  }
  let active: string | undefined, match: string | undefined;
  for (const marker of code.matchAll(/\\RRpdf(anchor|end)\{([\w-]+)\}/g)) {
    if (end >= 0 && marker.index > end) break;
    if (marker.index >= start) {
      // An end marker can start the next unchanged sentence on the same
      // physical line. Never attribute a failure in that sentence to a change.
      if ((match && match !== marker[2]) || (active && active !== marker[2])) return error;
      if (marker[1] === 'anchor' && !/^\s*(?:\\RRpdf(?:withtext|withdisplay|deletedequation)\{)*$/.test(code.slice(start, marker.index))) return error;
      if (marker[1] === 'end') {
        const rest = code.slice(marker.index + marker[0].length, end < 0 ? undefined : end).trim();
        if (rest && !(/Misplaced \\noalign/.test(error.message) && /^\\(?:toprule|midrule|bottomrule)\b/.test(rest))) return error;
      }
      match = marker[2];
    }
    active = marker[1] === 'anchor' ? marker[2] : undefined;
  }
  const entry = input.entries.find(item => item.id === (match ?? active));
  if (!entry) return error;
  return compilerEntryError(error, input, entry);
}

function compilerEntryError(error: Error, input: LatexReviewPdfInput, entry: PdfReviewSourceEntry) {
  const line = input.source.slice(0, entry.start).split('\n').length;
  return new PdfEntryFailure('Compiler error in change ' + (entry.index + 1) + ' at source line ' + line + '. ' +
    error.message, [entry.id]);
}

interface ReviewProject {
  root: string;
  rootText: string;
  preamble: string;
  frozenInputs: Map<string, Buffer>;
  epsConversions: Map<string, Buffer>;
  allowed?: Set<string>;
  linked?: Map<string, string[]>;
}

/** Rebuild from the saved source after an attributable rendering failure.
 * A rejected PDF and its auxiliary files are never reused. The full request
 * remains local and no excluded proposal enters either comparison copy. */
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
  const omitted = new Set<string>();
  let marked = prepareReviewSources(input.source, input.entries, omitted);
  let entries = input.entries.filter(entry => !omitted.has(entry.id));
  if (!entries.length) throw new Error('No changes could be included in the review PDF. Use the source preview.');
  const root=await findLatexRoot(normalized,signal);
  const rootBytes=root===target?Buffer.from(input.source,'utf8'):await readBounded(root,MAX_TEXT,'LaTeX root',signal);
  const frozenInputs=new Map<string,Buffer>([[root,rootBytes]]),epsConversions=new Map<string,Buffer>();
  const rootText=rootBytes.toString('utf8');
  if(/\\(?:newcommand|renewcommand|providecommand)\s*\{?\\DIF(?:add|del)/.test(rootText))throw new Error('An existing latexdiff document cannot be used as a fresh review source.');
  const preamble=(await Promise.all(['review-preamble.tex', 'review-markup.tex'].map(file=>
    fs.readFile(path.join(__dirname,'..','media',file),'utf8')))).join('\n');
  const project: ReviewProject = {root, rootText, preamble, frozenInputs, epsConversions};
  let current = {...normalized, entries, outputDirectory: output};
  // Bound additional tool launches and disposable project copies even for
  // a document with thousands of independent compiler errors.
  const maxRebuilds = 8;
  for (let pass = 0; ; pass++) {
    signal?.throwIfAborted();
    try {
      const result = await compileReviewSubset(current, marked, project, build);
      if (omitted.size) result.omittedEntryIds = [...omitted];
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof PdfEntryFailure) || pass >= maxRebuilds) throw error;
      const rejected = new Set(error.entryIds);
      const groups = new Set(error.entryIds.map(id => project.linked?.get(id)));
      for (const group of groups) if (group) for (const id of group) rejected.add(id);
      const remaining = entries.filter(entry => !rejected.has(entry.id));
      if (!remaining.length || !rejected.size || remaining.length + rejected.size !== entries.length) throw error;
      for (const id of rejected) omitted.add(id);
      const numbers = entries.filter(entry => rejected.has(entry.id)).map(entry => entry.index + 1);
      build.onLog?.('Skipped PDF changes ' + numbers.join(', ') + '. ' + error.message);
      build.report({stage: 'preparing', message: 'Rebuilding with ' + remaining.length +
        ' changes. Skipped ' + omitted.size + ' for source review.'});
      entries = remaining;
      marked = prepareReviewSources(input.source, entries);
      current = {...normalized, entries, outputDirectory: await fs.mkdtemp(path.join(output, '.codex-subset-')),
        recoveryAttempt: undefined, recoveryEntry: undefined, autoRecover: true, failedComparisons: new Map()};
    }
  }
}

async function compileReviewSubset(input: LatexReviewPdfInput, marked: ReturnType<typeof prepareReviewSources>,
  project: ReviewProject, build: BuildContext): Promise<CompiledReviewPdf> {
  const {root, rootText, preamble, frozenInputs, epsConversions} = project;
  const {signal} = build;
  const output = input.outputDirectory;
  function exhausted(failure: ComparisonFailure): never {
    // Earlier attempts are hints for recovery only. Omit just the entries
    // identified by the comparison that actually exhausted safe strategies.
    if (failure.entryIndex === undefined) throw failure;
    const indices = new Set([failure.entryIndex, ...failure.related]);
    const ids = input.entries.filter(entry => indices.has(entry.index)).map(entry => entry.id);
    if (ids.length !== indices.size) throw failure;
    throw new PdfEntryFailure(failure.message, ids);
  }
  // A manual build owns one queue slot, consent, frozen dependency set and
  // cancellation signal. MCP submits its bounded retryOf chain separately.
  let attempt = input.recoveryAttempt ?? 0, focus = input.recoveryEntry;
  const failed: FailedComparisons = input.failedComparisons ?? new Map();
  let comparison: ReturnType<typeof prepareLatexdiffComparison>;
  let lastFailure: ComparisonFailure | undefined;
  let reviewTex: string;
  for (;;) {
    signal?.throwIfAborted();
    comparison = prepareLatexdiffComparison(marked, input.entries, attempt, focus, [...failed.values()].flatMap(f => f.indices));
    project.linked = comparison.linked;
    const fingerprint = createHash('sha256').update(comparison.before).update('\0').update(comparison.after).digest('hex');
    const previous = failed.get(fingerprint);
    if (previous) {
      build.onLog?.('[recovery ' + attempt + '] Skipped unchanged comparison inputs.');
      if (++attempt <= 3) continue;
      if (lastFailure) exhausted(lastFailure);
      // A new MCP job has no local exception. Retain the diagnosis for this
      // exact pair of inputs without replaying the command or guessing an ID.
      build.report({stage: 'diffing', message: 'All remaining options repeat a failed comparison.'});
      exhausted(new ComparisonFailure(comparisonExhausted + previous.message, previous.entryIndex, previous.indices));
    }
    if (attempt) {
      const strategy = ['plain prose and complete display bodies', 'inline mathematics and nearby changes', 'complete equations and surrounding changes'];
      const location = focus === undefined ? '' : ' near change ' + (focus + 1);
      build.onLog?.('[recovery ' + attempt + '] Protecting ' + strategy[attempt - 1] + location +
        '. Comparison timeout: 30 s per command.');
    }
    const before=await makeSnapshot(root,input,comparison.before,path.join(output,'before'),path.join(output,'assets'),frozenInputs,epsConversions,signal,project.allowed);
    project.allowed ??= new Set([input.targetPath,...frozenInputs.keys()]);
    const after=await makeSnapshot(root,input,comparison.after,path.join(output,'after'),path.join(output,'assets'),frozenInputs,epsConversions,signal,project.allowed);
    try {
      reviewTex = await writeReviewComparison(before, after, output, preamble + '\n' + comparison.aliases.preamble,
        {...input, recoveryAttempt: attempt, recoveryEntry: focus}, comparison.restore, build);
      break;
    } catch (error) {
      signal?.throwIfAborted();
      // Do not retry tool errors as comparison failures.
      if (!(error instanceof ComparisonFailure)) throw error;
      const indices = error.entryIndex === undefined ? error.related : [...error.related, error.entryIndex];
      failed.set(fingerprint, {indices, entryIndex: error.entryIndex, message: error.message});
      if (attempt >= 3) exhausted(error);
      if (!input.autoRecover || input.recoveryAttempt) throw error;
      attempt++;
      lastFailure = error;
      focus = error.entryIndex;
    }
  }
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
    const built = await run(engine, options, output, build).catch(error => {
      signal?.throwIfAborted();
      throw compilerLocation(error, reviewTex, input);
    });
    log=built.stdout+'\n'+built.stderr;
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
  for (const index of comparison.tableEntries) anchors[index].structureOnly = true;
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
