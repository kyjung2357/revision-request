import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createRequestFile } from './createRequestFile';
import { showCreateRequestView, revealCreateRequestView } from './createRequestView';
import type { GitOriginal } from './gitOriginal';
import { findDirtyFile } from './workspaceFiles';

export interface CreateRequestResult { uri: vscode.Uri; fromGit: boolean; generatePdf?: boolean }
let pendingCreation: Promise<CreateRequestResult | undefined> | undefined;

const sameCreatedFile = (left: import('node:fs').Stats, right: import('node:fs').Stats) =>
  left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino &&
  left.birthtimeMs === right.birthtimeMs && left.mtimeMs === right.mtimeMs && left.size === right.size;

/** Only discard the new request if it is still the exact file captured after creation. */
async function rememberCreatedGitRequest(
  uri: vscode.Uri, original: GitOriginal, remember: (uri: vscode.Uri, original: GitOriginal) => Promise<void>,
): Promise<void> {
  const stat = await fs.lstat(uri.fsPath);
  const bytes = await fs.readFile(uri.fsPath);
  if (!sameCreatedFile(stat, await fs.lstat(uri.fsPath))) {
    throw new Error('The .rr file changed after creation. It was preserved; create the request again after checking it.');
  }
  try { await remember(uri, original); }
  catch (error) {
    let removed = false;
    try {
      const current = await fs.lstat(uri.fsPath);
      if (sameCreatedFile(stat, current) && bytes.equals(await fs.readFile(uri.fsPath)) &&
          sameCreatedFile(stat, await fs.lstat(uri.fsPath))) {
        await fs.unlink(uri.fsPath);
        removed = true;
      }
    } catch (cleanupError) {
      removed = (cleanupError as NodeJS.ErrnoException).code === 'ENOENT';
    }
    const reason = error instanceof Error ? error.message : 'The Git baseline could not be recorded.';
    throw new Error((removed
      ? 'The Git baseline could not be recorded, so the new .rr file was removed. '
      : 'The Git baseline could not be recorded. The .rr file already exists and was preserved because it changed or could not be safely removed. ') + reason);
  }
}


/** Show an explanation and explicit file choices before creating a reviewable request. */
export async function createRequestFromFiles(
  extensionUri: vscode.Uri,
  runExclusive: <T>(action: () => Promise<T>) => Promise<T> = action => action(),
  onGitCreated?: (uri: vscode.Uri, original: GitOriginal) => Promise<void>,
): Promise<CreateRequestResult | undefined> {
  if (pendingCreation) { revealCreateRequestView(); return undefined; }
  const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
  if (!folders.length) throw new Error('Open a local workspace folder before creating a revision request.');
  if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before creating a revision request.');
  const active = vscode.window.activeTextEditor?.document.uri;
  const defaultUri = active?.scheme === 'file' && vscode.workspace.getWorkspaceFolder(active) && !active.path.endsWith('.rr')
    ? active : folders[0]!.uri;
  let fromGit = false, generatePdf = false;
  const pending = showCreateRequestView({extensionUri, defaultUri,
    create: async (original, proposed, isCancelled, gitOriginal, requestedPdf) => {
      if (requestedPdf && (gitOriginal || !/\.(?:tex|ltx|latex)$/i.test(original.fsPath))) {
        throw new Error('Review PDF generation requires a saved LaTeX workspace original.');
      }
      const uri = await createRequestFromSelection(original, proposed, runExclusive, isCancelled, gitOriginal, onGitCreated);
      fromGit = gitOriginal !== undefined;
      generatePdf = requestedPdf === true;
      return uri;
    }}).then(uri => uri ? {uri, fromGit, ...(generatePdf ? {generatePdf: true} : {})} : undefined);
  pendingCreation = pending;
  try { return await pending; } finally { if (pendingCreation === pending) pendingCreation = undefined; }
}

/** Commit only the chosen saved snapshots; the form never supplies arbitrary paths. */
export async function createRequestFromSelection(
  original: vscode.Uri, proposed: vscode.Uri,
  runExclusive: <T>(action: () => Promise<T>) => Promise<T> = action => action(),
  isCancelled: () => boolean = () => false,
  gitOriginal?: GitOriginal,
  onGitCreated?: (uri: vscode.Uri, original: GitOriginal) => Promise<void>,
): Promise<vscode.Uri> {
  const folder = vscode.workspace.getWorkspaceFolder(original);
  if (original.scheme !== 'file' || !folder || folder.uri.scheme !== 'file') {
    throw new Error('Select an original file inside an open local workspace.');
  }
  if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before creating a revision request.');
  if (proposed.scheme !== 'file') throw new Error('Select a local modified copy.');
  const output = original.fsPath + '.rr';
  const assertCurrent = () => {
    if (isCancelled()) throw new Error('Request creation was cancelled.');
    if (!vscode.workspace.isTrusted || vscode.workspace.getWorkspaceFolder(original)?.uri.toString() !== folder.uri.toString()) {
      throw new Error('The selected workspace changed. Create the request again.');
    }
  };
  const assertReady = async () => {
    assertCurrent();
    const dirty = await findDirtyFile(original.fsPath, proposed.fsPath, output);
    if (dirty) throw new Error('Save or discard unsaved edits in "' + path.basename(dirty.uri.fsPath) + '" before creating the request.');
    assertCurrent();
  };
  return runExclusive(async () => {
    const created = await createRequestFile({
      workspace: folder.uri.fsPath,
      original: path.relative(folder.uri.fsPath, original.fsPath).split(path.sep).join('/'),
      proposed: proposed.fsPath,
      gitOriginal,
      assertReady,
    });
    const uri = vscode.Uri.file(created);
    // Persist the authoring baseline before the review queue permits another action.
    if (gitOriginal && onGitCreated) await rememberCreatedGitRequest(uri, gitOriginal, onGitCreated);
    return uri;
  });
}
