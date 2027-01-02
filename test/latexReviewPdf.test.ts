import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {PDFDocument,PDFName,PDFString} from 'pdf-lib';
import {createHash} from 'node:crypto';
import {createPortableReviewPdf, readPortableReviewPdf, updatePortableReviewPdfDecision} from '../src/portableReviewPdf';
import {displayRightPadding,findFastLatexdiff,generateLatexReviewPdf,prepareLatexdiffComparison,prepareReviewSources,readReviewAnchors} from '../src/latexReviewPdf';
import {isStructureOnlyChange} from '../src/latexReviewRules';
import type {FailedComparisons, PdfReviewSourceEntry} from '../src/pdfReviewTypes';
import {parseRequestDocument,resolveRequest} from '../src/request';
import {createTrackedReview} from '../src/reviewRebase';
import {pendingPdfManifest} from '../src/pdfReviewManifest';

test('wide displays reserve room only on pages with matching review markers', () => {
  const tex = ['\\RRpdfanchor{a}', '\\RRpdfend{a}\\end{equation}', '%\\RRpdfend{b}',
    '\\RRpdfanchor{b}', '\\RRpdfend{b}', '\\RRpdfend{c}', '\\RRpdfend{unknown}'].join('\r\n');
  const log = [72.27, 90, 144, 0, 12, 10000, 400].map((width, i) =>
    'Overfull \\hbox (' + width + 'pt too wide) detected at line ' + (i + 1)).join('\n');
  const anchors = ['a', 'b', 'c'].map((entryId, i) => ({entryId, page: [5,0,9][i]!, x: 12, y: 12}));
  assert.deepEqual(displayRightPadding(tex, log, anchors), {0: 12, 5: 90, 9: 720});
  assert.deepEqual(displayRightPadding(tex, log.split('\n')[0]!, anchors), {5: 72});
  assert.deepEqual(displayRightPadding(tex, '', anchors), {});
});

test('fast comparison requires the configured TeX installation and an executable diff', async () => {
  const base = path.resolve('.codex-test-latex-review');
  await fs.mkdir(base, {recursive:true});
  const home = await fs.mkdtemp(path.join(base, 'diff-tools-'));
  const tex = path.join(home, 'tex'), other = path.join(home, 'other'), git = path.join(home, 'git', 'cmd');
  const dirs = [tex, other, git];
  await Promise.all(dirs.map(dir=>fs.mkdir(dir, {recursive:true})));
  const ext = process.platform === 'win32' ? '.exe' : '';
  const tool = (dir: string, name: string) => fs.writeFile(path.join(dir, name + ext), '', {mode:0o755});
  const env = {PATH:dirs.join(path.delimiter)};
  await tool(tex, 'latexdiff');
  await tool(other, 'latexdiff-fast');
  assert.equal(await findFastLatexdiff(env), undefined);
  await tool(tex, 'latexdiff-fast');
  assert.equal(await findFastLatexdiff(env), undefined);
  if (process.platform === 'win32') {
    await tool(git, 'git');
    const usrBin = path.resolve(git, '..', 'usr', 'bin');
    await fs.mkdir(usrBin, {recursive:true});
    await tool(usrBin, 'diff');
    const fast = await findFastLatexdiff(env);
    assert.equal(fast?.env.PATH, [...dirs, usrBin].join(path.delimiter));
    assert.equal(env.PATH, dirs.join(path.delimiter));
  }
  await tool(other, 'diff');
  const fast = await findFastLatexdiff(env);
  assert.equal(fast?.command, path.join(tex, 'latexdiff-fast' + ext));
  assert.equal(fast?.env.PATH, env.PATH);
});

function entry(source:string,before:string,after:string,id='change_one'):PdfReviewSourceEntry {
  const start=source.indexOf(before);assert.ok(start>=0);return{id,index:0,start,end:start+before.length,before,after};
}
const article=String.raw`\documentclass{article}
\usepackage{amsmath}
\begin{document}
Old paragraph has an old phrase.
\begin{align}
a&=b+c\\
x&=y+z
\end{align}
\end{document}
`;

test('review snapshots preserve source and entry boundaries for replacements, insertions and deletions',()=>{
  const replace=entry(article,'Old paragraph has an old phrase.\n','New paragraph has a new phrase.\n');
  const addAt=article.indexOf('\\begin{align}');const add={id:'insert',index:1,start:addAt,end:addAt,before:'',after:'Inserted paragraph.\n'};
  const remove=entry(article,'x&=y+z\n','','remove');remove.index=2;
  const result=prepareReviewSources(article,[replace,add,remove]);
  const strip=(text:string)=>text.replace(/\\RRpdf(?:anchor|end)\{[^}]+\}/g,'');
  assert.equal(strip(result.before),article);assert.equal(strip(result.after),article.replace(replace.before,replace.after).replace('\\begin{align}','Inserted paragraph.\n\\begin{align}').replace(remove.before,''));
  for(const id of ['change_one','insert','remove'])for(const text of Object.values(result))assert.equal(text.split('\\RRpdfanchor{'+id+'}').length-1,1);
});

test('intervals in comparison copies stay separate from math operators without touching optional arguments or literals', () => {
  const literals = [
    '% Ignore $x\\in[0,1)$ and $T\\to[1,2)$.',
    '\\verb|$x\\in[0,1)$| and \\lstinline|$T\\to[1,2)$|.',
    '\\begin{verbatim}', '$x\\in[0,1)$', '\\end{verbatim}',
    '\\item[Title] Use $\\sqrt[3]{x}$ and $\\custom[0]{x}$ or $x\\in [0,1)$.',
    'Closed $x\\in[0,1]$ and $A\\subseteq[f(t,u),g(t)]$ do not need a separator.',
  ];
  const source = ['\\documentclass{article}', '\\begin{document}', ...literals,
    'Old introduction.', 'Choose $x\\in[0,\\infty)$ and \\(y\\notin[1,2)\\).',
    '\\[ F:A\\to[1,\\infty) \\]', '\\begin{equation}A\\subseteq[0,1)\\end{equation}',
    'Choose $z\\in[f(x,y),', '  g(x))$.',
    'Use the map $g:X\\to[0,b)$.', '\\end{document}', ''].join('\r\n');
  const edits = [entry(source, 'Old introduction.', 'New introduction.', 'intro'),
    {...entry(source, 'Use the map', 'Consider instead', 'map'), index: 1}];
  const marked = prepareReviewSources(source, edits);
  const comparison = prepareLatexdiffComparison(marked, edits);
  for (const side of ['before', 'after'] as const) {
    assert.ok(comparison[side].includes(literals.join('\r\n')));
    assert.ok(comparison[side].includes('Choose $x\\in [0,\\infty)$ and \\(y\\notin [1,2)\\).'));
    assert.ok(comparison[side].includes('F:A\\to [1,\\infty)'));
    assert.ok(comparison[side].includes('A\\subseteq [0,1)'));
    assert.ok(comparison[side].includes('z\\in [f(x,y),\r\n  g(x))'));
    const restored = comparison.restore(comparison[side]);
    assert.equal(restored.misplaced, undefined);
    assert.ok(restored.text.includes('$g:X\\to [0,b)$'));
    assert.ok(marked[side].includes('$g:X\\to[0,b)$'));
    for (const {id} of edits) assert.ok(restored.text.includes('\\RRpdfanchor{' + id + '}'));
  }
});

test('real latexdiff keeps interval notation and review positions across flattened input files',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const base = path.resolve('.codex-test-latex-review');
    await fs.mkdir(base, {recursive:true});
    const workspaceRoot = await fs.mkdtemp(path.join(base, 'interval-'));
    const targetPath = path.join(workspaceRoot, 'paper.tex'), part = path.join(workspaceRoot, 'part.tex');
    const source = ['\\documentclass{article}', '\\begin{document}', 'An old estimate.',
      'Fix $x\\in[0,\\infty)$.', '\\input{part}', 'The old conclusion.', '\\end{document}', ''].join('\n');
    const included = 'Take $T:[0,1)\\to[1,\\infty)$ and $\\sqrt[3]{x}$.\\par\n';
    await fs.writeFile(targetPath, source);
    await fs.writeFile(part, included);
    const entries = [entry(source, 'An old estimate.', 'A revised estimate.', 'first'),
      {...entry(source, 'The old conclusion.', 'The new conclusion.', 'last'), index:1}];
    const outputDirectory = path.join(workspaceRoot, '.codex-review-output');
    const result = await generateLatexReviewPdf({workspaceRoot, targetPath, source, entries, outputDirectory});
    assert.deepEqual(result.anchors.map(a => a.entryId), ['first','last']);
    for (const side of ['before','after']) {
      assert.ok((await fs.readFile(path.join(outputDirectory, side, 'paper.tex'), 'utf8')).includes('$x\\in [0,\\infty)$'));
      assert.equal(await fs.readFile(path.join(outputDirectory, side, 'part.tex'), 'utf8'), included.replace('\\to[', '\\to ['));
    }
    const review = await fs.readFile(path.join(outputDirectory, 'review.tex'), 'utf8');
    assert.ok(review.includes('T:[0,1)\\to [1,\\infty)'));
    assert.ok(review.includes('\\sqrt[3]{x}'));
    assert.equal(await fs.readFile(targetPath, 'utf8'), source);
    assert.equal(await fs.readFile(part, 'utf8'), included);
  });

test('comparison tokens round-trip multiline inline math without touching other formulas or literals', () => {
  const source = ['\\documentclass{article}', '\\begin{document}', 'Keep $a+b$ and \\(x+y\\).',
    '% Ignore $ in a comment.', 'Literal \\verb|$| and \\$5.', 'Start $f_a(t)', '  =', '  g_a(t)$.',
    '\\end{document}', ''].join('\n');
  const entries = [entry(source,'f_a','f_b','lhs'), {...entry(source,'g_a','g_b','rhs'),index:1}];
  const marked = prepareReviewSources(source,entries), comparison = prepareLatexdiffComparison(marked,entries);
  const hidden = comparison.before.replace('Start \\begin{equation*}', 'Start %DIFDELCMD < \\begin{equation*}');
  assert.ok(comparison.restore(hidden).misplaced, 'A commented-out delimiter cannot be restored as active math.');
  for (const side of ['before','after'] as const) {
    assert.ok(comparison[side].includes('Keep $a+b$ and \\(x+y\\).'));
    assert.match(comparison[side], /Start \\begin\{equation\*\}\\RRpdfguard/);
    const restored = comparison.restore(comparison[side]);
    assert.equal(restored.misplaced, undefined);
    assert.equal(restored.text, marked[side]);
  }
});

function proofHeading(open = '$', close = '$') {
  const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}',
    '\\begin{enumerate}', '\\item\\label{EV1} First.', '\\item\\label{EV2} Second.',
    '\\item\\label{EV4} Revised.', '\\end{enumerate}',
    '  \\textit{Proof of ' + open + '\\textup{\\ref{EV1}} \\Longrightarrow',
    '  \\textup{\\ref{EV2}}' + close + '.}', 'Next paragraph.', '\\end{document}', ''].join('\r\n');
  return {source, entries: [entry(source, '\\ref{EV2}', '\\ref{EV4}', 'heading')]};
}

test('one changed reference crossing an inline math boundary stays unique even for whole-equation comparisons', () => {
  for (const [open, close] of [['$', '$'], ['\\(', '\\)']] as const) {
    const {source, entries} = proofHeading(open, close);
    const comparison = prepareLatexdiffComparison(prepareReviewSources(source, entries), entries);
    // Coarse mode would duplicate every destination in a changed display.
    assert.equal(comparison.before, comparison.after);
    const {text, misplaced} = comparison.restore(comparison.before);
    assert.equal(misplaced, undefined);
    assert.ok(text.includes('\\textit{Proof of ' + open + '\\textup{\\ref{EV1}} \\Longrightarrow'));
    assert.ok(text.includes(close + '.}\r\n\\RRpdfend{heading}'));
    assert.match(text, /\\RRpdfanchor\{heading\}\\DIFdel\{\s*\\textup\{\\ref\{EV2\}\}\}\\RRadd\{\s*\\textup\{\\ref\{EV4\}\}\}/);
    assert.ok(comparison.restore(comparison.before.replace(/\\RRpdfguard\{close\d+\}/, '')).misplaced);
  }
});

test('a leading group cannot become an argument of a review guard on either side', () => {
  for (const [old, next] of [['{Old}', 'New'], ['Old', '  {New}'], ['[Old]', 'New']] as const) {
    const source = ['\\begin{document}', old, 'Rest.', '\\end{document}'].join('\n');
    const entries = [entry(source, old, next, 'group')];
    const marked = prepareReviewSources(source, entries);
    const comparison = prepareLatexdiffComparison(marked, entries);
    for (const side of ['before','after'] as const) {
      const text = comparison[side];
      assert.match(text, /\\RRpdfguard\{anchor1group\}\./);
      assert.equal(comparison.restore(text).text, marked[side]);
      assert.ok(comparison.restore(text.replace('anchor1group}.', 'anchor1group}')).misplaced);
    }
  }
});

test('comparison rejects changed IDs, missing guards, commented markers and duplicate boundaries', () => {
  const source = article.replace('Old paragraph has an old phrase.', 'Old phrase $x$.');
  const entries = [entry(source,'Old phrase','New phrase','intro'), {...entry(source,'b+c','b+d','math'),index:1}];
  const comparison = prepareLatexdiffComparison(prepareReviewSources(source,entries),entries);
  const text = comparison.after;
  assert.match(text, /\\RRpdfguard/);
  for (const damaged of [
    text.replace('\\RRpdfend{intro}', '\\RRpdfend{\\DIFadd{intro}}'),
    text.replace(/\\RRpdfguard\{[^}]+\}/,''),
    text.replace('\\RRpdfend{intro}', '%DIFDELCMD < \\RRpdfend{intro}'),
    text.replace('\\RRpdfanchor{math}', '\\RRpdfanchor{intro}'),
    text + '\\RRpdfend{math}',
    text + '\\RRpdfguard{extra}',
  ]) {
    assert.ok(comparison.restore(damaged).misplaced, 'Damaged boundaries must not be guessed or silently stripped.');
  }
});

test('review snapshot rejects stale spans, duplicate IDs, overlaps, preamble and invisible-only changes',()=>{
  const valid=entry(article,'Old paragraph','New paragraph');
  for(const entries of [[{...valid,before:'different'}],[valid,valid],[{...valid,start:-1}],[entry(article,'\\documentclass{article}','\\documentclass{book}')]])assert.throws(()=>prepareReviewSources(article,entries));
  const comments=article.replace('Old paragraph has an old phrase.','% old comment');assert.throws(()=>prepareReviewSources(comments,[entry(comments,'% old comment','% new comment')]));
});

test('a partial PDF keeps the original preamble and includes a comment changed to visible text', () => {
  const source = article.replace('Old paragraph has an old phrase.', '% old comment');
  const omitted = new Set<string>();
  const edits = [entry(source, '\\usepackage{amsmath}', '\\usepackage{unavailable}', 'package'),
    entry(source, '% old comment', 'Visible text.', 'visible')];
  const marked = prepareReviewSources(source, edits, omitted);
  assert.deepEqual([...omitted], ['package']);
  assert.ok(marked.before.includes('\\usepackage{amsmath}'));
  assert.ok(marked.after.includes('\\usepackage{amsmath}'));
  assert.doesNotMatch(marked.after, /unavailable|\\RRpdfanchor\{package\}/);
  assert.match(marked.after, /\\RRpdfanchor\{visible\}Visible text\./);
  assert.throws(() => prepareReviewSources(source, [edits[0],
    entry(source, '% old comment', '\\input{other}', 'unsafe')], new Set()), /cannot introduce file access/);
});

test('unchanged prose cannot hide indentation, comment or unsupported label edits', () => {
  for (const [old, next] of [['Old sentence. % note', 'Old sentence. % edit'],
    ['  Old sentence.', 'Old sentence.'], ['Old sentence.\\label{a}', 'Old sentence.'],
    ['\\label{old}', '\\label{\\dynamic}'], ['\\verb|\\label{a}|', '\\verb|\\label{b}|']] as const) {
    const source = '\\begin{document}\n' + old + '\n\\end{document}';
    assert.throws(() => prepareReviewSources(source, [entry(source, old, next)]), /source preview/);
  }
  const escaped = 'Price \\% five.';
  assert.doesNotThrow(() => prepareReviewSources(escaped, [entry(escaped, escaped, 'Price \\% six.')]));
  assert.ok(isStructureOnlyChange('\\end{proof}', '\\end{proof}}\n\n{\\color{blue}'));
  assert.ok(!isStructureOnlyChange('$C^2$', '$C^3$'));
  assert.ok(!isStructureOnlyChange('$x^{23}$', '$x^23$'));
  assert.ok(!isStructureOnlyChange('A B', 'AB'));
  assert.ok(isStructureOnlyChange('\\begin{equation*}a=b\\end{equation*}', '\\begin{align*}a &= b\\end{align*}'));
});

test('literal label renames keep one guarded review entry and preserve the surrounding TeX', () => {
  for (const line of ['  \\label{ex:old}', '\\item \\label{ex:old}', 'Text.\\label{ex:old} % keep',
    '\\begin{equation} \\label{ex:old}', '\\label[example]{ex:old}']) {
    const source = ['\\begin{document}', line, 'Text.', '\\end{document}'].join('\r\n');
    const edits = [entry(source, 'ex:old', 'ex:new', 'label')];
    const marked = prepareReviewSources(source, edits);
    const strip = (s:string) => s.replace(/\\RRpdf(?:anchor|end)\{label\}/g, '');
    assert.equal(strip(marked.before), source);
    assert.equal(strip(marked.after), source.replace('ex:old', 'ex:new'));
    const comparison = prepareLatexdiffComparison(marked, edits);
    assert.equal(comparison.before, comparison.after);
    assert.equal(comparison.restore(comparison.before).text, marked.after);
    assert.equal(comparison.restore(comparison.before.replace('\\RRpdfguard{end0label}', '')).misplaced?.id, 'label');
  }
});

function reorderedList() {
  const moved = [
    '\\item\\label{part:move} First item.', '\\begin{displaymath} x=1 \\end{displaymath}',
    '\\begin{enumerate}', '\\item\\label{nested:move} Inner.', '\\end{enumerate}',
    '\\item\\label{part:second} Second item.', ''
  ].join('\n');
  const last = '\\item\\label{part:last} Last item.\n';
  const cited = 'See \\cref{part:move,part:second} and \\ref{nested:move}.\n';
  const source = ['\\documentclass{article}', '\\usepackage{amsmath,enumitem,hyperref,cleveref}', '\\begin{document}',
    '\\begin{enumerate}[label=(\\alph*),start=3]', moved + '\\item\\label{part:keep} Keep this.',
    last + '\\end{enumerate}', cited + 'Still here.', 'Live \\ref{part:move}.', '\\end{document}', ''].join('\n');
  const at = source.indexOf(last);
  const entries = [entry(source, moved, '', 'remove'), {id:'insert',start:at,end:at,before:'',after:moved},
    entry(source,cited,'','removeRef')].map((item,index) => ({...item,index}));
  return {source, entries};
}

