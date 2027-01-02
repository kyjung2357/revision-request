import { createHash } from 'node:crypto';
import { renderAccepted, validateRequestPath, type Decision, type Hunk, type RequestFile } from './core';
import { checkTagLimit, permanentTags, readEntryTags, validateTags } from './reviewTags';

export interface RequestEntry {
  line: number; before: string | null; after: string | null; reason?: string; status: Decision;
  tags?: string[]; undoTags?: string[];
}
export interface RevisionRequest { path: string; time?: string; request: RequestEntry[] }
export interface ResolvedRequest {
  file: RequestFile; hunks: Hunk[]; decisions: Record<string, Decision>;
  entryIndexByHunkId: Record<string, number>; baseline: string; expectedTarget: string; identity: string;
}
const MAX_REQUEST = 20 * 1024 * 1024;
const MAX_TEXT = 5 * 1024 * 1024;
const validStatus = (value: unknown): value is Decision => value === 'pending' || value === 'accepted' || value === 'ignored';
function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(label + ' must be an object.');
  return value as Record<string, unknown>;
}
function textValue(value: unknown, label: string, limit = MAX_TEXT): string {
  if (typeof value !== 'string') throw new Error(label + ' must be a string.');
  if (value.includes('\0')) throw new Error(label + ' contains a NUL character.');
  if (Buffer.byteLength(value, 'utf8') > limit) throw new Error(label + ' exceeds the text size limit.');
  if (Buffer.from(value, 'utf8').toString('utf8') !== value) throw new Error(label + ' contains an unpaired Unicode surrogate.');
  return value;
}
function fragment(value: unknown, label: string): string | null {
  if (value === null) return null;
  const result = textValue(value, label);
  if (/\r/.test(result)) throw new Error(label + ' must use LF (\\n), not CR, between logical lines.');
  return result;
}
function timestamp(value: unknown): string {
  const result = textValue(value, 'Request.time', 100);
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.exec(result);
  if (!parts || !Number.isFinite(Date.parse(result))) throw new Error('Request.time must be an ISO 8601 timestamp with a timezone.');
  const year = Number(parts[1]), month = Number(parts[2]), day = Number(parts[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]! || Number(parts[4]) > 23 || Number(parts[5]) > 59 || Number(parts[6]) > 59) {
    throw new Error('Request.time must contain a valid date and time.');
  }
  return result;
}
export function parseRequestDocument(text: string): RevisionRequest {
  const doc = parseSavedRequestDocument(text);
  doc.request.forEach((entry, index) => checkTagLimit(entry, index));
  return doc;
}
/** Keep pre-limit reviews readable, including their original tag list on Undo.
 * New entries and changes to proposal text or tags validate the limit separately. */
