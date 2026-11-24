import { diffArrays } from 'diff';
import { parseTree, type Node, type ParseError } from 'jsonc-parser';
import type { Decision } from './core';
import { getNotebookSourceSplit } from './notebookLineSplit';

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'] as const;
const MAX_OUTPUT_TEXT = 40_000;
const CELL_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const NOTEBOOK_ERROR = 'The original and proposal must both be valid Jupyter notebooks (nbformat 4).';
const OPAQUE_NOTEBOOK_CHANGE = 'Notebook metadata or JSON formatting';

type Image = {mime: typeof IMAGE_TYPES[number]; base64: string};
type Output = {kind: 'text'; text: string} | ({kind: 'image'} & Image);
interface NotebookCell {
  kind: 'code' | 'markdown' | 'raw';
  source: string;
  outputs?: Output[];
  attachments?: Record<string, Image>;
}
interface NotebookRow {
  id: string;
  before?: NotebookCell;
  after?: NotebookCell;
  groupId?: string;
  label?: string;
  sourceRows?: NotebookSourceRow[];
  sourceActions?: NotebookSourceAction[];
}
export interface NotebookSourceRow {
  id: string;
  beforeLine?: number;
  afterLine?: number;
  before?: string;
  after?: string;
  actionId?: string;
}
export interface NotebookSourceAction {
  id: string;
  hunkIds: string[];
  decision: Decision | 'mixed';
  kind: 'line' | 'block';
  conflict?: string;
  undoBlocked?: string;
  explanation?: string;
  pendingCount: number;
  reviewedCount: number;
  split?: {parentId: string; childIndex: number};
}
export interface NotebookReviewHunk {
  id: string;
  index: number;
  decision: Decision;
  start: number;
  end: number;
  before: string;
  after: string;
  conflict?: string;
  undoBlocked?: string;
  explanation?: string;
  parentId?: string;
  splitIndex?: number;
}
interface NotebookGroup {
  id: string;
  hunkIds: string[];
  decision: Decision | 'mixed';
  conflict?: string;
  undoBlocked?: string;
  explanation?: string;
  pendingCount: number;
  reviewedCount: number;
  acceptedCount: number;
  ignoredCount: number;
}
export interface NotebookReview {
  cells: NotebookRow[];
  groups: NotebookGroup[];
  issue?: string;
}
interface SnapshotCell {
  raw: Record<string, unknown>;
  key?: string;
  identity: string;
  start: number;
  end: number;
  sourceStart: number;
  sourceEnd: number;
  sourceJson: string;
  sourceTokens: {start: number; end: number; decodedStart: number; decodedEnd: number}[];
}
interface Snapshot {
  cells: SnapshotCell[];
  start: number;
  end: number;
  metadata: string;
}
interface CellPair {before?: SnapshotCell; after?: SnapshotCell}
interface Range {start: number; end: number; row: number}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function multiline(value: unknown): value is string | string[] {
  return typeof value === 'string' || (Array.isArray(value) && value.every(line => typeof line === 'string'));
}
function join(value: string | string[]): string {
  return typeof value === 'string' ? value : value.join('');
}
function validOutput(output: unknown): boolean {
  if (!object(output)) return false;
  switch (output.output_type) {
    case 'stream': return (output.name === 'stdout' || output.name === 'stderr') && multiline(output.text);
    case 'error': return typeof output.ename === 'string' && typeof output.evalue === 'string' && Array.isArray(output.traceback) &&
      output.traceback.every(line => typeof line === 'string');
    case 'execute_result': return object(output.data) && object(output.metadata) &&
      (output.execution_count === null || Number.isInteger(output.execution_count));
    case 'display_data': return object(output.data) && object(output.metadata);
    default: return false;
  }
}
export function isNotebookPath(path: string): boolean {return /\.ipynb$/i.test(path);}