test('enumerate moves protect complete items and their private references, never partial environments', () => {
  const {source, entries} = reorderedList();
  const compare = (changes: PdfReviewSourceEntry[]) => {
    const prepared = prepareLatexdiffComparison(prepareReviewSources(source, changes), changes);
    return prepared.restore(prepared.before);
  };
  const restored = compare(entries);
  assert.match(restored.text, /\\RRpdfdeleteditems\{0\}\{\\DIFdel\{\\item/);
  assert.match(restored.text, /\\RRadd\{\\item\\label\{part:move\}/);
  assert.equal(restored.labels?.get('part:move'), 'rrdeleted:part:move');
  assert.equal(restored.labels?.get('nested:move'), 'rrdeleted:nested:move');
  assert.equal(restored.labels?.size, 3);
  const partial = entry(source, entries[0].before.split('\\end{enumerate}')[0], '', 'split');
  assert.doesNotMatch(compare([partial]).text, /\\RRpdfdeleteditems/);
  const earlier = entries[0].start, last = '\\item\\label{part:last} Last item.\n';
  const reversed = compare([{id:'up',index:0,start:earlier,end:earlier,before:'',after:last},
    {...entry(source,last,'','down'),index:1}]);
  assert.match(reversed.text, /\\RRpdfdeleteditems\{-1\}/);
});

test('real PDF keeps live enumerate numbers, old references and separate destinations after a move',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const {source, entries} = reorderedList();
    const dir = await checkCompiledFixture(source, entries);
    const aux = await fs.readFile(path.join(dir,'review.aux'),'utf8');
    const destinations = new Set<string>();
    for (const [key,num] of [['rrdeleted:part:move','c'],['rrdeleted:part:second','d'],
      ['part:keep','c'],['part:move','d'],['part:second','e'],['part:last','f']]) {
      const label = aux.split('\n').filter(line => line.startsWith('\\newlabel{'+key+'}'));
      assert.equal(label.length, 1, key);
      assert.ok(label[0].includes('('+num+')'), label[0]);
      assert.ok(aux.split('\n').some(line => line.startsWith('\\newlabel{'+key+'@cref}') && line.includes('('+num+')')),key);
      const link = /\{(Item[^{}]*)\}/.exec(label[0])?.[1];
      assert.ok(link && !destinations.has(link), label[0]);
      destinations.add(link);
    }
    const tex = await fs.readFile(path.join(dir,'review.tex'),'utf8');
    assert.ok(tex.includes('\\cref{rrdeleted:part:move,rrdeleted:part:second}'));
    assert.ok(tex.includes('\\ref{rrdeleted:nested:move}'));
    assert.ok(tex.includes('Live \\ref{part:move}'));
    assert.doesNotMatch(await fs.readFile(path.join(dir,'review.log'),'utf8'), /undefined references|multiply.defined|duplicate ignored/);
  });

test('moving a nested item earlier does not consume a live item or equation number',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const moved = '\\item\\label{inner:move} Last.\n\\begin{equation}\\label{eq:move}x=1\\end{equation}\n';
    const source = ['\\documentclass{article}', '\\usepackage{amsmath,enumitem,hyperref,cleveref}', '\\begin{document}',
      '\\begin{enumerate}', '\\item Outer.', '\\begin{enumerate}[label=(\\alph*),ref=(\\alph*)]',
      '\\item\\label{inner:keep} First.', moved + '\\end{enumerate}', '\\item\\label{outer:keep} Next.',
      '\\end{enumerate}', '\\begin{equation}\\label{eq:keep}x=2\\end{equation}', '\\end{document}', ''].join('\n');
    const at = source.indexOf('\\item\\label{inner:keep}');
    const entries = [{id:'insert',index:0,start:at,end:at,before:'',after:moved}, {...entry(source,moved,'','remove'),index:1}];
    const dir = await checkCompiledFixture(source, entries);
    const aux = await fs.readFile(path.join(dir,'review.aux'),'utf8');
    for (const [key, value] of [['inner:move','(a)'],['inner:keep','(b)'],['rrdeleted:inner:move','(b)'],
      ['outer:keep','2'],['eq:move','1'],['rrdeleted:eq:move','D1'],['eq:keep','2']]) {
      const line = aux.split('\n').find(row => row.startsWith('\\newlabel{'+key+'}'));
      // enumitem can wrap a custom reference format in an extra group.
      const number = line?.slice(line.indexOf('}{{') + 3).split('}')[0].replace(/^\{+/, '');
      assert.equal(number, value, key);
    }
    assert.doesNotMatch(await fs.readFile(path.join(dir,'review.log'),'utf8'), /undefined references|multiply.defined|duplicate ignored/);
  });

test('deleted references follow the original owners of swapped list keys', async () => {
  const source = ['\\documentclass{article}', '\\begin{document}', '\\begin{enumerate}',
    '\\item \\label{first} Alpha.', '\\item \\label{second} Beta.', '\\end{enumerate}',
    'Old reference \\ref{first}.', 'Live reference \\ref{first}.', '\\end{document}', ''].join('\n');
  const entries = [entry(source,'first','second','one'),entry(source,'second','first','two'),
    entry(source,'Old reference \\ref{first}.\n','','old')].map((item,index) => ({...item,index}));
  const prepared = prepareLatexdiffComparison(prepareReviewSources(source,entries),entries);
  const restored = prepared.restore(prepared.before);
  assert.equal(restored.labels?.get('first'),'second');
  assert.equal(restored.labels?.get('second'),'first');
  if (process.env.RR_TEST_LATEX === '1') {
    const dir = await checkCompiledFixture(source, entries);
    const tex = await fs.readFile(path.join(dir,'review.tex'),'utf8');
    assert.match(tex, /\\DIFdel\{Old reference \\ref\{second\}/);
    assert.ok(tex.includes('Live reference \\ref{first}'));
  }
});

test('a reused key keeps its own reference number after consecutive label renames', () => {
  const source = '\\begin{document}\n\\label{a}\n\\label{b}\n\\end{document}';
  const edits = [entry(source, '\\label{a}', '\\label{b}', 'x'),
    {...entry(source, '\\label{b}', '\\label{c}', 'y'), index: 1}];
  const comparison = prepareLatexdiffComparison(prepareReviewSources(source, edits), edits);
  assert.equal(comparison.aliases.preamble, '\\RRpdfalias{a}{b}\n');
  assert.equal(comparison.labelEntries.size, 2);
});

test('the comparison neutralizes manuscript correction groups without changing math, figures or literal text', () => {
  const source = ['\\documentclass{article}', '\\newcommand{\\custom}{\\color{red}}', '\\begin{document}',
    '{\\color{blue} Keep this.}', '{\\color{red}', 'Original text.', '}', '\\begin{figure}',
    '{\\color{red} red legend}', '\\end{figure}', '\\begin{equation*}', '{\\color{blue} x}',
    '\\end{equation*}', '\\verb|{\\color{red} text}|', '% {\\color{blue}', '\\end{document}'].join('\n');
  const entries = [entry(source, 'Original text.', 'Revised text.')];
  const marked = prepareReviewSources(source, entries);
  const comparison = prepareLatexdiffComparison(marked, entries);
  assert.ok(marked.before.includes('{\\color{red}\n'));
  for (const side of ['before','after'] as const) {
    const text = comparison.restore(comparison[side]).text;
    assert.equal(text, marked[side].replace('{\\color{blue} Keep', '{\\relax{} Keep')
      .replace('{\\color{red}\n', '{\\relax{}\n'));
  }
});

test('PDF anchors use named destinations and reject missing change positions',async()=>{
  const doc=await PDFDocument.create(),page=doc.addPage();
  doc.catalog.set(PDFName.of('Names'),doc.context.obj({Dests:{Names:[PDFString.of('rrreview.one'),[page.ref,PDFName.of('XYZ'),22,530,null]]}}));
  const bytes=await doc.save();assert.deepEqual(await readReviewAnchors(bytes,['one']),[{entryId:'one',page:0,x:22,y:530}]);
  await assert.rejects(readReviewAnchors(bytes,['absent']),/could not uniquely locate/);
});

test('real LaTeX review keeps aligned cells valid and marks every pending block',{skip:process.env.RR_TEST_LATEX!=='1'},async()=>{
  const root=path.resolve('.codex-test-latex-review');await fs.mkdir(root,{recursive:true});
  const workspace=await fs.mkdtemp(path.join(root,'workspace-')),target=path.join(workspace,'paper.tex');await fs.writeFile(target,article);
  const before=await fs.readFile(target);const entries=[entry(article,'Old paragraph has an old phrase.\n','New paragraph has a new phrase.\n'),entry(article,'a&=b+c\\\\\n','a&=b+d\\\\\n','math')];entries[1]!.index=1;
  const result=await generateLatexReviewPdf({workspaceRoot:workspace,targetPath:target,source:article,entries,outputDirectory:path.join(workspace,'.codex-review-output')});
  assert.deepEqual(result.anchors.map(a=>a.entryId),entries.map(e=>e.id));assert.ok(result.pdf.length>1000);assert.deepEqual(await fs.readFile(target),before);
  await fs.writeFile(path.join(root,'last-pdf-path.txt'),path.join(workspace,'.codex-review-output','review.pdf'));
});

async function checkCompiledFixture(source: string, entries: PdfReviewSourceEntry[], expectedError?: RegExp, recoveryAttempt?: number, recoveryEntry?: number) {
  const base = path.resolve('.codex-test-latex-review');
  await fs.mkdir(base, {recursive: true});
  const workspace = await fs.mkdtemp(path.join(base, 'boundary-'));
  const target = path.join(workspace, 'paper.tex');
  await fs.writeFile(target, source);
  const outputDirectory = path.join(workspace, '.codex-review-output');
  const build = generateLatexReviewPdf({workspaceRoot: workspace, targetPath: target, source, entries, outputDirectory, recoveryAttempt, recoveryEntry});
  if (expectedError) {
    await assert.rejects(build, expectedError);
    await assert.rejects(fs.access(path.join(outputDirectory, 'review.pdf')), {code: 'ENOENT'});
  } else {
    assert.deepEqual((await build).anchors.map(anchor => anchor.entryId), entries.map(change => change.id));
  }
  assert.equal(await fs.readFile(target, 'utf8'), source);
  return outputDirectory;
}

const longGroup = '{\\color{red} Shared material. % } ignored\n' +
  'Common text with \\emph{nested {words}} and escaped \\{braces\\}.\\par\n'.repeat(415) +
  '\\begin{center}End of shared material.\\end{center}}';
const longSource = ['\\documentclass{article}', '\\usepackage{xcolor}', '\\begin{document}',
  'Old introduction.', '', longGroup, '', 'Old conclusion.', '\\end{document}', ''].join('\n');
const longEdits = [entry(longSource, 'Old introduction.', 'A new introduction.', 'intro'),
  {...entry(longSource, 'Old conclusion.', 'New conclusion.', 'last'), index: 1}];

test('large unchanged groups round-trip between edits with exact ordered guards', () => {
  const source = longSource.replace(longGroup, longGroup + '\n\n' + longGroup);
  const edits = [longEdits[0]!, {...entry(source, 'Old conclusion.', 'New conclusion.', 'last'), index: 1}];
  const marked = prepareReviewSources(source, edits);
  const comparison = prepareLatexdiffComparison(marked, edits);
  for (const side of ['before', 'after'] as const) {
    const text = comparison[side];
    assert.doesNotMatch(text, /Common text/);
    assert.equal(comparison.restore(text).text, marked[side].replaceAll('\\color{red}', '\\relax{}'));
    const token = '\\RRpdfguard{context0}';
    assert.ok(text.includes(token));
    for (const replacement of ['', token + token, '%' + token, '\\DIFdel{' + token + '}', '\\RRpdfguard{context1}']) {
      assert.ok(comparison.restore(text.replace(token, replacement)).misplaced);
    }
  }
});

test('large groups stay visible to comparison when changed, marked, incomplete or needed for dependencies', () => {
  const marked = prepareReviewSources(longSource, longEdits);
  const changed = prepareLatexdiffComparison({...marked, after: marked.after.replace('Common text', 'Different')}, longEdits);
  assert.match(changed.after, /Different/);
  assert.doesNotMatch(changed.before, /RRpdfguard\{context/);
  for (const [source, edits] of [
    [longSource, [entry(longSource, 'Common text', 'Changed text')]],
    [longSource, [entry(longSource, longGroup, longGroup.replace('Common text', 'New text'))]],
    ...['\\input{chapter}', '\\includegraphics{plot}', '\\graphicspath{{images/}}', 'unclosed {'].map(prefix =>
      [longSource.replace('Shared material.', prefix), [longEdits[0]!]] as const),
  ] as const) {
    const entries = [...edits];
    const result = prepareLatexdiffComparison(prepareReviewSources(source, entries), entries);
    assert.match(result.before, /Common text/);
    assert.doesNotMatch(result.before + result.after, /RRpdfguard\{context/);
  }
});

test('real latexdiff restores a long unchanged color group before typesetting both changes',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const output = await checkCompiledFixture(longSource, longEdits);
    const tex = await fs.readFile(path.join(output, 'review.tex'), 'utf8');
    assert.equal(tex.split(longGroup.replace('\\color{red}', '\\relax{}')).length, 2);
    assert.doesNotMatch(tex, /\\RRpdfguard/);
  });

// Review destinations must not introduce hyperref after the source has loaded
// cleveref, including when the package is hidden inside a separate preamble.
// Other engines need a working runtime under the generator's file restrictions:
// RR_TEST_LATEX=1 RR_TEST_LATEX_ENGINES=xelatex,lualatex opts them in.
const additionalLatexEngines = (process.env.RR_TEST_LATEX_ENGINES ?? '').split(',').map(engine => engine.trim());
for (const {engine, amsmath} of [
  {engine: 'pdflatex', amsmath: false}, {engine: 'xelatex', amsmath: false},
  {engine: 'lualatex', amsmath: false}, {engine: 'pdflatex', amsmath: true},
]) {
  test('real PDF preserves cleveref without hyperref using ' + engine + (amsmath ? ' with amsmath' : ''),
    {skip: process.env.RR_TEST_LATEX !== '1' || (engine !== 'pdflatex' && !additionalLatexEngines.includes(engine))}, async () => {
    const source = ['% !TEX program = ' + engine, '\\documentclass{article}',
      ...(amsmath ? ['\\usepackage{amsmath}'] : []), '\\usepackage{cleveref}', '\\begin{document}',
      '\\section{Baseline}\\label{sec:baseline}',
      'The old result follows from \\cref{sec:baseline}.', '\\end{document}', ''].join('\n');
    const output = await checkCompiledFixture(source, [entry(source, 'old result', 'new result')]);
    const inputs = await fs.readFile(path.join(output, 'review.fls'), 'utf8');
    assert.doesNotMatch(inputs, /(?:^|\r?\n)INPUT [^\r\n]*[/\\]hyperref\.sty(?:\r?\n|$)/i,
      'Do not add hyperref to a source that did not load it.');
    if (!amsmath) assert.doesNotMatch(inputs, /(?:^|\r?\n)INPUT [^\r\n]*[/\\]amsmath\.sty(?:\r?\n|$)/i,
      'Do not add amsmath after cleveref either.');
    const log = await fs.readFile(path.join(output, 'review.log'), 'utf8');
    assert.doesNotMatch(log, /undefined references|Reference .* undefined|multiply-defined labels/);
  });
}

test('real PDF retains explicit hyperref options before cleveref',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const source = ['\\documentclass{article}', '\\usepackage{amsmath}',
    '\\usepackage[unicode,colorlinks,linkcolor=blue,pdftitle={Original PDF title}]{hyperref}',
    '\\usepackage{cleveref}', '\\begin{document}',
    '\\section{Baseline}\\label{sec:baseline}',
    'The old result follows from \\cref{sec:baseline}.', '\\end{document}', ''].join('\n');
  const output = await checkCompiledFixture(source, [entry(source, 'old result', 'new result')]);
  const pdf = await PDFDocument.load(await fs.readFile(path.join(output, 'review.pdf')));
  assert.equal(pdf.getTitle(), 'Original PDF title');
  const log = await fs.readFile(path.join(output, 'review.log'), 'utf8');
  assert.doesNotMatch(log, /Option clash|undefined references|Reference .* undefined|multiply-defined labels/);
});

test('real PDF preserves cleveref loaded by an input preamble without hyperref',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const base = path.resolve('.codex-test-latex-review');
  await fs.mkdir(base, {recursive: true});
  const workspace = await fs.mkdtemp(path.join(base, 'cleveref-input-'));
  const target = path.join(workspace, 'paper.tex'), preamble = path.join(workspace, 'preamble.tex');
  const source = ['\\documentclass{article}', '\\input{preamble}',
    '\\begin{document}', '\\section{Baseline}\\label{sec:baseline}',
    'The old result follows from \\cref{sec:baseline}.', '\\end{document}', ''].join('\n');
  const preambleSource = '\\RequirePackage{cleveref}\n';
  await fs.writeFile(target, source); await fs.writeFile(preamble, preambleSource);
  const entries = [entry(source, 'old result', 'new result')];
  const outputDirectory = path.join(workspace, '.codex-review-output');
  const result = await generateLatexReviewPdf({workspaceRoot: workspace, targetPath: target,
    source, entries, outputDirectory});
  assert.deepEqual(result.anchors.map(anchor => anchor.entryId), entries.map(change => change.id));
  assert.equal(await fs.readFile(target, 'utf8'), source);
  assert.equal(await fs.readFile(preamble, 'utf8'), preambleSource);
  const inputs = await fs.readFile(path.join(outputDirectory, 'review.fls'), 'utf8');
  assert.doesNotMatch(inputs, /(?:^|\r?\n)INPUT [^\r\n]*[/\\]hyperref\.sty(?:\r?\n|$)/i);
  assert.ok(!result.warnings.some(warning => /undefined|multiply/i.test(warning)), JSON.stringify(result.warnings));
});

test('real PDF keeps distinct review destinations when an expression moves between two align environments',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const sum = 'x_{a}+x_{b}+x_{c}+x_{d}+x_{e}+x_{f}+x_{g}+x_{h}';
  const previous = String.raw`  \frac{p-q}{h}
  \right| \leq`;
  const later = String.raw`\begin{align*}
  &\left| ${sum} \right|\\
  &\qquad \leq \frac{h}{2}
\end{align*}`;
  const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}',
    'Both functions are smooth and give the bound', '\\begin{align*}', '  &\\left|', previous, '  C',
    '  \\longrightarrow 0', '\\end{align*}', 'The next estimate follows.', later,
    'This completes the argument.', '\\end{document}', ''].join('\n');
  const entries = [
    entry(source, previous, String.raw`  ${sum}
  \right|\\
  &\qquad \leq`, 'math'),
    entry(source, '  C', '  C+h', 'bound'),
    entry(source, 'The next estimate follows.\n', '', 'text'),
    entry(source, later + '\n', '', 'removed'),
  ].map((change, index) => ({...change, index}));
  await checkCompiledFixture(source, entries);
});

const oldDisplay = '\\begin{equation*}\n c(t)=-\\frac12 (s(t)^{-2})\'\'=z|c(t)|.\n\\end{equation*}\n';
const newDisplay = [
  '\\begin{align*}',
  ' u(t+h)&=u(t)+h\\dot u(t)+\\frac{h^2}{2}\\ddot u(t)+\\frac{h^3}{6}\\dddot u(t),\\\\',
  ' \\dot u(t+h)&=\\dot u(t)+h\\ddot u(t)+\\frac{h^2}{2}\\dddot u(t),\\\\',
  ' s(t+h)&=s(t)+h\\dot s(t)+\\frac{h^2}{2}\\ddot s(t).',
  '\\end{align*}', '',
].join('\n');
const oldCases = '\\begin{cases}\n a & x>0, \\\\\n b & x=0, \\\\\n c & x<0.\n\\end{cases}\n';
const newAtom = '\\mathbf{0}_{V}\n';
const displayPaper = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}',
  'Before.', '\\begin{equation*}', 'F(x)=', oldCases.trimEnd(), '\\end{equation*}',
  'Next.', oldDisplay.trimEnd(), 'After.', '\\end{document}', ''].join('\n');

const singleFormula = '  F_{s}(x)\n  =\n  s\\tan\\left(\\frac{1}{2}\\arctan\\left(\\frac{x}{s}\\right)\\right).';
const casesFormula = [
  '  F_{s,z}(x)', '  =', '  \\begin{cases}',
  '    s\\tan\\!\\left(\\dfrac{\\arctan(s^{-1}x)}{2}\\right) & \\text{if } z=1, \\\\[6pt]',
  '    \\dfrac{x}{2} & \\text{if } z=0, \\\\[6pt]',
  '    s\\tanh\\!\\left(\\dfrac{\\operatorname{arctanh}(s^{-1}x)}{2}\\right) & \\text{if } z=-1.',
  '  \\end{cases}',
].join('\n');
const removedFormula = '\\begin{equation*}\n  a=b+c.\n\\end{equation*}';
const casesPaper = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}',
  'Suppose $z=1$.', '\\begin{equation*}', singleFormula, '\\end{equation*}',
  'Separately,', removedFormula, 'Conversely,',
  '\\begin{equation}\\label{eq:keep}', casesFormula, '\\end{equation}', '\\end{document}', ''].join('\n');
const casesEdits = [entry(casesPaper, 'Suppose $z=1$.', 'Suppose $z\\in\\{-1,0,1\\}$.', 'condition'),
  entry(casesPaper, singleFormula, casesFormula, 'expand'), entry(casesPaper, removedFormula, '', 'remove'),
  entry(casesPaper, casesFormula, singleFormula, 'collapse')].map((e, index) => ({...e, index}));

function checkCasesComparison(body: string) {
  assert.deepEqual([...body.matchAll(/\\RRpdf(anchor|end)\{(\w+)\}/g)].map(m => m[1] + m[2]),
    casesEdits.flatMap(e => ['anchor' + e.id, 'end' + e.id]));
  assert.equal(body.match(/\\label\{eq:keep\}/g)?.length, 1);
  for (const change of [casesEdits[1]!, casesEdits[3]!]) {
    const region = body.split('\\RRpdfanchor{' + change.id + '}')[1]!.split('\\RRpdfend{' + change.id + '}')[0]!;
    assert.doesNotMatch(region, /%DIFDELCMD|\\RRpdfguard/);
    assert.equal(region.match(/\\begin\{cases\}/g)?.length, 1);
    assert.equal(region.match(/&/g)?.length, 3);
    assert.equal(region.match(/\\\\\[6pt\]/g)?.length, 2);
    const added = region.split('\\\\[4pt]\\displaystyle\\RRadd{')[1]!.split('}\\end{array}')[0]!;
    assert.equal(added.trim(), change.after.trim());
    if (change.id === 'expand') assert.ok(region.includes('\\RRdelmath{' + singleFormula.trim() + '}'));
    else {
      assert.ok(region.includes('\\DIFdel{  F_{s,z}(x)\n  ='));
      assert.equal(region.match(/\\DIFdel\{/g)?.length, 7);
    }
  }
}

test('ordinary formulas and cases retain changed left sides, cell boundaries and adjacent changes', () => {
  const marked = prepareReviewSources(casesPaper, casesEdits);
  const comparison = prepareLatexdiffComparison(marked, casesEdits);
  for (const side of [comparison.before, comparison.after]) {
    assert.doesNotMatch(side, /\\begin\{cases\}/);
    const restored = comparison.restore(side);
    assert.equal(restored.misplaced, undefined);
    checkCasesComparison(restored.text);
    assert.ok(comparison.restore(side.replace('\\RRpdfend{expand}', '')).misplaced);
  }
});

test('a shared left side stays outside a replacement by cases', () => {
  const source = displayPaper.replace(oldCases, newAtom);
  const edits = [entry(source, newAtom, oldCases, 'rhs')];
  const comparison = prepareLatexdiffComparison(prepareReviewSources(source, edits), edits);
  assert.equal(comparison.before, comparison.after);
  const {text, misplaced} = comparison.restore(comparison.after);
  assert.equal(misplaced, undefined);
  assert.ok(text.includes('F(x)=\n\\RRpdfanchor{rhs}\\begin{array}'));
  assert.ok(text.includes('\\RRadd{' + oldCases + '}\\end{array}\\RRpdfend{rhs}'));
});

test('real PDF stacks ordinary formulas and cases in both directions with ordered destinations',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const out = await checkCompiledFixture(casesPaper, casesEdits);
    const tex = await fs.readFile(path.join(out, 'review.tex'), 'utf8');
    checkCasesComparison(tex.split('\\begin{document}').at(-1)!.replaceAll('\r\n', '\n'));
    const anchors = await readReviewAnchors(await fs.readFile(path.join(out, 'review.pdf')), casesEdits.map(e => e.id));
    assert.ok(anchors.every((a, i) => a.page === 0 && (!i || a.y < anchors[i - 1]!.y)));
  });

test('deleting a whole display keeps its cases, alignment tabs and row breaks inside one verified change', () => {
  const display = '\\begin{equation*}\nF(x)=\n' + oldCases + '\\end{equation*}\n';
  const entries = [entry(displayPaper, display, '', 'removed')];
  const comparison = prepareLatexdiffComparison(prepareReviewSources(displayPaper, entries), entries);
  assert.equal(comparison.before, comparison.after);
  const {text, misplaced} = comparison.restore(comparison.before);
  assert.equal(misplaced, undefined);
  assert.equal(text.match(/\\DIFdel\{/g)?.length, 7);
  assert.ok(text.replace(/\\DIFdel\{([^{}]*)\}/g, '$1').includes(oldCases));
  assert.ok(text.includes('\\RRpdfanchor{removed}\\begin{equation*}'));
  assert.ok(comparison.restore(comparison.before.replace('\\RRpdfend{removed}', '')).misplaced);
  const numbered = display.replace('equation*}', 'equation}\\label{eq:removed}').replace('equation*}', 'equation}');
  const source = displayPaper.replace(display, numbered);
  const changes = [entry(source, numbered, '', 'removed')];
  const normal = prepareLatexdiffComparison(prepareReviewSources(source, changes), changes);
  assert.equal(normal.before, normal.after);
  const restored = normal.restore(normal.before);
  assert.equal(restored.misplaced, undefined);
  assert.doesNotMatch(restored.text, /\\label\{eq:removed\}/);
  assert.match(restored.text, /\\begin\{displaymath\}/);
  assert.equal(restored.text.match(/\\DIFdel\{/g)?.length, 7);
});

test('real PDF retains deleted math grouping and marks only a changed exponent in unchanged surrounding prose',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const product = '\\bigl(a+b\\bigr)\\left(c-d\\right) = (e+f)\\bigl(g+h\\bigr)';
  const display = '\\begin{equation}\\label{eq:old}\n' + product + '\n\\end{equation}\n';
  const before = 'For $x>0$, take $s_{a,b} \\in C^2([0,1])$.';
  const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}',
    '\\begin{equation}\\label{eq:old}x=1\\end{equation}', 'First.', display.trimEnd(), before,
    'Last.', '\\end{document}', ''].join('\n');
  const entries = [entry(source, display, '', 'product'),
    {...entry(source, before, before.replace('C^2', 'C^3'), 'exponent'), index: 1}];
  const output = await checkCompiledFixture(source, entries);
  const tex = (await fs.readFile(path.join(output, 'review.tex'), 'utf8')).split('\\begin{document}').at(-1)!;
  assert.equal(tex.split('\\label{eq:old}').length, 2);
  assert.ok(tex.includes(product));
  assert.ok(tex.includes(before.replace('C^2', 'C^{\\RRdelmath{2}\\,\\RRadd{3}}')));
});

test('an equation replaced by an alignment is restored as two complete displays under one ID', () => {
  const entries = [entry(displayPaper, oldDisplay, newDisplay, 'taylor')];
  const comparison = prepareLatexdiffComparison(prepareReviewSources(displayPaper, entries), entries);
  assert.equal(comparison.before, comparison.after);
  const {text, misplaced} = comparison.restore(comparison.before);
  assert.equal(misplaced, undefined);
  assert.ok(text.includes('\\RRpdfanchor{taylor}\\DIFdel{' + oldDisplay + '}\\RRadd{' + newDisplay + '}\\RRpdfend{taylor}'));
  assert.ok(comparison.restore(comparison.before.replace('\\RRpdfend{taylor}', '')).misplaced);
  for (const next of [oldDisplay.replace('c(t)', 'd(t)'), newDisplay + 'extra\n', newDisplay.replace('\\end{align*}', '')]) {
    const edits = [entry(displayPaper, oldDisplay, next)];
    const normal = prepareLatexdiffComparison(prepareReviewSources(displayPaper, edits), edits);
    assert.notEqual(normal.before, normal.after, 'retain normal comparison for same-kind or incomplete environments');
  }
});

function booktabsFixture(reverse = false, nested = false) {
  const spec = '\\begin{tabular*}{\\linewidth}{@{\\extracolsep{\\fill}}lc@{}}';
  const method = nested ? '\\begin{tabular}{@{}c@{}}\n    First \\\\\n    Second\n  \\end{tabular}' : 'M';
  const old = [spec, '  Group & Value \\\\', '  A & 1 \\\\'];
  const next = [spec.replace('lc@', 'lcc@'), '  Group & Method & Value \\\\', '  A & ' + method + ' & 1 \\\\'];
  const [from, to] = reverse ? [next, old] : [old, next];
  const source = ['\\documentclass{article}', '\\usepackage{booktabs}', '\\usepackage{hyperref}', '\\begin{document}',
    '\\begin{table}', '\\centering', from[0], '  \\toprule', from[1], '  \\midrule', from[2],
    '  \\bottomrule', '\\end{tabular*}', '\\end{table}', '\\end{document}', ''].join('\n');
  const entries = from.map((before, i) => ({...entry(source, before, to[i], 'row' + i), index: 6 + i}));
  return {source, entries};
}

test('booktabs column edits keep independent, ordered guards and rules outside marked cells', () => {
  for (const reverse of [false, true]) {
    const {source, entries} = booktabsFixture(reverse, true);
    const marked = prepareReviewSources(source, entries);
    for (const attempt of [0, 1, 2, 3]) {
      const cmp = prepareLatexdiffComparison(marked, entries, attempt, attempt ? 6 : undefined);
      assert.deepEqual(cmp.tableEntries, [0]);
      assert.equal(cmp.before, cmp.after);
      const {text, misplaced} = cmp.restore(cmp.after);
      assert.equal(misplaced, undefined);
      assert.match(text, /lcc@\{\}\}\s*\\noalign\{\\RRpdfanchor\{row0\}\\RRpdfend\{row0\}\}\s*\\toprule/);
      assert.match(text, /Value\\RRpdfend\{row1\}\\\\\s*\\midrule/);
      assert.match(text, /1\\RRpdfend\{row2\}\\\\\s*\\bottomrule/);
      assert.ok(text.includes(reverse ? '\\RRdeltext{\\mbox{Method}}' : '\\RRadd{Method}'));
      assert.ok(text.includes(reverse ? '\\RRdeltext{\\mbox{\\begin{tabular}' : '\\RRadd{\\begin{tabular}'));
      assert.doesNotMatch(text, /\\RRpdfguard|\\RR(?:add|deltext)\{(?:Group|Value)/);
      for (const e of entries) {
        const guard = '\\RRpdfanchor{' + e.id + '}';
        for (const value of ['', guard + guard, '%' + guard, '\\DIFaddbeginFL ' + guard, '\\emph{' + guard]) {
          assert.equal(cmp.restore(cmp.after.replace(guard, value)).misplaced?.id, e.id);
        }
      }
    }
  }
});

