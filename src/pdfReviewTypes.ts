import type {Decision} from './core';
import type {RevisionRequest} from './request';

export interface PdfReviewEntry {
  id: string;
  index: number;
  originalDecision: Decision;
  reason?: string;
}
export interface PdfReviewManifest {
  format: 'revision-request-pdf';
  formatVersion: 1 | 2;
  exportId: string;
  createdAt: string;
  path: string;
  proposalIdentity: string;
  /** v2 keeps the full identity for local navigation and fingerprints the shared subset separately. */
  pendingIdentity?: string;
  sourceHash: string;
  request: RevisionRequest;
  entries: PdfReviewEntry[];
}
export interface PdfReviewAnchor {
  entryId: string;
  structureOnly?: boolean;
  page: number; // zero-based
  x: number;
  y: number; // PDF coordinates, from bottom of page
}
export interface PdfReviewSourceEntry {
  id: string;
  index: number;
  start: number;
  end: number;
  before: string;
  after: string;
  reason?: string;
}
export interface PdfGenerationProgress {
  stage: 'confirming' | 'preparing' | 'diffing' | 'compiling' | 'annotating' | 'saving' | 'cancelling';
  buildId: string;
  cancellable: boolean;
  startedAt: number;
  message: string;
}
export type PdfCompilationProgressReporter = (progress: Pick<PdfGenerationProgress, 'stage' | 'message'>) => void;
export interface PdfGenerationResult {
  outcome: 'created' | 'cancelled' | 'failed';
  stage?: PdfGenerationProgress['stage'];
  log?: string;
  error?: string;
  warnings?: string[];
  anchorCount?: number;
  /** Zero-based indices in the original .rr, never positions in the compact PDF. */
  omittedEntryIndexes?: number[];
  pdfHash?: string;
}

/** Only generated comparison diagnostics are shared between retries of one revision. */
export type FailedComparisons = Map<string, {indices: number[]; entryIndex?: number; message: string}>;
export const comparisonExhausted = 'No distinct safe comparison remains. ';

/** Only diagnostics mapped to specific review IDs can trigger a partial rebuild. */
export class PdfEntryFailure extends Error {
  constructor(message: string, readonly entryIds: string[]) { super(message); }
}

export interface LatexReviewPdfInput {
  workspaceRoot: string;
  targetPath: string; // absolute target path
  source: string; // exact current target text
  entries: PdfReviewSourceEntry[]; // pending entries only, in display order
  outputDirectory: string;
  /** UI builds retry unsafe comparisons in one job. MCP schedules one attempt per job. */
  autoRecover?: boolean;
  recoveryAttempt?: number;
  recoveryEntry?: number; // original request index, not the position in pending entries
  failedComparisons?: FailedComparisons;
}
export interface CompiledReviewPdf {
  pdf: Uint8Array;
  anchors: PdfReviewAnchor[];
  /** Explicit omissions from a successful rebuild, never inferred from missing controls. */
  omittedEntryIds?: string[];
  /** Extra PDF points before the control panel, indexed by zero-based page. */
  rightPadding?: Record<number, number>;
  warnings: string[];
}
/** Transient viewer geometry derived from the saved PDF, never part of its manifest. */
export interface PdfReviewOverview {
  pages: {width: number; height: number}[];
  /** Zero-based page and fractions of its visible height, measured from the top. */
  markers: {entryId: string; page: number; top: number; height: number}[];
}
export interface ImportedPdfReview {
  manifest: PdfReviewManifest;
  decisions: Record<string, Decision>;
  pdfHash: string;
  overview?: PdfReviewOverview;
}
export interface ReviewPdfSnapshot {
  bytes: Uint8Array;
  review: ImportedPdfReview;
}
export interface PdfReviewState {
  supported: boolean;
  available: boolean;
  imported?: boolean;
  filename: string;
  error?: string;
  pending?: number;
  accepted?: number;
  ignored?: number;
  canApply?: boolean;
  applied?: boolean;
  pdfHash?: string;
  warnings?: string[];
}