function notebookJson(text: string) {
  const json = text.replace(/^\uFEFF/, '');
  let data: unknown;
  try {data = JSON.parse(json);} catch {throw new Error(NOTEBOOK_ERROR);}
  if (!object(data) || data.nbformat !== 4 || !Number.isInteger(data.nbformat_minor) ||
      Number(data.nbformat_minor) < 0 || !object(data.metadata) || !Array.isArray(data.cells)) {
    throw new Error(NOTEBOOK_ERROR);
  }
  const ids = new Set<string>();
  const cells = data.cells as unknown[];
  for (const cell of cells) {
    if (!object(cell) || (cell.cell_type !== 'code' && cell.cell_type !== 'markdown' && cell.cell_type !== 'raw') ||
        !multiline(cell.source) || !object(cell.metadata) ||
        (cell.id !== undefined && (typeof cell.id !== 'string' || !CELL_ID.test(cell.id) || ids.has(cell.id))) ||
        (cell.cell_type === 'code' && (!Array.isArray(cell.outputs) ||
          !cell.outputs.every(validOutput) ||
          (cell.execution_count !== null && !Number.isInteger(cell.execution_count)))) ||
        (cell.attachments !== undefined && !object(cell.attachments))) throw new Error(NOTEBOOK_ERROR);
    if (typeof cell.id === 'string') ids.add(cell.id);
  }
  return {json, data, cells: cells as Record<string, unknown>[]};
}

export function validateNotebookText(text: string): void {
  notebookJson(text);
}

function snapshot(text: string): Snapshot {
  const {json, data, cells} = notebookJson(text);
  const errors: ParseError[] = [];
  const tree = parseTree(json, errors, {disallowComments: true});
  const properties = tree?.children?.filter(property => property.children?.[0]?.value === 'cells');
  const items = properties?.[0]?.children?.[1];
  if (errors.length || properties?.length !== 1 || items?.type !== 'array' ||
      (items.children?.length ?? 0) !== cells.length) throw new Error(NOTEBOOK_ERROR);
  const bom = text.length - json.length;
  const {cells: _, ...metadata} = data;
  return {start: items.offset + bom, end: items.offset + items.length + bom, metadata: JSON.stringify(metadata),
    cells: cells.map((raw, index) => {
      const node: Node = items.children![index]!;
      const sources = node.children?.filter(property => property.children?.[0]?.value === 'source');
      const source = sources?.[0]?.children?.[1];
      if (sources?.length !== 1 || !source) throw new Error(NOTEBOOK_ERROR);
      let decoded = 0;
      const sourceTokens = (source.type === 'string' ? [source] : source.children ?? []).map(token => {
        const start = decoded;
        decoded += String(token.value).length;
        return {start: token.offset + bom, end: token.offset + token.length + bom, decodedStart: start, decodedEnd: decoded};
      });
      return {raw, ...(typeof raw.id === 'string' ? {key: raw.id} : {}), identity: JSON.stringify(raw),
        start: node.offset + bom, end: node.offset + node.length + bom,
        sourceStart: source.offset + bom, sourceEnd: source.offset + source.length + bom,
        sourceJson: json.slice(source.offset, source.offset + source.length), sourceTokens};
    })};
}

function image(data: Record<string, unknown>): Image | undefined {
  for (const mime of IMAGE_TYPES) {
    const value = data[mime];
    if (!multiline(value)) continue;
    const text = join(value);
    // The webview uses this only as an image source, never as SVG markup.
    const base64 = mime === 'image/svg+xml'
      ? Buffer.from(text, 'utf8').toString('base64') : text.replace(/[\t\r\n ]/g, '');
    if (base64.length && base64.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return {mime, base64};
  }
}

function display(cell: SnapshotCell | undefined): NotebookCell | undefined {
  if (!cell) return;
  const raw = cell.raw;
  const kind = raw.cell_type as NotebookCell['kind'];
  const view: NotebookCell = {kind, source: join(raw.source as string | string[])};
  if (kind === 'code') {
    view.outputs = [];
    for (const output of raw.outputs as Record<string, unknown>[]) {
      const data = object(output.data) ? output.data : {};
      const rendered = image(data);
      if (rendered) {
        view.outputs.push({kind: 'image', ...rendered});
        continue;
      }
      const plain = output.output_type === 'stream' ? output.text : output.output_type === 'error'
        ? Array.isArray(output.traceback) && output.traceback.every(line => typeof line === 'string')
          ? output.traceback.join('\n') : [output.ename, output.evalue].filter(value => typeof value === 'string').join(': ')
        : data['text/plain'];
      if (multiline(plain)) {
        const value = join(plain).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
        view.outputs.push({kind: 'text', text: value.length > MAX_OUTPUT_TEXT ? value.slice(0, MAX_OUTPUT_TEXT) + '\n…' : value});
      }
    }
  }
  if (kind === 'markdown' && object(raw.attachments)) {
    const attachments: [string, Image][] = [];
    for (const [name, data] of Object.entries(raw.attachments)) {
      const rendered = object(data) && image(data);
      if (rendered) attachments.push([name, rendered]);
    }
    if (attachments.length) view.attachments = Object.fromEntries(attachments);
  }
  return view;
}

function align(before: SnapshotCell[], after: SnapshotCell[]): CellPair[] {
  const changes = diffArrays(before, after, {timeout: 180, comparator: (left, right) =>
    left.key && right.key ? left.key === right.key : left.identity === right.identity});
  if (!changes) throw new Error('The notebook cell comparison timed out.');
  const rows: CellPair[] = [];
  let left = 0, right = 0, removals = 0, additions = 0;
  function flush() {
    // Without IDs, pair an equal-sized run between matching neighbors.
    if (removals === additions && removals &&
        before.slice(left, left + removals).every(cell => !cell.key) &&
        after.slice(right, right + additions).every(cell => !cell.key)) {
      for (let offset = 0; offset < removals; offset++) rows.push({before: before[left + offset], after: after[right + offset]});
      left += removals;
      right += additions;
    } else {
      for (let offset = 0; offset < removals; offset++) rows.push({before: before[left++]});
      for (let offset = 0; offset < additions; offset++) rows.push({after: after[right++]});
    }
    removals = additions = 0;
  }
  for (const change of changes) {
    if (change.removed) removals += change.value.length;
    else if (change.added) additions += change.value.length;
    else {
      flush();
      for (const _ of change.value) rows.push({before: before[left++], after: after[right++]});
    }
  }
  flush();
  return rows;
}

function firstEndingAfter(ranges: Range[], offset: number): number {
  let low = 0, high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle]!.end <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}
