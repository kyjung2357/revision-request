import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {generateLatexReviewPdf} from '../src/latexReviewPdf';
import {adaptLatexReviewMarkup, deletedReviewDisplay, isReviewStatement, markReviewDeletion, reviewDisplayKind} from '../src/latexReviewMarkup';
const del = (text: string) => '\\DIFdel{' + text + '}';
const block = (text: string) => '\\RRdelblock{' + text + '}';

test('reject split math accents before TeX consumes a diff command as their argument', () => {
  for (const accent of ['dot', 'ddot', 'dddot', 'ddddot', 'hat', 'vec', 'tilde', 'bar', 'widehat']) {
    for (const mark of ['DIFadd', 'DIFdel', 'DIFaddbegin', 'DIFdelend']) {
      const source = 'x + \\' + accent + ' % comment\n  \\' + mark + '{u(t)+h}';
      assert.equal(adaptLatexReviewMarkup(source).unsafeAt, 4);
    }
  }
  for (const source of ['\\DIFadd{\\dot u}', '\\dot{\\DIFadd{u}}', '\\dots\\DIFadd{u}',
    '\\dot \\DIFadditional{u}', '\\\\dot \\DIFadd{u}', '% \\hat \\DIFdel{u}\n', '\\verb|\\hat \\DIFadd{u}|']) {
    assert.deepEqual(adaptLatexReviewMarkup(source), {text: source});
  }
});

test('reject deleted grouping commands lost inside latexdiff comments', () => {
  for (const command of ['\\left(', '\\bigr)', '\\Biggl[', '\\middle|', '\\end{cases}']) {
    const source = 'a%DIFDELCMD < ' + command + '%%%\nb';
    assert.equal(adaptLatexReviewMarkup(source).unsafeAt, 1);
    assert.equal(adaptLatexReviewMarkup(del(source)).unsafeAt, 0);
  }
  for (const source of ['% ordinary \\left(', '%DIFDELCMD < \\label{eq:old}', '%DIFDELCMD < \\leftarrow',
    '\\verb|%DIFDELCMD < \\right)|']) {
    assert.deepEqual(adaptLatexReviewMarkup(source), {text: source});
  }
});

const groupedPair = String.raw`\DIFdelbegin %DIFDELCMD < \left( %%%
\DIFdel{\frac{a}{b}}\DIFdelend \DIFaddbegin \bigl(\DIFadd{u_i}\DIFaddend , \DIFdelbegin \DIFdel{\frac{c}{d} }%DIFDELCMD < \right)%%%
\DIFdelend \DIFaddbegin \DIFadd{v_i}\bigr)\DIFaddend`;

test('commented parenthesis pairs around fractions are restored as one deletion and one addition', () => {
  const pair = '\\RRdelmath{\\left(\\frac{a}{b},\\frac{c}{d} \\right)}\\,\\RRadd{\\bigl(u_i,v_i\\bigr)}';
  for (const input of [groupedPair, groupedPair.replace('\\right)%%%', '\\right)\n%DIFDELCMD < %%%').replaceAll('\n','\r\n')]) {
    assert.deepEqual(adaptLatexReviewMarkup(input), {text: pair});
  }
  for (const name of ['frac','dfrac','tfrac']) {
    const inner = '\\' + name + '{\\left|x\\right|}{\\frac{a}{b}}';
    const single = '\\DIFdelbegin %DIFDELCMD < \\left(%%%\n\\DIFdel{' + inner + '}%DIFDELCMD < \\right) %%%\n' +
      '\\DIFdelend \\DIFaddbegin \\DIFadd{w_i\\,}\\DIFaddend';
    const prefix = '\\RRpdfanchor{a}\\left[', tail = '\\right.\\\\\\RRpdfend{a}';
    assert.deepEqual(adaptLatexReviewMarkup(prefix + single + tail), {
      text: prefix + '\\RRdelmath{\\left(' + inner + '\\right)}\\,\\RRadd{w_i\\,}' + tail
    });
  }
});

