/* global acquireVsCodeApi */
(() => {
  'use strict';

  const vscode = acquireVsCodeApi();
  const root = document.getElementById('app');
  const restored = vscode.getState() || {};
  let openWhy = typeof restored.openWhy === 'string' ? restored.openWhy : null;
  let openMenu = null;
  let menuSequence = 0;
  const expandedNavigation = new Set();
  const dismissedErrors = new Set(Array.isArray(restored.dismissedErrors) ? restored.dismissedErrors.filter(message => typeof message === 'string') : []);
  const savedEdit = restored.editing;
  let editing = savedEdit && typeof savedEdit.filePath === 'string' && typeof savedEdit.hunkId === 'string'
    && typeof savedEdit.revision === 'string' && typeof savedEdit.draft === 'string'
    ? { ...savedEdit, saving: false, editId: null } : null;
  let editSequence = 0;
  let editHistory = { undo: [], redo: [] };
  // Only one draft is written at a time. The newly clicked editor remains
  // writable while the preceding draft is being saved.
  const draftQueue = [];
  const draftPreviews = new WeakMap();
  const parkedDrafts = Array.isArray(restored.parkedDrafts) ? restored.parkedDrafts.filter(edit =>
    edit && typeof edit.hunkId === 'string' && typeof edit.draft === 'string' && typeof edit.revision === 'string') : [];
  let draftWrite = null;
  let editorHighlightCache = null;
  const paintedEditorSources = new WeakMap();
  let focusAfterEdit = null;
  let completion = null;
  let reviewDialog = null;
  let tagMenu = null;
  let splitRatio = typeof restored.splitRatio === 'number' && Number.isFinite(restored.splitRatio) ? Math.max(0.05, Math.min(0.95, restored.splitRatio)) : 0.5;
  let splitDrag = null;
  let layout = restored.layout === 'unified' || restored.layout === 'sideBySide' ? restored.layout : null;
  let pendingLayoutToggle = false;
  let state = null;
  let awaitingDecision = false;
  let pdfGeneration = null, pdfGenerationResult = null, pdfGenerationTimer = null;
  let pdfWatch = null, pdfCheckId = 0, lastPdfBuildId = null;
  const recentPdfRequests = new Set();
  const pdfReplyMs = 5000, pdfPollMs = 15000, pdfStallMs = 180000;
  let decisionFocus = null;
  let viewport = restored.viewport && Number.isFinite(restored.viewport.top) ? restored.viewport : {top: 0};
  // Opening a request always starts at its first pending change, not a saved scroll position.
  let firstChangeNavigationPending = true;
  let requestedHunkId;
  let openingDecision = null;
  let openingChange = null;
  let viewRows = [];
  let restoredAnchor = null;
  let overview = null;
  let scrollFrame = 0;
  let layoutDeferred = false;
  let previewSuspended = false;
  let layoutRecovery = null;
  let measuredLayout = null;
  let observedScroll;
  const layoutObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(updateLayout) : null;
  let fontMetricKey = null;
  let contextRowCache = {path: null, rows: new Map()};
  const notebookRenderFailures = new WeakSet();


  // Session-local: reloading a preview never arms approval keys.
  let quickReview=false, quickSelection=null, quickPending=null, quickSequence=0;
  let quickHistory = [];
  let pendingQuickMode=null, quickFocusRequested=false, quickScrollRequested=false;
  function quickCandidates() {
    return (state?.files || []).filter(file=>!file.notebook).flatMap(file=>(file.hunks || []).filter(hunk=>decisionOf(hunk)==='pending')
      .map(hunk=>({filePath:file.path,hunkId:hunk.id,index:hunk.index,oldStart:hunk.oldStart})));
  }
  function matchesQuickDecision(message, pending) {
    return Boolean(pending && message.quickDecisionId === pending.id && message.hunkId === pending.hunkId &&
      message.filePath === pending.filePath && message.decision === pending.decision);
  }
  function quickAllowed() {
    return Boolean(state?.trusted && !state.files.some(file=>file.issue || file.notebook) &&
      ((!state.closed && quickCandidates().length) || (quickReview && (quickPending || quickHistory.length))));
  }
  const find = window.createReviewFind(root, () => {
    if (completion || reviewDialog || splitDrag) return false;
    if (openMenu) closeActionMenu();
    if (openWhy) closeExplanation();
    return true;
  }, () => { if (quickReview) updateQuickPresentation(); }, {
    prepare() {
      // A click in the proposed column starts an editor even for a selection.
      // Close a clean editor only. Never save or discard typing to open Replace.
      if (!editing || editing.saving || staleEditor()) return;
      captureEditor();
      if (editing.draft === proposalDraft(draftHunk(editing))) leaveEditor();
    },
    context() {
      const file = state?.files?.[0];
      let blocked = '';
      if (!file || file.notebook || state.closed) blocked = 'No pending text proposals in this preview.';
      else if (!state.trusted || file.issue || state.verified === false) blocked = 'This preview is read-only.';
      else if (draftWrite || draftQueue.length || state.busy || awaitingDecision || quickPending || pdfGeneration || completion || reviewDialog)
        blocked = 'Wait for the current action to finish.';
      else if (editing) blocked = 'Finish editing before replacing text.';
      return {file, revision: state?.revision, blocked};
    },
    submit: decide
  });
  function quickPaused() {return Boolean(find.focused() || editing || draftWrite || openMenu || openWhy || completion || splitDrag);}
  function quickControl(selection=quickSelection) {
    return selection?root.querySelector('button[data-hunk="'+CSS.escape(selection.hunkId)+'"][data-quick-decision="'+selection.decision+'"]'):null;
  }
  function chooseVisibleQuickCandidate() {
    const candidates=quickCandidates(), scroll=root.querySelector('[data-scroll-area]');
    if (!scroll) return candidates[0];
    const visible=scroll.getBoundingClientRect();
    let nearest=null,distance=Infinity;
    const blocks=new Map(Array.from(root.querySelectorAll('[data-overview-hunk]'),node=>[node.dataset.overviewHunk,node]));
    for (const item of candidates) {
      const block=blocks.get(item.hunkId);
      if (!block) continue;
      const rect=block.getBoundingClientRect();
      if (rect.bottom>visible.top && rect.top<visible.bottom) return item;
      const gap=rect.top>=visible.bottom?rect.top-visible.bottom:visible.top-rect.bottom;
      if (gap<distance) {nearest=item;distance=gap;}
    }
    return nearest || candidates[0];
  }
  function setQuickReview(enabled) {
    if (!state) {pendingQuickMode=Boolean(enabled);return;}
    quickReview=Boolean(enabled && quickAllowed() && !editing && !completion && !reviewDialog && !state.busy && !awaitingDecision);
    post({type:'quickReviewState',enabled:quickReview});
    if (quickReview) {
      closeActionMenu();closeExplanation();
      const item=chooseVisibleQuickCandidate();
      quickSelection=item?{...item,decision:'accepted'}:null;
      quickFocusRequested=true;
      const scroll=root.querySelector('[data-scroll-area]');
      quickScrollRequested=!(openingChange?.hunkId===item?.hunkId && scroll && Math.abs(scroll.scrollTop-openingChange.top)<1);
      openingChange=null;
      render();
    } else {
      quickSelection = null;
      quickPending = null;
      quickHistory = [];
      quickFocusRequested = false;
      quickScrollRequested = false;
      // Manual input must still reach the button or text the user selected.
      updateQuickPresentation();
      if (!quickAllowed()) {
        const toggle = root.querySelector('.quick-review-toggle');
        if (toggle) toggle.disabled = true;
      }
    }
  }
  function updateQuickPresentation() {
    root.querySelector('.review-app')?.classList.toggle('quick-review-active',quickReview);
    root.querySelector('.review-app')?.classList.toggle('quick-review-suspended',quickPaused());
    const selected=quickReview && !quickPaused() && !quickPending && !awaitingDecision && !state?.busy?quickControl():null;
    for (const node of root.querySelectorAll('.quick-review-selected')) {
      if (node!==selected) {node.classList.remove('quick-review-selected');node.removeAttribute('aria-current');}
    }
    if (selected) {selected.classList.add('quick-review-selected');selected.setAttribute('aria-current','true');}
    for (const control of root.querySelectorAll('.quick-review-toggle')) {
      control.setAttribute('aria-pressed',String(quickReview));control.classList.toggle('is-active',quickReview);
      control.setAttribute('aria-label',quickReview?'Disable Quick Review':'Enable Quick Review');
      control.title=quickReview?'Disable Quick Review (Escape). Ctrl/Cmd+Z undoes the last decision.':'Enable Quick Review: Left/Right switches Accept and Ignore; Tab confirms';
    }
  }
  function focusQuickSelection(scrollIntoView=false) {
    updateQuickPresentation();
    if (!quickReview || quickPaused() || state?.busy || awaitingDecision) return;
    const control=quickControl();if (!control) return;
    if (scrollIntoView) {
      const scroll=root.querySelector('[data-scroll-area]');
      if (scroll) {
        const view=scroll.getBoundingClientRect(),controlRect=control.getBoundingClientRect();
        const block=control.closest('[data-overview-hunk]'),blockRect=block?.getBoundingClientRect();
        if (scrollIntoView==='center') {
          // Keep the next change in the reading area, even when it is already visible.
          // For an oversized block, center its proposed action row instead of hiding the controls.
          const target=blockRect && blockRect.height<=view.height-16?blockRect:controlRect;
          scroll.scrollTop+=target.top+target.height/2-view.top-view.height/2;
        } else if (blockRect && blockRect.height<=view.height-16) {
          if (blockRect.top<view.top+8) scroll.scrollTop+=blockRect.top-view.top-8;
          else if (blockRect.bottom>view.bottom-8) scroll.scrollTop+=blockRect.bottom-view.bottom+8;
        } else if (blockRect && blockRect.height>view.height-16) {
          // Keep the active buttons visible even for changes taller than the viewport.
          scroll.scrollTop+=controlRect.top-view.top-8;
        } else {
          if (controlRect.top<view.top+8) scroll.scrollTop+=controlRect.top-view.top-8;
          else if (controlRect.bottom>view.bottom-8) scroll.scrollTop+=controlRect.bottom-view.bottom+8;
        }
        onComparisonScroll();
      }
    }
    // A conflicting next item still receives scroll/focus; Tab cannot approve its disabled action.
    (control.disabled ? control.closest('[data-overview-hunk]') : control)?.focus({preventScroll:true});
    quickFocusRequested=false;quickScrollRequested=false;
  }
  function reconcileQuickReview() {
    if (!quickReview) return;
    if (!quickAllowed()) {
      setQuickReview(false);
      return;
    }
    const candidates=quickCandidates();
    if (quickPending) {
      if (quickPending.success!==true) return;
      const resolved=state.files.find(file=>file.path===quickPending.filePath)?.hunks.find(hunk=>hunk.id===quickPending.hunkId);
      if (resolved && decisionOf(resolved)===quickPending.previousDecision) return;
      if (!resolved && state.revision===quickPending.revision) return;
      let next;
      if (quickPending.decision === 'pending') {
        next = candidates.find(item=>item.hunkId === quickPending.hunkId && item.filePath === quickPending.filePath);
        if (next && completion?.revision === quickPending.revision) completion = null;
      } else {
        if (resolved && decisionOf(resolved) === quickPending.decision) {
          quickHistory.push({filePath:quickPending.filePath, hunkId:resolved.id, index:resolved.index, decision:quickPending.decision});
        }
        const order=quickPending.order,at=order.indexOf(quickPending.hunkId),byId=new Map(candidates.map(item=>[item.hunkId,item]));
        next=order.slice(at+1).concat(order.slice(0,at)).map(id=>byId.get(id)).find(Boolean);
      }
      next ??= candidates.find(item=>item.index>=quickPending.index) || candidates[0];
      quickSelection=next?{...next,decision:'accepted'}:null;quickPending=null;
      decisionFocus=null;quickFocusRequested=Boolean(next);quickScrollRequested='center';return;
    }
    if (!candidates.some(item=>item.hunkId===quickSelection?.hunkId && item.filePath===quickSelection?.filePath)) {
      const next=candidates.find(item=>item.index>=(quickSelection?.index ?? 0)) || candidates[0];
      quickSelection=next?{...next,decision:'accepted'}:null;
      // External edits may reconcile selection, but never execute or force scrolling.
    }
  }
  function quickReviewButton(disabled) {
    const control=button('','button button-secondary quick-review-toggle',()=>setQuickReview(!quickReview),
      {disabled,key:'quick-review',label:quickReview?'Disable Quick Review':'Enable Quick Review'});
    const icon=document.createElementNS('http://www.w3.org/2000/svg','svg');
    icon.setAttribute('viewBox','0 0 16 16');icon.setAttribute('aria-hidden','true');icon.classList.add('quick-review-icon');
    const path=document.createElementNS('http://www.w3.org/2000/svg','path');
    path.setAttribute('d','M9.5 1.5 3.5 9h4l-1 5.5 6-7.5h-4l1-5.5Z');
    icon.append(path);control.append(icon,element('span','','Quick Review'));
    control.setAttribute('aria-pressed',String(quickReview));return control;
  }

  function saveViewState() { vscode.setState({ requestUri: root.dataset.requestUri || restored.requestUri, openWhy, splitRatio, ...(layout ? {layout} : {}), viewport, dismissedErrors: [...dismissedErrors], editing: editing ? { ...editing, saving: false, editId: null } : null,
    parkedDrafts: [...parkedDrafts, ...draftQueue.filter(edit=>edit!==editing)].map(edit=>({...edit,saving:false,editId:null})) }); }
  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function button(text, className, onClick, options = {}) {
    const node = element('button', className, text);
    node.type = 'button';
    node.disabled = Boolean(options.disabled);
    if (options.title) node.title = options.title;
    if (options.label) node.setAttribute('aria-label', options.label);
    if (options.key) node.dataset.focusKey = options.key;
    if (options.hunk) node.dataset.hunk = options.hunk;
    node.addEventListener('click', onClick);
    return node;
  }
  function post(message) { vscode.postMessage(message); }
  function decide(message) {
    if (!state || reviewDialog || state.busy || awaitingDecision || quickPending || editing || draftWrite || pdfGeneration) return;
    const file = state.files.find(item => item.path === message.filePath);
    const hunk = file?.hunks?.find(item => item.id === message.hunkId);
    if (message.type === 'decideNotebookCell' || message.type === 'decideNotebookLine') {
      const group = file?.notebook?.groups?.find(item => item.id === message.groupId);
      if (!state.trusted || completion || !group || notebookProblem(file) ||
          !['accepted', 'ignored', 'pending'].includes(message.decision)) return;
      const target = message.type === 'decideNotebookLine'
        ? file.notebook.cells.filter(cell => cell.groupId === group.id)
          .flatMap(cell => cell.sourceActions || []).find(action => action.id === message.actionId)
        : group;
      if (!target) return;
      const hasPending = Number.isInteger(target.pendingCount) ? target.pendingCount > 0 : decisionOf(target) === 'pending';
      const hasReviewed = Number.isInteger(target.reviewedCount) ? target.reviewedCount > 0 : decisionOf(target) !== 'pending';
      if (message.decision === 'pending') {
        if (!hasReviewed || target.undoBlocked) return;
      } else if (!hasPending || state.closed || (message.decision === 'accepted' && target.conflict)) return;
    }
    if (file?.notebook && (message.type === 'decideFile' || message.type === 'undoFile') &&
        (!state.trusted || completion || notebookProblem(file))) return;
    if (message.decision === 'accepted' && (file?.issue || (message.type === 'decideFile'
      ? reviewItems(file).some(item => hasPendingReview(item) && item.conflict) : hunk?.conflict))) return;
    if (message.type === 'undo' && hunk?.undoBlocked) return;
    if (message.type === 'undoFile' && undoFileProblem(file)) return;
    if (message.type === 'cleanRequest' && (completion || draftQueue.length || cleanRequestProblem(file))) return;
    if (message.type === 'startNewReview' && (completion || draftQueue.length || !state.trusted || !file ||
        file.notebook || file.issue || state.verified === false || file.hunks.some(hasPendingReview))) return;
    if (message.type === 'acceptThrough' && acceptThroughProblem(file, hunk)) return;
    if (message.type === 'refreshOriginal') {
      if (!state.trusted || !file || file.issue || file.notebook || completion || !file.hunks.some(hasPendingOriginal)) return;
      message.rawRevision = state.rawRevision ?? state.revision;
    } else message.revision = state.revision;
    if (quickReview && (message.type==='decide' || (message.type==='undo' && message.decision==='pending'))) {
      if (!hunk || (message.type==='decide' && decisionOf(hunk)!=='pending')) return;
      const item={filePath:file.path,hunkId:hunk.id,index:hunk.index,oldStart:hunk.oldStart,decision:message.decision};
      if (message.type==='decide') quickSelection=item;
      quickPending={...item,previousDecision:decisionOf(hunk),revision:state.revision,success:null,
        order:message.type==='decide' ? quickCandidates().map(candidate=>candidate.hunkId) : [],id:'quick-'+Date.now()+'-'+(++quickSequence)};
      message.quickDecisionId=quickPending.id;updateQuickPresentation();
    }
    awaitingDecision = true;
    if (message.type === 'generateReviewPdf') {
      // Stop must target this click even before the extension host acknowledges it.
      message.buildId = crypto.randomUUID();
      watchPdf(message.buildId, 'starting');
      setPdfGeneration({stage: 'preparing', buildId: message.buildId, cancellable: true,
        startedAt: Date.now(), message: 'Requesting PDF build…'});
    } else if (pdfGenerationResult) {
      pdfGenerationResult = null; updatePdfGenerationPresentation();
    }
    dismissedErrors.clear();
    if (message.type === 'decideFile' || message.type === 'undoFile' || message.type === 'cleanRequest' || message.type === 'refreshOriginal' || message.hunkId === openWhy) openWhy = null;
    closeActionMenu();
    saveViewState();
    lockReviewControls();
    post(message);
  }
  function decisionOf(hunk) {
    return hunk.decision === 'accepted' || hunk.decision === 'ignored' || hunk.decision === 'mixed' ? hunk.decision : 'pending';
  }
  function reviewItems(file) { return file?.notebook?.groups || file?.hunks || []; }
  function hasPendingReview(item) { return Number.isInteger(item.pendingCount) ? item.pendingCount > 0 : decisionOf(item) === 'pending'; }
  function notebookProblem(file) {
    if (!file?.notebook) return '';
    return file.issue || file.notebook.issue ||
      (typeof window.rrNotebook?.render !== 'function' || notebookRenderFailures.has(file.notebook)
        ? 'The notebook preview could not be rendered. Open the .rr source to inspect this request.' : '');
  }
  function undoFileProblem(file) {
    const items = reviewItems(file);
    if (!items.some(hunk => decisionOf(hunk) !== 'pending')) return 'There are no reviewed changes to reset';
    return file.issue || notebookProblem(file) || items.find(hunk => decisionOf(hunk) !== 'pending' && hunk.undoBlocked)?.undoBlocked || '';
  }
  function cleanRequestProblem(file) {
    if (!file || file.notebook) return 'Clean is available for text requests only';
    if (!state.trusted) return 'Trust this workspace to clean the request';
    if (file.issue) return file.issue;
    if (file.hunks.some(hunk => hunk.conflict)) return 'Resolve or ignore conflicting changes before cleaning';
    if (!file.hunks.some(hunk => ['accepted', 'ignored'].includes(hunk.decision))) return 'No accepted or ignored changes to remove';
    return '';
  }
  function counts(hunks) {
    const result = { pending: 0, accepted: 0, ignored: 0, mixed: 0 };
    for (const hunk of hunks) {
      if ([hunk.pendingCount,hunk.acceptedCount,hunk.ignoredCount].every(Number.isInteger)) {
        result.pending += hunk.pendingCount;result.accepted += hunk.acceptedCount;result.ignored += hunk.ignoredCount;
      } else result[decisionOf(hunk)] += 1;
    }
    return result;
  }
  function badge(text, kind) { return element('span', 'badge ' + kind, text); }
  function banner(message, kind = 'error') {
    const node = element('div', 'notice notice-' + kind);
    node.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    node.append(element('span', 'notice-symbol', kind === 'error' ? '!' : 'i'), element('p', '', message));
    if (kind === 'error') node.append(button('', 'button button-ghost why-close notice-close', () => {
      dismissedErrors.add(message);
      saveViewState();
      render();
      (root.querySelector('.notice-close') || root.querySelector('.filename-link'))?.focus({ preventScroll: true });
    }, {key: 'dismiss:' + message, label: 'Dismiss error message', title: 'Dismiss this message'}));
    return node;
  }
  function sourceLines(value) {
    if (!value) return [];
    const lines = value.replace(/\r\n|\r/g, '\n').split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return lines;
  }
  function appendInlineText(code, content, inlineChanges) {
    const valid = Array.isArray(inlineChanges)
      && inlineChanges.every(segment => segment && typeof segment.text === 'string' && typeof segment.changed === 'boolean')
      && inlineChanges.map(segment => segment.text).join('') === content;
    const segments = valid ? inlineChanges : [{ text: content, changed: true }];
    for (const segment of segments) {
      const span = element('span', segment.changed ? 'inline-changed' : 'inline-common');
      // Keep glyph painting independent of the highlight's fractional padding.
      if (segment.changed) span.append(element('span', 'inline-glyph', segment.text));
      else span.textContent = segment.text;
      code.append(span);
    }
  }
  let blockClipboardText = null;
  async function copyBlockText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Some webview hosts deny the async Clipboard API. Supply plain text
      // to the native copy event without selecting or focusing another input.
      blockClipboardText = text;
      try {
        if (!document.execCommand('copy') || blockClipboardText !== null) throw Error('Copy failed');
      } finally {
        blockClipboardText = null;
      }
    }
  }
  function addBlockCopy(body, hunk, original) {
    const cell = body.querySelector(original ? '.code-side.removed' : '.code-side.added, .pending-editor');
    if (!cell) return;
    const title = original ? 'Copy original text' : 'Copy proposed text';
    let reset;
    const copy = button('', 'button button-ghost copy-block', async () => {
      const text = original ? sourceLines(hunk.before).join('\n') :
        cell.querySelector('textarea')?.value ?? proposalDraft(hunk);
      try {
        await copyBlockText(text);
        copy.dataset.result = 'copied';
        copy.title = 'Copied';
      } catch {
        copy.dataset.result = 'failed';
        copy.title = 'Copy failed. Select the text and copy it manually.';
      }
      copy.setAttribute('aria-label', copy.title);
      clearTimeout(reset);
      reset = setTimeout(() => {
        delete copy.dataset.result;
        copy.title = title;
        copy.setAttribute('aria-label', label);
      }, 1800);
    }, {title, key:hunk.id + (original ? ':copy-original' : ':copy-proposed')});
    const label = title + ' for change ' + (hunk.index + 1);
    copy.setAttribute('aria-label', label);
    copy.addEventListener('mousedown', event => event.preventDefault());
    cell.append(copy);
  }
  function codeSide(side, kind, lineNumber, content, inlineChanges) {
    const cell = element('div', 'code-side ' + side + ' ' + kind);
    if (lineNumber !== null) cell.dataset.line = String(lineNumber);
    const number = element('span', 'line-number', lineNumber === null ? '' : lineNumber);
    const marker = element('span', 'line-marker', kind === 'added' ? '+' : kind === 'removed' ? '−' : ' ');
    number.setAttribute('aria-hidden', 'true');
    marker.setAttribute('aria-hidden', 'true');
    const source = element('span', 'code-source');
    const code = element('span', 'code-text');
    if (!content) code.dataset.emptyLine = 'true';
    if (kind === 'added' || kind === 'removed') {
      appendInlineText(code, content, inlineChanges);
      if (!content) code.append(document.createTextNode('\u200b'));
    } else code.textContent = content || '\u200b';
    source.append(code);
    cell.append(number, marker, source);
    return cell;
  }
  // Split rows interleave both columns in DOM order. Set the selectable side
  // before the native mouse selection starts and keep it through mouseup.
  root.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    const source = layout === 'sideBySide' && event.target.closest('.code-source');
    const cell = source && !event.target.closest('textarea') && source.closest('.code-side');
    if (cell) {
      const side = cell.classList.contains('left') ? 'left' : 'right';
      if (root.dataset.selectionSide !== side) root.dataset.selectionSide = side;
    } else if (root.dataset.selectionSide) delete root.dataset.selectionSide;
  }, true);

  // Copy source characters, not line numbers, buttons, wrapping, or spacer glyphs.
  // In split view a DOM range can cross nodes from both columns; retain its column.
  function selectedCodeText() {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
    const range = selection.getRangeAt(0);
    const log = root.querySelector('.pdf-log-output:not([hidden])');
    if (log?.contains(range.commonAncestorContainer)) return range.toString();
    const sourceAt = node => (node instanceof Element ? node : node?.parentElement)?.closest('.code-text');
    const first = sourceAt(range.startContainer), last = sourceAt(range.endContainer);
    const documentView = first?.closest('.paired-document');
    if (!documentView || !root.contains(documentView) || last?.closest('.paired-document') !== documentView ||
        first.closest('[inert]') || last.closest('[inert]')) return null;
    const unified = documentView.closest('.layout-unified');
    const side = first.closest('.code-side')?.classList.contains('left') ? 'left' : 'right';
    if (!unified && !last.closest('.code-side')?.classList.contains(side)) return null;
    const parts = [];
    for (const code of documentView.querySelectorAll(unified ? '.code-text' : '.code-side.' + side + ' .code-text')) {
      if (!range.intersectsNode(code) || code.closest('[inert],.code-side.empty') || !code.getClientRects().length) continue;
      const part = document.createRange(); part.selectNodeContents(code);
      if (code.contains(range.startContainer)) part.setStart(range.startContainer,range.startOffset);
      if (code.contains(range.endContainer)) part.setEnd(range.endContainer,range.endOffset);
      parts.push(code.dataset.emptyLine === 'true' ? '' : part.toString());
    }
    return parts.length ? parts.join('\n') : null;
  }
  function openReviewChange(file, hunk) {
    if (!state.pdfReview?.available || state.busy || awaitingDecision || pdfGeneration) return;
    post({type:'openPdfReview', filePath:file.path, hunkId:hunk.id, revision:state.revision});
  }
  function sourceNavigation(file, hunk, busy, insertion) {
    const actions = element('div', insertion ? 'original-actions insertion-actions' : 'original-actions');
    const location = decisionOf(hunk) === 'accepted'
      ? (hunk.operation === 'delete' || !hunk.after ? 'deletion point' : 'applied change')
      : insertion ? 'insertion point' : 'original line';
    const isTex = /\.(?:tex|ltx|latex)$/i.test(file.path);
    const blocked = busy || Boolean(file.issue || hunk.conflict);
    actions.append(
      button(isTex ? '.tex' : 'Source', 'button button-secondary button-inline original-line-button',
        () => post({type: 'openTargetLine', filePath: file.path, hunkId: hunk.id, revision: state.revision}),
        {disabled: blocked, key: file.path + ':' + hunk.id + ':original',
          title: file.issue || hunk.conflict || 'Go to ' + location, label: 'Go to ' + location + ' for change ' + (hunk.index + 1)}),
      button('.pdf', 'button button-secondary button-inline original-pdf-button',
        () => post({type: 'openTargetPdf', filePath: file.path, hunkId: hunk.id, revision: state.revision}),
        {disabled: blocked || !isTex || !state.trusted, key: file.path + ':' + hunk.id + ':pdf',
          title: file.issue || hunk.conflict || (!isTex ? 'PDF navigation is available for LaTeX files' : !state.trusted ? 'Trust this workspace to navigate to the PDF' : 'Open the compiled PDF on the right at this ' + location + ' using SyncTeX'),
          label: 'Go to PDF for change ' + (hunk.index + 1)})
    );
    if (isTex && (decisionOf(hunk) === 'pending' || !hasExplanation(hunk))) {
      actions.append(button('.rr.pdf', 'button button-secondary button-inline review-pdf-link',
        () => openReviewChange(file, hunk),
        {disabled: busy || !state.pdfReview?.available, key: file.path + ':' + hunk.id + ':review-pdf',
          title: state.pdfReview?.available ? 'Open this change in the review PDF on the right' : 'Generate a review PDF first',
          label: 'Go to review PDF for change ' + (hunk.index + 1)}));
    }
    return actions;
  }
  function hasPendingOriginal(hunk) {
    return decisionOf(hunk) === 'pending' && hunk.operation !== 'insert' && (hunk.originalLineCount ?? hunk.oldLines) > 0;
  }
  function refreshButton(file, busy) {
    const unavailable = file.issue || (!state.trusted ? 'Trust this workspace to refresh the original'
      : !file.hunks.some(hasPendingOriginal) ? 'No pending original text to refresh' : '');
    const title = unavailable || 'Refresh original text for all pending changes from the saved file';
    const refresh = button('', 'button button-ghost original-refresh-button',
      () => { if (file === state.files[0]) decide({type:'refreshOriginal', filePath:file.path}); },
      {disabled: busy || Boolean(unavailable), key: file.path + ':refresh-original', title, label: title});
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.classList.add('original-refresh-icon');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    arrow.setAttribute('d', 'M20 10A8 8 0 1 0 19.1 17 M20 4v6h-6');
    icon.append(arrow);
    refresh.append(icon);
    return refresh;
  }
  function hasExplanation(hunk) {
    return typeof hunk?.explanation === 'string' && Boolean(hunk.explanation.trim());
  }
  function hunkControls(file, hunk, decision, busy, editor = false) {
    const actions = element('div', 'inline-actions');
    const key = editor ? 'edit' : file.path + ':' + hunk.id;
    const explained = hasExplanation(hunk);
    const insertion = hunk.operation === 'insert' || !hunk.before;
    const navigation = sourceNavigation(file, hunk, busy || (editor && staleEditor()), insertion);
    if (decision === 'pending') {
      actions.append(
        button('Accept', 'button button-accept button-inline',
          editor ? submitEditor : () => decide({ type: 'decide', filePath: file.path, hunkId: hunk.id, decision: 'accepted' }),
          { disabled: busy || !state.trusted || Boolean(file.issue || hunk.conflict), key: key + ':accept', hunk: hunk.id,
            label: 'Accept change ' + (hunk.index + 1), title: file.issue || hunk.conflict || (editor ? 'Apply this edited change to the original file' + editorShortcutHint() : 'Apply this change to the original file') }),
        button('Ignore', 'button button-secondary button-inline',
          editor ? ignoreEditor : () => decide({ type: 'decide', filePath: file.path, hunkId: hunk.id, decision: 'ignored' }),
          { disabled: busy || !state.trusted, key: key + ':ignore', hunk: hunk.id,
            label: 'Ignore change ' + (hunk.index + 1), title: editor ? 'Discard the draft and ignore this change' : 'Keep the original content for this change' })
      );
    } else {
      actions.append(badge(decision === 'accepted' ? '✓ Accepted' : 'Ignored', decision),
        button('Undo', 'button button-secondary button-inline',
          () => decide({ type: 'undo', filePath: file.path, hunkId: hunk.id }),
          { disabled: busy || !state.trusted || Boolean(hunk.undoBlocked) || (decision === 'accepted' && Boolean(file.issue)),
            key: key + ':undo', hunk: hunk.id, label: 'Undo ' + decision + ' change ' + (hunk.index + 1),
            title: hunk.undoBlocked || (decision === 'accepted' && file.issue ? file.issue : 'Restore this change to pending review') }));
    }
    if (decision === 'pending' && !editor) {
      for (const [index, decision] of ['accepted','ignored'].entries()) {
        actions.children[index].dataset.quickDecision = decision;
      }
    }
    actions.append(navigation);
    if (decision !== 'pending' && !explained) return actions;
    const more = button('⋯', 'button button-ghost button-inline why-toggle review-menu-toggle', event => {
      event.stopPropagation(); toggleActionMenu(file, hunk);
    }, { disabled: busy || (editor ? editing.saving : Boolean(editing)), key: key + ':why', hunk: hunk.id,
      label: 'More actions for change ' + (hunk.index + 1) + (explained ? ', explanation available' : ''),
      title: explained ? 'More actions · Change explanation available' : 'More actions' });
    more.classList.toggle('has-explanation', explained);
    more.dataset.whyId = hunk.id;
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', String(openMenu?.hunkId === hunk.id));
    more.setAttribute('aria-controls', 'rr-actions');
    more.addEventListener('keydown', event => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); if (!openMenu) toggleActionMenu(file, hunk); focusMenuItem(event.key === 'ArrowUp'); }
    });
    if (decision === 'pending') actions.insertBefore(more, navigation);
    else navigation.append(more);
    return actions;
  }
  function showNavigation(toggle, links, expanded) {
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.title = expanded ? 'Hide links and more actions' : 'Show links and more actions';
    toggle.setAttribute('aria-label', toggle.title);
    links.hidden = !expanded;
  }

  function arrangeNavigation(block, compact) {
    const actions = block.querySelector('.inline-actions');
    const links = actions.querySelector('.original-actions');
    const menu = actions.querySelector('.review-menu-toggle');
    const pdf = links.querySelector('.review-pdf-link');
    const id = block.dataset.overviewHunk;
    if (pdf) pdf.hidden = compact;
    if (compact) {
      const toggle = button('', 'button button-ghost button-inline navigation-toggle', () => {
        if (links.hidden) expandedNavigation.add(id);
        else expandedNavigation.delete(id);
        showNavigation(toggle, links, expandedNavigation.has(id));
        refreshOverview();
        captureViewport(true); saveViewState();
      }, {key: id + ':navigation'});
      links.id = 'rr-links-' + id;
      toggle.setAttribute('aria-controls', links.id);
      toggle.classList.toggle('has-explanation', menu.classList.contains('has-explanation'));
      showNavigation(toggle, links, expandedNavigation.has(id) || openWhy === id || openMenu?.hunkId === id ||
        links.contains(document.activeElement) || document.activeElement === menu);
      menu.replaceWith(toggle);
      links.append(menu);
    } else {
      const toggle = actions.querySelector('.navigation-toggle');
      const focused = document.activeElement === toggle;
      toggle.replaceWith(menu);
      links.hidden = false;
      if (focused) menu.focus({preventScroll:true});
    }
    actions.classList.toggle('compact-actions', compact);
  }

  function updateNavigationRows(scroll) {
    const doc = scroll.querySelector('.paired-document');
    if (!doc) return;
    const twoLines = 2 * parseFloat(getComputedStyle(doc).lineHeight) + 1;
    // Measure the text independently from the controls. Read every height
    // before moving any buttons so wrapping and editing cannot cause a loop.
    const updates = [];
    for (const block of doc.querySelectorAll('.hunk-pending')) {
      const compact = block.querySelector('.hunk-body').getBoundingClientRect().height <= twoLines;
      if (compact !== !!block.querySelector('.compact-actions')) updates.push([block, compact]);
    }
    for (const [block, compact] of updates) arrangeNavigation(block, compact);
  }

  function editorAnchor(edit) {
    const sources = Array.from(root.querySelectorAll('[data-edit-hunk]')).filter(node => node.dataset.editHunk === edit.hunkId);
    return sources.find(node => Number(node.dataset.editRow) === edit.anchorIndex) || sources[0];
  }
  function captureEditor() {
    const textarea = root.querySelector('.pending-editor textarea');
    if (!editing || !textarea || textarea.dataset.hunk !== editing.hunkId) return;
    editing.draft = textarea.value;
    editing.selectionStart = textarea.selectionStart;
    editing.selectionEnd = textarea.selectionEnd;
    editing.selectionDirection = textarea.selectionDirection;
    editing.scrollTop = textarea.scrollTop;
    editing.scrollLeft = textarea.scrollLeft;
  }
  function staleEditor() {
    if (!editing || !state || state.revision !== editing.revision) return true;
    const file = state.files.find(item => item.path === editing.filePath);
    return !file || !file.hunks.some(hunk => hunk.id === editing.hunkId && decisionOf(hunk) === 'pending');
  }
  function proposalDraft(hunk) {
    return hunk.draftAfter ?? hunk.after.replace(/\r\n|\r/g, '\n').replace(/\n$/, '');
  }
  function queuedPreviews(file) {
    const previews = new Map();
    for (const edit of draftQueue) {
      if (edit.filePath === file.path && edit.revision === state.revision) previews.set(edit.hunkId, draftPreviews.get(edit));
    }
    return previews;
  }
  function openEditor(file, hunk, rowIndex, columnOffset = 0, directInput = null) {
    if (editing) { root.querySelector('.pending-editor textarea')?.focus({ preventScroll: true }); return; }
    if (!state || (state.busy && !draftWrite) || awaitingDecision || quickPending || !state.trusted || file.issue || hunk.conflict || decisionOf(hunk) !== 'pending') return;
    if (quickReview) setQuickReview(false);
    const queued = draftQueue.findIndex(edit=>edit !== draftWrite?.edit && edit.hunkId === hunk.id && edit.filePath === file.path);
    const parked = parkedDrafts.findIndex(edit=>edit.hunkId === hunk.id && edit.filePath === file.path);
    const saved = queued >= 0 ? draftQueue.splice(queued,1)[0] : parked >= 0 ? parkedDrafts.splice(parked,1)[0] :
      draftWrite?.edit.hunkId === hunk.id ? draftWrite.edit : null;
    const draft = saved?.draft ?? proposalDraft(hunk);
    const offset = draft.split('\n').slice(0, rowIndex).reduce((sum, line) => sum + line.length + 1, 0) + columnOffset;
    openWhy = null; closeActionMenu();
    editHistory = { undo: [], redo: [] };
    editing = { filePath: file.path, hunkId: hunk.id, revision: state.revision, rawRevision: state.rawRevision, draft,
      hadProposedLine: hunk.newLines > 0, rightStart: Number(directInput?.closest('.code-side').dataset.proposedLine) || hunk.oldStart,
      index: hunk.index, oldStart: hunk.oldStart, original: hunk.before, anchorIndex: rowIndex,
      selectionStart: Math.min(offset, draft.length), selectionEnd: Math.min(offset, draft.length),
      scrollTop: 0, scrollLeft: 0, saving: false, editId: null, error: null };
    if (saved) Object.assign(editing, {revision:saved.revision, rawRevision:saved.rawRevision, original:saved.original});
    if (directInput && !saved) {
      // Keep the native textarea and browser selection alive on the first click.
      const cell = directInput.closest('.code-side');
      cell.classList.add('pending-editor');
      if (!cell.querySelector('.copy-block')) addBlockCopy(cell.closest('.hunk-body'), hunk, false);
      cell.setAttribute('aria-label', 'Edit proposed change ' + (hunk.index + 1));
      cell.closest('.hunk').classList.add('hunk-editing');
      cell.closest('.diff-row').classList.add('editing-row');
      directInput.dataset.focusKey = 'edit:draft';
      root.querySelector('.why-popover')?.remove();
      cell.closest('.hunk').querySelector('.inline-actions').replaceWith(editorActions());
      for (const control of root.querySelectorAll('.inline-actions button:not(.original-line-button, .original-pdf-button, .review-pdf-link, .navigation-toggle),.file-actions button,.clean-request,.group-open,.group-undo,.original-refresh-button')) {
        if (!control.dataset.focusKey?.startsWith('edit:')) control.disabled = true;
      }
      for (const input of root.querySelectorAll('.direct-editor-input')) {
        if (input !== directInput) input.readOnly = true;
      }
      root.querySelector('.file-action-group .quick-review-toggle')?.replaceWith(finishEditingButton());
      captureEditor(); saveViewState(); sizeEditor(); updateQuickPresentation(); find.refresh();
      return;
    }
    saveViewState(); render();
    root.querySelector('.pending-editor textarea')?.focus({ preventScroll: true });
  }
  function cancelEditor() {
    if (!editing || editing.saving) return;
    const previous = editing; editing = null;
    editHistory = { undo: [], redo: [] };
    saveViewState(); render();
    if (editing) root.querySelector('.pending-editor textarea')?.focus({preventScroll:true});
    else (editorAnchor(previous) || root.querySelector('.filename-link'))?.focus({ preventScroll: true });
  }
  function editorAcceptSetting() {
    const value = state?.acceptShortcut;
    return ['ctrlEnter','altEnter','tab','shiftTab','none'].includes(value) ? value : 'ctrlEnter';
  }
  function editorShortcutHint() {
    const labels = {ctrlEnter:'Ctrl/Cmd+Enter',altEnter:'Alt+Enter',tab:'Tab',shiftTab:'Shift+Tab'};
    const label = labels[editorAcceptSetting()];
    return label ? ' (' + label + ')' : '';
  }
  function matchesEditorAcceptShortcut(event) {
    const key = editorAcceptSetting();
    if (key === 'ctrlEnter') return event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey;
    if (key === 'altEnter') return event.key === 'Enter' && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    if (key === 'tab' || key === 'shiftTab') return event.key === 'Tab' && event.shiftKey === (key === 'shiftTab') && !event.ctrlKey && !event.metaKey && !event.altKey;
    return false;
  }
  function canIgnoreEditor() {
    if (!editing || !state) return false;
    const file = state.files.find(item => item.path === editing.filePath);
    const hunk = file?.hunks.find(item => item.id === editing.hunkId);
    return Boolean(hunk && decisionOf(hunk) === 'pending' && (!staleEditor() ||
      (!file.issue && typeof editing.rawRevision === 'string' && editing.rawRevision === state.rawRevision)));
  }
  function ignoreEditor() { submitEditorDecision('ignoreEdited'); }
  function submitEditor() { submitEditorDecision('editAndAccept'); }
  function draftHunk(edit) {
    return state?.files.find(file=>file.path === edit.filePath)?.hunks.find(hunk=>hunk.id === edit.hunkId);
  }
  function startDraftWrite() {
    if (draftWrite || !draftQueue.length) return;
    const edit = draftQueue[0];
    const file = state.files.find(item=>item.path === edit.filePath);
    const hunk = draftHunk(edit);
    draftWrite = {edit, editId:'edit-' + Date.now() + '-' + (++editSequence), state:null, result:null};
    if (edit.revision !== state.revision || !state.trusted || !hunk || file.issue || hunk.conflict || decisionOf(hunk) !== 'pending') {
      failDraftWrite('The request changed. Your draft is kept; review the current proposal before saving.');
      return;
    }
    post({type:'editPending', filePath:edit.filePath, hunkId:edit.hunkId, draft:edit.draft,
      revision:edit.revision, editId:draftWrite.editId});
  }
  function failDraftWrite(error) {
    captureEditor();
    const {edit, state: latest} = draftWrite;
    draftWrite = null; draftQueue.shift();
    parkedDrafts.push(...draftQueue.splice(0));
    if (editing && editing !== edit && !parkedDrafts.includes(editing) && (!draftHunk(editing) || editing.draft !== proposalDraft(draftHunk(editing)))) {
      parkedDrafts.push(editing);
    }
    editing = edit; editing.saving = false; editing.error = error;
    editHistory = {undo:[],redo:[]};
    if (latest) applyReviewState(latest); else render(false);
    root.querySelector('.pending-editor textarea')?.focus({preventScroll:true});
  }
  function finishDraftWrite() {
    const {edit, result, state: next} = draftWrite;
    if (!result || root.querySelector('.pending-editor textarea')?.dataset.composing === 'true') return;
    if (result.success !== true) {
      failDraftWrite(typeof result.error === 'string' ? result.error : 'The proposal could not be saved. Your draft is kept.');
      return;
    }
    if (!next || next.busy) return;
    // An unrelated notification of the previous revision can precede the
    // commit. Never briefly paint it over the draft that was just saved.
    if (next.revision !== result.revision && next.revision === edit.revision) return;
    captureEditor();
    draftQueue.shift(); draftWrite = null;
    if (editing === edit) {editing = null; editHistory = {undo:[],redo:[]};}
    if (next.revision === result.revision) {
      const previous = state.files.find(file=>file.path === edit.filePath)?.hunks || [];
      const file = next.files?.find(file=>file.path === edit.filePath);
      const removed = previous.length - (file?.hunks.length ?? 0);
      for (const other of [...draftQueue,...parkedDrafts,editing]) {
        if (!other || other.revision !== edit.revision || other.filePath !== edit.filePath || !file || file.issue || (removed !== 0 && removed !== 1)) continue;
        const before = previous.find(item=>item.id === other.hunkId);
        if (!before) continue;
        // Removing the prior proposal renumbers later entries. Identical
        // insertions can also inherit each other's old IDs, so verify order
        // and the exact original and proposed text on this one known commit.
        const index = before.index - (before.index > edit.index ? removed : 0);
        const hunk = file.hunks.find(item=>item.index === index);
        const sameEntry = before.id === edit.hunkId;
        if (hunk && !hunk.conflict && decisionOf(hunk) === 'pending' && hunk.oldStart === before.oldStart &&
            (!sameEntry || !removed) && hunk.before === before.before && proposalDraft(hunk) === (sameEntry ? edit.draft : proposalDraft(before))) {
          Object.assign(other,{hunkId:hunk.id,index:hunk.index,revision:next.revision,rawRevision:next.rawRevision});
        }
      }
    }
    applyReviewState(next);
    startDraftWrite();
  }
  function finishEditingButton() {
    const file = state.files.find(item => item.path === editing.filePath);
    const hunk = draftHunk(editing);
    const canFinish = hunk && (editing.draft === proposalDraft(hunk) || canSaveDraft(file, hunk));
    return button(editing.saving ? 'Saving…' : canFinish ? 'Finish editing' : 'Go to draft',
      'button button-secondary finish-editing', () => {
        const textarea = root.querySelector('.pending-editor textarea');
        if (textarea?.dataset.composing === 'true') return;
        captureEditor();
        if (hunk && (editing.draft === proposalDraft(hunk) || canSaveDraft(file, hunk))) leaveEditor();
        else {
          textarea?.scrollIntoView({block: 'nearest'});
          textarea?.focus({preventScroll: true});
        }
      }, {
        key: 'edit:finish',
        disabled: editing.saving || awaitingDecision || (state.busy && !draftWrite),
        title: canFinish ? 'Save the proposal and return to review' : 'Show the draft that needs attention'
      });
  }
  function canSaveDraft(file, hunk) {
    return state.trusted && file && !file.issue && hunk && !hunk.conflict && !staleEditor();
  }
  function leaveEditor(target) {
    if (!editing || (state.busy && !draftWrite) || awaitingDecision || (editing.saving && !draftQueue.includes(editing))) return;
    const old = editing;
    const file = state.files.find(item=>item.path === old.filePath);
    const hunk = draftHunk(old);
    captureEditor();
    const canSave = canSaveDraft(file, hunk);
    // An unchanged draft can close even when its review state is stale.
    if (!hunk || (!canSave && (old.saving || old.draft !== proposalDraft(hunk)))) return;
    const baseline = canSave && draftWrite?.edit.hunkId === old.hunkId ? draftWrite.edit.draft : proposalDraft(hunk);
    if (old.draft !== baseline && !draftQueue.includes(old)) {
      const newLines = old.draft || old.hadProposedLine ? old.draft.split('\n').length : 0;
      // A replacement inherits its last original line ending. For an append
      // after an unterminated line, the separator precedes the displayed draft.
      const endsLine = hunk.displayAfter === undefined && /[\r\n]$/.test(hunk.oldLines ? hunk.before : hunk.after);
      draftPreviews.set(old, {draftAfter: old.draft, newLines, after: old.draft + (newLines && endsLine ? '\n' : ''),
        inlineChanges: editorInlineChanges(old.draft)});
      old.saving = true; old.error = null; draftQueue.push(old);
    }
    if (target) {
      editing = null;
      openEditor(file, target.hunk, target.row, target.column);
    } else if (old.saving) {
      lockReviewControls();
      saveViewState();
    } else {
      editing = null; editHistory = {undo:[],redo:[]}; render(false);
    }
    startDraftWrite();
  }
  function submitEditorDecision(type) {
    if (!editing || editing.saving || draftQueue.length || !state || state.busy || awaitingDecision || !state.trusted) return;
    captureEditor();
    const file = state.files.find(item => item.path === editing.filePath);
    const hunk = file?.hunks.find(item => item.id === editing.hunkId);
    const ignoreCurrent = type === 'ignoreEdited' && canIgnoreEditor();
    if ((staleEditor() && !ignoreCurrent) || (type !== 'ignoreEdited' && (file?.issue || hunk?.conflict))) { render(); return; }
    if (type === 'acceptThrough' && acceptThroughProblem(file, hunk)) return;
    editing.saving = true; editing.error = null;
    editing.editId = 'edit-' + Date.now() + '-' + (++editSequence);
    dismissedErrors.clear(); openWhy = null; closeActionMenu(); saveViewState();
    const message = {type, filePath:editing.filePath, hunkId:editing.hunkId,
      ...(type !== 'ignoreEdited' ? {draft:editing.draft} : {}), revision:ignoreCurrent ? state.revision : editing.revision, editId:editing.editId};
    // Keep the live draft and its selection in place until the host responds.
    lockReviewControls();
    root.querySelector('.pending-editor-error')?.remove();
    const finish = root.querySelector('.finish-editing');
    if (finish) finish.textContent = 'Saving\u2026';
    post(message);
  }
  function editorActions() {
    const file = state.files.find(item => item.path === editing.filePath) || {path:editing.filePath};
    const hunk = file.hunks?.find(item => item.id === editing.hunkId) || {id:editing.hunkId,index:editing.index};
    const busy = editing.saving || draftQueue.length > 0 || state.busy || awaitingDecision;
    const actions = hunkControls(file,hunk,'pending',busy,true);
    if (staleEditor()) {
      actions.querySelector('[data-focus-key="edit:accept"]').disabled = true;
      actions.querySelector('[data-focus-key="edit:ignore"]').disabled = Boolean(busy || !state.trusted || !canIgnoreEditor());
      if (!canIgnoreEditor()) actions.querySelector('[data-focus-key="edit:why"]').disabled = true;
    }
    actions.classList.add('pending-editor-actions');
    actions.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelEditor(); }
    });
    return actions;
  }
  function editorSelections(area) {
    const primary = {start: area.selectionStart, end: area.selectionEnd, direction: area.selectionDirection};
    const length = area.value.length, ranges = [primary];
    for (const item of editing?.secondarySelections || []) {
      if (Number.isInteger(item.start) && Number.isInteger(item.end)) ranges.push({
        start: Math.max(0, Math.min(length, item.start)), end: Math.max(0, Math.min(length, item.end)), direction: item.direction || 'none'});
    }
    // Overlapping selections are one edit, including duplicate Alt-clicks.
    const sorted = ranges.map((item, index) => ({...item, primary: index === 0})).sort((a,b) => a.start-b.start || a.end-b.end);
    const merged = [];
    for (const range of sorted) {
      const last = merged.at(-1);
      if (last && (range.start < last.end || (range.start === last.start && range.end === last.end))) {
        last.end = Math.max(last.end, range.end); last.primary ||= range.primary;
      } else merged.push(range);
    }
    const first = merged.find(item => item.primary);
    return [first, ...merged.filter(item => item !== first)].map(({start,end,direction}) => ({start,end,direction}));
  }
  function setEditorSelections(area, selections) {
    const [primary, ...secondary] = selections;
    area.setSelectionRange(primary.start, primary.end, primary.direction || 'none');
    editing.secondarySelections = secondary;
  }
  function editorSnapshot(area) { return {value: area.value, selections: editorSelections(area)}; }
  function recordEditorUndo(snapshot) {
    editHistory.undo.push(snapshot); editHistory.redo = [];
    let size = editHistory.undo.reduce((sum,item) => sum+item.value.length, 0);
    while (editHistory.undo.length > 1 && (size > 5 * 1024 * 1024 || editHistory.undo.length > 100)) size -= editHistory.undo.shift().value.length;
  }
  function updateEditor(area) {
    captureEditor(); saveViewState(); sizeEditor();
  }
  function editorUndo(area, redo) {
    const from = redo ? editHistory.redo : editHistory.undo, to = redo ? editHistory.undo : editHistory.redo;
    const next = from.pop(); if (!next) return;
    to.push(editorSnapshot(area)); area.value = next.value; setEditorSelections(area, next.selections); updateEditor(area);
  }
  function adjacentTextOffset(text, position, forward, word = false) {
    const segments = new Intl.Segmenter(undefined, {granularity: word ? 'word' : 'grapheme'}).segment(text);
    if (forward) {
      for (const segment of segments) if (segment.index + segment.segment.length > position && (!word || segment.isWordLike || /\S/u.test(segment.segment))) return segment.index+segment.segment.length;
      return text.length;
    }
    let offset = 0;
    for (const segment of segments) {
      if (segment.index >= position) break;
      if (!word || segment.isWordLike || /\S/u.test(segment.segment)) offset = segment.index;
    }
    return offset;
  }
  function applyEditorInput(area, inputType, inserted = '') {
    if (area.readOnly) return;
    const before = editorSnapshot(area), text = area.value;
    const operations = before.selections.map((selection,index) => {
      let {start,end} = selection;
      if (start === end && /Backward$/.test(inputType)) start = adjacentTextOffset(text,start,false,inputType.includes('Word'));
      if (start === end && /Forward$/.test(inputType)) end = adjacentTextOffset(text,end,true,inputType.includes('Word'));
      return {start,end,index};
    }).sort((a,b) => a.start-b.start || a.end-b.end);
    // Deletion ranges can meet after expansion; merge them before replacing.
    const merged = [];
    for (const operation of operations) {
      const previous = merged.at(-1);
      if (previous && operation.start < previous.end) {previous.end = Math.max(previous.end,operation.end); previous.indices.push(operation.index);}
      else merged.push({...operation,indices:[operation.index]});
    }
    let result = '', previousEnd = 0;
    const selections = [];
    for (const operation of merged) {
      result += text.slice(previousEnd,operation.start) + inserted;
      for (const index of operation.indices) selections[index] = {start:result.length,end:result.length,direction:'none'};
      previousEnd = operation.end;
    }
    result += text.slice(previousEnd);
    if (result !== text) recordEditorUndo(before);
    area.value = result; setEditorSelections(area,selections);
    setEditorSelections(area,editorSelections(area)); updateEditor(area);
  }
  function mirrorRange(area, start, end = start) {
    const mirror = area.parentElement.querySelector('.code-text'), walker = document.createTreeWalker(mirror,NodeFilter.SHOW_TEXT);
    const range = document.createRange(); let offset = 0, first = false, last;
    while (walker.nextNode()) {
      const node = walker.currentNode, length = node.textContent.length; last = node;
      if (!first && start < offset+length) {range.setStart(node,Math.max(0,start-offset)); first = true;}
      if (first && end <= offset+length) {range.setEnd(node,Math.max(0,end-offset)); return range;}
      offset += length;
    }
    if (!last) return null;
    if (!first) range.setStart(last,last.textContent.length);
    range.setEnd(last,last.textContent.length); return range;
  }
  function caretRectangle(area, position) {
    const rect = mirrorRange(area,position)?.getClientRects()[0];
    if (rect && rect.height) return rect;
    const previous = mirrorRange(area,Math.max(0,position-1),position)?.getBoundingClientRect();
    return previous && {x:previous.right,y:previous.y,width:0,height:previous.height};
  }
  function editorOffsetAtPoint(area, x, y) {
    const mirror = area.parentElement.querySelector('.code-text');
    const previous = area.style.pointerEvents; area.style.pointerEvents = 'none';
    const caret = document.caretRangeFromPoint?.(x,y); area.style.pointerEvents = previous;
    if (!caret || !mirror.contains(caret.startContainer)) return null;
    const prefix = document.createRange(); prefix.selectNodeContents(mirror); prefix.setEnd(caret.startContainer,caret.startOffset);
    return Math.min(area.value.length,prefix.toString().length);
  }
  function drawEditorSelections(area) {
    if (!area || !editing || area.dataset.hunk !== editing.hunkId) return;
    let layer = area.parentElement.querySelector('.editor-extra-selections');
    if (!layer) {layer = element('span','editor-extra-selections'); layer.setAttribute('aria-hidden','true'); area.parentElement.append(layer);}
    layer.replaceChildren();
    const selections = editorSelections(area); area.dataset.cursorCount = String(selections.length);
    area.setAttribute('aria-description',selections.length > 1 ? selections.length+' cursors. Escape returns to one cursor.' : 'Alt+click to add a cursor within this change.');
    if (area.dataset.composing === 'true') return;
    const origin = area.parentElement.getBoundingClientRect();
    for (const selection of selections.slice(1)) {
      const rects = selection.start === selection.end ? [caretRectangle(area,selection.start)] : [...(mirrorRange(area,selection.start,selection.end)?.getClientRects() || [])];
      for (const rect of rects) {
        if (!rect?.height) continue;
        const marker = element('span',selection.start === selection.end ? 'editor-extra-caret' : 'editor-extra-selection');
        marker.style.left = (rect.x-origin.x)+'px'; marker.style.top = (rect.y-origin.y)+'px';
        marker.style.height = rect.height+'px'; if (selection.start !== selection.end) marker.style.width = rect.width+'px';
        layer.append(marker);
      }
    }
  }
  function moveEditorSelections(area, event) {
    const text = area.value, word = event.ctrlKey || event.altKey;
    const selections = editorSelections(area).map(selection => {
      const backward = selection.direction === 'backward';
      const anchor = backward ? selection.end : selection.start, head = backward ? selection.start : selection.end;
      let position = head;
      if (!event.shiftKey && selection.start !== selection.end && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) position = event.key === 'ArrowLeft' ? selection.start : selection.end;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') position = adjacentTextOffset(text,head,event.key === 'ArrowRight',word);
      else if (event.key === 'Home') position = event.ctrlKey || event.metaKey ? 0 : head === 0 ? 0 : text.lastIndexOf('\n',head-1)+1;
      else if (event.key === 'End') {const end = text.indexOf('\n',head); position = event.ctrlKey || event.metaKey || end === -1 ? text.length : end;}
      else {
        const rect = caretRectangle(area,head), direction = event.key === 'ArrowUp' ? -1 : 1;
        const lineHeight = parseFloat(getComputedStyle(area).lineHeight);
        position = rect ? editorOffsetAtPoint(area,rect.x+0.1,rect.y+rect.height/2+direction*lineHeight) : null;
        if (position === null) position = direction < 0 ? 0 : text.length;
      }
      return event.shiftKey ? {start:Math.min(anchor,position),end:Math.max(anchor,position),direction:position<anchor?'backward':'forward'} : {start:position,end:position,direction:'none'};
    });
    setEditorSelections(area,selections); setEditorSelections(area,editorSelections(area)); updateEditor(area);
  }
  function editorInput(value, hunkId, index) {
    const textarea = element('textarea', 'pending-editor-textarea');
    textarea.value = value; textarea.wrap = 'soft'; textarea.spellcheck = false; textarea.rows = 1;
    textarea.dataset.hunk = hunkId;
    textarea.setAttribute('aria-label', 'Proposed text for change ' + (index + 1));
    textarea.setAttribute('autocapitalize', 'off'); textarea.setAttribute('autocomplete', 'off');
    textarea.title = 'Alt+click to add a cursor within this change';
    let pendingInput = null, composition = null;
    const active = () => editing && editing.hunkId === hunkId;
    textarea.addEventListener('pointerdown', event => {
      if (textarea.readOnly || event.button !== 0 || composition) return;
      // Releasing a selection outside the input must not trigger the click-away save.
      if (event.pointerType === 'mouse' && event.isTrusted) textarea.setPointerCapture(event.pointerId);
      if (!active()) return;
      if (event.altKey) {
        const offset = editorOffsetAtPoint(textarea,event.clientX,event.clientY);
        if (offset === null) return;
        event.preventDefault(); textarea.focus({preventScroll:true});
        const previous = editorSelections(textarea);
        setEditorSelections(textarea,[{start:offset,end:offset,direction:'none'},...previous]);
        setEditorSelections(textarea,editorSelections(textarea)); updateEditor(textarea);
      } else { editing.secondarySelections = []; drawEditorSelections(textarea); }
    });
    for (const event of ['select', 'click', 'keyup', 'scroll']) textarea.addEventListener(event, () => {
      if (!active()) return;
      captureEditor(); saveViewState(); drawEditorSelections(textarea);
    });
    textarea.addEventListener('beforeinput', event => {
      if (!active() || textarea.readOnly || composition || event.isComposing) return;
      if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
        event.preventDefault(); editorUndo(textarea,event.inputType === 'historyRedo'); return;
      }
      if (editorSelections(textarea).length > 1 && !event.cancelable) editing.secondarySelections = [];
      if (editorSelections(textarea).length > 1 && event.cancelable) {
        const inputType = event.inputType;
        if (inputType === 'insertText' || inputType === 'insertReplacementText') {
          event.preventDefault(); applyEditorInput(textarea,inputType,event.data || ''); return;
        }
        if (inputType === 'insertLineBreak' || inputType === 'insertParagraph') {
          event.preventDefault(); applyEditorInput(textarea,inputType,'\n'); return;
        }
        if (/^delete(Content|Word)(Backward|Forward)$/.test(inputType)) {
          event.preventDefault(); applyEditorInput(textarea,inputType); return;
        }
        // Unsupported native edits must never leave secondary offsets stale.
        editing.secondarySelections = [];
      }
      pendingInput = editorSnapshot(textarea);
    });
    textarea.addEventListener('input', () => {
      if (!active()) return;
      if (!composition && pendingInput && pendingInput.value !== textarea.value) recordEditorUndo(pendingInput);
      pendingInput = null; updateEditor(textarea);
    });
    textarea.addEventListener('paste', event => {
      if (!active() || textarea.readOnly || composition || !event.clipboardData) return;
      if (!Array.from(event.clipboardData.types).includes('text/plain')) return;
      pendingInput = null;
      event.preventDefault(); applyEditorInput(textarea,'insertFromPaste',event.clipboardData.getData('text/plain').replace(/\r\n?/g,'\n'));
    });
    for (const kind of ['copy','cut']) textarea.addEventListener(kind,event => {
      if (!active() || composition || !event.clipboardData || (kind === 'cut' && textarea.readOnly)) return;
      const ranges = editorSelections(textarea).filter(range => range.start !== range.end).sort((a,b)=>a.start-b.start);
      if (!ranges.length) return;
      event.preventDefault(); event.clipboardData.setData('text/plain',ranges.map(range=>textarea.value.slice(range.start,range.end)).join('\n'));
      if (kind === 'cut') {pendingInput = null; applyEditorInput(textarea,'deleteByCut');}
    });
    textarea.addEventListener('compositionstart', () => {
      if (!active() || textarea.readOnly) return;
      composition = editorSnapshot(textarea); textarea.dataset.composing = 'true'; pendingInput = null; drawEditorSelections(textarea);
    });
    textarea.addEventListener('compositionend', () => {
      if (!active() || !composition) return;
      const original = composition; composition = null; delete textarea.dataset.composing;
      // Chromium may deliver the committed input immediately after compositionend.
      // Keep this native textarea alive through that input and its selection update.
      if (draftWrite?.result) {
        const write = draftWrite;
        setTimeout(()=>{if (draftWrite === write) finishDraftWrite();},0);
      }
      if (textarea.value === original.value) {setEditorSelections(textarea,original.selections); updateEditor(textarea); return;}
      const primary = original.selections[0], prefix = original.value.slice(0,primary.start), suffix = original.value.slice(primary.end);
      if (original.selections.length > 1 && textarea.value.startsWith(prefix) && textarea.value.endsWith(suffix) && textarea.value.length >= prefix.length+suffix.length) {
        const inserted = textarea.value.slice(prefix.length,textarea.value.length-suffix.length);
        textarea.value = original.value; setEditorSelections(textarea,original.selections);
        applyEditorInput(textarea,'insertText',inserted);
      } else {
        if (original.value !== textarea.value) recordEditorUndo(original);
        // Some IMEs replace surrounding text. Keep that native result safely.
        if (original.selections.length > 1) editing.secondarySelections = [];
        updateEditor(textarea);
      }
    });
    textarea.addEventListener('keydown', event => {
      if (!active() || event.isComposing || event.keyCode === 229 || composition) return;
      const multiple = editorSelections(textarea).length > 1;
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation();
        if (multiple) {editing.secondarySelections = []; updateEditor(textarea);} else cancelEditor();
      } else if (matchesEditorAcceptShortcut(event)) { event.preventDefault(); event.stopPropagation(); if (!event.repeat) submitEditor(); }
      else if ((event.ctrlKey || event.metaKey) && !event.altKey && ['z','y'].includes(event.key.toLowerCase()) && !textarea.readOnly) {
        event.preventDefault(); event.stopPropagation(); editorUndo(textarea,event.key.toLowerCase() === 'y' || event.shiftKey);
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {editing.secondarySelections = []; drawEditorSelections(textarea);}
      else if (multiple && ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(event.key)) {
        event.preventDefault(); moveEditorSelections(textarea,event);
      } else if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && !textarea.readOnly) {
        event.preventDefault(); applyEditorInput(textarea,'insertText','\t');
      }
    });
    return textarea;
  }
  function editorHighlightInput() {
    // Reconstruct the same visible lexical context used by the saved preview.
    // Keep it for this editing session; caret movement never rescans the file.
    const file = state?.revision === editing.revision && state.files.find(item => item.path === editing.filePath);
    if (!file) return null;
    const left = [], right = [];
    const previews = queuedPreviews(file);
    let offset = 0;
    for (const hunk of [...file.hunks].sort((a, b) => a.start - b.start || a.index - b.index)) {
      const unchanged = file.before.slice(offset, hunk.start);
      left.push(unchanged); right.push(unchanged);
      if (hunk.id === editing.hunkId) return {
        path: editing.filePath, before: editing.original,
        beforePrefix: left.join(''), afterPrefix: right.join('')
      };
      const displayed = previews.get(hunk.id)?.after ?? hunk.after;
      const after = hunk.displayAfter === undefined ? displayed : '\n' + displayed;
      const decision = decisionOf(hunk);
      left.push(decision === 'accepted' ? after : hunk.before);
      right.push(decision === 'ignored' ? hunk.before : after);
      offset = hunk.end;
    }
    return null;
  }
  function editorInlineChanges(value) {
    if (editorHighlightCache?.edit !== editing) {
      editorHighlightCache = {edit: editing, input: editorHighlightInput(), value: null, rows: null};
    }
    const cache = editorHighlightCache;
    if (cache.value !== value) {
      cache.value = value; cache.rows = null;
      if (cache.input && typeof globalThis.RRHighlight?.compute === 'function') {
        try {
          cache.rows = globalThis.RRHighlight.compute({...cache.input, draft: value,
            hasProposed: editing.hadProposedLine !== false || value.length > 0});
        } catch { /* Keep an exact, fully highlighted mirror if comparison is unavailable. */ }
      }
    }
    return cache.rows;
  }
  function paintEditorHighlights(textarea, mirror) {
    const value = textarea.value, rows = editorInlineChanges(value);
    const previous = paintedEditorSources.get(mirror);
    if (previous?.edit === editing && previous.value === value && previous.rows === rows) return;
    const contents = document.createDocumentFragment();
    value.split('\n').forEach((line, index) => {
      if (index) contents.append(document.createTextNode('\n'));
      appendInlineText(contents, line, rows?.[index]?.after);
    });
    // Only one trailing sentinel: hit testing and extra cursors count this text.
    if (!value || /\n$/.test(value)) contents.append(document.createTextNode('\u200b'));
    mirror.replaceChildren(contents);
    textarea.dataset.mirrorValue = value;
    // Unified direct editors keep the old rows as siblings of the input row.
    const block = textarea.closest('.hunk') || textarea.closest('.pending-editor-fallback');
    const originals = sourceLines(editing.original || '');
    block?.querySelectorAll('.code-side.left.removed .code-text').forEach((code, index) => {
      const text = originals[index];
      if (text === undefined) return;
      const original = document.createDocumentFragment();
      appendInlineText(original, text, rows?.[index]?.before);
      if (!text) original.append(document.createTextNode('\u200b'));
      code.replaceChildren(original);
    });
    paintedEditorSources.set(mirror, {edit: editing, value, rows});
    find.refresh();
  }
  function sizeEditor(refreshMarkers = true) {
    const textarea = root.querySelector('.pending-editor textarea');
    if (!textarea) return;
    // The ordinary code surface determines height; the input adds no box or row.
    const mirror = textarea.parentElement.querySelector('.code-text');
    if (!mirror) return;
    paintEditorHighlights(textarea, mirror);
    const cell = textarea.closest('.code-side');
    const hasProposed = editing?.hadProposedLine !== false || textarea.value.length > 0;
    cell.classList.toggle('added', hasProposed); cell.classList.toggle('empty', !hasProposed);
    cell.querySelector('.line-marker').textContent = hasProposed ? '+' : ' ';
    cell.querySelector('.line-number').textContent = hasProposed ? (editing.rightStart || editing.oldStart || '') : '';
    textarea.style.height = mirror.getBoundingClientRect().height + 'px';
    drawEditorSelections(textarea);
    if (refreshMarkers) refreshOverview();
  }
  function renderEditorRow(leftText, leftStart, rightStart, inlineChanges) {
    const row = element('div', 'diff-row editing-row');
    row.dataset.pair = 'code';
    row.dataset.hunkRow = editing.hunkId;
    row.dataset.rowKey = 'hunk:' + editing.hunkId + ':0';
    const original = element('div', 'editing-original');
    const originalLines = sourceLines(leftText);
    originalLines.forEach((line, index) => original.append(codeSide('left', 'removed', leftStart + index, line, inlineChanges?.[index]?.before)));
    if (!originalLines.length) original.append(codeSide('left', 'empty', null, ''));
    const hasProposed = editing.hadProposedLine !== false || editing.draft.length > 0;
    const editor = element('section', 'code-side right pending-editor ' + (hasProposed ? 'added' : 'empty'));
    editing.rightStart = rightStart || editing.oldStart;
    editor.dataset.hunkId = editing.hunkId;
    editor.setAttribute('aria-label', 'Edit proposed change ' + (editing.index + 1));
    const number = element('span', 'line-number', hasProposed ? editing.rightStart : '');
    const marker = element('span', 'line-marker', hasProposed ? '+' : ' ');
    number.setAttribute('aria-hidden', 'true'); marker.setAttribute('aria-hidden', 'true');
    const content = element('div', 'code-source pending-editor-content');
    const mirror = element('span', 'code-text', editing.draft + (!editing.draft || /\n$/.test(editing.draft) ? '\u200b' : ''));
    mirror.inert = true;
    const textarea = editorInput(editing.draft, editing.hunkId, editing.index);
    const currentFile = state.files.find(item => item.path === editing.filePath);
    const currentHunk = currentFile?.hunks.find(item => item.id === editing.hunkId);
    textarea.readOnly = Boolean(editing.saving || currentFile?.issue || currentHunk?.conflict); textarea.dataset.focusKey = 'edit:draft';
    textarea.dataset.mirrorValue = editing.draft;
    content.append(mirror, textarea);
    const stale = staleEditor();
    const error = currentHunk?.conflict || (stale ? 'The request changed while this proposal was open. Copy any edits you want to keep before pressing Escape and reopening the proposal.' : editing.error);
    if (error) { const notice = element('p', 'pending-editor-error', error); notice.setAttribute('role', 'alert'); content.append(notice); }
    editor.append(number, marker, content); row.append(original, editor);
    textarea.setSelectionRange(Math.min(editing.selectionStart || 0, textarea.value.length), Math.min(editing.selectionEnd || 0, textarea.value.length), editing.selectionDirection || 'none');
    return row;
  }
  function clickedColumn(source, event) {
    // Keep the first caret near the actual click, including wrapped fragments.
    const caret = typeof document.caretRangeFromPoint === 'function' ? document.caretRangeFromPoint(event.clientX, event.clientY) : null;
    if (!caret || !source.contains(caret.startContainer)) return 0;
    const prefix = document.createRange(); prefix.selectNodeContents(source); prefix.setEnd(caret.startContainer, caret.startOffset);
    return prefix.toString().replace(/\u200b/g, '').length;
  }
  function updateContextLineNumber(cell, number) {
    const text = number === null ? '' : String(number);
    if ((cell.dataset.line || '') === text) return;
    if (number === null) delete cell.dataset.line;
    else cell.dataset.line = text;
    cell.firstElementChild.textContent = text;
  }
  function appendPairs(container, leftText, rightText, pending, cursor, controls) {
    const left = sourceLines(leftText);
    const right = sourceLines(rightText);
    const length = Math.max(left.length, right.length, controls && (controls.decision !== 'pending' || controls.hunk.conflict) ? 1 : 0);
    for (let index = 0; index < length; index += 1) {
      const rowKey = controls ? 'hunk:' + controls.hunk.id + ':' + index : 'context:' + cursor.contextAnchor + ':' + index;
      const proposedLine = cursor.right;
      const hasLeft = index < left.length;
      const hasRight = index < right.length;
      const leftNumber = hasLeft ? cursor.left++ : null;
      const rightNumber = hasRight ? cursor.right++ : null;
      const cached = !controls && cursor.reusableContextRows?.get(rowKey);
      if (cached && cached.leftText === (hasLeft ? left[index] : '') && cached.rightText === (hasRight ? right[index] : '')) {
        updateContextLineNumber(cached.original, leftNumber);
        updateContextLineNumber(cached.proposed, rightNumber);
        cursor.contextRows.set(rowKey, cached);
        container.append(cached.row);
        continue;
      }
      const row = element('div', 'diff-row');
      row.dataset.pair = 'code';
      row.dataset.rowKey = rowKey;
      const inline = pending && controls && Array.isArray(controls.hunk.inlineChanges)
        ? controls.hunk.inlineChanges[index] : undefined;
      const original = codeSide('left', hasLeft ? pending ? 'removed' : 'context' : 'empty',
        leftNumber, hasLeft ? left[index] : '', inline && inline.before);
      const proposed = codeSide('right', hasRight ? pending ? 'added' : 'context' : 'empty',
        rightNumber, hasRight ? right[index] : '', inline && inline.after);
      if (pending && controls && !controls.hunk.conflict && !controls.file.issue) {
        proposed.dataset.proposedLine = String(proposedLine);
        const source = proposed.querySelector('.code-source');
        source.tabIndex = index === 0 ? 0 : -1;
        source.classList.add('editable-source'); source.dataset.editHunk = controls.hunk.id; source.dataset.editRow = String(index);
        source.title = 'Click, Enter, or F2 to edit this proposed change in place';
        source.setAttribute('aria-disabled', String(controls.busy || !state.trusted));
        if (index === 0) {
          source.tabIndex = 0; source.dataset.focusKey = controls.file.path + ':' + controls.hunk.id + ':edit'; source.dataset.hunk = controls.hunk.id;
          source.setAttribute('role', 'button'); source.setAttribute('aria-label', 'Edit proposed text for change ' + (controls.hunk.index + 1));
        }
        let directInput = null;
        if (left.length <= 1 && right.length <= 1) {
          // Keep a single-row block's native text control present before focus,
          // with highlighted code painted underneath.
          const draft = controls.hunk.draftAfter ?? controls.hunk.after.replace(/\r\n|\r/g, '\n').replace(/\n$/, '');
          directInput = editorInput(draft, controls.hunk.id, controls.hunk.index);
          directInput.classList.add('direct-editor-input');
          directInput.dataset.mirrorValue = draft;
          directInput.dataset.focusKey = controls.file.path + ':' + controls.hunk.id + ':input';
          directInput.readOnly = controls.busy || !state.trusted;
          directInput.tabIndex = directInput.readOnly ? -1 : 0;
          source.tabIndex = -1; source.removeAttribute('role');
          source.querySelector('.code-text').inert = true;
          directInput.addEventListener('focus', () => {
            if (!directInput.readOnly && !editing) openEditor(controls.file, controls.hunk, index, directInput.selectionStart, directInput);
          });
          source.append(directInput);
        }
        source.addEventListener('click', event => {
          if (event.target === directInput || selectedCodeText() !== null) return;
          const column = clickedColumn(source, event); event.preventDefault();
          if (directInput) {
            directInput.focus({preventScroll: true}); directInput.setSelectionRange(column, column);
            captureEditor(); saveViewState();
          } else openEditor(controls.file, controls.hunk, index, column);
        });
        source.addEventListener('keydown', event => {
          if (event.target === directInput) return;
          if (event.key === 'Enter' || event.key === 'F2' || event.key === ' ') {
            event.preventDefault();
            if (directInput) directInput.focus({preventScroll: true});
            else openEditor(controls.file, controls.hunk, index);
          }
        });
      }
      if (index === 0 && controls) {
        row.dataset.hunkRow = controls.hunk.id;
        proposed.dataset.hunkId = controls.hunk.id;
        proposed.tabIndex = -1;
      }
      row.append(original, proposed);
      if (!controls && cursor.contextRows) cursor.contextRows.set(rowKey, {
        row, original, proposed, leftText: hasLeft ? left[index] : '', rightText: hasRight ? right[index] : ''
      });
      container.append(row);
    }
  }
  function showClosedCurrent(documentView, currentText) {
    // Closed review results stay on the right. The left is the real saved file,
    // so external lines are shown exactly once even when its length has changed.
    const currentLines = currentText.replace(/\r\n|\r/g, '\n').split('\n');
    let maximumRightLine = 0;
    for (const row of documentView.querySelectorAll('.diff-row[data-pair="code"]')) {
      const right = row.children[1];
      const number = Number(right?.dataset.line);
      maximumRightLine = Math.max(maximumRightLine, Number.isFinite(number) ? number : 0);
      const exists = Number.isInteger(number) && number >= 1 && number <= currentLines.length;
      row.children[0].replaceWith(codeSide('left', 'context', exists ? number : null, exists ? currentLines[number - 1] : ''));
    }
    const eof = documentView.querySelector('.eof-row');
    for (let index = maximumRightLine; index < currentLines.length; index++) {
      const row = element('div', 'diff-row'); row.dataset.pair = 'code';
      row.append(codeSide('left', 'context', index + 1, currentLines[index]), codeSide('right', 'context', null, ''));
      documentView.insertBefore(row, eof);
    }
    const noNewline = currentText && !/[\r\n]$/.test(currentText);
    if (eof) eof.children[0].textContent = noNewline ? 'No newline at end of file' : '';
    else if (noNewline) {
      const note = element('div', 'diff-pair eof-row');
      note.append(element('div', 'eof-side left', 'No newline at end of file'), element('div', 'eof-side right', ''));
      documentView.append(note);
    }
  }
  function unifiedPendingBlock(block, file, hunk) {
    const removed = [], added = [];
    const pairs = Array.from(block.children);
    const hasAdded = pairs.some(row => row.children[1]?.classList.contains('added'));
    const firstProposed = pairs[0]?.children[1];
    for (const pair of pairs) {
      const original = pair.children[0], proposed = pair.children[1];
      const hasOriginal = original?.classList.contains('removed');
      const wrap = (cell, after) => {
        const row = element('div', 'diff-row unified-row'); row.dataset.pair = 'code';
        row.dataset.rowKey = pair.dataset.rowKey + (after && hasOriginal ? ':after' : '');
        if (cell.dataset.hunkId) row.dataset.hunkRow = cell.dataset.hunkId;
        row.append(cell); return row;
      };
      if (hasOriginal) removed.push(wrap(original, false));
      if (proposed?.classList.contains('added')) added.push(wrap(proposed, true));
    }
    if (!hasAdded && removed.length) {
      const original = removed[0].firstElementChild;
      original.dataset.hunkId = hunk.id; original.tabIndex = -1;
      removed[0].dataset.hunkRow = hunk.id;
      // A deletion has no proposed row to click. Its removed text opens the
      // same in-place draft editor, initially containing the empty proposal.
      const source = original.querySelector('.code-source');
      if (!hunk.conflict && !file.issue) {
      source.classList.add('editable-source'); source.tabIndex = 0;
      source.dataset.editHunk = hunk.id; source.dataset.editRow = '0';
      source.dataset.focusKey = file.path + ':' + hunk.id + ':edit'; source.dataset.hunk = hunk.id;
      source.setAttribute('role', 'button'); source.setAttribute('aria-label', 'Edit proposed text for change ' + (hunk.index + 1));
      source.setAttribute('aria-disabled', String(Boolean(state.busy || awaitingDecision || !state.trusted)));
      source.title = 'Click, Enter, or F2 to edit this proposed deletion in place';
      source.addEventListener('click', () => { if (selectedCodeText() === null) openEditor(file, hunk, 0); });
      source.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === 'F2' || event.key === ' ') {
          event.preventDefault(); openEditor(file, hunk, 0);
        }
      });
      }
    }
    // A manually removed conflicting deletion has no text but still needs its Ignore control.
    if (!removed.length && !added.length && firstProposed) added.push((() => {
      const row = element('div', 'diff-row unified-row'); row.dataset.pair = 'code';
      row.dataset.rowKey = 'hunk:' + hunk.id + ':0'; row.dataset.hunkRow = hunk.id; row.append(firstProposed); return row;
    })());
    block.replaceChildren(...removed, ...added);
  }
  function unifiedClosedDocument(documentView) {
    for (const row of documentView.querySelectorAll('.diff-row')) {
      const original = row.children[0], proposed = row.children[1];
      if (!original || !proposed) continue;
      if (proposed.dataset.hunkId) { original.dataset.hunkId = proposed.dataset.hunkId; original.tabIndex = -1; }
      row.classList.add('unified-row'); row.replaceChildren(original);
    }
  }
  function renderDocument(file, busy) {
    const before = typeof file.before === 'string' ? file.before : '';
    const reusable = state.closed !== true && contextRowCache.path === file.path
      ? contextRowCache : null;
    const documentView = reusable?.documentView || element('div', 'paired-document');
    const rows = [];
    const output = {append: (...nodes) => rows.push(...nodes)};
    documentView.setAttribute('role', 'region');
    documentView.setAttribute('aria-label', 'Aligned original and proposed file');
    const hunks = [...file.hunks].sort((a, b) => a.start - b.start || a.index - b.index);
    const positionsFor = tagPositions(hunks);
    if (expandedNavigation.size) {
      const ids = new Set(hunks.map(hunk => hunk.id));
      for (const id of expandedNavigation) if (!ids.has(id)) expandedNavigation.delete(id);
    }
    documentView.classList.toggle('has-tags', hunks.some(hunk => visibleTags(hunk)?.length));
    // Cached handlers need only routing/permission fields, not an old full-source generation.
    const controlFile = {path: file.path, issue: file.issue};
    // Context rows have no editable controls or closures. Anchor their cache to
    // neighboring proposal IDs, not source offsets: Accept can shift every later
    // offset while leaving thousands of context lines unchanged. Exact text is
    // still checked before reuse, and line-number labels follow the current source.
    // Reuse a hunk only when all rendered values and control permissions match.
    const contextRows = state.closed === true ? null : new Map();
    const hunkRows = new Map();
    const reusableContextRows = contextRows && reusable ? reusable.rows : null;
    const cursor = { offset: 0, contextAnchor: 'start', left: 1, right: 1, contextRows, reusableContextRows };
    let projectedLeft = '';
    let projectedRight = '';
    const previews = queuedPreviews(file);
    for (let hunk of hunks) {
      const preview = previews.get(hunk.id);
      if (preview) hunk = {...hunk, ...preview};
      const unchanged = before.slice(cursor.offset, hunk.start);
      appendPairs(output, unchanged, unchanged, false, cursor);
      projectedLeft += unchanged;
      projectedRight += unchanged;
      const decision = decisionOf(hunk);
      // draftAfter includes logical blank rows even when an EOF insertion has
      // no trailing physical separator in displayAfter.
      const proposedRows = typeof hunk.draftAfter === 'string' && hunk.newLines > 0 ? hunk.draftAfter + '\n' : hunk.after;
      const physicalAfter = hunk.displayAfter === undefined ? hunk.after : '\n' + hunk.after;
      const leftText = decision === 'accepted' ? proposedRows : hunk.before;
      const rightText = decision === 'ignored' ? hunk.before : proposedRows;
      const activeEditor = editing && decision === 'pending' && editing.filePath === file.path && editing.hunkId === hunk.id;
      const positions = positionsFor(hunk);
      const signature = !activeEditor && !preview && !state.closed ? JSON.stringify([layout, cursor.left, cursor.right, state.trusted, Boolean(state.pdfReview?.available), positions,
        file.issue, Boolean(openMenu?.hunkId === hunk.id), {...hunk, start: undefined, end: undefined, contextBefore: undefined, contextAfter: undefined}]) : null;
      const cached = signature && reusable?.hunks?.get(hunk.id);
      if (cached && cached.signature === signature && !cached.block.classList.contains('hunk-editing')) {
        // Keep unrelated blocks in place while another proposal is edited.
        // Only idle controls are cached, so temporary locks can be reversed.
        for (const {node, disabled} of cached.buttons) node.disabled = busy || disabled;
        for (const {node, readOnly} of cached.inputs) {
          node.readOnly = busy || readOnly;
          node.tabIndex = node.readOnly ? -1 : 0;
        }
        if (busy !== cached.locked) {
          for (const node of cached.block.querySelectorAll('.editable-source')) {
            node.setAttribute('aria-disabled', String(busy || !state.trusted));
          }
          cached.locked = busy;
        }
        cursor.left += cached.leftLines; cursor.right += cached.rightLines;
        output.append(cached.block); hunkRows.set(hunk.id, cached);
        projectedLeft += decision === 'accepted' ? physicalAfter : hunk.before;
        projectedRight += decision === 'ignored' ? hunk.before : physicalAfter;
        cursor.offset = hunk.end; cursor.contextAnchor = hunk.id;
        continue;
      }
      const firstLeft = cursor.left, firstRight = cursor.right;
      const block = element('section', 'hunk hunk-' + decision);
      block.dataset.overviewHunk = hunk.id;
      block.dataset.removed = String(decision === 'ignored' || (decision === 'pending' && sourceLines(hunk.before).length > 0));
      block.dataset.added = String(decision === 'accepted' || (decision === 'pending' && sourceLines(hunk.after).length > 0));
      block.setAttribute('aria-label', 'Change ' + (hunk.index + 1) + ', ' + decision);
      if (hunk.conflict) {block.classList.add('hunk-conflict');block.tabIndex = -1;}
      const body = element('div', 'hunk-body');
      if (activeEditor) {
        block.classList.add('hunk-editing');
        body.append(renderEditorRow(leftText, cursor.left, cursor.right, hunk.inlineChanges));
        cursor.left += sourceLines(leftText).length; cursor.right += sourceLines(rightText).length;
      } else {
        appendPairs(body, leftText, rightText, decision === 'pending', cursor, {file: controlFile, hunk, decision, busy});
        if (layout === 'unified' && decision === 'pending') unifiedPendingBlock(body, controlFile, hunk);
      }
      if (body.childElementCount) {
        if (decision === 'pending') {
          addBlockCopy(body, hunk, true);
          addBlockCopy(body, hunk, false);
        }
        const gutter = element('div', 'action-gutter');
        if (positions?.length) gutter.append(tagStrip(hunk, positions));
        gutter.append(activeEditor ? editorActions() : hunkControls(controlFile, hunk, decision, busy));
        if (hunk.conflict) {
          const notice = element('p', 'hunk-conflict-message', hunk.conflict); notice.setAttribute('role', 'status');
          body.append(notice);
        }
        block.append(gutter, body);
        output.append(block);
      }
      if (signature && !busy && block.childElementCount) hunkRows.set(hunk.id, {signature, block, locked: false,
        leftLines: cursor.left - firstLeft, rightLines: cursor.right - firstRight,
        buttons: Array.from(block.querySelectorAll('button:not(.hunk-tag, .copy-block)'), node => ({node, disabled: node.disabled})),
        inputs: Array.from(block.querySelectorAll('textarea'), node => ({node, readOnly: node.readOnly}))});
      projectedLeft += decision === 'accepted' ? physicalAfter : hunk.before;
      projectedRight += decision === 'ignored' ? hunk.before : physicalAfter;
      cursor.offset = hunk.end;
      cursor.contextAnchor = hunk.id;
    }
    const tail = before.slice(cursor.offset);
    appendPairs(output, tail, tail, false, cursor);
    projectedLeft += tail;
    projectedRight += tail;
    const leftEnds = !projectedLeft || /[\r\n]$/.test(projectedLeft);
    const rightEnds = !projectedRight || /[\r\n]$/.test(projectedRight);
    const leftNeedsRow = cursor.left <= projectedLeft.replace(/\r\n|\r/g, '\n').split('\n').length;
    const rightNeedsRow = cursor.right <= projectedRight.replace(/\r\n|\r/g, '\n').split('\n').length;
    if (leftNeedsRow || rightNeedsRow) {
      const row = element('div', 'diff-row');
      row.dataset.pair = 'code';
      row.append(
        codeSide('left', leftNeedsRow ? 'context' : 'empty', leftNeedsRow ? cursor.left : null, ''),
        codeSide('right', rightNeedsRow ? 'context' : 'empty', rightNeedsRow ? cursor.right : null, '')
      );
      output.append(row);
    }
    if ((!leftEnds && projectedLeft) || (!rightEnds && projectedRight)) {
      const eof = element('div', 'diff-pair eof-row');
      eof.append(element('div', 'eof-side left', leftEnds ? '' : 'No newline at end of file'),
        element('div', 'eof-side right', rightEnds ? '' : 'No newline at end of file'));
      output.append(eof);
    }
    // Leave unchanged rows attached. Moving every row to a fresh container
    // forces Chromium to lay out the whole document even when its text is stable.
    const retained = new Set(rows);
    for (const child of Array.from(documentView.children)) if (!retained.has(child)) child.remove();
    let next = documentView.firstChild;
    for (const row of rows) {
      if (row === next) next = next.nextSibling;
      else documentView.insertBefore(row, next);
    }
    contextRowCache = {path: file.path, rows: contextRows || new Map(), hunks: hunkRows, documentView: contextRows ? documentView : null};
    if (state.closed === true && typeof file.currentText === 'string') {
      showClosedCurrent(documentView, file.currentText);
      if (layout === 'unified') unifiedClosedDocument(documentView);
    }
    if (layout === 'unified') {
      for (const note of documentView.querySelectorAll('.eof-row')) {
        const chosen = state.closed === true ? note.children[0] : Array.from(note.children).find(node => node.classList.contains('right') && node.textContent) || Array.from(note.children).find(node => node.textContent);
        if (chosen) { note.replaceChildren(chosen); note.classList.add('unified-row'); }
      }
    }
    return documentView;
  }

  const fallbackActions = [
    {id:'comment',label:'Keep original as comments'}
  ];
  function actionMenuAnchor() { return openMenu ? whyAnchor(openMenu.hunkId) : null; }
  function closeActionMenu(focusAnchor = false) {
    const anchor = actionMenuAnchor(); openMenu = null;
    root.querySelector('.review-action-menu')?.remove();
    if (anchor) { anchor.setAttribute('aria-expanded','false'); if (focusAnchor) anchor.focus({preventScroll:true}); }
    updateQuickPresentation();
    if (focusAnchor && quickReview && !editing && !openWhy) focusQuickSelection();
  }
  function focusMenuItem(last = false) {
    const items = Array.from(root.querySelectorAll('.review-action-menu [role="menuitem"]:not(:disabled)'));
    (last ? items.at(-1) : items[0])?.focus({preventScroll:true});
  }
  function toggleActionMenu(file, hunk) {
    if (openMenu?.hunkId === hunk.id) { closeActionMenu(true); return; }
    captureEditor(); closeExplanation(); closeActionMenu();
    const requestId = 'menu-' + Date.now() + '-' + (++menuSequence);
    const loadActions = decisionOf(hunk) === 'pending' && !hunk.conflict && !file.issue;
    openMenu = {filePath:file.path,hunkId:hunk.id,revision:state.revision,requestId,loading:loadActions,actions:hunk.reviewActions,error:hunk.conflict || file.issue};
    render(); focusMenuItem();
    if (loadActions && openMenu) {
      const draft = editing?.draft ?? hunk.draftAfter ?? hunk.after.replace(/\r\n|\r/g,'\n').replace(/\n$/,'');
      post({type:'reviewActions',filePath:file.path,hunkId:hunk.id,revision:state.revision,draft,editId:requestId});
    }
  }
  function transformDraft(file, hunk, action) {
    if (!state || state.busy || awaitingDecision || quickPending || !state.trusted || file.issue || hunk.conflict) return;
    closeActionMenu(); closeExplanation();
    if (!editing) openEditor(file,hunk,0);
    if (!editing || editing.saving || staleEditor()) return;
    captureEditor();
    const area = root.querySelector('.pending-editor textarea');
    editing.transformSnapshot = area ? editorSnapshot(area) : {value:editing.draft,selections:[{start:0,end:0,direction:'none'}]};
    editing.saving = true; editing.error = null;
    editing.editId = 'transform-' + Date.now() + '-' + (++editSequence);
    const message = {type:'transformDraft',filePath:editing.filePath,hunkId:editing.hunkId,
      revision:editing.revision,draft:editing.draft,action,editId:editing.editId};
    saveViewState(); render(); post(message);
  }
  function acceptThroughProblem(file, hunk) {
    if (!state?.trusted) return 'Trust this workspace before accepting changes.';
    if (!file || !hunk || decisionOf(hunk) !== 'pending') return 'Choose a pending change.';
    if (state.busy || awaitingDecision || quickPending || editing?.saving) return 'Wait for the current action to finish.';
    if (file.issue) return file.issue;
    if (editing && (staleEditor() || editing.filePath !== file.path || editing.hunkId !== hunk.id)) return 'Review the refreshed request before accepting.';
    const ordered = [...file.hunks].sort((a, b) => a.start - b.start || a.index - b.index);
    const at = ordered.findIndex(item => item.id === hunk.id);
    if (at < 0) return 'Choose a pending change.';
    if (ordered.slice(0, at + 1).some(item => decisionOf(item) === 'pending' && item.conflict)) return 'Resolve or ignore conflicting changes above or at this block first.';
    return '';
  }
  function acceptThrough(file, hunk) {
    if (!openMenu || openMenu.revision !== state?.revision || acceptThroughProblem(file, hunk)) return;
    if (editing) submitEditorDecision('acceptThrough');
    else decide({type:'acceptThrough', filePath:file.path, hunkId:hunk.id});
  }
  function renderDraftActions(menu, file, hunk) {
    for (const fallback of fallbackActions) {
      const item = openMenu.actions?.find(action => action.id === fallback.id) || {...fallback,enabled:false,reason:'This action is unavailable for this change.'};
      const reason = hunk.conflict || file.issue || (openMenu.loading ? 'Checking this draft…' : !state.trusted ? 'Trust this workspace to edit proposals.' : openMenu.error || item.reason);
      const enabled = !hunk.conflict && !file.issue && !openMenu.loading && !openMenu.error && item.enabled === true && state.trusted && !state.busy && !awaitingDecision;
      const control = button('', 'review-menu-item',()=>transformDraft(file,hunk,item.id),
        {disabled:!enabled,label:item.label || fallback.label,key:'menu:'+item.id,title:reason});
      control.dataset.reviewAction = item.id; control.setAttribute('role','menuitem');
      control.append(element('span','review-menu-label',item.label || fallback.label));
      if (!enabled && reason) control.append(element('span','review-menu-reason',reason));
      menu.append(control);
    }
  }
  function renderActionMenu(app, file) {
    if (!openMenu) return;
    const hunk = file?.hunks.find(item => item.id === openMenu.hunkId);
    const pending = hunk && decisionOf(hunk) === 'pending';
    const hasReason = hasExplanation(hunk);
    if (!hunk || (!pending && !hasReason) || openMenu.filePath !== file.path || openMenu.revision !== state.revision || !actionMenuAnchor()) { closeActionMenu(); return; }
    const menu = element('section','review-action-menu');
    menu.id = 'rr-actions'; menu.tabIndex = -1; menu.setAttribute('role','menu'); menu.setAttribute('aria-label','Change actions');
    if (pending) {
      const acceptanceIssue = acceptThroughProblem(file, hunk);
      const acceptEarlier = button('Accept all up to here', 'review-menu-item review-action-accept-through',
        () => acceptThrough(file, hunk), {disabled:Boolean(acceptanceIssue), key:'menu:acceptThrough',
          title:acceptanceIssue || 'Accept every pending change above and including this block', label:'Accept all up to here'});
      acceptEarlier.setAttribute('role', 'menuitem'); menu.append(acceptEarlier);
    }
    const why = button('Show change explanation','review-menu-item review-action-why',() => {
      const id = hunk.id; closeActionMenu(); openWhy = id; saveViewState(); render();
      root.querySelector('.why-popover')?.focus({preventScroll:true});
    },{disabled:!hasReason,label:'Show change explanation',key:'menu:why',title:hasReason?'Show the explanation for this change':'No explanation provided'});
    why.setAttribute('role','menuitem'); menu.append(why);
    if (pending) renderDraftActions(menu, file, hunk);
    const links = actionMenuAnchor().closest('.inline-actions');
    if (state.pdfReview && !links.querySelector('.review-pdf-link:not([hidden])')) {
      const jump = button('Go to .rr.pdf', 'review-menu-item review-action-pdf', () => {
        closeActionMenu(true); openReviewChange(file, hunk);
      }, {disabled: !state.pdfReview.available || state.busy || !!pdfGeneration, key:'menu:reviewPdf',
        title: state.pdfReview.available ? 'Open this change in the review PDF' : 'Generate a review PDF first'});
      jump.setAttribute('role', 'menuitem'); menu.append(jump);
    }
    menu.addEventListener('keydown',event=>{
      const items = Array.from(menu.querySelectorAll('[role="menuitem"]:not(:disabled)'));
      if (event.key === 'Escape') {event.preventDefault();event.stopPropagation();closeActionMenu(true);return;}
      if (event.key === 'Tab') {event.stopPropagation();closeActionMenu();return;}
      if (!['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return;
      event.preventDefault(); const index = items.indexOf(document.activeElement);
      const next = event.key==='Home'?0:event.key==='End'?items.length-1:(index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length;
      items[next]?.focus({preventScroll:true});
    });
    app.append(menu);
  }
  function positionActionMenu() {
    const anchor = actionMenuAnchor(), menu = root.querySelector('.review-action-menu'), scroll = root.querySelector('[data-scroll-area]');
    if (!anchor || !menu || !scroll) return;
    const rect = anchor.getBoundingClientRect(), visible = scroll.getBoundingClientRect();
    if (rect.bottom <= visible.top || rect.top >= visible.bottom) {closeActionMenu();return;}
    const width = Math.min(320,window.innerWidth-16);
    menu.style.width = width+'px'; menu.style.maxHeight = Math.max(60,window.innerHeight-16)+'px';
    menu.style.left = Math.max(8,Math.min(window.innerWidth-width-8,rect.right-width))+'px';
    const height = menu.offsetHeight, below = window.innerHeight-rect.bottom-8;
    menu.style.top = Math.max(8,Math.min(window.innerHeight-height-8,below>=height || rect.top<height+8?rect.bottom+5:rect.top-height-5))+'px';
  }

  function whyAnchor(id) {
    return Array.from(root.querySelectorAll('[data-why-id]')).find(node => node.dataset.whyId === id);
  }
  function closeExplanation(focusAnchor = false) {
    const previous = openWhy;
    openWhy = null;
    saveViewState();
    const popover = root.querySelector('.why-popover');
    if (popover) popover.remove();
    const anchor = previous ? whyAnchor(previous) : null;
    if (anchor) {
      anchor.setAttribute('aria-expanded', 'false');
      if (focusAnchor) anchor.focus({ preventScroll: true });
    }
    updateQuickPresentation();
    if (focusAnchor && quickReview && !editing && !openMenu) focusQuickSelection();
  }
  function renderExplanation(app, file) {
    if (!openWhy) return;
    const hunk = file?.hunks.find(item => item.id === openWhy);
    const anchor = whyAnchor(openWhy);
    if (!hasExplanation(hunk) || !anchor) {
      openWhy = null;
      saveViewState();
      return;
    }
    const popover = element('section', 'why-popover');
    popover.id = 'rr-explanation';
    popover.tabIndex = -1;
    popover.dataset.focusKey = 'explanation';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', 'Explanation for change ' + (hunk.index + 1));
    popover.setAttribute('aria-modal', 'false');
    const heading = element('div', 'why-popover-heading');
    heading.append(element('strong', '', 'Why'),
      button('', 'button button-ghost why-close', () => closeExplanation(true),
        { label: 'Close explanation', key: 'close:why', title: 'Close explanation (Escape)' }));
    popover.append(heading, element('p', 'explanation-copy', hunk.explanation));
    app.append(popover);
  }
  function positionExplanation() {
    if (!openWhy) return;
    const anchor = whyAnchor(openWhy);
    const popover = root.querySelector('.why-popover');
    const scroll = root.querySelector('[data-scroll-area]');
    if (!anchor || !popover || !scroll) return;
    const rect = anchor.getBoundingClientRect();
    const visible = scroll.getBoundingClientRect();
    if (rect.bottom <= visible.top || rect.top >= visible.bottom) {
      closeExplanation();
      return;
    }
    const width = Math.min(380, Math.max(190, window.innerWidth / 2 - 22));
    popover.style.width = width + 'px';
    popover.style.maxHeight = Math.min(260, Math.max(90, window.innerHeight - 24)) + 'px';
    popover.style.left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width)) + 'px';
    const height = popover.offsetHeight;
    const below = window.innerHeight - rect.bottom - 8;
    const top = below >= height || rect.top < height + 8
      ? Math.min(rect.bottom + 5, window.innerHeight - height - 8)
      : rect.top - height - 5;
    popover.style.top = Math.max(8, top) + 'px';
  }
  function closeReviewDialog() {
    if (!reviewDialog) return;
    const dialog = reviewDialog;
    reviewDialog = null;
    dialog.close();
    dialog.remove();
  }
  function openReviewDialog(dialog) {
    dialog.addEventListener('cancel', event => {event.preventDefault(); closeReviewDialog();});
    dialog.addEventListener('keydown', event => {
      if (event.key === 'Escape') {event.preventDefault(); closeReviewDialog();}
      if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
      event.stopPropagation();
    });
    reviewDialog = dialog;
    document.body.append(dialog);
    dialog.showModal();
  }

  function visibleTags(item) {
    return item.displayTags ?? item.tags;
  }

  // Include every occurrence in display order, even when a block is cached.
  function tagPositions(items) {
    const counts = new Map(), seen = new Map();
    for (const item of items) {
      for (const tag of visibleTags(item) || []) counts.set(tag, (counts.get(tag) || 0) + 1);
    }
    return item => visibleTags(item)?.map(tag => {
      const index = (seen.get(tag) || 0) + 1;
      seen.set(tag, index);
      return {tag, index, total: counts.get(tag)};
    });
  }

  function jumpToTag(chip, backwards) {
    const scroll = root.querySelector('[data-scroll-area]');
    if (!scroll || !scroll.contains(chip) || completion || reviewDialog) return;
    const matches = Array.from(scroll.querySelectorAll('[data-review-tag="' + CSS.escape(chip.dataset.reviewTag) + '"]'));
    const target = matches[(matches.indexOf(chip) + (backwards ? -1 : 1) + matches.length) % matches.length];
    const block = target.closest('.hunk,[data-notebook-group]');
    const top = block.getBoundingClientRect().top;
    const end = target.getBoundingClientRect().bottom;
    scroll.scrollTop += Math.max(top - Math.min(40, scroll.clientHeight / 4), end - scroll.clientHeight + 8) - scroll.getBoundingClientRect().top;
    target.focus({preventScroll:true});
    highlightChange(block);
    captureViewport(true); onComparisonScroll();
  }

  function highlightChange(block) {
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      block.animate([{outline: '2px solid var(--rr-focus)'}, {outline: '2px solid transparent'}], {duration: 850});
    }
  }

  function showTagMenu(event, chip) {
    event.preventDefault();
    event.stopPropagation();
    if (!chip.isConnected || !state || completion || reviewDialog) return;
    const file = state.files[0], tag = chip.dataset.reviewTag;
    closeActionMenu(); closeExplanation();
    if (quickReview) setQuickReview(false);
    tagMenu?.remove();
    const menu = element('section', 'review-action-menu tag-menu');
    menu.popover = 'auto';
    menu.tabIndex = -1;
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Tag ' + tag);
    const pending = file.hunks.filter(h => decisionOf(h) === 'pending');
    const matching = pending.filter(h => h.tags?.includes(tag));
    const count = matching.filter(h => !h.conflict).length;
    const issue = editing ? 'Finish editing to review a group.' :
      !count ? 'No available pending changes with this tag.' :
      pending.filter(h => !h.conflict).length < 2 ? 'A group requires two available pending changes.' :
      !canReviewGroup(file) ? 'Group review is currently unavailable.' : '';
    const select = button('Select all with this tag', 'review-menu-item', () => {
      if (tagMenu !== menu || !menu.matches(':popover-open')) return;
      menu.hidePopover();
      reviewGroup(file, tag);
    }, {disabled: Boolean(issue)});
    select.setAttribute('role', 'menuitem');
    const skipped = matching.length - count;
    select.append(element('span', 'review-menu-reason', issue || tag + ' · ' + count + ' pending' +
      (skipped ? ' · ' + skipped + ' blocked' : '')));
    menu.append(select);
    menu.addEventListener('toggle', () => {
      if (menu.matches(':popover-open')) return;
      menu.remove();
      if (tagMenu === menu) tagMenu = null;
    });
    menu.addEventListener('keydown', e => {
      if (e.key === 'Escape' || e.key === 'Tab') {
        e.stopPropagation(); e.preventDefault();
        menu.hidePopover(); chip.focus({preventScroll:true});
      }
    });
    tagMenu = menu;
    document.body.append(menu);
    menu.showPopover();
    const rect = chip.getBoundingClientRect();
    menu.style.left = Math.max(4, Math.min(event.clientX || rect.left, innerWidth - menu.offsetWidth - 4)) + 'px';
    menu.style.top = Math.max(4, Math.min(event.clientY || rect.bottom, innerHeight - menu.offsetHeight - 4)) + 'px';
    (issue ? menu : select).focus({preventScroll:true});
  }

  function tagStrip(hunk, positions, withGroup = true) {
    const strip = element('div', 'hunk-tags');
    for (const {tag, index, total} of positions) {
      const title = (total > 1 ? 'Click for next, Shift+click for previous.' : 'Only occurrence.') +
        (withGroup ? ' Right-click to select a group.' : '');
      const chip = button('', 'hunk-tag', event => jumpToTag(chip, event.shiftKey), {
        key: 'tag:' + hunk.id + ':' + tag, title: tag + ' · ' + title,
        label: tag + ', ' + index + ' of ' + total + '. ' + title
      });
      chip.dataset.reviewTag = tag;
      chip.dataset.tagKind = tag.replace(/-\d+$/, '');
      chip.append(element('span', 'tag-name', tag));
      if (total > 1) chip.append(element('span', 'tag-position', index + '/' + total));
      if (withGroup) {
        chip.setAttribute('aria-haspopup', 'menu');
        chip.setAttribute('aria-keyshortcuts', 'Shift+F10');
        chip.addEventListener('contextmenu', event => showTagMenu(event, chip));
        chip.addEventListener('keydown', event => {
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) showTagMenu(event, chip);
        });
      }
      strip.append(chip);
    }
    return strip;
  }

  function canReviewGroup(file) {
    return file && file === state?.files?.[0] && !file.notebook && !file.issue && state.trusted && !state.closed &&
      !reviewDialog && !editing && !draftWrite && !draftQueue.length && !state.busy && !awaitingDecision &&
      !quickPending && !pdfGeneration && !completion;
  }

  function reviewGroup(file, tag) {
    if (!canReviewGroup(file)) return;
    find.close(false); closeActionMenu(); closeExplanation();
    if (quickReview) setQuickReview(false);
    const pending = file.hunks.filter(h => decisionOf(h) === 'pending').sort((a,b) => a.start-b.start || a.index-b.index);
    const dialog = element('dialog', 'accept-scope-dialog group-review-dialog');
    const title = element('h2', '', 'Review a group');
    title.id = 'rr-group-title';
    dialog.setAttribute('aria-labelledby', title.id);
    const description = element('p', '', 'Select at least two pending changes to review together.');
    const filter = element('input', 'group-filter');
    filter.type = 'search'; filter.placeholder = 'Filter by line, text, tag or explanation';
    filter.setAttribute('aria-label', 'Filter pending changes');
    const list = element('div', 'group-list');
    const preview = element('div', 'group-preview');
    const actions = element('div', 'group-actions');
    const selected = new Set();
    const next = button('Preview group', 'button button-accept', showPreview, {key:'group:preview', disabled:true});
    function updateSelection() {
      next.disabled = selected.size < 2;
      next.textContent = selected.size ? 'Preview group (' + selected.size + ')' : 'Preview group';
    }
    const tagFilters = element('div', 'group-tag-filters');
    tagFilters.setAttribute('role', 'group');
    tagFilters.setAttribute('aria-label', 'Filter by tag');
    const activeTags = new Set();
    const tags = [...new Set(pending.flatMap(hunk => hunk.tags || []))];
    tags.sort(new Intl.Collator(undefined, {numeric:true}).compare);
    if (tags.length && pending.some(hunk => !hunk.tags?.length)) tags.push('');
    for (const name of tags) {
      const label = element('label', 'group-tag group-tag-filter');
      label.dataset.tagKind = name.replace(/-\d+$/, '');
      const checkbox = element('input');
      checkbox.type = 'checkbox'; checkbox.value = name;
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) activeTags.add(name); else activeTags.delete(name);
        applyFilter();
      });
      label.append(checkbox, element('span', '', name || 'Untagged'));
      tagFilters.append(label);
    }
    function groupHeading(hunk, label) {
      const heading = element('span', 'group-heading');
      heading.append(element('strong', '', label));
      for (const name of hunk.tags || []) {
        const badge = element('span', 'group-tag', name);
        badge.dataset.tagKind = name.replace(/-\d+$/, '');
        heading.append(badge);
      }
      return heading;
    }
    const rows = pending.map(hunk => {
      const row = element('label', 'group-option');
      const checkbox = element('input');
      checkbox.type = 'checkbox'; checkbox.value = hunk.id;
      checkbox.disabled = Boolean(hunk.conflict);
      if (tag && !checkbox.disabled && hunk.tags?.includes(tag)) {
        checkbox.checked = true;
        selected.add(hunk.id);
      }
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selected.add(hunk.id); else selected.delete(hunk.id);
        updateSelection();
      });
      const label = 'Line ' + hunk.oldStart + ' · ' + (hunk.operation || (!hunk.before ? 'insert' : !hunk.after ? 'delete' : 'replace'));
      const text = element('span', 'group-description');
      text.append(groupHeading(hunk, label));
      if (hunk.conflict || hunk.explanation) text.append(element('span', '', hunk.conflict || hunk.explanation));
      for (const [kind,value] of [['removed',hunk.before],['added',hunk.after]]) {
        if (value) text.append(element('code', 'group-' + kind, value.trim() || '(blank line)'));
      }
      row.append(checkbox, text);
      list.append(row);
      return {row, names:hunk.tags?.length ? hunk.tags : ['']};
    });
    const empty = element('p', '', 'No matching changes.');
    empty.hidden = true; list.append(empty);
    function applyFilter() {
      const query = filter.value.trim().toLowerCase();
      for (const {row, names} of rows) {
        row.hidden = (activeTags.size > 0 && !names.some(name => activeTags.has(name))) ||
          (query !== '' && !row.textContent.toLowerCase().includes(query));
      }
      empty.hidden = rows.some(({row}) => !row.hidden);
    }
    filter.addEventListener('input', applyFilter);
    function choose() {
      title.textContent = tag ? 'Review a group · ' + tag : 'Review a group';
      description.textContent = 'Select at least two pending changes to review together.';
      filter.hidden = list.hidden = false;
      tagFilters.hidden = !tags.length;
      preview.hidden = true; preview.replaceChildren();
      actions.replaceChildren(button('Cancel', 'button button-ghost', closeReviewDialog), next);
    }
    function showPreview() {
      if (reviewDialog !== dialog || selected.size < 2) return;
      const chosen = pending.filter(hunk => selected.has(hunk.id));
      title.textContent = 'Review ' + chosen.length + ' changes together';
      description.textContent = 'Accept applies only these changes. Ignore keeps the current text.';
      filter.hidden = tagFilters.hidden = list.hidden = true;
      preview.hidden = false;
      // The verified projection already includes prior decisions and saved edits.
      // An EOF insertion may own a line break omitted from the displayed proposal.
      const result = [];
      let cursor = 0;
      for (const hunk of chosen) {
        result.push(file.before.slice(cursor,hunk.start), hunk.applyAfter ?? hunk.after);
        cursor = hunk.end;
        const section = element('section', 'group-change');
        section.append(groupHeading(hunk, 'Line ' + hunk.oldStart));
        if (hunk.before) section.append(element('pre', 'group-removed', hunk.before));
        if (hunk.after) section.append(element('pre', 'group-added', hunk.after));
        preview.append(section);
      }
      result.push(file.before.slice(cursor));
      const full = element('details', 'group-result');
      full.append(element('summary', '', 'Full text after acceptance'), element('pre', '', result.join('')));
      preview.prepend(full); preview.scrollTop = 0;
      const submit = decision => {
        if (reviewDialog !== dialog || !dialog.open || !full.isConnected || file !== state.files?.[0]) return;
        closeReviewDialog();
        decide({type:'decideGroup', filePath:file.path, decision, hunkIds:chosen.map(h => h.id)});
      };
      const back = button('Back', 'button button-ghost', () => {choose();next.focus();}, {key:'group:back'});
      actions.replaceChildren(back,
        button('Ignore group', 'button button-secondary', () => submit('ignored'), {key:'group:ignore'}),
        button('Accept group', 'button button-accept', () => submit('accepted'), {key:'group:accept'}));
      back.focus();
    }
    dialog.append(title, description, filter, tagFilters, list, preview, actions);
    updateSelection(); choose(); openReviewDialog(dialog);
    if (tag) list.querySelector(':checked')?.scrollIntoView({block:'nearest'});
  }
  function acceptAll(file, totals) {
    if (reviewDialog || file !== state.files?.[0] || !state.trusted || !totals.pending || completion) return;
    const action = {type: 'decideFile', filePath: file.path, decision: 'accepted'};
    if (!totals.ignored || state.acceptAllScope === 'pending') return decide(action);
    if (state.acceptAllScope === 'includeIgnored') return decide({...action, includeIgnored: true});

    // The native modal keeps keyboard and pointer input out of the diff.
    // Any new review snapshot dismisses it before its choice can be reused.
    find.close(false);
    const dialog = element('dialog', 'accept-scope-dialog');
    dialog.setAttribute('aria-labelledby', 'rr-scope-title');
    dialog.setAttribute('aria-describedby', 'rr-scope-description');
    const title = element('h2', '', 'Include ignored changes?');
    title.id = 'rr-scope-title';
    const description = element('p', '', totals.pending + (totals.pending === 1 ? ' change is' : ' changes are') +
      ' pending. You previously ignored ' + totals.ignored + (totals.ignored === 1 ? ' change.' : ' changes.'));
    description.id = 'rr-scope-description';
    const remember = element('label', 'completion-remember');
    const checkbox = element('input');
    checkbox.type = 'checkbox';
    remember.append(checkbox, element('span', '', "Don't ask again"));
    remember.title = 'Remember this choice for future requests. Change Accept All Scope in Settings to ask again.';
    const choose = includeIgnored => {
      if (dialog !== reviewDialog || !dialog.open) return;
      closeReviewDialog();
      if (file !== state.files?.[0] || !state.trusted) return;
      decide({...action, ...(includeIgnored ? {includeIgnored: true} : {}), ...(checkbox.checked ? {rememberScope: true} : {})});
    };
    const actions = element('div', 'accept-scope-actions');
    const pending = button('Accept pending only', 'button button-accept', () => choose(false), {key:'scope:pending'});
    pending.autofocus = true;
    actions.append(button('Cancel', 'button button-ghost', closeReviewDialog, {key:'scope:cancel'}),
      button('Include ignored', 'button button-secondary', () => choose(true), {key:'scope:include'}), pending);
    dialog.append(title, description, remember, actions);
    openReviewDialog(dialog);
  }
  function resolveCompletion(deleteRequest, rememberChoice = completion?.rememberChoice === true) {
    if (!completion || completion.resolving || quickPending?.decision === 'pending') return;
    if (deleteRequest && (!state || state.busy || state.revision !== completion.revision)) return;
    const message = {type: 'resolveCompletion', completionId: completion.completionId, revision: completion.revision,
      deleteRequest, rememberChoice};
    if (deleteRequest && completion.pdfName && completion.deletePdf) message.deletePdf = true;
    completion.resolving = true; completion.error = null;
    render(); post(message);
  }
  function renderCompletion(app) {
    if (!completion) return;
    const overlay = element('div', 'completion-overlay');
    const dialog = element('section', 'completion-dialog');
    dialog.tabIndex = -1;
    dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'rr-completion-title');
    const heading = element('div', 'completion-heading');
    const title = element('h2', '', 'Delete this .rr file?'); title.id = 'rr-completion-title';
    heading.append(title, button('', 'button button-ghost why-close', () => resolveCompletion(false, false),
      {key: 'completion:close', disabled: completion.resolving, label: 'Keep this request and close', title: 'Keep this request (Escape)'}));
    dialog.append(heading, element('p', 'completion-request-name', completion.requestName));
    const stale = !state || state.revision !== completion.revision;
    const error = stale ? 'The request changed. Keep it and review its current contents before deleting.' : completion.error;
    if (error) { const notice = element('p', 'completion-error', error); notice.setAttribute('role', 'alert'); dialog.append(notice); }
    if (completion.pdfName) {
      const choice = completion;
      const pdfLabel = element('label', 'completion-delete-pdf');
      const pdf = element('input');
      pdf.type = 'checkbox'; pdf.checked = choice.deletePdf;
      pdf.disabled = choice.resolving || stale || state.busy; pdf.dataset.focusKey = 'completion:pdf';
      pdf.addEventListener('change', () => { choice.deletePdf = pdf.checked; });
      const text = element('span', '', 'Also delete ');
      text.append(element('bdi', '', choice.pdfName));
      pdfLabel.append(pdf, text);
      dialog.append(pdfLabel);
    }
    const footer = element('div', 'completion-footer');
    const label = element('label', 'completion-remember');
    const checkbox = element('input'); checkbox.type = 'checkbox'; checkbox.checked = completion.rememberChoice === true;
    checkbox.disabled = completion.resolving; checkbox.dataset.focusKey = 'completion:remember';
    checkbox.addEventListener('change', () => { completion.rememberChoice = checkbox.checked; });
    label.append(checkbox, element('span', '', completion.pdfName
      ? 'Remember only my .rr choice' : 'Remember my choice and don’t ask again'));
    const actions = element('div', 'completion-actions');
    actions.append(button('Yes', 'button button-accept', () => resolveCompletion(true),
      {key: 'completion:yes', disabled: completion.resolving || stale || state.busy}),
      button('No', 'button button-secondary', () => resolveCompletion(false),
        {key: 'completion:no', disabled: completion.resolving}));
    footer.append(label, actions); dialog.append(footer); overlay.append(dialog); app.append(overlay);
    dialog.addEventListener('keydown', event => {
      if (event.key !== 'Tab') return;
      const targets = Array.from(dialog.querySelectorAll('button:not(:disabled), input:not(:disabled)'));
      if (!targets.length) { event.preventDefault(); return; }
      const first = targets[0], last = targets[targets.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    });
  }
  function lockReviewControls() {
    closeReviewDialog();
    const active = document.activeElement;
    if (!editing?.saving && active?.matches('.inline-actions button,.file-actions button,.clean-request,.rr-notebook-actions button')) {
      decisionFocus = {key: active.dataset.focusKey, hunk: active.dataset.hunk,
        notebookGroup: active.closest('[data-notebook-group],[data-notebook-linked-group]')?.dataset.notebookGroup || active.closest('[data-notebook-linked-group]')?.dataset.notebookLinkedGroup,
        notebookCell: active.closest('[data-notebook-cell]')?.dataset.notebookCell,
        notebookAction: active.closest('[data-notebook-source-action]')?.dataset.notebookSourceAction};
    }
    // PDF progress is a live status; do not defer its announcements behind a busy ancestor.
    root.querySelector('.review-app')?.setAttribute('aria-busy', String(!pdfGeneration));
    for (const control of root.querySelectorAll('.inline-actions button:not(.navigation-toggle),.file-actions button,.review-tools button,.group-open,.group-undo,.original-refresh-button,.pdf-review-controls button:not(.pdf-review-cancel),.rr-notebook-actions button')) control.disabled = true;
    for (const input of root.querySelectorAll('.pending-editor-textarea')) {
      if (!draftWrite || editing?.saving || input.dataset.hunk !== editing?.hunkId) input.readOnly = true;
    }
    closeExplanation();
    if (quickPending) {active?.blur(); updateQuickPresentation();}
  }
  function canMeasure(scroll) {
    return scroll && !previewSuspended && !document.hidden && scroll.clientWidth > 0 && scroll.clientHeight > 0;
  }
  function captureViewport(navigation = false) {
    const scroll = root.querySelector('[data-scroll-area]');
    if (!canMeasure(scroll) || layoutDeferred || (layoutRecovery && !navigation) || !viewRows.length) return;
    if (measuredLayout && (measuredLayout.scroll !== scroll || measuredLayout.width !== scroll.clientWidth || measuredLayout.height !== scroll.clientHeight)) {
      // Layout has changed but its observer may not have fired yet. Do not save
      // an anchor from temporarily rewrapped rows over the last readable one.
      layoutDeferred = true;
      return;
    }
    const top = scroll.getBoundingClientRect().top;
    // A wrapped row can shrink entirely above the viewport after a layout
    // switch. The resulting scroll event must not promote the next row to
    // the anchor. Release it as soon as the user scrolls or the row moves.
    if (!navigation && restoredAnchor?.isConnected && viewport.top === scroll.scrollTop &&
        Math.abs(restoredAnchor.getBoundingClientRect().top - top - viewport.offset) < 1) return;
    restoredAnchor = null;
    let lo = 0, hi = viewRows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (viewRows[mid].getBoundingClientRect().bottom <= top) lo = mid + 1;
      else hi = mid;
    }
    const anchor = viewRows[lo];
    viewport = {top: scroll.scrollTop, key: anchor?.dataset.rowKey,
      offset: anchor ? anchor.getBoundingClientRect().top - top : 0};
  }
  function restoreViewport() {
    const scroll = root.querySelector('[data-scroll-area]');
    if (!canMeasure(scroll)) return;
    const anchor = viewport.key && (viewRows.find(row => row.dataset.rowKey === viewport.key)
      || viewRows.find(row => row.dataset.rowKey === viewport.key.replace(/:after$/, '')));
    scroll.scrollTop = anchor
      ? scroll.scrollTop + anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top - viewport.offset
      : viewport.top;
    restoredAnchor = anchor;
    if (anchor) viewport = {...viewport, top: scroll.scrollTop};
    updateOverviewThumb();
  }
  function revealFirstChange() {
    if (!firstChangeNavigationPending || !state || state.busy || awaitingDecision || quickPending || openingDecision ||
        editing?.saving || completion) return;
    const scroll = root.querySelector('[data-scroll-area]');
    if (!canMeasure(scroll)) return;
    const target = requestedHunkId;
    requestedHunkId = undefined;
    firstChangeNavigationPending = false;
    const block = target === undefined
      ? scroll.querySelector('.hunk-pending,[data-notebook-group][data-notebook-pending="true"]')
      : scroll.querySelector('[data-overview-hunk="' + CSS.escape(target) + '"]');
    if (target !== undefined) {
      if (!block) {
        const notice = banner('This PDF change is no longer in the request. Rebuild the review PDF to refresh the links.');
        scroll.closest('.comparison-body')?.before(notice);
        return;
      }
      highlightChange(block);
    }
    const row = block?.querySelector('.diff-row') || block;
    scroll.scrollTop = row
      ? scroll.scrollTop + row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 8
      : 0;
    const focused = document.activeElement;
    const focusedBlock = focused?.closest?.('.hunk,[data-notebook-group]');
    if (focusedBlock && scroll.contains(focused)) {
      const focusedRect = focused.getBoundingClientRect(), visible = scroll.getBoundingClientRect();
      if (focusedBlock !== block || focusedRect.bottom <= visible.top || focusedRect.top >= visible.bottom) {
        // Keep unsaved drafts, but never leave an old, hidden approval target armed.
        scroll.tabIndex = -1;
        scroll.focus({preventScroll: true});
        decisionFocus = null;
      }
    }
    openingChange = block ? {hunkId: block.dataset.overviewHunk, top: scroll.scrollTop} : null;
    if (quickReview) {
      const item = quickCandidates().find(candidate => candidate.hunkId === block?.dataset.overviewHunk);
      quickSelection = item ? {...item, decision: 'accepted'} : null;
      quickFocusRequested = Boolean(item);
      quickScrollRequested = false;
    }
    captureViewport(true);
    updateOverviewThumb();
  }
  function onComparisonScroll() {
    updateOverviewThumb(); positionExplanation(); positionActionMenu();
    if (!scrollFrame) scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0; captureViewport(); saveViewState();
    });
  }
  function updateOverviewThumb() {
    if (!overview) return;
    const {scroll, rail, thumb} = overview;
    if (!canMeasure(scroll) || !rail.clientHeight) return;
    const max = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
    const height = rail.clientHeight;
    const thumbHeight = Math.min(height, Math.max(24, height * scroll.clientHeight / Math.max(1, scroll.scrollHeight)));
    overview.travel = Math.max(0, height - thumbHeight);
    overview.max = max;
    thumb.hidden = max === 0;
    thumb.style.height = thumbHeight + 'px';
    thumb.style.transform = 'translateY(' + (max ? scroll.scrollTop / max * overview.travel : 0) + 'px)';
    rail.setAttribute('aria-valuemax', String(Math.round(max)));
    rail.setAttribute('aria-valuenow', String(Math.round(scroll.scrollTop)));
  }
  function refreshOverview() {
    if (!overview || !overview.rail.isConnected) return;
    const {scroll, rail, bands} = overview;
    if (!canMeasure(scroll)) return;
    updateNavigationRows(scroll);
    const origin = scroll.getBoundingClientRect().top - scroll.scrollTop;
    // Snap to whole viewport pixels even when the header has a fractional
    // height. Otherwise a thin band's center may hit the following marker.
    const track = rail.getBoundingClientRect();
    const inset = Math.ceil(track.top) - track.top;
    const height = Math.max(0, Math.floor(track.bottom) - Math.ceil(track.top));
    const scale = height / Math.max(1, scroll.scrollHeight);
    // Reserve one vertical slot per change, never one per color. Pending
    // replacements share a slot. A decision always owns its full width.
    const preferred = 3;
    const minimum = Math.min(1, height / Math.max(1, bands.length));
    // Work back from EOF. Allow a small offset to avoid collisions, but
    // compress dense runs before pushing an entire section down the track.
    let limit = height;
    for (let i = bands.length - 1; i >= 0; i--) {
      const band = bands[i];
      const rect = band.block.getBoundingClientRect();
      band.top = Math.round((rect.top - origin) * scale);
      band.bottom = Math.round((rect.bottom - origin) * scale);
      // Two pixels keep a center click clear of the next band. Use a
      // single pixel only when the run is too dense to fit near its rows.
      const gap = limit - band.top >= 2 - preferred ? 2 : minimum;
      limit = Math.max(i * minimum, Math.min(limit - gap, band.top + preferred, height - preferred));
      band.latest = limit;
    }
    let cursor = 0;
    for (const band of bands) {
      band.top = Math.min(band.latest, Math.max(band.top, cursor));
      cursor = band.top + preferred;
    }
    // Batch writes after all measurements. Clamp tall blocks at their neighbor
    // so dense runs and changes at EOF remain independently clickable.
    for (const [index, band] of bands.entries()) {
      const bottom = Math.min(bands[index + 1]?.top ?? height, Math.max(band.bottom, band.top + preferred));
      for (const node of band.nodes) {
        node.style.top = (inset + band.top) + 'px';
        node.style.height = (bottom - band.top) + 'px';
      }
    }
    updateOverviewThumb();
  }
  function renderOverview(app) {
    const scroll = app.querySelector('[data-scroll-area]');
    if (!scroll) return;
    scroll.id = 'rr-comparison-scroll';
    const rail = element('div', 'change-scrollbar');
    rail.tabIndex = completion ? -1 : 0; rail.dataset.focusKey = 'pane:scrollbar';
    rail.setAttribute('role', 'scrollbar'); rail.setAttribute('aria-orientation', 'vertical');
    rail.setAttribute('aria-controls', scroll.id); rail.setAttribute('aria-valuemin', '0');
    rail.setAttribute('aria-label', 'Scroll comparison; red and green markers locate changes and review decisions');
    rail.title = 'Click a marker to jump to its change. Accepted changes are green and ignored changes are red.';
    const thumb = element('div', 'change-scrollbar-thumb');
    rail.append(thumb);
    const bands = [];
    for (const block of scroll.querySelectorAll('[data-overview-hunk]')) {
      const nodes = [];
      for (const kind of ['removed', 'added']) {
        if (block.dataset[kind] !== 'true') continue;
        const node = element('div', 'change-scrollbar-marker ' + kind);
        node.classList.toggle('resolved', block.matches('.hunk-accepted, .hunk-ignored'));
        node.dataset.overviewTarget = block.dataset.overviewHunk;
        node.title = block.getAttribute('aria-label');
        node.addEventListener('pointerdown', event => {
          if (completion || event.button !== 0) return;
          event.preventDefault(); event.stopPropagation();
          const draftFocus = document.activeElement?.matches('.pending-editor textarea') ? document.activeElement : null;
          scroll.scrollTop += block.getBoundingClientRect().top - scroll.getBoundingClientRect().top - Math.min(40, scroll.clientHeight / 4);
          (draftFocus || rail).focus({preventScroll: true}); onComparisonScroll();
        });
        nodes.push(node);
        rail.append(node);
      }
      if (nodes.length) bands.push({block, nodes});
    }
    overview = {scroll, rail, thumb, bands, max: 0, travel: 0};
    let drag = null;
    rail.addEventListener('pointerdown', event => {
      if (completion || !event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      const draftFocus = document.activeElement?.matches('.pending-editor textarea') ? document.activeElement : null;
      rail.focus({preventScroll: true});
      if (event.target !== thumb) {
        const position = event.clientY - rail.getBoundingClientRect().top - thumb.clientHeight / 2;
        scroll.scrollTop = overview.travel ? position / overview.travel * overview.max : 0;
        updateOverviewThumb();
      }
      drag = {id: event.pointerId, y: event.clientY, top: scroll.scrollTop, draftFocus};
      rail.setPointerCapture(event.pointerId);
    });
    rail.addEventListener('pointermove', event => {
      if (!drag || drag.id !== event.pointerId || !overview.travel) return;
      scroll.scrollTop = drag.top + (event.clientY - drag.y) / overview.travel * overview.max;
      updateOverviewThumb();
    });
    const endDrag = event => {
      if (!drag || drag.id !== event.pointerId) return;
      const draftFocus = drag.draftFocus;
      drag = null;
      if (draftFocus?.isConnected) draftFocus.focus({preventScroll: true});
      if (rail.hasPointerCapture(event.pointerId)) rail.releasePointerCapture(event.pointerId);
      captureViewport(); saveViewState();
    };
    rail.addEventListener('pointerup', endDrag); rail.addEventListener('pointercancel', endDrag);
    rail.addEventListener('lostpointercapture', () => { drag = null; });
    rail.addEventListener('wheel', event => {
      if (completion) return;
      event.preventDefault();
      scroll.scrollTop += event.deltaY * (event.deltaMode === 1 ? 22 : event.deltaMode === 2 ? scroll.clientHeight : 1);
    }, {passive: false});
    rail.addEventListener('keydown', event => {
      if (completion) return;
      let next = scroll.scrollTop;
      if (event.key === 'ArrowUp') next -= 22;
      else if (event.key === 'ArrowDown') next += 22;
      else if (event.key === 'PageUp') next -= scroll.clientHeight * .9;
      else if (event.key === 'PageDown') next += scroll.clientHeight * .9;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = scroll.scrollHeight;
      else return;
      event.preventDefault(); scroll.scrollTop = next; onComparisonScroll();
    });
    scroll.parentElement.append(rail);
  }
  function splitMetrics() {
    const comparison = root.querySelector('[data-scroll-area]');
    const app = root.querySelector('.review-app');
    if (!comparison || !app) return null;
    // The splitter divides the two text panes, excluding the shared controls.
    const css = getComputedStyle(comparison.querySelector('.paired-document') || app);
    const rail = (parseFloat(css.getPropertyValue('--rr-controls-width')) || 0)
      + (parseFloat(css.getPropertyValue('--rr-tags-width')) || 0);
    const available = comparison.clientWidth - rail;
    if (available <= 0) return null;
    const gutter = parseFloat(css.getPropertyValue('--rr-gutter')) || 66;
    const summary = root.querySelector('.summary');
    let summaryWidth = 0;
    if (summary) {
      const style = getComputedStyle(summary);
      const badges = Array.from(summary.children);
      summaryWidth = badges.reduce((sum, node) => sum + node.getBoundingClientRect().width, 0)
        + (parseFloat(style.columnGap) || 0) * Math.max(0, badges.length - 1)
        + (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    }
    const originalBanner = root.querySelector('.pane-banner.left');
    const originalStyle = originalBanner ? getComputedStyle(originalBanner) : null;
    const originalPadding = originalStyle ? (parseFloat(originalStyle.paddingLeft) || 0) + (parseFloat(originalStyle.paddingRight) || 0) : 28;
    const copyWidth = parseFloat(css.getPropertyValue('--rr-copy-width')) || 0;
    let minimumLeft = Math.max(gutter + 80 + copyWidth + 15, summaryWidth + originalPadding - rail);
    let minimumRight = gutter + 80 + copyWidth + 8;
    // Preserve a single toolbar row where space permits. The compact header
    // wraps independently on tiny screens, without squeezing the source out.
    if (available >= 468) minimumRight = Math.max(234, minimumRight);
    // Tiny windows cannot satisfy both ideals. Retain both panes proportionally.
    if (minimumLeft + minimumRight > available) {
      const scale = available / (minimumLeft + minimumRight);
      minimumLeft *= scale; minimumRight *= scale;
    }
    return { app, available, rail, gutter, min: minimumLeft / available, max: 1 - minimumRight / available };
  }
  function applySplit() {
    if (state?.files?.[0]?.notebook) {
      // Notebook cards own their column layout; text gutter measurements do not apply.
      root.style.setProperty('--rr-left-width', '50%');
      window.rrNotebook?.layout?.(root.querySelector('.rr-notebook'));
      return;
    }
    if (layout === 'unified') {
      sizeEditor(false); positionExplanation(); positionActionMenu(); refreshOverview();
      return;
    }
    const metrics = splitMetrics();
    if (!metrics) return;
    const ratio = Math.max(metrics.min, Math.min(metrics.max, splitRatio));
    const left = metrics.available * ratio;
    root.style.setProperty('--rr-left-width', (metrics.rail + left) + 'px');
    root.style.setProperty('--rr-divider-left', (metrics.rail + left) + 'px');
    root.style.setProperty('--rr-pane-width', left + 'px');
    // Both code surfaces wrap at exactly the same width, even after resizing.
    const leftCode = left - metrics.gutter - 15;
    const rightCode = metrics.available - left - metrics.gutter - 8;
    root.style.setProperty('--rr-code-width', Math.max(0, Math.min(leftCode, rightCode)) + 'px');
    const separator = root.querySelector('.pane-splitter');
    if (separator) {
      separator.setAttribute('aria-valuemin', String(Math.round(metrics.min * 100)));
      separator.setAttribute('aria-valuemax', String(Math.round(metrics.max * 100)));
      separator.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
      separator.setAttribute('aria-valuetext', 'Original ' + Math.round(ratio * 100) + '%, Revision ' + Math.round((1 - ratio) * 100) + '%');
    }
    sizeEditor(false); positionExplanation(); positionActionMenu(); refreshOverview();
  }
  function setSplitRatio(value, persist = true) {
    const metrics = splitMetrics();
    if (!metrics || !Number.isFinite(value)) return;
    if (persist) captureEditor();
    splitRatio = Math.max(metrics.min, Math.min(metrics.max, value));
    applySplit(); if (persist) saveViewState();
  }
  function endSplitDrag(cancelled = false, restoreFocus = true) {
    const drag = splitDrag;
    if (!drag) return;
    splitDrag = null;
    drag.app.classList.remove('resizing-panes');
    if (drag.node.hasPointerCapture?.(drag.pointerId)) drag.node.releasePointerCapture(drag.pointerId);
    if (cancelled) { splitRatio = drag.initialRatio; applySplit(); }
    saveViewState();
    if (restoreFocus && drag.previousFocus?.isConnected) {
      drag.previousFocus.focus({preventScroll: true});
    }
  }
  function renderSplitter(app) {
    const separator = element('div', 'pane-splitter');
    separator.tabIndex = completion ? -1 : 0; separator.dataset.focusKey = 'pane:splitter';
    separator.setAttribute('role', 'separator'); separator.setAttribute('aria-orientation', 'vertical');
    separator.setAttribute('aria-label', 'Resize original and revision panes');
    separator.setAttribute('aria-disabled', String(Boolean(completion)));
    separator.title = 'Drag to resize panes. Arrow keys adjust; double-click resets.';
    separator.addEventListener('pointerdown', event => {
      if (completion || !event.isPrimary || event.button !== 0) return;
      event.preventDefault(); captureEditor();
      const previousFocus = document.activeElement;
      separator.focus({preventScroll: true});
      splitDrag = {pointerId: event.pointerId, node: separator, app, initialRatio: splitRatio,
        previousFocus: previousFocus?.matches('.pending-editor textarea') ? previousFocus : separator};
      separator.setPointerCapture(event.pointerId);
      app.classList.add('resizing-panes');
    });
    separator.addEventListener('pointermove', event => {
      if (!splitDrag || splitDrag.pointerId !== event.pointerId) return;
      const metrics = splitMetrics();
      if (metrics) setSplitRatio((event.clientX - metrics.app.getBoundingClientRect().left - metrics.rail) / metrics.available, false);
    });
    separator.addEventListener('pointerup', event => {
      if (splitDrag?.pointerId === event.pointerId) endSplitDrag();
    });
    separator.addEventListener('pointercancel', event => {
      if (splitDrag?.pointerId === event.pointerId) endSplitDrag(true);
    });
    separator.addEventListener('lostpointercapture', event => {
      if (splitDrag?.pointerId === event.pointerId) endSplitDrag(false, false);
    });
    separator.addEventListener('dblclick', event => {
      if (completion) return;
      event.preventDefault(); setSplitRatio(0.5);
    });
    separator.addEventListener('keydown', event => {
      if (completion) return;
      const metrics = splitMetrics(); if (!metrics) return;
      const current = Math.max(metrics.min, Math.min(metrics.max, splitRatio));
      const step = event.shiftKey ? 0.1 : 0.02;
      let next;
      if (event.key === 'ArrowLeft') next = current - step;
      else if (event.key === 'ArrowRight') next = current + step;
      else if (event.key === 'Home') next = metrics.min;
      else if (event.key === 'End') next = metrics.max;
      else if (event.key === 'Enter') next = 0.5;
      else return;
      event.preventDefault(); setSplitRatio(next);
    });
    app.append(separator);
  }
  function updateLayout() {
    const scroll = root.querySelector('[data-scroll-area]');
    if (!canMeasure(scroll)) {
      layoutDeferred = true;
      return;
    }
    if (measuredLayout && (measuredLayout.scroll !== scroll || measuredLayout.width !== scroll.clientWidth || measuredLayout.height !== scroll.clientHeight)) layoutDeferred = true;
    const documentView = root.querySelector('.paired-document');
    if (documentView) {
      const style = getComputedStyle(documentView);
      const key = [style.fontFamily, style.fontSize, style.fontWeight, style.fontStyle, style.lineHeight].join('|');
      if (key !== fontMetricKey) {
        const probe = element('span', 'inline-metric-probe', 'M');
        documentView.append(probe);
        const fontHeight = probe.getBoundingClientRect().height;
        probe.remove();
        root.style.setProperty('--rr-inline-padding', Math.max(0, (parseFloat(style.lineHeight) - fontHeight) / 2) + 'px');
        fontMetricKey = key;
      }
    }
    applySplit();
    measuredLayout = {scroll, width: scroll.clientWidth, height: scroll.clientHeight};
    if (layoutDeferred) {
      layoutDeferred = false;
      restoreViewport();
      revealFirstChange();
    }
  }
  function cancelLayoutRecovery() {
    if (!layoutRecovery) return;
    clearTimeout(layoutRecovery.timer);
    cancelAnimationFrame(layoutRecovery.frame);
    layoutRecovery = null;
  }
  function suspendLayout() {
    if (previewSuspended) return;
    captureEditor(); captureViewport(); saveViewState();
    cancelLayoutRecovery();
    previewSuspended = true;
    layoutDeferred = true;
  }
  function recoverLayout() {
    cancelLayoutRecovery();
    previewSuspended = false;
    layoutDeferred = true;
    const recovery = layoutRecovery = {timer: 0, frame: 0, step: 0};
    // A retained iframe can receive visibility/focus before its actual size.
    // ResizeObserver is not guaranteed to notify again after it resumes. Retry
    // for a bounded interval, retaining the last readable row, not temporary geometry.
    const delays = [0, 40, 80, 160, 320, 640];
    const schedule = () => {
      recovery.timer = setTimeout(() => {
        if (layoutRecovery !== recovery) return;
        recovery.frame = requestAnimationFrame(() => {
          if (layoutRecovery !== recovery) return;
          updateLayout();
          if (canMeasure(root.querySelector('[data-scroll-area]'))) {
            restoreViewport(); revealFirstChange(); refreshOverview();
          }
          if (++recovery.step < delays.length) schedule();
          else {
            cancelLayoutRecovery(); captureViewport(); saveViewState();
          }
        });
      }, delays[recovery.step]);
    };
    schedule();
  }
  function endLayoutRecoveryForInput() {
    if (!layoutRecovery) return;
    cancelLayoutRecovery();
    updateLayout(); captureViewport(); saveViewState();
  }
  function observeComparison(scroll) {
    if (scroll === observedScroll) return;
    layoutObserver?.disconnect();
    restoredAnchor = null;
    observedScroll = scroll;
    if (scroll) layoutObserver?.observe(scroll);
  }
  function reconcileChildren(parent, nodes) {
    const keep = new Set(nodes);
    for (const child of [...parent.children]) if (!keep.has(child)) child.remove();
    let next = parent.firstElementChild;
    for (const node of nodes) {
      if (node === next) next = next.nextElementSibling;
      else parent.insertBefore(node, next);
    }
  }
  function clearPdfWatch() {
    if (pdfWatch) clearTimeout(pdfWatch.timer);
    pdfWatch = null;
  }
  function pdfNotConfirmed(watch, detail) {
    if (pdfWatch !== watch) return;
    rememberPdfRequest(watch.buildId);
    clearPdfWatch();
    setPdfGeneration(null);
    awaitingDecision = false;
    // A silent webview cannot release a real host transaction or confirm Stop.
    pdfGenerationResult = {outcome: 'unconfirmed', buildId: watch.buildId, error: detail};
    render();
  }
  function checkPdf(watch) {
    if (pdfWatch !== watch) return;
    watch.checkId = ++pdfCheckId;
    watch.timer = setTimeout(() => {
      const action = watch.mode === 'stopping' ? 'Cancellation' : 'PDF build status';
      pdfNotConfirmed(watch, action + ' unconfirmed. Check status or close and reopen this preview.');
    }, pdfReplyMs);
    post({type: 'checkPdfGeneration', buildId: watch.buildId, checkId: watch.checkId});
  }
  function rememberPdfRequest(buildId) {
    recentPdfRequests.add(buildId);
    if (recentPdfRequests.size > 32) recentPdfRequests.delete(recentPdfRequests.values().next().value);
  }
  function supersededPdfRequest(buildId) {
    return buildId !== lastPdfBuildId && recentPdfRequests.has(buildId);
  }
  function watchPdf(buildId, mode, since = Date.now()) {
    clearPdfWatch();
    if (!buildId) return;
    // Only discard replies to superseded actions. The host can independently
    // start a build or reconnect a duplicate click to a different active ID.
    if (mode === 'starting' || mode === 'stopping') rememberPdfRequest(buildId);
    lastPdfBuildId = buildId;
    const watch = pdfWatch = {buildId, mode, since};
    if (mode === 'checking') checkPdf(watch);
    else watch.timer = setTimeout(() => checkPdf(watch), mode === 'active' ? pdfPollMs : pdfReplyMs);
  }
  function retryPdfStatus() {
    const result = pdfGenerationResult;
    if (result?.outcome !== 'unconfirmed' || awaitingDecision || pdfGeneration) return;
    watchPdf(result.buildId, 'checking');
    setPdfGeneration({stage: 'preparing', buildId: result.buildId, cancellable: false,
      startedAt: Date.now(), message: 'Checking PDF build status…'});
    lockReviewControls();
  }
  function finishPdf(message, checked = false) {
    if (!['created', 'cancelled', 'failed'].includes(message.outcome)) return;
    const watch = pdfWatch;
    clearPdfWatch();
    setPdfGeneration(null);
    if (message.outcome === 'failed') {
      const error = typeof message.error === 'string' && message.error || 'PDF generation failed.';
      pdfGenerationResult = {outcome: 'failed', stage: message.stage, error, buildId: typeof message.buildId === 'string' ? message.buildId : '',
        log: typeof message.log === 'string' && message.log || error};
    } else {
      pdfGenerationResult = {outcome: message.outcome, warnings: message.outcome === 'created' && Array.isArray(message.warnings)
        ? message.warnings.filter(warning => typeof warning === 'string' && warning.length) : []};
    }
    if (watch && state?.busy && !checked) watchPdf(watch.buildId, 'settling');
    if (watch && !state?.busy) {
      awaitingDecision = false;
      render();
    } else updatePdfGenerationPresentation();
  }
  function canCancelPdfGeneration() {
    return pdfGeneration?.cancellable === true && pdfGeneration.stage !== 'cancelling' &&
      typeof pdfGeneration.buildId === 'string' && pdfGeneration.buildId.length > 0;
  }
  function cancelPdfGeneration() {
    if (!canCancelPdfGeneration()) return;
    const {buildId} = pdfGeneration;
    watchPdf(buildId, 'stopping');
    setPdfGeneration({...pdfGeneration, stage: 'cancelling', cancellable: false, message: 'Cancelling PDF generation…'});
    // This action must get through while the build owns the review lock.
    post({type: 'cancelReviewPdf', buildId});
  }
  function updatePdfLogCopy(section, result) {
    section.querySelector('.pdf-log-copy').setAttribute('aria-disabled', String(result.copying === true));
    section.querySelector('[role="status"]').textContent = result.copying ? 'Copying…' :
      result.copied === true ? 'Copied' : result.copied === false ? 'Copy failed. Select and copy the log below.' : '';
  }
  function renderPdfBuildLog(result) {
    const section = element('div', 'pdf-build-log');
    const log = element('pre', 'pdf-log-output');
    log.id = 'pdf-log-output';
    log.tabIndex = 0;
    log.setAttribute('aria-label', 'PDF build log');
    log.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'a') {
        event.preventDefault(); event.stopPropagation();
        window.getSelection()?.selectAllChildren(log);
      }
    });
    log.addEventListener('scroll', () => {
      if (log.isConnected && !log.hidden) result.scrollTop = log.scrollTop;
    });
    const toggle = button('', 'button button-secondary pdf-log-toggle', () => {
      if (result.expanded) result.scrollTop = log.scrollTop;
      result.expanded = !result.expanded;
      showLog();
      refreshOverview();
    }, {key: 'pdf:log'});
    toggle.setAttribute('aria-controls', log.id);
    const copy = button('Copy log', 'button button-secondary pdf-log-copy', () => {
      if (result !== pdfGenerationResult || !result.buildId || result.copying) return;
      result.copying = true;
      updatePdfLogCopy(section, result);
      post({type: 'copyPdfBuildLog', buildId: result.buildId});
    }, {key: 'pdf:copyLog'});
    copy.hidden = !result.buildId;
    const feedback = element('span', 'pdf-log-feedback');
    feedback.setAttribute('role', 'status');
    section.append(copy, feedback, log);
    function showLog() {
      toggle.textContent = result.expanded ? 'Hide log' : 'Show log';
      toggle.setAttribute('aria-expanded', String(Boolean(result.expanded)));
      section.hidden = log.hidden = !result.expanded;
      if (!result.expanded) return;
      if (!log.hasChildNodes()) log.textContent = result.log;
      // A newly rendered bar is not yet attached. Reveal the fatal lines on
      // first open and keep the user's reading position on later renders.
      requestAnimationFrame(() => {
        if (log.isConnected && !log.hidden) log.scrollTop = result.scrollTop ?? log.scrollHeight;
      });
    }
    showLog();
    updatePdfLogCopy(section, result);
    return {toggle, section};
  }
  function updatePdfGenerationElapsed(bar = root.querySelector('.pdf-review-bar')) {
    const elapsed = bar?.querySelector('.pdf-generation-elapsed');
    if (!elapsed) return;
    const seconds = pdfGeneration ? Math.max(0, Math.floor((Date.now() - pdfGeneration.startedAt) / 1000)) : 0;
    elapsed.textContent = pdfGeneration ? Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') : '';
  }
  function updatePdfGenerationPresentation(bar = root.querySelector('.pdf-review-bar')) {
    if (!bar) return;
    const control = bar.querySelector('.pdf-review-generate'), active = Boolean(pdfGeneration);
    control.classList.toggle('is-generating', active);
    control.setAttribute('aria-busy', String(active));
    control.querySelector('.pdf-generation-spinner').hidden = !active;
    control.querySelector('.pdf-generation-label').textContent = active ? 'Generating PDF…' : 'Generate PDF from RR';
    control.title = active ? pdfGeneration.message : control.dataset.idleTitle;
    if (active) control.disabled = true;
    const cancel = bar.querySelector('.pdf-review-cancel');
    const cancelling = pdfGeneration?.stage === 'cancelling';
    if (document.activeElement === cancel && !canCancelPdfGeneration()) decisionFocus = {key: 'pdf:generate'};
    cancel.disabled = !canCancelPdfGeneration();
    cancel.hidden = cancel.disabled && !cancelling;
    cancel.textContent = cancelling ? 'Stopping…' : 'Stop';
    // A refreshed state may repeat the failure as a PDF notice. Keep the
    // diagnostic log attached without announcing the same error twice.
    const notice = bar.querySelector('.pdf-review-message');
    const failure = pdfGenerationResult?.outcome === 'failed' ? pdfGenerationResult : null;
    const error = state?.pdfReview?.error;
    const duplicate = failure && error === failure.error;
    const unconfirmed = pdfGenerationResult?.outcome === 'unconfirmed';
    const result = error && !failure && !unconfirmed ? null : pdfGenerationResult;
    if (notice) notice.hidden = active || duplicate || (Boolean(result) && !error);
    const status = bar.querySelector('.pdf-generation-status');
    status.hidden = !active && !result;
    status.classList.toggle('pdf-generation-failed', result?.outcome === 'failed');
    const text = active ? pdfGeneration.message : result?.outcome === 'created' ? 'PDF created.'
      : result?.outcome === 'cancelled' ? 'PDF generation cancelled.'
      : result?.error || '';
    status.querySelector('.pdf-check-status')?.remove();
    if (unconfirmed) status.append(button('Check status', 'button button-secondary pdf-check-status',
      retryPdfStatus, {key: 'pdf:status', title: 'Check this build without starting another one'}));
    const warnings = !active && result?.warnings;
    const message = status.querySelector('[role="status"]');
    const summary = warnings?.length ? text + ' ' + warnings[0] : text;
    if (failure) {
      const headings = {preparing: 'PDF preparation failed', confirming: 'Build confirmation failed',
        diffing: 'LaTeX comparison failed', compiling: 'LaTeX compilation failed',
        annotating: 'PDF annotation failed', saving: 'Could not save the PDF'};
      const heading = Object.hasOwn(headings, failure.stage) ? headings[failure.stage] : 'PDF build failed';
      message.replaceChildren(element('strong', '', heading), element('span', 'pdf-build-error', failure.error));
    } else if (message.textContent !== summary) message.textContent = summary;
    const details = bar.querySelector('.pdf-generation-warnings');
    details.hidden = !(warnings?.length > 1);
    if (!details.hidden) {
      const list = details.querySelector('ul');
      list.replaceChildren(...warnings.slice(1).map(warning => element('li', '', warning)));
    }
    bar.querySelector('.pdf-log-toggle')?.remove();
    bar.querySelector('.pdf-build-log')?.remove();
    if (failure?.stage === 'diffing' || failure?.stage === 'compiling') {
      const {toggle, section} = renderPdfBuildLog(failure);
      bar.querySelector('.pdf-review-import').after(toggle);
      bar.append(section);
    }
    updatePdfGenerationElapsed(bar);
    // The progress row changes the viewport height without rebuilding review rows.
    if (bar.isConnected) refreshOverview();
  }
  function setPdfGeneration(progress) {
    pdfGeneration = progress;
    if (progress) pdfGenerationResult = null;
    if (pdfGenerationTimer !== null) clearInterval(pdfGenerationTimer);
    pdfGenerationTimer = progress ? setInterval(() => updatePdfGenerationElapsed(), 1000) : null;
    updatePdfGenerationPresentation();
  }
  function renderPdfReview(file, busy) {
    const pdf = state.pdfReview;
    if (!pdf || (!pdf.supported && !pdf.available && !pdf.error)) return null;
    const bar = element('section', 'pdf-review-bar');
    bar.setAttribute('aria-label', 'PDF review');
    const controls = element('div', 'pdf-review-controls');
    const canGenerate = pdf.supported && state.trusted && file && !file.issue &&
      file.hunks.some(hunk => decisionOf(hunk) === 'pending') &&
      !file.hunks.some(hunk => decisionOf(hunk) === 'pending' && hunk.conflict);
    const generate = button('', 'button button-secondary pdf-review-generate',
      () => decide({type: 'generateReviewPdf'}),
      {key: 'pdf:generate', disabled: busy || !canGenerate,
        title: pdf.available ? 'Rebuild from the current RR and replace the existing review PDF and its saved choices after a successful build' : 'Create a separate PDF from the current LaTeX request'});
    generate.dataset.idleTitle = generate.title;
    const spinner = element('span', 'pdf-generation-spinner');
    spinner.setAttribute('aria-hidden', 'true');
    generate.append(spinner, element('span', 'pdf-generation-label'));
    const cancel = button('Stop', 'button pdf-review-cancel', cancelPdfGeneration,
      {key: 'pdf:cancel', label: 'Stop PDF build', title: 'Stop PDF build'});
    controls.append(generate, cancel);
    if (pdf.available) controls.append(button('Open PDF review', 'button button-secondary pdf-review-open',
      () => post({type: 'openPdfReview'}),
      {key: 'pdf:open', disabled: busy, title: 'Open ' + pdf.filename + ' with automatic review saving'}));
    const importActions = element('div', 'pdf-import-actions');
    importActions.append(button('Import review from PDF', 'button button-secondary pdf-review-import',
      () => decide({type: 'importPdfReview'}),
      {key: 'pdf:import', disabled: busy || !pdf.available || !state.trusted,
        title: 'Import saved decisions from ' + pdf.filename + ' and apply accepted changes to the original'}));
    controls.append(importActions);
    bar.append(controls);
    const progress = element('p', 'pdf-generation-status');
    const phase = element('span');
    phase.setAttribute('role', 'status'); phase.setAttribute('aria-live', 'polite');
    const elapsed = element('span', 'pdf-generation-elapsed');
    elapsed.setAttribute('aria-hidden', 'true');
    progress.append(phase, elapsed);
    let notice = pdf.error;
    if (!notice && pdf.imported === true && typeof pdf.pending === 'number') {
      notice = pdf.applied && pdf.pending === 0 ? 'PDF review applied.' :
        'PDF review: ' + (pdf.accepted || 0) + ' accepted · ' + (pdf.ignored || 0) + ' ignored · ' + pdf.pending + ' pending';
    } else if (!notice && pdf.available) {
      notice = 'PDF available. Import its review when ready.';
    }
    if (notice) {
      const message = element('p', 'pdf-review-message ' + (pdf.error ? 'pdf-review-error' : 'pdf-review-summary'), notice);
      message.setAttribute('role', pdf.error ? 'alert' : 'status');
      bar.append(message);
    }
    bar.append(progress);
    const warningDetails = element('details', 'pdf-generation-warnings');
    warningDetails.append(element('summary', '', 'Additional compiler warnings'), element('ul'));
    bar.append(warningDetails);
    updatePdfGenerationPresentation(bar);
    return bar;
  }
  function renderNotebook(file, busy, closed) {
    const notebook = file.notebook;
    if (typeof window.rrNotebook?.render === 'function' && !notebookRenderFailures.has(notebook)) {
      try {
        const revision = state.revision;
        const content = window.rrNotebook.render(notebook, layout, (groupId, decision, actionId) => {
          // A detached card must not authorize a decision against a newer request.
          if (state.revision !== revision || state.files.find(item => item.path === file.path)?.notebook !== notebook) return;
          decide({type: actionId === undefined ? 'decideNotebookCell' : 'decideNotebookLine',
            filePath: file.path, groupId, ...(actionId === undefined ? {} : {actionId}), decision});
        }, {busy, trusted: state.trusted, blocked: Boolean(file.issue), closed, filePath: file.path});
        if (!(content instanceof Element)) throw new Error('Notebook renderer did not return a view');
        // A notebook group can span several cards and several .rr entries.
        // Display each distinct tag once at its first card, in visual order.
        const tags = new Map((file.hunks || []).map(hunk => [hunk.id, visibleTags(hunk)]));
        const groups = new Map((notebook.groups || []).map(group => [group.id, group]));
        const taggedCards = [];
        const occurrences = new Map();
        for (const card of content.querySelectorAll('[data-notebook-group],[data-notebook-linked-group]')) {
          const id = card.dataset.notebookGroup || card.dataset.notebookLinkedGroup;
          const occurrence = occurrences.get(id) || 0;
          occurrences.set(id, occurrence + 1);
          card.dataset.rowKey = 'notebook:' + id + ':' + occurrence;
          if (!occurrence) {
            const ids = groups.get(id)?.hunkIds || [];
            const unique = new Set(ids.flatMap(hunkId => tags.get(hunkId) || []));
            if (unique.size) taggedCards.push({id, card, tags: [...unique]});
          }
        }
        const positionsFor = tagPositions(taggedCards);
        for (const item of taggedCards) {
          const header = item.card.querySelector('.rr-notebook-cell-header') || item.card;
          header.prepend(tagStrip(item, positionsFor(item), false));
        }
        return content;
      } catch {
        notebookRenderFailures.add(notebook);
      }
    }
    const fallback = element('section', 'empty-state notebook-render-error');
    fallback.setAttribute('role', 'alert');
    fallback.append(element('h2', '', 'This notebook preview could not be opened'),
      element('p', '', 'Open the .rr source to inspect this request.'),
      button('Open RR as JSON', 'button button-secondary', () => post({type: 'openSource'}), {key: 'notebook:source'}));
    return fallback;
  }
  function render(restoreFocus = true) {
    if (!state) return;
    tagMenu?.remove(); tagMenu = null;
    // A failed save can leave the user's later typing parked. Make that draft
    // editable again as soon as the failed one is dismissed or saved, even
    // when an external change removed its row (the recovery editor handles it).
    if (!state.files?.[0]?.notebook && !editing && parkedDrafts.length) {
      editing = parkedDrafts.shift(); editing.saving = false; editing.editId = null;
      editHistory = {undo:[],redo:[]}; focusAfterEdit = null;
    }
    endSplitDrag(false, false);
    captureEditor();
    captureViewport();
    overview = null;
    const active = restoreFocus && document.activeElement?.dataset || {};
    const activeKey = active.focusKey || decisionFocus?.key;
    const activeHunk = active.hunk || active.hunkId || decisionFocus?.hunk;
    const notebookCard = restoreFocus ? document.activeElement?.closest('[data-notebook-group],[data-notebook-linked-group]') : null;
    const activeNotebookGroup = notebookCard?.dataset.notebookGroup || notebookCard?.dataset.notebookLinkedGroup || decisionFocus?.notebookGroup;
    const activeNotebookCell = notebookCard?.dataset.notebookCell || decisionFocus?.notebookCell;
    const activeNotebookAction = (restoreFocus && document.activeElement?.closest('[data-notebook-source-action]')?.dataset.notebookSourceAction) || decisionFocus?.notebookAction;
    const files = Array.isArray(state.files) ? state.files : [];
    const file = files[0];
    const notebook = file?.notebook;
    if (notebook) {
      openMenu = null; openWhy = null;
      // A source-mode draft restored from an older view remains recoverable,
      // but must never become a notebook source editor or block cell decisions.
      if (editing) { parkedDrafts.push(editing); editing = null; editHistory = {undo: [], redo: []}; }
    }
    const items = reviewItems(file);
    const hasPending = items.some(hasPendingReview);
    const closed = state.closed === true;
    const totals = counts(items);
    const hadQuickPending = Boolean(quickPending);
    reconcileQuickReview();
    const busy = Boolean(state.busy || awaitingDecision || quickPending || editing || draftQueue.length || completion || pdfGeneration);
    const rawOpacity = typeof state.unchangedOpacity === 'number' && Number.isFinite(state.unchangedOpacity) ? state.unchangedOpacity : 20;
    root.style.setProperty('--rr-context-opacity', String(Math.min(100, Math.max(0, rawOpacity)) / 100));
    const app = root.querySelector('.review-app') || element('div', 'review-app');
    const appChildren = [];
    app.classList.toggle('is-closed', closed);
    app.classList.toggle('notebook-review', Boolean(notebook));
    app.classList.toggle('layout-unified', layout === 'unified');
    app.classList.toggle('highlight-changed-lines', state.highlightChangedLines !== false);
    app.classList.toggle('show-only-changed-text', state.showOnlyChangedText === true);
    app.setAttribute('aria-busy', String(!pdfGeneration && Boolean(state.busy || awaitingDecision || (editing && editing.saving) || (completion && completion.resolving))));
    if (file) {
      const header = element('div', 'comparison-header diff-pair');
      const original = element('section', 'pane-banner left');
      const filename = element('h1', 'pane-filename');
      filename.append(button(file.path, 'filename-link',
        () => post({ type: 'openTarget', filePath: file.path }),
        { key: file.path + ':original', title: 'Open original file' }));
      if (!notebook && !closed) filename.append(refreshButton(file, busy));
      original.append(element('p', 'eyebrow', file.issue && !(closed && typeof file.currentText === 'string') ? 'REQUEST SNAPSHOT' : layout === 'unified' ? 'FILE' : 'ORIGINAL'), filename);
      const proposed = element('section', 'pane-banner right');
      proposed.append(element('p', 'eyebrow', 'REVISION REQUEST'));
      const summaryRow = element('div', 'summary-row');
      const summary = element('div', 'summary');
      summary.setAttribute('role', 'status');
      summary.setAttribute('aria-live', 'polite');
      summary.append(badge(totals.pending + ' pending', 'pending'), badge(totals.accepted + ' accepted', 'accepted'), badge(totals.ignored + ' ignored', 'ignored'));
      if (totals.mixed) summary.append(badge(totals.mixed + ' mixed', 'mixed'));
      if (!notebook && !closed && totals.pending >= 2) {
        const group = button('Group…', 'button button-secondary group-open', () => reviewGroup(file),
          {key:file.path + ':group', disabled:busy || !state.trusted || Boolean(file.issue),
            title:'Select pending changes to preview, accept or ignore together'});
        group.setAttribute('aria-haspopup', 'dialog');
        summary.append(group);
      }
      if (layout === 'unified') summaryRow.append(summary);
      else original.append(summary);
      if (items.length) {
        const actions = element('div', 'file-actions');
        const includeIgnored = totals.ignored > 0 && state.acceptAllScope === 'includeIgnored';
        const pendingConflict = items.some(hunk => hasPendingReview(hunk) && hunk.conflict);
        const acceptTitle = includeIgnored ? 'Apply all pending and ignored changes (change Accept All Scope in Settings)'
          : totals.ignored && state.acceptAllScope !== 'pending' ? 'Choose whether to include ignored changes' : 'Apply all pending changes to the original';
        actions.append(
          button('Pending all', 'button button-secondary button-inline',
            () => decide({ type: 'undoFile', filePath: file.path }),
            { disabled: busy || !state.trusted || Boolean(undoFileProblem(file)), key: file.path + ':undoFile',
              title: undoFileProblem(file) || 'Undo all accepted changes and return every reviewed change to pending' }),
          button('Accept all', 'button button-accept button-inline', () => acceptAll(file, totals),
            { disabled: busy || !state.trusted || Boolean(file.issue || notebookProblem(file)) || pendingConflict || !hasPending,
              key: file.path + ':acceptFile', label: includeIgnored ? 'Accept all pending and ignored changes' : undefined,
              title: pendingConflict ? 'Resolve or ignore conflicting changes before accepting all' : acceptTitle }),
          button('Ignore all', 'button button-secondary button-inline',
            () => decide({ type: 'decideFile', filePath: file.path, decision: 'ignored' }),
            { disabled: busy || !state.trusted || Boolean(notebookProblem(file)) || !hasPending, key: file.path + ':ignoreFile' })
        );
        const group=element('div','file-action-group');
        if (!notebook) {
          const tools = element('div', 'review-tools');
          const cleanProblem = cleanRequestProblem(file);
          tools.append(editing ? finishEditingButton() : quickReviewButton(busy || !quickAllowed()),
            button('Clean', 'button button-secondary clean-request',
              () => decide({type: 'cleanRequest', filePath: file.path}),
              {key: file.path + ':cleanRequest', disabled: busy || Boolean(cleanProblem),
                title: cleanProblem || 'Permanently remove accepted and ignored changes from the .rr file. The original file stays unchanged.'}));
          group.append(tools);
        }
        group.append(actions);
        summaryRow.append(group);
      }
      proposed.append(summaryRow);
      header.append(original, proposed);
      appChildren.push(header);
      const pdfReview = notebook ? null : renderPdfReview(file, busy);
      if (pdfReview) appChildren.push(pdfReview);
    }
    if (!state.trusted) appChildren.push(banner('Trust this workspace to accept or ignore changes. You can still inspect this request.', 'info'));
    let reviewNotice;
    if (file && !notebook && state.lastGroup) {
      const group = state.lastGroup;
      reviewNotice = banner((closed ? 'Review closed. ' : '') + group.count + ' changes ' + group.decision + ' together.', 'info');
      reviewNotice.append(button('Undo group', 'button button-secondary group-undo',
        () => decide({type:'decideGroup', filePath:file.path, decision:'pending', groupId:group.id}),
        {key:file.path + ':undoGroup', disabled:busy || !state.trusted || Boolean(file.issue),
          title:'Return just these ' + group.count + ' changes to pending'}));
    } else if (closed && file) reviewNotice = banner('This revision request is closed.', 'info');
    if (file && !notebook && !file.hunks.some(hasPendingReview) && (closed || !file.hunks.length)) {
      reviewNotice ??= banner('This request is empty.', 'info');
      reviewNotice.append(button('Start new review', 'button button-secondary button-inline',
        () => decide({type: 'startNewReview', filePath: file.path}),
        {key: file.path + ':startNewReview', disabled: busy || !state.trusted || Boolean(file.issue) || state.verified === false,
          title: 'Save the current request as .rr-history and start from the saved original'}));
    }
    if (reviewNotice) appChildren.push(reviewNotice);
    if (state.error && !dismissedErrors.has(state.error)) appChildren.push(banner(state.error));
    if (file) {
      if (!closed && file.issue && file.issue !== state.error && !dismissedErrors.has(file.issue)) appChildren.push(banner(file.issue));
      if (notebook?.issue && notebook.issue !== file.issue && notebook.issue !== state.error && !dismissedErrors.has(notebook.issue)) appChildren.push(banner(notebook.issue));
      let content = app.querySelector('[data-scroll-area]');
      if (!content) {
        content = element('main', 'comparison-scroll'); content.dataset.scrollArea = 'true';
        content.addEventListener('scroll', onComparisonScroll, {passive: true});
      }
      content.classList.toggle('notebook-scroll', Boolean(notebook));
      content.setAttribute('aria-label', 'Original and proposed content of ' + file.path);
      const documentView = notebook ? renderNotebook(file, busy, closed) : renderDocument(file, busy);
      reconcileChildren(content, items.length ? [documentView] : [element('p', 'unchanged-note', 'No changes proposed.'), documentView]);
      if (notebookRenderFailures.has(notebook)) {
        for (const control of appChildren[0]?.querySelectorAll('.file-actions button') || []) control.disabled = true;
      }
      const body = content.parentElement?.classList.contains('comparison-body')
        ? content.parentElement : element('div', 'comparison-body');
      reconcileChildren(body, [content]);
      appChildren.push(body);
    } else {
      const empty = element('main', 'empty-state');
      empty.append(element('span', 'empty-symbol', closed ? '✓' : state.error ? '!' : '≋'),
        element('h2', '', closed ? 'This revision request is closed.' : state.error ? 'This request could not be opened' : 'No file to review'),
        element('p', '', closed ? 'Open the .rr source to inspect this completed request.' : state.error ? 'Open the .rr source to check the request format.' : 'Add the original and proposed content to this request.'),
        button('Open RR as JSON', 'button button-secondary', () => post({ type: 'openSource' }), { key: 'empty:source' }),
        button('Delete this RR', 'button button-secondary', () => {
          if (state.busy || awaitingDecision) return;
          awaitingDecision = true; dismissedErrors.clear(); saveViewState(); render(); post({type: 'deleteRequest'});
        }, {key: 'empty:delete-request', disabled: state.busy || awaitingDecision,
          title: 'Delete this .rr request; the original file stays unchanged'}));
      appChildren.push(empty);
    }
    reconcileChildren(app, appChildren);
    if (!notebook && editing && !app.querySelector('.pending-editor')) {
      // An external edit can remove the active hunk or even the request. Keep
      // its unsaved draft visible in flow instead of silently discarding it.
      let content = app.querySelector('[data-scroll-area]');
      if (!content) {
        content = element('main', 'comparison-scroll'); content.dataset.scrollArea = 'true';
        app.querySelector('.empty-state')?.remove(); app.append(content);
        content.addEventListener('scroll', onComparisonScroll, {passive: true});
      }
      const fallback = element('section', 'paired-document pending-editor-fallback');
      fallback.setAttribute('aria-label', 'Unsaved proposal draft');
      fallback.classList.toggle('has-tags', Boolean(content.querySelector('.paired-document.has-tags')));
      const gutter = element('div', 'action-gutter');
      gutter.append(editorActions());
      fallback.append(gutter, renderEditorRow(file ? '' : editing.original || '', editing.oldStart || 1, editing.oldStart || 1));
      content.prepend(fallback);
    }
    if (file && !notebook) {
      if (layout === 'sideBySide') renderSplitter(app);
      renderOverview(app);
    }
    if (root.firstElementChild !== app) root.replaceChildren(app);
    observeComparison(app.querySelector('[data-scroll-area]'));
    viewRows = Array.from(root.querySelectorAll('[data-row-key]'));
    renderCompletion(app);
    updateLayout(); restoreViewport();
    // A rebuilt document can temporarily place a scrolled anchor outside the viewport.
    if (!notebook) {
      renderExplanation(app, file); renderActionMenu(app, file);
      positionExplanation(); positionActionMenu();
    }
    let replacement = activeKey
      ? Array.from(root.querySelectorAll('[data-focus-key]')).find(node => node.dataset.focusKey === activeKey && !node.disabled)
      : null;
    if (!replacement && activeHunk) {
      const controls = Array.from(root.querySelectorAll('button[data-hunk]:not(:disabled)')).filter(node => node.dataset.hunk === activeHunk);
      replacement = controls.find(node => !node.classList.contains('review-menu-toggle')) || controls[0]
        || Array.from(root.querySelectorAll('[data-hunk-id]')).find(node => node.dataset.hunkId === activeHunk);
    }
    if (!replacement && notebook && activeNotebookGroup) {
      const group = Array.from(root.querySelectorAll('[data-notebook-group],[data-notebook-linked-group]'))
        .find(node => (node.dataset.notebookGroup || node.dataset.notebookLinkedGroup) === activeNotebookGroup &&
          (!activeNotebookCell || node.dataset.notebookCell === activeNotebookCell));
      replacement = activeNotebookAction && Array.from(group?.querySelectorAll('[data-notebook-source-action]') || [])
        .find(node => node.dataset.notebookSourceAction === activeNotebookAction)?.querySelector('button:not(:disabled)');
      replacement ||= group?.querySelector('button:not(:disabled)');
    }
    if (hadQuickPending && !quickReview) decisionFocus = null;
    if (replacement && !hadQuickPending && !quickPending && !(quickReview && quickFocusRequested)) { replacement.focus({ preventScroll: true }); decisionFocus = null; }
    const completionDialog = root.querySelector('.completion-dialog');
    if (completionDialog && !completionDialog.contains(document.activeElement)) {
      (root.querySelector('[data-focus-key="completion:no"]:not(:disabled)') || completionDialog).focus({preventScroll: true});
    }
    if (focusAfterEdit && (!focusAfterEdit.revision || state.revision === focusAfterEdit.revision)) {
      const focusFile = files.find(item => item.path === focusAfterEdit.filePath);
      const pending = focusFile?.hunks?.filter(hunk => decisionOf(hunk) === 'pending') || [];
      const hunk = pending.find(item => item.oldStart === focusAfterEdit.oldStart) || pending.find(item => item.index === focusAfterEdit.index) || pending[0];
      const source = hunk ? editorAnchor({hunkId: hunk.id, anchorIndex: 0}) : null;
      (source || root.querySelector('.filename-link'))?.focus({preventScroll:true});
      focusAfterEdit = null;
    }
    revealFirstChange();
    updateQuickPresentation();
    if (quickFocusRequested) { decisionFocus = null; focusQuickSelection(quickScrollRequested); }
    if (completion) find.close(false);
    else find.refresh();
    saveViewState();
  }
  window.addEventListener('message', event => {
    const message = event.data;
    if (!message) return;
    if (message.type === 'showFind') { find.open(); return; }
    if (message.type === 'replaceResult') {
      if (find.finishReplace(message) && awaitingDecision) {
        awaitingDecision = false;
        render(false);
      }
      return;
    }
    if (message.type === 'previewVisible') {
      recoverLayout();
      return;
    }
    if (message.type === 'previewHidden') {
      suspendLayout();
      return;
    }
    if (message.type === 'revealFirstChange') {
      requestedHunkId = typeof message.hunkId === 'string' ? message.hunkId : undefined;
      firstChangeNavigationPending = true;
      if (quickPending && quickPending.success !== true) openingDecision = quickPending;
      if (state) render();
      return;
    }
    if (message.type === 'toggleQuickReview') {
      setQuickReview(typeof message.enabled==='boolean'?message.enabled:!quickReview);return;
    }
    if (message.type === 'quickDecisionResult') {
      const openingResult = matchesQuickDecision(message, openingDecision);
      if (openingResult) openingDecision = null;
      if (!matchesQuickDecision(message, quickPending)) {
        if (openingResult) render();
        return;
      }
      if (message.success===true) {
        quickPending.success=true;
        const hunk=state?.files.find(file=>file.path===quickPending.filePath)?.hunks.find(item=>item.id===quickPending.hunkId);
        // The acknowledgement often precedes the settled source state. Do not
        // redraw/focus the old item between this result and the actual new state.
        if (state?.busy || (hunk ? decisionOf(hunk)===quickPending.previousDecision : state?.revision===quickPending.revision)) {updateQuickPresentation(); return;}
      } else {quickPending=null;quickFocusRequested=true;quickScrollRequested=false;}
      render();return;
    }
    if (message.type === 'toggleLayout') {
      if (quickReview) setQuickReview(false);
      if (!layout) { pendingLayoutToggle = !pendingLayoutToggle; return; }
      captureEditor(); captureViewport();
      layout = layout === 'unified' ? 'sideBySide' : 'unified';
      saveViewState(); render();
      return;
    }
    if (message.type === 'pdfGenerationStatus' || message.type === 'pdfGenerationProgress') {
      const checked = message.type === 'pdfGenerationStatus';
      const watch = pdfWatch;
      const progress = message.progress;
      if (checked && (!watch?.checkId || message.checkId !== watch.checkId || message.buildId !== watch.buildId)) return;
      if (progress !== null && (!progress || !['confirming', 'preparing', 'diffing', 'compiling', 'annotating', 'saving', 'cancelling'].includes(progress.stage)
        || !Number.isFinite(progress.startedAt) || typeof progress.message !== 'string')) return;
      const buildId = progress?.buildId || message.buildId || watch?.buildId;
      if (!checked && supersededPdfRequest(buildId)) return;
      if (checked && state && typeof message.busy === 'boolean') state.busy = message.busy;
      if (checked && !progress) {
        if (message.result?.buildId === buildId) finishPdf(message.result, true);
        else pdfNotConfirmed(watch, 'No active PDF build was found. You can try generating it again.');
        return;
      }
      if (!progress) {
        setPdfGeneration(null);
        // The result and the refreshed review arrive in separate messages.
        if (watch) watchPdf(buildId, 'settling');
        return;
      }
      // A phase update already in transit must not re-enable a cancelled build.
      const same = watch && watch.buildId === buildId;
      if (same && watch.mode === 'stopping' && progress.cancellable) {
        // The first Stop may have been lost. Retry once only for that exact
        // cancellable job, with the original deadline still in force.
        if (checked) {
          watch.checkId = null;
          post({type: 'cancelReviewPdf', buildId});
        }
        return;
      }
      if (progress.stage === 'cancelling') {
        if (!same || watch.mode !== 'stopping') watchPdf(buildId, 'stopping');
      } else {
        // Status replies prove the host is reachable, not that a phase is advancing.
        const unchanged = same && watch.mode === 'active' && progress.stage === pdfGeneration?.stage &&
          progress.message === pdfGeneration.message;
        const since = unchanged ? watch.since : Date.now();
        if (Date.now() - since >= pdfStallMs) {
          pdfNotConfirmed(watch, 'No new progress for 3 minutes. The build may still be running.');
          return;
        }
        watchPdf(buildId, 'active', since);
      }
      setPdfGeneration(progress);
      lockReviewControls();
      return;
    }
    if (message.type === 'pdfGenerationResult') {
      if (!supersededPdfRequest(message.buildId)) finishPdf(message);
      return;
    }
    if (message.type === 'pdfBuildLogCopied') {
      const result = pdfGenerationResult;
      if (!result?.copying || result.buildId !== message.buildId) return;
      result.copying = false;
      result.copied = message.ok === true;
      const section = root.querySelector('.pdf-build-log');
      if (section) updatePdfLogCopy(section, result);
      return;
    }
    if (message.type === 'busy') {
      if (state && message.busy === true) { state.busy = true; closeActionMenu(); lockReviewControls(); }
      return;
    }
    if (message.type === 'completionPrompt') {
      if (typeof message.completionId !== 'string' || typeof message.revision !== 'string') return;
      if (state && state.revision !== message.revision) return;
      if (completion?.completionId === message.completionId) return;
      closeReviewDialog();
      completion = {completionId: message.completionId, revision: message.revision,
        requestName: typeof message.requestName === 'string' ? message.requestName : 'Revision request',
        pdfName: typeof message.pdfName === 'string' ? message.pdfName : '', deletePdf: false,
        resolving: false, rememberChoice: false, error: null};
      openWhy = null; closeActionMenu(); saveViewState(); render();
      root.querySelector('[data-focus-key="completion:no"]')?.focus({preventScroll: true});
      return;
    }
    if (message.type === 'completionResult') {
      if (!completion || message.completionId !== completion.completionId || message.revision !== completion.revision) return;
      if (message.success === true) completion = null;
      else { completion.resolving = false; completion.error = typeof message.error === 'string' ? message.error : 'The request could not be deleted. It has been kept.'; }
      render();
      (root.querySelector('[data-focus-key="completion:no"]') || root.querySelector('.filename-link') || root.querySelector('[data-focus-key="empty:source"]'))?.focus({preventScroll: true});
      return;
    }
    if (message.type === 'reviewActionsResult') {
      if (!openMenu?.loading || message.editId !== openMenu.requestId) return;
      const menu = root.querySelector('.review-action-menu');
      const file = state.files.find(item => item.path === openMenu.filePath);
      const hunk = file?.hunks.find(item => item.id === openMenu.hunkId);
      if (!menu || !hunk || decisionOf(hunk) !== 'pending' || openMenu.revision !== state.revision) return;
      openMenu.loading = false; openMenu.actions = Array.isArray(message.reviewActions) ? message.reviewActions : [];
      openMenu.error = typeof message.error === 'string' ? message.error : null;
      // Replacing the whole menu between pointerdown and pointerup drops the click on Why.
      for (const item of menu.querySelectorAll('[data-review-action]')) item.remove();
      renderDraftActions(menu, file, hunk);
      if (menu.getBoundingClientRect().bottom > window.innerHeight - 8) positionActionMenu();
      if (!menu.contains(document.activeElement)) focusMenuItem();
      return;
    }
    if (message.type === 'transformResult') {
      if (!editing || !editing.saving || message.editId !== editing.editId) return;
      captureEditor();
      if (typeof message.draft === 'string' && !message.error) {
        const previous = editing.transformSnapshot;
        if (previous && previous.value !== message.draft) recordEditorUndo(previous);
        editing.draft = message.draft; editing.secondarySelections = [];
        editing.selectionStart = editing.selectionEnd = Math.min(editing.selectionStart || 0,message.draft.length);
        editing.error = null;
        const area = root.querySelector('.pending-editor textarea');
        if (area) {area.value=editing.draft;area.setSelectionRange(editing.selectionStart,editing.selectionEnd);}
      } else editing.error = typeof message.error === 'string' ? message.error : 'The action could not be applied. Your draft is kept.';
      editing.saving = false; editing.editId = null; delete editing.transformSnapshot;
      saveViewState(); render(); root.querySelector('.pending-editor textarea')?.focus({preventScroll:true}); return;
    }

    if (message.type === 'editResult') {
      if (draftWrite && message.editId === draftWrite.editId && message.filePath === draftWrite.edit.filePath &&
          message.hunkId === draftWrite.edit.hunkId) {
        draftWrite.result = message; finishDraftWrite();
        return;
      }
      if (!editing || !editing.saving || message.editId !== editing.editId || message.filePath !== editing.filePath || message.hunkId !== editing.hunkId) return;
      captureEditor();
      if (message.success === true) {
        const waitingForState = message.revision && state.revision === editing.revision && state.revision !== message.revision;
        focusAfterEdit = {filePath: editing.filePath, oldStart: editing.oldStart, index: editing.index, revision: message.revision};
        editing = null; editHistory = {undo: [], redo: []};
        // The acknowledgement can precede the verified state. Do not render
        // the previous proposal or unlock its actions during that interval.
        if (waitingForState) { awaitingDecision = true; saveViewState(); return; }
      } else { editing.saving = false; editing.editId = null; editing.error = typeof message.error === 'string' ? message.error : 'The proposal could not be saved. Your draft is kept.'; }
      saveViewState(); render();
      if (editing) root.querySelector('.pending-editor textarea')?.focus({preventScroll: true});
      return;
    }
    if (message.type !== 'state') return;
    if (draftWrite) {draftWrite.state = message; finishDraftWrite(); return;}
    applyReviewState(message);
  });
  function applyReviewState(message) {
    closeReviewDialog();
    if (!layout) {
      layout = message.defaultLayout === 'sideBySide' ? 'sideBySide' : 'unified';
      if (pendingLayoutToggle) layout = layout === 'unified' ? 'sideBySide' : 'unified';
      pendingLayoutToggle = false;
    }
    if (state && (message.revision !== state.revision || message.requestName !== state.requestName || (message.busy && !state.busy))) dismissedErrors.clear();
    if (state && message.error && message.error !== state.error) dismissedErrors.delete(message.error);
    const activeErrors = new Set([message.error, ...(Array.isArray(message.files) ? message.files.flatMap(file => [file.issue, file.notebook?.issue]) : [])]);
    for (const error of dismissedErrors) if (!activeErrors.has(error)) dismissedErrors.delete(error);
    if (editing && !editing.saving && typeof editing.rawRevision === 'string' && editing.rawRevision === message.rawRevision) {
      const file = message.files?.find(item => item.path === editing.filePath);
      const hunk = file?.hunks?.find(item => item.id === editing.hunkId);
      // A source-only refresh cannot change this proposal; keep the user's draft and cursor alive.
      if (hunk && decisionOf(hunk) === 'pending' && !file.issue && !hunk.conflict && hunk.before === editing.original) {
        editing.revision = message.revision;
      }
    }
    if (quickHistory.length) {
      // Drop decisions already undone elsewhere. A changed proposal can also
      // reassign identifiers when several identical insertions share an anchor.
      if (message.requestIdentity !== state?.requestIdentity) quickHistory = [];
      else {
        const hunks = new Map(message.files.flatMap(file=>(file.hunks || []).map(hunk=>[hunk.id, hunk])));
        quickHistory = quickHistory.filter(entry=>{
          const hunk = hunks.get(entry.hunkId);
          return hunk && hunk.index === entry.index && decisionOf(hunk) === entry.decision;
        });
      }
    }
    state = message;
    if (pdfWatch?.mode === 'settling' && !state.busy) clearPdfWatch();
    if ((state.pdfReview?.error && !['failed','unconfirmed'].includes(pdfGenerationResult?.outcome)) ||
        (!state.pdfReview?.available && pdfGenerationResult?.outcome === 'created')) pdfGenerationResult = null;
    awaitingDecision = false;
    render();
    if (pendingQuickMode!==null) {const enabled=pendingQuickMode;pendingQuickMode=null;setQuickReview(enabled);}
  }
  // VS Code's Electron webview forwards these keys to the workbench and prevents
  // their native default. Keep local text operations in this document instead.
  window.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey ||
        !(event.ctrlKey || event.metaKey) || !['c','v','x'].includes(event.key.toLowerCase())) return;
    const input = event.target instanceof HTMLTextAreaElement && root.contains(event.target);
    if (input || selectedCodeText() !== null) event.stopImmediatePropagation();
    // Deliberately leave the native default enabled: it dispatches copy/cut/paste.
  }, true);
  for (const kind of ['copy','cut']) window.addEventListener(kind, event => {
    if (kind === 'copy' && blockClipboardText !== null && event.clipboardData) {
      event.preventDefault(); event.stopImmediatePropagation();
      event.clipboardData.setData('text/plain', blockClipboardText);
      blockClipboardText = null;
      return;
    }
    if (event.defaultPrevented || !event.clipboardData || find.focused()) return;
    const text = selectedCodeText();
    if (text === null) return;
    event.preventDefault(); event.stopImmediatePropagation();
    event.clipboardData.setData('text/plain',text);
    // Original/context text is read-only, even for Cut with an old input focus.
  }, true);
  function exitQuickReviewForManualSelection(event) {
    const target = event.target;
    if (quickReview && target instanceof Element && root.contains(target) && !target.closest('.quick-review-toggle')) {
      setQuickReview(false);
    }
  }
  window.addEventListener('pointerdown', exitQuickReviewForManualSelection, true);
  window.addEventListener('click', exitQuickReviewForManualSelection, true);
  window.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' || event.key === ' ') exitQuickReviewForManualSelection(event);
  }, true);
  // Capture the destination and caret before replacing the active editor.
  // A click arrives after native focus and IME composition have settled.
  window.addEventListener('click', event => {
    if (!editing || event.button !== 0 || event.defaultPrevented || selectedCodeText() !== null) return;
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest('.rr-find, .pdf-build-log, .pending-editor .code-source, button, a, input, select, .review-action-menu, .why-popover, .pane-splitter, .change-scrollbar')) return;
    if (root.querySelector('.pending-editor textarea')?.dataset.composing === 'true') return;
    const source = target.closest('[data-edit-hunk]');
    let next;
    if (source && source.dataset.editHunk !== editing.hunkId) {
      const file = state.files.find(item=>item.path === editing.filePath);
      const hunk = file?.hunks.find(item=>item.id === source.dataset.editHunk);
      if (hunk && !file.issue && !hunk.conflict && decisionOf(hunk) === 'pending') {
        const input = source.querySelector('.direct-editor-input');
        const column = input ? editorOffsetAtPoint(input,event.clientX,event.clientY) ?? input.selectionStart : clickedColumn(source,event);
        next = {hunk,row:Number(source.dataset.editRow)||0,column};
      }
    }
    event.preventDefault(); event.stopPropagation();
    leaveEditor(next);
  }, true);
  window.addEventListener('pointerdown', event => {
    if (openMenu && !event.target?.closest?.('.review-action-menu,.review-menu-toggle')) closeActionMenu();
    if (!openWhy) return;
    const target = event.target;
    if (target && typeof target.closest === 'function' && target.closest('.why-popover, .why-toggle')) return;
    closeExplanation();
  });
  // Handle the review shortcut before VS Code forwards the webview's key to the workbench.
  window.addEventListener('keydown', event => {
    if (!quickReview || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        event.key.toLowerCase() !== 'z' || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    if (editing || draftWrite || openMenu || openWhy || splitDrag ||
        event.target?.closest?.('textarea, input:not([type="checkbox"]), select, [contenteditable="true"]')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat || state?.busy || awaitingDecision || quickPending || completion?.resolving || pdfGeneration) return;
    const last = quickHistory.at(-1);
    if (!last || !state.trusted || (completion && completion.revision !== state.revision)) return;
    decide({type:'undo', filePath:last.filePath, hunkId:last.hunkId, decision:'pending'});
  }, true);
  window.addEventListener('keydown', event => {
    if (quickReview && event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
      setQuickReview(false);
      if (!completion && !openMenu && !openWhy && !splitDrag) {
        event.preventDefault();
        return;
      }
    }
    if (event.key === 'Escape' && openMenu) { event.preventDefault(); event.stopPropagation(); closeActionMenu(true); return; }
    if (event.key === 'Escape' && splitDrag) { event.preventDefault(); endSplitDrag(true); return; }
    if (event.key === 'Escape' && completion) { event.preventDefault(); resolveCompletion(false, false); return; }
    if (event.key === 'Escape' && openWhy) {
      event.preventDefault();
      closeExplanation(true);
      return;
    }
    if (!quickReview || event.defaultPrevented || event.isComposing || event.keyCode===229 || quickPaused()) return;
    if (event.target?.closest?.('textarea,input,select,[contenteditable="true"],.pdf-review-bar,.pane-splitter,.change-scrollbar')) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || !['ArrowLeft','ArrowRight','Tab'].includes(event.key)) return;
    event.preventDefault();
    if (event.repeat || state?.busy || awaitingDecision || quickPending) return;
    reconcileQuickReview();if (!quickReview || !quickSelection) return;
    if (event.key==='ArrowLeft' || event.key==='ArrowRight') {
      quickSelection.decision=quickSelection.decision==='accepted'?'ignored':'accepted';
      focusQuickSelection();return;
    }
    const control=quickControl();
    if (control && !control.disabled) decide({type:'decide',filePath:quickSelection.filePath,hunkId:quickSelection.hunkId,decision:quickSelection.decision});
  });
  window.addEventListener('blur', () => endSplitDrag(true, false));
  window.addEventListener('pagehide', () => { clearPdfWatch(); if (pdfGenerationTimer !== null) clearInterval(pdfGenerationTimer); endSplitDrag(false, false); suspendLayout(); });
  window.addEventListener('pageshow', () => {
    if (pdfGeneration && !pdfWatch) {
      watchPdf(pdfGeneration.buildId, 'checking');
      setPdfGeneration(pdfGeneration);
    }
    if (state) recoverLayout();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) suspendLayout(); else recoverLayout();
  });
  for (const event of ['pointerdown', 'wheel', 'keydown']) {
    window.addEventListener(event, endLayoutRecoveryForInput, {capture: true, passive: true});
  }
  window.addEventListener('resize', updateLayout);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { fontMetricKey = null; updateLayout(); });
  post({type:'quickReviewState',enabled:false,initial:true});
  post({ type: 'ready' });
})();
