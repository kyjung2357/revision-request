import {diffArrays} from 'diff';
import {createLatexGrouping} from './latexSnapshotGroups';
import {isNotebookPath, validateNotebookText} from './notebookReview';
import {checkTagLimit} from './reviewTags';
import {parseRequestDocument, parseSavedRequestDocument, resolveRequest, sourceLines, type RevisionRequest} from './request';
import {McpBridgeError, type PendingEntry} from './mcpTypes';

export interface ProposalIssue {code: string; message: string; entryIndex?: number; line?: number; actual?: string}
export const message = (error: unknown) => error instanceof Error ? error.message : 'The proposal is invalid.';
export function onlyKeys(args: Record<string, unknown>, keys: string[]) {
  const extra = Object.keys(args).find(key => !keys.includes(key));
  if (extra !== undefined) throw new McpBridgeError('INVALID_ARGUMENT', 'Unexpected field ' + extra + '. Only ' + keys.join(', ') + ' are allowed. The server supplies time and pending status.');
}
function inputEntry(value: unknown, indexed: boolean): PendingEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new McpBridgeError('INVALID_ARGUMENT', 'Each change must be an object.');
  const item = value as Record<string,unknown>;
  onlyKeys(item, ['line','before','after','reason','tags',...(indexed ? ['entryIndex'] : [])]);
  return item as unknown as PendingEntry;
}
export function parseProposal(path: string, input: unknown) {
  if (!Array.isArray(input) || !input.length) throw new McpBridgeError('INVALID_ARGUMENT','request must contain at least one proposed change.');
  const request = input.map(value => ({...inputEntry(value,false), status:'pending'}));
  return parseRequestDocument(JSON.stringify({path,request}));
}
// Updates address saved array positions, never projected screen positions.
export function pendingChanges(request: RevisionRequest, args: Record<string,unknown>): PendingEntry[] {
  onlyKeys(args,['requestId','revision','replace','remove','add','reasons','tags']);
  const edits = new Map<number,PendingEntry | null>();
  const list = (key: string): unknown[] => {
    const value = args[key];
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.length || value.length > 10000) throw new McpBridgeError('INVALID_ARGUMENT',key + ' must contain 1 to 10000 items.');
    return value;
  };
  const edit = (index: unknown, item: PendingEntry | null) => {
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || request.request[index]?.status !== 'pending') {
      throw new McpBridgeError('NOT_PENDING', 'Only existing pending entries may be edited. Check the zero-based entryIndex.');
    }
    if (edits.has(index)) throw new McpBridgeError('INVALID_ARGUMENT','An entry can only be changed once per update.');
    edits.set(index,item);
  };
  for (const index of list('remove')) edit(index,null);
  for (const value of list('replace')) {
    const item = inputEntry(value,true);
    const prior = item.entryIndex === undefined ? undefined : request.request[item.entryIndex];
    // Omission keeps existing metadata. An empty string or list explicitly clears it.
    edit(item.entryIndex, {...item,
      ...(item.reason === undefined && prior?.reason !== undefined ? {reason: prior.reason} : {}),
      ...(item.tags === undefined && prior?.tags !== undefined ? {tags: prior.tags} : {})});
  }
  for (const value of list('reasons')) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new McpBridgeError('INVALID_ARGUMENT','Each explanation needs entryIndex and reason.');
    }
    const fields = value as Record<string,unknown>;
    onlyKeys(fields,['entryIndex','reason']);
    const {entryIndex, reason} = fields;
    if (typeof entryIndex !== 'number' || typeof reason !== 'string') {
      throw new McpBridgeError('INVALID_ARGUMENT','Supply a zero-based entryIndex and a reason string.');
    }
    const prior = request.request[entryIndex];
    edit(entryIndex, prior ? {entryIndex, line: prior.line, before: prior.before, after: prior.after, reason, tags: prior.tags} : null);
  }
  for (const value of list('tags')) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new McpBridgeError('INVALID_ARGUMENT', 'Each tag update needs entryIndex and tags.');
    }
    const fields = value as Record<string, unknown>;
    onlyKeys(fields, ['entryIndex','tags']);
    const {entryIndex, tags} = fields;
    if (typeof entryIndex !== 'number' || !Array.isArray(tags)) {
      throw new McpBridgeError('INVALID_ARGUMENT', 'Supply a zero-based entryIndex and a tags array. Use [] to clear tags.');
    }
    const prior = request.request[entryIndex];
    edit(entryIndex, prior ? {entryIndex, line: prior.line, before: prior.before, after: prior.after,
      reason: prior.reason, tags} : null);
  }
  const add = list('add').map(value => inputEntry(value,false));
  if (!edits.size && !add.length) throw new McpBridgeError('INVALID_ARGUMENT','Supply add, replace, remove, reasons or tags.');
  const pending: PendingEntry[] = [];
  request.request.forEach(({status,...entry},entryIndex) => {
    if (status !== 'pending') return;
    const next = edits.get(entryIndex);
    if (next !== null) pending.push(next ?? {...entry,entryIndex});
  });
  pending.push(...add);
  if (!pending.length) throw new McpBridgeError('NO_PENDING','Keep at least one pending entry. Only the reviewer can close this request.');
  // Parse the adjusted entries with the same strict text and size checks as creation.
  const parsed = parseSavedRequestDocument(JSON.stringify({path: request.path,
    request: pending.map(({entryIndex, ...entry}) => ({...entry, status: 'pending'}))}));
  return parsed.request.map(({status, ...entry}, i) => {
    const {entryIndex} = pending[i]!;
    checkTagLimit(entry, entryIndex ?? i, entryIndex === undefined ? undefined : request.request[entryIndex]);
    return {...entry, entryIndex};
  });
}