test('incomplete, mismatched or nonlocal delimiter edits stay unsafe', () => {
  for (const [from, to] of [
    ['\\right)', '\\right]'], ['\\right)', ''], ['\\right)', '\\right)\\input{file}'],
    ['\\bigr)', ''], ['\\bigl(', '\\Bigl('], ['u_i', '\\left|x'], ['v_i', 'x\\right|'],
    ['\\frac{a}{b}', '\\frac{a}'], ['{a}{b}', '{\\left(x}{y\\right)}'],
    [' , ', ' & '], [' , ', ' \\\\ '], [' , ', '\\RRpdfend{one},\\RRpdfanchor{two}'],
    ['v_i', '\\RRpdfanchor{extra}v_i'], ['u_i', 'a'.repeat(33000)]
  ]) {
    const text = groupedPair.replace(from, to);
    assert.deepEqual(adaptLatexReviewMarkup(text), {text, unsafeAt: text.indexOf('%DIFDELCMD')});
  }
});

test('real PDF keeps deleted fraction parentheses and replacement terms in equation and multline',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const before = ['  H \\left( \\frac{a+b}{m}, \\frac{a-b}{m} \\right),',
      '  \\left[ \\left( \\dfrac{c}{p} \\right) \\dfrac{r}{r+s} \\right. \\\\\n' +
      '  + \\left. \\left( \\dfrac{d}{q} \\right) \\dfrac{s}{r+s} \\right].'];
    const after = ['  H \\bigl(u_i,v_i\\bigr),',
      '  \\left[ u_i \\,\\dfrac{r}{r+s} \\right. \\\\\n' +
      '  + \\left. v_i \\,\\dfrac{s}{r+s} \\right].'];
    const source = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}',
      '\\begin{equation}', 'F=', before[0], '\\end{equation}',
      '\\begin{multline}', 'G=', before[1], '\\end{multline}', '\\end{document}', ''].join('\n');
    const entries = before.map((body, index) => {
      const start = source.indexOf(body);
      return {id:'term' + index, index, start, end:start + body.length, before:body, after:after[index]};
    });
    const base = path.resolve('.codex-test-latex-review');
    await fs.mkdir(base, {recursive:true});
    const workspaceRoot = await fs.mkdtemp(path.join(base,'grouped-'));
    const targetPath = path.join(workspaceRoot,'paper.tex'), outputDirectory = path.join(workspaceRoot,'.codex-build');
    await fs.writeFile(targetPath,source);
    const result = await generateLatexReviewPdf({workspaceRoot,targetPath,source,entries,outputDirectory});
    assert.deepEqual(result.anchors.map(a => a.entryId), entries.map(e => e.id));
    const body = (await fs.readFile(path.join(outputDirectory,'review.tex'),'utf8')).split('\\begin{document}').at(-1)!;
    assert.doesNotMatch(body, /%DIFDELCMD.*\\(?:left|right)|\\RRpdfguard/);
    const compact = body.replace(/\s+/g, '');
    assert.equal(compact.match(/\\RRdelmath\{\\left\(/g)?.length, 3);
    for (const term of ['\\frac{a+b}{m}', '\\frac{a-b}{m}', '\\dfrac{c}{p}', '\\dfrac{d}{q}',
      '\\RRadd{\\bigl(u_i,v_i\\bigr)}', '\\RRadd{u_i\\,}', '\\RRadd{v_i\\,}']) assert.ok(compact.includes(term),term);
    assert.equal(await fs.readFile(targetPath,'utf8'),source);
});

function markedPair(old: string, next: string) {
  return '\\DIFdelbegin \\DIFdel{' + old + '}\\DIFdelend \\DIFaddbegin \\DIFadd{' + next + '}\\DIFaddend';
}

test('matched fractions preserve custom commands and only mark changed scripts or coefficients', () => {
  for (const name of ['frac', 'dfrac', 'tfrac']) {
    const top = String.raw`\left\langle \PhiOp_v^{\kind}\left( x \right), \PhiOp\right\rangle`;
    const old = '\\' + name + '{' + top + '}{2}';
    const next = old.replace('_v', '_{v,\\lambda}').replace('Op\\right', 'Op_{\\mu}\\right').replace('{2}', '{3}');
    const pair = markedPair(old, next);
    const expected = '\\' + name + '{' + top.replace('_v', '_{v\\RRadd{,\\lambda}}')
      .replace('Op\\right', 'Op_{\\RRadd{\\mu}}\\right') + '}{\\RRdelmath{2}\\,\\RRadd{3}}';
    assert.deepEqual(adaptLatexReviewMarkup(pair), {text: expected});
    const extra = markedPair(old + '\\relax', next + '\\relax');
    assert.deepEqual(adaptLatexReviewMarkup(extra), {text: extra});
  }
});

