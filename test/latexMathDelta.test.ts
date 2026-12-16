import test from 'node:test';
import assert from 'node:assert/strict';
import {displayMathDelta, inlineMathDelta} from '../src/latexMathDelta';

const display = (body: string, env = 'equation*') => '\\begin{' + env + '}\n' + body + '\n\\end{' + env + '}\n';

test('a changed exponent keeps the class and interval once, across multiple inline formulas', () => {
  const old = '  $f(t)>0$, we have $s_{a,z}\\in C^2([t_0,T])$.\r\n';
  const next = old.replace('C^2', 'C^3');
  assert.equal(inlineMathDelta(old, next), old.replace('C^2', 'C^{\\RRdelmath{2}\\,\\RRadd{3}}'));
  assert.equal(inlineMathDelta('\\(x_{j}+y\\)', '\\(x_{k}+y\\)'),
    '\\(x_{\\RRdelmath{j}\\,\\RRadd{k}}+y\\)');
});

test('complete inline commands and their scripts stay intact', () => {
  const old = '$\\frac{a+1}{b^2}+\\dot{u}(t)$';
  assert.equal(inlineMathDelta(old, '$\\frac{a+3}{b^2}+\\dot{v}(t)$'),
    '$\\frac{a+\\RRdelmath{1}\\,\\RRadd{3}}{b^2}+\\dot{\\RRdelmath{u}\\,\\RRadd{v}}(t)$');
  assert.equal(inlineMathDelta('Cost \\$5. $x+1$.', 'Cost \\$5. $x+1+y$.'),
    'Cost \\$5. $x+1\\RRadd{+y}$.');
  assert.equal(inlineMathDelta('$x-y$', '$x$'), '$x\\RRdelmath{-y}$');
});

test('display layout alone produces a single display using the proposed alignment', () => {
  const next = display('  a &= b + c', 'align*');
  assert.equal(displayMathDelta(display('a=b+c'), next), next);
  assert.equal(displayMathDelta(display('a=b+c'), display('a &= b+d', 'align*')),
    display('a &= b+\\RRdelmath{c}\\,\\RRadd{d}', 'align*'));
});

test('a shared subscript is attached once, and coefficients are replaced as runs', () => {
  assert.equal(inlineMathDelta('$x_i$', '$y_i$'), '$' + '{\\RRdelmath{x}\\,\\RRadd{y}}_i$');
  for (const n of ['2', '24']) {
    assert.equal(inlineMathDelta('$' + n + 'x$', '$13x$'), '$\\RRdelmath{' + n + '}\\,\\RRadd{13}x$');
  }
});

test('respect both alignment columns and the bounded parser budget', () => {
  assert.equal(displayMathDelta(display('a&b','align*'), display('xy&z','align*')),
    display('\\RRdelmath{a}\\,\\RRadd{xy}&\\RRdelmath{b}\\,\\RRadd{z}', 'align*'));
  assert.equal(displayMathDelta(display('a&b','align*'), display('a&b&c','align*')), undefined);
  assert.equal(inlineMathDelta('$' + 'a'.repeat(4097) + '$', '$x$'), undefined);
  assert.equal(inlineMathDelta('$' + ' '.repeat(32768) + 'x$', '$y$'), undefined);
});

test('multiple aligned cells can change independently while row separators remain active', () => {
  const old = display('x &= a + 1 \\\\\n y &= b + 2', 'align*');
  const next = old.replace('1', '3').replace('2', '4');
  assert.equal(displayMathDelta(old, next),
    display('x &= a + \\RRdelmath{1}\\,\\RRadd{3} \\\\\n y &= b + \\RRdelmath{2}\\,\\RRadd{4}', 'align*'));
});

test('unsafe math, mismatched formula counts and changed text defer to the regular comparison', () => {
  for (const old of [
    '$x$ % $u$', '$x$', '$x', '$x_{a$', '$$x$$', '$\\text{foo}$', '$\\frac12$', '$\\dot u$',
    '$\\label{bad}$', '$\\foo{1}$', '$\\left(1\\right)$', '$\\verb|x|$', 'Changed $x$.', '$(x)$ and $y$',
    '$' + '{'.repeat(100) + 'x' + '}'.repeat(100) + '$',
  ]) assert.equal(inlineMathDelta(old, '$(y)$.'), undefined, old);
  for (const old of ['$\\frac12$', '$\\dot u$', '$\\foo{1}$', '$\\left(1\\right)$', '$x_{a$']) {
    assert.equal(inlineMathDelta(old, '$y$'), undefined, old);
  }
  assert.equal(displayMathDelta(display('a=b'), display('a&=b\\\\c&=d', 'align*')), undefined);
  assert.equal(displayMathDelta(display('a=b'), display('a=b', 'equation')), undefined);
  assert.equal(displayMathDelta(display('a=b'), display('\\begin{cases}x&y\\end{cases}')), undefined);
});