test('booktabs aligns repeated cells with the changed column even for partial row entries', () => {
  const source = ['\\begin{document}', '\\begin{tabular}{lcc}', '\\toprule',
    'Group & Method & Value \\\\', '\\midrule', '\\addlinespace[.5\\baselineskip]',
    'A', ' & X', ' & X \\\\', '\\bottomrule', '\\end{tabular}', '\\end{document}'].join('\n');
  const entries = [entry(source, 'lcc', 'lc', 'spec'),
    entry(source, ' & Method', '', 'header'), entry(source, ' & X\n', '', 'remove')];
  const marked = prepareReviewSources(source, entries);
  const cmp = prepareLatexdiffComparison(marked, entries);
  const {text, misplaced} = cmp.restore(cmp.after);
  assert.equal(misplaced, undefined);
  assert.ok(text.includes('A & \\RRdeltext{\\mbox{X}} & X\\RRpdfend{remove}'));
  assert.ok(text.includes('\\addlinespace[.5\\baselineskip]'));
});

test('booktabs protection skips broken alignments, unsafe cells and unlike row boundaries', () => {
  const {source, entries} = booktabsFixture(false, true);
  const marked = prepareReviewSources(source, entries);
  for (const after of [marked.after.replace('\\end{tabular}', ''), marked.after.replace('First', '\\stepcounter{page}'),
    marked.after.replace('First', '\\input{other}'), marked.after.replace('Method', '\\multicolumn{2}{c}{Header}'),
    marked.after.replace('Method', 'one & two'), marked.after.replace('Method', 'bad %'),
    marked.after.replace('\\midrule', '\\bottomrule'), marked.after.replace('First', 'x'.repeat(33000))]) {
    assert.deepEqual(prepareLatexdiffComparison({before: marked.before, after}, entries).tableEntries, []);
  }
});

test('real booktabs PDFs preserve column, header and row destinations for addition and nested deletion',
  {skip:process.env.RR_TEST_LATEX !== '1'}, async () => {
    for (const reverse of [false, true]) {
      const {source, entries} = booktabsFixture(reverse, reverse);
      const dir = await checkCompiledFixture(source, entries, undefined, reverse ? 3 : undefined, reverse ? 6 : undefined);
      const anchors = await readReviewAnchors(await fs.readFile(path.join(dir, 'review.pdf')), entries.map(e => e.id));
      assert.ok(anchors.every(a => a.page === 0) && anchors[0].y > anchors[1].y && anchors[1].y > anchors[2].y);
      const tex = (await fs.readFile(path.join(dir, 'review.tex'), 'utf8')).split('\\begin{document}').at(-1)!;
      assert.doesNotMatch(tex, /\\RRpdfguard|\\DIF/);
      assert.match(tex, /\\noalign\{\\RRpdfanchor\{row0\}\\RRpdfend\{row0\}\}\s*\\toprule/);
      assert.doesNotMatch(await fs.readFile(path.join(dir, 'review.log'), 'utf8'),
        /Misplaced \\noalign|Extra alignment tab|duplicate ignored|Overfull \\hbox/i);
    }
  });

function splitDisplayFixture(reverse = false) {
  let source = '\\documentclass{article}\n\\usepackage{amsmath}\n\\usepackage{hyperref}\n\\begin{document}\nIntro.\n';
  const entries: PdfReviewSourceEntry[] = [];
  function edit(id: string, before: string, after: string) {
    if (reverse && after) [before, after] = [after, before];
    const start = source.length;
    source += before;
    entries.push({id, index: entries.length + 15, before, after, start, end: source.length});
  }
  edit('open', '\\begin{equation*}\n  x\n', '\\begin{equation} \\label{eq:sample}\n  y\n  :=\n  c\n');
  source += '  =\n';
  edit('close', '  a\n  =\n  b.\n\\end{equation*}\n', '  d.\n\\end{equation}\n');
  source += '\\begin{enumerate}\n\\item First.\n';
  edit('head', '\\begin{align}\n  p &= q \\notag\\\\[6pt]\n  &\n', '\\begin{equation}\\label{eq:move}\n  p=q\n');
  source += '  =\n';
  edit('middle', '  a + b\n', '  c + d\n');
  source += '  + e.\n';
  edit('tail', '  \\label{eq:move}\n\\end{align}\n', '\\end{equation}\n');
  edit('remove', '\\item Remove this item.\n', '');
  source += '\\item\\label{item:keep} Keep. See \\eqref{eq:move}.\n\\end{enumerate}\n' +
    '\\begin{equation}\\label{eq:last}v=w.\\end{equation}\n\\end{document}\n';
  return {source, entries};
}

test('split displays require every independent guard in order and a safe output context', () => {
  for (const reverse of [false, true]) {
    const {source, entries} = splitDisplayFixture(reverse);
    const marked = prepareReviewSources(source, entries);
    for (const attempt of [0, 1, 2, 3]) {
      const cmp = prepareLatexdiffComparison(marked, entries, attempt, attempt ? 16 : undefined);
      assert.equal(cmp.before, cmp.after);
      const {text, misplaced} = cmp.restore(cmp.after);
      assert.equal(misplaced, undefined);
      assert.deepEqual([...text.matchAll(/\\RRpdf(anchor|end)\{(\w+)\}/g)].map(m => m[1] + m[2]),
        entries.flatMap(e => ['anchor' + e.id, 'end' + e.id]));
      assert.equal(text.split('\\label{eq:move}').length, 2);
      assert.match(text, /\\RRpdfdeleteditems\{0\}/);
      for (const e of entries.slice(0, 5)) {
        const guard = '\\RRpdfend{' + e.id + '}';
        for (const replacement of ['', '%' + guard, guard + guard]) {
          assert.equal(cmp.restore(cmp.after.replace(guard, replacement)).misplaced?.id, e.id);
        }
      }
      const middle = '\\RRpdfanchor{middle}';
      assert.equal(cmp.restore(cmp.after.replace(middle, 'stray' + middle)).misplaced?.id, 'middle');
      const head = '\\RRpdfanchor{head}';
      for (const prefix of ['\\DIFadd{', '\\DIFdelbegin ', '\\emph{', '$']) {
        assert.equal(cmp.restore(cmp.after.replace(head, prefix + head)).misplaced?.id, 'head');
      }
    }
  }
  assert.ok(isStructureOnlyChange('\\label{eq:moved}\n\\end{align}', '\\end{equation}'));
  assert.ok(!isStructureOnlyChange('a\\label{eq:moved}\n\\end{align}', 'b\\end{equation}'));
});

test('split displays do not absorb incomplete, unsafe or separate environments', () => {
  const {source, entries} = splitDisplayFixture();
  const marked = prepareReviewSources(source, entries.slice(0, 2));
  for (const after of [marked.after.replace('\\end{equation}', '\\end{align}'),
    marked.after.replace('  c\n', '  x^\n'), marked.after.replace('  c\n', '  \\ddot\n'),
    marked.after.replace('  d.', '\\input{other}'), marked.after.replace('  d.', '\\left(d.'),
    marked.after.replace('  d.', '^^61'), marked.after.replace('  d.', 'd'.repeat(33000)),
    marked.after.replace('  d.', '\\end{equation}\n\\begin{equation}d.'),
    marked.after.replace('  d.', '  d. % hidden'), marked.after.replace('  d.', '  \\frac{d'),
    marked.after.replace('\\end{equation}', '\\end{equation} Extra.')]) {
    const cmp = prepareLatexdiffComparison({before:marked.before, after}, entries.slice(0, 2));
    assert.notEqual(cmp.before, cmp.after);
    assert.ok(cmp.before.includes('\\begin{equation*}'));
  }
});

test('real PDF keeps split display destinations, moved labels and adjacent enumerate deletion in both directions',
  {skip:process.env.RR_TEST_LATEX !== '1'}, async () => {
    for (const reverse of [false, true]) {
      const {source, entries} = splitDisplayFixture(reverse);
      const dir = reverse ? await checkCompiledFixture(source, entries) : await checkCompiledFixture(source, entries, undefined, 1, 15);
      const anchors = await readReviewAnchors(await fs.readFile(path.join(dir, 'review.pdf')), entries.map(e => e.id));
      for (let i = 1; i < anchors.length; i++) {
        const prev = anchors[i-1], curr = anchors[i];
        assert.ok(curr.page > prev.page || (curr.page === prev.page &&
          (curr.y < prev.y || (curr.y === prev.y && curr.x > prev.x))), curr.entryId);
      }
      const tex = (await fs.readFile(path.join(dir, 'review.tex'), 'utf8')).split('\\begin{document}').at(-1)!;
      assert.doesNotMatch(tex, /\\RRpdfguard|%DIFDELCMD/);
      assert.ok(tex.includes(reverse ? '\\RRadd{\\begin{align}' : '\\RRdelblock{\\begin{align*}'));
      assert.ok(tex.includes('\\\\[6pt]'));
      const aux = await fs.readFile(path.join(dir, 'review.aux'), 'utf8');
      assert.equal(aux.split('\\newlabel{eq:move}').length, 2);
      assert.ok(aux.includes('\\newlabel{eq:move}{{' + (reverse ? 1 : 2) + '}'));
      assert.ok(aux.includes('\\newlabel{eq:last}{{' + (reverse ? 2 : 3) + '}'));
      assert.ok(aux.includes('\\newlabel{item:keep}{{2}'));
      assert.doesNotMatch(await fs.readFile(path.join(dir, 'review.log'), 'utf8'),
        /duplicate ignored|multiply defined|undefined references|destination with the same identifier/i);
    }
  });

test('a document with only a label ships one page for its decision',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const source = '\\documentclass{article}\n\\begin{document}\n  \\label{item:old}\n\\end{document}\n';
    const out = await checkCompiledFixture(source, [entry(source, '  \\label{item:old}', '\\label{item:new}')]);
    assert.equal((await PDFDocument.load(await fs.readFile(path.join(out, 'review.pdf')))).getPageCount(), 1);
    assert.match(await fs.readFile(path.join(out,'review.aux'),'utf8'), /\\newlabel\{item:new\}/);
});

test('a standalone label rename builds a PDF and resolves a surviving reference with a warning',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const source = ['\\documentclass{article}', '\\usepackage{cleveref}', '\\begin{document}',
      '\\section{Example}', '  \\label{sec:old}', 'See \\cref{sec:old}.', '\\end{document}', ''].join('\n');
    const edits = [entry(source, '\\label{sec:old}', '\\label{sec:new}', 'rename')];
    assert.deepEqual(prepareLatexdiffComparison(prepareReviewSources(source, edits), edits).aliases.stale, ['sec:old']);
    const output = await checkCompiledFixture(source, edits);
    const aux = await fs.readFile(path.join(output, 'review.aux'),'utf8');
    assert.match(aux,/\\newlabel\{sec:new\}/);
    assert.match(aux,/\\newlabel\{sec:new@cref\}/);
    assert.doesNotMatch(aux,/\\newlabel\{sec:old/);
    assert.doesNotMatch(await fs.readFile(path.join(output,'review.log'),'utf8'), /undefined references|Reference .* undefined|multiply-defined labels/);
    const tex = await fs.readFile(path.join(output,'review.tex'),'utf8');
    assert.equal(tex.split('\\label{sec:new}').length, 2);
    assert.ok(tex.includes('\\RRpdfanchor{rename}\\label{sec:new}\\RRpdfend{rename}'));
});

test('label, reference and prose changes retain independent PDF decisions after earlier decisions',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const baseline = ['\\documentclass{article}', '\\usepackage{amsmath,hyperref,cleveref}', '\\begin{document}',
      'Old introduction.', 'Kept text.', '\\begin{equation}', '  \\label{eq:old}', 'x=2', '\\end{equation}',
      'See \\cref{eq:old}.', 'Old conclusion.', '\\end{document}', ''].join('\n');
    const source = baseline.replace('Old introduction.', 'Current introduction.');
    const request = parseRequestDocument(JSON.stringify({path:'paper.tex', request:[
      {line:4,before:'Old introduction.',after:'Current introduction.',status:'accepted'},
      {line:5,before:'Kept text.',after:'Ignored text.',status:'ignored'},
      {line:7,before:'eq:old',after:'eq:new',status:'pending',reason:'Rename the equation.'},
      {line:8,before:'x=2',after:'x=3',status:'pending'},
      {line:10,before:'\\cref{eq:old}',after:'\\cref{eq:new}',status:'pending'},
      {line:11,before:'Old conclusion.',after:'New conclusion.',status:'pending'},
    ]}));
    const resolved = resolveRequest(request,source,baseline);
    const pending = createTrackedReview(resolved.file,resolved.decisions).entries.filter(x=>x.decision==='pending');
    const entries = pending.map(({hunk,start,end})=>({id:hunk.id,index:resolved.entryIndexByHunkId[hunk.id]!,
      start,end,before:source.slice(start,end),after:hunk.after}));
    const workspaceRoot = await fs.mkdtemp(path.resolve('.codex-labels-'));
    const targetPath = path.join(workspaceRoot,'paper.tex'), outputDirectory = path.join(workspaceRoot,'out');
    await fs.writeFile(targetPath,source);
    const result = await generateLatexReviewPdf({workspaceRoot,targetPath,outputDirectory,source,entries});
    assert.deepEqual(result.anchors.map(a=>a.entryId),entries.map(e=>e.id));
    assert.deepEqual(result.anchors.map(a=>!!a.structureOnly),[true,false,false,false]);
    assert.ok(!result.warnings.some(w=>/undefined|unresolved|multiply|still refers/i.test(w)),JSON.stringify(result.warnings));
    const aux = await fs.readFile(path.join(outputDirectory,'review.aux'),'utf8');
    assert.match(aux,/\\newlabel\{eq:new\}/);
    assert.doesNotMatch(aux,/\\newlabel\{eq:old/);
    const manifest = {format:'revision-request-pdf' as const,formatVersion:1 as const,exportId:'label-test',
      createdAt:new Date().toISOString(),path:request.path,proposalIdentity:resolved.identity,
      sourceHash:createHash('sha256').update(source).digest('hex'),request,
      entries:entries.map(({id,index})=>({id,index,originalDecision:'pending' as const,
        ...(request.request[index].reason ? {reason:request.request[index].reason} : {})}))};
    const bytes = await createPortableReviewPdf(result.pdf,manifest,result.anchors);
    const saved = await updatePortableReviewPdfDecision(bytes,entries[0].id,'accepted');
    const reopened = await readPortableReviewPdf(saved.bytes);
    assert.deepEqual(reopened.manifest, pendingPdfManifest(manifest));
    assert.equal(reopened.manifest.formatVersion, 2);
    assert.deepEqual(reopened.manifest.request.request, request.request.filter(change => change.status === 'pending'));
    assert.deepEqual(reopened.decisions, Object.fromEntries(entries.map(({id},i)=>[id,i?'pending':'accepted'])));
    assert.equal(await fs.readFile(targetPath,'utf8'),source);
});

function listAroundNumberedDisplay() {
  const lead = 'Let $a$ and $b$ be the two constants chosen in the preceding construction.\nThen\n';
  const old = '  X = \\{a+b, a-b\\}.\n';
  const source = ['\\documentclass{article}', '\\usepackage{amsmath,enumitem}', '\\begin{document}',
    lead.trimEnd(), '\\begin{equation} \\label{eq:pair}', old.trimEnd(), '\\end{equation}',
    'Continue here.', '\\end{document}', ''].join('\n');
  const begin = '\\begin{enumerate}[label=(\\alph*)]\n\\item \\label{item:pair}\n{\\color{red}For two solutions we obtain\n';
  const tail = 'where $a$ and $b$ are the two constants chosen in the preceding construction.}\n\\end{enumerate}\n';
  const at = source.indexOf('Continue here.');
  const entries = [entry(source, lead, begin, 'list'),
    {...entry(source, old, '  X = \\{a-b, a+b\\},\n', 'formula'), index: 2},
    {id: 'tail', index: 3, start: at, end: at, before: '', after: tail}];
  return {source, entries};
}

test('a shared equation label keeps repeated prose on opposite sides of a changed display', () => {
  const {source, entries} = listAroundNumberedDisplay();
  const marked = prepareReviewSources(source, entries);
  const diff = prepareLatexdiffComparison(marked, entries);
  const formula = (s: string) => s.split('\\RRpdfanchor{formula}')[1]!.split('\\RRpdfend{formula}')[0]!;
  assert.equal(formula(diff.before), formula(diff.after));
  const {text, misplaced} = diff.restore(diff.after);
  assert.equal(misplaced, undefined);
  assert.equal(text.match(/\\label\{eq:pair\}/g)?.length, 1);
  assert.ok(formula(text).includes('a\\RRdelmath{+}\\,\\RRadd{-}b'));
  assert.ok(formula(text).includes('a\\RRdelmath{-}\\,\\RRadd{+}b'));
  assert.equal(diff.restore(diff.after.replace('\\RRpdfguard{end0formula}', '')).misplaced?.id, 'formula');
  for (const changed of [
    marked.after.replace('eq:pair', 'eq:other'),
    marked.after.replace('eq:pair}', 'eq:pair} x+'),
    marked.after.replace(entries[1].after, '\\frac{a}\n'),
    marked.after.replace(entries[1].after, '\\unknown{a}\n'),
  ]) {
    const unsafe = prepareLatexdiffComparison({...marked, after: changed}, entries);
    assert.notEqual(formula(unsafe.before), formula(unsafe.after));
  }
});

test('whole deletions expose prior review ink without losing the original IDs or requiring math', () => {
  const statement = '\\begin{proposition}\\label{old}Delete this result.\\end{proposition}';
  const proof = '\\begin{proof}Observe this.\\end{proof}';
  const parts = ['  \\reviewadd{' + statement + '}', '\\reviewadd {' + proof + '}\n',
    '\\reviewadd{Remove this sentence.}', '{\\color{red}' + statement.replace('old', 'other') + '}', proof.replace('Observe', 'Check')];
  const source = ['\\begin{document}', '\\reviewadd{Keep this blue.}', ...parts, '\\end{document}'].join('\n');
  const entries = parts.map((part, index) => ({...entry(source, part, '', 'del' + index), index}));
  const marked = prepareReviewSources(source, entries);
  assert.ok(marked.before.includes(parts[0]));
  for (const attempt of [0, 1, 2, 3]) {
    const diff = prepareLatexdiffComparison(marked, entries, attempt, 1);
    assert.equal(diff.before, diff.after);
    const restored = diff.restore(diff.after);
    assert.equal(restored.misplaced, undefined);
    assert.ok(restored.text.includes('\\reviewadd{Keep this blue.}'));
    const expected = [statement, proof, 'Remove this sentence.', statement.replace('old', 'other'), parts[4]];
    for (const [i, body] of expected.entries()) {
      const region = restored.text.split('\\RRpdfanchor{del' + i + '}')[1]!.split('\\RRpdfend{del' + i + '}')[0]!;
      assert.ok(region.includes('\\DIFdel{' + body), region);
      assert.doesNotMatch(region, /\\reviewadd|\\RRadd|\\DIFadd/);
    }
    assert.ok(diff.restore(diff.after.replace(/\\RRpdfguard\{(?:block1|end0del1)\}/, '')).misplaced);
  }
});

test('a prior addition must cover the complete deletion before its wrapper can be removed', () => {
  const block = '\\begin{lemma}An old result.\\end{lemma}';
  for (const old of ['\\reviewadd{' + block, '\\reviewadd{' + block + '} More.',
    '\\reviewadd{' + block + '}\\reviewadd{Other.}', '\\reviewaddition{' + block + '}',
    '\\other{\\reviewadd{' + block + '}}', '\\reviewadd{\\input{external}}']) {
    const source = '\\begin{document}\n' + old + '\n\\end{document}';
    const entries = [entry(source, old, '')];
    const diff = prepareLatexdiffComparison(prepareReviewSources(source, entries), entries);
    assert.ok(diff.before.includes(old), old);
  }
});

test('intact review boundaries cannot validate a fully commented-out deletion', () => {
  const old = '\\custom{Lost words.}';
  const source = '\\begin{document}\n' + old + '\n\\end{document}';
  const changes = [entry(source, old, '')];
  const diff = prepareLatexdiffComparison(prepareReviewSources(source, changes), changes);
  const swallowed = '\\DIFdelbegin %DIFDELCMD < ' + old + '\n\\DIFdelend ';
  assert.equal(diff.restore(diff.before.replace(old, swallowed)).misplaced?.id, changes[0].id);
  const visible = swallowed.replace('\\DIFdelend', '\\DIFdel{Lost words.}\\DIFdelend');
  assert.equal(diff.restore(diff.before.replace(old, visible)).misplaced, undefined);
});

test('real PDF strikes deleted statements, proof, displays and inline text inside prior additions',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const parts = [
    '\\reviewadd{\\begin{proposition}\\label{old}Obsolete result.\\begin{equation*}x=1.\\end{equation*}\\end{proposition}}',
    '\\reviewadd{\\begin{proof}Old proof.\\begin{align*}y&=2,\\\\z&=3.\\end{align*}\\end{proof}}\n',
    '\\reviewadd{The equivalence of \\textup{\\ref{keep}} and this condition\nfollows from $x=1$.}',
    '\\reviewadd{\\begin{equation*}b=17.\\end{equation*}}',
    'Remove this \\reviewadd{blue word} too.\n',
    'Ordinary deletion.',
    'Keep this replacement.',
  ];
  const source = ['\\documentclass{article}', '\\usepackage{amsmath,amsthm,xcolor}',
    '\\newcommand{\\reviewadd}[1]{{\\color{blue}#1}}', '\\newtheorem{proposition}{Proposition}',
    '\\begin{document}', '\\section{Intro}\\label{keep}', '\\reviewadd{Still blue.}', ...parts, '\\end{document}', ''].join('\n');
  const entries = parts.map((part, index) =>
    ({...entry(source, part, index === parts.length - 1 ? 'Keep this edit.' : '', 'del' + index), index}));
  const dir = await checkCompiledFixture(source, entries);
  const body = (await fs.readFile(path.join(dir, 'review.tex'), 'utf8')).split('\\begin{document}')[1]!;
  assert.ok(body.includes('\\reviewadd{Still blue.}'));
  const region = (i: number) => body.split('\\RRpdfanchor{del' + i + '}')[1]!.split('\\RRpdfend{del' + i + '}')[0]!;
  assert.match(region(0), /\\RRdelblock\{\\begin\{proposition\}.*Obsolete result.*x=1/);
  assert.match(region(1), /\\RRdelblock\{\\begin\{proof\}Old proof.*y&=2.*z&=3/);
  assert.match(region(2), /\\DIFdel\{The equivalence of [\s\S]*\\ref\{keep\}[\s\S]*follows from \$x=1\$/);
  assert.match(region(3), /\\RRdelblock\{\\begin\{equation\*\}.*b=17/);
  assert.match(region(4), /\\DIFdel\{blue word/);
  assert.match(region(5), /\\DIFdel\{Ordinary deletion/);
  assert.match(region(6), /\\DIFdel\{replacement\}[\s\S]*\\DIFadd\{edit\}/);
  assert.doesNotMatch(body, /%DIFDELCMD [^\n]*\\reviewadd/);
});

test('deleted multiline prose stays separate from a later item with repeated words', async () => {
  const paragraph = 'Take $x^{\\kind}$ as in \\eqref{eq:start} and choose two distinct points.\n' +
    'The construction gives the same value at both points.\n';
  const display = '\\begin{equation}y=2\\end{equation}\n';
  const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\newcommand{\\kind}{k}', '\\begin{document}',
    '\\begin{equation}\\label{eq:start}x=1\\end{equation}', paragraph.trimEnd(), display.trimEnd(),
    'Next step.', '\\end{document}', ''].join('\n');
  const changes = [entry(source, paragraph, '', 'prose'), {...entry(source, display, '', 'display'), index: 1},
    {...entry(source, 'Next step.', '\\begin{enumerate}\n\\item ' + paragraph + '\\end{enumerate}', 'list'), index: 2}];
  const diff = prepareLatexdiffComparison(prepareReviewSources(source, changes), changes);
  assert.ok(!diff.before.includes(paragraph));
  assert.ok(diff.after.includes(paragraph));
  const restored = diff.restore(diff.after);
  assert.equal(restored.misplaced, undefined);
  assert.ok(restored.text.includes('\\RRpdfanchor{prose}\\DIFdel{' + paragraph + '}\\RRpdfend{prose}'));
  assert.equal(restored.text.split(paragraph).length, 3);
  assert.equal(diff.restore(diff.after.replace('\\RRpdfguard{end0prose}', '')).misplaced?.id, 'prose');
  if (process.env.RR_TEST_LATEX === '1') {
    const output = await checkCompiledFixture(source, changes);
    const body = (await fs.readFile(path.join(output, 'review.tex'), 'utf8')).split('\\begin{document}')[1]!;
    assert.match(body, /\\RRpdfanchor\{prose\}[\s\S]*x\^\{\\kind\}[\s\S]*\\RRpdfend\{prose\}/);
    assert.match(body, /\\RRpdfanchor\{list\}[\s\S]*\\item[\s\S]*x\^\{\\kind\}[\s\S]*\\RRpdfend\{list\}/);
  }
});

test('multiline deletion guards reject unsafe prose and incomplete formulas', () => {
  for (const part of ['a $x', 'a $\\frac{x}$', 'a $\\left(x$', 'a $$x$$', 'a $x\\label{a}$', 'a % note',
    'a \\verb|x|', 'a\n', 'a \\unknown{x}']) {
    const old = 'Let ' + part + '\ncontinue here.\n';
    const source = article.replace('Old paragraph has an old phrase.\n', () => old);
    const changes = [entry(source, old, '')];
    const diff = prepareLatexdiffComparison(prepareReviewSources(source, changes), changes);
    assert.ok(diff.before.includes(old), part);
  }
});

test('a trailing group close stays outside a deleted equation and its live label', async () => {
  const removed = '\\begin{equation}\\label{eq:kept}\n\\begin{aligned}x&=1\\\\y&=2\\end{aligned}\n\\end{equation}}\n';
  const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}',
    '{\\color{red}Old introduction.', removed.trimEnd(), '\\begin{equation}\\label{eq:kept}z=3\\end{equation}',
    'See \\eqref{eq:kept}.', '\\end{document}', ''].join('\n');
  const changes = [entry(source, '{\\color{red}Old introduction.\n', 'New introduction.\n', 'intro'),
    {...entry(source, removed, '', 'obsolete'), index: 1}];
  const diff = prepareLatexdiffComparison(prepareReviewSources(source, changes), changes);
  assert.match(diff.before, /\\RRpdfguard\{anchor1obsolete\}\}\s*\\RRpdfend\{obsolete\}/);
  for (const input of [diff.before, diff.after]) {
    const restored = diff.restore(input);
    assert.equal(restored.misplaced, undefined);
    assert.equal(restored.text.match(/\\label\{eq:kept\}/g)?.length, 1);
    assert.match(restored.text, /\\begin\{displaymath\}[\s\S]*\\begin\{aligned\}x&=1/);
  }
  if (process.env.RR_TEST_LATEX === '1') {
    const output = await checkCompiledFixture(source, changes);
    const aux = await fs.readFile(path.join(output, 'review.aux'), 'utf8');
    assert.equal(aux.match(/\\newlabel\{eq:kept\}/g)?.length, 1);
    assert.match(aux, /\\newlabel\{eq:kept\}\{\{1\}/);
  }
});

test('real PDF keeps the list, labeled display and following insertion independently reviewable',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const {source, entries} = listAroundNumberedDisplay();
    const output = await checkCompiledFixture(source, entries);
    const tex = await fs.readFile(path.join(output, 'review.tex'), 'utf8');
    const body = tex.slice(tex.indexOf('\\begin{document}'));
    assert.doesNotMatch(body, /\\RRpdfguard/);
    assert.deepEqual([...body.matchAll(/\\RRpdf(anchor|end)\{(\w+)\}/g)].map(m=>m[1]+':'+m[2]),
      entries.flatMap(e=>['anchor:'+e.id,'end:'+e.id]));
    assert.match(body, /\\begin\{enumerate\}[\s\S]*\\item[\s\S]*\\label\{eq:pair\}[\s\S]*\\end\{enumerate\}/);
    assert.equal(body.match(/\\label\{eq:pair\}/g)?.length, 1);
    assert.match(body, /\\RRdelmath\{\+\}\\,\\RRadd\{-\}/);
  });

test('real PDF preserves deleted cases rows and unbraced accents in a replacement alignment',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const entries = [entry(displayPaper, oldCases, newAtom, 'cases'),
    {...entry(displayPaper, oldDisplay, newDisplay, 'taylor'), index: 1}];
  const output = await checkCompiledFixture(displayPaper, entries);
  const tex = (await fs.readFile(path.join(output, 'review.tex'), 'utf8')).replace(/\r\n/g, '\n');
  const region = tex.split('\\RRpdfanchor{cases}')[1]!.split('\\RRpdfend{cases}')[0]!;
  assert.match(region, /\\begin\{array\}[\s\S]*\\end\{cases\}[\s\S]*\\\\\[4pt\]\\displaystyle\\RRadd[\s\S]*\\end\{array\}/);
  assert.equal(region.match(/\\DIFdel\{/g)?.length, 6);
  assert.ok(region.replace(/\\DIFdel\{([^{}]*)\}/g, '$1').includes(oldCases));
  assert.ok(region.includes('\\RRadd{' + newAtom + '}'));
  const placed = oldDisplay.replace(/\\begin\{[^}]+\}/, '$&\\RRpdfplacedestination ');
  assert.ok(tex.includes('\\RRpdfwithdisplay{\\RRpdfanchor{taylor}}\\RRdelblock{' + placed + '}\\RRadd{' + newDisplay + '}\\RRpdfend{taylor}'));
  assert.doesNotMatch(tex, /\\d{1,3}ot\s*\\DIF/);
});

