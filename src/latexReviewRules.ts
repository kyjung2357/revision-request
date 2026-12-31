import {displayMathDelta, inlineMathDelta} from './latexMathDelta';

// Ignore comment text for comparisons, but never treat escaped percent signs
// or the contents of a literal \verb as comments.
function withoutCommentText(text: string): string {
  return text.replace(/\\(?:verb\*?|lstinline)(?:\[[^\]\r\n]*\])?([^\w\s])[^\r\n]*?\1|\\[\s\S]|%[^\r\n]*/g,
    token => token.startsWith('%') ? '' : token);
}

const compact = (text: string) => text.replace(/\s+/g, ' ').trim();
const labels = /\\label(?:\[[\w.:-]+\])?\s*\{[^{}]*\}/g;

/** A physical line may contain unchanged prose ahead of a non-printing edit. */
export function sourceOnlyChange(before: string, after: string): 'Label' | 'Comment or whitespace' | undefined {
  const old = withoutCommentText(before), next = withoutCommentText(after);
  if (compact(old) === compact(next)) return 'Comment or whitespace';
  if (compact(old.replace(labels, '')) === compact(next.replace(labels, ''))) return 'Label';
}

// Structural changes still need an independent decision. Show the source cue
// even when the only differences are grouping or the layout of a formula.
export function isStructureOnlyChange(before: string | null, after: string | null): boolean {
  if (before === after) return false;
  // Braces, alignment tabs and spaces can change the meaning of real content.
  // Only discard grouping characters in fragments made entirely of layout.
  // Moving a label together with a display delimiter has no visible text.
  const layout = (text: string) => !withoutCommentText(text).replace(labels, '')
    .replace(/\\(?:begin|end)\s*\{(?:proof|equation|align|multline|gather|displaymath)\*?\}|\\color\s*\{(?:blue|red)\}|\\(?:noindent|medskip|smallskip|bigskip|par)\b|\\\\(?:\[[^\]]*\])?/g, '')
    .replace(/[{}\s]/g, '');
  if (layout(before ?? '') && layout(after ?? '')) return true;
  if (!before || !after) return false;
  return displayMathDelta(before, after) === after || inlineMathDelta(before, after) === after;
}

// Strip only the usual paragraph-level correction ink from the two disposable
// snapshots. Leave grouped text intact, including any outer styles, and run
// this before rendering new red/blue markup. "code" masks comments and literals.
export function neutralizeReviewInk(source: string, code: string): string {
  if (!code.includes('\\color')) return source;
  const document = /\\begin\s*\{document\}/.exec(code);
  const bodyStart = document ? document.index + document[0].length : 0;
  const tokens = /\\(?:begin|end)\s*\{(?:figure|table|tikzpicture|axis|picture|tabular|longtable|equation|displaymath|math|align(?:at)?|flalign|gather|multline|eqnarray)\*?\}|\\color[ \t]*\{(?:red|blue)\}|\\[\s\S]|\$\$?/g;
  tokens.lastIndex = bodyStart;
  const parts: string[] = [];
  let protectedDepth = 0, dollars = '', copied = 0;
  for (const token of code.matchAll(tokens)) {
    const value = token[0], at = token.index!;
    if (value.startsWith('\\begin') || value === '\\(' || value === '\\[') protectedDepth++;
    else if (value.startsWith('\\end') || value === '\\)' || value === '\\]') protectedDepth = Math.max(0, protectedDepth - 1);
    else if (value.startsWith('$')) dollars = dollars === value ? '' : value;
    else if (!protectedDepth && !dollars && value.startsWith('\\color')) {
      const line = Math.max(bodyStart, code.lastIndexOf('\n', at) + 1);
      const prefix = code.slice(line, at).replace(/\\RRpdf(?:anchor|end)\{[\w-]+\}/g, '').trim();
      const end = at + value.length;
      if (prefix !== '{' && (prefix || !/^[ \t]*(?:\r?\n|$)/.test(code.slice(end)))) continue;
      if (!source.startsWith(value, at)) continue;
      parts.push(source.slice(copied, at), '\\relax{}');
      copied = end;
    }
  }
  return copied ? parts.join('') + source.slice(copied) : source;
}