export function serializeProposal(proposal: RevisionRequest, source: string) {
  const resolved = resolveRequest(proposal, source);
  if (!resolved.hunks.length || resolved.file.before === resolved.file.after) throw new McpBridgeError('NO_CHANGES', 'The proposal is identical to the saved source.');
  if (isNotebookPath(proposal.path)) {
    try {validateNotebookText(source); validateNotebookText(resolved.file.after);}
    catch (error) {throw new McpBridgeError('INVALID_NOTEBOOK', message(error));}
  }
  const text = JSON.stringify({path: proposal.path, time: new Date().toISOString(), request: proposal.request}, null, 2) + '\n';
  // Validate the exact bytes that will be registered, including timestamp and indent.
  parseRequestDocument(text);
  return {text, resolved};
}
export function validationIssue(error: unknown, source: string, request: unknown): ProposalIssue {
  const detail = message(error);
  const mismatch = /^Request (\d+)\.before/.exec(detail);
  const invalid = /^Request\.request\[(\d+)\]/.exec(detail);
  const entryIndex = mismatch ? Number(mismatch[1])-1 : invalid ? Number(invalid[1]) : undefined;
  const line = entryIndex === undefined || !Array.isArray(request) ? undefined : request[entryIndex]?.line;
  const actual = Number.isSafeInteger(line) ? sourceLines(source)[line-1]?.content.slice(0,512).replace(/[\uD800-\uDBFF]$/,'') : undefined;
  const code = error instanceof McpBridgeError ? error.code : mismatch ? 'BEFORE_MISMATCH'
    : detail.includes('overlap') ? 'OVERLAPPING_ENTRIES' : detail.includes('20 MiB') ? 'REQUEST_TOO_LARGE' : 'INVALID_REQUEST';
  return {code,message:detail,entryIndex,line,actual};
}
export function groupingWarnings(resolved: ReturnType<typeof resolveRequest>) {
  const warnings: ProposalIssue[] = [];
  const deadline = Date.now() + 250;
  for (const hunk of resolved.hunks) {
    if (Date.now() >= deadline || warnings.length >= 100) {
      warnings.push({code:'GROUPING_CHECK_INCOMPLETE', message:'Inspect the remaining grouping manually.'}); break;
    }
    if (Math.max(hunk.oldLines,hunk.newLines) <= 1) continue;
    const entryIndex = resolved.entryIndexByHunkId[hunk.id]!;
    const before = sourceLines(hunk.before).map(l=>l.content);
    const after = hunk.newLines ? hunk.draftAfter!.split('\n') : [];
    const diff = diffArrays(before,after,{timeout: Math.max(1,deadline-Date.now())});
    let line = hunk.oldStart;
    if (!diff) {
      warnings.push({code:'GROUPING_CHECK_INCOMPLETE',entryIndex,line,message:'Inspect this large block manually.'}); continue;
    }
    for (const part of diff) {
      if (!part.added && !part.removed) {
        warnings.push({code:'UNCHANGED_LINE_INSIDE_BLOCK',entryIndex,line,message:'Split at unchanged lines so the edits can be reviewed independently.'});
        break;
      }
      if (part.removed) line += part.value.length;
    }
    const group = createLatexGrouping(resolved.file.path,before,after);
    if (group && group(0,0,before.length,after.length).length > 1) {
      warnings.push({code:'LATEX_BOUNDARY',entryIndex,line:hunk.oldStart,message:'Review prose and neighboring math environments separately.'});
    }
  }
  return warnings;
}
