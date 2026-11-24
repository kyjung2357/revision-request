import { parseTree, type Node, type ParseError } from 'jsonc-parser';
import type { NotebookReviewHunk } from './notebookReview';

export interface NotebookSourceSplit {
  children: {lineOffset: number; before: string; after: string}[];
  actionIds: string[];
}
interface StringToken {start: number; end: number; arrayStart: number; arrayEnd: number; owner: string; value: string}
interface PhysicalLine {text: string; ending: string; start: number; end: number}
const MAX_ISOLATED_BYTES = 40 * 1024 * 1024;

function physicalLines(text: string, offset: number): PhysicalLine[] {
  let position = offset;
  return (text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? []).map(value => {
    const ending = value.match(/(?:\r\n|\r|\n)$/)?.[0] ?? '';
    const row = {text: value.slice(0, value.length - ending.length), ending, start: position, end: position + value.length - ending.length};
    position += value.length;
    return row;
  });
}
function property(node: Node, name: string): Node | undefined {
  const found = node.children?.filter(item => item.type === 'property' && item.children?.[0]?.value === name);
  return found?.length === 1 ? found[0]!.children?.[1] : undefined;
}
function sourceTokens(text: string): StringToken[] {
  const bom = text.startsWith('\uFEFF') ? 1 : 0, json = text.slice(bom);
  const value = JSON.parse(json);
  const errors: ParseError[] = [], root = parseTree(json, errors, {disallowComments: true});
  if (!root || errors.length || root.type !== 'object' || value.nbformat !== 4 || !Array.isArray(value.cells)) return [];
  const cells = property(root, 'cells');
  if (cells?.type !== 'array') return [];
  const tokens: StringToken[] = [];
  for (const [index, cell] of (cells.children ?? []).entries()) {
    if (cell.type !== 'object') continue;
    const source = property(cell, 'source'), raw = value.cells[index];
    if (source?.type !== 'array' || source.children?.some(item => item.type !== 'string')) continue;
    const {source: _source, ...metadata} = raw;
    const owner = typeof raw.id === 'string' ? 'id:' + raw.id : JSON.stringify(metadata);
    for (const token of source.children ?? []) tokens.push({start: bom + token.offset, end: bom + token.offset + token.length,
      arrayStart: bom + source.offset, arrayEnd: bom + source.offset + source.length, owner, value: token.value});
  }
  return tokens;
}
function onlyToken(tokens: StringToken[], line: PhysicalLine): StringToken | undefined {
  let low = 0, high = tokens.length;
  while (low < high) {const middle = (low + high) >>> 1; if (tokens[middle]!.start < line.start) low = middle + 1; else high = middle;}
  const token = tokens[low];
  if (!token || token.end > line.end || (tokens[low + 1]?.start ?? Infinity) < line.end) return;
  return token;
}

/** Split only whole physical JSON rows that replace source-array strings.
 * Array punctuation and every byte outside the selected string are preserved.
 * A compact source string or a structural insertion/deletion stays atomic.
 */
export function getNotebookSourceSplit(beforeText: string, afterText: string, hunks: NotebookReviewHunk[], parentHunkId: string): NotebookSourceSplit | undefined {
  try {
    const parent = hunks.find(hunk => hunk.id === parentHunkId);
    if (!parent || parent.conflict || parent.undoBlocked) return;
    const before = physicalLines(parent.before, parent.start);
    if (before.length < 2 || before.length > 10_000) return;
    let delta = 0, proposedStart: number | undefined;
    for (const hunk of [...hunks].sort((a, b) => a.start - b.start || a.index - b.index)) {
      if (hunk.id === parentHunkId) {proposedStart = hunk.start + delta; break;}
      delta += hunk.after.length - hunk.before.length;
    }
    if (proposedStart === undefined || beforeText.slice(parent.start, parent.end) !== parent.before ||
        afterText.slice(proposedStart, proposedStart + parent.after.length) !== parent.after) return;
    const after = physicalLines(parent.after, proposedStart);
    if (before.length !== after.length || before.some((line, index) => line.ending !== after[index]!.ending)) return;
    const oldTokens = sourceTokens(beforeText), newTokens = sourceTokens(afterText);
    const children: NotebookSourceSplit['children'] = [];
    let originalArray: number | undefined, proposedArray: number | undefined;
    let isolatedBytes = 0;
    for (let index = 0; index < before.length; index++) {
      const oldLine = before[index]!, newLine = after[index]!;
      if (oldLine.text === newLine.text) continue;
      const oldToken = onlyToken(oldTokens, oldLine), newToken = onlyToken(newTokens, newLine);
      if (!oldToken || !newToken || oldToken.owner !== newToken.owner || oldToken.value === newToken.value ||
          beforeText.slice(oldLine.start, oldToken.start) !== afterText.slice(newLine.start, newToken.start) ||
          beforeText.slice(oldToken.end, oldLine.end) !== afterText.slice(newToken.end, newLine.end)) return;
      if ((originalArray !== undefined && originalArray !== oldToken.arrayStart) ||
          (proposedArray !== undefined && proposedArray !== newToken.arrayStart)) return;
      originalArray = oldToken.arrayStart; proposedArray = newToken.arrayStart;
      // Check the isolated source array as well as the lexical proof above.
      // Bound repeated parsing for unusually large cells and keep them atomic.
      const isolated = beforeText.slice(oldToken.arrayStart, oldToken.start) +
        afterText.slice(newToken.start, newToken.end) + beforeText.slice(oldToken.end, oldToken.arrayEnd);
      isolatedBytes += Buffer.byteLength(isolated, 'utf8');
      if (isolatedBytes > MAX_ISOLATED_BYTES) return;
      const source = JSON.parse(isolated);
      if (!Array.isArray(source) || source.some(value => typeof value !== 'string')) return;
      children.push({lineOffset: index, before: oldLine.text, after: newLine.text});
    }
    if (children.length < 2 || hunks.length - 1 + children.length > 10_000) return;
    const replaced = new Map(children.map(child => [child.lineOffset, child.after]));
    if (before.map((line, index) => (replaced.get(index) ?? line.text) + line.ending).join('') !== parent.after) return;
    return {children, actionIds: children.map((_, index) => parentHunkId + ':line:' + index)};
  } catch {return;}
}
