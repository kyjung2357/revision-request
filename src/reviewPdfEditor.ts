import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {ReviewPdfDocumentStore} from './reviewPdfDocument';
import {startPdfView, sendPdfMessage, type PdfViewSession} from './reviewPdfView';

export const PDF_REVIEW_VIEW = 'revisionRequest.pdfReview';
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const key = (uri: vscode.Uri) => process.platform === 'win32' ? uri.toString().toLowerCase() : uri.toString();
type Waiter = {resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>};
type PdfWrite = {sequence: number; done: Promise<string>};
export type PdfChangeLocation = {
  hunkId: string; entryIndex: number; requestIdentity: string; pdfColumn?: vscode.ViewColumn;
};
type Session = PdfViewSession & {
  uri: vscode.Uri; saves: number; epoch: number;
  hash?: string; loading?: Promise<void>; timer?: ReturnType<typeof setTimeout>; loadAfterSave?: 'check' | 'reload';
  flushes: Map<string, Waiter>; lastWrite?: PdfWrite;
  lastJump?: PdfChangeLocation;
  navigation?: {exportId: string; identity: string; indexes: Map<string, number>};
};

/** A local RR PDF view owns its form choices; arbitrary PDF scripts never execute. */
export class ReviewPdfEditor implements vscode.CustomReadonlyEditorProvider, vscode.Disposable {
  private readonly sessions = new Map<string, Session>();
  // The provider can resolve after openWith returns. Only the latest request for each PDF matters.
  private readonly pendingReveals = new Map<string, PdfChangeLocation>();
  // Writes outlive the panel that submitted them, including a failed final write.
  private readonly writes = new Map<string, Promise<string>>();
  constructor(private readonly extensionUri: vscode.Uri,
    private readonly changed: (uri: vscode.Uri) => void,
    private readonly store = new ReviewPdfDocumentStore(),
    private readonly openChange?: (uri: vscode.Uri, location: PdfChangeLocation) => Promise<void>) {}