export function parseSavedRequestDocument(text: string): RevisionRequest {
  if (Buffer.byteLength(text, 'utf8') > MAX_REQUEST) throw new Error('The revision request exceeds the 20 MiB limit.');
  let input: unknown;
  try { input = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch (error) { throw new Error('Invalid .rr JSON: ' + (error instanceof Error ? error.message : String(error))); }
  const source = record(input, 'Request'), path = validateRequestPath(source.path);
  if (!Array.isArray(source.request) || source.request.length > 10000) throw new Error('Request.request must be an array with at most 10000 entries.');
  const entries = source.request.map((value, index): RequestEntry => {
    const label = 'Request.request[' + index + ']', entry = record(value, label);
    if (!Number.isSafeInteger(entry.line) || (entry.line as number) < 1) throw new Error(label + '.line must be a positive original line number.');
    const before = fragment(entry.before, label + '.before'), after = fragment(entry.after, label + '.after');
    if (before === null && after === null) throw new Error(label + ' cannot have both before and after null.');
    if (!validStatus(entry.status)) throw new Error(label + '.status must be pending, ignored, or accepted.');
    return {line: entry.line as number, before, after,
      ...(entry.reason === undefined ? {} : {reason: textValue(entry.reason, label + '.reason', 50000)}),
      ...readEntryTags(entry, label), status: entry.status};
  });
  return {path, ...(source.time === undefined ? {} : {time: timestamp(source.time)}), request: entries};
}
export function proposalIdentity(request: RevisionRequest): string {
  return createHash('sha256').update(JSON.stringify([request.path,
    request.request.map(entry => [entry.line, entry.before, entry.after, entry.reason ?? ''])])).digest('hex');
}
export interface SourceLine { start: number; end: number; content: string; ending: string }
export function sourceLines(value: string): SourceLine[] {
  const offset = value.startsWith('\uFEFF') ? 1 : 0;
  let position = offset;
  return (value.slice(offset).match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? []).map(text => {
    const ending = text.match(/(?:\r\n|\r|\n)$/)?.[0] ?? '';
    const result = {start: position, end: position + text.length, content: text.slice(0, text.length - ending.length), ending};
    position = result.end; return result;
  });
}
const unique = (source: string, snippet: string) => snippet === '' ? source === '' : source.indexOf(snippet) >= 0 && source.indexOf(snippet, source.indexOf(snippet) + 1) < 0;
function uniqueOffset(source: string, snippet: string, label: string): number {
  if (!unique(source, snippet)) throw new Error(label + ' must match exactly once within its original line or consecutive block. Include enough unchanged text from that block.');
  return snippet === '' ? 0 : source.indexOf(snippet);
}
/** Smallest changed span, expanded only within its line when anchors need context. */
export function minimalLineReplacement(before: string, after: string): {before: string; after: string} {
  return minimalBlockReplacement(before, after);
}
/** Minimize within boundary lines without trimming away any consumed logical line. */
export function minimalBlockReplacement(before: string, after: string): {before: string; after: string} {
  const a = Array.from(before), b = Array.from(after);
  let left = 0, rightA = a.length, rightB = b.length;
  while (left < rightA && left < rightB && a[left] === b[left] && a[left] !== '\n') left++;
  while (rightA > left && rightB > left && a[rightA - 1] === b[rightB - 1] && a[rightA - 1] !== '\n') { rightA--; rightB--; }
  const deadline = Date.now() + 1500;
  const rightContext = a.length - rightA;
  for (let padding = 0; padding <= left + rightContext; padding++) {
    for (let prefix = Math.max(0, padding - rightContext); prefix <= Math.min(left, padding); prefix++) {
      if (Date.now() > deadline) throw new Error('This line is too large to locate a unique change quickly.');
      const suffix = padding - prefix;
      const old = a.slice(left - prefix, rightA + suffix).join('');
      const next = b.slice(left - prefix, rightB + suffix).join('');
      if (unique(before, old) && unique(after, next)) return {before: old, after: next};
    }
  }
  throw new Error('The changed text cannot be located uniquely within its line.');
}
function insertionEnding(lines: SourceLine[], line: number): string {
  for (let distance = 0; distance <= lines.length; distance++) {
    const previous = lines[line - 2 - distance]?.ending;
    if (previous) return previous;
    const next = lines[line - 1 + distance]?.ending;
    if (next) return next;
  }
  return '\n';
}
const logicalLines = (text: string) => text.split('\n');
const blockText = (lines: SourceLine[]) => lines.map(line => line.content).join('\n');
function bootstrapBaseline(request: RevisionRequest, target: string): string {
  const accepted = request.request.filter(entry => entry.status === 'accepted');
  if (!accepted.length) return target;
  if (accepted.some(entry => entry.after === null || (entry.before !== null &&
      (entry.after === '' || entry.before.includes('\n') || entry.after!.includes('\n'))))) {
    throw new Error('Accepted deletions, empty replacements, or multiline replacements need the saved baseline to preserve exact original line endings.');
  }
  const inserted = accepted.filter(entry => entry.before === null);
  const insertions = new Map<number, RequestEntry[]>(), replacements = new Map<number, RequestEntry>();
  for (const entry of accepted) {
    if (entry.before === null) insertions.set(entry.line, [...(insertions.get(entry.line) ?? []), entry]);
    else replacements.set(entry.line, entry);
  }
  const targetLines = sourceLines(target), candidates = [targetLines];
  if (target === '' || target === '\uFEFF' || /[\r\n]$/.test(target)) candidates.push([...targetLines, {start: target.length, end: target.length, content: '', ending: ''}]);
  let lastError: unknown;
  for (const current of candidates) {
    try {
      const count = current.length - inserted.reduce((sum, entry) => sum + logicalLines(entry.after!).length, 0);
      if (count < 0) throw new Error('Recorded insertions do not match the current original.');
      const baseline: {content: string; ending: string}[] = [];
      let index = 0;
      for (let line = 1; line <= count + 1; line++) {
        for (const entry of insertions.get(line) ?? []) {
          for (const content of logicalLines(entry.after!)) {
            if (current[index]?.content !== content) throw new Error('Accepted inserted block does not match the current original.');
            index++;
          }
        }
        if (line > count) break;
        const replacement = replacements.get(line);
        const length = replacement ? logicalLines(replacement.before!).length : 1;
        const block = current.slice(index, index + length);
        if (block.length !== length) throw new Error('The original block is missing.');
        let contents = block.map(item => item.content);
        if (replacement) {
          const content = blockText(block);
          const start = uniqueOffset(content, replacement.after!, 'Accepted request.after');
          contents = logicalLines(content.slice(0, start) + replacement.before! + content.slice(start + replacement.after!.length));
        }
        contents.forEach((content, offset) => baseline.push({content, ending: block[offset]!.ending}));
        index += length; line += length - 1;
      }
      if (index !== current.length) throw new Error('Accepted entries reference lines outside the original.');
      if (count && inserted.some(entry => entry.line === count + 1) && current[current.length - 1]?.ending === '') baseline[count - 1]!.ending = '';
      const value = (target.startsWith('\uFEFF') ? '\uFEFF' : '') + baseline.map(line => line.content + line.ending).join('');
      if (resolveRequest(request, target, value).expectedTarget !== target) throw new Error('The recorded decisions do not reproduce the current original exactly.');
      return value;
    } catch (error) { lastError = error; }
  }
  throw lastError ?? new Error('The recorded decisions cannot be reconstructed without a saved baseline.');
}
export function resolveRequest(request: RevisionRequest, target: string, cachedBaseline?: string): ResolvedRequest {
  textValue(target, 'Current original');
  const baseline = textValue(cachedBaseline ?? bootstrapBaseline(request, target), 'Request baseline');
  const original = sourceLines(baseline);
  const planned = request.request.map((entry, index) => {
    const source = original[entry.line - 1];
    if (entry.before === null) {
      if (entry.line > original.length + 1) throw new Error('Inserted block must be before an original line or immediately after its last line.');
      const append = entry.line === original.length + 1;
      const unterminated = append && original.length > 0 && original[original.length - 1]!.ending === '';
      if (unterminated && request.request.some(item => item.before !== null && item.after === null &&
          item.line + logicalLines(item.before).length - 1 === original.length)) {
        throw new Error('Replace the final line instead of combining its deletion with an append at an unterminated end of file.');
      }
      const ending = insertionEnding(original, entry.line), contents = logicalLines(entry.after!);
      const content = contents.join(ending), start = source?.start ?? baseline.length;
      return {entry, index, start, end: start, before: '', after: unterminated ? ending + content : content + ending,
        displayAfter: unterminated ? content : undefined, draftAfter: entry.after!, oldLines: 0, newLines: contents.length};
    }
    const length = logicalLines(entry.before).length;
    const block = original.slice(entry.line - 1, entry.line - 1 + length);
    if (!source || block.length !== length) throw new Error('Request.line and before must identify an existing original line or consecutive block.');
    const content = blockText(block), last = block[block.length - 1]!;
    const before = baseline.slice(source.start, last.end);
    if (entry.after === null) {
      if (entry.before !== content) throw new Error('Deleting a block requires its complete original text in before.');
      return {entry, index, start: source.start, end: last.end, before, after: '', displayAfter: undefined, draftAfter: '', oldLines: length, newLines: 0};
    }
    const offset = uniqueOffset(content, entry.before, 'Request ' + (index + 1) + '.before');
    const contents = logicalLines(content.slice(0, offset) + entry.after + content.slice(offset + entry.before.length));
    const after = contents.map((value, lineIndex) => value + (lineIndex === contents.length - 1 ? last.ending
      : block[lineIndex]?.ending || insertionEnding(original, entry.line + lineIndex))).join('');
    if (after.replace(/\r\n|\r/g, '\n') !== contents.join('\n') + (last.ending ? '\n' : '')) {
      throw new Error('The proposal would merge separate CR and LF line endings. Keep the affected logical lines distinct.');
    }
    return {entry, index, start: source.start, end: last.end, before, after, displayAfter: undefined, draftAfter: contents.join('\n'),
      oldLines: length, newLines: contents.length};
  }).sort((a, b) => a.start - b.start || a.end - b.end || a.index - b.index);
  let occupiedEnd = -1;
  for (const item of planned) {
    if (item.start < occupiedEnd) throw new Error('Request entries overlap original lines. Combine changes on the same original line or block into one entry; insertions may share its outer boundaries.');
    occupiedEnd = Math.max(occupiedEnd, item.end);
  }
  // Every entry is independently reviewable. Track possible trailing CRs in a
  // single pass, including empty deletions and same-anchor insertions, so no
  // decision subset can turn two logical separators into one physical CRLF.
  let mayEndWithCR = false, boundaryOffset = 0;
  const appendAlternatives = (pieces: string[]) => {
    if (mayEndWithCR && pieces.some(piece => piece.startsWith('\n'))) {
      throw new Error('The proposal would merge separate CR and LF line endings. Keep the affected logical lines distinct.');
    }
    mayEndWithCR = pieces.some(piece => piece ? piece.endsWith('\r') : mayEndWithCR);
  };
  for (const item of planned) {
    appendAlternatives([baseline.slice(boundaryOffset, item.start)]);
    appendAlternatives([item.before, item.after]);
    boundaryOffset = item.end;
  }
  appendAlternatives([baseline.slice(boundaryOffset)]);
  const decisions: Record<string, Decision> = {}, entryIndexByHunkId: Record<string, number> = {};
  const duplicates = new Map<string, number>(); let delta = 0;
  const hunks = planned.map((item, index): Hunk => {
    const identity = JSON.stringify([request.path, item.entry.line, item.start, item.end, item.before, item.after]);
    const ordinal = duplicates.get(identity) ?? 0; duplicates.set(identity, ordinal + 1);
    const id = createHash('sha256').update(identity + ':' + ordinal).digest('hex').slice(0, 24);
    const hunk: Hunk = {id, index, start: item.start, end: item.end, before: item.before, after: item.after,
      ...(item.displayAfter === undefined ? {} : {displayAfter: item.displayAfter}), draftAfter: item.draftAfter,
      oldStart: item.entry.line, oldLines: item.oldLines, newStart: item.entry.line + delta, newLines: item.newLines,
      contextBefore: original.slice(Math.max(0, item.entry.line - 4), item.entry.line - 1).map(line => line.content),
      contextAfter: original.slice(item.entry.line - 1 + item.oldLines, item.entry.line + 2).map(line => line.content)};
    delta += item.newLines - item.oldLines;
    decisions[id] = item.entry.status; entryIndexByHunkId[id] = item.index; return hunk;
  });
  const after = textValue(renderAccepted(baseline, hunks, Object.fromEntries(hunks.map(hunk => [hunk.id, 'accepted' as Decision]))), 'Proposed original');
  if (baseline.startsWith('\uFEFF') !== after.startsWith('\uFEFF')) throw new Error('Keep the original UTF-8 BOM unchanged.');
  const expectedTarget = renderAccepted(baseline, hunks, decisions);
  if (cachedBaseline === undefined && expectedTarget !== target) throw new Error('The stored request statuses do not match the current original. Create a fresh request.');
  const file: RequestFile = {path: request.path, before: baseline, after, reviewHunks: hunks,
    explanations: hunks.map(hunk => ({line: hunk.oldStart, text: request.request[entryIndexByHunkId[hunk.id]!]!.reason ?? ''}))};
  return {file, hunks, decisions, entryIndexByHunkId, baseline, expectedTarget, identity: proposalIdentity(request)};
}

interface Range { start: number; end: number; keyStart?: number }
function whitespace(text: string, start: number): number { while (start < text.length && /\s/.test(text[start]!)) start++; return start; }
function stringEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) { if (text[i] === '\\') i++; else if (text[i] === '"') return i + 1; }
  throw new Error('The request contains an unterminated JSON string.');
}
function valueEnd(text: string, start: number): number {
  if (text[start] === '"') return stringEnd(text, start);
  if (text[start] === '{' || text[start] === '[') {
    let depth = 1, index = start + 1;
    while (index < text.length && depth) {
      const value = text[index]!;
      if (value === '"') { index = stringEnd(text, index); continue; }
      if (value === '{' || value === '[') depth++; else if (value === '}' || value === ']') depth--;
      index++;
    }
    return index;
  }
  let index = start; while (index < text.length && !/[\s,}\]]/.test(text[index]!)) index++; return index;
}
function property(text: string, start: number, name: string): Range | undefined {
  let found: Range | undefined, index = whitespace(text, start + 1);
  while (text[index] !== '}') {
    const keyStart = index, keyEnd = stringEnd(text, index), key = JSON.parse(text.slice(index, keyEnd));
    const valueStart = whitespace(text, whitespace(text, keyEnd) + 1), end = valueEnd(text, valueStart);
    if (key === name) found = {start: valueStart, end, keyStart};
    index = whitespace(text, end); if (text[index] !== ',') break; index = whitespace(text, index + 1);
  }
  return found;
}
function requestArray(text: string): Range {
  const root = whitespace(text, text.startsWith('\uFEFF') ? 1 : 0), array = property(text, root, 'request');
  if (!array) throw new Error('The request array is missing.');
  return array;
}
function requestEntries(text: string, array = requestArray(text)): Range[] {
  const result: Range[] = []; let index = whitespace(text, array.start + 1);
  while (text[index] !== ']') { const end = valueEnd(text, index); result.push({start: index, end}); index = whitespace(text, end); if (text[index] !== ',') break; index = whitespace(text, index + 1); }
  return result;
}
/** Keep the original JSON for pending entries, changing only their line tokens.
 * Other metadata, escapes, line endings and the optional BOM are untouched. */
