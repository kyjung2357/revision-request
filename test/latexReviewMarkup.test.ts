import assert from 'node:assert/strict';
import test from 'node:test';
import {adaptLatexReviewMarkup} from '../src/latexReviewMarkup';
const del = (text: string) => '\\DIFdel{' + text + '}';
const block = (text: string) => '\\RRdelblock{' + text + '}';

test('plain deleted text and math fragments retain their exact generated TeX', () => {
  for (const body of ['old text', String.raw`a_{i}+\frac{x}{y}`,
    String.raw`see \citep*[see][p. 3]{source} and \cref{eq:old}`,
    String.raw`$x+y$ and \(z\)`, String.raw`\begin{pmatrix}a&b\\c&d\end{pmatrix}`,
    String.raw`\begin{unknown}first\par second\end{unknown}`]) {
    assert.deepEqual(adaptLatexReviewMarkup(del(body)), {text: del(body)});
  }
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
