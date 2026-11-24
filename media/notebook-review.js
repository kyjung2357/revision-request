/* Notebook input is data. Only the bundled Markdown renderer may produce HTML. */
(() => {
  'use strict';

  const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']);
  const decisions = new Set(['pending', 'accepted', 'ignored', 'mixed']);
  const expandedSources = new Map();

  function node(tag, className, text) {
    const result = document.createElement(tag);
    if (className) result.className = className;
    if (text !== undefined) result.textContent = String(text);
    return result;
  }

  function sameOutputs(before, after) {
    const left = before?.outputs || [], right = after?.outputs || [];
    return left.length === right.length && left.every((output, index) => {
      const other = right[index];
      return output.kind === other.kind && output.text === other.text &&
        output.mime === other.mime && output.base64 === other.base64;
    });
  }

  function imageSource(output) {
    if (!imageTypes.has(output.mime) || typeof output.base64 !== 'string' || output.base64.length > 8 * 1024 * 1024) return null;
    const base64 = output.base64.replace(/[\t\r\n ]/g, '');
    if (!base64 || base64.length % 4 || /[^A-Za-z0-9+/=]/.test(base64) || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return null;
    return 'data:' + output.mime + ';base64,' + base64;
  }

  function appendOutputs(parent, cell, context) {
    const outputs = Array.isArray(cell.outputs) ? cell.outputs : [];
    if (!outputs.length) return;
    const region = node('section', 'rr-notebook-outputs');
    const title = context.previous ? 'Previous saved output (unchanged)' : 'Saved output';
    region.setAttribute('aria-label', title + ' for ' + context.label);
    region.append(node('div', 'rr-notebook-output-heading', title));
    if (context.previous) region.append(node('p', 'rr-notebook-output-note',
      'The code has changed. This preview shows the original saved output and does not run cells.'));
    outputs.forEach((output, index) => {
      if (output.kind === 'text') {
        region.append(node('pre', 'rr-notebook-output-text', output.text || ''));
      } else if (output.kind === 'image') {
        const source = imageSource(output);
        if (!source) {
          region.append(node('p', 'rr-notebook-output-note', 'This saved image cannot be displayed.'));
          return;
        }
        const figure = node('figure', 'rr-notebook-output-figure');
        const image = node('img', 'rr-notebook-output-image');
        image.alt = 'Saved image output ' + (index + 1) + ' for ' + context.label;
        image.loading = 'lazy';
        image.decoding = 'async';
        image.addEventListener('error', () => {
          image.replaceWith(node('p', 'rr-notebook-output-note', 'This saved image could not be decoded.'));
        }, {once: true});
        image.src = source;
        figure.append(image);
        region.append(figure);
      }
    });
    parent.append(region);
  }

  // Prefix/suffix matching is linear and keeps surrounding source lines neutral.
  function sourceLines(source, other) {
    const lines = source.split('\n');
    if (typeof other !== 'string') return {lines, first: 0, end: lines.length};
    const peer = other.split('\n');
    let first = 0, suffix = 0;
    while (first < lines.length && first < peer.length && lines[first] === peer[first]) first++;
    while (suffix < lines.length - first && suffix < peer.length - first &&
      lines[lines.length - 1 - suffix] === peer[peer.length - 1 - suffix]) suffix++;
    return {lines, first, end: lines.length - suffix};
  }

  function sourcePreview(source, otherSource, tone) {
    const pre = node('pre', 'rr-notebook-source');
    const code = node('code');
    const {lines, first, end} = sourceLines(source, otherSource);
    lines.forEach((line, index) => {
      const changed = tone && index >= first && index < end;
      const row = node('span', 'rr-notebook-source-line' + (changed ? ' rr-notebook-line-' + tone : ''));
      const number = node('span', 'rr-notebook-line-number', index + 1);
      number.setAttribute('aria-hidden', 'true');
      row.append(number, node('span', 'rr-notebook-line-text', line || '\u200b'));
      code.append(row);
    });
    pre.append(code);
    return pre;
  }

  function reviewedSource(context) {
    const {rows, actions, group, side, callback, options, root} = context;
    const pre = node('pre', 'rr-notebook-source rr-notebook-reviewed-source');
    const code = node('code');
    const actionMap = new Map(actions.map(action => [action.id, action]));
    const anchors = new Map();
    for (const row of rows) {
      if (!actionMap.has(row.actionId)) continue;
      const previous = anchors.get(row.actionId);
      if (!previous || (previous.side === 'before' && row.after !== undefined)) {
        anchors.set(row.actionId, {row, side: row.after === undefined ? 'before' : 'after'});
      }
    }
    for (const source of rows) {
      const text = source[side], action = actionMap.get(source.actionId);
      const pending = action?.decision === 'pending';
      const tone = pending && text !== undefined ? side === 'before' ? 'removed' : 'added' : '';
      const row = node('span', 'rr-notebook-source-line' + (tone ? ' rr-notebook-line-' + tone : '') +
        (text === undefined ? ' rr-notebook-source-spacer' : ''));
      row.dataset.notebookSourceRow = source.id;
      row.dataset.notebookSourceSide = side;
      const number = node('span', 'rr-notebook-line-number', source[side + 'Line'] ?? '');
      number.setAttribute('aria-hidden', 'true');
      row.append(number, node('span', 'rr-notebook-line-text', text === undefined || text === '' ? '\u200b' : text));
      const anchor = action && anchors.get(action.id);
      if (anchor?.row === source && anchor.side === side) {
        row.dataset.notebookSourceAction = action.id;
        row.dataset.notebookSourceDecision = action.decision;
        const line = source.afterLine ?? source.beforeLine;
        row.append(controls(action, 'source line ' + (line ?? '') + ' in ' + context.label, callback,
          options, root, {kind: action.kind === 'block' ? 'block' : 'line', groupId: group.id}));
      } else row.append(node('span', 'rr-notebook-line-actions-placeholder'));
      code.append(row);
    }
    pre.append(code);
    return pre;
  }

  function cellPane(cell, other, label, context) {
    const pane = node('section', 'rr-notebook-pane' + (context.tone ? ' rr-notebook-pane-' + context.tone : ''));
    if (label) pane.append(node('div', 'rr-notebook-pane-label', label));
    if (!cell) {
      pane.classList.add('rr-notebook-pane-empty');
      pane.append(node('p', 'rr-notebook-empty', context.tone === 'removed' ? 'New cell' : 'Cell removed'));
      return pane;
    }
    const source = typeof cell.source === 'string' ? cell.source : '';
    const sourceView = () => context.rows ? reviewedSource(context) : sourcePreview(source, other?.source, context.tone);
    if (cell.kind === 'markdown') {
      const rendered = node('div', 'rr-notebook-markdown');
      try {
        if (typeof window.rrNotebookMarkdown?.render !== 'function') throw new Error('Markdown renderer unavailable');
        // This is the sole HTML sink: the bundled renderer disables raw HTML and
        // controls math, links, and image sources. Notebook strings never bypass it.
        rendered.innerHTML = window.rrNotebookMarkdown.render(source, cell.attachments || {});
      } catch {
        rendered.append(node('p', 'rr-notebook-output-note', 'Markdown preview is unavailable. The source is shown below.'));
      }
      pane.append(rendered);
      const details = node('details', 'rr-notebook-source-details');
      const key = context.sourceKey;
      details.dataset.notebookSourceDetails = key || '';
      details.append(node('summary', '', 'Markdown source'), sourceView());
      details.open = expandedSources.has(key) ? expandedSources.get(key)
        : Boolean(context.actions?.length || !rendered.childNodes.length || rendered.querySelector('.rr-notebook-output-note'));
      details.addEventListener('toggle', () => {
        if (details.isConnected) {
          expandedSources.set(key, details.open);
          requestAnimationFrame(() => alignSourceRows(context.root));
        }
      });
      pane.append(details);
    } else {
      pane.append(sourceView());
    }
    appendOutputs(pane, cell, context);
    return pane;
  }

  function controls(group, label, callback, options, root, scope = {}) {
    const inline = scope.kind === 'line' || scope.kind === 'block';
    const actions = node(inline ? 'span' : 'div', 'rr-notebook-actions' + (inline ? ' rr-notebook-line-actions' : ' rr-notebook-cell-actions'));
    actions.setAttribute('role', 'group');
    actions.setAttribute('aria-label', 'Review ' + label);
    const status = decisions.has(group.decision) ? group.decision : 'pending';
    const hasPending = Number.isInteger(group.pendingCount) ? group.pendingCount > 0 : status === 'pending';
    const hasReviewed = Number.isInteger(group.reviewedCount) ? group.reviewedCount > 0 : status !== 'pending';
    const unavailable = Boolean(options.busy || !options.trusted || options.blocked);
    const add = (text, decision, disabled, title, primary) => {
      const button = node('button', 'button ' + (primary ? 'button-accept' : 'button-secondary'), text);
      button.type = 'button';
      button.disabled = disabled;
      button.dataset.focusKey = inline ? 'notebook-line:' + scope.groupId + ':' + group.id + ':' + decision
        : 'notebook:' + group.id + ':' + decision;
      button.dataset.notebookAction = decision;
      button.setAttribute('aria-label', text + ' ' + label);
      button.title = typeof title === 'string' && title ? title : text + ' ' + label;
      button.addEventListener('click', () => {
        if (button.disabled) return;
        // A callback may trigger asynchronous persistence; prevent duplicate clicks.
        root.querySelectorAll('.rr-notebook-actions button').forEach(control => {control.disabled = true;});
        callback(inline ? scope.groupId : group.id, decision, inline ? group.id : undefined);
      });
      actions.append(button);
    };
    const suffix = inline ? (scope.kind === 'block' ? ' block' : '')
      : scope.kind === 'linked' ? ' all in linked cells' : scope.kind === 'metadata' ? ' metadata changes' : ' all in this cell';
    if (hasPending) {
      add('Accept' + suffix, 'accepted', unavailable || Boolean(options.closed || group.conflict),
        group.conflict || 'Apply the pending ' + (inline ? 'source change' : 'changes in ' + label), true);
      add('Ignore' + suffix, 'ignored', unavailable || Boolean(options.closed), 'Keep the original content for the pending ' + (inline ? 'source change' : 'changes in ' + label), false);
    }
    if (hasReviewed) {
      if (inline && status !== 'mixed') actions.append(node('span', 'rr-notebook-line-status badge ' + status,
        status === 'accepted' ? 'Accepted' : 'Ignored'));
      add('Undo' + suffix, 'pending', unavailable || Boolean(group.undoBlocked),
        group.undoBlocked || 'Return the reviewed ' + (inline ? 'source change' : 'changes in ' + label) + ' to pending', false);
    }
    return actions;
  }

  function render(notebook, layout, callback, options = {}) {
    const root = node('div', 'rr-notebook rr-notebook-' + (layout === 'sideBySide' ? 'side-by-side' : 'unified'));
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Notebook cell review');
    root.setAttribute('aria-busy', String(Boolean(options.busy)));
    const cells = Array.isArray(notebook?.cells) ? notebook.cells : [];
    const groups = new Map((notebook?.groups || []).map(group => [group.id, group]));
    const counts = new Map();
    for (const cell of cells) if (cell.groupId !== undefined) counts.set(cell.groupId, (counts.get(cell.groupId) || 0) + 1);
    const shown = new Set();
    if (notebook?.issue) {
      const issue = node('p', 'rr-notebook-issue', notebook.issue);
      issue.setAttribute('role', 'alert');
      root.append(issue);
    }
    let number = 0;
    for (const cell of cells) {
      const metadata = cell.kind === 'metadata' || (!cell.before && !cell.after);
      if (!metadata) number++;
      const group = groups.get(cell.groupId);
      const firstInGroup = group && !shown.has(group.id);
      const status = group && decisions.has(group.decision) ? group.decision : group ? 'pending' : 'unchanged';
      const article = node('article', 'rr-notebook-cell rr-notebook-cell-' + status);
      article.dataset.notebookCell = String(cell.id);
      const label = metadata ? (typeof cell.label === 'string' ? cell.label : 'Notebook metadata') : 'Cell ' + number;
      article.setAttribute('aria-label', label + ', ' + status);
      if (group) {
        if (firstInGroup) {
          article.dataset.notebookGroup = group.id;
          article.dataset.notebookDecision = status;
          article.dataset.notebookPending = String(Number.isInteger(group.pendingCount) ? group.pendingCount > 0 : status === 'pending');
          shown.add(group.id);
        } else article.dataset.notebookLinkedGroup = group.id;
      }
      const header = node('header', 'rr-notebook-cell-header');
      const heading = node('div', 'rr-notebook-cell-title');
      heading.append(node('h3', '', label));
      if (!metadata) {
        const kind = cell.after?.kind || cell.before?.kind || 'raw';
        heading.append(node('span', 'rr-notebook-cell-kind', kind === 'markdown' ? 'Markdown' : kind === 'code' ? 'Code' : 'Raw'));
      }
      header.append(heading);
      const state = node('div', 'rr-notebook-cell-state');
      if (group) {
        const change = metadata ? 'Metadata' : !cell.before ? 'Added' : !cell.after ? 'Removed' : 'Modified';
        state.append(node('span', 'rr-notebook-change-kind', change));
        state.append(node('span', 'badge ' + status, status.charAt(0).toUpperCase() + status.slice(1)));
      } else state.append(node('span', 'rr-notebook-unchanged-label', 'Unchanged'));
      header.append(state);
      if (firstInGroup) {
        const count = counts.get(group.id) || 1;
        const actionLabel = count > 1 ? count + ' linked cells starting at ' + label : label;
        header.append(controls(group, actionLabel, callback, {...options, blocked: options.blocked || notebook.issue}, root,
          {kind: count > 1 ? 'linked' : metadata ? 'metadata' : 'cell'}));
      }
      article.append(header);
      if (firstInGroup && counts.get(group.id) > 1) article.append(node('p', 'rr-notebook-linked-note',
        counts.get(group.id) + ' linked cells · Accept, Ignore, or Undo applies to this entire change.'));
      if (group && !firstInGroup) article.append(node('p', 'rr-notebook-linked-note', 'Linked to the review controls above.'));
      if (group?.conflict) {
        const conflict = node('p', 'rr-notebook-issue', typeof group.conflict === 'string' ? group.conflict : 'This change conflicts with the current notebook.');
        conflict.setAttribute('role', 'alert');
        article.append(conflict);
      }
      if (firstInGroup && typeof group?.explanation === 'string' && group.explanation.trim()) {
        const explanation = node('details', 'rr-notebook-explanation');
        explanation.append(node('summary', '', 'Show change explanation'), node('p', '', group.explanation));
        article.append(explanation);
      }
      if (metadata) {
        article.append(node('p', 'rr-notebook-metadata-note', 'This change affects notebook metadata or JSON formatting.'));
      } else {
        const panes = node('div', 'rr-notebook-panes');
        const sourceContext = group && Array.isArray(cell.sourceRows) && Array.isArray(cell.sourceActions)
          ? {rows: cell.sourceRows, actions: cell.sourceActions, group, callback,
            options: {...options, blocked: options.blocked || notebook.issue}, root} : {root};
        const context = (side, tone, previous) => ({...sourceContext, side, label, tone, previous,
          sourceKey: (options.filePath || '') + ':' + cell.id + ':' + side});
        const previous = Boolean(cell.before?.kind === 'code' && cell.after?.kind === 'code' &&
          cell.before.source !== cell.after.source && sameOutputs(cell.before, cell.after));
        if (group) {
          if (layout === 'sideBySide' || cell.before) panes.append(cellPane(cell.before, cell.after, 'Original', context('before', 'removed', false)));
          if (layout === 'sideBySide' || cell.after) panes.append(cellPane(cell.after, cell.before, 'Proposed', context('after', 'added', previous)));
        } else {
          const current = cell.after || cell.before;
          panes.append(cellPane(current, current, layout === 'sideBySide' ? 'Original' : '', context('before', '', false)));
          if (layout === 'sideBySide') panes.append(cellPane(current, current, 'Proposed', context('after', '', false)));
        }
        article.append(panes);
      }
      root.append(article);
    }
    if (!cells.length) root.append(node('p', 'rr-notebook-empty', 'This notebook has no cells to display.'));
    requestAnimationFrame(() => alignSourceRows(root));
    return root;
  }

  function alignSourceRows(root) {
    if (!root?.isConnected) return;
    const rows = root.querySelectorAll('.rr-notebook-reviewed-source .rr-notebook-source-line');
    for (const row of rows) row.style.minHeight = '';
    if (!root.classList.contains('rr-notebook-side-by-side')) return;
    for (const cell of root.querySelectorAll('.rr-notebook-cell')) {
      const markdown = Array.from(cell.querySelectorAll('.rr-notebook-markdown'));
      for (const content of markdown) content.style.minHeight = '';
      if (markdown.length === 2) {
        const height = Math.max(...markdown.map(content => content.getBoundingClientRect().height));
        for (const content of markdown) content.style.minHeight = height + 'px';
      }
      const pairs = new Map();
      for (const row of cell.querySelectorAll('[data-notebook-source-row]')) {
        if (!row.getClientRects().length) continue;
        const id = row.dataset.notebookSourceRow;
        if (!pairs.has(id)) pairs.set(id, []);
        pairs.get(id).push(row);
      }
      for (const pair of pairs.values()) {
        if (pair.length !== 2) continue;
        const height = Math.max(...pair.map(row => row.getBoundingClientRect().height));
        for (const row of pair) row.style.minHeight = height + 'px';
      }
    }
  }

  window.rrNotebook = {render, layout: alignSourceRows};
})();
