import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {spawn, execFile} from 'node:child_process';
import {generateLatexReviewPdf} from '../src/latexReviewPdf';
import {adaptLatexReviewMarkup, deletedReviewDisplay} from '../src/latexReviewMarkup';
import type {PdfReviewSourceEntry} from '../src/pdfReviewTypes';

const enabled = process.env.RR_TEST_LATEX === '1';
const temporaryRoot = path.resolve('.codex-test-review-markup');

async function workspace(prefix: string): Promise<string> {
  await fs.mkdir(temporaryRoot, {recursive: true});
  return fs.mkdtemp(path.join(temporaryRoot, prefix + '-'));
}

let compilerOptions: Promise<string[]> | undefined;
function latexCompilerOptions(): Promise<string[]> {
  compilerOptions ??= new Promise((resolve, reject) => {
    execFile('pdflatex', ['--version'], {windowsHide: true, timeout: 15_000, maxBuffer: 256 * 1024, encoding: 'utf8'},
      (error, stdout, stderr) => error ? reject(error) : resolve(/MiKTeX/i.test(stdout + stderr) ? ['-disable-installer'] : []));
  });
  return compilerOptions;
}

async function pdflatex(directory: string): Promise<void> {
  const options = await latexCompilerOptions();
  await new Promise<void>((resolve, reject) => {
    const child = spawn('pdflatex', [...options, '-no-shell-escape', '-interaction=nonstopmode',
      '-halt-on-error', '-file-line-error', 'paper.tex'], {cwd: directory, windowsHide: true, shell: false,
      env: {...process.env, MIKTEX_ENABLE_INSTALLER: '0', shell_escape: 'f', openout_any: 'p', openin_any: 'p'},
      stdio: ['ignore', 'pipe', 'pipe']});
    let output = '', size = 0, settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true; clearTimeout(timer); error ? reject(error) : resolve();
    };
    const timer = setTimeout(() => { child.kill(); finish(new Error('Review markup fixture compilation timed out.')); }, 60_000);
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) { child.kill(); finish(new Error('Review markup compiler output exceeded its test limit.')); }
      else output += chunk.toString('utf8');
    });
    child.on('error', error => finish(error));
    child.on('close', code => finish(code === 0 ? undefined : new Error('Review markup fixture failed:\n' + output.slice(-7000))));
  });
}

async function compileMarkup(prefix: string, preamble: string, body: string, theoremPackage = 'amsthm') {
  const directory = await workspace(prefix);
  const source = String.raw`\documentclass{article}
\usepackage{amsmath,${theoremPackage},xcolor}
\usepackage[normalem]{ulem}
${preamble}
\newcommand{\DIFadd}[1]{#1}
\newcommand{\DIFdel}[1]{#1}
\input{review-preamble.tex}
\input{review-markup.tex}
\begin{document}
${body}
\end{document}
`;
  const target = path.join(directory, 'paper.tex');
  await fs.writeFile(target, source);
  for (const name of ['review-preamble.tex', 'review-markup.tex']) {
    await fs.copyFile(path.resolve('media', name), path.join(directory, name));
  }
  for (let pass = 0; pass < 2; pass++) await pdflatex(directory);
  assert.equal(await fs.readFile(target, 'utf8'), source);
  const log = await fs.readFile(path.join(directory, 'paper.log'), 'utf8');
  assert.doesNotMatch(log, /(?:^|\n)!|Not allowed in LR mode|Undefined control sequence|multiply-defined labels|undefined references/);
  assert.ok((await fs.stat(path.join(directory, 'paper.pdf'))).size > 1000);
  return {directory, log, aux: await fs.readFile(path.join(directory, 'paper.aux'), 'utf8')};
}

function oneLabel(aux: string, label: string): string {
  const prefix = '\\newlabel{' + label + '}';
  const lines = aux.split(/\r?\n/).filter(line => line.startsWith(prefix));
  assert.equal(lines.length, 1, 'Write exactly one label for ' + label);
  return lines[0]!;
}

test('deleted displays strike separate cases cells and never consume a live equation number', {skip: !enabled}, async () => {
  const old = '\\begin{equation}\\label{eq:live}\\left(x+y\\right)\\bigl(u-v\\bigr)=b\\end{equation}';
  const cases = '\\begin{equation*}f=\\begin{cases}\\frac{1}{x}&x>0\\\\[4pt]0&x\\le0\\end{cases}\\end{equation*}';
  const render = (s: string) => adaptLatexReviewMarkup(deletedReviewDisplay(s)!).text;
  const {log, aux} = await compileMarkup('deleted-displays', '', [
    render(old), '\\newcount\\cellcount\\let\\originaldelmath\\RRdelmath',
    '\\renewcommand{\\RRdelmath}[1]{\\global\\advance\\cellcount by 1\\relax\\originaldelmath{#1}}',
    render(cases), '\\typeout{RR-CELLS=\\the\\cellcount}',
    '\\begin{equation}\\label{eq:live}a=b\\end{equation}',
    '\\typeout{RR-NUMBER=\\arabic{equation}}',
  ].join('\n'));
  assert.match(log, /RR-CELLS=5\b/);
  assert.match(log, /RR-NUMBER=1\b/);
  oneLabel(aux, 'eq:live');
});

