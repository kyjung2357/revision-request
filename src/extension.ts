import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import {constants as fsConstants, type BigIntStats} from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { parseTree } from 'jsonc-parser';
import { computeHunks, computeFileInlineChanges, renderAccepted, requestFingerprint, type Decision, type RequestFile, type InlineChangeLine, type TexInlineCache } from './core';
import { getReviewHtml, getReviewRestoreErrorHtml } from './webview';
import {selectReviewHistory, clearReviewHistory, readReviewValue} from './reviewHistory';
import { findDirtyFile, findRevisionRequests } from './workspaceFiles';
import {SourcePdfViewer} from './latexNavigation';
import {ReviewPdfEditor, PDF_REVIEW_VIEW, type PdfChangeLocation} from './reviewPdfEditor';
import {checkPdfReplacementSupport} from './reviewPdfDocument';
import {pendingPdfManifest} from './pdfReviewManifest';
import { createTrackedReview, rebaseTrackedReview, reconfigureTrackedReview, transitionTrackedReview, projectTrackedReview, validateTrackedReview, refreshPendingOriginal, cleanPendingReview, type TrackedReview } from './reviewRebase';
import { parseSavedRequestDocument, proposalIdentity, resolveRequest, patchRequestStatuses, patchPendingTags, editResolvedPendingRequest, pendingProposalRange, replacePendingDrafts, ensureRequestTime, type RevisionRequest } from './request';
import {registerMcpManagement} from './mcpManagement';
import { McpHost } from './mcpHost';
import type {AutomaticPdfBuild} from './mcpPdfBuilds';
import type { PendingEntry } from './mcpTypes';
import { checkTagLimit } from './reviewTags';
import { startMcpBridge, type McpBridge } from './mcpBridge';
import { installMcpAdapter, createMcpConfiguration } from './mcpSetup';
import { createRequestFromFiles } from './createRequestCommand';
import { readGitOriginal, validateGitOriginalTarget, type GitOriginal } from './gitOriginal';
import { collectMcpDiagnostics, formatMcpDiagnostics } from './mcpDiagnostics';
import { applyReviewAction, getReviewActions, type ReviewAction, type ReviewActionInput } from './reviewActions';
import { buildNotebookReview, isNotebookPath, validateNotebookText } from './notebookReview';
import { getNotebookSourceSplit } from './notebookLineSplit';
import type {CompiledReviewPdf, ImportedPdfReview, LatexReviewPdfInput, PdfReviewAnchor, PdfReviewManifest, PdfReviewState, PdfGenerationProgress, PdfGenerationResult, PdfCompilationProgressReporter} from './pdfReviewTypes';

export interface PdfReviewTools {
  compile(input: LatexReviewPdfInput, onProgress?: PdfCompilationProgressReporter, signal?: AbortSignal, onLog?: (text: string) => void): Promise<CompiledReviewPdf>;
  create(pdf: Uint8Array, manifest: PdfReviewManifest, anchors: PdfReviewAnchor[], rightPadding?: Record<number, number>, signal?: AbortSignal): Promise<Uint8Array>;
  read(bytes: Uint8Array): Promise<ImportedPdfReview>;
}
const pdfReviewTools: PdfReviewTools = {
  compile: async (input, onProgress, signal, onLog) =>
    (require('./latexReviewPdf') as typeof import('./latexReviewPdf')).generateLatexReviewPdf(input, onProgress, signal, onLog),
  create: async (pdf, manifest, anchors, rightPadding, signal) => {
    const embedMenuScript = vscode.workspace.getConfiguration('revisionRequest').inspect<boolean>('pdf.embedMenuJavaScript')?.globalValue === true;
    return (require('./portableReviewPdf') as typeof import('./portableReviewPdf')).createPortableReviewPdf(
      pdf, manifest, anchors, rightPadding, signal, embedMenuScript);
  },
  read: async bytes => (require('./portableReviewPdf') as typeof import('./portableReviewPdf')).readPortableReviewPdf(bytes),
};
async function confirmPdfBuild(requestName: string, targetPath: string, replacing: boolean): Promise<boolean> {
  const detail = 'Request: ' + requestName + '\nSource: ' + targetPath + '\n\n' +
    'This runs the proposed LaTeX using local tools. Only continue if you trust the source and proposed changes.' +
    (replacing ? '\n\nThe existing review PDF will be replaced and its saved review decisions discarded.' : '');
  return await vscode.window.showWarningMessage('Build this review PDF?', {modal: true, detail}, 'Build PDF') === 'Build PDF';
}
interface PdfExportRecord {
  manifest: PdfReviewManifest; generation: string;
  /** Kept exclusively in workspace storage for compact exports. */
  originalDecisions?: Decision[];
  exportedHash?: string;
  application?: {decisions: Record<string, Decision>; sourceHash: string; requestHash: string};
}

const VIEW = 'revisionRequest.review';
type Decisions = Record<string, Decision>;
export type DecisionOrigin = 'user' | 'agent';
export interface CompletionBinding {generation: string; revision: string}
type CompletionRecorder = (uri: vscode.Uri, event: 'retained' | 'deleted' | 'failed', binding: CompletionBinding) => Promise<void>;
type ReopenRecorder = (uri: vscode.Uri, binding: CompletionBinding) => Promise<void>;
export function allowAgentDecisions(): boolean {
  // Repository settings and language overrides cannot grant agent permission.
  return vscode.workspace.getConfiguration('revisionRequest').inspect<boolean>('mcp.allowAgentDecisions')?.globalValue === true;
}
function assertDecisionOrigin(origin: DecisionOrigin) {
  if (origin !== 'user' && origin !== 'agent') throw new Error('Invalid decision origin.');
  if (origin === 'agent' && !vscode.workspace.isTrusted) throw new Error('Trust this workspace before using agent decisions.');
  if (origin === 'agent' && !allowAgentDecisions()) throw new Error('Agent decisions are disabled. Enable revisionRequest.mcp.allowAgentDecisions in User settings to allow this action.');
}
export interface CompletionPrompt {
  completionId: string; revision: string; requestName: string; pdfName?: string;
}
type CompletionPdf = {parent: string; stamp: string};
function validGroupChoice(decision: unknown, selection: unknown) {
  if (decision === 'pending') return typeof selection === 'string' && selection.length > 0;
  return (decision === 'accepted' || decision === 'ignored') && Array.isArray(selection) &&
    selection.length >= 2 && selection.length <= 10000 && selection.every(id => typeof id === 'string' && id) &&
    new Set(selection).size === selection.length;
}
interface ReviewTransaction {
  generation: string; baseline: string; newBaseline?: string; oldRequest: string; newRequest: string;
  oldTracking?: TrackedReview; newTracking?: TrackedReview;
}
interface ReviewCommitOptions {
  editedHunkId?: string;
  replaceReviewed?: boolean;
  refreshedOriginal?: {baseline: string; tracking: TrackedReview};
  restructuredTracking?: TrackedReview;
  signal?: AbortSignal;
  beforeWrite?: () => void;
}
class OriginalChangedError extends Error {}
class ResolutionError extends Error {
  readonly originalChanged: boolean;
  constructor(readonly request: RevisionRequest, readonly revision: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.originalChanged = cause instanceof OriginalChangedError;
  }
}
interface ReviewFile {
  path: string; before: string; currentText?: string; reason?: string; issue?: string;
  notebook?: ReturnType<typeof buildNotebookReview>;
  hunks: (ReturnType<typeof computeHunks>[number] & {
    decision: Decision; explanation?: string; tags?: string[]; displayTags?: string[];
    inlineChanges?: InlineChangeLine[]; conflict?: string; undoBlocked?: string;
    proposalRange?: {start: number; end: number};
    entryIndex: number; originalLine: number; operation: 'insert' | 'delete' | 'replace';
    originalLineCount: number; proposedLineCount: number; editedInReview?: true; applyAfter?: string;
  })[];
}
export interface ReviewState {
  type: 'state'; revision: string; rawRevision?: string; title: string; description?: string;
  requestName: string; files: ReviewFile[]; trusted: boolean; busy: boolean; unchangedOpacity: number;
  highlightChangedLines: boolean; showOnlyChangedText: boolean; defaultLayout: 'unified' | 'sideBySide'; error?: string;
  acceptShortcut: 'ctrlEnter' | 'altEnter' | 'tab' | 'shiftTab' | 'none';
  acceptAllScope: 'ask' | 'pending' | 'includeIgnored';
  lastGroup?: {id: string; count: number; decision: 'accepted' | 'ignored'};
  requestIdentity?: string; verified: boolean;
  verificationIssue?: string; verifiedTargetHash?: string; closed?: boolean; pdfReview?: PdfReviewState;
}
const failure = (error: unknown) => error instanceof Error ? error.message : String(error);
const keyFor = (file: string, hunk: string) => file + ':' + hunk;
// VS Code normalizes a JSON document's physical line endings in its text model.
// Escaped newlines inside before/after remain untouched by this comparison.
const requestModelText = (text: string) => text.replace(/\r\n|\r/g, '\n');
const inside = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
};
function resetReviewedChoices(tracking: TrackedReview, decisions: Record<string, Decision>): TrackedReview {
  const resets: Record<string, Decision> = {};
  for (const entry of tracking.entries) if (entry.decision !== 'pending' &&
      decisions[entry.hunk.id] !== undefined && decisions[entry.hunk.id] !== entry.decision) resets[entry.hunk.id] = 'pending';
  return Object.keys(resets).length ? transitionTrackedReview(tracking, resets) : tracking;
}
function decode(bytes: Uint8Array): string {
  try {
    const value = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
    if (value.includes('\0')) throw new Error('binary');
    return value;
  } catch { throw new Error('Only UTF-8 text files are supported.'); }
}

