/** Keep the proposed layout and mark only complete mathematical atoms.
 * This deliberately handles a small TeX subset. An unknown argument count,
 * unmatched group or changed alignment structure must use the normal comparison.
 */
interface Atom {
  start: number;
  end: number;
  raw: string;
  command: string;
  args: string[];
}

// Bound both the object graph and the amount of expanded review markup.
// Larger blocks continue through the ordinary comparison path.
export const maxBlockLength = 32 * 1024;
const maxAtoms = 4096;

const symbols = new Set((
  'alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi pi varpi rho varrho ' +
  'sigma varsigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega ' +
  'in notin subset subseteq supset supseteq forall exists infty partial nabla ell cdot times div pm mp le ge leq geq ' +
  'ne neq sim approx equiv to mapsto rightarrow leftarrow Rightarrow Leftarrow Leftrightarrow Longrightarrow ' +
  'longrightarrow sin cos tan sinh cosh tanh exp log ln lim min max inf sup sum prod int ldots cdots quad qquad ' +
  'langle rangle lvert rvert lVert rVert vert Vert mid cap cup emptyset otimes oplus circ'
).split(' '));
const oneArgument = new Set('sqrt mathbb mathrm mathcal mathbf mathit mathsf mathfrak bm hat widehat bar tilde widetilde vec dot ddot dddot ddddot overline underline'.split(' '));

function atoms(source: string, aligned: boolean, depth: number): Atom[] | undefined {
  if (depth > 24) return;
  const result: Atom[] = [];
  let at = 0, countRead = 0;
  function spaces() {
    while (/\s/.test(source[at] ?? '')) at++;
  }
  function read(level: number): Atom | undefined {
    if (++countRead > maxAtoms || level > 24 || at >= source.length) return;
    const start = at, args: string[] = [];
    let command = source[at++], count = 0;
    if (command === '{') {
      while (true) {
        spaces();
        if (source[at] === '}') break;
        if (!read(level + 1)) return;
      }
      args.push(source.slice(start + 1, at++));
    } else if (command === '\\') {
      const name = /^[A-Za-z]+|^[,;:!|{} ]/.exec(source.slice(at))?.[0];
      if (!name) return;
      at += name.length;
      command += name;
      if (/^[dt]?frac$/.test(name)) count = 2;
      else if (oneArgument.has(name)) count = 1;
      else if (/^[A-Za-z]/.test(name) && !symbols.has(name)) return;
    } else if (command === '^' || command === '_') {
      spaces();
      const arg = read(level + 1);
      if (!arg || arg.command === '^' || arg.command === '_') return;
      args.push(arg.command === '{' ? arg.args[0] : arg.raw);
    } else if (!/^[A-Za-z0-9+*/=<>!.,:;?|()[\]-]$/.test(command)) return;
    for (let i = 0; i < count; i++) {
      spaces();
      if (source[at] !== '{') return;
      const arg = read(level + 1);
      if (!arg) return;
      args.push(arg.args[0]);
    }
    return {start, end: at, raw: source.slice(start, at), command, args};
  }
  while (at < source.length) {
    spaces();
    if (at === source.length) break;
    if (aligned && source[at] === '&') { at++; continue; }
    const atom = read(depth);
    if (!atom) return;
    result.push(atom);
  }
  return result;
}

/** Whole-entry recovery may wrap only complete, bounded expressions.
 * Use the same argument counts and depth limits as ordinary math deltas. */
export function completeReviewMath(text: string): boolean {
  return text.length <= maxBlockLength && !/^\s*[_^]/.test(text) && !!atoms(text, false, 0)?.length;
}