test('a lost fraction or an unmatched delimiter is unsafe even when both brace groups close', () => {
  const good = '\\dfrac{\\left. x \\right|}{\\frac{a}{b}}';
  for (const bad of ['\\dfrac{\\left(x}{y\\right)}', '\\dfrac{\\right|}{2}',
    '\\dfrac{x}{\\middle|}', '\\dfrac{\\left(\\frac{x}{y}}{2}']) {
    for (const pair of [markedPair(bad, good), markedPair(good, bad)]) {
      assert.deepEqual(adaptLatexReviewMarkup(pair), {text: pair, unsafeAt: 0});
    }
  }
  for (const name of ['frac', 'dfrac', 'tfrac']) {
    assert.equal(adaptLatexReviewMarkup('%DIFDELCMD < \\' + name + '{x}{y}').unsafeAt, 0);
  }
  const fallback = markedPair(good, '\\dfrac{\\Other{x}}{y}');
  assert.deepEqual(adaptLatexReviewMarkup(fallback), {text: fallback});
});

test('only supported, complete single displays have an isolatable kind', () => {
  const body = '\\begin{align*} x&=\\dot u(t) \\end{align*}';
  assert.equal(reviewDisplayKind(body), 'align*');
  for (const value of [body + body, body + ' suffix', body.slice(0, -1), body.replace('end{align*}', 'end{equation}'),
    '\\begin{unknown}x\\end{unknown}', '\\begin{equation*}\\verb|x|\\end{equation*}']) {
    assert.equal(reviewDisplayKind(value), undefined);
  }
});

test('deleted displays preserve every factor and delimiter without repeating labels, tags or counters', () => {
  const formula = '\\left(\\frac ab+c\\right)\\bigl(v(t)-v(s)\\bigr)=z';
  const text = '\\begin{equation}\\label[eq]{live}' + formula + '\\tag*{\\text{old}}\\end{equation}';
  assert.equal(deletedReviewDisplay(text), del('\\begin{displaymath} ' + formula + ' \\end{displaymath}'));
  for (const env of ['align','multline']) {
    const row = env === 'align' ? 'x&=y' : 'x=y';
    const original = '\\begin{' + env + '}' + row + '\\label{eq:1}\\\\[6pt]' + row + '\\tag{2}\\end{' + env + '}';
    assert.equal(deletedReviewDisplay(original), del('\\begin{' + env + '*}' + row + ' \\\\[6pt]' + row + ' \\end{' + env + '*}'));
  }
  for (const invalid of [text.slice(0,-1), text + text, text.replace('\\label[eq]{live}', '\\label x')]) {
    assert.equal(deletedReviewDisplay(invalid), undefined);
  }
});

test('deleted case cells preserve optional row gaps, delimiters and alignment separators', () => {
  const head = '\\begin{equation*}F(x)=\\begin{cases}';
  const tail = '\\end{cases}\\end{equation*}';
  const first = '\\left(\\frac ab+c\\right)\\bigl(v(t)-v(s)\\bigr)';
  for (const gap of ['', '[6pt]', '[4pt]']) {
    const source = head + first + '&x>0\\\\' + gap + 'y&x\\le0' + tail;
    const deleted = deletedReviewDisplay(source)!;
    assert.equal(deleted, '\\begin{equation*}' + del('F(x)=') + '{\\color{red}\\begin{cases}' +
      del(first) + '&' + del('x>0') + '\\\\' + gap + del('y') + '&' + del('x\\le0') + '\\end{cases}}\\end{equation*}');
    assert.deepEqual(adaptLatexReviewMarkup(deleted), {text: deleted});
  }
});

test('complex cases rows keep the entire expression rather than splitting macro arguments', () => {
  for (const body of ['x&y\\\\[\\mygap]a&b', 'x&\\text{a\\&b}', 'x&\\begin{matrix}a&b\\end{matrix}', 'a&b% ignored\n']) {
    const text = '\\begin{cases}' + body + '\\end{cases}';
    assert.equal(markReviewDeletion(text), del(text));
  }
});

