import {completeReviewMath, fractionArgumentDelta, fractionScriptDelta, maxBlockLength} from './latexMathDelta';

/** Adapt complete deleted structures without changing ordinary latexdiff fragments.
 * This is a bounded lexical pass, not a general TeX parser. Macro arguments are
 * opaque: commands inside them are never promoted to top-level structures.
 */
const displayEnvironments = new Set(['displaymath', 'equation', 'equation*', 'align', 'align*', 'multline', 'multline*']);
const blockEnvironments = new Set([
  ...displayEnvironments,
  'theorem', 'proposition', 'corollary', 'lemma', 'example', 'remark',
  'definition', 'proof', 'enumerate', 'itemize', 'description',
]);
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
// A well-formed TeX document can still print a different product if latexdiff
// turns its grouping delimiters into comments. Retry rather than render it.
export function lostMathGrouping(source: string, at: number): boolean {
  return source.startsWith('%DIFDELCMD', at) &&
    /^%DIFDELCMD\s*<[^\r\n]*\\(?:(?:left|right|middle|[bB]igg?[lrm]?|[dt]?frac)(?![A-Za-z])|(?:begin|end)\s*\{cases\})/.test(
      source.slice(at, commentEnd(source, at)));
}

function inspectDeleted(source: string, group: Group, mode: 'fragment' | 'environment' | 'passage' = 'fragment', ink?: Group[]) {
  const singleEnvironment = mode === 'environment';
  let hasDisplay = false, numbered = false;
  const stack: string[] = [];
  let block = false, unknown = false, inline = '', displays = 0, i = group.contentStart;
  while (i < group.contentEnd) {
    const char = source[i]!;
    if (char === '%') {
      if (lostMathGrouping(source, i)) return {block: false, unsafe: true};
      i = commentEnd(source, i); continue;
    }
    // A nested group may be an argument to an arbitrary macro. Do not interpret
    // its contents as a display, list, or paragraph belonging to this fragment.
    if (char === '{') {
      const nested = groupAt(source, i);
      if (!nested || nested.end > group.contentEnd) return {block: false, unsafe: true};
      if (mode === 'passage' && /\\(?:begin\b|end\b|label\b|[\[\]])/.test(source.slice(i, nested.end))) {
        return {block: false, unsafe: true};
      }
      // Only the directly enclosed, standalone correction ink is transparent.
      // Passing its displays to ulem as part of one prose group breaks TeX.
      if (ink && !inline && stack.length === 1 && !displays && source.startsWith(inkOpening, i) &&
          standaloneInkDisplay(source, nested)) ink.push(nested);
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
    if (mode === 'passage' && command.name === 'label') {
      const owner = stack.at(-1) ?? '';
      if (owner === 'equation') numbered = true;
      else if (!/^(?:theorem|proposition|corollary|lemma|example|remark|definition)$/.test(owner)) {
        return {block: false, unsafe: true};
      }
    }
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
      if (command.name === '[') {
        if (mode === 'passage' && displays) return {block: false, unsafe: true};
        stack.push('[]'); displays++; block = hasDisplay = true;
      } else {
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
        if (mode === 'passage') {
          // The private counter covers only one equation, never an alignment
          // or a second numbered display. Keep nested math on the normal path.
          if (inline || displays || !blockEnvironments.has(environment) ||
              environment === 'align' || environment === 'multline' || (environment === 'equation' && numbered)) {
            return {block: false, unsafe: true};
          }
        }
        if (!inline && (blockEnvironments.has(environment) ||
            (singleEnvironment && !stack.length && environment === 'cases'))) block = true;
        else if (!displays) unknown = true;
        stack.push(environment);
        if (displayEnvironments.has(environment)) {
          displays++;
          hasDisplay = true;
        }
      } else {
        if (stack.pop() !== environment) return {block: false, unsafe: true};
        // A label on a nearby theorem cannot stand in for a missing equation label.
        if (mode === 'passage' && environment === 'equation' && !numbered) return {block: false, unsafe: true};
        if (singleEnvironment && !stack.length && i !== group.contentEnd) return {block: false, unsafe: true};
        if (displayEnvironments.has(environment)) displays--;
      }
      continue;
    }
    if (!inline && (command.name === 'par' || command.name === 'item')) block = true;
  }
  return {block: block && !unknown && (mode !== 'passage' || hasDisplay), unsafe: stack.length > 0 || inline !== '', numbered};
}

