import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { validateRequestPath, requestFingerprint } from './core';
import { parseSavedRequestDocument, proposalIdentity } from './request';
import { readRange, searchTarget, numberOption, flag } from './mcpText';
import { parseProposal, serializeProposal, groupingWarnings, validationIssue, onlyKeys, message, pendingChanges } from './mcpProposals';
import { createRequestFromSnapshots } from './createRequest';
import { findDirtyFile, findRevisionRequests } from './workspaceFiles';
import type { CompletionBinding, ReviewService } from './extension';
import { McpBridgeError, type McpHandler, type McpStatus, type McpClientStatus } from './mcpTypes';

import { McpPdfBuilds } from './mcpPdfBuilds';
import { McpTagTypes } from './mcpTagTypes';
import { CURRENT_COMPATIBILITY, parsePluginMetadata } from './mcpCompatibility';

const REGISTRY_KEY = 'mcp.requestRegistry.v1';
const MAX_RECEIPTS = 256;
const MAX_ACTIVE = 1000;
interface RequestRecord {
  requestId: string; workspaceUri: string; uri: string; path: string;
  fingerprint: string; stamp: string; createdAt: number; rawRevision?: string;
  clientRequestId?: string; inputHash?: string; receipt?: McpStatus; superseded?: boolean;
}
const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const samePath = (left: string, right: string) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
const inside = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
};
function utf8(bytes: Uint8Array): string {
  try {
    const value = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
    if (value.includes('\0')) throw new Error('binary');
    return value;
  } catch { throw new McpBridgeError('UNSUPPORTED_TEXT', 'Only existing UTF-8 text files without NUL characters are supported.'); }
}
function requiredString(value: unknown, label: string, maximum = 4096): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value, 'utf8') > maximum) {
    throw new McpBridgeError('INVALID_ARGUMENT', label + ' must be a nonempty string within its size limit.');
  }
  return value;
}
function validatePath(value: unknown): string {
  // Reuse the actual format validator; do not maintain a weaker MCP path syntax.
  const result = requiredString(value, 'path');
  validateRequestPath(result);
  if (result.split('/').some(part => part.toLowerCase() === '.git')) throw new McpBridgeError('OUTSIDE_WORKSPACE', 'Git metadata cannot be a revision target.');
  return result;
}