export function keepPendingEntries(text: string, lines: ReadonlyMap<number, number>) {
  const doc = parseSavedRequestDocument(text), array = requestArray(text), entries = requestEntries(text, array);
  // Accepted deletions can merge insertion points. In those slots retain
  // source order (Map iteration order), even for an unsorted request.
  const insertions = new Map<number, number[]>();
  for (const [index, line] of lines) {
    if (doc.request[index]?.before !== null) continue;
    const group = insertions.get(line) ?? [];
    group.push(index);
    insertions.set(line, group);
  }
  for (const group of insertions.values()) group.reverse();
  const parts = [text.slice(0, array.start + 1)], indices: number[] = [];
  for (const [slot, entry] of doc.request.entries()) {
    if (entry.status !== 'pending') continue;
    const line = lines.get(slot);
    if (!line) throw new Error('A pending change is missing its original line.');
    const index = entry.before === null ? insertions.get(line)!.pop()! : slot;
    const range = entries[index]!;
    parts.push(indices.length ? text.slice(entries[slot - 1]!.end, entries[slot]!.start) : text.slice(array.start + 1, entries[0]!.start));
    indices.push(index);
    if (line === doc.request[index]!.line) {
      parts.push(text.slice(range.start, range.end));
    } else {
      const token = property(text, range.start, 'line')!;
      parts.push(text.slice(range.start, token.start), String(line), text.slice(token.end, range.end));
    }
  }
  if (indices.length !== lines.size) throw new Error('The pending changes no longer match this request.');
  if (indices.length) parts.push(text.slice(entries[entries.length - 1]!.end, array.end - 1));
  parts.push(text.slice(array.end - 1));
  return {text: parts.join(''), indices};
}
function removeRequestEntry(text: string, entries: Range[], index: number): string {
  const start = index === entries.length - 1 && index > 0 ? entries[index - 1]!.end : entries[index]!.start;
  const end = index < entries.length - 1 ? entries[index + 1]!.start : entries[index]!.end;
  return text.slice(0, start) + text.slice(end);
}