test('plain deleted text and math fragments retain their exact generated TeX', () => {
  for (const body of ['old text', String.raw`a_{i}+\frac{x}{y}`,
    String.raw`see \citep*[see][p. 3]{source} and \cref{eq:old}`,
    String.raw`$x+y$ and \(z\)`, String.raw`\begin{pmatrix}a&b\\c&d\end{pmatrix}`,
    String.raw`\begin{unknown}first\par second\end{unknown}`]) {
    assert.deepEqual(adaptLatexReviewMarkup(del(body)), {text: del(body)});
  }
});

test('only a single complete statement with supported nested structures may be isolated', () => {
  const proof = String.raw`\begin{proof}Here is the argument.\end{proof}`;
  assert.ok(isReviewStatement(proof));
  for (const fragment of [proof + proof, proof + ' More.', proof.slice(0,-4),
    String.raw`\begin{proof}Bad $x\end{proof}`,
    String.raw`\begin{proof}\begin{unknown}A\end{unknown}\end{proof}`,
    String.raw`\begin{proof}\verb|{|\end{proof}`,
    String.raw`\begin{proof}\RRpdfend{fake}\end{proof}`]) {
    assert.equal(isReviewStatement(fragment), false, fragment);
  }
});

test('moved labels and their references are renamed only inside deleted material', () => {
  const live = '\\ref{old} \\DIFadd{\\ref{old}}';
  const statement = '\\begin{lemma}\\label{old}A\\end{lemma}';
  const prose = '\\cref{other, old}, \\vref{old}, \\labelcref{old}. % \\ref{old}\n';
  const expected = '\\cref{other, moved}, \\vref{moved}, \\labelcref{moved}. % \\ref{old}\n';
  const result = adaptLatexReviewMarkup(del(statement) + del(prose) + live, new Map([['old','moved']]));
  assert.equal(result.text, block(statement.replace('{old}', '{moved}')) + del(expected) + live);
});

test('typed labels and wrapped cleveref lists follow deleted targets without changing live links', () => {
  const old = '\\label[lemma]{lem:a} \\Cref{sec:b,\n  lem:a} \\eqref{eq:c}';
  const renamed = '\\label[lemma]{rrdeleted:lem:a} \\Cref{sec:b,\n  rrdeleted:lem:a} \\eqref{eq:c}';
  const result = adaptLatexReviewMarkup(del(old) + old, new Map([['lem:a','rrdeleted:lem:a']]));
  assert.equal(result.text, del(renamed) + old);
});

test('paragraph, explicit par and list item deletions become complete block deletions', () => {
  for (const body of ['first\n\nsecond', 'first\r\n \t\r\nsecond',
    String.raw`first\par second`, String.raw`\item[Old label] old content`]) {
    assert.deepEqual(adaptLatexReviewMarkup(del(body)), {text: block(body)});
  }
});

test('balanced supported environments and display delimiters use the block renderer', () => {
  for (const body of [String.raw`\[x=y\]`,
    String.raw`\begin{equation*}x=\frac{a}{b}\end{equation*}`,
    String.raw`\begin{theorem}[Bound]\label{thm:old}Old claim.\end{theorem}\begin{proof}Old proof.\end{proof}`,
    String.raw`\begin{enumerate}[label=(\alph*)]\item First.\begin{itemize}\item Nested.\end{itemize}\end{enumerate}`,
    String.raw`\begin{equation}\begin{pmatrix}a&b\\c&d\end{pmatrix}\end{equation}`]) {
    assert.deepEqual(adaptLatexReviewMarkup(del(body)), {text: block(body)});
  }
});

test('provably partial or mismatched structures request a retry without partial rewriting', () => {
  for (const body of [String.raw`\begin{equation}x=y`, String.raw`x=y\end{equation}`,
    String.raw`\begin{align}a&=b\end{equation}`, String.raw`\[x=y`, String.raw`x=y\]`,
    String.raw`\begin{pmatrix}a&b`, String.raw`\(x`, '$x']) {
    const source = del('first\n\nsecond') + '\n' + del(body);
    assert.deepEqual(adaptLatexReviewMarkup(source), {text: source, unsafeAt: source.lastIndexOf('\\DIFdel')});
  }
});

