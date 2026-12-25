import * as vscode from 'vscode';
import {randomBytes} from 'node:crypto';
import {existsSync} from 'node:fs';
import * as path from 'node:path';
const escape = (value: string) => value.replace(/[&<>"']/g, character => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character]!));

export type PdfViewSession = {
  panel: vscode.WebviewPanel;
  ready: boolean;
  disposed: boolean;
  startup?: ReturnType<typeof setTimeout>;
};

// A newly opened or moved editor may fail to start its webview. Only
// rebuild the HTML before the first handshake, never over form choices.
export function startPdfView(session: PdfViewSession, extensionUri: vscode.Uri, retry = true) {
  if (session.disposed || session.ready) return;
  session.panel.webview.html = createReviewPdfViewHtml(session.panel.webview, extensionUri);
  session.startup = setTimeout(() => {
    session.startup = undefined;
    if (session.disposed || session.ready || !session.panel.visible) return;
    if (retry) startPdfView(session, extensionUri, false);
    else void vscode.window.showErrorMessage('The PDF viewer did not start. Close its tab and reopen the PDF.');
  }, 5000);
}

// postMessage resolves to false if the view is temporarily unavailable.
// Do not treat a failed delivery as an initialized PDF or a completed jump.
export async function sendPdfMessage(session: PdfViewSession, message: unknown, current: () => boolean) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (session.disposed || !current()) return false;
    try {
      if (await session.panel.webview.postMessage(message)) return true;
    } catch {
      // A webview can also reject the send while being reattached.
    }
    if (!attempt) await new Promise(resolve => setTimeout(resolve, 150));
  }
  if (!session.disposed && current()) {
    void vscode.window.showErrorMessage('Could not reach the PDF viewer. Reopen the PDF or try the jump again.');
  }
  return false;
}

/** Static viewer assets only; PDF bytes and validated review data arrive by message. */
export function createReviewPdfViewHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const nonce = randomBytes(18).toString('base64url');
  const asset = (...parts: string[]) => escape(webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, ...parts)).toString());
  const source = escape(webview.cspSource);
  const pdfRoot = existsSync(path.join(extensionUri.fsPath, 'dist', 'pdfjs', 'pdf.mjs')) ? 'dist' : '.codex-build';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' ${source} 'wasm-unsafe-eval'; worker-src ${source} blob:; style-src ${source} 'unsafe-inline'; font-src ${source} blob: data:; img-src ${source} blob: data:; connect-src ${source};">
<link rel="stylesheet" href="${asset('media','pdf-review.css')}"><title>PDF Review</title></head>
<body data-pdf-module="${asset(pdfRoot,'pdfjs','pdf.mjs')}" data-pdf-worker="${asset(pdfRoot,'pdfjs','pdf.worker.mjs')}" data-pdf-assets="${asset(pdfRoot,'pdfjs')}/">
<header class="viewer-toolbar">
 <span id="filename" class="filename">PDF review</span>
 <span id="fit-warning" role="alert" hidden>Could not fit every page. Try Fit width.</span>
 <span id="save-status" role="status" aria-live="polite">Loading PDF…</span>
 <nav class="navigation" aria-label="PDF controls">
  <div class="page-nav" role="group" aria-label="Pages">
   <button id="previous-page" type="button" title="Previous page" aria-label="Previous page"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m10 3.5-4.5 4.5 4.5 4.5"/></svg></button>
   <input id="page-number" type="number" min="1" value="1" aria-label="Page number">
   <span id="page-count">/ —</span>
   <button id="next-page" type="button" title="Next page" aria-label="Next page"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3.5 4.5 4.5-4.5 4.5"/></svg></button>
  </div>
  <div class="zoom-nav" role="group" aria-label="Zoom">
   <button id="zoom-out" type="button" title="Zoom out" aria-label="Zoom out"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10"/></svg></button>
   <span id="zoom-value" aria-label="Zoom level">100%</span>
   <button id="zoom-in" type="button" title="Zoom in" aria-label="Zoom in"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10M8 3v10"/></svg></button>
  </div>
  <div class="fit-nav" role="group" aria-label="Fit options">
   <button id="zoom-fit" type="button" title="Fit the first page width" aria-label="Fit width" aria-pressed="true">
    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 3v10m13-10v10M4 8h8m-6-2L4 8l2 2m4-4 2 2-2 2"/></svg><span>Fit width</span>
   </button>
   <button id="zoom-review" type="button" title="Fit the widest page including review controls" aria-label="Fit review" aria-pressed="false">
    <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M9.5 3v10M4 6h3M4 9h2M12 6h.1M12 9h.1"/></svg><span>Fit review</span>
   </button>
  </div>
 </nav>
</header>
<div id="error-bar" class="error-bar" hidden><span id="error-message" role="alert"></span><button id="retry-save" type="button" hidden>Retry save</button><button id="reload-pdf" type="button">Reload saved PDF</button></div>
<div class="pdf-workspace">
 <main id="pages" aria-label="PDF review pages" tabindex="-1"></main>
 <div class="pdf-scrollbar">
  <button id="scroll-up" type="button" aria-controls="pages" aria-label="Scroll up" title="Scroll up" disabled></button>
  <div class="change-scrollbar" role="scrollbar" tabindex="0" aria-controls="pages" aria-orientation="vertical"
   aria-label="Scroll PDF and jump to review changes" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0"
   title="Click a marker to jump to a change. Accepted changes are green and ignored changes are red.">
   <div class="change-scrollbar-thumb"></div>
   <div class="change-markers" aria-hidden="true"></div>
  </div>
  <button id="scroll-down" type="button" aria-controls="pages" aria-label="Scroll down" title="Scroll down" disabled></button>
 </div>
</div>
<div id="review-menu" class="review-menu" role="menu" hidden></div>
<section id="explanation" class="explanation" role="dialog" aria-labelledby="explanation-title" hidden><div class="explanation-heading"><strong id="explanation-title">Why</strong><button id="close-explanation" type="button" aria-label="Close details">×</button></div><div id="explanation-text"></div></section>
<script nonce="${nonce}" type="module" src="${asset('media','pdf-review.js')}"></script></body></html>`;
}