function mathDelta(before: string, after: string, aligned = false, depth = 0): string | undefined {
  const left = atoms(before, aligned, depth), right = atoms(after, aligned, depth);
  if (!left || !right) return;
  const pieces: string[] = [];
  let copied = 0;
  function replace(start: number, stop: number, otherStop: number): boolean {
    const a = left![start], b = right![start];
    const from = b?.start ?? after.length;
    const until = start === otherStop ? from : right![otherStop - 1].end;
    const old = start === stop ? '' : before.slice(a.start, left![stop - 1].end);
    const next = after.slice(from, until);
    if (old.includes('&') || next.includes('&')) return false;
    pieces.push(after.slice(copied, from));
    copied = until;
    if (stop === start + 1 && otherStop === start + 1 && a.command === b.command && a.args.length) {
      if (a.command !== '{') pieces.push(a.command);
      for (let i = 0; i < a.args.length; i++) {
        const inner = mathDelta(a.args[i], b.args[i], false, depth + 1);
        if (inner === undefined) return false;
        pieces.push('{', inner, '}');
      }
      return true;
    }
    // A script must still attach to a base, never to a preceding markup macro.
    const script = (s: string) => (s === '^' || s === '_');
    if ((old && script(a.command)) || (next && script(b.command))) return false;
    const sharedScript = !!(old && next) && script(right![otherStop]?.command);
    if (sharedScript) pieces.push('{');
    if (old) pieces.push('\\RRdelmath{', old, '}');
    if (old && next) pieces.push('\\,');
    if (next) pieces.push('\\RRadd{', next, '}');
    if (sharedScript) pieces.push('}');
    return true;
  }
  let i = 0;
  if (left.length === right.length) {
    // Compare contiguous changed runs (e.g. a coefficient) together.
    while (i < left.length) {
      if (left[i].raw === right[i].raw) { i++; continue; }
      const start = i++;
      if (!left[start].args.length && !right[start].args.length) {
        while (i < left.length && left[i].raw !== right[i].raw &&
            !left[i].args.length && !right[i].args.length) i++;
      }
      if (!replace(start, i, i)) return;
    }
  } else {
    while (i < Math.min(left.length, right.length) && left[i].raw === right[i].raw) i++;
    let a = left.length, b = right.length;
    while (a > i && b > i && left[a - 1].raw === right[b - 1].raw) { a--; b--; }
    if (!replace(i, a, b)) return;
  }
  return pieces.join('') + after.slice(copied);
}

/** Compare one complete argument. Shared sums can have different token counts
 * when, for example, a subscripted variable becomes an accented one. */
export function fractionArgumentDelta(before: string, after: string): string | undefined {
  if (before.length > maxBlockLength || after.length > maxBlockLength) return;
  const left = atoms(before, false, 0), right = atoms(after, false, 0);
  if (!left || !right) return;
  const operator = (atom: Atom) => atom.command === '+' || atom.command === '-';
  const a = left.filter(operator), b = right.filter(operator);
  if (!a.length || a.length !== b.length || a.some((op, i) => op.command !== b[i].command)) {
    return mathDelta(before, after);
  }
  const pieces: string[] = [];
  let from = 0, to = 0;
  for (let i = 0; i <= a.length; i++) {
    const part = mathDelta(before.slice(from, a[i]?.start), after.slice(to, b[i]?.start));
    if (part === undefined) return;
    pieces.push(part);
    if (i < a.length) {
      pieces.push(b[i].raw);
      from = a[i].end;
      to = b[i].end;
    }
  }
  return pieces.join('');
}

// Custom macros and sized delimiters can be shared verbatim even when
// their arity is unknown. Change only the contents of simple scripts,
// requiring an exact token match everywhere else.
export function fractionScriptDelta(before: string, after: string): string | undefined {
  if (before.length > maxBlockLength || after.length > maxBlockLength) return;
  const token = /\\[A-Za-z@]+|\\[\s\S]|([_^])(?:\{([^{}]+)\}|([A-Za-z0-9]))|[\s\S]/g;
  const left = before.matchAll(token);
  let old = left.next().value, copied = 0;
  const parts: string[] = [];
  for (const next of after.matchAll(token)) {
    if (old?.[0] === next[0]) { old = left.next().value; continue; }
    if (!next[1] || !next.index) return;
    const sameScript = old?.[1] === next[1];
    const previous = sameScript ? old![2] ?? old![3] : '';
    const delta = fractionArgumentDelta(previous, next[2] ?? next[3]);
    if (delta === undefined) return;
    parts.push(after.slice(copied, next.index), next[1], '{', delta, '}');
    copied = next.index + next[0].length;
    if (sameScript) old = left.next().value;
  }
  if (!old && parts.length) return parts.join('') + after.slice(copied);
}