const MAX_REVIEW_PDF_BYTES = 50 * 1024 * 1024;
const pdfStamp = (stat: BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(':');
function checkPdfFile(stat: BigIntStats, purpose: 'review' | 'delete' = 'review') {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) throw new Error('The companion PDF must be a regular, unlinked file.');
  // Deletion only compares metadata and never loads the PDF into memory.
  if (purpose === 'review' && stat.size > BigInt(MAX_REVIEW_PDF_BYTES)) throw new Error('The review PDF exceeds the 50 MiB size limit.');
}
async function readBoundedPdf(filename: string, expected?: BigIntStats): Promise<Buffer> {
  const before = expected ?? await fs.lstat(filename, {bigint: true});
  checkPdfFile(before);
  // Never follow a substituted symlink, allocate from a growing file, or trust
  // metadata from a different inode than the one whose bytes were imported.
  const handle = await fs.open(filename, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat({bigint: true}); checkPdfFile(opened);
    if (pdfStamp(opened) !== pdfStamp(before)) throw new Error('The companion PDF changed while opening. Import it again.');
    const buffer = Buffer.alloc(Number(opened.size) + 1); let used = 0;
    while (used < buffer.length) {
      const {bytesRead} = await handle.read(buffer, used, buffer.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    const after = await handle.stat({bigint: true}), current = await fs.lstat(filename, {bigint: true});
    checkPdfFile(after); checkPdfFile(current);
    if (used !== Number(opened.size) || pdfStamp(after) !== pdfStamp(opened) || pdfStamp(current) !== pdfStamp(opened)) {
      throw new Error('The companion PDF changed while reading. Import it again.');
    }
    return buffer.subarray(0, used);
  } finally {await handle.close();}
}

export class ReviewService implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly completed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidDeleteRequest = this.completed.event;
  private readonly pdfProgress = new vscode.EventEmitter<{uri: vscode.Uri; progress: PdfGenerationProgress | null; buildId?: string}>();
  readonly onDidChangePdfGeneration = this.pdfProgress.event;
  private readonly pdfFinished = new vscode.EventEmitter<{uri: vscode.Uri; buildId: string} & PdfGenerationResult>();
  readonly onDidFinishPdfGeneration = this.pdfFinished.event;
  private readonly pdfGenerations = new Map<string, {controller: AbortController; progress: PdfGenerationProgress}>();
  isPdfGenerationActive(): boolean { return this.pdfGenerations.size > 0; }
  getPdfGenerationProgress(uri: vscode.Uri): PdfGenerationProgress | undefined {
    const progress = this.pdfGenerations.get(uri.toString())?.progress;
    return progress ? {...progress} : undefined;
  }
  private queue: Promise<unknown> = Promise.resolve();
  private readonly trackingQueues = new Map<string, Promise<unknown>>();
  private readonly completionPrompts = new Map<string, CompletionPrompt & {pdf?: CompletionPdf}>();
  private readonly lastGroups = new Map<string, CompletionBinding & {id: string; decision: 'accepted' | 'ignored'; hunkIds: string[]}>();
  private readonly attemptedPreparation = new Map<string, string>();
  // Cache pure parsing/resolution only. Every action still rereads and checks both files.
  private readonly parsedRequests: {text: string; request: RevisionRequest}[] = [];
  private readonly resolvedRequests: {request: RevisionRequest; baseline: string; review: ReturnType<typeof resolveRequest>}[] = [];
  private readonly texInlineCache: TexInlineCache = new Map();
  private readonly pdfImports = new Map<string, {stamp: string; review: ImportedPdfReview}>();
  busy = false;
  private flushPdfReview: (uri: vscode.Uri) => Promise<void> = async () => {};
  setPdfReviewFlush(flush: (uri: vscode.Uri) => Promise<void>) {this.flushPdfReview = flush;}
  private revealPdfChange?: ReviewPdfEditor['revealChange'];
  setPdfReviewReveal(reveal: ReviewPdfEditor['revealChange']) {this.revealPdfChange = reveal;}
  private completionRecorder?: CompletionRecorder;
  private reopenRecorder?: ReopenRecorder;
  setCompletionRecorder(recorder: CompletionRecorder, onReopen?: ReopenRecorder) {
    this.completionRecorder = recorder;
    this.reopenRecorder = onReopen;
  }
  private navigation = 0;
  private readonly sourcePdfs: SourcePdfViewer;
  private readonly watchedTargets = new Set<string>();
  private readonly dirtyAliasCandidates = new WeakSet<vscode.TextDocument>();
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly writeRequest: (uri: vscode.Uri, bytes: Uint8Array) => Thenable<void> = (uri, bytes) => vscode.workspace.fs.writeFile(uri, bytes),
    private readonly pdfTools: PdfReviewTools = pdfReviewTools,
    private readonly confirmBuild: typeof confirmPdfBuild = confirmPdfBuild,
  ) {
    this.sourcePdfs = new SourcePdfViewer(context.extensionUri, async (file, stat) => {
      const bytes = await readBoundedPdf(file, stat);
      await (require('./portableReviewPdf') as typeof import('./portableReviewPdf')).checkSourcePdf(bytes);
      return bytes;
    });
  }
  dispose() {
    this.navigation++;
    this.sourcePdfs.dispose();
    for (const job of this.pdfGenerations.values()) if (job.progress.cancellable) job.controller.abort();
    this.texInlineCache.clear(); this.pdfImports.clear(); this.pdfGenerations.clear(); this.lastGroups.clear();
    this.parsedRequests.length = 0; this.resolvedRequests.length = 0;
    this.emitter.dispose(); this.completed.dispose(); this.pdfProgress.dispose(); this.pdfFinished.dispose();
  }
  changed(retryPreparation = false) { if (retryPreparation || !this.busy) this.attemptedPreparation.clear(); this.emitter.fire(); }
  isTarget(uri: vscode.Uri) { return this.watchedTargets.has(uri.toString()); }
  async shouldRefreshAlias(document: vscode.TextDocument, savedOrClosed = false) {
    const uri = document.uri;
    if (uri.scheme !== 'file' || !this.watchedTargets.size) return false;
    if (savedOrClosed) {
      // The document may already have been dirty when this extension activated.
      this.dirtyAliasCandidates.delete(document);
    } else if (document.isDirty) {
      if (this.dirtyAliasCandidates.has(document)) return false;
      this.dirtyAliasCandidates.add(document);
    } else if (!this.dirtyAliasCandidates.delete(document)) return false;
    const real = await fs.realpath(uri.fsPath).catch(() => undefined);
    return real !== undefined && this.isTarget(vscode.Uri.file(real));
  }
  private storageKey(uri: vscode.Uri) {
    return 'review.' + createHash('sha256').update(uri.toString()).digest('hex');
  }
  private parseReviewRequest(text: string): RevisionRequest {
    const cached = this.parsedRequests.find(item => item.text === text);
    if (cached) return cached.request;
    const request = parseSavedRequestDocument(text);
    this.parsedRequests.unshift({text, request});
    this.parsedRequests.length = Math.min(2, this.parsedRequests.length);
    return request;
  }
  private resolveReview(request: RevisionRequest, current: string, baseline?: string) {
    // Current text was decoded strictly from disk, but its size must still be
    // checked on cache hits just as resolveRequest checks it on cache misses.
    if (Buffer.byteLength(current, 'utf8') > 5 * 1024 * 1024) throw new Error('Current original exceeds the text size limit.');
    const cached = baseline === undefined ? undefined : this.resolvedRequests.find(item => item.request === request && item.baseline === baseline);
    if (cached) return cached.review;
    const review = resolveRequest(request, current, baseline);
    this.resolvedRequests.unshift({request, baseline: review.baseline, review});
    this.resolvedRequests.length = Math.min(2, this.resolvedRequests.length);
    return review;
  }
  private async readRequest(uri: vscode.Uri) {
    if (uri.scheme !== 'file' || path.extname(uri.fsPath).toLowerCase() !== '.rr') {
      throw new Error('Open a local .rr request inside a workspace folder.');
    }
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder || folder.uri.scheme !== 'file') throw new Error('Open the local workspace containing this request first.');
    const [root, realRequest] = await Promise.all([fs.realpath(folder.uri.fsPath), fs.realpath(uri.fsPath)]);
    if (!inside(root, realRequest) || path.relative(root, realRequest).split(path.sep).some(part => part.toLowerCase() === '.git')) {
      throw new Error('The request must resolve inside its workspace and outside Git metadata.');
    }
    const requestStat = await fs.stat(realRequest);
    if (requestStat.nlink !== 1) throw new Error('The request must not have hard links; review an independent .rr file.');
    if (!requestStat.isFile() || requestStat.size > 20 * 1024 * 1024) throw new Error('The request must be a regular .rr file within the 20 MiB limit.');
    const document = await vscode.workspace.openTextDocument(uri);
    if (document.isDirty) throw new Error('Save the .rr request before reviewing its proposals.');
    // Bind decisions to the saved JSON, not the editor's normalized text model.
    const savedText = decode(await vscode.workspace.fs.readFile(uri));
    if (await findDirtyFile(uri.fsPath)) throw new Error('Save the .rr request before reviewing its proposals.');
    const text = savedText.replace(/^\uFEFF/, '');
    const fingerprint = requestFingerprint(text);
    if (!this.requestMatchesSaved(document, text, fingerprint)) {
      throw new Error('The request changed while loading. Review its refreshed contents before deciding.');
    }
    let request: RevisionRequest;
    try { request = this.parseReviewRequest(text); }
    catch (error) {
      if (error instanceof SyntaxError || failure(error).startsWith('Invalid .rr JSON:')) {
        throw new Error('JSON syntax error in "' + path.basename(uri.fsPath) + '".');
      }
      throw error;
    }
    const targetPath = request.path;
    const expectedName = path.basename(targetPath) + '.rr';
    if (path.basename(uri.fsPath) !== expectedName) {
      throw new Error('The request filename does not match "' + path.basename(targetPath) + '".');
    }
    const generation = requestStat.dev + ':' + requestStat.ino + ':' + requestStat.birthtimeMs;
    return {document, request, fingerprint, savedText, realRequest, generation, requestStat};
  }
  // Keep the persisted namespace stable so retained requests preserve their baselines.
  private reviewPrefix(uri: vscode.Uri) { return this.storageKey(uri) + '.v2.'; }
  private journalKey(uri: vscode.Uri) { return this.reviewPrefix(uri) + 'transaction'; }
  private baselineKey(uri: vscode.Uri, generation: string, identity: string) {
    return this.reviewPrefix(uri) + 'baseline.' + requestFingerprint(generation) + '.' + identity;
  }
  private trackingKey(uri: vscode.Uri, generation: string, identity: string) {
    return this.reviewPrefix(uri) + 'source.' + requestFingerprint(generation) + '.' + identity;
  }
  private withTracking<T>(uri: vscode.Uri, action: () => Promise<T>): Promise<T> {
    const key = uri.toString(), previous = this.trackingQueues.get(key) ?? Promise.resolve();
    const task = previous.then(action, action);
    this.trackingQueues.set(key, task);
    void task.finally(() => { if (this.trackingQueues.get(key) === task) this.trackingQueues.delete(key); }).catch(() => undefined);
    return task;
  }
  private trackedRevision(rawRevision: string, tracking?: TrackedReview) {
    return tracking ? requestFingerprint(rawRevision + '\n' + JSON.stringify(tracking)) : rawRevision;
  }
  private gitOriginalKey(uri: vscode.Uri, generation: string) {
    return this.reviewPrefix(uri) + 'git-original.' + requestFingerprint(generation);
  }
  /** Remember the creation baseline locally; the portable .rr format stays unchanged. */
  async rememberGitOriginal(uri: vscode.Uri, selected: GitOriginal): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before recording a Git original.');
    const raw = await this.readRequest(uri);
    const folder = vscode.workspace.getWorkspaceFolder(uri)!;
    const target = await this.targetUri(uri, {path: raw.request.path, before: '', after: ''});
    const selection = await validateGitOriginalTarget(folder.uri.fsPath, target.fsPath, selected);
    const baseline = requestModelText(await readGitOriginal(selection));
    if (raw.request.request.some(entry => entry.status !== 'pending')) throw new Error('A new Git request must contain only pending changes.');
    resolveRequest(raw.request, '', baseline);
    await this.assertRawRequest(uri, raw);
    if (!vscode.workspace.isTrusted) throw new Error('The selected workspace is no longer trusted.');
    // Discard a speculative live-file snapshot read before the Git origin was registered.
    await this.context.workspaceState.update(this.trackingKey(uri, raw.generation, proposalIdentity(raw.request)), undefined);
    await this.context.workspaceState.update(this.gitOriginalKey(uri, raw.generation), {
      path: raw.request.path, hash: requestFingerprint(baseline), commit: selection.commit
    });
  }
  private load(uri: vscode.Uri, raw?: Awaited<ReturnType<ReviewService['readRequest']>>) {
    return this.withTracking(uri, () => this.loadReview(uri, raw));
  }
  private async loadReview(uri: vscode.Uri, raw?: Awaited<ReturnType<ReviewService['readRequest']>>, persist = true) {
    for (let attempt = 0; ; attempt++) {
      try { return await this.loadReviewSnapshot(uri, attempt === 0 ? raw : undefined, persist); }
      catch (error) {
        if (attempt >= 2 || !(error instanceof ResolutionError) || !error.originalChanged) throw error;
      }
    }
  }
  private async loadReviewSnapshot(uri: vscode.Uri, prepared?: Awaited<ReturnType<ReviewService['readRequest']>>, persist = true) {
    // Reuse only the caller's initial read. Both files are rechecked below.
    const raw = prepared ?? await this.readRequest(uri);
    const request = raw.request;
    try {
      if (this.context.workspaceState.get(this.journalKey(uri))) throw new Error('A review action needs to finish before the source can be refreshed.');
      const identity = proposalIdentity(request);
      const key = this.baselineKey(uri, raw.generation, identity);
      const sourceKey = this.trackingKey(uri, raw.generation, identity);
      if (persist && vscode.workspace.isTrusted) await selectReviewHistory(this.context, this.reviewPrefix(uri), key, sourceKey);
      const gitOriginal = this.context.workspaceState.get<{path: string; hash: string; commit: string}>(this.gitOriginalKey(uri, raw.generation));
      let cached = persist ? this.context.workspaceState.get<string>(key)
        : await readReviewValue<string>(this.context, this.reviewPrefix(uri), key);
      if (gitOriginal && cached !== undefined && requestFingerprint(requestModelText(cached)) !== gitOriginal.hash) cached = undefined;
      const target = await this.targetUri(uri, {path: request.path, before: '', after: ''});
      const current = decode(await vscode.workspace.fs.readFile(target));
      const review = this.resolveReview(request, current, cached);
      if (gitOriginal && (gitOriginal.path !== request.path || requestFingerprint(requestModelText(review.baseline)) !== gitOriginal.hash)) {
        throw new Error('This request uses Git commit ' + gitOriginal.commit.slice(0, 8) +
          ' as its original. Review it in a workspace whose target matches that version.');
      }
      const savedTracking = persist ? this.context.workspaceState.get<TrackedReview>(sourceKey)
        : await readReviewValue<TrackedReview>(this.context, this.reviewPrefix(uri), sourceKey);
      let tracking: TrackedReview | undefined;
      let trackingChanged = false;
      const dirty = await findDirtyFile(target.fsPath);
      if (savedTracking !== undefined) {
        tracking = validateTrackedReview(savedTracking);
        const originalHunks = new Map(review.hunks.map(hunk => [hunk.id, hunk]));
        if (tracking.path !== request.path || tracking.entries.length !== review.hunks.length || tracking.entries.some(entry => {
          const hunk = originalHunks.get(entry.hunk.id);
          return !hunk || hunk.before !== entry.hunk.before || hunk.after !== entry.hunk.after ||
            hunk.start !== entry.hunk.start || hunk.end !== entry.hunk.end || hunk.index !== entry.hunk.index ||
            hunk.oldStart !== entry.hunk.oldStart || hunk.oldLines !== entry.hunk.oldLines || hunk.newLines !== entry.hunk.newLines ||
            review.decisions[hunk.id] !== entry.decision;
        })) throw new Error('The stored request statuses or proposals do not match this review. Create a fresh request.');
        if (!dirty && tracking.text !== current) {
          tracking = rebaseTrackedReview(tracking, current);
          trackingChanged = true;
        }
      } else if (current === review.expectedTarget) {
        // Track the verified saved file even with an unsaved editor buffer. Writes
        // still require a clean buffer; its later save can then be safely rebased.
        tracking = createTrackedReview(review.file, review.decisions);
        trackingChanged = true;
      } else if (!dirty && cached !== undefined && !gitOriginal && request.request.every(entry => entry.status === 'pending')) {
        // Recover older local baseline-only reviews. A bare baseline cannot prove
        // accepted/ignored decisions, and imported/Git mismatches stay unverified.
        tracking = rebaseTrackedReview(createTrackedReview(review.file, review.decisions), current);
        trackingChanged = true;
      }
      await this.assertRawRequest(uri, raw);
      if (decode(await vscode.workspace.fs.readFile(target)) !== current) throw new OriginalChangedError('The original keeps changing while refreshing this review. Try again after saving.');
      if (persist && cached === undefined) await this.context.workspaceState.update(key, review.baseline);
      if (persist && tracking && trackingChanged) await this.context.workspaceState.update(sourceKey, tracking);
      const decisions: Decisions = {};
      for (const [hunk, decision] of Object.entries(review.decisions)) decisions[keyFor(request.path, hunk)] = decision;
      return {...raw, revision: this.trackedRevision(raw.fingerprint, tracking), tracking,
        request: {title: path.basename(request.path), files: [review.file]}, decisions,
        resolved: {request, review, identity}};
    } catch (error) { throw new ResolutionError(request, raw.fingerprint, error); }
  }
  private async waitForRequestModel(document: vscode.TextDocument, savedText: string) {
    const deadline = Date.now() + 1500;
    while (!document.isClosed && !document.isDirty &&
        requestModelText(document.getText()) !== requestModelText(savedText.replace(/^\uFEFF/, '')) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  private async assertRawRequest(uri: vscode.Uri, raw: Omit<Awaited<ReturnType<ReviewService['readRequest']>>, 'request'>) {
    const latest = await this.readRequest(uri);
    if (latest.savedText !== raw.savedText || latest.generation !== raw.generation || latest.realRequest !== raw.realRequest) {
      throw new Error('The request changed while preparing this action. Review it again.');
    }
  }
  private async writeRawRequest(uri: vscode.Uri, raw: Omit<Awaited<ReturnType<ReviewService['readRequest']>>, 'request'>, text: string,
    beforeWrite?: () => void) {
    await this.assertRawRequest(uri, raw);
    beforeWrite?.();
    try { await this.writeRequest(vscode.Uri.file(raw.realRequest), Buffer.from(text, 'utf8')); }
    catch (error) {
      // A provider may commit bytes and then reject before VS Code's clean model
      // catches up. Let that model observe the saved bytes before journal recovery
      // compares it; never revert or replace a dirty editor.
      const saved = await vscode.workspace.fs.readFile(uri).then(bytes => decode(bytes), () => undefined);
      if (saved === text) await this.waitForRequestModel(raw.document, text);
      throw error;
    }
    await this.waitForRequestModel(raw.document, text);
    if (decode(await vscode.workspace.fs.readFile(uri)) !== text) throw new Error('The request changed while saving. Review it again.');
  }
  private projection(text: string, baseline: string) {
    const request = this.parseReviewRequest(text);
    return {request, review: this.resolveReview(request, '', baseline)};
  }
  private recoverReview(uri: vscode.Uri): Promise<'old' | 'new' | undefined> {
    return this.withTracking(uri, () => this.recoverReviewUnlocked(uri));
  }
  private async recoverReviewUnlocked(uri: vscode.Uri): Promise<'old' | 'new' | undefined> {
    const journal = this.context.workspaceState.get<ReviewTransaction>(this.journalKey(uri));
    if (!journal) return;
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before recovering an interrupted review.');
    const raw = await this.readRequest(uri);
    if (raw.generation !== journal.generation || (raw.savedText !== journal.oldRequest && raw.savedText !== journal.newRequest)) {
      throw new Error('An interrupted review conflicts with newer request contents. The files were kept unchanged.');
    }
    const old = this.projection(journal.oldRequest, journal.baseline);
    const next = this.projection(journal.newRequest, journal.newBaseline ?? journal.baseline);
    if (old.request.path !== next.request.path) throw new Error('The interrupted request has inconsistent targets.');
    const target = await this.targetUri(uri, old.review.file);
    if (await findDirtyFile(target.fsPath)) throw new Error('Save or undo unsaved original edits before recovering this review.');
    const current = decode(await vscode.workspace.fs.readFile(target));
    const oldTracking = journal.oldTracking && validateTrackedReview(journal.oldTracking);
    const newTracking = journal.newTracking && validateTrackedReview(journal.newTracking);
    const matchesOld = current === (oldTracking?.text ?? old.review.expectedTarget);
    const matchesNew = current === (newTracking?.text ?? next.review.expectedTarget);
    if (!matchesOld && !matchesNew) throw new Error('An interrupted review conflicts with newer original contents. The files were kept unchanged.');
    // Recovery only reconciles metadata with the saved source; it NEVER writes the original.
    const outcome = matchesNew && (!matchesOld || raw.savedText === journal.newRequest) ? 'new' : 'old';
    const chosen = outcome === 'new' ? next : old;
    const text = outcome === 'new' ? journal.newRequest : journal.oldRequest;
    const tracking = outcome === 'new' ? newTracking : oldTracking;
    if (text !== raw.savedText) {
      await this.assertRawRequest(uri, raw);
      if (decode(await vscode.workspace.fs.readFile(target)) !== current || await findDirtyFile(target.fsPath)) throw new Error('The original changed during recovery.');
      await this.writeRawRequest(uri, raw, text);
    }
    if (decode(await vscode.workspace.fs.readFile(target)) !== (tracking?.text ?? chosen.review.expectedTarget) || await findDirtyFile(target.fsPath)) {
      throw new Error('The original changed during recovery.');
    }
    await this.finishJournal(uri, journal, chosen.review.identity, tracking, outcome);
    return outcome;
  }
  private async finishJournal(uri: vscode.Uri, journal: ReviewTransaction, identity: string, tracking: TrackedReview | undefined, outcome: 'new' | 'old') {
    const baseline = outcome === 'new' ? journal.newBaseline ?? journal.baseline : journal.baseline;
    const key = this.baselineKey(uri, journal.generation, identity);
    if (this.context.workspaceState.get<string>(key) !== baseline) await this.context.workspaceState.update(key, baseline);
    if (tracking) await this.context.workspaceState.update(this.trackingKey(uri, journal.generation, identity), tracking);
    // Clean makes the verified saved text the new original. A changed baseline
    // no longer belongs to the Git commit used to create the old request.
    if (outcome === 'new' && journal.newBaseline !== undefined) {
      const pin = this.gitOriginalKey(uri, journal.generation);
      if (this.context.workspaceState.get(pin)) await this.context.workspaceState.update(pin, undefined);
    }
    await this.context.workspaceState.update(this.journalKey(uri), undefined);
  }
  private async prepareReview(uri: vscode.Uri, fillTime = true) {
    await this.recoverReview(uri);
    if (!fillTime) return;
    const raw = await this.readRequest(uri);
    if (raw.request.time !== undefined || !vscode.workspace.isTrusted) return raw;
    const created = raw.requestStat.birthtimeMs > 0 && Number.isFinite(raw.requestStat.birthtimeMs) ? raw.requestStat.birthtimeMs
      : Number.isFinite(raw.requestStat.mtimeMs) ? raw.requestStat.mtimeMs : Date.now();
    const text = ensureRequestTime(raw.savedText, new Date(created).toISOString());
    if (text !== raw.savedText) await this.writeRawRequest(uri, raw, text);
  }
  private commitReview(uri: vscode.Uri, loaded: Awaited<ReturnType<ReviewService['load']>>, text: string, origin: DecisionOrigin | 'amendment',
    {editedHunkId, replaceReviewed, refreshedOriginal, restructuredTracking, signal, beforeWrite}: ReviewCommitOptions = {}) {
    return this.withTracking(uri, async () => {
      signal?.throwIfAborted();
      const baseline = loaded.resolved.review.baseline;
      const nextBaseline = refreshedOriginal?.baseline ?? baseline;
      const next = this.projection(text, nextBaseline);
      if (next.request.path !== loaded.resolved.request.path) throw new Error('A review cannot change its target path.');
      const target = await (async () => {
        for (let attempt = 0; ; attempt++) {
          try { return await this.inspectTarget(uri, loaded.request.files[0]!, loaded.decisions, loaded.tracking); }
          catch (error) {
            // Only source-only races before any transaction can be replanned.
            // PDF imports and coordinate-based refresh/split plans must be reviewed again.
            if (origin !== 'user' || !(error instanceof OriginalChangedError) || attempt >= 2 || replaceReviewed || refreshedOriginal || restructuredTracking) throw error;
            const latest = await this.loadReview(uri); // Already inside the tracking queue.
            if (latest.savedText !== loaded.savedText || latest.generation !== loaded.generation || latest.realRequest !== loaded.realRequest) {
              throw new Error('The request changed while preparing this action. Review it again.');
            }
            loaded = latest;
          }
        }
      })();
      signal?.throwIfAborted();
      await this.assertRawRequest(uri, loaded);
      const oldTracking = loaded.tracking ?? createTrackedReview(loaded.resolved.review.file, loaded.resolved.review.decisions);
      const oldEntries = loaded.resolved.review.entryIndexByHunkId;
      const removedIndex = editedHunkId && next.request.request.length < loaded.resolved.request.request.length ? oldEntries[editedHunkId] : undefined;
      const oldByIndex = new Map(Object.entries(oldEntries).map(([id, index]) => [index, id]));
      const mappings: Record<string, string> = {};
      for (const hunk of next.review.hunks) {
        const index = next.review.entryIndexByHunkId[hunk.id]!;
        const prior = oldByIndex.get(removedIndex !== undefined && index >= removedIndex ? index + 1 : index);
        if (prior) mappings[hunk.id] = prior;
      }
      const restructured = restructuredTracking && validateTrackedReview(restructuredTracking);
      if (restructured && (refreshedOriginal || replaceReviewed || restructured.path !== next.request.path || restructured.text !== target.expected)) {
        throw new Error('The original changed while preparing the review. Nothing was applied.');
      }
      const decisionBase = restructured ?? (replaceReviewed ? resetReviewedChoices(oldTracking, next.review.decisions) : oldTracking);
      const newTracking = refreshedOriginal?.tracking ?? reconfigureTrackedReview(decisionBase, next.review.file, next.review.decisions, restructured ? {} : mappings);
      if (refreshedOriginal && newTracking.text !== target.expected) throw new Error('The original changed while preparing this refresh. Try again.');
      if (origin === 'amendment' && (!restructured || newTracking.text !== target.expected)) {
        throw new Error('Amending a proposal must preserve the current original.');
      }
      // Every review pathway (including raw hunk actions and edits) must leave
      // a complete notebook, before a journal or source write can take place.
      if (isNotebookPath(next.request.path)) validateNotebookText(newTracking.text);
      const journal: ReviewTransaction = {generation: loaded.generation, baseline,
        ...(nextBaseline === baseline ? {} : {newBaseline: nextBaseline}),
        oldRequest: loaded.savedText, newRequest: text, oldTracking, newTracking};
      signal?.throwIfAborted();
      await this.context.workspaceState.update(this.journalKey(uri), journal);
      let writesStarted = false;
      // Before the first write the caller may still cancel. Once a write starts
      // the source and JSON must be reconciled even if the connection is lost.
      const beginWrites = () => {
        signal?.throwIfAborted();
        if (origin !== 'amendment') assertDecisionOrigin(origin);
        if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before applying changes.');
        beforeWrite?.();
        writesStarted = true;
      };
      try {
        signal?.throwIfAborted();
        await this.assertRawRequest(uri, loaded);
        if (decode(await vscode.workspace.fs.readFile(target.uri)) !== target.expected || await findDirtyFile(target.uri.fsPath)) throw new Error('The original changed while preparing this action. Nothing was applied.');
        if (newTracking.text !== target.expected) {
          beginWrites();
          await vscode.workspace.fs.writeFile(target.uri, Buffer.from(newTracking.text, 'utf8'));
          if (decode(await vscode.workspace.fs.readFile(target.uri)) !== newTracking.text) throw new Error('The original changed while applying this action.');
        }
        if (text !== loaded.savedText) await this.writeRawRequest(uri, loaded, text, writesStarted ? undefined : beginWrites);
        if (decode(await vscode.workspace.fs.readFile(target.uri)) !== newTracking.text || await findDirtyFile(target.uri.fsPath)) throw new Error('The original changed while saving the review status.');
        await this.finishJournal(uri, journal, next.review.identity, newTracking, 'new');
      } catch (error) {
        if (!writesStarted) {
          // A late source edit can invalidate a prepared transaction. If nothing
          // was written, drop only our own journal so the next view can rebase.
          try {
            await this.assertRawRequest(uri, loaded);
            if (JSON.stringify(this.context.workspaceState.get(this.journalKey(uri))) === JSON.stringify(journal)) {
              await this.context.workspaceState.update(this.journalKey(uri), undefined);
            }
          } catch { /* Preserve recovery evidence when the request also changed. */ }
          throw error;
        }
        const outcome = await this.recoverReviewUnlocked(uri).catch(() => undefined);
        if (outcome !== 'new') throw error;
      }
      this.lastGroups.delete(uri.toString());
      if (this.reopenRecorder && next.request.request.some(entry => entry.status === 'pending') &&
          loaded.resolved.request.request.every(entry => entry.status !== 'pending')) {
        try { await this.reopenRecorder(uri, loaded); }
        catch (error) {
          void vscode.window.showWarningMessage('Review reopened. Its previous completion record could not be cleared: ' + failure(error));
        }
      }
      // Pending status-only transactions have already verified the source and
      // request after both writes. The panel refresh takes a fresh snapshot.
      // Completion, review restructuring and imports require the full reread.
      if (origin === 'user' && !replaceReviewed && !refreshedOriginal && !restructuredTracking &&
          !editedHunkId && next.review.identity === loaded.resolved.identity &&
          next.request.request.some(entry => entry.status === 'pending')) {
        return {revision: this.trackedRevision(requestFingerprint(text.replace(/^\uFEFF/, '')), newTracking)};
      }
      const snapshot = await this.loadReview(uri);
      return {revision: snapshot.revision, snapshot};
    });
  }

  private pdfExportKey(uri: vscode.Uri) { return this.reviewPrefix(uri) + 'pdf-export'; }
  private pdfFileKey(filename: string) { return process.platform === 'win32' ? path.resolve(filename).toLowerCase() : path.resolve(filename); }
  // A delayed watcher event must not discard a newer explicit import.
  // getState and Apply compare metadata before using the cached snapshot.
  pdfChanged(_uri: vscode.Uri) { this.changed(); }
  private async companionPdfInfo(uri: vscode.Uri, purpose: 'review' | 'delete' = 'review'): Promise<{filename: string; parent: string; stat?: BigIntStats; stamp?: string}> {
    const filename = uri.fsPath + '.pdf';
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (uri.scheme !== 'file' || !folder || folder.uri.scheme !== 'file') throw new Error('PDF review requires a local workspace.');
    const root = await fs.realpath(folder.uri.fsPath), parent = await fs.realpath(path.dirname(filename));
    if (!inside(root, parent) || path.relative(root, parent).split(path.sep).some(part => part.toLowerCase() === '.git')) {
      throw new Error('The companion PDF must stay inside this workspace.');
    }
    let stat;
    try { stat = await fs.lstat(filename, {bigint: true}); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') {this.pdfImports.delete(this.pdfFileKey(filename)); return {filename, parent};} throw error; }
    checkPdfFile(stat, purpose);
    return {filename, parent, stat, stamp: pdfStamp(stat)};
  }
  private async companionPdf(uri: vscode.Uri): Promise<{filename: string; bytes?: Buffer; hash?: string; stamp?: string}> {
    const {filename, parent, stat, stamp} = await this.companionPdfInfo(uri);
    if (!stat) return {filename};
    const bytes = await readBoundedPdf(filename, stat);
    if (await fs.realpath(path.dirname(filename)) !== parent) throw new Error('The companion PDF location changed while reading. Import it again.');
    return {filename, bytes, stamp, hash: createHash('sha256').update(bytes).digest('hex')};
  }
  private async pdfReview(uri: vscode.Uri, loaded?: Awaited<ReturnType<ReviewService['load']>>, force = false) {
    const state: PdfReviewState = {supported: /\.(?:tex|ltx|latex)\.rr$/i.test(uri.fsPath),
      available: false, filename: path.basename(uri.fsPath) + '.pdf'};
    let imported: ImportedPdfReview | undefined, record: PdfExportRecord | undefined, stamp: string | undefined;
    const key = this.pdfFileKey(uri.fsPath + '.pdf');
    state.imported = false; state.canApply = false;
    try {
      const info = await this.companionPdfInfo(uri);
      state.available = info.stat !== undefined;
      if (!info.stat) return {state};
      stamp = info.stamp;
      if (force) {
        const companion = await this.companionPdf(uri);
        if (!companion.bytes || !companion.hash || companion.stamp !== stamp) throw new Error('The PDF changed while opening. Import it again.');
        imported = await this.pdfTools.read(companion.bytes);
        if (imported.pdfHash !== companion.hash || (await this.companionPdfInfo(uri)).stamp !== stamp) {
          throw new Error('The PDF changed while its review data was read. Import it again.');
        }
      } else {
        const snapshot = this.pdfImports.get(key);
        if (!snapshot || snapshot.stamp !== stamp) {
          this.pdfImports.delete(key);
          return {state};
        }
        imported = snapshot.review;
      }
      state.imported = true;
      state.pdfHash = imported.pdfHash;
      state.pending = Object.values(imported.decisions).filter(value => value === 'pending').length;
      state.accepted = Object.values(imported.decisions).filter(value => value === 'accepted').length;
      state.ignored = Object.values(imported.decisions).filter(value => value === 'ignored').length;
      record = this.context.workspaceState.get<PdfExportRecord>(this.pdfExportKey(uri));
      if (!record || JSON.stringify(record.manifest) !== JSON.stringify(imported.manifest)) {
        throw new Error('This PDF does not match a review exported from this request. Keep the original .rr and generate a new review PDF.');
      }
      if (!loaded) throw new Error('The request and original must be verified before importing PDF decisions.');
      if (loaded.generation !== record.generation || loaded.resolved.identity !== record.manifest.proposalIdentity) {
        throw new Error('The request changed since this PDF was generated. Generate a new review PDF.');
      }
      const target = await this.inspectTarget(uri, loaded.request.files[0]!, loaded.decisions, loaded.tracking);
      const sourceHash = requestFingerprint(target.current);
      const application = record.application;
      const sameDecisions = (a: Record<string, Decision>, b: Record<string, Decision>) =>
        Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(id => a[id] === b[id]);
      const ids = record.manifest.entries.map(entry => entry.id);
      if (!ids.length || Object.keys(imported.decisions).length !== ids.length || ids.some(id =>
          !['pending', 'accepted', 'ignored'].includes(imported!.decisions[id]!))) {
        throw new Error('The PDF review decisions are incomplete or invalid.');
      }
      if (application) {
        if (application.requestHash !== loaded.fingerprint || application.sourceHash !== sourceHash) {
          throw new Error('The original or local review decisions changed since the PDF review was applied. Keep those edits and generate a new review PDF.');
        }
        state.applied = sameDecisions(application.decisions, imported.decisions);
        state.canApply = !state.applied && vscode.workspace.isTrusted;
        return {state, imported, record, stamp};
      }
      const originalDecisions = record.manifest.formatVersion === 2 ? record.originalDecisions
        : record.manifest.request.request.map(entry => entry.status);
      if (sourceHash !== record.manifest.sourceHash || originalDecisions?.length !== loaded.resolved.request.request.length ||
          loaded.resolved.request.request.some((entry, index) => entry.status !== originalDecisions[index])) {
        throw new Error('The original or local review decisions changed since this PDF was generated. Generate a new review PDF.');
      }
      if (loaded.tracking?.entries.some(entry => entry.decision === 'pending' && entry.conflict)) {
        throw new Error('Resolve pending source conflicts before using PDF review.');
      }
      state.applied = false;
      state.canApply = vscode.workspace.isTrusted;
    } catch (error) { this.pdfImports.delete(key); state.imported = false; state.error = failure(error); state.canApply = false; }
    return {state, imported, record, stamp};
  }
  // Cancellation must bypass runExclusive: the running build already owns the queue.
  cancelReviewPdf(uri: vscode.Uri, buildId: string): boolean {
    const job = this.pdfGenerations.get(uri.toString());
    if (!job || job.progress.buildId !== buildId || !job.progress.cancellable) return false;
    job.progress = {...job.progress, stage: 'cancelling', cancellable: false, message: 'Stopping the PDF build…'};
    job.controller.abort(new Error('PDF build cancelled.'));
    this.pdfProgress.fire({uri, progress: {...job.progress}});
    return true;
  }
  async generateReviewPdf(uri: vscode.Uri, revision: string, buildId: string = randomUUID(), automation?: AutomaticPdfBuild) {
    const key = uri.toString(), startedAt = Date.now();
    const running = this.getPdfGenerationProgress(uri);
    if (running) {
      // Reconnect a duplicate click to the same job, never queue a second export.
      this.pdfProgress.fire({uri, progress: running});
      return;
    }
    const controller = new AbortController(), {signal} = controller;
    // Retain diagnostics only for this build. Discard older output first, so
    // a noisy tool cannot push the actual failure out of the displayed log.
    const maxLog = 64 * 1024;
    let log = '', truncated = false;
    const append = (text: string) => {
      const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
      log += '[' + seconds + 's] ' + text.trimEnd() + '\n';
      if (log.length > maxLog) {
        log = log.slice(-maxLog);
        truncated = true;
      }
    };
    const report: PdfCompilationProgressReporter = progress => {
      if (signal.aborted) return;
      const cancellable = progress.stage !== 'saving';
      const current = {...progress, startedAt, buildId, cancellable};
      append(progress.message);
      this.pdfGenerations.set(key, {controller, progress: current});
      this.pdfProgress.fire({uri, progress: {...current}});
    };
    let result: PdfGenerationResult = {outcome: 'failed'};
    try {
      // Register before joining the queue so Stop can withdraw even a waiting build.
      report({stage: 'preparing', message: 'Waiting for the review queue…'});
      result = await this.runExclusive(async () => {
        report({stage: 'preparing', message: 'Checking request and source…'});
        return this.generateReviewPdfNow(uri, revision, report, signal, append, automation);
      }, signal);
    } catch (error) {
      if (signal.aborted) {
        result = {outcome: 'cancelled'};
        return;
      }
      const stage = this.pdfGenerations.get(key)?.progress.stage;
      const reason = failure(error).trim() || 'The build stopped without an error message.';
      append('Build failed during ' + stage + '. ' + reason);
      result = {outcome: 'failed', stage, error: reason.length > 1200 ? reason.slice(0, 1200) + '…' : reason,
        log: (truncated ? '[Earlier build output omitted]\n' : '') + log.trimEnd()};
      if (!automation) throw error;
    } finally {
      this.pdfGenerations.delete(key);
      this.pdfProgress.fire({uri, progress: null, buildId});
      this.pdfFinished.fire({uri, buildId, ...result});
    }
    if (automation) return result;
  }
  private async generateReviewPdfNow(uri: vscode.Uri, revision: string,
    report: PdfCompilationProgressReporter, signal: AbortSignal, append: (text: string) => void,
    automation?: AutomaticPdfBuild): Promise<PdfGenerationResult> {
    signal.throwIfAborted();
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before generating a review PDF.');
    // An agent export must never recover a transaction or backfill the .rr time.
    if (!automation) await this.prepareReview(uri);
    else if (this.context.workspaceState.get(this.journalKey(uri))) {
      throw new Error('Finish the previous review action in VS Code before generating a PDF.');
    }
    const loaded = await this.load(uri);
    if (loaded.revision !== revision) throw new Error('The request changed. Review its refreshed contents before generating a PDF.');
    if (!/\.(?:tex|ltx|latex)$/i.test(loaded.resolved.request.path)) throw new Error('Review PDF generation currently supports LaTeX files.');
    const file = loaded.request.files[0]!;
    const tracking = loaded.tracking ?? createTrackedReview(file, loaded.resolved.review.decisions);
    // Match resolveRequest: zero-width insertions precede a replacement at
    // the same offset, and simultaneous insertions retain request order.
    const entries = tracking.entries.filter(entry => entry.decision === 'pending')
      .sort((a, b) => a.start - b.start || a.end - b.end ||
        loaded.resolved.review.entryIndexByHunkId[a.hunk.id]! - loaded.resolved.review.entryIndexByHunkId[b.hunk.id]!);
    if (!entries.length) throw new Error('There are no pending changes to export.');
    if (entries.some(entry => entry.conflict)) throw new Error('Resolve pending source conflicts before generating a review PDF.');
    const target = await this.inspectTarget(uri, file, loaded.decisions, tracking);
    const prior = await this.companionPdf(uri);
    if (automation && prior.bytes) {
      // Only replace the exact untouched output of this extension. A returned
      // PDF may have comments, signatures or edits even if no button is set.
      const record = this.context.workspaceState.get<PdfExportRecord>(this.pdfExportKey(uri));
      if (!record?.exportedHash || record.exportedHash !== prior.hash) {
        throw new Error('The existing PDF has changed or cannot be verified. Keep it and review it in VS Code before replacing it.');
      }
    }
    signal.throwIfAborted();
    report({stage: 'confirming', message: automation ? 'Checking automatic PDF permission in VS Code…'
      : 'Confirm the build in VS Code or press Esc to cancel.'});
    signal.throwIfAborted();
    // VS Code owns the native dialog. A late answer must never restart a stopped build.
    let stopWaiting!: () => void;
    const stopped = new Promise<false>(resolve => { stopWaiting = () => resolve(false); });
    signal.addEventListener('abort', stopWaiting, {once: true});
    try {
      const consent = automation ? automation.confirm(signal)
        : this.confirmBuild(path.basename(uri.fsPath), loaded.resolved.request.path, prior.bytes !== undefined);
      if (!await Promise.race([consent, stopped])) return {outcome: 'cancelled'};
    } finally { signal.removeEventListener('abort', stopWaiting); }
    signal.throwIfAborted();
    report({stage: 'preparing', message: 'Preparing the LaTeX review…'});
    automation?.assertAllowed();
    // Consent applies only to the exact request/source the user was shown.
    // The prompt can stay open while files or workspace trust change.
    await this.assertRawRequest(uri, loaded);
    const confirmedTarget = await this.inspectTarget(uri, file, loaded.decisions, tracking);
    if (confirmedTarget.current !== target.current || !vscode.workspace.isTrusted) {
      throw new Error('The source or workspace trust changed before PDF generation. Nothing was compiled.');
    }
    if ((await this.companionPdf(uri)).hash !== prior.hash) {
      throw new Error('The companion PDF changed before generation. Its saved review was kept.');
    }
    const folder = vscode.workspace.getWorkspaceFolder(uri)!;
    if (!this.context.globalStorageUri || !['file', 'vscode-userdata'].includes(this.context.globalStorageUri.scheme) ||
        !path.isAbsolute(this.context.globalStorageUri.fsPath)) throw new Error('Local extension storage is required to compile a review PDF.');
    const storage = path.resolve(this.context.globalStorageUri.fsPath, '.codex-pdf-review');
    const outputDirectory = path.join(storage, randomUUID());
    const fullManifest: PdfReviewManifest = {format: 'revision-request-pdf', formatVersion: 1, exportId: randomUUID(),
      createdAt: new Date().toISOString(), path: loaded.resolved.request.path, proposalIdentity: loaded.resolved.identity,
      sourceHash: requestFingerprint(target.current),
      // Only portable review fields may leave the workspace.
      request: {...loaded.resolved.request,
        request: loaded.resolved.request.request.map(({line, before, after, reason, status}) => ({line, before, after, reason, status}))},
      entries: entries.map(entry => { const index = loaded.resolved.review.entryIndexByHunkId[entry.hunk.id]!;
        return {id: entry.hunk.id, index, originalDecision: entry.decision, reason: loaded.resolved.request.request[index]!.reason}; })};
    signal.throwIfAborted();
    await fs.mkdir(outputDirectory, {recursive: true});
    try {
      signal.throwIfAborted();
      automation?.assertAllowed();
      const compiled = await this.pdfTools.compile({workspaceRoot: folder.uri.fsPath, targetPath: target.uri.fsPath,
        source: target.current, outputDirectory,
        autoRecover: !automation, failedComparisons: automation?.failedComparisons,
        ...(automation?.recoveryAttempt ? {recoveryAttempt: automation.recoveryAttempt, recoveryEntry: automation.recoveryEntry} : {}),
        entries: entries.map(entry => { const index = loaded.resolved.review.entryIndexByHunkId[entry.hunk.id]!;
          return {id: entry.hunk.id, index, start: entry.start, end: entry.end,
            before: target.current.slice(entry.start, entry.end), after: entry.hunk.after,
            reason: loaded.resolved.request.request[index]!.reason}; })}, report, signal, append);
      signal.throwIfAborted();
      report({stage: 'annotating', message: 'Adding review buttons to the PDF…'});
      signal.throwIfAborted();
      const manifest = pendingPdfManifest(fullManifest, compiled.omittedEntryIds);
      const omitted = new Set(compiled.omittedEntryIds);
      const omittedEntryIndexes = fullManifest.entries.filter(e => omitted.has(e.id)).map(e => e.index).sort((a,b) => a-b);
      const warnings = [...compiled.warnings];
      if (omittedEntryIndexes.length) {
        const numbers = omittedEntryIndexes.map(index => index + 1);
        const summary = numbers.length === 1 ? 'Skipped change ' + numbers[0]
          : 'Skipped ' + numbers.length + ' changes (' + numbers.slice(0, 12).join(', ') + (numbers.length > 12 ? ', …)' : ')');
        warnings.unshift(summary + '. Review ' + (numbers.length === 1 ? 'it' : 'them') + ' in the .rr. Import leaves skipped changes pending.');
        if (numbers.length > 12) warnings.splice(1, 0, 'Skipped change numbers: ' + numbers.join(', '));
      }
      const bytes = await this.pdfTools.create(compiled.pdf, manifest, compiled.anchors, compiled.rightPadding, signal);
      signal.throwIfAborted();
      if (bytes.length > 50 * 1024 * 1024) throw new Error('The generated PDF exceeds the 50 MiB size limit.');
      await this.assertRawRequest(uri, loaded);
      const current = await this.inspectTarget(uri, file, loaded.decisions, tracking);
      if (current.current !== target.current || !vscode.workspace.isTrusted) throw new Error('The source or workspace trust changed during PDF generation. Nothing was exported.');
      if (automation && prior.bytes) await this.flushPdfReview(vscode.Uri.file(prior.filename));
      automation?.assertAllowed();
      const latest = await this.companionPdf(uri);
      if (latest.hash !== prior.hash) throw new Error('The companion PDF changed during generation. Its saved review was kept.');
      const key = this.pdfExportKey(uri), previous = this.context.workspaceState.get<PdfExportRecord>(key);
      const exportedHash = createHash('sha256').update(bytes).digest('hex');
      const record: PdfExportRecord = {manifest, generation: loaded.generation, exportedHash,
        ...(manifest.formatVersion === 2 ? {originalDecisions: loaded.resolved.request.request.map(entry => entry.status)} : {})};
      // Sibling staging keeps displacement and exclusive installation on one
      // filesystem even when extension storage is on another disk. No source
      // or persistent project configuration is changed by this transaction.
      // No cancellation once the atomic replacement and its rollback can begin.
      signal.throwIfAborted();
      report({stage: 'saving', message: 'Saving the review PDF…'});
      const stageParent = path.dirname(latest.filename);
      const stageDirectory = path.join(stageParent, '.codex-pdf-review-' + randomUUID());
      await fs.mkdir(stageDirectory);
      let retainStage = false;
      try {
        const staged = path.join(stageDirectory, 'review.pdf');
        await fs.writeFile(staged, bytes, {flag: 'wx'});
        if (prior.bytes) await checkPdfReplacementSupport(staged);
        await this.assertRawRequest(uri, loaded);
        await this.inspectTarget(uri, file, loaded.decisions, tracking);
        if ((await this.companionPdf(uri)).hash !== prior.hash || !vscode.workspace.isTrusted) {
          throw new Error('The companion PDF or workspace trust changed before export. Its saved review was kept.');
        }
        automation?.assertAllowed();
        await this.context.workspaceState.update(key, record);
        const displaced = path.join(stageDirectory, 'previous.pdf');
        let hasDisplaced = false;
        try {
          await this.assertRawRequest(uri, loaded);
          await this.inspectTarget(uri, file, loaded.decisions, tracking);
          if ((await this.companionPdf(uri)).hash !== prior.hash || !vscode.workspace.isTrusted) {
            throw new Error('The companion PDF or workspace trust changed before export. Its saved review was kept.');
          }
          automation?.assertAllowed();
          if (prior.bytes) {
            // Verify the exact file displaced, closing the final check/rename
            // race. A returned review arriving at the live path is never replaced.
            await fs.rename(latest.filename, displaced);
            hasDisplaced = true;
            const moved = await fs.lstat(displaced, {bigint: true});
            if (!moved.isFile() || moved.isSymbolicLink() || moved.nlink !== 1n || moved.size > BigInt(MAX_REVIEW_PDF_BYTES) ||
                createHash('sha256').update(await readBoundedPdf(displaced, moved)).digest('hex') !== prior.hash) {
              throw new Error('The companion PDF was replaced during export. Its returned review was preserved.');
            }
          }
          // Atomic exclusive installation also refuses a PDF copied into the
          // gap after displacement. Rename-overwrite would silently lose it.
          automation?.assertAllowed();
          await fs.link(staged, latest.filename);
        } catch (error) {
          let detail = failure(error);
          if (hasDisplaced) {
            try {
              const moved = await fs.lstat(displaced);
              if (!moved.isFile() || moved.isSymbolicLink()) throw new Error('The displaced companion is not a regular file.');
              await fs.link(displaced, latest.filename); // never overwrite an arriving review
            } catch {
              retainStage = true;
              detail += ' The displaced PDF was kept at "' + displaced + '" because its original path is occupied or cannot be restored.';
            }
          }
          try { await this.context.workspaceState.update(key, previous); }
          catch (restoreError) { detail += ' Export metadata could not be restored: ' + failure(restoreError); }
          throw new Error(detail);
        }
      } finally {
        if (!retainStage && path.dirname(path.resolve(stageDirectory)) === stageParent) await fs.rm(stageDirectory, {recursive: true, force: true}).catch(() => undefined);
      }
      this.pdfImports.delete(this.pdfFileKey(uri.fsPath + '.pdf'));
      return {outcome: 'created', warnings,
        ...(automation ? {anchorCount: compiled.anchors.length, omittedEntryIndexes, pdfHash: exportedHash} : {})};
    } finally {
      // This UUID directory is owned by this operation, outside the source project.
      if (path.dirname(path.resolve(outputDirectory)) === storage) await fs.rm(outputDirectory, {recursive: true, force: true}).catch(() => undefined);
    }
  }

  async openPdfReview(uri: vscode.Uri, expectedHash?: string) {
    if (!(await this.companionPdfInfo(uri)).stat) throw new Error('No companion review PDF was found.');
    if (expectedHash && ((await this.companionPdf(uri)).hash !== expectedHash || !vscode.workspace.isTrusted)) {
      throw new Error('The PDF or workspace trust changed since this build. Open the current review in VS Code.');
    }
    await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(uri.fsPath + '.pdf'), PDF_REVIEW_VIEW, {preview: false});
  }
  async openPdfReviewChange(uri: vscode.Uri, filePath: string, hunkId: string, revision: string, column: vscode.ViewColumn) {
    const loaded = await this.withTracking(uri, () => this.loadReview(uri, undefined, false));
    if (loaded.revision !== revision) throw new Error('The request changed. Refresh the preview before opening the review PDF.');
    const {request, identity, review} = loaded.resolved;
    const entryIndex = review.entryIndexByHunkId[hunkId];
    if (request.path !== filePath || !Number.isSafeInteger(entryIndex) || entryIndex === undefined) {
      throw new Error('Choose an existing change in this review.');
    }
    const {filename, stat} = await this.companionPdfInfo(uri);
    if (!stat || !this.revealPdfChange) throw new Error('No companion review PDF was found.');
    await this.revealPdfChange(vscode.Uri.file(filename), {hunkId, entryIndex, requestIdentity: identity}, column);
  }
  async importPdfReview(uri: vscode.Uri, revision: string) {
    return this.runExclusive(async () => {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before importing and applying PDF decisions.');
      await this.flushPdfReview(vscode.Uri.file(uri.fsPath + '.pdf'));
      const imported = await this.readPdfReviewNow(uri, revision);
      return this.applyPdfReviewNow(uri, revision, imported.pdfHash!);
    });
  }
  async readPdfReview(uri: vscode.Uri, revision: string) {
    return this.runExclusive(() => this.readPdfReviewNow(uri, revision));
  }
  private async readPdfReviewNow(uri: vscode.Uri, revision: string) {
      const key = this.pdfFileKey(uri.fsPath + '.pdf');
      this.pdfImports.delete(key);
      const loaded = await this.load(uri);
      if (loaded.revision !== revision) throw new Error('The request changed. Review its refreshed contents before importing.');
      const result = await this.pdfReview(uri, loaded, true);
      if (result.state.error) throw new Error(result.state.error);
      if (!result.state.available || !result.imported || !result.stamp) throw new Error('No companion review PDF was found.');
      this.pdfImports.set(key, {stamp: result.stamp, review: result.imported});
      while (this.pdfImports.size > 2) this.pdfImports.delete(this.pdfImports.keys().next().value!);
      return result.state;
  }
  async applyPdfReview(uri: vscode.Uri, revision: string, pdfHash: string) {
    return this.runExclusive(() => this.applyPdfReviewNow(uri, revision, pdfHash));
  }
  private async applyPdfReviewNow(uri: vscode.Uri, revision: string, pdfHash: string) {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before applying PDF decisions.');
      await this.prepareReview(uri);
      const loaded = await this.load(uri);
      if (loaded.revision !== revision) throw new Error('The request changed. Review its refreshed contents before applying PDF decisions.');
      const key = this.pdfFileKey(uri.fsPath + '.pdf'), snapshot = this.pdfImports.get(key);
      if (!snapshot || snapshot.review.pdfHash !== pdfHash || (await this.companionPdfInfo(uri)).stamp !== snapshot.stamp) {
        this.pdfImports.delete(key);
        throw new Error('The review PDF changed or has not been imported. Import its latest decisions before applying.');
      }
      const result = await this.pdfReview(uri, loaded, true);
      if (result.state.error) throw new Error(result.state.error);
      if (!result.state.available || !result.imported || !result.record || result.state.pdfHash !== pdfHash) {
        throw new Error('The review PDF changed. Import its latest decisions before applying.');
      }
      if (result.state.applied) return;
      if (!result.state.canApply) throw new Error('This PDF review cannot be applied to the current source.');
      const {imported, record} = result;
      const updates: Record<number, Decision> = {}, changes: Record<string, Decision> = {};
      for (const entry of record.manifest.entries) {
        updates[entry.index] = imported.decisions[entry.id]!;
        changes[entry.id] = imported.decisions[entry.id]!;
      }
      const text = patchRequestStatuses(loaded.savedText, updates);
      if (text === loaded.savedText) return; // No decisions changed; do not write or trigger completion cleanup.
      const tracking = loaded.tracking ?? createTrackedReview(loaded.resolved.review.file, loaded.resolved.review.decisions);
      const next = transitionTrackedReview(resetReviewedChoices(tracking, changes), changes);
      // Persist an exact receipt before the transaction: recovery can recognize a
      // committed result after a crash without applying the source a second time.
      await this.context.workspaceState.update(this.pdfExportKey(uri), {...record, application: {
        decisions: imported.decisions, sourceHash: requestFingerprint(next.text), requestHash: requestFingerprint(text.replace(/^\uFEFF/, ''))}} satisfies PdfExportRecord);
      let committed: Awaited<ReturnType<ReviewService['commitReview']>>;
      try {
        if ((await this.companionPdf(uri)).hash !== pdfHash) throw new Error('The review PDF changed before applying. Import its latest decisions first.');
        this.completionPrompts.delete(uri.toString());
        committed = await this.commitReview(uri, loaded, text, 'user', {replaceReviewed: true});
      } catch (error) {
        // Keep the new receipt when source/RR recovery committed the new state.
        // Restore the prior receipt only when neither file changed.
        try {
          const raw = decode(await vscode.workspace.fs.readFile(uri));
          const source = decode(await vscode.workspace.fs.readFile(await this.targetUri(uri, loaded.request.files[0]!)));
          if (raw === loaded.savedText && source === tracking.text) await this.context.workspaceState.update(this.pdfExportKey(uri), record);
        } catch { /* An uncertain transaction must stay blocked until recovery verifies it. */ }
        throw error;
      }
      const completionPrompt = await this.finishCompletedReview(uri, committed, 'user');
      if (completionPrompt) return {completionPrompt};
  }

  private fileDecisions(file: RequestFile, decisions: Decisions): Decisions {
    const result: Decisions = {};
    for (const hunk of computeHunks(file)) result[hunk.id] = decisions[keyFor(file.path, hunk.id)] ?? 'pending';
    return result;
  }
  private notebookReview(loaded: Awaited<ReturnType<ReviewService['load']>>, file: RequestFile) {
    if (!isNotebookPath(file.path)) return;
    const trackedEntries = new Map(loaded.tracking?.entries.map(entry => [entry.hunk.id, entry]));
    let before = file.before, after = file.after, hunks = computeHunks(file);
    if (loaded.tracking) {
      // Preserve current gray context while restoring both sides of every
      // proposal, including resolved cards. The ordinary tracked display loses
      // those original/proposed fragments once their decision is recorded.
      const beforeParts: string[] = [], afterParts: string[] = [];
      let cursor = 0, offset = 0;
      hunks = loaded.tracking.entries.map(entry => {
        const context = loaded.tracking!.text.slice(cursor, entry.start);
        offset += context.length;
        const hunk = {...entry.hunk, start: offset, end: offset + entry.hunk.before.length};
        beforeParts.push(context, hunk.before);
        afterParts.push(context, hunk.after);
        cursor = entry.end; offset = hunk.end;
        return hunk;
      });
      const tail = loaded.tracking.text.slice(cursor);
      before = beforeParts.join('') + tail;
      after = afterParts.join('') + tail;
    }
    return buildNotebookReview(before, after, hunks.map(hunk => ({
      id: hunk.id, index: hunk.index, start: hunk.start, end: hunk.end,
      before: hunk.before, after: hunk.after,
      decision: loaded.decisions[keyFor(file.path, hunk.id)] ?? 'pending',
      conflict: trackedEntries.get(hunk.id)?.conflict,
      undoBlocked: trackedEntries.get(hunk.id)?.undoBlocked,
      explanation: loaded.resolved.request.request[loaded.resolved.review.entryIndexByHunkId[hunk.id]!]!.reason
    })));
  }
  private async targetUri(requestUri: vscode.Uri, file: RequestFile): Promise<vscode.Uri> {
    const folder = vscode.workspace.getWorkspaceFolder(requestUri);
    if (!folder || folder.uri.scheme !== 'file') throw new Error('Open the workspace folder containing this .rr request first.');
    const candidate = path.resolve(folder.uri.fsPath, file.path);
    if (!inside(folder.uri.fsPath, candidate) || file.path.split('/').some(part => part.toLowerCase() === '.git')) {
      throw new Error('The target must be a source file inside this workspace.');
    }
    if (path.resolve(requestUri.fsPath).toLowerCase() === candidate.toLowerCase()) {
      throw new Error('A request cannot modify itself.');
    }
    let real: string;
    try {
      const [root, target] = await Promise.all([fs.realpath(folder.uri.fsPath), fs.realpath(candidate)]);
      if (!inside(root, target)) throw new Error('The target resolves outside this workspace.');
      if (path.relative(root, target).split(path.sep).some(part => part.toLowerCase() === '.git')) throw new Error('Git metadata cannot be a revision target.');
      if ((await fs.realpath(requestUri.fsPath)).toLowerCase() === target.toLowerCase()) throw new Error('A request cannot modify itself, including through an alias.');
      real = target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('The corresponding file "' + path.basename(file.path) + '" does not exist.');
      throw error;
    }
    const stat = await fs.stat(real);
    if (!stat.isFile()) throw new Error('The target is not a regular file.');
    if (stat.nlink !== 1) throw new Error('The target must not have hard links; review an independent source file.');
    if (stat.size > 20 * 1024 * 1024) throw new Error('The target is too large for this review.');
    const uri = vscode.Uri.file(candidate);
    this.watchedTargets.add(uri.toString());
    this.watchedTargets.add(vscode.Uri.file(real).toString());
    return uri;
  }
  private async inspectTarget(requestUri: vscode.Uri, file: RequestFile, decisions: Decisions, tracking?: TrackedReview) {
    if (file.before.startsWith('\uFEFF') !== file.after.startsWith('\uFEFF')) {
      throw new Error('Keep the original UTF-8 BOM unchanged in the proposal.');
    }
    const uri = await this.targetUri(requestUri, file);
    const expected = tracking?.text ?? renderAccepted(file.before, computeHunks(file), this.fileDecisions(file, decisions));
    const current = decode(await vscode.workspace.fs.readFile(uri));
    if (await findDirtyFile(uri.fsPath)) throw new Error('This file has unsaved edits. Save or undo them before accepting a proposal.');
    if (current !== expected) {
      if (tracking) throw new OriginalChangedError('The original changed while refreshing this review. Try again after saving.');
      throw new Error('The original has changed since this request was created. Create a fresh request to review the current file.');
    }
    return {uri, expected, current};
  }
  async getState(uri: vscode.Uri, includeInlineChanges = true, mode: 'review' | 'observe' = 'review', sourceRetry = 0): Promise<ReviewState> {
    const configuredShortcut = vscode.workspace.getConfiguration('revisionRequest', uri).get<ReviewState['acceptShortcut']>('acceptShortcut', 'ctrlEnter');
    // Only a user's own setting may expand the scope of a bulk approval.
    const scope = vscode.workspace.getConfiguration('revisionRequest').inspect<string>('acceptAllScope')?.globalValue;
    const base: ReviewState = {
      type: 'state', revision: '', title: 'Revision Request', requestName: path.basename(uri.fsPath),
      files: [], trusted: vscode.workspace.isTrusted, busy: this.busy, verified: false,
      unchangedOpacity: Math.max(0, Math.min(100, vscode.workspace.getConfiguration('revisionRequest', uri).get<number>('unchangedOpacity', 20))),
      highlightChangedLines: vscode.workspace.getConfiguration('revisionRequest', uri).get<boolean>('highlightChangedLines', true),
      showOnlyChangedText: vscode.workspace.getConfiguration('revisionRequest', uri).get<boolean>('showOnlyChangedText', false),
      acceptAllScope: scope === 'pending' || scope === 'includeIgnored' ? scope : 'ask',
      acceptShortcut: ['ctrlEnter', 'altEnter', 'tab', 'shiftTab', 'none'].includes(configuredShortcut) ? configuredShortcut : 'ctrlEnter',
      defaultLayout: vscode.workspace.getConfiguration('revisionRequest', uri).get<unknown>('defaultLayout', 'unified') === 'sideBySide' ? 'sideBySide' : 'unified'
    };
    try {
      const raw = await this.readRequest(uri);
      base.revision = raw.fingerprint; base.rawRevision = raw.fingerprint;
      base.requestIdentity = proposalIdentity(raw.request);
      base.closed = raw.request.request.length > 0 && raw.request.request.every(entry => entry.status !== 'pending');
      const needsPreparation = this.context.workspaceState.get(this.journalKey(uri)) !== undefined ||
        (raw.request.time === undefined && vscode.workspace.isTrusted);
      if (mode === 'review' && !this.busy && needsPreparation && this.attemptedPreparation.get(uri.toString()) !== raw.fingerprint) {
        // Queue metadata/recovery writes outside load; never enqueue recursively
        // from completion recording or the busy-state refresh inside an action.
        this.attemptedPreparation.set(uri.toString(), raw.fingerprint);
        await this.runExclusive(() => this.prepareReview(uri));
        this.attemptedPreparation.delete(uri.toString());
      }
      const loaded = await this.load(uri, needsPreparation ? undefined : raw);
      const {request, fingerprint, decisions} = loaded;
      base.revision = loaded.revision; base.rawRevision = fingerprint;
      base.title = request.title;
      base.requestIdentity = loaded.resolved.identity;
      const group = this.lastGroups.get(uri.toString());
      if (mode === 'review' && group && group.revision === loaded.revision && group.generation === loaded.generation) {
        base.lastGroup = {id: group.id, decision: group.decision, count: group.hunkIds.length};
      }
      base.closed = loaded.resolved.request.request.length > 0 && loaded.resolved.request.request.every(entry => entry.status !== 'pending');
      base.verified = true;
      base.pdfReview = (await this.pdfReview(uri, loaded)).state;
      for (const file of request.files) {
        const display = loaded.tracking ? projectTrackedReview(loaded.tracking).file : file;
        let issue: string | undefined;
        let currentText: string | undefined;
        try {
          const target = await this.inspectTarget(uri, file, decisions, loaded.tracking);
          currentText = target.current;
          base.verifiedTargetHash = requestFingerprint(target.current);
        } catch (error) {
          if (error instanceof OriginalChangedError && sourceRetry < 2) {
            return this.getState(uri, includeInlineChanges, mode, sourceRetry + 1);
          }
          issue = failure(error); base.verified = false; base.verificationIssue = issue;
          if (base.closed) {
            try { currentText = decode(await vscode.workspace.fs.readFile(await this.targetUri(uri, file))); } catch { /* A closed summary may have no current source. */ }
          }
        }
        const hunks = computeHunks(display);
        const trackedEntries = new Map(loaded.tracking?.entries.map(entry => [entry.hunk.id, entry]));
        const originalHunks = new Map(loaded.resolved.review.hunks.map(hunk => [hunk.id, hunk]));
        const bomLength = display.before.startsWith('\uFEFF') ? 1 : 0;
        const notebook = this.notebookReview(loaded, file);
        const inlineChanges = includeInlineChanges && (!notebook || notebook.issue)
          ? computeFileInlineChanges(display, hunks, this.fileDecisions(file, decisions), undefined, this.texInlineCache) : undefined;
        base.files.push({
          path: file.path, before: display.before.slice(bomLength),
          currentText: currentText?.replace(/^\uFEFF/, ''), reason: file.reason, issue,
          notebook,
          hunks: hunks.map(hunk => {
            // An insertion after an unterminated final row needs a physical
            // separator, but its preview and editable draft contain only the new row.
            const preview = {...hunk, start: Math.max(0, hunk.start - bomLength), end: Math.max(0, hunk.end - bomLength),
              after: hunk.displayAfter ?? hunk.after,
              ...(hunk.displayAfter === undefined ? {} : {applyAfter: hunk.after})};
            const entryIndex = loaded.resolved.review.entryIndexByHunkId[hunk.id]!;
            const entry = loaded.resolved.request.request[entryIndex]!;
            const original = originalHunks.get(hunk.id)!;
            return {...preview, entryIndex, originalLine: entry.line,
              proposalRange: issue || notebook || trackedEntries.get(hunk.id)?.conflict
                ? undefined : pendingProposalRange(entry, original),
              operation: entry.before === null ? 'insert' : entry.after === null ? 'delete' : 'replace',
              originalLineCount: original.oldLines, proposedLineCount: original.newLines,
              ...(trackedEntries.get(hunk.id)?.editedInReview ? {editedInReview: true as const} : {}),
              decision: decisions[keyFor(file.path, hunk.id)] ?? 'pending',
              conflict: trackedEntries.get(hunk.id)?.conflict,
              undoBlocked: trackedEntries.get(hunk.id)?.undoBlocked,
              explanation: entry.reason,
              ...(entry.tags?.length ? {tags: entry.tags} : {}),
              // The snapshot preserves the original order, including numbered
              // tags that are no longer active for MCP or group decisions.
              ...(entry.undoTags?.length ? {displayTags: entry.undoTags} : {}),
              inlineChanges: inlineChanges?.get(hunk.id)
            };
          })
        });
      }
    } catch (error) {
      if (error instanceof ResolutionError) {
        base.revision = error.revision; base.rawRevision = error.revision;
        base.requestIdentity = proposalIdentity(error.request);
        base.closed = error.request.request.length > 0 && error.request.request.every(entry => entry.status !== 'pending');
      }
      base.pdfReview = (await this.pdfReview(uri)).state;
      base.verified = false; base.verificationIssue = failure(error);
      if (!base.closed) base.error = failure(error);
    }
    return base;
  }
  runExclusive<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    let stopListening: (() => void) | undefined;
    const task = async () => {
      stopListening?.();
      signal?.throwIfAborted();
      this.busy = true;
      this.changed();
      try { return await action(); } finally { this.busy = false; this.emitter.fire(); }
    };
    const pending = this.queue.then(task, task);
    this.queue = pending.catch(() => undefined);
    if (!signal) return pending;
    // A queued caller need not wait for a long-running review operation to
    // finish. After dequeue, the transaction itself owns cancellation.
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      stopListening = () => signal.removeEventListener('abort', abort);
      signal.addEventListener('abort', abort, {once: true});
      pending.then(resolve, reject);
    });
  }
  private requestMatchesSaved(document: vscode.TextDocument, saved: string, fingerprint: string) {
    return !document.isDirty && requestFingerprint(saved) === fingerprint &&
      requestModelText(document.getText()) === requestModelText(saved);
  }
  private async assertRequestUnchanged(uri: vscode.Uri, document: vscode.TextDocument, fingerprint: string) {
    const saved = decode(await vscode.workspace.fs.readFile(uri)).replace(/^\uFEFF/, '');
    if (!this.requestMatchesSaved(document, saved, fingerprint) || await findDirtyFile(uri.fsPath)) {
      throw new Error('The request changed while preparing this action. Review it again.');
    }
    return document.getText();
  }
  async decide(uri: vscode.Uri, filePath: string, hunkId: string | undefined, decision: 'accepted' | 'ignored', revision: string,
    origin: DecisionOrigin = 'user', signal?: AbortSignal, scope?: {includeIgnored: boolean; rememberScope: boolean}) {
    assertDecisionOrigin(origin);
    if (scope && (origin !== 'user' || hunkId !== undefined || decision !== 'accepted' ||
        typeof scope.includeIgnored !== 'boolean' || typeof scope.rememberScope !== 'boolean')) {
      throw new Error('Only Accept all in the request preview can include ignored changes.');
    }
    return this.runExclusive(async () => {
      assertDecisionOrigin(origin);
      const prepared = origin === 'user' ? await this.prepareReview(uri) : undefined;
      signal?.throwIfAborted();
      if (decision !== 'accepted' && decision !== 'ignored') throw new Error('Invalid review decision.');
      const loaded = await this.load(uri, prepared);
      signal?.throwIfAborted();
      if (loaded.revision !== revision) throw new Error('The request changed. Review its refreshed contents before deciding.');
      const file = loaded.request.files.find(candidate => candidate.path === filePath);
      if (!file) throw new Error('This file is not part of the request.');
      const hunks = computeHunks(file);
      const selected = hunks.filter(hunk => (hunkId === undefined || hunk.id === hunkId) &&
        (loaded.decisions[keyFor(file.path, hunk.id)] ?? 'pending') === 'pending');
      if (!selected.length) throw new Error('There are no pending changes for this action.');
      if (scope) {
        const ignored = hunks.filter(hunk => loaded.decisions[keyFor(file.path, hunk.id)] === 'ignored');
        if (!ignored.length) throw new Error('The ignored changes are no longer available. Review the refreshed request.');
        if (scope.includeIgnored) selected.push(...ignored);
      }
      this.completionPrompts.delete(uri.toString());
      const updates: Record<number, Decision> = {};
      for (const hunk of selected) updates[loaded.resolved.review.entryIndexByHunkId[hunk.id]!] = decision;
      // Reset only the selected ignored entries in memory. Source and .rr stay
      // in a single transaction, including the checks for manual edits.
      const committed = await this.commitReview(uri, loaded, patchRequestStatuses(loaded.savedText, updates), origin,
        {signal, replaceReviewed: scope?.includeIgnored});
      if (scope?.rememberScope) {
        try {
          await vscode.workspace.getConfiguration('revisionRequest').update('acceptAllScope',
            scope.includeIgnored ? 'includeIgnored' : 'pending', vscode.ConfigurationTarget.Global);
        } catch (error) {
          void vscode.window.showWarningMessage('Changes were accepted, but the Accept all preference could not be saved. ' + failure(error));
        }
      }
      const completionPrompt = await this.finishCompletedReview(uri, committed, origin);
      if (completionPrompt) return {completionPrompt};
    }, signal);
  }
  /** Replace only the pending set. Existing indices refer to saved JSON order,
   * independent of the source order used by the preview. New entries append. */
  async amendPending(uri: vscode.Uri, filePath: string, revision: string, entries: PendingEntry[], signal?: AbortSignal,
    check?: () => void): Promise<void> {
    return this.runExclusive(async () => {
      const {loaded, text, tracking, tagsOnly} = await this.planPending(uri, filePath, revision, entries, false, signal);
      const group = tagsOnly && this.lastGroups.get(uri.toString());
      const committed = await this.commitReview(uri, loaded, text, 'amendment', {
        restructuredTracking: tracking, signal, beforeWrite: check
      });
      // A tag-only update on other pending entries leaves the last reviewed
      // group intact. Only advance a still-current, host-owned Undo binding.
      if (group && group.revision === revision && group.generation === loaded.generation) {
        this.lastGroups.set(uri.toString(), {...group, revision: committed.revision});
      }
      if (tagsOnly) {
        // A partly applied PDF is bound to the exact saved request. Carry that
        // receipt forward only for this verified, metadata-only transaction.
        const key = this.pdfExportKey(uri);
        const record = this.context.workspaceState.get<PdfExportRecord>(key);
        if (record?.generation === loaded.generation && record.application?.requestHash === loaded.fingerprint) {
          try {
            await this.context.workspaceState.update(key, {...record,
              application: {...record.application, requestHash: requestFingerprint(text.replace(/^\uFEFF/, ''))}});
          } catch (error) {
            void vscode.window.showWarningMessage('Tags saved. Regenerate the review PDF before importing further decisions. ' + failure(error));
          }
        }
      }
    }, signal);
  }
  async validatePending(uri: vscode.Uri, filePath: string, revision: string, entries: PendingEntry[], signal?: AbortSignal) {
    const {loaded, text, review} = await this.planPending(uri, filePath, revision, entries, true, signal);
    await this.inspectTarget(uri, loaded.request.files[0]!, loaded.decisions, loaded.tracking);
    await this.assertRawRequest(uri, loaded);
    signal?.throwIfAborted();
    return {review, serializedBytes: Buffer.byteLength(text)};
  }
  private async planPending(uri: vscode.Uri, filePath: string, revision: string, entries: PendingEntry[], dryRun: boolean, signal?: AbortSignal) {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before amending a proposal.');
    const loaded = dryRun
      ? await this.withTracking(uri, () => this.loadReview(uri, undefined, false))
      : await this.load(uri);
    signal?.throwIfAborted();
    if (loaded.revision !== revision || loaded.resolved.request.path !== filePath) {
      throw new Error('The request changed. Read its current status before amending.');
    }
    if (!loaded.tracking) throw new Error('A verified original is required before amending a proposal.');
    const prior = loaded.resolved.request.request;
    if ((prior.length && !prior.some(entry => entry.status === 'pending')) || !entries.length) {
      throw new Error('Keep at least one pending entry. For a completed request, choose Start new review in the preview.');
    }
    if (!prior.length && loaded.tracking.text !== loaded.resolved.review.baseline) {
      throw new Error('The original changed. Choose Start new review to use the current saved original.');
    }
    const retained = new Map<number, PendingEntry>(), added: PendingEntry[] = [];
    for (const entry of entries) {
      const index = entry.entryIndex;
      if (index === undefined) { added.push(entry); continue; }
      if (!Number.isSafeInteger(index) || prior[index]?.status !== 'pending' || retained.has(index)) {
        throw new Error('Each retained entryIndex must identify a distinct pending entry.');
      }
      retained.set(index, entry.tags === undefined && prior[index]!.tags
        ? {...entry, tags: prior[index]!.tags} : entry);
    }
    for (const [index, entry] of retained) checkTagLimit(entry, index, prior[index]);
    added.forEach((entry, index) => checkTagLimit(entry, prior.length + index));
    const tagUpdates = new Map<number, string[]>();
    const tagsOnly = !added.length && prior.every((old, index) => {
      if (old.status !== 'pending') return true;
      const next = retained.get(index);
      if (!next || old.line !== next.line || old.before !== next.before || old.after !== next.after || old.reason !== next.reason) return false;
      if (JSON.stringify(old.tags ?? []) !== JSON.stringify(next.tags ?? [])) {
        tagUpdates.set(index, next.tags ?? []);
      }
      return true;
    });
    if (tagsOnly) {
      if (!tagUpdates.size) throw new Error('The amendment does not change this proposal.');
      for (const entry of loaded.tracking.entries) {
        if (entry.conflict && tagUpdates.has(loaded.resolved.review.entryIndexByHunkId[entry.hunk.id]!)) {
          throw new Error('Refresh or ignore the conflicting entry in the preview before amending it.');
        }
      }
      // Tag changes get a new revision but do not move anchors, change
      // proposal identity or rebase the user's saved manual edits.
      const text = patchPendingTags(loaded.savedText, tagUpdates);
      return {loaded, text, review: loaded.resolved.review, tracking: loaded.tracking, tagsOnly};
    }
    const saved = loaded.savedText, bom = saved.startsWith('\uFEFF') ? 1 : 0;
    const arrays = parseTree(saved.slice(bom))?.children?.filter(node => node.children?.[0]?.value === 'request');
    const array = arrays?.length === 1 ? arrays[0]!.children?.[1] : undefined;
    const nodes = array?.children;
    if (!array || !nodes || nodes.length !== prior.length) throw new Error('The request entries could not be located safely.');
    const start = bom + (nodes[0]?.offset ?? array.offset + 1), last = nodes.at(-1);
    const end = bom + (last ? last.offset + last.length : array.offset + array.length - 1);
    const indent = saved.slice(saved.lastIndexOf('\n', start - 1) + 1, start);
    const separator = /^[\t ]*$/.test(indent) ? (saved.includes('\r\n') ? '\r\n' : '\n') + indent : '';
    const serialize = ({line, before, after, reason, tags}: PendingEntry, original = {}) =>
      JSON.stringify({...original, line, before, after, reason, tags, status: 'pending'}, null,
        separator ? (indent.includes('\t') ? '\t' : '  ') : undefined).replace(/\n/g, separator);
    const previousByIndex = new Map(loaded.tracking.entries.map(entry => [loaded.resolved.review.entryIndexByHunkId[entry.hunk.id]!, entry]));
    const oldIndices: number[] = [], output: string[] = [], replaced = new Set<number>();
    prior.forEach((entry, index) => {
      const node = nodes[index]!, raw = saved.slice(bom + node.offset, bom + node.offset + node.length);
      const replacement = retained.get(index);
      const unchanged = entry.status !== 'pending' || (replacement && entry.line === replacement.line &&
        entry.before === replacement.before && entry.after === replacement.after && entry.reason === replacement.reason &&
        JSON.stringify(entry.tags ?? []) === JSON.stringify(replacement.tags ?? []));
      if (!unchanged && previousByIndex.get(index)?.conflict) {
        throw new Error('Refresh or ignore the conflicting entry in the preview before amending it.');
      }
      if (!unchanged && !replacement) return;
      // Changing only the explanation or tags preserves the reviewer's draft marker.
      if (replacement && (entry.line !== replacement.line || entry.before !== replacement.before ||
        entry.after !== replacement.after)) replaced.add(index);
      oldIndices.push(index);
      output.push(unchanged ? raw : serialize(replacement!, JSON.parse(raw)));
    });
    for (const entry of added) output.push(serialize(entry));
    const text = saved.slice(0, start) + output.join(',' + separator) + saved.slice(end);
    const {review} = this.projection(text, loaded.resolved.review.baseline);
    if (review.identity === loaded.resolved.identity) throw new Error('The amendment does not change this proposal.');
    if (review.expectedTarget !== loaded.resolved.review.expectedTarget) throw new Error('Amending cannot change previous review decisions.');
    if (!review.hunks.some(hunk => review.decisions[hunk.id] === 'pending' && hunk.before !== hunk.after)) {
      throw new Error('An amendment must leave a pending change to review.');
    }

    // Reconstruct new positions from the immutable original and then apply
    // any saved manual edits. A surviving range keeps its recorded conflict
    // and Undo history, even if an edit was subsequently reverted by hand.
    const tracking = rebaseTrackedReview(createTrackedReview(review.file, review.decisions), loaded.tracking.text);
    tracking.entries = tracking.entries.map(candidate => {
      const {hunk} = candidate;
      const oldIndex = oldIndices[review.entryIndexByHunkId[hunk.id]!];
      const previous = oldIndex === undefined ? undefined : previousByIndex.get(oldIndex);
      if (previous && previous.hunk.start === hunk.start && previous.hunk.end === hunk.end && previous.hunk.before === hunk.before) {
        if (candidate.decision !== previous.decision || (previous.decision !== 'pending' && previous.hunk.after !== hunk.after)) {
          throw new Error('Amending cannot change a reviewed block.');
        }
        const carried = {...previous, hunk};
        if (replaced.has(oldIndex!)) delete carried.editedInReview;
        return carried;
      }
      if (candidate.decision !== 'pending' || candidate.conflict) {
        throw new Error('The original changed at a new or moved entry. Check its original line or create a fresh request.');
      }
      return candidate;
    });
    if (isNotebookPath(filePath)) {
      validateNotebookText(review.file.before);
      validateNotebookText(review.file.after);
      validateNotebookText(projectTrackedReview(tracking).file.after);
    }
    signal?.throwIfAborted();
    return {loaded, text, review, tracking, tagsOnly};
  }
  private splitNotebookSource(loaded: Awaited<ReturnType<ReviewService['load']>>, file: RequestFile, parentId: string, childIndex: number) {
    const parent = loaded.resolved.review.hunks.find(hunk => hunk.id === parentId);
    const entryIndex = loaded.resolved.review.entryIndexByHunkId[parentId];
    const oldTracking = loaded.tracking ?? createTrackedReview(file, loaded.resolved.review.decisions);
    const trackedParent = oldTracking.entries.find(entry => entry.hunk.id === parentId);
    if (!parent || entryIndex === undefined || !trackedParent || trackedParent.conflict || trackedParent.undoBlocked) {
      throw new Error('Only an unchanged notebook source block can be split into lines.');
    }
    const plan = getNotebookSourceSplit(file.before, file.after, loaded.resolved.review.hunks.map(hunk => ({...hunk,
      decision: loaded.resolved.review.decisions[hunk.id] ?? 'pending'})), parentId);
    if (!plan || !Number.isSafeInteger(childIndex) || childIndex < 0 || childIndex >= plan.children.length) {
      throw new Error('This notebook source block cannot be reviewed as independent lines. Refresh its preview.');
    }
    const saved = loaded.savedText, bom = saved.startsWith('\uFEFF') ? 1 : 0;
    const root = parseTree(saved.slice(bom));
    const arrays = root?.children?.filter(property => property.children?.[0]?.value === 'request');
    const node = arrays?.length === 1 ? arrays[0]!.children?.[1]?.children?.[entryIndex] : undefined;
    if (!node || node.type !== 'object') throw new Error('The notebook request entry could not be located safely.');
    const raw = JSON.parse(saved.slice(bom)), original = raw.request[entryIndex];
    const offset = bom + node.offset, newline = saved.includes('\r\n') ? '\r\n' : '\n';
    const prefix = saved.slice(saved.lastIndexOf('\n', offset - 1) + 1, offset);
    const indent = /^[\t ]*$/.test(prefix) ? prefix : '', unit = indent.includes('\t') ? '\t' : '  ';
    const children = plan.children.map(child => ({...original, line: original.line + child.lineOffset,
      before: child.before, after: child.after, status: trackedParent.decision}));
    children.forEach((child, offset) => checkTagLimit(child, entryIndex + offset));
    const replacement = children.map(child => JSON.stringify(child, null, unit).replace(/\n/g, newline + indent)).join(',' + newline + indent);
    const text = saved.slice(0, offset) + replacement + saved.slice(offset + node.length);
    const request = parseSavedRequestDocument(text), review = resolveRequest(request, '', loaded.resolved.review.baseline);
    if (review.file.after !== file.after || review.expectedTarget !== loaded.resolved.review.expectedTarget) {
      throw new Error('Splitting notebook lines must preserve both the complete proposal and prior decisions.');
    }
    const oldEntries = new Map(oldTracking.entries.map(entry => [entry.hunk.id, entry]));
    const currentRows = (trackedParent.decision === 'accepted' ? parent.after : parent.before)
      .match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
    const currentOffsets: number[] = [];
    let currentOffset = 0;
    for (const row of currentRows) {currentOffsets.push(currentOffset); currentOffset += row.length;}
    const selected = review.hunks.find(hunk => review.entryIndexByHunkId[hunk.id] === entryIndex + childIndex);
    if (!selected) throw new Error('The selected notebook line could not be located after splitting.');
    const entries = review.hunks.map(hunk => {
      const index = review.entryIndexByHunkId[hunk.id]!;
      if (index >= entryIndex && index < entryIndex + children.length) {
        const child = plan.children[index - entryIndex]!;
        const start = trackedParent.start + currentOffsets[child.lineOffset]!;
        return {hunk, start, end: start + (trackedParent.decision === 'accepted' ? hunk.after.length : hunk.before.length), decision: trackedParent.decision};
      }
      const existing = oldEntries.get(hunk.id);
      if (!existing) throw new Error('Splitting a notebook line cannot replace another review entry.');
      return {...existing, hunk};
    });
    const tracking = validateTrackedReview({...oldTracking, entries});
    return {text, review, tracking, selectedId: selected.id};
  }
  async decideNotebookCell(uri: vscode.Uri, filePath: string, groupId: string, decision: Decision, revision: string) {
    return this.decideNotebookChanges(uri, filePath, groupId, decision, revision);
  }
  async decideNotebookLine(uri: vscode.Uri, filePath: string, groupId: string, actionId: string, decision: Decision, revision: string) {
    if (typeof actionId !== 'string' || !actionId) throw new Error('Choose a notebook source-line action.');
    return this.decideNotebookChanges(uri, filePath, groupId, decision, revision, actionId);
  }
  private async decideNotebookChanges(uri: vscode.Uri, filePath: string, groupId: string, decision: Decision, revision: string, actionId?: string) {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before applying changes.');
    if (typeof filePath !== 'string' || !filePath || typeof groupId !== 'string' || !groupId ||
        typeof revision !== 'string' || !revision || !['pending', 'accepted', 'ignored'].includes(decision)) {
      throw new Error('Invalid notebook review action.');
    }
    return this.runExclusive(async () => {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before applying changes.');
      await this.prepareReview(uri);
      const loaded = await this.load(uri);
      if (loaded.revision !== revision) throw new Error('The request changed. Review its refreshed contents before deciding.');
      const file = loaded.request.files.find(candidate => candidate.path === filePath);
      if (!file || !isNotebookPath(file.path)) throw new Error('This notebook is not part of the request.');
      // Never trust a webview-supplied list of raw changes. Derive the complete
      // cell group again from the current saved proposal and its decisions.
      const notebook = this.notebookReview(loaded, file)!;
      if (notebook.issue) throw new Error(notebook.issue);
      const group = notebook.groups.find(candidate => candidate.id === groupId);
      if (!group || !group.hunkIds.length) throw new Error('Unknown notebook change group.');
      const action = actionId === undefined ? undefined : notebook.cells.filter(cell => cell.groupId === groupId)
        .flatMap(cell => cell.sourceActions ?? []).find(candidate => candidate.id === actionId);
      if (actionId !== undefined && !action) throw new Error('Unknown notebook source-line action.');
      let text = loaded.savedText, review = loaded.resolved.review, restructured: TrackedReview | undefined;
      let memberIds = action?.hunkIds ?? group.hunkIds;
      if (action?.split) {
        if (!group.hunkIds.includes(action.split.parentId)) throw new Error('The notebook source line does not belong to this cell.');
        const split = this.splitNotebookSource(loaded, file, action.split.parentId, action.split.childIndex);
        text = split.text; review = split.review; restructured = split.tracking; memberIds = [split.selectedId];
      } else if (action && action.hunkIds.some(id => !group.hunkIds.includes(id))) {
        throw new Error('The notebook source line does not belong to this cell.');
      }
      const hunks = new Map(review.hunks.map(hunk => [hunk.id, hunk]));
      const members = memberIds.map(id => {
        const hunk = hunks.get(id);
        if (!hunk) throw new Error('Unknown notebook change group.');
        return {hunk, decision: review.decisions[id] ?? 'pending'};
      });
      const selected = members.filter(member => decision === 'pending' ? member.decision !== 'pending' : member.decision === 'pending');
      if (!selected.length) {
        throw new Error(decision === 'pending' ? 'This notebook change group is still pending; only a reviewed change can be undone.'
          : 'There are no pending changes for this notebook action.');
      }
      const selectedIds = new Set(selected.map(member => member.hunk.id));
      const blocked = (restructured ?? loaded.tracking)?.entries.find(entry => selectedIds.has(entry.hunk.id) &&
        (decision === 'pending' ? entry.undoBlocked : decision === 'accepted' ? entry.conflict : undefined));
      const issue = decision === 'pending' ? blocked?.undoBlocked : blocked?.conflict;
      if (issue) throw new Error(issue);
      const updates: Record<number, Decision> = {};
      for (const {hunk} of selected) updates[review.entryIndexByHunkId[hunk.id]!] = decision;
      // A cell may cover several JSON fragments. Commit its decision once so
      // punctuation and cell data cannot be written in a partial state.
      const committed = await this.commitReview(uri, loaded, patchRequestStatuses(text, updates), 'user', {restructuredTracking: restructured});
      this.completionPrompts.delete(uri.toString());
      if (decision !== 'pending') {
        const completionPrompt = await this.finishCompletedReview(uri, committed, 'user');
        if (completionPrompt) return {completionPrompt};
      }
    });
  }
  async decideGroup(uri: vscode.Uri, filePath: string, decision: Decision, selection: string[] | string, revision: string) {
    if (!validGroupChoice(decision, selection)) throw new Error('Invalid group selection.');
    const requested = typeof selection === 'string' ? selection : [...selection];
    return this.runExclusive(async () => {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before reviewing a group.');
      const loaded = await this.load(uri, await this.prepareReview(uri));
      if (loaded.revision !== revision || loaded.resolved.request.path !== filePath || !loaded.tracking || isNotebookPath(filePath)) {
        throw new Error('The group is no longer available. Check the current text review and select again.');
      }
      const key = uri.toString(), previous = this.lastGroups.get(key);
      // Undo membership is owned by the host. Even a stale or malformed webview
      // cannot substitute a separately accepted or ignored change.
      if (typeof requested === 'string' && (!previous || previous.id !== requested ||
          previous.revision !== revision || previous.generation !== loaded.generation)) {
        throw new Error('This decision group is no longer current.');
      }
      const ids = typeof requested === 'string' ? previous!.hunkIds : requested;
      const entries = new Map(loaded.tracking.entries.map(entry => [entry.hunk.id, entry]));
      const updates: Record<number, Decision> = {};
      for (const id of ids) {
        const entry = entries.get(id);
        if (!entry || entry.decision !== (decision === 'pending' ? previous!.decision : 'pending')) {
          throw new Error('A selected decision changed. No part of the group was applied.');
        }
        const issue = decision === 'pending' ? entry.undoBlocked : entry.conflict;
        if (issue) throw new Error(issue);
        updates[loaded.resolved.review.entryIndexByHunkId[id]!] = decision;
      }
      // Pin the exact projection shown in the group preview. A concurrent source
      // edit must invalidate the entire selection instead of silently rebasing it.
      const committed = await this.commitReview(uri, loaded, patchRequestStatuses(loaded.savedText, updates), 'user',
        {restructuredTracking: loaded.tracking});
      this.completionPrompts.delete(key);
      if (decision !== 'pending') {
        this.lastGroups.set(key, {id: randomUUID(), revision: committed.revision, generation: loaded.generation, decision, hunkIds: ids});
        const completionPrompt = await this.finishCompletedReview(uri, committed, 'user');
        if (completionPrompt) return {completionPrompt};
      }
    });
  }
  async acceptThrough(uri: vscode.Uri, filePath: string, hunkId: string, revision: string, draft?: string) {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before accepting proposals.');
    if (typeof filePath !== 'string' || typeof hunkId !== 'string' || !hunkId || typeof revision !== 'string' ||
        (draft !== undefined && typeof draft !== 'string')) throw new Error('Choose a pending change to accept up to.');
    return this.runExclusive(async () => {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before accepting proposals.');
      await this.prepareReview(uri);
      const loaded = await this.load(uri);
      if (loaded.revision !== revision) throw new Error('The request changed. Review its refreshed contents before accepting.');
      const file = loaded.request.files.find(candidate => candidate.path === filePath);
      if (!file) throw new Error('This file is not part of the request.');
      // Use the same current source order as the preview, not JSON array order.
      const hunks = (loaded.tracking ? projectTrackedReview(loaded.tracking).hunks : computeHunks(file))
        .slice().sort((a, b) => a.start - b.start || a.index - b.index);
      const through = hunks.findIndex(hunk => hunk.id === hunkId);
      if (through < 0 || loaded.decisions[keyFor(file.path, hunkId)] !== 'pending') {
        throw new Error('Choose a pending change to accept up to.');
      }
      const selected = hunks.slice(0, through + 1).filter(hunk => loaded.decisions[keyFor(file.path, hunk.id)] === 'pending');
      const selectedIds = new Set(selected.map(hunk => hunk.id));
      const conflict = loaded.tracking?.entries.find(entry => selectedIds.has(entry.hunk.id) && entry.conflict)?.conflict;
      if (conflict) throw new Error(conflict);
      await this.inspectTarget(uri, file, loaded.decisions, loaded.tracking);
      let text = loaded.savedText;
      const anchorIndex = loaded.resolved.review.entryIndexByHunkId[hunkId]!;
      let removed = false;
      if (draft !== undefined) {
        const edited = editResolvedPendingRequest(loaded, hunkId, draft);
        if (edited.review.expectedTarget !== loaded.resolved.review.expectedTarget) throw new Error('Editing a proposal must preserve accepted source content.');
        text = edited.text;
        removed = edited.request.request.length < loaded.resolved.request.request.length;
      }
      const updates: Record<number, Decision> = {};
      for (const hunk of selected) {
        const index = loaded.resolved.review.entryIndexByHunkId[hunk.id]!;
        if (removed && index === anchorIndex) continue;
        updates[removed && index > anchorIndex ? index - 1 : index] = 'accepted';
      }
      text = patchRequestStatuses(text, updates);
      this.completionPrompts.delete(uri.toString());
      // One guarded source/RR transaction preserves partial decisions and external edits.
      const committed = await this.commitReview(uri, loaded, text, 'user', {editedHunkId: draft === undefined ? undefined : hunkId});
      const completionPrompt = await this.finishCompletedReview(uri, committed, 'user');
      return {changed: true, revision: committed.revision, completionPrompt};
    });
  }
  private completedReview(loaded: Awaited<ReturnType<ReviewService['load']>>) {
    const hunks = loaded.request.files.flatMap(file => computeHunks(file).map(hunk => ({file: file.path, id: hunk.id})));
    // An accepted draft restored to the original can remove the final entry.
    // Completion prompts are created only after a successful pending action.
    return hunks.every(hunk => {
      const decision = loaded.decisions[keyFor(hunk.file, hunk.id)];
      return decision === 'accepted' || decision === 'ignored';
    });
  }
  private async completionPdf(uri: vscode.Uri, file: RequestFile): Promise<CompletionPdf | undefined> {
    const {parent, stat, stamp} = await this.companionPdfInfo(uri, 'delete');
    if (!stat || !stamp) return;
    // The original could resolve through a symlink to the companion.
    const target = await this.targetUri(uri, file);
    const source = await fs.stat(target.fsPath, {bigint: true});
    if (source.dev === stat.dev && source.ino === stat.ino) return;
    return {parent, stamp};
  }
  private async assertCompletionPdf(uri: vscode.Uri, expected: CompletionPdf) {
    if (await findDirtyFile(uri.fsPath + '.pdf')) {
      throw new Error('The review PDF has unsaved edits.');
    }
    const info = await this.companionPdfInfo(uri, 'delete');
    if (!vscode.workspace.isTrusted || info.parent !== expected.parent || info.stamp !== expected.stamp) {
      throw new Error('The review PDF changed since the deletion question opened.');
    }
  }
  private async finishCompletedReview(uri: vscode.Uri, result: Awaited<ReturnType<ReviewService['commitReview']>>, origin: DecisionOrigin): Promise<CompletionPrompt | undefined> {
    const committed = result.snapshot;
    if (!committed || !this.completedReview(committed)) return;
    // Persist the final outcome before prompting or automatic cleanup clears decisions.
    try { await this.completionRecorder?.(uri, 'retained', committed); }
    catch (error) {
      void vscode.window.showWarningMessage('Review completed. The .rr request was kept because its completion record could not be saved: ' + failure(error));
      return;
    }
    if (origin === 'user' &&
        !vscode.workspace.getConfiguration('revisionRequest', uri).get<boolean>('skipCompletedDeleteConfirmation', false)) {
      // A missing or inaccessible companion must never block the .rr question.
      const pdf = await this.completionPdf(uri, committed.request.files[0]!).catch(() => undefined);
      const requestName = path.basename(uri.fsPath);
      const completionPrompt: CompletionPrompt = {completionId: randomUUID(), revision: committed.revision, requestName,
        ...(pdf ? {pdfName: requestName + '.pdf'} : {})};
      this.completionPrompts.set(uri.toString(), {...completionPrompt, pdf});
      return completionPrompt;
    }
    await this.removeCompletedRequest(uri, committed);
  }
  private async rememberCompletionChoice(uri: vscode.Uri, deleteRequest: boolean) {
    const settings = vscode.workspace.getConfiguration('revisionRequest', uri);
    const existing = [settings.inspect<boolean>('autoDeleteCompleted'), settings.inspect<boolean>('skipCompletedDeleteConfirmation')];
    const target = existing.some(value => value?.workspaceFolderValue !== undefined) ? vscode.ConfigurationTarget.WorkspaceFolder
      : existing.some(value => value?.workspaceValue !== undefined) ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    // Write the choice first: never enable skipping while the previous choice remains.
    await settings.update('autoDeleteCompleted', deleteRequest, target);
    await settings.update('skipCompletedDeleteConfirmation', true, target);
  }
  async resolveCompletion(uri: vscode.Uri, completionId: string, revision: string, deleteRequest: boolean, rememberChoice: boolean, deletePdf = false) {
    if (typeof completionId !== 'string' || typeof revision !== 'string' || typeof deleteRequest !== 'boolean' ||
        typeof rememberChoice !== 'boolean' || typeof deletePdf !== 'boolean') {
      throw new Error('Invalid completed-request choice.');
    }
    return this.runExclusive(async () => {
      const prompt = this.completionPrompts.get(uri.toString());
      if (!prompt || prompt.completionId !== completionId || prompt.revision !== revision) {
        if (!deleteRequest) return {deleted: false};
        throw new Error('This deletion question is no longer current. The .rr request was kept.');
      }
      if (!deleteRequest) {
        // No/Escape must remain an escape route even if the request changed or vanished.
        if (rememberChoice) {
          let current = false;
          try {
            const loaded = await this.load(uri);
            current = loaded.revision === revision && this.completedReview(loaded);
            if (current) await this.assertRequestUnchanged(uri, loaded.document, loaded.fingerprint);
          } catch { current = false; }
          if (current) await this.rememberCompletionChoice(uri, false);
        }
        this.completionPrompts.delete(uri.toString());
        return {deleted: false};
      }
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before deleting a request.');
      const loaded = await this.load(uri);
      if (loaded.revision !== revision || !this.completedReview(loaded)) {
        throw new Error('The request changed or has pending changes. The .rr request was kept.');
      }
      await this.assertRequestUnchanged(uri, loaded.document, loaded.fingerprint);
      const pdf = deletePdf ? prompt.pdf : undefined;
      if (deletePdf && !pdf) throw new Error('No review PDF was offered for deletion.');
      if (pdf) {
        await this.flushPdfReview(vscode.Uri.file(uri.fsPath + '.pdf'));
        if (rememberChoice) await this.assertCompletionPdf(uri, pdf);
      }
      if (rememberChoice) await this.rememberCompletionChoice(uri, true);
      await this.trashRequest(uri, loaded, async () => {
        const latest = await this.load(uri);
        if (latest.revision !== revision || !this.completedReview(latest)) {
          throw new Error('The request changed or has pending changes. The .rr request was kept.');
        }
        await this.assertRequestUnchanged(uri, latest.document, latest.fingerprint);
      }, pdf);
      return {deleted: true};
    });
  }
  async deleteRequest(uri: vscode.Uri) {
    // Explicit deletion also works for malformed JSON. It never creates a review receipt.
    return this.runExclusive(() => this.trashRequest(uri));
  }
  async undo(uri: vscode.Uri, filePath: string, hunkId: string, revision: string, origin: DecisionOrigin = 'user', signal?: AbortSignal) {
    assertDecisionOrigin(origin);
    return this.runExclusive(async () => {
      assertDecisionOrigin(origin);
      if (typeof hunkId !== 'string' || !hunkId) throw new Error('Choose a specific change to undo.');
      if (origin === 'user') await this.prepareReview(uri);
      signal?.throwIfAborted();
      const loaded = await this.load(uri);
      signal?.throwIfAborted();
      if (loaded.revision !== revision) throw new Error('The request changed. Review its refreshed contents before undoing.');
      const file = loaded.request.files.find(candidate => candidate.path === filePath);
      if (!file) throw new Error('This file is not part of the request.');
      const hunk = computeHunks(file).find(candidate => candidate.id === hunkId);
      if (!hunk) throw new Error('Unknown change group.');
      const key = keyFor(file.path, hunk.id);
      const previous = loaded.decisions[key] ?? 'pending';
      if (previous !== 'accepted' && previous !== 'ignored') {
        throw new Error('This change is still pending; only an accepted or ignored change can be undone.');
      }
      const index = loaded.resolved.review.entryIndexByHunkId[hunk.id]!;
      await this.commitReview(uri, loaded, patchRequestStatuses(loaded.savedText, {[index]: 'pending'}), origin, {signal});
      this.completionPrompts.delete(uri.toString());
    }, signal);
  }
  async startNewReview(uri: vscode.Uri, filePath: string, revision: string) {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before starting a new review.');
    const action = 'Start new review';
    const chosen = await vscode.window.showWarningMessage('Start a new review of ' + path.basename(filePath) + '?', {
      modal: true,
      detail: 'Keep an exact copy of the current request beside it as a .rr-history file. The active .rr will start empty from the saved original. Earlier decisions will no longer have Undo in the new review.'
    }, action);
    if (chosen !== action) return;
    return this.runExclusive(async () => {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before starting a new review.');
      const loaded = await this.load(uri);
      if (loaded.revision !== revision || loaded.resolved.request.path !== filePath) {
        throw new Error('The request changed. Check the current review before starting another.');
      }
      if (!loaded.tracking || isNotebookPath(filePath) || loaded.resolved.request.request.some(entry => entry.status === 'pending')) {
        throw new Error('Start a new review only from a verified completed or empty text request.');
      }
      const {current: baseline} = await this.inspectTarget(uri, loaded.request.files[0]!, loaded.decisions, loaded.tracking);
      const time = new Date().toISOString();
      const newline = loaded.savedText.includes('\r\n') ? '\r\n' : '\n';
      const text = (loaded.savedText.startsWith('\uFEFF') ? '\uFEFF' : '') +
        JSON.stringify({path: filePath, time, request: []}, null, 2).replace(/\n/g, newline) + newline;
      const {review} = this.projection(text, baseline);
      const tracking = createTrackedReview(review.file, review.decisions);
      // A distinct suffix keeps this immutable snapshot out of *.rr discovery.
      // Preserve the archive even if a subsequent race prevents the reset.
      await this.assertRawRequest(uri, loaded);
      if ((await fs.lstat(uri.fsPath)).isSymbolicLink()) throw new Error('Start a new review from the original request path.');
      const history = loaded.realRequest.slice(0, -3) + '.' + time.replace(/[:.]/g, '-') + '.rr-history';
      const handle = await fs.open(history, 'wx', 0o600);
      try {
        await handle.writeFile(loaded.savedText, 'utf8');
        await handle.sync();
      } finally { await handle.close(); }
      if (await fs.readFile(history, 'utf8') !== loaded.savedText) {
        throw new Error('The review history could not be verified. The current request was kept.');
      }
      await this.commitReview(uri, loaded, text, 'user', {refreshedOriginal: {baseline, tracking}});
      this.completionPrompts.delete(uri.toString());
      return history;
    });
  }
  async cleanRequest(uri: vscode.Uri, filePath: string, revision: string): Promise<void> {
    await this.runExclusive(async () => {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before cleaning a request.');
      await this.prepareReview(uri, false);
      const loaded = await this.load(uri);
      if (loaded.revision !== revision || loaded.resolved.request.path !== filePath) {
        throw new Error('The request changed. Refresh the preview before cleaning it.');
      }
      if (isNotebookPath(filePath)) throw new Error('Clean is unavailable for notebooks.');
      if (loaded.resolved.request.request.every(entry => entry.status === 'pending')) return;
      if (!loaded.tracking) throw new Error('Clean requires a verified saved original.');
      const cleaned = cleanPendingReview(loaded.savedText, loaded.resolved.review, loaded.tracking);
      // This transaction refuses a changed original and never replays decisions.
      await this.commitReview(uri, loaded, cleaned.text, 'user', {refreshedOriginal: cleaned});
      this.completionPrompts.delete(uri.toString());
    });
  }
  async undoFile(uri: vscode.Uri, filePath: string, revision: string, origin: DecisionOrigin = 'user') {
    assertDecisionOrigin(origin);
    if (typeof filePath !== 'string' || !filePath || typeof revision !== 'string' || !revision) {
      throw new Error('Choose a request file to return to pending.');
    }
    return this.runExclusive(async () => {
      assertDecisionOrigin(origin);
      await this.prepareReview(uri);
      const loaded = await this.load(uri);
      if (loaded.revision !== revision) throw new Error('The request changed. Review its refreshed contents before undoing.');
      const file = loaded.request.files.find(candidate => candidate.path === filePath);
      if (!file) throw new Error('This file is not part of the request.');
      const selected = computeHunks(file).filter(hunk => {
        const previous = loaded.decisions[keyFor(file.path, hunk.id)];
        return previous === 'accepted' || previous === 'ignored';
      });
      if (!selected.length) throw new Error('There are no accepted or ignored changes to return to pending.');
      const selectedIds = new Set(selected.map(hunk => hunk.id));
      const blocked = loaded.tracking?.entries.find(entry => selectedIds.has(entry.hunk.id) && entry.undoBlocked)?.undoBlocked;
      if (blocked) throw new Error(blocked);
      const updates: Record<number, Decision> = {};
      for (const hunk of selected) updates[loaded.resolved.review.entryIndexByHunkId[hunk.id]!] = 'pending';
      // Restore every decision with one guarded source/RR transaction. A conflict
      // must not leave a partly reset request, and reopening is not completion.
      await this.commitReview(uri, loaded, patchRequestStatuses(loaded.savedText, updates), origin);
      this.completionPrompts.delete(uri.toString());
    });
  }
  private assertEditable(loaded: Awaited<ReturnType<ReviewService['load']>>, hunkId: string) {
    const entry = loaded.tracking?.entries.find(item => item.hunk.id === hunkId);
    if (entry?.conflict) throw new Error(entry.conflict);
  }
  /** Review-menu operations return a local draft; they do not save either file. */
  private async reviewActionContext(uri: vscode.Uri, filePath: string, hunkId: string, draft: string, revision: string) {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before editing a proposal.');
    if (typeof filePath !== 'string' || typeof hunkId !== 'string' || !hunkId || typeof draft !== 'string' || typeof revision !== 'string') {
      throw new Error('Choose a pending change and provide its complete draft text.');
    }
    if (this.busy) throw new Error('Wait for the current review action to finish.');
    const loaded = await this.load(uri);
    if (loaded.revision !== revision) throw new Error('The request changed. Review its refreshed contents before editing.');
    const file = loaded.request.files.find(item => item.path === filePath);
    if (!file) throw new Error('This file is not part of the request.');
    const hunks = computeHunks(file), hunk = hunks.find(item => item.id === hunkId);
    if (!hunk || (loaded.decisions[keyFor(file.path, hunk.id)] ?? 'pending') !== 'pending') {
      throw new Error('Only pending changes can be edited.');
    }
    this.assertEditable(loaded, hunkId);
    const target = await this.inspectTarget(uri, file, loaded.decisions, loaded.tracking);
    // This validates Unicode, size, and entry boundaries without saving the draft.
    editResolvedPendingRequest(loaded, hunkId, draft);
    const start = loaded.tracking?.entries.find(item => item.hunk.id === hunkId)?.start ?? hunk.start;
    const input: ReviewActionInput = {path: file.path, hasOriginal: hunk.end > hunk.start, hasProposed: hunk.newLines > 0,
      before: hunk.before.replace(/\r\n|\r/g, '\n').replace(/\n$/, ''),
      after: draft.replace(/\r\n|\r/g, '\n'), prefix: target.current.slice(0, start).replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n')};
    return {loaded, file, hunk, input, target};
  }
  async reviewActions(uri: vscode.Uri, filePath: string, hunkId: string, draft: string, revision: string) {
    const context = await this.reviewActionContext(uri, filePath, hunkId, draft, revision);
    const actions = getReviewActions(context.input);
    await this.assertRawRequest(uri, context.loaded);
    return actions;
  }
  async transformDraft(uri: vscode.Uri, filePath: string, hunkId: string, draft: string, revision: string, action: ReviewAction) {
    if (action !== 'comment') throw new Error('Unknown proposal action.');
    const context = await this.reviewActionContext(uri, filePath, hunkId, draft, revision);
    const actions = getReviewActions(context.input);
    const selected = actions.find(item => item.id === action);
    if (!selected?.enabled) throw new Error(selected?.reason || 'This action is unavailable for this change.');
    const transformed = applyReviewAction(context.input, action);
    editResolvedPendingRequest(context.loaded, hunkId, transformed);
    await this.assertRawRequest(uri, context.loaded);
    return {draft: transformed, reviewActions: getReviewActions({...context.input, after: transformed})};
  }
  async editPending(uri: vscode.Uri, filePath: string, hunkId: string, draft: string, revision: string) {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before editing a proposal.');
    if (typeof filePath !== 'string' || typeof hunkId !== 'string' || !hunkId || typeof draft !== 'string' || typeof revision !== 'string') {
      throw new Error('Choose a pending change and provide its complete draft text.');
    }
    return this.runExclusive(async () => {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before editing a proposal.');
      await this.prepareReview(uri);
      const loaded = await this.load(uri);
      if (loaded.revision !== revision) throw new Error('The request changed. Review its refreshed contents before editing.');
      const file = loaded.request.files.find(candidate => candidate.path === filePath);
      if (!file) throw new Error('This file is not part of the request.');
      this.assertEditable(loaded, hunkId);
      const target = await this.inspectTarget(uri, file, loaded.decisions, loaded.tracking);
      const edited = editResolvedPendingRequest(loaded, hunkId, draft);
      await this.assertRawRequest(uri, loaded);
      if (!edited.changed) return {changed: false, revision: loaded.revision};
      if (edited.review.expectedTarget !== loaded.resolved.review.expectedTarget) throw new Error('Editing a proposal must preserve accepted source content.');
      const committed = await this.commitReview(uri, loaded, edited.text, 'user', {editedHunkId: hunkId});
      return {changed: true, revision: committed.revision};
    });
  }
  async replacePending(uri: vscode.Uri, filePath: string, revision: string, edits: {hunkId: string; draft: string}[]) {
    return this.runExclusive(async () => {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before replacing proposal text.');
      await this.prepareReview(uri, false);
      const loaded = await this.load(uri);
      if (loaded.revision !== revision || loaded.resolved.request.path !== filePath) {
        throw new Error('The request changed. Review its refreshed contents before replacing.');
      }
      if (!loaded.tracking || isNotebookPath(filePath)) throw new Error('Choose a verified text proposal to replace.');
      const {text, previousIds} = replacePendingDrafts(loaded, edits);
      const conflicts = new Map(loaded.tracking.entries.filter(entry => entry.conflict).map(entry => [entry.hunk.id, entry.conflict]));
      for (const edit of edits) if (conflicts.has(edit.hunkId)) throw new Error(conflicts.get(edit.hunkId));
      if (text === loaded.savedText) return;

      // Removed proposals and same-position inserts can change indices and IDs.
      // Keep tracking tied to each surviving JSON entry, even after manual edits.
      const {review} = this.projection(text, loaded.resolved.review.baseline);
      const mapping: Record<string, string> = {};
      for (const hunk of review.hunks) {
        const previous = previousIds[review.entryIndexByHunkId[hunk.id]!]!;
        if (previous !== hunk.id && loaded.resolved.review.decisions[previous] !== 'pending') {
          throw new Error('Replacement would change an accepted or ignored block.');
        }
        mapping[hunk.id] = previous;
      }
      const tracking = reconfigureTrackedReview(loaded.tracking, review.file, review.decisions, mapping);
      if (tracking.text !== loaded.tracking.text || review.expectedTarget !== loaded.resolved.review.expectedTarget) {
        throw new Error('Replacement must preserve the current original.');
      }
      await this.commitReview(uri, loaded, text, 'user', {restructuredTracking: tracking});
    });
  }
  async refreshOriginal(uri: vscode.Uri, filePath: string, hunkId: string | undefined, rawRevision: string): Promise<number> {
    return this.runExclusive(async () => {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before refreshing a proposal.');
      const raw = await this.readRequest(uri);
      if (raw.fingerprint !== rawRevision || raw.request.path !== filePath) {
        throw new Error('The request changed. Review its refreshed contents before trying again.');
      }
      await this.prepareReview(uri, false);
      const loaded = await this.load(uri);
      if (loaded.fingerprint !== rawRevision || loaded.resolved.request.path !== filePath) {
        throw new Error('The request changed. Review its refreshed contents before trying again.');
      }
      const target = await this.inspectTarget(uri, loaded.request.files[0]!, loaded.decisions, loaded.tracking);
      const tracking = loaded.tracking;
      if (!tracking) throw new Error('This request needs a verified local original before its blocks can be refreshed.');
      if (this.context.workspaceState.get(this.gitOriginalKey(uri, loaded.generation))) {
        if (tracking.entries.some(entry => (hunkId === undefined || entry.hunk.id === hunkId) && entry.conflict)) {
          throw new Error('This request is based on a Git commit. Create a request from the current file to refresh the original.');
        }
        return 0;
      }
      const refreshed = refreshPendingOriginal(loaded.savedText, loaded.resolved.review.baseline, tracking, hunkId);
      if (refreshed.tracking === tracking) return refreshed.skipped;
      if (refreshed.tracking.text !== target.current) throw new Error('The original changed while preparing this refresh. Try again.');
      await this.commitReview(uri, loaded, refreshed.text, 'user', {refreshedOriginal: refreshed});
      return refreshed.skipped;
    });
  }
  async editAndAccept(uri: vscode.Uri, filePath: string, hunkId: string, draft: string, revision: string) {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before accepting a proposal.');
    if (typeof filePath !== 'string' || typeof hunkId !== 'string' || !hunkId || typeof draft !== 'string' || typeof revision !== 'string') {
      throw new Error('Choose a pending change and provide its complete draft text.');
    }
    return this.runExclusive(async () => {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before accepting a proposal.');
      await this.prepareReview(uri);
      const loaded = await this.load(uri);
      if (loaded.revision !== revision) throw new Error('The request changed. Review its refreshed contents before accepting.');
      const file = loaded.request.files.find(candidate => candidate.path === filePath);
      if (!file) throw new Error('This file is not part of the request.');
      this.assertEditable(loaded, hunkId);
      const target = await this.inspectTarget(uri, file, loaded.decisions, loaded.tracking);
      const edited = editResolvedPendingRequest(loaded, hunkId, draft);
      await this.assertRawRequest(uri, loaded);
      if (edited.review.expectedTarget !== loaded.resolved.review.expectedTarget) throw new Error('Editing a proposal must preserve accepted source content.');
      const index = loaded.resolved.review.entryIndexByHunkId[hunkId]!;
      // Returning to the original removes this entry. Never accept its shifted neighbor.
      const removed = edited.request.request.length < loaded.resolved.request.request.length;
      const text = removed ? edited.text : patchRequestStatuses(edited.text, {[index]: 'accepted'});
      this.completionPrompts.delete(uri.toString());
      // The draft and its decision share one source/RR journal and one guarded commit.
      const committed = await this.commitReview(uri, loaded, text, 'user', {editedHunkId: hunkId});
      const completionPrompt = await this.finishCompletedReview(uri, committed, 'user');
      return {changed: true, revision: committed.revision, completionPrompt};
    });
  }
  private async inspectRequestDeletion(uri: vscode.Uri) {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before deleting a request.');
    if (uri.scheme !== 'file' || path.extname(uri.fsPath).toLowerCase() !== '.rr') throw new Error('Choose a local .rr request.');
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder || folder.uri.scheme !== 'file' || !inside(folder.uri.fsPath, uri.fsPath)) throw new Error('The request must be inside an open local workspace.');
    const [root, realRequest, stat] = await Promise.all([fs.realpath(folder.uri.fsPath), fs.realpath(uri.fsPath), fs.lstat(uri.fsPath)]);
    if (stat.isSymbolicLink() || !stat.isFile() || !inside(root, realRequest) ||
        [path.relative(root, realRequest), path.relative(folder.uri.fsPath, uri.fsPath)].some(relative => relative.split(path.sep).some(part => part.toLowerCase() === '.git'))) {
      throw new Error('Delete only a regular .rr file inside its workspace and outside Git metadata.');
    }
    if (await findDirtyFile(uri.fsPath)) throw new Error('Save or undo unsaved .rr edits before deleting this request.');
    return {realRequest, stat};
  }
  private async trashRequest(uri: vscode.Uri, completion?: CompletionBinding, guard?: () => Promise<void>, pdf?: CompletionPdf) {
    const initial = await this.inspectRequestDeletion(uri);
    await guard?.();
    if (pdf) await this.assertCompletionPdf(uri, pdf);
    const latest = await this.inspectRequestDeletion(uri);
    if (initial.realRequest !== latest.realRequest || initial.stat.ino !== latest.stat.ino ||
        initial.stat.size !== latest.stat.size || initial.stat.mtimeMs !== latest.stat.mtimeMs) {
      throw new Error('The .rr request changed while preparing deletion, so it was kept.');
    }
    await vscode.workspace.fs.delete(uri, {recursive: false, useTrash: true});
    // Trash is not atomic. A failed request deletion must keep the PDF. Once
    // the request is gone, always finish its cleanup even if the PDF changed.
    let deletedPdf: vscode.Uri | undefined;
    if (pdf) {
      try {
        await this.assertCompletionPdf(uri, pdf);
        const companion = vscode.Uri.file(uri.fsPath + '.pdf');
        await vscode.workspace.fs.delete(companion, {recursive: false, useTrash: true});
        deletedPdf = companion;
        this.pdfImports.delete(this.pdfFileKey(companion.fsPath));
      } catch (error) {
        void vscode.window.showWarningMessage('The .rr file was deleted, but the review PDF could not be deleted. ' + failure(error));
      }
    }
    this.lastGroups.delete(uri.toString());
    this.completionPrompts.delete(uri.toString());
    this.attemptedPreparation.delete(uri.toString());
    try {
      if (completion) await this.completionRecorder?.(uri, 'deleted', completion);
    } finally {
      try {
        // The RR is definitively gone: retire every baseline generation and
        // recovery journal even if completion-receipt recording failed.
        const keys = [this.storageKey(uri), ...this.context.workspaceState.keys().filter(key => key.startsWith(this.reviewPrefix(uri)))];
        const cleanup = await Promise.allSettled(keys.map(key => this.context.workspaceState.update(key, undefined)));
        const failed = cleanup.find((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failed) throw failed.reason;
        await clearReviewHistory(this.context, this.reviewPrefix(uri));
      } finally {
        const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(({isDirty, input}) => {
          if (isDirty) return false;
          if (input instanceof vscode.TabInputText && input.uri.toString() === uri.toString()) return true;
          return deletedPdf && (input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom) &&
            input.uri.toString() === deletedPdf.toString();
        });
        try { if (tabs.length) await vscode.window.tabGroups.close(tabs, true); }
        finally { this.completed.fire(uri); }
      }
    }
  }
  private async removeCompletedRequest(uri: vscode.Uri, committed: Awaited<ReturnType<ReviewService['load']>>) {
    if (!vscode.workspace.getConfiguration('revisionRequest', uri).get<boolean>('autoDeleteCompleted', false)) return;
    try {
      await this.trashRequest(uri, committed, async () => { await this.assertRequestUnchanged(uri, committed.document, committed.fingerprint); });
    } catch (error) {
      await this.completionRecorder?.(uri, 'failed', committed).catch(() => undefined);
      void vscode.window.showWarningMessage('Review completed, but automatic .rr cleanup could not finish: ' + failure(error));
    }
  }
  async openTarget(requestUri: vscode.Uri, filePath: string, options: vscode.TextDocumentShowOptions = {}) {
    const {request} = await this.load(requestUri);
    const file = request.files.find(item => item.path === filePath);
    if (!file) throw new Error('Unknown request file.');
    const target = await this.targetUri(requestUri, file);
    const showOptions = {viewColumn: vscode.ViewColumn.Active, preserveFocus: true, preview: false, ...options};
    if (isNotebookPath(file.path)) {
      return vscode.window.showNotebookDocument(await vscode.workspace.openNotebookDocument(target), showOptions);
    }
    return vscode.window.showTextDocument(target, showOptions);
  }
  private async originalLine(requestUri: vscode.Uri, filePath: string, hunkId: string, revision: string) {
    const loaded = await this.load(requestUri);
    if (loaded.revision !== revision) throw new Error('The request changed. Refresh the preview before navigating to the original.');
    const file = loaded.request.files.find(item => item.path === filePath);
    if (!file) throw new Error('Unknown request file.');
    const hunks = computeHunks(file), decisions = this.fileDecisions(file, loaded.decisions);
    const index = hunks.findIndex(item => item.id === hunkId), hunk = hunks[index];
    if (!hunk) throw new Error('Choose an existing original line or insertion point in this review.');
    this.assertEditable(loaded, hunkId);
    const target = await this.inspectTarget(requestUri, file, loaded.decisions, loaded.tracking);
    const document = await vscode.workspace.openTextDocument(target.uri);
    await this.assertRequestUnchanged(requestUri, loaded.document, loaded.fingerprint);
    if (document.isDirty || await findDirtyFile(target.uri.fsPath)) throw new Error('Save or undo unsaved original edits before navigating to this request line.');
    if (requestModelText(document.getText()) !== requestModelText(target.current.replace(/^\uFEFF/, ''))) {
      throw new Error('The original changed while opening its line. Refresh the preview and try again.');
    }
    const mapped = loaded.tracking?.entries.find(item => item.hunk.id === hunkId);
    let line = mapped ? target.current.slice(0, mapped.start).split(/\r\n|\r|\n/).length - 1 :
      hunk.oldStart - 1 + hunks.slice(0, index).reduce((offset, item) => offset + (decisions[item.id] === 'accepted' ? item.newLines - item.oldLines : 0), 0);
    // An append to an unterminated file owns the separator before its first line.
    if (mapped && hunk.displayAfter !== undefined && /[\r\n]/.test(target.current[mapped.start] ?? '')) line++;
    const empty = mapped ? mapped.start === mapped.end :
      (decisions[hunk.id] === 'accepted' ? hunk.newLines : hunk.oldLines) === 0;
    if (empty) {
      // Accepted deletions and unapplied insertions point at the next surviving
      // row. At EOF, use the last physical row instead of the trailing blank.
      const last = document.lineCount - (/[\r\n]$/.test(target.current) ? 2 : 1);
      line = Math.min(line, Math.max(0, last));
    }
    if (line < 0 || line >= document.lineCount) throw new Error('The original line is no longer available. Refresh the preview.');
    return {document, line};
  }
  async openTargetLine(requestUri: vscode.Uri, filePath: string, hunkId: string, revision: string,
    viewColumn: vscode.ViewColumn = vscode.ViewColumn.Beside) {
    const navigation = ++this.navigation;
    const {document, line} = await this.originalLine(requestUri, filePath, hunkId, revision);
    if (navigation !== this.navigation) return;
    const position = new vscode.Position(line, 0), selection = new vscode.Range(position, position);
    const editor = await vscode.window.showTextDocument(document, {
      viewColumn, preserveFocus: true, preview: false, selection
    });
    editor.revealRange(selection, vscode.TextEditorRevealType.InCenter);
    return editor;
  }
  async openTargetPdf(requestUri: vscode.Uri, filePath: string, hunkId: string, revision: string,
    viewColumn: vscode.ViewColumn = vscode.ViewColumn.Beside) {
    const navigation = ++this.navigation;
    if (!/\.(?:tex|ltx|latex)$/i.test(filePath)) throw new Error('PDF navigation is available for LaTeX source files only.');
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before using PDF navigation.');
    // Load the source model without showing a TeX editor. Both buttons resolve
    // the same current line, including earlier decisions and manual edits.
    const {document, line} = await this.originalLine(requestUri, filePath, hunkId, revision);
    if (navigation !== this.navigation) return;
    if (!['latex', 'latex-expl3', 'context', 'doctex', 'pweave', 'jlweave', 'rsweave'].includes(document.languageId)) {
      throw new Error('Select a LaTeX language mode for the original file before navigating to its PDF.');
    }
    const folder = vscode.workspace.getWorkspaceFolder(requestUri);
    if (!folder || !vscode.workspace.isTrusted) throw new Error('Trust this workspace before using PDF navigation.');
    const config = vscode.workspace.getConfiguration('latex-workshop', document.uri);
    const source = document.getText();
    await this.sourcePdfs.open({workspaceRoot: folder.uri.fsPath, targetPath: document.uri.fsPath, source,
      line: line + 1, outDir: config.get<string>('latex.outDir'), jobname: config.get<string>('latex.jobname'),
      auxDir: config.get<string>('latex.auxDir')}, viewColumn, async () => {
      if (navigation !== this.navigation) return false;
      const current = await this.originalLine(requestUri, filePath, hunkId, revision);
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before using PDF navigation.');
      if (current.line !== line || current.document.uri.toString() !== document.uri.toString() || current.document.getText() !== source) {
        throw new Error('The original changed while locating its PDF. Refresh the preview and try again.');
      }
      return navigation === this.navigation;
    });
  }
  async snapshots(requestUri: vscode.Uri, filePath: string, revision: string) {
    const loaded = await this.load(requestUri);
    if (loaded.revision !== revision) throw new Error('The request changed. Open the comparison again.');
    const file = loaded.request.files.find(item => item.path === filePath);
    if (!file) throw new Error('Unknown request file.');
    const target = await this.inspectTarget(requestUri, file, loaded.decisions, loaded.tracking);
    const tracking = loaded.tracking ?? createTrackedReview(file, this.fileDecisions(file, loaded.decisions));
    const changes = Object.fromEntries(tracking.entries.filter(entry => entry.decision === 'pending').map(entry => [entry.hunk.id, 'accepted' as Decision]));
    return {before: target.current, after: transitionTrackedReview(tracking, changes).text};
  }

}