test('real PDF retains complete deleted accents in otherwise unchanged math environments',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const old = '\\widehat{g}(m+h)+\\widehat{g}(m-h)+\\dot{u}(t)\n';
  const source = displayPaper.replace(oldDisplay, '\\begin{equation*}\n' + old + '\\end{equation*}\n');
  const output = await checkCompiledFixture(source, [entry(source, old, 'D(t)=x+y\n')]);
  const tex = (await fs.readFile(path.join(output, 'review.tex'), 'utf8')).replace(/(?<!\\)%[^\r\n]*/g, '');
  assert.equal(tex.match(/\\widehat\{g\}/g)?.length, 2);
  assert.ok(tex.includes('\\dot{u}'));
});

function fractionFixture(nl = '\n') {
  const num = '    \\frac{\\tau_{\\sigma, z}(t) + \\tau_{\\sigma, z}(s)}';
  const den = '    {\\hat{s}(t)^{-1} + \\hat{s}(s)^{-1}}.';
  const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}',
    '\\begin{equation*}', '    \\frac{\\widehat{\\gamma}(t) - \\widehat{\\gamma}(s)}{t-s}', '    =',
    num, den, '\\end{equation*}', '\\end{document}', ''].join(nl);
  return {source, num, den,
    top: entry(source, num + nl, num.replaceAll('\\tau_{\\sigma, z}', '\\widehat{\\tau}') + nl, 'top'),
    bottom: entry(source, den + nl, den.replace('{s}', '{u}') + nl, 'bottom')};
}

test('split fraction argument guards preserve the original spans, exact ID order and shared terms', () => {
  for (const nl of ['\n', '\r\n']) {
    const {source, top, bottom, num, den} = fractionFixture(nl);
    for (const entries of [[top], [bottom], [top, {...bottom, index: 1}]]) {
      const marked = prepareReviewSources(source, entries);
      const comparison = prepareLatexdiffComparison(marked, entries);
      assert.equal(comparison.before, comparison.after);
      const {text, misplaced} = comparison.restore(comparison.before);
      assert.equal(misplaced, undefined);
      assert.ok(text.includes('\\frac{\\widehat{\\gamma}(t) - \\widehat{\\gamma}(s)}{t-s}'));
      const change = '\\RRdelmath{\\tau_{\\sigma, z}}\\,\\RRadd{\\widehat{\\tau}}';
      const numerator = entries.includes(top)
        ? '    \\frac{\\RRpdfanchor{top}' + change + '(t) + ' + change + '(s)\\RRpdfend{top}}' : num;
      const denominator = entries.some(e => e.id === 'bottom')
        ? '    {\\RRpdfanchor{bottom}\\hat{\\RRdelmath{s}\\,\\RRadd{u}}(t)^{-1} + \\hat{s}(s)^{-1}\\RRpdfend{bottom}}.' : den;
      assert.ok(text.includes(numerator + nl + denominator), text);
      assert.equal(top.before, num + nl);
      assert.equal(top.end, bottom.start);
      assert.equal(marked.before.replace(/\\RRpdf(?:anchor|end)\{\w+\}/g, ''), source);
      for (const e of entries) {
        const guard = '\\RRpdfguard{end1' + e.id + '}';
        assert.equal(comparison.restore(comparison.before.replace(guard, '')).misplaced?.id, e.id);
        assert.ok(comparison.restore(comparison.before.replace(guard, guard + guard)).misplaced);
      }
    }
  }
});

test('two adjacent edits in a nested fraction stay within the innermost arguments', () => {
  const source = ['\\begin{document}', '\\begin{equation*}', '\\frac{\\frac{m}', '{n}}',
    '{k}', '\\end{equation*}', '\\end{document}'].join('\n');
  const entries = [entry(source, '{m}', '{a}', 'm'), {...entry(source, '{n}', '{b}', 'n'), index: 1}];
  const comparison = prepareLatexdiffComparison(prepareReviewSources(source, entries), entries);
  assert.equal(comparison.before, comparison.after);
  const {text, misplaced} = comparison.restore(comparison.before);
  assert.equal(misplaced, undefined);
  assert.ok(text.includes('\\frac{\\frac{\\RRpdfanchor{m}\\RRdelmath{m}\\,\\RRadd{a}\\RRpdfend{m}}\n'
    + '{\\RRpdfanchor{n}\\RRdelmath{n}\\,\\RRadd{b}\\RRpdfend{n}}}\n{k}'));
});

test('only complete argument pairs are considered, not ordinary groups or malformed fractions', () => {
  for (const [old, next, rest] of [
    ['\\frac{a}', '\\frac{b}', '+{c}'], ['\\hat{a}', '\\hat{b}', '{c}'],
    ['\\frac{a}', '\\frac{b}', '{c'], ['\\frac{a}', '\\frac{b}', '% comment only'],
  ]) {
    const source = ['\\begin{document}', '\\begin{equation*}', old, rest, '\\end{equation*}', '\\end{document}'].join('\n');
    const entries = [entry(source, old, next)];
    const comparison = prepareLatexdiffComparison(prepareReviewSources(source, entries), entries);
    assert.notEqual(comparison.before, comparison.after);
    assert.ok(comparison.before.includes(old) && comparison.after.includes(next));
  }
});

test('prefix and suffix edits keep both split arguments and all IDs, even outside the math delta grammar', () => {
  for (const nl of ['\n', '\r\n']) for (const macro of ['frac', 'dfrac', 'tfrac', 'binom', 'overset']) {
    const top = '    \\' + macro + '{\\sgn(c(t)) |\\nabla^- E_t|(u(t))} % literal }';
    const bottom = '      {\\sqrt{1+x^2}}';
    const source = ['\\begin{document}', '\\begin{equation*}', top, bottom, '\\end{equation*}', '\\end{document}'].join(nl);
    const a = entry(source, top + nl, top.replace('\\' + macro, 'p(t)=\\' + macro) + nl, 'a');
    const b = entry(source, bottom, bottom + ' = q', 'b');
    for (const entries of [[a], [b], [a, {...b, index: 1}]]) {
      const marked = prepareReviewSources(source, entries);
      const comparison = prepareLatexdiffComparison(marked, entries);
      for (const side of ['before', 'after'] as const) {
        const {text, misplaced} = comparison.restore(comparison[side]);
        assert.equal(misplaced, undefined);
        const strip = (value: string) => value.replace(/\\RRpdf(?:end|anchor)\{\w+\}/g, '');
        assert.equal(strip(text), strip(marked[side]));
        assert.ok(text.includes('(u(t))' + (entries.includes(a) ? '\\RRpdfend{a}' : '') + '} % literal }' + nl
          + '      {' + (entries.some(e => e.id === 'b') ? '\\RRpdfanchor{b}' : '') + '\\sqrt{1+x^2}}'));
      }
    }
  }
});

test('combined prefix and numerator edits preserve both changes and a changed fraction command', () => {
  for (const [old, next] of [['X=\\frac{a}', 'Y=\\frac{b}'], ['\\frac{a}', '\\dfrac{b}']]) {
    const source = ['\\begin{document}', '\\begin{equation*}', old, '{c}', '\\end{equation*}', '\\end{document}'].join('\n');
    const entries = [entry(source, old, next)];
    const comparison = prepareLatexdiffComparison(prepareReviewSources(source, entries), entries);
    for (const side of ['before', 'after'] as const) {
      const {text, misplaced} = comparison.restore(comparison[side]);
      assert.equal(misplaced, undefined);
      if (old.startsWith('X')) {
        assert.ok(text.includes((side === 'before' ? 'X' : 'Y') + '=\\frac{\\RRdelmath{a}\\,\\RRadd{b}\\RRpdfend{change_one}}\n{c}'));
      } else {
        assert.ok(text.includes('\\RRdelmath{\\frac{a}\n{c}}\\,\\RRadd{\\dfrac{b}\n{c}}'));
      }
    }
  }
});

const groupedRhs = '  k\\tan\\left(2\\arctan\\left(\\frac{x}{s}\\right)-\\arctan\\left(\\dfrac{y}{s}\\right)\\right).';
const shorterRhs = '  r\\tan\\left(2\\arctan\\frac{a}{r}-\\arctan\\frac{b}{r}\\right)';
const oldFunction = '  F_{n+1}\\left(f(x),g(x)\\right),';
const newFunction = '  F_r(a,b)\n  = G_r(a,b).';
const oldInterval = '  u := \\tfrac{1}{2}\n  \\in \\left(-\\frac{a}{b},\\frac{a}{b}\\right).';
const newInterval = '  h(x,y)\\to h(a,b) = z';
const tailPaper = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}',
  '\\begin{equation}\\label{eq:keep}', '  p(x)', '  =', groupedRhs, '\\end{equation}',
  '\\begin{equation*}', '  y =', oldFunction, '\\end{equation*}',
  '\\begin{displaymath}', oldInterval, '\\end{displaymath}', '\\end{document}', ''].join('\n');
const tailChanges = [entry(tailPaper, '  p(x)', '  q(x)', 'lhs'), entry(tailPaper, groupedRhs, shorterRhs, 'rhs'),
  entry(tailPaper, oldFunction, newFunction, 'function'), entry(tailPaper, oldInterval, newInterval, 'interval')]
  .map((e,index) => ({...e,index}));

function checkDisplayTails(body: string) {
  assert.deepEqual([...body.matchAll(/\\RRpdf(anchor|end)\{(\w+)\}/g)].map(m => m[1] + m[2]),
    tailChanges.flatMap(e => ['anchor' + e.id, 'end' + e.id]));
  assert.equal(body.split('\\label{eq:keep}').length, 2);
  for (const change of tailChanges.slice(1)) {
    const marked = body.split('\\RRpdfanchor{' + change.id + '}')[1]!.split('\\RRpdfend{' + change.id + '}')[0]!;
    assert.ok(marked.includes('\\RRdelmath{' + change.before.trim() + '}'));
    assert.ok(marked.includes('\\RRadd{' + change.after.trim() + '}'));
    assert.doesNotMatch(marked, /%DIFDELCMD|\\RRpdfguard/);
  }
}

test('display tails preserve both grouping levels, multiline replacements and adjacent IDs', () => {
  const comparison = prepareLatexdiffComparison(prepareReviewSources(tailPaper, tailChanges), tailChanges);
  const restored = comparison.restore(comparison.after);
  assert.equal(restored.misplaced, undefined);
  checkDisplayTails(restored.text);
  assert.ok(comparison.restore(comparison.after.replace('\\RRpdfend{rhs}', '')).misplaced);
});

test('display protection excludes prose, alignment tabs, broken groups and partial arguments', () => {
  const old = '\\left(f(x)\\right)';
  const changed = (before: string, after: string, open = '\\[', close = '\\]') => {
    const paper = ['\\begin{document}', open, before, close, '\\end{document}'].join('\n');
    const entries = [entry(paper, before, after)];
    const comparison = prepareLatexdiffComparison(prepareReviewSources(paper, entries), entries);
    return comparison.before !== comparison.after;
  };
  assert.equal(changed(old, 'g(x)'), false, 'the two guarded copies match inside a complete display');
  assert.ok(changed(old, 'g(x)', '', ''));
  assert.ok(changed(old, 'g(x)', '\\[', '+ z\n\\]'));
  assert.ok(changed(old, 'g(x)', '\\begin{equation}', '\\end{displaymath}'));
  assert.ok(changed('\\left(f(x)', 'g(x)'));
  assert.ok(changed('\\frac{\\left(x}{y\\right)}' + old, 'a'));
  for (const invalid of ['\\left(F=' + oldCases, 'F=' + oldCases.replace('a &', '\\frac{x} &'),
    'F=' + oldCases.replace('b &', '\\left(b &'), 'F=' + oldCases.replace('c &', '\\tag{1}c &'),
    'F=' + oldCases.replace('\\end{cases}', ''), 'F=' + oldCases + '+x']) {
    assert.ok(changed(old, invalid.trim()));
    assert.ok(changed(invalid.trim(), old));
  }
  for (const invalid of ['a&b', 'a\\\\b', 'a\\right)', '\\left(a', '\\middle|', '\\frac{x}',
    '\\dfrac{a}{\\tfrac{b}}', '\\label{other}x', 'x^', '_x', '\\tag{1}x', 'x'.repeat(33000)]) {
    assert.ok(changed(old, invalid), invalid.slice(0, 30));
  }
});

test('real PDF keeps both rows when nested delimiters disappear from an equation or display',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const output = await checkCompiledFixture(tailPaper, tailChanges);
    const tex = await fs.readFile(path.join(output, 'review.tex'), 'utf8');
    checkDisplayTails(tex.split('\\begin{document}').at(-1)!);
  });

test('real PDF keeps paired delimiters, nested fractions, deleted content and compact script destinations',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const first = '  \\dfrac{\\partial_v^{\\kind}\\left( g(x) \\right)}{\\|v\\|}';
    const second = '  \\tfrac{\\left|\\left\\langle \\Op x,y\\right\\rangle + \\Op z\\right|}{\\frac{a}{b}} = 1.';
    const third = '  \\dfrac{\\left( x+y \\right)}{z}';
    const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\newcommand{\\kind}{K}',
      '\\newcommand{\\Op}{D}', '\\begin{document}', '\\begin{equation}', '  R =', first, '\\end{equation}',
      '\\[', second, '\\]', '\\[', third, '\\]', '\\end{document}', ''].join('\r\n');
    const entries = [entry(source, 'v^', '{v,\\lambda}^', 'script'),
      entry(source, second, second.replaceAll('\\Op', '\\Op_{\\mu}'), 'twice'),
      entry(source, third, '  \\dfrac{\\left[ 3x \\right]}{z}', 'changed')].map((e, index) => ({...e, index}));
    const output = await checkCompiledFixture(source, entries);
    const body = (await fs.readFile(path.join(output, 'review.tex'), 'utf8')).split('\\begin{document}').at(-1)!;
    assert.ok(body.includes(first.trim().replace('_v', '_{v\\RRadd{,\\lambda}}')));
    assert.equal(body.match(/\\Op_\{\\RRadd\{\\mu\}\}/g)?.length, 2);
    assert.equal(body.match(/\\tfrac\{/g)?.length, 1);
    assert.match(body, /\\DIFdel\{\\dfrac\{\\left\( x\+y \\right\)\}\{z\}/);
    assert.match(body, /\\DIFadd\{\\dfrac\{\\left\[ 3x \\right\]\}\{z\}/);
    assert.doesNotMatch(body, /%DIFDELCMD.*\\[dt]?frac|\\RRpdfguard/);
    assert.deepEqual([...body.matchAll(/\\RRpdf(anchor|end)\{(\w+)\}/g)].map(m => m[1] + m[2]),
      entries.flatMap(e => ['anchor' + e.id, 'end' + e.id]));
});

test('real PDF keeps independent decisions on multiline macros with changed surroundings and nested arguments',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\DeclareMathOperator{\\sgn}{sgn}',
      '\\begin{document}', '\\begin{equation*}', '    \\frac{\\sgn(c(t)) |\\nabla^- E_t|(u(t))}',
      '    {\\sqrt{1+x^2}}', '\\end{equation*}',
      '\\[', '\\dfrac{x}', '{\\sgn(t)}', '\\]',
      '\\[', '\\frac{\\tfrac{a}', '{b}}', '{c}', '\\]',
      '\\[', '\\frac{m}', '{n} + \\frac{r}', '{s}', '\\]',
      '\\[', '\\frac{u}', '{v}', '\\]',
      '\\[', '\\frac{k}', '{l}', '\\]',
      '\\[', '\\frac', '{\\sgn(f)}', '{g}', '\\]', '\\end{document}', ''].join('\r\n');
    const entries = [
      entry(source, '    \\frac{\\sgn', '    p(t)=\\frac{\\sgn', 'prefix'),
      entry(source, '{\\sgn(t)}', '{\\sgn(t)} = c', 'suffix'),
      entry(source, '\\frac{\\tfrac{a}', 'z=\\frac{\\tfrac{d}', 'inner'),
      entry(source, '{b}}', '{e}}', 'next'),
      entry(source, '{c}\r\n', '{c} + q\r\n', 'outer'),
      entry(source, '{n} + \\frac{r}', '{i} + \\frac{j}', 'both'),
      entry(source, '\\frac{u}', '\\dfrac{w}', 'style'),
      entry(source, '\\frac{k}', '\\dfrac{k}', 'switch'),
      entry(source, '{l}', '{s}', 'lower'),
      entry(source, '{\\sgn(f)}', '{\\sgn(h)}', 'separate'),
    ].map((change, index) => ({...change, index}));
    const out = await checkCompiledFixture(source, entries);
    const tex = (await fs.readFile(path.join(out, 'review.tex'), 'utf8')).split('\\begin{document}').at(-1)!;
    assert.match(tex, /\\DIFadd\{p\(t\)=\}.*\\frac\{\\sgn.*\\RRpdfend\{prefix\}\}\s*\{\\sqrt/);
    assert.match(tex, /\\dfrac\{x\}\s*\{\\RRpdfanchor\{suffix\}\\sgn\(t\)\}.*= c/);
    assert.match(tex, /\\tfrac\{\\RRdelmath\{a\}.*\\RRadd\{d\}\\RRpdfend\{inner\}\}\s*\{\\RRpdfanchor\{next\}/);
    assert.match(tex, /\\RRpdfend\{next\}\}\}\s*\{\\RRpdfanchor\{outer\}c\}/);
    assert.match(tex, /\\RRpdfanchor\{both\}\\RRdelmath\{n\}.*\\RRadd\{i\}\} \+ \\frac\{\\RRdelmath\{r\}.*\\RRadd\{j\}\\RRpdfend\{both\}/);
    assert.match(tex, /\\RRdelmath\{\\frac\{u\}\s*\{v\}\}.*\\RRadd\{\\dfrac\{w\}\s*\{v\}\}/);
    assert.match(tex, /\\RRdelmath\{\\frac\{k\}\s*\{l\}\}.*\\RRadd\{\\dfrac\{k\\RRpdfend\{switch\}\}\s*\{\\RRpdfanchor\{lower\}s\}\}/);
    assert.match(tex, /\\frac\s*\{\\RRpdfanchor\{separate\}\\RRdelmath\{\\sgn\(f\)\}.*\\RRadd\{\\sgn\(h\)\}\\RRpdfend\{separate\}\}\s*\{g\}/);
    assert.doesNotMatch(tex, /\\RRpdfguard/);
    assert.deepEqual([...tex.matchAll(/\\RRpdf(anchor|end)\{(\w+)\}/g)].map(m => m[1] + m[2]),
      entries.flatMap(e => ['anchor' + e.id, 'end' + e.id]));
});

test('real PDF keeps a split fraction intact with independent numerator, denominator and nested changes',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const {source: first, top, den} = fractionFixture('\r\n');
    const source = first.replace('\\end{document}', [
      '\\begin{equation*}', 'Q=\\dfrac{p}', '  {q+1}.', '\\end{equation*}',
      '\\begin{equation*}', 'R=\\frac{\\tfrac{x}{y}+u}', '  {v+2}', '\\end{equation*}',
      'Inline $\\frac{1+\\frac{m}', ' {n}}{d}$ finishes here.', '\\end{document}',
    ].join('\r\n'));
    const entries = [top, entry(source, 'q+1', 'q+3', 'den'),
      entry(source, '{x}{y}', '{z}{y}', 'nested'), entry(source, 'v+2', 'v+4', 'next'),
      entry(source, '{m}', '{k}', 'inner')].map((e,index) => ({...e,index}));
    const out = await checkCompiledFixture(source, entries);
    const body = (await fs.readFile(path.join(out,'review.tex'),'utf8')).split('\\begin{document}').at(-1)!;
    assert.equal(body.split(den.trim()).length, 2);
    assert.match(body, /\\frac\{\\RRpdfanchor\{top\}.*\\RRpdfend\{top\}\}\s*\{\\hat/);
    assert.match(body, /\\dfrac\{p\}\s*\{\\RRpdfanchor\{den\}q\+\\RRdelmath\{1\}/);
    assert.match(body, /\\frac\{\\RRpdfanchor\{nested\}\\tfrac\{\\RRdelmath\{x\}.*\}\{y\}\+u\\RRpdfend\{nested\}\}\s*\{\\RRpdfanchor\{next\}/);
    assert.match(body, /\$\\frac\{1\+\\frac\{\\RRpdfanchor\{inner\}.*\\RRpdfend\{inner\}\}\s*\{n\}\}\{d\}\$/);
    assert.doesNotMatch(body,/\\RRpdfguard/);
    assert.deepEqual([...body.matchAll(/\\RRpdf(anchor|end)\{(\w+)\}/g)].map(m => m[1]+m[2]),
      entries.flatMap(e=>['anchor'+e.id,'end'+e.id]));
    const anchors = await readReviewAnchors(await fs.readFile(path.join(out, 'review.pdf')), entries.map(e=>e.id));
    assert.ok(anchors[2].y > anchors[3].y, 'numerator and denominator must have independent destinations');
});

test('real PDF keeps a new fraction intact when its denominator starts on a separate line',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const untouched = '\\(\\frac{x}\n   {y}\\)';
  const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}',
    untouched, 'The proof follows by substitution.', '\\end{document}', ''].join('\n');
  const proof = ['The proof uses the following identity.', '\\begin{equation*}',
    '  R = \\frac{a\\sqrt{1+b^2}+b\\sqrt{1+a^2}}',
    '          {\\sqrt{1+a^2}+\\sqrt{1+b^2}}.', '\\end{equation*}'].join('\n');
  const output = await checkCompiledFixture(source, [entry(source, 'The proof follows by substitution.', proof)]);
  const snapshot = await fs.readFile(path.join(output, 'after', 'paper.tex'), 'utf8');
  assert.ok(snapshot.includes('\\sqrt{1+a^2}}{\\sqrt{1+a^2}+\\sqrt{1+b^2}}'));
  assert.ok(snapshot.includes(untouched), 'Keep unmodified math outside review marks exactly as written.');
});

