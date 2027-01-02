import * as vscode from 'vscode';
import {createHash, randomUUID} from 'node:crypto';
import type {ReviewService} from './extension';
import {comparisonExhausted, type FailedComparisons, type PdfGenerationResult} from './pdfReviewTypes';
import type {RevisionRequest} from './request';
import {McpBridgeError, type McpStatus} from './mcpTypes';

type Permission = 'ask' | 'allowed' | 'disabled';
export interface AutomaticPdfBuild {
  confirm(signal: AbortSignal): Promise<boolean>;
  assertAllowed(): void;
  recoveryAttempt?: number;
  recoveryEntry?: number;
  failedComparisons: FailedComparisons;
}
interface Job {
  buildId: string;
  folder: string;
  uri: vscode.Uri;
  requestId: string;
  revision: string;
  path: string;
  attempt: number;
  failedComparisons: AutomaticPdfBuild['failedComparisons'];
  result?: PdfGenerationResult;
  finishedAt?: number;
  next?: string;
  amendment?: {requestId: string; revision: string};
}
const maxAttempts = 4; // first comparison plus three distinct recovery strategies
const permissionKey = (folder: string) => 'mcp.automaticPdf.' + createHash('sha256').update(folder).digest('hex');

function diagnose(result: PdfGenerationResult) {
  const {stage, error = ''} = result;
  const exhausted = stage === 'diffing' && error.startsWith(comparisonExhausted);
  const cause = exhausted ? error.slice(comparisonExhausted.length) : error;
  const failedChange = /^(?:Compiler error in|latexdiff (?:could not preserve the review boundaries for|split a LaTeX environment or math delimiter in)) change (\d+) at source line (\d+)\./.exec(cause);
  const generated = /\breview\.tex:(\d+)(?::|\b)/i.exec(error);
  const position = {
    ...(failedChange ? {changeNumber: Number(failedChange[1]), entryIndex: Number(failedChange[1]) - 1,
      sourceLine: Number(failedChange[2])} : {}),
    ...(generated ? {reviewLine: Number(generated[1])} : {}),
  };
  // Never infer a source line from a line in the generated comparison.
  if (/on PATH|not installed|file .+ not found|requires .+ distribution/i.test(error)) {
    return {...position, kind: 'dependency', action: 'stop'};
  }
  if (exhausted) {
    return {...position, kind: 'comparison', action: 'stop'};
  }
  if (stage === 'diffing') {
    return {...position, kind: /timed out/i.test(error) ? 'timeout' : 'comparison', action: 'retry_comparison'};
  }
  if (stage === 'compiling' && !/timed out/i.test(error)) {
    return {...position, kind: 'latex', action: 'inspect_tex'};
  }
  return {...position, kind: stage ?? 'build', action: 'stop'};
}

/** Keep compiler output in the owning VS Code window, never in the persisted request registry. */
export class McpPdfBuilds {
  private readonly jobs = new Map<string, Job>();
  private readonly changes = new Map<string, number>();
  constructor(private readonly state: vscode.Memento, private readonly service: ReviewService) {}

  permission(folder: string): Permission {
    const saved = this.state.get<Permission>(permissionKey(folder));
    return saved === 'allowed' || saved === 'disabled' ? saved : 'ask';
  }

  private checkFolder(folder: string) {
    if (!vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.some(f =>
      f.uri.scheme === 'file' && f.uri.toString() === folder)) {
      throw new McpBridgeError('UNTRUSTED_WORKSPACE', 'Automatic PDF review requires the same trusted local folder.');
    }
  }

  private async choose(folder: vscode.WorkspaceFolder, signal?: AbortSignal): Promise<boolean> {
    const key = folder.uri.toString();
    const version = this.changes.get(key) ?? 0;
    const choice = await vscode.window.showWarningMessage('Allow automatic review PDF builds in this folder?', {
      modal: true, detail: folder.uri.fsPath + '\n\nConnected MCP clients can run local LaTeX on saved proposals here and read build logs, which can contain manuscript text. Allow only trusted projects and clients. Revoke access with Manage Automatic PDF Builds.'
    }, 'Allow for This Folder', 'Disable');
    if (signal?.aborted || !choice || version !== (this.changes.get(key) ?? 0)) return false;
    this.checkFolder(key);
    const allowed = choice === 'Allow for This Folder';
    this.changes.set(key, version + 1);
    await this.state.update(permissionKey(key), allowed ? 'allowed' : 'disabled');
    if (!allowed) {
      for (const [id, job] of this.jobs) {
        if (job.folder !== key) continue;
        if (!job.result) this.service.cancelReviewPdf(job.uri, id);
        else this.jobs.delete(id);
      }
    }
    return allowed;
  }