class SnapshotProvider implements vscode.TextDocumentContentProvider {
  private readonly values = new Map<string, string>();
  provideTextDocumentContent(uri: vscode.Uri) { return this.values.get(uri.toString()) ?? ''; }
  put(label: string, value: string) {
    const id = createHash('sha256').update(value).digest('hex').slice(0, 16);
    const uri = vscode.Uri.from({scheme: 'rr-snapshot', path: '/' + label, query: id});
    this.values.set(uri.toString(), value);
    return uri;
  }
}

export class ReviewEditor implements vscode.Disposable, vscode.WebviewPanelSerializer {
  readyCount = 0;
  activeUri: vscode.Uri | undefined;
  private sourceOnlyUri: string | undefined;
  private sourceOnlyDocument: vscode.TextDocument | undefined;
  private activeSourceDocument: vscode.TextDocument | undefined;
  private autoPreviewTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly changeRequested = new WeakMap<vscode.WebviewPanel, {hunkId?: string}>();
  private readonly seenSourceDocuments = new WeakSet<vscode.TextDocument>();
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  private readonly unboundPanels = new Set<vscode.WebviewPanel>();
  private readonly opening = new Map<string, Promise<void>>();
  private readonly quickReview = new Map<vscode.WebviewPanel, {ready: boolean; enabled: boolean; requested?: boolean; sent?: boolean}>();
  constructor(private readonly context: vscode.ExtensionContext, private readonly service: ReviewService, private readonly snapshots: SnapshotProvider) {}
  dispose() {
    clearTimeout(this.autoPreviewTimer);
    for (const panel of this.panels.values()) panel.dispose();
    for (const panel of this.unboundPanels) panel.dispose();
  }
  private webviewOptions(): vscode.WebviewOptions {
    return {enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media'), vscode.Uri.file(__dirname)]};
  }
  async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown): Promise<void> {
    let uri: vscode.Uri | undefined;
    if (state && typeof state === 'object' && typeof (state as Record<string, unknown>).requestUri === 'string') {
      try {
        const candidate = vscode.Uri.parse((state as {requestUri: string}).requestUri, true);
        const folder = vscode.workspace.getWorkspaceFolder(candidate);
        if (candidate.scheme === 'file' && candidate.path.endsWith('.rr') && !candidate.query && !candidate.fragment &&
            folder?.uri.scheme === 'file') uri = candidate;
      } catch { /* Legacy or malformed state must never guess a request from its title. */ }
    }
    if (!uri) {
      panel.webview.options = {enableScripts: false, localResourceRoots: []};
      panel.webview.html = getReviewRestoreErrorHtml();
      this.unboundPanels.add(panel);
      if (panel.active) { this.activeUri = undefined; this.syncQuickReviewContext(); }
      const viewListener = panel.onDidChangeViewState(event => {
        if (event.webviewPanel.active) { this.activeUri = undefined; this.syncQuickReviewContext(); }
      });
      panel.onDidDispose(() => { this.unboundPanels.delete(panel); viewListener.dispose(); });
      return;
    }
    const existing = this.panels.get(uri.toString());
    if (existing && existing !== panel) {
      if (panel.active) existing.reveal(panel.viewColumn, false);
      panel.dispose();
      return;
    }
    panel.title = path.basename(uri.fsPath) + ' — Preview';
    panel.webview.options = this.webviewOptions();
    this.panels.set(uri.toString(), panel);
    if (panel.active) this.activeUri = uri;
    this.connect(uri, panel);
  }
  private activeReviewPanel(): [string, vscode.WebviewPanel] | undefined {
    if ([...this.unboundPanels].some(panel => panel.active)) return undefined;
    return [...this.panels].find(([, panel]) => panel.active);
  }
  private syncQuickReviewContext() {
    const panel = this.activeUri ? this.panels.get(this.activeUri.toString()) : undefined;
    void vscode.commands.executeCommand('setContext', 'revisionRequest.quickReviewActive', Boolean(panel && this.quickReview.get(panel)?.enabled));
  }
  private async deliverFirstChange(panel: vscode.WebviewPanel) {
    const location = this.changeRequested.get(panel);
    if (!this.quickReview.get(panel)?.ready || !location) return;
    this.changeRequested.delete(panel);
    await panel.webview.postMessage({type: 'revealFirstChange', ...location});
  }
  private async deliverQuickReview(panel: vscode.WebviewPanel) {
    const mode = this.quickReview.get(panel);
    if (!mode?.ready || mode.requested === undefined) return;
    mode.sent = true;
    await panel.webview.postMessage({type: 'toggleQuickReview', enabled: mode.requested});
  }
  /** Sidebar focus does not change the last selected request. New previews start only after ready. */
  async toggleQuickReview(uri?: vscode.Uri): Promise<void> {
    let target = uri;
    if (!target && this.activeUri && this.panels.has(this.activeUri.toString())) target = this.activeUri;
    if (!target) target = (await vscode.window.showOpenDialog({
      title: 'Open a request for Quick Review', openLabel: 'Quick Review',
      filters: {'Revision Request': ['rr']}, canSelectMany: false, canSelectFiles: true, canSelectFolders: false,
    }))?.[0];
    if (!target) return;
    if (target.scheme !== 'file' || !target.path.endsWith('.rr') || !vscode.workspace.getWorkspaceFolder(target)) {
      throw new Error('Choose a local .rr request inside an open workspace.');
    }
    const existing = this.panels.get(target.toString());
    // Sidebar focus can make the selected preview inactive without hiding it.
    // Return focus without treating a mode toggle as a fresh request opening.
    const selectedVisible = existing && (existing.active || (existing.visible && this.activeUri?.toString() === target.toString()));
    if (selectedVisible) {
      if (!existing.active) existing.reveal(existing.viewColumn, false);
    } else await this.openPreview(target);
    const panel = this.panels.get(target.toString());
    if (!panel) return;
    const mode = this.quickReview.get(panel)!;
    mode.requested = existing ? !(mode.requested ?? mode.enabled) : true;
    mode.sent = false;
    await this.deliverQuickReview(panel);
  }
  toggleLayout(uri?: vscode.Uri) { return this.sendPreviewAction('toggleLayout', uri); }
  findInReview(uri?: vscode.Uri) { return this.sendPreviewAction('showFind', uri); }
  private async sendPreviewAction(type: 'toggleLayout' | 'showFind', uri?: vscode.Uri): Promise<void> {
    const active = this.activeReviewPanel();
    if (!active || (uri && uri.scheme !== 'file' && uri.scheme !== 'webview-panel') ||
        (uri?.scheme === 'file' && uri.toString() !== active[0])) return;
    await active[1].webview.postMessage({type});
  }
  async openSource(uri?: vscode.Uri) {
    // Editor-title commands receive VS Code's virtual panel resource. The
    // active panel's bound request is the source, never that synthetic URI.
    const activePanel = uri?.scheme === 'webview-panel' ? this.activeReviewPanel() : undefined;
    const target = uri?.scheme === 'webview-panel' ? (activePanel ? vscode.Uri.parse(activePanel[0]) : undefined) : uri ?? this.activeUri;
    if (!target) return;
    if (target.scheme !== 'file' || !target.path.endsWith('.rr')) throw new Error('Choose a local .rr request.');
    this.suppressSource(target);
    await vscode.window.showTextDocument(target, {viewColumn: vscode.ViewColumn.Active, preserveFocus: false, preview: false});
  }
  async openDiff(uri: vscode.Uri, filePath?: string, revision?: string) {
    if (filePath === undefined || revision === undefined) {
      const state = await this.service.getState(uri);
      if (state.error) throw new Error(state.error);
      const file = state.files[0];
      if (!file) throw new Error('This request has no file to compare.');
      filePath = file.path;
      revision = state.revision;
    }
    const content = await this.service.snapshots(uri, filePath, revision);
    const name = path.basename(filePath);
    await vscode.commands.executeCommand('vscode.diff',
      this.snapshots.put('current/' + name, content.before),
      this.snapshots.put('proposed/' + name, content.after),
      'Revision Request: ' + filePath, {preview: true});
  }
  private previewMode(uri: vscode.Uri): 'always' | 'once' | 'manual' {
    const config = vscode.workspace.getConfiguration('revisionRequest', uri);
    const explicit = (key: string) => {
      const value = config.inspect(key);
      return value && [value.globalValue, value.workspaceValue, value.workspaceFolderValue,
        value.globalLanguageValue, value.workspaceLanguageValue, value.workspaceFolderLanguageValue]
        .some(item => item !== undefined);
    };
    // Keep an explicitly chosen legacy workflow until the new setting is chosen.
    if (!explicit('previewMode') && explicit('previewOnOpen')) {
      return config.get<boolean>('previewOnOpen', true) ? 'once' : 'manual';
    }
    const mode = config.get<string>('previewMode', 'always');
    return mode === 'once' || mode === 'manual' ? mode : 'always';
  }
  private suppressSource(uri: vscode.Uri) {
    this.sourceOnlyUri = uri.toString();
    this.sourceOnlyDocument = vscode.workspace.textDocuments.find(document => document.uri.toString() === this.sourceOnlyUri);
  }
  autoPreview(editor: vscode.TextEditor | undefined) {
    clearTimeout(this.autoPreviewTimer);
    this.activeSourceDocument = editor?.document;
    // Undefined accompanies focus moving into a webview or transient editor
    // changes. It must not revoke an explicit Open RR as JSON escape.
    if (!editor) return;
    const document = editor.document, uri = document.uri;
    if (this.sourceOnlyUri !== uri.toString() || (this.sourceOnlyDocument && this.sourceOnlyDocument !== document)) {
      this.sourceOnlyUri = undefined;
      this.sourceOnlyDocument = undefined;
    }
    if (uri.scheme !== 'file' || !uri.path.endsWith('.rr')) return;
    if (this.sourceOnlyUri === uri.toString()) {
      this.sourceOnlyDocument = document;
      this.seenSourceDocuments.add(document);
      return;
    }
    // VS Code may activate the source before notifying that its preview closed.
    // Let that handoff finish before deciding whether to open another preview.
    this.autoPreviewTimer = setTimeout(() => {
      this.autoPreviewTimer = undefined;
      if (this.activeSourceDocument !== document || this.sourceOnlyUri === uri.toString()) return;
      const mode = this.previewMode(uri);
      if (mode === 'manual' || (mode === 'once' && this.seenSourceDocuments.has(document))) return;
      this.seenSourceDocuments.add(document);
      void this.openPreview(uri).catch(error => {
        this.seenSourceDocuments.delete(document);
        void vscode.window.showErrorMessage(failure(error));
      });
    }, 0);
  }
  async openPreview(uri: vscode.Uri): Promise<void> {
    const key = uri.toString();
    const existing = this.opening.get(key);
    if (existing) return existing;
    const pending = this.showPreview(uri);
    this.opening.set(key, pending);
    try { await pending; } finally { this.opening.delete(key); }
  }
  async openPdfChange(uri: vscode.Uri, location: PdfChangeLocation): Promise<void> {
    const {requestIdentity, hunkId, entryIndex, pdfColumn} = location;
    const opening = this.opening.get(uri.toString());
    if (opening) await opening;
    const state = await this.service.getState(uri, false, 'observe');
    if (state.error) throw new Error(state.error);
    // A PDF includes only pending changes. Never use its position as the index in the full request.
    if (state.requestIdentity !== requestIdentity ||
        !state.files[0]?.hunks.some(hunk => hunk.id === hunkId && hunk.entryIndex === entryIndex)) {
      throw new Error('The saved .rr no longer matches this PDF change. Generate a new review PDF.');
    }
    const viewColumn = pdfColumn && pdfColumn > 0 && pdfColumn < vscode.ViewColumn.Nine
      ? pdfColumn + 1 : vscode.ViewColumn.Beside;
    await this.showPreview(uri, {viewColumn, hunkId});
  }
  private async showPreview(uri: vscode.Uri, target?: {viewColumn: vscode.ViewColumn; hunkId: string}) {
    if (uri.scheme !== 'file' || !uri.path.endsWith('.rr')) throw new Error('Choose a local .rr request.');
    this.activeUri = uri;
    this.sourceOnlyUri = undefined;
    this.sourceOnlyDocument = undefined;
    const key = uri.toString();
    let panel = this.panels.get(key);
    try {
      if (!panel) {
        panel = vscode.window.createWebviewPanel(
          VIEW, path.basename(uri.fsPath) + ' — Preview',
          {viewColumn: target?.viewColumn ?? vscode.ViewColumn.Active, preserveFocus: Boolean(target)},
          {...this.webviewOptions(), retainContextWhenHidden: true, enableFindWidget: false}
        );
        this.panels.set(key, panel);
        this.connect(uri, panel);
      }
      panel.reveal(target?.viewColumn ?? panel.viewColumn, Boolean(target));
      this.changeRequested.set(panel, target ? {hunkId: target.hunkId} : {});
      await this.deliverFirstChange(panel);
    } catch (error) {
      if (panel && this.panels.get(key) === panel) this.panels.delete(key);
      panel?.dispose();
      if (this.activeUri?.toString() === key) this.activeUri = undefined;
      throw error;
    }
  }
  private rememberSourceDocument(uri: vscode.Uri) {
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.toString() === uri.toString()) this.seenSourceDocuments.add(document);
    }
  }
  private connect(uri: vscode.Uri, panel: vscode.WebviewPanel) {
    this.rememberSourceDocument(uri);
    this.quickReview.set(panel, {ready: false, enabled: false});
    this.syncQuickReviewContext();
    let generation = 0;
    let disposed = false;
    let panelWasActive = panel.active;
    let panelWasVisible = panel.visible;
    let actionError: string | undefined;
    let pdfActionError: string | undefined;
    // Diagnostics stay in this preview only. Never copy arbitrary webview text.
    let lastPdfResult: (PdfGenerationResult & {buildId: string}) | undefined;
    let replayPdfOnReveal = false;
    const showPdfResult = (result: PdfGenerationResult & {buildId: string}) => {
      lastPdfResult = result.outcome === 'failed'
        ? {...result, log: result.log || result.error || 'The build stopped without an error message.'} : result;
      if (!panel.visible) replayPdfOnReveal = true;
      return panel.webview.postMessage({type: 'pdfGenerationResult', ...lastPdfResult});
    };
    // A retained webview can miss progress while hidden or send Stop after the job settled.
    const syncPdfBuild = async (stoppedBuildId?: string) => {
      const progress = this.service.getPdfGenerationProgress(uri);
      if (progress) {
        await panel.webview.postMessage({type: 'pdfGenerationProgress', progress});
      } else {
        if (lastPdfResult && (!stoppedBuildId || lastPdfResult.buildId === stoppedBuildId)) await showPdfResult(lastPdfResult);
        else await panel.webview.postMessage({type: 'pdfGenerationProgress', progress: null,
          ...(stoppedBuildId && {buildId: stoppedBuildId})});
        await update(true, true);
      }
    };
    let refreshRequested = false;
    let refreshTask: Promise<void> | undefined;
    let notifiedBusy = false;
    let lastPostedFingerprint: string | undefined;
    let deliveries = 0, forcedDelivery = 0, fulfilledDelivery = 0;
    // The live source is used by the closed review summary only. Keep the full
    // service response for other callers without sending a second copy to the panel.
    const previewState = async () => {
      const state = await this.service.getState(uri);
      if (!state.closed) for (const file of state.files) delete file.currentText;
      return state;
    };
    const update = (invalidate = true, force = false): Promise<void> => {
      if (disposed) return Promise.resolve();
      if (invalidate) ++generation;
      if (force) ++forcedDelivery;
      if (this.service.busy) {
        refreshRequested = true;
        // Writes can emit several document and filesystem events. Keep the
        // verified rows visible until the transaction has finished.
        if (!notifiedBusy) {
          notifiedBusy = true;
          void panel.webview.postMessage({type: 'busy', busy: true});
        }
        return refreshTask ?? Promise.resolve();
      }
      if (refreshTask) {
        if (invalidate) refreshRequested = true;
        return refreshTask;
      }
      refreshRequested = true;
      refreshTask = Promise.resolve().then(async () => {
        try {
          while (refreshRequested && !disposed && !this.service.busy) {
            refreshRequested = false;
            const requested = generation;
            const state = await previewState();
            if (disposed || this.service.busy || requested !== generation) continue;
            this.rememberSourceDocument(uri);
            if (actionError) state.error = actionError;
            if (pdfActionError) state.pdfReview = {supported: false, available: false, filename: path.basename(uri.fsPath) + '.pdf',
              ...state.pdfReview, error: pdfActionError, canApply: false};
            // Disk/document notifications can arrive again after a write has
            // finished. Verify them, but do not redraw identical review rows.
            const fingerprint = requestFingerprint(JSON.stringify(state));
            if (fingerprint === lastPostedFingerprint && !notifiedBusy && forcedDelivery === fulfilledDelivery) continue;
            notifiedBusy = false;
            lastPostedFingerprint = fingerprint; fulfilledDelivery = forcedDelivery; deliveries++;
            await panel.webview.postMessage(state);
          }
        } finally { refreshTask = undefined; }
      });
      return refreshTask;
    };
    const disposables = [
      this.service.onDidChangePdfGeneration(event => {
        if (!disposed && event.uri.toString() === uri.toString()) {
          if (event.progress) lastPdfResult = undefined;
          if (!panel.visible) replayPdfOnReveal = true;
          void panel.webview.postMessage({type: 'pdfGenerationProgress', progress: event.progress,
            ...(event.buildId && {buildId: event.buildId})});
        }
      }),
      this.service.onDidFinishPdfGeneration(event => {
        if (!disposed && event.uri.toString() === uri.toString()) {
          const {buildId, outcome, stage, error, log, warnings} = event;
          void showPdfResult({buildId, outcome, stage, error, log, warnings});
        }
      }),
      this.service.onDidChange(() => { pdfActionError = undefined; void update(); }),
      this.service.onDidDeleteRequest(deleted => {
        if (deleted.toString() === uri.toString()) {
          if (this.sourceOnlyUri === uri.toString()) this.sourceOnlyUri = undefined;
          panel.dispose();
        }
      }),
      panel.onDidChangeViewState(event => {
        const {active, visible} = event.webviewPanel;
        // A PDF in another editor group can take focus without hiding this preview.
        if (visible && (!panelWasVisible || (active && !panelWasActive))) {
          void panel.webview.postMessage({type: 'previewVisible'});
          if (replayPdfOnReveal) {
            replayPdfOnReveal = false;
            void syncPdfBuild();
          }
        } else if (!visible && panelWasVisible) {
          void panel.webview.postMessage({type: 'previewHidden'});
        }
        panelWasVisible = visible;
        panelWasActive = active;
        if (panelWasActive) { this.activeUri = uri; this.syncQuickReviewContext(); }
      }),
      panel.webview.onDidReceiveMessage(async message => {
        if (!message || typeof message.type !== 'string') return;
        if (message.type === 'checkPdfGeneration') {
          const {buildId, checkId} = message;
          if (disposed || typeof buildId !== 'string' || !buildId || buildId.length > 128 ||
              !Number.isSafeInteger(checkId) || checkId < 1 ||
              Object.keys(message).some(key => !['type', 'buildId', 'checkId'].includes(key))) return;
          // Answer even while the build owns the review queue. A duplicate click may
          // have joined an existing job with a different ID on this same request.
          const progress = this.service.getPdfGenerationProgress(uri) ?? null;
          const result = !progress && lastPdfResult?.buildId === buildId ? lastPdfResult : undefined;
          await panel.webview.postMessage({type: 'pdfGenerationStatus', buildId, checkId,
            progress, result, busy: Boolean(this.service.busy)});
          if (!progress && !this.service.busy) await update(true, true);
          return;
        }
        if (message.type === 'cancelReviewPdf' || message.type === 'copyPdfBuildLog') {
          const {buildId} = message;
          if (disposed || typeof buildId !== 'string' || !buildId || buildId.length > 128 ||
              Object.keys(message).some(key => key !== 'type' && key !== 'buildId')) return;
          if (message.type === 'cancelReviewPdf') {
            if (!this.service.cancelReviewPdf(uri, buildId)) await syncPdfBuild(buildId);
          } else {
            let ok = false;
            if (lastPdfResult?.outcome === 'failed' && lastPdfResult.buildId === buildId && lastPdfResult.log) {
              try { await vscode.env.clipboard.writeText(lastPdfResult.log); ok = true; }
              catch { /* The selectable log remains available for manual copy. */ }
            }
            if (!disposed) await panel.webview.postMessage({type: 'pdfBuildLogCopied', buildId, ok});
          }
          return;
        }
        if (message.type === 'quickReviewState') {
          if (typeof message.enabled !== 'boolean' || Object.keys(message).some(key => !['type', 'enabled', 'initial'].includes(key)) ||
              (message.initial !== undefined && (message.initial !== true || message.enabled !== false))) return;
          const mode = this.quickReview.get(panel);
          if (mode) {
            mode.enabled = message.enabled;
            if (message.initial === true) {
              // A reloaded webview starts disarmed. A sidebar request may have
              // reached its old context, so retain it for delivery after ready.
              mode.ready = false; mode.sent = false;
            } else if (mode.sent) { mode.requested = undefined; mode.sent = false; }
            if (this.activeUri?.toString() === uri.toString()) this.syncQuickReviewContext();
          }
          return;
        }
        if (message.type === 'reviewActions' || message.type === 'transformDraft') {
          const response = {type: message.type === 'transformDraft' ? 'transformResult' : 'reviewActionsResult', editId: message.editId};
          try {
            const allowed = ['type', 'filePath', 'hunkId', 'draft', 'revision', 'editId', ...(message.type === 'transformDraft' ? ['action'] : [])];
            if (typeof message.editId !== 'string' || Object.keys(message).some(key => !allowed.includes(key))) throw new Error('Invalid proposal menu action.');
            if (message.type === 'transformDraft' && message.action !== 'comment') throw new Error('Unknown proposal action.');
            const result = message.type === 'transformDraft'
              ? await this.service.transformDraft(uri, message.filePath, message.hunkId, message.draft, message.revision, message.action)
              : {reviewActions: await this.service.reviewActions(uri, message.filePath, message.hunkId, message.draft, message.revision)};
            if (!disposed) await panel.webview.postMessage({...response, ...result});
          } catch (error) {
            if (!disposed) await panel.webview.postMessage({...response, error: failure(error)});
          }
          return; // A local draft must not trigger a preview refresh or any file write.
        }
        const deliveriesBeforeAction = deliveries;
        if (message.type === 'replacePending') {
          const {replaceId, filePath, revision, edits} = message;
          let error: string | undefined;
          try {
            if (typeof replaceId !== 'string' || !replaceId || replaceId.length > 128 ||
                typeof filePath !== 'string' || typeof revision !== 'string' ||
                Object.keys(message).some(key => !['type', 'replaceId', 'filePath', 'revision', 'edits'].includes(key))) {
              throw new Error('Invalid proposal replacement.');
            }
            actionError = undefined;
            await this.service.replacePending(uri, filePath, revision, edits);
          } catch (reason) { error = failure(reason); }
          // Refresh the offsets and hunk ids before enabling the next replacement.
          await update(false, deliveries === deliveriesBeforeAction);
          if (!disposed) await panel.webview.postMessage({type: 'replaceResult', replaceId, ok: error === undefined, error});
          return;
        }
        const hadError = Boolean(actionError || pdfActionError);
        let editResult: Awaited<ReturnType<ReviewService['editPending']>> | undefined;
        let decisionResult: Awaited<ReturnType<ReviewService['decide']>>;
        let completionSucceeded = false;
        let quickDecisionSucceeded = false;
        const validQuickDecisionId = typeof message.quickDecisionId === 'string' && message.quickDecisionId.length > 0 && message.quickDecisionId.length <= 128;
        let pdfGenerationStarted = false;
        try {
          actionError = undefined; pdfActionError = undefined;
          switch (message.type) {
            case 'ready':
              // Reloads can miss the hide event sent to the previous webview context.
              if (!panel.visible) await panel.webview.postMessage({type: 'previewHidden'});
              this.readyCount++;
              this.quickReview.get(panel)!.ready = true;
              {
                const progress = this.service.getPdfGenerationProgress(uri);
                if (progress) {
                  // PDF generation never modifies the source/request. A new or
                  // reloaded panel can read one initial state while it runs.
                  // Stage messages themselves never request full review state.
                  const state = await previewState();
                  if (disposed) return;
                  // Do not replay an old busy snapshot after completion.
                  // The normal settled refresh below owns that state.
                  if (this.service.getPdfGenerationProgress(uri)) {
                    await panel.webview.postMessage(state);
                    lastPostedFingerprint = requestFingerprint(JSON.stringify(state));
                    deliveries++;
                    const currentProgress = this.service.getPdfGenerationProgress(uri);
                    if (currentProgress) await panel.webview.postMessage({type: 'pdfGenerationProgress', progress: currentProgress});
                  }
                } else if (lastPdfResult?.outcome === 'failed') {
                  await showPdfResult(lastPdfResult);
                }
              }
              break;
            case 'decide':
            case 'decideFile':
              if (typeof message.filePath !== 'string' || typeof message.revision !== 'string' ||
                  (message.decision !== 'accepted' && message.decision !== 'ignored') ||
                  (message.type === 'decide' && typeof message.hunkId !== 'string') ||
                  (message.quickDecisionId !== undefined && (message.type !== 'decide' || !validQuickDecisionId))) throw new Error('Invalid review action.');
              if (message.includeIgnored !== undefined || message.rememberScope !== undefined) {
                if (message.type !== 'decideFile' || message.decision !== 'accepted' ||
                    (message.includeIgnored !== undefined && message.includeIgnored !== true) ||
                    (message.rememberScope !== undefined && message.rememberScope !== true) ||
                    Object.keys(message).some(key => !['type','filePath','decision','revision','includeIgnored','rememberScope'].includes(key))) {
                  throw new Error('Invalid Accept all scope.');
                }
                decisionResult = await this.service.decide(uri, message.filePath, undefined, 'accepted', message.revision, 'user', undefined,
                  {includeIgnored: message.includeIgnored === true, rememberScope: message.rememberScope === true});
              } else {
                decisionResult = await this.service.decide(uri, message.filePath, message.type === 'decide' ? message.hunkId : undefined, message.decision, message.revision);
              }
              quickDecisionSucceeded = true;
              break;
            case 'decideGroup': {
              const field = message.decision === 'pending' ? 'groupId' : 'hunkIds';
              if (typeof message.filePath !== 'string' || !message.filePath || typeof message.revision !== 'string' || !message.revision ||
                  !validGroupChoice(message.decision, message[field]) ||
                  Object.keys(message).some(key => !['type', 'filePath', 'revision', 'decision', field].includes(key))) {
                throw new Error('Invalid group selection.');
              }
              decisionResult = await this.service.decideGroup(uri, message.filePath, message.decision, message[field], message.revision);
              break;
            }
            case 'decideNotebookCell':
              if (typeof message.filePath !== 'string' || !message.filePath || typeof message.groupId !== 'string' || !message.groupId ||
                  typeof message.revision !== 'string' || !message.revision ||
                  !['pending', 'accepted', 'ignored'].includes(message.decision) ||
                  Object.keys(message).some(key => !['type', 'filePath', 'groupId', 'decision', 'revision'].includes(key))) {
                throw new Error('Invalid notebook review action.');
              }
              decisionResult = await this.service.decideNotebookCell(uri, message.filePath, message.groupId, message.decision, message.revision);
              break;
            case 'decideNotebookLine':
              if (typeof message.filePath !== 'string' || !message.filePath || typeof message.groupId !== 'string' || !message.groupId ||
                  typeof message.actionId !== 'string' || !message.actionId || typeof message.revision !== 'string' || !message.revision ||
                  !['pending', 'accepted', 'ignored'].includes(message.decision) ||
                  Object.keys(message).some(key => !['type', 'filePath', 'groupId', 'actionId', 'decision', 'revision'].includes(key))) {
                throw new Error('Invalid notebook source-line action.');
              }
              decisionResult = await this.service.decideNotebookLine(uri, message.filePath, message.groupId, message.actionId, message.decision, message.revision);
              break;
            case 'acceptThrough':
              if (typeof message.filePath !== 'string' || typeof message.hunkId !== 'string' || !message.hunkId ||
                  typeof message.revision !== 'string' ||
                  (('draft' in message || 'editId' in message) &&
                    (typeof message.draft !== 'string' || typeof message.editId !== 'string' || !message.editId)) ||
                  Object.keys(message).some(key => !['type', 'filePath', 'hunkId', 'revision', 'draft', 'editId'].includes(key))) {
                throw new Error('Invalid acceptance range.');
              }
              {
                const accepted = await this.service.acceptThrough(uri, message.filePath, message.hunkId, message.revision, message.draft);
                if (message.editId !== undefined) editResult = {changed: accepted.changed, revision: accepted.revision};
                if (accepted.completionPrompt) decisionResult = {completionPrompt: accepted.completionPrompt};
              }
              break;
            case 'generateReviewPdf':
            case 'regenerateReviewPdf':
            case 'importPdfReview':
            case 'applyPdfReview': {
              const generating = message.type === 'generateReviewPdf' || message.type === 'regenerateReviewPdf';
              if (typeof message.revision !== 'string' || !message.revision ||
                  Object.keys(message).some(key => !['type', 'revision', ...(generating ? ['buildId'] : message.type === 'applyPdfReview' ? ['pdfHash'] : [])].includes(key)) ||
                  (message.buildId !== undefined && (typeof message.buildId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(message.buildId))) ||
                  (message.type === 'applyPdfReview' && (typeof message.pdfHash !== 'string' || !/^[a-f0-9]{64}$/.test(message.pdfHash)))) {
                throw new Error('Invalid PDF review action.');
              }
              if (message.type === 'applyPdfReview') decisionResult = await this.service.applyPdfReview(uri, message.revision, message.pdfHash);
              else if (message.type === 'importPdfReview') decisionResult = await this.service.importPdfReview(uri, message.revision);
              else {
                pdfGenerationStarted = true;
                await this.service.generateReviewPdf(uri, message.revision, message.buildId);
              }
              break;
            }
            case 'undo':
              if (typeof message.filePath !== 'string' || typeof message.revision !== 'string' ||
                  typeof message.hunkId !== 'string' ||
                  (message.quickDecisionId !== undefined && (!validQuickDecisionId || message.decision !== 'pending'))) throw new Error('Invalid undo action.');
              await this.service.undo(uri, message.filePath, message.hunkId, message.revision);
              quickDecisionSucceeded = true;
              break;
            case 'startNewReview': {
              if (typeof message.filePath !== 'string' || !message.filePath || typeof message.revision !== 'string' || !message.revision ||
                  Object.keys(message).some(key => !['type', 'filePath', 'revision'].includes(key))) throw new Error('Invalid new review action.');
              const history = await this.service.startNewReview(uri, message.filePath, message.revision);
              if (history) void vscode.window.showInformationMessage('New review started. Previous request saved as ' + path.basename(history));
              break;
            }
            case 'cleanRequest':
              if (typeof message.filePath !== 'string' || !message.filePath || typeof message.revision !== 'string' || !message.revision ||
                  Object.keys(message).some(key => !['type', 'filePath', 'revision'].includes(key))) throw new Error('Invalid Clean action.');
              await this.service.cleanRequest(uri, message.filePath, message.revision);
              break;
            case 'undoFile':
              if (typeof message.filePath !== 'string' || !message.filePath || typeof message.revision !== 'string' || !message.revision ||
                  Object.keys(message).some(key => !['type', 'filePath', 'revision'].includes(key))) throw new Error('Invalid pending-all action.');
              await this.service.undoFile(uri, message.filePath, message.revision);
              break;
            case 'editPending':
              if (typeof message.filePath !== 'string' || typeof message.hunkId !== 'string' || !message.hunkId ||
                  typeof message.draft !== 'string' || typeof message.revision !== 'string' || typeof message.editId !== 'string' ||
                  Object.keys(message).some(key => !['type', 'filePath', 'hunkId', 'draft', 'revision', 'editId'].includes(key))) {
                throw new Error('Invalid proposal edit.');
              }
              editResult = await this.service.editPending(uri, message.filePath, message.hunkId, message.draft, message.revision);
              break;
            case 'editAndAccept':
              if (typeof message.filePath !== 'string' || typeof message.hunkId !== 'string' ||
                  typeof message.draft !== 'string' || typeof message.revision !== 'string' || typeof message.editId !== 'string' ||
                  Object.keys(message).some(key => !['type', 'filePath', 'hunkId', 'draft', 'revision', 'editId'].includes(key))) {
                throw new Error('Invalid proposal acceptance.');
              }
              {
                const accepted = await this.service.editAndAccept(uri, message.filePath, message.hunkId, message.draft, message.revision);
                editResult = {changed: accepted.changed, revision: accepted.revision};
                if (accepted.completionPrompt) decisionResult = {completionPrompt: accepted.completionPrompt};
              }
              break;
            case 'ignoreEdited':
              if (typeof message.filePath !== 'string' || typeof message.hunkId !== 'string' || !message.hunkId ||
                  typeof message.revision !== 'string' || typeof message.editId !== 'string' ||
                  Object.keys(message).some(key => !['type', 'filePath', 'hunkId', 'revision', 'editId'].includes(key))) {
                throw new Error('Invalid proposal ignore action.');
              }
              {
                const ignored = await this.service.decide(uri, message.filePath, message.hunkId, 'ignored', message.revision);
                editResult = {changed: true, revision: (await this.service.getState(uri, false)).revision};
                decisionResult = ignored;
              }
              break;
            case 'resolveCompletion':
              if (Object.keys(message).some(key => !['type', 'completionId', 'revision', 'deleteRequest', 'rememberChoice', 'deletePdf'].includes(key))) {
                throw new Error('Invalid completed-request choice.');
              }
              await this.service.resolveCompletion(uri, message.completionId, message.revision, message.deleteRequest, message.rememberChoice, message.deletePdf);
              completionSucceeded = true;
              break;
            case 'deleteRequest': await this.service.deleteRequest(uri); break;
            case 'refreshOriginal': {
              if (typeof message.filePath !== 'string' || !message.filePath ||
                  typeof message.rawRevision !== 'string' || !/^[a-f0-9]{64}$/.test(message.rawRevision) ||
                  Object.keys(message).some(key => !['type', 'filePath', 'rawRevision'].includes(key))) {
                throw new Error('Invalid original refresh.');
              }
              const skipped = await this.service.refreshOriginal(uri, message.filePath, undefined, message.rawRevision);
              if (skipped) actionError = 'Skipped ' + skipped + (skipped === 1 ? ' change' : ' changes') +
                ' that could not be refreshed safely. Review the remaining conflicts.';
              break;
            }
            case 'openTargetLine':
            case 'openTargetPdf':
            case 'openPdfReview': {
              if (message.type === 'openPdfReview' && Object.keys(message).length === 1) {
                await this.service.openPdfReview(uri); break;
              }
              if (typeof message.filePath !== 'string' || !message.filePath || typeof message.hunkId !== 'string' || !message.hunkId ||
                  typeof message.revision !== 'string' || !message.revision ||
                  Object.keys(message).some(key => !['type', 'filePath', 'hunkId', 'revision'].includes(key))) {
                throw new Error(message.type === 'openPdfReview' ? 'Invalid PDF view action.' : 'Invalid original-line navigation.');
              }
              // Numeric columns span detached windows. Beside resolves in the
              // active window, even when its last group has no right neighbor.
              // Keep an explicit target for messages from an inactive preview.
              const column = !panel.active && panel.viewColumn && panel.viewColumn > 0 && panel.viewColumn < vscode.ViewColumn.Nine
                ? panel.viewColumn + 1 : vscode.ViewColumn.Beside;
              if (message.type === 'openPdfReview') {
                const restoreFocus = panel.active;
                await this.service.openPdfReviewChange(uri, message.filePath, message.hunkId, message.revision, column);
                // Reattaching a detached editor can activate it twice, once
                // when its window closes and once when its webview restarts.
                if (restoreFocus && !disposed && panel.visible && !panel.active) {
                  let settle: ReturnType<typeof setTimeout> | undefined;
                  const checkFocus = () => {
                    clearTimeout(settle);
                    if (disposed || panel.active || !panel.visible) return;
                    settle = setTimeout(() => {
                      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
                      if (!disposed && panel.visible && !panel.active && input instanceof vscode.TabInputCustom &&
                          input.viewType === PDF_REVIEW_VIEW && input.uri.toString() === vscode.Uri.file(uri.fsPath + '.pdf').toString()) {
                        panel.reveal(panel.viewColumn, false);
                      }
                    }, 40);
                  };
                  const watcher = panel.onDidChangeViewState(checkFocus);
                  checkFocus();
                  setTimeout(() => { watcher.dispose(); clearTimeout(settle); }, 650);
                }
              } else if (message.type === 'openTargetPdf') await this.service.openTargetPdf(uri, message.filePath, message.hunkId, message.revision, column);
              else await this.service.openTargetLine(uri, message.filePath, message.hunkId, message.revision, column);
              // Navigation preserves the comparison DOM, draft selection and scroll position.
              // Only a previous error needs a refreshed state to clear its banner.
              if (!hadError) return;
              break;
            }
            case 'openTarget': await this.service.openTarget(uri, message.filePath, {preserveFocus: false}); break;
            case 'openSource': await this.openSource(uri); break;
            case 'openDiff': await this.openDiff(uri, message.filePath, message.revision); break;
            default: return;
          }
        } catch (error) {
          if (!pdfGenerationStarted && ['generateReviewPdf', 'regenerateReviewPdf'].includes(message.type) && !disposed) {
            await panel.webview.postMessage({type: 'pdfGenerationProgress', progress: null});
            await showPdfResult({buildId: randomUUID(), outcome: 'failed', stage: 'preparing', error: failure(error)});
          }
          // The finished event owns build failures, including after the state refresh.
          if (!pdfGenerationStarted) {
            if (['generateReviewPdf', 'regenerateReviewPdf', 'openPdfReview', 'importPdfReview', 'applyPdfReview'].includes(message.type)) pdfActionError = failure(error);
            else actionError = failure(error);
          }
        }
        if ((message.type === 'decide' || message.type === 'undo') && typeof message.quickDecisionId === 'string' && !disposed) {
          await panel.webview.postMessage({type: 'quickDecisionResult', quickDecisionId: message.quickDecisionId,
            filePath: message.filePath, hunkId: message.hunkId, decision: message.decision,
            success: quickDecisionSucceeded, error: actionError});
        }
        if ((['editPending', 'editAndAccept', 'ignoreEdited'].includes(message.type) ||
            (message.type === 'acceptThrough' && typeof message.editId === 'string')) && !disposed) {
          await panel.webview.postMessage({type: 'editResult', editId: message.editId, filePath: message.filePath,
            hunkId: message.hunkId, success: editResult !== undefined, error: actionError, ...editResult});
          actionError = undefined; // The draft editor owns edit errors and keeps the draft.
        }
        if (message.type === 'resolveCompletion' && !disposed) {
          await panel.webview.postMessage({type: 'completionResult', completionId: message.completionId, revision: message.revision,
            success: completionSucceeded, error: actionError});
          actionError = undefined;
        }
        // Actions join their final refresh; readiness and errors need a new delivery.
        await update(message.type === 'ready' || actionError !== undefined || pdfActionError !== undefined,
          message.type === 'ready' || actionError !== undefined || pdfActionError !== undefined || deliveries === deliveriesBeforeAction);
        if (message.type === 'ready' && !disposed) {
          await this.deliverFirstChange(panel);
          await this.deliverQuickReview(panel);
        }
        if (decisionResult?.completionPrompt && !disposed) {
          await panel.webview.postMessage({type: 'completionPrompt', ...decisionResult.completionPrompt});
        }
      })
    ];
    panel.onDidDispose(() => {
      this.rememberSourceDocument(uri);
      disposed = true;
      ++generation;
      if (this.panels.get(uri.toString()) === panel) {
        // VS Code may invalidate all panel getters before this callback. Remove
        // the binding first and use the last live focus state during cleanup.
        this.panels.delete(uri.toString());
        this.quickReview.delete(panel);
        // Closing a preview may expose its source tab. Keep that viewing session
        // as JSON; a subsequent activation after switching away can open again.
        const hasSource = vscode.workspace.textDocuments.some(document => document.uri.toString() === uri.toString());
        if (hasSource && (panelWasActive || this.activeSourceDocument?.uri.toString() === uri.toString() ||
            (!this.activeSourceDocument && this.activeUri?.toString() === uri.toString()))) this.suppressSource(uri);
        if (this.activeUri?.toString() === uri.toString()) this.activeUri = undefined;
      }
      this.quickReview.delete(panel);
      this.syncQuickReviewContext();
      disposables.forEach(item => item.dispose());
    });
    panel.webview.html = getReviewHtml(panel.webview, this.context.extensionUri, uri);
    void update();
  }
}