function intersectRows(ranges: Range[], start: number, end: number, into: Set<number>) {
  if (start === end) return;
  for (let index = firstEndingAfter(ranges, start); index < ranges.length && ranges[index]!.start < end; index++) {
    into.add(ranges[index]!.row);
  }
}
function nearestRow(ranges: Range[], start: number, end: number): {row: number; distance: number} | undefined {
  const index = firstEndingAfter(ranges, start);
  const previous = ranges[index - 1], next = ranges[index];
  if (previous && (!next || start - previous.end < next.start - end)) {
    return {row: previous.row, distance: start - previous.end};
  }
  if (next) return {row: next.row, distance: Math.max(0, next.start - end)};
}

// Keep line terminators in the comparison so a changed final newline is not
// mistaken for an unchanged source. Displayed line text excludes the terminator.
const sourceTokens = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const lineText = (text: string) => text.replace(/\r?\n$/, '');
function alignedSource(before: string, after: string, id: string): NotebookSourceRow[] {
  const changes = diffArrays(sourceTokens(before), sourceTokens(after), {timeout: 180});
  if (!changes) throw new Error('The notebook source comparison timed out.');
  const rows: NotebookSourceRow[] = [];
  let left = 1, right = 1;
  for (let index = 0; index < changes.length;) {
    const part = changes[index]!;
    if (!part.added && !part.removed) {
      for (const text of part.value) rows.push({id: id + ':' + rows.length, beforeLine: left++, afterLine: right++, before: lineText(text), after: lineText(text)});
      index++;
      continue;
    }
    const removed: string[] = [], added: string[] = [];
    while (index < changes.length && (changes[index]!.added || changes[index]!.removed)) {
      const change = changes[index++]!;
      (change.removed ? removed : added).push(...change.value);
    }
    for (let offset = 0; offset < Math.max(removed.length, added.length); offset++) {
      rows.push({id: id + ':' + rows.length,
        ...(offset < removed.length ? {beforeLine: left++, before: lineText(removed[offset]!)} : {}),
        ...(offset < added.length ? {afterLine: right++, after: lineText(added[offset]!)} : {})});
    }
  }
  return rows;
}
interface SourceSpan {start: number; end: number}
function sourceSpan(cell: SnapshotCell, source: string, start: number, end: number): SourceSpan {
  const touched = cell.sourceTokens.filter(token => start === end
    ? token.start < start && start < token.end : token.start < end && token.end > start);
  let preceding: SnapshotCell['sourceTokens'][number] | undefined;
  for (const token of cell.sourceTokens) {
    if (token.end > start) break;
    preceding = token;
  }
  const from = touched[0]?.decodedStart ?? preceding?.decodedEnd ?? 0;
  const to = touched[touched.length - 1]?.decodedEnd ?? from;
  const lines = sourceTokens(source);
  let offset = 0, first = 0, last = 0;
  for (let index = 0; index < lines.length; index++) {
    const next = offset + lines[index]!.length;
    if (next <= from) first = index + 1;
    if (offset < to) last = index + 1;
    // A JSON token boundary inside a source line still changes that one line.
    if (from === to && offset < from && from < next) last = index + 1;
    offset = next;
  }
  if (from === to && from === source.length && source && !source.endsWith('\n')) {
    first = lines.length - 1;
    last = lines.length;
  }
  return {start: first, end: Math.max(first, last)};
}
function sourceAlternative(cell: SnapshotCell, start: number, end: number, replacement: string): string | undefined {
  if (start < cell.sourceStart || end > cell.sourceEnd) return;
  try {
    const json = cell.sourceJson.slice(0, start - cell.sourceStart) + replacement + cell.sourceJson.slice(end - cell.sourceStart);
    const value: unknown = JSON.parse(json);
    return multiline(value) ? join(value) : undefined;
  } catch { return; }
}
function sourceActions(pair: CellPair, row: NotebookRow,
  hunks: Array<{hunk: NotebookReviewHunk; afterStart: number}>, deadline: number) {
  if (!pair.before || !pair.after || !row.before || !row.after) return;
  const beforeSource = row.before.source, afterSource = row.after.source;
  const beforeLines = sourceTokens(beforeSource), afterLines = sourceTokens(afterSource);
  const candidates: Array<{hunk: NotebookReviewHunk; before: SourceSpan; after: SourceSpan}> = [];
  for (const {hunk, afterStart} of hunks) {
    if (Date.now() > deadline) {
      row.sourceRows = alignedSource(beforeSource, afterSource, row.id);
      return; // Keep the safe cell controls for huge input.
    }
    let prefix = 0, oldEnd = hunk.before.length, newEnd = hunk.after.length;
    while (prefix < oldEnd && prefix < newEnd && hunk.before[prefix] === hunk.after[prefix]) prefix++;
    while (oldEnd > prefix && newEnd > prefix && hunk.before[oldEnd - 1] === hunk.after[newEnd - 1]) {oldEnd--; newEnd--;}
    const single = sourceAlternative(pair.before, hunk.start + prefix, hunk.start + oldEnd, hunk.after.slice(prefix, newEnd));
    const reverted = sourceAlternative(pair.after, afterStart + prefix, afterStart + newEnd, hunk.before.slice(prefix, oldEnd));
    if (single === undefined || reverted === undefined || single === beforeSource || reverted === afterSource) continue;
    candidates.push({hunk,
      before: sourceSpan(pair.before, beforeSource, hunk.start + prefix, hunk.start + oldEnd),
      after: sourceSpan(pair.after, afterSource, afterStart + prefix, afterStart + newEnd)});
  }
  // Anchor each action to its actual JSON source token, then compare only within
  // that region. A global LCS can otherwise mistake two swapped lines for one
  // unchanged/moved line and merge independently reviewable entries.
  const overlaps = (a: SourceSpan, b: SourceSpan) => a.start < b.end && b.start < a.end;
  const sets: typeof candidates[] = [];
  for (const candidate of candidates) {
    const matches = sets.filter(set => set.some(item => overlaps(item.before, candidate.before) || overlaps(item.after, candidate.after)));
    const merged = [candidate, ...matches.flat()];
    for (const match of matches) sets.splice(sets.indexOf(match), 1);
    sets.push(merged);
  }
  const spans = sets.map(set => ({set,
    before: {start: Math.min(...set.map(item => item.before.start)), end: Math.max(...set.map(item => item.before.end))},
    after: {start: Math.min(...set.map(item => item.after.start)), end: Math.max(...set.map(item => item.after.end))}}))
    .sort((a, b) => a.before.start - b.before.start || a.after.start - b.after.start);
  const rows: NotebookSourceRow[] = [];
  const append = (before: SourceSpan, after: SourceSpan): NotebookSourceRow[] => {
    const slice = alignedSource(beforeLines.slice(before.start, before.end).join(''), afterLines.slice(after.start, after.end).join(''), row.id);
    for (const line of slice) {
      if (line.beforeLine !== undefined) line.beforeLine += before.start;
      if (line.afterLine !== undefined) line.afterLine += after.start;
      line.id = row.id + ':' + rows.length;
      rows.push(line);
    }
    return slice;
  };
  row.sourceActions = [];
  let left = 0, right = 0;
  for (const {set, before, after} of spans) {
    if (before.start < left || after.start < right) {
      // Ambiguous source-array chunks remain atomic at the cell level.
      row.sourceRows = alignedSource(beforeSource, afterSource, row.id);
      row.sourceActions = [];
      return;
    }
    append({start: left, end: before.start}, {start: right, end: after.start});
    const affected = append(before, after).filter(line =>
      line.beforeLine === undefined || line.afterLine === undefined || beforeLines[line.beforeLine - 1] !== afterLines[line.afterLine - 1]);
    left = before.end; right = after.end;
    const members = set.map(item => item.hunk);
    // Splitting is deliberately limited to independent complete source lines.
    // Do not expose a virtual child combined with a different raw request entry.
    if (members.length > 1 && members.some(hunk => hunk.parentId)) continue;
    if (!affected.length) continue;
    const id = members.map(hunk => hunk.id).sort().join('+');
    const states = new Set(members.map(hunk => hunk.decision));
    const pendingCount = members.filter(hunk => hunk.decision === 'pending').length;
    const conflict = members.find(hunk => hunk.decision === 'pending' && hunk.conflict)?.conflict;
    const undoBlocked = members.find(hunk => hunk.decision !== 'pending' && hunk.undoBlocked)?.undoBlocked;
    const explanation = [...new Set(members.map(hunk => hunk.explanation?.trim()).filter(Boolean))].join('\n\n');
    const first = members[0]!;
    row.sourceActions.push({id, hunkIds: members.map(hunk => hunk.id), kind: affected.length === 1 ? 'line' : 'block',
      decision: states.size === 1 ? first.decision : 'mixed', pendingCount, reviewedCount: members.length - pendingCount,
      ...(conflict ? {conflict} : {}), ...(undoBlocked ? {undoBlocked} : {}), ...(explanation ? {explanation} : {}),
      ...(first.parentId !== undefined ? {split: {parentId: first.parentId, childIndex: first.splitIndex!}} : {})});
    for (const line of affected) line.actionId = id;
  }
  append({start: left, end: beforeLines.length}, {start: right, end: afterLines.length});
  row.sourceRows = rows;
}

