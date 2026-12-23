import {PDFArray, PDFDict, PDFHexString, PDFName, PDFRawStream, PDFString, type PDFDocument} from 'pdf-lib';
import {pdfReviewMenuScript} from './pdfReviewMenu';
import type {PdfReviewManifest} from './pdfReviewTypes';

const name = PDFName.of;
const forbiddenKeys = ['AA', 'XFA', 'Launch', 'RichMediaContent', 'RichMediaSettings', 'Movie', 'Sound', '3DD', '3DA'].map(name);
const activeAnnotations = new Set(['FileAttachment', 'RichMedia', 'Screen', 'Movie', 'Sound', '3D'].map(name));
const externalActions = new Set(['Launch', 'GoToR', 'GoToE', 'GoTo3DView', 'GoToDp', 'SubmitForm',
  'ImportData', 'Rendition', 'RichMediaExecute', 'Movie', 'Sound', 'Named', 'SetOCGState', 'Trans',
  'Hide', 'ResetForm', 'Thread'].map(name));
const views = new Set(['XYZ', 'Fit', 'FitH', 'FitV', 'FitR', 'FitB', 'FitBH', 'FitBV'].map(name));

type Attachment = {spec: PDFDict; stream: PDFRawStream};
type Review = {manifest: PdfReviewManifest; attachment: Attachment};

function block(reason: string): never {
  throw new Error('Blocked unsafe PDF ' + reason + '.');
}

function text(value: unknown) {
  return value instanceof PDFString || value instanceof PDFHexString ? value.decodeText() : undefined;
}

function pageDestination(value: unknown) {
  if (!(value instanceof PDFArray) || value.size() < 2 || value.size() > 6) return false;
  const page = value.lookup(0), view = value.lookup(1);
  return page instanceof PDFDict && page.lookup(name('Type')) === name('Page') &&
    view instanceof PDFName && views.has(view);
}