/** Business operations stay in the VS Code host, alongside authoritative review state. */
export class McpHost {
  private readonly lastClients = new Map<string, McpClientStatus>();
  private registryQueue: Promise<unknown> = Promise.resolve();
  readonly handler: McpHandler;
  readonly pdfBuilds: McpPdfBuilds;
  private readonly tagTypes: McpTagTypes;
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly service: ReviewService,
    private readonly openPreview: (uri: vscode.Uri) => Promise<void>,
    private readonly agentDecisionsAllowed: () => boolean,
  ) {
    this.pdfBuilds = new McpPdfBuilds(context.workspaceState, service);
    this.tagTypes = new McpTagTypes(context.workspaceState, service);
    this.handler = (method, args, workspaceUri, signal) => this.handle(method, args, workspaceUri, signal);
    service.setCompletionRecorder((uri, event, binding) => this.recordCompletion(uri, event, binding),
      (uri, binding) => this.recordCompletion(uri, 'reopened', binding));
  }
  private workspace(workspaceUri: string): vscode.WorkspaceFolder {
    if (!vscode.workspace.isTrusted) throw new McpBridgeError('UNTRUSTED_WORKSPACE', 'Trust the workspace before using Revision Request MCP.');
    const folder = vscode.workspace.workspaceFolders?.find(item => item.uri.toString() === workspaceUri && item.uri.scheme === 'file');
    if (!folder) throw new McpBridgeError('UNKNOWN_WORKSPACE', 'Choose an explicitly opened local workspace folder.');
    return folder;
  }
  private records(): RequestRecord[] { return this.context.workspaceState.get<RequestRecord[]>(REGISTRY_KEY, []); }
  private mutate<T>(action: (records: RequestRecord[], retain: Set<string>) => Promise<T>): Promise<T> {
    const task = async () => {
      const previous = this.records();
      const records = previous.map(record => ({...record, ...(record.receipt ? {receipt:{...record.receipt}} : {})}));
      const retain = new Set<string>();
      const result = await action(records, retain);
      const receipts = records.filter(item => item.receipt).sort((a, b) => (b.receipt!.completedAt ?? '').localeCompare(a.receipt!.completedAt ?? ''));
      const retainedReceipts = new Set(receipts.slice(0, MAX_RECEIPTS).map(item => item.requestId));
      const completed = records.filter(item => item.receipt?.cleanup === 'deleted' && retainedReceipts.has(item.requestId)).sort((a, b) => b.createdAt - a.createdAt);
      for (const record of records) {
        if (record.receipt?.cleanup !== 'deleted' && !retainedReceipts.has(record.requestId)) delete record.receipt;
      }
      const active = records.filter(item => item.receipt?.cleanup !== 'deleted');
      if (active.length > MAX_ACTIVE) active.sort((a,b) =>
        Number(retain.has(b.requestId)) - Number(retain.has(a.requestId)) || b.createdAt - a.createdAt);
      const next = [...active.slice(0, MAX_ACTIVE), ...completed.slice(0, MAX_RECEIPTS)];
      if (JSON.stringify(previous) !== JSON.stringify(next)) await this.context.workspaceState.update(REGISTRY_KEY, next);
      return result;
    };
    const pending = this.registryQueue.then(task, task);
    this.registryQueue = pending.catch(() => undefined);
    return pending;
  }
  private async rejectDirty(uri: vscode.Uri, ...aliases: string[]) {
    const dirty = await findDirtyFile(uri.fsPath, ...aliases);
    if (!dirty) return;
    const folder = vscode.workspace.getWorkspaceFolder(dirty.uri);
    const name = folder ? path.relative(folder.uri.fsPath, dirty.uri.fsPath).split(path.sep).join('/') : path.basename(dirty.uri.fsPath);
    throw new McpBridgeError('DIRTY_DOCUMENT', 'Unsaved edits in ' + JSON.stringify(name) +
      '. Wait for the user to save, then read the current source hash and request revision before retrying.');
  }
  private async resolveTarget(folder: vscode.WorkspaceFolder, filePath: string) {
    const uri = vscode.Uri.file(path.resolve(folder.uri.fsPath, validatePath(filePath)));
    if (!inside(folder.uri.fsPath, uri.fsPath) || vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folder.uri.toString()) {
      throw new McpBridgeError('OUTSIDE_WORKSPACE', 'The file must belong to the explicitly selected workspace folder.');
    }
    const [root, real] = await Promise.all([fs.realpath(folder.uri.fsPath), fs.realpath(uri.fsPath)]);
    if (!inside(root, real) || path.relative(root, real).split(path.sep).some(part => part.toLowerCase() === '.git')) {
      throw new McpBridgeError('OUTSIDE_WORKSPACE', 'The file resolves outside this workspace or into Git metadata.');
    }
    const stat = await fs.stat(real);
    if (!stat.isFile()) throw new McpBridgeError('NOT_A_FILE', 'The target must be an existing regular file.');
    if (stat.size > 5 * 1024 * 1024) throw new McpBridgeError('TEXT_TOO_LARGE', 'The .rr format supports source snapshots up to 5 MiB.');
    await this.rejectDirty(uri, real);
    return {uri, real, links: stat.nlink};
  }
  private async readTarget(folder: vscode.WorkspaceFolder, filePath: string) {
    this.workspace(folder.uri.toString());
    const target = await this.resolveTarget(folder, filePath);
    const bytes = await fs.readFile(target.real);
    if (bytes.length > 5 * 1024 * 1024) throw new McpBridgeError('TEXT_TOO_LARGE', 'The source exceeds the 5 MiB snapshot limit.');
    await this.rejectDirty(target.uri, target.real);
    const checked = await this.resolveTarget(folder, filePath);
    if (!samePath(checked.real, target.real)) throw new McpBridgeError('STALE_TARGET', 'The target path changed while reading it.');
    this.workspace(folder.uri.toString());
    return {path: filePath, content: utf8(bytes), hash: hash(bytes)};
  }
  private async readRequestFile(folder: vscode.WorkspaceFolder, uri: vscode.Uri, allowDirty = false) {
    this.workspace(folder.uri.toString());
    if (uri.scheme !== 'file' || path.extname(uri.fsPath).toLowerCase() !== '.rr' ||
        vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folder.uri.toString()) {
      throw new McpBridgeError('OUTSIDE_WORKSPACE', 'The request must belong to this local workspace.');
    }
    const [root, real] = await Promise.all([fs.realpath(folder.uri.fsPath), fs.realpath(uri.fsPath)]);
    if (!inside(root, real) || path.relative(root, real).split(path.sep).some(part => part.toLowerCase() === '.git')) {
      throw new McpBridgeError('OUTSIDE_WORKSPACE', 'The request resolves outside this workspace or into Git metadata.');
    }
    if (!allowDirty) await this.rejectDirty(uri, real);
    const stat = await fs.stat(real);
    if (!stat.isFile() || stat.size > 20 * 1024 * 1024) throw new McpBridgeError('INVALID_REQUEST', 'The request must be a regular .rr file within the format size limit.');
    const bytes = await fs.readFile(real);
    if (bytes.length > 20 * 1024 * 1024) throw new McpBridgeError('INVALID_REQUEST', 'The request exceeds the format size limit.');
    const text = utf8(bytes).replace(/^\uFEFF/, '');
    if (!samePath(await fs.realpath(uri.fsPath), real)) throw new McpBridgeError('REQUEST_CHANGED', 'The request path changed while reading it.');
    if (!allowDirty) await this.rejectDirty(uri, real);
    this.workspace(folder.uri.toString());
    return {text, stat};
  }
  // Cache only the path in each request, never its contents. A fresh scan before
  // publication and filesystem identity checks keep moved/renamed files visible.
  private readonly requestIndex = new Map<string,{stamp:string; path?:string}>();
  invalidateRequest(uri: vscode.Uri) { this.requestIndex.delete(uri.toString()); }
  private async indexedPath(folder: vscode.WorkspaceFolder, uri: vscode.Uri, refresh: boolean) {
    const info = await fs.stat(uri.fsPath,{bigint:true});
    const stamp = [info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');
    const key = uri.toString(), cached = this.requestIndex.get(key);
    if (!refresh && cached?.stamp === stamp) return cached.path;
    const {text} = await this.readRequestFile(folder,uri,true);
    const candidate = this.parseTarget(text);
    if (this.requestIndex.size >= 5000) this.requestIndex.clear();
    this.requestIndex.set(key,{stamp,path:candidate});
    return candidate;
  }
  private parseTarget(text: string) {
    try { return validatePath(JSON.parse(text.replace(/^\uFEFF/, '')).path); }
    catch { return undefined; }
  }
  private async existingRequestPaths(folder: vscode.WorkspaceFolder, filePath: string, refresh = false): Promise<string[]> {
    const target = path.resolve(folder.uri.fsPath, filePath);
    const output = target + '.rr';
    const original = await fs.stat(target, {bigint: true});
    const paths = new Set<string>();
    const relative = (uri: vscode.Uri) => path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/');
    // Even a malformed file or a dangling link reserves the canonical output name.
    try {
      await fs.lstat(output);
      paths.add(filePath + '.rr');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const matches = async (candidate?: string) => {
      if (!candidate) return false;
      try {
        if (samePath(filePath, candidate)) return true;
        const other = await fs.stat(path.resolve(folder.uri.fsPath, candidate), {bigint: true});
        return original.ino !== 0n && original.ino === other.ino && original.dev === other.dev;
      } catch { return false; }
    };
    const dirty = vscode.workspace.textDocuments.filter(doc => doc.isDirty && doc.uri.scheme === 'file' &&
      path.extname(doc.uri.fsPath).toLowerCase() === '.rr' &&
      vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.toString() === folder.uri.toString());
    for (const doc of dirty) {
      if (samePath(doc.uri.fsPath, output) || await matches(this.parseTarget(doc.getText()))) paths.add(relative(doc.uri));
    }
    for (const uri of await findRevisionRequests(undefined, folder)) {
      if (samePath(uri.fsPath, output) || paths.has(relative(uri)) ||
          vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folder.uri.toString()) continue;
      try {
        if (await matches(await this.indexedPath(folder,uri,refresh))) paths.add(relative(uri));
      } catch (error) {
        // Deleted, unsupported or out-of-workspace entries cannot identify another request.
        if (!(error instanceof McpBridgeError && ['OUTSIDE_WORKSPACE', 'INVALID_REQUEST', 'UNSUPPORTED_TEXT'].includes(error.code)) &&
            (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return [...paths].sort();
  }
  private async inspectRequest(folder: vscode.WorkspaceFolder, uri: vscode.Uri) {
    const {text, stat} = await this.readRequestFile(folder, uri);
    const request = parseSavedRequestDocument(text);
    const targetPath = request.path;
    if (path.basename(uri.fsPath) !== path.basename(targetPath) + '.rr') throw new McpBridgeError('INVALID_REQUEST', 'The request filename must be the complete original filename followed by .rr.');
    return {request, targetPath, revision: requestFingerprint(text),
      fingerprint: proposalIdentity(request),
      stamp: stat.dev + ':' + stat.ino + ':' + stat.birthtimeMs};
  }
  private async registerRequest(folder: vscode.WorkspaceFolder, uri: vscode.Uri, identity?: {clientRequestId: string; inputHash: string}) {
    return this.mutate(async (records,retain) => this.registerInspected(records, retain, folder, uri, await this.inspectRequest(folder,uri), identity));
  }
  private registerInspected(records: RequestRecord[], retain: Set<string>, folder: vscode.WorkspaceFolder, uri: vscode.Uri,
    {targetPath, fingerprint, revision, stamp}: Omit<Awaited<ReturnType<McpHost['inspectRequest']>>, 'request'>,
    identity?: {clientRequestId: string; inputHash: string}) {
    const key = uri.toString(), workspaceUri = folder.uri.toString();
    const existing = records.find(item => item.workspaceUri === workspaceUri && item.uri === key &&
      !item.superseded && item.receipt?.cleanup !== 'deleted');
    if (existing && existing.fingerprint === fingerprint && existing.stamp === stamp) {
      existing.rawRevision = revision;
      if (identity) Object.assign(existing, identity);
      retain.add(existing.requestId);
      return {...existing};
    }
    // A -> B -> A is three generations, even when the file was edited in place.
    if (existing) existing.superseded = true;
    const record: RequestRecord = {
      requestId: randomUUID(), workspaceUri, uri: key, path: targetPath, fingerprint,
      rawRevision: revision, stamp, createdAt: Date.now(), ...identity,
    };
    records.push(record);
    retain.add(record.requestId);
    return {...record};
  }
  private recordFor(folder: vscode.WorkspaceFolder, requestId: unknown): RequestRecord {
    const id = requiredString(requestId, 'requestId', 256);
    const record = this.records().find(item => item.workspaceUri === folder.uri.toString() && item.requestId === id);
    if (!record) throw new McpBridgeError('UNKNOWN_REQUEST', 'Unknown requestId in this workspace. List or create requests first.');
    return record;
  }
  private unavailable(record: RequestRecord, issue: string): McpStatus {
    return {
      requestId: record.requestId, requestPath: path.relative(vscode.Uri.parse(record.workspaceUri).fsPath, vscode.Uri.parse(record.uri).fsPath).split(path.sep).join('/'),
      path: record.path, revision: record.rawRevision ?? record.fingerprint, rawRevision: record.rawRevision, status: 'unavailable', pending: 0, accepted: 0, ignored: 0, hunks: [], issue,
    };
  }
  private async status(record: RequestRecord): Promise<McpStatus> {
    if (record.receipt?.cleanup === 'deleted') return {...record.receipt};
    if (record.superseded) return this.unavailable(record,'This proposal has been superseded. List requests again.');
    const uri = vscode.Uri.parse(record.uri);
    // A status poll must never repair a journal or backfill a request on disk.
    let state = await this.service.getState(uri, false, 'observe');
    let inspected: Awaited<ReturnType<McpHost['inspectRequest']>>;
    try {
      inspected = await this.inspectRequest(this.workspace(record.workspaceUri), uri);
      // A saved external status edit can reach disk before VS Code refreshes its
      // clean text model. Wait briefly for that model, but never follow a different
      // proposal or file generation and never treat a mismatched revision as valid.
      const deadline = Date.now() + 1500;
      while ((state.rawRevision ?? state.revision) !== inspected.revision && inspected.stamp === record.stamp &&
          inspected.fingerprint === record.fingerprint && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
        state = await this.service.getState(uri, false, 'observe');
        inspected = await this.inspectRequest(this.workspace(record.workspaceUri), uri);
      }
    } catch (error) { return this.unavailable(record, error instanceof Error ? error.message : 'The request is unavailable.'); }
    if (inspected.stamp !== record.stamp || inspected.fingerprint !== record.fingerprint) {
      return this.unavailable(record, 'This path now contains changed contents or a different request generation. List requests again.');
    }
    if (state.error || (state.rawRevision ?? state.revision) !== inspected.revision) return this.unavailable(record, state.error ?? 'The request changed while its status was being read. Try again.');
    const file = state.files[0];
    const hunks = file?.hunks.map(({id, oldStart, newStart, oldLines, newLines, decision, conflict, undoBlocked,
      originalLine, originalLineCount, proposedLineCount, operation, entryIndex, editedInReview, explanation, tags}) =>
      ({id, oldStart, newStart, oldLines, newLines, decision,
        // Keep the full text in rr_get_request.entries, out of lists and saved receipts.
        hasReason: Boolean(explanation?.trim()),
        ...(tags?.length ? {tags} : {}),
        ...(editedInReview ? {editedInReview} : {}),
        ...(entryIndex !== undefined ? {entryIndex, originalLine, originalLineCount, proposedLineCount, operation} : {}), ...(conflict ? {conflict} : {}), ...(undoBlocked ? {undoBlocked} : {})})) ?? [];
    const decisions = inspected.request.request.map(item => item.status);
    const pending = decisions.filter(value => value === 'pending').length;
    const accepted = decisions.filter(value => value === 'accepted').length;
    const ignored = decisions.filter(value => value === 'ignored').length;
    const issue = file?.issue || file?.notebook?.issue || (!state.verified ? state.verificationIssue || 'The recorded decisions could not be verified against the current source.' : undefined);
    const receipt = record.receipt?.revision === state.revision ? record.receipt : undefined;
    const result: McpStatus = {
      ...this.unavailable(record, ''), revision: state.revision, rawRevision: inspected.revision,
      status: issue ? 'stale' : pending || (!decisions.length && !receipt) ? 'pending' : 'completed',
      pending, accepted, ignored, hunks, issue,
    };
    if (result.status === 'completed') {
      result.cleanup = receipt?.cleanup ?? 'retained';
      result.completedAt = receipt?.completedAt;
      result.targetHash = receipt?.targetHash;
    }
    return result;
  }
  private async recordCompletion(uri: vscode.Uri, event: 'retained' | 'deleted' | 'failed' | 'reopened', binding: CompletionBinding) {
    if (event !== 'retained') {
      await this.mutate(async records => {
        for (const record of records) {
          if (record.uri !== uri.toString() || record.stamp !== binding.generation || !record.receipt || record.receipt.cleanup === 'deleted') continue;
          if (event === 'reopened') delete record.receipt;
          else if (record.receipt.revision === binding.revision) record.receipt.cleanup = event;
        }
      });
      return;
    }
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder || folder.uri.scheme !== 'file') throw new Error('The completed request is outside the local workspace.');
    const record = await this.registerRequest(folder, uri);
    const status = await this.status(record);
    // Only the explicit completion action can close an empty request after the
    // reviewer restores its last draft to the original. An arbitrary empty file stays pending.
    if (record.stamp !== binding.generation || status.revision !== binding.revision || status.issue || status.pending ||
        (status.status !== 'completed' && !(status.status === 'pending' && !status.hunks.length))) {
      throw new Error('The completed review changed before its outcome could be recorded.');
    }
    const targetHash = (await this.readTarget(folder, record.path)).hash;
    const checkedState = await this.service.getState(uri, false, 'observe');
    if (checkedState.error || checkedState.revision !== status.revision || checkedState.files[0]?.issue ||
        !checkedState.verified || checkedState.verifiedTargetHash !== targetHash) {
      throw new Error('The final review could not be verified against the saved source.');
    }
    const receipt: McpStatus = {...status, status: 'completed', cleanup: 'retained', completedAt: new Date().toISOString(), targetHash,
      hunks: status.hunks.map(hunk => ({...hunk}))};
    await this.mutate(async records => {
      const current = records.find(item => item.requestId === record.requestId);
      if (!current) throw new Error('The completed request could not be found in its registry.');
      current.receipt = receipt;
    });
  }
  private async createRequestFromFiles(folder: vscode.WorkspaceFolder, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpStatus> {
    if (Object.keys(args).some(key => !['path', 'proposedPath', 'expectedHash', 'expectedProposedHash', 'clientRequestId', 'reason'].includes(key))) {
      throw new McpBridgeError('INVALID_ARGUMENT', 'Use path, proposedPath, both hashes, clientRequestId, and optional reason.');
    }
    const filePath = validatePath(args.path), proposedPath = validatePath(args.proposedPath);
    const expectedHash = requiredString(args.expectedHash, 'expectedHash', 64).toLowerCase();
    const expectedProposedHash = requiredString(args.expectedProposedHash, 'expectedProposedHash', 64).toLowerCase();
    if (![expectedHash, expectedProposedHash].every(value => /^[a-f0-9]{64}$/.test(value))) {
      throw new McpBridgeError('INVALID_ARGUMENT', 'Use the SHA-256 hashes returned by rr_read_target for both files.');
    }
    const clientRequestId = requiredString(args.clientRequestId, 'clientRequestId', 256);
    if (args.reason !== undefined && (typeof args.reason !== 'string' || Buffer.byteLength(args.reason, 'utf8') > 50_000 ||
        args.reason.includes('\0') || Buffer.from(args.reason, 'utf8').toString('utf8') !== args.reason)) {
      throw new McpBridgeError('INVALID_ARGUMENT', 'reason must be valid Unicode text up to 50,000 UTF-8 bytes, without NUL characters.');
    }
    const reason = args.reason as string | undefined;
    const inputHash = hash(JSON.stringify({method: 'create_request_from_files', path: filePath, proposedPath,
      expectedHash, expectedProposedHash, reason: reason ?? ''}));
    return this.service.runExclusive(async () => {
      this.workspace(folder.uri.toString());
      // A retry retrieves the original request even after human review changes its source.
      const retry = this.records().find(item => item.workspaceUri === folder.uri.toString() && item.clientRequestId === clientRequestId);
      if (retry) {
        if (retry.inputHash !== inputHash) throw new McpBridgeError('IDEMPOTENCY_CONFLICT', 'This clientRequestId was already used with different file-comparison inputs.');
        return this.status(retry);
      }
      const [sourcePath, copyPath] = await Promise.all([this.resolveTarget(folder, filePath), this.resolveTarget(folder, proposedPath)]);
      const [sourceInfo, copyInfo] = await Promise.all([fs.stat(sourcePath.real), fs.stat(copyPath.real)]);
      if (samePath(sourcePath.real, copyPath.real) || (sourceInfo.ino !== 0 && sourceInfo.ino === copyInfo.ino && sourceInfo.dev === copyInfo.dev)) {
        throw new McpBridgeError('SAME_FILE', 'The proposed file must be a separate modified copy of the original.');
      }
      const [source, proposed] = await Promise.all([this.readTarget(folder, filePath), this.readTarget(folder, proposedPath)]);
      if (source.hash !== expectedHash) throw new McpBridgeError('STALE_TARGET', 'The original changed. Read it again before comparing the files.');
      if (proposed.hash !== expectedProposedHash) throw new McpBridgeError('STALE_PROPOSED', 'The modified copy changed. Read it again before comparing the files.');
      const generated = createRequestFromSnapshots(filePath, source.content, proposed.content, {reason});
      if (!generated.request.length) throw new McpBridgeError('NO_CHANGES', 'The modified copy is identical to the original.');
      const verifyCopy = async () => {
        const output = path.resolve(folder.uri.fsPath, filePath + '.rr');
        await this.rejectDirty(sourcePath.uri, sourcePath.real, copyPath.real, output);
        const checked = await this.resolveTarget(folder, proposedPath);
        const info = await fs.stat(checked.real);
        if (!samePath(checked.real, copyPath.real) || info.dev !== copyInfo.dev || info.ino !== copyInfo.ino ||
            (await this.readTarget(folder, proposedPath)).hash !== expectedProposedHash) {
          throw new McpBridgeError('STALE_PROPOSED', 'The modified copy changed while preparing the request. Read it again.');
        }
      };
      return this.createRequest(folder, {path: filePath, expectedHash, clientRequestId,
        request: generated.request.map(({status: _status, ...entry}) => entry)},
      {inputHash, beforeWrite: verifyCopy, alreadyExclusive: true, signal});
    }, signal);
  }
  private async createRequest(folder: vscode.WorkspaceFolder, args: Record<string, unknown>,
    internal: {signal?: AbortSignal; inputHash?: string; beforeWrite?: () => Promise<void>; alreadyExclusive?: boolean} = {}): Promise<McpStatus> {
    const filePath = validatePath(args.path);
    const expectedHash = requiredString(args.expectedHash, 'expectedHash', 64).toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedHash)) throw new McpBridgeError('INVALID_ARGUMENT', 'expectedHash must be the SHA-256 hash returned by read_target.');
    const clientRequestId = requiredString(args.clientRequestId, 'clientRequestId', 256);
    if (Object.keys(args).some(key => !['path', 'expectedHash', 'clientRequestId', 'request'].includes(key))) {
      throw new McpBridgeError('INVALID_ARGUMENT', 'Use path, expectedHash, clientRequestId, and request snippets. The server supplies creation time and pending statuses.');
    }
    const proposal = parseProposal(filePath,args.request);
    // Keep existing retry hashes stable while preserving omitted reasons in JSON.
    const normalizedEntries = proposal.request.map(entry => ({line: entry.line, before: entry.before, after: entry.after,
      reason: entry.reason ?? '', status: entry.status, ...(entry.tags?.length ? {tags: entry.tags} : {})}));
    const inputHash = internal.inputHash ?? hash(JSON.stringify({path: filePath, expectedHash, request: normalizedEntries}));
    const commit = async () => {
      this.workspace(folder.uri.toString());
      const retry = this.records().find(item => item.workspaceUri === folder.uri.toString() && item.clientRequestId === clientRequestId);
      if (retry) {
        if (retry.inputHash !== inputHash) throw new McpBridgeError('IDEMPOTENCY_CONFLICT', 'This clientRequestId was already used with different proposal contents.');
        return this.status(retry);
      }
      this.tagTypes.check(folder.uri.toString(), proposal.request);
      const source = await this.readTarget(folder, filePath);
      if (source.hash !== expectedHash) throw new McpBridgeError('STALE_TARGET', 'The saved target changed. Read it again before creating a request.');
      const {text} = serializeProposal(proposal, source.content);
      const uri = vscode.Uri.file(path.resolve(folder.uri.fsPath, filePath + '.rr'));
      if ((await this.resolveTarget(folder,filePath)).links !== 1) throw new McpBridgeError('HARD_LINK','Review an independent original without hard links.');
      const root = await fs.realpath(folder.uri.fsPath);
      const parent = await fs.realpath(path.dirname(uri.fsPath));
      if (!inside(root, parent) || path.relative(root, parent).split(path.sep).some(part => part.toLowerCase() === '.git')) throw new McpBridgeError('OUTSIDE_WORKSPACE', 'The request directory resolves outside this workspace.');
      const writePath = path.join(parent, path.basename(uri.fsPath));
      await this.rejectDirty(uri, writePath);
      const existing = await this.existingRequestPaths(folder, filePath, true);
      const conflict = (paths: string[]) => new McpBridgeError('REQUEST_EXISTS',
        `An existing request for ${filePath} must be handled first: ${JSON.stringify(paths)}. Report the paths. Ask only for an unresolved choice or multiple matches. Keep a single .rr for this target.`);
      if (existing.length) throw conflict(existing);
      // Exclusive creation prevents replacing a request, including a symlink.
      const latest = await this.readTarget(folder, filePath);
      if (latest.hash !== expectedHash) throw new McpBridgeError('STALE_TARGET', 'The target changed while preparing the request.');
      await internal.beforeWrite?.();
      this.workspace(folder.uri.toString());
      internal.signal?.throwIfAborted();
      let handle: fs.FileHandle;
      try { handle = await fs.open(writePath, 'wx'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw conflict([filePath + '.rr']);
        throw error;
      }
      const createdStat = await handle.stat();
      try {
        const openedPath = await fs.realpath(writePath);
        if (!inside(root, openedPath) || path.relative(root, openedPath).split(path.sep).some(part => part.toLowerCase() === '.git')) throw new McpBridgeError('OUTSIDE_WORKSPACE', 'The request path changed outside this workspace.');
        const finalSource = await this.readTarget(folder, filePath);
        if (finalSource.hash !== expectedHash) throw new McpBridgeError('STALE_TARGET', 'The target changed before the request could be written.');
        await internal.beforeWrite?.();
        this.workspace(folder.uri.toString());
        await this.rejectDirty(uri,writePath);
        if ((await this.resolveTarget(folder,filePath)).links !== 1) throw new McpBridgeError('HARD_LINK','The original now has hard links.');
        internal.signal?.throwIfAborted();
        await handle.writeFile(text, 'utf8');
      } catch (error) {
        await handle.close();
        const current = await fs.stat(writePath).catch(() => undefined);
        if (current?.ino === createdStat.ino && current.birthtimeMs === createdStat.birthtimeMs) await fs.unlink(writePath).catch(() => undefined);
        throw error;
      }
      await handle.close();
      const record = await this.registerRequest(folder, uri, {clientRequestId, inputHash});
      this.service.changed();
      return this.status(record);
    };
    return internal.alreadyExclusive ? commit() : this.service.runExclusive(commit, internal.signal);
  }
  private async validateRequest(folder: vscode.WorkspaceFolder, args: Record<string,unknown>) {
    onlyKeys(args,['path','expectedHash','request']);
    const filePath = validatePath(args.path), expected = requiredString(args.expectedHash,'expectedHash',64);
    const source = await this.readTarget(folder,filePath);
    try {
      if (expected.toLowerCase() !== source.hash) throw new McpBridgeError('STALE_TARGET','Read the current original and rebuild the proposal.');
      if ((await this.resolveTarget(folder,filePath)).links !== 1) throw new McpBridgeError('HARD_LINK','Review an independent original without hard links.');
      const proposal = parseProposal(filePath,args.request);
      this.tagTypes.check(folder.uri.toString(), proposal.request);
      const {text,resolved} = serializeProposal(proposal,source.content);
      const paths = await this.existingRequestPaths(folder,filePath,true);
      const errors = paths.length ? [{code:'REQUEST_EXISTS',message:'Use rr_validate_update for the chosen request. Ask only for an unresolved choice or multiple matches.',existingRequestPaths:paths}] : [];
      return {valid: !errors.length, errors, warnings:groupingWarnings(resolved), serializedBytes:Buffer.byteLength(text), hash:source.hash};
    } catch (error) {
      return {valid:false, errors:[validationIssue(error,source.content,args.request)], warnings:[],hash:source.hash};
    }
  }
  private async listRequests(folder: vscode.WorkspaceFolder, args: Record<string,unknown>, signal?: AbortSignal) {
    const summary = flag(args,'summary'), completed = flag(args,'includeCompleted');
    const offset = numberOption(args,'offset',0,0), limit = numberOption(args,'limit',MAX_ACTIVE+MAX_RECEIPTS,1,MAX_ACTIVE);
    const workspaceUri = folder.uri.toString();
    const uris = (await findRevisionRequests(MAX_ACTIVE+1,folder))
      .filter(uri => vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() === workspaceUri)
      .sort((a,b)=>a.toString().localeCompare(b.toString()));
    const truncated = uris.length > MAX_ACTIVE;
    const candidates: ({uri:vscode.Uri} | {receipt:McpStatus})[] = uris.slice(0,MAX_ACTIVE).map(uri=>({uri}));
    if (completed) {
      for (const record of this.records()) {
        if (record.workspaceUri === workspaceUri && record.receipt?.cleanup === 'deleted') candidates.push({receipt:record.receipt});
      }
    }
    const errors: {requestPath:string;code:string;message:string}[] = [];
    const requests: unknown[] = [];
    const live: {uri: vscode.Uri; requestPath: string; identity: Omit<Awaited<ReturnType<McpHost['inspectRequest']>>, 'request'>;
      counts: Pick<McpStatus,'pending'|'ignored'|'accepted'>}[] = [];
    const receipts: McpStatus[] = [];
    for (const candidate of candidates.slice(offset,offset+limit)) {
      signal?.throwIfAborted();
      if ('receipt' in candidate) {receipts.push(candidate.receipt); continue;}
      const {uri} = candidate;
      const requestPath = path.relative(folder.uri.fsPath,uri.fsPath).split(path.sep).join('/');
      try {
        const {request,...identity} = await this.inspectRequest(folder,uri);
        const counts = {pending:0, accepted:0, ignored:0};
        for (const entry of request.request) counts[entry.status]++;
        live.push({uri,identity,counts,requestPath});
      } catch (error) {
        errors.push({requestPath,code:error instanceof McpBridgeError ? error.code : 'INVALID_REQUEST',message:message(error)});
      }
    }
    // Store one registry batch. Summary mode never opens source documents, creates
    // baseline snapshots or promises that saved decisions are verified.
    const registered = live.length ? await this.mutate(async (records,retain) => live.map(item =>
      this.registerInspected(records,retain,folder,item.uri,item.identity))) : [];
    for (const [index,record] of registered.entries()) {
      signal?.throwIfAborted();
      const {counts,requestPath} = live[index]!;
      if (summary) {
        requests.push({requestId:record.requestId,path:record.path,requestPath,...counts,verified:false,rawRevision:record.rawRevision});
      } else requests.push(await this.status(record));
    }
    for (const receipt of receipts) {
      if (summary) {
        const {hunks: _hunks, ...rest} = receipt;
        requests.push({...rest,verified:true});
      } else requests.push(receipt);
    }
    return {requests,errors,offset,total:candidates.length,truncated,nextOffset:offset+limit < candidates.length ? offset+limit : undefined};
  }
  private async handle(method: Parameters<McpHandler>[0], args: Record<string, unknown>, workspaceUri: string, signal?: AbortSignal): Promise<unknown> {
    const folder = this.workspace(workspaceUri);
    signal?.throwIfAborted();
    if (['create_request','create_request_from_files','update_request','decide','undo'].includes(method) && this.service.isPdfGenerationActive?.()) {
      throw new McpBridgeError('BUSY','A PDF build is awaiting confirmation or running. No changes were queued. Retry after it finishes.');
    }
    switch (method) {
      case 'capabilities': return {workspaceUri, allowAgentDecisions: this.agentDecisionsAllowed(),
        automaticPdfBuilds: this.pdfBuilds.permission(workspaceUri),
        extensionVersion: CURRENT_COMPATIBILITY.version, features: CURRENT_COMPATIBILITY.features,
        formatGuideSha256: CURRENT_COMPATIBILITY.formatGuideSha256, lastClient: this.lastClients.get(workspaceUri)};
      case 'client_status': {
        const clean = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9._ +/@()-]{1,100}$/.test(value) ? value : undefined;
        if (!['initialized', 'tools_listed', 'tool_called'].includes(String(args.stage)) || !clean(args.adapterVersion)) {
          throw new McpBridgeError('INVALID_ARGUMENT', 'Invalid MCP client status.');
        }
        const previous = this.lastClients.get(workspaceUri);
        const status: McpClientStatus = {name: clean(args.name) ?? 'MCP client', version: clean(args.version),
          adapterVersion: clean(args.adapterVersion)!, plugin: parsePluginMetadata(args.plugin),
          stage: args.stage as McpClientStatus['stage'], lastSeenAt: new Date().toISOString()};
        // A late initialization report must not erase a later discovery event.
        if (!(status.stage === 'initialized' && previous && previous.name === status.name && previous.stage !== 'initialized')) {
          this.lastClients.set(workspaceUri, status);
        }
        return {recorded: true};
      }
      case 'read_target': {
        const source = await this.readTarget(folder, validatePath(args.path));
        return {...readRange(source,args), existingRequestPaths: await this.existingRequestPaths(folder, source.path)};
      }
      case 'list_tag_types':
        onlyKeys(args, []);
        return this.tagTypes.list(workspaceUri);
      case 'update_tag_types': return this.tagTypes.update(folder, args, signal);
      case 'create_request': return this.createRequest(folder, args, {signal});
      case 'create_request_from_files': return this.createRequestFromFiles(folder, args, signal);
      case 'search_target': return searchTarget(await this.readTarget(folder,validatePath(args.path)),args);
      case 'validate_request': return this.validateRequest(folder,args);
      case 'get_request':
      case 'validate_update':
      case 'update_request': {
        const record = this.recordFor(folder,args.requestId), uri = vscode.Uri.parse(record.uri);
        if (!record.superseded && record.receipt?.cleanup !== 'deleted') {
          await this.rejectDirty(uri, path.resolve(folder.uri.fsPath, record.path));
        }
        if (method === 'validate_update') {
          // Status refresh can migrate cached history. Inspect the saved request
          // directly so validation never writes history, a journal or either file.
          if (record.superseded || record.receipt?.cleanup === 'deleted') {
            throw new McpBridgeError('REQUEST_UNAVAILABLE', 'List requests again and inspect the current proposal.');
          }
          const current = await this.inspectRequest(folder,uri);
          if (current.fingerprint !== record.fingerprint || current.stamp !== record.stamp) {
            throw new McpBridgeError('REQUEST_CHANGED','Read the current request again.');
          }
          const revision = requiredString(args.revision,'revision',64);
          try {
            if (!current.request.request.some(entry => entry.status === 'pending') &&
                (current.request.request.length || record.receipt?.revision === revision)) {
              throw new McpBridgeError('NOT_PENDING','Choose Start new review in the preview to preserve completed decisions.');
            }
            const entries = pendingChanges(current.request,args);
            this.tagTypes.check(workspaceUri, entries, current.request);
            const {review, serializedBytes} = await this.service.validatePending(uri,record.path,revision,entries,signal);
            const warnings = groupingWarnings({...review, hunks: review.hunks.filter(hunk => review.decisions[hunk.id] === 'pending')});
            return {valid:true, revision, errors:[], warnings, serializedBytes};
          } catch (error) {
            signal?.throwIfAborted();
            const issue = validationIssue(error,'',undefined);
            if (/request changed/i.test(issue.message)) issue.code = 'REQUEST_CHANGED';
            return {valid:false, revision, errors:[issue], warnings:[]};
          }
        }
        const status = await this.status(record);
        if (status.cleanup === 'deleted' || status.status === 'unavailable') {
          throw new McpBridgeError('REQUEST_UNAVAILABLE','The original request is unavailable. List requests again or check its completion receipt.');
        }
        const current = await this.inspectRequest(folder,uri);
        if (current.revision !== status.rawRevision || current.fingerprint !== record.fingerprint || current.stamp !== record.stamp) {
          throw new McpBridgeError('REQUEST_CHANGED','Read the current request again.');
        }
        if (method === 'get_request') {
          const offset = numberOption(args,'offset',0,0), limit = numberOption(args,'limit',1000,1,1000);
          const total = current.request.request.length;
          const entries = current.request.request.slice(offset,offset+limit).map(({undoTags: _undoTags, ...entry},i)=>({...entry,entryIndex:offset+i}));
          const hunks = status.hunks.filter(h => h.entryIndex !== undefined && h.entryIndex >= offset && h.entryIndex < offset+limit);
          return {...status,hunks,entries,offset,total,nextTagNumbers:this.tagTypes.nextNumbers(workspaceUri, current.request),
            nextOffset:offset+limit < total ? offset+limit : undefined};
        }
        if (requiredString(args.revision,'revision',64) !== status.revision) throw new McpBridgeError('REQUEST_CHANGED','Read the current proposal and review revision again.');
        if (status.status !== 'pending') throw new McpBridgeError('NOT_PENDING', status.status === 'completed'
          ? 'Choose Start new review in the preview to preserve completed decisions.'
          : 'Only a verified pending request can be revised. Check the current saved review.');
        const {repairOf, ...edits} = args;
        const entries = pendingChanges(current.request,edits);
        const checkTags = () => this.tagTypes.check(workspaceUri, entries, current.request);
        checkTags();
        const repaired = repairOf === undefined ? undefined :
          this.pdfBuilds.prepareRepair(workspaceUri, status, current.request, repairOf, edits);
        try { await this.service.amendPending(uri,record.path,status.revision,entries,signal,checkTags); }
        catch (error) {
          if (error instanceof McpBridgeError) throw error;
          throw new McpBridgeError(/request changed/i.test(message(error)) ? 'REQUEST_CHANGED' : 'AMENDMENT_FAILED',message(error));
        }
        this.invalidateRequest(uri);
        this.service.changed();
        const amended = await this.status(await this.registerRequest(folder,uri));
        repaired?.(amended);
        return amended;
      }
      case 'generate_pdf': {
        onlyKeys(args, ['requestId', 'revision', 'retryOf']);
        const record = this.recordFor(folder, args.requestId);
        const status = await this.status(record);
        signal?.throwIfAborted();
        if (requiredString(args.revision, 'revision', 64) !== status.revision) {
          throw new McpBridgeError('REQUEST_CHANGED', 'Read the current proposal and review revision before generating the PDF.');
        }
        return this.pdfBuilds.start(folder, vscode.Uri.parse(record.uri), status, args.retryOf);
      }
      case 'get_pdf_build':
      case 'cancel_pdf_build':
        onlyKeys(args, ['buildId']);
        return this.pdfBuilds.status(workspaceUri, args.buildId, method === 'cancel_pdf_build');
      case 'open_pdf_review':
        onlyKeys(args, ['buildId']);
        return this.pdfBuilds.open(workspaceUri, args.buildId, id => this.status(this.recordFor(folder, id)));
      case 'list_requests': return this.listRequests(folder,args,signal);
      case 'get_request_status': return this.status(this.recordFor(folder, args.requestId));
      case 'open_preview': {
        const record = this.recordFor(folder, args.requestId);
        const status = await this.status(record);
        if (status.status === 'unavailable' || status.cleanup === 'deleted') throw new McpBridgeError('REQUEST_UNAVAILABLE', 'This request is no longer available to preview.');
        await this.openPreview(vscode.Uri.parse(record.uri));
        return status;
      }
      case 'decide':
      case 'undo': {
        if (!this.agentDecisionsAllowed()) throw new McpBridgeError('AGENT_DECISIONS_DISABLED', 'Agent decisions are disabled in User settings.');
        const record = this.recordFor(folder, args.requestId);
        const status = await this.status(record);
        if (status.status === 'unavailable' || status.cleanup === 'deleted') throw new McpBridgeError('REQUEST_UNAVAILABLE', 'This request is no longer available for decisions.');
        const revision = requiredString(args.revision, 'revision', 64);
        if (revision !== status.revision) throw new McpBridgeError('REQUEST_CHANGED', 'The review changed. Read its current status before deciding.');
        const uri = vscode.Uri.parse(record.uri);
        if (method === 'undo') {
          await this.service.undo(uri, record.path, requiredString(args.hunkId, 'hunkId', 256), revision, 'agent',signal);
        } else {
          if (args.decision !== 'accepted' && args.decision !== 'ignored') throw new McpBridgeError('INVALID_ARGUMENT', 'decision must be accepted or ignored.');
          const hunkId = args.hunkId === undefined ? undefined : requiredString(args.hunkId, 'hunkId', 256);
          await this.service.decide(uri, record.path, hunkId, args.decision, revision, 'agent',signal);
        }
        return this.status(this.recordFor(folder, record.requestId));
      }
      default: throw new McpBridgeError('UNKNOWN_METHOD', 'Unsupported Revision Request operation.');
    }
  }
}
