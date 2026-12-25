import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import type {BigIntStats} from 'node:fs';
import {createHash} from 'node:crypto';
import {startPdfView, sendPdfMessage, type PdfViewSession} from './reviewPdfView';
import type {locateSourcePdf} from './sourcePdfLocation';

type Destination = Awaited<ReturnType<typeof locateSourcePdf>>;
type Session = PdfViewSession & {
  target: Destination;
  stat: BigIntStats;
  hash: string;
  pending?: Buffer;
  loaded: boolean;
  delivery: number;
};

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** The original PDF is read-only. Its panel cannot edit a review or open a file by message. */
export class SourcePdfViewer implements vscode.Disposable {
  private readonly sessions = new Map<string, Session>();
  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly readPdf: (file: string, expected: BigIntStats) => Promise<Buffer>,
    private readonly locate: typeof locateSourcePdf = input =>
      (require('./sourcePdfLocation') as typeof import('./sourcePdfLocation')).locateSourcePdf(input)
  ) {}

  dispose() {
    for (const session of this.sessions.values()) session.panel.dispose();
    this.sessions.clear();
  }

  async open(input: Parameters<typeof locateSourcePdf>[0], column: vscode.ViewColumn,
    validate: () => Promise<boolean | void>) {
    const target = await this.locate(input);
    const key = vscode.Uri.file(target.pdfPath).toString();
    const stat = await fs.lstat(target.pdfPath, {bigint: true});
    const previous = this.sessions.get(key);
    const unchanged = previous && sameFile(previous.stat, stat);
    const bytes = unchanged ? undefined : await this.readPdf(target.pdfPath, stat);
    if (bytes && !bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw new Error('The compiled file is not a PDF.');
    // SyncTeX and PDF reads are asynchronous. Never display a now-stale request.
    if (await validate() === false) return;
    const session = this.sessions.get(key);
    // A closed panel must stay closed even if a pending lookup completes later.
    if (previous && previous !== session) return;
    if (session) {
      session.target = target;
      if (bytes) {
        session.stat = stat;
        session.hash = createHash('sha256').update(bytes).digest('hex');
        session.pending = bytes;
        session.loaded = false;
      }
      session.panel.reveal(column, true);
      if (session.ready) await this.send(session);
      else if (!session.startup) startPdfView(session, this.extensionUri);
      return;
    }
    if (!bytes) return;
    const panel = vscode.window.createWebviewPanel('revisionRequest.sourcePdf', path.basename(target.pdfPath),
      {viewColumn: column, preserveFocus: true}, {
        enableScripts: true, retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media'),
          vscode.Uri.joinPath(this.extensionUri, 'dist', 'pdfjs'), vscode.Uri.joinPath(this.extensionUri, '.codex-build', 'pdfjs')]
      });
    const current: Session = {panel, target, stat, pending: bytes, hash: createHash('sha256').update(bytes).digest('hex'),
      ready: false, disposed: false, loaded: false, delivery: 0};
    this.sessions.set(key, current);
    const listener = panel.webview.onDidReceiveMessage(async message => {
      if (message?.type !== 'ready' || this.sessions.get(key) !== current) return;
      clearTimeout(current.startup);
      current.startup = undefined;
      current.ready = true;
      current.loaded = false;
      await this.send(current);
    });
    panel.onDidDispose(() => {
      current.disposed = true;
      clearTimeout(current.startup);
      listener.dispose();
      this.sessions.delete(key);
    });
    startPdfView(current, this.extensionUri);
  }

  private async send(session: Session) {
    const {location, notice, pdfPath} = session.target;
    const detail = {location, notice, pdfHash: session.hash};
    const delivery = ++session.delivery;
    const current = () => !session.disposed && session.delivery === delivery;
    try {
      // A new or unreachable webview needs the document before it can jump.
      // Keep pending bytes until the latest delivery succeeds.
      const data = session.loaded ? undefined : session.pending ?? await this.readPdf(pdfPath, session.stat);
      if (!current()) return;
      const sent = await sendPdfMessage(session, data
        ? {type: 'sourcePdf', ...detail, filename: path.basename(pdfPath), base64: data.toString('base64')}
        : {type: 'sourceLocation', ...detail}, current);
      if (!current()) return;
      session.loaded = sent;
      session.pending = sent ? undefined : data;
    } catch (error) {
      if (current()) {
        session.loaded = false;
        await sendPdfMessage(session, {type: 'pdfError', error: error instanceof Error ? error.message : String(error)}, current);
      }
    }
  }
}