class RequestTree implements vscode.TreeDataProvider<vscode.Uri>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private timer: ReturnType<typeof setTimeout> | undefined;
  refresh() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.emitter.fire(), 100);
  }
  dispose() { clearTimeout(this.timer); this.emitter.dispose(); }
  getTreeItem(uri: vscode.Uri) {
    const item = new vscode.TreeItem(path.basename(uri.fsPath), vscode.TreeItemCollapsibleState.None);
    item.resourceUri = uri;
    item.description = vscode.workspace.asRelativePath(uri, true);
    item.tooltip = uri.fsPath;
    item.iconPath = new vscode.ThemeIcon('git-pull-request');
    item.command = {command: 'revisionRequest.openPreview', title: 'Review request', arguments: [uri]};
    return item;
  }
  async getChildren() {
    const files = await findRevisionRequests(1000);
    return files.sort((a, b) => a.fsPath.localeCompare(b.fsPath));
  }
}

// A folder event can arrive after startup took its first workspace snapshot but
// before it finished writing it. In that case publish again after the same start.
function createMcpLifecycle(start: () => Promise<McpBridge>) {
  let running: Promise<McpBridge> | undefined;
  let stopping: Promise<void> | undefined;
  let instanceId: string | undefined;
  let startFailed = false;
  async function ensure(republish = false) {
    if (stopping) throw new Error('The Revision Request MCP bridge is shutting down.');
    const existing = running;
    running ??= start().then(bridge => {
      instanceId = bridge.instanceId;
      startFailed = false;
      return bridge;
    }, error => {
      running = undefined;
      startFailed = true;
      throw error;
    });
    const bridge = await running;
    if (republish && existing && !stopping) await bridge.publish();
    if (stopping) throw new Error('The Revision Request MCP bridge is shutting down.');
    return bridge;
  }
  // VS Code does not await subscription disposals. Both shutdown paths must
  // share the promise, including when the first publication is still pending.
  function dispose() {
    return stopping ??= (async () => {
      const bridge = await running?.catch(() => undefined);
      running = undefined;
      instanceId = undefined;
      await bridge?.dispose();
    })();
  }
  return {ensure, dispose, get instanceId() {return instanceId;},
    get starting() {return !!running && !instanceId;}, get startFailed() {return startFailed;}};
}
let stopMcpBridge: (() => Promise<void>) | undefined;