test('review text protects complete starred and optional citations and clever references', {skip: !enabled}, async t => {
  const fixture = await compileMarkup('citations', String.raw`\usepackage[authoryear]{natbib}
\usepackage[colorlinks,linkcolor=blue,citecolor=blue]{hyperref}
\usepackage{cleveref}`, String.raw`\section{Known statement}\label{sec:known}
\RRdeltext{Compare \citep*[see][p.~2]{known}, \citet*{known}, \citeauthor*{known},
\citeyearpar{known}, and \cref{sec:known} with \Cref{sec:known}.}
\DIFdel{The adapter also protects \citep[compare][p.~3]{known} and \cref*{sec:known}.}
\begin{thebibliography}{1}
\bibitem[Jung(2026)]{known} Jung. A known result. 2026.
\end{thebibliography}`);
  assert.doesNotMatch(fixture.log, /Citation.*undefined|Package natbib Warning:.*undefined/);
  oneLabel(fixture.aux, 'sec:known');
  t.diagnostic('Markup PDF fixture: ' + path.join(fixture.directory, 'paper.pdf'));
});

test('review math preserves measured dimensions and all styles for tall nested fractions', {skip: !enabled}, async t => {
  const fixture = await compileMarkup('math-style', String.raw`\newsavebox{\rrplainbox}
\newsavebox{\rrdeletedbox}
\newcommand{\checkrrmath}[2]{%
  \sbox{\rrplainbox}{$#1#2$}%
  \sbox{\rrdeletedbox}{$#1\RRdelmath{#2}$}%
  \ifdim\wd\rrplainbox=\wd\rrdeletedbox\else\errmessage{RR math width changed}\fi
  \ifdim\ht\rrplainbox=\ht\rrdeletedbox\else\errmessage{RR math height changed}\fi
  \ifdim\dp\rrplainbox=\dp\rrdeletedbox\else\errmessage{RR math depth changed}\fi
}`, String.raw`\checkrrmath{\displaystyle}{\frac{1+\frac{a}{b}}{\sqrt{1+c^2}}}
\checkrrmath{\textstyle}{\frac{1+\frac{a}{b}}{\sqrt{1+c^2}}}
\checkrrmath{\scriptstyle}{\frac{a^2}{b_1+1}}
\checkrrmath{\scriptscriptstyle}{\frac{a^2}{b_1+1}}
\checkrrmath{\displaystyle}{\begin{pmatrix}a&b\\c&d\end{pmatrix}}
\[
  \RRdelmath{\frac{1+\frac{a}{b}}{\sqrt{1+c^2}}}
  \DIFadd{\frac{1+\frac{a}{b}}{\sqrt{1+d^2}}}
\]
Text-style $\RRdelmath{a^2+b^2}$, script $x_{\RRdelmath{a+b}}$, and
nested script $x_{y_{\RRdelmath{a+b}}}$ preserve their natural size.`);
  t.diagnostic('Markup PDF fixture: ' + path.join(fixture.directory, 'paper.pdf'));
});

test('deletion dispatch enters math mode at the start of every align cell', {skip: !enabled}, async t => {
  const fixture = await compileMarkup('align-dispatch', '', String.raw`\begingroup
\renewcommand{\RRdeltext}[1]{\errmessage{DIFdel entered text mode at the start of an align cell}}
\begin{align*}
\DIFdel{a}&\DIFdel{=b+c}\\
\DIFdel{x}&\DIFdel{=y+z}
\end{align*}
\endgroup`);
  t.diagnostic('Markup PDF fixture: ' + path.join(fixture.directory, 'paper.pdf'));
});

