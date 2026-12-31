import {balancedDelimiters} from './latexReviewMarkup';

// Only plain columns have a known arity here. Inter-column material and
// widths must be identical. Leave custom templates to normal comparison.
const opening = /^(\\RRpdfanchor\{[\w-]+\})(\s*\\begin\s*\{(tabular\*?)\}(\s*\{\\(?:line|text|column)width\})?\s*\{(?:@\{\\extracolsep\{\\fill\}\}|@\{\})?)([lcr]+)((?:@\{\})?\}\s*)(\\RRpdfend\{[\w-]+\})/;
const rule = /^\s*(?:\\(?:(?:toprule|midrule|bottomrule|addlinespace|hline)\b(?:\[[\w.\\-]+\])?(?!\[)|cmidrule(?:\[[\w.\\-]+\])?(?:\([lr]+\))?\{\d+-\d+\})\s*)*/;
const boundary = /\\RRpdf(anchor|end)\{[\w-]+\}/g;
type Row = {prefix: string; head: string; cells: string[]; tail: string; end: string; firstCell: number; lastCell: number};

function parseTable(source: string) {
  const match = opening.exec(source);
  if (!match || match[3].endsWith('*') !== !!match[4]) return;
  const [, head, start, name, , columns, finish, tail] = match;
  const rows: Row[] = [];
  const syntax = /\\(begin|end)\s*\{([^{}]+)\}|\\\\(?:\[[\w.]+\])?|\\[\s\S]|[{}&]/g;
  let at = syntax.lastIndex = match[0].length;
  let depth = 0, nested = 0;
  let cells: string[] = [];
  for (const token of source.matchAll(syntax)) {
    const text = token[0];
    if (text === '{') depth++;
    else if (text === '}') { if (--depth < 0) return; }
    else if (token[1]) {
      if (depth) return;
      if (token[1] === 'end' && !nested) {
        const last = source.slice(at, token.index);
        if (token[2] !== name || cells.length || !rows.length || rule.exec(last)![0] !== last) return;
        return {head, start, columns, finish, tail, rows, closing: last + text, length: token.index + text.length};
      }
      if (token[2] !== 'tabular') return;
      nested += token[1] === 'begin' ? 1 : -1;
    } else if (!depth && !nested && (text === '&' || text.startsWith('\\\\'))) {
      cells.push(source.slice(at, token.index));
      at = token.index + text.length;
      if (cells.length > columns.length) return;
      if (text === '&') continue;
      // A line-based request can end just after the row delimiter. Keep
      // both markers inside cells so no material precedes the next rule.
      const suffix = /^[ \t]*\r?\n(\\RRpdfend\{[\w-]+\})?/.exec(source.slice(at));
      if (suffix) {
        cells[cells.length - 1] += suffix[1] ?? '';
        at += suffix[0].length;
      }
      const marks = [...cells.join('&').matchAll(boundary)];
      const first = marks[0]?.[1] === 'anchor' ? marks[0][0] : '';
      const last = marks.at(-1)?.[1] === 'end' ? marks.at(-1)![0] : '';
      if (marks.length !== Number(!!first) + Number(!!last)) return;
      let firstCell = first ? cells.findIndex(c => c.includes(first)) : 0;
      if (first && cells[firstCell].trimEnd().endsWith(first)) firstCell++;
      const lastCell = last ? cells.findIndex(c => c.includes(last)) : cells.length - 1;
      cells = cells.map(cell => cell.replace(boundary, '').trim());
      const prefix = rule.exec(cells[0])![0];
      cells[0] = cells[0].slice(prefix.length);
      if (cells.some(cell => !balancedDelimiters(cell) || /\\(?:toprule|midrule|bottomrule|addlinespace|hline|cmidrule)\b/.test(cell))) return;
      rows.push({prefix, head: first, cells, tail: last, end: text, firstCell, lastCell});
      cells = [];
    }
  }
}

// Match the same columns across all rows, including repeated values. Moving
// the candidate gap by one changes just one cell match per row.
function columnGap(narrow: Row[], wide: Row[], count: number, extra: number) {
  const scores = Array<number>(count).fill(0);
  let first = 0, last = count;
  for (const [i, row] of wide.entries()) {
    const cells = narrow[i].cells;
    if (cells.length === row.cells.length) continue;
    if (cells.length + extra !== row.cells.length) return;
    first = Math.max(first, row.firstCell);
    last = Math.min(last, row.lastCell - extra + 1);
    for (const [j, cell] of cells.entries()) {
      scores[j] += Number(row.cells[j] === cell) - Number(row.cells[j + extra] === cell);
    }
  }
  if (first > last) return;
  let best = first, score = 0, max = 0;
  for (let i = first; i < last; i++) {
    score += scores[i];
    if (score >= max) { max = score; best = i + 1; }
  }
  return best;
}

function reviewCells(old: string[], next: string[], gap: number) {
  const count = Math.max(old.length, next.length);
  const pad = (cells: string[]) => cells.length === count ? cells :
    [...cells.slice(0, gap), ...Array<string>(count - cells.length).fill(''), ...cells.slice(gap)];
  const before = pad(old);
  return pad(next).map((cell, i) => {
    if (before[i] === cell) return cell;
    const removed = before[i] ? '\\RRdeltext{\\mbox{' + before[i] + '}}' : '';
    const added = cell ? '\\RRadd{' + cell + '}' : '';
    return removed && added
      ? '\\begin{tabular}[b]{@{}c@{}}' + removed + '\\\\[2pt]' + added + '\\end{tabular}'
      : removed + added;
  }).join(' & ');
}

/** Compare the same rows in the wider template. A changed column may be
 * inserted or removed, even when the request covers only part of a row.
 * No content may move across a review boundary into another row. */
export function columnChange(before: string, after: string) {
  const old = parseTable(before), next = parseTable(after);
  if (!old || !next || old.columns.length === next.columns.length || old.start !== next.start ||
      old.finish !== next.finish || old.closing !== next.closing || old.rows.length !== next.rows.length) return;
  const wider = old.columns.length > next.columns.length ? old : next;
  const narrow = wider === old ? next : old;
  const gap = columnGap(narrow.rows, wider.rows, narrow.columns.length, wider.columns.length - narrow.columns.length);
  if (gap === undefined) return;
  // A separate noalign box places the column-spec destination at the top
  // of the alignment without starting a cell before \toprule.
  const parts = [wider.start + wider.columns + wider.finish + '\\noalign{' + next.head + next.tail + '}\n'];
  let open = false;
  for (const [i, row] of next.rows.entries()) {
    const prev = old.rows[i];
    if (prev.head !== row.head || prev.tail !== row.tail || prev.prefix !== row.prefix || prev.end !== row.end) return;
    if (row.head) {
      if (open) return;
      open = true;
      parts.push('');
    }
    if (!open && (row.tail || prev.cells.join('&') !== row.cells.join('&'))) return;
    // Start the cell template before an expandable anchor can test \ifvmode.
    const anchor = row.head ? '\\relax' + row.head : '';
    parts[parts.length - 1] += row.prefix + anchor + reviewCells(prev.cells, row.cells, gap) + row.tail + row.end + '\n';
    if (row.tail) open = false;
  }
  if (open) return;
  parts[parts.length - 1] += next.closing;
  return {parts, beforeLength: old.length, afterLength: next.length};
}