  async manage() {
    const folders = vscode.workspace.workspaceFolders?.filter(f => f.uri.scheme === 'file');
    if (!vscode.workspace.isTrusted || !folders?.length) {
      await vscode.window.showWarningMessage('Open and trust a local folder to manage automatic PDF builds.');
      return;
    }
    const folder = folders.length === 1 ? folders[0] : (await vscode.window.showQuickPick(folders.map(f => ({
      label: f.name, description: this.permission(f.uri.toString()), detail: f.uri.fsPath, folder: f,
    })), {title: 'Manage Automatic PDF Builds'}))?.folder;
    if (folder) await this.choose(folder);
  }

  private prune() {
    // Limit both lifetime and total memory even for clients that never poll.
    const stale = Date.now() - 30 * 60 * 1000;
    for (const [id, j] of this.jobs) {
      if (j.finishedAt && (j.finishedAt < stale || this.jobs.size > 32)) this.jobs.delete(id);
    }
  }

  private lookup(folder: string, id: unknown): Job {
    this.prune();
    const job = typeof id === 'string' && id.length === 36 ? this.jobs.get(id) : undefined;
    if (!job || job.folder !== folder) {
      throw new McpBridgeError('UNKNOWN_PDF_BUILD', 'No recent MCP PDF build with this ID exists in the selected workspace.');
    }
    return job;
  }

  private describe(job: Job) {
    const {buildId, requestId, revision, attempt, result} = job;
    const progress = !result ? this.service.getPdfGenerationProgress(job.uri) : undefined;
    const diagnostic = result?.outcome === 'failed' ? diagnose(result) : undefined;
    const canRetry = !!diagnostic && diagnostic.action !== 'stop' && attempt < maxAttempts && !job.next;
    return {
      buildId, requestId, revision, attempt, status: result?.outcome ?? 'running',
      stage: result?.stage ?? progress?.stage, message: progress?.message,
      cancellable: progress?.buildId === buildId && progress.cancellable,
      canRetry, retriesLeft: maxAttempts - attempt, diagnostic,
      ...(result?.outcome === 'created' ? {pdfPath: job.path + '.pdf', anchorCount: result.anchorCount,
        omittedCount: result.omittedEntryIndexes?.length ?? 0, omittedEntryIndexes: result.omittedEntryIndexes ?? [],
        warnings: result.warnings} : {}),
      ...(diagnostic ? {error: result?.error, log: result?.log} : {}),
      ...(job.next ? {nextBuildId: job.next} : {}),
    };
  }

  status(folder: string, id: unknown, cancel = false) {
    const job = this.lookup(folder, id);
    if (cancel && !job.result) this.service.cancelReviewPdf(job.uri, job.buildId);
    return this.describe(job);
  }

  // Bind an automated correction to one failed attempt *before* writing.
  // Never let a replacement move to a new source range or drop the suggestion.
  prepareRepair(folder: string, status: McpStatus, request: RevisionRequest, id: unknown,
    args: Record<string, unknown>) {
    const job = this.lookup(folder, id);
    const {diagnostic, canRetry} = this.describe(job);
    const replacement = Array.isArray(args.replace) && args.replace.length === 1 ? args.replace[0] : undefined;
    const index = replacement?.entryIndex;
    const hunk = status.hunks.find(h => h.entryIndex === index);
    const entry = request.request[index];
    if (this.permission(folder) !== 'allowed' || !canRetry || diagnostic?.action !== 'inspect_tex' ||
        job.requestId !== status.requestId || job.revision !== status.revision || job.amendment ||
        args.add || args.remove || args.reasons || args.tags || !entry || entry.status !== 'pending' || !hunk ||
        hunk.editedInReview || hunk.conflict || (diagnostic.entryIndex ?? (status.pending === 1 ? index : -1)) !== index ||
        entry.line !== replacement.line || entry.before !== replacement.before || replacement.reason !== undefined || replacement.tags !== undefined ||
        entry.after === null || !replacement.after?.trim() || replacement.after === entry.after) {
      throw new McpBridgeError('PDF_REPAIR_UNAVAILABLE',
        'Only the identified pending suggestion from a current, retryable compiler failure can be corrected. Preserve its original range and reason.');
    }
    return (amended: McpStatus) => {
      if (amended.status === 'pending' && status.pending === amended.pending) {
        job.amendment = {requestId: amended.requestId, revision: amended.revision};
      }
    };
  }

