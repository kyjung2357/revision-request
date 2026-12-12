/** Adapt complete deleted structures without changing ordinary latexdiff fragments.
 * This is a bounded lexical pass, not a general TeX parser. Macro arguments are
 * opaque: commands inside them are never promoted to top-level structures.
 */
const blockEnvironments = new Set([
  'displaymath', 'equation', 'equation*', 'align', 'align*',
  'theorem', 'proposition', 'corollary', 'lemma', 'example', 'remark',
  'definition', 'proof', 'enumerate', 'itemize', 'description',
]);
const displayEnvironments = new Set(['displaymath', 'equation', 'equation*', 'align', 'align*']);
const verbatimEnvironments = new Set(['verbatim', 'verbatim*', 'Verbatim', 'lstlisting', 'minted']);
interface Command {name: string; end: number}
interface Group {start: number; end: number; contentStart: number; contentEnd: number}
export interface LatexReviewMarkup {text: string; unsafeAt?: number}

function commandAt(source: string, start: number): Command {
  let end = start + 1;
  if (/[A-Za-z@]/.test(source[end] ?? '')) {
    while (end < source.length && /[A-Za-z@]/.test(source[end]!)) end++;
  } else if (end < source.length) end++;
  return {name: source.slice(start + 1, end), end};
}
function commentEnd(source: string, start: number): number {
  const end = source.indexOf('\n', start);
  return end < 0 ? source.length : end;
}
function skipSpace(source: string, start: number): number {
  let i = start;
  while (i < source.length) {
    if (/\s/.test(source[i]!)) i++;
    else if (source[i] === '%') i = commentEnd(source, i);
    else break;
  }
  return i;
}
function inlineVerbatimEnd(source: string, command: Command): number | undefined {
  if (command.name !== 'verb' && command.name !== 'lstinline') return;
  let i = command.end;
  if (source[i] === '*') i++;
  // lstinline options may contain braces, so ignore them with the literal body.
  if (command.name === 'lstinline' && source[i] === '[') {
    const close = source.indexOf(']', i + 1);
    if (close < 0) return source.length;
    i = close + 1;
  }
  const delimiter = source[i];
  if (!delimiter || /\s/.test(delimiter)) return;
  const close = source.indexOf(delimiter, i + 1), newline = source.indexOf('\n', i + 1);
  return close >= 0 && (newline < 0 || close < newline) ? close + 1 : newline < 0 ? source.length : newline;
}
function groupAt(source: string, from: number): Group | undefined {
  const start = skipSpace(source, from);
  if (source[start] !== '{') return;
  let depth = 1, i = start + 1;
  while (i < source.length) {
    const char = source[i]!;
    if (char === '%') { i = commentEnd(source, i); continue; }
    if (char === '\\') {
      const command = commandAt(source, i);
      i = inlineVerbatimEnd(source, command) ?? command.end;
      continue;
    }
    if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return {start, end: i + 1, contentStart: start + 1, contentEnd: i};
    i++;
  }
}
function paragraphAt(source: string, i: number, end: number): boolean {
  if (source[i] !== '\n' && source[i] !== '\r') return false;
  if (source[i] === '\r' && source[i + 1] === '\n') i++;
  i++;
  while (i < end && (source[i] === ' ' || source[i] === '\t')) i++;
  return i < end && (source[i] === '\n' || source[i] === '\r');
}
function inspectDeleted(source: string, group: Group): {block: boolean; unsafe: boolean} {
  const stack: string[] = [];
  let block = false, unknown = false, inline = '', displays = 0, i = group.contentStart;
  while (i < group.contentEnd) {
    const char = source[i]!;
    if (char === '%') { i = commentEnd(source, i); continue; }
    // A nested group may be an argument to an arbitrary macro. Do not interpret
    // its contents as a display, list, or paragraph belonging to this fragment.
    if (char === '{') {
      const nested = groupAt(source, i);
      if (!nested || nested.end > group.contentEnd) return {block: false, unsafe: true};
      i = nested.end; continue;
    }
    if (char === '$') {
      const display = source[i + 1] === '$';
      const delimiter = display ? '$$' : '$';
      if (inline && inline !== delimiter) return {block: false, unsafe: true};
      inline = inline ? '' : delimiter;
      // The block renderer does not own TeX's double-dollar display syntax.
      // Preserve complete such fragments rather than replacing their semantics.
      if (display) unknown = true;
      i += delimiter.length; continue;
    }
    if (char !== '\\') {
      if (!inline && paragraphAt(source, i, group.contentEnd)) block = true;
      i++; continue;
    }
    const command = commandAt(source, i);
    const verbatimEnd = inlineVerbatimEnd(source, command);
    if (verbatimEnd !== undefined) { i = verbatimEnd; continue; }
    i = command.end;
    if (command.name === '(' || command.name === ')') {
      if (command.name === '(') {
        if (inline) return {block: false, unsafe: true};
        inline = '\\(';
      } else {
        if (inline !== '\\(') return {block: false, unsafe: true};
        inline = '';
      }
      continue;
    }
    if (command.name === '[' || command.name === ']') {
      if (inline) return {block: false, unsafe: true};
      if (command.name === '[') { stack.push('[]'); displays++; block = true; }
      else {
        if (stack.pop() !== '[]') return {block: false, unsafe: true};
        displays--;
      }
      continue;
    }
    if (command.name === 'begin' || command.name === 'end') {
      const name = groupAt(source, i);
      if (!name || name.end > group.contentEnd) return {block: false, unsafe: true};
      const environment = source.slice(name.contentStart, name.contentEnd).trim();
      i = name.end;
      if (command.name === 'begin') {
        if (blockEnvironments.has(environment) && !inline) block = true;
        else if (!displays) unknown = true;
        stack.push(environment);
        if (displayEnvironments.has(environment)) displays++;
      } else {
        if (stack.pop() !== environment) return {block: false, unsafe: true};
        if (displayEnvironments.has(environment)) displays--;
      }
      continue;
    }
    if (!inline && (command.name === 'par' || command.name === 'item')) block = true;
  }
  return {block: block && !unknown, unsafe: stack.length > 0 || inline !== ''};
}