export async function activate(context: vscode.ExtensionContext) {
  let failNextRequestWriteAfterSave = false;
  let confirmNextPdfBuildForTest = false;
  const service = new ReviewService(context, context.extensionMode === vscode.ExtensionMode.Test ? async (uri, bytes) => {
    await vscode.workspace.fs.writeFile(uri, bytes);
    if (failNextRequestWriteAfterSave) {
      failNextRequestWriteAfterSave = false;
      throw new Error('Injected request-write failure after saving bytes.');
    }
  } : undefined, undefined, context.extensionMode === vscode.ExtensionMode.Test ? async (...args) => {
    if (confirmNextPdfBuildForTest) {confirmNextPdfBuildForTest = false; return true;}
    return confirmPdfBuild(...args);
  } : undefined);
  const snapshots = new SnapshotProvider();
  const editor = new ReviewEditor(context, service, snapshots);
  const tree = new RequestTree();
  const mcpHost = new McpHost(context, service, uri => editor.openPreview(uri), allowAgentDecisions);
  let installation: Awaited<ReturnType<typeof installMcpAdapter>> | undefined;
  let diagnosticOutput: vscode.OutputChannel | undefined;
  const localWorkspaces = () => vscode.workspace.isTrusted ? (vscode.workspace.workspaceFolders ?? [])
    .filter(folder => folder.uri.scheme === 'file').map(folder => ({uri: folder.uri.toString(), name: folder.name})) : [];
  const mcp = createMcpLifecycle(async () => {
    if (!localWorkspaces().length) throw new Error('Open and trust a local workspace folder before connecting MCP.');
    installation = await installMcpAdapter(context.extensionPath, context.globalStorageUri.fsPath);
    return startMcpBridge({registryDir: installation.registryDir, workspaces: localWorkspaces, handler: mcpHost.handler});
  });
  stopMcpBridge = mcp.dispose;
  const getMcpConfiguration = async (workspaceUri?: vscode.Uri) => {
    const folders = localWorkspaces();
    const selected = workspaceUri ? folders.find(folder => folder.uri === workspaceUri.toString()) : folders.length === 1 ? folders[0] : undefined;
    if (!selected) throw new Error('Choose one explicitly opened local workspace for the MCP configuration.');
    // Copy and registration also repair a lost discovery record for this window.
    const bridge = await mcp.ensure(true);
    if (!localWorkspaces().some(folder => folder.uri === selected.uri)) throw new Error('The selected workspace is no longer open and trusted.');
    return {...createMcpConfiguration({runtime: process.execPath, ...installation!, workspaceUri: selected.uri}), instanceId: bridge.instanceId};
  };
  registerMcpManagement(context, getMcpConfiguration);
  const getMcpDiagnostics = async (workspaceUri?: vscode.Uri) => {
    // Include untrusted folders: diagnostics must explain why the bridge is unavailable.
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
    const selected = workspaceUri ? folders.find(folder => folder.uri.toString() === workspaceUri.toString()) : folders.length === 1 ? folders[0] : undefined;
    const manifest = context.extension.packageJSON as {version: string; main: string};
    const directory = path.join(context.globalStorageUri.fsPath, 'mcp');
    return collectMcpDiagnostics({extensionVersion: manifest.version,
      workspace: selected ? {name: selected.name, uri: selected.uri.toString()} : undefined,
      trusted: vscode.workspace.isTrusted, adapterPath: path.join(directory, 'rr-mcp.cjs'),
      bundledAdapterPath: path.join(context.extensionPath, path.dirname(manifest.main), 'mcp-server.cjs'),
      registryDir: path.join(directory, 'instances'), bridgeInstanceId: mcp.instanceId,
      bridgeStarting: mcp.starting, bridgeStartFailed: mcp.startFailed});
  };
  const publishWorkspaces = () => {
    if (mcp.instanceId || mcp.starting || localWorkspaces().length) {
      void mcp.ensure(true).catch(error => console.error('Revision Request MCP:', error));
    }
  };
  const requests = vscode.workspace.createFileSystemWatcher('**/*.rr');
  const targets = vscode.workspace.createFileSystemWatcher('**/*');
  const reviewPdfs = vscode.workspace.createFileSystemWatcher('**/*.rr.pdf');
  const pdfEditor = new ReviewPdfEditor(context.extensionUri, uri => service.pdfChanged(uri), undefined,
    (uri, location) => editor.openPdfChange(uri, location));
  service.setPdfReviewFlush(uri => pdfEditor.flush(uri));
  service.setPdfReviewReveal((uri, location, column) => pdfEditor.revealChange(uri, location, column));
  const changed = (uri: vscode.Uri) => {
    if (uri.path.endsWith('.rr')) { mcpHost.invalidateRequest(uri); service.changed(); }
    else if (service.isTarget(uri)) service.changed();
  };
  const refreshAlias = (document: vscode.TextDocument, savedOrClosed: boolean) => {
    void service.shouldRefreshAlias(document, savedOrClosed).then(matches => { if (matches) service.changed(); });
  };
  const documentChanged = (document: vscode.TextDocument, saved = false) => {
    const uri = document.uri;
    if (uri.path.endsWith('.rr') || service.isTarget(uri)) return changed(uri);
    refreshAlias(document, saved);
  };
  context.subscriptions.push(
    service, tree, requests, targets, reviewPdfs, editor, pdfEditor,
    vscode.commands.registerCommand('revisionRequest.manageAutomaticPdfBuilds', () => mcpHost.pdfBuilds.manage()),
    vscode.window.registerCustomEditorProvider(PDF_REVIEW_VIEW, pdfEditor, {webviewOptions: {retainContextWhenHidden: true}, supportsMultipleEditorsPerDocument: false}),
    {dispose: () => {
      void mcp.dispose().catch(error => console.error('Revision Request MCP shutdown:', error));
      diagnosticOutput?.dispose();
    }},
    vscode.window.registerWebviewPanelSerializer(VIEW, editor),
    vscode.window.onDidChangeActiveTextEditor(active => editor.autoPreview(active)),
    vscode.workspace.registerTextDocumentContentProvider('rr-snapshot', snapshots),
    // A separate empty view keeps its welcome action visible even when requests exist.
    vscode.window.createTreeView('revisionRequest.create', {treeDataProvider: {
      getChildren: () => [],
      getTreeItem: () => new vscode.TreeItem('Create Revision Request')
    }}),
    vscode.window.createTreeView('revisionRequest.requests', {treeDataProvider: tree}),
    requests.onDidCreate(uri => { tree.refresh(); changed(uri); }),
    requests.onDidDelete(uri => { tree.refresh(); changed(uri); }), requests.onDidChange(changed),
    targets.onDidChange(uri => { if (!uri.path.endsWith('.rr')) changed(uri); }),
    targets.onDidDelete(uri => { if (!uri.path.endsWith('.rr')) changed(uri); }),
    reviewPdfs.onDidCreate(uri => {service.pdfChanged(uri);pdfEditor.pdfChanged(uri);}),
    reviewPdfs.onDidChange(uri => {service.pdfChanged(uri);pdfEditor.pdfChanged(uri);}),
    reviewPdfs.onDidDelete(uri => {service.pdfChanged(uri);pdfEditor.pdfChanged(uri);}),
    vscode.workspace.onDidChangeTextDocument(event => documentChanged(event.document)),
    vscode.workspace.onDidSaveTextDocument(document => documentChanged(document, true)),
    vscode.workspace.onDidCloseTextDocument(document => {
      if (!service.isTarget(document.uri) && !document.uri.path.endsWith('.rr')) refreshAlias(document, true);
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {service.changed(); publishWorkspaces();}),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('revisionRequest.unchangedOpacity') ||
          event.affectsConfiguration('revisionRequest.highlightChangedLines') ||
          event.affectsConfiguration('revisionRequest.showOnlyChangedText') ||
          event.affectsConfiguration('revisionRequest.defaultLayout') ||
          event.affectsConfiguration('revisionRequest.acceptAllScope') ||
          event.affectsConfiguration('revisionRequest.acceptShortcut')) service.changed();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {tree.refresh(); service.changed(); publishWorkspaces();}),
    vscode.commands.registerCommand('revisionRequest.diagnoseMcp', async (workspaceUri?: vscode.Uri) => {
      const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
      if (!workspaceUri && folders.length > 1) {
        const selected = await vscode.window.showQuickPick(folders.map(folder => ({label: folder.name,
          description: folder.uri.fsPath, uri: folder.uri})), {placeHolder: 'Choose the workspace to diagnose'});
        if (!selected) return;
        workspaceUri = selected.uri;
      }
      const report = await getMcpDiagnostics(workspaceUri);
      diagnosticOutput ??= vscode.window.createOutputChannel('Revision Request MCP');
      diagnosticOutput.clear();
      diagnosticOutput.appendLine(formatMcpDiagnostics(report));
      diagnosticOutput.show(true);
      return report;
    }),
    vscode.commands.registerCommand('revisionRequest.copyMcpConfiguration', async () => {
      try {
        const folders = localWorkspaces();
        if (!folders.length) throw new Error('Open and trust a local workspace before copying its MCP configuration.');
        const selected = folders.length === 1 ? folders[0] : await vscode.window.showQuickPick(
          folders.map(folder => ({label: folder.name, description: vscode.Uri.parse(folder.uri).fsPath, uri: folder.uri})),
          {placeHolder: 'Choose the workspace this MCP connection can access'});
        if (!selected) return;
        const format = await vscode.window.showQuickPick(['Generic JSON', 'Codex TOML'], {placeHolder: 'Choose the MCP client configuration format'});
        if (!format) return;
        const configuration = await getMcpConfiguration(vscode.Uri.parse(selected.uri));
        await vscode.env.clipboard.writeText(format === 'Codex TOML' ? configuration.codexToml : JSON.stringify(configuration.json, null, 2));
        void vscode.window.showInformationMessage('Revision Request MCP configuration copied.');
      } catch (error) { void vscode.window.showErrorMessage(failure(error)); }
    }),
    vscode.commands.registerCommand('revisionRequest.createRequest', async () => {
      try {
        const created = await createRequestFromFiles(context.extensionUri, action => service.runExclusive(action),
          (uri, original) => service.rememberGitOriginal(uri, original));
        if (!created) return;
        tree.refresh();
        if (created.fromGit) {
          const choice = await vscode.window.showInformationMessage(
            'Created ' + path.basename(created.uri.fsPath) + ' from a Git commit. Review it against a file matching that commit.',
            'Open RR as JSON');
          if (choice === 'Open RR as JSON') await editor.openSource(created.uri);
        } else {
          await editor.openPreview(created.uri);
          if (created.generatePdf) {
            // Creation has released the review queue; PDF generation owns its
            // own transaction and keeps the same compiler-consent checks.
            try {
              const state = await service.getState(created.uri);
              await vscode.window.withProgress({location: vscode.ProgressLocation.Notification,
                title: 'Generating review PDF…'}, () => service.generateReviewPdf(created.uri, state.revision));
            } catch (error) {
              void vscode.window.showWarningMessage('Created ' + path.basename(created.uri.fsPath) +
                ', but the review PDF could not be generated. ' + failure(error));
            } finally { service.changed(); }
          }
        }
      } catch (error) { void vscode.window.showErrorMessage(failure(error)); }
    }),
    ...['revisionRequest.toggleQuickReview', 'revisionRequest.enableQuickReview', 'revisionRequest.disableQuickReview'].map(command =>
      vscode.commands.registerCommand(command, async () => {
        try { await editor.toggleQuickReview(); }
        catch (error) { void vscode.window.showErrorMessage(failure(error)); }
      })),
    vscode.commands.registerCommand('revisionRequest.refresh', () => {tree.refresh(); service.changed(true);}),
    vscode.commands.registerCommand('revisionRequest.showRequests', () => vscode.commands.executeCommand('revisionRequest.requests.focus')),
    vscode.commands.registerCommand('revisionRequest.openRequest', async (uri?: vscode.Uri) => {
      if (!uri) uri = (await vscode.window.showOpenDialog({filters: {'Revision Request': ['rr']}, canSelectMany: false}))?.[0];
      if (uri) await editor.openPreview(uri);
    }),
    vscode.commands.registerCommand('revisionRequest.openPreview', async (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri ?? editor.activeUri;
      if (target) await editor.openPreview(target);
    }),
    vscode.commands.registerCommand('revisionRequest.openSource', (uri?: vscode.Uri) => editor.openSource(uri)),
    vscode.commands.registerCommand('revisionRequest.toggleLayout', (uri?: vscode.Uri) => editor.toggleLayout(uri)),
    vscode.commands.registerCommand('revisionRequest.findInReview', (uri?: vscode.Uri) => editor.findInReview(uri)),
    vscode.commands.registerCommand('revisionRequest.openDiff', async (uri?: vscode.Uri) => {
      const active = vscode.window.activeTextEditor?.document.uri;
      const target = uri ?? (active?.path.endsWith('.rr') ? active : editor.activeUri);
      if (target) await editor.openDiff(target);
    })
  );
  if (localWorkspaces().length) {
    try { await mcp.ensure(); } catch (error) { console.error('Revision Request MCP could not start:', error); }
  }
  editor.autoPreview(vscode.window.activeTextEditor);
  // Exposed for integration tests and local tools. Uses exactly the same approval checks as the UI.
  return {
    getReadyCount: () => editor.readyCount,
    getMcpConfiguration,
    getMcpDiagnostics,
    mcpHandler: mcpHost.handler,
    ...(context.extensionMode === vscode.ExtensionMode.Test ? {
      testCreateMcpLifecycle: createMcpLifecycle,
      testDeactivate: deactivate,
      testRunExclusive: <T>(action: () => Promise<T>) => service.runExclusive(action),
      testFailNextRequestWriteAfterSave: () => {failNextRequestWriteAfterSave = true;},
      testConfirmNextPdfBuild: () => {confirmNextPdfBuildForTest = true;},
      testRestorePreview: (panel: vscode.WebviewPanel, state: unknown) => editor.deserializeWebviewPanel(panel, state),
      testNavigateOriginal: (uri: vscode.Uri, file: string, id: string, revision: string, column: vscode.ViewColumn, pdf: boolean) =>
        pdf ? service.openTargetPdf(uri, file, id, revision, column) : service.openTargetLine(uri, file, id, revision, column),
      resolveCompletion: (uri: vscode.Uri, completionId: string, revision: string, deleteRequest: boolean, rememberChoice: boolean, deletePdf?: boolean) =>
        service.resolveCompletion(uri, completionId, revision, deleteRequest, rememberChoice, deletePdf),
      deleteRequest: (uri: vscode.Uri) => service.deleteRequest(uri),
      generateReviewPdf: (uri: vscode.Uri, revision: string) => service.generateReviewPdf(uri, revision),
      importPdfReview: (uri: vscode.Uri, revision: string) => service.importPdfReview(uri, revision),
      applyPdfReview: (uri: vscode.Uri, revision: string, pdfHash: string) => service.applyPdfReview(uri, revision, pdfHash),
      editPending: (uri: vscode.Uri, file: string, hunk: string, draft: string, revision: string) =>
        service.editPending(uri, file, hunk, draft, revision),
      editAndAccept: (uri: vscode.Uri, file: string, hunk: string, draft: string, revision: string) =>
        service.editAndAccept(uri, file, hunk, draft, revision),
      decideNotebookCell: (uri: vscode.Uri, file: string, group: string, decision: Decision, revision: string) =>
        service.decideNotebookCell(uri, file, group, decision, revision),
      decideNotebookLine: (uri: vscode.Uri, file: string, group: string, action: string, decision: Decision, revision: string) =>
        service.decideNotebookLine(uri, file, group, action, decision, revision)
    } : {}),
    getState: (uri: vscode.Uri) => service.getState(uri),
    decide: (uri: vscode.Uri, file: string, hunk: string | undefined, decision: 'accepted' | 'ignored', revision: string) =>
      service.decide(uri, file, hunk, decision, revision),
    undo: (uri: vscode.Uri, file: string, hunk: string, revision: string) =>
      service.undo(uri, file, hunk, revision),
    cleanRequest: (uri: vscode.Uri, file: string, revision: string) =>
      service.cleanRequest(uri, file, revision),
    undoFile: (uri: vscode.Uri, file: string, revision: string) =>
      service.undoFile(uri, file, revision)
  };
}
export function deactivate(): Promise<void> {
  return stopMcpBridge?.() ?? Promise.resolve();
}
