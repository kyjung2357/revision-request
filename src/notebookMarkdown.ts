import MarkdownIt from 'markdown-it';
import katex from 'katex';

interface Attachment {mime: string; base64: string}
interface MarkdownEnvironment {attachments?: Record<string, Attachment>; mathCount: number}

const markdown = new MarkdownIt({html: false, linkify: false});
const escape = markdown.utils.escapeHtml;
const MAX_MARKDOWN = 120_000;
const MAX_MATH = 4_000;
const MAX_FORMULAS = 300;

function findClosing(source: string, delimiter: string, start: number): number {
  let end = source.indexOf(delimiter, start);
  while (end >= 0) {
    let slash = end - 1;
    while (slash >= start && source[slash] === '\\') slash--;
    const repeatedDollar = delimiter === '$' && (source[end - 1] === '$' || source[end + 1] === '$');
    if ((end - slash) % 2 === 1 && !repeatedDollar) return end;
    end = source.indexOf(delimiter, end + delimiter.length);
  }
  return -1;
}

markdown.inline.ruler.before('escape', 'notebook_math', (state, silent) => {
  const position = state.pos;
  const source = state.src;
  const open = source.startsWith('$$', position) ? '$$' : source.startsWith('\\(', position) ? '\\('
    : source.startsWith('\\[', position) ? '\\[' : source[position] === '$' && source[position - 1] !== '$' ? '$' : '';
  if (!open) return false;
  const close = open === '\\(' ? '\\)' : open === '\\[' ? '\\]' : open;
  const start = position + open.length;
  if (open === '$' && /\s/.test(source[start] ?? ' ')) return false;
  const scan = source.slice(0, Math.min(state.posMax, start + MAX_MATH + close.length));
  const end = findClosing(scan, close, start);
  const content = end < 0 ? '' : source.slice(start, end);
  if (!content.trim() || (open === '$' && (/\s$|[\r\n]/.test(content) || /[0-9]/.test(source[end + 1] ?? '')))) return false;
  if (!silent) {
    const token = state.push('notebook_math', '', 0);
    token.content = content;
    token.block = open === '$$' || open === '\\[';
  }
  state.pos = end + close.length;
  return true;
});

markdown.block.ruler.before('fence', 'notebook_display_math', (state, startLine, endLine, silent) => {
  const start = state.bMarks[startLine]! + state.tShift[startLine]!;
  const first = state.src.slice(start, state.eMarks[startLine]).trim();
  const close = first === '$$' ? '$$' : first === '\\[' ? '\\]' : '';
  if (!close || state.sCount[startLine]! - state.blkIndent >= 4) return false;
  let line = startLine + 1;
  while (line < endLine && state.bMarks[line]! - start <= MAX_MATH) {
    const text = state.src.slice(state.bMarks[line], state.eMarks[line]).trim();
    if (text === close) {
      if (!silent) {
        const token = state.push('notebook_math', '', 0);
        token.block = true;
        token.content = state.getLines(startLine + 1, line, state.blkIndent, false);
        state.line = line + 1;
      }
      return true;
    }
    line++;
  }
  return false;
}, {alt: ['paragraph']});

markdown.renderer.rules.notebook_math = (tokens, index, _options, environment) => {
  const token = tokens[index]!;
  const env = environment as MarkdownEnvironment | undefined;
  if (!env || ++env.mathCount > MAX_FORMULAS) return escape(token.content);
  try {
    return katex.renderToString(token.content, {
      output: 'mathml', displayMode: token.block, trust: false, strict: 'ignore',
      throwOnError: true, maxExpand: 300, maxSize: 12,
    });
  } catch {return '<code>' + escape(token.content) + '</code>';}
};

// Markdown cells can reference images already saved in their attachment map.
// Remote images, external URLs and arbitrary HTML are kept inert in the review.
markdown.renderer.rules.link_open = () => '<span class="notebook-link">';
markdown.renderer.rules.link_close = () => '</span>';
markdown.renderer.rules.image = (tokens, index, _options, environment) => {
  const token = tokens[index]!;
  const alt = escape(token.content);
  const src = token.attrGet('src');
  if (typeof src !== 'string' || !src.startsWith('attachment:')) return alt;
  let key: string;
  try {key = decodeURIComponent(src.slice('attachment:'.length));} catch {return alt;}
  const attachments = (environment as MarkdownEnvironment | undefined)?.attachments;
  const attachment = attachments && Object.hasOwn(attachments, key) ? attachments[key] : undefined;
  if (!attachment || !/^image\/(?:png|jpeg|gif|webp|svg\+xml)$/.test(attachment.mime) ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(attachment.base64)) return alt;
  return '<img alt="' + alt + '" loading="lazy" src="data:' + attachment.mime + ';base64,' + attachment.base64 + '">';
};

export function render(source: string, attachments?: Record<string, Attachment>): string {
  if (source.length > MAX_MARKDOWN) return '<pre>' + escape(source) + '</pre>';
  return markdown.render(source, {attachments, mathCount: 0} satisfies MarkdownEnvironment);
}