function inlineParts(source: string): {prose: string[]; formulas: string[]} | undefined {
  if (/%|\\(?:verb|lstinline|begin|end)\b|\$\$|\^\^/.test(source)) return;
  const prose: string[] = [], formulas: string[] = [];
  let end = 0, endOfLast = 0, close = '';
  for (const match of source.matchAll(/\\[\s\S]|\$/g)) {
    const token = match[0];
    if (token !== '$' && token !== '\\(' && token !== '\\)') continue;
    if (!close) {
      if (token === '\\)') return;
      close = token === '$' ? '$' : '\\)';
      end = match.index! + token.length;
      prose.push(source.slice(endOfLast, end));
    } else {
      if (token !== close) return;
      formulas.push(source.slice(end, match.index));
      endOfLast = match.index!;
      close = '';
    }
  }
  if (close || !formulas.length) return;
  prose.push(source.slice(endOfLast));
  return {prose, formulas};
}

export function inlineMathDelta(before: string, after: string): string | undefined {
  if (before.length > maxBlockLength || after.length > maxBlockLength) return;
  const left = inlineParts(before), right = inlineParts(after);
  if (!left || !right || left.prose.length !== right.prose.length ||
      left.prose.some((s, i) => s !== right.prose[i])) return;
  const pieces = [right.prose[0]];
  for (let i = 0; i < left.formulas.length; i++) {
    const a = left.formulas[i], b = right.formulas[i];
    const marked = a === b ? b : mathDelta(a, b);
    if (marked === undefined) return;
    pieces.push(marked, right.prose[i + 1]);
  }
  return pieces.join('');
}

/** Both display delimiters and the shared label stay in the source. */
export function displayBodyMathDelta(before: string, after: string): string | undefined {
  if (!completeReviewMath(before) || !completeReviewMath(after)) return;
  const marked = mathDelta(before, after);
  return marked === after ? undefined : marked;
}

export function displayMathDelta(before: string, after: string): string | undefined {
  if (before.length > maxBlockLength || after.length > maxBlockLength) return;
  const display = /^(\s*\\begin\{((?:equation|align|multline|gather)\*?|displaymath)\})([\s\S]*?)(\\end\{\2\}\s*)$/;
  const a = display.exec(before), b = display.exec(after);
  if (!a || !b || /[%$]|\^\^|\\\\\s*[\[*]/.test(before + after)) return;
  const numbered = (env: string) => !env.endsWith('*') && env !== 'displaymath';
  if (numbered(a[2]) !== numbered(b[2])) return;
  const left = a[3].split('\\\\'), right = b[3].split('\\\\');
  if (left.length !== right.length) return;
  const rows: string[] = [];
  for (let i = 0; i < left.length; i++) {
    const oldCells = left[i].split('&'), newCells = right[i].split('&');
    if (oldCells.length === newCells.length) {
      const cells: string[] = [];
      for (let j = 0; j < oldCells.length; j++) {
        const cell = mathDelta(oldCells[j], newCells[j]);
        if (cell === undefined) return;
        cells.push(cell);
      }
      rows.push(cells.join('&'));
    } else {
      // One alignment tab can decorate an existing equality when switching
      // environments. Multiple columns have no reliable one-to-one mapping.
      if (a[2] === b[2] || Math.max(oldCells.length, newCells.length) > 2) return;
      const row = mathDelta(left[i], right[i], true);
      if (row === undefined) return;
      rows.push(row);
    }
  }
  return b[1] + rows.join('\\\\') + b[4];
}