test('real PDF separates repeated wording across changed and inserted displays',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}',
    '\\begin{enumerate}', '\\item \\label{item:one}',
    'The map $F(t)$ is a norming functional for $v(t)$, i.e.,',
    '\\begin{equation*}', '  \\|F(t)\\| = F(t)v(t) = 1.', '\\end{equation*}', '',
    '\\item The next estimate follows.',
    'This is where the last equality follows from the preceding formula.',
    'Since $r>0$, the function $g$ attains its maximum at $r$.',
    '\\end{enumerate}', '\\end{document}', ''].join('\n');
  const insert = (at: string, after: string, id: string) => {
    const start = source.indexOf(at); assert.ok(start >= 0);
    return {id, start, end: start, before: '', after};
  };
  const entries = [
    entry(source, 'is a norming functional for $v(t)$, i.e.,', 'satisfies', 'intro'),
    entry(source, '\\|F(t)\\| = F(t)v(t) = 1.', 'F(t)v_z(t) = 1.', 'formula'),
    insert('\n\\item The next', 'If $z=1$, then $F(t)$ is a norming functional for $v_1(t)$.\n', 'case'),
    entry(source, 'This is where the last equality follows from the preceding formula.',
      'Suppose $r>0$. By the inequality, we obtain', 'previous'),
    insert('Since $r>0$', '\\begin{equation*}\n  g(r) \\ge 1.\n\\end{equation*}\n', 'display'),
    entry(source, 'Since $r>0$,', 'This is where the last inequality follows from the preceding formula.\nThus,', 'next'),
  ].map((item, index) => ({...item, index}));
  const output = await checkCompiledFixture(source, entries);
  const text = await fs.readFile(path.join(output, 'review.tex'), 'utf8');
  assert.doesNotMatch(text, /\\RRpdfguard/);
  const markers = [...text.matchAll(/\\RRpdf(anchor|end)\{([a-z]+)\}/g)].map(match => match[1] + ':' + match[2]);
  assert.deepEqual(markers, entries.flatMap(({id}) => ['anchor:' + id, 'end:' + id]));
  assert.match(text, /\\RRpdfanchor\{formula\}[\s\S]*?\\DIFadd[\s\S]*?\\RRpdfend\{formula\}/);
});

test('real PDF preserves a two-line proof heading and changes after a grouped proof opening',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const {source, entries} = proofHeading();
  const grouped = source.replace('\\begin{document}', '\\usepackage{amsthm,xcolor}\r\n\\begin{document}')
    .replace('Next paragraph.', '{\\color{blue}\r\n\\begin{proof}\r\nOld claim.\r\n\\end{proof}}');
  const changes = [
    entry(grouped, '\\ref{EV2}', '\\ref{EV4}', 'heading'),
    {...entry(grouped, '{\\color{blue}\r\n\\begin{proof}', '\\begin{proof}', 'opening'), index: 1},
    {...entry(grouped, 'Old claim.', 'Revised claim.', 'claim'), index: 2},
    {...entry(grouped, '\\end{proof}}', '\\end{proof}', 'closing'), index: 3},
  ];
  for (const [tex, edits] of [[source, entries], [grouped, changes]] as const) {
    const output = await checkCompiledFixture(tex, edits);
    const text = await fs.readFile(path.join(output, 'review.tex'), 'utf8');
    const body = text.slice(text.indexOf('\\begin{document}'));
    assert.doesNotMatch(body, /\\RRpdfguard|\\begin\{equation/);
    assert.equal(body.match(/\\ref\{EV1\}/g)?.length, 1);
    assert.match(body, /\\RRpdfanchor\{heading\}[^$]*\\ref\{EV2\}[^$]*\\ref\{EV4\}[^$]*\$\.\}\s*\\RRpdfend\{heading\}/);
    for (const {id} of edits) for (const kind of ['anchor','end']) {
      assert.equal(body.split('\\RRpdf' + kind + '{' + id + '}').length - 1, 1);
    }
  }
});

test('real PDF restores inline math delimiters around multiple changes without duplicating destinations',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}',
    '\\begin{enumerate}', '\\item', '  $f_a(t)', '   =', '   g_a(t) + h(t)$.',
    '\\item', '  \\(p_a(x)', '   =', '   q_a(x) + r(x)\\).', '\\end{enumerate}', '\\end{document}', ''].join('\n');
  const entries = ['f','g','p','q'].map((name, index) => ({
    ...entry(source, name + '_a', name + '_{a,b}', name), index
  }));
  const output = await checkCompiledFixture(source, entries);
  const text = await fs.readFile(path.join(output, 'review.tex'), 'utf8');
  const body = text.slice(text.indexOf('\\begin{document}'));
  assert.doesNotMatch(body, /\\RRpdfguard|\\begin\{equation/);
  assert.equal(body.split('$').length - 1, 2);
  assert.equal(body.split('\\(').length - 1, 1);
  assert.equal(body.split('\\)').length - 1, 1);
  for (const {id} of entries) for (const kind of ['anchor','end']) {
    assert.equal(body.split('\\RRpdf' + kind + '{' + id + '}').length - 1, 1);
  }
});

test('real PDF reports pre-existing duplicate labels and their cleveref companions once',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const label = 'eq:unchanged_' + 'a'.repeat(65); // MiKTeX wraps these diagnostics.
  const source = ['\\documentclass{article}', '\\usepackage{color}', '\\usepackage{cleveref}', '\\begin{document}',
    '{\\color{blue}', '\\section{One}\\label{' + label + '}', 'Old prose.', '\\section{Two}\\label{' + label + '}', '}',
    '\\end{document}', ''].join('\n');
  const workspace = await fs.mkdtemp(path.resolve('.codex-review-duplicate-'));
  const targetPath = path.join(workspace, 'paper.tex');
  await fs.writeFile(targetPath, source);
  const result = await generateLatexReviewPdf({workspaceRoot:workspace, targetPath, source,
    entries:[entry(source,'Old prose.','New prose.')], outputDirectory:path.join(workspace,'.codex-review-output')});
  assert.equal(result.anchors.length,1);
  assert.equal(result.warnings[0], 'Duplicate label (' + label + '). Some reference numbers or links may be incorrect.');
  assert.doesNotMatch(result.warnings.join('\n'), /@cref|multiply.defined/);
  assert.equal(await fs.readFile(targetPath, 'utf8'),source);
});

test('real PDF warns about new and ambiguous duplicate labels without blocking review',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const workspace = await fs.mkdtemp(path.resolve('.codex-review-duplicate-'));
  const targetPath = path.join(workspace,'paper.tex');
  for (const [name, second, old, replacement] of [
    ['rename', '\\section{Two}\\label{two}', '\\label{two}', '\\label{one}'],
    ['new', '\\section{Two}', 'Old prose.', 'New prose.\\label{one}'],
    ['modified', '\\section{Two}\\label{one}', 'Two', 'Updated'],
    ['dynamic', '\\section{Two}\\secondlabel', 'Old prose.', 'New prose.'],
  ] as const) {
    const source = ['\\documentclass{article}', '\\newcommand{\\secondlabel}{\\label{one}}', '\\begin{document}',
      '\\section{One}\\label{one}', 'Old prose.', second, '\\end{document}', ''].join('\n');
    await fs.writeFile(targetPath,source);
    const change = entry(source, old, replacement);
    const result = await generateLatexReviewPdf({workspaceRoot:workspace, targetPath, source,
      entries:[change], outputDirectory:path.join(workspace,'.codex-'+name)});
    assert.deepEqual(result.anchors.map(a => a.entryId), [change.id], name);
    assert.match(result.warnings[0]!, /Duplicate label \(one\).*reference numbers or links may be incorrect/, name);
    assert.equal((await PDFDocument.load(result.pdf)).getPageCount(), 1, name);
    assert.equal(await fs.readFile(targetPath,'utf8'),source);
  }
});

test('only deleted references to a retired equation receive a private number', async () => {
  const equation = '\\begin{equation}\\label{eq:gone}x=1\\end{equation}\n';
  const proof = 'Use \\eqref{eq:gone} and \\cref{eq:gone} here.\n';
  const source = String.raw`\documentclass{article}
\usepackage{amsmath,hyperref,cleveref}
\begin{document}
\begin{equation}\label{eq:first}a=0\end{equation}
${equation}${proof}\begin{equation}\label{eq:next}b=2\end{equation}
See \eqref{eq:next}.
\end{document}
`;
  const removal = entry(source, equation, '', 'gone');
  const entries = [removal, {...entry(source, proof, '', 'proof'), index: 1}];
  const compare = (changes: PdfReviewSourceEntry[]) => {
    const diff = prepareLatexdiffComparison(prepareReviewSources(source, changes), changes);
    return diff.restore(diff.before);
  };
  // Don't mask an actual stale reference in the proposed document.
  assert.doesNotMatch(compare([removal]).text, /\\RRpdfdeletedequation/);
  assert.equal(compare(entries).labels?.get('eq:gone'), 'rrdeleted:eq:gone');
  if (process.env.RR_TEST_LATEX !== '1') return;
  const dir = await checkCompiledFixture(source, entries);
  const aux = await fs.readFile(path.join(dir, 'review.aux'), 'utf8');
  assert.ok(aux.includes('\\newlabel{rrdeleted:eq:gone}{{D1}'));
  assert.ok(aux.includes('\\newlabel{rrdeleted:eq:gone@cref}'));
  assert.ok(aux.includes('\\newlabel{eq:next}{{2}'));
  assert.ok(!aux.includes('\\newlabel{eq:gone}'));
  assert.doesNotMatch(await fs.readFile(path.join(dir, 'review.log'), 'utf8'), /undefined references|multiply defined|duplicate ignored/);
});

function duplicateStatementDeletion() {
  const lemma = String.raw`\begin{lemma}\label{lem:shared}
Discard this bound.
\begin{align}
  x &= y \label{eq:shared}\\
  y &= z \notag
\end{align}
\end{lemma}
`;
  const theorem = String.raw`\begin{theorem}\label[theorem]{thm:shared}
Discard this consequence of \cref{lem:shared,sec:keep} and \eqref{eq:shared}.
\end{theorem}
`;
  const source = String.raw`\documentclass{article}
\usepackage{amsmath,hyperref,cleveref}
\newtheorem{lemma}{Lemma}
\newtheorem{theorem}{Theorem}
\begin{document}
\section{Bounds}\label{sec:keep}
${(lemma + theorem).replaceAll('Discard', 'Keep')}
${lemma}
${theorem}
See \ref{thm:shared}.
\section{Appendix}\label{sec:appendix}
\end{document}
`;
  const entries = [entry(source, lemma, '', 'oldlemma'), {...entry(source, theorem, '', 'oldtheorem'), index: 1}];
  return {source, entries};
}

test('deleting one of two statements isolates only the old labels, including nested align rows', () => {
  const {source, entries} = duplicateStatementDeletion();
  const comparison = prepareLatexdiffComparison(prepareReviewSources(source, entries), entries);
  for (const side of [comparison.before, comparison.after]) {
    const restored = comparison.restore(side);
    assert.equal(restored.misplaced, undefined);
    assert.deepEqual(Object.fromEntries(restored.labels ?? []), {
      'lem:shared': 'rrdeleted:lem:shared', 'eq:shared': 'rrdeleted:eq:shared', 'thm:shared': 'rrdeleted:thm:shared',
    });
  }
});

test('ambiguous deleted targets and a pre-existing private key cannot claim a label', () => {
  const {source, entries} = duplicateStatementDeletion();
  const labels = (text: string, changes: PdfReviewSourceEntry[]) => {
    const comparison = prepareLatexdiffComparison(prepareReviewSources(text, changes), changes);
    return comparison.restore(comparison.before).labels;
  };
  const collision = source.replace('\\end{document}', '\\label{rrdeleted:lem:shared}\n\\end{document}');
  assert.equal(labels(collision, entries)?.has('lem:shared'), false);
  const extra = '\\begin{lemma}\\label{lem:shared}Another deletion.\\end{lemma}\n';
  const repeated = source.replace('\\end{document}', extra + '\\end{document}');
  const changes = [...entries, {...entry(repeated, extra, '', 'extra'), index: 2}];
  assert.equal(labels(repeated, changes)?.has('lem:shared'), false);
});

test('real PDF gives deleted duplicate statements distinct links and keeps surviving references live',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const {source, entries} = duplicateStatementDeletion();
  const directory = await checkCompiledFixture(source, entries);
  const tex = await fs.readFile(path.join(directory, 'review.tex'), 'utf8');
  assert.ok(tex.includes('Keep this consequence of \\cref{lem:shared,sec:keep} and \\eqref{eq:shared}.'));
  assert.ok(tex.includes('Discard this consequence of \\cref{rrdeleted:lem:shared,sec:keep} and \\eqref{rrdeleted:eq:shared}.'));
  assert.ok(tex.includes('See \\ref{thm:shared}.'));
  for (const env of ['lemma','theorem']) assert.ok(tex.includes('\\RRdelblock{\\begin{' + env + '}'));
  const aux = (await fs.readFile(path.join(directory, 'review.aux'), 'utf8')).split(/\r?\n/);
  const destinations = new Set<string>();
  for (const key of ['lem:shared', 'eq:shared', 'thm:shared']) {
    for (const [name, number] of [[key, '1'], ['rrdeleted:' + key, '2']]) {
      const rows = aux.filter(line => line.startsWith('\\newlabel{' + name + '}'));
      assert.equal(rows.length, 1, name);
      assert.ok(rows[0].startsWith('\\newlabel{' + name + '}{{' + number + '}'), rows[0]);
      const destination = rows[0].match(/\}\{([^{}]+)\}\{\}\}$/)?.[1];
      assert.ok(destination && !destinations.has(destination), rows[0]);
      destinations.add(destination);
      assert.equal(aux.filter(line => line.startsWith('\\newlabel{' + name + '@cref}')).length, 1, name);
    }
  }
  const log = await fs.readFile(path.join(directory, 'review.log'), 'utf8');
  assert.doesNotMatch(log, /undefined references|Reference .* undefined|multiply-defined labels|duplicate ignored/);
});

test('real PDF reports a live duplicate even when a statement with the same key is deleted',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const {source, entries} = duplicateStatementDeletion();
  entries.push({...entry(source, '\\label{sec:appendix}', '\\label{lem:shared}', 'newduplicate'), index: 2});
  const workspaceRoot = await fs.mkdtemp(path.resolve('.codex-review-duplicate-'));
  const targetPath = path.join(workspaceRoot, 'paper.tex');
  await fs.writeFile(targetPath, source);
  const result = await generateLatexReviewPdf({workspaceRoot, targetPath, source, entries,
    outputDirectory:path.join(workspaceRoot,'.codex-review-output')});
  assert.deepEqual(result.anchors.map(a => a.entryId), entries.map(e => e.id));
  assert.match(result.warnings[0]!, /Duplicate label.*lem:shared/);
  assert.doesNotMatch(result.warnings.join('\n'), /@cref|multiply.defined/);
});

function statementChanges() {
  const common = 'The uniform approximation controls every coefficient because each term can be estimated separately.';
  const theorem = String.raw`\begin{theorem}[Old statement]\label{thm:bound}
OLD assertion. ${common}
\begin{equation}\label{eq:bound}a=b+c\end{equation}
\end{theorem}
`;
  const proof = String.raw`\begin{proof}
By \ref{thm:bound}, \eqref{eq:bound} and \ref{sec:keep}, the bound follows.
\begin{multline*}
a+b+c\\
=d+e
\end{multline*}
\end{proof}
`;
  const source = String.raw`\documentclass{article}
\usepackage{amsmath}
\usepackage[amsmath,thmmarks]{ntheorem}
\newtheorem{theorem}{Theorem}
\theoremstyle{nonumberplain}
\newtheorem{proof}{Proof}
\AddToHook{env/theorem/before}{\newpage}
\begin{document}
\section{Estimates}\label{sec:keep}
Original introduction.

${theorem}
${proof}
Conclusion.
\end{document}
`;
  function insert(at: number, after: string, id: string) {
    return {id, start: at, end: at, before: '', after};
  }
  const at = source.indexOf('Conclusion.');
  const entries = [
    entry(source, 'Original introduction.', 'Revised introduction.', 'intro'),
    insert(source.indexOf(theorem) - 1, theorem.replace('Old statement', 'New statement').replace('OLD', 'NEW'), 'newthm'),
    entry(source, theorem, '', 'oldthm'),
    insert(source.indexOf(proof) - 1, proof.replace('the bound follows', 'this proves the estimate'), 'newproof'),
    entry(source, proof, '', 'oldproof'),
    insert(at, 'Consequently, we obtain\n', 'lead'),
    insert(at, '\\begin{equation*}d=e\\end{equation*}\n', 'display'),
    insert(at, 'as claimed.\n', 'tail'),
  ].map((change, index) => ({...change, index}));
  return {source, entries};
}

test('complete one-sided statements require both adjacent guards and restore only their own content', () => {
  const {source, entries} = statementChanges();
  const comparison = prepareLatexdiffComparison(prepareReviewSources(source, entries), entries);
  for (const side of [comparison.before, comparison.after]) {
    assert.doesNotMatch(side, /OLD assertion|NEW assertion/);
    assert.equal(comparison.restore(side).misplaced, undefined);
    for (const broken of [
      side.replace('\\RRpdfend{newthm}', ''),
      side.replace('\\RRpdfanchor{oldthm}', '%\\RRpdfanchor{oldthm}'),
      side.replace('\\RRpdfend{oldproof}', 'stray material\\RRpdfend{oldproof}'),
    ]) assert.ok(comparison.restore(broken).misplaced);
  }
});

test('real PDF keeps adjacent inserted and deleted theorems and proofs separate, including shared labels',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const {source, entries} = statementChanges();
  const directory = await checkCompiledFixture(source, entries);
  const anchors = await readReviewAnchors(await fs.readFile(path.join(directory, 'review.pdf')), ['intro','newthm','oldthm']);
  assert.deepEqual(anchors.map(a => a.page), [0, 1, 2], 'Each destination follows its theorem onto the new page.');
  const text = await fs.readFile(path.join(directory, 'review.tex'), 'utf8');
  const body = text.slice(text.indexOf('\\begin{document}'));
  assert.doesNotMatch(body, /\\RRpdfguard/);
  assert.deepEqual([...body.matchAll(/\\RRpdf(anchor|end)\{(\w+)\}/g)].map(m => m[1] + ':' + m[2]),
    entries.flatMap(e => ['anchor:' + e.id, 'end:' + e.id]));
  const region = (id: string) => body.split('\\RRpdfanchor{' + id + '}')[1]!.split('\\RRpdfend{' + id + '}')[0]!;
  assert.match(region('newthm'), /\\RRadd\{\\begin\{theorem\}.*\\label\{thm:bound\}[\s\S]*NEW assertion/);
  assert.match(region('oldthm'), /\\RRdelblock\{\\begin\{theorem\}.*\\label\{rrdeleted:thm:bound\}[\s\S]*OLD assertion/);
  assert.ok(region('newproof').includes('\\eqref{eq:bound}'));
  assert.ok(region('oldproof').includes('\\eqref{rrdeleted:eq:bound} and \\ref{sec:keep}'));
  assert.match(region('lead'), /Consequently/);
  assert.match(region('display'), /d=e/);
  assert.match(region('tail'), /as claimed/);
  assert.doesNotMatch(await fs.readFile(path.join(directory,'review.log'),'utf8'), /undefined references|multiply defined/);
});

test('deleted display passages keep shared prose in its own review entry', async () => {
  const retired = '    Consider the following bound.\n\\begin{equation}\\label{eq:old} a<b \\end{equation}\nIt is strict.\n';
  const shared = 'For each positive integer we can apply the same estimate separately before taking the limit.';
  const removed = shared + '\n\\begin{displaymath} x<y \\end{displaymath}\nThis proves \\eqref{eq:old}.\n';
  const colored = '{\\color{red} Here is a consequence.\n\\begin{corollary}\\label{cor:old} We have $x<y$.\\end{corollary}\n'
    + '\\begin{proof} Observe that\n\\begin{displaymath} x<z<y \\end{displaymath}\nThis suffices.\\end{proof}}\n';
  const source = ['\\documentclass{article}', '\\usepackage{amsmath,amsthm,xcolor,hyperref,cleveref}',
    '\\newtheorem{corollary}{Corollary}', '\\begin{document}', '\\begin{equation}a=0\\end{equation}',
    retired + 'Previous argument.', removed + 'The result follows.', colored + '\\begin{equation}\\label{eq:live} b=2\\end{equation}',
    '\\end{document}', ''].join('\n');
  const entries = [entry(source, retired, '', 'first'), entry(source, 'Previous argument.', shared, 'updated'),
    entry(source, removed, '', 'removed'), entry(source, colored, '', 'colored')].map((change, index) => ({...change, index}));
  const diff = prepareLatexdiffComparison(prepareReviewSources(source, entries), entries);
  for (const side of [diff.before, diff.after]) {
    assert.doesNotMatch(side, /x<y|This proves|Here is a consequence|eq:old/);
    const restored = diff.restore(side);
    assert.equal(restored.misplaced, undefined);
    assert.equal(restored.labels?.get('eq:old'), 'rrdeleted:eq:old');
    assert.ok(restored.text.includes('\\RRpdfend{updated}\\RRpdfanchor{removed}\\DIFdel{' + removed + '}\\RRpdfend{removed}'));
    assert.ok(restored.text.includes('\\begin{corollary}\\label{cor:old}'));
    assert.ok(diff.restore(side.replace('\\RRpdfanchor{removed}', '%\\RRpdfanchor{removed}')).misplaced);
    assert.ok(diff.restore(side.replace('\\RRpdfend{removed}', '')).misplaced);
  }
  if (process.env.RR_TEST_LATEX !== '1') return;
  const dir = await checkCompiledFixture(source, entries);
  const aux = await fs.readFile(path.join(dir, 'review.aux'), 'utf8');
  assert.ok(aux.includes('\\newlabel{rrdeleted:eq:old}{{D1}'));
  assert.ok(aux.includes('\\newlabel{eq:live}{{2}'));
  const review = await fs.readFile(path.join(dir, 'review.tex'), 'utf8');
  assert.ok(review.includes('\\eqref{rrdeleted:eq:old}'));
  assert.ok(review.includes('\\begin{corollary}\\label{cor:old}'));
  assert.ok(review.includes('\\RRpdfwithtext{\\RRpdfanchor{first}}\\RRdelblock{    Consider'));
  assert.ok(review.includes('\\RRpdfwithtext{\\RRpdfanchor{colored}}\\RRdelblock{ Here'));
  // The final period is common to the old and new wording.
  assert.equal(review.split(shared.slice(0, -1)).length - 1, 2);
});

test('deleted display passages leave ambiguous fragments and active equation references for normal comparison', () => {
  const display = '\\begin{displaymath}x=y\\end{displaymath}';
  for (const part of ['Ordinary prose.', 'Missing end \\begin{displaymath}x=y', 'Open $x ' + display,
    'Wrapped \\emph{' + display + '}', 'Unknown \\begin{custom}' + display + '\\end{custom}',
    'Verbatim \\verb|word| ' + display, '{\\color{red} Partial ' + display + '} More.',
    'Stray ' + display + '\\label{eq:stray}', 'Title \\section{Obsolete}' + display, 'Count \\stepcounter{equation}' + display,
    'Several \\begin{equation}x=0\\end{equation}\\begin{equation}\\label{eq:gone}y=0\\end{equation}',
    'Unlabelled \\begin{equation}x=y\\end{equation}\\begin{lemma}\\label{lem:old}ABC\\end{lemma}',
    'Still referenced \\begin{equation}\\label{eq:live}x=y\\end{equation}']) {
    const source = '\\begin{document}\n' + part + '\nSee \\eqref{eq:live}.\n\\end{document}\n';
    const entries = [entry(source, part + '\n', '')];
    const comparison = prepareLatexdiffComparison(prepareReviewSources(source, entries), entries);
    assert.ok(comparison.before.includes(part.replace('\\color{red}', '\\relax{}')), part);
    assert.doesNotMatch(comparison.restore(comparison.before).text, /\\RRpdfdeletedequation/);
  }
});

test('MCP comparison recovery protects only matching unchanged contexts and preserves ordered guards', async () => {
  const group = '{' + 'Shorter braced context. '.repeat(60) + '}';
  const paragraph = 'Ordinary repeated words. '.repeat(100);
  const source = ['\\documentclass{article}', '\\begin{document}', 'Introduction.', '', group, '',
    paragraph, '', 'Conclusion.', '\\end{document}', ''].join('\n');
  const entries = [entry(source, 'Introduction.', 'Overview.', 'first'),
    {...entry(source, 'Conclusion.', 'Summary.', 'last'), index: 1}];
  const marked = prepareReviewSources(source, entries);
  assert.equal(prepareLatexdiffComparison(marked, entries).before, marked.before);
  const first = prepareLatexdiffComparison(marked, entries, 1);
  assert.ok(first.before.includes(paragraph) && !first.before.includes(group));
  const second = prepareLatexdiffComparison(marked, entries, 2);
  assert.equal(second.before, second.after);
  assert.doesNotMatch(second.before, /Shorter braced context|Ordinary repeated words|Introduction/);
  const restored = second.restore(second.before);
  assert.equal(restored.misplaced, undefined);
  assert.ok(restored.text.includes(group) && restored.text.includes(paragraph));
  assert.ok(restored.text.includes('\\DIFdel{Introduction.} \\RRadd{Overview.}'));
  for (const token of ['\\RRpdfguard{context0}', '\\RRpdfguard{context1}', '\\RRpdfanchor{first}', '\\RRpdfend{last}']) {
    assert.ok(second.before.includes(token));
    for (const broken of ['', '%' + token, token + token]) assert.ok(second.restore(second.before.replace(token, broken)).misplaced);
  }
  for (const edit of ['Ordinary repeated words.', 'Shorter braced context.', '\\input{extra}']) {
    const changed = prepareLatexdiffComparison({...marked, after: marked.after.replace('Ordinary repeated words.', edit + 'Different.')}, entries, 3);
    assert.ok(changed.after.includes('Different.'));
    assert.ok(changed.before.includes(paragraph));
  }
  assert.throws(() => prepareLatexdiffComparison(marked, entries, 4), /Invalid PDF/);
  if (process.env.RR_TEST_LATEX !== '1') return;
  const dir = await checkCompiledFixture(source, entries, undefined, 2);
  const tex = await fs.readFile(path.join(dir, 'review.tex'), 'utf8');
  assert.equal(tex.split(group).length - 1, 1);
  assert.equal(tex.split(paragraph).length - 1, 1);
  assert.doesNotMatch(tex, /\\RRpdfguard/);
});

test('MCP comparison recovery leaves incomplete math, macro arguments, restricted commands and labels visible to validation', () => {
  const compare = (from: string, to: string, prefix = '', suffix = '', recovery = 3) => {
    const source = ['\\documentclass{article}', '\\begin{document}', prefix, from, suffix, '\\end{document}'].join('\n');
    const entries = [entry(source, from, to)];
    return prepareLatexdiffComparison(prepareReviewSources(source, entries), entries, recovery);
  };
  for (const [old, next, prefix, suffix] of [
    ['Old sentence.', 'New sentence.', '\\emph{', '}'],
    ['Old sentence.', 'New sentence.', '\\begin{align}', '\\end{align}'],
    ['Old $x$ here.', 'Replacement $y.'],
    ['Old $x$ here.', 'Replacement $\\frac{y}$.'],
    ['Old sentence.', 'New \\unknown{command}.'],
    ['Old sentence.', 'New sentence. % trailing'],
    ['\\begin{equation}\\label{a}x=1\\end{equation}', '\\begin{equation}\\label{b}x=2\\end{equation}'],
    ['\\begin{equation}x=1\\end{equation}', '\\begin{equation}\\frac{1}\\end{equation}'],
  ]) {
    const diff = compare(old, next, prefix, suffix);
    assert.ok(diff.before.includes(old) && diff.after.includes(next), next);
  }
  assert.throws(() => compare('Old sentence.', '\\input{extra}'), /file access/);
  const old = 'Write $x$ here.', next = 'The point $\\frac{u}{v}$ is valid.';
  const first = compare(old, next, '', '', 1);
  assert.ok(first.before.includes(old));
  const second = compare(old, next, '', '', 2);
  assert.equal(second.before, second.after);
  assert.ok(second.restore(second.after).text.includes('\\DIFdel{' + old + '} \\RRadd{' + next + '}'));
  const common = compare('Let $a + b$ be positive.', 'Let $c + b$ stay positive.');
  assert.ok(common.restore(common.after).text.includes('Let \\DIFdel{$a + b$ be} \\RRadd{$c + b$ stay} positive.'));
});

test('MCP comparison recovery preserves supported inline math and the equation label in a real PDF',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const old = 'Write $x$ here.', next = 'The point $\\frac{u}{v}$ is valid.';
  const formula = '\\begin{equation}\\label{eq:test}x=1\\end{equation}';
  const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}', old, formula,
    'See \\eqref{eq:test}.', '\\end{document}', ''].join('\n');
  const entries = [entry(source, old, next, 'prose'), {...entry(source, 'x=1', 'x=2', 'formula'), index: 1}];
  const dir = await checkCompiledFixture(source, entries, undefined, 3);
  const tex = await fs.readFile(path.join(dir, 'review.tex'), 'utf8');
  assert.ok(tex.includes('\\DIFdel{' + old + '} \\RRadd{' + next + '}'));
  assert.match(tex, /\\RRdelblock\{\\begin\{displaymath\}\\RRpdfplacedestination\s+x=1\\end\{displaymath\}/);
  assert.ok(tex.includes('\\RRadd{' + formula.replace('x=1', 'x=2') + '\n}'));
  assert.equal(tex.split('\\label{eq:test}').length - 1, 1);
  assert.ok((await fs.readFile(path.join(dir, 'review.aux'), 'utf8')).includes('\\newlabel{eq:test}{{1}'));
});