test('balanced unknown environments and double-dollar math retain existing behavior', () => {
  for (const body of [String.raw`\begin{cases}a&x>0\\b&x<0\end{cases}`,
    String.raw`$$x=y$$`, String.raw`\begin{custom}\begin{proof}Text.\end{proof}\end{custom}`]) {
    assert.deepEqual(adaptLatexReviewMarkup(del(body)), {text: del(body)});
  }
});

test('structure hidden inside a nested macro argument is not reinterpreted', () => {
  for (const body of [String.raw`\textbf{first\par second}`,
    String.raw`\somecommand{\begin{equation}x=y\end{equation}}`,
    String.raw`\somecommand{\begin{unknown}}`, '{first\n\nsecond}']) {
    assert.deepEqual(adaptLatexReviewMarkup(del(body)), {text: del(body)});
  }
});

test('comments, escaped braces and escaped command prefixes cannot create structure', () => {
  for (const body of [String.raw`literal \{brace\} and \\begin{equation}`,
    'first\n% \\begin{equation} }\nsecond', String.raw`\paragraph{Title} old text`,
    String.raw`\verb|{\par}| old text`]) {
    assert.deepEqual(adaptLatexReviewMarkup(del(body)), {text: del(body)});
  }
  const source = '% \\DIFdel{fake\n%\\par text}\n' + del('old');
  assert.deepEqual(adaptLatexReviewMarkup(source), {text: source});
  const real = String.raw`first \{old\}\par next`;
  assert.deepEqual(adaptLatexReviewMarkup(del(real)), {text: block(real)});
});

test('verbatim examples outside markup are never adapted', () => {
  const source = String.raw`\verb|\DIFdel{first\par next}|
\begin{verbatim}
\DIFdel{\begin{equation}x=y}
\end{verbatim}
\lstinline[language=TeX]!\DIFdel{first\par next}!
`;
  assert.deepEqual(adaptLatexReviewMarkup(source), {text: source});
});

test('only the command name changes, preserving spaces, comments and all review anchors', () => {
  const source = String.raw`\RRpdfanchor{one}\DIFdel % annotation
{First\par second}\RRpdfend{one}
\RRpdfanchor{two}\DIFdel{\[x=y\]}\RRpdfend{two}`;
  assert.deepEqual(adaptLatexReviewMarkup(source), {text: source.replaceAll('\\DIFdel', '\\RRdelblock')});
});

test('an unterminated generated group is refused, while unrelated unbraced forms stay untouched', () => {
  const source = String.raw`prefix \DIFdel{old`;
  assert.deepEqual(adaptLatexReviewMarkup(source), {text: source, unsafeAt: 7});
  assert.deepEqual(adaptLatexReviewMarkup(String.raw`\DIFdel x`), {text: String.raw`\DIFdel x`});
});

test('deep opaque groups are scanned without recursion or changing their contents', () => {
  const source = del('{'.repeat(20000) + String.raw`\begin{equation}x=y` + '}'.repeat(20000));
  assert.deepEqual(adaptLatexReviewMarkup(source), {text: source});
});

test('expose standalone neutralized correction ink with a display in a deleted statement', () => {
  for (const [name, prefix] of [['lemma', '  Take $x$.\n'], ['proof', '']] as const) {
    const header = '\\begin{' + name + '}\n' + prefix;
    const body = 'Let $u$ satisfy\n\\begin{equation}\nu=2.\n\\end{equation}\nThen $u>0$.';
    const tail = '\n\\end{' + name + '}\n';
    const wrap = '{\\relax{}' + body + '}';
    const input = header + wrap + tail;
    const expected = header + body + tail;
    for (const sep of ['\n', '\r\n']) {
      const marked = markReviewDeletion(input.replaceAll('\n', sep));
      assert.equal(marked, del(expected.replaceAll('\n', sep)));
      assert.deepEqual(adaptLatexReviewMarkup(marked), {text:block(expected.replaceAll('\n', sep))});
    }
    for (const part of ['\\foo\n' + wrap, '\\foo{\n' + wrap + '\n}', 'Text ' + wrap, wrap + ' continued',
      wrap.replace('\\relax{}',''), wrap.replace('Let','\\small Let'), wrap.replace('Let','Let\\bfseries'),
      wrap.replace('\\end{equation}', ''), '{\\relax{}Text only.}']) {
      assert.equal(markReviewDeletion(header + part + tail), del(header + part + tail));
    }
  }
});