// pdf-lib 1.17.1 leaves lower-case hex escapes in names undecoded. Refuse
// ambiguous ASCII keys rather than passing a different meaning to a viewer.
function checkName(value: unknown) {
  if (value instanceof PDFName && /#23[2-7][a-f]/.test(value.asString())) block('ambiguous name');
}

// An old export has one document script and a fixed invocation per menu widget.
// Compare with locally generated text and bind each exception to its own object.
function allowedMenu(pdf: PDFDocument, names?: PDFDict, review?: Review) {
  const actions = new Set<PDFDict>(), widgets = new Map<PDFDict, PDFDict>();
  const tree = names?.lookupMaybe(name('JavaScript'), PDFDict);
  if (!tree) return {actions, widgets};
  if (!review) block('JavaScript');
  const pairs = tree.lookup(name('Names'));
  if (tree.has(name('Kids')) || !(pairs instanceof PDFArray) || pairs.size() !== 2 ||
      text(pairs.lookup(0)) !== 'RevisionRequestMenu') block('JavaScript menu');
  function verify(action: unknown, script: string) {
    if (!(action instanceof PDFDict) || action.lookup(name('S')) !== name('JavaScript') ||
        (action.has(name('Type')) && action.lookup(name('Type')) !== name('Action')) ||
        action.keys().some(key => key !== name('S') && key !== name('JS') && key !== name('Type')) ||
        text(action.lookup(name('JS'))) !== script) block('JavaScript action');
    actions.add(action);
    return action;
  }
  const {manifest} = review;
  verify(pairs.lookup(1), pdfReviewMenuScript(manifest));
  const indexes = new Map(manifest.entries.map((entry, i) => ['RRMore_' + manifest.exportId + '_' + entry.id, i]));
  // Inspect the raw form. pdf-lib's getForm() removes XFA before returning.
  const fields = pdf.catalog.lookup(name('AcroForm'), PDFDict).lookup(name('Fields'), PDFArray);
  if (fields.size() > 51000) block('form size');
  for (let i = 0; i < fields.size(); i++) {
    const field = fields.lookup(i, PDFDict);
    const index = indexes.get(text(field.lookup(name('T'))) ?? '');
    if (index === undefined || field.lookup(name('FT')) !== name('Btn')) continue;
    const kids = field.lookup(name('Kids'));
    if (!(kids instanceof PDFArray) || kids.size() !== 1) block('menu widget');
    const widget = kids.lookup(0, PDFDict);
    if (widget.lookup(name('Subtype')) !== name('Widget') || widget.lookup(name('Parent')) !== field) block('menu widget');
    if (widget.has(name('A'))) widgets.set(widget, verify(widget.lookup(name('A')), 'RRReviewMenu.call(this,' + index + ');'));
  }
  return {actions, widgets};
}

function checkAttachment({spec, stream}: Attachment) {
  const files = spec.lookup(name('EF'), PDFDict);
  for (const key of [name('F'), name('UF')]) {
    if (spec.has(key) && text(spec.lookup(key)) !== 'revision-request.json') block('attachment name');
  }
  for (const key of files.keys()) {
    if ((key !== name('F') && key !== name('UF')) || files.lookup(key) !== stream) block('attachment stream');
  }
  if (['FS', 'RF', 'DOS', 'Mac', 'Unix'].some(key => spec.has(name(key)))) block('attachment file reference');
}

function inspect(pdf: PDFDocument, review?: Review) {
  const names = pdf.catalog.lookupMaybe(name('Names'), PDFDict);
  const menu = allowedMenu(pdf, names, review);
  const attachment = review?.attachment;
  if (attachment) checkAttachment(attachment);

  function check(dict: PDFDict, stream?: PDFRawStream) {
    const type = dict.lookup(name('Type')), subtype = dict.lookup(name('Subtype')), kind = dict.lookup(name('S'));
    checkName(type); checkName(subtype); checkName(kind);
    if (forbiddenKeys.some(key => dict.has(key)) || (subtype instanceof PDFName && activeAnnotations.has(subtype))) {
      block('active content or file attachment');
    }
    if ((dict.has(name('EmbeddedFiles')) && (!attachment || dict !== names)) ||
        ((dict.has(name('EF')) || type === name('Filespec')) && dict !== attachment?.spec) ||
        (type === name('EmbeddedFile') && (!stream || stream !== attachment?.stream))) block('attachment');
    if (dict.has(name('AF'))) {
      const files = dict.lookup(name('AF'));
      if (!attachment || dict !== pdf.catalog || !(files instanceof PDFArray) || files.size() !== 1 ||
          files.lookup(0) !== attachment.spec) block('associated file attachment');
    }
    if (stream && (dict.has(name('F')) || dict.has(name('FFilter')) || dict.has(name('FDecodeParms')))) {
      block('external stream');
    }
    if ((dict.has(name('JavaScript')) && dict !== names) ||
        ((dict.has(name('JS')) || kind === name('JavaScript')) && !menu.actions.has(dict))) block('JavaScript');
    if (dict.has(name('OpenAction'))) {
      const open = dict.lookup(name('OpenAction'));
      const local = pageDestination(open) || (open instanceof PDFDict && open.lookup(name('S')) === name('GoTo'));
      if (review || dict !== pdf.catalog || !local) block('open action');
    }
    const action = dict.lookup(name('A'));
    if (action instanceof PDFDict && action.has(name('S'))) {
      const target = action.lookup(name('S'));
      const link = !review && subtype === name('Link') && target === name('URI');
      if (!link && target !== name('GoTo') && menu.widgets.get(dict) !== action) block('external or unexpected action');
    }
    if (kind instanceof PDFName && externalActions.has(kind)) block('external action');
    if (kind === name('GoTo')) {
      const dest = dict.lookup(name('D'));
      if (!(dest instanceof PDFName || dest instanceof PDFString || dest instanceof PDFHexString ||
          pageDestination(dest))) block('invalid internal destination');
    } else if (kind === name('URI')) {
      const uri = text(dict.lookup(name('URI')));
      if (review || !uri || !/^(?:https?:\/\/|mailto:)/i.test(uri) || /[\x00-\x1f\x7f]/.test(uri)) block('external link');
    } else if (type === name('Action') && !menu.actions.has(dict)) block('unknown action');
    // Outlines also have Next pointers. Only action chains are forbidden.
    if ((kind === name('GoTo') || kind === name('URI')) && dict.has(name('Next'))) block('chained action');
  }

  // Every indirect object is visited independently, including orphaned actions.
  // Descend only through direct objects to avoid following cyclic parent links.
  let remaining = 4_000_000;
  function scan(value: unknown, depth: number) {
    if (--remaining < 0 || depth > 64) block('object graph complexity');
    if (value instanceof PDFArray) {
      for (let i = 0; i < value.size(); i++) scan(value.get(i), depth + 1);
    } else if (value instanceof PDFDict || value instanceof PDFRawStream) {
      const dict = value instanceof PDFRawStream ? value.dict : value;
      check(dict, value instanceof PDFRawStream ? value : undefined);
      for (const [key, child] of dict.entries()) {
        checkName(key);
        scan(child, depth + 1);
      }
    }
  }
  for (const [, object] of pdf.context.enumerateIndirectObjects()) scan(object, 0);
}

export function assertSafeReviewPdf(pdf: PDFDocument, manifest: PdfReviewManifest, attachment: Attachment): void {
  inspect(pdf, {manifest, attachment});
}

/** The read-only source viewer does not render interactive annotations. */
export function assertSafeSourcePdf(pdf: PDFDocument): void {
  inspect(pdf);
}