  private async localPath(uri: vscode.Uri, writing = false): Promise<string> {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (uri.scheme !== 'file' || !/\.rr\.pdf$/i.test(uri.fsPath) || !folder || folder.uri.scheme !== 'file') {
      throw new Error('Open the local workspace containing this .rr.pdf first.');
    }
    if (writing && !vscode.workspace.isTrusted) throw new Error('Trust this workspace before saving PDF review choices.');
    const root = await fs.realpath(folder.uri.fsPath), parent = await fs.realpath(path.dirname(uri.fsPath));
    const relative = path.relative(root, parent);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep) ||
        relative.split(path.sep).some(part => part.toLowerCase() === '.git')) {
      throw new Error('The review PDF must remain inside the workspace, outside Git metadata.');
    }
    return uri.fsPath;
  }

  async revealChange(uri: vscode.Uri, location: PdfChangeLocation, viewColumn: vscode.ViewColumn): Promise<void> {
    const id = key(uri), session = this.sessions.get(id);
    this.pendingReveals.set(id, location);
    try {
      // Opening the custom editor through VS Code reuses its single tab even
      // across windows. Moving its webview alone can leave an empty tab behind.
      if (!session || session.disposed || viewColumn === vscode.ViewColumn.Beside) {
        await vscode.commands.executeCommand('vscode.openWith', uri, PDF_REVIEW_VIEW, {preview: false, preserveFocus: true, viewColumn});
        if (!session || session.disposed || this.sessions.get(id) !== session || this.pendingReveals.get(id) !== location) return;
      } else if (!session.panel.visible) {
        session.panel.reveal(viewColumn, true);
      }
      if (!session.ready) {
        if (!session.startup) startPdfView(session, this.extensionUri);
        return;
      }
      if (!session.navigation && !session.loading) await this.load(session, true);
      else await session.loading;
      await this.deliverReveal(session);
    } catch (error) {
      if (this.pendingReveals.get(id) === location) this.pendingReveals.delete(id);
      throw error;
    }
  }

  private async deliverReveal(session: Session): Promise<void> {
    const id = key(session.uri), location = this.pendingReveals.get(id), target = session.navigation;
    if (!location || !target || session.disposed || this.sessions.get(id) !== session) return;
    const current = () => this.pendingReveals.get(id) === location && session.navigation === target;
    const mismatch = target.identity !== location.requestIdentity;
    if (mismatch || target.indexes.get(location.hunkId) !== location.entryIndex) {
      const notice = mismatch ? 'This PDF belongs to an earlier review. Generate a new PDF to jump to the current changes.'
        : 'This change is missing from the saved review PDF. Generate a new PDF for the current pending changes.';
      if (session.lastJump !== location) void vscode.window.showWarningMessage(notice);
      await sendPdfMessage(session, {type: 'pdfNavigationNotice', exportId: target.exportId, notice}, current);
      if (current()) {
        session.lastJump = location;
        this.pendingReveals.delete(id);
      }
      return;
    }
    const sent = await sendPdfMessage(session, {type: 'revealReviewChange', entryId: location.hunkId, exportId: target.exportId}, current);
    if (sent && current()) {
      session.lastJump = location;
      this.pendingReveals.delete(id);
    }
  }

  async openCustomDocument(uri: vscode.Uri): Promise<vscode.CustomDocument> {
    const id = key(uri), previous = this.writes.get(id);
    // Reopening explicitly reads the saved version after all previous choices settle.
    await previous?.catch(() => undefined);
    // The ready handler reads and validates the current bytes once, immediately
    // before sending them to the webview, so the panel can appear first.
    await this.localPath(uri);
    return {uri, dispose() {}};
  }

  async resolveCustomEditor(document: vscode.CustomDocument, panel: vscode.WebviewPanel): Promise<void> {
    const session: Session = {uri: document.uri, panel, disposed: false, ready: false, saves: 0, epoch: 0, flushes: new Map()};
    this.sessions.set(key(document.uri), session);
    panel.webview.options = {enableScripts: true, localResourceRoots: [
      vscode.Uri.joinPath(this.extensionUri, 'media'), vscode.Uri.joinPath(this.extensionUri, 'dist', 'pdfjs'),
      vscode.Uri.joinPath(this.extensionUri, '.codex-build', 'pdfjs'),
    ]};
    const receive = panel.webview.onDidReceiveMessage(async message => {
      if (session.disposed || !message || typeof message !== 'object') return;
      if (message.type === 'ready') {
        clearTimeout(session.startup);
        session.startup = undefined;
        session.ready = true;
        await this.load(session, true);
      } else if (message.type === 'flushed' && typeof message.requestId === 'string') {
        const waiter = session.flushes.get(message.requestId);
        if (!waiter) return;
        session.flushes.delete(message.requestId); clearTimeout(waiter.timer);
        if (message.ok === true) waiter.resolve();
        else waiter.reject(new Error(typeof message.error === 'string' ? message.error : 'Save the pending PDF choices before importing.'));
      } else if (message.type === 'openReviewChange') {
        try {
          // Bind navigation to the displayed export. Autosaves change its hash but keep its entry IDs.
          const target = session.navigation;
          const entryIndex = target?.indexes.get(message.entryId);
          if (!target || !this.openChange || entryIndex === undefined || message.exportId !== target.exportId ||
              Object.keys(message).some(name => !['type', 'entryId', 'exportId'].includes(name))) {
            throw new Error('This change is unavailable. Reopen the saved review PDF.');
          }
          // The companion path is derived only from the local PDF, never from embedded metadata.
          const uri = vscode.Uri.file(document.uri.fsPath.slice(0, -'.pdf'.length));
          await this.openChange(uri, {hunkId: message.entryId, entryIndex, requestIdentity: target.identity, pdfColumn: panel.viewColumn});
        } catch (error) {
          if (!session.disposed) void vscode.window.showErrorMessage('Could not open the .rr change. ' + errorText(error));
        }
      } else if (message.type === 'saveDecision') {
        session.lastJump = undefined;
        const sequence = message.sequence;
        try {
          if (Object.keys(message).some(name => !['type','sequence','afterSequence','expectedPdfHash','entryId','decision','through'].includes(name)) ||
              !Number.isSafeInteger(sequence) || sequence < 1 || typeof message.expectedPdfHash !== 'string' ||
              (message.afterSequence !== undefined && (!Number.isSafeInteger(message.afterSequence) || message.afterSequence < 1 || message.afterSequence >= sequence)) ||
              !/^[a-f0-9]{64}$/.test(message.expectedPdfHash) || typeof message.entryId !== 'string' ||
              !/^[A-Za-z0-9_-]{1,128}$/.test(message.entryId) || message.entryId === '__proto__' || !['pending','accepted','ignored'].includes(message.decision) ||
              (message.through !== undefined && typeof message.through !== 'boolean') ||
              (message.through === true && message.decision !== 'accepted')) throw new Error('Invalid PDF review choice.');
          const predecessor = message.afterSequence === undefined ? undefined : session.lastWrite;
          if (!session.ready || !session.hash || (message.afterSequence !== undefined
            ? predecessor?.sequence !== message.afterSequence
            : message.expectedPdfHash !== session.hash)) {
            throw new Error('The PDF view is out of date. Reload the saved PDF before reviewing.');
          }
          session.epoch++;
          session.saves++;
          const id = key(document.uri);
          const done = (async () => {
            const expectedHash = predecessor ? await predecessor.done : message.expectedPdfHash;
            const filename = await this.localPath(document.uri, true);
            const saved = await this.store.saveDecision(filename, expectedHash, message.entryId, message.decision, message.through === true);
            session.hash = saved.review.pdfHash;
            if (!session.disposed) {
              // A closed webview cannot acknowledge a successful disk write.
              try {await panel.webview.postMessage({type: 'pdfSaved', sequence,
                pdfHash: saved.review.pdfHash, decisions: saved.review.decisions});} catch { /* Keep draining the host queue. */ }
            }
            this.changed(document.uri);
            return saved.review.pdfHash;
          })();
          session.lastWrite = {sequence, done};
          this.writes.set(id, done);
          try {
            await done;
            if (this.writes.get(id) === done) this.writes.delete(id);
          } finally {
            session.saves--;
            if (!session.saves && session.loadAfterSave && !session.disposed) {
              const requested = session.loadAfterSave;
              session.loadAfterSave = undefined;
              if (requested === 'reload') void this.load(session, true);
              else this.pdfChanged(document.uri);
            }
          }
        } catch (error) {
          if (!session.disposed) await panel.webview.postMessage({type: 'pdfSaveError', sequence, error: errorText(error)});
          else if (session.lastWrite?.sequence === sequence) {
            void vscode.window.showErrorMessage('Could not finish saving ' + path.basename(document.uri.fsPath) + ': ' + errorText(error));
          }
        }
      }
    });
    const disposed = panel.onDidDispose(() => {
      session.disposed = true; receive.dispose(); disposed.dispose();
      clearTimeout(session.startup);
      if (session.timer) clearTimeout(session.timer);
      for (const waiter of session.flushes.values()) {
        clearTimeout(waiter.timer); waiter.reject(new Error('The PDF view closed before saving finished. Reopen it before importing.'));
      }
      session.flushes.clear();
      if (this.sessions.get(key(document.uri)) === session) {
        this.sessions.delete(key(document.uri));
        this.pendingReveals.delete(key(document.uri));
      }
    });
    startPdfView(session, this.extensionUri);
  }

  private async load(session: Session, force = false): Promise<void> {
    if (session.disposed || !session.ready) return;
    if (session.saves) {
      session.loadAfterSave = force ? 'reload' : session.loadAfterSave ?? 'check';
      return;
    }
    if (session.loading) {
      await session.loading;
      if (session.disposed) return;
      // An event can refer to a change that arrived after the in-flight read.
      // Debounce another check, or deliver a full state to a reloaded webview.
      if (force) await this.load(session, true);
      else this.pdfChanged(session.uri);
      return;
    }
    const epoch = session.epoch;
    session.loading = (async () => {
      try {
        const snapshot = await this.store.load(await this.localPath(session.uri), force ? undefined : session.hash);
        if (!snapshot || session.disposed || session.saves || session.epoch !== epoch) return;
        if (!force && session.hash === snapshot.review.pdfHash) return;
        session.lastWrite = undefined;
        if (force) this.writes.delete(key(session.uri));
        const bytes = snapshot.bytes;
        const sent = await sendPdfMessage(session, {type:'pdfState', base64:Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
          manifest:snapshot.review.manifest, decisions:snapshot.review.decisions, pdfHash:snapshot.review.pdfHash,
          overview:snapshot.review.overview, readOnly:!vscode.workspace.isTrusted}, () => session.epoch === epoch);
        if (session.disposed || session.epoch !== epoch) return;
        if (!sent) {
          session.navigation = undefined;
          session.hash = undefined;
          return;
        }
        session.hash = snapshot.review.pdfHash;
        const {exportId, proposalIdentity, entries} = snapshot.review.manifest;
        // When a tab moves between windows the old renderer can accept a jump
        // just before VS Code replaces it. Replay only for the same export.
        const id = key(session.uri);
        if (!force || session.navigation?.exportId !== exportId) session.lastJump = undefined;
        if (session.lastJump && !this.pendingReveals.has(id)) this.pendingReveals.set(id, session.lastJump);
        session.navigation = {exportId, identity: proposalIdentity, indexes: new Map(entries.map(entry => [entry.id, entry.index]))};
        await this.deliverReveal(session);
      } catch(error) {
        if (!session.disposed && session.epoch === epoch) {
          session.navigation = undefined;
          this.pendingReveals.delete(key(session.uri));
          await session.panel.webview.postMessage({type:'pdfError', error:errorText(error)});
        }
      }
    })();
    try {await session.loading;} finally {session.loading = undefined;}
  }

  pdfChanged(uri: vscode.Uri) {
    const session = this.sessions.get(key(uri));
    if (!session || session.disposed) return;
    if (session.timer) clearTimeout(session.timer);
    session.timer = setTimeout(() => {session.timer = undefined; void this.load(session);}, 100);
  }

  async flush(uri: vscode.Uri): Promise<void> {
    const session = this.sessions.get(key(uri));
    if (session && !session.disposed && session.ready) {
      const requestId = randomUUID();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {session.flushes.delete(requestId); reject(new Error('PDF choices are still saving. Wait until saving finishes, then import again.'));}, 30000);
        session.flushes.set(requestId, {resolve, reject, timer});
        void session.panel.webview.postMessage({type:'flush', requestId}).then(sent => {
          if (!sent) {clearTimeout(timer); session.flushes.delete(requestId); reject(new Error('The PDF view is unavailable. Reopen it before importing.'));}
        }, error => {clearTimeout(timer);session.flushes.delete(requestId);reject(error);});
      });
    }
    await this.writes.get(key(uri));
    await this.store.flush(await this.localPath(uri));
  }

  dispose() {
    for (const session of this.sessions.values()) session.panel.dispose();
    this.sessions.clear();
    this.pendingReveals.clear();
  }
}