  start(folder: vscode.WorkspaceFolder, uri: vscode.Uri, status: McpStatus, retryOf?: unknown) {
    const key = folder.uri.toString();
    this.checkFolder(key);
    if (this.permission(key) === 'disabled') throw new McpBridgeError('PDF_AUTOMATION_DISABLED',
      'Automatic PDF builds are disabled for this folder. Only the user can change this in Manage Automatic PDF Builds.');
    if (status.status !== 'pending' || !status.pending || status.issue || status.hunks.some(h => h.decision === 'pending' && h.conflict)) {
      throw new McpBridgeError('NOT_PENDING', 'PDF generation needs a verified request with pending changes and no unresolved conflicts.');
    }
    if (!/\.(?:tex|ltx|latex)$/i.test(status.path)) throw new McpBridgeError('INVALID_ARGUMENT', 'PDF review requires a LaTeX target.');
    this.prune();
    const same = (j: Job) => j.folder === key && j.requestId === status.requestId && j.revision === status.revision;
    const prior = retryOf === undefined ? undefined : this.lookup(key, retryOf);
    if (prior) {
      if (prior.uri.toString() !== uri.toString() || !(same(prior) ||
          (prior.amendment?.requestId === status.requestId && prior.amendment.revision === status.revision))) {
        throw new McpBridgeError('REQUEST_CHANGED', 'The failed build belongs to a different request or revision.');
      }
      if (prior.next) return this.describe(this.lookup(key, prior.next));
      if (!this.describe(prior).canRetry) throw new McpBridgeError('PDF_RETRY_UNAVAILABLE', 'This build cannot be retried automatically.');
    }
    const active = this.service.getPdfGenerationProgress(uri);
    if (active) {
      const existing = this.jobs.get(active.buildId);
      if (existing && same(existing)) return this.describe(existing);
    }
    if (this.service.isPdfGenerationActive()) throw new McpBridgeError('BUSY', 'A PDF build is already running. Wait for it to finish.');
    const job: Job = {buildId: randomUUID(), folder: key, uri, requestId: status.requestId, revision: status.revision,
      path: status.requestPath, attempt: (prior?.attempt ?? 0) + 1,
      failedComparisons: prior && same(prior) ? prior.failedComparisons : new Map()};
    this.jobs.set(job.buildId, job);
    if (prior) prior.next = job.buildId;
    const finish = (result: PdfGenerationResult) => {
      job.result = result;
      job.finishedAt = Date.now();
      this.prune();
    };
    // Never bind the build lifetime to the short-lived stdio request. Stop
    // and rr_cancel_pdf_build both target the service's single controller.
    const failed = prior?.result && diagnose(prior.result);
    void this.service.generateReviewPdf(uri, status.revision, job.buildId, {
      failedComparisons: job.failedComparisons,
      recoveryAttempt: prior?.attempt,
      recoveryEntry: failed?.action === 'retry_comparison' ? failed.entryIndex : undefined,
      confirm: async signal => {
        this.checkFolder(key);
        const permission = this.permission(key);
        return permission === 'ask' ? this.choose(folder, signal) : permission === 'allowed';
      },
      assertAllowed: () => {
        this.checkFolder(key);
        if (this.permission(key) !== 'allowed' || vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== key) {
          throw new Error('Automatic PDF build permission or the workspace folder changed.');
        }
      },
    }).then(result => finish(result ?? {outcome: 'cancelled'}), error => finish({outcome: 'failed', error: String(error)}));
    return this.describe(job);
  }

  async open(folder: string, id: unknown, readStatus: (requestId: string) => Promise<McpStatus>) {
    const job = this.lookup(folder, id);
    if (job.result?.outcome !== 'created' || !job.result.pdfHash) {
      throw new McpBridgeError('PDF_NOT_READY', 'Only the verified output of a successful build can be opened.');
    }
    const current = await readStatus(job.requestId);
    if (current.revision !== job.revision || current.status !== 'pending') {
      throw new McpBridgeError('REQUEST_CHANGED', 'The request or source changed since this build.');
    }
    this.checkFolder(folder);
    await this.service.openPdfReview(job.uri, job.result.pdfHash);
    return {...this.describe(job), opened: true};
  }
}