type Replacement = Range & {value: string};
function replaceTokens(text: string, replacements: Replacement[]): string {
  // A bulk decision can touch several tokens per entry. Copy each byte once.
  let cursor = 0;
  const parts: string[] = [];
  for (const item of replacements.sort((a, b) => a.start - b.start)) {
    if (item.start < cursor) throw new Error('Conflicting request metadata edits.');
    parts.push(text.slice(cursor, item.start), item.value);
    cursor = item.end;
  }
  parts.push(text.slice(cursor));
  const result = parts.join('');
  parseSavedRequestDocument(result); return result;
}
function followingField(text: string, token: Range, key: string, value: string) {
  const keyStart = token.keyStart!;
  let first = keyStart;
  while (/\s/.test(text[first - 1]!)) first--;
  return ',' + text.slice(first, keyStart) + JSON.stringify(key) + text.slice(stringEnd(text, keyStart), token.start) + value;
}
function removeField(text: string, token: Range): Replacement {
  let start = token.keyStart!;
  while (/\s/.test(text[start - 1]!)) start--;
  if (text[start - 1] === ',') return {start: start - 1, end: token.end, value: ''};
  // An external formatter may have placed the snapshot first.
  return {start: token.keyStart!, end: whitespace(text, whitespace(text, token.end) + 1), value: ''};
}

