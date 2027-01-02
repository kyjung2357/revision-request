import {proposalIdentity} from './request';
import type {PdfReviewManifest} from './pdfReviewTypes';

/** v2 embeds only the fragments that have controls, in display order. The
 * local export still identifies the full proposal and its original indices. */
export function pendingPdfManifest(manifest: PdfReviewManifest, omittedEntryIds: readonly string[] = []): PdfReviewManifest {
  if (!omittedEntryIds.length && (manifest.formatVersion === 2 ||
      manifest.request.request.every(change => change.status === 'pending'))) return manifest;
  if (manifest.formatVersion !== 1) throw new Error('PDF omissions require the full request.');
  const omitted = new Set(omittedEntryIds);
  const entries = manifest.entries.filter(entry => !omitted.has(entry.id));
  if (omitted.size !== omittedEntryIds.length || entries.length + omitted.size !== manifest.entries.length) {
    throw new Error('Unknown or duplicate omitted PDF change.');
  }
  if (!entries.length) throw new Error('No changes could be included in the review PDF. Use the source preview.');
  const request = {path: manifest.path, request: entries.map(({index}) => {
    const change = manifest.request.request[index];
    if (change?.status !== 'pending') throw new Error('Cannot share a completed PDF review entry.');
    return change;
  })};
  return {...manifest, entries, formatVersion: 2, request, pendingIdentity: proposalIdentity(request)};
}

export function pdfChangeAt(manifest: PdfReviewManifest, order: number) {
  return manifest.request.request[manifest.formatVersion === 2 ? order : manifest.entries[order]!.index]!;
}