function nearbyMathChanges() {
  const prose = 'Earlier $x$ is positive.';
  const deleted = '\\begin{displaymath}\na=b-c\n\\end{displaymath}\n';
  const added = '\\begin{equation}\\label{eq:added}\n\\left(\\frac{x}{y}\\right)=z\n\\end{equation}\n';
  const source = ['\\documentclass{article}', '\\usepackage{amsmath,xcolor}', '\\begin{document}',
    'Far introduction.', 'Unchanged text. '.repeat(40), '{\\color{red}', prose, deleted.trimEnd(),
    'Following $x$ remains.', '}', '\\begin{equation}\\label{eq:old}', 'a=2', '\\end{equation}',
    'End of example.', '\\end{document}', ''].join('\n');
  const at = source.indexOf('Following');
  const entries = [
    entry(source, 'Far introduction.', 'Updated introduction.', 'far'),
    entry(source, prose, 'Now $y$ is negative.', 'prose'),
    entry(source, deleted, '', 'removed'),
    {id:'added', start:at, end:at, before:'', after:added},
    entry(source, 'Following $x$ remains.', 'Following $x$ changes.', 'following'),
    entry(source, '\\label{eq:old}', '\\label{eq:new}', 'label')
  ].map((change, i) => ({...change, index: 2 * i + 1}));
  return {source, entries, added};
}

test('targeted comparison recovery isolates neighboring math and ink without merging decisions', () => {
  const {source, entries, added} = nearbyMathChanges();
  const marked = prepareReviewSources(source, entries);
  const target = entries[3].index;
  const first = prepareLatexdiffComparison(marked, entries, 1, target);
  assert.ok(first.after.includes('Now $y$') && !first.after.includes(added));
  const retry = prepareLatexdiffComparison(marked, entries, 3, target);
  assert.ok(retry.before.includes('Far introduction.') && retry.after.includes('Updated introduction.'));
  assert.ok(!retry.after.includes('Now $y$') && !retry.before.includes('a=b-c'));
  assert.ok(retry.labelEntries.has(5));
  const {text, misplaced} = retry.restore(retry.after);
  assert.equal(misplaced, undefined);
  assert.deepEqual([...text.matchAll(/\\RRpdf(anchor|end)\{([\w-]+)\}/g)].map(m => m[1]+':'+m[2]),
    entries.flatMap(e => ['anchor:'+e.id, 'end:'+e.id]));
  assert.ok(text.includes('\\DIFdel{Earlier $x$ is positive.} \\RRadd{Now $y$ is negative.}'));
  assert.ok(text.includes('\\RRadd{' + added + '}'));
  assert.match(text, /\\DIFdel\{\\begin\{displaymath\}\s*a=b-c/);
  assert.ok(text.includes('\\label{eq:new}') && !text.includes('\\label{eq:old}'));
  const token = '\\RRpdfguard{block3}';
  assert.ok(retry.after.includes(token));
  for (const replacement of ['', '%' + token, token + token, '\\RRpdfguard{block1}',
    '\\DIFdel{' + token + '}', '\\DIFaddbegin ' + token + '\\DIFaddend ', '$' + token + '$']) {
    assert.equal(retry.restore(retry.after.replace(token, replacement)).misplaced?.id, 'added');
  }
  assert.throws(() => prepareLatexdiffComparison(marked, entries, 2, 4), /no longer pending/);
});

test('recovery retains separate failed display bodies and never swallows a partial argument', () => {
  const one = '\\frac{x+y}{2} = \\left(z-\\frac12\\right)(x-y).';
  const two = '\\left\\|x\\right\\|^2 + \\left\\|y\\right\\|^2 = 1.';
  const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}',
    '\\begin{displaymath}', one, '\\end{displaymath}', 'Unchanged text. '.repeat(45),
    '\\begin{equation}', two, '\\end{equation}', '\\end{document}', ''].join('\n');
  const entries = [{...entry(source,one,'\\left(a-\\frac12\\right)b = c.','earlier'),index:6},
    {...entry(source,two,'\\left\\|a\\right\\|^2 = \\left\\|b\\right\\|^2.','later'),index:16}];
  const marked = prepareReviewSources(source, entries);
  const first = prepareLatexdiffComparison(marked, entries, 1, 6);
  assert.ok(!first.before.includes(one) && first.before.includes(two));
  const second = prepareLatexdiffComparison(marked, entries, 2, 16, [6]);
  assert.equal(second.before, second.after);
  const restored = second.restore(second.after);
  assert.equal(restored.misplaced, undefined);
  for (const change of entries) {
    assert.ok(restored.text.includes('\\RRdelmath{' + change.before + '}'));
    assert.ok(restored.text.includes('\\RRadd{' + change.after + '}'));
  }
  for (const invalid of ['\\frac{a}', '\\left(a', 'x&y', '\\unknown{a}', '\\label{other}x', 'x^']) {
    const partial = prepareLatexdiffComparison({...marked,after:marked.after.replace(entries[0].after,invalid)}, entries, 1, 6);
    assert.ok(partial.after.includes(invalid));
  }
});

test('recovery protects the entire body of a changed align* only when every cell is complete', async () => {
  const old = 'x&=\\left(\\frac{u}{v}\\right)^2\\\\\ny&=z\n';
  const next = 'x&=\\frac12\\\\\ny&=2z\n';
  const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}', 'Before.',
    '\\begin{align*}', old + '\\end{align*}', 'After.', '\\end{document}', ''].join('\n');
  const entries = [entry(source,old,next,'rows')];
  const marked = prepareReviewSources(source,entries);
  const restored = prepareLatexdiffComparison(marked,entries,1,0);
  assert.equal(restored.before, restored.after);
  const result = restored.restore(restored.after);
  assert.equal(result.misplaced, undefined);
  assert.ok(result.text.includes('\\DIFdel{\\begin{align*}\n' + old + '\\end{align*}}'));
  assert.ok(result.text.includes('\\RRadd{\\begin{align*}\n' + next + '\\end{align*}}'));
  for (const invalid of ['x&=\\frac{a}\n','x&=\\left(3\\\\y&=v\\right)\n','x&=y\\label{unsafe}\n']) {
    const broken = prepareLatexdiffComparison({...marked,after:marked.after.replace(next,invalid)},entries,1,0);
    assert.ok(broken.after.includes(invalid));
  }
  const partial = entry(source,'y&=z','y&=2z','row');
  const single = prepareLatexdiffComparison(prepareReviewSources(source,[partial]),[partial],1,0);
  assert.ok(single.before.includes(old.trim().split('\n')[0]) && single.after.includes(partial.after));
  if (process.env.RR_TEST_LATEX === '1') await checkCompiledFixture(source,entries,undefined,1,0);
});

test('targeted comparison recovery protects only complete bracketed displays', async () => {
  const removed = '\\[a=b\\]\n', added = '\\[c=d\\]\n';
  const source = ['\\documentclass{article}', '\\begin{document}', 'Before.', removed.trimEnd(),
    'After.', '\\end{document}', ''].join('\n');
  const at = source.indexOf('After.');
  const entries = [entry(source, removed, '', 'deleted'), {id:'new', index:1, start:at, end:at, before:'', after:added}];
  const marked = prepareReviewSources(source, entries);
  const retry = prepareLatexdiffComparison(marked, entries, 2, 1);
  assert.equal(retry.before, retry.after);
  const {text, misplaced} = retry.restore(retry.after);
  assert.equal(misplaced, undefined);
  assert.ok(text.includes('\\DIFdel{' + removed + '}') && text.includes('\\RRadd{' + added + '}'));
  const partial = prepareLatexdiffComparison({...marked, after:marked.after.replace(added, '\\[c=d\n')}, entries, 2, 1);
  assert.ok(partial.after.includes('\\[c=d'));
  if (process.env.RR_TEST_LATEX === '1') await checkCompiledFixture(source, entries, undefined, 2, 1);
});

test('targeted comparison recovery compiles adjacent colored prose, removed and inserted displays and a renamed label',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const {source, entries} = nearbyMathChanges();
  const dir = await checkCompiledFixture(source, entries, undefined, 3, entries[3].index);
  const tex = await fs.readFile(path.join(dir, 'review.tex'), 'utf8');
  const body = tex.slice(tex.indexOf('\\begin{document}'));
  assert.ok(body.includes('a=b-c') && body.includes('\\left(\\frac{x}{y}\\right)=z'));
  assert.ok(body.includes('Earlier $x$') && body.includes('Now $y$'));
  assert.ok(!body.includes('\\RRpdfguard'));
  const aux = await fs.readFile(path.join(dir, 'review.aux'), 'utf8');
  assert.ok(aux.includes('\\newlabel{eq:added}{{1}') && aux.includes('\\newlabel{eq:new}{{2}'));
});

test('MCP comparison recovery reports compiler errors at a unique changed line only', async t => {
  const input = await temporaryBuild(t);
  const proc = require('node:child_process') as typeof import('node:child_process'), spawn = proc.spawn;
  const logs: string[] = [];
  let location = '\\RRadd{New}';
  t.mock.method(proc, 'spawn', ((command: string, args: string[], options: import('node:child_process').SpawnOptions) => {
    if (/latexdiff/.test(command)) {
      assert.ok(args.includes('--math-markup=coarse'));
      return spawn(process.execPath, ['-e', 'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))', args.at(-1)!], options);
    }
    if (args.includes('--version')) return spawn(process.execPath, ['--version'], options);
    return spawn(process.execPath, ['-e',
      'const lines=require("fs").readFileSync("review.tex","utf8").split("\\n");' +
      'const line=lines.findIndex(v=>v.includes(process.argv[1]))+1;' +
      'console.error("review.tex:"+line+": Undefined control sequence.");process.exitCode=1;', location], options);
  }) as typeof proc.spawn);
  const compile = (suffix: string) => generateLatexReviewPdf({...input, outputDirectory: input.outputDirectory + suffix,
    recoveryAttempt: 1}, undefined, undefined, line => logs.push(line));
  await assert.rejects(compile('target'), /change 1 at source line 4.*Undefined control sequence/);
  assert.match(logs.join('\n'), /\[recovery 1\]/);
  location = '\\RRpdfend{change_one}';
  await assert.rejects(compile('crossing'), (error: Error) => {
    assert.match(error.message, /Undefined control sequence/);
    assert.doesNotMatch(error.message, /change 1 at source line/);
    return true;
  });
  location = 'a&=b+c';
  await assert.rejects(compile('unrelated'), (error: Error) => {
    assert.match(error.message, /Undefined control sequence/);
    assert.doesNotMatch(error.message, /change 1 at source line/);
    return true;
  });
});

test('ambiguous cross-entry prose moves identify the source line and produce no review PDF',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const moved = 'The uniform approximation controls every coefficient in the expansion '
    + 'because each term can be estimated separately before taking the limit of the finite sum';
  const source = ['\\documentclass{article}', '\\begin{document}', 'First bound.', 'Middle bound.',
    moved + '.', 'End.', '\\end{document}', ''].join('\n');
  const entries = [entry(source, 'First bound.', moved + '.', 'intro'),
    entry(source, 'Middle bound.', 'The estimate follows.', 'middle'),
    entry(source, moved + '.\n', '', 'removed')].map((change, index) => ({...change, index}));
  await checkCompiledFixture(source, entries, /change 1 at source line 3/i);
  const dir = await checkCompiledFixture(source, entries, undefined, 1);
  const tex = await fs.readFile(path.join(dir, 'review.tex'), 'utf8');
  assert.ok(tex.includes('\\DIFdel{First bound.} \\RRadd{' + moved + '.}'));
  assert.ok(tex.includes('\\DIFdel{Middle bound.} \\RRadd{The estimate follows.}'));
  assert.ok(tex.includes('\\DIFdel{' + moved + '.}'));
  assert.doesNotMatch(tex, /\\RRpdfguard/);
});

test('real PDF can delete an equation with a subscript and superscript on continuation lines',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const display = String.raw`\begin{equation}
  \|f\|_
    {L^2(X)}^
    {2} = 1.
\end{equation}`;
  const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}',
    'A normalization condition follows.', display, 'We finish here.', '\\end{document}', ''].join('\n');
  await checkCompiledFixture(source, [entry(source, display, '', 'deleted_norm')]);
});

for (const useHyperref of [true, false]) {
  test('a prose review destination follows its first printed line across a page break after a deleted display using '
    + (useHyperref ? 'hyperref' : 'native destinations'),
    {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const display = '\\begin{equation}\nx=y\n\\end{equation}';
    const source = ['\\documentclass{article}', '\\usepackage{amsmath}',
      ...(useHyperref
        ? ['\\usepackage{hyperref}', '\\newcommand{\\wordtarget}{\\hypertarget{rrreview.word}{}}']
        : ['\\ExplSyntaxOn', '\\newcommand{\\wordtarget}{\\pdf_destination:nn {rrreview.word}{xyz}}', '\\ExplSyntaxOff']),
      '\\newcommand{\\breakbeforeline}{\\vadjust pre{\\penalty -10000}}', '\\begin{document}',
      'First page.', display, '\\par', 'Following\\breakbeforeline\\wordtarget{} the old bound.',
      '\\end{document}', ''].join('\n');
    const entries = [entry(source, 'First page.', 'Opening page.', 'intro'),
      {...entry(source, display, '', 'display'), index: 1}, {...entry(source, 'old', 'new', 'prose'), index: 2}];
    const base = path.resolve('.codex-test-latex-review');
    await fs.mkdir(base, {recursive: true});
    const workspace = await fs.mkdtemp(path.join(base, 'prose-page-'));
    const target = path.join(workspace, 'paper.tex');
    await fs.writeFile(target, source);
    const result = await generateLatexReviewPdf({workspaceRoot: workspace, targetPath: target, source, entries,
      outputDirectory: path.join(workspace, '.codex-review-output')});
    const [intro, formula, prose, word] = await readReviewAnchors(result.pdf, ['intro', 'display', 'prose', 'word']);
    assert.equal(intro!.page, formula!.page);
    assert.ok(intro!.y > formula!.y + 6, 'the display must not share its destination with the preceding prose');
    assert.ok(formula!.page < word!.page);
    assert.equal(prose!.page, word!.page);
    assert.equal(await fs.readFile(target, 'utf8'), source);
  });
}

test('real PDF generation keeps already accepted source text and ignored originals in both snapshots',{skip:process.env.RR_TEST_LATEX!=='1'},async()=>{
  const baseline=String.raw`\documentclass{article}
\begin{document}
Accepted old sentence.
Ignored original sentence.
Pending statement: PENDINGOLD.
\end{document}
`;
  const accepted='Accepted current first sentence.\nAccepted current second sentence.';
  const source=baseline.replace('Accepted old sentence.',accepted);
  const request=parseRequestDocument(JSON.stringify({path:'paper.tex',request:[
    {line:3,before:'Accepted old sentence.',after:accepted,status:'accepted'},
    {line:4,before:'Ignored original sentence.',after:'Ignored proposal must not appear.',status:'ignored'},
    {line:5,before:'PENDINGOLD',after:'PENDINGNEW',status:'pending'},
  ]}));
  const review=resolveRequest(request,source,baseline),tracking=createTrackedReview(review.file,review.decisions);
  assert.equal(tracking.text,source);
  const entries=tracking.entries.filter(item=>item.decision==='pending').map(item=>({
    id:item.hunk.id,index:review.entryIndexByHunkId[item.hunk.id]!,start:item.start,end:item.end,
    before:source.slice(item.start,item.end),after:item.hunk.after,
  }));
  assert.equal(entries.length,1);assert.equal(entries[0]!.index,2);
  const snapshots=prepareReviewSources(source,entries);
  const strip=(text:string)=>text.replace(/\\RRpdf(?:anchor|end)\{[^}]+\}/g,'');
  assert.equal(strip(snapshots.before),source);
  assert.equal(strip(snapshots.after),source.replace('PENDINGOLD','PENDINGNEW'));
  const base=path.resolve('.codex-test-latex-review');await fs.mkdir(base,{recursive:true});
  const workspace=await fs.mkdtemp(path.join(base,'reviewed-source-')),target=path.join(workspace,'paper.tex');
  const requestPath=target+'.rr',savedRequest=JSON.stringify(request);await fs.writeFile(target,source);await fs.writeFile(requestPath,savedRequest);
  const outputDirectory=path.join(workspace,'.codex-review-output');
  const result=await generateLatexReviewPdf({workspaceRoot:workspace,targetPath:target,source:await fs.readFile(target,'utf8'),entries,outputDirectory});
  assert.deepEqual(result.anchors.map(anchor=>anchor.entryId),entries.map(item=>item.id));
  for(const side of ['before','after']){
    const snapshot=await fs.readFile(path.join(outputDirectory,side,'paper.tex'),'utf8');
    assert.ok(snapshot.includes(accepted));assert.ok(snapshot.includes('Ignored original sentence.'));
    assert.ok(!snapshot.includes('Accepted old sentence.'));assert.ok(!snapshot.includes('Ignored proposal must not appear.'));
  }
  const compiled=await fs.readFile(path.join(outputDirectory,'review.tex'),'utf8');
  const body=compiled.slice(compiled.indexOf('\\begin{document}'));
  assert.match(body,/^Accepted current first sentence\.\r?\nAccepted current second sentence\.\r?$/m);
  assert.match(body,/^Ignored original sentence\.\r?$/m);
  assert.ok(!body.includes('Accepted old sentence.'));assert.ok(!body.includes('Ignored proposal must not appear.'));
  assert.match(body,/\\DIFdel\{[^}]*PENDINGOLD/);assert.match(body,/\\DIFadd\{[^}]*PENDINGNEW/);
  assert.equal((body.match(/\\RRpdfanchor\{/g)??[]).length,1,'only the pending change has a review control destination');
  assert.equal(await fs.readFile(target,'utf8'),source);assert.equal(await fs.readFile(requestPath,'utf8'),savedRequest);
  assert.ok(!result.warnings.some(w=>/undefined|multiply/i.test(w)),JSON.stringify(result.warnings));
});

test('real subfile root resolves copied dependencies and leaves originals unchanged',{skip:process.env.RR_TEST_LATEX!=='1'},async()=>{
  const base=path.resolve('.codex-test-latex-review');await fs.mkdir(base,{recursive:true});const workspace=await fs.mkdtemp(path.join(base,'subfile-'));await fs.mkdir(path.join(workspace,'sections'));
  const source='% !TEX root = ../main.tex\nThe old statement.\n',target=path.join(workspace,'sections','body.tex');
  const root=String.raw`\documentclass{article}
\begin{document}
\input{sections/body}
\end{document}
`;
  await fs.writeFile(path.join(workspace,'main.tex'),root);await fs.writeFile(target,source);
  const result=await generateLatexReviewPdf({workspaceRoot:workspace,targetPath:target,source,entries:[entry(source,'The old statement.\n','The new statement.\n')],outputDirectory:path.join(workspace,'.codex-build-review')});
  assert.equal(result.anchors.length,1);assert.equal(await fs.readFile(target,'utf8'),source);assert.equal(await fs.readFile(path.join(workspace,'main.tex'),'utf8'),root);
});