/** Change only active tag fields on explicitly selected pending entries. */
export function patchPendingTags(text: string, updates: ReadonlyMap<number, string[]>): string {
  const doc = parseSavedRequestDocument(text), entries = requestEntries(text), replacements: Replacement[] = [];
  for (const [index, update] of updates) {
    const entry = doc.request[index];
    if (!Number.isSafeInteger(index) || entry?.status !== 'pending') throw new Error('Only pending changes can receive tag updates.');
    const tags = validateTags(update);
    if (JSON.stringify(tags) === JSON.stringify(entry.tags ?? [])) continue;
    checkTagLimit({...entry, tags}, index);
    const offset = entries[index]!.start, token = property(text, offset, 'tags');
    const value = JSON.stringify(tags);
    if (token) replacements.push({...token, value});
    else {
      const status = property(text, offset, 'status')!;
      replacements.push({start: status.end, end: status.end, value: followingField(text, status, 'tags', value)});
    }
  }
  return replaceTokens(text, replacements);
}

/** Status and numbered tags change together. Keep the raw tag array for Undo. */
export function patchRequestStatuses(text: string, updates: Record<number, Decision>): string {
  const doc = parseSavedRequestDocument(text), entries = requestEntries(text), replacements: (Range & {value: string})[] = [];
  for (const [key, status] of Object.entries(updates)) {
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= entries.length || String(index) !== key || !validStatus(status)) throw new Error('Invalid request status update.');
    const entry = doc.request[index]!, offset = entries[index]!.start;
    if (entry.status === status) continue;
    const token = property(text, offset, 'status'); if (!token) throw new Error('The request status is missing.');
    replacements.push({...token, value: JSON.stringify(status)});
    if (entry.status === 'pending' && entry.tags?.length) {
      const retained = permanentTags(entry.tags);
      if (retained.length === entry.tags.length) continue;
      const tags = property(text, offset, 'tags')!;
      replacements.push({...tags, value: JSON.stringify(retained) +
        followingField(text, tags, 'undoTags', text.slice(tags.start, tags.end))});
    } else if (status === 'pending' && entry.undoTags) {
      const saved = property(text, offset, 'undoTags')!, tags = property(text, offset, 'tags');
      if (tags) {
        replacements.push({...tags, value: text.slice(saved.start, saved.end)}, removeField(text, saved));
      } else {
        replacements.push({start: saved.keyStart!, end: stringEnd(text, saved.keyStart!), value: '"tags"'});
      }
    }
  }
  return replaceTokens(text, replacements);
}
export interface OriginalRefresh {
  oldLines: number;
  newLines: number;
  before: string;
  after: string | null;
}