export function adaptLatexReviewMarkup(source: string): LatexReviewMarkup {
  const parts: string[] = [];
  let i = 0, copied = 0;
  while (i < source.length) {
    if (source[i] === '%') { i = commentEnd(source, i); continue; }
    if (source[i] !== '\\') { i++; continue; }
    const start = i, command = commandAt(source, i);
    i = inlineVerbatimEnd(source, command) ?? command.end;
    if (command.name === 'begin') {
      const environment = groupAt(source, i);
      if (environment) {
        const name = source.slice(environment.contentStart, environment.contentEnd);
        i = environment.end; // Environment-name arguments are opaque too.
        if (verbatimEnvironments.has(name)) {
          const close = '\\end{' + name + '}';
          const end = source.indexOf(close, environment.end);
          i = end < 0 ? source.length : end + close.length;
        }
      } else if (source[skipSpace(source, i)] === '{') i = source.length;
    }
    if (command.name !== 'DIFdel') continue;
    const group = groupAt(source, i);
    // latexdiff emits braced arguments. Leave unrelated hand-written command
    // forms alone, but reject a started group that the generator has cut short.
    if (!group) {
      if (source[skipSpace(source, i)] === '{') return {text: source, unsafeAt: start};
      continue;
    }
    const structure = inspectDeleted(source, group);
    if (structure.unsafe) return {text: source, unsafeAt: start};
    if (structure.block) {
      parts.push(source.slice(copied, start), '\\RRdelblock');
      copied = command.end;
    }
    i = group.end;
  }
  return {text: parts.length ? parts.join('') + source.slice(copied) : source};
}