function completeBlock(body: string, mode: 'environment' | 'passage' | 'fragment', ink?: Group[]) {
  if (/\\(?:verb|lstinline|RRpdf\w*)\b/.test(body)) return;
  const source = '{' + body + '}', group = groupAt(source, 0);
  if (!group || group.end !== source.length) return;
  const result = inspectDeleted(source, group, mode, ink);
  if (result.block && !result.unsafe) return result;
}

const statementOpening = /^\\begin\{(?:theorem|proposition|corollary|lemma|example|remark|definition|proof)\}/;

const inkOpening = '{\\relax{}';

/** Only a complete, independently typeset statement can bypass word matching. */
export function isReviewStatement(text: string): boolean {
  const body = text.trim();
  return statementOpening.test(body) &&
    !!completeBlock(body, 'environment');
}

/** Only protect complete list fragments that can pass through the block scanner. */
export function isReviewItemRun(text: string): boolean {
  return text.length <= maxBlockLength && /^\s*\\item\b/.test(text) &&
    !/\\(?:DIF\w*|setcounter|addtocounter|stepcounter|refstepcounter|includegraphics|tag)\b/.test(text) &&
    !!completeBlock(text.trim(), 'fragment');
}

export function reviewDisplayKind(text: string): string | undefined {
  const body = text.trim();
  const name = /^\\begin\s*\{([a-z]+\*?)\}/.exec(body)?.[1];
  if (name && (displayEnvironments.has(name) || name === 'cases') && completeBlock(body, 'environment')) return name;
}

