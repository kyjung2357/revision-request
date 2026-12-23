import {proposalIdentity} from './request';
import type {PdfReviewManifest} from './pdfReviewTypes';

/** All-pending requests already fit v1. In v2 the shared fragments follow the
 * controls in display order. Each control keeps its original .rr index. */
export function pendingPdfManifest(manifest: PdfReviewManifest): PdfReviewManifest {
  if (manifest.formatVersion === 2 || manifest.request.request.every(change => change.status === 'pending')) return manifest;
  const request = {path: manifest.path, request: manifest.entries.map(({index}) => {
    const change = manifest.request.request[index];
    if (change?.status !== 'pending') throw new Error('Cannot share a completed PDF review entry.');
    return change;
  })};
  return {...manifest, formatVersion: 2, request, pendingIdentity: proposalIdentity(request)};
}

export function pdfChangeAt(manifest: PdfReviewManifest, order: number) {
  return manifest.request.request[manifest.formatVersion === 2 ? order : manifest.entries[order]!.index]!;
}