const minimalEps = '%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 40 40\nnewpath 0 0 moveto 40 40 lineto stroke\nshowpage\n%%EOF\n';
async function epsReviewFixture(twoFigures = false) {
  const base=path.resolve('.codex-test-latex-review');await fs.mkdir(base,{recursive:true});
  const workspace=await fs.mkdtemp(path.join(base,'eps-assets-')),target=path.join(workspace,'paper.tex');
  const source=['\\documentclass{article}','\\usepackage{graphicx}',...(twoFigures?['\\graphicspath{{right/}}']:[]),'\\begin{document}',
    'The old statement.',...twoFigures?['\\includegraphics[width=1cm]{left/figure.eps}','\\includegraphics[width=1cm]{figure.eps}']:['\\includegraphics[width=1cm]{figure.eps}'],
    '\\end{document}',''].join('\n');
  const figures=[];
  for(const [index,directory] of (twoFigures?['left','right']:['']).entries()) {
    const folder=path.join(workspace,directory);await fs.mkdir(folder,{recursive:true});
    const eps=path.join(folder,'figure.eps'),pdf=path.join(folder,'figure-eps-converted-to.pdf');
    const document=await PDFDocument.create();document.addPage([40+index,40+index]);const bytes=Buffer.from(await document.save());
    await fs.writeFile(eps,minimalEps);await fs.writeFile(pdf,bytes);
    await fs.utimes(eps,new Date('2024-01-01T00:00:00Z'),new Date('2024-01-01T00:00:00Z'));
    await fs.utimes(pdf,new Date('2024-01-01T00:00:05Z'),new Date('2024-01-01T00:00:05Z'));
    figures.push({eps,pdf,bytes});
  }
  await fs.writeFile(target,source);
  const input={workspaceRoot:workspace,targetPath:target,source,entries:[entry(source,'old','new')],outputDirectory:path.join(workspace,'.codex-review-output')};
  return {workspace,target,source,figures,input};
}
function graphicReferences(source:string) {
  return [...source.matchAll(/\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/g)].map(match=>match[1]!);
}

test('real EPS figures reuse fresh converted PDFs with graphicspath and same basenames without shell conversion',
  {skip:process.env.RR_TEST_LATEX!=='1'},async()=>{
  const item=await epsReviewFixture(true),childProcess=require('node:child_process') as typeof import('node:child_process');
  const spawn=childProcess.spawn,calls:{command:string;args:readonly string[]}[]=[];
  const mock=test.mock.method(childProcess,'spawn',((command:string,args:readonly string[],options:Parameters<typeof spawn>[2])=>{
    calls.push({command,args});return spawn(command,args,options);
  }) as typeof spawn);
  try {
    const result=await generateLatexReviewPdf(item.input);assert.equal(result.anchors.length,1);assert.ok(result.pdf.length>1000);
  } finally {mock.mock.restore();}
  const before=graphicReferences(await fs.readFile(path.join(item.input.outputDirectory,'before','paper.tex'),'utf8'));
  const after=graphicReferences(await fs.readFile(path.join(item.input.outputDirectory,'after','paper.tex'),'utf8'));
  assert.equal(before.length,2);assert.deepEqual(after,before);assert.equal(new Set(before).size,2,'Same basename figures retain their separate directories');
  const copied=[];
  for(const ref of before){assert.match(ref,/assets\/[^/]+\/figure-eps-converted-to\.pdf$/);copied.push(await fs.readFile(path.resolve(item.input.outputDirectory,ref)));}
  assert.deepEqual(copied.map(bytes=>bytes.toString('hex')).sort(),item.figures.map(figure=>figure.bytes.toString('hex')).sort());
  assert.ok(!calls.some(call=>/epstopdf|epspdf|ps2pdf|(?:^|[\\/])gs(?:win\d+c)?(?:\.exe)?$/i.test(call.command)),'No converter process is launched');
  const compilations=calls.filter(call=>call.args.includes('review.tex'));assert.ok(compilations.length>0);
  assert.ok(compilations.every(call=>call.args.includes('-no-shell-escape')),'Shell escape remains disabled');
  assert.equal(await fs.readFile(item.target,'utf8'),item.source);
  for(const figure of item.figures){assert.equal(await fs.readFile(figure.eps,'utf8'),minimalEps);assert.deepEqual(await fs.readFile(figure.pdf),figure.bytes);}
});

test('EPS figures reject missing stale invalid and symlink conversion PDFs before any tool runs',async()=>{
  const io=require('node:fs/promises') as typeof fs,childProcess=require('node:child_process') as typeof import('node:child_process');
  for(const kind of ['missing','stale','invalid','symlink']) {
    const item=await epsReviewFixture(),figure=item.figures[0]!;let spawned=0;
    if(kind==='missing')await fs.unlink(figure.pdf);
    if(kind==='stale')await fs.utimes(figure.pdf,new Date('2023-12-31T23:59:00Z'),new Date('2023-12-31T23:59:00Z'));
    if(kind==='invalid')await fs.writeFile(figure.pdf,'This is not a PDF.');
    const lstat=io.lstat;
    const statMock=kind==='symlink'?test.mock.method(io,'lstat',(async(...args:Parameters<typeof fs.lstat>)=>{
      const value=await lstat(...args);return args[0]===figure.pdf?Object.assign(Object.create(value),{isSymbolicLink:()=>true}):value;
    }) as typeof fs.lstat):undefined;
    const spawnMock=test.mock.method(childProcess,'spawn',(()=>{spawned++;throw Error('Unexpected subprocess before EPS validation');}) as typeof childProcess.spawn);
    try {await assert.rejects(generateLatexReviewPdf(item.input),(error:unknown)=>{assert.ok(error instanceof Error);assert.match(error.message,/EPS.*(?:convert|PDF)|(?:convert|PDF).*EPS/i);if(kind==='missing'||kind==='stale')assert.match(error.message,/Compile the original document/i);return true;});} finally {spawnMock.mock.restore();statMock?.mock.restore();}
    assert.equal(spawned,0,'Invalid '+kind+' conversion must fail before compiler or diff tools');
    await assert.rejects(fs.access(path.join(item.input.outputDirectory,'review.pdf')),{code:'ENOENT'});
    assert.equal(await fs.readFile(item.target,'utf8'),item.source);assert.equal(await fs.readFile(figure.eps,'utf8'),minimalEps);
  }
});

test('real EPS conversion PDF bytes stay frozen across before and after snapshots',
  {skip:process.env.RR_TEST_LATEX!=='1'},async()=>{
  const item=await epsReviewFixture(),figure=item.figures[0]!,io=require('node:fs/promises') as typeof fs;
  const open=io.open,writeFile=io.writeFile;let reads=0,replaced=false;
  const openMock=test.mock.method(io,'open',(async(...args:Parameters<typeof fs.open>)=>{if(args[0]===figure.pdf)reads++;return open(...args);}) as typeof fs.open);
  const writeMock=test.mock.method(io,'writeFile',(async(...args:Parameters<typeof fs.writeFile>)=>{
    await writeFile(...args);
    if(!replaced&&typeof args[0]==='string'&&args[0].startsWith(path.join(item.input.outputDirectory,'assets')+path.sep)&&args[0].endsWith('figure-eps-converted-to.pdf')) {
      replaced=true;await writeFile(figure.pdf,'Changed externally after the first snapshot captured this PDF');
    }
  }) as typeof fs.writeFile);
  try {assert.equal((await generateLatexReviewPdf(item.input)).anchors.length,1);} finally {writeMock.mock.restore();openMock.mock.restore();}
  assert.equal(replaced,true);assert.equal(reads,1,'Both snapshot sides use one frozen companion read');
  const before=graphicReferences(await fs.readFile(path.join(item.input.outputDirectory,'before','paper.tex'),'utf8'));
  const after=graphicReferences(await fs.readFile(path.join(item.input.outputDirectory,'after','paper.tex'),'utf8'));
  assert.deepEqual(before,after);assert.equal(before.length,1);
  assert.deepEqual(await fs.readFile(path.resolve(item.input.outputDirectory,before[0]!)),figure.bytes);
  assert.equal(await fs.readFile(item.target,'utf8'),item.source);assert.equal(await fs.readFile(figure.eps,'utf8'),minimalEps);
  assert.match(await fs.readFile(figure.pdf,'utf8'),/^Changed externally/,'Generation never restores or overwrites the user dependency');
});

test('EPS conversion cannot replace a companion already frozen through a direct PDF reference',async()=>{
  const item=await epsReviewFixture(),figure=item.figures[0]!,io=require('node:fs/promises') as typeof fs;
  const source=item.source.replace('\\includegraphics[width=1cm]{figure.eps}',
    '\\includegraphics[width=1cm]{figure.eps}\n\\includegraphics[width=1cm]{figure-eps-converted-to.pdf}');
  await fs.writeFile(item.target,source);
  const input={...item.input,source,entries:[entry(source,'old','new')]};
  const replacement=await PDFDocument.create();replacement.addPage([80,80]);const replacementBytes=Buffer.from(await replacement.save());
  const childProcess=require('node:child_process') as typeof import('node:child_process'),open=io.open;let reads=0,spawned=0;
  const mock=test.mock.method(io,'open',(async(...args:Parameters<typeof fs.open>)=>{
    const handle=await open(...args);
    if(args[0]===figure.pdf&&++reads===1) {const close=handle.close.bind(handle);handle.close=async()=>{await close();await fs.writeFile(figure.pdf,replacementBytes);};}
    return handle;
  }) as typeof fs.open);
  const spawnMock=test.mock.method(childProcess,'spawn',(()=>{spawned++;throw Error('Unexpected subprocess before EPS capture completes');}) as typeof childProcess.spawn);
  try {await assert.rejects(generateLatexReviewPdf(input),/changed/i);} finally {mock.mock.restore();spawnMock.mock.restore();}
  assert.equal(reads,2,'The direct PDF reference freezes bytes before the EPS conversion reads its companion');assert.equal(spawned,0);
  const assets=path.join(item.input.outputDirectory,'assets'),folders=await fs.readdir(assets);
  assert.equal(folders.length,1,'A conflicting EPS capture never installs another snapshot asset');
  assert.deepEqual(await fs.readFile(path.join(assets,folders[0]!,'figure-eps-converted-to.pdf')),figure.bytes);
  assert.deepEqual(await fs.readFile(figure.pdf),replacementBytes);assert.equal(await fs.readFile(figure.eps,'utf8'),minimalEps);
  assert.equal(await fs.readFile(item.target,'utf8'),source);
});

test('EPS conversion capture refuses an EPS or companion changed while it is being read',async()=>{
  const io=require('node:fs/promises') as typeof fs,childProcess=require('node:child_process') as typeof import('node:child_process');
  for(const kind of ['eps','pdf']) {
    const item=await epsReviewFixture(),figure=item.figures[0]!,open=io.open;let changed=false,spawned=0;
    const mock=test.mock.method(io,'open',(async(...args:Parameters<typeof fs.open>)=>{
      const handle=await open(...args);
      if(args[0]===figure.pdf&&!changed) {const close=handle.close.bind(handle);handle.close=async()=>{await close();changed=true;await fs.writeFile(kind==='eps'?figure.eps:figure.pdf,'Changed while capture was in progress');};}
      return handle;
    }) as typeof fs.open);
    const spawnMock=test.mock.method(childProcess,'spawn',(()=>{spawned++;throw Error('Unexpected subprocess before EPS capture completes');}) as typeof childProcess.spawn);
    try {await assert.rejects(generateLatexReviewPdf(item.input),/changed|EPS|conversion/i);} finally {mock.mock.restore();spawnMock.mock.restore();}
    assert.equal(changed,true);assert.equal(spawned,0);assert.equal(await fs.readFile(item.target,'utf8'),item.source);
    await assert.rejects(fs.access(path.join(item.input.outputDirectory,'review.pdf')),{code:'ENOENT'});
  }
});

test('real PDF renders display fractions, inserted/deleted environments, labels and local assets',{skip:process.env.RR_TEST_LATEX!=='1'},async()=>{
  const base=path.resolve('.codex-test-latex-review');await fs.mkdir(base,{recursive:true});
  const workspace=await fs.mkdtemp(path.join(base,'paths $() ; spaced-')),target=path.join(workspace,'paper name.tex');
  const source=String.raw`\documentclass{article}
\usepackage{amsmath,graphicx}
\begin{document}
Unchanged introduction.
\begin{equation}\label{eq:one}
F=\frac{a+b}{c+d}
\end{equation}
\begin{align}
u&=v+w\\
x&=y+z
\end{align}
This paragraph will be deleted.
Unchanged conclusion, referring to \eqref{eq:one}.
\includegraphics[width=1cm]{figure}
\end{document}
`;
  const asset=await PDFDocument.create();asset.addPage([40,40]);await fs.writeFile(path.join(workspace,'figure.pdf'),await asset.save());await fs.writeFile(target,source);
  const fraction=entry(source,'F=\\frac{a+b}{c+d}\n','F=\\frac{a+b}{c+e}\n','fraction');
  const align=entry(source,'u&=v+w\\\\\nx&=y+z\n','u&=v+q\\\\\nx&=y+r\n','aligned');align.index=1;
  const deletion=entry(source,'This paragraph will be deleted.\n','','deleted');deletion.index=2;
  const insertion={id:'inserted',index:3,start:source.indexOf('Unchanged conclusion'),end:source.indexOf('Unchanged conclusion'),before:'',after:'\\begin{equation}\\label{eq:new}\ng=h+i\n\\end{equation}\n'};
  const result=await generateLatexReviewPdf({workspaceRoot:workspace,targetPath:target,source,entries:[fraction,align,deletion,insertion],outputDirectory:path.join(workspace,'.codex-build-review')});
  assert.equal(result.anchors.length,4);assert.ok(result.anchors.every(a=>a.page===0&&a.y>0));assert.equal(await fs.readFile(target,'utf8'),source);
  assert.ok(!result.warnings.some(w=>/undefined|multiply/i.test(w)),JSON.stringify(result.warnings));
  await fs.writeFile(path.join(base,'last-rich-pdf-path.txt'),path.join(workspace,'.codex-build-review','review.pdf'));
});

test('review rebuilds a stale bibliography for a newly cited entry and reports a missing citation',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const base = path.resolve('.codex-test-latex-review');
  await fs.mkdir(base, {recursive: true});
  const workspace = await fs.mkdtemp(path.join(base, 'citations-'));
  const target = path.join(workspace, 'paper.tex');
  const source = [
    '\\documentclass{article}', '\\begin{document}', 'See \\cite{first}.',
    '\\bibliographystyle{plain}', '\\bibliography{refs}', '\\end{document}', '',
  ].join('\n');
  const stale = '\\begin{thebibliography}{1}\n\\bibitem{first} First publication.\n\\end{thebibliography}\n';
  await fs.writeFile(target, source);
  await fs.writeFile(path.join(workspace, 'paper.bbl'), stale);
  await fs.writeFile(path.join(workspace, 'refs.bib'), [
    '@misc{first, author={A. First}, title={First publication}, year={2020}}',
    '@misc{second, author={B. Second}, title={Second publication}, year={2021}}',
  ].join('\n'));
  for (const key of ['second', 'missing']) {
    const outputDirectory = path.join(workspace, '.codex-output-' + key);
    const change = entry(source, 'See \\cite{first}.', 'See also \\cite{' + key + '}.');
    const result = await generateLatexReviewPdf({workspaceRoot: workspace, targetPath: target,
      source, entries: [change], outputDirectory});
    assert.equal(result.anchors.length, 1);
    assert.equal(result.warnings.some(message => /unresolved in the review PDF/.test(message)), key === 'missing');
    if (key === 'second') assert.match(await fs.readFile(path.join(outputDirectory, 'review.bbl'), 'utf8'), /\\bibitem\{second\}/);
  }
  assert.equal(await fs.readFile(path.join(workspace, 'paper.bbl'), 'utf8'), stale);
  await fs.rename(path.join(workspace, 'refs.bib'), path.join(workspace, 'refs.unavailable'));
  const fallback = await generateLatexReviewPdf({workspaceRoot: workspace, targetPath: target, source,
    entries: [entry(source, 'See \\cite{first}.', 'Compare \\cite{first}.')], outputDirectory: path.join(workspace, '.codex-bbl-only')});
  assert.ok(fallback.warnings.some(message => message.includes('Used the existing bibliography')));
  assert.ok(!fallback.warnings.some(message => message.includes('unresolved in the review PDF')));
});

test('biblatex review uses Biber for the new citation even when the source has a compiled bibliography',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const base = path.resolve('.codex-test-latex-review');
  await fs.mkdir(base, {recursive: true});
  const workspace = await fs.mkdtemp(path.join(base, 'biber-'));
  const target = path.join(workspace, 'paper.tex');
  const source = ['\\documentclass{article}', '\\usepackage[backend=biber]{biblatex}', '\\addbibresource{refs.bib}',
    '\\begin{document}', 'First publication.', '\\printbibliography', '\\end{document}', ''].join('\n');
  await fs.writeFile(target, source);
  await fs.writeFile(path.join(workspace, 'paper.bbl'), '% Existing bibliography without the new citation.\n');
  await fs.writeFile(path.join(workspace, 'refs.bib'), '@misc{second, author={B. Second}, title={Second publication}, year={2021}}');
  const outputDirectory = path.join(workspace, '.codex-biber-review');
  const result = await generateLatexReviewPdf({workspaceRoot: workspace, targetPath: target, source,
    entries: [entry(source, 'First publication.', 'See also \\cite{second}.')], outputDirectory});
  assert.match(await fs.readFile(path.join(outputDirectory, 'review.bbl'), 'utf8'), /\\entry\{second\}/);
  assert.ok(!result.warnings.some(message => message.includes('unresolved in the review PDF')));
});

test('TeX stops after stable feedback but reads a changing custom auxiliary file on a third pass',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
  const base = path.resolve('.codex-test-latex-review');
  await fs.mkdir(base, {recursive: true});
  for (const changing of [false, true]) {
    const workspace = await fs.mkdtemp(path.join(base, 'passes-'));
    const target = path.join(workspace, 'paper.tex'), outputDirectory = path.join(workspace, '.codex-output');
    const source = [
      '\\documentclass{article}', '\\newwrite\\testfeedback', '\\begin{document}',
      '\\tableofcontents', '\\section{Result}\\label{sec:result}', 'See section \\ref{sec:result}.',
      ...(changing ? [
        '\\IfFileExists{review.step}{\\input{review.step}}{\\def\\stepvalue{0}}',
        '\\typeout{RR feedback: \\stepvalue}',
        '\\immediate\\openout\\testfeedback=review.step',
        '\\immediate\\write\\testfeedback{\\string\\def\\string\\stepvalue{\\number\\numexpr\\stepvalue+1\\relax}}',
        '\\immediate\\closeout\\testfeedback',
      ] : []),
      'Old text.', '\\end{document}', '',
    ].join('\n');
    await fs.writeFile(target, source);
    const passes: string[] = [];
    const result = await generateLatexReviewPdf({workspaceRoot:workspace, targetPath:target, source,
      entries:[entry(source, 'Old text.', 'New text.')], outputDirectory}, progress => {
      if (progress.message.startsWith('Compiling PDF')) passes.push(progress.message);
    });
    assert.equal(passes.length, changing ? 3 : 2);
    assert.equal(result.anchors.length, 1);
    assert.ok(!result.warnings.some(warning => /undefined/i.test(warning)));
    assert.match(await fs.readFile(path.join(outputDirectory, 'review.toc'), 'utf8'), /Result/);
    if (changing) assert.match(await fs.readFile(path.join(outputDirectory, 'review.log'), 'utf8'), /RR feedback: 2/);
  }
});

async function temporaryBuild(t: import('node:test').TestContext) {
  const base=path.resolve('.codex-test-latex-review');
  await fs.mkdir(base,{recursive:true});
  const workspaceRoot=await fs.mkdtemp(path.join(base,'cancel-'));
  const targetPath=path.join(workspaceRoot,'paper.tex');
  await fs.writeFile(targetPath,article);
  // Exercise the fast variant deterministically without requiring a TeX installation.
  const suffix=process.platform==='win32'?'.exe':'';
  for (const name of ['latexdiff','latexdiff-fast','diff']) {
    await fs.writeFile(path.join(workspaceRoot,name+suffix),'',{mode:0o755});
  }
  const previous=process.env.PATH;
  t.after(()=>{if(previous===undefined)delete process.env.PATH;else process.env.PATH=previous;});
  process.env.PATH=workspaceRoot;
  return {workspaceRoot,targetPath,source:article,entries:[entry(article,'Old paragraph','New paragraph')],
    outputDirectory:path.join(workspaceRoot,'.codex-output')};
}

test('manual comparison recovery distinguishes missing diff, a split formula and a lost boundary', async t => {
  const input = await temporaryBuild(t);
  const proc = require('node:child_process') as typeof import('node:child_process'), spawn = proc.spawn;
  const log: string[] = [], modes: string[] = [];
  const id = input.entries[0].id, doc = await PDFDocument.create(), page = doc.addPage();
  doc.catalog.set(PDFName.of('Names'), doc.context.obj({Dests: {Names: [
    PDFString.of('rrreview.' + id), [page.ref, PDFName.of('XYZ'), 22, 530, null]]}}));
  const pdf = await doc.save();
  let failures = 2;
  t.mock.method(proc, 'spawn', ((command: string, args: string[], options: import('node:child_process').SpawnOptions) => {
    if (/latexdiff-fast/.test(command)) {
      modes.push('fast');
      return spawn(process.execPath, ['-e', 'console.error("diff is not recognized");process.exitCode=1'], options);
    }
    if (command === 'latexdiff') {
      modes.push(args.includes('--math-markup=fine') ? 'fine' : 'coarse');
      let output: string = require('fs').readFileSync(args.at(-1), 'utf8');
      if (failures-- > 0) output = modes.length === 2 ?
        output.replace('New paragraph', '\\DIFdel{\\begin{equation}}') : output.replace(/\\RRpdf(?:end|guard)\{(?:change_one|block0)\}/, '');
      return spawn(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', output], options);
    }
    assert.equal(command, 'pdflatex');
    if (!args.includes('--version')) require('fs').writeFileSync(path.join(String(options.cwd), 'review.pdf'), pdf);
    return spawn(process.execPath, ['--version'], options);
  }) as typeof proc.spawn);
  const failedComparisons: FailedComparisons = new Map();
  const build = (name: string) => generateLatexReviewPdf({...input, autoRecover: true, failedComparisons,
    outputDirectory: input.outputDirectory + name}, undefined, undefined, text => log.push(text));
  assert.deepEqual((await build('ok')).anchors.map(a => a.entryId), [id]);
  assert.deepEqual(modes, ['fast','fine','coarse','coarse']);
  assert.match(log.join('\n'), /diff is not recognized[\s\S]*Fast comparison failed[\s\S]*\[fine\].*split a LaTeX.*change 1 at source line 4[\s\S]*\[coarse\].*review boundaries.*change 1 at source line 4[\s\S]*\[recovery 1\]/);
  const tex = await fs.readFile(path.join(input.outputDirectory + 'ok', 'review.tex'), 'utf8');
  assert.ok(tex.includes('\\DIFdel{Old} \\RRadd{New} paragraph'));
  failures = 10; modes.length = 0; log.length = 0; failedComparisons.clear();
  await assert.rejects(build('broken'), /review boundaries.*change 1 at source line 4/);
  assert.deepEqual(modes, ['fast','fine','coarse','coarse','coarse']);
  assert.match(log.join('\n'), /\[recovery 3\] Skipped/);
  await assert.rejects(fs.access(path.join(input.outputDirectory + 'broken','review.pdf')), {code:'ENOENT'});
  assert.equal(failedComparisons.size, 3);
  await assert.rejects(generateLatexReviewPdf({...input, failedComparisons, recoveryEntry:0, recoveryAttempt:1,
    outputDirectory: input.outputDirectory + 'retry'}),
    /No distinct safe comparison remains\. latexdiff could not preserve the review boundaries for change 1 at source line 4\./);
  assert.equal(modes.length, 5, 'MCP must not rerun a comparison known to have failed validation');
  assert.equal(await fs.readFile(input.targetPath, 'utf8'), input.source);
});

test('PDF rebuild omits only identified entries after comparison exhaustion or a missing destination', async t => {
  const input = await temporaryBuild(t);
  const source = ['\\documentclass{article}', '\\begin{document}', 'One.', 'Two.', 'Three.', '\\end{document}', ''].join('\n');
  await fs.writeFile(input.targetPath, source);
  const entries = ['One.', 'Two.', 'Three.'].map((text, i) =>
    ({...entry(source, text, 'Change ' + i + '.', 'entry' + i), index: [4, 7, 1][i]}));
  const doc = await PDFDocument.create(), page = doc.addPage();
  doc.catalog.set(PDFName.of('Names'), doc.context.obj({Dests: {Names: [0, 2].flatMap(i =>
    [PDFString.of('rrreview.entry' + i), [page.ref, PDFName.of('XYZ'), 22, 530 - i*20, null]])}}));
  const pdf = await doc.save();
  const proc = require('node:child_process') as typeof import('node:child_process'), spawn = proc.spawn;
  let mode = '', originals = 0, partials = 0;
  const compilations = new Set<string>();
  t.mock.method(proc, 'spawn', ((command: string, args: string[], options: import('node:child_process').SpawnOptions) => {
    if (/latexdiff/.test(command)) {
      let output: string = require('fs').readFileSync(args.at(-1), 'utf8');
      if (!path.basename(String(options.cwd)).startsWith('.codex-subset-')) {
        originals++;
        if (mode === 'comparison') output = output.replace(/\\RRpdf(?:anchor\{entry1\}|guard\{block1\})/, '');
      } else {
        partials++;
        assert.match(output, /Two\./);
        assert.doesNotMatch(output, /Change 1|entry1/);
        assert.match(output, /entry0[\s\S]*entry2/);
      }
      return spawn(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', output], options);
    }
    assert.equal(command, 'pdflatex');
    if (!args.includes('--version')) {
      const cwd = String(options.cwd);
      compilations.add(cwd);
      if (mode === 'unrelated') return spawn(process.execPath, ['-e',
        'console.error("review.tex:1: Undefined control sequence.");process.exitCode=1'], options);
      require('fs').writeFileSync(path.join(cwd, 'review.pdf'), pdf);
    }
    return spawn(process.execPath, ['--version'], options);
  }) as typeof proc.spawn);
  const build = (extra = {}) => generateLatexReviewPdf({...input, source, entries, autoRecover: true,
    outputDirectory: input.outputDirectory + mode, ...extra});
  for (mode of ['comparison', 'cached', 'missing']) {
    originals = partials = 0;
    compilations.clear();
    const failedComparisons: FailedComparisons = new Map();
    if (mode === 'cached') {
      const cmp = prepareLatexdiffComparison(prepareReviewSources(source, entries), entries, 3, 7, [7]);
      const id = createHash('sha256').update(cmp.before).update('\0').update(cmp.after).digest('hex');
      failedComparisons.set(id, {indices:[7], entryIndex:7, message:'previous boundary failure'});
    }
    const result = await build(mode === 'cached' ? {autoRecover:false, failedComparisons, recoveryAttempt:3, recoveryEntry:7} : {});
    assert.deepEqual(result.omittedEntryIds, ['entry1']);
    assert.deepEqual(result.anchors.map(a => a.entryId), ['entry0', 'entry2']);
    assert.equal(partials, 1);
    if (mode === 'cached') assert.equal(originals, 0, 'MCP must not replay a known bad comparison');
    if (mode === 'missing') assert.equal(compilations.size, 2, 'do not use a PDF missing a destination');
  }
  mode = 'unrelated';
  partials = 0;
  await assert.rejects(build(), /Undefined control sequence/);
  assert.equal(partials, 0);
  assert.equal(await fs.readFile(input.targetPath, 'utf8'), source);
});

test('real PDF omits unrenderable entries, rebuilds with original lines and keeps later controls',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const base = path.resolve('.codex-test-latex-review');
    await fs.mkdir(base, {recursive:true});
    const workspaceRoot = await fs.mkdtemp(path.join(base, 'partial-'));
    const targetPath = path.join(workspaceRoot, 'paper.tex'), outputDirectory = path.join(workspaceRoot, '.codex-out');
    const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}',
      'First line.', 'Second line.', 'Last line.', '% old comment', '\\begin{align*}',
      'x &= y.', '\\end{align*}', '\\end{document}', ''].join('\n');
    await fs.writeFile(targetPath, source);
    const entries = [['First line.', 'First revision.'], ['Second line.', 'Bad \\undefinedRRCommand{} text.'],
      ['Last line.', 'Last revision.'], ['% old comment', '% private note'], ['x &= y.', 'x &= \\undefinedRRMath.']]
      .map(([before, after], i) => ({...entry(source, before, after, 'rr' + i), index: i}));
    const result = await generateLatexReviewPdf({workspaceRoot, targetPath, outputDirectory, source, entries, autoRecover:true});
    assert.deepEqual(result.omittedEntryIds?.sort(), ['rr1', 'rr3', 'rr4']);
    assert.deepEqual(result.anchors.map(anchor => anchor.entryId), ['rr0', 'rr2']);
    const dirs = (await fs.readdir(outputDirectory)).filter(name => name.startsWith('.codex-subset-'));
    let verified = false;
    for (const dir of dirs) {
      const tex = await fs.readFile(path.join(outputDirectory, dir, 'review.tex'), 'utf8');
      if (tex.includes('undefinedRRMath')) continue;
      assert.match(tex, /Second line\./);
      assert.match(tex, /x\s*&=\s*y\./);
      assert.doesNotMatch(tex, /undefinedRRCommand|private note|\\RRpdf(?:anchor|end)\{rr[134]\}/);
      verified = true;
    }
    assert.ok(verified);
    assert.equal(await fs.readFile(targetPath, 'utf8'), source);
  });