test('deleted blocks retain theorem proof list paragraph and display structure with one set of labels', {skip: !enabled}, async t => {
  const fixture = await compileMarkup('blocks', String.raw`\usepackage{enumitem}
\newtheorem{theorem}{Theorem}
\newcounter{rrsideeffect}`, String.raw`\RRdelblock{
First deleted paragraph.\par Second deleted paragraph.
\begin{theorem}[Old bound]\label{thm:old}
The old bound holds.\stepcounter{rrsideeffect}
\begin{enumerate}[label=(\alph*),start=3]
\item\label{item:old} First old case.
\item Second case with a nested list.
\begin{itemize}\item Nested old condition.\end{itemize}
\end{enumerate}
\end{theorem}
\begin{proof}[Proof of the old bound]
The old proof uses the identity
\begin{equation}\label{eq:old}
\frac{a}{b}=c.
\end{equation}
Hence the claim follows.
\end{proof}
}
\begin{theorem}\label{thm:new}The next statement keeps the next number.\end{theorem}
\begin{equation}\label{eq:new}d=e.\end{equation}
\typeout{RR-SIDEEFFECT=\arabic{rrsideeffect}}
\typeout{RR-THEOREMS=\arabic{theorem}}
\typeout{RR-EQUATIONS=\arabic{equation}}`);
  assert.match(fixture.log, /RR-SIDEEFFECT=1/);
  assert.match(fixture.log, /RR-THEOREMS=2/);
  assert.match(fixture.log, /RR-EQUATIONS=2/);
  assert.match(oneLabel(fixture.aux, 'thm:old'), /\{\{1\}/);
  assert.match(oneLabel(fixture.aux, 'thm:new'), /\{\{2\}/);
  assert.match(oneLabel(fixture.aux, 'eq:old'), /\{\{1\}/);
  assert.match(oneLabel(fixture.aux, 'eq:new'), /\{\{2\}/);
  oneLabel(fixture.aux, 'item:old');
  t.diagnostic('Markup PDF fixture: ' + path.join(fixture.directory, 'paper.pdf'));
});

test('ntheorem strikes the heading and body of a deletion without touching the next statement', {skip: !enabled}, async () => {
  const {log, aux} = await compileMarkup('ntheorem', '\\newtheorem{lemma}{Lemma}', String.raw`\newcount\strikes
\let\originalstrike\RRoriginalsout
\renewcommand{\RRoriginalsout}[1]{\global\advance\strikes by 1\relax\originalstrike{#1}}
\RRdelblock{\begin{lemma}\label{gone}Old result.\end{lemma}}
\begin{lemma}\label{kept}Live result.\end{lemma}
\typeout{RR-STRIKES=\the\strikes}`, 'ntheorem');
  assert.match(log, /RR-STRIKES=2\b/);
  assert.match(oneLabel(aux, 'gone'), /\{\{1\}/);
  assert.match(oneLabel(aux, 'kept'), /\{\{2\}/);
});

test('deleted notes are typeset outside the strikeout box and keep their options', {skip: !enabled}, async () => {
  const fixture = await compileMarkup('notes', String.raw`\newcommand{\todo}[2][]{%
\ifinner\errmessage{Note trapped in a strikeout box}\fi
\typeout{RR-NOTE=#1/#2}}`, String.raw`\RRdelblock{
\begin{proof}First.\todo{one} Second.\todo[noline]{two} Last.\end{proof}}`);
  assert.match(fixture.log, /RR-NOTE=\/one/);
  assert.match(fixture.log, /RR-NOTE=noline\/two/);
});

test('deleted multline keeps line breaks, numbering and references', {skip: !enabled}, async () => {
  const fixture = await compileMarkup('multline', '', String.raw`\RRdelblock{
\begin{multline}\label{eq:old}
a+b+c\\[2pt]
=d+e\\*
=f
\end{multline}
\begin{multline*}
x+y\\
=z
\end{multline*}
}
See \eqref{eq:old}.
\begin{equation}\label{eq:next}x=1\end{equation}`);
  assert.match(oneLabel(fixture.aux, 'eq:old'), /\{\{1\}/);
  assert.match(oneLabel(fixture.aux, 'eq:next'), /\{\{2\}/);
});

test('deleted align keeps each label equation number and intertext exactly once', {skip: !enabled}, async t => {
  const fixture = await compileMarkup('align', String.raw`\newcounter{rrintertext}`, String.raw`\RRdelblock{
\begin{align}
\frac{1+a}{b}&=c\label{eq:first}\\
\intertext{An old intermediate explanation.\stepcounter{rrintertext}}
x&=y+z\label{eq:second}
\end{align}
}
\typeout{RR-INTERTEXT=\arabic{rrintertext}}
\typeout{RR-EQUATIONS=\arabic{equation}}
References \ref{eq:first} and \ref{eq:second} retain their identities.`);
  assert.match(fixture.log, /RR-INTERTEXT=1/);
  assert.match(fixture.log, /RR-EQUATIONS=2/);
  assert.match(oneLabel(fixture.aux, 'eq:first'), /\{\{1\}/);
  assert.match(oneLabel(fixture.aux, 'eq:second'), /\{\{2\}/);
  t.diagnostic('Markup PDF fixture: ' + path.join(fixture.directory, 'paper.pdf'));
});

test('review PDF integration handles citations and deleted environments beside existing review macros', {skip: !enabled}, async t => {
  const directory = await workspace('integration');
  const target = path.join(directory, 'paper.tex');
  const requestFile = target + '.rr';
  const legacyFile = path.join(directory, 'user-review.tex');
  const legacy = String.raw`\newcommand{\reviewadd}[1]{{\color{blue}#1}}
\newcommand{\reviewdel}[1]{{\color{red}\sout{#1}}}
\newcommand{\reviewdelmath}[1]{{\color{red}#1}}
`;
  const theorem = String.raw`\begin{theorem}[Old assertion]\label{thm:deleted}
The old assertion has two cases.
\begin{enumerate}
\item The first old case.
\item The second old case.
\end{enumerate}
\end{theorem}
\begin{proof}
The old proof follows by substitution.
\end{proof}
`;
  const aligned = String.raw`\begin{align}
a&=b+c\label{eq:deleted-first}\\
\intertext{The intermediate explanation is obsolete.}
x&=y+z\label{eq:deleted-second}
\end{align}
`;
  const citation = String.raw`The old assertion follows from \citep*[see][p.~2]{known} and \ref*{sec:known}.`;
  const source = String.raw`\documentclass{article}
\usepackage{amsmath,amsthm,xcolor}
\usepackage[normalem]{ulem}
\usepackage[authoryear]{natbib}
\usepackage[colorlinks]{hyperref}
\usepackage{cleveref}
\input{user-review}
\newtheorem{theorem}{Theorem}
\begin{document}
\section{Known statement}\label{sec:known}
Existing \reviewadd{user addition} and \reviewdel{user deletion} remain visible.
${citation}
${theorem}
The following calculation is also obsolete.
${aligned}
A final unchanged paragraph remains.
\begin{thebibliography}{1}
\bibitem[Jung(2026)]{known} Jung. A known result. 2026.
\end{thebibliography}
\end{document}
`;
  const replacements = [[citation, 'The revised assertion follows directly.'], [theorem, ''], [aligned, '']];
  const entries: PdfReviewSourceEntry[] = replacements.map(([before, after], index) => {
    const start = source.indexOf(before!);
    assert.ok(start >= 0);
    return {id: 'markup_' + index, index, start, end: start + before!.length, before: before!, after: after!};
  });
  const request = JSON.stringify({path: 'paper.tex', request: entries.map(entry => ({
    line: source.slice(0, entry.start).split('\n').length, before: entry.before, after: entry.after || null, status: 'pending',
  }))}, null, 2) + '\n';
  await fs.writeFile(target, source);
  await fs.writeFile(requestFile, request);
  await fs.writeFile(legacyFile, legacy);
  const outputDirectory = path.join(directory, '.codex-review-output');
  const result = await generateLatexReviewPdf({workspaceRoot: directory, targetPath: target, source, entries, outputDirectory});
  assert.deepEqual(result.anchors.map(anchor => anchor.entryId), entries.map(entry => entry.id));
  assert.ok(result.pdf.length > 1000);
  const generated = await fs.readFile(path.join(outputDirectory, 'review.tex'), 'utf8');
  const citationStart = generated.indexOf('\\RRpdfanchor{markup_0}');
  const citationEnd = generated.indexOf('\\RRpdfend{markup_0}', citationStart);
  assert.ok(citationStart >= 0 && citationEnd > citationStart, 'Find the citation review region');
  const liveCitation = generated.slice(citationStart, citationEnd).replace(/(?<!\\)%[^\r\n]*/g, '');
  assert.match(liveCitation, /\\(?:DIFdel|RRdeltext)\{[^{}]*\\citep\*\[see\]\[p\.~2\]\{known\}/,
    'Keep the complete starred optional citation inside live deletion markup, not a DIFDELCMD comment');
  assert.match(liveCitation, /\\(?:DIFdel|RRdeltext)\{(?:[^{}]|\{[^{}]*\})*\\ref\*\{sec:known\}/,
    'Keep a starred reference inside live deletion markup while its target remains unchanged');
  assert.equal(await fs.readFile(target, 'utf8'), source);
  assert.equal(await fs.readFile(requestFile, 'utf8'), request);
  assert.equal(await fs.readFile(legacyFile, 'utf8'), legacy);
  assert.ok(!result.warnings.some(warning => /undefined|multiply/i.test(warning)), JSON.stringify(result.warnings));
  t.diagnostic('Markup PDF fixture: ' + path.join(outputDirectory, 'review.pdf'));
});