/** Patch one snapshot, keeping the raw JSON order and the old index of each survivor. */
export function patchRequestOriginalBlocks(text: string, updates: ReadonlyMap<number, OriginalRefresh>) {
  const {request} = parseSavedRequestDocument(text);
  const entries = requestEntries(text);
  const replacements: Replacement[] = [];
  const replace = (index: number, key: 'line' | 'before' | 'after', value: string | number | null) => {
    if (request[index]![key] === value) return;
    const token = property(text, entries[index]!.start, key);
    if (!token) throw new Error('The request entry has no ' + key + ' field.');
    replacements.push({...token, value: JSON.stringify(value)});
  };
  const removed = new Set<number>();
  const shifts: {line: number; delta: number}[] = [];
  for (const [index, update] of updates) {
    const selected = request[index];
    if (selected?.status !== 'pending' || selected.before === null) throw new Error('Only an original block of a pending change can be refreshed.');
    const {before, after, oldLines, newLines} = update;
    if (newLines !== oldLines) shifts.push({line: selected.line + oldLines, delta: newLines - oldLines});
    if (before === after) removed.add(index);
    else {
      checkTagLimit({...selected, before, after}, index, selected);
      replace(index, 'before', before);
      replace(index, 'after', after);
    }
  }
  const indices: number[] = [];
  for (let i = 0; i < entries.length;) {
    if (!removed.has(i)) { indices.push(i++); continue; }
    // Remove consecutive matches together so that two edits never own the same comma.
    const first = i;
    while (removed.has(i)) i++;
    const start = i === entries.length && first ? entries[first - 1]!.end : entries[first]!.start;
    const end = i < entries.length ? entries[i]!.start : entries[i - 1]!.end;
    replacements.push({start, end, value: ''});
  }
  if (shifts.length) {
    shifts.sort((a, b) => a.line - b.line);
    let offset = 0, next = 0;
    for (const index of [...indices].sort((a, b) => request[a]!.line - request[b]!.line)) {
      const line = request[index]!.line;
      while (next < shifts.length && shifts[next]!.line <= line) offset += shifts[next++]!.delta;
      if (offset) replace(index, 'line', line + offset);
    }
  }
  return {text: replaceTokens(text, replacements), indices};
}