function lineHunks(before: string, after: string, input: NotebookReviewHunk[]): NotebookReviewHunk[] {
  const result: NotebookReviewHunk[] = [];
  const deadline = Date.now() + 500;
  for (const hunk of input) {
    const split = Date.now() < deadline
      ? getNotebookSourceSplit(before, after, input, hunk.id) : undefined;
    if (!split) {result.push(hunk); continue;}
    const lines = hunk.before.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
    const starts: number[] = [];
    let offset = hunk.start;
    for (const line of lines) {starts.push(offset); offset += line.length;}
    split.children.forEach((child, index) => {
      const raw = lines[child.lineOffset]!;
      const ending = raw.match(/(?:\r\n|\r|\n)$/)?.[0] ?? '';
      result.push({...hunk, id: hunk.id + ':line:' + index, parentId: hunk.id, splitIndex: index,
        start: starts[child.lineOffset]!, end: starts[child.lineOffset]! + raw.length,
        before: raw, after: child.after + ending});
    });
  }
  return result;
}

export function buildNotebookReview(beforeText: string, afterText: string, input: NotebookReviewHunk[]): NotebookReview {
  try {
    input = lineHunks(beforeText, afterText, input);
    const before = snapshot(beforeText), after = snapshot(afterText);
    const pairs = align(before.cells, after.cells);
    const rows = pairs.map<NotebookRow>((pair, index) => ({id: 'cell-' + (index + 1), before: display(pair.before), after: display(pair.after)}));
    const metadataRow = rows.length;
    const left: Range[] = [], right: Range[] = [];
    const parent = Array.from({length: rows.length + 1}, (_, index) => index);
    function group(row: number): number {
      while (parent[row] !== row) {
        parent[row] = parent[parent[row]!]!;
        row = parent[row]!;
      }
      return row;
    }
    function link(first: number, second: number) {parent[group(second)] = group(first);}
    const moved = new Map<string, number>();
    for (const [index, pair] of pairs.entries()) {
      if (pair.before?.identity === pair.after?.identity) continue;
      if (pair.before) left.push({start: pair.before.start, end: pair.before.end, row: index});
      if (pair.after) right.push({start: pair.after.start, end: pair.after.end, row: index});
      if (!pair.before || !pair.after) {
        const key = (pair.before ?? pair.after)?.key;
        if (!key) continue;
        const counterpart = moved.get(key);
        if (counterpart === undefined) moved.set(key, index);
        else link(counterpart, index);
      }
    }
    const attachments: {hunk: NotebookReviewHunk; rows: Set<number>; afterStart: number}[] = [];
    let offset = 0, previousEnd = 0;
    for (const hunk of [...input].sort((a, b) => a.start - b.start || a.index - b.index)) {
      const start = hunk.start + offset, end = start + hunk.after.length;
      if (hunk.start < previousEnd || beforeText.slice(hunk.start, hunk.end) !== hunk.before ||
          afterText.slice(start, end) !== hunk.after) throw new Error('The notebook changes could not be mapped to the request.');
      previousEnd = hunk.end;
      offset += hunk.after.length - hunk.before.length;
      const affected = new Set<number>();
      intersectRows(left, hunk.start, hunk.end, affected);
      intersectRows(right, start, end, affected);
      const inLeft = hunk.start >= before.start && hunk.end <= before.end;
      const inRight = start >= after.start && end <= after.end;
      if (!affected.size && (inLeft || inRight)) {
        // A separator can be stored in its own entry when inserting/deleting a cell.
        const oldNeighbor = inLeft && nearestRow(left, hunk.start, hunk.end);
        const newNeighbor = inRight && nearestRow(right, start, end);
        const neighbor = newNeighbor && (!oldNeighbor || newNeighbor.distance < oldNeighbor.distance) ? newNeighbor : oldNeighbor;
        if (neighbor) affected.add(neighbor.row);
      }
      if (!affected.size || (before.metadata !== after.metadata && !inLeft && !inRight)) affected.add(metadataRow);
      const [first] = affected;
      for (const row of affected) link(first!, row);
      attachments.push({hunk, rows: affected, afterStart: start});
    }
    const byGroup = new Map<number, NotebookReviewHunk[]>();
    for (const attachment of attachments) {
      const key = group(attachment.rows.values().next().value!);
      let list = byGroup.get(key);
      if (!list) byGroup.set(key, list = []);
      list.push(attachment.hunk);
    }
    if (left.some(range => !byGroup.has(group(range.row))) || right.some(range => !byGroup.has(group(range.row)))) {
      throw new Error('Some notebook cell changes could not be mapped to the request.');
    }
    if (byGroup.has(group(metadataRow))) rows.push({id: 'notebook-metadata', label: OPAQUE_NOTEBOOK_CHANGE});
    const ids = new Map<number, string>();
    const groups = Array.from(byGroup, ([key, hunks]): NotebookGroup => {
      const id = 'notebook-' + (hunks[0]!.parentId ?? hunks[0]!.id);
      ids.set(key, id);
      const decisions = new Set(hunks.map(hunk => hunk.decision));
      const conflict = hunks.find(hunk => hunk.decision === 'pending' && hunk.conflict)?.conflict;
      const undoBlocked = hunks.find(hunk => hunk.decision !== 'pending' && hunk.undoBlocked)?.undoBlocked;
      const explanation = [...new Set(hunks.map(hunk => hunk.explanation?.trim()).filter(Boolean))].join('\n\n');
      const pendingCount = hunks.filter(hunk => hunk.decision === 'pending').length;
      return {id, hunkIds: [...new Set(hunks.map(hunk => hunk.parentId ?? hunk.id))], decision: decisions.size === 1 ? hunks[0]!.decision : 'mixed',
        pendingCount, reviewedCount: hunks.length - pendingCount,
        acceptedCount: hunks.filter(hunk => hunk.decision === 'accepted').length,
        ignoredCount: hunks.filter(hunk => hunk.decision === 'ignored').length,
        ...(conflict ? {conflict} : {}), ...(undoBlocked ? {undoBlocked} : {}), ...(explanation ? {explanation} : {})};
    });
    const deadline = Date.now() + 1500;
    for (const [index, row] of rows.entries()) {
      const id = ids.get(group(index));
      if (id) row.groupId = id;
      const pair = pairs[index];
      if (pair && Date.now() < deadline) {
        sourceActions(pair, row, attachments.filter(item => item.rows.size === 1 && item.rows.has(index)), deadline);
      }
    }
    return {cells: rows, groups};
  } catch (error) {
    return {cells: [], groups: [], issue: error instanceof RangeError
      ? 'The notebook JSON is nested too deeply.' : error instanceof Error ? error.message : NOTEBOOK_ERROR};
  }
}
