/* Actual Chromium layout tests for production media/review.js and media/review.css.
 * Run: node test/review-browser.cjs
 * No additional packages or browser downloads. HTTP and CDP bind to localhost; only the
 * VS Code transport and host state are mocked. Target-file writes are covered
 * separately by the real Extension Host suite.
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const Module = require('node:module');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const root = path.resolve(__dirname, '..');
const scratchRoot = path.join(root, '.codex-test-ui');
const runName = new Date().toISOString().replace(/[:.]/g, '-');
const runDir = path.join(scratchRoot, runName);
const results = [];
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
let browser, server, cdp, computeInlineChanges, computeFileInlineChanges, parseRequestDocument, resolveRequest, pendingProposalRange, createRequestViewHtml, applyReviewAction, getReviewActions, browserLog = '', runCreated = false;

async function findBrowser() {
  const candidates = [
    process.env.RR_BROWSER_EXECUTABLE,
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { await fs.access(candidate); return candidate; } catch { /* Try next installed browser. */ }
  }
  throw new Error('No installed Edge/Chrome found. Set RR_BROWSER_EXECUTABLE to an existing Chromium browser.');
}

function createFixture() {
  let before = '', after = '';
  const hunks = [];
  const lineCount = text => (text.match(/\n/g) || []).length;
  const keep = text => { before += text; after += text; };
  const change = (id, original, proposed) => {
    hunks.push({ id, index: hunks.length, start: before.length, end: before.length + original.length,
      before: original, after: proposed, oldStart: lineCount(before) + 1, newStart: lineCount(after) + 1,
      oldLines: lineCount(original), newLines: lineCount(proposed), contextBefore: [], contextAfter: [], decision: 'pending' });
    before += original; after += proposed;
  };
  keep('Literal <img src=x onerror="window.__xss=1"> & <script>window.__xss=2</script>\n');
  keep('Opening unchanged context.\n');
  change('grow', 'Let \\(F_1(x)=x^2+α\\) and \\(G_1(y)=y+β\\), 한글😀.\n',
    'Let \\(F_2(x)=x^3+λ\\) and \\(G_2(y)=y+γ\\), 한글😃.\nReplacement second.\nReplacement third.\n');
  keep('Context after replacement.\nAnother unchanged line.\n');
  change('delete', 'Remove first.\nRemove second.\nRemove third.\n', '');
  keep('Context after deletion.\nAnother stable line.\n');
  change('insert', '', 'Inserted <svg onload="window.__xss=3">literal</svg>.\nInserted second.\n');
  keep('Context after insertion.\nAnother shared line.\n');
  change('shrink', 'Old long first.\nOld long second.\nOld long third.\n', 'Short replacement.\n');
  for (let line = 1; line <= 100; line++) keep('Shared trailing context ' + String(line).padStart(3, '0') + '.\n');
  return { type: 'state', revision: 'browser-fixture-v1', requestName: 'manuscript.tex.rr',
    title: 'Review <img src=x onerror="window.__xss=4"> as text',
    description: 'A long explanation to exercise expanding and wrapping the reason area. '.repeat(8) + '<script>window.__xss=5</script>',
    trusted: true, busy: false, unchangedOpacity: 20, defaultLayout: 'sideBySide',
    files: [{ path: 'examples/manuscript.tex', before,
      reason: 'Reason <svg onload="window.__xss=6">literal content</svg>', hunks }] };
}
const fixture = createFixture();
fixture.files[0].hunks[0].explanation = 'Specific reason <img src=x onerror="window.__xss=7"> kept as text. ' + 'Additional context for this change. '.repeat(8);
fixture.files[0].hunks[1].explanation = '';
fixture.files[0].hunks[2].explanation = 'An insertion needs its own rationale.';
// The fourth hunk deliberately omits explanation; blank and absent are both disabled.

// Inline fixtures use the production core helper loaded in main().
function mockScript() {
  return `'use strict';\nwindow.__xss = 0;\nwindow.__messages = [];\nwindow.__savedState = JSON.parse(sessionStorage.getItem('rr-view-state') || '{}');\nwindow.__fixture = ${JSON.stringify(fixture)};\n` +
    `window.__setReview = next => { window.__review = structuredClone(next); window.dispatchEvent(new MessageEvent('message', { data: window.__review })); };\n` +
    `window.acquireVsCodeApi = () => ({ getState: () => window.__savedState, setState: value => { window.__savedState = value; sessionStorage.setItem('rr-view-state', JSON.stringify(value)); }, postMessage: message => {\n` +
    `window.__messages.push(structuredClone(message));\n` +
    `if (message.type === 'reviewActions' && !window.__deferReviewActions) { queueMicrotask(()=>window.dispatchEvent(new MessageEvent('message',{data:{type:'reviewActionsResult',editId:message.editId,reviewActions:window.__review.files.find(f=>f.path===message.filePath)?.hunks.find(h=>h.id===message.hunkId)?.reviewActions||[{id:'comment',label:'Keep original as comments',enabled:true}]}}))); }\n` +
    `if (message.type === 'decide' || message.type === 'decideFile' || message.type === 'undo' || message.type === 'undoFile') {\n` +
    `if (window.__deferDecisions) return;\n` +
    `const next = structuredClone(window.__review); const file = next.files.find(item => item.path === message.filePath);\n` +
    `if (!file || message.revision !== next.revision) throw new Error('Invalid decision transport');\n` +
    `if (message.type === 'undoFile') { for (const hunk of file.hunks) hunk.decision = 'pending'; }\n` +
    `else if (message.type === 'undo') { const hunk = file.hunks.find(item => item.id === message.hunkId); if (!hunk || hunk.decision === 'pending') throw new Error('Invalid undo transport'); hunk.decision = 'pending'; }\n` +
    `else for (const hunk of file.hunks) if (message.type === 'decideFile' ? (hunk.decision === 'pending' || (hunk.decision === 'ignored' && message.decision === 'accepted' && message.includeIgnored === true)) : (hunk.decision === 'pending' && hunk.id === message.hunkId)) hunk.decision = message.decision;\n` +
    `if (next.closed && file.hunks.some(hunk => hunk.decision === 'pending')) next.closed = false;\n` +
    `window.__setReview(next); if(message.quickDecisionId && !window.__deferQuickAck) queueMicrotask(()=>window.dispatchEvent(new MessageEvent("message",{data:{type:"quickDecisionResult",quickDecisionId:message.quickDecisionId,filePath:message.filePath,hunkId:message.hunkId,decision:message.decision,success:true}}))); }\n` +
    `} });\n`;
}

function profileReviewScript(script) {
  if (!process.env.RR_UI_PROFILE) return script;
  let source=script.toString();const start=source.indexOf('  function render(restoreFocus = true) {'),end=source.indexOf("  window.addEventListener('message'",start);
  let render=source.slice(start,end);
  render=render.replace('    if (!state) return;','    if (!state) return; const phases = {}; let phaseStart = performance.now(); const mark = name => {phases[name] = performance.now() - phaseStart; phaseStart = performance.now();};');
  for(const [statement,name] of [
    ['    captureViewport();','capture'],
    ['      const documentView = notebook ? renderNotebook(file, busy, closed) : renderDocument(file, busy);','document'],
    ['    reconcileChildren(app, appChildren);','reconcile'],
    ['    viewRows = Array.from(root.querySelectorAll(\'[data-row-key]\'));','overview'],
    ['    updateLayout(); restoreViewport();','layout'],
    ['    saveViewState();','finish']
  ]) render=render.replace(statement,statement+' mark('+JSON.stringify(name)+');');
  render=render.replace('    saveViewState(); mark("finish");','    saveViewState(); mark("finish"); window.__renderPhases = phases;');
  return Buffer.from(source.slice(0,start)+render+source.slice(end));
}

async function startServer() {
  const [css,js,findJs,createCss,createJs,highlightJs,notebookCss,notebookJs,notebookMarkdownJs] = await Promise.all([
    fs.readFile(process.env.RR_UI_BASELINE_STYLESHEET || path.join(root,'media','review.css')),
    fs.readFile(process.env.RR_UI_BASELINE_SCRIPT || path.join(root,'media','review.js')),
    fs.readFile(path.join(root,'media','review-find.js')),
    ...['create-request.css','create-request.js'].map(name=>fs.readFile(path.join(root,'media',name))),
    fs.readFile(path.join(runDir,'review-highlight.js')),
    fs.readFile(path.join(root,'media','notebook-review.css')),
    fs.readFile(path.join(root,'media','notebook-review.js')),
    fs.readFile(path.join(runDir,'notebook-markdown.js'))
  ]);
  const createTheme = ':root{--vscode-foreground:#d4d4d4;--vscode-editor-background:#1e1e1e;--vscode-descriptionForeground:#aaa;--vscode-input-background:#252526;--vscode-input-foreground:#d4d4d4;--vscode-panel-border:#555;--vscode-button-secondaryForeground:#fff;--vscode-button-secondaryBackground:#3a3d41;--vscode-button-secondaryHoverBackground:#45494e;--vscode-button-foreground:#fff;--vscode-button-background:#0e639c;--vscode-button-hoverBackground:#1177bb;--vscode-focusBorder:#007fd4;--vscode-errorForeground:#f48771;}';
  let createHtml = createRequestViewHtml({cspSource:"'self'",asWebviewUri:uri=>({toString:()=>'/'+path.basename(uri.fsPath)})},{fsPath:root});
  const nonce = createHtml.match(/<script nonce="([^"]+)"/)[1];
  createHtml = createHtml.replace('</head>','<link rel="stylesheet" href="/create-theme.css"></head>').replace('<script nonce=', '<script nonce="'+nonce+'" src="/create-mock.js"></script><script nonce=');
  const createMock = "window.__createMessages=[];window.__xss=0;window.__setCreate=state=>{window.__createState=structuredClone(state);window.dispatchEvent(new MessageEvent('message',{data:state}));};window.acquireVsCodeApi=()=>({postMessage:message=>window.__createMessages.push(structuredClone(message)),getState:()=>({}),setState:()=>{}});";
  const html = Buffer.from('<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Revision Request layout fixture</title><link rel="stylesheet" href="/review.css"><link rel="stylesheet" href="/notebook-review.css"></head><body><div id="app"></div><script src="/mock.js"></script><script src="/review-highlight.js"></script><script src="/notebook-markdown.js"></script><script src="/notebook-review.js"></script><script src="/review-find.js"></script><script src="/review.js"></script></body></html>');
  const routes = new Map([
    ['/', ['text/html; charset=utf-8', html]],
    ['/review.css', ['text/css; charset=utf-8', css]],
    ['/review-find.js', ['text/javascript; charset=utf-8', findJs]],
    ['/review.js', ['text/javascript; charset=utf-8', profileReviewScript(js)]],
    ['/review-highlight.js', ['text/javascript; charset=utf-8', highlightJs]],
    ['/notebook-review.css', ['text/css; charset=utf-8', notebookCss]],
    ['/notebook-review.js', ['text/javascript; charset=utf-8', notebookJs]],
    ['/notebook-markdown.js', ['text/javascript; charset=utf-8', notebookMarkdownJs]],
    ['/mock.js', ['text/javascript; charset=utf-8', Buffer.from(mockScript())]],
    ['/create', ['text/html; charset=utf-8', Buffer.from(createHtml)]],
    ['/create-request.css', ['text/css; charset=utf-8', createCss]],
    ['/create-request.js', ['text/javascript; charset=utf-8', createJs]],
    ['/create-theme.css', ['text/css; charset=utf-8', Buffer.from(createTheme)]],
    ['/create-mock.js', ['text/javascript; charset=utf-8', Buffer.from(createMock)]]
  ]);
  server = http.createServer((request, response) => {
    const route = routes.get(request.url);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'none'; base-uri 'none'");
    if (!route) { response.writeHead(404); response.end(); return; }
    response.setHeader('Content-Type', route[0]); response.end(route[1]);
  });
  server.on('connect', (_request, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port + '/';
}

class Devtools {
  constructor(socket) {
    this.socket = socket; this.nextId = 1; this.pending = new Map(); this.exceptions = [];
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      if (message.method === 'Runtime.exceptionThrown') this.exceptions.push(message.params.exceptionDetails);
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id); clearTimeout(waiting.timer);
      if (message.error) waiting.reject(new Error(JSON.stringify(message.error))); else waiting.resolve(message.result);
    });
    socket.addEventListener('close', () => {
      for (const waiting of this.pending.values()) { clearTimeout(waiting.timer); waiting.reject(new Error('CDP socket closed')); }
      this.pending.clear();
    });
  }
  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('Cannot connect to browser CDP')), { once: true });
    });
    return new Devtools(socket);
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('CDP timed out: ' + method)); }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
}

async function startBrowser(executable, url) {
  const profile = path.join(runDir, 'profile');
  await fs.mkdir(profile, { recursive: true });
  browser = spawn(executable, [
    '--headless=new', '--disable-gpu', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--disable-default-apps', '--disable-extensions', '--disable-sync',
    '--disable-domain-reliability', '--disable-client-side-phishing-detection', '--metrics-recording-only',
    '--proxy-server=' + url, '--proxy-bypass-list=localhost;127.0.0.1', '--disable-quic',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', 'about:blank'
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let launchError;
  browser.on('error', error => { launchError = error; });
  for (const stream of [browser.stdout, browser.stderr]) stream.on('data', chunk => { browserLog = (browserLog + chunk).slice(-64000); });
  let port;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (launchError) throw launchError;
    if (browser.exitCode !== null) throw new Error('Browser exited while starting: ' + browserLog);
    try { port = Number((await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0]); if (port) break; } catch { /* Browser is starting. */ }
    await delay(100);
  }
  if (!port) throw new Error('Browser did not expose local CDP: ' + browserLog);
  let target;
  while (Date.now() < deadline) {
    try { target = (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(item => item.type === 'page'); } catch { /* Devtools may not yet be serving. */ }
    if (target) break;
    await delay(100);
  }
  if (!target) throw new Error('No isolated browser page available');
  cdp = await Devtools.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  await cdp.send('Page.navigate', { url });
  while (Date.now() < deadline) {
    if (await cdp.evaluate("Boolean(window.__messages && window.__messages.some(message => message.type === 'ready'))")) return;
    await delay(50);
  }
  throw new Error('Production review.js did not send ready');
}

const settle = () => cdp.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
async function runTest(name, action) {
  try { const detail = await action(); results.push({ name, passed: true, detail }); console.log('PASS ' + name); }
  catch (error) { results.push({ name, passed: false, error: error.stack }); throw error; }
}
async function screenshot(name) {
  const result = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await fs.writeFile(path.join(runDir, name + '.png'), Buffer.from(result.data, 'base64'));
}
async function resetFixture(width) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: false });
  await cdp.evaluate('window.__messages = []; window.__savedState = {}; window.__setReview(structuredClone(window.__fixture))');
  await settle();
}

// Read actual Chromium geometry, including rows outside the visible viewport.
async function geometry() {
  return cdp.evaluate(`(() => {
    const rect = node => { const box = node.getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height }; };
    const pair = node => ({ left: rect(node.children[0]), right: rect(node.children[1]), children: node.children.length });
    const scroll = document.querySelector('[data-scroll-area]');
    return {
      banner: pair(document.querySelector('.comparison-header')),
      gutter: document.querySelector('.hunk > .action-gutter')?.getBoundingClientRect().width,
      blocks: Array.from(document.querySelectorAll('.paired-document > .diff-row,.paired-document > .hunk'), rect),
      headings: Array.from(document.querySelectorAll('.hunk-heading'), pair),
      rows: Array.from(document.querySelectorAll('.diff-row[data-pair="code"]'), pair),
      spacers: { left: document.querySelectorAll('.code-side.left.empty').length, right: document.querySelectorAll('.code-side.right.empty').length },
      scroll: { top: scroll.scrollTop, height: scroll.clientHeight, total: scroll.scrollHeight, rect: rect(scroll) },
      scrollers: document.querySelectorAll('[data-scroll-area]').length,
      viewport: { width: innerWidth, height: innerHeight }
    };
  })()`);
}
function assertAligned(measurements) {
  assert.equal(measurements.scrollers, 1, 'Both columns must use one shared vertical scroll container');
  assert.ok(measurements.rows.length > 100, 'Long fixture must exercise scrolling');
  assert.ok(measurements.gutter > 0, 'The left margin is reserved for change actions');
  for (const [index, pair] of [measurements.banner, ...measurements.headings, ...measurements.rows].entries()) {
    assert.equal(pair.children, 2, 'Pair ' + index + ' has exactly two sides');
    assert.ok(pair.left.height > 0, 'Pair ' + index + ' has visible height');
    assert.ok(Math.abs(pair.left.y - pair.right.y) < 0.6, 'Pair ' + index + ' starts at the same vertical position');
    assert.ok(Math.abs(pair.left.height - pair.right.height) < 0.6, 'Pair ' + index + ' has equal side heights');
    const margin = pair === measurements.banner ? 0 : measurements.gutter;
    assert.ok(Math.abs(pair.left.x - measurements.banner.left.x - margin) < 1.1, 'Pair ' + index + ' starts after the fixed left margin');
    assert.ok(Math.abs(pair.left.width + margin - measurements.banner.left.width) < 1.1, 'Pair ' + index + ' fills the original column beside the controls');
    assert.ok(Math.abs(pair.right.width - measurements.banner.right.width) < 1.1, 'Pair ' + index + ' matches the proposed column width');
  }
  for (const pair of [...measurements.headings, ...measurements.rows]) assert.ok(Math.abs(measurements.banner.right.x - pair.right.x) < 1.1, 'Banner and source column dividers align horizontally');
  assert.ok(measurements.scroll.height > 150, 'Comparison retains a usable height');
  assert.ok(measurements.scroll.total > measurements.scroll.height, 'Fixture must overflow vertically');
}
async function assertTextProjection(sides = ['left', 'right']) {
  const actual = await cdp.evaluate(`(() => {
    const data = {};
    for (const side of ['left', 'right']) {
      const cells = Array.from(document.querySelectorAll('.code-side.' + side + '[data-line]'));
      data[side] = { text: cells.map(cell => cell.querySelector('.code-text').textContent.replace(/\u200b/g, '')).join('\\n'), numbers: cells.map(cell => Number(cell.dataset.line)) };
    }
    return { data, state: window.__review };
  })()`);
  const file = actual.state.files[0];
  for (const side of sides) {
    let expected = '', offset = 0;
    for (const hunk of file.hunks) {
      expected += file.before.slice(offset, hunk.start);
      expected += side === 'left' ? hunk.decision === 'accepted' ? hunk.after : hunk.before : hunk.decision === 'ignored' ? hunk.before : hunk.after;
      offset = hunk.end;
    }
    expected += file.before.slice(offset);
    assert.equal(actual.data[side].text, expected, side + ' displays the exact expected source lines');
    assert.deepEqual(actual.data[side].numbers, actual.data[side].numbers.map((_, index) => index + 1), side + ' line numbers are consecutive');
  }
}
async function opacityValues() {
  return cdp.evaluate(`(() => {
    const effective = node => { let value = 1; while (node && node.nodeType === 1) { value *= Number(getComputedStyle(node).opacity); node = node.parentElement; } return value; };
    const values = selector => Array.from(document.querySelectorAll(selector), effective);
    return {
      rightContext: values('.code-side.right.context .code-text'),
      rightPending: values('.code-side.right.added .code-text'),
      left: values('.code-side.left[data-line] .code-text'),
      actions: values('.hunk-pending .action-gutter button:not(:disabled)'),
      sliderCount: document.querySelectorAll('input[type=range]').length
    };
  })()`);
}
function assertOpacity(actual, expected) {
  assert.ok(actual.rightContext.length > 100, 'There are right-side unchanged rows');
  for (const value of actual.rightContext) assert.ok(Math.abs(value - expected) < 0.0001, 'Right unchanged text opacity equals setting');
  for (const group of ['rightPending', 'left', 'actions']) {
    assert.ok(actual[group].length > 0, group + ' exists');
    for (const value of actual[group]) assert.equal(value, 1, group + ' stays fully opaque');
  }
  assert.equal(actual.sliderCount, 0, 'Opacity is controlled in extension settings, not a preview slider');
}
async function clickDecision(id, decision) {
  const key = fixture.files[0].path + ':' + id + ':' + decision;
  await cdp.evaluate(`(() => {
    const button = Array.from(document.querySelectorAll('[data-focus-key]')).find(node => node.dataset.focusKey === ${JSON.stringify(key)});
    if (!button || button.disabled) throw new Error('Expected enabled decision button');
    button.focus({preventScroll:true}); button.click();
  })()`);
  await settle();
  const message = await cdp.evaluate('window.__messages.filter(message => message.type === "decide").at(-1)');
  assert.deepEqual(message, { type: 'decide', filePath: fixture.files[0].path, hunkId: id,
    decision: decision === 'accept' ? 'accepted' : 'ignored', revision: fixture.revision });
}

async function inlinePresentation() {
  return cdp.evaluate(`(() => {
    const row = document.querySelector('[data-hunk-row="grow"]');
    const rect = node => { const box = node.getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height }; };
    const alpha = color => color === 'transparent' ? 0 : color.startsWith('rgba(') ? Number(color.slice(color.lastIndexOf(',') + 1, -1)) : 1;
    const sides = {};
    for (const side of ['left', 'right']) {
      const cell = row.querySelector('.code-side.' + side);
      const source = cell.querySelector('.code-text');
      const spans = Array.from(source.querySelectorAll('.inline-common, .inline-changed'), span => {
        const css = getComputedStyle(span);
        return { text: span.textContent, changed: span.classList.contains('inline-changed'), rect: rect(span),
          colorAlpha: alpha(css.color), background: css.backgroundColor, backgroundAlpha: alpha(css.backgroundColor) };
      });
      const background = getComputedStyle(cell).backgroundColor;
      sides[side] = { text: source.textContent, background, backgroundAlpha: alpha(background), spans };
    }
    const effective = node => { let value = 1; while (node && node.nodeType === 1) { value *= Number(getComputedStyle(node).opacity); node = node.parentElement; } return value; };
    const context = Array.from(document.querySelectorAll('.code-side.context .code-text'), node => ({
      right: node.closest('.code-side').classList.contains('right'), colorAlpha: alpha(getComputedStyle(node).color), opacity: effective(node)
    }));
    return { sides, context, controls: document.querySelectorAll('input:not(#rr-find-input,#rr-replace-input),select').length,
      rowHighlight: document.querySelector('.review-app').classList.contains('highlight-changed-lines'),
      onlyChanged: document.querySelector('.review-app').classList.contains('show-only-changed-text'),
      code: document.querySelector('.paired-document').textContent,
      injected: Array.from(document.querySelectorAll('#app img,#app svg,#app script')).filter(node=>!node.matches('.quick-review-toggle > svg.quick-review-icon, .original-refresh-button > svg.original-refresh-icon')).length, xss: window.__xss };
  })()`);
}
function inlineRects(snapshot) {
  return Object.fromEntries(Object.entries(snapshot.sides).map(([side, value]) => [side, value.spans.map(span => ({ text: span.text, changed: span.changed, rect: span.rect }))]));
}
function assertInlinePresentation(snapshot, lineHighlight, onlyChanged, baseline) {
  assert.equal(snapshot.rowHighlight, lineHighlight); assert.equal(snapshot.onlyChanged, onlyChanged);
  assert.equal(snapshot.controls, 0, 'Highlight preferences live only in extension settings');
  assert.equal(snapshot.injected, 0); assert.equal(snapshot.xss, 0);
  for (const [side, value] of Object.entries(snapshot.sides)) {
    const common = value.spans.filter(span => !span.changed), changed = value.spans.filter(span => span.changed);
    assert.ok(common.length >= 2, 'Separated word edits retain common source text');
    const oldSide = side === 'left';
    const expected = fixture.files[0].hunks[0].inlineChanges[0][oldSide ? 'before' : 'after'];
    assert.deepEqual(changed.map(span => span.text), expected.filter(segment => segment.changed).map(segment => segment.text),
      'Rendering preserves the language-specific highlight boundaries supplied by the core');
    assert.equal(value.text, fixture.files[0].hunks[0][side === 'left' ? 'before' : 'after'].split('\n')[0], 'Spans preserve exact LaTeX/Unicode text');
    assert.ok(value.text.includes('한글') && value.text.includes(side === 'left' ? '😀' : '😃'), 'Unicode stays literal');
    assert.ok(lineHighlight ? value.backgroundAlpha > 0 : value.backgroundAlpha === 0, 'Only the row tint follows Highlight Changed Lines');
    for (const span of changed) {
      assert.ok(span.backgroundAlpha > 0 && span.backgroundAlpha > value.backgroundAlpha, 'Changed words retain a stronger background');
      assert.ok(span.colorAlpha > 0, 'Changed words remain visible');
    }
    for (const span of common) assert.ok(onlyChanged ? span.colorAlpha === 0 : span.colorAlpha > 0, 'Only common pending words follow Show Only Changed Text');
    if (baseline) assert.deepEqual(changed.map(span => span.background), baseline.sides[side].spans.filter(span => span.changed).map(span => span.background), 'Word highlights are independent of both settings');
  }
  for (const item of snapshot.context) {
    assert.ok(item.colorAlpha > 0, 'Unrelated context foreground remains visible');
    assert.equal(item.opacity, item.right ? 0.2 : 1, 'Unrelated context keeps its existing opacity');
  }
  if (baseline) assert.deepEqual(inlineRects(snapshot), inlineRects(baseline), 'Hiding common text preserves every span position and width');
}
// Read CSS placement instead of the order of hidden and visible toolbar children in the DOM.
function visibleActionButtons(group) {
  return [...group.querySelectorAll('button')].filter(node=>node.getClientRects().length)
    .sort((a,b)=>a.getBoundingClientRect().y-b.getBoundingClientRect().y || a.getBoundingClientRect().x-b.getBoundingClientRect().x);
}
async function inspectHunkActions(id) {
  return cdp.evaluate(`(() => {
    const row = Array.from(document.querySelectorAll('[data-hunk-row]')).find(node => node.dataset.hunkRow === ${JSON.stringify(id)});
    if (!row) throw new Error('Missing visible hunk action row');
    const actions = row.closest('.hunk').querySelector('.action-gutter .inline-actions');
    const rect = node => { if (!node) return null; const box = node.getBoundingClientRect(); return { x: box.x, right: box.right, height: box.height }; };
    const undo = Array.from(actions.querySelectorAll('button')).find(button => button.textContent === 'Undo');
    return { accept: rect(actions.querySelector('.button-accept')), why: rect(actions.querySelector('.why-toggle')),
      badge: rect(actions.querySelector('.badge')), undo: rect(undo), badgeText: actions.querySelector('.badge')?.textContent,
      changedSpans: row.closest('.hunk').querySelectorAll('.inline-changed').length,
      whyCount: actions.querySelectorAll('.why-toggle').length, buttons: (${visibleActionButtons})(actions).map(button => button.textContent),
      emptyPair: row.querySelectorAll('.code-side.empty').length === 2,
      hasLineNumbers: Boolean(row.querySelector('.code-side[data-line]')) };
  })()`);
}
async function clickUndo(id) {
  const key = fixture.files[0].path + ':' + id + ':undo';
  await cdp.evaluate(`(() => {
    const button = Array.from(document.querySelectorAll('[data-focus-key]')).find(node => node.dataset.focusKey === ${JSON.stringify(key)});
    if (!button || button.disabled) throw new Error('Expected enabled Undo button');
    button.focus({ preventScroll: true }); button.click();
  })()`);
  await settle();
  const message = await cdp.evaluate('window.__messages.filter(message => message.type === "undo").at(-1)');
  assert.deepEqual(message, { type: 'undo', filePath: fixture.files[0].path, hunkId: id, revision: fixture.revision });
}
async function expandNavigation(id) {
  const opened = await cdp.evaluate('('+function(id) {
    const block = [...document.querySelectorAll('[data-overview-hunk]')].find(node=>node.dataset.overviewHunk===id);
    const toggle = block?.querySelector('.navigation-toggle[aria-expanded="false"]');
    if (!toggle?.getClientRects().length) return false;
    toggle.click(); return true;
  }.toString()+')('+JSON.stringify(id)+')');
  if (opened) await settle();
}
async function clickWhy(id) {
  await expandNavigation(id);
  await cdp.evaluate('(() => { const existing=document.querySelector(".why-popover"); if(existing){existing.querySelector(".why-close").click();return;} const toggle=Array.from(document.querySelectorAll(".why-toggle")).find(item=>item.dataset.whyId==='+JSON.stringify(id)+'); if(!toggle || toggle.disabled)throw Error("Expected enabled actions button");toggle.click(); document.querySelector(".review-action-why")?.click(); })()');
  await settle();
}
async function clickMore(id) {
  await expandNavigation(id);
  await cdp.evaluate('(() => {const button=[...document.querySelectorAll(".review-menu-toggle")].find(node=>node.dataset.whyId==='+JSON.stringify(id)+'),scroll=document.querySelector("[data-scroll-area]");if(!button)return;const r=button.getBoundingClientRect(),view=scroll.getBoundingClientRect();if(r.top<view.top||r.bottom>view.bottom)button.scrollIntoView({block:"nearest"});})()');await settle();
  await cdp.evaluate('(() => { const toggle=Array.from(document.querySelectorAll(".review-menu-toggle")).find(item=>item.dataset.whyId==='+JSON.stringify(id)+');if(!toggle || toggle.disabled)throw Error("Expected enabled actions button");toggle.click(); })()');
  await settle();
}
async function assertNoLayoutShift(before) {
  const after = await geometry(); assertAligned(after);
  assert.deepEqual(after.rows, before.rows, 'Popover must not move source rows');
  assert.deepEqual(after.banner, before.banner, 'Popover must not change banner height');
  assert.equal(after.scroll.top, before.scroll.top, 'Popover must not move the shared scroll position');
}

async function editSnapshot() {
  return cdp.evaluate(`(() => {
    const editor = document.querySelector('.pending-editor');
    if (!editor) return null;
    const area = editor.querySelector('textarea'), box = editor.getBoundingClientRect(), areaBox = area.getBoundingClientRect();
    const block = editor.closest('.hunk,.pending-editor-fallback');
    const actions = block.querySelector('.pending-editor-actions'), gutter = actions.closest('.action-gutter').getBoundingClientRect();
    return {
      draft:area.value, readOnly:area.readOnly, wrap:area.wrap, whiteSpace:getComputedStyle(area).whiteSpace,
      selection:[area.selectionStart,area.selectionEnd], direction:area.selectionDirection, scroll:[area.scrollTop,area.scrollLeft],
      error:editor.querySelector('.pending-editor-error')?.textContent, acceptDisabled:actions.querySelector('[data-focus-key="edit:accept"]').disabled,
      focused:document.activeElement.dataset.focusKey, rect:{x:box.x,y:box.y,right:box.right,bottom:box.bottom},
      area:{x:areaBox.x,right:areaBox.right,width:area.clientWidth,scrollWidth:area.scrollWidth}, gutter:{x:gutter.x,right:gutter.right},
      position:getComputedStyle(editor).position, role:editor.getAttribute('role'),
      buttons:Array.from(actions.querySelectorAll('button[data-focus-key^="edit:"]:not(.navigation-toggle,.review-pdf-link)'),node=>node.textContent), persisted:window.__savedState.editing
    };
  })()`);
}
async function directEditorSnapshot(id, remember = false) {
  return cdp.evaluate(`(() => {
    const source = Array.from(document.querySelectorAll('[data-edit-hunk]')).find(node => node.dataset.editHunk === ${JSON.stringify(id)});
    const area = source?.querySelector('textarea');
    if (!area) throw new Error('Pending source must already contain its native input before focus');
    const mirror = source.querySelector('.code-text'), row = source.closest('.diff-row');
    const rect = node => { const box = node.getBoundingClientRect(); return {x:box.x,y:box.y,width:box.width,height:box.height}; };
    const walker = document.createTreeWalker(mirror, NodeFilter.SHOW_TEXT); let first;
    while (walker.nextNode()) if (walker.currentNode.textContent.length) {first=walker.currentNode; break;}
    const glyph = document.createRange(); glyph.setStart(first,0); glyph.setEnd(first,1);
    const css = getComputedStyle(area), mirrorCss = getComputedStyle(mirror);
    const typography = style => Object.fromEntries(['fontFamily','fontSize','fontWeight','fontStyle','lineHeight','letterSpacing','tabSize','whiteSpace','wordBreak','overflowWrap'].map(key=>[key,style[key]]));
    if (${remember}) {window.__directPendingArea=area; window.__directPendingRow=row;}
    return {draft:area.value, text:mirror.textContent, row:rect(row), mirror:rect(mirror), glyph:rect(glyph), area:rect(area),
      sameInput:window.__directPendingArea===area, sameRow:window.__directPendingRow===row, focused:document.activeElement===area,
      selection:[area.selectionStart,area.selectionEnd], typography:typography(css), mirrorTypography:typography(mirrorCss),
      border:['Top','Right','Bottom','Left'].map(side=>css['border'+side+'Width']),
      padding:['Top','Right','Bottom','Left'].map(side=>css['padding'+side]), outline:css.outlineStyle,
      shadow:css.boxShadow, background:css.backgroundColor, cellBackground:getComputedStyle(source.closest('.code-side')).backgroundColor};
  })()`);
}
function assertSeamlessInput(snapshot) {
  assert.deepEqual(snapshot.border,['0px','0px','0px','0px'],'Native input adds no border');
  assert.deepEqual(snapshot.padding,['0px','0px','0px','0px'],'Native input adds no text inset');
  assert.equal(snapshot.outline,'none','Focus adds no blue outline');
  assert.equal(snapshot.shadow,'none','Native input adds no box shadow');
  assert.ok(['transparent','rgba(0, 0, 0, 0)'].includes(snapshot.background),'Native input leaves the code background visible');
  assert.deepEqual(snapshot.typography,snapshot.mirrorTypography,'Caret and selection use the same text metrics as the visible code');
  for (const coordinate of ['x','y','width','height']) {
    assert.ok(Math.abs(snapshot.area[coordinate]-snapshot.mirror[coordinate])<0.6,'Native input overlays the existing code '+coordinate);
  }
}
async function nativeEditorKey(key, modifiers = 0) {
  const keys = {Home:36,End:35,ArrowRight:39,ArrowLeft:37,ArrowUp:38,ArrowDown:40,PageUp:33,PageDown:34,f:70,h:72,Tab:9,F3:114,Backspace:8,Escape:27,Enter:13};
  const event = {key,code:key==='f' || key==='h'?'Key'+key.toUpperCase():key,windowsVirtualKeyCode:keys[key],nativeVirtualKeyCode:keys[key],modifiers};
  await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',...event});
  await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',...event});
  await settle();
}
async function openEdit(id, method = 'click', row = 0) {
  const findSource = "Array.from(document.querySelectorAll('[data-edit-hunk]')).find(node => node.dataset.editHunk === " + JSON.stringify(id) + " && Number(node.dataset.editRow) === " + row + ")";
  if (method === 'click') {
    const point = await cdp.evaluate("(() => { const source = " + findSource + "; if (!source) throw new Error('Missing editable pending source'); source.scrollIntoView({block:'nearest'}); const box=source.getBoundingClientRect(); return {x:box.x+Math.min(12,box.width/2),y:box.y+Math.min(10,box.height/2)}; })()");
    await cdp.send('Input.dispatchMouseEvent', {type:'mousePressed',button:'left',clickCount:1,...point});
    await cdp.send('Input.dispatchMouseEvent', {type:'mouseReleased',button:'left',clickCount:1,...point});
  } else {
    await cdp.evaluate("(() => { const source = " + findSource + "; if (!source) throw new Error('Missing editable pending source'); source.focus({preventScroll:true}); source.dispatchEvent(new KeyboardEvent('keydown',{key:" + JSON.stringify(method) + ",bubbles:true,cancelable:true})); })()");
  }
  await settle();
}
async function editorKey(key, modifiers = {}) {
  await cdp.evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown'," + JSON.stringify({key, bubbles:true,cancelable:true,...modifiers}) + "))");
  await settle();
}
async function writeDraft(draft) {
  await cdp.evaluate("(() => { const area = document.querySelector('.pending-editor textarea'); area.value = " + JSON.stringify(draft) + "; area.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText'})); })()");
  await settle();
}
async function editAck(message, fields) {
  await cdp.evaluate("window.dispatchEvent(new MessageEvent('message',{data:" + JSON.stringify({type:'editResult',filePath:message.filePath,hunkId:message.hunkId,editId:message.editId,...fields}) + "}))");
  await settle();
}
function assertInlineEditor(snapshot, width) {
  assert.ok(snapshot, 'Pending code has an in-place editor');
  assert.notEqual(snapshot.position, 'fixed', 'Editing must not open a floating popup');
  assert.notEqual(snapshot.position, 'absolute', 'Editor participates in the comparison layout');
  assert.notEqual(snapshot.role, 'dialog', 'Editing happens in the code column, not a dialog');
  assert.equal(snapshot.wrap, 'soft');
  assert.ok(['pre-wrap', 'break-spaces'].includes(snapshot.whiteSpace), 'Draft preserves source whitespace while soft-wrapping');
  assert.ok(snapshot.rect.x >= width / 2 - 10 && snapshot.rect.right <= width + 0.6, 'Editor stays in the proposed pane');
  assert.ok(snapshot.gutter.right <= snapshot.rect.x + 0.6, 'Editing keeps all actions to the left of the editor');
  assert.ok(snapshot.area.x >= snapshot.rect.x && snapshot.area.right <= snapshot.rect.right + 0.6, 'Draft text stays inside the editor');
  assert.ok(snapshot.area.scrollWidth <= snapshot.area.width + 1, 'The draft is fully readable without horizontal scrolling');
  assert.deepEqual([...snapshot.buttons].sort(), ['Accept', 'Ignore', '⋯'], 'Editing keeps the normal decision controls');
}
async function originalProjection() {
  return cdp.evaluate("Array.from(document.querySelectorAll('.code-side.left[data-line] .code-text'),node=>node.textContent.replace(/\u200b/g,'')).join('\\n')");
}
function singleLineFixture(before = 'Old text.\n', after = 'New text.\n', targetPath = fixture.files[0].path) {
  const hunk = {id:'direct',index:0,start:0,end:before.length,before,after,oldStart:1,newStart:1,
    oldLines:before?1:0,newLines:after?1:0,decision:'pending',contextBefore:[],contextAfter:[]};
  hunk.inlineChanges = computeInlineChanges(hunk, 40, targetPath);
  return {...structuredClone(fixture),files:[{path:targetPath,
    before:before+Array.from({length:105},(_,index)=>'Unchanged context '+index+'\n').join(''),hunks:[hunk]}]};
}

async function runLanguageHighlightTests(width) {
  await runTest(width+'px: TeX atom groups, padding-only edits and commands render exact language-specific highlights', async () => {
    const cases = [
      ['f(a)', 'f(b)', ['(a)'], ['(b)']],
      ['f( a )', 'f( b )', ['( a )'], ['( b )']],
      ['{a} [ b ]', '{c} [ d ]', ['{a} [ b ]'], ['{c} [ d ]']],
      ['(x - y)', '(x + y)', ['-'], ['+']],
      ['a[i+1]', 'a[i+2]', ['i+1'], ['i+2']],
      ['(a)', '( a )', [], [' ', ' ']],
      ['(\\alpha)', '(\\beta)', ['(\\alpha)'], ['(\\beta)']],
      ['\\alpha(x)', '\\beta(x)', ['\\alpha'], ['\\beta']],
      ['(a)(b)', '(b)', ['(a)'], []],
      ['(a)', '( b )(a)', [], ['( b )']],
      ['((a))', '([b])', ['(a)'], ['[b]']],
      ['((a))', '((b))', ['(a)'], ['(b)']]
    ];
    for (const [before,after,oldChanged,newChanged] of cases) {
      await resetFixture(width);
      const current = singleLineFixture(before+'\n',after+'\n');
      await cdp.evaluate('window.__setReview('+JSON.stringify(current)+')'); await settle();
      const visible = await cdp.evaluate('(()=>{const result={};for(const side of ["left","right"]){const cell=document.querySelector(".hunk .code-side."+side),source=cell.querySelector(".code-source"),code=source.querySelector(".code-text"),box=source.getBoundingClientRect(),gutter=cell.closest(".hunk").querySelector(".action-gutter").getBoundingClientRect();result[side]={text:code.textContent,changed:Array.from(code.querySelectorAll(".inline-changed"),node=>node.textContent),width:source.clientWidth,scroll:source.scrollWidth,left:box.left,gutter:gutter.right};}return result;})()');
      assert.equal(visible.left.text,before); assert.equal(visible.right.text,after);
      assert.deepEqual(visible.left.changed,oldChanged,before+' old highlights');
      assert.deepEqual(visible.right.changed,newChanged,after+' new highlights');
      for(const side of ['left','right']) assert.ok(visible[side].scroll<=visible[side].width+1,'Highlight grouping cannot hide source text');
      assert.ok(visible.left.gutter<=visible.left.left+.6,'Highlights stay inside the code column beyond the left margin');
      assertAligned(await geometry()); await assertTextProjection();
      assert.equal(await cdp.evaluate('window.__messages.some(message=>["decide","undo","editAndAccept"].includes(message.type))'),false);
    }
    await screenshot('comparison-'+width+'-tex-highlight-groups');
    const python = singleLineFixture('f(a)\n','f(b)\n','examples/sample.py');
    await cdp.evaluate('window.__setReview('+JSON.stringify(python)+')'); await settle();
    assert.deepEqual(await cdp.evaluate('Array.from(document.querySelectorAll(".hunk .code-side.left .inline-changed"),node=>node.textContent)'),['a']);
    assert.deepEqual(await cdp.evaluate('Array.from(document.querySelectorAll(".hunk .code-side.right .inline-changed"),node=>node.textContent)'),['b']);
    await assertTextProjection(); await resetFixture(width);
  });
}

async function runProgrammingHighlightTests(width) {
  await runTest(width+'px: Python JS JSON and Markdown show exact token highlights in both layouts', async () => {
    const cases = [
      ['examples/main.py','a[i+1]','a[i+2]',['1'],['2']],
      ['examples/main.py','first_name = 0.95','last_name = 0.99',['first_name','0.95'],['last_name','0.99']],
      ['examples/app.ts','user?.name === 1','user?.title !== 1',['name ==='],['title !==']],
      ['examples/app.js','`Hello ${name}`','`Hello ${user}`',['name'],['user']],
      ['examples/config.json','{"old key": "old value"}','{"new key": "new value"}',['old key','old'],['new key','new']],
      ['examples/README.md','**old title**','**new title**',['old'],['new']],
    ];
    for (const [target,before,after,oldChanged,newChanged] of cases) {
      await resetFixture(width);
      await cdp.evaluate('window.__setReview('+JSON.stringify(singleLineFixture(before+'\n',after+'\n',target))+')'); await settle();
      for (const mode of ['sideBySide','unified']) {
        if (mode === 'unified') await toggleLayout();
        const visible=await cdp.evaluate('(()=>{const result={};for(const side of ["left","right"]){const code=document.querySelector(".hunk .code-side."+side+" .code-text");result[side]={text:code.textContent,changed:Array.from(code.querySelectorAll(".inline-changed"),node=>node.textContent)};}return result;})()');
        assert.equal(visible.left.text,before); assert.equal(visible.right.text,after);
        assert.deepEqual(visible.left.changed,oldChanged); assert.deepEqual(visible.right.changed,newChanged);
        if (mode === 'sideBySide') {assertAligned(await geometry()); await assertTextProjection();}
      }
      await toggleLayout();
    }
    await resetFixture(width);
    const source='# Example\n~~~python\na[i+1]\n~~~\n**old title**\n'+Array.from({length:105},(_,index)=>'Unchanged context '+index+'\n').join('');
    const doc={path:'examples/README.md',request:[{line:3,before:'1',after:'2',status:'pending'},{line:5,before:'old',after:'new',status:'pending'}]};
    const resolved=resolveRequest(doc,source), highlights=computeFileInlineChanges(resolved.file,resolved.hunks,{},1000);
    const state={...structuredClone(fixture),files:[{path:doc.path,before:source,hunks:resolved.hunks.map(hunk=>({...hunk,decision:'pending',inlineChanges:highlights.get(hunk.id)}))}]};
    await cdp.evaluate('window.__setReview('+JSON.stringify(state)+')'); await settle();
    assert.deepEqual(await cdp.evaluate('Array.from(document.querySelectorAll(".hunk"),hunk=>Array.from(hunk.querySelectorAll(".right .inline-changed"),span=>span.textContent))'),[['2'],['new']]);
    assertAligned(await geometry()); await assertTextProjection();
    await screenshot('comparison-'+width+'-language-highlights');
    await resetFixture(width);
  });
}


function liveHighlightFixture(before, after, targetPath = 'examples/live.py', prefix = '', suffix = '') {
  const count = text => text ? text.replace(/\n$/, '').split('\n').length : 0;
  const tail = suffix + Array.from({length:105}, (_, index) => '# Unchanged context ' + index + '\n').join('');
  const hunk = {id:'live',index:0,start:prefix.length,end:prefix.length+before.length,before,after,
    oldStart:count(prefix)+1,newStart:count(prefix)+1,oldLines:count(before),newLines:count(after),
    decision:'pending',contextBefore:[],contextAfter:[]};
  const file = {path:targetPath,before:prefix+before+tail,after:prefix+after+tail,hunks:[hunk]};
  hunk.inlineChanges = computeFileInlineChanges(file,[hunk],{},1000).get(hunk.id);
  return {...structuredClone(fixture),files:[file]};
}
async function liveHighlightSnapshot(remember = false) {
  return cdp.evaluate('('+function(remember) {
    const hunk = document.querySelector('.hunk'), area = hunk.querySelector('textarea[data-focus-key="edit:draft"]');
    if (remember) window.__liveHighlightArea = area;
    const alpha = color => color === 'transparent' ? 0 : color.startsWith('rgba(') ? Number(color.slice(color.lastIndexOf(',')+1,-1)) : 1;
    const sides = {};
    for (const side of ['left','right']) {
      const codes = Array.from(hunk.querySelectorAll('.code-side.'+side+' .code-text'));
      sides[side] = {
        text:codes.map(code=>code.textContent.replace(/\u200b/g,'')).join('\n'),
        spans:codes.flatMap(code=>Array.from(code.querySelectorAll('.inline-common,.inline-changed'),node=>{
          const style = getComputedStyle(node), cell = node.closest('.code-side');
          return {text:node.textContent,changed:node.classList.contains('inline-changed'),colorAlpha:alpha(style.color),
            background:style.backgroundColor,backgroundAlpha:alpha(style.backgroundColor),cellAlpha:alpha(getComputedStyle(cell).backgroundColor)};
        })).filter(span=>span.text.length>0)
      };
    }
    return {sides,draft:area?.value,rawMirror:area?.parentElement.querySelector('.code-text').textContent,selection:area?[area.selectionStart,area.selectionEnd]:null,
      sameInput:area===window.__liveHighlightArea,focused:document.activeElement===area,
      injected:hunk.querySelectorAll('img,svg:not(.original-refresh-button > svg.original-refresh-icon),script').length,xss:window.__xss};
  }.toString()+')('+remember+')');
}
function assertLiveHighlights(snapshot, before, draft, oldChanged, newChanged, onlyChanged = false) {
  assert.equal(snapshot.sides.left.text,before,'Original text remains exact while its diff spans update');
  assert.equal(snapshot.sides.right.text,draft,'Visible proposal preserves every draft character and blank line');
  if (snapshot.draft !== undefined) assert.equal(snapshot.rawMirror,draft+(!draft||/\n$/.test(draft)?'\u200b':''),
    'The mirror adds at most one final layout sentinel, preserving multiline caret and multi-cursor offsets');
  for (const [side, expected] of [['left',oldChanged],['right',newChanged]]) {
    const spans = snapshot.sides[side].spans;
    assert.deepEqual(spans.filter(span=>span.changed).map(span=>span.text),expected,side+' changed fragments');
    for (const span of spans) {
      if (span.changed) {
        assert.ok(span.colorAlpha>0,'Changed text is visible');
        assert.ok(span.backgroundAlpha>span.cellAlpha,'Changed fragments keep stronger backgrounds than the row');
        const rgb = span.background.match(/[\d.]+/g).map(Number);
        assert.ok(side==='left'?rgb[0]>rgb[1]:rgb[1]>rgb[0],side+' uses the expected removed/added color');
      } else assert.ok(onlyChanged?span.colorAlpha===0:span.colorAlpha>0,'Common text follows Show Only Changed Text');
    }
  }
  assert.equal(snapshot.injected,0); assert.equal(snapshot.xss,0,'Draft text remains literal');
}
async function nativeDraftReplace(start, end, text) {
  await cdp.evaluate('(()=>{const area=document.querySelector(".pending-editor textarea");area.focus({preventScroll:true});area.setSelectionRange('+start+','+end+');area.dispatchEvent(new Event("select",{bubbles:true}));})()');
  await settle();
  if (text) await cdp.send('Input.insertText',{text});
  else {
    const key = {key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8,nativeVirtualKeyCode:8};
    await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',...key});
    await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',...key});
  }
  await settle();
}
async function runLiveHighlightTests(width) {
  const load = async (state, mode) => {
    await resetFixture(width);
    await cdp.evaluate('window.__setReview('+JSON.stringify(state)+')'); await settle();
    if (mode === 'unified') await toggleLayout();
  };
  for (const mode of ['sideBySide','unified']) {
    await runTest(width+'px '+mode+': multiline editing preserves diff colors and native typing updates both sides through Undo',async()=>{
      const before='first_name = 1\nsecond_name = 2', proposed='last_name = 1\nsecond_name = 3';
      await load(liveHighlightFixture(before+'\n',proposed+'\n'),mode);
      const pending=await liveHighlightSnapshot();
      assertLiveHighlights(pending,before,proposed,['first_name','2'],['last_name','3']);
      await openEdit('live','click',1);
      const opened=await liveHighlightSnapshot(true);
      assertLiveHighlights(opened,before,proposed,['first_name','2'],['last_name','3']);
      for(const side of ['left','right']) assert.deepEqual(opened.sides[side].spans,pending.sides[side].spans,'Entering the multiline editor retains '+side+' highlight boundaries and colors');
      const index=proposed.lastIndexOf('3');
      await nativeDraftReplace(index,index+1,'2');
      let current=await liveHighlightSnapshot();
      assertLiveHighlights(current,before,proposed.replace(/3$/,'2'),['first_name'],['last_name']);
      assert.ok(current.sameInput&&current.focused,'Repainting both panes keeps the exact active native textarea');
      assert.deepEqual(current.selection,[index+1,index+1],'Native typing leaves the caret after the inserted character');
      await nativeDraftReplace(0,current.draft.length,before);
      current=await liveHighlightSnapshot();
      assertLiveHighlights(current,before,before,[],[]);
      assert.ok(current.sameInput&&current.focused);
      assert.deepEqual(current.selection,[before.length,before.length]);
      await editorKey('z',{ctrlKey:true});
      current=await liveHighlightSnapshot();
      assertLiveHighlights(current,before,proposed.replace(/3$/,'2'),['first_name'],['last_name']);
      assert.ok(current.sameInput&&current.focused,'Undo refreshes highlights without replacing the input');
      await editorKey('z',{ctrlKey:true});
      assertLiveHighlights(await liveHighlightSnapshot(),before,proposed,['first_name','2'],['last_name','3']);
      await screenshot('live-highlight-'+width+'-'+mode);
      await editorKey('Escape');
      if(mode==='unified') await toggleLayout();
    });
    await runTest(width+'px '+mode+': Show Only Changed Text remains accurate while typing in the proposal',async()=>{
      const before='value = 1\nmessage = "old text"', proposed='value = 2\nmessage = "new text"';
      const state=liveHighlightFixture(before+'\n',proposed+'\n');state.showOnlyChangedText=true;state.highlightChangedLines=false;
      await load(state,mode);await openEdit('live');
      let current=await liveHighlightSnapshot(true);
      assertLiveHighlights(current,before,proposed,['1','old'],['2','new'],true);
      const index=proposed.indexOf('2');
      await nativeDraftReplace(index,index+1,'1');
      current=await liveHighlightSnapshot();
      assertLiveHighlights(current,before,proposed.replace('2','1'),['old'],['new'],true);
      assert.ok(current.sameInput&&current.focused);assert.deepEqual(current.selection,[index+1,index+1]);
      await editorKey('Escape');
      if(mode==='unified') await toggleLayout();
    });
    await runTest(width+'px '+mode+': insertion deletion and trailing blank drafts preserve exact text and live line highlights',async()=>{
      const cases=[
        {before:'',after:'added = 1\nadded = 2\n',old:[],next:['added = 1','added = 2'],draft:'added = 1\nadded = 2\n',typedOld:[],typedNext:['added = 1','added = 2']},
        {before:'removed = 1\nremoved = 2\n',after:'',old:['removed = 1','removed = 2'],next:[],draft:'removed = 1',typedOld:['removed = 2'],typedNext:[]},
        {before:'value = 1\n\n',after:'value = 2\n\n',old:['1'],next:['2'],draft:'value = 2\n\n',typedOld:['1'],typedNext:['2']}
      ];
      for (const item of cases) {
        await load(liveHighlightFixture(item.before,item.after),mode);await openEdit('live');
        const original=item.before.replace(/\n$/,''), proposed=item.after.replace(/\n$/,'');
        assertLiveHighlights(await liveHighlightSnapshot(true),original,proposed,item.old,item.next);
        await nativeDraftReplace(0,proposed.length,item.draft);
        const current=await liveHighlightSnapshot();
        assertLiveHighlights(current,original,item.draft,item.typedOld,item.typedNext);
        assert.equal(current.draft,item.draft);assert.ok(current.sameInput&&current.focused);
        assert.deepEqual(current.selection,[item.draft.length,item.draft.length],'Multiline edits preserve the exact final caret offset');
        await nativeDraftReplace(0,item.draft.length,original);
        assertLiveHighlights(await liveHighlightSnapshot(),original,original,[],[]);
        await editorKey('Escape');
        if(mode==='unified') await toggleLayout();
      }
    });
    await runTest(width+'px '+mode+': live diff keeps Python multiline-string and Markdown fenced-code context from preceding lines',async()=>{
      const cases=[
        ['examples/context.py','text = """\n','"""\n',['a[i+1]'],['a[i+2]'],['a[i+3]']],
        ['examples/context.md','# Example\n~~~python\n','~~~\n',['1'],['2'],['3']]
      ];
      for(const [target,prefix,suffix,oldChanged,newChanged,typedChanged] of cases) {
        await load(liveHighlightFixture('a[i+1]\n','a[i+2]\n',target,prefix,suffix),mode);
        assertLiveHighlights(await liveHighlightSnapshot(),'a[i+1]','a[i+2]',oldChanged,newChanged);
        await openEdit('live');assertLiveHighlights(await liveHighlightSnapshot(true),'a[i+1]','a[i+2]',oldChanged,newChanged);
        await nativeDraftReplace(4,5,'3');
        const current=await liveHighlightSnapshot();
        assertLiveHighlights(current,'a[i+1]','a[i+3]',oldChanged,typedChanged);
        assert.ok(current.sameInput&&current.focused);assert.deepEqual(current.selection,[5,5]);
        await editorKey('Escape');
        if(mode==='unified') await toggleLayout();
      }
    });
  }
  await resetFixture(width);
}

async function clickEditorOffset(offset, alt = true) {
  const point = await cdp.evaluate('('+function(offset) {
    const area=document.querySelector('.pending-editor textarea');area.scrollIntoView({block:'nearest'});
    const mirror=area.parentElement.querySelector('.code-text');
    const at=offset=>{
      const walker=document.createTreeWalker(mirror,NodeFilter.SHOW_TEXT);let remaining=offset,last;
      while(walker.nextNode()){last=walker.currentNode;if(remaining<last.length)return [last,remaining];remaining-=last.length;}
      return [last,last.length];
    };
    const range=document.createRange();range.setStart(...at(offset));range.collapse(true);
    let rect=range.getBoundingClientRect(),x=rect.x;
    if(!rect.height && offset>0){
      range.setStart(...at(offset-1));range.setEnd(...at(offset));rect=range.getBoundingClientRect();x=rect.right;
    }
    if(!rect.height) throw new Error('No visible caret rectangle at editor offset '+offset);
    return {x:x+.2,y:rect.y+rect.height/2};
  }.toString()+')('+offset+')');
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,modifiers:alt?1:0,...point});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,modifiers:alt?1:0,...point});
  await settle();
}
async function editorCursors() {return cdp.evaluate('({primary:[document.querySelector(".pending-editor textarea").selectionStart,document.querySelector(".pending-editor textarea").selectionEnd],secondary:window.__savedState.editing.secondarySelections||[],visible:document.querySelectorAll(".editor-extra-caret").length,count:Number(document.querySelector(".pending-editor textarea").dataset.cursorCount)})');}
// Synthetic clipboard events use an isolated DataTransfer; these tests never
// read or replace the desktop clipboard. The key probe models VS Code's
// bubbling webview shortcut interceptor separately from native clipboard data.
async function clipboardShortcut(key, modifier = 'ctrlKey', selector = '.pending-editor textarea') {
  return cdp.evaluate('('+function(key,modifier,selector) {
    const target = document.querySelector(selector);
    if (!target) throw Error('Missing clipboard target '+selector);
    let forwarded = false;
    const workbench = event => {forwarded=true;event.preventDefault();};
    window.addEventListener('keydown',workbench);
    const event = new KeyboardEvent('keydown',{key,[modifier]:true,bubbles:true,cancelable:true});
    try {target.dispatchEvent(event);} finally {window.removeEventListener('keydown',workbench);}
    return {forwarded,prevented:event.defaultPrevented};
  }.toString()+')('+JSON.stringify(key)+','+JSON.stringify(modifier)+','+JSON.stringify(selector)+')');
}
async function clipboardEvent(kind, value = '', selector = '.pending-editor textarea') {
  const result = await cdp.evaluate('('+function(kind,value,selector) {
    const target = document.querySelector(selector), data = new DataTransfer();
    if (!target) throw Error('Missing clipboard target '+selector);
    if (kind==='paste') {data.setData('text/plain',value);data.setData('text/html','<img src=x onerror="window.__clipboardXss=1">');}
    const event = new ClipboardEvent(kind,{clipboardData:data,bubbles:true,cancelable:true});
    target.dispatchEvent(event);
    return {text:data.getData('text/plain'),prevented:event.defaultPrevented};
  }.toString()+')('+JSON.stringify(kind)+','+JSON.stringify(value)+','+JSON.stringify(selector)+')');
  await settle();return result;
}
async function dragOriginal(firstRow = 0, start = 0, lastRow = 0, end = null) {
  return dragCode('.code-side.left.removed .code-text',firstRow,start,lastRow,end);
}
async function dragCode(selector,firstRow,start,lastRow,end,reverse=false,overshoot=0) {
  const points = await cdp.evaluate('('+function(selector,firstRow,start,lastRow,end) {
    const codes=[...document.querySelectorAll(selector)];
    const first=codes[firstRow],last=codes[lastRow];
    if(!first||!last)throw Error('Missing source rows for drag: '+selector);
    // Keep both endpoints clear of Chromium's auto-scroll zone on reverse drags.
    first.scrollIntoView({block:'center'});
    const point=(code,offset)=>{
      const walker=document.createTreeWalker(code,NodeFilter.SHOW_TEXT);let remaining=offset,lastNode;
      while(walker.nextNode()){lastNode=walker.currentNode;if(remaining<=lastNode.length)break;remaining-=lastNode.length;}
      const range=document.createRange();range.setStart(lastNode,Math.min(remaining,lastNode.length));range.collapse(true);
      let rect=range.getBoundingClientRect(),x=rect.x;
      if(!rect.height&&offset>0){range.setStart(lastNode,Math.max(0,Math.min(remaining,lastNode.length)-1));range.setEnd(lastNode,Math.min(remaining,lastNode.length));rect=range.getBoundingClientRect();x=rect.right;}
      if(!rect.height)throw Error('No source caret rectangle');
      return {x:x+.15,y:rect.y+rect.height/2};
    };
    return {start:point(first,start),end:point(last,end===null?last.textContent.length:end)};
  }.toString()+')('+JSON.stringify(selector)+','+firstRow+','+start+','+lastRow+','+end+')');
  if(reverse)[points.start,points.end]=[points.end,points.start];
  points.end.y+=overshoot;
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...points.start});
  for(let step=1;step<=8;step++)await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',button:'left',buttons:1,x:points.start.x+(points.end.x-points.start.x)*step/8,y:points.start.y+(points.end.y-points.start.y)*step/8});
  await settle();
  const during=await cdp.evaluate('window.getSelection().toString()');
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...points.end});
  await settle();
  return {during,after:await cdp.evaluate('window.getSelection().toString()')};
}
async function runProposalDragTests() {
  const before=['ORIGINAL assumptions.','ORIGINAL equation.','ORIGINAL value.','ORIGINAL proof.','ORIGINAL conclusion.'].join('\n')+'\n';
  const lines=['Let $X$ and $Y$ be normed spaces. For $t$ sufficiently close to $s$, consider the following difference quotient on the open set $U$.',
    '\\begin{displaymath}','  Q(t) = \\frac{f(t)}{g(t)}','\\end{displaymath}','The limit exists.'];
  const draft=lines.join('\n');
  for(const width of [620,1200])for(const mode of ['unified','sideBySide']){
    const label=width+'px '+mode;
    const begin=async()=>{
      const next=singleLineFixture(before,draft+'\n','analysis/estimates.tex');
      Object.assign(next.files[0].hunks[0],{oldLines:lines.length,newLines:lines.length});
      await freshOpeningFixture(width,mode==='unified',next);await revealOpeningChange();
    };
    const unchanged=async()=>assert.equal(await cdp.evaluate('window.__messages.some(m=>["editPending","editAndAccept","decide","ignoreEdited","decideFile"].includes(m.type))'),false);
    await runTest(label+': drag a wrapped proposal across its action row in either direction without selecting controls or adjacent source',async()=>{
      const selector='.code-side.right.added .code-text';
      await begin();
      for(const reverse of [false,true]){
        // Switch sides on the same document before dragging back up the proposal.
        if(reverse){
          const original=await dragOriginal(0,0,1);
          for(const value of [original.during,original.after]){
            assert.match(value,/ORIGINAL assumptions\./);
            assert.doesNotMatch(value,/Let |Accept|Ignore|TeX|PDF|[⋯…]/);
          }
          assert.deepEqual(await clipboardEvent('copy','','body'),{text:'ORIGINAL assumptions.\nORIGINAL equation.',prevented:true});
        }
        const selection=await dragCode(selector,0,0,lines.length-1,null,reverse);
        if(!reverse)await screenshot('proposal-selection-'+mode+'-'+width);
        for(const value of [selection.during,selection.after]){
          assert.doesNotMatch(value,/Accept|Ignore|TeX|PDF|ORIGINAL|Unchanged|[⋯…0-9+−-]/);
          assert.ok(value.includes('\\begin{displaymath}')&&value.includes('\\end{displaymath}'));
        }
        assert.equal(await editSnapshot(),null);
        assert.deepEqual(await clipboardEvent('copy','','body'),{text:draft,prevented:true});
        await unchanged();
      }
      await clickReviewSurface('button[data-hunk="direct"].button-accept');
      assert.ok(await cdp.evaluate('window.__messages.some(m=>m.type==="decide"&&m.hunkId==="direct"&&m.decision==="accepted")'));
    });
    await runTest(label+': native editor drag stays in its own block and the selected text is editable',async()=>{
      await begin();await openEdit('direct');
      await dragCode('.pending-editor .code-text',0,4,0,draft.length,false,32);
      const editor=await editSnapshot();
      assert.equal(editor.draft,draft);
      assert.deepEqual(editor.selection,[4,draft.length]);
      assert.deepEqual(await clipboardEvent('copy'),{text:draft.slice(4),prevented:true});
      await cdp.send('Input.insertText',{text:'$X$ be a normed space.'});await settle();
      assert.equal((await editSnapshot()).draft,'Let $X$ be a normed space.');
      await unchanged();await editorKey('Escape');
    });
  }
}
async function runClipboardTests(width) {
  const begin=async(mode,before='Old first.\nOld second.\n',after='New first.\nNew second.\n')=>{
    const next=singleLineFixture(before,after);const hunk=next.files[0].hunks[0];
    hunk.oldLines=(before.match(/\n/g)||[]).length;hunk.newLines=(after.match(/\n/g)||[]).length;
    await freshOpeningFixture(width,mode==='unified',next);await revealOpeningChange();
  };
  for(const mode of ['sideBySide','unified']) {
    const label=width+'px '+mode;
    await runTest(label+': copy buttons target only their own block, including the unsaved draft',async()=>{
      const before='  Old first 한글😀.\n\n  Old last.\n',after='  New first <tag>.\n  New last.\n';
      const draft='    Unsaved first.\n\n  Unsaved last 😀.';
      for(const [original,proposal] of [[before,after],['',after],[before,'']]) {
        await begin(mode,original,proposal);
        // A fresh page owns this stub. No test attempts to read or write the desktop clipboard.
        await cdp.evaluate('window.__blockCopies=[];void Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async text=>{window.__blockCopies.push(text);}}})');
        const expected=[];
        const state=await cdp.evaluate('structuredClone(window.__review)');
        const copySide=async(side,text)=>{
          const point=await cdp.evaluate('('+function(side){
            const first=document.querySelector('.hunk .code-side.'+side);
            const buttons=document.querySelectorAll('.hunk .code-side.'+side+' .copy-block');
            if(buttons.length!==1 || !first?.contains(buttons[0])) throw Error('Expected one copy button on the first '+side+' line');
            first.scrollIntoView({block:'nearest'});
            const cell=first.getBoundingClientRect(),button=buttons[0].getBoundingClientRect();
            const divider = side === 'removed' && document.querySelector('.review-app:not(.layout-unified) .pane-splitter');
            const right = divider ? divider.getBoundingClientRect().left : cell.right;
            const source = first.querySelector('.code-source').getBoundingClientRect();
            if (source.right > button.left + .7) throw Error('Copy button overlaps the text');
            return {x:button.x+button.width/2,y:button.y+button.height/2,right:right-button.right,top:button.top-cell.top};
          }.toString()+')('+JSON.stringify(side)+')');
          assert.ok(point.right>=-.7 && point.right<=12 && point.top>=-.7 && point.top<=12,'Copy is inside the upper right corner');
          const {x,y}=point;
          await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y});await settle();
          await clickReviewSurface('.hunk .code-side.'+side+' .copy-block');
          expected.push(text);
          assert.deepEqual(await cdp.evaluate('window.__blockCopies'),expected,'Each click copies all and only the visible lines from one side');
        };
        assert.equal(await cdp.evaluate('document.querySelectorAll(".copy-block").length'),Number(!!original)+Number(!!proposal));
        if(original) await copySide('removed',original.slice(0,-1));
        if(proposal) await copySide('added',proposal.slice(0,-1));
        assert.equal(await editSnapshot(),null,'Copy does not start an edit');
        if(original && proposal) {
          await openEdit('direct');await writeDraft(draft);
          await copySide('added',draft);await copySide('removed',original.slice(0,-1));
          assert.equal((await editSnapshot()).draft,draft);
          await cdp.evaluate('document.querySelector(".pending-editor textarea").focus()');await editorKey('Escape');
        }
        assert.equal(await cdp.evaluate('window.__messages.some(m=>["decide","decideFile","editPending","editAndAccept","ignoreEdited"].includes(m.type))'),false);
        assert.deepEqual(await cdp.evaluate('window.__review'),state);
      }
    });
    await runTest(label+': editor Ctrl/Cmd clipboard shortcuts stay native and single-cursor copy cut paste preserve Unicode and undo',async()=>{
      await begin(mode);await openEdit('direct');
      const draft='alpha 한글😀\nbeta';await writeDraft(draft);
      await cdp.evaluate('document.querySelector(".pending-editor textarea").setSelectionRange(6,'+draft.length+')');
      for(const modifier of ['ctrlKey','metaKey'])for(const key of ['c','v','x'])assert.deepEqual(await clipboardShortcut(key,modifier),{forwarded:false,prevented:false},key+' remains a native clipboard shortcut');
      assert.deepEqual(await clipboardEvent('copy'),{text:'한글😀\nbeta',prevented:true});
      assert.equal((await editSnapshot()).draft,draft,'Copy never changes the draft');
      assert.deepEqual(await clipboardEvent('cut'),{text:'한글😀\nbeta',prevented:true});
      assert.equal((await editSnapshot()).draft,'alpha ');
      await editorKey('z',{ctrlKey:true});assert.equal((await editSnapshot()).draft,draft);
      await editorKey('y',{ctrlKey:true});assert.equal((await editSnapshot()).draft,'alpha ');
      await clipboardEvent('paste','<b>한글😀</b>\r\nnext');
      assert.equal((await editSnapshot()).draft,'alpha <b>한글😀</b>\nnext');
      assert.equal(await cdp.evaluate('window.__clipboardXss||0'),0,'Paste treats markup as plain text');
      await editorKey('z',{ctrlKey:true});assert.equal((await editSnapshot()).draft,'alpha ');
      assert.equal(await cdp.evaluate('window.__messages.some(m=>["editPending","editAndAccept","decide","decideFile"].includes(m.type))'),false,'Clipboard edits remain an unaccepted local proposal');
      await editorKey('Escape');
    });
    await runTest(label+': clipboard guards protect readonly drafts and preserve actual zero-width source characters',async()=>{
      const before='A\u200bB\n\nC\n';await begin(mode,before);await openEdit('direct');
      await writeDraft('draft selection');
      await cdp.evaluate('(()=>{const area=document.querySelector(".pending-editor textarea");area.setSelectionRange(0,5);area.readOnly=true;})()');
      assert.deepEqual(await clipboardEvent('copy'),{text:'draft',prevented:true},'Readonly drafts remain copyable');
      await clipboardEvent('cut');await clipboardEvent('paste','must not appear');
      assert.equal((await editSnapshot()).draft,'draft selection','Readonly clipboard actions cannot mutate the draft');
      await cdp.evaluate('(()=>{const area=document.querySelector(".pending-editor textarea"),data=new DataTransfer();area.readOnly=false;area.setSelectionRange(0,5);data.setData("text/html","<b>HTML only</b>");area.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));})()');await settle();
      assert.equal((await editSnapshot()).draft,'draft selection','A clipboard without plain text cannot erase selected text');
      await dragOriginal(0,0,2);
      assert.deepEqual(await clipboardEvent('copy'),{text:before.slice(0,-1),prevented:true},'A source selection wins over a previously focused textarea and preserves real U+200B');
      assert.deepEqual(await clipboardEvent('cut'),{text:before.slice(0,-1),prevented:true},'Cutting selected original text copies it without deleting source');
      assert.equal((await editSnapshot()).draft,'draft selection');
      assert.equal(await cdp.evaluate('window.__messages.some(m=>["editPending","editAndAccept","decide"].includes(m.type))'),false);
      await cdp.evaluate('document.getSelection().removeAllRanges();document.querySelector(".pending-editor textarea").focus()');await editorKey('Escape');
    });
    await runTest(label+': multi-cursor copy cut and paste operate once per selection and remain undoable',async()=>{
      await begin(mode);await openEdit('direct');await writeDraft('red\nred');
      await clickEditorOffset(0,false);await clickEditorOffset(4,true);
      for(let i=0;i<3;i++)await nativeEditorKey('ArrowRight',8);
      assert.equal((await editorCursors()).count,2);
      assert.deepEqual(await clipboardEvent('copy'),{text:'red\nred',prevented:true});
      assert.deepEqual(await clipboardEvent('cut'),{text:'red\nred',prevented:true});
      assert.equal((await editSnapshot()).draft,'\n');
      await editorKey('z',{ctrlKey:true});assert.equal((await editSnapshot()).draft,'red\nred');
      assert.equal((await editorCursors()).count,2);
      await clipboardEvent('paste','한😀');assert.equal((await editSnapshot()).draft,'한😀\n한😀');
      await editorKey('z',{ctrlKey:true});assert.equal((await editSnapshot()).draft,'red\nred');
      await editorKey('Escape');await editorKey('Escape');
    });
    await runTest(label+': dragging red source copies exact code across blank and wrapped lines without gutters or buttons',async()=>{
      const before='  Alpha 한글😀 old.\n\n  Beta <tag> & '+('wrapped '.repeat(10))+'end.\n';
      await begin(mode,before);await dragOriginal(0,0,2);
      assert.equal(await editSnapshot(),null,'Selecting original code never opens a proposal editor');
      for(const modifier of ['ctrlKey','metaKey'])assert.deepEqual(await clipboardShortcut('c',modifier,'body'),{forwarded:false,prevented:false});
      assert.deepEqual(await clipboardEvent('copy','','body'),{text:before.slice(0,-1),prevented:true});
      assert.equal(await cdp.evaluate('window.__messages.some(m=>["editPending","editAndAccept","decide"].includes(m.type))'),false);
    });
    await runTest(label+': red original selection during editing survives mouse release without saving the draft',async()=>{
      const before='First original line.\nSecond original line.\n';await begin(mode,before);await openEdit('direct');
      await writeDraft('Unsaved local proposal.\nStill editing.');
      await dragOriginal(0,6,0,14);
      assert.equal((await editSnapshot()).draft,'Unsaved local proposal.\nStill editing.');
      assert.deepEqual(await clipboardEvent('copy','','body'),{text:'original',prevented:true});
      assert.equal(await cdp.evaluate('window.__messages.some(m=>m.type==="editPending")'),false,'Dragging original is selection, not a click-away save');
      await cdp.evaluate('document.getSelection().removeAllRanges();document.querySelector(".pending-editor textarea").focus()');await editorKey('Escape');
    });
    await runTest(label+': dragging a proposed deletion keeps its original text available for copy',async()=>{
      const before='Delete this first.\nDelete this second.\n';await begin(mode,before,'');
      await dragOriginal(0,0,1);
      assert.equal(await editSnapshot(),null,'A deletion drag must not activate its click-to-edit handler');
      assert.deepEqual(await clipboardEvent('copy','','body'),{text:before.slice(0,-1),prevented:true});
    });
  }
  await resetFixture(width);
}

async function runMulticursorTests(width) {
  const begin = async text => {await resetFixture(width);await openEdit('grow');await writeDraft(text);await clickEditorOffset(0,false);};
  await runTest(width+'px: Alt-click adds real inline cursors and simultaneous typing, deletion, undo, redo and selections',async()=>{
    await begin('alpha one\nbeta one\ngamma one');
    await clickEditorOffset(6,false);await clickEditorOffset(15);await clickEditorOffset(25);
    let cursors=await editorCursors();assert.equal(cursors.count,3);assert.equal(cursors.visible,2);
    assert.deepEqual(cursors.primary,[25,25]);assert.deepEqual(cursors.secondary.map(item=>item.start),[6,15]);
    await cdp.send('Input.insertText',{text:'X'});await settle();
    assert.equal((await editSnapshot()).draft,'alpha Xone\nbeta Xone\ngamma Xone');
    await editorKey('z',{ctrlKey:true});assert.equal((await editSnapshot()).draft,'alpha one\nbeta one\ngamma one');assert.equal((await editorCursors()).count,3);
    await editorKey('z',{ctrlKey:true,shiftKey:true});assert.equal((await editSnapshot()).draft,'alpha Xone\nbeta Xone\ngamma Xone');
    await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});
    await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});await settle();
    assert.equal((await editSnapshot()).draft,'alpha one\nbeta one\ngamma one');
    await nativeEditorKey('ArrowRight',8);await nativeEditorKey('ArrowRight',8);await nativeEditorKey('ArrowRight',8);
    await cdp.send('Input.insertText',{text:'two'});await settle();assert.equal((await editSnapshot()).draft,'alpha two\nbeta two\ngamma two');
    await screenshot('multicursor-'+width);
    await editorKey('Escape');assert.equal((await editorCursors()).count,1);assert.ok(await editSnapshot(),'First Escape clears extra cursors without losing draft');
    await editorKey('Escape');assert.equal(await editSnapshot(),null);
  });
  await runTest(width+'px: multi-cursor paste, grapheme deletion and committed IME input preserve Unicode and cancel/save behavior',async()=>{
    await begin('a\nb');await clickEditorOffset(1,false);await clickEditorOffset(3);
    await cdp.evaluate('(()=>{const data=new DataTransfer();data.setData("text/plain","😀é");document.querySelector(".pending-editor textarea").dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));})()');await settle();
    assert.equal((await editSnapshot()).draft,'a😀é\nb😀é');
    for(let i=0;i<2;i++){await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});}await settle();
    assert.equal((await editSnapshot()).draft,'a\nb','Backspace removes whole combining graphemes and emoji at all cursors');
    await cdp.send('Input.imeSetComposition',{text:'ㅎ',selectionStart:1,selectionEnd:1});await settle();
    assert.equal((await editSnapshot()).draft,'a\nbㅎ','Intermediate IME text is not duplicated');
    await cdp.send('Input.imeSetComposition',{text:'한',selectionStart:1,selectionEnd:1});
    await cdp.send('Input.insertText',{text:'한'});await settle();
    assert.equal((await editSnapshot()).draft,'a한\nb한','One committed Korean composition is replicated once');
    await editorKey('z',{ctrlKey:true});assert.equal((await editSnapshot()).draft,'a\nb');
    await editorKey('y',{ctrlKey:true});assert.equal((await editSnapshot()).draft,'a한\nb한');
    assert.equal(await cdp.evaluate('window.__messages.filter(message=>message.type==="editAndAccept"||message.type==="decide").length'),0,'Multi-cursor edits are local drafts');
    await editorKey('Enter',{ctrlKey:true});
    const message=await cdp.evaluate('window.__messages.filter(message=>message.type==="editAndAccept").at(-1)');assert.equal(message.draft,'a한\nb한');
    await editAck(message,{ok:false,error:'Injected failure'});assert.equal((await editorCursors()).count,2,'Failed save retains all cursor positions');
    await editorKey('Escape');await editorKey('Escape');assert.equal(await editSnapshot(),null);
  });
  await runTest(width+'px: canceled composition keeps different selected words and unsupported native edits clear extra cursors',async()=>{
    await begin('red\nblue');await clickEditorOffset(0,false);await clickEditorOffset(4);await nativeEditorKey('ArrowRight',8);
    const selected=await editorCursors();assert.equal(selected.count,2);
    await cdp.evaluate('(()=>{const area=document.querySelector(".pending-editor textarea");area.dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true}));area.dispatchEvent(new CompositionEvent("compositionend",{data:"",bubbles:true}));})()');await settle();
    assert.equal((await editSnapshot()).draft,'red\nblue','Canceling an untouched composition never copies one selected word over another');
    assert.deepEqual(await editorCursors(),selected);
    await cdp.evaluate('(()=>{const area=document.querySelector(".pending-editor textarea");area.dispatchEvent(new InputEvent("beforeinput",{inputType:"insertFromDrop",data:"!",bubbles:true,cancelable:false}));area.setRangeText("!",area.selectionStart,area.selectionEnd,"end");area.dispatchEvent(new InputEvent("input",{inputType:"insertFromDrop",data:"!",bubbles:true}));})()');await settle();
    assert.equal((await editorCursors()).count,1);assert.equal((await editSnapshot()).draft,'red\n!lue');
    await editorKey('z',{ctrlKey:true});assert.equal((await editSnapshot()).draft,'red\nblue','Native fallback remains undoable');
    await editorKey('Escape');
  });
  await runTest(width+'px: wrapped Alt-click positions and multi-cursor drafts survive refresh and resize',async()=>{
    const draft='prefix '+('long_token '.repeat(25))+'END\nsecond END';
    await begin(draft);await clickEditorOffset(draft.indexOf('END'),false);await clickEditorOffset(draft.lastIndexOf('END'));
    assert.equal((await editorCursors()).count,2);
    await cdp.evaluate('window.__setReview(structuredClone(window.__review))');await settle();
    assert.equal((await editSnapshot()).draft,draft);assert.equal((await editorCursors()).count,2);assert.equal((await editorCursors()).visible,1);
    await cdp.send('Emulation.setDeviceMetricsOverride',{width:width+100,height:850,deviceScaleFactor:1,mobile:false});await settle();
    assert.equal((await editorCursors()).count,2);await cdp.send('Input.insertText',{text:'new_'});await settle();
    assert.equal((await editSnapshot()).draft,draft.replaceAll('END','new_END'));
    await editorKey('a',{ctrlKey:true});await cdp.evaluate('document.querySelector(".pending-editor textarea").select()');await cdp.send('Input.insertText',{text:'one whole buffer'});await settle();
    assert.equal((await editSnapshot()).draft,'one whole buffer');assert.equal((await editorCursors()).count,1,'Select all returns to a single selection');
    await editorKey('Escape');await resetFixture(width);
  });
}
async function runEditorTests(width) {
  await resetFixture(width);
  await runTest(width + 'px: clicking a pending line preserves its native input, glyph position, and row height', async () => {
    const directState = singleLineFixture(), after = directState.files[0].hunks[0].after;
    await cdp.evaluate('window.__setReview('+JSON.stringify(directState)+')'); await settle();
    const initial = await directEditorSnapshot('direct',true), layout = await geometry();
    assert.equal(initial.draft,'New text.','The structural terminal newline does not create an editable blank row');
    assertSeamlessInput(initial);
    await openEdit('direct');
    const focused = await directEditorSnapshot('direct');
    assert.equal(focused.sameInput,true,'The first click keeps the existing textarea DOM and native selection');
    assert.equal(focused.sameRow,true,'The first click keeps the existing comparison row DOM');
    assert.equal(focused.focused,true); assertSeamlessInput(focused);
    assert.deepEqual(focused.row,initial.row,'Focusing a one-line proposal adds no row height');
    assert.deepEqual(focused.glyph,initial.glyph,'Visible code glyphs do not move when editing starts');
    assert.equal(focused.cellBackground,initial.cellBackground,'Focusing adds no separate editor background');
    assert.deepEqual((await geometry()).rows,layout.rows,'Focusing shifts no comparison row');
    assertInlineEditor(await editSnapshot(),width);
    await screenshot('comparison-'+width+'-direct-pending-editor');
    await nativeEditorKey('Home',2);
    for (let index=0;index<3;index++) await nativeEditorKey('ArrowRight',8);
    assert.deepEqual((await editSnapshot()).selection,[0,3],'Real keyboard selection addresses the visible word');
    await cdp.send('Input.insertText',{text:'Fresh'}); await settle();
    const typed = await directEditorSnapshot('direct');
    assert.equal(typed.draft,'Fresh text.','Real keyboard input replaces the selected pending word');
    assert.equal(typed.text,typed.draft,'The visible code mirror follows native keyboard edits');
    assert.equal(typed.sameInput,true,'Typing retains the original input DOM');
    assert.equal(typed.row.height,initial.row.height,'A one-line keyboard edit adds no blank row');
    assert.deepEqual(typed.selection,[5,5],'Native selection collapses after the inserted word');
    assert.equal(await cdp.evaluate('window.__review.files[0].hunks[0].after'),after,'An unsaved edit leaves the proposal state intact');
    await screenshot('comparison-'+width+'-direct-pending-typed');
    await editorKey('Escape');
    assert.equal(await editSnapshot(),null); await assertTextProjection(); assertAligned(await geometry());
    await resetFixture(width);
  });
  await runTest(width + 'px: lightweight busy updates preserve the active input, selection, and comparison rows', async () => {
    await cdp.evaluate('window.__setReview('+JSON.stringify(singleLineFixture())+')'); await settle();
    await openEdit('direct');
    await cdp.evaluate("(() => {const area=document.querySelector('.pending-editor textarea');area.setSelectionRange(1,5,'backward');area.dispatchEvent(new Event('select'));window.__busyArea=area;window.__busyRows=Array.from(document.querySelectorAll('.diff-row'));})()");
    const before=await editSnapshot(), layout=await geometry();
    await cdp.evaluate("window.dispatchEvent(new MessageEvent('message',{data:{type:'busy',busy:true}}))"); await settle();
    const busy=await editSnapshot();
    assert.equal(await cdp.evaluate("window.__busyArea===document.querySelector('.pending-editor textarea')&&window.__busyRows.every((row,index)=>row===document.querySelectorAll('.diff-row')[index])"),true,'Busy notification replaces neither input nor rows');
    assert.equal(busy.draft,before.draft); assert.deepEqual(busy.selection,before.selection); assert.equal(busy.direction,'backward');
    assert.equal(busy.readOnly,true); assert.equal(busy.acceptDisabled,true); assert.equal(busy.focused,'edit:draft');
    assert.deepEqual((await geometry()).rows,layout.rows);
    await cdp.send('Input.insertText',{text:'blocked'}); await settle();
    assert.equal((await editSnapshot()).draft,before.draft,'Busy input cannot accept an accidental edit');
    await cdp.evaluate("window.__setReview({...window.__review,busy:false})"); await settle();
    assert.equal((await editSnapshot()).direction,'backward','Full refresh restores the active end of a selection');
    await nativeEditorKey('ArrowRight',8);
    assert.deepEqual((await editSnapshot()).selection,[2,5],'Shift+Right shrinks the backward selection from its active start');
    await editorKey('Escape'); await resetFixture(width);
  });
  await runTest(width + 'px: typing into a deletion consistently shows a proposed line before and after refresh', async () => {
    await cdp.evaluate('window.__setReview('+JSON.stringify(singleLineFixture('Old text.\n',''))+')'); await settle();
    await openEdit('direct');
    const appearance=()=>cdp.evaluate("(() => {const cell=document.querySelector('.pending-editor');return {added:cell.classList.contains('added'),empty:cell.classList.contains('empty'),number:cell.querySelector('.line-number').textContent,marker:cell.querySelector('.line-marker').textContent,background:getComputedStyle(cell).backgroundImage,text:cell.querySelector('.code-text').textContent.replace(/\\u200b/g,'')};})()");
    const blank=await appearance(); assert.equal(blank.empty,true); assert.equal(blank.number,'');
    await cdp.send('Input.insertText',{text:'Replacement'}); await settle();
    const typed=await appearance();
    assert.equal(typed.added,true); assert.equal(typed.empty,false); assert.equal(typed.number,'1'); assert.equal(typed.marker,'+'); assert.equal(typed.background,'none');
    await cdp.evaluate('window.__setReview(structuredClone(window.__review))'); await settle();
    assert.deepEqual(await appearance(),typed,'A host refresh does not change deletion-draft presentation');
    await writeDraft(''); const emptied=await appearance();
    assert.equal(emptied.empty,true); assert.equal(emptied.number,''); assert.equal(emptied.marker,' ');
    await editorKey('Escape'); await resetFixture(width);
  });
  await runTest(width + 'px: one click edits pending code in place, reserves the action rail, and cancel restores the proposal', async () => {
    const original = await originalProjection();
    const originalInline = await cdp.evaluate("Array.from(document.querySelectorAll('[data-hunk-row=\"grow\"] .code-side.left .inline-common,[data-hunk-row=\"grow\"] .code-side.left .inline-changed'),node=>({text:node.textContent,changed:node.classList.contains('inline-changed')}))");
    await openEdit('grow', 'click', 1);
    const editingInline = await cdp.evaluate("Array.from(document.querySelectorAll('.hunk-editing .code-side.left .inline-common,.hunk-editing .code-side.left .inline-changed'),node=>({text:node.textContent,changed:node.classList.contains('inline-changed')}))");
    assert.deepEqual(editingInline,originalInline,'In-place editing preserves the original side intraline highlights and common text');
    assert.ok(editingInline.some(part=>part.changed)&&editingInline.some(part=>!part.changed));
    let opened = await editSnapshot();
    assert.equal(opened.draft, fixture.files[0].hunks[0].after.replace(/\n$/, ''), 'Editing exposes the complete pending hunk without its structural terminal newline');
    assert.equal(opened.focused, 'edit:draft');
    assertInlineEditor(opened, width);
    const clickedRowStart = fixture.files[0].hunks[0].after.indexOf('\n') + 1;
    const clickedRowEnd = fixture.files[0].hunks[0].after.indexOf('\n', clickedRowStart);
    assert.ok(opened.selection[0] >= clickedRowStart && opened.selection[0] <= clickedRowEnd, 'Caret starts within the clicked proposed row');
    assert.equal(await cdp.evaluate("Array.from(document.querySelectorAll('.inline-actions button:not(.original-line-button,.original-pdf-button,.navigation-toggle,.review-pdf-link),.file-actions button')).filter(button=>!button.dataset.focusKey?.startsWith('edit:')).every(button=>button.disabled)"), true, 'Drafting blocks review decisions');
    const messages = await cdp.evaluate('window.__messages.length');
    await cdp.evaluate("Array.from(document.querySelectorAll('.inline-actions button')).find(node=>node.textContent==='Accept'&&!node.dataset.focusKey?.startsWith('edit:'))?.click()");
    assert.equal(await cdp.evaluate('window.__messages.length'), messages, 'Disabled Accept cannot submit a decision');
    assertAligned(await geometry());
    assert.equal(await originalProjection(), original, 'Entering an editor preserves every original line');
    await screenshot('comparison-' + width + '-pending-editor');
    await cdp.send('Input.insertText', {text:'Typed directly. '}); await settle();
    opened = await editSnapshot();
    assert.ok(opened.draft.includes('Typed directly. '), 'Real keyboard input edits the focused inline textarea');
    await writeDraft('Unsubmitted draft <script>window.__xss=99</script>\n');
    await cdp.evaluate("document.querySelector('[data-focus-key=\"edit:accept\"]').focus()");
    await editorKey('Escape');
    assert.equal(await editSnapshot(), null, 'Escape from any editor control cancels');
    assert.equal(await cdp.evaluate('document.activeElement.dataset.editRow'), '1', 'Cancel restores the clicked row, including a non-first row');
    assert.equal(await cdp.evaluate('window.__review.files[0].hunks[0].after'), fixture.files[0].hunks[0].after);
    assert.equal(await cdp.evaluate("window.__messages.filter(message=>message.type==='editAndAccept').length"), 0);
    await assertTextProjection(); assertAligned(await geometry());
    await openEdit('delete', 'click'); assert.equal((await editSnapshot()).draft, '', 'Pure deletion has an editable empty proposal');
    await writeDraft('Replacement for the deleted lines.\nSecond line.\n');
    assertInlineEditor(await editSnapshot(), width); assertAligned(await geometry());
    await editorKey('Escape');
    await openEdit('insert', 'F2'); await writeDraft(''); assertInlineEditor(await editSnapshot(), width); await editorKey('Escape');
    await clickDecision('grow', 'accept'); await clickDecision('insert', 'ignore');
    assert.equal(await cdp.evaluate("Array.from(document.querySelectorAll('[data-edit-hunk]')).some(node=>['grow','insert'].includes(node.dataset.editHunk))"), false, 'Accepted and ignored rows are not editable');
    await clickUndo('grow'); await openEdit('grow', 'Enter'); await editorKey('Escape');
    await resetFixture(width);
  });
  await runTest(width + 'px: multiline inline draft and caret survive busy refreshes; stale revisions never retarget acceptance', async () => {
    await openEdit('grow', 'F2');
    const draft = '\t' + 'long_draft '.repeat(35) + '<img src=x onerror="window.__xss=91">\n' + 'draft line\n'.repeat(20);
    await writeDraft(draft);
    await cdp.evaluate("(() => { const area=document.querySelector('.pending-editor textarea'); area.setSelectionRange(7,19); area.dispatchEvent(new Event('select')); })()");
    const prior = await editSnapshot(); assertInlineEditor(prior, width);
    await cdp.evaluate("document.querySelector('[data-scroll-area]').scrollTop=44; window.__setReview({...window.__review,busy:true})"); await settle();
    let current = await editSnapshot();
    assert.equal(current.draft,draft); assert.deepEqual(current.selection,prior.selection); assert.deepEqual(current.scroll,prior.scroll);
    assert.equal(current.persisted.draft,draft); assert.equal(current.acceptDisabled,true); assert.equal(current.focused,'edit:draft');
    assertInlineEditor(current, width);
    assert.equal((await geometry()).scroll.top,44); assertAligned(await geometry());
    await cdp.evaluate("window.__setReview({...window.__review,busy:false})"); await settle();
    assert.equal((await editSnapshot()).acceptDisabled,false);
    const originalRevision = (await editSnapshot()).persisted.revision;
    await cdp.evaluate("window.__setReview({...window.__review,revision:'externally-changed'})"); await settle();
    current = await editSnapshot();
    assert.equal(current.draft,draft); assert.equal(current.persisted.revision,originalRevision); assert.equal(current.acceptDisabled,true);
    assert.ok(current.error.includes('request changed')); assert.equal(current.focused,'edit:draft');
    await editorKey('Enter',{ctrlKey:true});
    assert.equal(await cdp.evaluate("window.__messages.filter(message=>message.type==='editAndAccept').length"),0, 'Stale shortcut cannot submit with a newer revision');
    assert.equal(await cdp.evaluate('window.__xss'),0);
    await editorKey('Escape');
    await cdp.evaluate("document.querySelector('[data-scroll-area]').scrollTop=0");
    await resetFixture(width);
  });
  await runTest(width + 'px: a removed hunk or invalid request keeps the inline draft visible and cancellable', async () => {
    const draft = 'Keep this unsaved proposal for copying.\nSecond draft line.\n';
    for (const invalidRequest of [false,true]) {
      await resetFixture(width); await openEdit('grow'); await writeDraft(draft);
      await cdp.evaluate(invalidRequest
        ? "window.__setReview({...window.__review,revision:'',files:[],error:'The request could not be parsed.'})"
        : "(() => { const next=structuredClone(window.__review); next.revision='hunk-removed'; next.files[0].hunks=next.files[0].hunks.filter(hunk=>hunk.id!=='grow'); window.__setReview(next); })()");
      await settle();
      const editor = await editSnapshot();
      assert.ok(editor, 'A stale or unparseable request cannot hide an unsaved draft');
      assert.equal(editor.draft,draft); assert.equal(editor.acceptDisabled,true);
      assert.notEqual(editor.position,'fixed'); assert.notEqual(editor.role,'dialog');
      assert.ok(editor.area.width > 40, 'Stale draft retains a visible text area');
      assert.ok(editor.error.includes('request changed'));
      await cdp.evaluate("document.querySelector('.pending-editor textarea').select()");
      assert.deepEqual((await editSnapshot()).selection,[0,draft.length],'The complete draft remains selectable for copying');
      await editorKey('Escape');
      assert.equal(await editSnapshot(),null);
    }
    await resetFixture(width);
  });
  await runTest(width + 'px: inline Accept correlates acknowledgements, keeps failed drafts, and applies the edited block', async () => {
    await cdp.evaluate('window.__otherAccept=document.querySelector(\'button[data-hunk="delete"].button-accept\');void 0');
    await openEdit('grow');
    assert.ok(await cdp.evaluate('window.__otherAccept.isConnected && window.__otherAccept.disabled'),
      'Opening a multiline draft keeps unrelated controls in place and locks them');
    const draft = 'Edited proposal <svg onload="window.__xss=92">literal</svg>.\nA second revised line.\n';
    await writeDraft(draft);
    await editorKey('Enter',{ctrlKey:true});
    let message = await cdp.evaluate("window.__messages.filter(message=>message.type==='editAndAccept').at(-1)");
    assert.deepEqual({...message,editId:undefined},{type:'editAndAccept',filePath:fixture.files[0].path,hunkId:'grow',draft,revision:fixture.revision,editId:undefined});
    assert.ok(typeof message.editId==='string' && message.editId.length>0);
    assert.equal((await editSnapshot()).readOnly,true); assert.equal((await editSnapshot()).acceptDisabled,true);
    await editAck(message,{success:true,editId:'unrelated-edit-id',revision:'unrelated-revision'});
    assert.equal((await editSnapshot()).draft,draft,'Unrelated acknowledgements cannot close or change a draft');
    await cdp.evaluate("window.__setReview({...window.__review,busy:true})"); await settle();
    assert.equal((await editSnapshot()).draft,draft);
    await cdp.evaluate("window.__setReview({...window.__review,busy:false})"); await settle();
    const error = 'Accept failed <img src=x onerror="window.__xss=93">.';
    await editAck(message,{success:false,error});
    assert.ok(await cdp.evaluate('window.__otherAccept.isConnected && window.__otherAccept.disabled'),
      'A failed save keeps unrelated controls in place and locked during the retry');
    let editor = await editSnapshot();
    assert.equal(editor.draft,draft); assert.equal(editor.error,error); assert.equal(editor.readOnly,false); assert.equal(editor.acceptDisabled,false); assert.equal(editor.focused,'edit:draft');
    assert.equal(await cdp.evaluate('window.__review.files[0].hunks[0].after'),fixture.files[0].hunks[0].after,'Failed acceptance retains original proposal');
    await editorKey('Enter',{metaKey:true});
    const retry = await cdp.evaluate("window.__messages.filter(message=>message.type==='editAndAccept').at(-1)");
    assert.notEqual(retry.editId,message.editId); assert.equal(retry.revision,fixture.revision); assert.equal(retry.draft,draft);
    await editAck(message,{success:false,error:'Delayed first result'});
    assert.equal((await editSnapshot()).readOnly,true,'Old attempt cannot unlock a newer pending acceptance');
    await cdp.evaluate("(() => { const next=structuredClone(window.__review); next.revision='browser-edited-v2'; const hunk=next.files[0].hunks[0]; hunk.after=" + JSON.stringify(draft) + "; hunk.id='grow-edited'; hunk.decision='accepted'; hunk.newLines=2; delete hunk.inlineChanges; window.__setReview(next); })()");
    await settle();
    assert.equal((await editSnapshot()).draft,draft,'New state before acknowledgement still preserves the draft');
    assert.ok((await originalProjection()).includes(draft.trimEnd()),'The accepted state displays the edited original');
    await editAck(retry,{success:true,revision:'browser-edited-v2',changed:true});
    assert.equal(await editSnapshot(),null,'Only matching successful acknowledgement closes the editor');
    assert.equal(await cdp.evaluate('document.activeElement.dataset.editHunk'),'delete','Focus advances to the next pending block');
    // The accepted text changed the following line numbers, so the control may have been replaced.
    assert.ok(await cdp.evaluate('document.querySelector(\'button[data-hunk="delete"].button-accept:enabled\')!==null'),
      'The next change is enabled after the edited Accept');
    await cdp.evaluate('delete window.__otherAccept');
    assert.equal(await cdp.evaluate('window.__savedState.editing'),null);
    assert.equal(await cdp.evaluate('window.__review.files[0].hunks[0].decision'),'accepted');
    assert.ok((await originalProjection()).includes(draft.trimEnd()),'The accepted edited text appears in the original projection');
    await assertTextProjection(); assertAligned(await geometry()); assert.equal(await cdp.evaluate('window.__xss'),0);
    await screenshot('comparison-' + width + '-edited-proposal');
    await resetFixture(width);
  });
}

async function clickReviewSurface(selector) {
  const point = await cdp.evaluate('(() => {const node=document.querySelector('+JSON.stringify(selector)+');if(!node)throw Error("Missing click target: "+'+JSON.stringify(selector)+');node.scrollIntoView({block:"nearest"});const r=node.getBoundingClientRect();return{x:r.x+Math.min(6,r.width/2),y:r.y+Math.min(7,r.height/2)};})()');
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});
  await settle();
}
async function clickProposalColumn(id,row,column) {
  const point=await cdp.evaluate('('+function(id,row,column) {
    const source=document.querySelector('[data-edit-hunk="'+id+'"][data-edit-row="'+row+'"]');
    source.scrollIntoView({block:'nearest'});
    const walk=document.createTreeWalker(source.querySelector('.code-text'),NodeFilter.SHOW_TEXT);
    let offset=column;
    for(let node=walk.nextNode();node;node=walk.nextNode()){
      if(offset>=node.length){offset-=node.length;continue;}
      const range=document.createRange();range.setStart(node,offset);range.setEnd(node,offset+1);
      const box=range.getBoundingClientRect();
      const pt={x:box.left+box.width*.18,y:box.top+box.height/2};
      if (!source.contains(document.elementFromPoint(pt.x,pt.y))) throw Error('Requested column is not visible');
      return pt;
    }
    throw Error('Requested column is outside the proposal');
  }.toString()+')('+JSON.stringify(id)+','+row+','+column+')');
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});
}
async function runFindTests(width) {
  const input='document.getElementById("rr-find-input")';
  const active='[...(CSS.highlights.get("rr-current") || [])]';
  async function expectCount(expected) {
    const value=()=>cdp.evaluate('document.getElementById("rr-find-count").textContent.trim()');
    const deadline=Date.now()+3000;
    while (await value()!==expected && Date.now()<deadline) await settle();
    assert.equal(await value(),expected);
  }
  async function search(text,expected) {
    await cdp.evaluate(input+'.focus();'+input+'.select()');
    await cdp.send('Input.insertText',{text});
    await expectCount(expected);
  }
  async function captureBar(name) {
    const clip=await cdp.evaluate('('+(()=>{
      const box=document.querySelector('.rr-find').getBoundingClientRect();
      const x=Math.max(0,Math.floor(box.left)-16),y=Math.max(0,Math.floor(box.top)-16);
      return {x,y,width:Math.min(innerWidth,Math.ceil(box.right)+16)-x,
        height:Math.min(innerHeight,Math.ceil(box.bottom)+6)-y,scale:1};
    }).toString()+')()');
    await screenshot(name);
    const image=await cdp.send('Page.captureScreenshot',{format:'png',clip,captureBeyondViewport:false});
    await fs.writeFile(path.join(runDir,name+'-bar.png'),Buffer.from(image.data,'base64'));
  }
  for (const mode of ['sideBySide','unified']) {
    const label=width+'px '+mode;
    await runTest(label+': Find navigates visible source, crosses inline highlights and supports match options',async()=>{
      await resetFixture(width);
      if ((await unifiedSnapshot()).unified !== (mode==='unified')) await toggleLayout();
      const paper=liveHighlightFixture('We compare gradient bounds.\n','We compare gradient and subgradient bounds.\n',
        'analysis/estimates.tex','\\section{Local estimates}\n\nLet $U$ be a convex open set.\n\n',
        '\nThe main estimate follows by integration.\n\\begin{equation}\n  f(y)-f(x) = \\int_0^1 Df(x+t(y-x))(y-x)\\,dt.\n\\end{equation}\n');
      for (const side of ['before','after']) paper.files[0][side]=paper.files[0][side].split('# Unchanged context')[0];
      await cdp.evaluate('window.__setReview('+JSON.stringify(paper)+')');await settle();
      await nativeEditorKey('f',2);
      assert.ok(await cdp.evaluate('!document.querySelector(".rr-find").hidden && document.activeElement==='+input));
      assert.ok(await cdp.evaluate('[...document.querySelectorAll(".rr-find button:not(#rr-find-replace,#rr-find-replace-all),#rr-find-input")].every(node=>{const b=node.getBoundingClientRect();return b.width>0&&b.left>=0&&b.right<=innerWidth&&b.top>=0&&b.bottom<=innerHeight})'));
      if (mode==='unified' && width===1200) {
        await nativeEditorKey('Backspace');await expectCount('');
        await captureBar('find-empty');
      }
      assert.ok(await cdp.evaluate('('+(()=>{
        // Model VS Code's forwarding listener. Workbench commands must bubble.
        const forwarded=[];
        function record(event) { forwarded.push(event.key); }
        window.addEventListener('keydown',record);
        for (const key of ['c','p']) document.activeElement.dispatchEvent(
          new KeyboardEvent('keydown',{key,ctrlKey:true,bubbles:true,cancelable:true}));
        window.removeEventListener('keydown',record);
        return forwarded.join('')==='p';
      }).toString()+')()'));
      await search('gradient','1 of 3');
      await nativeEditorKey('Enter');await expectCount('2 of 3');
      if (mode==='unified') {
        await captureBar('find-'+width);
        if (width===1200) {
          const light={'editor-background':'#fff','editor-foreground':'#24292f','sideBar-background':'#f6f8fa',
            'editorWidget-background':'#f6f8fa','editorWidget-border':'#ccd1d8','input-background':'#fff','input-foreground':'#24292f',
            'panel-border':'#ccd1d8','descriptionForeground':'#57606a','foreground':'#24292f','focusBorder':'#0078d4'};
          const theme=(enable)=>cdp.evaluate('('+function(colors,active) {
            document.body.classList.toggle('vscode-light',active);
            for (const [key,color] of Object.entries(colors)) document.documentElement.style.setProperty('--vscode-'+key,active?color:'');
          }.toString()+')('+JSON.stringify(light)+','+enable+')');
          try {await theme(true);await settle();await captureBar('find-light-'+width);}
          finally {await theme(false);await settle();}
        }
      }
      if (width===620) {
        for (const size of [845,700,360,310,width]) {
          await cdp.send('Emulation.setDeviceMetricsOverride',{width:size,height:850,deviceScaleFactor:1,mobile:false});
          await settle();
          const fits=await cdp.evaluate('('+(()=>{
            const bar=document.querySelector('.rr-find').getBoundingClientRect();
            const field=document.getElementById('rr-find-input').getBoundingClientRect();
            return field.width>50 && bar.left>=0 && bar.right<=innerWidth &&
              [...document.querySelectorAll('.rr-find button')].every(node=>node.getBoundingClientRect().right<=bar.right) &&
              [...document.querySelectorAll('.comparison-header button')].every(node=>{
                const rect=node.getBoundingClientRect();
                return rect.right<=bar.left || rect.top>=bar.bottom;
              });
          }).toString()+')()');
          if (!fits || size===360 || size===700) await captureBar('find-'+mode+'-'+size);
          assert.ok(fits,'Find and header actions fit at '+size+'px');
        }
      }
      await nativeEditorKey('Enter',8);await expectCount('1 of 3');
      await nativeEditorKey('F3',8);await expectCount('3 of 3');
      await nativeEditorKey('F3');await expectCount('1 of 3');
      await clickReviewSurface('#rr-find-prev');await expectCount('3 of 3');
      await clickReviewSurface('#rr-find-next');await expectCount('1 of 3');
      await clickReviewSurface('#rr-find-word');await expectCount('1 of 2');
      assert.equal(await cdp.evaluate('document.getElementById("rr-find-word").getAttribute("aria-pressed")'),'true');
      await search('Gradient','1 of 2');
      await clickReviewSurface('#rr-find-case');await expectCount('No results');
      if (mode==='unified' && width===1200) await captureBar('find-missing');
      assert.equal(await cdp.evaluate('document.getElementById("rr-find-case").getAttribute("aria-pressed")'),'true');
      assert.equal(await cdp.evaluate(active+'.length'),0);
      assert.ok(await cdp.evaluate('document.getElementById("rr-find-prev").disabled && document.getElementById("rr-find-next").disabled'));
      await clickReviewSurface('#rr-find-case');await expectCount('1 of 2');
      await clickReviewSurface('#rr-find-word');await expectCount('1 of 3');
      await search('gradient and','1 of 1');
      assert.deepEqual(await cdp.evaluate(active+'.map(r=>[r.toString(),r.startContainer!==r.endContainer])'),[['gradient and',true]]);
      await search('main estimate',mode==='unified'?'1 of 1':'1 of 2');
      await clickReviewSurface('#rr-find-close');
      assert.ok(await cdp.evaluate('document.querySelector(".rr-find").hidden'));
      assert.equal(await cdp.evaluate(active+'.length'),0);
    });
    await runTest(label+': .rr filters both sides of change blocks and composes with case and whole-word search',async()=>{
      await resetFixture(width);
      if ((await unifiedSnapshot()).unified !== (mode==='unified')) await toggleLayout();
      const paper=liveHighlightFixture('Original\nLemma here.\n','Updated\nlemma and lemmas.\n',
        'analysis/estimates.tex','Context lemma.\n');
      await cdp.evaluate('window.__setReview('+JSON.stringify(paper)+')');await settle();
      await nativeEditorKey('f',2);
      const scope='#rr-find-rr';
      assert.equal(await cdp.evaluate('document.querySelector("#rr-find-word + #rr-find-rr").textContent'),'.rr');
      assert.equal(await cdp.evaluate('document.querySelector("#rr-find-rr").ariaPressed'),'false');
      await search('lemma',mode==='unified'?'1 of 4':'1 of 5');
      await clickReviewSurface(scope);await expectCount('1 of 3');
      assert.ok(await cdp.evaluate('document.activeElement==='+input+' && document.querySelector("#rr-find-rr").ariaPressed==="true"'));
      assert.ok(await cdp.evaluate('[...CSS.highlights.get("rr-matches")].every(r=>r.startContainer.parentElement.closest(".hunk"))'));
      await nativeEditorKey('Enter');await expectCount('2 of 3');
      if (mode==='unified' && width===1200) await captureBar('find-rr-active');
      await clickReviewSurface('#rr-find-word');await expectCount('1 of 2');
      await clickReviewSurface('#rr-find-case');await expectCount('1 of 1');
      await search('Context lemma','No results');
      assert.equal(await cdp.evaluate(active+'.length'),0);
      await clickReviewSurface(scope);await expectCount(mode==='unified'?'1 of 1':'1 of 2');
      await clickReviewSurface('#rr-find-case');await clickReviewSurface('#rr-find-word');
      await nativeEditorKey('Escape');
    });
    await runTest(label+': Replace and Replace All change only literal matches inside pending .rr proposals',async()=>{
      await resetFixture(width);
      if ((await unifiedSnapshot()).unified !== (mode==='unified')) await toggleLayout();
      const filePath='analysis/replace.tex', prefix='😀 term ', suffix=' term.';
      const source='Context term.\n'+prefix+'old'+suffix+'\nDelete term.\nAccepted term.\nIgnored term.\nConflict term.\n';
      // The first displayed row contains two more hits inherited from the original.
      const stateFor=(revision,changed,added)=>{
        const request={path:filePath,request:[
          {line:2,before:'old',after:changed,status:'pending'},
          {line:3,before:null,after:added,status:'pending'},
          {line:3,before:'Delete term.',after:null,status:'pending'},
          {line:4,before:'Accepted term.',after:'Kept term.',status:'accepted'},
          {line:5,before:'Ignored term.',after:'Rejected term.',status:'ignored'},
          {line:6,before:'Conflict term.',after:'Changed term.',status:'pending'}
        ]};
        const {hunks,entryIndexByHunkId}=resolveRequest(request,source,source);
        return {...structuredClone(fixture),revision,files:[{path:filePath,before:source,hunks:hunks.map(hunk=>{
          const entry=request.request[entryIndexByHunkId[hunk.id]];
          return {...hunk,decision:entry.status,inlineChanges:computeInlineChanges(hunk,40,filePath),
            ...(entry.line===6 ? {conflict:'Source overlap.'} : {proposalRange:pendingProposalRange(entry,hunk)})};
        })}]};
      };
      const sent=()=>cdp.evaluate('window.__messages.filter(m=>m.type==="replacePending")');
      const disabled=()=>cdp.evaluate('document.getElementById("rr-find-replace").disabled && document.getElementById("rr-find-replace-all").disabled');
      const update=async state=>{await cdp.evaluate('window.__setReview('+JSON.stringify(state)+')');await settle();};
      const finish=async message=>{
        await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify({type:'replaceResult',replaceId:message.replaceId,ok:true})+'}))');
        await settle();
      };
      const added='Term term terms', initial=stateFor('replace-1','term term\nterm',added);
      await update(initial);
      await nativeEditorKey('f',2);
      await clickReviewSurface('#rr-find-toggle');
      await search('term','1 of 6');
      assert.ok(await cdp.evaluate('document.querySelector("#rr-find-rr").ariaPressed==="true" && document.querySelector("#rr-find-rr").disabled'));
      await search('term old','No results');
      assert.ok(await disabled());
      await clickReviewSurface('#rr-find-toggle');
      assert.equal(await cdp.evaluate('document.querySelector("#rr-find-rr").ariaPressed'),'false');
      await nativeEditorKey('Escape');
      await nativeEditorKey('h',2);
      assert.ok(await cdp.evaluate('document.activeElement==='+input));
      await search('term','1 of 6');
      await clickReviewSurface('#rr-find-word');await expectCount('1 of 5');
      await clickReviewSurface('#rr-find-case');await expectCount('1 of 4');
      await clickReviewSurface('#rr-find-next');await expectCount('2 of 4');
      const value='$\\beta$ \\\\ $$x$$';
      await nativeEditorKey('Tab');
      assert.ok(await cdp.evaluate('document.activeElement.id==="rr-replace-input"'));
      await cdp.send('Input.insertText',{text:value});await settle();
      for (const size of width===620?[360,310,width]:[width]) {
        await cdp.send('Emulation.setDeviceMetricsOverride',{width:size,height:850,deviceScaleFactor:1,mobile:false});
        await settle();
        const fits=await cdp.evaluate('('+(()=>{
          const bar=document.querySelector('.rr-find').getBoundingClientRect();
          return bar.left>=0 && bar.right<=innerWidth &&
            [...document.querySelectorAll('.rr-find button,.rr-find input')].every(node=>{
              const rect=node.getBoundingClientRect();
              return rect.width>0 && rect.left>=bar.left && rect.right<=bar.right && rect.bottom<=bar.bottom;
            }) && [...document.querySelectorAll('.comparison-header button')].every(node=>{
              const rect=node.getBoundingClientRect();
              return rect.right<=bar.left || rect.top>=bar.bottom;
            });
        }).toString()+')()');
        if (!fits || mode==='unified') await captureBar('replace-'+mode+'-'+size);
        assert.ok(fits,'Replace and header actions fit at '+size+'px');
      }
      await clickReviewSurface('#rr-find-replace');
      const [one]=await sent();
      assert.equal(one.revision,initial.revision);assert.equal(one.filePath,filePath);
      assert.ok(typeof one.replaceId==='string' && one.replaceId.length>0);
      const changed='term '+value+'\nterm';
      assert.deepEqual(one.edits,[{hunkId:initial.files[0].hunks[0].id,draft:prefix+changed+suffix}]);
      assert.ok(await disabled(),'An in-flight replacement blocks another write');
      const next=stateFor('replace-2',changed,added);
      await update(next);await finish(one);
      assert.match(await cdp.evaluate('document.getElementById("rr-find-count").textContent'),/^[123] of 3$/);
      await clickReviewSurface('#rr-find-replace-all');
      const messages=await sent(), all=messages[1];
      assert.equal(messages.length,2,'Replace All must send one batch');
      assert.equal(all.revision,next.revision);assert.notEqual(all.replaceId,one.replaceId);
      const final=value+' '+value+'\n'+value, insertion='Term '+value+' terms';
      assert.deepEqual(all.edits,[
        {hunkId:next.files[0].hunks[0].id,draft:prefix+final+suffix},
        {hunkId:next.files[0].hunks[1].id,draft:insertion}
      ]);
      await update(stateFor('replace-3',final,insertion));await finish(all);
      await expectCount('No results');assert.ok(await disabled());
      await search('beta','1 of 4');
      await nativeEditorKey('Tab');await nativeEditorKey('Backspace');
      await nativeEditorKey('Enter',2);await settle();
      const empty=(await sent())[2];
      assert.equal(empty.revision,'replace-3');
      assert.equal(empty.edits[0].draft,prefix+final.replaceAll('beta','')+suffix);
      await finish(one);assert.ok(await disabled(),'An old acknowledgement cannot unlock replacement');
      await update(stateFor('replace-4',final,insertion));
      await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify({
        type:'replaceResult',replaceId:empty.replaceId,ok:false,error:'The request changed.'
      })+'}))');await settle();
      assert.equal(await cdp.evaluate('document.querySelector(".rr-replace-note").textContent'),'The request changed.');
      assert.equal(await disabled(),false);
      assert.equal(await cdp.evaluate('window.__messages.some(m=>["decide","decideFile","editPending","editAndAccept","ignoreEdited"].includes(m.type))'),false);
      await clickReviewSurface('#rr-find-case');await clickReviewSurface('#rr-find-word');
      await clickReviewSurface('#rr-find-toggle');await nativeEditorKey('Escape');
    });
    await runTest(label+': Cmd+F searches an unsaved multiline draft exactly once and Escape preserves its selection',async()=>{
      await resetFixture(width);
      if ((await unifiedSnapshot()).unified !== (mode==='unified')) await toggleLayout();
      await openEdit('grow');
      const draft='Line one.\nDraft searchneedle.';
      await writeDraft(draft);
      await cdp.evaluate('document.querySelector(".pending-editor textarea").setSelectionRange(1,5)');
      await nativeEditorKey('f',4);
      assert.ok(await cdp.evaluate('document.activeElement==='+input));
      assert.equal(await cdp.evaluate(input+'.value'),draft.slice(1,5));
      await clickReviewSurface('#rr-find-rr');
      await search('searchneedle','1 of 1');
      assert.ok(await cdp.evaluate(active+'[0].startContainer.parentElement.closest(".pending-editor")!==null'));
      await clickReviewSurface('#rr-find-rr');await expectCount('1 of 1');
      await clickReviewSurface('#rr-find-toggle');
      assert.ok(await cdp.evaluate('document.getElementById("rr-find-replace-all").disabled && document.querySelector(".rr-replace-note").textContent.includes("Finish editing")'));
      await nativeEditorKey('Enter',2);
      assert.ok(await cdp.evaluate('!window.__messages.some(m=>m.type==="replacePending")'));
      await nativeEditorKey('Escape');
      assert.ok(await cdp.evaluate('document.querySelector(".rr-find").hidden'));
      const editor=await editSnapshot();
      assert.equal(editor.draft,draft);assert.deepEqual(editor.selection,[1,5]);
      assert.equal(editor.focused,'edit:draft');
      assert.equal(await cdp.evaluate('window.__messages.some(m=>["editPending","editAndAccept","ignoreEdited","decide"].includes(m.type))'),false);
      await nativeEditorKey('Escape');
    });
  }
  if (width===1200) await runTest('.rr follows a refreshed review and includes linked notebook cells',async()=>{
    await resetFixture(width);
    if (!(await unifiedSnapshot()).unified) await toggleLayout();
    const update=async value=>{await cdp.evaluate('window.__setReview('+JSON.stringify(value)+')');await settle();};
    await update(notebookFixture());
    await nativeEditorKey('f',2);
    await search('Unchanged context','1 of 40');
    await clickReviewSurface('#rr-find-rr');await expectCount('No results');
    await search('other = 2','1 of 1');
    const updated=notebookFixture();
    updated.revision='notebook-v2';
    updated.files[0].notebook.cells.find(c=>c.id==='code-b').after.source='other = 3';
    await update(updated);await expectCount('No results');
    await search('other = 3','1 of 1');
    await clickReviewSurface('#rr-find-rr');
    await nativeEditorKey('Escape');
  });
  if (width===1200) await runTest('Find via title action reaches distant results and updates after a new render',async()=>{
    await resetFixture(width);
    if (!(await unifiedSnapshot()).unified) await toggleLayout();
    const paper=liveHighlightFixture('start\n','end\n','analysis/find.tex','', '일치 \\sum{x}\n'.repeat(1700));
    await cdp.evaluate('window.__setReview('+JSON.stringify(paper)+')');await settle();
    await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:{type:"showFind"}}))');
    assert.ok(await cdp.evaluate('document.activeElement==='+input));
    await search('일치 \\sum{x}','1 of 1700');
    await nativeEditorKey('F3',8);await expectCount('1700 of 1700');
    assert.ok(await cdp.evaluate('('+(()=>{
      const rect=[...CSS.highlights.get('rr-current')][0].getBoundingClientRect();
      const area=document.querySelector('[data-scroll-area]').getBoundingClientRect();
      return rect.top>=area.top && rect.bottom<=area.bottom;
    }).toString()+')()'));
    const next=liveHighlightFixture('start\n','end\n','analysis/find.tex','','일치 \\sum{x}\n');
    await cdp.evaluate('window.__setReview('+JSON.stringify(next)+')');await settle();
    await expectCount('1 of 1');
    assert.equal(await cdp.evaluate(active+'[0].toString()'),'일치 \\sum{x}');
    await nativeEditorKey('Escape');
  });
}

async function runEditorExitTests(width) {
  const saves = () => cdp.evaluate('window.__messages.filter(message=>message.type==="editPending")');
  const begin = async (mode, direct = false) => {
    await resetFixture(width);
    if ((await unifiedSnapshot()).unified !== (mode === 'unified')) await toggleLayout();
    if (direct) {await cdp.evaluate('window.__setReview('+JSON.stringify(singleLineFixture())+')');await settle();}
    await openEdit(direct ? 'direct' : 'grow');
  };
  const applySavedState = async (message, revision) => {
    await cdp.evaluate('(() => {const next=structuredClone(window.__review),hunk=next.files[0].hunks.find(h=>h.id==='+JSON.stringify(message.hunkId)+');next.revision='+JSON.stringify(revision)+';hunk.after='+JSON.stringify(message.draft+'\n')+';hunk.newLines='+message.draft.split('\n').length+';hunk.id+="-saved";delete hunk.inlineChanges;window.__setReview(next);})()');
    await settle();
  };
  for (const mode of ['sideBySide','unified']) {
    await runTest(width+'px '+mode+': code clicks and Alt-click cursors keep the active draft without saving',async()=>{
      await begin(mode);await writeDraft('alpha one\nbeta one');
      await clickEditorOffset(2,false);assert.equal((await editSnapshot()).selection[0],2);
      await clickEditorOffset(12,true);assert.equal((await editorCursors()).count,2);
      assert.equal((await saves()).length,0);assert.equal((await editSnapshot()).draft,'alpha one\nbeta one');
      await clickMore('grow');assert.ok(await cdp.evaluate('Boolean(document.querySelector(".review-action-menu"))'));
      assert.equal((await saves()).length,0,'Opening the action menu keeps the proposal editor active');
      await cdp.evaluate('document.querySelector(".review-action-why").click()');await settle();
      assert.ok(await editSnapshot());assert.equal((await saves()).length,0,'Explanation clicks do not auto-save');
      await cdp.evaluate('document.querySelector(".why-popover .why-close").click()');await settle();
      await editorKey('Escape');if(await editSnapshot())await editorKey('Escape');
    });
    for (const [name,selector] of [
      ['line-number gutter','.pending-editor .line-number'],
      ['original code','.editing-original .code-text'],
      ['unchanged context','.code-side.left.context .code-text'],
      ['header text','.pane-banner.left .eyebrow']
    ]) await runTest(width+'px '+mode+': clicking '+name+' saves only the proposal and leaves it pending',async()=>{
      await begin(mode);const original=await originalProjection();const draft='Saved local proposal.\nSecond line.';
      await writeDraft(draft);await clickReviewSurface(selector);
      const messages=await saves(),message=messages.at(-1);
      assert.equal(messages.length,1);assert.deepEqual({...message,editId:undefined},{type:'editPending',filePath:fixture.files[0].path,hunkId:'grow',revision:fixture.revision,draft,editId:undefined});
      assert.ok(message.editId);assert.equal((await editSnapshot()).readOnly,true);
      await clickReviewSurface('.pane-banner.left .eyebrow');assert.equal((await saves()).length,1,'Pending save cannot be submitted twice');
      assert.equal(await cdp.evaluate('window.__messages.some(m=>["editAndAccept","ignoreEdited","decide","decideFile","undo"].includes(m.type))'),false);
      await editAck(message,{success:true,changed:true,revision:'saved-'+mode+'-'+name});
      assert.equal(await cdp.evaluate('document.body.innerText.includes("Replacement third.")'),false,
        'Awaiting the refreshed state must never flash the old proposal after acknowledgement');
      await applySavedState(message,'saved-'+mode+'-'+name);
      assert.equal(await editSnapshot(),null,'The saved state must not reopen its native input');
      assert.equal(await originalProjection(),original,'Saving a proposal cannot change the original projection');
      const current=await cdp.evaluate('window.__review.files[0].hunks[0]');
      assert.equal(current.after,draft+'\n');assert.equal(current.decision,'pending');
      assert.equal(await cdp.evaluate('window.__savedState.editing'),null);
    });
    await runTest(width+'px '+mode+': Finish editing releases an offscreen editor without moving the viewport',async()=>{
      const toolbarUnlocked = () => cdp.evaluate(`(() => {
        const quick = document.querySelector('.quick-review-toggle');
        const accept = document.querySelector('button[data-focus-key$=":acceptFile"]');
        const ignore = document.querySelector('button[data-focus-key$=":ignoreFile"]');
        return Boolean(quick && !quick.disabled && accept && !accept.disabled && ignore && !ignore.disabled);
      })()`);
      for (const kind of ['unchanged', 'stale unchanged', 'changed']) {
        const changed = kind === 'changed';
        await begin(mode, !changed);
        const original = await originalProjection();
        const draft = 'Finish this draft.\nKeep the proposed second line.';
        if (changed) await writeDraft(draft);
        if (kind === 'stale unchanged') {
          await cdp.evaluate('window.__setReview({...window.__review, revision: "stale", rawRevision: "new raw revision"})');
          await settle();
          assert.ok(await editSnapshot(),'The refreshed request retains its editor');
        }
        const offscreen = await cdp.evaluate(`(() => {
          const scroll = document.querySelector('[data-scroll-area]');
          scroll.scrollTop = 1400;
          return document.querySelector('.pending-editor').getBoundingClientRect().bottom < scroll.getBoundingClientRect().top;
        })()`);
        await settle();
        assert.equal(offscreen,true,'The edit is above the visible lines');
        assert.equal(await toolbarUnlocked(),false);
        const anchor = await viewportSnapshot();
        assert.equal(await cdp.evaluate('document.querySelector(".finish-editing").textContent'),'Finish editing',kind);
        await clickReviewSurface('.finish-editing');
        const sent = await saves();
        assert.equal(sent.length,changed?1:0);
        if (changed) {
          assert.equal(sent[0].draft,draft);
          assert.equal(await toolbarUnlocked(),false,'Wait for the proposal save to settle');
          await editAck(sent[0],{success:true,changed:true,revision:'finish-'+mode});
          await applySavedState(sent[0],'finish-'+mode);
        }
        assert.equal(await editSnapshot(),null);
        assert.equal(await toolbarUnlocked(),true);
        await assertViewportPreserved(anchor);
        assert.equal(await originalProjection(),original);
        assert.equal(await cdp.evaluate('window.__messages.some(m=>["editAndAccept","ignoreEdited","decide","decideFile","undo"].includes(m.type))'),false);
      }
    });
    await runTest(width+'px '+mode+': unchanged single-line draft exits locally without a save',async()=>{
      await begin(mode,true);
      await clickReviewSurface('.pending-editor .line-number');
      assert.equal((await saves()).length,0);
      assert.equal(await editSnapshot(),null,'An unchanged draft closes immediately');
      await cdp.evaluate('window.__setReview(structuredClone(window.__review))');await settle();
      assert.equal(await editSnapshot(),null,'An unchanged save still exits the direct input');
      assert.equal(await cdp.evaluate('window.__review.files[0].hunks[0].decision'),'pending');
    });
    await runTest(width+'px '+mode+': a single click transfers an unchanged editor at the clicked column',async()=>{
      await begin(mode);await clickProposalColumn('insert',1,4);
      const editor=await editSnapshot(), first=fixture.files[0].hunks.find(h=>h.id==='insert').after.split('\n')[0];
      assert.equal(editor?.persisted.hunkId,'insert');assert.equal(editor.focused,'edit:draft');
      assert.deepEqual(editor.selection,[first.length+5,first.length+5]);assert.equal((await saves()).length,0);
      await editorKey('Escape');
    });
    await runTest(width+'px '+mode+': one click into a native single-line input preserves its caret',async()=>{
      await begin(mode);await editorKey('Escape');
      await cdp.evaluate(`(()=>{const next=structuredClone(window.__review),h=next.files[0].hunks.find(h=>h.id==='shrink');
        h.before='Old long first.\\n';h.end=h.start+h.before.length;h.oldLines=1;delete h.inlineChanges;
        window.__setReview(next);})()`);await settle();
      await openEdit('grow');
      assert.equal(await cdp.evaluate('Boolean(document.querySelector(\'[data-edit-hunk="shrink"] .direct-editor-input\'))'),true);
      await clickProposalColumn('shrink',0,3);await cdp.send('Input.insertText',{text:'Q'});await settle();
      const active=await editSnapshot();assert.equal(active?.draft,'ShoQrt replacement.');assert.equal(active.focused,'edit:draft');
      assert.equal((await saves()).length,0);await editorKey('Escape');
    });
    await runTest(width+'px '+mode+': common words stay transparent in the previous row throughout a handoff',async()=>{
      await begin(mode);await editorKey('Escape');
      const source='alpha = 1\nbeta = 2\n',request={path:'snippet.py',request:[
        {line:1,before:'alpha = 1',after:'alpha = 3',status:'pending'},
        {line:2,before:'beta = 2',after:'beta = 4',status:'pending'}]};
      const stateFor=revision=>{
        const {file,hunks}=resolveRequest(request,source), highlights=computeFileInlineChanges(file,hunks,{},1000);
        return {...structuredClone(fixture),revision,showOnlyChangedText:true,files:[{...file,before:source,
          hunks:hunks.map(h=>({...h,decision:'pending',inlineChanges:highlights.get(h.id)}))}]};
      };
      const initial=stateFor('paint-1'),[a,b]=initial.files[0].hunks;
      await cdp.evaluate('window.__setReview('+JSON.stringify(initial)+')');await settle();await openEdit(a.id);
      await writeDraft('alpha = 5');
      const expected=await liveHighlightSnapshot();
      assertLiveHighlights(expected,'alpha = 1','alpha = 5',['1'],['5'],true);
      for(const side of ['left','right'])assert.ok(expected.sides[side].spans.some(span=>!span.changed && span.text.includes('alpha') && span.colorAlpha===0));
      await clickProposalColumn(b.id,0,2);await settle();
      assert.equal((await editSnapshot())?.persisted.hunkId,b.id);
      const samePaint=async()=>assert.deepEqual((await liveHighlightSnapshot()).sides,expected.sides,
        'Common text stays transparent and the changed token retains its highlight');
      await samePaint();
      const save=(await saves())[0];await editAck(save,{success:true,changed:true,revision:'paint-2'});await samePaint();
      request.request[0].after=save.draft;
      await cdp.evaluate('window.__setReview('+JSON.stringify(stateFor('paint-2'))+')');await settle();
      await samePaint();await editorKey('Escape');
    });
    await runTest(width+'px '+mode+': a queued multiline draft paints its new physical end of file',async()=>{
      await begin(mode);await editorKey('Escape');
      const source='one\nlast',request={path:'sample.txt',request:[
        {line:1,before:'one',after:'first',status:'pending'},{line:2,before:'last',after:'tail',status:'pending'}]};
      const stateFor=revision=>{
        const {file,hunks}=resolveRequest(request,source);
        return {...structuredClone(fixture),revision,files:[{...file,before:source,hunks:hunks.map(h=>({...h,decision:'pending'}))}]};
      };
      const initial=stateFor('eof-1'),[first,last]=initial.files[0].hunks;
      await cdp.evaluate('window.__setReview('+JSON.stringify(initial)+')');await settle();
      const projection=()=>cdp.evaluate(`({warning:document.querySelector('.eof-side.right')?.textContent||'',
        rows:[...document.querySelectorAll('.hunk:last-of-type .right.added .code-text')].map(n=>n.textContent.replace(/\\u200b/g,''))})`);
      assert.equal((await projection()).warning,'No newline at end of file');
      await openEdit(last.id);await writeDraft('first tail\nsecond tail\n');await clickProposalColumn(first.id,0,2);await settle();
      const save=(await saves())[0],pending=await projection();
      assert.equal(pending.warning,'');assert.deepEqual(pending.rows,['first tail','second tail','']);
      request.request[1].after=save.draft;await editAck(save,{success:true,changed:true,revision:'eof-2'});
      await cdp.evaluate('window.__setReview('+JSON.stringify(stateFor('eof-2'))+')');await settle();
      assert.deepEqual(await projection(),pending);await editorKey('Escape');
    });
    for(const order of ['ack-first','state-first']) await runTest(width+'px '+mode+': immediate typing survives one click from a dirty draft and delayed '+order+' save',async()=>{
      await begin(mode);
      const draft='Revised text shown throughout the save.';
      await writeDraft(draft);await clickProposalColumn('insert',1,4);
      await cdp.send('Input.insertText',{text:'Q'});await settle();
      const target=fixture.files[0].hunks.find(h=>h.id==='insert').after.trimEnd().replace('Inserted second.','InseQrted second.');
      const assertTarget=async()=>{
        const editor=await editSnapshot();
        assert.equal(editor?.draft,target,'The first keystroke must be inserted into the clicked proposal at its clicked column');
        assert.equal(editor.focused,'edit:draft');
        assert.equal(await cdp.evaluate('document.body.innerText.includes("Replacement third.")'),false,'Saved-away proposal must not revert onscreen between messages');
      };
      await assertTarget();
      const messages=await saves(),save=messages[0],revision='transferred-'+order;
      assert.equal(messages.length,1);assert.equal(save.hunkId,'grow');assert.equal(save.draft,draft);
      if(order==='ack-first'){await editAck(save,{success:true,changed:true,revision});await assertTarget();await applySavedState(save,revision);}
      else {await applySavedState(save,revision);await assertTarget();await editAck(save,{success:true,changed:true,revision});}
      await assertTarget();
      await clickReviewSurface('.pane-banner.left .eyebrow');const second=(await saves()).at(-1);
      assert.equal(second.hunkId,'insert');assert.equal(second.draft,target);assert.equal(second.revision,revision);
      await applySavedState(second,'both-saved');await editAck(second,{success:true,changed:true,revision:'both-saved'});
      assert.equal(await editSnapshot(),null);
    });
    await runTest(width+'px '+mode+': failed transfer retains both the failed draft and the new keystroke',async()=>{
      await begin(mode);const draft='Earlier edited proposal.';
      await writeDraft(draft);await clickProposalColumn('insert',1,4);await cdp.send('Input.insertText',{text:'Q'});await settle();
      const save=(await saves())[0];await editAck(save,{success:false,error:'The proposal could not be saved.'});
      const previous=await editSnapshot();assert.equal(previous?.draft,draft);assert.match(previous.error,/could not be saved/);
      assert.equal(await cdp.evaluate('document.querySelector(\'[data-edit-hunk="insert"][data-edit-row="1"] .code-text\').textContent'),'Inserted second.',
        'A parked row shows the proposal that ordinary approval would use');
      await editorKey('Escape');
      const recovered=await editSnapshot();
      assert.equal(recovered?.persisted.hunkId,'insert');assert.match(recovered.draft,/InseQrted second\./);
      assert.equal(recovered.focused,'edit:draft');
      await cdp.evaluate(`(()=>{for(const button of document.querySelectorAll('.file-actions button,[data-quick-decision="accepted"]'))button.click();
        window.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}));})()`);await settle();
      assert.equal(await cdp.evaluate('window.__messages.some(m=>["decide","decideFile","acceptThrough"].includes(m.type))'),false);
      await cdp.evaluate('document.querySelector(\'[data-focus-key="edit:accept"]\').click()');await settle();
      const accepted=await cdp.evaluate('window.__messages.filter(m=>m.type==="editAndAccept").at(-1)');
      assert.equal(accepted.hunkId,'insert');assert.equal(accepted.draft,recovered.draft);
      assert.equal((await saves()).length,1);
      await editAck(accepted,{success:false,error:'End of test.'});await editorKey('Escape');
    });
    await runTest(width+'px '+mode+': typing stays with the clicked insertion when duplicate proposal IDs shift',async()=>{
      await begin(mode);await editorKey('Escape');
      const source='Opening.\nClosing.\n',request={path:fixture.files[0].path,request:Array.from({length:3},()=>({line:2,before:null,after:'Repeated',status:'pending'}))};
      const stateFor=revision=>{
        const review=resolveRequest(request,source);
        return {...structuredClone(fixture),revision,files:[{...review.file,before:source,hunks:review.hunks.map(h=>({...h,decision:'pending'}))}]};
      };
      const initial=stateFor('duplicates-1'),ids=initial.files[0].hunks.map(h=>h.id);
      await cdp.evaluate('window.__setReview('+JSON.stringify(initial)+')');await settle();
      await openEdit(ids[0]);await writeDraft('First insertion changed');await clickProposalColumn(ids[1],0,3);
      await cdp.send('Input.insertText',{text:'Q'});
      const first=(await saves())[0];assert.equal(first.hunkId,ids[0]);
      request.request[0].after=first.draft;
      const updated=stateFor('duplicates-2'),updatedIds=updated.files[0].hunks.map(h=>h.id);
      assert.equal(updatedIds[2],ids[1],'The clicked ID now belongs to a different entry');
      await editAck(first,{success:true,changed:true,revision:updated.revision});
      await cdp.evaluate('window.__setReview('+JSON.stringify(updated)+')');await settle();
      assert.equal((await editSnapshot())?.draft,'RepQeated');
      await clickReviewSurface('.pane-banner.left .eyebrow');const second=(await saves()).at(-1);
      assert.equal(second.hunkId,updatedIds[1],'Save edits to the clicked entry using its new ID');
      await editAck(second,{success:false,error:'End of test.'});await editorKey('Escape');
    });
    for(const success of [true,false]) await runTest(width+'px '+mode+': a '+(success?'successful':'failed')+' background save preserves a Korean composition in the new editor',async()=>{
      await begin(mode);await writeDraft('Saved earlier proposal');await clickProposalColumn('insert',1,4);
      await cdp.send('Input.imeSetComposition',{text:'ㅎ',selectionStart:1,selectionEnd:1});await settle();
      await cdp.evaluate('window.__composingInput=document.querySelector(".pending-editor textarea")');
      const save=(await saves())[0];
      if(success){await editAck(save,{success:true,changed:true,revision:'ime-save'});await applySavedState(save,'ime-save');}
      else await editAck(save,{success:false,error:'Previous draft save failed.'});
      assert.equal(await cdp.evaluate('window.__composingInput===document.activeElement && document.activeElement.dataset.composing==="true"'),true,
        'The native input carrying the live composition must survive the background save');
      await cdp.send('Input.imeSetComposition',{text:'한',selectionStart:1,selectionEnd:1});await cdp.send('Input.insertText',{text:'한'});await settle();
      if(!success){
        const original=await editSnapshot();assert.equal(original.draft,'Saved earlier proposal');assert.match(original.error,/failed/);
        await editorKey('Escape');
      }
      assert.match((await editSnapshot()).draft,/Inse한rted second\./,'A Korean syllable commits exactly once at the clicked column');
      await editorKey('Escape');
    });
    await runTest(width+'px '+mode+': failed outside save retains the draft and retries with a new correlation ID',async()=>{
      await begin(mode,true);const draft='Keep my unsaved edit.';
      await writeDraft(draft);await clickReviewSurface('.pending-editor .line-number');
      const first=(await saves()).at(-1);assert.ok(first);
      await editAck(first,{success:true,editId:'unrelated-save',revision:'unrelated'});
      assert.equal((await editSnapshot()).draft,draft);assert.equal((await editSnapshot()).readOnly,true);
      await editAck(first,{success:false,error:'The request changed. Your draft is kept.'});
      assert.equal((await editSnapshot()).draft,draft);assert.equal((await editSnapshot()).readOnly,false);
      assert.match((await editSnapshot()).error,/request changed/);
      await clickReviewSurface('.pane-banner.left .eyebrow');
      const retry=(await saves()).at(-1);assert.notEqual(retry.editId,first.editId);assert.equal(retry.draft,draft);
      await editAck(first,{success:true,revision:'late-old-save'});assert.equal((await editSnapshot()).readOnly,true);
      await editAck(retry,{success:true,revision:'saved-direct'});await applySavedState(retry,'saved-direct');
      assert.equal(await editSnapshot(),null,'Single-line direct input remains closed after saved state');
    });
    await runTest(width+'px '+mode+': stale or conflicted outside clicks never discard or silently save a draft',async()=>{
      for(const conflict of [false,true]) {
        await begin(mode);await writeDraft('Retain this draft for manual recovery.');
        await cdp.evaluate('(() => {const next=structuredClone(window.__review);'+(conflict?'next.files[0].hunks[0].conflict="Source overlap.";':'next.revision="new-raw-revision";')+'window.__setReview(next);})()');await settle();
        assert.equal(await cdp.evaluate('document.querySelector(".finish-editing").textContent'),'Go to draft');
        await clickReviewSurface('.finish-editing');
        assert.ok(await cdp.evaluate('document.activeElement === document.querySelector(".pending-editor textarea")'));
        assert.equal((await saves()).length,0,'Revealing a stale draft never saves it');
        await clickReviewSurface('.pane-banner.left .eyebrow');
        assert.equal((await saves()).length,0);assert.equal((await editSnapshot()).draft,'Retain this draft for manual recovery.');
        await cdp.evaluate('document.querySelector(".pending-editor textarea").focus({preventScroll:true})');await editorKey('Escape');
      }
    });
  }
  if ((await unifiedSnapshot()).unified) await toggleLayout();
  await resetFixture(width);
}

async function runEditorDecisionTests(width) {
  await runTest(width+'px: configured editor shortcuts approve once and retain drafts across settings, IME and failed decisions',async()=>{
    await resetFixture(width);await openEdit('grow');await writeDraft('Editable draft');
    const sent=()=>cdp.evaluate('window.__messages.filter(message=>message.type==="editAndAccept")');
    const setting=async value=>{await cdp.evaluate('window.__setReview({...window.__review,acceptShortcut:'+JSON.stringify(value)+'})');await settle();};
    await setting('ctrlEnter');await editorKey('Tab');assert.equal((await editSnapshot()).draft,'Editable draft\t','Default Tab still inserts indentation');assert.equal((await sent()).length,0);
    await setting('none');await editorKey('Enter',{ctrlKey:true});await editorKey('Enter',{altKey:true});assert.equal((await sent()).length,0);
    const draft=(await editSnapshot()).draft;
    for(const [name,key,modifiers] of [['ctrlEnter','Enter',{ctrlKey:true}],['altEnter','Enter',{altKey:true}],['tab','Tab',{}],['shiftTab','Tab',{shiftKey:true}],['unexpected','Enter',{metaKey:true}]]) {
      await setting(name);assert.equal((await editSnapshot()).draft,draft,'Setting refresh never loses typed text');
      const count=(await sent()).length;
      await editorKey(key,{...modifiers,isComposing:true});await editorKey(key,{...modifiers,keyCode:229});await editorKey(key,{...modifiers,repeat:true});
      assert.equal((await sent()).length,count,'IME and held keys cannot approve');
      await editorKey(key,{...modifiers,ctrlKey:true,metaKey:true,altKey:true,shiftKey:true});assert.equal((await sent()).length,count,'Non-matching modifier combinations cannot approve');
      await editorKey(key,modifiers);const messages=await sent();assert.equal(messages.length,count+1);assert.equal(messages.at(-1).draft,draft);
      await editorKey(key,modifiers);assert.equal((await sent()).length,count+1,'An outstanding decision prevents duplicate approval');
      await editAck(messages.at(-1),{success:false,error:'Retain this draft.'});assert.equal((await editSnapshot()).draft,draft);
    }
    await setting('none');await cdp.evaluate("document.querySelector('[data-focus-key=\"edit:accept\"]').click()");await settle();
    const last=(await sent()).at(-1);assert.equal(last.draft,draft,'Accept button remains available with shortcuts disabled');
    await editAck(last,{success:false,error:'Retain this draft.'});await editorKey('Escape');await resetFixture(width);
  });
  await runTest(width+'px: editing Why preserves the draft and correlated Ignore discards it only after success',async()=>{
    await resetFixture(width);await openEdit('grow');await writeDraft('An unaccepted local draft.');
    await expandNavigation('grow');
    const original=await originalProjection(),before=await geometry();
    await clickWhy('grow');assert.equal((await editSnapshot()).draft,'An unaccepted local draft.');await assertNoLayoutShift(before);
    await cdp.evaluate('document.querySelector(".why-popover .why-close").click()');await settle();
    assert.equal((await editSnapshot()).draft,'An unaccepted local draft.');
    const ignore=async()=>{await cdp.evaluate("document.querySelector('[data-focus-key=\"edit:ignore\"]').click()");await settle();return cdp.evaluate('window.__messages.filter(message=>message.type==="ignoreEdited").at(-1)');};
    const first=await ignore();assert.ok(first);assert.equal(first.draft,undefined,'Ignore never persists edited draft text');assert.equal((await editSnapshot()).readOnly,true);
    await editAck(first,{success:false,error:'Ignore failed.'});assert.equal((await editSnapshot()).draft,'An unaccepted local draft.');assert.equal((await editSnapshot()).readOnly,false);
    const second=await ignore();assert.notEqual(second.editId,first.editId);
    await editAck(first,{success:true,revision:'late-first'});assert.equal((await editSnapshot()).readOnly,true,'Late previous replies cannot discard this draft');
    await cdp.evaluate('(()=>{const next=structuredClone(window.__review);next.revision="ignored-v2";next.files[0].hunks[0].decision="ignored";window.__setReview(next);})()');await settle();
    assert.ok(await editSnapshot(),'Keep draft until its matching result arrives');await editAck(second,{success:true,revision:'ignored-v2'});
    assert.equal(await editSnapshot(),null);assert.equal(await originalProjection(),original);assert.equal(await cdp.evaluate('window.__review.files[0].hunks[0].after'),fixture.files[0].hunks[0].after);
    await resetFixture(width);
  });
}

async function runAcceptThroughTests(width) {
  const sent = () => cdp.evaluate('window.__messages.filter(message=>message.type==="acceptThrough")');
  const makeState = () => {
    const next=structuredClone(fixture),lines=Array.from({length:30},(_,index)=>'Original line '+(index+1)+'.\n');
    const file=next.files[0];file.before=lines.join('');
    file.hunks=[2,6,10,14,18].map((line,index)=>({id:'through-'+index,index,start:lines.slice(0,line-1).join('').length,
      end:lines.slice(0,line).join('').length,before:lines[line-1],after:'Proposed line '+line+'.\n',oldStart:line,newStart:line,
      oldLines:1,newLines:1,contextBefore:[],contextAfter:[],decision:index===1?'accepted':index===2?'ignored':'pending',explanation:'Reason '+index}));
    // JSON array order does not define the visual prefix.
    file.hunks=[file.hunks[4],file.hunks[2],file.hunks[0],file.hunks[3],file.hunks[1]];
    next.rawRevision=next.revision;return next;
  };
  const begin = async mode => {
    await resetFixture(width);
    if((await unifiedSnapshot()).unified!==(mode==='unified'))await toggleLayout();
    await cdp.evaluate('window.__messages=[];window.__setReview('+JSON.stringify(makeState())+')');await settle();
  };
  const control = () => cdp.evaluate('(() => {const node=document.querySelector(".review-action-accept-through");return node?{text:node.textContent,disabled:node.disabled,role:node.getAttribute("role"),key:node.dataset.focusKey}:null;})()');
  const click = async () => {await cdp.evaluate('document.querySelector(".review-action-accept-through")?.click()');await settle();};
  const settleDecision = async (message, revision) => {
    await cdp.evaluate('(() => {const next=structuredClone(window.__review),file=next.files[0];next.revision='+JSON.stringify(revision)+';next.busy=false;for(const hunk of file.hunks){if(["through-0","through-3"].includes(hunk.id)){hunk.decision="accepted";if(hunk.id==="through-3"&&'+JSON.stringify(message.draft!==undefined)+'){hunk.after='+JSON.stringify((message.draft||'')+'\n')+';hunk.newLines='+JSON.stringify((message.draft||'').split('\n').length)+';delete hunk.inlineChanges;}}}window.__setReview(next);})()');await settle();
  };
  for(const mode of ['sideBySide','unified']) {
    await runTest(width+'px '+mode+': Accept all up to here is the first accessible menu item and sends one guarded prefix action',async()=>{
      await begin(mode);const before=await cdp.evaluate('JSON.stringify(window.__review)');await clickMore('through-3');
      const labels=await cdp.evaluate('[...document.querySelectorAll(".review-action-menu [role=menuitem]")].map(node=>node.textContent)');
      assert.equal(labels[0],'Accept all up to here');assert.equal(labels[1],'Show change explanation');
      assert.deepEqual(await control(),{text:'Accept all up to here',disabled:false,role:'menuitem',key:'menu:acceptThrough'});
      assert.equal(await cdp.evaluate('document.activeElement.dataset.focusKey'),'menu:acceptThrough');
      await cdp.evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"End",bubbles:true,cancelable:true}))');
      await cdp.evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Home",bubbles:true,cancelable:true}))');
      assert.equal(await cdp.evaluate('document.activeElement.dataset.focusKey'),'menu:acceptThrough');
      await click();const messages=await sent();assert.equal(messages.length,1);
      assert.deepEqual(messages[0],{type:'acceptThrough',filePath:fixture.files[0].path,hunkId:'through-3',revision:fixture.revision});
      assert.equal(await cdp.evaluate('JSON.stringify(window.__review)'),before,'Bulk approval must wait for the host before changing any status');
      assert.equal(await cdp.evaluate('Boolean(document.querySelector(".review-action-menu"))'),false);
      assert.equal(await cdp.evaluate('window.__messages.filter(message=>["decide","decideFile","editPending","editAndAccept"].includes(message.type)).length'),0,'A prefix action is not a loop of single-row decisions');
      await settleDecision(messages[0],'through-accepted');
      const statuses=await cdp.evaluate('Object.fromEntries(window.__review.files[0].hunks.map(hunk=>[hunk.id,hunk.decision]))');
      assert.deepEqual(statuses,{'through-4':'pending','through-2':'ignored','through-0':'accepted','through-3':'accepted','through-1':'accepted'});
      const active=await cdp.evaluate('[...document.querySelectorAll(".hunk-pending")].map(node=>node.dataset.overviewHunk)');assert.deepEqual(active,['through-4']);
    });
    await runTest(width+'px '+mode+': delayed action capabilities preserve keyboard focus away from bulk approval',async()=>{
      await begin(mode);await cdp.evaluate('window.__deferReviewActions=true');await clickMore('through-3');
      const request=await cdp.evaluate('window.__messages.filter(message=>message.type==="reviewActions").at(-1)');
      await cdp.evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowDown",bubbles:true,cancelable:true}))');
      assert.equal(await cdp.evaluate('document.activeElement.classList.contains("review-action-why")'),true);
      await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify({type:'reviewActionsResult',editId:request.editId,reviewActions:[]})+'}))');await settle();
      assert.equal(await cdp.evaluate('document.activeElement.classList.contains("review-action-why")'),true,'Async menu refresh cannot redirect Enter to Accept all up to here');
      await cdp.evaluate('document.activeElement.click()');await settle();assert.equal((await sent()).length,0);
      assert.ok(await cdp.evaluate('Boolean(document.querySelector(".why-popover"))'));
      await cdp.evaluate('document.querySelector(".why-close").click();window.__deferReviewActions=false');await settle();
    });
    await runTest(width+'px '+mode+': prefix approval blocks earlier pending conflicts but permits later and resolved conflicts',async()=>{
      for(const [id,blocked] of [['through-0',true],['through-3',true],['through-4',false],['through-1',false],['through-2',false]]) {
        await begin(mode);await cdp.evaluate('(() => {const next=structuredClone(window.__review);next.files[0].hunks.find(hunk=>hunk.id==='+JSON.stringify(id)+').conflict="Manual source overlap.";window.__setReview(next);})()');await settle();await clickMore('through-3');
        assert.equal((await control()).disabled,blocked,'Only pending conflicts within the visual prefix prevent bulk approval: '+id);
        if(blocked){await click();assert.equal((await sent()).length,0);}else{await cdp.evaluate('window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');await settle();}
      }
    });
    await runTest(width+'px '+mode+': trust, busy and current source guards prevent unavailable prefix actions',async()=>{
      for(const guard of ['untrusted','issue','busy']) {
        await begin(mode);await clickMore('through-3');
        await cdp.evaluate('(() => {const next=structuredClone(window.__review);'+(guard==='untrusted'?'next.trusted=false;':guard==='issue'?'next.files[0].issue="Save the original before reviewing.";':'next.busy=true;')+'window.__setReview(next);})()');await settle();
        const item=await control();assert.ok(!item||item.disabled,guard+' cannot approve');await click();assert.equal((await sent()).length,0);
      }
      await begin(mode);await clickMore('through-3');
      await cdp.evaluate('window.__setReview({...structuredClone(window.__review),revision:"new-source-revision"})');await settle();
      assert.equal(await control(),null,'A menu from an old revision closes instead of approving a different source');assert.equal((await sent()).length,0);
    });
    await runTest(width+'px '+mode+': prefix approval submits the current edited draft atomically and preserves it after failure',async()=>{
      await begin(mode);await openEdit('through-3');const draft='Edited line fourteen.\nA second proposed line.';await writeDraft(draft);await clickMore('through-3');
      assert.equal((await control()).disabled,false);await click();const first=(await sent()).at(-1);assert.ok(first?.editId);
      assert.deepEqual({...first,editId:undefined},{type:'acceptThrough',filePath:fixture.files[0].path,hunkId:'through-3',revision:fixture.revision,draft,editId:undefined});
      assert.equal((await editSnapshot()).draft,draft);assert.equal((await editSnapshot()).readOnly,true);
      await editAck(first,{success:true,editId:'obsolete-prefix',revision:'obsolete'});assert.equal((await editSnapshot()).readOnly,true);
      await editAck(first,{success:false,error:'A preceding pending change conflicts. Your draft is kept.'});assert.equal((await editSnapshot()).draft,draft);assert.equal((await editSnapshot()).readOnly,false);
      await clickMore('through-3');await click();const retry=(await sent()).at(-1);assert.notEqual(retry.editId,first.editId);assert.equal(retry.draft,draft);
      await editAck(retry,{success:true,changed:true,revision:'edited-prefix'});await settleDecision(retry,'edited-prefix');
      assert.equal(await editSnapshot(),null);assert.equal(await cdp.evaluate('window.__review.files[0].hunks.find(h=>h.id==="through-4").decision'),'pending');
      assert.equal(await cdp.evaluate('window.__messages.some(message=>message.type==="editPending"||message.type==="editAndAccept")'),false,'The current draft is never saved in a separate transaction');
    });
    await runTest(width+'px '+mode+': stale edited prefix actions keep the draft and cannot approve refreshed proposals',async()=>{
      await begin(mode);await openEdit('through-3');await writeDraft('Retain this draft.');await clickMore('through-3');
      await cdp.evaluate('window.__setReview({...structuredClone(window.__review),revision:"different-proposal",rawRevision:"different-json"})');await settle();
      const staleControl=await control();assert.ok(!staleControl||staleControl.disabled);await click();assert.equal((await sent()).length,0);assert.equal((await editSnapshot()).draft,'Retain this draft.');
      await cdp.evaluate('window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');await settle();
      await cdp.evaluate('document.querySelector(".pending-editor textarea").focus({preventScroll:true})');await editorKey('Escape');
    });
  }
  await resetFixture(width);if((await unifiedSnapshot()).unified)await toggleLayout();
}

async function runReviewActionTests(width) {
  await runTest(width+'px: More actions floats without starting an editor and supports keyboard navigation',async()=>{
    await resetFixture(width);if((await unifiedSnapshot()).unified)await toggleLayout();
    const dots=await cdp.evaluate(`(() => {
      const button=document.querySelector('.review-menu-toggle'),rect=button.getBoundingClientRect(),css=getComputedStyle(button),dot=getComputedStyle(button,'::before');
      const transform=new DOMMatrixReadOnly(dot.transform),width=parseFloat(dot.width),height=parseFloat(dot.height);
      const offset=(value,size)=>value.endsWith('%')?parseFloat(value)*size/100:parseFloat(value);
      return {fontSize:css.fontSize,width,height,shadow:dot.boxShadow,
        centerX:rect.x+parseFloat(css.borderLeftWidth)+offset(dot.left,button.clientWidth)+transform.e+width/2,
        centerY:rect.y+parseFloat(css.borderTopWidth)+offset(dot.top,button.clientHeight)+transform.f+height/2,
        buttonX:rect.x+rect.width/2,buttonY:rect.y+rect.height/2};
    })()`);
    assert.equal(dots.fontSize,'0px','The font glyph cannot shift the visible ellipsis');
    assert.equal(dots.width,2);assert.equal(dots.height,2);
    assert.ok(Math.abs(dots.centerX-dots.buttonX)<.6&&Math.abs(dots.centerY-dots.buttonY)<.6,'The visible ellipsis is centered in its button');
    assert.match(dots.shadow,/-4px 0px/);assert.match(dots.shadow,/ 4px 0px/);
    const hints=await cdp.evaluate('[...document.querySelectorAll(".review-menu-toggle")].map(node=>({id:node.dataset.whyId,title:node.title,label:node.getAttribute("aria-label"),marked:getComputedStyle(node,"::after").content!=="none"}))');
    assert.equal(hints.length,fixture.files[0].hunks.length);
    for (const hint of hints) {
      const explained=Boolean(fixture.files[0].hunks.find(h=>h.id===hint.id).explanation?.trim());
      assert.equal(hint.marked,explained);
      assert.equal(hint.title.includes('explanation available'),explained);
      assert.equal(hint.label.includes('explanation available'),explained);
    }
    const before=await geometry();await clickMore('grow');await assertNoLayoutShift(before);
    const request=await cdp.evaluate("window.__messages.filter(m=>m.type==='reviewActions').at(-1)");
    assert.equal(request.hunkId,'grow');assert.equal(request.draft,fixture.files[0].hunks[0].after.replace(/\n$/,''));
    assert.equal(await cdp.evaluate('Boolean(document.querySelector(".pending-editor"))'),false);
    const menu=await cdp.evaluate('(() => {const m=document.querySelector(".review-action-menu"),r=m.getBoundingClientRect();return {role:m.getAttribute("role"),x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:innerWidth,height:innerHeight};})()');
    assert.equal(menu.role,'menu');assert.ok(menu.x>=0&&menu.y>=0&&menu.right<=menu.width+1&&menu.bottom<=menu.height+1);
    const labels=await cdp.evaluate(`(() => {const why=document.querySelector('.review-action-why');return {why:why.textContent,aria:why.getAttribute('aria-label'),reasons:[...document.querySelectorAll('.review-menu-reason')].map(node=>node.textContent)};})()`);
    assert.equal(labels.why,'Show change explanation');assert.equal(labels.aria,'Show change explanation');
    assert.deepEqual(labels.reasons,[]);
    assert.deepEqual(await cdp.evaluate('[...document.querySelectorAll(".review-action-menu [role=menuitem]")].map(node=>node.textContent)'),['Accept all up to here','Show change explanation','Keep original as comments'],'Prefix approval is first, followed by explanation and preservation');
    await screenshot('review-actions-'+width);
    await cdp.evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowDown",bubbles:true}))');
    assert.equal(await cdp.evaluate('document.activeElement.classList.contains("review-action-why")'),true);
    await cdp.evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowDown",bubbles:true}))');
    assert.equal(await cdp.evaluate('document.activeElement.dataset.reviewAction'),'comment');
    await cdp.evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');await settle();
    assert.equal(await cdp.evaluate('Boolean(document.querySelector(".review-action-menu"))'),false);
    assert.equal(await cdp.evaluate('document.activeElement.dataset.whyId'),'grow');
  });
  await runTest(width+'px: a delayed language action response preserves a click on the explanation',async()=>{
    await resetFixture(width);
    await cdp.evaluate('window.__deferReviewActions=true');
    await clickMore('grow');
    const point=await cdp.evaluate('(()=>{const r=document.querySelector(".review-action-why").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()');
    await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
    await cdp.evaluate('(()=>{window.__deferReviewActions=false;const {editId}=window.__messages.find(m=>m.type==="reviewActions");window.dispatchEvent(new MessageEvent("message",{data:{type:"reviewActionsResult",editId,reviewActions:[]}}));})()');
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});
    await settle();
    assert.equal(await cdp.evaluate('document.querySelector(".explanation-copy")?.textContent'),fixture.files[0].hunks[0].explanation);
    await cdp.evaluate('document.querySelector(".why-close").click()');
  });
  for (const unified of [false,true]) {
    await runTest(width+'px '+(unified?'unified':'split')+': closed changes retain read-only explanations beside Undo',async()=>{
      await resetFixture(width);
      if ((await unifiedSnapshot()).unified!==unified) await toggleLayout();
      const next=structuredClone(fixture),file=next.files[0],prefix='Original context.\n'.repeat(70);
      next.closed=true;
      file.before=prefix+file.before;
      file.currentText=file.before;
      if (unified) file.issue='The original changed after review.';
      file.hunks[1].explanation=' \n ';
      for (const hunk of file.hunks) {
        hunk.start+=prefix.length;hunk.end+=prefix.length;hunk.oldStart+=70;hunk.newStart+=70;
        hunk.decision=hunk.id==='grow'?'accepted':'ignored';
      }
      await cdp.evaluate('window.__setReview('+JSON.stringify(next)+');window.__messages=[]');await settle();
      assert.deepEqual(await cdp.evaluate('[...document.querySelectorAll("[data-why-id]")].map(n=>n.dataset.whyId)'),['grow','insert']);
      const fits=selector=>cdp.evaluate('(()=>{const r=document.querySelector('+JSON.stringify(selector)+').getBoundingClientRect();return r.x>=0&&r.y>=0&&r.right<=innerWidth+1&&r.bottom<=innerHeight+1;})()');
      for (const id of ['grow','insert']) {
        await clickMore(id);
        const top=await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop');
        assert.ok(top>0);
        assert.deepEqual(await cdp.evaluate('[...document.querySelectorAll(".review-action-menu [role=menuitem]")].map(n=>n.textContent)'),['Show change explanation']);
        assert.ok(await fits('.review-action-menu'));
        assert.equal(await cdp.evaluate('document.activeElement.classList.contains("review-action-why")'),true);
        await cdp.evaluate('document.activeElement.click()');await settle();
        assert.ok(await fits('.why-popover'));
        assert.equal(await cdp.evaluate('document.querySelector(".explanation-copy").textContent'),file.hunks.find(h=>h.id===id).explanation);
        assert.equal(await cdp.evaluate('document.querySelectorAll(".why-popover img, .review-action-menu").length+window.__xss'),0);
        assert.equal(await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop'),top);
        await cdp.evaluate('window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');await settle();
        assert.equal(await cdp.evaluate('document.activeElement.dataset.whyId'),id);
      }
      await clickMore('grow');
      await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop=0');await settle();
      assert.equal(await cdp.evaluate('document.querySelectorAll(".review-action-menu, [data-why-id][aria-expanded=true]").length'),0);
      assert.deepEqual(await cdp.evaluate('window.__messages.filter(m=>["reviewActions","decide","undo","acceptThrough","transformDraft"].includes(m.type))'),[]);
      if (unified) await toggleLayout();
    });
  }
  await runTest(width+'px: actions transform only the draft, retain Accept, and support local Undo',async()=>{
    await resetFixture(width);await clickMore('grow');
    const before=await cdp.evaluate('JSON.stringify(window.__review)');
    await cdp.evaluate('document.querySelector("[data-review-action=comment]").click()');await settle();
    const sent=await cdp.evaluate("window.__messages.filter(m=>m.type==='transformDraft').at(-1)");
    assert.equal(sent.action,'comment');assert.equal(sent.revision,fixture.revision);
    const hunk=fixture.files[0].hunks[0];
    const draft=applyReviewAction({path:fixture.files[0].path,before:hunk.before.replace(/\n$/,''),after:sent.draft,prefix:fixture.files[0].before.slice(0,hunk.start),hasOriginal:true,hasProposed:hunk.newLines>0},'comment');
    assert.ok(draft.endsWith('\n'+sent.draft),'The active proposal remains unchanged after the preserved original');
    await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify({type:'transformResult',editId:sent.editId,draft})+'}))');await settle();
    assert.equal((await editSnapshot()).draft,draft);assert.deepEqual((await editSnapshot()).buttons.sort(),['Accept','Ignore','⋯']);
    assert.equal(await cdp.evaluate('JSON.stringify(window.__review)'),before);
    assert.equal(await cdp.evaluate("window.__messages.filter(m=>['editPending','editAndAccept','decide'].includes(m.type)).length"),0);
    await editorKey('z',{ctrlKey:true});assert.equal((await editSnapshot()).draft,sent.draft);
    await clickMore('grow');const capabilities=await cdp.evaluate("window.__messages.filter(m=>m.type==='reviewActions').at(-1)");assert.equal(capabilities.draft,sent.draft);
    assert.equal(await cdp.evaluate('document.querySelector(".review-menu-setup")'),null);
    await cdp.evaluate('window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');await editorKey('Escape');await resetFixture(width);
  });
  await runTest(width+'px: original preservation is unavailable for insertions and keeps deleted lines as comments',async()=>{
    await resetFixture(width);await clickMore('insert');
    const unavailable=await cdp.evaluate('(() => {const control=document.querySelector("[data-review-action=comment]");return {disabled:control.disabled,reason:control.querySelector(".review-menu-reason")?.textContent};})()');
    assert.equal(unavailable.disabled,true);assert.match(unavailable.reason,/original/i);
    await cdp.evaluate('document.querySelector("[data-review-action=comment]").click()');await settle();
    assert.equal(await cdp.evaluate('window.__messages.filter(m=>m.type==="transformDraft").length'),0);
    await cdp.evaluate('window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');await clickMore('delete');
    assert.equal(await cdp.evaluate('document.querySelector("[data-review-action=comment]").disabled'),false);
    const original=await originalProjection();
    await cdp.evaluate('document.querySelector("[data-review-action=comment]").click()');await settle();
    const sent=await cdp.evaluate('window.__messages.filter(m=>m.type==="transformDraft").at(-1)'),hunk=fixture.files[0].hunks.find(h=>h.id==='delete');
    const draft=applyReviewAction({path:fixture.files[0].path,before:hunk.before.replace(/\n$/,''),after:sent.draft,prefix:fixture.files[0].before.slice(0,hunk.start),hasOriginal:true,hasProposed:hunk.newLines>0},'comment');
    assert.equal(draft,'% Remove first.\n% Remove second.\n% Remove third.');
    await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify({type:'transformResult',editId:sent.editId,draft})+'}))');await settle();
    assert.equal((await editSnapshot()).draft,draft);assert.equal(await originalProjection(),original,'Preservation only edits the pending draft');
    await editorKey('Escape');await resetFixture(width);
  });
  await runTest(width+'px: failed transforms keep draft and stale responses cannot overwrite it',async()=>{
    await resetFixture(width);await clickMore('grow');await cdp.evaluate('document.querySelector("[data-review-action=comment]").click()');await settle();
    const sent=await cdp.evaluate("window.__messages.filter(m=>m.type==='transformDraft').at(-1)");
    await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify({type:'transformResult',editId:'stale',draft:'wrong'})+'}))');await settle();
    assert.equal((await editSnapshot()).draft,sent.draft);
    await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify({type:'transformResult',editId:sent.editId,error:'Cannot transform this syntax.'})+'}))');await settle();
    assert.equal((await editSnapshot()).draft,sent.draft);assert.equal(await cdp.evaluate('document.querySelector(".pending-editor-error").textContent'),'Cannot transform this syntax.');
    await editorKey('Escape');await resetFixture(width);
  });
}


function quickFixture(positions = [5,45,90,130], lineCount = 150) {
  const filePath='examples/quick-review.tex';
  const lines=Array.from({length:lineCount},(_,index)=>'Context line '+String(index+1).padStart(3,'0')+'.');
  for(const line of positions)lines[line-1]='Original item '+line+'.';
  const baseline=lines.join('\n')+'\n';
  const request=parseRequestDocument(JSON.stringify({path:filePath,request:positions.map(line=>({
    line,before:'Original',after:'Revised',reason:'Explain the change at line '+line+'.',status:'pending'}))}));
  const review=resolveRequest(request,baseline,baseline);
  return {...structuredClone(fixture),revision:'quick-fixture',requestName:'quick-review.tex.rr',
    files:[{path:filePath,before:baseline,hunks:review.hunks.map((hunk,index)=>({...hunk,decision:'pending',
      explanation:request.request[index].reason,inlineChanges:computeInlineChanges(hunk,40,filePath)}))}]};
}
async function resetQuick(width,unified=false) {
  await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:{type:"toggleQuickReview",enabled:false}}));window.__deferDecisions=false;window.__deferQuickAck=false');
  await resetFixture(width);if((await unifiedSnapshot()).unified!==unified)await toggleLayout();
  const next=quickFixture();
  await cdp.evaluate('window.__messages=[];window.__setReview('+JSON.stringify(next)+');document.querySelector("[data-scroll-area]").scrollTop=0');
  await settle();return next;
}
async function quickSnapshot() {
  return cdp.evaluate(`(() => {
    const rect=node=>{if(!node)return null;const r=node.getBoundingClientRect();return{x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height};};
    const toggle=document.querySelector('.quick-review-toggle'),selected=[...document.querySelectorAll('.quick-review-selected')];
    const scroll=document.querySelector('[data-scroll-area]'),bulk=[...document.querySelectorAll('.file-actions > button')];
    return {enabled:toggle?.getAttribute('aria-pressed')==='true',disabled:toggle?.disabled,
      selected:selected.map(node=>({id:node.dataset.hunk,decision:node.dataset.quickDecision,key:node.dataset.focusKey,rect:rect(node)})),
      focused:{id:document.activeElement.dataset.hunk,decision:document.activeElement.dataset.quickDecision,key:document.activeElement.dataset.focusKey},
      colors:toggle?{text:getComputedStyle(toggle).color,background:getComputedStyle(toggle).backgroundColor,icon:getComputedStyle(toggle.querySelector('svg')).color,fill:getComputedStyle(toggle.querySelector('svg')).fill,border:getComputedStyle(toggle).borderTopColor}:null,
      toggle:rect(toggle),clean:rect(document.querySelector('.clean-request')),bulk:bulk.map(rect),badges:[...document.querySelectorAll('.summary .badge')].map(rect),
      row:rect(document.querySelector('.summary-row')),rowGap:parseFloat(getComputedStyle(document.querySelector('.summary-row')).rowGap)||0,
      counterPane:rect(document.querySelector('.summary').closest('.pane-banner')),
      left:rect(document.querySelector('.pane-banner.left')),right:rect(document.querySelector('.pane-banner.right')),
      scroll:{top:scroll.scrollTop,total:scroll.scrollHeight,rect:rect(scroll)},menu:Boolean(document.querySelector('.review-action-menu')),why:Boolean(document.querySelector('.why-popover')),
      decisions:window.__messages.filter(message=>message.type==='decide'),modeMessages:window.__messages.filter(message=>message.type==='quickReviewState')};
  })()`);
}
async function quickToggle(enabled) {
  if(enabled===undefined)await cdp.evaluate('document.querySelector(".quick-review-toggle").click()');
  else await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify({type:'toggleQuickReview',enabled})+'}))');
  await settle();
}
async function quickKey(key,modifiers=0) {
  const keyCode={ArrowLeft:37,ArrowRight:39,Tab:9,Escape:27,Enter:13,Space:32,z:90}[key];
  const event={key:key==='Space'?' ':key,code:key==='z'?'KeyZ':key,windowsVirtualKeyCode:keyCode,nativeVirtualKeyCode:keyCode,modifiers};
  await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',...event,...(key==='Enter'?{text:'\r'}:key==='Space'?{text:' '}:{} )});
  await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',...event});await settle();
}
async function quickAck(message,success=true,error) {
  const response={type:'quickDecisionResult',quickDecisionId:message.quickDecisionId,filePath:message.filePath,hunkId:message.hunkId,decision:message.decision,success,...(error?{error}:{})};
  await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify(response)+'}))');await settle();
}
async function quickResolve(message) {
  await cdp.evaluate('(()=>{const next=structuredClone(window.__review),file=next.files.find(file=>file.path==='+JSON.stringify(message.filePath)+');file.hunks.find(hunk=>hunk.id==='+JSON.stringify(message.hunkId)+').decision='+JSON.stringify(message.decision)+';next.revision+="-decided";next.closed=file.hunks.every(hunk=>hunk.decision!=="pending");window.__setReview(next);})()');await settle();
}

function openingFixture(filePath = 'examples/open-review.txt') {
  const lines=Array.from({length:230},(_,index)=>'Original source line '+String(index+1).padStart(3,'0')+'.');
  const baseline=lines.join('\n')+'\n';
  const request=parseRequestDocument(JSON.stringify({path:filePath,request:[
    {line:45,before:lines.slice(44,89).join('\n'),after:'First replacement line.\nSecond replacement line.',status:'pending'},
    {line:130,before:'Original',after:'Revised',status:'pending'},
    {line:190,before:'Original',after:'Revised',status:'pending'}
  ]}));
  const review=resolveRequest(request,baseline,baseline);
  return {...structuredClone(fixture),revision:'opening-fixture',requestName:path.basename(filePath) + '.rr',
    files:[{path:filePath,before:baseline,hunks:review.hunks.map(hunk=>({...hunk,decision:'pending',
      inlineChanges:computeInlineChanges(hunk,40,filePath)}))}]};
}
async function freshOpeningFixture(width,unified,stateOverride,messagesBeforeState=[]) {
  await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:850,deviceScaleFactor:1,mobile:false});
  const next=stateOverride || openingFixture();
  const saved={layout:unified?'unified':'sideBySide',viewport:{top:4800},splitRatio:.5};
  await cdp.evaluate('window.addEventListener("pagehide",()=>sessionStorage.setItem("rr-view-state",'+JSON.stringify(JSON.stringify(saved))+'),{once:true})');
  await reloadPreview(next,messagesBeforeState);
  return next;
}
async function revealOpeningChange() {
  await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:{type:"revealFirstChange"}}))');await settle();
}
async function clickOpeningAction(id,action) {
  await cdp.evaluate('(()=>{const key=window.__review.files[0].path+":"+'+JSON.stringify(id)+'+":"+'+JSON.stringify(action)+';const button=[...document.querySelectorAll("[data-focus-key]")].find(node=>node.dataset.focusKey===key);if(!button||button.disabled)throw Error("Expected enabled "+key);button.focus({preventScroll:true});button.click();})()');await settle();
}
async function openingSnapshot() {
  return cdp.evaluate(String.raw`(() => {
    const scroll=document.querySelector('[data-scroll-area]'),block=scroll?.querySelector('.hunk-pending');
    const first=block?.querySelector('.diff-row'),view=scroll?.getBoundingClientRect();
    return {top:scroll?.scrollTop,id:block?.dataset.overviewHunk,
      firstOffset:first?.getBoundingClientRect().top-view?.top,
      firstRemoved:Boolean(first?.querySelector('.removed')),
      selected:[...document.querySelectorAll('.quick-review-selected')].map(node=>({id:node.dataset.hunk,decision:node.dataset.quickDecision})),
      focused:document.activeElement?.dataset.focusKey,
      decisions:window.__messages.filter(message=>['decide','decideFile','undo'].includes(message.type))};
  })()`);
}
async function assertOpeningChange(id,unified) {
  const view=await openingSnapshot();
  assert.equal(view.id,id);
  assert.ok(view.top>500,'Skip the long unchanged introduction');
  assert.ok(Math.abs(view.firstOffset-8)<1.1,'The first changed row starts just below the viewport top');
  if(unified)assert.equal(view.firstRemoved,true,'A unified replacement begins with removed text, not its Accept row');
  return view;
}
async function runOpenNavigationTests(width) {
  for (const unified of [true,false]) {
    await runTest(width+'px '+(unified?'unified':'split')+': PDF links reveal the exact change, including retained decisions',async()=>{
      const data=openingFixture('examples/manuscript.tex'), hunks=data.files[0].hunks;
      hunks[2].decision='ignored';
      const reveal=id=>({type:'revealFirstChange',hunkId:id});
      const send=async id=>{
        await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify(reveal(id))+'}))');
        await settle();
      };
      const offset=id=>cdp.evaluate('('+function(id){
        const scroll=document.querySelector('[data-scroll-area]');
        const node=[...scroll.querySelectorAll('[data-overview-hunk]')].find(item=>item.dataset.overviewHunk===id);
        return node.getBoundingClientRect().top-scroll.getBoundingClientRect().top;
      }.toString()+')('+JSON.stringify(id)+')');
      await freshOpeningFixture(width,unified,data,[reveal(hunks[1].id)]);
      assert.ok(Math.abs(await offset(hunks[1].id)-8)<1.1);
      await send(hunks[2].id);
      assert.ok(Math.abs(await offset(hunks[2].id)-8)<1.1);
      await send('no-such-id');
      assert.ok(Math.abs(await offset(hunks[2].id)-8)<1.1,'A stale PDF link must never jump to another change');
      assert.match(await cdp.evaluate('document.querySelector(".notice-error")?.textContent'),/no longer in the request/);
      assert.deepEqual((await openingSnapshot()).decisions,[]);
      await revealOpeningChange();await assertOpeningChange(hunks[0].id,unified);
    });
  }
  await runTest(width + 'px unified: returning from the PDF button restores text wrapping, the scrollbar and the reading position', async () => {
    const state = await freshOpeningFixture(width, true, openingFixture('examples/manuscript.tex'));
    const file = state.files[0];
    await clickOriginalLine(file.hunks[1].id, true);
    assert.deepEqual(await cdp.evaluate('window.__messages.filter(message => message.type === "openTargetPdf")'),
      [{type:'openTargetPdf', filePath:file.path, hunkId:file.hunks[1].id, revision:state.revision}]);
    const before = await viewportSnapshot();
    const geometry = () => cdp.evaluate(`(() => {
      const scroll = document.querySelector('[data-scroll-area]');
      const code = scroll.querySelector('.context.right .code-source').getBoundingClientRect();
      const rail = document.querySelector('.change-scrollbar').getBoundingClientRect();
      const view = scroll.getBoundingClientRect();
      return {codeWidth: code.width, lineHeight: code.height, railHeight: rail.height,
        viewportHeight: view.height, railTop: rail.top, viewTop: view.top};
    })()`);
    const original = await geometry();
    await cdp.evaluate(`(() => {
      const scroll = document.querySelector('[data-scroll-area]');
      const pane = scroll.closest('.comparison-body') || scroll;
      pane.style.width = '350px';
      pane.style.flex = '0 0 32px';
      window.__setReview(window.__review);
    })()`);
    await settle();
    const small = await geometry();
    assert.ok(small.codeWidth > 0 && small.codeWidth < original.codeWidth && small.viewportHeight <= 33,
      'The intermediate pane has a narrow code column and a short but nonzero viewport: ' + JSON.stringify(small));
    await cdp.evaluate(`(() => {
      const scroll = document.querySelector('[data-scroll-area]');
      const pane = scroll.closest('.comparison-body') || scroll;
      pane.style.removeProperty('width');
      pane.style.removeProperty('flex');
      window.dispatchEvent(new MessageEvent('message', {data:{type:'previewVisible'}}));
    })()`);
    await settle();
    const returned = await geometry();
    assert.ok(Math.abs(returned.codeWidth - original.codeWidth) < 1, 'Returning should restore the available source width: ' + JSON.stringify({original, returned}));
    assert.ok(Math.abs(returned.lineHeight - original.lineHeight) < 1, 'Text should wrap in the full code column again');
    assert.ok(Math.abs(returned.railHeight - returned.viewportHeight) < 1 && Math.abs(returned.railTop - returned.viewTop) < 1,
      'The scrollbar should cover the restored comparison: ' + JSON.stringify(returned));
    await assertViewportPreserved(before);
    assert.deepEqual((await openingSnapshot()).decisions, [], 'Returning from the PDF does not decide any changes');
    assert.equal(await cdp.evaluate('window.__messages.filter(message => message.type === "ready").length'), 1,
      'The original preview stays open rather than being re-created from the request');
    return {original, small, returned};
  });
  for(const unified of [false,true]) {
    const label=width+'px '+(unified?'unified':'side-by-side')+' opening';

    await runTest(label + ': returning from the TeX tab preserves the visible row across a hidden refresh', async () => {
      const next = openingFixture('examples/manuscript.tex');
      await freshOpeningFixture(width, unified, next);
      await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop = 3900');
      await settle();
      const before = await viewportSnapshot();
      assert.ok(before.key && before.top > 3000);
      next.files[0].hunks[0].decision = 'accepted'; // Shortens the document above the reading position.
      await cdp.evaluate('document.getElementById("app").style.display = "none"');
      await settle();
      await cdp.evaluate('window.__setReview(' + JSON.stringify(next) + ')');
      await cdp.evaluate('document.getElementById("app").style.display = ""');
      await settle();
      await assertViewportPreserved(before);
      const endpoints = await cdp.evaluate(`(() => {
        const scroll = document.querySelector('[data-scroll-area]');
        return ['Original source line 001.', 'Original source line 230.'].map((text, index) => {
          scroll.scrollTop = index === 0 ? 0 : scroll.scrollHeight;
          const view = scroll.getBoundingClientRect();
          return [...scroll.querySelectorAll('.code-text')].some(node => {
            if (node.textContent !== text) return false;
            const rect = node.getBoundingClientRect();
            return rect.width > 24 && rect.bottom > view.top && rect.top < view.bottom;
          });
        });
      })()`);
      assert.deepEqual(endpoints, [true, true], 'The first and last source lines are readable by scrolling');
    });
    await runTest(label + ': a first change that becomes ready while hidden is revealed when the tab returns', async () => {
      const next = openingFixture('examples/manuscript.tex');
      await freshOpeningFixture(width, unified, {...next, busy: true});
      await cdp.evaluate('document.getElementById("app").style.display = "none"');
      await settle();
      await cdp.evaluate('window.__setReview(' + JSON.stringify(next) + ')');
      await cdp.evaluate('document.getElementById("app").style.display = ""');
      await settle();
      await assertOpeningChange(next.files[0].hunks[0].id, unified);
    });
    await runTest(label+': initial and reloaded previews reveal the first changed row instead of saved scroll',async()=>{
      const next=await freshOpeningFixture(width,unified),first=next.files[0].hunks[0].id;
      let view=await assertOpeningChange(first,unified);assert.equal(view.selected.length,0);assert.equal(view.decisions.length,0);
      await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop=4000');await settle();
      await reloadPreview(next);view=await assertOpeningChange(first,unified);assert.equal(view.decisions.length,0);
    });
    await runTest(label+': an early reveal waits for a ready, nonbusy comparison',async()=>{
      const next=openingFixture(),first=next.files[0].hunks[0].id;
      await freshOpeningFixture(width,unified,{...next,busy:true},[{type:'revealFirstChange'}]);
      await cdp.evaluate('window.__setReview('+JSON.stringify(next)+')');await settle();
      await assertOpeningChange(first,unified);
    });
    await runTest(label+': Accept, Undo, settings, errors and ordinary state updates preserve the viewport',async()=>{
      const next=await freshOpeningFixture(width,unified),first=next.files[0].hunks[0].id;
      await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop=3900');await settle();
      let before=await viewportSnapshot();await clickOpeningAction(first,'accept');await assertViewportPreserved(before);
      before=await viewportSnapshot();await clickOpeningAction(first,'undo');await assertViewportPreserved(before);
      before=await viewportSnapshot();
      await cdp.evaluate('window.__setReview({...structuredClone(window.__review),unchangedOpacity:45,error:"Temporary review error."})');await settle();await assertViewportPreserved(before);
      await cdp.evaluate('(()=>{const next=structuredClone(window.__review);delete next.error;window.__setReview(next);})()');await settle();await assertViewportPreserved(before);
    });
    await runTest(label+': explicit reopen selects first Accept in Quick Review without hiding the removed rows',async()=>{
      const next=await freshOpeningFixture(width,unified),ids=next.files[0].hunks.map(h=>h.id);
      await cdp.evaluate('[...document.querySelectorAll("[data-overview-hunk]")].find(node=>node.dataset.overviewHunk==='+JSON.stringify(ids[2])+').scrollIntoView({block:"start"})');await settle();
      await quickToggle(true);await quickKey('ArrowRight');assert.equal((await quickSnapshot()).selected[0].id,ids[2]);
      await revealOpeningChange();let view=await assertOpeningChange(ids[0],unified);
      assert.deepEqual(view.selected,[{id:ids[0],decision:'accepted'}]);assert.equal(view.decisions.length,0);
      assert.equal((await quickSnapshot()).focused.id,ids[0]);
      await revealOpeningChange();view=await assertOpeningChange(ids[0],unified);assert.equal(view.decisions.length,0);
      await quickToggle(false);await revealOpeningChange();await quickToggle(true);
      await assertOpeningChange(ids[0],unified);assert.equal((await quickSnapshot()).selected[0].id,ids[0]);
    });
    await runTest(label+': reopening keeps drafts but disarms offscreen editor and decision focus',async()=>{
      let next=await freshOpeningFixture(width,unified),ids=next.files[0].hunks.map(h=>h.id);
      await openEdit(ids[2]);await writeDraft('Retained local draft.');
      await revealOpeningChange();await assertOpeningChange(ids[0],unified);
      assert.equal((await editSnapshot()).draft,'Retained local draft.','Opening navigation retains the unsaved proposal');
      assert.equal(await cdp.evaluate('document.activeElement===document.querySelector("[data-scroll-area]")'),true);
      await editorKey('Enter',{ctrlKey:true});await quickKey('Enter');
      assert.equal(await cdp.evaluate('window.__messages.filter(message=>["decide","undo","editAndAccept","ignoreEdited"].includes(message.type)).length'),0,'A hidden draft cannot be approved by the old shortcut');
      for(const action of ['accept','undo']) {
        next=await freshOpeningFixture(width,unified);ids=next.files[0].hunks.map(h=>h.id);
        if(action==='undo')await clickOpeningAction(ids[2],'accept');
        await cdp.evaluate('(()=>{const key=window.__review.files[0].path+":"+'+JSON.stringify(ids[2])+'+":"+'+JSON.stringify(action)+';const button=[...document.querySelectorAll("[data-focus-key]")].find(node=>node.dataset.focusKey===key);button.scrollIntoView({block:"nearest"});button.focus({preventScroll:true});})()');await settle();
        const count=(await openingSnapshot()).decisions.length;
        await revealOpeningChange();await assertOpeningChange(ids[0],unified);
        assert.equal(await cdp.evaluate('document.activeElement===document.querySelector("[data-scroll-area]")'),true);
        await quickKey('Enter');assert.equal((await openingSnapshot()).decisions.length,count,'Enter cannot trigger the previous '+action+' button');
      }
    });
    await runTest(label+': reopening during a quick decision waits for both result and state',async()=>{
      const next=await freshOpeningFixture(width,unified),ids=next.files[0].hunks.map(h=>h.id);
      await cdp.evaluate('[...document.querySelectorAll("[data-overview-hunk]")].find(node=>node.dataset.overviewHunk==='+JSON.stringify(ids[1])+').scrollIntoView({block:"start"})');await settle();
      await quickToggle(true);await cdp.evaluate('window.__deferDecisions=true;window.__deferQuickAck=true');await quickKey('Tab');
      const message=(await quickSnapshot()).decisions.at(-1);assert.equal(message.hunkId,ids[1]);
      const before=await viewportSnapshot();await revealOpeningChange();await assertViewportPreserved(before);
      await quickResolve(message);await assertViewportPreserved(before);
      await quickAck(message);const view=await assertOpeningChange(ids[0],unified);
      assert.deepEqual(view.selected,[{id:ids[0],decision:'accepted'}]);assert.equal(view.decisions.length,1);
      const last=openingFixture();last.files[0].hunks.slice(0,2).forEach(h=>h.decision='ignored');
      await freshOpeningFixture(width,unified,last);await quickToggle(true);
      await cdp.evaluate('window.__deferDecisions=true;window.__deferQuickAck=true');await quickKey('Tab');
      const finalMessage=(await quickSnapshot()).decisions.at(-1),finalBefore=await viewportSnapshot();
      await revealOpeningChange();await quickResolve(finalMessage);await assertViewportPreserved(finalBefore);
      await quickAck(finalMessage);assert.equal((await openingSnapshot()).top,0,'A final decision also waits for its acknowledgement before reopening at the top');
    });
    await runTest(label+': a reopen after acknowledgement waits only for the remaining state',async()=>{
      const next=await freshOpeningFixture(width,unified),ids=next.files[0].hunks.map(h=>h.id);
      await cdp.evaluate('[...document.querySelectorAll("[data-overview-hunk]")].find(node=>node.dataset.overviewHunk==='+JSON.stringify(ids[1])+').scrollIntoView({block:"start"})');await settle();
      await quickToggle(true);await cdp.evaluate('window.__deferDecisions=true;window.__deferQuickAck=true');await quickKey('Tab');
      const message=(await quickSnapshot()).decisions.at(-1);assert.equal(message.hunkId,ids[1]);
      await quickAck(message);
      const before=await viewportSnapshot();await revealOpeningChange();await assertViewportPreserved(before);
      await quickResolve(message);const view=await assertOpeningChange(ids[0],unified);
      assert.deepEqual(view.selected,[{id:ids[0],decision:'accepted'}]);assert.equal(view.decisions.length,1);
    });
    await runTest(label+': resolved changes are skipped and completed requests open at the top',async()=>{
      const next=openingFixture(),ids=next.files[0].hunks.map(h=>h.id);next.files[0].hunks[0].decision='accepted';
      await freshOpeningFixture(width,unified,next);await assertOpeningChange(ids[1],unified);
      const closed=structuredClone(next);closed.files[0].hunks.forEach(h=>h.decision='ignored');closed.closed=true;closed.files[0].currentText=closed.files[0].before;
      await freshOpeningFixture(width,unified,closed);assert.equal((await openingSnapshot()).top,0);
      await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop=2000');await settle();
      await revealOpeningChange();assert.equal((await openingSnapshot()).top,0);assert.equal((await openingSnapshot()).decisions.length,0);
    });
  }
  await quickToggle(false);await resetFixture(width);if((await unifiedSnapshot()).unified)await toggleLayout();
}

async function runRetainedLayoutTests(width) {
  const injected = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {source: `
    const NativeObserver = window.ResizeObserver;
    window.ResizeObserver = class extends NativeObserver {
      constructor(callback) { super((...args) => { if (!window.__suppressLayoutSignals) callback(...args); }); }
    };
  `});
  try {
    for (const unified of [false, true]) for (const intermediate of ['hidden', 'small']) {
      await runTest(width+'px '+(unified?'unified':'side-by-side')+': retained preview recovers after an early '+intermediate+' notification without another resize event', async () => {
        await freshOpeningFixture(width, unified, openingFixture('examples/manuscript.tex'));
        await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop=3900'); await settle();
        const before = await viewportSnapshot();
        const geometry = () => cdp.evaluate(`(() => {
          const scroll=document.querySelector('[data-scroll-area]'),rail=document.querySelector('.change-scrollbar'),thumb=rail.querySelector('.change-scrollbar-thumb');
          const code=scroll.querySelector('.right.context .code-source');
          return {code:code.getBoundingClientRect().width,rail:rail.clientHeight,thumb:thumb.getBoundingClientRect().height,total:scroll.scrollHeight,height:scroll.clientHeight,markers:[...rail.querySelectorAll('.change-scrollbar-marker')].map(node=>({top:parseFloat(node.style.top),height:parseFloat(node.style.height)}))};
        })()`);
        const initial = await geometry();
        await cdp.evaluate(`(() => {
          window.__suppressLayoutSignals=true;
          window.dispatchEvent(new MessageEvent('message',{data:{type:'previewHidden'}}));
          const pane=document.querySelector('.comparison-body');
          pane.style.width='350px';pane.style.flex='0 0 32px';
          ${intermediate === 'hidden' ? "document.getElementById('app').style.display='none';window.__setReview(window.__review);" : ''}
          window.dispatchEvent(new MessageEvent('message',{data:{type:'previewVisible'}}));
        })()`);
        await delay(120); // The host notification precedes the actual retained-webview size.
        await cdp.evaluate(`(() => {const pane=document.querySelector('.comparison-body');pane.style.removeProperty('width');pane.style.removeProperty('flex');document.getElementById('app').style.display='';})()`);
        await delay(700); await settle();
        const restored=await geometry();
        assert.ok(Math.abs(restored.code-initial.code)<1, 'Full source width is restored without another host/resize event: '+JSON.stringify({initial,restored}));
        assert.ok(Math.abs(restored.total-initial.total)<2, 'All document rows return to their original wrapping');
        assert.ok(Math.abs(restored.thumb-initial.thumb)<1, 'Thumb uses the restored viewport, not a hidden or temporary size');
        assert.deepEqual(restored.markers,initial.markers, 'Minimap markers are remeasured after resuming');
        await assertViewportPreserved(before);
        await cdp.evaluate('window.__suppressLayoutSignals=false');
      });
    }
  } finally {
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument',{identifier:injected.identifier});
    await cdp.evaluate('window.__suppressLayoutSignals=false');
  }
}

async function assertFullWidthTargets(markers, pending) {
  const [red,green] = pending.map(m=>m.rect);
  assert.equal(red.right,green.x);
  assert.equal(red.width,green.width);
  let previousY = -Infinity;
  for (const {id,rect} of markers) {
    assert.equal(rect.x,red.x);
    assert.equal(rect.width,red.width+green.width,'A resolved marker fills both scrollbar channels');
    const y = rect.y + rect.height/2;
    assert.ok(y >= previousY + 1,'Each neighboring change has a distinct vertical click target');
    previousY = y;
    for (const slot of [red,green]) {
      const x = slot.x + slot.width/2;
      assert.equal(await cdp.evaluate('document.elementFromPoint('+x+','+y+')?.dataset.overviewTarget'),id,
        'Both halves of the resolved band must target '+id);
    }
  }
}
async function runCoveredOverviewTests(width) {
  for (const unified of [false,true]) {
    await resetFixture(width); if ((await unifiedSnapshot()).unified!==unified) await toggleLayout();
    await runTest(width+'px '+(unified?'unified':'side-by-side')+': Accept and Ignore markers remain visible and clickable over the scrollbar thumb', async () => {
      await cdp.evaluate('document.documentElement.style.setProperty("--vscode-scrollbarSlider-background","#222222");document.documentElement.style.setProperty("--vscode-scrollbarSlider-hoverBackground","#333333")');
      const pending=(await overviewSnapshot()).markers.filter(node=>node.id==='grow');
      assert.deepEqual(pending.map(node=>node.kind),['removed','added']);
      assert.equal(pending[0].rect.width,pending[1].rect.width);
      const fullWidth=pending[0].rect.width+pending[1].rect.width;
      for (const [decision,kind] of [['accept','added'],['ignore','removed']]) {
        await clickDecision('grow',decision);
        await cdp.evaluate(`(() => {const scroll=document.querySelector('[data-scroll-area]'),block=document.querySelector('[data-overview-hunk="grow"]');scroll.scrollTop+=block.getBoundingClientRect().top-scroll.getBoundingClientRect().top-scroll.clientHeight/2;})()`); await settle();
        const snap=await overviewSnapshot(), markers=snap.markers.filter(node=>node.id==='grow');
        assert.deepEqual(markers.map(node=>node.kind),[kind]);
        const marker=markers[0], y=Math.max(marker.rect.y,snap.thumb.y)+1;
        assert.equal(marker.rect.x,pending[0].rect.x,'The completed band starts at the left edge');
        assert.equal(marker.rect.width,fullWidth,'The completed color fills the entire rail');
        assert.ok(y<Math.min(marker.rect.bottom,snap.thumb.bottom),'The resolved marker overlaps the thumb');
        const point={x:marker.rect.x+marker.rect.width/2,y};
        assert.equal(await cdp.evaluate('document.elementFromPoint('+point.x+','+point.y+').dataset.overviewTarget'),'grow','The marker must paint above even an opaque thumb');
        await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
        await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point}); await settle();
        const offset=await cdp.evaluate('document.querySelector("[data-overview-hunk=grow]").getBoundingClientRect().top-document.querySelector("[data-scroll-area]").getBoundingClientRect().top');
        assert.ok(Math.abs(offset-40)<1.1,'A covered marker still jumps to its reviewed change');
        await clickUndo('grow');
        const undone=(await overviewSnapshot()).markers.filter(node=>node.id==='grow');
        assert.deepEqual(undone.map(node=>node.kind),['removed','added']);
        assert.deepEqual(undone.map(node=>({x:node.rect.x,width:node.rect.width})),pending.map(node=>({x:node.rect.x,width:node.rect.width})), 'Undo restores the two half-width channels');
      }
      await cdp.evaluate('document.documentElement.style.removeProperty("--vscode-scrollbarSlider-background");document.documentElement.style.removeProperty("--vscode-scrollbarSlider-hoverBackground")');
    });
    await runTest(width+'px '+(unified?'unified':'side-by-side')+': two Accepts and a nearby Ignore stay full width alongside a pending replacement', async () => {
      const dense = quickFixture([500,501,502,503],1000);
      const ids = dense.files[0].hunks.map(h=>h.id);
      await cdp.evaluate('window.__setReview('+JSON.stringify(dense)+')');await settle();
      for (const [index,action] of ['accept','accept','ignore'].entries()) await clickOpeningAction(ids[index],action);
      const {markers}=await overviewSnapshot();
      assert.deepEqual(markers.map(m=>[m.id,m.kind]),[
        [ids[0],'added'],[ids[1],'added'],[ids[2],'removed'],[ids[3],'removed'],[ids[3],'added']
      ]);
      const resolved=markers.slice(0,3),pending=markers.slice(3);
      assert.equal(pending[0].rect.y,pending[1].rect.y,'Both pending colors occupy the same row');
      await assertFullWidthTargets(resolved,pending);
      for (const {id,rect} of markers) {
        const point={x:rect.x+rect.width/2,y:rect.y+rect.height/2};
        await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
        await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});await settle();
        const offset=await cdp.evaluate('document.querySelector('+JSON.stringify('[data-overview-hunk="'+id+'"]')+').getBoundingClientRect().top-document.querySelector("[data-scroll-area]").getBoundingClientRect().top');
        assert.ok(Math.abs(offset-40)<1.1,'The marker locates its own change '+id);
      }
      assert.deepEqual(await cdp.evaluate('window.__review.files[0].hunks.map(h=>h.decision)'),['accepted','accepted','ignored','pending']);
    });
    await runTest(width+'px '+(unified?'unified':'side-by-side')+': a long run of decisions stays aligned with its source section', async () => {
      const dense = quickFixture(Array.from({length:120}, (_,i)=>150+i), 550);
      dense.files[0].hunks.forEach((h,i)=>h.decision=i%2?'accepted':'ignored');
      await cdp.evaluate('window.__setReview('+JSON.stringify(dense)+')');await settle();
      const offsets = await cdp.evaluate(`(() => {
        const scroll=document.querySelector('[data-scroll-area]'),rail=document.querySelector('.change-scrollbar');
        const top=scroll.getBoundingClientRect().top-scroll.scrollTop;
        const ratio=rail.clientHeight/scroll.scrollHeight;
        const blocks=Array.from(scroll.querySelectorAll('[data-overview-hunk]'));
        return Array.from(rail.querySelectorAll('.change-scrollbar-marker'),(m,i)=>
          parseFloat(m.style.top)-(blocks[i].getBoundingClientRect().top-top)*ratio);
      })()`);
      assert.equal(offsets.length,120);
      assert.ok(offsets.every(offset=>Math.abs(offset)<4.6),'Markers stay within a marker height plus pixel rounding of the matching rows');
    });
    await runTest(width+'px '+(unified?'unified':'side-by-side')+': Accept all keeps adjacent ignored and accepted markers separately clickable', async () => {
      const dense = quickFixture([220,221,222,500,501,999,1000], 1000);
      const hunks = dense.files[0].hunks;
      for (const i of [0,1,6]) hunks[i].decision = 'ignored';
      await cdp.evaluate('window.__setReview('+JSON.stringify(dense)+')');
      await settle();
      const pending = (await overviewSnapshot()).markers.filter(marker => marker.id === hunks[2].id);
      const half = pending[0].rect.width;
      await clickReviewSurface('[data-focus-key$=":acceptFile"]');
      await clickReviewSurface('[data-focus-key="scope:pending"]');
      await cdp.evaluate('window.__setReview({...window.__review,closed:true})');
      await settle();
      const {markers} = await overviewSnapshot();
      assert.deepEqual(markers.map(m => m.kind), ['removed','removed','added','added','added','added','removed']);
      assert.deepEqual(markers.map(m=>m.id),hunks.map(h=>h.id));
      // Includes both color orders and two changes at the bottom edge of the rail.
      await assertFullWidthTargets(markers,pending);
      await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:4200,deviceScaleFactor:1,mobile:false});
      await settle();
      assert.ok((await overviewSnapshot()).markers.every(m => m.rect.width === 2*half), 'Separated markers remain full width after resize');
      await resetFixture(width);
    });
  }
}

function assertHeaderRows(view, requireSingleRow = false, split = false) {
  const first=view.badges[0],actions=[view.toggle,view.clean,...view.bulk];
  assert.ok(Math.abs(first.y-view.row.y)<.7,'The header starts with populated content, without a blank row');
  for(const badge of view.badges) {
    assert.ok(Math.abs(badge.y-first.y)<.7,'All counters share one row');
    assert.ok(Math.abs(badge.height-24)<.7,'Counters retain their 24px height');
    assert.ok(badge.x>=view.counterPane.x-.7&&badge.right<=view.counterPane.right+.7,'Counters remain within their assigned pane');
  }
  for(const action of actions) {
    assert.ok(Math.abs(action.y-view.toggle.y)<.7,'Quick Review, Clean and bulk actions share one row');
    assert.ok(Math.abs(action.height-24)<.7,'Header controls retain their 24px height');
    assert.ok(action.x>=view.row.x-.7&&action.right<=view.row.right+.7,'Header actions stay within the pane');
  }
  assert.ok(view.toggle.right<=view.clean.x+.7 && view.clean.x-view.toggle.right<12,'Clean follows Quick Review');
  assert.ok(view.clean.right<=view.bulk[0].x+.7,'Clean stays left of Pending all');
  if(split) {
    assert.ok(view.toggle.x-view.row.x<=15,'Split-view Quick Review sits at the left edge of the right pane');
    assert.ok(view.counterPane.right<=view.row.x+.7,'Split-view counters occupy the original pane');
  } else assert.ok(view.bulk[0].x-view.clean.right<20,'Unified-view Clean sits immediately left of Pending all');
  const wrapped=Math.abs(first.y-view.toggle.y)>.7;
  if(requireSingleRow)assert.equal(wrapped,false,'Counters and controls use one row when the pane is wide enough');
  if(wrapped)assert.ok(Math.abs(view.toggle.y-first.bottom-view.rowGap)<.7,'A narrow pane wraps directly below its populated counters');
  else assert.ok(view.badges.at(-1).right<=view.toggle.x+.7,'Counters do not overlap Quick Review');
  assert.ok(Math.abs(view.row.bottom-view.bulk[0].bottom)<.7,'The header ends at the controls without unused vertical space');
}

async function runQuickReviewTests(width) {
  for(const unified of [false,true]) {
    const label=width+'px '+(unified?'unified':'side-by-side');
    await runTest(label+': Quick Review sits left of bulk actions without an empty row and defaults off',async()=>{
      await resetQuick(width,unified);const view=await quickSnapshot();
      assert.equal(view.enabled,false);assert.equal(view.disabled,false);assert.equal(view.selected.length,0);assert.equal(view.bulk.length,3);
      assertHeaderRows(view,true,!unified);
      assert.equal(view.colors.border,'rgba(0, 0, 0, 0)','The disabled Quick Review mode has no visible border');
      if(!unified) {assert.ok(Math.abs(view.left.y-view.right.y)<.6);assert.ok(Math.abs(view.left.height-view.right.height)<.6,'Banner heights remain equal');}
      const prevented=await cdp.evaluate('(()=>{const event=new KeyboardEvent("keydown",{key:"Tab",bubbles:true,cancelable:true});document.body.dispatchEvent(event);return event.defaultPrevented;})()');
      assert.equal(prevented,false,'Off mode does not intercept ordinary keys');assert.equal((await quickSnapshot()).decisions.length,0);
      await screenshot('quick-review-'+width+'-'+(unified?'unified':'split')+'-off');
    });
    await runTest(label+': manual selection exits Quick Review before the normal action',async()=>{
      for (const action of ['click','Enter','Space']) {
        const next=await resetQuick(width,unified),id=next.files[0].hunks[0].id;
        await clickReviewSurface('.quick-review-toggle');
        assert.equal((await quickSnapshot()).enabled,true);
        await quickKey('ArrowRight');
        const before=(await quickSnapshot()).scroll.top;
        if(action==='click') await clickReviewSurface('[data-quick-decision="ignored"][data-hunk="'+id+'"]');
        else await quickKey(action);
        const view=await quickSnapshot();
        assert.equal(view.enabled,false);
        assert.equal(view.modeMessages.at(-1).enabled,false);
        assert.deepEqual(view.selected,[]);
        assert.equal(view.decisions.length,1,action+" activates one normal decision");
        assert.equal(view.decisions[0].hunkId,id);
        assert.equal(view.decisions[0].decision,'ignored');
        assert.equal(view.decisions[0].quickDecisionId,undefined,'The normal action has no quick advance');
        assert.equal(view.scroll.top,before);
      }
      await resetQuick(width,unified);
      await clickReviewSurface('.quick-review-toggle');
      await clickReviewSurface('.quick-review-toggle');
      assert.equal((await quickSnapshot()).enabled,false,'Clicking the active toggle does not re-enable it');
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:0,y:0});
    });
    await runTest(label+': either arrow toggles only Accept and Ignore and Tab waits for acknowledged success',async()=>{
      const next=await resetQuick(width,unified),ids=next.files[0].hunks.map(h=>h.id);
      const offColors=(await quickSnapshot()).colors;await quickToggle();let view=await quickSnapshot();
      assert.equal(view.colors.text,offColors.background,'On text uses the off background color');assert.equal(view.colors.background,offColors.text,'On background uses the off text color');assert.equal(view.colors.icon,view.colors.text);assert.equal(offColors.icon,offColors.text);assert.equal(view.colors.fill,view.colors.text,'Enabled bolt is filled');assert.equal(offColors.fill,offColors.text,'Disabled bolt is filled');
      assert.equal(view.enabled,true);assert.equal(view.selected.length,1);assert.equal(view.selected[0].id,ids[0]);assert.equal(view.selected[0].decision,'accepted');
      assert.equal(view.modeMessages.at(-1).enabled,true);
      for(const [key,wanted] of [['ArrowRight','ignored'],['ArrowRight','accepted'],['ArrowLeft','ignored'],['ArrowLeft','accepted']]) {
        await quickKey(key);view=await quickSnapshot();assert.equal(view.selected.length,1);assert.equal(view.selected[0].decision,wanted);
        assert.equal(view.focused.decision,wanted);assert.equal(view.selected[0].id,ids[0]);
      }
      await cdp.evaluate('window.__deferDecisions=true');await quickKey('Tab');view=await quickSnapshot();assert.equal(view.decisions.length,1);
      assert.deepEqual(view.selected,[],'Submitting removes the old Quick Review outline while waiting');
      assert.notEqual(view.focused.id,ids[0],'The old approval button is not left focused');
      const sent=view.decisions[0];assert.equal(sent.hunkId,ids[0]);assert.equal(sent.decision,'accepted');assert.equal(typeof sent.quickDecisionId,'string');
      await quickKey('Tab');await quickKey('ArrowRight');
      await cdp.evaluate('window.dispatchEvent(new KeyboardEvent("keydown",{key:"Tab",repeat:true,bubbles:true,cancelable:true}))');
      assert.equal((await quickSnapshot()).decisions.length,1,'Waiting and held Tab cannot submit twice');
      await quickResolve(sent);view=await quickSnapshot();assert.deepEqual(view.selected,[],'State before acknowledgement has no intermediate selection box');assert.notEqual(view.focused.id,ids[0],'Resolved Undo is never briefly focused');
      await quickKey('Tab');assert.equal((await quickSnapshot()).decisions.length,1,'State alone cannot authorize advancement');
      await quickAck(sent);view=await quickSnapshot();assert.equal(view.selected[0].id,ids[1]);assert.equal(view.selected[0].decision,'accepted');assert.equal(view.focused.id,ids[1]);
      assert.ok(view.selected[0].rect.y>=view.scroll.rect.y-.7&&view.selected[0].rect.bottom<=view.scroll.rect.bottom+.7,'Next controls are visible');
      assert.ok(view.scroll.top<view.scroll.total-view.scroll.rect.height-50,'Advancement does not jump to the bottom');
      assert.ok(Math.abs((view.selected[0].rect.y+view.selected[0].rect.bottom)/2-(view.scroll.rect.y+view.scroll.rect.bottom)/2)<20,'Next single-line change appears near the viewport center');
      await cdp.evaluate('window.dispatchEvent(new KeyboardEvent("keydown",{key:"Tab",repeat:true,bubbles:true,cancelable:true}))');
      assert.equal((await quickSnapshot()).decisions.length,1,'Held Tab cannot approve the newly focused item');
      await quickKey('ArrowRight');await quickKey('Tab');const ignored=(await quickSnapshot()).decisions.at(-1);assert.equal(ignored.decision,'ignored');
      await cdp.evaluate('window.__beforeQuickAck=document.querySelector(".hunk-pending")');
      await quickAck(ignored);assert.notEqual((await quickSnapshot()).selected[0]?.id,ids[2],'Ack alone waits for the state');
      assert.equal(await cdp.evaluate('window.__beforeQuickAck===document.querySelector(".hunk-pending")'),true,'An early acknowledgement does not redraw the old item');
      assert.deepEqual((await quickSnapshot()).selected,[],'Early acknowledgement keeps the intermediate outline hidden');
      await quickResolve(ignored);view=await quickSnapshot();assert.equal(view.selected[0].id,ids[2]);assert.equal(view.selected[0].decision,'accepted','Next item resets to Accept');
      assert.ok(Math.abs((view.selected[0].rect.y+view.selected[0].rect.bottom)/2-(view.scroll.rect.y+view.scroll.rect.bottom)/2)<20,'Ignore also centers the next change');
      const centeredTop=view.scroll.top;await quickKey('ArrowRight');await quickKey('ArrowLeft');
      assert.equal((await quickSnapshot()).scroll.top,centeredTop,'Switching Accept/Ignore preserves the centered viewport');
      await screenshot('quick-review-'+width+'-'+(unified?'unified':'split')+'-on');
    });

    await runTest(label+': advancing reveals the full next multiline block when it fits the viewport',async()=>{
      const next=await resetQuick(width,unified),filePath=next.files[0].path;
      const request=parseRequestDocument(JSON.stringify({path:filePath,request:[
        {line:5,before:'Original item 5.',after:'Revised item 5.',status:'pending'},
        {line:45,before:'Original item 45.',after:'New line one.\nNew line two.\nNew line three.',status:'pending'}
      ]}));
      const review=resolveRequest(request,next.files[0].before,next.files[0].before);
      next.files[0].hunks=review.hunks.map(hunk=>({...hunk,decision:'pending',inlineChanges:computeInlineChanges(hunk,40,filePath)}));
      await cdp.evaluate('window.__setReview('+JSON.stringify(next)+')');await settle();await quickToggle(true);await quickKey('Tab');await settle();
      const view=await quickSnapshot();assert.equal(view.selected[0].id,review.hunks[1].id);
      const block=await cdp.evaluate('(()=>{const node=[...document.querySelectorAll("[data-overview-hunk]")].find(node=>node.dataset.overviewHunk==='+JSON.stringify(review.hunks[1].id)+');const r=node.getBoundingClientRect();return{top:r.top,bottom:r.bottom,height:r.height};})()');
      assert.ok(block.height<view.scroll.rect.height,'The complete next block fits');
      assert.ok(block.top>=view.scroll.rect.y-.7&&block.bottom<=view.scroll.rect.bottom+.7,'All proposed lines, not only the Accept button, must be visible');
      assert.ok(Math.abs((block.top+block.bottom)/2-(view.scroll.rect.y+view.scroll.rect.bottom)/2)<1.1,'The complete multiline block is centered');
    });

    for(const atEnd of [false,true]) await runTest(label+': '+(atEnd?'centering stops at the file end':'an oversized next block centers its proposed action row'),async()=>{
      const next=await resetQuick(width,unified),filePath=next.files[0].path;
      const request=parseRequestDocument(JSON.stringify({path:filePath,request:[
        {line:5,before:'Original item 5.',after:'Revised item 5.',status:'pending'},
        atEnd?{line:150,before:'Context line 150.',after:'Revised final line.',status:'pending'}:
          {line:45,before:'Original item 45.',after:Array.from({length:65},(_,i)=>'Proposed line '+(i+1)+'.').join('\n'),status:'pending'}
      ]}));
      const review=resolveRequest(request,next.files[0].before,next.files[0].before);
      next.files[0].hunks=review.hunks.map(hunk=>({...hunk,decision:'pending',inlineChanges:computeInlineChanges(hunk,40,filePath)}));
      await cdp.evaluate('window.__setReview('+JSON.stringify(next)+')');await settle();await quickToggle(true);await quickKey('Tab');await settle();
      const view=await quickSnapshot(),control=view.selected[0];assert.equal(control.id,review.hunks[1].id);
      assert.ok(control.rect.y>=view.scroll.rect.y-.7&&control.rect.bottom<=view.scroll.rect.bottom+.7,'Next action stays visible');
      if(atEnd) assert.ok(Math.abs(view.scroll.top-(view.scroll.total-view.scroll.rect.height))<1.1,'No extra blank space is added beyond the end');
      else {
        const height=await cdp.evaluate('document.querySelector(".quick-review-selected").closest("[data-overview-hunk]").getBoundingClientRect().height');
        assert.ok(height>view.scroll.rect.height,'This block exceeds the viewport');
        assert.ok(Math.abs((control.rect.y+control.rect.bottom)/2-(view.scroll.rect.y+view.scroll.rect.bottom)/2)<1.1,'The oversized block action row is centered');
      }
    });


    await runTest(label+': Ctrl+Z and Cmd+Z restore only successful quick decisions in reverse order',async()=>{
      const next=await resetQuick(width,unified),ids=next.files[0].hunks.map(h=>h.id);
      const undoIds=()=>cdp.evaluate('window.__messages.filter(m=>m.type==="undo").map(m=>m.hunkId)');
      const decisions=()=>cdp.evaluate('window.__review.files[0].hunks.map(h=>h.decision)');
      await quickToggle(true);
      await quickKey('Tab');
      await quickKey('ArrowRight');
      await quickKey('Tab');
      assert.deepEqual(await decisions(),['accepted','ignored','pending','pending']);

      await quickKey('z',10); // Ctrl+Shift+Z is redo.
      await cdp.evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"z",ctrlKey:true,repeat:true,bubbles:true,cancelable:true}))');
      await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:{type:"busy",busy:true}}))');
      await quickKey('z',2);
      assert.deepEqual(await undoIds(),[]);
      await cdp.evaluate('window.__setReview({...structuredClone(window.__review),busy:false})');
      await settle();

      await cdp.evaluate('window.__deferDecisions=true');
      await quickKey('z',2);
      const undo=await cdp.evaluate('window.__messages.filter(m=>m.type==="undo").at(-1)');
      assert.equal(undo?.hunkId,ids[1]);
      await quickKey('z',2);
      assert.deepEqual(await undoIds(),[ids[1]],'Only one undo may be in flight');
      await quickAck(undo,false,'Temporarily blocked');
      await cdp.evaluate('window.__setReview(structuredClone(window.__review));window.__deferDecisions=false');
      await settle();
      await quickKey('z',2);
      assert.deepEqual(await undoIds(),[ids[1],ids[1]],'An unsuccessful undo may be retried');
      assert.deepEqual(await decisions(),['accepted','pending','pending','pending']);
      assert.equal((await quickSnapshot()).focused.id,ids[1]);
      await quickKey('z',4);
      assert.deepEqual(await undoIds(),[ids[1],ids[1],ids[0]]);
      assert.deepEqual(await decisions(),['pending','pending','pending','pending']);
      assert.equal((await quickSnapshot()).focused.id,ids[0]);
      await quickKey('z',2);
      assert.equal((await undoIds()).length,3,'No further decision remains in the history');
    });
    await runTest(label+': draft undo and leaving Quick Review do not undo a review decision',async()=>{
      const next=await resetQuick(width,unified),ids=next.files[0].hunks.map(h=>h.id);
      await quickToggle(true);
      await quickKey('Tab');
      await openEdit(ids[1]);
      assert.equal((await quickSnapshot()).enabled,false,'Clicking proposed code exits Quick Review');
      const before=(await editSnapshot()).draft;
      await nativeDraftReplace(0,0,'extra ');
      await quickKey('z',2);
      assert.equal((await editSnapshot()).draft,before,'The draft receives text undo');
      await editorKey('Escape');
      await quickToggle(false);
      await quickKey('z',2);
      await quickToggle(true);
      await quickKey('z',2);
      assert.equal(await cdp.evaluate('window.__messages.filter(m=>m.type==="undo").length'),0);
      assert.equal(await cdp.evaluate('window.__review.files[0].hunks[0].decision'),'accepted');
    });
    await runTest(label+': decisions made inside a proposal editor stay available through their ordinary Undo buttons',async()=>{
      await resetQuick(width,unified);
      const lines=['Alpha.','Bravo.','Charlie.'],source=lines.join('\n')+'\n';
      const request={path:'edits.txt',request:lines.map((before,i)=>({line:i+1,before,after:'Proposed '+before,status:'pending'}))};
      const stateFor=revision=>{
        const target=request.request.map(entry=>entry.status==='accepted'?entry.after:entry.before).join('\n')+'\n';
        const review=resolveRequest(request,target,source);
        return {...structuredClone(fixture),revision,requestIdentity:review.identity,
          files:[{...review.file,before:source,hunks:review.hunks.map(h=>({...h,decision:request.request[h.index].status}))}]};
      };
      const show=async state=>{await cdp.evaluate('window.__setReview('+JSON.stringify(state)+')');await settle();};
      const initial=stateFor('edits-1');
      await show(initial);await quickToggle(true);await openEdit(initial.files[0].hunks[0].id);
      const originalDraft=(await editSnapshot()).draft;
      await nativeDraftReplace(0,0,'Changed ');
      await quickKey('z',2);
      assert.equal((await editSnapshot()).draft,originalDraft);
      await nativeDraftReplace(0,0,'Edited ');
      await editorKey('Enter',{ctrlKey:true});
      const accepted=await cdp.evaluate('window.__messages.filter(m=>m.type==="editAndAccept").at(-1)');
      assert.equal(accepted.draft,'Edited '+originalDraft);
      Object.assign(request.request[0],{after:accepted.draft,status:'accepted'});
      const changed=stateFor('edits-2'),[first,second]=changed.files[0].hunks;
      assert.notEqual(first.id,accepted.hunkId);
      assert.notEqual(changed.requestIdentity,initial.requestIdentity);
      await show(changed);await editAck(accepted,{success:true,changed:true,revision:changed.revision});
      assert.equal(await editSnapshot(),null);

      await openEdit(second.id);
      await cdp.evaluate("document.querySelector('[data-focus-key=\"edit:ignore\"]').click()");await settle();
      const ignored=await cdp.evaluate('window.__messages.filter(m=>m.type==="ignoreEdited").at(-1)');
      assert.equal(ignored.hunkId,second.id);
      request.request[1].status='ignored';const reviewed=stateFor('edits-3');
      await editAck(ignored,{success:true,changed:true,revision:reviewed.revision});await show(reviewed);
      await quickKey('z',2);
      assert.equal((await quickSnapshot()).enabled,false);
      assert.deepEqual(await cdp.evaluate('window.__messages.filter(m=>m.type==="undo")'),[]);
      await clickOpeningAction(second.id,'undo');
      await clickOpeningAction(first.id,'undo');
      assert.deepEqual(await cdp.evaluate('window.__messages.filter(m=>m.type==="undo").map(m=>m.hunkId)'),[second.id,first.id]);
      assert.deepEqual(await cdp.evaluate('window.__review.files[0].hunks.map(h=>h.decision)'),['pending','pending','pending']);
      assert.equal(await cdp.evaluate('window.__review.files[0].hunks[0].draftAfter'),accepted.draft);
    });
    await runTest(label+': failed decisions retain selection and the final decision can be undone at the completion prompt',async()=>{
      const next=await resetQuick(width,unified),ids=next.files[0].hunks.map(h=>h.id);
      await quickToggle(true);await quickKey('ArrowLeft');await cdp.evaluate('window.__deferDecisions=true');await quickKey('Tab');
      const failed=(await quickSnapshot()).decisions.at(-1);assert.equal(failed.decision,'ignored','Ignore was selected before the failed request');await quickAck({...failed,quickDecisionId:'obsolete'},true);
      assert.deepEqual((await quickSnapshot()).selected,[],'An unrelated acknowledgement cannot restore the waiting outline');
      await quickAck(failed,false,'The source changed. Review again.');
      await cdp.evaluate('window.__setReview({...structuredClone(window.__review),error:"The source changed. Review again."})');await settle();
      let view=await quickSnapshot();assert.equal(view.selected[0].id,ids[0]);assert.equal(view.selected[0].decision,'ignored');assert.equal(view.decisions.length,1);
      await cdp.evaluate('(()=>{const next=structuredClone(window.__review);delete next.error;window.__setReview(next);window.__deferDecisions=false;})()');await settle();
      for(let i=0;i<ids.length;i++){await quickKey('Tab');await settle();}
      view=await quickSnapshot();assert.equal(view.enabled,true);assert.equal(view.selected.length,0);assert.equal(view.modeMessages.at(-1).enabled,true);
      assert.equal(view.focused.id,undefined,'Completing Quick Review does not flash focus on the final Undo button');
      assert.deepEqual(await cdp.evaluate('window.__review.files[0].hunks.map(h=>h.decision)'),['ignored','accepted','accepted','accepted']);assert.equal(view.decisions.length,5);
      const prompt={type:'completionPrompt',completionId:'quick-final',revision:next.revision,requestName:next.requestName};
      await cdp.evaluate('window.__setReview({...structuredClone(window.__review),closed:true});window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify(prompt)+'}))');
      await settle();assert.ok(await completionSnapshot());
      await quickKey('z',2);
      assert.equal(await completionSnapshot(),null);
      assert.equal((await quickSnapshot()).focused.id,ids.at(-1));
      assert.deepEqual(await cdp.evaluate('window.__review.files[0].hunks.map(h=>h.decision)'),['ignored','accepted','accepted','pending']);
      assert.equal(await cdp.evaluate('window.__messages.some(m=>m.type==="deleteRequest"||m.type==="resolveCompletion"&&m.deleteRequest)'),false);
    });
    await runTest(label+': menus, explanations and direct editing exit Quick Review',async()=>{
      const next=await resetQuick(width,unified),id=next.files[0].hunks[0].id;
      await quickToggle(true);await clickMore(id);
      let view=await quickSnapshot();assert.equal(view.menu,true);assert.equal(view.enabled,false);
      await quickKey('Escape');assert.equal((await quickSnapshot()).menu,false);
      await quickToggle(true);await clickWhy(id);
      view=await quickSnapshot();assert.equal(view.why,true);assert.equal(view.enabled,false);
      await quickKey('Escape');assert.equal((await quickSnapshot()).why,false);
      await quickToggle(true);await openEdit(id);
      assert.ok(await editSnapshot());assert.equal((await quickSnapshot()).enabled,false);
      await quickKey('ArrowRight');await quickKey('Tab');
      assert.ok(await editSnapshot(),'Tab remains an editor key');
      await editorKey('Escape');assert.equal(await editSnapshot(),null);
      view=await quickSnapshot();assert.equal(view.enabled,false);assert.equal(view.decisions.length,0);
    });
    await runTest(label+': visible activation, external changes, layout changes and reloads never approve implicitly',async()=>{
      const next=await resetQuick(width,unified),ids=next.files[0].hunks.map(h=>h.id);
      await cdp.evaluate('(()=>{const row=[...document.querySelectorAll("[data-overview-hunk]")].find(node=>node.dataset.overviewHunk==='+JSON.stringify(ids[2])+');row.scrollIntoView({block:"start"});})()');await settle();
      const before=(await quickSnapshot()).scroll.top;await quickToggle(true);let view=await quickSnapshot();
      assert.equal(view.selected[0].id,ids[2]);assert.ok(Math.abs(view.scroll.top-before)<=12,'Activation allows only the small focus visibility inset');
      await toggleLayout();view=await quickSnapshot();assert.equal(view.enabled,false);assert.deepEqual(view.selected,[]);
      await toggleLayout();await quickToggle(true);view=await quickSnapshot();assert.equal(view.selected[0].id,ids[2]);
      if(!unified) {const selection=view.selected[0].decision;await splitKey('ArrowRight');assert.equal((await quickSnapshot()).selected[0].decision,selection,'Divider arrows retain their own function');}
      await cdp.evaluate('(()=>{const next=structuredClone(window.__review);next.files[0].hunks=next.files[0].hunks.filter(h=>h.id!=='+JSON.stringify(ids[2])+');next.revision+="-external";window.__setReview(next);})()');await settle();
      view=await quickSnapshot();assert.equal(view.decisions.length,0);assert.ok(!view.selected.some(item=>item.id===ids[2]));
      await reloadPreview(next);view=await quickSnapshot();assert.equal(view.enabled,false);assert.equal(view.selected.length,0);assert.equal(view.decisions.length,0);
      await quickToggle(true);await cdp.evaluate('window.__setReview({...structuredClone(window.__review),trusted:false})');await settle();
      view=await quickSnapshot();assert.equal(view.enabled,false);assert.equal(view.disabled,true);assert.equal(view.decisions.length,0);
    });
    await runTest(label+': completion dialogs own Tab navigation and never submit a quick decision',async()=>{
      await resetQuick(width,unified);await quickToggle(true);
      const prompt={type:'completionPrompt',completionId:'quick-prompt',revision:'quick-fixture',requestName:'quick-review.tex.rr'};
      await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify(prompt)+'}))');await settle();
      assert.ok(await completionSnapshot());await quickKey('Tab');await quickKey('ArrowRight');assert.equal((await quickSnapshot()).decisions.length,0);
      await quickKey('Escape');const response=await cdp.evaluate('window.__messages.filter(m=>m.type==="resolveCompletion").at(-1)');
      assert.equal(response.deleteRequest,false);await completionAck(prompt,{success:true});await quickToggle(false);assert.equal((await quickSnapshot()).enabled,false);
    });
  }
  await quickToggle(false);await resetFixture(width);if((await unifiedSnapshot()).unified)await toggleLayout();
}

async function originalLineSnapshot(id) {
  return cdp.evaluate(`(() => {
    const block=[...document.querySelectorAll('[data-overview-hunk]')].find(node=>node.dataset.overviewHunk===${JSON.stringify(id)});
    const go=block?.querySelector('.original-line-button'),pdf=block?.querySelector('.original-pdf-button');
    const badge=block.querySelector('.inline-actions > .badge'), undo=block.querySelector('.inline-actions > [data-focus-key$=":undo"]');
    const refresh=document.querySelector('.pane-banner.left .original-refresh-button');
    const buttons=(${visibleActionButtons})(block.querySelector('.inline-actions'));
    const toggle=buttons.find(node=>node.classList.contains('navigation-toggle'));
    const accept=buttons.find(node=>node.textContent==='Accept'),ignore=buttons.find(node=>node.textContent==='Ignore'),more=buttons.find(node=>node.classList.contains('review-menu-toggle'));
    const rect=node=>{if(!node?.getClientRects().length)return null;const r=node.getBoundingClientRect();return{x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height};};
    return {count:block.querySelectorAll('.original-line-button').length,pdfCount:block.querySelectorAll('.original-pdf-button').length,go:rect(go),pdf:rect(pdf),accept:rect(accept),ignore:rect(ignore),more:rect(more),
      reviewPdf:rect(block.querySelector('.review-pdf-link')),toggle:rect(toggle),expanded:toggle?.getAttribute('aria-expanded'),height:rect(block).height,
      lineHeight:parseFloat(getComputedStyle(block.querySelector('.code-side') || block).lineHeight),
      gutter:rect(block.querySelector('.action-gutter')),body:rect(block.querySelector('.hunk-body')),
      badge:rect(badge),undo:rect(undo),undoFits:undo && undo.scrollWidth<=undo.clientWidth,
      badgeFont:badge && getComputedStyle(badge).fontSize,linkFont:go && getComputedStyle(go).fontSize,
      controls:buttons.map(node=>node===toggle?'Toggle':node.textContent),
      text:go?.textContent,title:go?.title,disabled:go?.disabled,pdfText:pdf?.textContent,pdfTitle:pdf?.title,pdfDisabled:pdf?.disabled,
      hasRemoved:Boolean(block.querySelector('.code-side.removed')),
      quickDecision:go?.dataset.quickDecision,pdfQuickDecision:pdf?.dataset.quickDecision,
      refreshDisabled:refresh?.disabled,
      inlineRefresh:block.querySelectorAll('.original-refresh-button').length};
  })()`);
}
async function clickOriginalLine(id, pdf = false) {
  await expandNavigation(id);
  const point=await cdp.evaluate(`(() => {const block=[...document.querySelectorAll('[data-overview-hunk]')].find(node=>node.dataset.overviewHunk===${JSON.stringify(id)}),button=block.querySelector(${JSON.stringify(pdf?'.original-pdf-button':'.original-line-button')});button.scrollIntoView({block:'nearest'});const r=button.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()`);
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});await settle();
}
async function runExternalEditTests(width) {
  const reset=async unified=>{
    if(await editSnapshot()) {
      const sent=await cdp.evaluate('window.__messages.filter(message=>["editAndAccept","ignoreEdited"].includes(message.type)).at(-1)');
      if(sent)await editAck(sent,{success:false,error:'Test leaves this draft available.'});
      await cdp.evaluate('document.querySelector(".pending-editor textarea")?.focus()');await editorKey('Escape');
    }
    const next=await resetQuick(width,unified);next.rawRevision='external-json';
    await cdp.evaluate('window.__setReview('+JSON.stringify(next)+');window.__messages=[]');await settle();return next;
  };
  const snapshot=async id=>cdp.evaluate(`(()=>{
    const block=[...document.querySelectorAll('[data-overview-hunk]')].find(node=>node.dataset.overviewHunk===${JSON.stringify(id)});
    const action=key=>block.querySelector('[data-focus-key$=":'+key+'"]');
    return {text:block.textContent,notice:block.querySelector('.hunk-conflict-message')?.textContent,
      accept:action('accept')?.disabled,ignore:action('ignore')?.disabled,undo:action('undo')?.disabled,
      undoTitle:action('undo')?.title,go:block.querySelector('.original-line-button')?.disabled,
      editable:block.querySelectorAll('[data-edit-hunk],.direct-editor-input').length,
      acceptAll:document.querySelector('[data-focus-key$=":acceptFile"]').disabled,
      ignoreAll:document.querySelector('[data-focus-key$=":ignoreFile"]').disabled,
      counters:[...document.querySelectorAll('.summary .badge')].map(node=>node.textContent)};
  })()`);
  for(const unified of [false,true]) {
    const label=width+'px '+(unified?'unified':'side-by-side')+' external edits';
    await runTest(label+': conflicts block only unsafe actions and leave explanation and Ignore available',async()=>{
      const next=await reset(unified),[first,second]=next.files[0].hunks;
      first.conflict='The original changed inside this pending block.';
      await cdp.evaluate('window.__setReview('+JSON.stringify(next)+')');await settle();
      let view=await snapshot(first.id);assert.equal(view.accept,true);assert.equal(view.ignore,false);assert.equal(view.go,true);assert.equal(view.editable,0);
      assert.equal(view.acceptAll,true);assert.equal(view.ignoreAll,false);assert.equal(view.notice,first.conflict);assert.equal(view.counters[0],'4 pending');
      assert.equal((await snapshot(second.id)).accept,false,'Unrelated pending changes remain reviewable');
      await clickMore(first.id);
      assert.equal(await cdp.evaluate('document.querySelector(".review-action-why").disabled'),false);
      assert.equal(await cdp.evaluate('document.querySelector("[data-review-action=comment]").disabled'),true);
      assert.equal(await cdp.evaluate('window.__messages.filter(message=>message.type==="reviewActions").length'),0,'Conflicts do not request an unsafe draft transform');
      await editorKey('Escape');
      await cdp.evaluate('(()=>{const button=[...document.querySelectorAll("[data-focus-key]")].find(node=>node.dataset.focusKey==='+JSON.stringify(next.files[0].path+':'+second.id+':accept')+');button.click();})()');await settle();
      const decisions=(await quickSnapshot()).decisions;assert.equal(decisions.length,1);assert.equal(decisions[0].hunkId,second.id);
    });
    await runTest(label+': manually edited resolved text stays gray with badges and only its Undo blocked',async()=>{
      const next=await reset(unified),file=next.files[0],first=file.hunks[0],second=file.hunks[1];
      const manual='Manually maintained original text.\n',delta=manual.length-first.before.length;
      file.before=file.before.slice(0,first.start)+manual+file.before.slice(first.end);
      first.end=first.start+manual.length;first.before=first.after=manual;first.draftAfter=manual.trimEnd();first.decision='accepted';first.undoBlocked='Edited in the original after acceptance.';
      first.inlineChanges=[];
      for(const hunk of file.hunks.slice(1)){hunk.start+=delta;hunk.end+=delta;}
      second.decision='ignored';second.after=second.before;second.draftAfter=second.before.trimEnd();second.undoBlocked='Edited in the original after ignoring this proposal.';second.inlineChanges=[];
      await cdp.evaluate('window.__setReview('+JSON.stringify(next)+')');await settle();
      const view=await snapshot(first.id);assert.ok(view.text.includes('Manually maintained original text.'));assert.ok(view.text.includes('Accepted'));
      assert.equal(view.undo,true);assert.equal(view.undoTitle,first.undoBlocked);assert.equal((await snapshot(second.id)).undo,true);
      assert.deepEqual(view.counters,['2 pending','1 accepted','1 ignored']);assert.equal((await snapshot(file.hunks[2].id)).accept,false);
      assert.equal(await cdp.evaluate('(()=>{const block=[...document.querySelectorAll("[data-overview-hunk]")].find(node=>node.dataset.overviewHunk==='+JSON.stringify(first.id)+');return block.querySelectorAll(".removed,.added").length;})()'),0);
    });
    await runTest(label+': Quick Review pauses at the conflict until the user explicitly ignores it',async()=>{
      const next=await reset(unified),ids=next.files[0].hunks.map(hunk=>hunk.id);next.files[0].hunks[1].conflict='Resolve this original edit or ignore its proposal.';
      await cdp.evaluate('window.__setReview('+JSON.stringify(next)+')');await settle();await quickToggle(true);await quickKey('Tab');
      let view=await quickSnapshot();assert.equal(view.selected[0].id,ids[1]);assert.equal(view.selected[0].decision,'accepted');assert.equal(view.decisions.length,1);
      assert.ok(view.selected[0].rect.y>=view.scroll.rect.y-.7&&view.selected[0].rect.bottom<=view.scroll.rect.bottom+.7,'The conflicting next change is revealed');
      await quickKey('Tab');view=await quickSnapshot();assert.equal(view.decisions.length,1,'Tab never approves or skips a conflict');assert.equal(view.selected[0].id,ids[1]);
      await quickKey('ArrowRight');assert.equal((await quickSnapshot()).selected[0].decision,'ignored');await quickKey('Tab');
      view=await quickSnapshot();assert.equal(view.decisions[1].hunkId,ids[1]);assert.equal(view.decisions[1].decision,'ignored');assert.equal(view.selected[0].id,ids[2]);
      assert.equal(view.enabled,true);assert.equal(await cdp.evaluate('document.querySelector(".summary .pending").textContent'),'2 pending');
    });
    await runTest(label+': a pending deletion removed externally retains its conflict and Ignore row',async()=>{
      const next=await reset(unified),file=next.files[0],hunk=file.hunks[0],removed=hunk.end-hunk.start;
      file.before=file.before.slice(0,hunk.start)+file.before.slice(hunk.end);
      hunk.end=hunk.start;hunk.before=hunk.after=hunk.draftAfter='';hunk.oldLines=hunk.newLines=0;hunk.conflict='The original deletion range was changed externally.';hunk.inlineChanges=[];
      for(const item of file.hunks.slice(1)){item.start-=removed;item.end-=removed;item.oldStart--;item.newStart--;}
      await cdp.evaluate('window.__setReview('+JSON.stringify(next)+')');await settle();const view=await snapshot(hunk.id);
      assert.equal(view.accept,true);assert.equal(view.ignore,false);assert.equal(view.notice,hunk.conflict);
      assert.equal(view.counters[0],'4 pending','A missing source range is not automatically accepted');
      await cdp.evaluate('(()=>{const block=[...document.querySelectorAll("[data-overview-hunk]")].find(node=>node.dataset.overviewHunk==='+JSON.stringify(hunk.id)+');[...block.querySelectorAll("button")].find(node=>node.dataset.focusKey?.endsWith(":ignore")).click();})()');await settle();
      assert.equal((await quickSnapshot()).decisions.at(-1).decision,'ignored');
    });
    await runTest(label+': a source-only context refresh preserves and revalidates the current draft and cursor',async()=>{
      const next=await reset(unified),id=next.files[0].hunks[0].id;await openEdit(id);await writeDraft('Personal proposal draft.');
      await cdp.evaluate('(()=>{const area=document.querySelector(".pending-editor textarea");area.setSelectionRange(4,9);area.dispatchEvent(new Event("select"));})()');await settle();
      const prefix='User-added gray context.\n';next.files[0].before=prefix+next.files[0].before;
      for(const hunk of next.files[0].hunks){hunk.start+=prefix.length;hunk.end+=prefix.length;hunk.oldStart++;hunk.newStart++;}
      next.revision='source-refreshed';await cdp.evaluate('window.__setReview('+JSON.stringify(next)+')');await settle();
      const view=await editSnapshot();assert.equal(view.draft,'Personal proposal draft.');assert.deepEqual(view.selection,[4,9]);assert.equal(view.acceptDisabled,false);assert.equal(view.readOnly,false);
      assert.equal(view.persisted.revision,'source-refreshed');assert.equal(view.persisted.rawRevision,'external-json');assert.ok(await cdp.evaluate('document.querySelector(".paired-document").textContent.includes("User-added gray context.")'));
      await editorKey('Enter',{ctrlKey:true});const sent=await cdp.evaluate('window.__messages.find(message=>message.type==="editAndAccept")');assert.equal(sent.revision,'source-refreshed');assert.equal(sent.draft,'Personal proposal draft.');
      await editAck(sent,{success:false,error:'Test keeps the proposal.'});await editorKey('Escape');
    });
    await runTest(label+': a conflicting source or changed JSON keeps the draft but cannot silently revalidate it',async()=>{
      for(const sourceConflict of [true,false]) {
        const next=await reset(unified),id=next.files[0].hunks[0].id;await openEdit(id);await writeDraft('Keep this unsaved draft.');
        next.revision='changed-state';if(sourceConflict)next.files[0].hunks[0].conflict='The current proposal overlaps a source edit.';else next.rawRevision='changed-json';
        await cdp.evaluate('window.__setReview('+JSON.stringify(next)+')');await settle();const view=await editSnapshot();
        assert.equal(view.draft,'Keep this unsaved draft.');assert.equal(view.acceptDisabled,true);assert.notEqual(view.persisted.revision,next.revision);
        if(sourceConflict)assert.equal(view.readOnly,true);await editorKey('Enter',{ctrlKey:true});assert.equal(await cdp.evaluate('window.__messages.filter(message=>message.type==="editAndAccept").length'),0);
        const ignoreDisabled=await cdp.evaluate('Array.from(document.querySelectorAll("button")).find(node=>node.dataset.focusKey==="edit:ignore").disabled');
        assert.equal(ignoreDisabled,!sourceConflict,'Only source-conflicted drafts can be explicitly discarded against the unchanged request');
        if(sourceConflict) {
          await cdp.evaluate('Array.from(document.querySelectorAll("button")).find(node=>node.dataset.focusKey==="edit:ignore").click()');await settle();
          const sent=await cdp.evaluate('window.__messages.find(message=>message.type==="ignoreEdited")');assert.equal(sent.revision,next.revision);
          await editAck(sent,{success:false,error:'Test keeps the draft available.'});
        }
        await editorKey('Escape');
      }
    });
    await runTest(label+': source-only line shifts preserve the visible pending anchor without issuing decisions',async()=>{
      const next=await reset(unified),id=next.files[0].hunks[2].id;
      await cdp.evaluate('(()=>{const row=[...document.querySelectorAll("[data-overview-hunk]")].find(node=>node.dataset.overviewHunk==='+JSON.stringify(id)+');row.scrollIntoView({block:"start"});})()');await settle();
      const offset=()=>cdp.evaluate('(()=>{const row=[...document.querySelectorAll("[data-overview-hunk]")].find(node=>node.dataset.overviewHunk==='+JSON.stringify(id)+');return row.getBoundingClientRect().top-document.querySelector("[data-scroll-area]").getBoundingClientRect().top;})()');
      const before=await offset(),prefix='Extra unchanged context.\n';next.files[0].before=prefix+next.files[0].before;next.revision='context-shifted';
      for(const hunk of next.files[0].hunks){hunk.start+=prefix.length;hunk.end+=prefix.length;hunk.oldStart++;hunk.newStart++;}
      await cdp.evaluate('window.__setReview('+JSON.stringify(next)+')');await settle();assert.ok(Math.abs(await offset()-before)<.8,'External gray edits preserve the pending reading position');assert.equal((await quickSnapshot()).decisions.length,0);
    });
  }
  await quickToggle(false);await resetFixture(width);
}

async function runOriginalLineTests(width) {
  const reset=async unified=>{
    if(await editSnapshot()){await cdp.evaluate('document.querySelector(".pending-editor textarea").focus()');await editorKey('Escape');}
    await cdp.evaluate('window.__deferDecisions=false');
    await quickToggle(false);await resetFixture(width);if((await unifiedSnapshot()).unified!==unified)await toggleLayout();
  };
  const navigationMessages=()=>cdp.evaluate('window.__messages.filter(message=>["openTargetLine","openTargetPdf"].includes(message.type))');
  const assertNavigationStays=(before,after)=>{
    assert.equal(after.count,1); assert.equal(after.pdfCount,1);
    assert.equal(after.disabled,false); assert.equal(after.pdfDisabled,false);
    assert.equal(after.inlineRefresh,0,'Refresh belongs to the banner');
    assert.equal(after.badge.x,after.go.x);
    assert.equal(after.badge.right,after.pdf.right,'The status spans the two navigation buttons');
    assert.equal(after.badgeFont,after.linkFont);
    assert.equal(after.badge.height,after.go.height);
    assert.ok(after.undoFits && after.badge.right < after.undo.x,'Undo has its own full slot');
    for (const slot of ['go','pdf']) {
      const position=view=>[view[slot].x,view[slot].y-view.gutter.y,view[slot].width,view[slot].height];
      assert.deepEqual(position(after),position(before),slot+' keeps its slot after a decision');
    }
  };
  const assertSize=(view,insertion=false)=>{
    assert.equal(view.count,1,'Each pending block has one source navigation control');
    assert.equal(view.pdfCount,1,'Each pending block has one PDF navigation control');
    assert.equal(view.hasRemoved,!insertion);
    assert.equal(view.inlineRefresh,0,'Refresh belongs to the banner');
    assert.deepEqual(view.controls,view.toggle ? ['Accept','Ignore','Toggle','.tex','.pdf','⋯'] : ['Accept','Ignore','⋯','.tex','.pdf','.rr.pdf']);
    assert.ok(view.gutter.x>=0 && view.gutter.right<=view.body.x+.7,'One left margin separates controls from code');
    const topRow=[view.accept,view.ignore,view.toggle || view.more];
    const bottomRow=view.toggle ? [view.go,view.pdf,view.more] : [view.go,view.pdf,view.reviewPdf];
    for(const row of [topRow,bottomRow]) {
      for (const [index,item] of row.entries()) {
        assert.equal(item.height,18);
        assert.ok(item.width>0 && item.x>=view.gutter.x-.7 && item.right<=view.gutter.right+.7,'Buttons fit horizontally in the left margin');
        assert.ok(item.y>=view.gutter.y-.7 && item.bottom<=view.gutter.bottom+.7,'Buttons fit vertically in the left margin');
        assert.ok(Math.abs(item.y-row[0].y)<.7,'Controls in a row share a baseline');
        if (index) assert.ok(row[index-1].right<item.x,'Neighboring controls have space between them');
      }
    }
    for(const [i,bottom] of bottomRow.entries()) {
      const top=topRow[i];
      assert.ok(top.bottom<=bottom.y+.7,'Navigation sits below decisions');
      assert.ok(Math.abs(top.x-bottom.x)<.7 && Math.abs(top.width-bottom.width)<.7,'Corresponding controls share one column');
    }
    assert.equal(view.quickDecision,undefined,'Source navigation is excluded from Quick Review decisions');
    assert.equal(view.pdfQuickDecision,undefined,'PDF navigation is excluded from Quick Review decisions');
    if(view.toggle) assert.equal(view.expanded,'true');
  };
  for(const unified of [false,true]) {
    const label=width+'px '+(unified?'unified':'side-by-side')+' original navigation';
    await runTest(label+': TeX and PDF occupy the Accept and Ignore slots and navigate without deciding',async()=>{
      await reset(unified);const view=await originalLineSnapshot('grow');assertSize(view);assert.equal(view.disabled,false);assert.equal(view.pdfDisabled,false);assert.match(view.pdfTitle,/SyncTeX/i);
      const before=await cdp.evaluate('structuredClone(window.__review)');await clickOriginalLine('grow');await clickOriginalLine('grow',true);
      assert.deepEqual(await navigationMessages(),['openTargetLine','openTargetPdf'].map(type=>({type,filePath:fixture.files[0].path,hunkId:'grow',revision:fixture.revision})));
      assert.deepEqual(await cdp.evaluate('window.__review'),before,'Navigation does not change proposals or decisions');
      assert.equal(await cdp.evaluate('window.__messages.some(message=>["decide","decideFile","editPending","editAndAccept","ignoreEdited"].includes(message.type))'),false);
      await screenshot('original-line-'+width+'-'+(unified?'unified':'split'));
    });
    await runTest(label+': one click refreshes the file even with one conflict and respects edit locks',async()=>{
      await reset(unified);
      const selector = '.pane-banner.left .original-refresh-button';
      assert.equal(await cdp.evaluate('document.querySelectorAll(".original-refresh-button").length'),1);
      assert.equal(await cdp.evaluate('document.querySelectorAll(".hunk .original-refresh-button").length'),0);
      const payloads = () => cdp.evaluate('window.__messages.filter(message=>message.type==="refreshOriginal")');
      for (const mode of ['untrusted','busy','file-issue','draft']) {
        await reset(unified);
        if (mode === 'draft') {
          await openEdit('shrink');
          assert.equal((await originalLineSnapshot('shrink')).refreshDisabled,true);
        } else {
          await cdp.evaluate('(() => {const next=structuredClone(window.__review); const mode='+JSON.stringify(mode)+'; if(mode==="untrusted") next.trusted=false; else if(mode==="busy") next.busy=true; else next.files[0].issue="Original file unavailable."; window.__setReview(next);})()');
          await settle();
        }
        assert.equal((await originalLineSnapshot('grow')).refreshDisabled,true);
        await clickReviewSurface(selector);assert.deepEqual(await payloads(),[]);
      }
      await reset(unified);
      await cdp.evaluate('(()=>{const next=structuredClone(window.__review);next.rawRevision="current-rr-json";next.files[0].hunks[0].conflict="This pending block overlaps a manual edit.";window.__setReview(next);})()');
      await settle();
      const view=await originalLineSnapshot('grow');
      assert.equal(view.disabled,true);assert.equal(view.pdfDisabled,true);assert.equal(view.refreshDisabled,false);
      await quickToggle(true);
      await clickReviewSurface(selector);
      assert.deepEqual(await payloads(),[{type:'refreshOriginal',filePath:fixture.files[0].path,rawRevision:'current-rr-json'}]);
      assert.equal((await quickSnapshot()).enabled,false);
      assert.ok(await cdp.evaluate('window.__review.files[0].hunks.every(hunk=>hunk.decision==="pending")'));
      assert.equal((await originalLineSnapshot('shrink')).refreshDisabled,true,'Awaiting refresh locks other proposals');
      await cdp.evaluate('(() => {const next=structuredClone(window.__review); delete next.files[0].hunks[0].conflict; window.__setReview(next);})()');
      await settle();
      assert.equal((await originalLineSnapshot('grow')).refreshDisabled,false);
    });
    await runTest(label+': editing preserves draft and selection when either navigation control is clicked',async()=>{
      await reset(unified);await openEdit('shrink');await writeDraft('Unsaved replacement.\nSecond proposed line.');
      const before=await editSnapshot(),view=await originalLineSnapshot('shrink');assertSize(view);
      for(const pdf of [false,true]) {
        await clickOriginalLine('shrink',pdf);const after=await editSnapshot();assert.equal(after.draft,before.draft);
        assert.deepEqual(after.selection,before.selection);assert.equal((await navigationMessages()).at(-1).hunkId,'shrink');
      }
      assert.equal(await cdp.evaluate('window.__messages.some(message=>["editPending","editAndAccept","ignoreEdited"].includes(message.type))'),false,'Navigation never saves or accepts the draft');
    });
    await runTest(label+': banner refresh sends one file-wide action without a dialog with or without conflicts',async()=>{
      const payloads=()=>cdp.evaluate('window.__messages.filter(m=>m.type==="refreshOriginal")');
      for(const conflicts of [false,true]) {
        await reset(unified);
        const next=structuredClone(fixture);
        next.rawRevision='refresh-test';
        if(conflicts) for(const h of next.files[0].hunks) {
          if(['delete','shrink'].includes(h.id)) h.conflict='Manual edit.';
        }
        await cdp.evaluate('window.__setReview('+JSON.stringify(next)+')');await settle();
        await clickReviewSurface('.pane-banner.left .original-refresh-button');
        assert.equal(await cdp.evaluate('Boolean(document.querySelector("dialog[open]"))'),false);
        await clickReviewSurface('.pane-banner.left .original-refresh-button');
        assert.deepEqual(await payloads(),[{type:'refreshOriginal',filePath:next.files[0].path,rawRevision:next.rawRevision}]);
        assert.equal(await cdp.evaluate('window.__messages.some(m=>m.type==="decide"||m.type==="decideFile")'),false);
        await cdp.evaluate('window.__setReview(structuredClone(window.__review))');await settle();
      }
    });
    await runTest(label+': the compact triangle reveals navigation and collapses back to one row without deciding',async()=>{
      const next=singleLineFixture('','A.\n');
      next.files[0].hunks[0].tags=['add'];
      await freshOpeningFixture(width,unified,next);await revealOpeningChange();
      const selector='[data-overview-hunk="direct"] .navigation-toggle';
      const before=await originalLineSnapshot('direct');
      assert.deepEqual(before.controls,['Accept','Ignore','Toggle']);
      assert.equal(before.expanded,'false');assert.equal(before.go,null);assert.equal(before.pdf,null);
      assert.equal(before.more,null);assert.equal(before.reviewPdf,null);
      assert.ok(Math.abs(before.height-before.lineHeight)<1.1,'A compact change occupies a single code line');
      assert.equal(await cdp.evaluate('document.querySelector(".navigation-toggle").textContent'),'');
      await clickReviewSurface(selector);
      const expanded=await originalLineSnapshot('direct');
      assert.equal(expanded.expanded,'true');assertSize(expanded,true);
      assert.ok(expanded.height>before.height);assert.equal(expanded.reviewPdf,null);
      await clickReviewSurface(selector);
      const after=await originalLineSnapshot('direct');
      assert.equal(after.expanded,'false');assert.equal(after.height,before.height);
      assert.deepEqual(after.controls,before.controls);
      assert.equal(await editSnapshot(),null);
      assert.equal(await cdp.evaluate('window.__messages.some(m=>["decide","decideFile","editPending","editAndAccept","ignoreEdited","reviewActions","openTargetLine","openTargetPdf","openPdfReview","refreshOriginal"].includes(m.type))'),false);
      assert.deepEqual(await cdp.evaluate('window.__review'),next);
    });
    await runTest(label+': two visible lines start folded and expand without moving the text',async()=>{
      // A unified replacement shows one removed and one proposed line.
      // Two proposed lines exercise both layouts and the stacked tag column.
      const addition=singleLineFixture('','First.\nSecond.\n');
      Object.assign(addition.files[0].hunks[0],{newLines:2,tags:['move-1','add']});
      const cases=unified ? [singleLineFixture(),addition] : [addition];
      for(const next of cases) {
        await freshOpeningFixture(width,unified,next);await revealOpeningChange();
        const selector='[data-overview-hunk="direct"] .navigation-toggle';
        const folded=await originalLineSnapshot('direct');
        assert.ok(Math.abs(folded.body.height-2*folded.lineHeight)<1.1);
        assert.deepEqual(folded.controls,['Accept','Ignore','Toggle']);
        assert.equal(folded.expanded,'false');
        assert.equal(folded.height,folded.body.height);
        await clickReviewSurface(selector);
        const expanded=await originalLineSnapshot('direct');
        assertSize(expanded,!next.files[0].hunks[0].before);
        assert.equal(expanded.height,folded.height);
        assert.deepEqual(expanded.body,folded.body);
        await clickReviewSurface(selector);
        assert.deepEqual((await originalLineSnapshot('direct')).controls,folded.controls);
        assert.deepEqual(await cdp.evaluate('window.__review'),next);
      }
    });
    await runTest(label+': only text rows determine the two-line cutoff, independent of tags',async()=>{
      const next=singleLineFixture('','First.\nSecond.\n');
      const hunk=next.files[0].hunks[0];
      Object.assign(hunk,{newLines:2,tags:['move-1','add','custom']});
      await freshOpeningFixture(width,unified,next);await revealOpeningChange();
      const folded=await originalLineSnapshot('direct');
      assert.equal(folded.expanded,'false');
      assert.equal(folded.height>folded.body.height,true);
      Object.assign(hunk,{newLines:3,after:'First.\nSecond.\nThird.\n',tags:[]});
      await freshOpeningFixture(width,unified,next);await revealOpeningChange();
      const alwaysOpen=await originalLineSnapshot('direct');
      assert.ok(Math.abs(alwaysOpen.body.height-3*alwaysOpen.lineHeight)<1.1);
      assert.equal(alwaysOpen.toggle,null);
      assertSize(alwaysOpen,true);
    });
    if(width===1200) await runTest(label+': wrapping and unwrapping a single line switches the action layout',async()=>{
      await freshOpeningFixture(width,unified,singleLineFixture('','W'.repeat(48)+'\n'));await revealOpeningChange();
      const before=await originalLineSnapshot('direct');
      assert.equal(before.expanded,'false');
      const resize=async w=>{
        await cdp.send('Emulation.setDeviceMetricsOverride',{width:w,height:850,deviceScaleFactor:1,mobile:false});
        await settle();await settle();
        return originalLineSnapshot('direct');
      };
      const twoLines=await resize(unified ? 580 : 900);
      assert.ok(Math.abs(twoLines.body.height-2*twoLines.lineHeight)<1.1);
      assert.deepEqual(twoLines.controls,before.controls,'Two wrapped lines still fit the compact layout');
      const wrapped=await resize(360);
      assert.ok(wrapped.height>=3*wrapped.lineHeight-.7);
      assert.equal(wrapped.toggle,null);assertSize(wrapped,true);
      const restored=await resize(width);
      assert.equal(restored.height,before.height);assert.deepEqual(restored.controls,before.controls);
    });
    await runTest(label+': review PDF links target the correct change in the toolbar and compact menu',async()=>{
      const sent=()=>cdp.evaluate('window.__messages.filter(m=>m.type==="openPdfReview")');
      const pdfReview={supported:true,available:false,imported:false,filename:'manuscript.tex.rr.pdf'};
      await reset(unified);
      const selector='[data-overview-hunk="grow"] .review-pdf-link';
      for(const available of [false,true]) {
        await cdp.evaluate('window.__setReview({...structuredClone(window.__fixture),pdfReview:'+JSON.stringify({...pdfReview,available})+'})');await settle();
        const disabled=await cdp.evaluate('document.querySelector('+JSON.stringify(selector)+').disabled');
        assert.equal(disabled,!available);
        await clickReviewSurface(selector);
        assert.deepEqual(await sent(),available?[{type:'openPdfReview',filePath:fixture.files[0].path,hunkId:'grow',revision:fixture.revision}]:[]);
      }
      const next=singleLineFixture('','A.\n');
      next.pdfReview={...pdfReview,available:true};
      await freshOpeningFixture(width,unified,next);await revealOpeningChange();await clickMore('direct');
      assert.equal(await cdp.evaluate('document.querySelector(".review-action-menu .review-action-pdf").textContent'),'Go to .rr.pdf');
      await clickReviewSurface('.review-action-menu .review-action-pdf');
      assert.deepEqual(await sent(),[{type:'openPdfReview',filePath:next.files[0].path,hunkId:'direct',revision:next.revision}]);
      assert.deepEqual(await cdp.evaluate('window.__review'),next);
    });
    await runTest(label+': single and multiline insertions support source and PDF navigation',async()=>{
      for(const [id,next] of [['direct',singleLineFixture('','A new line.\n')],['insert',fixture]]){
        await freshOpeningFixture(width,unified,next);await revealOpeningChange();await expandNavigation(id);
        const view=await originalLineSnapshot(id);
        const viewport=(await quickSnapshot()).scroll.rect;
        assert.ok(view.accept.y>=viewport.y && view.pdf.bottom<=viewport.bottom,'Insertion actions are fully visible on first open');
        assertSize(view,true);assert.equal(view.disabled,false);assert.equal(view.pdfDisabled,false);
        if(id==='direct') assert.equal(view.refreshDisabled,true,'No original can be refreshed in an insertion-only file');
        assert.equal(await cdp.evaluate('window.__messages.some(m=>m.type==="refreshOriginal")'),false);
        await clickOriginalLine(id);await clickOriginalLine(id,true);
        assert.deepEqual(await navigationMessages(),['openTargetLine','openTargetPdf'].map(type=>({type,filePath:next.files[0].path,hunkId:id,revision:next.revision})));
        assert.equal(await editSnapshot(),null);
        assert.deepEqual(await cdp.evaluate('window.__review'),next);
        await screenshot('insertion-nav-'+id+'-'+width+'-'+(unified?'unified':'split'));
        await openEdit(id);await writeDraft('Unsaved insertion.');
        const draft=await editSnapshot();
        await expandNavigation(id);
        assertSize(await originalLineSnapshot(id),true);
        await clickOriginalLine(id);await clickOriginalLine(id,true);
        const after=await editSnapshot();
        assert.equal(after.draft,draft.draft);assert.deepEqual(after.selection,draft.selection);
        const messages=await navigationMessages();
        assert.deepEqual(messages.slice(2),messages.slice(0,2));
        assert.equal(await cdp.evaluate('window.__messages.some(m=>["editPending","editAndAccept","ignoreEdited","decide"].includes(m.type))'),false);
        await cdp.evaluate('document.querySelector(".pending-editor textarea").focus()');await editorKey('Escape');
        await clickDecision(id,'ignore');
        const resolved=await originalLineSnapshot(id);
        assertNavigationStays(view,resolved);
      }
    });
    await runTest(label+': pure deletion keeps navigation after Ignore',async()=>{
      await reset(unified);const view=await originalLineSnapshot('delete');assertSize(view);
      assert.equal(view.inlineRefresh,0,'A deletion has no extra refresh control in the action rail');
      await clickOriginalLine('delete');await clickOriginalLine('delete',true);await clickDecision('delete','ignore');
      assertNavigationStays(view,await originalLineSnapshot('delete'));
      await clickOriginalLine('delete');await clickOriginalLine('delete',true);
      const messages=await navigationMessages();
      assert.deepEqual(messages.slice(2),messages.slice(0,2));
    });
    await runTest(label+': both links keep their slots for accepted and ignored changes in a retained review',async()=>{
      const data=structuredClone(fixture), file=data.files[0];
      file.hunks[0].tags=['move-1'];
      await freshOpeningFixture(width,unified,data);
      await expandNavigation('insert');
      const pending=await Promise.all(file.hunks.map(h=>originalLineSnapshot(h.id)));
      data.closed=true; data.revision='retained';
      file.hunks[0].displayTags=file.hunks[0].tags;
      delete file.hunks[0].tags;
      for (const hunk of file.hunks) hunk.decision=['shrink','insert'].includes(hunk.id)?'ignored':'accepted';
      await cdp.evaluate('window.__setReview('+JSON.stringify(data)+');window.__messages=[]');await settle();
      assert.ok(await cdp.evaluate('!!document.querySelector(".has-tags .hunk-accepted .action-gutter [data-review-tag=move-1]")'));
      for (const [index,hunk] of file.hunks.entries()) {
        const view=await originalLineSnapshot(hunk.id);
        assertNavigationStays(pending[index],view);
        assert.deepEqual(view.controls,hunk.explanation?['Undo','.tex','.pdf','⋯']:['Undo','.tex','.pdf','.rr.pdf']);
        await clickOriginalLine(hunk.id);await clickOriginalLine(hunk.id,true);
      }
      assert.deepEqual(await navigationMessages(),file.hunks.flatMap(hunk=>['openTargetLine','openTargetPdf'].map(type=>
        ({type,filePath:file.path,hunkId:hunk.id,revision:data.revision}))));
      assert.deepEqual(await cdp.evaluate('window.__review'),data);
    });
    await runTest(label+': stale source and per-block conflicts disable both navigation controls',async()=>{
      for(const kind of ['issue','conflict']) {
        await reset(unified);await cdp.evaluate('(()=>{const next=structuredClone(window.__review);'+(kind==='issue'?'next.files[0].issue="The original has changed.";':'next.files[0].hunks[0].conflict="This pending block overlaps a manual edit.";')+'window.__setReview(next);})()');await settle();
        const view=await originalLineSnapshot('grow');assert.equal(view.disabled,true);assert.equal(view.pdfDisabled,true);await clickOriginalLine('grow');await clickOriginalLine('grow',true);
        assert.equal((await navigationMessages()).length,0);
      }
    });
    await runTest(label+': busy state and an in-flight decision lock both navigation controls',async()=>{
      await reset(unified);await cdp.evaluate('window.__setReview({...structuredClone(window.__review),busy:true})');await settle();
      let view=await originalLineSnapshot('grow');assert.equal(view.disabled,true);assert.equal(view.pdfDisabled,true);
      await clickOriginalLine('grow');await clickOriginalLine('grow',true);assert.equal((await navigationMessages()).length,0);
      await reset(unified);await cdp.evaluate('window.__deferDecisions=true');await clickDecision('grow','accept');
      view=await originalLineSnapshot('shrink');assert.equal(view.disabled,true);assert.equal(view.pdfDisabled,true);
      await clickOriginalLine('shrink');await clickOriginalLine('shrink',true);assert.equal((await navigationMessages()).length,0);
      await cdp.evaluate('window.__deferDecisions=false;window.__setReview(structuredClone(window.__review))');await settle();
      view=await originalLineSnapshot('shrink');assert.equal(view.disabled,false);assert.equal(view.pdfDisabled,false,'An acknowledged refresh unlocks both cached controls');
    });
    await runTest(label+': non-TeX files retain source navigation with a disabled PDF slot',async()=>{
      await reset(unified);await cdp.evaluate('(()=>{const next=structuredClone(window.__review);next.files[0].path="examples/source.py";window.__setReview(next);})()');await settle();
      let view=await originalLineSnapshot('grow');assert.equal(view.text,'Source');assert.equal(view.disabled,false);assert.equal(view.pdfText,'.pdf');assert.equal(view.reviewPdf,null);assert.equal(view.pdfDisabled,true);assert.ok(view.pdfTitle);
      assert.ok(Math.abs(view.go.width-view.accept.width)<.7);assert.ok(Math.abs(view.pdf.width-view.ignore.width)<.7);
      await clickOriginalLine('grow',true);assert.equal((await navigationMessages()).length,0);await clickOriginalLine('grow');
      assert.deepEqual(await navigationMessages(),[{type:'openTargetLine',filePath:'examples/source.py',hunkId:'grow',revision:fixture.revision}]);
      for(const suffix of ['ltx','LATEX']) {
        await cdp.evaluate('(()=>{const next=structuredClone(window.__review);next.files[0].path='+JSON.stringify('examples/source.'+suffix)+';window.__setReview(next);})()');await settle();
        view=await originalLineSnapshot('grow');assert.equal(view.text,'.tex');assert.equal(view.pdfDisabled,false);
      }
    });
    await runTest(label+': an untrusted workspace permits source navigation but disables PDF tools',async()=>{
      await reset(unified);await cdp.evaluate('window.__setReview({...structuredClone(window.__review),trusted:false})');await settle();
      let view=await originalLineSnapshot('grow');assert.equal(view.disabled,false);assert.equal(view.pdfDisabled,true);assert.match(view.pdfTitle,/Trust this workspace/i);
      await clickOriginalLine('grow',true);assert.equal((await navigationMessages()).length,0);await clickOriginalLine('grow');
      assert.deepEqual(await navigationMessages(),[{type:'openTargetLine',filePath:fixture.files[0].path,hunkId:'grow',revision:fixture.revision}]);
      await cdp.evaluate('window.__setReview({...structuredClone(window.__review),trusted:true})');await settle();
      view=await originalLineSnapshot('grow');assert.equal(view.pdfDisabled,false,'Granting trust rebuilds the cached navigation controls');
      await clickOriginalLine('grow',true);assert.equal((await navigationMessages()).at(-1).type,'openTargetPdf');
    });
    await runTest(label+': cached navigation uses the latest revision and Quick Review cycles only Accept and Ignore',async()=>{
      await reset(unified);await cdp.evaluate('window.__setReview({...structuredClone(window.__review),revision:"new-navigation-revision"})');await settle();
      await clickOriginalLine('grow',true);assert.equal((await navigationMessages()).at(-1).revision,'new-navigation-revision');
      await quickToggle(true);
      for(const [key,decision] of [['ArrowRight','ignored'],['ArrowRight','accepted'],['ArrowLeft','ignored']]){
        await quickKey(key);const view=await quickSnapshot();assert.equal(view.selected.length,1);assert.equal(view.selected[0].decision,decision);
      }
      assert.equal(await cdp.evaluate('document.querySelectorAll(".original-line-button.quick-review-selected,.original-pdf-button.quick-review-selected").length'),0);
    });
  }
  await reset(false);
}

async function runEditorButtonTests(width) {
  await runTest(width+'px: editing keeps Accept, Ignore and Why in the same button slots and text metrics',async()=>{
    for(const unified of [false,true])for(const direct of [false,true]) {
      await resetFixture(width);if((await unifiedSnapshot()).unified!==unified)await toggleLayout();
      if(direct){await cdp.evaluate('window.__setReview('+JSON.stringify(singleLineFixture())+')');await settle();}
      const id=direct?'direct':'grow';
      const metrics=()=>cdp.evaluate(`(() => {const block=Array.from(document.querySelectorAll('[data-overview-hunk]')).find(node=>node.dataset.overviewHunk===${JSON.stringify(id)}),group=block.querySelector('.inline-actions'),gutter=group.parentElement;return {origin:group.getBoundingClientRect().x,gutterRight:gutter.getBoundingClientRect().right,buttons:Array.from(group.querySelectorAll('button'),button=>{const css=getComputedStyle(button),r=button.getBoundingClientRect();return {label:button.textContent,x:r.x,width:r.width,height:r.height,fontFamily:css.fontFamily,fontSize:css.fontSize,fontWeight:css.fontWeight,lineHeight:css.lineHeight,padding:css.padding,color:css.color,background:css.backgroundColor};})};})()`);
      const before=await metrics();await openEdit(id);const editing=await metrics();
      assert.equal(editing.origin,before.origin,'Editing preserves the action group origin');assert.equal(editing.gutterRight,before.gutterRight,'The reserved Why slot keeps the whole action rail unchanged');
      for(let index=0;index<2;index++) {
        assert.equal(editing.buttons[index].label,index?'Ignore':'Accept');
        const {label:oldLabel,...oldMetrics}=before.buttons[index],{label:newLabel,...newMetrics}=editing.buttons[index];
        assert.deepEqual(newMetrics,oldMetrics,'Editor and decision buttons share exact width, position, height, text metrics, padding, and colors');
        assert.equal(newMetrics.width,width<=650?41:43);assert.equal(newMetrics.height,18);
      }
      await editorKey('Enter',{ctrlKey:true});const saving=await metrics();
      assert.equal(saving.buttons[0].label,'Accept');assert.equal(saving.buttons[0].width,before.buttons[0].width,'The busy action cannot resize its slot');
      assert.equal(saving.buttons[1].x,before.buttons[1].x);
      const sent=await cdp.evaluate("window.__messages.filter(message=>message.type==='editAndAccept').at(-1)");
      await editAck(sent,{success:false,error:'Test host leaves the draft open.'});await editorKey('Escape');
      if(unified)await toggleLayout();
    }
    await resetFixture(width);
  });
}

async function completionSnapshot() {
  return cdp.evaluate(`(() => {
    const dialog=document.querySelector('.completion-dialog'); if(!dialog)return null;
    const box=dialog.getBoundingClientRect(), input=dialog.querySelector('.completion-remember input');
    const yes=dialog.querySelector('[data-focus-key="completion:yes"]'), no=dialog.querySelector('[data-focus-key="completion:no"]');
    const label=input.closest('label').getBoundingClientRect(), actions=yes.parentElement.getBoundingClientRect();
    return {text:dialog.textContent,role:dialog.getAttribute('role'),modal:dialog.getAttribute('aria-modal'),focusWithin:dialog.contains(document.activeElement),focusedKey:document.activeElement.dataset.focusKey,
      checked:input.checked,checkDisabled:input.disabled,yesDisabled:yes.disabled,noDisabled:no.disabled,
      error:dialog.querySelector('.completion-error')?.textContent,
      rect:{x:box.x,y:box.y,right:box.right,bottom:box.bottom},label:{x:label.x,right:label.right},actions:{x:actions.x,right:actions.right}};
  })()`);
}
async function showCompletion(id, width, pdfName) {
  await resetFixture(width);
  await cdp.evaluate("(() => { const next=structuredClone(window.__review); for(const hunk of next.files[0].hunks)hunk.decision='ignored'; window.__setReview(next); })()");
  await settle();
  const message={type:'completionPrompt',completionId:id,revision:fixture.revision,requestName:fixture.requestName,pdfName};
  await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify(message)+'}))'); await settle();
  return message;
}
async function completionAck(prompt, fields) {
  await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify({type:'completionResult',completionId:prompt.completionId,revision:prompt.revision,...fields})+'}))'); await settle();
}
async function runCompletionTests(width) {
  await runTest(width + 'px: completed state alone stays quiet and explicit deletion prompt sends No with the chosen preference', async () => {
    await resetFixture(width);
    await cdp.evaluate("(() => { const next=structuredClone(window.__review); for(const hunk of next.files[0].hunks)hunk.decision='ignored'; window.__setReview(next); })()"); await settle();
    assert.equal(await completionSnapshot(),null,'Opening an already completed request never asks for deletion');
    const prompt=await showCompletion('completion-no-'+width,width);
    let snapshot=await completionSnapshot();
    assert.ok(snapshot); assert.ok(snapshot.text.includes('Delete this .rr file?'));
    assert.equal(snapshot.role,'dialog'); assert.equal(snapshot.modal,'true'); assert.equal(snapshot.checked,false);
    assert.equal(snapshot.focusWithin,true); assert.equal(snapshot.focusedKey,'completion:no','The initial keyboard action keeps the request');
    assert.ok(snapshot.text.includes('Remember my choice'));
    assert.equal(await cdp.evaluate('document.querySelector(".completion-delete-pdf") === null'),true);
    assert.ok(snapshot.rect.x>=0&&snapshot.rect.right<=width&&snapshot.rect.y>=0&&snapshot.rect.bottom<=850,'Completion prompt fits the viewport');
    assert.ok(snapshot.label.right<=snapshot.actions.x+1,'Remember checkbox stays to the left of Yes/No');
    await screenshot('comparison-'+width+'-completion-prompt');
    await cdp.evaluate("document.querySelector('.completion-remember input').click(); document.querySelector('[data-focus-key=\"completion:no\"]').click()"); await settle();
    let message=await cdp.evaluate("window.__messages.filter(message=>message.type==='resolveCompletion').at(-1)");
    assert.deepEqual(message,{type:'resolveCompletion',completionId:prompt.completionId,revision:prompt.revision,deleteRequest:false,rememberChoice:true});
    snapshot=await completionSnapshot();
    assert.equal(snapshot.yesDisabled,true); assert.equal(snapshot.noDisabled,true); assert.equal(snapshot.checkDisabled,true);
    assert.equal(snapshot.focusWithin,true,'Resolving keeps keyboard focus inside the modal even when its controls are disabled');
    await completionAck(prompt,{completionId:'unrelated-prompt',success:true});
    assert.ok(await completionSnapshot(),'A different completion acknowledgement cannot close this prompt');
    await completionAck(prompt,{success:false,error:'Could not retain the request <img src=x onerror="window.__xss=96">.'});
    snapshot=await completionSnapshot();
    assert.ok(snapshot.error.includes('Could not retain')); assert.equal(snapshot.checked,true); assert.equal(snapshot.noDisabled,false);
    assert.equal(await cdp.evaluate('window.__xss'),0);
    await cdp.evaluate("document.querySelector('[data-focus-key=\"completion:no\"]').click()"); await settle();
    await completionAck(prompt,{success:true});
    assert.equal(await completionSnapshot(),null);
    await cdp.evaluate("window.__setReview(structuredClone(window.__review))"); await settle();
    assert.equal(await completionSnapshot(),null,'A state refresh after No cannot reopen the prompt');
    await resetFixture(width);
  });
  await runTest(width + 'px: companion PDF deletion requires a fresh opt-in and Yes', async () => {
    const pdfName=fixture.requestName+'.pdf';
    const click=key=>clickReviewSurface('[data-focus-key="completion:'+key+'"]');
    for (const action of ['both','request','both-once','no','close','escape']) {
      const prompt=await showCompletion('pdf-'+action+'-'+width,width,pdfName);
      const snapshot=await completionSnapshot();
      assert.equal(snapshot.focusedKey,'completion:no');
      assert.ok(snapshot.text.includes('Also delete '+pdfName));
      assert.ok(snapshot.text.includes('Remember only my .rr choice'));
      assert.ok(await cdp.evaluate('!document.querySelector(".completion-delete-pdf input").checked'));
      assert.ok(await cdp.evaluate('document.querySelector(".completion-dialog").scrollWidth<=document.querySelector(".completion-dialog").clientWidth'));
      if (action==='both') await screenshot('comparison-'+width+'-completion-pdf');
      if (action!=='request') await click('pdf');
      if (action!=='both-once') await click('remember');
      await cdp.evaluate('window.__setReview(structuredClone(window.__review))'); await settle();
      assert.equal(await cdp.evaluate('document.querySelector(".completion-delete-pdf input").checked'),action!=='request');
      const both=action==='both'||action==='both-once', yes=both||action==='request';
      if (action==='escape') await quickKey('Escape');
      else await click(yes?'yes':action);
      const sent=await cdp.evaluate('window.__messages.filter(m=>m.type==="resolveCompletion")');
      assert.deepEqual(sent,[{type:'resolveCompletion',completionId:prompt.completionId,revision:prompt.revision,
        deleteRequest:yes,rememberChoice:['both','request','no'].includes(action),...(both?{deletePdf:true}:{})}]);
      assert.ok(await cdp.evaluate('document.querySelector(".completion-delete-pdf input").disabled'));
      await completionAck(prompt,{success:true});
    }
    await resetFixture(width);
  });
  await runTest(width + 'px: completion Yes is revision-bound and dismissing the dialog does not remember a delete choice', async () => {
    const prompt=await showCompletion('completion-yes-'+width,width);
    await cdp.evaluate("document.querySelector('.completion-remember input').click(); document.querySelector('[data-focus-key=\"completion:yes\"]').click()"); await settle();
    const message=await cdp.evaluate("window.__messages.filter(message=>message.type==='resolveCompletion').at(-1)");
    assert.deepEqual(message,{type:'resolveCompletion',completionId:prompt.completionId,revision:prompt.revision,deleteRequest:true,rememberChoice:true});
    await completionAck(prompt,{success:false,error:'The request could not be deleted.'});
    await cdp.evaluate("window.__setReview({...window.__review,busy:true})"); await settle();
    assert.equal((await completionSnapshot()).yesDisabled,true,'Busy review cannot submit deletion');
    await cdp.evaluate("window.__setReview({...window.__review,busy:false,revision:'changed-after-completion'})"); await settle();
    assert.equal((await completionSnapshot()).yesDisabled,true,'Stale completion cannot delete a changed request');
    const count=await cdp.evaluate("window.__messages.filter(message=>message.type==='resolveCompletion').length");
    await cdp.evaluate("document.querySelector('[data-focus-key=\"completion:yes\"]').click()"); await settle();
    assert.equal(await cdp.evaluate("window.__messages.filter(message=>message.type==='resolveCompletion').length"),count);
    await cdp.evaluate("document.querySelector('[data-focus-key=\"completion:close\"]').click()"); await settle();
    const dismissal=await cdp.evaluate("window.__messages.filter(message=>message.type==='resolveCompletion').at(-1)");
    assert.deepEqual(dismissal,{type:'resolveCompletion',completionId:prompt.completionId,revision:prompt.revision,deleteRequest:false,rememberChoice:false},'Close keeps the request without persisting the checkbox');
    await completionAck(prompt,{success:true}); assert.equal(await completionSnapshot(),null);
    const escape=await showCompletion('completion-escape-'+width,width);
    await cdp.evaluate("document.querySelector('.completion-remember input').click(); document.querySelector('.completion-dialog').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))"); await settle();
    assert.deepEqual(await cdp.evaluate("window.__messages.filter(message=>message.type==='resolveCompletion').at(-1)"),{type:'resolveCompletion',completionId:escape.completionId,revision:escape.revision,deleteRequest:false,rememberChoice:false});
    await completionAck(escape,{success:true}); await resetFixture(width);
  });
  await runTest(width + 'px: invalid RR exposes a direct Delete this RR action below Open RR as JSON', async () => {
    await resetFixture(width);
    await cdp.evaluate("window.__setReview({...window.__review,revision:'',files:[],error:'The request could not be parsed.'})"); await settle();
    const actions=await cdp.evaluate(`(() => {const open=document.querySelector('[data-focus-key="empty:source"]'), remove=document.querySelector('[data-focus-key="empty:delete-request"]');if(!open||!remove)return null;const a=open.getBoundingClientRect(),b=remove.getBoundingClientRect();return {label:remove.textContent,openBottom:a.bottom,deleteTop:b.y,disabled:remove.disabled};})()`);
    assert.ok(actions); assert.equal(actions.label,'Delete this RR'); assert.equal(actions.disabled,false);
    assert.ok(actions.deleteTop>=actions.openBottom,'Delete this RR is below Open RR as JSON');
    await cdp.evaluate("document.querySelector('[data-focus-key=\"empty:delete-request\"]').click()"); await settle();
    assert.deepEqual(await cdp.evaluate("window.__messages.filter(message=>message.type==='deleteRequest').at(-1)"),{type:'deleteRequest'});
    await resetFixture(width);
  });
}

async function splitSnapshot() {
  return cdp.evaluate(`(() => {
    const separator=document.querySelector('.pane-splitter'), header=document.querySelector('.comparison-header'), scroll=document.querySelector('[data-scroll-area]');
    const box=separator.getBoundingClientRect(), left=header.children[0].getBoundingClientRect(), right=header.children[1].getBoundingClientRect();
    const rail=document.querySelector('.action-gutter').getBoundingClientRect(), overview=document.querySelector('.change-scrollbar').getBoundingClientRect();
    return {role:separator.getAttribute('role'),orientation:separator.getAttribute('aria-orientation'),
      value:Number(separator.getAttribute('aria-valuenow')),min:Number(separator.getAttribute('aria-valuemin')),max:Number(separator.getAttribute('aria-valuemax')),
      x:box.x+box.width/2,y:Math.min(24,box.bottom-2),available:scroll.clientWidth,
      splitter:{x:box.x,right:box.right,width:box.width},overview:{x:overview.x,right:overview.right,width:overview.width},
      left:left.width,right:right.width,divider:right.x,rail:rail.width,ratio:(left.width-rail.width)/(scroll.clientWidth-rail.width),
      saved:window.__savedState.splitRatio,dragging:document.querySelector('.review-app').classList.contains('resizing-panes'),
      sourceWidths:Array.from(document.querySelectorAll('.code-side .code-source'),node=>({side:node.closest('.code-side').classList.contains('right')?'right':'left',width:node.clientWidth,scrollWidth:node.scrollWidth})),
      headerFit:Array.from(header.querySelectorAll('.summary .badge,.file-actions .button,.quick-review-toggle,.clean-request'),node=>{const r=node.getBoundingClientRect(),pane=node.closest('.pane-banner').getBoundingClientRect();return r.x>=pane.x-1&&r.right<=pane.right+1;})};
  })()`);
}
async function dragSplitter(ratio, cancel = false, refresh = false) {
  const start=await splitSnapshot();
  const x=start.rail+(start.available-start.rail)*ratio;
  await cdp.evaluate("document.querySelector('.pane-splitter').addEventListener('pointerdown',event=>window.__splitPointer=event.pointerId,{once:true})");
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,x:start.x,y:start.y});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',button:'left',buttons:1,x,y:start.y});
  await settle();
  if(cancel) await cdp.evaluate("document.querySelector('.pane-splitter').dispatchEvent(new PointerEvent('pointercancel',{pointerId:window.__splitPointer,bubbles:true}))");
  if(refresh) await cdp.evaluate("window.__setReview(structuredClone(window.__review))");
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x,y:start.y});
  await settle();
  return splitSnapshot();
}
async function splitKey(key, shiftKey = false) {
  await cdp.evaluate("(() => {const separator=document.querySelector('.pane-splitter');separator.focus({preventScroll:true});separator.dispatchEvent(new KeyboardEvent('keydown',"+JSON.stringify({key,shiftKey,bubbles:true,cancelable:true})+"));})()");
  await settle(); return splitSnapshot();
}
async function resetSplit() {
  const point=await splitSnapshot();
  for(const clickCount of [1,2]) {
    await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount,x:point.x,y:point.y});
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount,x:point.x,y:point.y});
  }
  await settle();
}
function assertSplitGeometry(value) {
  assert.equal(value.role,'separator'); assert.equal(value.orientation,'vertical');
  assert.equal(value.splitter.width,6,'The resize hitbox stays six pixels wide');
  assert.equal(value.overview.width,15,'The scroll rail stays fifteen pixels wide');
  assert.ok(Math.abs((value.overview.x+value.overview.right)/2-value.divider)<.6,'The scroll rail is centered on the column divider');
  assert.ok(Math.abs(value.splitter.right-value.overview.x)<.6,'Resize and scroll hitboxes are adjacent without overlap');
  assert.ok(Math.abs(value.left+value.right-value.available)<1.1,'Both panes fill the comparison width');
  assert.ok(value.headerFit.every(Boolean),'Status badges and action buttons remain within their assigned panes');
  for(const source of value.sourceWidths) {
    assert.ok(source.width>=79,'Minimum pane widths leave readable code beside the fixed rail');
    assert.ok(source.scrollWidth<=source.width+1,'Resizing never hides code horizontally');
  }
}
async function assertMatchingContextWraps() {
  const rows=await cdp.evaluate(`(() => {
    const data=[];
    for(const row of document.querySelectorAll('.diff-row')) {
      const left=row.querySelector('.code-side.left.context .code-text'),right=row.querySelector('.code-side.right.context .code-text');
      if(!left||!right||left.textContent!==right.textContent||left.textContent.length<12)continue;
      const measure=node=>{const box=node.getBoundingClientRect(),range=document.createRange();range.selectNodeContents(node);return {width:node.closest('.code-source').getBoundingClientRect().width,fragments:Array.from(range.getClientRects(),r=>({x:r.x-box.x,y:r.y-box.y,width:r.width,height:r.height}))};};
      data.push({left:measure(left),right:measure(right)});
    }
    return data;
  })()`);
  assert.ok(rows.length>50,'Many identical unchanged rows exercise paired wrapping');
  for(const row of rows) {
    assert.ok(Math.abs(row.left.width-row.right.width)<.1,'Original and proposed source surfaces have exactly matching widths');
    assert.equal(row.left.fragments.length,row.right.fragments.length,'Identical context wraps into the same number of visual fragments');
    for(let index=0;index<row.left.fragments.length;index++)for(const key of ['x','y','width','height']) {
      assert.ok(Math.abs(row.left.fragments[index][key]-row.right.fragments[index][key])<.2,'Identical context has matching wrapped glyph '+key);
    }
  }
}
async function reloadPreview(stateOverride,messagesBeforeState=[]) {
  await cdp.evaluate('window.__reloadMarker=true');
  await cdp.send('Page.reload',{ignoreCache:true});
  const deadline=Date.now()+6000;
  while(Date.now()<deadline) {
    if(await cdp.evaluate("Boolean(!window.__reloadMarker&&window.__messages?.some(message=>message.type==='ready'))"))break;
    await delay(40);
  }
  for(const message of messagesBeforeState)await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify(message)+'}))');
  await cdp.evaluate(stateOverride ? "window.__setReview("+JSON.stringify(stateOverride)+")" : "window.__setReview(structuredClone(window.__fixture))"); await settle();
}
async function runSplitterTests(width) {
  const allowedRatio=(value,requested)=>Math.max(value.min/100,Math.min(value.max/100,requested));
  await resetFixture(width); await resetSplit();
  await runTest(width+'px: dragging the central divider resizes every paired row and keeps the fixed action rail',async()=>{
    const before=await splitSnapshot(), text=await cdp.evaluate("JSON.stringify(window.__review)");
    const moved=await dragSplitter(.35);
    assertSplitGeometry(moved); assert.ok(moved.left<before.left-.5); assert.ok(moved.right>before.right+.5);
    assert.ok(Math.abs(moved.ratio-allowedRatio(moved,.35))<.006,'Dragging stops at the exposed width limit when needed');
    assert.ok(Math.abs(moved.rail-before.rail)<.6,'The action rail retains its fixed width');
    assert.ok(Math.abs(moved.saved-moved.ratio)<.002); assert.equal(moved.dragging,false);
    assertAligned(await geometry()); await assertTextProjection(); await assertMatchingContextWraps();
    assert.equal(await cdp.evaluate("JSON.stringify(window.__review)"),text,'Pane resizing cannot alter review content or decisions');
    assert.equal(await cdp.evaluate("window.__messages.filter(message=>['decide','editAndAccept','undo'].includes(message.type)).length"),0);
    await screenshot('comparison-'+width+'-resized-panes');
    const cancelled=await dragSplitter(.52,true);
    assert.ok(Math.abs(cancelled.ratio-moved.ratio)<.002,'Pointer cancellation restores the pre-drag ratio');
    assert.equal(cancelled.dragging,false);
    const refreshed=await dragSplitter(.4,false,true);
    assert.ok(Math.abs(refreshed.ratio-allowedRatio(refreshed,.4))<.006,'A host refresh safely retains the drag within the exposed width limits');
    assert.equal(refreshed.dragging,false); assertAligned(await geometry());
    await resetSplit();
  });
  await runTest(width+'px: divider keyboard controls honor minimum widths and double-click restores equal panes',async()=>{
    let current=await splitKey('ArrowLeft');
    assert.ok(Math.abs(current.ratio-allowedRatio(current,.48))<.006);
    const previousRatio=current.ratio;
    current=await splitKey('ArrowLeft',true);
    assert.ok(current.ratio<=previousRatio,'Shift+Left moves toward the left width limit');
    assert.ok(Math.abs(current.ratio-allowedRatio(current,previousRatio-.1))<.006);
    current=await splitKey('Home'); assertSplitGeometry(current);
    assert.ok(Math.abs(current.ratio*100-current.min)<1);
    current=await splitKey('End'); assertSplitGeometry(current);
    assert.ok(Math.abs(current.ratio*100-current.max)<1);
    assertAligned(await geometry()); await assertTextProjection();
    await resetSplit(); current=await splitSnapshot();
    assert.ok(Math.abs(current.ratio-.5)<.002,'Double-click resets to an even split');
    assert.equal(current.saved,.5);
  });
  await runTest(width+'px: resizing an inline draft preserves its caret, grows its height, and survives preview reload',async()=>{
    await openEdit('grow');
    const draft='Long proposed line: '+'wide_code '.repeat(45)+'\nSecond line.\n';
    await writeDraft(draft);
    await cdp.evaluate("(() => {const area=document.querySelector('.pending-editor textarea');area.setSelectionRange(7,19);area.dispatchEvent(new Event('select'));window.__splitDraftNode=area;})()");
    const before=await editSnapshot(), original=await originalProjection();
    const oldHeight=await cdp.evaluate("document.querySelector('.pending-editor textarea').getBoundingClientRect().height");
    const moved=await dragSplitter(.35);
    const after=await editSnapshot();
    assert.equal(after.draft,draft); assert.deepEqual(after.selection,before.selection);
    assert.equal(await cdp.evaluate("window.__splitDraftNode===document.querySelector('.pending-editor textarea')"),true,'Dragging does not replace the focused input DOM');
    assert.equal(after.focused,'edit:draft'); assert.equal(await originalProjection(),original);
    const newHeight=await cdp.evaluate("document.querySelector('.pending-editor textarea').getBoundingClientRect().height");
    assert.ok((newHeight-oldHeight)*(after.area.width-before.area.width)<0,'Draft height reflows inversely with the shared source width');
    assert.ok(after.area.scrollWidth<=after.area.width+1); assertAligned(await geometry());
    await cdp.evaluate("window.__setReview(structuredClone(window.__review))"); await settle();
    assert.equal((await editSnapshot()).draft,draft); assert.deepEqual((await editSnapshot()).selection,before.selection);
    assert.ok(Math.abs((await splitSnapshot()).ratio-moved.ratio)<.002);
    await editorKey('Escape'); await reloadPreview();
    const reloaded=await splitSnapshot();
    assert.ok(Math.abs(reloaded.ratio-moved.ratio)<.002,'The saved pane ratio restores after the preview webview reloads');
    assertAligned(await geometry()); await assertTextProjection();
    await resetSplit(); await resetFixture(width);
  });
}

async function viewportSnapshot() {
  return cdp.evaluate(`(() => {
    const scroll=document.querySelector('[data-scroll-area]'); if(!scroll)return null;
    const top=scroll.getBoundingClientRect().top;
    const anchor=Array.from(scroll.querySelectorAll('[data-row-key]')).find(row=>row.getBoundingClientRect().bottom>top);
    return {top:scroll.scrollTop,key:anchor?.dataset.rowKey,offset:anchor?anchor.getBoundingClientRect().top-top:0,viewportTop:top,height:scroll.clientHeight};
  })()`);
}
async function assertViewportPreserved(before) {
  const current=await viewportSnapshot(); assert.ok(current);
  const anchor=await cdp.evaluate(`(() => {const scroll=document.querySelector('[data-scroll-area]'),row=Array.from(scroll.querySelectorAll('[data-row-key]')).find(node=>node.dataset.rowKey===${JSON.stringify(before.key)});return row?row.getBoundingClientRect().top-scroll.getBoundingClientRect().top:null;})()`);
  if(anchor!==null) assert.ok(Math.abs(anchor-before.offset)<1.1,'The same visible source row retains its viewport offset');
  else assert.ok(Math.abs(current.top-before.top)<1.1,'A removed anchor falls back to the previous scroll offset');
}
async function overviewSnapshot() {
  return cdp.evaluate(`(() => {
    const rail=document.querySelector('.change-scrollbar'),thumb=rail.querySelector('.change-scrollbar-thumb'),scroll=document.querySelector('[data-scroll-area]');
    const rect=node=>{const r=node.getBoundingClientRect();return{x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height};};
    return {rail:rect(rail),thumb:rect(thumb),scroll:rect(scroll),top:scroll.scrollTop,max:scroll.scrollHeight-scroll.clientHeight,
      role:rail.getAttribute('role'),orientation:rail.getAttribute('aria-orientation'),value:Number(rail.getAttribute('aria-valuenow')),
      controls:rail.getAttribute('aria-controls'),scrollId:scroll.id,nativeWidth:scroll.offsetWidth-scroll.clientWidth,
      markers:Array.from(rail.querySelectorAll('.change-scrollbar-marker'),node=>({id:node.dataset.overviewTarget,kind:node.classList.contains('removed')?'removed':'added',color:getComputedStyle(node).backgroundColor,rect:rect(node)}))};
  })()`);
}
async function runGroupedRequestTests(width) {
  await resetFixture(width);
  await runTest(width+'px: multiline request entries remain atomic blocks with one action pair and exact editable drafts',async()=>{
    const baseline='Heading.\nDelete first.\nDelete second.\nMiddle.\n'+Array.from({length:105},(_,index)=>'Unchanged group context '+index+'\n').join('');
    const document=parseRequestDocument(JSON.stringify({path:fixture.files[0].path,request:[
      {line:2,before:'Delete first.\nDelete second.',after:null,status:'pending'},
      {line:4,before:null,after:'First addition.\n\nSecond addition.\n',status:'pending',reason:''},
      {line:4,before:'Middle.',after:'New middle.\nContinued.',status:'pending',reason:'Keep the paragraph together.'}
    ]}));
    const resolved=resolveRequest(document,baseline,baseline);
    assert.equal(resolved.hunks.length,3,'Production resolver emits one hunk per multiline entry');
    const state={...structuredClone(fixture),files:[{path:fixture.files[0].path,before:resolved.file.before,
      hunks:resolved.hunks.map(hunk=>{const preview={...hunk,after:hunk.displayAfter??hunk.after};return {...preview,
        decision:resolved.decisions[hunk.id],explanation:document.request[resolved.entryIndexByHunkId[hunk.id]].reason,
        inlineChanges:computeInlineChanges(preview, 40, fixture.files[0].path)};})}]};
    await cdp.evaluate('window.__setReview('+JSON.stringify(state)+')');await settle();
    const controls=id=>cdp.evaluate(`(() => {const block=Array.from(document.querySelectorAll('[data-overview-hunk]')).find(node=>node.dataset.overviewHunk===${JSON.stringify(id)});const why=block.querySelector('.why-toggle');return {accept:block.querySelectorAll('.button-accept').length,ignore:Array.from(block.querySelectorAll('button')).filter(button=>button.textContent==='Ignore').length,undo:Array.from(block.querySelectorAll('button')).filter(button=>button.textContent==='Undo').length,rows:block.querySelectorAll('.diff-row').length,height:block.getBoundingClientRect().height,why:why?{disabled:why.disabled,visibility:getComputedStyle(why).visibility,color:getComputedStyle(why).color,background:getComputedStyle(why).backgroundColor}:null};})()`);
    for(const hunk of state.files[0].hunks){const buttons=await controls(hunk.id);assert.equal(buttons.accept,1);assert.equal(buttons.ignore,1);assert.ok(buttons.rows>=2,'A multiline group has several source rows but one decision pair');if(!hunk.explanation){assert.equal(buttons.why.disabled,false);assert.equal(buttons.why.visibility,'visible');assert.notEqual(buttons.why.color,'rgba(0, 0, 0, 0)');}}
    await assertTextProjection();assertAligned(await geometry());await assertMatchingContextWraps();
    const inserted=state.files[0].hunks.find(hunk=>resolved.entryIndexByHunkId[hunk.id]===1);
    const beforeEdit=await controls(inserted.id);
    await openEdit(inserted.id,'click',2);
    assert.ok(Math.abs((await controls(inserted.id)).height-beforeEdit.height)<.6,'Opening a multiline insertion adds no extra blank visual row');
    const draft=await editSnapshot();assert.equal(draft.draft,document.request[1].after,'The complete multiline draft preserves its intentional terminal blank line');
    assertInlineEditor(draft,width);
    await editorKey('Enter',{ctrlKey:true});
    const saved=await cdp.evaluate("window.__messages.filter(message=>message.type==='editAndAccept').at(-1)");
    assert.equal(saved.draft,document.request[1].after,'Saving the full block does not strip its intentional terminal blank line');
    await editAck(saved,{success:false,error:'Test host retains this draft for cancellation.'});await editorKey('Escape');
    for(const hunk of state.files[0].hunks) {
      await clickDecision(hunk.id,'accept');
      const decisions=await cdp.evaluate('window.__review.files[0].hunks.map(hunk=>({id:hunk.id,decision:hunk.decision}))');
      assert.deepEqual(decisions,state.files[0].hunks.map(item=>({id:item.id,decision:item.id===hunk.id?'accepted':'pending'})),'Accept applies the complete selected group only');
      assert.equal((await controls(hunk.id)).undo,1);await assertTextProjection();assertAligned(await geometry());
      await clickUndo(hunk.id);const restored=await controls(hunk.id);assert.equal(restored.accept,1);assert.equal(restored.ignore,1);
      assert.equal(await cdp.evaluate("window.__review.files[0].hunks.every(hunk=>hunk.decision==='pending')"),true,'Undo restores exactly that grouped proposal');
      await assertTextProjection();assertAligned(await geometry());
    }
    await screenshot('comparison-'+width+'-multiline-groups');await resetFixture(width);
  });
}

async function runUnterminatedAppendTests(width) {
  await resetFixture(width);
  await runTest(width+'px: appending blank or trailing-blank blocks after an unterminated EOF preserves every editable row',async()=>{
    for(const after of ['', 'first\n']) {
      const baseline='tail';
      const document=parseRequestDocument(JSON.stringify({path:fixture.files[0].path,request:[{line:2,before:null,after,status:'pending'}]}));
      const resolved=resolveRequest(document,baseline,baseline), hunk=resolved.hunks[0];
      const preview={...hunk,after:hunk.displayAfter??hunk.after};
      const state={...structuredClone(fixture),files:[{path:fixture.files[0].path,before:baseline,hunks:[{...preview,decision:'pending',inlineChanges:computeInlineChanges(preview, 40, fixture.files[0].path)}]}]};
      await cdp.evaluate('window.__setReview('+JSON.stringify(state)+')');await settle();
      const block=()=>cdp.evaluate(`(() => {const group=Array.from(document.querySelectorAll('[data-overview-hunk]')).find(node=>node.dataset.overviewHunk===${JSON.stringify(hunk.id)});if(!group)return null;return {rows:group.querySelectorAll('.diff-row').length,accept:group.querySelectorAll('.button-accept').length,ignore:Array.from(group.querySelectorAll('button')).filter(node=>node.textContent==='Ignore').length,undo:Array.from(group.querySelectorAll('button')).filter(node=>node.textContent==='Undo').length,right:Array.from(group.querySelectorAll('.code-side.right[data-line] .code-text'),node=>node.textContent.replace(/\u200b/g,'')),numbers:Array.from(group.querySelectorAll('.code-side.right[data-line]'),node=>Number(node.dataset.line))};})()`);
      const projection=side=>cdp.evaluate(`Array.from(document.querySelectorAll('.code-side.${side}[data-line] .code-text'),node=>node.textContent.replace(/\u200b/g,''))`);
      let current=await block();assert.ok(current,'An empty appended logical line still has a visible review group');
      assert.equal(current.rows,hunk.newLines);assert.deepEqual(current.right,after.split('\n'));
      assert.deepEqual(current.numbers,after.split('\n').map((_,index)=>2+index));assert.equal(current.accept,1);assert.equal(current.ignore,1);
      assert.deepEqual(await projection('left'),baseline.split('\n'));
      assert.deepEqual(await projection('right'),resolved.file.after.split('\n'),'The entire preview contains each physical source line once');
      assert.equal(await cdp.evaluate("document.querySelector('.eof-side.right')?.textContent||''"),'','The appended physical newline removes the right-side missing-newline warning');
      await openEdit(hunk.id);
      assert.equal((await editSnapshot()).draft,after,'The EOF append editor preserves the exact logical block');
      assert.equal(await cdp.evaluate("document.querySelector('.pending-editor').classList.contains('added')"),true,'A blank inserted line remains an addition when focused');
      await editorKey('Escape');
      await clickDecision(hunk.id,'accept');current=await block();assert.equal(current.rows,hunk.newLines);assert.equal(current.undo,1);
      assert.deepEqual(current.right,after.split('\n'));
      assert.deepEqual(await projection('left'),resolved.file.after.split('\n'),'Accept shows every appended physical line once in the original');
      assert.deepEqual(await projection('right'),resolved.file.after.split('\n'));
      await clickUndo(hunk.id);assert.equal((await block()).accept,1);assert.deepEqual(await projection('right'),resolved.file.after.split('\n'));
      await clickDecision(hunk.id,'ignore');current=await block();assert.equal(current.undo,1);assert.deepEqual(current.right,[]);
      assert.deepEqual(await projection('left'),['tail']);assert.deepEqual(await projection('right'),['tail']);
      await clickUndo(hunk.id);assert.deepEqual((await block()).right,after.split('\n'));
      assert.deepEqual(await projection('right'),resolved.file.after.split('\n'));
    }
    await resetFixture(width);
  });
}

async function runNavigationTests(width) {
  await resetFixture(width);
  await runTest(width+'px: Accept and Undo preserve the visible source through busy and temporary empty states',async()=>{
    await cdp.evaluate("document.querySelector('[data-scroll-area]').scrollTop=700;window.__deferDecisions=true"); await settle();
    try {
      for(const undo of [false,true]) {
        const before=await viewportSnapshot(); assert.ok(before.top>0);
        await cdp.evaluate("window.__decisionRows=Array.from(document.querySelectorAll('.diff-row'));window.__decisionScroll=document.querySelector('[data-scroll-area]');window.__cachedContext=Array.from(document.querySelectorAll('[data-row-key]')).find(row=>row.querySelector('.code-side.left.context')&&row.getBoundingClientRect().top>window.__decisionScroll.getBoundingClientRect().top)");
        if(undo)await clickUndo('delete'); else await clickDecision('delete','accept');
        assert.equal(await cdp.evaluate("window.__decisionScroll===document.querySelector('[data-scroll-area]')&&window.__decisionRows.every((row,index)=>row===document.querySelectorAll('.diff-row')[index])"),true,'A decision click locks controls without replacing rows');
        await assertViewportPreserved(before);
        await cdp.evaluate("window.dispatchEvent(new MessageEvent('message',{data:{type:'busy',busy:true}}))"); await settle();
        await assertViewportPreserved(before);
        const next=await cdp.evaluate('structuredClone(window.__review)'); next.busy=false;
        next.files[0].hunks.find(hunk=>hunk.id==='delete').decision=undo?'pending':'accepted';
        await cdp.evaluate('window.__setReview('+JSON.stringify({...next,files:[],busy:true})+')');await settle();
        assert.equal(await viewportSnapshot(),null,'The intermediate empty state has no comparison surface');
        await cdp.evaluate('window.__setReview('+JSON.stringify(next)+')');await settle();
        await assertViewportPreserved(before); assertAligned(await geometry()); await assertTextProjection();
        assert.equal(await cdp.evaluate("Array.from(document.querySelectorAll('[data-row-key]')).find(row=>row.dataset.rowKey===window.__cachedContext.dataset.rowKey)===window.__cachedContext"),true,'An unaffected context row is reused after the final host state');
        assert.equal(await cdp.evaluate('document.activeElement.dataset.focusKey'),fixture.files[0].path+':delete:'+(undo?'accept':'undo'),'The final state restores focus to the acted-on hunk');
        assert.ok((await viewportSnapshot()).top>0,'The final state does not jump to the top');
      }
    } finally {await cdp.evaluate('window.__deferDecisions=false');}
    await resetFixture(width);
  });
  await runTest(width+'px: closing and reopening a review preserve the viewport when the header height changes',async()=>{
    await cdp.evaluate("document.querySelector('[data-scroll-area]').scrollTop=700");await settle();
    const before=await viewportSnapshot();
    await cdp.evaluate("window.__setReview({...window.__review,closed:true})");await settle();
    const closed=await viewportSnapshot(); assert.ok(closed.viewportTop>before.viewportTop,'The closed notice changes the comparison viewport height');
    await assertViewportPreserved(before);
    await cdp.evaluate("window.__setReview({...window.__review,closed:false})");await settle();
    await assertViewportPreserved(before); assert.equal((await viewportSnapshot()).viewportTop,before.viewportTop);
    await resetFixture(width);
  });
  await runTest(width+'px: the fifteen-pixel change rail locates pending edits and supports real pointer, wheel, and keyboard scrolling',async()=>{
    await cdp.evaluate("(() => {const scroll=document.querySelector('[data-scroll-area]');scroll.scrollTop=scroll.scrollHeight;})()");await settle();
    let snap=await overviewSnapshot();
    assert.equal(snap.rail.width,15);assert.equal(snap.role,'scrollbar');assert.equal(snap.orientation,'vertical');assert.equal(snap.controls,snap.scrollId);
    assert.equal(snap.nativeWidth,0,'The central rail replaces the native scrollbar');
    assert.ok(Math.abs(snap.rail.y-snap.scroll.y)<.6&&Math.abs(snap.rail.height-snap.scroll.height)<.6,'The rail follows the full comparison viewport');
    assert.deepEqual(snap.markers.map(marker=>marker.id+':'+marker.kind).sort(),['delete:removed','grow:added','grow:removed','insert:added','shrink:added','shrink:removed']);
    const rgb=color=>color.match(/[\d.]+/g).slice(0,3).map(Number);
    for(const marker of snap.markers){const [red,green]=rgb(marker.color);assert.ok(marker.kind==='removed'?red>green:green>red,'Removed/added markers use red/green colors');}
    const marker=snap.markers.find(item=>item.id==='shrink'&&item.kind==='added'), point={x:marker.rect.x+marker.rect.width/2,y:marker.rect.y+Math.min(1.5,marker.rect.height/2)};
    assert.equal(await cdp.evaluate('document.elementFromPoint('+point.x+','+point.y+').dataset.overviewTarget'),'shrink','The marker click targets an exposed marker outside the thumb');
    await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});await settle();
    const targetOffset=await cdp.evaluate("document.querySelector('[data-overview-hunk=shrink]').getBoundingClientRect().top-document.querySelector('[data-scroll-area]').getBoundingClientRect().top");
    assert.ok(Math.abs(targetOffset-40)<1.1,'Clicking a marker brings its pending change into view');
    snap=await overviewSnapshot();assert.ok(Math.abs(snap.value-snap.top)<1.1);
    const start=await cdp.evaluate(`(() => {const thumb=document.querySelector('.change-scrollbar-thumb'),r=thumb.getBoundingClientRect();for(let fraction=.9;fraction>.05;fraction-=.1){const p={x:r.x+r.width/2,y:r.y+r.height*fraction};if(document.elementFromPoint(p.x,p.y)===thumb)return p;}throw new Error('Scrollbar thumb has no usable drag area');})()`);
    const target={x:start.x,y:Math.min(snap.rail.bottom-5,start.y+70)};
    await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...start});
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',button:'left',buttons:1,...target});
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...target});await settle();
    const dragged=await overviewSnapshot();assert.ok(dragged.top>snap.top+50,'Dragging the actual thumb scrolls the document');
    assert.ok(dragged.thumb.y>snap.thumb.y,'The thumb follows the new scroll offset');
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseWheel',x:dragged.rail.x+dragged.rail.width/2,y:dragged.rail.y+dragged.rail.height/2,deltaX:0,deltaY:120});await settle();
    const wheeled=await overviewSnapshot();assert.ok(Math.abs(wheeled.top-Math.min(wheeled.max,dragged.top+120))<1.1,'Mouse wheel over the rail scrolls the comparison');
    await cdp.evaluate("document.querySelector('.change-scrollbar').focus({preventScroll:true})");
    await nativeEditorKey('Home');assert.equal((await overviewSnapshot()).top,0);
    await nativeEditorKey('ArrowDown');assert.equal((await overviewSnapshot()).top,22);
    await nativeEditorKey('PageDown');assert.ok((await overviewSnapshot()).top>200);
    await nativeEditorKey('End');const ended=await overviewSnapshot();assert.ok(Math.abs(ended.top-ended.max)<1.1);
    assert.equal(await cdp.evaluate("window.__messages.filter(message=>['decide','undo','editAndAccept'].includes(message.type)).length"),0,'Rail navigation cannot submit review decisions');
    await screenshot('comparison-'+width+'-change-scrollbar');
    await cdp.evaluate("document.querySelector('[data-scroll-area]').scrollTop=0");await settle();
    await resetFixture(width);
  });
  for (const unified of [false, true]) {
    if (unified) await toggleLayout();
    await runTest(width+'px '+(unified?'unified':'side-by-side')+': the change rail shows Accept in green, Ignore in red, and restores pending markers on Undo', async () => {
      const pending = await overviewSnapshot();
      const pendingKinds = id => pending.markers.filter(marker => marker.id === id).map(marker => marker.kind);
      const slots = Object.fromEntries(['removed','added'].map(kind => [kind, pending.markers.find(marker => marker.kind === kind)]));
      const assertResolvedMarker = async (id, kind) => {
        const markers = (await overviewSnapshot()).markers.filter(marker => marker.id === id);
        assert.deepEqual(markers.map(marker => marker.kind), [kind]);
        assert.equal(markers[0].color, slots[kind].color, 'Resolved markers use the original red or green color');
        assert.equal(markers[0].rect.x, slots.removed.rect.x, 'Resolved markers start at the left edge of the rail');
        assert.equal(markers[0].rect.width, slots.removed.rect.width + slots.added.rect.width, 'Resolved markers fill both color channels');
      };
      for (const [id, decision, kind] of [
        ['grow','accept','added'], ['grow','ignore','removed'],
        ['delete','accept','added'], ['insert','ignore','removed']
      ]) {
        await clickDecision(id, decision);
        await assertResolvedMarker(id, kind);
        await clickUndo(id);
        assert.deepEqual((await overviewSnapshot()).markers.filter(marker => marker.id === id).map(marker => marker.kind), pendingKinds(id));
      }
      await clickDecision('grow','accept');
      await clickDecision('delete','accept');
      await clickDecision('insert','ignore');
      await clickDecision('shrink','ignore');
      const currentText = (await originalProjection()) + '\n';
      await cdp.evaluate("window.__setReview({...window.__review, closed:true, files:[{...window.__review.files[0], currentText:" + JSON.stringify(currentText) + "}]});document.querySelector('[data-scroll-area]').scrollTop=document.querySelector('[data-scroll-area]').scrollHeight;window.__messages=[]");
      await settle();
      assert.deepEqual((await overviewSnapshot()).markers.map(marker => marker.id + ':' + marker.kind).sort(),
        ['delete:added','grow:added','insert:removed','shrink:removed']);
      const marker = (await overviewSnapshot()).markers.find(item => item.id === 'shrink');
      const point = {x: marker.rect.x + marker.rect.width / 2, y: marker.rect.y + marker.rect.height / 2};
      assert.equal(await cdp.evaluate('document.elementFromPoint('+point.x+','+point.y+').dataset.overviewTarget'), 'shrink');
      await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});
      await settle();
      const offset = await cdp.evaluate("document.querySelector('[data-overview-hunk=shrink]').getBoundingClientRect().top-document.querySelector('[data-scroll-area]').getBoundingClientRect().top");
      assert.ok(Math.abs(offset-40)<1.1, 'Clicking a marker still locates its change after review is complete');
      assert.equal(await cdp.evaluate("window.__messages.filter(message=>['decide','undo','editAndAccept'].includes(message.type)).length"),0);
      await resetFixture(width);
    });
    if (unified) await toggleLayout();
  }
}

async function toggleLayout() {
  await cdp.evaluate("window.dispatchEvent(new MessageEvent('message',{data:{type:'toggleLayout'}}))");await settle();
}
async function unifiedSnapshot() {
  return cdp.evaluate(`(() => {
    const visible=node=>Boolean(node&&node.getClientRects().length&&node.getBoundingClientRect().width>0);
    const rail=document.querySelector('.change-scrollbar').getBoundingClientRect(),scroll=document.querySelector('[data-scroll-area]').getBoundingClientRect();
    return {unified:document.querySelector('.review-app').classList.contains('layout-unified'),saved:window.__savedState.layout,
      dividerVisible:visible(document.querySelector('.pane-splitter')),rail:{width:rail.width,right:rail.right},scrollRight:scroll.right,
      leftContext:Array.from(document.querySelectorAll('.code-side.left.context .code-text')).filter(visible).length,
      rightContext:Array.from(document.querySelectorAll('.code-side.right.context .code-text')).filter(visible).length,
      hunks:Array.from(document.querySelectorAll('.hunk'),block=>({id:block.dataset.overviewHunk,
        sides:Array.from(block.querySelectorAll('.code-side.removed,.code-side.added')).filter(visible).map(node=>node.classList.contains('removed')?'removed':'added'),
        actions:Array.from(block.querySelectorAll('.inline-actions button')).filter(node=>visible(node)&&getComputedStyle(node).color!=='rgba(0, 0, 0, 0)').map(node=>node.textContent)}))};
  })()`);
}
async function runUnifiedTests(width) {
  await resetFixture(width);
  await runTest(width+'px: unified layout shows context once and keeps grouped deletion actions and the right-hand rail',async()=>{
    await toggleLayout();let value=await unifiedSnapshot();
    assert.equal(value.unified,true);assert.equal(value.saved,'unified');assert.equal(value.dividerVisible,false);
    assert.equal(value.rail.width,15);assert.ok(Math.abs(value.rail.right-value.scrollRight)<.6,'Unified scrollbar hugs the right edge');
    assert.equal(value.leftContext,0);assert.ok(value.rightContext>100,'Each unchanged context row is visible once');
    for(const hunk of fixture.files[0].hunks) {
      const rendered=value.hunks.find(item=>item.id===hunk.id);
      assert.deepEqual(rendered.sides,[...Array(hunk.oldLines).fill('removed'),...Array(hunk.newLines).fill('added')],'A unified block places removed lines before added lines');
      assert.equal(rendered.actions.filter(label=>label==='Accept').length,1);assert.equal(rendered.actions.filter(label=>label==='Ignore').length,1);
    }
    await clickDecision('delete','accept');value=await unifiedSnapshot();
    assert.deepEqual(value.hunks.find(item=>item.id==='delete').actions,['Undo','.tex','.pdf','.rr.pdf'],'An accepted deletion keeps Undo and the navigation links');
    await clickUndo('delete');assert.equal((await unifiedSnapshot()).hunks.find(item=>item.id==='delete').actions.filter(label=>label==='Accept').length,1);
    await screenshot('comparison-'+width+'-unified');
    await reloadPreview();value=await unifiedSnapshot();assert.equal(value.unified,true,'The selected layout survives preview reload');assert.equal(value.saved,'unified');
    await toggleLayout();assert.equal((await unifiedSnapshot()).unified,false);await resetFixture(width);
  });
  await runTest(width+'px: switching layout preserves an unsaved multiline draft, backward selection, and visible source anchor',async()=>{
    await openEdit('grow');const draft='Unsubmitted multiline draft.\nSecond line.\n';await writeDraft(draft);
    await cdp.evaluate("(() => {const area=document.querySelector('.pending-editor textarea');area.setSelectionRange(1,8,'backward');area.dispatchEvent(new Event('select'));document.querySelector('[data-scroll-area]').scrollTop=700;})()");await settle();
    const before=await viewportSnapshot();
    await toggleLayout();let edit=await editSnapshot();assert.equal(edit.draft,draft);assert.deepEqual(edit.selection,[1,8]);assert.equal(edit.direction,'backward');assert.equal(edit.focused,'edit:draft');
    await assertViewportPreserved(before);
    await toggleLayout();edit=await editSnapshot();assert.equal(edit.draft,draft);assert.deepEqual(edit.selection,[1,8]);assert.equal(edit.direction,'backward');
    await assertViewportPreserved(before);
    assert.equal((await viewportSnapshot()).top, before.top, 'A round trip must not gain a wrapped line');
    for (let turn = 0; turn < 2; turn++) {
      await toggleLayout(); await assertViewportPreserved(before);
      await toggleLayout(); await assertViewportPreserved(before);
    }
    await toggleLayout();
    await cdp.evaluate("document.querySelector('[data-scroll-area]').scrollTop += 158"); await settle();
    const moved = await viewportSnapshot();
    assert.notEqual(moved.key, before.key);
    // The split row contains both sides of the corresponding unified change.
    await toggleLayout(); await assertViewportPreserved({...moved, key: moved.key.replace(/:after$/, '')});
    await toggleLayout(); await assertViewportPreserved(moved);
    assert.equal((await editSnapshot()).draft, draft);
    await toggleLayout(); await editorKey('Escape'); await resetFixture(width);
  });
}

async function runHeaderStabilityTests(width) {
  const snapshot=()=>cdp.evaluate('(() => {const rect=n=>{const r=n.getBoundingClientRect();return {x:r.x,y:r.y,height:r.height,width:r.width};};return {badges:[...document.querySelectorAll(".summary .badge")].map(rect),header:rect(document.querySelector(".comparison-header")),scroll:rect(document.querySelector("[data-scroll-area]"))};})()');
  for(const pending of [true,false]) {
    await resetFixture(width);
    if(!pending) {await cdp.evaluate('(() => {const next=structuredClone(window.__review);next.closed=true;next.files[0].hunks.forEach((h,i)=>h.decision=i%2?"ignored":"accepted");window.__setReview(next);})()');await settle();}
    await runTest(width+'px: repeated layout toggles keep '+(pending?'pending':'closed')+' status badges and header height fixed',async()=>{
      const before=await snapshot();
      for(let count=0;count<6;count++) {
        await toggleLayout();const after=await snapshot();
        for(const [i,badge] of after.badges.entries()) for(const axis of ['x','y','height','width']) {
          assert.ok(Math.abs(badge[axis]-before.badges[i][axis])<.1,'Badge '+i+' '+axis+' moved: '+before.badges[i][axis]+' -> '+badge[axis]);
        }
        assert.ok(Math.abs(after.header.height-before.header.height)<.1,'The comparison header height stays fixed');
        assert.ok(Math.abs(after.scroll.y-before.scroll.y)<.1,'The code viewport starts at the same height');
      }
      await toggleLayout();await screenshot('header-stable-'+width+'-'+(pending?'pending':'closed')+'-unified');
      await toggleLayout();await screenshot('header-stable-'+width+'-'+(pending?'pending':'closed')+'-split');
    });
  }
}

async function runDefaultLayoutTests() {
  await resetFixture(1200);
  const fresh=async state=>{await cdp.evaluate("window.addEventListener('pagehide',()=>sessionStorage.setItem('rr-view-state','{}'),{once:true})");await reloadPreview(state);};
  await runTest('fresh previews honor configured layout and use unified when the setting is absent',async()=>{
    for(const configured of [undefined,'unified','sideBySide']) {
      const next=structuredClone(fixture);if(configured===undefined)delete next.defaultLayout;else next.defaultLayout=configured;
      await fresh(next);const current=await unifiedSnapshot();
      assert.equal(current.unified,configured!=='sideBySide');assert.equal(current.saved,configured==='sideBySide'?'sideBySide':'unified');
      if(configured===undefined){await cdp.evaluate("document.querySelector('[data-scroll-area]').scrollTop=0");await settle();await screenshot('comparison-default-unified-top');}
    }
  });
  await runTest('a preview layout toggle overrides later settings and remains selected after reload',async()=>{
    const configured=structuredClone(fixture);await fresh(configured);
    await toggleLayout();assert.equal((await unifiedSnapshot()).unified,true);
    await cdp.evaluate("window.__setReview({...window.__review,defaultLayout:'unified'})");await settle();
    await cdp.evaluate("window.__setReview({...window.__review,defaultLayout:'sideBySide'})");await settle();
    assert.equal((await unifiedSnapshot()).unified,true,'A settings refresh preserves the chosen preview layout');
    await reloadPreview(configured);assert.equal((await unifiedSnapshot()).unified,true,'Restored unified layout overrides configured side-by-side');
    await toggleLayout();const unifiedDefault={...configured,defaultLayout:'unified'};
    await cdp.evaluate('window.__setReview('+JSON.stringify(unifiedDefault)+')');await settle();
    assert.equal((await unifiedSnapshot()).unified,false);
    await reloadPreview(unifiedDefault);const restored=await unifiedSnapshot();
    assert.equal(restored.unified,false,'Restored side-by-side layout overrides configured unified');assert.equal(restored.saved,'sideBySide');
    await resetFixture(1200);
  });
}

async function runCreateRequestTests() {
  for(const width of [900,400]) {
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:850,deviceScaleFactor:1,mobile:false});
    await cdp.evaluate('window.__createReloadMarker=true');
    await cdp.send('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/create'});
    const deadline=Date.now()+6000;let ready=false;
    while(Date.now()<deadline){if(await cdp.evaluate("Boolean(!window.__createReloadMarker&&window.__createMessages?.some(message=>message.command==='ready'))")){ready=true;break;}await delay(40);}
    assert.equal(ready,true,'The production creation form sends ready');
    const set=async fields=>{await cdp.evaluate('window.__setCreate('+JSON.stringify({type:'state',busy:false,selecting:false,...fields})+')');await settle();};
    const snapshot=()=>cdp.evaluate(`(() => {const ids=['select-original','select-proposed','create-request','cancel'];return {title:document.querySelector('h1').textContent,steps:document.querySelectorAll('.steps li').length,body:document.body.textContent,
      original:document.getElementById('original-path').textContent,proposed:document.getElementById('proposed-path').textContent,output:document.getElementById('output-path').textContent,
      revision:document.getElementById('original-revision').textContent,revisionHidden:document.getElementById('original-revision').hidden,gitNoticeHidden:document.getElementById('git-notice').hidden,
      error:document.getElementById('error-message').textContent,errorHidden:document.getElementById('error-message').hidden,
      buttons:Object.fromEntries(ids.map(id=>{const button=document.getElementById(id),r=button.getBoundingClientRect();return[id,{disabled:button.disabled,label:button.textContent,x:r.x,right:r.right,height:r.height,background:getComputedStyle(button).backgroundColor}];})),
      width:innerWidth,scrollWidth:document.documentElement.scrollWidth,injected:document.querySelectorAll('.path-display img,.path-display svg,.error img').length,xss:window.__xss,messages:window.__createMessages};})()`);
    const click=async id=>{const point=await cdp.evaluate(`(() => {const button=document.getElementById(${JSON.stringify(id)});button.scrollIntoView({block:'nearest'});const r=button.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()`);await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});await settle();};
    const selected={original:'C:/workspace/'+('long folder/').repeat(8)+'original <img src=x onerror="window.__xss=99">.tex',proposed:'C:/copies/modified & revised.tex',output:'C:/workspace/original.tex.rr'};
    await runTest(width+'px: the creation form explains the workflow and enables Create only after both native choices',async()=>{
      await set({});let view=await snapshot();assert.equal(view.title,'Create Revision Request');assert.equal(view.steps,3);assert.ok(view.body.includes('Both input files stay unchanged'));
      assert.equal(view.buttons['create-request'].disabled,true);await click('select-original');assert.deepEqual((await snapshot()).messages.at(-1),{command:'selectOriginal'});
      await set({original:selected.original,output:selected.output});view=await snapshot();assert.equal(view.buttons['create-request'].disabled,true);assert.equal(view.original,selected.original);
      await click('select-proposed');assert.deepEqual((await snapshot()).messages.at(-1),{command:'selectProposed'});
      await set(selected);view=await snapshot();assert.equal(view.buttons['create-request'].disabled,false);assert.equal(view.proposed,selected.proposed);assert.equal(view.output,selected.output);
      assert.equal(view.injected,0);assert.equal(view.xss,0);assert.ok(view.scrollWidth<=width,'Long selected paths wrap without horizontal overflow');
      for(const button of Object.values(view.buttons)){assert.ok(button.x>=0&&button.right<=width);assert.ok(button.height>=30);}
      await set({original:'C:/workspace/manuscript.tex',proposed:'C:/copies/manuscript-revised.tex',output:'C:/workspace/manuscript.tex.rr'});
      await cdp.evaluate('window.scrollTo(0,0)');await settle();await screenshot('create-request-'+width+'-ready');
    });
    await runTest(width+'px: blue file selectors and Git baseline details retain layout and escaped text',async()=>{
      await set(selected);
      let view=await snapshot();
      for(const id of ['select-original','select-proposed']) {
        assert.ok(['rgb(14, 99, 156)','rgb(17, 119, 187)'].includes(view.buttons[id].background),'File selectors use the primary blue theme color');
      }
      assert.equal(view.revisionHidden,true);assert.equal(view.gitNoticeHidden,true);
      const revision='a1b2c3d4 · 2026-11-12 · '+('Long commit description ').repeat(8)+'<img src=x onerror="window.__xss=97">';
      await set({...selected,proposed:selected.original,originalMode:'git',originalRevision:revision});
      view=await snapshot();assert.equal(view.revision,revision);assert.equal(view.revisionHidden,false);assert.equal(view.gitNoticeHidden,false);
      assert.equal(view.proposed,selected.original);assert.equal(view.buttons['create-request'].disabled,false);
      assert.equal(view.xss,0);assert.ok(view.scrollWidth<=width,'Long commit descriptions wrap within the creation form');
      assert.equal(await cdp.evaluate('document.querySelectorAll("#original-revision img").length'),0);
      await set({original:'C:/workspace/manuscript.tex',proposed:'C:/workspace/manuscript.tex',output:'C:/workspace/manuscript.tex.rr',originalMode:'git',originalRevision:'a1b2c3d4 · 2026-11-12 · Clarify the estimate'});
      await cdp.evaluate('window.scrollTo(0,0)');await settle();await screenshot('create-request-'+width+'-git');
      await set(selected);view=await snapshot();assert.equal(view.revisionHidden,true);assert.equal(view.gitNoticeHidden,true);
    });
    const pdfSnapshot=()=>cdp.evaluate(`(() => {const input=document.getElementById('generate-pdf'),label=document.getElementById('pdf-option'),hint=document.getElementById('pdf-hint');const box=node=>{const r=node.getBoundingClientRect();return{x:r.x,right:r.right,y:r.y,bottom:r.bottom,width:r.width,height:r.height};};return{disabled:input.disabled,checked:input.checked,type:input.type,label:label.textContent.trim(),disabledStyle:label.classList.contains('disabled'),color:getComputedStyle(label).color,bodyColor:getComputedStyle(document.body).color,hint:hint.textContent,describedBy:input.getAttribute('aria-describedby'),input:box(input),option:box(label),hintBox:box(hint),scrollWidth:document.documentElement.scrollWidth,messages:window.__createMessages};})()`);
    await runTest(width+'px: PDF checkbox starts gray and disabled, then sends explicit checked choices for a supported original',async()=>{
      await set({pdfSupported:false,generatePdf:false});let view=await pdfSnapshot();
      assert.equal(view.type,'checkbox');assert.equal(view.label,'Generate a review PDF');assert.equal(view.disabled,true);assert.equal(view.checked,false);assert.equal(view.disabledStyle,true);
      assert.equal(view.color,'rgb(170, 170, 170)','Disabled option uses the theme description/disabled color');
      assert.equal(view.describedBy,'pdf-hint');assert.ok(view.hint.includes('.tex'));
      const initialMessages=view.messages.length;await click('generate-pdf');assert.equal((await pdfSnapshot()).messages.length,initialMessages,'Disabled option sends no request');
      await set({original:'C:/workspace/manuscript.tex',output:'C:/workspace/manuscript.tex.rr',pdfSupported:true,generatePdf:false});view=await pdfSnapshot();
      assert.equal(view.disabled,false);assert.equal(view.checked,false);assert.equal(view.disabledStyle,false);assert.equal(view.color,view.bodyColor);
      await click('pdf-option');view=await pdfSnapshot();assert.equal(view.checked,true);assert.deepEqual(view.messages.at(-1),{command:'setGeneratePdf',value:true});
      await set({...selected,pdfSupported:true,generatePdf:true});view=await pdfSnapshot();assert.equal(view.checked,true,'Host state echoes the selected option');
      await click('generate-pdf');assert.deepEqual((await pdfSnapshot()).messages.at(-1),{command:'setGeneratePdf',value:false});
      await set({...selected,pdfSupported:true,generatePdf:false});assert.equal((await pdfSnapshot()).checked,false);
      await set({original:'C:/workspace/manuscript.tex',proposed:'C:/copies/revised.tex',output:'C:/workspace/manuscript.tex.rr',pdfSupported:true,generatePdf:true});
      view=await pdfSnapshot();for(const box of [view.input,view.option,view.hintBox]){assert.ok(box.x>=0&&box.right<=width,'PDF option stays within the viewport');assert.ok(box.height>0);}
      assert.ok(view.input.y>=view.option.y&&view.input.bottom<=view.option.bottom+1,'Checkbox is vertically aligned inside its label');
      assert.ok(view.scrollWidth<=width,'PDF option does not introduce horizontal overflow');
      await cdp.evaluate('window.scrollTo(0,0)');await settle();await screenshot('create-request-'+width+'-pdf-selected');
    });
    await runTest(width+'px: PDF selection is locked while busy and clears for unsupported or Git originals',async()=>{
      for(const field of ['busy','selecting']) {
        await set({...selected,pdfSupported:true,generatePdf:true,[field]:true});const view=await pdfSnapshot();
        assert.equal(view.disabled,true);assert.equal(view.checked,true);assert.equal(view.disabledStyle,true);
        await cdp.evaluate("document.getElementById('generate-pdf').dispatchEvent(new Event('change',{bubbles:true}))");
        assert.equal((await pdfSnapshot()).messages.length,view.messages.length,'Busy form cannot change the PDF option');
      }
      for(const state of [
        {...selected,original:'C:/workspace/notes.md',pdfSupported:false,generatePdf:true},
        {...selected,originalMode:'git',pdfSupported:false,generatePdf:true},
        {pdfSupported:false,generatePdf:false}
      ]) {
        await set(state);const view=await pdfSnapshot();assert.equal(view.disabled,true);assert.equal(view.checked,false);assert.equal(view.disabledStyle,true);
        if(state.originalMode==='git')assert.match(view.hint,/saved workspace original/);
        await click('pdf-option');assert.equal((await pdfSnapshot()).messages.length,view.messages.length,'Unsupported originals cannot request a PDF');
      }
      await set({...selected,pdfSupported:true,generatePdf:false});assert.equal((await pdfSnapshot()).checked,false,'A newly eligible original does not silently restore the old choice');
    });
    await runTest(width+'px: selecting and creating block duplicate commands while inline errors keep the form reusable',async()=>{
      for(const field of ['selecting','busy']) {
        await set({...selected,[field]:true});const before=await snapshot();assert.ok(Object.values(before.buttons).every(button=>button.disabled));
        if(field==='busy')assert.equal(before.buttons['create-request'].label,'Creating…');
        await cdp.evaluate("document.querySelectorAll('button').forEach(button=>button.click());document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
        assert.equal((await snapshot()).messages.length,before.messages.length,'Blocked form emits no command');
      }
      const error='Request failed <img src=x onerror="window.__xss=98">.';await set({...selected,error});let view=await snapshot();
      assert.equal(view.error,error);assert.equal(view.errorHidden,false);assert.equal(view.original,selected.original);assert.equal(view.proposed,selected.proposed);assert.equal(view.buttons['create-request'].disabled,false);assert.equal(view.injected,0);assert.equal(view.xss,0);
      await click('create-request');assert.deepEqual((await snapshot()).messages.at(-1),{command:'create'},'Only the action is sent; paths stay host-owned');
      await set(selected);assert.equal((await snapshot()).errorHidden,true);
      await click('cancel');assert.deepEqual((await snapshot()).messages.at(-1),{command:'cancel'});
      await cdp.evaluate("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");assert.deepEqual((await snapshot()).messages.at(-1),{command:'cancel'});
    });
  }
}

async function runLayoutTests() {
  for (const width of [1200, 620]) {
    await resetFixture(width);
    await runTest(width + 'px: equal banners, row heights, and insertion/deletion spacers', async () => {
      const measurements = await geometry(); assertAligned(measurements);
      assert.deepEqual(measurements.spacers, { left: 4, right: 5 });
      assert.ok(measurements.blocks.length>100);
      for (let index = 1; index < measurements.blocks.length; index++) {
        const previous = measurements.blocks[index - 1];
        assert.ok(Math.abs(measurements.blocks[index].y - previous.y - previous.height) < 0.6,
          'Adjacent context lines and change blocks stack without gaps or overlaps');
      }
      await assertTextProjection(); await assertMatchingContextWraps(); await screenshot('comparison-' + width + '-initial');
      return { rows: measurements.rows.length, bannerHeight: measurements.banner.left.height, spacers: measurements.spacers };
    });
    await runTest(width + 'px: long code wraps beside the left controls with aligned logical rows and no hidden final text', async () => {
      const prefix = '\tconst long_value = ' + 'long_token '.repeat(12) + 'UNBROKEN_' + 'x'.repeat(95);
      const beforeLine = prefix + ' ORIGINAL_ALPHA ORIGINAL_END\n';
      const afterLine = prefix + ' PROPOSED_ALPHA PROPOSED_END\n';
      const tail = Array.from({length: 105}, (_, index) => 'unchanged tail ' + index + '\n').join('');
      const longState = { ...structuredClone(fixture), files: [{path: fixture.files[0].path, before: beforeLine + tail,
        hunks: [{id: 'long', index: 0, start: 0, end: beforeLine.length, before: beforeLine, after: afterLine,
          oldStart: 1, newStart: 1, oldLines: 1, newLines: 1, decision: 'pending', contextBefore: [], contextAfter: [],
          inlineChanges: computeInlineChanges({before: beforeLine, after: afterLine}, 40, fixture.files[0].path)}] }] };
      const metrics = () => cdp.evaluate(`(() => {
        const rect = node => { const box = node.getBoundingClientRect(); return {x: box.x, y: box.y, right: box.right, bottom:box.bottom, width: box.width, height: box.height}; };
        const data = {horizontalBars:document.querySelectorAll('[data-horizontal],.horizontal-bars').length};
        for (const side of ['left', 'right']) {
          const cell = document.querySelector('.hunk .code-side.' + side); const source = cell.querySelector('.code-source');
          const code = source.querySelector('.code-text'); const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
          const nodes = []; while (walker.nextNode()) if (walker.currentNode.textContent.length) nodes.push(walker.currentNode);
          const first = document.createRange(); first.setStart(nodes[0], 0); first.setEnd(nodes[0], 1);
          const lastNode = nodes.at(-1); const last = document.createRange(); last.setStart(lastNode, lastNode.textContent.length - 1); last.setEnd(lastNode, lastNode.textContent.length);
          const gutter = cell.closest('.hunk').querySelector('.action-gutter');
          data[side] = {source: rect(source), code: rect(code), first: rect(first), last: rect(last),
            row: rect(cell), gutter: rect(gutter), action:rect(gutter.querySelector('.button-accept')), text:code.textContent,
            changed:Array.from(code.querySelectorAll('.inline-changed'),node=>node.textContent),
            clientWidth:source.clientWidth, scrollWidth:source.scrollWidth,
            numbers:Array.from(cell.querySelectorAll('.line-number'),node=>node.textContent), whitespace:getComputedStyle(code).whiteSpace,
            lineHeight:parseFloat(getComputedStyle(code).lineHeight)};
        }
        return data;
      })()`);
      const check = async () => {
        const current = await metrics();
        assert.equal(current.horizontalBars, 0, 'Soft-wrapped comparison has no horizontal scrollbars');
        for (const side of ['left', 'right']) {
          const value = current[side];
          assert.ok(['pre-wrap','break-spaces'].includes(value.whitespace), 'Whitespace is preserved while code wraps');
          assert.ok(value.last.y > value.first.y + value.lineHeight, 'A long logical line spans multiple visual lines');
          assert.ok(value.last.x >= value.source.x - 0.6 && value.last.right <= value.source.right + 0.6, 'The complete final character remains within the source column');
          assert.ok(value.last.bottom <= value.source.bottom + 0.6, 'The final wrapped line is not vertically clipped');
          assert.ok(value.scrollWidth <= value.clientWidth + 1, 'No source text is hidden in horizontal overflow, including long unbroken tokens');
          assert.deepEqual(value.numbers,['1'],'Wrapped continuations do not invent logical line numbers');
          assert.deepEqual(value.changed.map(text=>text.trim()),[side==='left'?'ORIGINAL_ALPHA ORIGINAL_END':'PROPOSED_ALPHA PROPOSED_END'],'Consecutive changed words and their separating space share one highlight');
          assert.equal(value.text, (side === 'left' ? beforeLine : afterLine).slice(0,-1), 'Soft wrapping never changes source text, tabs, or spaces');
        }
        assert.ok(current.left.gutter.right <= current.left.row.x + 0.6, 'The left rail ends before the original line numbers');
        assert.ok(Math.abs(current.left.action.y - current.left.row.y) < current.left.lineHeight, 'Accept starts beside the first visual line');
        const layout = await geometry(); assertAligned(layout); await assertTextProjection();
        assert.ok(layout.scroll.rect.y + layout.scroll.rect.height >= layout.viewport.height - 1, 'Removing the horizontal scrollbar also removes its reserved bottom strip');
        return current;
      };
      try {
        await cdp.evaluate('window.__setReview(' + JSON.stringify(longState) + ')'); await settle();
        const start = await check();
        await screenshot('comparison-' + width + '-wrapped-long-code');
        await cdp.send('Emulation.setDeviceMetricsOverride', {width:width===1200?620:1200,height:850,deviceScaleFactor:1,mobile:false});
        await settle(); await check();
        await cdp.send('Emulation.setDeviceMetricsOverride', {width,height:850,deviceScaleFactor:1,mobile:false});
        await settle(); const restored = await check();
        assert.deepEqual(restored.right.gutter,start.right.gutter,'Resizing back restores the action rail and row geometry');
        await cdp.evaluate("window.__setReview(structuredClone(window.__review))"); await settle(); await check();
      } finally {
        await cdp.evaluate("document.querySelector('[data-scroll-area]').scrollTop = 0");
        await settle(); await resetFixture(width);
      }
    });
    await runLanguageHighlightTests(width);
    await runProgrammingHighlightTests(width);
    await runLiveHighlightTests(width);
    await runEditorTests(width);
    await runMulticursorTests(width);
    await runEditorButtonTests(width);
    await runReviewActionTests(width);
    await runEditorDecisionTests(width);
    await runGroupedRequestTests(width);
    await runUnterminatedAppendTests(width);
    await runNavigationTests(width);
    await runUnifiedTests(width);
    await runCompletionTests(width);
    await runSplitterTests(width);
    await runTest(width+'px: closed requests show completion status without suppressing action errors or target guards',async()=>{
      await resetFixture(width);
      await cdp.evaluate("(() => {const next=structuredClone(window.__review);next.closed=true;for(const hunk of next.files[0].hunks)hunk.decision='accepted';next.files[0].issue='The original changed after this request was closed.';next.files[0].currentText='CURRENT FILE INTRODUCTION'+String.fromCharCode(10)+next.files[0].before+['Additional current line.','Another current line.',''].join(String.fromCharCode(10));window.__setReview(next);})()");await settle();
      const closed=await cdp.evaluate("({info:Array.from(document.querySelectorAll('.notice-info p'),node=>node.textContent),errors:Array.from(document.querySelectorAll('.notice-error p'),node=>node.textContent),undo:Array.from(document.querySelectorAll('.inline-actions > button[data-hunk]'),node=>({text:node.textContent,disabled:node.disabled}))})");
      assert.deepEqual(closed.info,['This revision request is closed.']);assert.deepEqual(closed.errors,[]);
      const currentText='CURRENT FILE INTRODUCTION\n'+fixture.files[0].before+'Additional current line.\nAnother current line.\n';
      assert.equal(await originalProjection(),currentText,'Closed original shows the complete current file, including external prefix and appended lines');
      const neutral=await cdp.evaluate("({label:document.querySelector('.pane-banner.left .eyebrow').textContent,highlights:document.querySelectorAll('.paired-document .code-side.left .inline-changed,.paired-document .code-side.left.removed,.paired-document .code-side.left.added').length,editable:document.querySelectorAll('[data-edit-hunk]').length,numbers:Array.from(document.querySelectorAll('.code-side.left[data-line]'),node=>Number(node.dataset.line))})");
      assert.equal(neutral.label,'ORIGINAL');assert.equal(neutral.highlights,0);assert.equal(neutral.editable,0);
      assert.deepEqual(neutral.numbers,neutral.numbers.map((_,index)=>index+1),'Current original lines are neither duplicated nor dropped');
      await assertTextProjection(['right']);assertAligned(await geometry());
      await screenshot('comparison-'+width+'-closed-current-original');
      await cdp.evaluate("(() => {const next=structuredClone(window.__review);next.files[0].currentText='Short current file without a final newline';window.__setReview(next);})()");await settle();
      assert.equal(await originalProjection(),'Short current file without a final newline');
      await assertTextProjection(['right']);assertAligned(await geometry());
      await cdp.evaluate("(() => {const next=structuredClone(window.__review);next.files[0].currentText="+JSON.stringify(currentText)+";window.__setReview(next);})()");await settle();
      assert.equal(await cdp.evaluate('document.querySelectorAll(".original-actions button:is(.original-line-button,.original-pdf-button):disabled").length'),8,'All retained source links stay visible and disabled for a stale file');
      assert.ok(closed.undo.length>0&&closed.undo.every(button=>button.text==='Undo'&&button.disabled),'Closed display does not weaken stale target Undo guards');
      await cdp.evaluate("window.__setReview({...window.__review,error:'Undo could not be completed.'})");await settle();
      assert.deepEqual(await cdp.evaluate("Array.from(document.querySelectorAll('.notice-error p'),node=>node.textContent)"),['Undo could not be completed.']);
      await cdp.evaluate("(() => {const next=structuredClone(window.__review);next.error=undefined;next.files[0].issue=undefined;window.__setReview(next);})()");await settle();
      await clickUndo('grow');
      assert.equal(await cdp.evaluate('window.__review.closed'),false);
      assert.ok(await cdp.evaluate("document.querySelectorAll('.paired-document .left .code-text').length>0"),'Undo restores the original column when a change becomes pending');
      await assertTextProjection();assertAligned(await geometry());
      await cdp.evaluate("window.__setReview({...window.__review,closed:true,files:[],error:undefined})");await settle();
      assert.equal(await cdp.evaluate("document.querySelector('.empty-state h2').textContent"),'This revision request is closed.');
      assert.ok(await cdp.evaluate("Boolean(document.querySelector('[data-focus-key=\"empty:source\"]')&&document.querySelector('[data-focus-key=\"empty:delete-request\"]'))"));
      assert.equal(await completionSnapshot(),null,'Closed state never invents a deletion confirmation');
      await resetFixture(width);
    });

    await runTest(width + 'px: header controls retain their size while compact buttons align in the left margin', async () => {
      await expandNavigation('insert');
      const layout = await cdp.evaluate(`(() => {
        const rect = node => { const box = node.getBoundingClientRect(); return { x: box.x, y: box.y, right: box.right, bottom: box.bottom, width: box.width, height: box.height }; };
        const summary = document.querySelector('.comparison-header .summary');
        const bulk = document.querySelector('.summary-row .file-actions');
        return { row: rect(document.querySelector('.summary-row')), summary: rect(summary), bulk: rect(bulk),
          rowGap:parseFloat(getComputedStyle(document.querySelector('.summary-row')).rowGap)||0,
          toggle:rect(document.querySelector('.quick-review-toggle')),clean:rect(document.querySelector('.clean-request')),counterPane:rect(summary.closest('.pane-banner')),
          gutter: rect(document.querySelector('.hunk > .action-gutter')),
          badges: Array.from(summary.querySelectorAll('.badge'), rect),
          buttons: Array.from(bulk.querySelectorAll('button'), rect),
          inlineButtons: Array.from(document.querySelectorAll('.inline-actions button')).filter(button=>button.getClientRects().length).map(rect),
          inlineGroups: Array.from(document.querySelectorAll('.hunk-pending .inline-actions'), group => (${visibleActionButtons})(group).map(rect)) };
      })()`);
      assert.equal(layout.badges.length, 3); assert.equal(layout.buttons.length, 3);
      assert.ok(layout.bulk.x > layout.gutter.right, 'Bulk actions remain in the header of the proposed pane');
      assertHeaderRows({...layout,bulk:layout.buttons},true,true);
      const first = layout.badges[0];
      assert.ok(first.height >= 23.4, 'Banner badges and buttons are enlarged to at least 24px');
      for (const item of layout.inlineButtons) {
        assert.ok(Math.abs(item.height - 18) < 0.6, 'Inline buttons retain their compact 18px height');
        assert.ok(first.height > item.height + 4, 'Banner items are visibly larger than inline controls');
      }
      assert.equal(layout.inlineGroups.length, 4);
      for (const group of layout.inlineGroups) {
        assert.equal(group.length, 6);
        for (const [index,button] of group.entries()) {
          assert.ok(button.x >= layout.gutter.x - .6 && button.right <= layout.gutter.right + .6, 'All controls fit the left margin');
          assert.ok(Math.abs(button.x - layout.inlineGroups[0][index].x) < .6, 'All changes share the same button slots');
        }
      }
      for (const [items, container] of [[layout.badges, layout.summary], [layout.buttons, layout.bulk]]) {
        for (let index = 0; index < items.length; index++) {
          assert.ok(items[index].x >= container.x - 0.6 && items[index].right <= container.right + 0.6, 'Controls are contained in their own region');
          if (index) assert.ok(items[index - 1].right <= items[index].x + 0.6, 'Adjacent controls do not overlap');
        }
      }
      return { bannerHeight: first.height, inlineHeight: layout.inlineButtons[0].height, marginWidth: layout.gutter.width };
    });
    await runTest(width + 'px: each expanded change has one two-row toolbar beside the first source line', async () => {
      const controls = await cdp.evaluate(`(() => ({
        obsolete: document.querySelectorAll('.hunk-heading, .change-number, .location, .removal-note, .reason, .code-side .action-gutter').length,
        rows: Array.from(document.querySelectorAll('.hunk-pending'), block => {
          const gutter = block.querySelector(':scope > .action-gutter');
          const body = block.querySelector(':scope > .hunk-body');
          const first = body.querySelector('.diff-row');
          const buttons = (${visibleActionButtons})(gutter.querySelector('.inline-actions'));
          return {
            count: block.querySelectorAll('.action-gutter').length,
            labels: buttons.map(button=>button.classList.contains('navigation-toggle')?'Toggle':button.textContent),
            short: body.getBoundingClientRect().height <= 2*parseFloat(getComputedStyle(body).lineHeight)+1,
            top: first.getBoundingClientRect().top, left: first.getBoundingClientRect().left,
            box: block.getBoundingClientRect().toJSON(), rail: gutter.getBoundingClientRect().toJSON(),
            slots: buttons.map(button=>button.getBoundingClientRect().toJSON())
          };
        })
      }))()`);
      assert.equal(controls.obsolete, 0, 'Code cells no longer contain their own actions');
      assert.equal(controls.rows.length, 4);
      for (const row of controls.rows) {
        assert.equal(row.count, 1);
        assert.deepEqual(row.labels, row.short ? ['Accept', 'Ignore', 'Toggle', '.tex', '.pdf', '⋯'] : ['Accept', 'Ignore', '⋯', '.tex', '.pdf', '.rr.pdf']);
        assert.ok(Math.abs(row.rail.right - row.left) < .7, 'The controls end before the first line number');
        assert.ok(Math.abs(row.top - row.box.top) < .7, 'Source starts at the top of the change');
        assert.ok(Math.abs(row.slots[0].top - row.top) < 6, 'Accept is beside the first source line');
        for (let column = 0; column < 3; column++) {
          const upper = row.slots[column], lower = row.slots[column+3];
          assert.ok(Math.abs(upper.left-lower.left) < .7 && Math.abs(upper.right-lower.right) < .7);
          assert.ok(upper.bottom <= lower.top && lower.bottom <= row.box.bottom+.7, 'Both rows fit vertically without overlap');
        }
      }
    });
    await runTest(width + 'px: left filename opens only the original target without changing review state', async () => {
      const actual = await cdp.evaluate(`(() => {
        const file = window.__review.files[0]; const key = file.path + ':original';
        const buttons = Array.from(document.querySelectorAll('[data-focus-key]')).filter(button => button.dataset.focusKey === key);
        const button = buttons[0]; const before = JSON.stringify(window.__review);
        const result = { count: buttons.length, text: button.textContent, tag: button.tagName,
          inFilename: Boolean(button.closest('.pane-banner.left .pane-filename')),
          topbarCount: document.querySelectorAll('.topbar, .brand, .topbar-tools').length,
          toolbarActions: Array.from(document.querySelectorAll('[data-focus-key]')).filter(item => item.dataset.focusKey === 'source' || item.dataset.focusKey === file.path + ':diff').length };
        button.click(); result.stateUnchanged = before === JSON.stringify(window.__review);
        result.message = window.__messages.filter(message => message.type === 'openTarget').at(-1); return result;
      })()`);
      assert.equal(actual.count, 1); assert.equal(actual.text, fixture.files[0].path); assert.equal(actual.tag, 'BUTTON');
      assert.equal(actual.inFilename, true); assert.equal(actual.topbarCount, 0, 'The full topbar is removed'); assert.equal(actual.toolbarActions, 0, 'Native diff and JSON actions moved out of the preview toolbar'); assert.equal(actual.stateUnchanged, true);
      assert.deepEqual(actual.message, { type: 'openTarget', filePath: fixture.files[0].path });
    });
    await runTest(width + 'px: hostile request strings render literally without injected elements', async () => {
      const actual = await cdp.evaluate(`({ xss: window.__xss, injected: Array.from(document.querySelectorAll('#app img, #app svg, #app script')).filter(node=>!node.matches('.quick-review-toggle > svg.quick-review-icon, .original-refresh-button > svg.original-refresh-icon')).length,
        titleElements: document.querySelectorAll('.request-title').length, titleVisible: document.getElementById('app').textContent.includes(window.__fixture.title),
        descriptionVisible: document.getElementById('app').textContent.includes(window.__fixture.description),
        code: document.querySelector('.code-side.left .code-text').textContent })`);
      assert.equal(actual.xss, 0); assert.equal(actual.injected, 0); assert.equal(actual.titleElements, 0); assert.equal(actual.titleVisible, false, 'Request title stays metadata-only');
      assert.equal(actual.descriptionVisible, false, 'Description is metadata, with no banner disclosure');
      assert.ok(actual.code.includes('<img src=x onerror="window.__xss=1">'));
    });
    let inlineBaseline, inlineGeometry;
    await runTest(width + 'px: default inline rendering preserves language-aware LaTeX and Unicode highlights', async () => {
      inlineBaseline = await inlinePresentation(); inlineGeometry = await geometry();
      assertInlinePresentation(inlineBaseline, true, false); await assertTextProjection();
    });
    for (const [lineHighlight, onlyChanged] of [[false, false], [false, true], [true, false], [true, true]]) {
      await runTest(width + 'px: inline settings lines=' + lineHighlight + ', onlyChanged=' + onlyChanged + ' preserve layout and independent styling', async () => {
        await cdp.evaluate('window.__setReview({ ...window.__review, highlightChangedLines: ' + lineHighlight + ', showOnlyChangedText: ' + onlyChanged + ' })');
        await settle(); const current = await inlinePresentation();
        assertInlinePresentation(current, lineHighlight, onlyChanged, inlineBaseline);
        assert.deepEqual((await geometry()).rows, inlineGeometry.rows, 'Neither setting changes paired row geometry');
        assertOpacity(await opacityValues(), 0.2); await assertTextProjection();
        if (!lineHighlight && onlyChanged) await screenshot('comparison-' + width + '-characters-only');
      });
    }
    await cdp.evaluate('window.__setReview({ ...window.__review, highlightChangedLines: true, showOnlyChangedText: false })'); await settle();
    await runTest(width + 'px: default opacity20 changes only right unchanged text', async () => {
      await cdp.evaluate('(() => { const next = structuredClone(window.__review); delete next.unchangedOpacity; window.__setReview(next); })()');
      await settle(); assertOpacity(await opacityValues(), 0.2);
    });
    for (const opacity of [0, 100]) {
      await runTest(width + 'px: settings opacity' + opacity + ' changes only right unchanged text', async () => {
        await cdp.evaluate('window.__setReview({ ...window.__review, unchangedOpacity: ' + opacity + ' })');
        await settle(); assertOpacity(await opacityValues(), opacity / 100); assertAligned(await geometry());
      });
    }
    await cdp.evaluate('window.__setReview({ ...window.__review, unchangedOpacity: 20 })'); await settle();
    await runTest(width + 'px: More actions remains visible with disabled Why for missing reasons', async () => {
      const originalTop=(await viewportSnapshot()).top;
      for (const id of ['delete','shrink']) {
        await cdp.evaluate('document.querySelector("[data-why-id='+id+']").scrollIntoView({block:"nearest"})');await settle();
        const before=await geometry(); await clickMore(id);
        const menu=await cdp.evaluate('(() => {const toggle=document.querySelector("[data-why-id='+id+']"),why=document.querySelector(".review-action-why"); return {text:toggle.textContent,disabled:toggle.disabled,width:toggle.getBoundingClientRect().width,whyDisabled:why.disabled,title:why.title};})()');
        assert.equal(menu.text,'⋯');assert.equal(menu.disabled,false);assert.ok(menu.width>0);assert.equal(menu.whyDisabled,true);assert.equal(menu.title,'No explanation provided');
        await assertNoLayoutShift(before);await cdp.evaluate('window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');await settle();
      }
      await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop='+originalTop);await settle();
    });
    await runTest(width + 'px: Why popover renders safe text without moving comparison rows', async () => {
      await cdp.evaluate('document.querySelector("[data-why-id=grow]").scrollIntoView({block:"nearest"})');await settle();
      const before = await geometry(); await clickWhy('grow'); await assertNoLayoutShift(before);
      const popover = await cdp.evaluate(`(() => {
        const node = document.querySelector('.why-popover'); const box = node.getBoundingClientRect();
        return { text: node.querySelector('.explanation-copy').textContent, role: node.getAttribute('role'), injected: node.querySelectorAll('img,svg,script').length,
          xss: window.__xss, focused: document.activeElement === node,
          close: { width: node.querySelector('.why-close').getBoundingClientRect().width, height: node.querySelector('.why-close').getBoundingClientRect().height,
            beforeWidth: getComputedStyle(node.querySelector('.why-close'), '::before').width, afterWidth: getComputedStyle(node.querySelector('.why-close'), '::after').width,
            beforeContent: getComputedStyle(node.querySelector('.why-close'), '::before').content, afterContent: getComputedStyle(node.querySelector('.why-close'), '::after').content }, x: box.x, y: box.y, right: box.right, bottom: box.bottom, viewportWidth: innerWidth, viewportHeight: innerHeight };
      })()`);
      assert.equal(popover.text, fixture.files[0].hunks[0].explanation); assert.equal(popover.role, 'dialog');
      assert.equal(popover.injected, 0); assert.equal(popover.xss, 0); assert.equal(popover.focused, true, 'Why dialog receives keyboard focus');
      assert.ok(popover.close.width >= 24 && popover.close.height >= 24, 'Why close has a generous hit area');
      assert.equal(popover.close.beforeWidth, '10px'); assert.equal(popover.close.afterWidth, '10px');
      assert.notEqual(popover.close.beforeContent, 'none'); assert.notEqual(popover.close.afterContent, 'none');
      assert.ok(popover.x >= 0 && popover.right <= popover.viewportWidth + 1, 'Popover fits horizontally');
      assert.ok(popover.y >= 0 && popover.bottom <= popover.viewportHeight + 1, 'Popover fits vertically');
      await screenshot('comparison-' + width + '-why');
      await cdp.evaluate('window.__setReview(structuredClone(window.__review))'); await settle();
      assert.ok(await cdp.evaluate('Boolean(document.querySelector(".why-popover"))'), 'Explanation survives a host state refresh');
      await assertNoLayoutShift(before);
    });
    await runTest(width + 'px: Why closes by toggle, Escape, outside click, and close button without moving rows', async () => {
      const before = await geometry();
      const assertClosed = async () => {
        await settle(); assert.equal(await cdp.evaluate('Boolean(document.querySelector(".why-popover"))'), false);
        await assertNoLayoutShift(before);
      };
      await clickWhy('grow'); await assertClosed();
      await clickWhy('grow');
      await cdp.evaluate('window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))'); await assertClosed();
      await clickWhy('grow');
      await cdp.evaluate('document.querySelector(".pane-banner.left").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))'); await assertClosed();
      await clickWhy('grow');
      await cdp.evaluate('document.querySelector(".why-popover button").click()'); await assertClosed();
    });
    await runTest(width + 'px: shared vertical scrolling preserves row correspondence', async () => {
      const before = await geometry();
      await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop = 420'); await settle();
      const scrolled = await geometry(); assertAligned(scrolled); assert.equal(scrolled.scroll.top, 420);
      for (let index = 0; index < before.rows.length; index++) {
        assert.ok(Math.abs((before.rows[index].left.y - scrolled.rows[index].left.y) - (420 - before.scroll.top)) < 0.6);
        assert.ok(Math.abs((before.rows[index].right.y - scrolled.rows[index].right.y) - (420 - before.scroll.top)) < 0.6);
      }
      return { scrollTop: scrolled.scroll.top, rows: scrolled.rows.length };
    });
    for (const action of [
      { id: 'grow', decision: 'accept', spacers: { left: 2, right: 5 } },
      { id: 'delete', decision: 'accept', spacers: { left: 3, right: 3 }, zeroRows: true },
      { id: 'insert', decision: 'ignore', spacers: { left: 2, right: 4 }, zeroRows: true },
      { id: 'shrink', decision: 'ignore', spacers: { left: 2, right: 2 } }
    ]) {
      let beforeDecision, beforeDecisionViewport, pendingActions;
      await runTest(width + 'px: ' + action.decision + ' ' + action.id + ' preserves alignment and the intended projection', async () => {
        beforeDecision = await geometry(); beforeDecisionViewport=await viewportSnapshot(); pendingActions = await inspectHunkActions(action.id);
        await clickDecision(action.id, action.decision);
        const after = await geometry(); assertAligned(after); assert.deepEqual(after.spacers, action.spacers);
        await assertViewportPreserved(beforeDecisionViewport);
        await assertTextProjection(); return { rows: after.rows.length, spacers: after.spacers };
      });
      await runTest(width + 'px: resolved ' + action.id + ' has aligned badge/Undo and restores only that block to pending', async () => {
        const resolved = await inspectHunkActions(action.id);
        const explained = Boolean(fixture.files[0].hunks.find(hunk => hunk.id === action.id).explanation?.trim());
        assert.equal(resolved.whyCount, Number(explained));
        assert.equal(resolved.changedSpans, 0, 'Accepted or ignored content no longer has pending character highlights');
        assert.deepEqual(resolved.buttons, explained ? ['Undo','.tex','.pdf','⋯'] : ['Undo','.tex','.pdf','.rr.pdf']);
        assert.ok(resolved.badge.right < resolved.undo.x, 'The status and Undo share the top row without overlap');
        if (explained) assert.equal(resolved.why.x,pendingActions.why.x,'More stays in its column');
        assert.ok(resolved.badgeText.includes(action.decision === 'accept' ? 'Accepted' : 'Ignored'));
        assert.ok(Math.abs(resolved.badge.x - pendingActions.accept.x) < 0.6, 'Resolved badge left edge aligns with pending Accept');
        assert.ok(Math.abs(resolved.undo.right - pendingActions.why.right) < 0.6, 'Undo right edge aligns with pending Why');
        if (action.zeroRows) {
          assert.equal(resolved.emptyPair, true, 'Zero-line resolved block keeps a paired blank row for Undo');
          assert.equal(resolved.hasLineNumbers, false, 'Blank Undo row does not invent line numbers');
        }
        const priorDecisions = await cdp.evaluate('window.__review.files[0].hunks.map(hunk => ({ id: hunk.id, decision: hunk.decision }))');
        const priorScroll = await viewportSnapshot();
        await clickUndo(action.id);
        const current = await cdp.evaluate('window.__review.files[0].hunks.map(hunk => ({ id: hunk.id, decision: hunk.decision }))');
        assert.deepEqual(current, priorDecisions.map(item => item.id === action.id ? { ...item, decision: 'pending' } : item), 'Undo changes only the selected decision');
        const undone = await geometry(); assertAligned(undone);
        assert.deepEqual(undone.spacers, beforeDecision.spacers, 'Undo restores the exact pending alignment');
        await assertViewportPreserved(priorScroll);
        await assertTextProjection();
        const restored = await inspectHunkActions(action.id);
        assert.deepEqual(restored.buttons, pendingActions.buttons, 'Undo restores the earlier navigation layout');
        assert.equal(restored.changedSpans, pendingActions.changedSpans, 'Undo restores the original character highlights');
        assert.ok(restored.changedSpans > 0);
        assert.equal(await cdp.evaluate('document.activeElement.dataset.focusKey'), fixture.files[0].path + ':' + action.id + ':accept', 'Undo restores focus to pending Accept');
        // Reapply for the next independent hunk scenario, preserving the staged fixture.
        await clickDecision(action.id, action.decision); assertAligned(await geometry()); await assertTextProjection();
        return { badgeLeft: resolved.badge.x, pendingAcceptLeft: pendingActions.accept.x,
          undoRight: resolved.undo.right, pendingWhyRight: pendingActions.why.right, zeroRowUndo: Boolean(action.zeroRows) };
      });
    }
    await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop = 0'); await settle();
    await runTest(width + 'px: resizing the resolved review retains alignment and decisions', async () => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: width === 1200 ? 620 : 1200, height: 850, deviceScaleFactor: 1, mobile: false });
      await settle(); assertAligned(await geometry()); await assertTextProjection();
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: false });
      await settle(); assertAligned(await geometry()); await assertTextProjection();
    });
    await screenshot('comparison-' + width + '-resolved');
    await runTest(width + 'px: stale-target warning shows snapshot and disables Accept', async () => {
      await cdp.evaluate(`(() => { const next = structuredClone(window.__fixture); next.files[0].issue = 'The original has changed; create a fresh request.'; window.__setReview(next); })()`);
      await settle(); assertAligned(await geometry());
      const stale = await cdp.evaluate(`({ label: document.querySelector('.pane-banner.left .eyebrow').textContent,
        notice: document.querySelector('.notice').textContent,
        acceptDisabled: Array.from(document.querySelectorAll('.button-accept')).every(button => button.disabled),
        ignoreEnabled: Array.from(document.querySelectorAll('.inline-actions button')).filter(button => button.textContent === 'Ignore').every(button => !button.disabled) })`);
      assert.equal(stale.label, 'REQUEST SNAPSHOT'); assert.ok(stale.notice.includes('original has changed'));
      assert.equal(stale.acceptDisabled, true); assert.equal(stale.ignoreEnabled, true); await assertTextProjection();
    });    await runTest(width + 'px: repeated missing-target errors appear once while distinct action errors remain visible', async () => {
      const missing = 'The target file does not exist. Version 1 reviews existing files.';
      await cdp.evaluate(`(() => { const next = structuredClone(window.__fixture); next.error = ${JSON.stringify(missing)}; next.files[0].issue = next.error; window.__setReview(next); })()`);
      await settle(); assertAligned(await geometry());
      const problem = await cdp.evaluate(`({ label: document.querySelector('.pane-banner.left .eyebrow').textContent,
        errors: Array.from(document.querySelectorAll('.notice-error p'), node => node.textContent),
        acceptDisabled: Array.from(document.querySelectorAll('.button-accept')).every(button => button.disabled),
        ignoreEnabled: Array.from(document.querySelectorAll('.inline-actions button')).filter(button => button.textContent === 'Ignore').every(button => !button.disabled) })`);
      assert.deepEqual(problem.errors, [missing], 'Identical request and target errors show only once');
      assert.equal(problem.label, 'REQUEST SNAPSHOT'); assert.equal(problem.acceptDisabled, true); assert.equal(problem.ignoreEnabled, true);
      await assertTextProjection(); await screenshot('comparison-' + width + '-missing-target');
      const actionError = 'The request could not be opened as JSON.';
      await cdp.evaluate(`window.__setReview({ ...window.__review, error: ${JSON.stringify(actionError)} })`);
      await settle(); assertAligned(await geometry());
      const errors = await cdp.evaluate(`Array.from(document.querySelectorAll('.notice-error p'), node => node.textContent)`);
      assert.deepEqual(errors, [actionError, missing], 'Distinct action and target errors are both retained');
      const reviewBeforeDismissal = await cdp.evaluate('JSON.stringify(window.__review)');
      const close = await cdp.evaluate(`(() => { const button = document.querySelector('.notice-error .notice-close'); const box = button.getBoundingClientRect();
        return {width: box.width, height: box.height, stroke: getComputedStyle(button, '::before').width, label: button.getAttribute('aria-label')}; })()`);
      assert.equal(close.width, 24); assert.equal(close.height, 24); assert.equal(close.stroke, '10px'); assert.equal(close.label, 'Dismiss error message');
      await cdp.evaluate("document.querySelector('.notice-error .notice-close').click()"); await settle();
      assert.deepEqual(await cdp.evaluate("Array.from(document.querySelectorAll('.notice-error p'), node => node.textContent)"), [missing], 'Closing one message retains a distinct issue');
      await cdp.evaluate("document.querySelector('.notice-error .notice-close').click()"); await settle();
      assert.equal(await cdp.evaluate("document.querySelectorAll('.notice-error').length"), 0);
      assert.equal(await cdp.evaluate('JSON.stringify(window.__review)'), reviewBeforeDismissal, 'Dismissal changes presentation only');
      assert.equal(await cdp.evaluate("Array.from(document.querySelectorAll('.button-accept')).every(button => button.disabled)"), true);
      assert.equal(await cdp.evaluate("document.querySelector('.pane-banner.left .eyebrow').textContent"), 'REQUEST SNAPSHOT');
      await clickWhy('grow');
      await cdp.evaluate('window.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", bubbles: true})); window.__setReview(structuredClone(window.__review))'); await settle();
      assert.equal(await cdp.evaluate("document.querySelectorAll('.notice-error').length"), 0, 'Why and unchanged host refreshes preserve dismissal');
      const newError = 'A new action failed.';
      await cdp.evaluate(`window.__setReview({ ...window.__review, error: ${JSON.stringify(newError)} })`); await settle();
      assert.deepEqual(await cdp.evaluate("Array.from(document.querySelectorAll('.notice-error p'), node => node.textContent)"), [newError], 'A different error is shown immediately');
      await clickDecision('grow', 'ignore');
      assert.deepEqual(await cdp.evaluate("Array.from(document.querySelectorAll('.notice-error p'), node => node.textContent)"), [newError, missing], 'A new review action reveals still-active errors again');
      assert.equal(await cdp.evaluate("Array.from(document.querySelectorAll('.button-accept')).every(button => button.disabled)"), true);
      assertAligned(await geometry()); await assertTextProjection();
    });

  }
}
async function runDecisionPerformanceTests() {
  await resetFixture(1200);
  const lines=Array.from({length:4374},(_,i)=>'Line '+String(i+1).padStart(4,'0')+': \\gamma_t = \\mu_t + '+(i%10)+';\n');
  let offset=0,index=0; const hunks=[];
  for(let i=0;i<lines.length;i++) {
    const text=lines[i];
    if(i>=20 && i%21===0 && hunks.length<200) hunks.push({id:'perf-'+index,index:index++,start:offset,end:offset+text.length,
      before:text,after:text.replace('gamma','widetilde{gamma}'),oldStart:i+1,newStart:i+1,oldLines:1,newLines:1,decision:'pending'});
    offset+=text.length;
  }
  const large={type:'state',revision:'perf-1',rawRevision:'perf-raw-1',requestName:'large.tex.rr',trusted:true,busy:false,defaultLayout:'unified',
    files:[{path:'large.tex',before:lines.join(''),hunks}]};
  const measures=[];
  for(const mode of ['unified','sideBySide']) await runTest('4374 lines, 200 entries '+mode+': decision transport and settled render performance',async()=>{
    await resetFixture(1200);await cdp.evaluate('window.__setReview('+JSON.stringify({...large,defaultLayout:mode})+')');await settle();
    if((await unifiedSnapshot()).unified !== (mode==='unified')) await toggleLayout();
    for(const decision of ['ignored','accepted']) {
      const measure=await cdp.evaluate('('+((decision)=>{
        window.__deferDecisions=true;
        const file=window.__review.files[0], hunk=file.hunks.find(h=>h.decision==='pending');
        const context=[...document.querySelectorAll('[data-row-key^="context:"]')], blocks=[...document.querySelectorAll('[data-overview-hunk]')];
        const button=document.querySelector('button[data-hunk="'+hunk.id+'"][data-quick-decision="'+decision+'"]');
        const start=performance.now();button.click();const posted=performance.now();
        const next=structuredClone(window.__review), nextFile=next.files[0], changed=nextFile.hunks.find(h=>h.id===hunk.id);
        next.revision+='x';next.rawRevision+='x';
        if(decision==='accepted') {
          const delta=changed.after.length-changed.before.length, oldEnd=changed.end;
          nextFile.before=nextFile.before.slice(0,changed.start)+changed.after+nextFile.before.slice(changed.end);
          changed.before=changed.after;changed.end+=delta;
          for(const other of nextFile.hunks) if(other!==changed&&other.start>=oldEnd){other.start+=delta;other.end+=delta;}
        } else changed.after=changed.before;
        changed.decision=decision;
        const stateStart=performance.now();window.__setReview(next);const settled=performance.now();
        return {decision,phases:window.__renderPhases,clickToPostMs:posted-start,stateRenderMs:settled-stateStart,retainedContext:context.filter(n=>n.isConnected).length,contextRows:context.length,retainedHunks:blocks.filter(n=>n.isConnected).length,
          source:nextFile.before,buttons:[...document.querySelectorAll('.hunk-pending .button-accept')].filter(b=>!b.disabled).length};
      }).toString()+')('+JSON.stringify(decision)+')');
      assert.equal(measure.buttons,199-(decision==='accepted'?1:0));
      assert.equal(measure.source,decision==='accepted'?large.files[0].before.replace(lines[42],lines[42].replace('gamma','widetilde{gamma}')):large.files[0].before);
      if (!process.env.RR_UI_BASELINE_SCRIPT) {
        assert.equal(measure.retainedContext,measure.contextRows,'A changed source offset retains exact unchanged context DOM');
        assert.equal(measure.retainedHunks,199,'Only the decided hunk is rebuilt; unchanged controls remain current');
      }
      measures.push({layout:mode,...measure,source:undefined});
      await settle();
    }
    await cdp.evaluate('('+(()=>{
      window.__beforeLineShift=structuredClone(window.__review);
      window.__contextBeforeShift=[...document.querySelectorAll('[data-row-key^="context:"]')];
      const next=structuredClone(window.__review),f=next.files[0],prefix='A new unrelated source line.\n';
      f.before=prefix+f.before;for(const h of f.hunks){h.start+=prefix.length;h.end+=prefix.length;}
      next.revision+='-shift';window.__setReview(next);
    }).toString()+')()');await settle();
    await assertTextProjection();
    if (!process.env.RR_UI_BASELINE_SCRIPT) assert.ok(await cdp.evaluate('window.__contextBeforeShift.filter(n=>n.isConnected).length>4000'),'Line insertion preserves later context nodes while updating their labels');
    await cdp.evaluate('window.__setReview(window.__beforeLineShift)');await settle();await assertTextProjection();
    await cdp.evaluate('(()=>{const f=window.__review.files[0],h=f.hunks[2],block=[...document.querySelectorAll("[data-overview-hunk]")].find(n=>n.dataset.overviewHunk===h.id);block.querySelector(".original-line-button").click();})()');
    const live=await cdp.evaluate('({message:window.__messages.at(-1),revision:window.__review.revision,expected:window.__review.files[0].hunks[2].after.replace(/\\n$/,"")})');
    await openEdit('perf-2','click');
    assert.equal((await editSnapshot())?.draft,live.expected,'Cached input opens the current pending proposal with a real click');
    assert.equal(live.message.type,'openTargetLine');assert.equal(live.message.revision,live.revision,'Cached navigation sends the latest revision');
    const edit=await cdp.evaluate('('+(()=>{
      const area=document.querySelector('.pending-editor textarea');
      const blocks=[...document.querySelectorAll('[data-overview-hunk]')];
      const start=performance.now();
      document.querySelector('.pending-editor-actions .button-accept').click();
      const posted=performance.now(), message=window.__messages.at(-1);
      const locked=area.isConnected && area.readOnly && document.querySelector('.pending-editor-actions .button-accept').disabled;
      const revision=window.__review.revision+'-edited';
      const ackStart=performance.now();
      window.dispatchEvent(new MessageEvent('message',{data:{...message,type:'editResult',success:true,changed:true,revision}}));
      const ackMs=performance.now()-ackStart, awaiting=area.isConnected && area.readOnly;
      const next=structuredClone(window.__review),file=next.files[0],changed=file.hunks[2];
      const oldEnd=changed.end, delta=changed.after.length-changed.before.length;
      file.before=file.before.slice(0,changed.start)+changed.after+file.before.slice(oldEnd);
      changed.before=changed.after;changed.end+=delta;changed.decision='accepted';
      for(const h of file.hunks) if(h!==changed && h.start>=oldEnd){h.start+=delta;h.end+=delta;}
      next.revision=revision;next.rawRevision=revision;
      const stateStart=performance.now();window.__setReview(next);
      return {decision:message.type,clickToPostMs:posted-start,ackMs,stateRenderMs:performance.now()-stateStart,
        locked,awaiting,retainedHunks:blocks.filter(n=>n.isConnected).length,
        pending:document.querySelectorAll('.hunk-pending .button-accept:enabled').length};
    }).toString()+')()');
    assert.equal(edit.decision,'editAndAccept');
    assert.equal(edit.pending,197);
    if (!process.env.RR_UI_BASELINE_SCRIPT) {
      assert.ok(edit.locked && edit.awaiting,'Keep the submitted editor locked until its confirmed state arrives');
      assert.equal(edit.retainedHunks,199,'Edited Accept preserves unrelated blocks');
    }
    measures.push({layout:mode,...edit});
    return measures.filter(x=>x.layout===mode);
  });
  await fs.writeFile(path.join(runDir,'decision-performance.json'),JSON.stringify(measures,null,2));
  console.log('Decision performance: '+JSON.stringify(measures));
}


async function runPdfReviewTests(width) {
  const pdf = {supported:true,available:false,imported:false,filename:'manuscript.tex.rr.pdf'};
  const event = async (message, reuseStart=false) => {await cdp.evaluate('(() => {const m='+JSON.stringify(message)+';'+(reuseStart?'m.progress.startedAt=window.__pdfStarted;':'')+'window.dispatchEvent(new MessageEvent("message",{data:m}));})()');await settle();};
  const set = async (review, extra={}) => {await event({type:'pdfGenerationProgress',progress:null});await cdp.evaluate('window.__setReview({...structuredClone(window.__fixture),...'+JSON.stringify(extra)+',pdfReview:'+JSON.stringify(review)+'})');await settle();};
  const click = async selector => {await cdp.evaluate('document.querySelector('+JSON.stringify(selector)+')?.click()');await settle();};
  const rawSent = () => cdp.evaluate('window.__messages.filter(message=>/^(generateReviewPdf|cancelReviewPdf|copyPdfBuildLog|importPdfReview|regenerateReviewPdf|applyPdfReview|openPdfReview)$/.test(message.type))');
  const sent = async () => (await rawSent()).map(message => {
    if (message.type !== 'generateReviewPdf') return message;
    const {buildId, ...rest} = message;
    assert.match(buildId, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
    return rest;
  });
  const labels = () => cdp.evaluate('[...document.querySelectorAll(".pdf-review-generate,.pdf-review-import")].map(node=>node.textContent)');
  async function capturePdfBar(name) {
    const box=await cdp.evaluate('document.querySelector(".pdf-review-bar").getBoundingClientRect().toJSON()');
    const clip={x:0,y:Math.floor(box.top),width,height:Math.ceil(box.height),scale:1};
    const image=await cdp.send('Page.captureScreenshot',{format:'png',clip,captureBeyondViewport:false});
    await fs.writeFile(path.join(runDir,name+'.png'),Buffer.from(image.data,'base64'));
  }
  for (const mode of ['unified','sideBySide']) {
    await resetFixture(width);if((await unifiedSnapshot()).unified!==(mode==='unified'))await toggleLayout();
    await runTest(width+'px '+mode+': separate PDF buttons generate without applying proposals or offering a missing-file import',async()=>{
      await set(pdf);await cdp.evaluate('window.__messages=[]');const before=await cdp.evaluate('JSON.stringify(window.__review.files)');
      assert.deepEqual(await labels(),['Generate PDF from RR','Import review from PDF']);
      assert.ok(await cdp.evaluate('document.querySelector(".pdf-review-import").disabled'));
      await click('.pdf-review-import');assert.deepEqual(await sent(),[]);
      await click('.pdf-review-generate');await click('.pdf-review-generate');
      assert.deepEqual(await sent(),[{type:'generateReviewPdf',revision:fixture.revision}]);
      assert.equal(await cdp.evaluate('JSON.stringify(window.__review.files)'),before);
      assert.ok(await cdp.evaluate('[...document.querySelectorAll(".pdf-review-bar button:not(.pdf-review-cancel),.file-actions button")].every(node=>node.disabled)'));
    });
    await runTest(width+'px '+mode+': PDF generation animates immediately and updates phases without rebuilding or scrolling code',async()=>{
      await set(pdf);await cdp.evaluate('window.__messages=[];window.__pdfCode=document.querySelector(".paired-document")');
      await click('.pdf-review-generate');
      const initial=await cdp.evaluate('(() => {const b=document.querySelector(".pdf-review-generate"),s=b.querySelector(".pdf-generation-spinner");return {busy:b.getAttribute("aria-busy"),label:b.textContent,visible:!s.hidden,animation:getComputedStyle(s).animationName,status:document.querySelector(".pdf-generation-status").textContent};})()');
      const railFits=await cdp.evaluate('(() => {const r=document.querySelector(".change-scrollbar").getBoundingClientRect(),s=document.querySelector("[data-scroll-area]").getBoundingClientRect();return Math.abs(r.top-s.top)<1&&Math.abs(r.bottom-s.bottom)<1;})()');
      assert.equal(railFits,true,'Progress row keeps the minimap aligned with the code viewport');
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-status").closest("[aria-busy=true]")'),null,'Live phase announcements are not deferred by a busy ancestor');
      assert.equal(initial.busy,'true');assert.equal(initial.label,'Generating PDF…');assert.equal(initial.visible,true);assert.equal(initial.animation,'pdf-generation-spin');assert.match(initial.status,/Requesting PDF build/);
      await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop=250;window.__pdfTop=document.querySelector("[data-scroll-area]").scrollTop;window.__pdfStarted=Date.now()-65000');
      for(const [stage,message] of [['preparing','Preparing project files…'],['diffing','Comparing proposed changes…'],['compiling','Compiling LaTeX (2/3)…'],['annotating','Adding review controls…'],['saving','Saving review PDF…']]){
        await event({type:'pdfGenerationProgress',progress:{stage,startedAt:1,message}},true);
        assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-status [role=status]").textContent'),message);
        assert.equal(await cdp.evaluate('document.querySelector(".paired-document")===window.__pdfCode'),true);
        assert.equal(await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop===window.__pdfTop'),true);
        assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-generate").disabled'),true);
      }
      assert.match(await cdp.evaluate('document.querySelector(".pdf-generation-elapsed").textContent'),/^1:0[5-9]$/);
      const elapsed=await cdp.evaluate('document.querySelector(".pdf-generation-elapsed").textContent');
      await delay(1100);
      assert.notEqual(await cdp.evaluate('document.querySelector(".pdf-generation-elapsed").textContent'),elapsed,'Elapsed time keeps moving during a long compiler pass');
      await event({type:'pdfGenerationProgress',progress:{stage:'compiling',startedAt:1,message:'Compiling <img src=x onerror=window.__xss=99>'}},true);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-status img")'),null);
      await event({type:'pdfGenerationProgress',progress:{stage:'compiling',startedAt:1,message:'Compiling LaTeX (2/3)…'}},true);
      await screenshot('pdf-generation-'+mode+'-'+width);
      await event({type:'pdfGenerationProgress',progress:null});
      await event({type:'pdfGenerationResult',outcome:'created'});
      await set({...pdf,available:true});
      assert.deepEqual(await labels(),['Generate PDF from RR','Import review from PDF']);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-status").textContent'),'PDF created.');
      await event({type:'pdfGenerationResult',outcome:'created',warnings:['Some references or citations are unresolved in the review PDF.','Citation smith is undefined.']});
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-warnings").hidden'),false);
      assert.match(await cdp.evaluate('document.querySelector(".pdf-generation-status").textContent'),/unresolved/);
      assert.match(await cdp.evaluate('document.querySelector(".pdf-generation-warnings li").textContent'),/smith/);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-spinner").hidden'),true);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-generate").getAttribute("aria-busy")'),'false');
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-elapsed").textContent'),'');
      await click('.pdf-review-import');
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-status").hidden'),true);
      assert.equal(await cdp.evaluate('(() => {const r=document.querySelector(".change-scrollbar").getBoundingClientRect(),s=document.querySelector("[data-scroll-area]").getBoundingClientRect();return Math.abs(r.top-s.top)<1&&Math.abs(r.bottom-s.bottom)<1;})()'),true,'Hiding the status row realigns the minimap');
      await set({...pdf,available:true});
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-generate").disabled'),false);
      assert.deepEqual(await sent(),[{type:'generateReviewPdf',revision:fixture.revision},{type:'importPdfReview',revision:fixture.revision}]);
    });
    await runTest(width+'px '+mode+': lost PDF requests, Stop and status replies recover without a second build',async()=>{
      await set(pdf);await cdp.evaluate('window.__messages=[]');
      await cdp.evaluate(`(() => {
        const schedule=window.setTimeout, clear=window.clearTimeout, now=Date.now, timers=new Map();
        let id=0, offset=0;
        Date.now=()=>now()+offset;
        window.setTimeout=(fn,ms,...args)=>{
          if(ms!==5000 && ms!==15000) return schedule(fn,ms,...args);
          timers.set(--id,{fn,ms});return id;
        };
        window.clearTimeout=k=>timers.delete(k)||clear(k);
        window.__stepPdf=ms=>{
          const hit=[...timers].find(([,v])=>v.ms===ms);
          if(!hit) throw Error('Missing PDF timer '+ms);
          timers.delete(hit[0]);offset+=ms;hit[1].fn();
        };
        window.__agePdf=ms=>{offset+=ms;};
        window.__endPdfClock=()=>{window.setTimeout=schedule;window.clearTimeout=clear;Date.now=now;delete window.__stepPdf;delete window.__agePdf;};
      })()`);
      const step=async ms=>{await cdp.evaluate('window.__stepPdf('+ms+')');await settle();};
      const check=()=>cdp.evaluate('window.__messages.filter(m=>m.type==="checkPdfGeneration").at(-1)');
      const status=()=>cdp.evaluate('document.querySelector(".pdf-generation-status [role=status]").textContent');
      const ready=()=>cdp.evaluate('!document.querySelector(".pdf-review-generate").disabled && document.querySelector(".pdf-review-cancel").hidden && !!document.querySelector(".button-accept:enabled")');
      try {
        await click('.pdf-review-generate');
        const first=(await rawSent())[0].buildId;
        await step(5000);
        const late=await check();assert.equal(late.buildId,first);
        await step(5000);
        assert.match(await status(),/unconfirmed/i);assert.ok(await ready());
        await click('.pdf-review-generate');
        const buildId=(await rawSent()).at(-1).buildId;
        assert.notEqual(buildId,first);
        const progress={stage:'compiling',startedAt:Date.now(),message:'Pass 1',buildId,cancellable:true};
        await event({...late,type:'pdfGenerationStatus',busy:false,progress:null});
        await event({type:'pdfGenerationProgress',progress:{...progress,buildId:first}});
        await event({type:'pdfGenerationProgress',buildId:first,progress:null});
        await event({type:'pdfGenerationResult',buildId:first,outcome:'cancelled'});
        assert.match(await status(),/Requesting/);
        await click('.pdf-review-cancel');
        await step(5000);await step(5000);
        assert.match(await status(),/Cancellation unconfirmed/);assert.ok(await ready());
        await click('.pdf-check-status');
        await event({...await check(),type:'pdfGenerationStatus',busy:true,progress});
        assert.equal(await status(),'Pass 1');
        await event({type:'busy',busy:true});
        await step(15000);
        await event({...await check(),type:'pdfGenerationStatus',busy:true,progress});
        assert.equal(await status(),'Pass 1');
        await cdp.evaluate('window.__agePdf(160000)');
        await step(15000);
        await event({...await check(),type:'pdfGenerationStatus',busy:true,progress});
        assert.match(await status(),/No new progress/);
        await click('.pdf-check-status');
        await event({...await check(),type:'pdfGenerationStatus',busy:true,progress});
        await click('.pdf-review-cancel');
        const stops=async()=> (await rawSent()).filter(m=>m.type==='cancelReviewPdf').length;
        const before=await stops();
        await step(5000);
        const missingStop={...await check(),type:'pdfGenerationStatus',busy:true,progress};
        await event(missingStop);await event(missingStop);
        assert.equal(await stops(),before+1);
        assert.deepEqual((await rawSent()).at(-1),{type:'cancelReviewPdf',buildId});
        await event({type:'pdfGenerationProgress',progress:{...progress,stage:'cancelling',cancellable:false,message:'Stopping…'}});
        await step(5000);
        assert.match(await status(),/Cancellation unconfirmed/);
        assert.ok(await cdp.evaluate('document.querySelector(".pdf-review-generate").disabled && !document.querySelector(".pdf-check-status").disabled'));
        await click('.pdf-check-status');
        await event({...await check(),type:'pdfGenerationStatus',busy:false,progress:null,result:{buildId,outcome:'cancelled'}});
        assert.ok(await ready());assert.match(await status(),/cancelled/);
        assert.equal((await rawSent()).filter(m=>m.type==='generateReviewPdf').length,2);
        await click('.pdf-review-generate');
        await step(5000);
        await event({...await check(),type:'pdfGenerationStatus',busy:false,progress:null});
        assert.match(await status(),/No active PDF build/);assert.ok(await ready());
        await click('.pdf-review-generate');
        const last=(await rawSent()).at(-1).buildId;
        await event({type:'busy',busy:true});
        await event({type:'pdfGenerationProgress',buildId:last,progress:null});
        await event({type:'pdfGenerationResult',buildId:last,outcome:'cancelled'});
        await step(5000);
        await event({...await check(),type:'pdfGenerationStatus',busy:false,progress:null,result:{buildId:last,outcome:'cancelled'}});
        assert.ok(await ready());
      } finally {await cdp.evaluate('window.__endPdfClock()');}
    });
    await runTest(width+'px '+mode+': Stop works before the first reply and during confirmation',async()=>{
      const narrow=width===620;
      if(narrow) await cdp.send('Emulation.setDeviceMetricsOverride',{width:438,height:850,deviceScaleFactor:1,mobile:false});
      try {
        let previous;
        for(const waiting of [false,true]){
          await set(pdf);await cdp.evaluate('window.__messages=[]');
          await click('.pdf-review-generate');
          const [request]=await rawSent(), {buildId}=request;
          assert.ok(buildId);assert.notEqual(buildId,previous);previous=buildId;
          const progress={stage:'confirming',buildId,cancellable:true,startedAt:Date.now()-390000,message:'Confirm the build in VS Code or press Esc to cancel.'};
          if(waiting) await event({type:'pdfGenerationProgress',progress});
          assert.ok(await cdp.evaluate('(() => {const b=document.querySelector(".pdf-review-cancel"),g=document.querySelector(".pdf-review-generate");return b.textContent==="Stop"&&!b.disabled&&b.offsetWidth>0&&g.nextElementSibling===b&&b.getBoundingClientRect().right<=innerWidth;})()'));
          if(narrow && mode==='unified' && !waiting) await screenshot('pdf-stop-immediate');
          await clickReviewSurface('.pdf-review-cancel');
          await event({type:'pdfGenerationProgress',progress});
          await click('.pdf-review-cancel');
          assert.deepEqual(await rawSent(),[request,{type:'cancelReviewPdf',buildId}]);
          assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-cancel").textContent'),'Stopping…');
          await event({type:'pdfGenerationResult',outcome:'cancelled',buildId});
        }
      } finally {
        if(narrow) await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:850,deviceScaleFactor:1,mobile:false});
      }
    });
    await runTest(width+'px '+mode+': only the current cancellable PDF build accepts a stop request, even while busy',async()=>{
      const cancel='document.querySelector(".pdf-review-cancel")';
      const progress={stage:'diffing',buildId:'build-1',cancellable:true,startedAt:Date.now()-181000,message:'Generating the marked-up LaTeX comparison…'};
      await set(pdf);await cdp.evaluate('window.__messages=[]');
      await click('.pdf-review-generate');
      assert.ok(await cdp.evaluate('!'+cancel+'.hidden && !'+cancel+'.disabled'));
      progress.buildId=(await rawSent())[0].buildId;
      await event({type:'pdfGenerationProgress',progress});
      await event({type:'busy',busy:true});
      assert.ok(await cdp.evaluate('!'+cancel+'.disabled && !'+cancel+'.hidden'));
      assert.ok(await cdp.evaluate('[...document.querySelectorAll(".pdf-review-controls button:not(.pdf-review-cancel),.file-actions button")].every(b=>b.disabled)'));
      await screenshot('pdf-cancel-'+mode+'-'+width);
      if (mode==='unified' && width===620) await capturePdfBar('pdf-cancel-bar');
      await cdp.evaluate('window.__setReview({...window.__review,busy:true})');await settle();
      assert.ok(await cdp.evaluate('!'+cancel+'.disabled'));
      if (mode==='unified') {
        await cdp.evaluate(cancel+'.focus()');
        await nativeEditorKey('Enter');
      } else await clickReviewSurface('.pdf-review-cancel');
      await event({type:'pdfGenerationProgress',progress});
      await click('.pdf-review-cancel');
      assert.ok(await cdp.evaluate(cancel+'.disabled && '+cancel+'.textContent==="Stopping…"'));
      assert.deepEqual(await sent(),[{type:'generateReviewPdf',revision:fixture.revision},{type:'cancelReviewPdf',buildId:progress.buildId}]);
      await event({type:'pdfGenerationProgress',progress:{...progress,stage:'cancelling',cancellable:false,message:'Cancelling PDF generation…'}});
      assert.ok(await cdp.evaluate(cancel+'.disabled && !'+cancel+'.hidden'));
      await event({type:'pdfGenerationResult',outcome:'cancelled'});
      await set({...pdf,available:true});
      assert.ok(await cdp.evaluate(cancel+'.hidden && document.activeElement===document.querySelector(".pdf-review-generate")'));
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-status").textContent'),'PDF generation cancelled.');
      await click('.pdf-review-generate');
      await event({type:'pdfGenerationProgress',progress:{...progress,buildId:'build-2',stage:'compiling'}});
      assert.ok(await cdp.evaluate('!'+cancel+'.disabled && !'+cancel+'.hidden'));
      await event({type:'pdfGenerationProgress',progress:{...progress,buildId:'build-2',stage:'saving',cancellable:false}});
      await click('.pdf-review-cancel');
      assert.ok(await cdp.evaluate(cancel+'.hidden && '+cancel+'.disabled'));
      assert.equal((await sent()).filter(m=>m.type==='cancelReviewPdf').length,1);
      await event({type:'pdfGenerationResult',outcome:'created'});
    });
    const logHidden=()=>cdp.evaluate('[...document.querySelectorAll(".pdf-log-toggle,.pdf-log-copy,.pdf-log-output")].every(n=>!n.getClientRects().length)');
    await runTest(width+'px '+mode+': only failed comparisons and compilations can expose the PDF log controls',async()=>{
      await set({...pdf,available:true});await click('.pdf-review-generate');
      assert.ok(await logHidden());
      await event({type:'pdfGenerationProgress',progress:{stage:'compiling',startedAt:Date.now(),message:'Compiling…',buildId:'running',cancellable:true}});
      assert.ok(await logHidden());
      for(const stage of ['confirming','preparing','diffing','annotating','saving','cancelling','generic',undefined,'compiling']){
        const outcomes=['diffing','compiling'].includes(stage)?['cancelled','created']:['failed'];
        for(const outcome of outcomes){
          await event({type:'pdfGenerationResult',outcome,stage,buildId:'other',error:'Build message',log:'Diagnostic text'});
          assert.ok(await logHidden(),outcome+' during '+stage+' exposes no log controls');
        }
      }
    });
    await runTest(width+'px '+mode+': comparison timeouts and structural failures have logs even before the first PDF exists',async()=>{
      for(const [buildId,error] of [
        ['timeout','latexdiff timed out after 120 seconds while building the review PDF.'],
        ['delimiter','latexdiff split a LaTeX environment or math delimiter in change 2 at source line 12.']
      ]){
        const log='[0.2s] [latexdiff --math-markup=fine] Started\n[stderr] <bad-input>\nBuild failed during diffing. '+error;
        await set(pdf);await cdp.evaluate('window.__messages=[]');
        await click('.pdf-review-generate');
        await event({type:'pdfGenerationProgress',progress:{stage:'diffing',startedAt:Date.now(),message:'Comparing…',buildId,cancellable:true}});
        assert.ok(await logHidden());
        await event({type:'pdfGenerationResult',outcome:'failed',stage:'diffing',buildId,error,log});
        await set(pdf);
        assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-status strong").textContent'),'LaTeX comparison failed');
        assert.equal(await cdp.evaluate('document.querySelector(".pdf-build-error").textContent'),error);
        await clickReviewSurface('.pdf-review-import:disabled + .pdf-log-toggle');
        assert.equal(await cdp.evaluate('document.querySelector(".pdf-log-output").textContent'),log);
        assert.equal(await cdp.evaluate('document.querySelector(".pdf-log-output bad-input")'),null);
        await click('.pdf-log-copy');
        assert.deepEqual(await sent(),[{type:'generateReviewPdf',revision:fixture.revision},{type:'copyPdfBuildLog',buildId}]);
        await click('.pdf-review-generate');assert.ok(await logHidden());
        await event({type:'pdfGenerationResult',outcome:'cancelled',stage:'diffing'});
        assert.ok(await logHidden());
      }
    });
    await runTest(width+'px '+mode+': compilation failure shows a selectable log and scoped copy feedback until retry',async()=>{
      const error='pdflatex could not build the review PDF. review.tex:42: Undefined control sequence.';
      const buildId='failed-3', log='[0.0s] Checking request and source…\n<img src=x onerror=window.__xss=99>\n'+
        '[0.1s] Copying LaTeX sources and dependencies…\n[0.2s] Generating the marked-up LaTeX comparison…\n'+
        '[0.8s] Checking the LaTeX compiler…\n[0.9s] Compiling PDF — pass 1…\n'+
        '[0.9s] pdflatex -interaction=nonstopmode review.tex\nThis is pdfTeX, Version 3.141592653-2.6-1.40.26\n'+
        'entering extended mode\n(./review.tex\nLaTeX2e <2024-11-01>\nDocument Class: article\n'+
        'review.tex:42: Undefined control sequence.\nl.42 \\unknowncommand\n\n'+
        'review.tex:42: Fatal error occurred, no output PDF file produced!\nTranscript written on review.log.\n'+
        '[1.4s] Build failed during compiling. '+error;
      await set({...pdf,available:true});await cdp.evaluate('window.__messages=[]');
      await click('.pdf-review-generate');
      await event({type:'pdfGenerationResult',outcome:'failed',stage:'compiling',buildId,error,log});
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-status strong").textContent'),'LaTeX compilation failed');
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-build-error").textContent'),error);
      await set({...pdf,available:true,error:'Existing PDF is no longer valid.'});
      assert.ok(await cdp.evaluate('!document.querySelector(".pdf-review-error").hidden && !document.querySelector(".pdf-generation-status").hidden'));
      await set({...pdf,available:true,error});
      assert.ok(await cdp.evaluate('document.querySelector(".pdf-review-error").hidden && !document.querySelector(".pdf-generation-status").hidden'));
      const copyVisible=()=>cdp.evaluate('!!document.querySelector(".pdf-log-copy")?.getClientRects().length');
      assert.ok(await cdp.evaluate('('+(()=>{
        const button=document.querySelector('.pdf-review-import + .pdf-log-toggle');
        if (!button || button.disabled || button.textContent.trim()!=='Show log' || button.getAttribute('aria-expanded')!=='false') return false;
        const left=button.previousElementSibling.getBoundingClientRect(),right=button.getBoundingClientRect();
        return right.width>0 && right.left>=left.right && right.right<=innerWidth &&
          Math.abs(left.top+left.height/2-right.top-right.height/2)<1 &&
          !document.querySelector('.pdf-log-output')?.getClientRects().length;
      }).toString()+')()'),'Show log immediately follows Import on the same toolbar row');
      assert.equal(await copyVisible(),false);
      if (mode==='unified' && width===620) await capturePdfBar('pdf-log-collapsed-bar');
      await screenshot('pdf-log-collapsed-'+mode+'-'+width);
      await clickReviewSurface('.pdf-log-toggle');
      assert.ok(await copyVisible());
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-log-output").textContent'),log);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-log-output img")'),null);
      assert.ok(await cdp.evaluate('(()=>{const p=document.querySelector(".pdf-log-output");return Math.abs(p.scrollHeight-p.clientHeight-p.scrollTop)<=1;})()'));
      if (mode==='unified' && width===620) await capturePdfBar('pdf-log-bar');
      await cdp.evaluate('document.querySelector(".pdf-log-output").scrollTop=27');await settle();
      await click('.pdf-log-toggle');await click('.pdf-log-toggle');
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-log-output").scrollTop'),27);
      await set({...pdf,available:true});
      assert.ok(await cdp.evaluate('document.querySelector(".pdf-log-toggle").getAttribute("aria-expanded")==="true"'));
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-log-output").scrollTop'),27);
      assert.ok(await cdp.evaluate('(()=>{const p=document.querySelector(".pdf-log-output"),b=p.getBoundingClientRect();return p.scrollHeight>p.clientHeight&&b.left>=0&&b.right<=innerWidth&&b.bottom<=document.querySelector("[data-scroll-area]").getBoundingClientRect().top;})()'));
      await screenshot('pdf-log-expanded-'+mode+'-'+width);
      await cdp.evaluate('document.querySelector(".pdf-log-output").focus()');
      assert.deepEqual(await clipboardShortcut('a','ctrlKey','.pdf-log-output'),{forwarded:false,prevented:true});
      assert.deepEqual(await clipboardShortcut('c','metaKey','.pdf-log-output'),{forwarded:false,prevented:false});
      assert.deepEqual(await clipboardEvent('copy','','.pdf-log-output'),{text:log,prevented:true});
      await click('.pdf-log-copy');await click('.pdf-log-copy');
      assert.deepEqual(await sent(),[{type:'generateReviewPdf',revision:fixture.revision},{type:'copyPdfBuildLog',buildId}]);
      const feedback=()=>cdp.evaluate('document.querySelector(".pdf-log-feedback").textContent');
      await event({type:'pdfBuildLogCopied',buildId:'stale',ok:true});assert.equal(await feedback(),'Copying…');
      await event({type:'pdfBuildLogCopied',buildId,ok:false});assert.match(await feedback(),/Copy failed/);
      await click('.pdf-log-copy');
      await event({type:'pdfBuildLogCopied',buildId,ok:true});assert.equal(await feedback(),'Copied');
      await click('.pdf-log-toggle');assert.ok(await cdp.evaluate('!document.querySelector(".pdf-log-output")?.getClientRects().length'));
      assert.equal(await copyVisible(),false);
      await click('.pdf-review-generate');assert.ok(await logHidden(),'Retry clears the prior log');
      await event({type:'pdfGenerationResult',outcome:'failed',stage:'compiling',buildId:'failed-4',error});
      await click('.pdf-log-toggle');assert.equal(await cdp.evaluate('document.querySelector(".pdf-log-output").textContent'),error);
      await set(pdf);await click('.pdf-review-generate');
      await event({type:'pdfGenerationResult',outcome:'cancelled'});
    });
    await runTest(width+'px '+mode+': cancellation and build failures stop the spinner and allow retry without losing the existing PDF',async()=>{
      for(const outcome of ['cancelled','failed']){
        await set({...pdf,available:true});await cdp.evaluate('window.__messages=[]');
        await click('.pdf-review-generate');
        await event({type:'busy',busy:true});
        await event({type:'pdfGenerationProgress',progress:null});
        await event({type:'pdfGenerationResult',outcome,error:outcome==='failed'?'Compiler failed.':undefined});
        await set({...pdf,available:true,...(outcome==='failed'?{error:'Compiler failed. <img src=x onerror=window.__xss=99>'}:{})});
        assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-spinner").hidden'),true);
        if (outcome === 'failed') {
          assert.equal(await cdp.evaluate('document.querySelector(".pdf-build-error").textContent'),'Compiler failed.');
          assert.match(await cdp.evaluate('document.querySelector(".pdf-review-error").textContent'),/Compiler failed/);
          assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-summary")'),null);
        } else {
          assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-status").textContent'),'PDF generation cancelled.');
          assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-summary").hidden'),true);
        }
        assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-generate").disabled'),false);
        assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-import").disabled'),false);
        assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-error img")'),null);
        await click('.pdf-review-generate');
        assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-spinner").hidden'),false);
        assert.deepEqual(await sent(),[{type:'generateReviewPdf',revision:fixture.revision},{type:'generateReviewPdf',revision:fixture.revision}]);
        await event({type:'pdfGenerationResult',outcome:'cancelled'});await set({...pdf,available:true});
      }
    });
    await runTest(width+'px '+mode+': restored generation progress survives state refresh and reduced motion keeps textual feedback',async()=>{
      await set({...pdf,available:true});
      await event({type:'pdfGenerationProgress',progress:{stage:'compiling',startedAt:Date.now()-2000,message:'Compiling LaTeX (1/3)…'}});
      await cdp.evaluate('window.__setReview({...window.__review,busy:true})');await settle();
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-generate").textContent'),'Generating PDF…');
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-status [role=status]").textContent'),'Compiling LaTeX (1/3)…');
      assert.equal(await cdp.evaluate('[...document.querySelectorAll(".pdf-review-bar button,.file-actions button")].every(node=>node.disabled)'),true);
      await cdp.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
      assert.equal(await cdp.evaluate('getComputedStyle(document.querySelector(".pdf-generation-spinner")).animationName'),'none');
      assert.match(await cdp.evaluate('document.querySelector(".pdf-generation-status").textContent'),/Compiling LaTeX/);
      await cdp.send('Emulation.setEmulatedMedia',{features:[]});
      await event({type:'pdfGenerationResult',outcome:'cancelled'});await set({...pdf,available:true});
    });
    await runTest(width+'px '+mode+': companion arrival and removal keep both directions visible without automatic import',async()=>{
      await set({...pdf,available:true});await cdp.evaluate('window.__messages=[]');
      assert.deepEqual(await labels(),['Generate PDF from RR','Import review from PDF']);
      assert.ok(await cdp.evaluate('!document.querySelector(".pdf-review-generate").disabled && !document.querySelector(".pdf-review-import").disabled'));
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-summary").textContent'),'PDF available. Import its review when ready.');
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-apply")'),null);assert.deepEqual(await sent(),[]);
      const before=await cdp.evaluate('JSON.stringify(window.__review.files)');
      await click('.pdf-review-import');assert.deepEqual(await sent(),[{type:'importPdfReview',revision:fixture.revision}]);
      assert.equal(await cdp.evaluate('JSON.stringify(window.__review.files)'),before);
      await set(pdf);assert.deepEqual(await labels(),['Generate PDF from RR','Import review from PDF']);
      assert.ok(await cdp.evaluate('document.querySelector(".pdf-review-import").disabled'));assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-summary")'),null);
    });
    await runTest(width+'px '+mode+': Import applies PDF decisions through one host action without a separate Apply button',async()=>{
      await set({...pdf,available:true});await cdp.evaluate('window.__messages=[]');
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-apply")'),null);
      await click('.pdf-review-import');await click('.pdf-review-import');
      assert.deepEqual(await sent(),[{type:'importPdfReview',revision:fixture.revision}]);
      await set({...pdf,available:true,imported:true,applied:true,pending:1,accepted:2,ignored:1,pdfHash:'a'.repeat(64)});
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-summary").textContent'),'PDF review: 2 accepted · 1 ignored · 1 pending');
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-apply")'),null);
      const resolved=structuredClone(fixture.files);resolved[0].hunks.forEach((h,i)=>h.decision=i===3?'ignored':'accepted');
      await set({...pdf,available:true,imported:true,pending:0,accepted:3,ignored:1,applied:true},{files:resolved,closed:true});
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-summary").textContent'),'PDF review applied.');
      assert.equal(await cdp.evaluate('document.querySelector(".summary .accepted").textContent'),'3 accepted');
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-apply")'),null);
      assert.deepEqual(await sent(),[{type:'importPdfReview',revision:fixture.revision}]);
    });
    await runTest(width+'px '+mode+': PDF build logs are absent while real import errors remain visible and safe',async()=>{
      const warnings=['LaTeX Warning: Reference missing-label undefined.', 'Overfull \\hbox (11.7pt too wide)', 'Package warning: <img src=x onerror=window.__xss=77>'];
      const review={...pdf,available:true,imported:true,applied:true,pending:0,accepted:3,ignored:1,pdfHash:'f'.repeat(64),warnings};
      await set(review);await cdp.evaluate('window.__messages=[]');
      const before=await cdp.evaluate('JSON.stringify(window.__review.files)');
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-build-warnings,.pdf-build-warning,.pdf-review-error")'),null);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-bar [role=alert]")'),null);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-summary").textContent'),'PDF review applied.');
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-bar").textContent.includes("LaTeX Warning")'),false);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-bar").textContent.includes("Overfull")'),false);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-bar img")'),null);
      assert.equal(await cdp.evaluate('JSON.stringify(window.__review.files)'),before);
      assert.deepEqual(await sent(),[]);
      await screenshot('pdf-import-result-'+mode+'-'+width);
      await set({...review,imported:false,applied:false,error:'PDF decisions could not be read. <svg onload=window.__xss=88>'});
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-error").getAttribute("role")'),'alert');
      assert.match(await cdp.evaluate('document.querySelector(".pdf-review-error").textContent'),/PDF decisions could not be read/);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-error svg")'),null);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-error").closest("details")'),null);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-bar").textContent.includes("LaTeX Warning")'),false);
    });
    await runTest(width+'px '+mode+': Open PDF review launches the companion without changing source decisions',async()=>{
      await set(pdf);assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-open")'),null);
      await set({...pdf,available:true});await cdp.evaluate('window.__messages=[]');
      const before=await cdp.evaluate('JSON.stringify(window.__review.files)');
      const warning='Duplicate labels (lem:first, eq:second). Some reference numbers or links may be incorrect.';
      await event({type:'pdfGenerationResult',outcome:'created',warnings:[warning]});
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-status [role=status]").textContent'),'PDF created. '+warning);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-failed,.pdf-log-toggle")'),null);
      await click('.pdf-review-open');
      assert.deepEqual(await sent(),[{type:'openPdfReview'}]);
      assert.equal(await cdp.evaluate('JSON.stringify(window.__review.files)'),before);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-import").disabled'),false,'Opening does not lock the review as a decision');
      await set({...pdf,available:true},{busy:true});await cdp.evaluate('window.__messages=[]');await click('.pdf-review-open');assert.deepEqual(await sent(),[]);
    });
    await runTest(width+'px '+mode+': invalidating an imported PDF removes stale counts until another import',async()=>{
      await set({...pdf,available:true,imported:true,pending:0,accepted:4,ignored:0,canApply:true,pdfHash:'e'.repeat(64)});
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-apply")'),null);
      await set({...pdf,available:true,imported:false,pending:0,accepted:4,ignored:0,canApply:true,pdfHash:'e'.repeat(64)});
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-apply")'),null);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-summary").textContent'),'PDF available. Import its review when ready.');
      await cdp.evaluate('window.__messages=[]');await click('.pdf-review-import');
      assert.deepEqual(await sent(),[{type:'importPdfReview',revision:fixture.revision}]);
    });
    await runTest(width+'px '+mode+': one notice below the PDF buttons gives current errors priority over availability and old results',async()=>{
      const stale='The original or local review decisions changed since the PDF review was applied. Keep those edits and generate a new review PDF.';
      const belowButtons=()=>cdp.evaluate(`(() => {
        const bar=document.querySelector('.pdf-review-bar'),controls=bar.querySelector('.pdf-review-controls').getBoundingClientRect();
        const notices=[...bar.querySelectorAll('.pdf-review-message,.pdf-generation-status')].filter(n=>n.getClientRects().length);
        return notices.map(n=>({role:n.getAttribute('role'),text:n.textContent,below:n.getBoundingClientRect().top>=controls.bottom}));
      })()`);
      const ready=[{role:'status',text:'PDF available. Import its review when ready.',below:true}];
      await set({...pdf,available:true});
      assert.deepEqual(await belowButtons(),ready);
      await screenshot('pdf-available-'+mode+'-'+width);
      await event({type:'pdfGenerationResult',outcome:'created',warnings:['Old warning','Old details']});
      await set({...pdf,available:true,error:stale});
      assert.deepEqual(await belowButtons(),[{role:'alert',text:stale,below:true}]);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-bar").textContent.includes("PDF available")'),false);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-generation-warnings").hidden'),true);
      await screenshot('pdf-stale-'+mode+'-'+width);
      await set({...pdf,available:true,imported:true,applied:true,pending:0,error:stale});
      assert.deepEqual(await belowButtons(),[{role:'alert',text:stale,below:true}]);
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-summary")'),null);
      await set({...pdf,available:true});
      assert.deepEqual(await belowButtons(),ready);
      await click('.pdf-review-generate');
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-summary").hidden'),true);
      await event({type:'pdfGenerationResult',outcome:'created'});
      await set({...pdf,available:true});
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-summary").hidden'),true);
      await set(pdf);
      assert.deepEqual(await belowButtons(),[]);
    });
    await runTest(width+'px '+mode+': Generate uses the current RR even with an existing stale PDF and errors leave source review usable',async()=>{
      await set({...pdf,available:true,error:'The returned PDF does not match this export. <img src=x onerror=window.__xss=1>'});
      assert.ok(await cdp.evaluate('!document.querySelector(".pdf-review-generate").disabled && !document.querySelector(".pdf-review-import").disabled'));
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-regenerate")'),null,'No third regeneration button');
      assert.ok(await cdp.evaluate('document.querySelector(".pdf-review-error").textContent.includes("<img")'));
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-error img")'),null);
      assert.ok(await cdp.evaluate('[...document.querySelectorAll(".file-actions button")].filter(node=>!node.dataset.focusKey.endsWith(":undoFile")).every(node=>!node.disabled)'));
      await cdp.evaluate('window.__messages=[]');await click('.pdf-review-generate');
      assert.deepEqual(await sent(),[{type:'generateReviewPdf',revision:fixture.revision}]);
    });
    await runTest(width+'px '+mode+': PDF imports require trust while opening a companion remains available',async()=>{
      await set(pdf,{trusted:false});assert.ok(await cdp.evaluate('document.querySelector(".pdf-review-generate").disabled'));
      await set({...pdf,available:true,imported:true,canApply:true,pending:0,pdfHash:'c'.repeat(64)},{trusted:false});
      assert.ok(await cdp.evaluate('document.querySelector(".pdf-review-import").disabled && document.querySelector(".pdf-review-generate").disabled && !document.querySelector(".pdf-review-open").disabled'));
      await set(pdf);await cdp.evaluate('(() => {const next=structuredClone(window.__review);next.files[0].hunks[0].conflict="Source changed";window.__setReview(next);})()');await settle();
      assert.ok(await cdp.evaluate('document.querySelector(".pdf-review-generate").disabled'));
      await set({supported:false,available:false,filename:'other.rr.pdf'});
      assert.equal(await cdp.evaluate('document.querySelector(".pdf-review-bar")'),null);
    });
    await runTest(width+'px '+mode+': PDF operations cannot discard an active draft or run during host work',async()=>{
      await set({...pdf,available:true,imported:true,pending:0,accepted:4,ignored:0,canApply:true,pdfHash:'d'.repeat(64)});
      await openEdit('grow');await writeDraft('Retain this PDF review draft.');
      assert.ok(await cdp.evaluate('[...document.querySelectorAll(".pdf-review-bar button")].every(node=>node.disabled)'));
      await cdp.evaluate('window.__messages=[]');await click('.pdf-review-import');await click('.pdf-review-generate');await click('.pdf-review-open');assert.equal((await sent()).length,0);
      assert.equal((await editSnapshot()).draft,'Retain this PDF review draft.');
      await editorKey('Escape');await settle();
      await set({...pdf,available:true},{busy:true});assert.ok(await cdp.evaluate('[...document.querySelectorAll(".pdf-review-bar button")].every(node=>node.disabled)'));
    });
    await runTest(width+'px '+mode+': PDF toolbar wraps within narrow preview without covering code',async()=>{
      await set({...pdf,available:true,imported:true,pending:0,accepted:3,ignored:1,canApply:true,pdfHash:'d'.repeat(64)});
      const fit=await cdp.evaluate('(() => {const bar=document.querySelector(".pdf-review-bar").getBoundingClientRect(),scroll=document.querySelector("[data-scroll-area]").getBoundingClientRect();return {fit:[...document.querySelectorAll(".pdf-review-controls button")].every(node=>{const r=node.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth;}),above:bar.bottom<=scroll.top+1};})()');
      assert.deepEqual(fit,{fit:true,above:true});await screenshot('pdf-review-'+mode+'-'+width);
    });
  }
}


async function runCleanTests(width) {
  const selector='.clean-request';
  const disabled=()=>cdp.evaluate('document.querySelector(".clean-request").disabled');
  const sent=()=>cdp.evaluate('window.__messages.filter(m=>["cleanRequest","undoFile","decideFile","undo","decide","deleteRequest"].includes(m.type))');
  const show=async next=>{await cdp.evaluate('window.__setReview('+JSON.stringify(next)+');window.__messages=[]');await settle();};
  for(const unified of [false,true]){
    const label=width+'px '+(unified?'unified':'split')+' Clean';
    const mixed=structuredClone(fixture),file=mixed.files[0];
    file.hunks[2].decision='accepted';file.hunks[3].decision='ignored';
    const insert=file.hunks[2];
    const saved=file.before.slice(0,insert.start)+insert.after+file.before.slice(insert.end);
    await runTest(label+': Quick Review, Clean and Pending all stay in order, with a single revision-bound request',async()=>{
      await freshOpeningFixture(width,unified,mixed);
      const view=await quickSnapshot();
      assert.equal(await cdp.evaluate('document.querySelector(".quick-review-toggle + .clean-request")?.textContent'),'Clean');
      assert.equal(await disabled(),false);
      assert.ok(view.toggle.right<=view.clean.x && view.clean.right<=width && Math.abs(view.toggle.y-view.clean.y)<.7);
      assert.ok(view.clean.right<=view.bulk[0].x || view.clean.bottom<=view.bulk[0].y);
      assert.ok(view.bulk.at(-1).right<=width+.7);
      await screenshot('clean-'+width+'-'+(unified?'unified':'split'));
      if(unified){
        await clickReviewSurface('.quick-review-toggle');
        assert.equal((await quickSnapshot()).enabled,true);
      }
      await clickReviewSurface(selector);
      assert.equal((await quickSnapshot()).enabled,false);
      assert.equal(await disabled(),true);
      await clickReviewSurface(selector);
      assert.deepEqual(await sent(),[{type:'cleanRequest',filePath:file.path,revision:mixed.revision}]);
      // Simulate the refreshed host snapshot with the accepted insertion now part of the baseline.
      await show({...mixed,revision:'cleaned',files:[{...file,before:saved,hunks:file.hunks.slice(0,2)}]});
      assert.equal(await disabled(),true);
      assert.deepEqual(await cdp.evaluate('[...document.querySelectorAll(".summary .badge")].map(b=>b.textContent)'),['2 pending','0 accepted','0 ignored']);
      assert.equal(await cdp.evaluate('document.querySelectorAll(".hunk-accepted,.hunk-ignored").length'),0);
      assert.equal(await originalProjection(),saved);
      await assertTextProjection();
    });
    await runTest(label+': unsafe requests and active drafts block removal',async()=>{
      const conflict=structuredClone(mixed);conflict.files[0].hunks[0].conflict='Original changed';
      for(const next of [fixture,conflict,{...mixed,busy:true},{...mixed,trusted:false},{...mixed,files:[{...file,issue:'Unavailable'}]}]){
        await show(next);
        assert.equal(await disabled(),true);
        await clickReviewSurface(selector);
        assert.deepEqual(await sent(),[]);
      }
      await show(mixed);await openEdit('grow');
      assert.equal(await disabled(),true);
      await cdp.evaluate('document.querySelector(".clean-request").click()');
      assert.deepEqual(await sent(),[]);assert.ok(await editSnapshot());
      await editorKey('Escape');assert.equal(await editSnapshot(),null);
    });
    await runTest(label+': Start new review appears only for completed and empty requests',async()=>{
      const start = '[data-focus-key$=":startNewReview"]';
      await show(mixed);
      assert.equal(await cdp.evaluate('!!document.querySelector('+JSON.stringify(start)+')'),false);
      const done = structuredClone(mixed);
      done.closed = true;
      for(const hunk of done.files[0].hunks) if(hunk.decision==='pending') hunk.decision='ignored';
      for (const next of [done,{...done,closed:false,revision:'empty',files:[{...file,hunks:[]}]}]) {
        await show({...next,trusted:false});
        assert.equal(await cdp.evaluate('document.querySelector('+JSON.stringify(start)+').disabled'),true);
        await show(next);
        await clickReviewSurface(start);
        assert.deepEqual(await cdp.evaluate('window.__messages.filter(m=>m.type==="startNewReview")'),
          [{type:'startNewReview',filePath:file.path,revision:next.revision}]);
      }
    });
    await runTest(label+': a retained completed review can be emptied without deleting the request or changing the source',async()=>{
      const done=structuredClone(mixed);
      done.closed=true;
      for(const hunk of done.files[0].hunks)if(hunk.decision==='pending')hunk.decision='ignored';
      await show(done);
      assert.equal(await disabled(),false);
      await clickReviewSurface(selector);
      assert.deepEqual(await sent(),[{type:'cleanRequest',filePath:file.path,revision:done.revision}]);
      await show({...done,revision:'empty',files:[{...file,before:saved,hunks:[]}]});
      assert.ok(await cdp.evaluate('document.querySelector(".unchanged-note") && !document.querySelector(".hunk,.clean-request")'));
      assert.equal(await originalProjection(),saved);
    });
  }
}

async function runTagTests(width) {
  const show = async state => {
    await cdp.evaluate('window.__messages=[];window.__setReview('+JSON.stringify(state)+')');
    await settle();
  };
  const sent = () => cdp.evaluate('window.__messages.filter(m=>["decideGroup","decide","editPending","editAndAccept"].includes(m.type))');
  const pointer = async (selector, button='left', modifiers=0) => {
    const point = await cdp.evaluate('('+function(selector) {
      const chip = document.querySelector(selector);
      chip.scrollIntoView({block:'nearest'});
      const box = chip.getBoundingClientRect();
      return {x:box.left+8, y:box.top+9};
    }.toString()+')('+JSON.stringify(selector)+')');
    for (const type of ['mousePressed','mouseReleased']) await cdp.send('Input.dispatchMouseEvent',{type,button,modifiers,clickCount:1,...point});
    await settle();
  };
  for (const unified of [false,true]) {
    const mode = unified ? 'unified' : 'split';
    const label = width + 'px ' + mode + ' tags';
    await runTest(label+': exact next/previous navigation retains numbered tags after Accept, Ignore and Undo',async()=>{
      const data = quickFixture(), hunks = data.files[0].hunks;
      hunks[0].tags = ['move-1','add'];
      hunks[1].tags = ['move-10'];
      hunks[2].tags = ['move-1','custom-kind-123'];
      hunks[3].tags = ['move-1'];
      await freshOpeningFixture(width,unified,data);
      const first = '[data-review-tag="move-1"]';
      const positions = () => cdp.evaluate('Array.from(document.querySelectorAll(\'[data-review-tag="move-1"] .tag-position\'),n=>n.textContent)');
      const focused = async i => {
        const info = await cdp.evaluate('('+function() {
          const chip=document.activeElement, rect=chip.getBoundingClientRect(), scroll=document.querySelector('[data-scroll-area]').getBoundingClientRect();
          return {id:chip.closest('.hunk')?.dataset.overviewHunk,visible:rect.top>=scroll.top && rect.bottom<=scroll.bottom,tag:chip.dataset.reviewTag};
        }.toString()+')()');
        assert.deepEqual(info,{id:hunks[i].id,visible:true,tag:'move-1'});
      };
      assert.deepEqual(await positions(),['1/3','2/3','3/3']);
      assert.ok(await cdp.evaluate('('+function() {
        const rect = node => node.getBoundingClientRect();
        const area=rect(document.querySelector('[data-scroll-area]')), first=rect(document.querySelector('.hunk-tag'));
        const start=rect(document.querySelector('.paired-document > .diff-row')).left;
        return first.top>=area.top && [...document.querySelectorAll('.hunk-tag')].every(chip=>{
          const block=chip.closest('.hunk'), row=rect(block.querySelector('.diff-row'));
          const actions=rect(block.querySelector('.inline-actions')), previous=chip.previousElementSibling;
          return rect(chip).left===first.left && rect(chip).right<=actions.left && actions.right<=start &&
            row.left===start && Math.abs(actions.top-row.top)<=4 && rect(chip).bottom<=rect(block).bottom &&
            (previous ? rect(previous).bottom<=rect(chip).top : rect(chip).top===actions.top) &&
            getComputedStyle(chip).userSelect==='none';
        });
      }.toString()+')()'));
      const tagState=()=>cdp.evaluate('('+function() {
        const tag=document.querySelector('[data-review-tag="move-1"]'), block=tag.closest('.hunk');
        const {x,y}=tag.getBoundingClientRect();
        return {x,y,visible:!!tag.querySelector('.tag-position').getClientRects().length,
          accept:block.querySelector('.button-accept').getBoundingClientRect().x,
          source:block.querySelector('.diff-row').getBoundingClientRect().x,height:block.offsetHeight};
      }.toString()+')()');
      const move=async(x,y)=>{await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y});await settle();};
      await move(1,1);
      const off=await tagState(); assert.equal(off.visible,false);
      await move(off.x+8,off.y+9);assert.deepEqual(await tagState(),{...off,visible:true});
      await move(1,1);assert.deepEqual(await tagState(),off);
      await pointer(first);await focused(2);
      await quickKey('Enter');await focused(3);
      await quickKey('Enter');await focused(0);
      await pointer(first,'left',8);await focused(3);
      assert.deepEqual(await sent(),[]);
      const changed=structuredClone(data);
      changed.revision='accepted';
      Object.assign(changed.files[0].hunks[2],{decision:'accepted',tags:[],displayTags:hunks[2].tags});
      Object.assign(changed.files[0].hunks[3],{decision:'ignored',tags:[],displayTags:hunks[3].tags});
      await show(changed);assert.deepEqual(await positions(),['1/3','2/3','3/3']);
      await pointer(first);await focused(2);
      await quickKey('Enter');await focused(3);
      await quickKey('Enter');await focused(0);
      assert.deepEqual(await sent(),[]);
      await show(data);assert.deepEqual(await positions(),['1/3','2/3','3/3']);
    });
    await runTest(label+': tag menu preselects eligible pending entries only and always requires group preview',async()=>{
      const data=structuredClone(fixture), file=data.files[0];
      const [grow,remove,insert,shrink]=file.hunks;
      grow.tags=['add'];grow.displayTags=['add','move-10'];grow.decision='ignored';
      remove.tags=['move-1','delete','add'];
      insert.tags=['move-1','add'];
      shrink.tags=['add','move-10'];
      await show(data);
      await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop=0');await settle();
      const chip='[data-overview-hunk="delete"] [data-review-tag="move-1"]';
      const menu='.tag-menu .review-menu-item';
      const checked=()=>cdp.evaluate('Array.from(document.querySelectorAll(".group-option input:checked"),n=>n.value)');
      if (!unified) await assertAligned(await geometry());
      if (width < 500 && !unified) {
        assert.ok(await cdp.evaluate('('+function() {
          const source = document.querySelector('[data-overview-hunk="delete"] .left .code-source');
          const gutter = source.closest('.hunk').querySelector('.action-gutter');
          const copy = source.parentElement.querySelector('.copy-block').getBoundingClientRect();
          const text = source.getBoundingClientRect();
          return text.width >= 48 && copy.right - text.left > 70 && text.right <= copy.left &&
            copy.right <= document.querySelector('.pane-splitter').getBoundingClientRect().left + .7 &&
            gutter.getBoundingClientRect().right <= text.left;
        }.toString()+')()'), 'Narrow split views need visible text and separate controls');
      }
      await screenshot('tags-'+mode+'-'+width);
      await pointer(chip,'right');
      assert.match(await cdp.evaluate('document.querySelector(".tag-menu").textContent'),/Select all with this tag/);
      await screenshot('tags-menu-'+mode+'-'+width);
      await quickKey('Escape');
      assert.ok(await cdp.evaluate('document.activeElement.dataset.reviewTag==="move-1"'));
      await editorKey('F10',{shiftKey:true});
      await clickReviewSurface(menu);assert.deepEqual(await checked(),['delete','insert']);
      await quickKey('Escape');
      shrink.conflict='External change';
      await show(data);
      await pointer('[data-review-tag="add"]','right');
      assert.match(await cdp.evaluate('document.querySelector(".tag-menu").textContent'),/2 pending · 1 blocked/);
      await clickReviewSurface(menu);
      assert.deepEqual(await checked(),['delete','insert']);
      assert.ok(await cdp.evaluate('document.querySelector(".group-option input[value=shrink]").disabled'));
      await clickReviewSurface('[data-focus-key="group:preview"]');
      assert.deepEqual(await sent(),[]);
      await clickReviewSurface('[data-focus-key="group:accept"]');
      assert.deepEqual(await sent(),[{type:'decideGroup',filePath:file.path,revision:data.revision,decision:'accepted',hunkIds:[remove.id,insert.id]}]);
      await show(data);await pointer(chip,'right');
      await cdp.evaluate('window.__staleTag=document.querySelector(".tag-menu button")');
      await show({...data,revision:'updated'});
      await cdp.evaluate('window.__staleTag.click();delete window.__staleTag');
      assert.equal(await cdp.evaluate('!!document.querySelector(".group-review-dialog,.tag-menu")'),false);
      assert.deepEqual(await sent(),[]);
    });
    await runTest(label+': notebook links deduplicate tags and navigate to the first card without manual groups',async()=>{
      const data=notebookFixture(), file=data.files[0];
      file.hunks=[{id:'a',decision:'accepted',displayTags:['move-1']},{id:'b',tags:['move-1','add']},{id:'c',tags:['move-1']}];
      file.notebook.groups[0].hunkIds=['a'];
      file.notebook.groups[1].hunkIds=['b','c'];
      await show(data);
      assert.deepEqual(await cdp.evaluate('Array.from(document.querySelectorAll(".hunk-tag"),n=>[n.dataset.reviewTag,n.closest("article").dataset.notebookCell,n.hasAttribute("aria-haspopup")])'),
        [['move-1','markdown',false],['move-1','code-a',false],['add','code-a',false]]);
      await pointer('[data-review-tag="move-1"]');
      assert.equal(await cdp.evaluate('document.activeElement.closest("article").dataset.notebookCell'),'code-a');
      await quickKey('Enter');
      assert.equal(await cdp.evaluate('document.activeElement.closest("article").dataset.notebookCell'),'markdown');
      assert.deepEqual(await sent(),[]);
    });
    await runTest(label+': navigating while editing keeps the unsaved draft and never applies a group',async()=>{
      const data=structuredClone(fixture);
      data.files[0].hunks[0].tags=['move-2'];data.files[0].hunks[2].tags=['move-2'];
      await show(data);await openEdit('grow');await writeDraft('Unsaved.\nKeep me.');
      await pointer('[data-review-tag="move-2"]');
      assert.equal((await editSnapshot()).draft,'Unsaved.\nKeep me.');
      await pointer('[data-review-tag="move-2"]','right');
      assert.ok(await cdp.evaluate('document.querySelector(".tag-menu button").disabled'));
      await quickKey('Escape');
      assert.deepEqual(await sent(),[]);
      await cdp.evaluate('document.querySelector(".pending-editor textarea").focus()');await nativeEditorKey('Escape');
      await resetFixture(width);
      assert.equal(await cdp.evaluate('document.querySelectorAll(".hunk-tags").length'),0);
    });
  }
}

async function runManualGroupTests(width) {
  const sent = () => cdp.evaluate('window.__messages.filter(m => m.type === "decideGroup")');
  const action = name => clickReviewSurface('[data-focus-key="group:'+name+'"]');
  const select = id => clickReviewSurface('.group-option input[value="'+id+'"]');
  const show = async next => {
    await cdp.evaluate('window.__messages=[];window.__setReview('+JSON.stringify(next)+')');
    await settle();
  };
  for (const unified of [false,true]) {
    const label = width+'px '+(unified?'unified':'side-by-side')+' manual group';
    await resetQuick(width,unified);
    const mixed = structuredClone(fixture), file = mixed.files[0];
    file.hunks[0].decision='ignored';
    await runTest(label+': filter by exact tags and text without losing hidden group selections', async()=>{
      const data = structuredClone(mixed), hunks = data.files[0].hunks;
      hunks[0].tags = ['resolved'];
      hunks[0].displayTags = ['resolved','move-7'];
      hunks[1].tags = ['move-1','delete','cross-reference-123','shared'];
      hunks[2].tags = ['move-10','add','shared'];
      const toggle = name => clickReviewSurface('.group-tag-filter input[value="'+name+'"]');
      const values = selector => cdp.evaluate('Array.from(document.querySelectorAll('+JSON.stringify(selector)+'),node=>node.value)');
      const visible = () => values('.group-option:not([hidden]) input');
      const search = text => cdp.evaluate('(()=>{const node=document.querySelector(".group-filter");node.value='+JSON.stringify(text)+';node.dispatchEvent(new Event("input"));})()');
      const badges = selector => cdp.evaluate('Array.from(document.querySelectorAll('+JSON.stringify(selector)+'),node=>Array.from(node.querySelectorAll(".group-tag"),tag=>tag.textContent))');
      await show(data);
      await clickReviewSurface('.group-open');
      assert.deepEqual(await values('.group-tag-filter input'),['add','cross-reference-123','delete','move-1','move-10','shared','']);
      assert.deepEqual(await badges('.group-option'),[hunks[1].tags,hunks[2].tags,[]]);
      assert.ok(await cdp.evaluate('Array.from(document.querySelectorAll(".group-tag-filters,.group-heading,.group-tag")).every(node=>node.scrollWidth<=node.clientWidth)'));
      if (unified) await screenshot('group-tags-'+width);
      await quickKey('Tab'); await quickKey('Space');
      assert.deepEqual(await visible(),['insert']);
      await select('insert'); await toggle('add'); await toggle('move-1');
      assert.deepEqual(await visible(),['delete']);
      await select('delete'); await search('inserted');
      assert.deepEqual(await visible(),[]);
      assert.ok(await cdp.evaluate('!document.querySelector(".group-list p").hidden'));
      await toggle('move-10');
      assert.deepEqual(await visible(),['insert']);
      await action('preview');
      assert.deepEqual(await badges('.group-change'),[hunks[1].tags,hunks[2].tags]);
      assert.ok(await cdp.evaluate('document.querySelector(".group-tag-filters").hidden'));
      await action('back');
      assert.deepEqual(await visible(),['insert']);
      assert.deepEqual(await values('.group-option input:checked'),['delete','insert']);
      await search('');
      assert.deepEqual(await visible(),['delete','insert']);
      await toggle('move-10'); await toggle('move-1');
      assert.deepEqual(await visible(),['delete','insert','shrink']);
      await toggle('');
      assert.deepEqual(await visible(),['shrink']);
      await quickKey('Escape');
      assert.deepEqual(await sent(),[]);
    });
    await runTest(label+': filter, preview and decide two pending changes, then undo the exact group',async()=>{
      for (const decision of ['accepted','ignored']) {
        await show(mixed);
        await clickReviewSurface('.group-open');
        assert.equal(await cdp.evaluate('document.querySelectorAll(".group-option").length'),3);
        assert.ok(await cdp.evaluate('document.querySelector(".group-tag-filters").hidden'));
        assert.equal(await cdp.evaluate('document.querySelector(".group-option input[value=grow]")'),null);
        await select('shrink');
        assert.ok(await cdp.evaluate('document.querySelector("[data-focus-key=\\"group:preview\\"]").disabled'));
        await cdp.evaluate('(()=>{const filter=document.querySelector(".group-filter"); filter.value="inserted";filter.dispatchEvent(new Event("input"));})()');
        assert.equal(await cdp.evaluate('document.querySelectorAll(".group-option:not([hidden])").length'),1);
        await select('insert'); await action('preview');
        assert.deepEqual(await sent(),[]);
        const chosen = file.hunks.slice(2);
        let expected = file.before;
        for (const h of [...chosen].reverse()) expected = expected.slice(0,h.start) + h.after + expected.slice(h.end);
        assert.equal(await cdp.evaluate('document.querySelector(".group-result pre").textContent'),expected);
        assert.equal(await cdp.evaluate('document.querySelectorAll(".group-change").length'),2);
        assert.ok(await cdp.evaluate('!window.__xss && !document.querySelector(".group-preview svg,.group-option img")'));
        assert.ok(await cdp.evaluate('(()=>{const d=document.querySelector(".group-review-dialog");return d.scrollWidth<=d.clientWidth && d.getBoundingClientRect().right<=innerWidth;})()'));
        if (decision==='accepted') await screenshot('group-preview-'+width+'-'+(unified?'unified':'split'));
        await action('back'); await action('preview');
        await action(decision==='accepted'?'accept':'ignore');
        const common={type:'decideGroup',filePath:file.path};
        assert.deepEqual(await sent(),[{...common,revision:mixed.revision,decision,hunkIds:['insert','shrink']}]);
        const done = structuredClone(mixed);
        for (const h of done.files[0].hunks.slice(2)) h.decision=decision;
        done.revision='decided'; done.lastGroup={id:'host-group',count:2,decision};
        await show(done);
        await clickReviewSurface('.group-undo');
        assert.deepEqual(await sent(),[{...common,revision:'decided',decision:'pending',groupId:'host-group'}]);
      }
    });
    await runTest(label+': conflict, cancellation and a changed review never apply a partial choice',async()=>{
      const blocked = structuredClone(mixed);
      blocked.files[0].hunks[1].conflict='Manual edit';
      await show(blocked);
      await clickReviewSurface('.group-open');
      assert.ok(await cdp.evaluate('document.querySelector(".group-option input[value=delete]").disabled'));
      await quickKey('Escape');
      assert.deepEqual(await sent(),[]);
      await clickReviewSurface('.group-open');
      await select('insert'); await select('shrink'); await action('preview');
      await cdp.evaluate('window.__oldGroup=document.querySelector("[data-focus-key=\\"group:accept\\"]")');
      await show({...mixed,revision:'stale'});
      await cdp.evaluate('window.__oldGroup.click();delete window.__oldGroup');
      assert.deepEqual(await sent(),[]);
      assert.equal(await cdp.evaluate('!!document.querySelector(".group-review-dialog")'),false);
    });
  }
}

async function runAcceptAllTests(width) {
  const accept = '[data-focus-key$=":acceptFile"]', dialog = '.accept-scope-dialog';
  const open = () => cdp.evaluate('!!document.querySelector(".accept-scope-dialog:modal")');
  const sent = () => cdp.evaluate('window.__messages.filter(m => m.type === "decideFile")');
  const decisions = () => cdp.evaluate('window.__review.files[0].hunks.map(h=>h.decision)');
  const show = async next => {
    await cdp.evaluate('window.__messages=[];window.__setReview('+JSON.stringify(next)+')');
    await settle();
  };
  for (const unified of [false,true]) {
    const label = width+'px '+(unified?'unified':'side-by-side')+' Accept all';
    await resetQuick(width, unified);
    const mixed = structuredClone(fixture), file = mixed.files[0];
    file.hunks[0].decision='accepted'; file.hunks[1].decision='ignored';
    const expected={type:'decideFile',filePath:file.path,decision:'accepted',revision:mixed.revision};
    await runTest(label+': Enter keeps ignored decisions and the prompt defaults to pending',async()=>{
      await show(mixed); await clickReviewSurface(accept);
      assert.ok(await open()); assert.deepEqual(await sent(),[]);
      assert.equal(await cdp.evaluate('document.activeElement.dataset.focusKey'),'scope:pending');
      assert.match(await cdp.evaluate('document.querySelector(".accept-scope-dialog p").textContent'),/2 changes are pending.*ignored 1 change/);
      assert.ok(await cdp.evaluate('(() => {const d=document.querySelector(".accept-scope-dialog");return d.scrollWidth<=d.clientWidth && d.getBoundingClientRect().right<=innerWidth;})()'));
      await screenshot('accept-scope-'+width+'-'+(unified?'unified':'split'));
      await quickKey('Enter');
      assert.deepEqual(await sent(),[expected]); assert.equal(await open(),false);
      assert.deepEqual(await decisions(),['accepted','ignored','accepted','accepted']);
    });
    await runTest(label+': cancellation, Escape and stale buttons never approve or persist a choice',async()=>{
      await show(mixed); await clickReviewSurface(accept); await clickReviewSurface(dialog+' input');
      await quickKey('Escape'); assert.equal(await open(),false);
      assert.equal(await cdp.evaluate('document.activeElement.dataset.focusKey'),file.path+':acceptFile');
      await clickReviewSurface(accept); await clickReviewSurface('[data-focus-key="scope:cancel"]');
      assert.equal(await open(),false);assert.deepEqual(await sent(),[]);
      await clickReviewSurface(accept);
      await cdp.evaluate('window.__oldScope=document.querySelector("[data-focus-key=\\"scope:include\\"]")');
      await show({...mixed,revision:'another-review'});
      await cdp.evaluate('window.__oldScope.click();delete window.__oldScope');
      assert.equal(await open(),false);assert.deepEqual(await sent(),[]);
    });
    await runTest(label+': inclusion is explicit and either choice can be remembered',async()=>{
      for(const include of [false,true]) {
        await show(mixed); await clickReviewSurface(accept);
        await clickReviewSurface(dialog+' input');
        await clickReviewSurface('[data-focus-key="scope:'+(include?'include':'pending')+'"]');
        const action=include?{...expected,includeIgnored:true}:expected;
        assert.deepEqual(await sent(),[{...action,rememberScope:true}]);
        assert.deepEqual(await decisions(),['accepted',include?'accepted':'ignored','accepted','accepted']);
        await show({...mixed,acceptAllScope:include?'includeIgnored':'pending'});
        if(include)assert.match(await cdp.evaluate('document.querySelector(".file-actions .button-accept").title'),/pending and ignored/);
        await clickReviewSurface(accept);
        assert.equal(await open(),false);assert.deepEqual(await sent(),[action]);
      }
    });
    await runTest(label+': pending alone requires no prompt, ignored alone cannot be bulk accepted',async()=>{
      await show(fixture);await clickReviewSurface(accept);
      assert.equal(await open(),false);assert.deepEqual(await sent(),[expected]);
      const done=structuredClone(mixed); done.closed=true; done.acceptAllScope='includeIgnored';
      for(const hunk of done.files[0].hunks)if(hunk.decision==='pending')hunk.decision='ignored';
      await show(done);
      assert.equal(await cdp.evaluate('document.querySelector(".file-actions .button-accept").disabled'),true);
      await clickReviewSurface(accept);assert.deepEqual(await sent(),[]);assert.equal(await open(),false);
      await show(mixed);await clickReviewSurface('[data-focus-key$=":ignoreFile"]');
      assert.deepEqual(await sent(),[{...expected,decision:'ignored'}]);assert.equal(await open(),false);
    });
  }
}

async function runPendingAllTests(width) {
  const click = async selector => {await cdp.evaluate('document.querySelector('+JSON.stringify(selector)+')?.click()');await settle();};
  const sent = () => cdp.evaluate('window.__messages.filter(message=>message.type===\"undoFile\")');
  const selector = '[data-focus-key$=":undoFile"]';
  const snapshot = () => cdp.evaluate('(() => {const b=document.querySelector('+JSON.stringify(selector)+');return {disabled:b.disabled,title:b.title,labels:[...document.querySelectorAll(".file-actions button")].map(n=>n.textContent),decisions:window.__review.files[0].hunks.map(h=>h.decision)};})()');
  for (const unified of [false,true]) {
    const label=width+'px '+(unified?'unified':'side-by-side')+' Pending all';
    const set=async (patch={})=>{
      await resetQuick(width,unified);
      const next=structuredClone(fixture);Object.assign(next,patch);
      await cdp.evaluate('window.__messages=[];window.__setReview('+JSON.stringify(next)+')');await settle();return next;
    };
    await runTest(label+': ordered compact button stays disabled until an entry is reviewed',async()=>{
      await set();const view=await snapshot();
      assert.deepEqual(view.labels,['Pending all','Accept all','Ignore all']);assert.equal(view.disabled,true);
      assertHeaderRows(await quickSnapshot(),false,!unified);
      await click(selector);assert.equal((await sent()).length,0);
      await screenshot('pending-all-'+width+'-'+(unified?'unified':'split'));
    });
    await runTest(label+': mixed decisions reset together and reopen a closed request',async()=>{
      const next=await set();
      for(const [i,h] of next.files[0].hunks.entries())h.decision=i%2?'ignored':'accepted';
      next.closed=true;
      await cdp.evaluate('window.__setReview('+JSON.stringify(next)+');window.__messages=[]');await settle();
      assert.equal((await snapshot()).disabled,false);await click(selector);
      assert.deepEqual(await sent(),[{type:'undoFile',filePath:next.files[0].path,revision:next.revision}]);
      assert.ok((await snapshot()).decisions.every(d=>d==='pending'));assert.equal((await snapshot()).disabled,true);
      assert.equal(await cdp.evaluate('window.__review.closed'),false);assert.equal(await completionSnapshot(),null);
      await assertTextProjection();
    });
    await runTest(label+': unsafe undo, untrusted, busy, or editing state blocks bulk reset',async()=>{
      const next=await set();next.files[0].hunks[0].decision='accepted';
      for(const change of [
        state=>{state.trusted=false;},
        state=>{state.busy=true;},
        state=>{state.files[0].issue='Source cannot be verified';},
        state=>{state.files[0].hunks[0].undoBlocked='Accepted source was edited';},
        state=>{state.files[0].hunks[1].decision='ignored';state.files[0].hunks[1].undoBlocked='Ignored source was edited';}
      ]){
        const blocked=structuredClone(next);change(blocked);
        await cdp.evaluate('window.__setReview('+JSON.stringify(blocked)+');window.__messages=[]');await settle();
        assert.equal((await snapshot()).disabled,true);await click(selector);assert.equal((await sent()).length,0);
      }
      await cdp.evaluate('window.__setReview('+JSON.stringify(next)+')');await settle();await openEdit('shrink');
      assert.equal((await snapshot()).disabled,true);await editorKey('Escape');await settle();
    });
    await runTest(label+': pending conflicts survive reset and duplicate submission is blocked',async()=>{
      const next=await set();next.files[0].hunks[0].decision='accepted';next.files[0].hunks[1].conflict='Unrelated pending conflict';
      await cdp.evaluate('window.__setReview('+JSON.stringify(next)+');window.__messages=[];window.__deferDecisions=true');await settle();
      assert.equal((await snapshot()).disabled,false);await click(selector);await click(selector);
      assert.deepEqual(await sent(),[{type:'undoFile',filePath:next.files[0].path,revision:next.revision}]);
      assert.equal((await snapshot()).disabled,true);
      next.files[0].hunks[0].decision='pending';
      await cdp.evaluate('window.__setReview('+JSON.stringify(next)+');window.__deferDecisions=false');await settle();
      assert.equal(await cdp.evaluate('window.__review.files[0].hunks[1].conflict'),'Unrelated pending conflict');
    });
  }
}

function notebookFixture() {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7XkAAAAASUVORK5CYII=';
  const code = source => ({kind:'code',source,outputs:[{kind:'text',text:'Saved result: 1\n'}, {kind:'image',mime:'image/png',base64:png}]});
  const markdown = source => ({kind:'markdown',source,outputs:[]});
  return {type:'state',revision:'notebook-v1',requestName:'analysis.ipynb.rr',trusted:true,busy:false,closed:false,
    files:[{path:'examples/analysis.ipynb',notebook:{
      cells:[
        {id:'context',before:{kind:'code',source:Array.from({length:40},(_,i)=>'# Unchanged context '+i).join('\n')},after:{kind:'code',source:Array.from({length:40},(_,i)=>'# Unchanged context '+i).join('\n')}},
        {id:'markdown',groupId:'math',before:markdown('# Energy\n\nOriginal $x^2$.\n\n<script>window.__xss=20</script>'),after:markdown('# Energy\n\nProposed $x^3$.\n\n[unsafe](javascript:window.__xss=21)\n\n![remote](https://example.invalid/image.png)')},
        {id:'code-a',groupId:'linked',before:code('result = 1\nprint(result)'),after:code('result = 2\nprint(result)')},
        {id:'code-b',groupId:'linked',before:code('other = 1'),after:code('other = 2')},
        {id:'inserted',groupId:'added',after:markdown('## Added cell')},
        {id:'deleted',groupId:'removed',before:{kind:'raw',source:'Obsolete cell'}},
        {id:'metadata',kind:'metadata',groupId:'meta'}
      ],
      groups:[{id:'math',decision:'pending',explanation:'Use the cubic expression.'},{id:'linked',decision:'pending'},
        {id:'added',decision:'accepted'},{id:'removed',decision:'ignored'},{id:'meta',decision:'pending'}]
    }}]};
}

async function runNotebookTests(width) {
  const decisions = () => cdp.evaluate('window.__messages.filter(message=>["decideNotebookCell","decideFile","undoFile"].includes(message.type))');
  const control = (id,decision) => '[data-focus-key="notebook:'+id+':'+decision+'"]';
  const click = async selector => {await cdp.evaluate('document.querySelector('+JSON.stringify(selector)+')?.click()');await settle();};
  for (const unified of [false,true]) {
    const label = width+'px '+(unified?'unified':'side-by-side')+' notebook';
    const set = async change => {
      const next=notebookFixture(); if(change)change(next);
      await cdp.evaluate('window.__deferDecisions=true;window.__setReview('+JSON.stringify(next)+');window.__messages=[]');
      await settle(); return next;
    };
    const reset = async change => {
      await resetFixture(width);
      if(await cdp.evaluate('document.querySelector(".review-app").classList.contains("layout-unified")')!==unified) {
        await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:{type:"toggleLayout"}}))');await settle();
      }
      return set(change);
    };
    await runTest(label+': cell cards render Markdown math and saved output without the text editor',async()=>{
      await reset();
      await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:{type:"revealFirstChange"}}))');await settle();
      const view=await cdp.evaluate(`(() => {
        const scroll=document.querySelector('[data-scroll-area]'),first=document.querySelector('[data-notebook-group="math"]');
        return {cells:document.querySelectorAll('.rr-notebook-cell').length,groups:document.querySelectorAll('[data-notebook-group]').length,
          labels:Array.from(document.querySelectorAll('.summary .badge'),node=>node.textContent),math:document.querySelectorAll('.rr-notebook-markdown math').length,
          heading:document.querySelector('.rr-notebook-markdown h1')?.textContent,linked:document.querySelectorAll('[data-notebook-group="linked"] .rr-notebook-actions').length,
          linkedLater:document.querySelectorAll('[data-notebook-linked-group="linked"] .rr-notebook-actions').length,
          nativeText:document.querySelectorAll('.paired-document,.pending-editor,.quick-review-toggle,.clean-request,.change-scrollbar,.pane-splitter').length,
          unsafe:document.querySelectorAll('.rr-notebook-markdown script,.rr-notebook-markdown a[href],.rr-notebook-markdown img[src^="http"]').length,
          top:scroll.scrollTop,firstOffset:first.getBoundingClientRect().top-scroll.getBoundingClientRect().top,
          overflow:document.documentElement.scrollWidth>innerWidth,scrollbar:getComputedStyle(scroll).scrollbarWidth,
          previousOutput:document.querySelector('[data-notebook-group="linked"] .rr-notebook-output-note')?.textContent,xss:window.__xss};
      })()`);
      assert.equal(view.cells,7);assert.equal(view.groups,5);assert.deepEqual(view.labels,['3 pending','1 accepted','1 ignored']);
      assert.ok(view.math>=2);assert.equal(view.heading,'Energy');assert.equal(view.linked,1);assert.equal(view.linkedLater,0);
      assert.equal(view.nativeText,0);assert.equal(view.unsafe,0);assert.equal(view.xss,0);assert.equal(view.overflow,false);
      assert.ok(view.top>500);assert.ok(Math.abs(view.firstOffset-8)<2);assert.equal(view.scrollbar,'thin');
      assert.match(view.previousOutput,/does not run cells/);
      await screenshot('notebook-'+width+'-'+(unified?'unified':'split'));
      const image=await cdp.evaluate(`(async()=>{
        const image=document.querySelector('.rr-notebook-output-image');image.scrollIntoView({block:'center'});await image.decode();
        const rect=image.getBoundingClientRect();return{width:image.naturalWidth,height:image.naturalHeight,visible:rect.width>0&&rect.height>0,src:image.src};
      })()`);
      assert.ok(image.width>0&&image.height>0&&image.visible);assert.match(image.src,/^data:image\/png;base64,/);
      assert.deepEqual(await decisions(),[]);
    });
    await runTest(label+': a linked cell decision posts once and preserves the scroll and focus through the host response',async()=>{
      const next=await reset();
      await cdp.evaluate('(()=>{const button=document.querySelector('+JSON.stringify(control('linked','accepted'))+');button.scrollIntoView({block:"center"});button.focus({preventScroll:true});})()');
      await settle();
      const top=await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop');
      await click(control('linked','accepted'));await click(control('linked','accepted'));
      assert.deepEqual(await decisions(),[{type:'decideNotebookCell',filePath:next.files[0].path,groupId:'linked',decision:'accepted',revision:next.revision}]);
      assert.equal(await cdp.evaluate('Array.from(document.querySelectorAll(".rr-notebook-actions button,.file-actions button")).every(button=>button.disabled)'),true);
      assert.equal(await cdp.evaluate('window.__review.files[0].notebook.groups.find(group=>group.id==="linked").decision'),'pending');
      next.revision='notebook-v2';next.files[0].notebook.groups[1].decision='accepted';
      await cdp.evaluate('window.__setReview('+JSON.stringify(next)+')');await settle();
      assert.ok(Math.abs(await cdp.evaluate('document.querySelector("[data-scroll-area]").scrollTop')-top)<2);
      assert.equal(await cdp.evaluate('document.activeElement.dataset.focusKey'),'notebook:linked:pending');
      await click(control('linked','pending'));
      assert.deepEqual((await decisions()).at(-1),{type:'decideNotebookCell',filePath:next.files[0].path,groupId:'linked',decision:'pending',revision:next.revision});
    });
    await runTest(label+': trust, busy, global issues, conflicts and blocked Undo guard cell and batch actions',async()=>{
      await reset();
      for(const patch of [state=>state.trusted=false,state=>state.busy=true,state=>state.files[0].issue='Original cannot be verified',state=>state.files[0].notebook.issue='Notebook cannot be reconstructed']) {
        await set(patch);
        assert.equal(await cdp.evaluate('Array.from(document.querySelectorAll(".rr-notebook-actions button,.file-actions button")).every(button=>button.disabled)'),true);
        await click(control('math','accepted'));await click(control('math','ignored'));
        assert.deepEqual(await decisions(),[]);
      }
      const next=await set(state=>{state.files[0].notebook.groups[0].conflict='This cell changed externally';state.files[0].notebook.groups[2].undoBlocked='Accepted cell changed externally';});
      assert.equal(await cdp.evaluate('document.querySelector('+JSON.stringify(control('math','accepted'))+').disabled'),true);
      assert.equal(await cdp.evaluate('document.querySelector('+JSON.stringify(control('math','ignored'))+').disabled'),false);
      assert.equal(await cdp.evaluate('document.querySelector('+JSON.stringify(control('added','pending'))+').disabled'),true);
      await click(control('math','ignored'));
      assert.deepEqual(await decisions(),[{type:'decideNotebookCell',filePath:next.files[0].path,groupId:'math',decision:'ignored',revision:next.revision}]);
    });
    await runTest(label+': stale callbacks cannot approve newer content and Quick Review stays disarmed',async()=>{
      await reset();
      await cdp.evaluate('window.__originalNotebookRender=window.rrNotebook.render;window.rrNotebook.render=(...args)=>{window.__notebookCallback=args[2];return window.__originalNotebookRender(...args);};');
      const next=await set();
      await cdp.evaluate('window.__staleNotebookCallback=window.__notebookCallback');
      next.revision='notebook-newer';await cdp.evaluate('window.__setReview('+JSON.stringify(next)+');window.__messages=[];window.__staleNotebookCallback("math","accepted");window.dispatchEvent(new MessageEvent("message",{data:{type:"toggleQuickReview",enabled:true}}));');await settle();
      assert.deepEqual(await decisions(),[]);
      assert.equal(await cdp.evaluate('document.querySelector(".review-app").classList.contains("quick-review-active")'),false);
      await cdp.evaluate('window.rrNotebook.render=window.__originalNotebookRender');
    });
    await runTest(label+': batch controls retain host transport and closed or mixed groups retain Undo',async()=>{
      await reset();
      for(const [key,type,decision] of [['acceptFile','decideFile','accepted'],['ignoreFile','decideFile','ignored'],['undoFile','undoFile',undefined]]) {
        const next=await set();await click('[data-focus-key="'+next.files[0].path+':'+key+'"]');
        if(key==='acceptFile') {
          assert.deepEqual(await decisions(),[]);
          await click('[data-focus-key="scope:pending"]');
        }
        assert.deepEqual(await decisions(),[{type,filePath:next.files[0].path,...(decision?{decision}:{}),revision:next.revision}]);
      }
      const mixed=await set(state=>{
        const groups=state.files[0].notebook.groups;
        Object.assign(groups[0],{decision:'mixed',pendingCount:2,acceptedCount:1,ignoredCount:1});
        groups[3].decision='accepted';
      });
      await click('.file-actions .button-accept');
      assert.match(await cdp.evaluate('document.querySelector(".accept-scope-dialog p").textContent'),/4 changes are pending.*ignored 1 change/);
      await click('[data-focus-key="scope:include"]');
      assert.deepEqual(await decisions(),[{type:'decideFile',filePath:mixed.files[0].path,decision:'accepted',includeIgnored:true,revision:mixed.revision}]);
      const next=await set(state=>{state.closed=true;for(const group of state.files[0].notebook.groups)group.decision='accepted';});
      assert.equal(await cdp.evaluate('document.querySelector('+JSON.stringify(control('math','pending'))+').disabled'),false);
      await click(control('math','pending'));
      assert.deepEqual(await decisions(),[{type:'decideNotebookCell',filePath:next.files[0].path,groupId:'math',decision:'pending',revision:next.revision}]);
      await set(state=>{for(const group of state.files[0].notebook.groups)group.decision='mixed';});
      assert.deepEqual(await cdp.evaluate('Array.from(document.querySelectorAll(".summary .badge"),node=>node.textContent)'),['0 pending','0 accepted','0 ignored','5 mixed']);
      assert.equal(await cdp.evaluate('document.querySelector(".file-actions .button-accept").disabled'),true);
      await click(control('linked','pending'));assert.equal((await decisions())[0].decision,'pending');
    });
    await runTest(label+': missing or failed notebook renderer leaves a source fallback and text files still work',async()=>{
      await reset();
      await cdp.evaluate('window.__notebookRenderer=window.rrNotebook;window.rrNotebook=undefined');await set();
      assert.equal(await cdp.evaluate('Boolean(document.querySelector(".notebook-render-error"))'),true);
      assert.equal(await cdp.evaluate('Array.from(document.querySelectorAll(".file-actions button")).every(button=>button.disabled)'),true);
      await click('[data-focus-key="notebook:source"]');
      assert.equal(await cdp.evaluate('window.__messages.at(-1).type'),'openSource');assert.deepEqual(await decisions(),[]);
      await cdp.evaluate('window.rrNotebook={render(){throw new Error("Synthetic renderer failure")}}');await set();
      assert.equal(await cdp.evaluate('Boolean(document.querySelector(".notebook-render-error"))'),true);
      assert.equal(await cdp.evaluate('Array.from(document.querySelectorAll(".file-actions button")).every(button=>button.disabled)'),true);
      await cdp.evaluate('window.rrNotebook=window.__notebookRenderer;window.__deferDecisions=false');
      await resetFixture(width);
      assert.equal(await cdp.evaluate('document.querySelectorAll(".rr-notebook,.notebook-scroll").length'),0);
      assert.ok(await cdp.evaluate('document.querySelectorAll(".paired-document .diff-row").length')>100);
      await assertTextProjection();
    });
  }
}

function notebookLineFixture() {
  const state = notebookFixture();
  const notebook = state.files[0].notebook;
  const code = notebook.cells.find(cell=>cell.id==='code-a');
  code.groupId = 'code-lines';
  code.sourceRows = [
    {id:'replace',beforeLine:1,afterLine:1,before:'alpha = 1',after:'alpha = 2',actionId:'replace'},
    {id:'context',beforeLine:2,afterLine:2,before:'unchanged = True',after:'unchanged = True'},
    {id:'delete',beforeLine:3,before:'remove_me()',actionId:'delete'},
    {id:'insert',afterLine:3,after:'added()',actionId:'insert'},
    {id:'blank',afterLine:4,after:'',actionId:'blank'},
    {id:'repeat-context',beforeLine:4,afterLine:5,before:'same()',after:'same()'},
    {id:'repeat-change',beforeLine:5,afterLine:6,before:'same()',after:'other()',actionId:'repeat'},
    {id:'block-a',beforeLine:6,afterLine:7,before:'block_a = 1',after:'block_a = 2',actionId:'block'},
    {id:'block-b',beforeLine:7,afterLine:8,before:'block_b = 1',after:'block_b = 2',actionId:'block'},
    {id:'tail',beforeLine:8,afterLine:9,before:'keep = 5',after:'keep = 5'},
  ];
  code.sourceActions = ['replace','delete','insert','blank','repeat','block'].map(id=>({id,hunkIds:[id],decision:'pending',kind:id==='block'?'block':'line',pendingCount:1,reviewedCount:0}));
  code.before.source=code.sourceRows.filter(row=>row.before!==undefined).map(row=>row.before).join('\n');
  code.after.source=code.sourceRows.filter(row=>row.after!==undefined).map(row=>row.after).join('\n');
  notebook.groups.push({id:'code-lines',decision:'pending',pendingCount:6,reviewedCount:0});
  const math=notebook.cells.find(cell=>cell.id==='markdown');
  math.before.source='# Energy\n\n$x^2$';math.after.source='# Energy\n\n$x^3$';
  math.sourceRows=[{id:'title',beforeLine:1,afterLine:1,before:'# Energy',after:'# Energy'},
    {id:'gap',beforeLine:2,afterLine:2,before:'',after:''},
    {id:'math',beforeLine:3,afterLine:3,before:'$x^2$',after:'$x^3$',actionId:'math-line'}];
  math.sourceActions=[{id:'math-line',hunkIds:['math-line'],decision:'pending',kind:'line',pendingCount:1,reviewedCount:0}];
  Object.assign(notebook.groups.find(group=>group.id==='math'),{pendingCount:1,reviewedCount:0});
  return state;
}

async function runNotebookLineTests(width) {
  const sent=()=>cdp.evaluate('window.__messages.filter(message=>["decideNotebookCell","decideNotebookLine"].includes(message.type))');
  const selector=(action,decision,group='code-lines')=>'[data-focus-key="notebook-line:'+group+':'+action+':'+decision+'"]';
  const click=async css=>{await cdp.evaluate('document.querySelector('+JSON.stringify(css)+')?.click()');await settle();};
  for(const unified of [false,true]) {
    const label=width+'px '+(unified?'unified':'side-by-side')+' notebook source lines';
    const show=async(state=notebookLineFixture())=>{await cdp.evaluate('window.__deferDecisions=true;window.__setReview('+JSON.stringify(state)+');window.__messages=[]');await settle();return state;};
    const reset=async()=>{
      await resetFixture(width);
      if(await cdp.evaluate('document.querySelector(".review-app").classList.contains("layout-unified")')!==unified) {
        await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:{type:"toggleLayout"}}))');await settle();
      }
      return show();
    };
    await runTest(label+': independent line actions preserve unchanged gaps and align insertion/deletion spacers',async()=>{
      await reset();
      const actual=await cdp.evaluate(`(()=>{
        const cell=document.querySelector('[data-notebook-cell="code-a"]');cell.scrollIntoView({block:'start'});
        const lines=Array.from(cell.querySelectorAll('[data-notebook-source-row]'));
        const pair=id=>lines.filter(row=>row.dataset.notebookSourceRow===id).map(row=>({top:row.getBoundingClientRect().top,height:row.getBoundingClientRect().height,number:row.querySelector('.rr-notebook-line-number').textContent,spacer:row.classList.contains('rr-notebook-source-spacer')}));
        return {headers:Array.from(cell.querySelectorAll('.rr-notebook-cell-actions button'),button=>button.textContent),
          actions:Array.from(cell.querySelectorAll('[data-notebook-source-action]'),row=>row.dataset.notebookSourceAction),
          blockLabels:Array.from(cell.querySelectorAll('[data-notebook-source-action="block"] button'),button=>button.textContent),
          context:lines.filter(row=>['context','repeat-context','tail'].includes(row.dataset.notebookSourceRow)).map(row=>({changed:row.classList.contains('rr-notebook-line-added')||row.classList.contains('rr-notebook-line-removed'),buttons:row.querySelectorAll('button').length})),
          pairs:['replace','delete','insert','blank','block-a','block-b'].map(pair),
          blanks:pair('blank'),overflow:document.documentElement.scrollWidth>innerWidth};
      })()`);
      assert.deepEqual(actual.headers,['Accept all in this cell','Ignore all in this cell']);
      assert.equal(new Set(actual.actions).size,6);assert.equal(actual.actions.length,6);
      assert.deepEqual(actual.blockLabels,['Accept block','Ignore block']);
      assert.ok(actual.context.every(row=>!row.changed&&row.buttons===0));assert.equal(actual.overflow,false);
      assert.equal(actual.blanks[0].spacer,true);assert.equal(actual.blanks[1].spacer,false);assert.equal(actual.blanks[1].number,'4');
      if(!unified)for(const [left,right]of actual.pairs){assert.ok(Math.abs(left.top-right.top)<1);assert.ok(Math.abs(left.height-right.height)<1);}
      await screenshot('notebook-lines-'+width+'-'+(unified?'unified':'split'));
      assert.deepEqual(await sent(),[]);
    });
    await runTest(label+': replacement, deletion, insertion and blank-line actions send one precise guarded command',async()=>{
      await reset();
      for(const action of ['replace','delete','insert','blank','repeat','block']) {
        const state=await show();await click(selector(action,'accepted'));await click(selector(action,'accepted'));
        assert.deepEqual(await sent(),[{type:'decideNotebookLine',filePath:state.files[0].path,groupId:'code-lines',actionId:action,decision:'accepted',revision:state.revision}]);
        assert.equal(await cdp.evaluate('Array.from(document.querySelectorAll(".rr-notebook-actions button,.file-actions button")).every(button=>button.disabled)'),true);
      }
    });
    await runTest(label+': partial cell review preserves line Undo and exposes remaining-pending bulk actions',async()=>{
      const state=await reset();const notebook=state.files[0].notebook,cell=notebook.cells.find(item=>item.id==='code-a');
      await cdp.evaluate('(()=>{const button=document.querySelector('+JSON.stringify(selector('replace','accepted'))+');button.scrollIntoView({block:"center"});button.focus({preventScroll:true});})()');
      await click(selector('replace','accepted'));
      Object.assign(cell.sourceActions[0],{decision:'accepted',pendingCount:0,reviewedCount:1});
      Object.assign(notebook.groups.find(group=>group.id==='code-lines'),{decision:'mixed',pendingCount:5,reviewedCount:1});state.revision='notebook-partial';
      await show(state);
      assert.equal(await cdp.evaluate('document.activeElement.dataset.focusKey'),'notebook-line:code-lines:replace:pending');
      assert.deepEqual(await cdp.evaluate('Array.from(document.querySelectorAll("[data-notebook-cell=code-a] .rr-notebook-cell-actions button"),button=>button.textContent)'),
        ['Accept all in this cell','Ignore all in this cell','Undo all in this cell']);
      assert.equal(await cdp.evaluate('document.querySelector("[data-notebook-source-action=replace]").classList.contains("rr-notebook-line-added")'),false);
      assert.equal(await cdp.evaluate('document.querySelector("[data-notebook-source-action=replace] .rr-notebook-line-status").textContent'),'Accepted');
      await click('[data-focus-key="notebook:code-lines:accepted"]');
      assert.deepEqual(await sent(),[{type:'decideNotebookCell',filePath:state.files[0].path,groupId:'code-lines',decision:'accepted',revision:state.revision}]);
      await show(state);await click(selector('replace','pending'));
      assert.deepEqual(await sent(),[{type:'decideNotebookLine',filePath:state.files[0].path,groupId:'code-lines',actionId:'replace',decision:'pending',revision:state.revision}]);
      assert.equal(cell.sourceActions[1].decision,'pending');
    });
    await runTest(label+': Markdown math and expanded source remain visible through line decisions',async()=>{
      const state=await reset();
      assert.equal(await cdp.evaluate('Array.from(document.querySelectorAll("[data-notebook-cell=markdown] .rr-notebook-source-details")).every(details=>details.open)'),true);
      assert.ok(await cdp.evaluate('document.querySelectorAll("[data-notebook-cell=markdown] math").length')>=2);
      await cdp.evaluate('(()=>{const details=document.querySelector("[data-notebook-cell=markdown] .rr-notebook-source-details");details.open=false;details.dispatchEvent(new Event("toggle"));})()');
      await click(selector('math-line','ignored','math'));
      const math=state.files[0].notebook.cells.find(cell=>cell.id==='markdown');
      Object.assign(math.sourceActions[0],{decision:'ignored',pendingCount:0,reviewedCount:1});
      Object.assign(state.files[0].notebook.groups.find(group=>group.id==='math'),{decision:'ignored',pendingCount:0,reviewedCount:1});state.revision='notebook-math-ignored';
      await show(state);
      assert.deepEqual(await cdp.evaluate('Array.from(document.querySelectorAll("[data-notebook-cell=markdown] .rr-notebook-source-details"),details=>details.open)'),[false,true]);
      assert.ok(await cdp.evaluate('document.querySelectorAll("[data-notebook-cell=markdown] math").length')>=2);
      assert.equal(await cdp.evaluate('document.querySelectorAll(".rr-notebook-output-image").length')>0,true);
      await cdp.evaluate('(()=>{const details=document.querySelector("[data-notebook-cell=markdown] .rr-notebook-source-details");details.open=true;details.dispatchEvent(new Event("toggle"));})()');
    });
    await runTest(label+': conflict and stale callback guards are scoped to the exact line action',async()=>{
      await reset();
      const state=notebookLineFixture(),cell=state.files[0].notebook.cells.find(item=>item.id==='code-a');
      cell.sourceActions[0].conflict='This source line changed externally';
      Object.assign(cell.sourceActions[1],{decision:'accepted',pendingCount:0,reviewedCount:1,undoBlocked:'Accepted line changed externally'});
      await show(state);
      assert.equal(await cdp.evaluate('document.querySelector('+JSON.stringify(selector('replace','accepted'))+').disabled'),true);
      assert.equal(await cdp.evaluate('document.querySelector('+JSON.stringify(selector('replace','ignored'))+').disabled'),false);
      assert.equal(await cdp.evaluate('document.querySelector('+JSON.stringify(selector('delete','pending'))+').disabled'),true);
      await click(selector('insert','accepted'));assert.equal((await sent())[0].actionId,'insert');
      await cdp.evaluate('window.__lineOriginalRender=window.rrNotebook.render;window.rrNotebook.render=(...args)=>{window.__lineCallback=args[2];return window.__lineOriginalRender(...args);};');
      await show();await cdp.evaluate('window.__staleLineCallback=window.__lineCallback');
      state.revision='notebook-new-lines';await show(state);
      await cdp.evaluate('window.__staleLineCallback("code-lines","accepted","insert");window.__lineCallback("code-lines","accepted","unknown");window.rrNotebook.render=window.__lineOriginalRender');await settle();
      assert.deepEqual(await sent(),[]);
    });
    await runTest(label+': mixed-cell counters and first-pending navigation include its remaining line changes',async()=>{
      const state=await reset();const notebook=state.files[0].notebook;
      for(const group of notebook.groups)Object.assign(group,{decision:'accepted',pendingCount:0,reviewedCount:1,acceptedCount:1,ignoredCount:0});
      Object.assign(notebook.groups.find(group=>group.id==='code-lines'),{decision:'mixed',pendingCount:5,reviewedCount:1,acceptedCount:1,ignoredCount:0});
      Object.assign(notebook.cells.find(cell=>cell.id==='code-a').sourceActions[0],{decision:'accepted',pendingCount:0,reviewedCount:1});
      Object.assign(notebook.cells.find(cell=>cell.id==='markdown').sourceActions[0],{decision:'accepted',pendingCount:0,reviewedCount:1});
      await show(state);
      await cdp.evaluate('window.dispatchEvent(new MessageEvent("message",{data:{type:"revealFirstChange"}}))');await settle();
      const view=await cdp.evaluate(`(()=>{
        const scroll=document.querySelector('[data-scroll-area]'),cell=document.querySelector('[data-notebook-group="code-lines"]');
        return {badges:Array.from(document.querySelectorAll('.summary .badge'),node=>node.textContent),
          offset:cell.getBoundingClientRect().top-scroll.getBoundingClientRect().top,
          acceptDisabled:document.querySelector('.file-actions .button-accept').disabled};
      })()`);
      assert.deepEqual(view.badges,['5 pending','6 accepted','0 ignored']);
      assert.ok(Math.abs(view.offset-8)<2);assert.equal(view.acceptDisabled,false);assert.deepEqual(await sent(),[]);
    });
    await runTest(label+': atomic structural cells keep accurately scoped controls without synthetic source-line actions',async()=>{
      await reset();
      assert.deepEqual(await cdp.evaluate('Array.from(document.querySelectorAll("[data-notebook-cell=inserted] .rr-notebook-cell-actions button"),button=>button.textContent)'),['Undo all in this cell']);
      assert.equal(await cdp.evaluate('document.querySelectorAll("[data-notebook-cell=inserted] .rr-notebook-line-actions,[data-notebook-cell=deleted] .rr-notebook-line-actions,[data-notebook-cell=metadata] .rr-notebook-line-actions").length'),0);
      const state=notebookLineFixture();state.files[0].notebook.cells.find(cell=>cell.id==='code-a').groupId='linked';await show(state);
      assert.equal(await cdp.evaluate('document.querySelector("[data-notebook-group=linked] .rr-notebook-cell-actions button").textContent'),'Accept all in linked cells');
      await cdp.evaluate('window.__deferDecisions=false');await resetFixture(width);await assertTextProjection();
    });
  }
}

async function main() {
  const ignore = await fs.readFile(path.join(root, '.gitignore'), 'utf8');
  assert.ok(ignore.split(/\r?\n/).some(line => /^\/?\.codex-\*\/?$/.test(line.trim()) || /^\/?\.codex-test-ui\/?$/.test(line.trim())),
    'Refuse to create artifacts until .codex-test-ui is ignored.');
  const executable = await findBrowser();
  await fs.mkdir(runDir, { recursive: true }); runCreated = true;
  const corePath = path.join(runDir, 'core.cjs'), requestPath = path.join(runDir, 'request.cjs'), createPath = path.join(runDir, 'create-view.cjs'), actionsPath = path.join(runDir, 'review-actions.cjs');
  await Promise.all([[corePath,'core.ts'],[requestPath,'request.ts'],[createPath,'createRequestView.ts'],[actionsPath,'reviewActions.ts']].map(([outfile,entry])=>
    require('esbuild').build({entryPoints:[path.join(root,'src',entry)],outfile,
      bundle:true,platform:'node',format:'cjs',external:['vscode'],logLevel:'silent'})));
  await require('esbuild').build({entryPoints:[path.join(root,'src','reviewHighlight.ts')],outfile:path.join(runDir,'review-highlight.js'),
    bundle:true,platform:'browser',format:'iife',globalName:'RRHighlight',logLevel:'silent'});
  await require('esbuild').build({entryPoints:[path.join(root,'src','notebookMarkdown.ts')],outfile:path.join(runDir,'notebook-markdown.js'),
    bundle:true,platform:'browser',format:'iife',globalName:'rrNotebookMarkdown',logLevel:'silent'});
  ({computeInlineChanges, computeFileInlineChanges} = require(corePath));
  ({parseRequestDocument,resolveRequest,pendingProposalRange} = require(requestPath));
  ({applyReviewAction,getReviewActions} = require(actionsPath));
  const load = Module._load;
  Module._load = function(name,parent,main){return name==='vscode'?{Uri:{joinPath:(uri,...parts)=>({fsPath:path.join(uri.fsPath,...parts)})}}:load.call(this,name,parent,main);};
  try { ({createRequestViewHtml} = require(createPath)); } finally { Module._load = load; }
  for (const hunk of fixture.files[0].hunks) {
    hunk.inlineChanges = computeInlineChanges(hunk, 40, fixture.files[0].path);
    hunk.reviewActions = getReviewActions({path:fixture.files[0].path,before:hunk.before.replace(/\n$/,''),after:hunk.after.replace(/\n$/,''),prefix:fixture.files[0].before.slice(0,hunk.start),hasOriginal:hunk.end>hunk.start,hasProposed:hunk.newLines>0});
  }
  const url = await startServer();
  console.log('Browser: ' + executable); console.log('Artifacts: ' + runDir);
  await startBrowser(executable, url);
  if (process.env.RR_UI_TEST_GROUP === 'clipboard') {
    await runProposalDragTests();
    for (const width of [1200,620]) await runClipboardTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'overview') {
    for (const width of [1200,620]) {await resetFixture(width);if((await unifiedSnapshot()).unified)await toggleLayout();await runNavigationTests(width);await runCoveredOverviewTests(width);}
  } else if (process.env.RR_UI_TEST_GROUP === 'retained-layout') {
    for (const width of [1200,620]) await runRetainedLayoutTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'covered-overview') {
    for (const width of [1200,620]) await runCoveredOverviewTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'notebook') {
    for (const width of [1200,620]) {await runNotebookTests(width);await runNotebookLineTests(width);}
  } else if (process.env.RR_UI_TEST_GROUP === 'find') {
    for (const width of [1200,620]) await runFindTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'completion') {
    for (const width of [1200,620,390]) await runCompletionTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'clean') {
    for (const width of [1200,620,450]) await runCleanTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'tags') {
    for (const width of [1200,620,390]) await runTagTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'groups') {
    for (const width of [1200,620,390]) await runManualGroupTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'accept-all') {
    for (const width of [1200,620,390]) await runAcceptAllTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'pending-all') {
    for (const width of [1200,620]) {await runPendingAllTests(width);await runQuickReviewTests(width);}
  } else if (process.env.RR_UI_TEST_GROUP === 'header') {
    for (const width of [1200,845,620]) {await runHeaderStabilityTests(width);await runUnifiedTests(width);}
  } else if (process.env.RR_UI_TEST_GROUP === 'layout') {
    await runDefaultLayoutTests();for (const width of [1200,845,620]) await runHeaderStabilityTests(width);await runLayoutTests();
  } else if (process.env.RR_UI_TEST_GROUP === 'pdf-review') {
    for (const width of [1200,620]) await runPdfReviewTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'performance') {
    await runDecisionPerformanceTests();
  } else if (process.env.RR_UI_TEST_GROUP === 'highlight') {
    for (const width of [1200, 620]) {await runLanguageHighlightTests(width);await runProgrammingHighlightTests(width);await runLiveHighlightTests(width);}
  } else if (process.env.RR_UI_TEST_GROUP === 'live-highlight') {
    for (const width of [1200,620]) await runLiveHighlightTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'accept-through') {
    for (const width of [1200,620]) {await runAcceptThroughTests(width);await runReviewActionTests(width);await runQuickReviewTests(width);await runEditorExitTests(width);}
  } else if (process.env.RR_UI_TEST_GROUP === 'actions') {
    for (const width of [1200,620]) await runReviewActionTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'navigation') {
    for (const width of [1200,620]) {await runOpenNavigationTests(width);await runNavigationTests(width);}
  } else if (process.env.RR_UI_TEST_GROUP === 'splitter') {
    for (const width of [1200,620]) await runSplitterTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'original-line') {
    for (const width of [1200,620]) await runOriginalLineTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'external-edits') {
    for (const width of [1200,620]) await runExternalEditTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'quick') {
    for (const width of [1200,620]) await runQuickReviewTests(width);
  } else if (process.env.RR_UI_TEST_GROUP === 'create') {
    await runCreateRequestTests();
  } else if (process.env.RR_UI_TEST_GROUP === 'edit-exit') {
    for (const width of [1200,620]) {await runEditorExitTests(width);await runEditorTests(width);await runEditorDecisionTests(width);await runMulticursorTests(width);}
  } else if (process.env.RR_UI_TEST_GROUP === 'multicursor') {
    for (const width of [1600, 620]) {await runMulticursorTests(width);await runEditorDecisionTests(width);}
  } else {
    await runProposalDragTests();
    for (const width of [1200,620]) await runClipboardTests(width);
    for (const width of [1200,620]) {await runRetainedLayoutTests(width);await runCoveredOverviewTests(width);}
    for (const width of [1200,620]) {await runNotebookTests(width);await runNotebookLineTests(width);}
    for (const width of [1200,620]) await runFindTests(width);
    for (const width of [1200,620,450]) await runCleanTests(width);
    for (const width of [1200,620,390]) await runManualGroupTests(width);
    for (const width of [1200,620,390]) await runTagTests(width);
    for (const width of [1200,620,390]) await runAcceptAllTests(width);
    for (const width of [1200,620]) await runPendingAllTests(width);
    await runDefaultLayoutTests();
    await runLayoutTests();
    for (const width of [1200,620]) {await runQuickReviewTests(width);await runOpenNavigationTests(width);await runOriginalLineTests(width);await runExternalEditTests(width);await runEditorExitTests(width);await runAcceptThroughTests(width);}
    await runDecisionPerformanceTests();
    for (const width of [1200,620]) await runPdfReviewTests(width);
    await runCreateRequestTests();
  }
  assert.equal(cdp.exceptions.length, 0, 'Production JavaScript must not throw browser exceptions');
  console.log('Real browser layout: ' + results.length + '/' + results.length + ' checks passed.');
}

main().catch(async error => {
  process.exitCode = 1; console.error(error.stack || error);
  if (cdp) try { await screenshot('failure'); } catch { /* Retain other evidence if the page exited. */ }
}).finally(async () => {
  if (runCreated) {
    const report = { timestamp: new Date().toISOString(), passed: results.filter(item => item.passed).length,
      failed: results.filter(item => !item.passed).length, complete: !process.exitCode, results,
      browserExceptions: cdp?.exceptions || [], artifactDirectory: runDir };
    await fs.writeFile(path.join(runDir, 'results.json'), JSON.stringify(report, null, 2));
    await fs.writeFile(path.join(scratchRoot, 'latest-results.json'), JSON.stringify(report, null, 2));
    await fs.writeFile(path.join(runDir, 'browser.log'), browserLog);
  }
  if (cdp) { try { await cdp.send('Browser.close'); } catch { /* Browser may close the socket before replying. */ } cdp.socket.close(); }
  if (browser && browser.exitCode === null) {
    await Promise.race([once(browser, 'exit'), delay(2000)]);
    if (browser.exitCode === null) browser.kill();
  }
  if (server) await new Promise(resolve => server.close(resolve));
});