/** Add the creation timestamp after the effective path without rewriting the JSON. */
export function ensureRequestTime(text: string, time: string): string {
  const doc = parseSavedRequestDocument(text); if (doc.time !== undefined) return text;
  const checked = timestamp(time), root = whitespace(text, text.startsWith('\uFEFF') ? 1 : 0);
  const token = property(text, root, 'path'); if (!token) throw new Error('The request path is missing.');
  const keyStart = token.keyStart!;
  const lineStart = Math.max(text.lastIndexOf('\n', keyStart - 1), text.lastIndexOf('\r', keyStart - 1)) + 1;
  const prefix = text.slice(lineStart, keyStart);
  const newline = text.match(/\r\n|\r|\n/)?.[0] ?? '\n';
  const separator = /^[ \t]*$/.test(prefix) ? newline + prefix : ' ';
  const inserted = text.slice(0, token.end) + ',' + separator + '"time": ' + JSON.stringify(checked) + text.slice(token.end);
  parseSavedRequestDocument(inserted); return inserted;
}
/** Only .rr's after belongs to the proposal. A compact edit may appear in
 * a reconstructed line containing identical text on either side of it. */
export function pendingProposalRange(entry: RequestEntry, hunk: Hunk) {
  if (entry.status !== 'pending' || !entry.after) return undefined;
  const start = entry.before === null ? 0 : hunk.before.replace(/\r\n|\r/g, '\n').indexOf(entry.before);
  const end = start + entry.after.length;
  if (start < 0 || hunk.draftAfter?.slice(start, end) !== entry.after) return undefined;
  return {start, end};
}

/** Plan one atomic replacement, retaining the original JSON tokens around each
 * after field and the old hunk ids in saved entry order for tracking. */
