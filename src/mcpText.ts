import {McpBridgeError} from './mcpTypes';

interface Snapshot {path: string; hash: string; content: string}
type Arguments = Record<string, unknown>;
export function numberOption(args: Arguments, key: string, fallback: number, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) {
  const value = args[key];
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new McpBridgeError('INVALID_ARGUMENT', key + ' is outside its supported integer range.');
  }
  return value as number;
}
export function flag(args: Arguments, key: string, fallback = false) {
  if (args[key] === undefined) return fallback;
  if (typeof args[key] !== 'boolean') throw new McpBridgeError('INVALID_ARGUMENT', key + ' must be a boolean.');
  return args[key] as boolean;
}
function range(args: Arguments) {
  const first = numberOption(args, 'startLine', 1);
  const last = numberOption(args, 'endLine', Number.MAX_SAFE_INTEGER);
  if (first > last) throw new McpBridgeError('INVALID_ARGUMENT', 'endLine must be at least startLine.');
  return {first,last};
}
// One pass over physical lines. A terminal newline does not invent an extra line.
// The first raw line retains its BOM. Numbered text excludes BOM and terminators.
function* physicalLines(content: string) {
  if (content === '\uFEFF') return;
  let line = 0;
  for (const match of content.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)) {
    if (!match[0]) break;
    const start = match.index!, end = start + match[0].length;
    const text = match[0].replace(/(?:\r\n|\r|\n)$/, '');
    yield {line: ++line, start, end, text: line === 1 ? text.replace(/^\uFEFF/, '') : text};
  }
}
export function readRange(source: Snapshot, args: Arguments) {
  const numbered = flag(args, 'includeLineNumbers');
  if (!numbered && args.startLine === undefined && args.endLine === undefined) return source;
  const {first,last} = range(args);
  const lines: {line: number; text: string}[] = [];
  let start = 0, end = source.content === '\uFEFF' ? 1 : 0, totalLines = 0;
  for (const row of physicalLines(source.content)) {
    totalLines = row.line;
    if (row.line < first || row.line > last) continue;
    if (row.line === first) start = row.start;
    end = row.end;
    if (numbered) {
      if (lines.length === 10000) throw new McpBridgeError('RANGE_TOO_LARGE', 'Request at most 10000 numbered lines at once.');
      lines.push({line: row.line, text: row.text});
    }
  }
  if (first > Math.max(1,totalLines)) throw new McpBridgeError('INVALID_ARGUMENT','startLine is beyond the end of the file.');
  return {...source, content: source.content.slice(start, end), startLine: first, endLine: Math.min(last,totalLines), totalLines,
    ...(numbered ? {lines} : {})};
}
export function searchTarget(source: Snapshot, args: Arguments) {
  const {first,last} = range(args);
  const limit = numberOption(args,'limit',50,1,200), exact = flag(args,'caseSensitive',true);
  if (typeof args.query !== 'string' || !args.query || args.query.length > 1024 || /[\r\n\0]/.test(args.query)) {
    throw new McpBridgeError('INVALID_ARGUMENT','Use a nonempty literal search string on one line.');
  }
  const needle = args.query;
  // Case folding can expand characters. Match escaped literals against the
  // original line so the snippet always uses its original UTF-16 offsets.
  const insensitive = exact ? undefined : new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'iu');
  const matches: {line: number; text: string; truncated: boolean}[] = [];
  let nextStartLine: number | undefined;
  for (const {line,text} of physicalLines(source.content)) {
    if (line > last) break;
    if (line < first) continue;
    const pos = insensitive ? text.search(insensitive) : text.indexOf(needle);
    if (pos < 0) continue;
    if (matches.length === limit) {nextStartLine = line; break;}
    const snippet = text.slice(Math.max(0, pos - 160), pos + needle.length + 160).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g,'');
    matches.push({line, text: snippet, truncated: snippet.length !== text.length});
  }
  return {path: source.path, hash: source.hash, matches, nextStartLine};
}