// A prior addition may now be deleted in full. Expose the contents to the
// deletion renderer only when a single known wrapper owns the whole block.
export function deletedReviewBody(text: string): string {
  if (text.length > maxBlockLength) return text;
  const trimmed = text.trim();
  const ink = trimmed.startsWith(inkOpening);
  if (!ink && !/^\\reviewadd\s*\{/.test(trimmed)) return text;
  const group = groupAt(trimmed, ink ? 0 : '\\reviewadd'.length);
  if (!group || group.end !== trimmed.length) return text;
  return trimmed.slice(ink ? inkOpening.length : group.contentStart, group.contentEnd) + text.slice(text.trimEnd().length);
}

// Shared prose can pull a deleted display across the previous change's end
// marker. Only isolate whole passages the block renderer can typeset itself.
export function deletedReviewPassage(body: string) {
  if (body.length > maxBlockLength || /%|\\(?:DIF\w*|item|tag|nonumber|notag)\b/.test(body) ||
      /\\(?:part|chapter|(?:sub){0,2}section|(?:sub)?paragraph|(?:set|addto|(?:ref)?step|new)counter|addcontentsline|appendix)\b/.test(body)) return;
  if (!/^\s*\p{L}/u.test(body)) return;
  const block = completeBlock(body, 'passage');
  if (block) return {body, numbered: block.numbered};
}

// A deleted cases environment loses its alignment if latexdiff comments out
// the separators. Keep it in math mode, paired only with a complete math atom.
export function isReviewMathAtom(text: string): boolean {
  const body = text.trim();
  if (!body || /[&$%]|\\(?:\\|begin\b|end\b|label\b|verb\b|lstinline\b|RRpdf|[\[\]()])/.test(body)) return false;
  return groupAt('{' + body + '}', 0)?.end === body.length + 2;
}

// Only known one-argument commands can stand alone at a physical line
// boundary. For example, a balanced fraction numerator still needs its denominator.
export function isReviewInlineCommand(text: string): boolean {
  const body = text.trim();
  if (!/^\\(?:text(?:up|normal|it|bf|rm|sf|tt)?|(?:ref|eqref|pageref|autoref)\*?)\s*\{/.test(body) ||
      !isReviewMathAtom(body)) return false;
  return groupAt(body, body.indexOf('{'))?.end === body.length;
}

export function separateReviewDisplays(old: string, next: string): boolean {
  const from = reviewDisplayKind(old), to = reviewDisplayKind(next);
  if (from === 'cases' || to === 'cases') return isReviewMathAtom(from === 'cases' ? next : old);
  return !!from && !!to && from !== to;
}

type CasesSide = 'deletion' | 'before' | 'after';

// Leave the row separator and its optional gap outside the strike box.
// Never cut a cell through a macro argument or a nested array.
function casesBlock(text: string, side: CasesSide): string | undefined {
  const match = /^(\s*\\begin\s*\{cases\})([\s\S]*)(\\end\s*\{cases\}\s*)$/.exec(text);
  if (!match || /%|\\(?:begin|end|label|tag|noalign|intertext)\b/.test(match[2]!)) return;
  const cells = match[2]!.split(/(&|\\\\\*?(?:[ \t]*\[[ \t]*[+-]?[\d.]+[a-z]+[ \t]*\])?)/);
  const validCell = side === 'deletion' ? isReviewMathAtom : intactMathAtom;
  for (let i = 0; i < cells.length; i += 2) {
    const cell = cells[i]!;
    if (!cell.trim()) continue;
    if (!validCell(cell) || cell.endsWith('\\') ||
        (cells[i - 1]?.startsWith('\\\\') && /^\s*\[/.test(cell))) return;
    if (side !== 'after') cells[i] = '\\DIFdel{' + cell + '}';
  }
  if (side === 'after') return text;
  return '{\\color{red}' + match[1] + cells.join('') + match[3] + '}';
}

// The change can start at the cases block or include the entire left side.
// Never split a delimiter or macro argument that encloses the array.
function casesExpression(body: string, side: CasesSide): string | undefined {
  const start = body.search(/\\begin\s*\{cases\}/);
  if (start < 0) return;
  const lhs = body.slice(0, start), block = body.slice(start);
  if (lhs.trim()) {
    if (!/[=<>]\s*$/.test(lhs)) return;
    if (side === 'deletion') {
      if (!isReviewMathAtom(lhs) || /\\(?:left|right)\b/.test(lhs)) return;
    } else if (!intactMathAtom(lhs)) return;
  }
  if (side !== 'deletion' && reviewDisplayKind(block) !== 'cases') return;
  // An isolated old cases block already has its own deletion renderer.
  if (side === 'before' && !lhs.trim()) return casesBlock(body, 'deletion');
  const cases = casesBlock(block, side);
  if (cases) return (side === 'after' || !lhs.trim() ? lhs : '\\DIFdel{' + lhs + '}') + cases;
}

function standaloneInkDisplay(source: string, group: Group) {
  const line = source.lastIndexOf('\n', group.start - 1) + 1;
  if (!line || !/^[ \t]*$/.test(source.slice(line, group.start)) ||
      !/^[ \t]*(?:\r?\n|$)/.test(source.slice(group.end))) return false;
  const previous = source.slice(source.lastIndexOf('\n', line - 2) + 1, line - 1).trimEnd();
  // Do not mistake an argument continued onto the next line for a paragraph.
  if (!/(?:[.!?]|\\begin\{(?:lemma|theorem|proof|proposition|corollary|definition|remark|example)\}(?:\s*\\label\{[^{}]+\})?)$/.test(previous)) return false;
  const body = source.slice(group.start + inkOpening.length, group.contentEnd);
  return /^\s*\p{L}/u.test(body) && /\\begin\{(?:equation|align|multline|displaymath)\*?\}/.test(body) &&
    !/\\(?:[egx]?def|let|color|(?:re)?newcommand|setlength|bfseries|itshape|small|large)\b/.test(body) &&
    !!completeBlock(body, 'fragment');
}

export function markReviewDeletion(text: string): string {
  if (text.length <= maxBlockLength && text.includes(inkOpening)) {
    const ink: Group[] = [], trimmed = text.trim();
    if (statementOpening.test(trimmed) &&
        completeBlock(trimmed, 'environment', ink) && ink.length) {
      const source = '{' + trimmed + '}';
      const parts: string[] = [];
      let at = 1;
      for (const group of ink) {
        parts.push(source.slice(at, group.start), source.slice(group.start + inkOpening.length, group.contentEnd));
        at = group.end;
      }
      const body = parts.join('') + source.slice(at, -1);
      if (isReviewStatement(body)) text = text.replace(trimmed, () => body);
    }
  }
  return casesBlock(text, 'deletion') ?? '\\DIFdel{' + text + '}';
}

// Keep the math verbatim, removing only active numbering commands in the
// disposable deletion. A space prevents joining a preceding control word
// with the next variable. Skip escaped control sequences and comments.
function withoutDisplayNumbering(body: string): string | undefined {
  let i = 0, copied = 0;
  const parts: string[] = [];
  while (i < body.length) {
    if (body[i] === '%') { i = commentEnd(body, i); continue; }
    if (body[i] !== '\\') { i++; continue; }
    const start = i, command = commandAt(body, i);
    i = command.end;
    if (command.name !== 'tag' && command.name !== 'label') continue;
    i = skipSpace(body, i);
    if (command.name === 'tag' && body[i] === '*') i++;
    if (command.name === 'label' && body[i] === '[') {
      const end = body.indexOf(']', i + 1);
      if (end === -1 || !/^[\w.:-]+$/.test(body.slice(i + 1, end))) return;
      i = end + 1;
    }
    const arg = groupAt(body, i);
    if (!arg) return;
    // Stripping a standalone label or tag must not leave a blank line:
    // amsmath treats it as a paragraph break inside the deleted display.
    const line = body.lastIndexOf('\n', start - 1) + 1;
    const newline = /^[ \t]*\r?\n/.exec(body.slice(arg.end));
    if (newline && line >= copied && /^[ \t]*$/.test(body.slice(line, start))) {
      parts.push(body.slice(copied, line));
      copied = i = arg.end + newline[0].length;
    } else {
      parts.push(body.slice(copied, start), ' ');
      copied = i = arg.end;
    }
  }
  return parts.join('') + body.slice(copied);
}

/** Preserve a deleted formula before latexdiff can comment out its delimiters.
 * The deleted copy must neither advance counters nor redefine live labels. */
export function deletedReviewDisplay(text: string): string | undefined {
  const kind = reviewDisplayKind(text);
  if (!kind) return;
  const outer = /^(\s*)\\begin\s*\{[a-z]+\*?\}([\s\S]*)\\end\s*\{[a-z]+\*?\}(\s*)$/.exec(text);
  if (!outer) return;
  const body = withoutDisplayNumbering(outer[2]!);
  if (!body?.trim()) return;
  // displaymath also works when the manuscript does not use amsmath.
  const env = kind === 'equation' ? 'displaymath' : kind === 'align' || kind === 'multline' ? kind + '*' : kind;
  const open = outer[1] + '\\begin{' + env + '}', close = '\\end{' + env + '}' + outer[3];
  if (env === 'displaymath' || env === 'equation*') {
    const cases = casesExpression(body, 'deletion');
    if (cases) return open + cases + close;
  }
  return markReviewDeletion(open + body + close);
}

// A math accent takes the next token as its argument. In "\dot \DIFadd{u+v}"
// the accent would consume the change command, not the letter u.
const mathAccents = /^(?:dot|ddot|dddot|ddddot|hat|widehat|check|breve|acute|grave|tilde|widetilde|bar|vec|mathring|overline|underline|overrightarrow|overleftarrow)$/;
const diffCommand = /\\DIF(?:add|del)(?:begin|end)?(?![A-Za-z@])/y;

// A boundary in a display must not become the next argument of a command.
export function safeDisplayFragment(fragment: string): boolean {
  if (!balancedDelimiters(fragment) || /[_^]\s*$/.test(fragment)) return false;
  const last = /\\([A-Za-z@]+)\s*$/.exec(fragment)?.[1];
  return !last || (!mathAccents.test(last) && !/^(?:[dt]?frac|sqrt|tag|label|text|operatorname)$/.test(last));
}

// Apply the same label mapping to deleted statements and separate deleted
// prose referring to them. Unchanged and added references keep the live key.
function renameDeletedReferences(text: string, labels: ReadonlyMap<string, string>): string {
  const token = /\\(?:label(?:\[[\w.:-]+\])?|[cC]ref|ref|eqref|pageref|[aA]utoref|[vV]ref|labelcref|labelcpageref)\*?\s*\{([\w.,: \t\r\n-]+)\}|\\[\s\S]|%[^\r\n]*/g;
  return text.replace(token, (match, keys?: string) => {
    if (!keys) return match;
    return match.slice(0, match.indexOf('{') + 1) + keys.replace(/[\w.:-]+/g, key => labels.get(key) ?? key) + '}';
  });
}

// A \left cannot be closed by a \right in a different argument or group.
// The delimiters themselves may differ, as in \left. ... \right|.
export function balancedDelimiters(text: string) {
  const depth = [0];
  for (const match of text.matchAll(/\\([A-Za-z@]+)|\\[\s\S]|[{}]/g)) {
    const level = depth.length - 1;
    if (match[0] === '{') depth.push(0);
    else if (match[0] === '}') { if (depth.pop() !== 0) return false; }
    else if (match[1] === 'left') depth[level]++;
    else if (match[1] === 'right') { if (--depth[level] < 0) return false; }
    else if (match[1] === 'middle' && !depth[level]) return false;
  }
  return depth.length === 1 && depth[0] === 0;
}

// A changed display tail can lose a closing delimiter when latexdiff
// pairs it with a different nesting level. Only compare complete terms.
function displayGroups(text: string) {
  if (text.length > maxBlockLength || !isReviewMathAtom(text) || !balancedDelimiters(text) ||
      /^\s*[_^]|[_^\\]\s*$|\\(?:DIF|RR|tag\b|notag\b|nonumber\b|intertext\b)/.test(text)) return;
  let groups = 0, depth = 0;
  for (const token of text.matchAll(/\\([A-Za-z@]+)|\\[\s\S]|[{}]/g)) {
    if (token[0] === '{') {
      // Bound rescans of nested fraction arguments.
      if (++depth > 24) return;
    } else if (token[0] === '}') depth--;
    else if (!depth && (token[1] === 'left' || /^[bB]igg?l$/.test(token[1] ?? ''))) groups++;
    else if (/^[dt]?frac$/.test(token[1] ?? '')) {
      const numerator = groupAt(text, token.index! + token[0].length);
      if (!numerator || !groupAt(text, numerator.end)) return;
    }
  }
  return groups;
}

// Preserve source macros verbatim inside one intact formula. Their arity
// need not be known because we never split the formula into smaller edits.
export function intactMathAtom(text: string): boolean {
  return displayGroups(text) !== undefined;
}

// The recovery path can compare an entire display body when both delimiters
// are outside the edit. Normalize only for validation, never for typesetting.
export function completeDisplayBody(text: string) {
  if (text.length > maxBlockLength || !isReviewMathAtom(text) || !balancedDelimiters(text)) return false;
  const checked = text.replace(/\\(?:left|right|middle|[bB]igg?[lr]?)\s*(?:\\[|{}]|[()[\]|.])/g, '|')
    .replace(/(\\[dt]?frac)\s*(\d)\s*(\d)/g, '$1{$2}{$3}');
  return completeReviewMath(checked);
}

export function displayTailReplacement(old: string, next: string, wholeDisplay = false): string | undefined {
  if (old.length > maxBlockLength || next.length > maxBlockLength) return;
  // latexdiff can comment out delimiters when matching across a cases boundary.
  // Keep the added array intact and strike deleted cells individually.
  const removed = casesExpression(old, 'before'), added = casesExpression(next, 'after');
  if (removed || added) {
    if (!intactMathAtom(removed ? next : old)) return;
  } else if (wholeDisplay) {
    if (!completeDisplayBody(old) || !completeDisplayBody(next)) return;
  } else {
    if (!/\\(?:left|[bB]igg?l)\b/.test(old)) return;
    const from = displayGroups(old), to = displayGroups(next);
    if (!from || to === undefined || from === to) return;
  }
  // Keep shared terms, numbering and the review destination outside the
  // two rows. Wide expressions would run into the margin side by side.
  const first = removed ? ' ' + removed : '\\RRdelmath{' + old.trim() + '}';
  const second = removed || added ? next : next.trim();
  return '\\begin{array}[t]{@{}l@{}}\\displaystyle' + first +
    '\\\\[4pt]\\displaystyle\\RRadd{' + second + '}\\end{array}';
}

function fraction(source: string, group: Group) {
  const body = source.slice(group.contentStart, group.contentEnd);
  const command = /^\s*\\([dt]?frac)\s*(?=\{)/.exec(body);
  if (!command || !isReviewMathAtom(body) || /\\DIF/.test(body)) return;
  const top = groupAt(body, command[0].length);
  const bottom = top && groupAt(body, top.end);
  if (!top || !bottom || body.slice(bottom.end).trim()) return;
  return {body, name: command[1], top, bottom};
}

// latexdiff can comment out \left( and \right) and alternate old/new
// arguments around a shared comma. Rebuild the two complete groups from
// active, braced math only. Never uncomment arbitrary TeX or span an anchor.
function groupedFractions(source: string, at: number) {
  const open = /\s*%DIFDELCMD[ \t]*<[ \t]*\\left[ \t]*\([ \t]*%%%[ \t]*\r?\n/y;
  open.lastIndex = at;
  if (!open.test(source)) return;
  const text = source.slice(open.lastIndex, at + maxBlockLength);
  let i = 0, size = '';
  const old: string[] = [], next: string[] = [];
  function take(token: RegExp) {
    token.lastIndex = i;
    const match = token.exec(text);
    if (match) i = token.lastIndex;
    return match;
  }
  while (i < text.length) {
    if (!take(/\s*\\DIFdel\s*(?=\{)/y)) return;
    const del = groupAt(text, i);
    const part = del && fraction(text, del);
    if (!del || !part || !balancedDelimiters(part.body)) return;
    old.push(part.body);
    i = del.end;
    const close = take(/\s*%DIFDELCMD[ \t]*<[ \t]*\\right[ \t]*\)[ \t]*(?:\r?\n%DIFDELCMD[ \t]*<[ \t]*)?%%%[ \t]*\r?\n/y);
    if (!take(/\s*\\DIFdelend\s*\\DIFaddbegin\s*/y)) return;
    if (!next.length) size = take(/\\([bB]igg?)l\s*\(/y)?.[1] ?? '';
    if (!take(/\s*\\DIFadd\s*(?=\{)/y)) return;
    const add = groupAt(text, i);
    if (!add) return;
    const value = text.slice(add.contentStart, add.contentEnd);
    if (!isReviewMathAtom(value) || /\\DIF/.test(value) || !balancedDelimiters(value)) return;
    next.push(value);
    i = add.end;
    if (close) {
      if (size && take(/\s*\\([bB]igg?)r\s*\)/y)?.[1] !== size) return;
      if (!take(/\s*\\DIFaddend(?![A-Za-z@])/y)) return;
      const added = size ? '\\' + size + 'l(' + next.join(',') + '\\' + size + 'r)' : next.join(',');
      return {text: '\\RRdelmath{\\left(' + old.join(',') + '\\right)}\\,\\RRadd{' + added + '}', end: open.lastIndex + i};
    }
    if (!take(/\s*\\DIFaddend\s*,\s*\\DIFdelbegin(?![A-Za-z@])/y)) return;
  }
}

// Only compact two complete, adjacent latexdiff calls. When we cannot
// compare an argument safely, retain both original marked fractions.
function fractionPair(source: string, at: number) {
  const opening = /\s*\\DIFdel\s*(?=\{\s*\\[dt]?frac\s*\{)/y;
  opening.lastIndex = at;
  if (!opening.test(source)) return;
  const old = groupAt(source, opening.lastIndex);
  if (!old || old.end - at > maxBlockLength) return;
  const middle = /\s*\\DIFdelend\s*\\DIFaddbegin\s*\\DIFadd\s*(?=\{)/y;
  middle.lastIndex = old.end;
  if (!middle.test(source)) return;
  const next = groupAt(source, middle.lastIndex);
  if (!next || next.end - middle.lastIndex > maxBlockLength) return;
  const closing = /\s*\\DIFaddend(?![A-Za-z@])/y;
  closing.lastIndex = next.end;
  if (!closing.test(source)) return;

  const a = fraction(source, old), b = fraction(source, next);
  if ((a && !balancedDelimiters(a.body)) || (b && !balancedDelimiters(b.body))) return {unsafe: true};
  if (!a || !b || a.name !== b.name) return;
  const compare = (left: Group, right: Group) => {
    const prev = a.body.slice(left.contentStart, left.contentEnd);
    const curr = b.body.slice(right.contentStart, right.contentEnd);
    return prev === curr ? curr : fractionArgumentDelta(prev, curr) ?? fractionScriptDelta(prev, curr);
  };
  const top = compare(a.top, b.top), bottom = compare(a.bottom, b.bottom);
  if (top === undefined || bottom === undefined) return;
  const text = b.body.slice(0, b.top.contentStart) + top + b.body.slice(b.top.contentEnd, b.bottom.contentStart) +
    bottom + b.body.slice(b.bottom.contentEnd);
  return {text, end: closing.lastIndex};
}

export function adaptLatexReviewMarkup(source: string, labels?: ReadonlyMap<string, string>): LatexReviewMarkup {
  const parts: string[] = [];
  let i = 0, copied = 0;
  while (i < source.length) {
    if (source[i] === '%') {
      if (lostMathGrouping(source, i)) return {text: source, unsafeAt: i};
      i = commentEnd(source, i); continue;
    }
    if (source[i] !== '\\') { i++; continue; }
    const start = i, command = commandAt(source, i);
    i = inlineVerbatimEnd(source, command) ?? command.end;
    if (command.name === 'DIFdelbegin') {
      const pair = fractionPair(source, i) ?? groupedFractions(source, i);
      if (pair && 'unsafe' in pair) return {text: source, unsafeAt: start};
      if (pair?.text !== undefined) {
        parts.push(source.slice(copied, start), pair.text);
        copied = i = pair.end;
        continue;
      }
    }
    if (mathAccents.test(command.name)) {
      diffCommand.lastIndex = skipSpace(source, i);
      if (diffCommand.test(source)) return {text: source, unsafeAt: start};
    }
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
    if (labels?.size) {
      const content = source.slice(group.contentStart, group.contentEnd);
      parts.push(source.slice(copied, group.contentStart), renameDeletedReferences(content, labels));
      copied = group.contentEnd;
    }
    i = group.end;
  }
  return {text: parts.length ? parts.join('') + source.slice(copied) : source};
}