test('an aborted preparation does not launch tools or copy the second project snapshot',async t=>{
  const input=await temporaryBuild(t);
  const signal=AbortSignal.abort();
  await assert.rejects(generateLatexReviewPdf(input,undefined,signal),{name:'AbortError'});
  await assert.rejects(fs.access(input.outputDirectory),{code:'ENOENT'});

  const io=require('node:fs/promises') as typeof fs, write=io.writeFile;
  const controller=new AbortController();
  t.mock.method(io,'writeFile',async(...args:Parameters<typeof fs.writeFile>)=>{
    await write(...args);
    controller.abort();
  });
  const tools=t.mock.method(require('node:child_process'),'spawn',()=>{throw Error('Unexpected tool');});
  await assert.rejects(generateLatexReviewPdf(input,undefined,controller.signal),{name:'AbortError'});
  assert.equal(tools.mock.callCount(),0);
  await assert.rejects(fs.access(path.join(input.outputDirectory,'after')),{code:'ENOENT'});
  assert.equal(await fs.readFile(input.targetPath,'utf8'),article);
});

test('cancelling an active comparison stops its entire process tree and prevents fallback',async t=>{
  const input=await temporaryBuild(t);
  const controller=new AbortController(), reason=new Error('Cancelled from the review preview');
  const proc=require('node:child_process') as typeof import('node:child_process'), spawn=proc.spawn;
  const commands:string[]=[],log:string[]=[];
  let grandchild=0,closed=false;
  t.mock.method(proc,'spawn',((command:string,args:string[],options:import('node:child_process').SpawnOptions)=>{
    if (path.basename(command)==='taskkill.exe') return spawn(command,args,options);
    commands.push(path.basename(command));
    assert.match(command,/latexdiff-fast(?:\.exe)?$/);
    // Bound the lifetime of the synthetic process even if cancellation breaks.
    const child=spawn(process.execPath,['-e',
      'const nested=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},10000)"],{windowsHide:true,stdio:"ignore"}); console.log(nested.pid);'
    ],options);
    child.once('close',()=>{closed=true;});
    child.stdout!.once('data',chunk=>{
      grandchild=Number(String(chunk).trim());
      controller.abort(reason);
    });
    return child;
  }) as typeof proc.spawn);
  await assert.rejects(generateLatexReviewPdf(input,undefined,controller.signal,text=>log.push(text)),error=>error===reason);
  assert.equal(commands.length,1);
  assert.equal(closed,true);
  assert.ok(grandchild>1);
  assert.throws(()=>process.kill(grandchild,0),{code:'ESRCH'});
  assert.match(log.join('\n'),/Cancelled/);
  await assert.rejects(fs.access(path.join(input.outputDirectory,'review.pdf')),{code:'ENOENT'});
  assert.equal(await fs.readFile(input.targetPath,'utf8'),article);
});

test('duplicate warnings need no aux file and never bypass PDF or anchor validation', async t => {
  const input = await temporaryBuild(t);
  const doc = await PDFDocument.create(), page = doc.addPage();
  const missingAnchor = await doc.save();
  const id = input.entries[0]!.id;
  doc.catalog.set(PDFName.of('Names'), doc.context.obj({Dests: {Names: [
    PDFString.of('rrreview.' + id), [page.ref, PDFName.of('XYZ'), 22, 530, null]]}}));
  const valid = await doc.save();
  const proc = require('node:child_process') as typeof import('node:child_process'), spawn = proc.spawn;
  let log = [
    "LaTeX Warning: Reference \x60missing' undefined.",
    "LaTeX Warning: Label \x60lem:first' multiply defined.",
    "LaTeX Warning: Label \x60lem:first@cref' multiply defined.",
    "LaTeX Warning: Label \x60eq:sec\r\nond/2' multiply def\nined.",
    "LaTeX Warning: Label \x60lem:first' multiply defined.",
    'LaTeX Warning: There were multiply-defined labels.',
  ].join('\n');
  let output: Uint8Array | undefined = valid;
  t.mock.method(proc, 'spawn', ((command:string, args:string[], options:import('node:child_process').SpawnOptions) => {
    if (/latexdiff/.test(command)) return spawn(process.execPath, ['-e',
      'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))', args.at(-1)!], options);
    assert.equal(command, 'pdflatex');
    if (args.includes('--version')) return spawn(process.execPath, ['--version'], options);
    if (output) require('node:fs').writeFileSync(path.join(String(options.cwd), 'review.pdf'), output);
    return spawn(process.execPath, ['-e', 'console.log(' + JSON.stringify(log) + ')'], options);
  }) as typeof proc.spawn);
  const build = (name:string) => generateLatexReviewPdf({...input, outputDirectory:input.outputDirectory + '-' + name});
  const result = await build('valid');
  assert.deepEqual(result.anchors.map(a => a.entryId), [id]);
  assert.equal(result.warnings[0], 'Duplicate labels (lem:first, eq:second/2). Some reference numbers or links may be incorrect.');
  assert.ok(result.warnings.some(w => w.includes('unresolved')));
  assert.doesNotMatch(result.warnings.join('\n'), /@cref|multiply.defined/);
  log = 'LaTeX Warning: There were multiply-defined labels.';
  assert.match((await build('summary')).warnings[0]!, /Duplicate labels.*reference numbers or links/);
  output = missingAnchor;
  await assert.rejects(build('unmarked'), /could not uniquely locate/);
  output = undefined;
  await assert.rejects(build('missing'), {code:'ENOENT'});
});

test('tool diagnostics include compiler output and the bounded review.log tail without comparison source',async t=>{
  const input=await temporaryBuild(t);
  const proc=require('node:child_process') as typeof import('node:child_process'), spawn=proc.spawn;
  const log:string[]=[];
  t.mock.method(proc,'spawn',((command:string,args:string[],options:import('node:child_process').SpawnOptions)=>{
    if (/latexdiff-fast/.test(command)) {
      return spawn(process.execPath,['-e','console.log("PRIVATE SOURCE");console.error("Diff failed");process.exitCode=1;'],options);
    }
    if (command==='latexdiff') {
      return spawn(process.execPath,['-e','process.stdout.write(require("node:fs").readFileSync(process.argv[1]))',args.at(-1)!],options);
    }
    assert.equal(command,'pdflatex');
    if (args.includes('--version')) return spawn(process.execPath,['--version'],options);
    return spawn(process.execPath,['-e',[
      'require("node:fs").writeFileSync("review.log","DISCARDED"+".".repeat(32768)+"Reason at line 77");',
      'console.log("DISCARDED"+".".repeat(32768)+"\\nLaTeX Warning: There were multiply-defined labels.\\n! Missing token.");',
      'console.error("Compiler diagnostic");process.exitCode=1;'
    ].join('')],options);
  }) as typeof proc.spawn);
  await assert.rejects(generateLatexReviewPdf(input,undefined,undefined,text=>log.push(text)),/Missing token/);
  const output=log.join('\n');
  assert.match(output,/Diff failed/);
  assert.match(output,/pdflatex.*Exit 1/);
  assert.match(output,/Missing token/);
  assert.match(output,/Compiler diagnostic/);
  assert.match(output,/\[review\.log\] \[earlier output omitted\]\n.*Reason at line 77/);
  assert.doesNotMatch(output,/DISCARDED|PRIVATE SOURCE|old phrase|RRpdfanchor/);
  assert.ok(!output.includes(input.workspaceRoot));
  assert.ok(Buffer.byteLength(output)<36000);
});

test('missing LaTeX tools give an actionable error without changing the original',async()=>{
  const base=path.resolve('.codex-test-latex-review');await fs.mkdir(base,{recursive:true});const workspace=await fs.mkdtemp(path.join(base,'missing-')),target=path.join(workspace,'paper.tex');await fs.writeFile(target,article);
  const previous=process.env.PATH;
  try{process.env.PATH='';await assert.rejects(generateLatexReviewPdf({workspaceRoot:workspace,targetPath:target,source:article,entries:[entry(article,'Old paragraph','New paragraph')],outputDirectory:path.join(workspace,'.codex-review-output')}),/requires latexdiff on PATH/);}
  finally{process.env.PATH=previous;}
  assert.equal(await fs.readFile(target,'utf8'),article);
});

test('compact fragments inside control sequences keep PDF anchors outside the command',{skip:process.env.RR_TEST_LATEX!=='1'},async()=>{
  const base=path.resolve('.codex-test-latex-review');await fs.mkdir(base,{recursive:true});const workspace=await fs.mkdtemp(path.join(base,'compact-')),target=path.join(workspace,'paper.tex');
  const source=String.raw`\documentclass{article}
\usepackage{amsmath}
\begin{document}
\[
A=\frac{a}{b}
\]
\end{document}
`;
  const change=entry(source,'frac','dfrac');const snapshots=prepareReviewSources(source,[change]);
  assert.match(snapshots.before,/\\RRpdfanchor\{change_one\}A=\\frac/);assert.match(snapshots.after,/\\RRpdfanchor\{change_one\}A=\\dfrac/);
  await fs.writeFile(target,source);const result=await generateLatexReviewPdf({workspaceRoot:workspace,targetPath:target,source,entries:[change],outputDirectory:path.join(workspace,'.codex-review-output')});assert.equal(result.anchors.length,1);
});

test('repository multiline example compiles with one destination for every grouped proposal',{skip:process.env.RR_TEST_LATEX!=='1'},async()=>{
  const source=await fs.readFile('examples/multiline-demo.tex','utf8'),request=parseRequestDocument(await fs.readFile('examples/multiline-demo.tex.rr','utf8')),review=resolveRequest(request,source);
  const entries=review.hunks.map((h,index)=>({id:h.id,index,start:h.start,end:h.end,before:h.before,after:h.after}));
  const base=path.resolve('.codex-test-latex-review');await fs.mkdir(base,{recursive:true});const workspace=await fs.mkdtemp(path.join(base,'grouped-')),target=path.join(workspace,'multiline-demo.tex');await fs.writeFile(target,source);
  const result=await generateLatexReviewPdf({workspaceRoot:workspace,targetPath:target,source,entries,outputDirectory:path.join(workspace,'.codex-review-output')});
  assert.equal(result.anchors.length,entries.length);assert.equal(await fs.readFile(target,'utf8'),source);
  await fs.writeFile(path.join(base,'last-grouped-pdf-path.txt'),path.join(workspace,'.codex-review-output','review.pdf'));
});

test('external shared macros are copied and verbatim paths remain literal',{skip:process.env.RR_TEST_LATEX!=='1'},async()=>{
  const base=path.resolve('.codex-test-latex-review');await fs.mkdir(base,{recursive:true});const container=await fs.mkdtemp(path.join(base,'external-')),workspace=path.join(container,'project');await fs.mkdir(workspace);
  const macros='\\newcommand{\\LocalName}{Shared macro}\n',macroFile=path.join(container,'shared.tex');await fs.writeFile(macroFile,macros);
  const source=String.raw`\documentclass{article}
\input{../shared.tex}
\begin{document}
\LocalName: old text.
\begin{verbatim}
\input{../shared.tex}
\end{verbatim}
\end{document}
`;
  const target=path.join(workspace,'paper.tex');await fs.writeFile(target,source);const outputDirectory=path.join(workspace,'.codex-review-output');
  const result=await generateLatexReviewPdf({workspaceRoot:workspace,targetPath:target,source,entries:[entry(source,'old text','new text')],outputDirectory});
  assert.equal(result.anchors.length,1);assert.equal(await fs.readFile(macroFile,'utf8'),macros);assert.equal(await fs.readFile(target,'utf8'),source);
  assert.match(await fs.readFile(path.join(outputDirectory,'after','paper.tex'),'utf8'),/\\begin\{verbatim\}\n\\input\{\.\.\/shared\.tex\}/);
});

test('shared inputs stay frozen when edited between snapshot reads',{skip:process.env.RR_TEST_LATEX!=='1'},async()=>{
  const io=require('node:fs/promises') as typeof fs;
  const base=path.resolve('.codex-test-latex-review');await fs.mkdir(base,{recursive:true});const workspace=await fs.mkdtemp(path.join(base,'frozen-'));
  const target=path.join(workspace,'body.tex'),root=path.join(workspace,'main.tex'),macro=path.join(workspace,'shared.tex'),assetPath=path.join(workspace,'figure.pdf');
  const source='% !TEX root = main.tex\nA frozen old statement.\n';
  const rootSource=String.raw`% !TEX program = pdflatex
\documentclass{article}
\usepackage{graphicx}
\input{shared}
\begin{document}
\FrozenValue
\input{body}
\includegraphics[width=1cm]{figure}
\end{document}
`;
  const macroSource='\\newcommand{\\FrozenValue}{Unchanged shared macro}\n';
  const asset=await PDFDocument.create();asset.addPage([40,40]);const assetBytes=await asset.save();
  await fs.writeFile(target,source);await fs.writeFile(root,rootSource);await fs.writeFile(macro,macroSource);await fs.writeFile(assetPath,assetBytes);
  const changedFiles=new Map([[root,rootSource.replace('pdflatex','unsupported-engine')],[macro,'\\newcommand{\\FrozenValue}{Unrelated new text}\n'],[assetPath,'Not a PDF anymore']]);
  const readCounts=new Map<string,number>(),originalOpen=io.open;
  const intercepted=(async(file:Parameters<typeof fs.open>[0],flags:Parameters<typeof fs.open>[1],mode?:Parameters<typeof fs.open>[2])=>{
    const handle=await originalOpen(file,flags,mode);
    if(typeof file==='string'&&changedFiles.has(file)){
      const count=(readCounts.get(file)??0)+1;readCounts.set(file,count);
      const originalClose=handle.close.bind(handle);
      handle.close=async()=>{await originalClose();if(count===1)await fs.writeFile(file,changedFiles.get(file)!);};
    }
    return handle;
  }) as typeof fs.open;
  const mock=test.mock.method(io,'open',intercepted);
  const outputDirectory=path.join(workspace,'.codex-review-output');
  try{
    const result=await generateLatexReviewPdf({workspaceRoot:workspace,targetPath:target,source,entries:[entry(source,'old','new')],outputDirectory});
    assert.equal(result.anchors.length,1);
    for(const file of changedFiles.keys())assert.equal(readCounts.get(file),1,'dependency was read more than once: '+file);
  }finally{mock.mock.restore();}
  for(const side of ['before','after']){
    assert.match(await fs.readFile(path.join(outputDirectory,side,'main.tex'),'utf8'),/program = pdflatex/);
    assert.equal(await fs.readFile(path.join(outputDirectory,side,'shared.tex'),'utf8'),macroSource);
  }
  const assets=await fs.readdir(path.join(outputDirectory,'assets'));assert.equal(assets.length,1);
  assert.deepEqual(await fs.readFile(path.join(outputDirectory,'assets',assets[0]!,'figure.pdf')),Buffer.from(assetBytes));
  assert.equal(await fs.readFile(target,'utf8'),source);
});


test('proposed resource access, engine primitives and encoded commands are rejected before tools run',async()=>{
  const base=path.resolve('.codex-test-latex-review');await fs.mkdir(base,{recursive:true});const container=await fs.mkdtemp(path.join(base,'security-')),workspace=path.join(container,'project');await fs.mkdir(workspace);
  const target=path.join(workspace,'paper.tex'),secret=path.join(container,'sentinel.txt');await fs.writeFile(target,article);await fs.writeFile(secret,'Harmless external sentinel');
  const output=path.join(container,'sentinel-output.txt');await fs.writeFile(output,'Do not replace this sentinel');
  const payloads=[
    '\\input{../sentinel.txt}',
    '\\input{'+secret.replace(/\\/g,'/')+'}',
    '\\openin1=../sentinel.txt \\read1 to\\result',
    '\\openout1='+output.replace(/\\/g,'/')+' \\write1{overwritten}',
    '\\pdfobj stream file{../sentinel.txt}',
    '\\directlua{io.open("../sentinel-output.txt","w"):write("changed")}',
    '\\immediate\\write18{echo changed}',
    '\\csname input\\endcsname{../sentinel.txt}',
    '\\catcode92=12',
    '^^5cinput{../sentinel.txt}',
  ];
  for(let i=0;i<payloads.length;i++)await assert.rejects(generateLatexReviewPdf({workspaceRoot:workspace,targetPath:target,source:article,entries:[entry(article,'Old paragraph has an old phrase.',payloads[i]!)],outputDirectory:path.join(workspace,'.codex-output-'+i)}),/cannot introduce file access/);
  assert.equal(await fs.readFile(secret,'utf8'),'Harmless external sentinel');assert.equal(await fs.readFile(output,'utf8'),'Do not replace this sentinel');assert.equal(await fs.readFile(target,'utf8'),article);
  for(let i=0;i<payloads.length;i++)assert.deepEqual(await fs.readdir(path.join(workspace,'.codex-output-'+i)),[],'rejected proposal was copied or executed');
  const compact=article.replace('Old paragraph has an old phrase.','\\text{safe}');assert.throws(()=>prepareReviewSources(compact,[entry(compact,'text','input')]),/cannot introduce file access/);
});

test('proposed aggregate text is bounded before snapshots or subprocesses are created',()=>{
  assert.throws(()=>prepareReviewSources(article,[entry(article,'Old paragraph','x'.repeat(5*1024*1024))]),/size limit/);
});

test('a changed symlink target cannot widen the frozen dependency graph',async()=>{
  const io=require('node:fs/promises') as typeof fs;const base=path.resolve('.codex-test-latex-review');await fs.mkdir(base,{recursive:true});const container=await fs.mkdtemp(path.join(base,'dependency-race-')),workspace=path.join(container,'project');await fs.mkdir(workspace);
  const target=path.join(workspace,'paper.tex'),macro=path.join(workspace,'shared.tex'),outside=path.join(container,'sentinel.tex');
  const source=article.replace('\\begin{document}','\\input{shared}\n\\begin{document}');await fs.writeFile(target,source);await fs.writeFile(macro,'\\newcommand{\\Shared}{Safe macro}\n');await fs.writeFile(outside,'Harmless external sentinel');
  const original=io.realpath;let lookups=0;
  const mock=test.mock.method(io,'realpath',(async(file:Parameters<typeof fs.realpath>[0],options:Parameters<typeof fs.realpath>[1])=>{if(file===macro&&++lookups>1)return outside;return original(file,options);}) as typeof fs.realpath);
  try{await assert.rejects(generateLatexReviewPdf({workspaceRoot:workspace,targetPath:target,source,entries:[entry(source,'Old paragraph','New paragraph')],outputDirectory:path.join(workspace,'.codex-output')}),/outside the original project snapshot/);}finally{mock.mock.restore();}
  assert.equal(await fs.readFile(outside,'utf8'),'Harmless external sentinel');assert.equal(await fs.readFile(target,'utf8'),source);
});

test('a symlinked root directive must resolve inside the workspace',async()=>{
  const io=require('node:fs/promises') as typeof fs;const base=path.resolve('.codex-test-latex-review');await fs.mkdir(base,{recursive:true});const container=await fs.mkdtemp(path.join(base,'root-race-')),workspace=path.join(container,'project');await fs.mkdir(workspace);
  const target=path.join(workspace,'body.tex'),root=path.join(workspace,'main.tex'),outside=path.join(container,'outside.tex'),source='% !TEX root = main.tex\nOld text.\n';await fs.writeFile(target,source);await fs.writeFile(root,article);await fs.writeFile(outside,article);
  const original=io.realpath;const mock=test.mock.method(io,'realpath',(async(file:Parameters<typeof fs.realpath>[0],options:Parameters<typeof fs.realpath>[1])=>file===root?outside:original(file,options)) as typeof fs.realpath);
  try{await assert.rejects(generateLatexReviewPdf({workspaceRoot:workspace,targetPath:target,source,entries:[entry(source,'Old','New')],outputDirectory:path.join(workspace,'.codex-output')}),/symbolic link/);}finally{mock.mock.restore();}
});

test('real MiKTeX policy denies primitive writes outside the snapshot',{skip:process.env.RR_TEST_LATEX!=='1'},async(t)=>{
  const {execFileSync}=await import('node:child_process');if(!/MiKTeX/i.test(execFileSync('pdflatex',['--version'],{windowsHide:true,encoding:'utf8'}))){t.skip('MiKTeX-specific native output-policy regression.');return;}
  const base=path.resolve('.codex-test-latex-review');await fs.mkdir(base,{recursive:true});const container=await fs.mkdtemp(path.join(base,'engine-policy-')),workspace=path.join(container,'project');await fs.mkdir(workspace);
  const sentinel=path.join(container,'sentinel.txt');await fs.writeFile(sentinel,'Harmless external sentinel');
  for(const [index,primitive] of ['\\immediate\\openout1='+sentinel.replace(/\\/g,'/')+' \\immediate\\write1{overwritten}'].entries()){
    // Put the attack in the trusted baseline to bypass the proposal guard and
    // exercise the actual engine policy, not just a regular-expression test.
    const source=article.replace('\\end{document}',primitive+'\n\\end{document}'),target=path.join(workspace,'paper-'+index+'.tex');await fs.writeFile(target,source);
    await assert.rejects(generateLatexReviewPdf({workspaceRoot:workspace,targetPath:target,source,entries:[entry(source,'Old paragraph','New paragraph')],outputDirectory:path.join(workspace,'.codex-output-'+index)}),/could not build/);
    assert.equal(await fs.readFile(sentinel,'utf8'),'Harmless external sentinel');assert.equal(await fs.readFile(target,'utf8'),source);
  }
});