export function replacePendingDrafts(
  snapshot: {savedText: string; resolved: {request: RevisionRequest; review: ResolvedRequest}},
  edits: {hunkId: string; draft: string}[],
) {
  const {savedText: text, resolved: {request, review}} = snapshot;
  if (!Array.isArray(edits) || !edits.length || edits.length > request.request.length) throw new Error('Choose pending proposals to replace.');
  const byId = new Map(review.hunks.map(hunk => [hunk.id, hunk]));
  const changes = new Map<number, string>();
  let size = 0;
  for (const edit of edits) {
    if (!edit || typeof edit.hunkId !== 'string' || typeof edit.draft !== 'string' ||
        Object.keys(edit).some(key => key !== 'hunkId' && key !== 'draft')) throw new Error('Invalid proposal replacement.');
    const hunk = byId.get(edit.hunkId), index = review.entryIndexByHunkId[edit.hunkId];
    if (!hunk || index === undefined || changes.has(index)) throw new Error('Each replacement must identify a distinct pending proposal.');
    const range = pendingProposalRange(request.request[index]!, hunk);
    if (!range) throw new Error('Only pending .rr proposal text can be replaced.');
    const displayed = hunk.draftAfter!, suffix = displayed.slice(range.end);
    const draft = textValue(edit.draft, 'Replacement');
    size += draft.length;
    if (size > MAX_REQUEST) throw new Error('Replacement exceeds the request size limit.');
    if (draft.length < range.start + suffix.length || !draft.startsWith(displayed.slice(0, range.start)) || !draft.endsWith(suffix)) {
      throw new Error('Replacement cannot change surrounding original text.');
    }
    changes.set(index, draft.slice(range.start, draft.length - suffix.length));
  }

  const entries = requestEntries(text), previousIds: string[] = [];
  const oldIds: string[] = [];
  for (const hunk of review.hunks) oldIds[review.entryIndexByHunkId[hunk.id]!] = hunk.id;
  const parts = [text.slice(0, entries[0]!.start)];
  entries.forEach(({start, end}, index) => {
    const after = changes.get(index), entry = request.request[index]!;
    // A replacement that restores the original no longer needs a decision.
    if (after !== undefined && after !== entry.after && after === entry.before) return;
    if (previousIds.length) parts.push(text.slice(entries[index - 1]!.end, start));
    previousIds.push(oldIds[index]!);
    if (after === undefined || after === entry.after) parts.push(text.slice(start, end));
    else {
      checkTagLimit({...entry, after}, index, entry);
      const token = property(text, start, 'after');
      if (!token) throw new Error('The selected entry has no after field.');
      parts.push(text.slice(start, token.start), JSON.stringify(after), text.slice(token.end, end));
    }
  });
  parts.push(text.slice(entries.at(-1)!.end));
  return {text: parts.join(''), previousIds};
}

/** Edit one displayed block, keeping other entries and the target unchanged. */
export function editPendingRequest(text: string, baseline: string, hunkId: string, draft: string): {text: string; request: RevisionRequest; review: ResolvedRequest; changed: boolean} {
  const request = parseSavedRequestDocument(text), review = resolveRequest(request, baseline, baseline);
  return editResolvedPendingRequest({savedText: text, resolved: {request, review}}, hunkId, draft);
}

/** Use the request and baseline already verified for this revision. */
export function editResolvedPendingRequest(
  snapshot: {savedText: string; resolved: {request: RevisionRequest; review: ResolvedRequest}}, hunkId: string, draft: string,
) {
  const {savedText: text, resolved: {request, review}} = snapshot;
  const {baseline} = review;
  const hunk = review.hunks.find(item => item.id === hunkId);
  if (!hunk) throw new Error('This change no longer exists. Review the refreshed request.');
  const index = review.entryIndexByHunkId[hunkId]!, entry = request.request[index]!;
  if (entry.status !== 'pending') throw new Error('Only pending changes can be edited.');
  const content = textValue(draft, 'Draft').replace(/\r\n|\r/g, '\n');
  const displayed = hunk.draftAfter!;
  if (content === displayed) return {text, request, review, changed: false};
  const entries = requestEntries(text);
  const original = sourceLines(baseline);
  const source = blockText(original.slice(entry.line - 1, entry.line - 1 + hunk.oldLines));
  let updated: string;
  if (entry.before !== null && content === source) {
    updated = removeRequestEntry(text, entries, index);
  } else {
    const replacement = entry.before === null ? {before: null, after: content} : minimalBlockReplacement(source, content);
    checkTagLimit({...entry, ...replacement}, index, entry);
    const beforeToken = property(text, entries[index]!.start, 'before'), afterToken = property(text, entries[index]!.start, 'after');
    if (!beforeToken || !afterToken) throw new Error('The selected entry has no before/after text.');
    updated = replaceTokens(text, [{...beforeToken, value: JSON.stringify(replacement.before)}, {...afterToken, value: JSON.stringify(replacement.after)}]);
  }
  const nextRequest = parseSavedRequestDocument(updated), nextReview = resolveRequest(nextRequest, review.expectedTarget, baseline);
  if (nextReview.expectedTarget !== review.expectedTarget) throw new Error('Editing a pending proposal must preserve the current original.');
  for (const previous of review.hunks) {
    if (review.decisions[previous.id] !== 'pending' && !nextReview.hunks.some(item => item.id === previous.id && nextReview.decisions[item.id] === review.decisions[previous.id])) {
      throw new Error('This edit changes an accepted or ignored block. Undo that decision before editing across it.');
    }
  }
  return {text: updated, request: nextRequest, review: nextReview, changed: updated !== text};
}
