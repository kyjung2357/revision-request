// Find in the visible comparison. Keep search outside the document renderer:
// highlighting must not replace source spans, edit a draft or change its selection.
window.createReviewFind = function createReviewFind(root, beforeOpen, onFocusChange, proposals) {
  'use strict';

  function part(tag, className, parent) {
    const node = document.createElement(tag);
    node.className = className;
    parent.append(node);
    return node;
  }
  function icon(parent, path) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 20 20');
    svg.setAttribute('aria-hidden', 'true');
    const shape = document.createElementNS(svg.namespaceURI, 'path');
    shape.setAttribute('d', path);
    svg.append(shape);
    parent.append(svg);
  }
  function button(parent, id, title, action) {
    const node = part('button', 'rr-find-button', parent);
    node.id = 'rr-find-' + id;
    node.type = 'button';
    node.title = title;
    node.setAttribute('aria-label', title);
    node.addEventListener('click', action);
    return node;
  }
  const bar = part('section', 'rr-find', document.body);
  bar.hidden = true;
  bar.setAttribute('role', 'search');
  bar.setAttribute('aria-label', 'Find in review');
  const expand = button(bar, 'toggle', 'Toggle Replace (Ctrl+H)', () => {
    expandReplace(row.hidden);
    search(true, true);
    (row.hidden ? input : replacement).focus({preventScroll: true});
  });
  expand.setAttribute('aria-expanded', 'false');
  icon(expand, 'M7 4.5 12.5 10 7 15.5');
  const field = part('div', 'rr-find-field', bar);
  icon(field, 'M14.2 8.6a5.6 5.6 0 1 1-11.2 0 5.6 5.6 0 0 1 11.2 0ZM12.6 12.6 17 17');
  const input = part('input', 'rr-find-input', field);
  input.id = 'rr-find-input';
  input.type = 'text';
  input.placeholder = 'Find in review';
  input.setAttribute('aria-label', input.placeholder);
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.maxLength = 4096;
  const matchCase = button(field, 'case', 'Match case', toggle);
  matchCase.textContent = 'Aa';
  const word = button(field, 'word', 'Match whole word', toggle);
  word.textContent = 'ab';
  const changesOnly = button(field, 'rr', 'Search only in .rr change blocks', toggle);
  changesOnly.textContent = '.rr';
  for (const option of [matchCase, word, changesOnly]) option.setAttribute('aria-pressed', 'false');
  const count = part('output', 'rr-find-count', bar);
  count.id = 'rr-find-count';
  count.setAttribute('aria-live', 'polite');
  count.setAttribute('aria-atomic', 'true');
  input.setAttribute('aria-describedby', count.id);
  const previous = button(bar, 'prev', 'Previous match (Shift+Enter)', () => move(-1));
  const next = button(bar, 'next', 'Next match (Enter)', () => move(1));
  const dismiss = button(bar, 'close', 'Close (Esc)', () => close());
  icon(previous, 'M10 16.5v-13M4.5 9 10 3.5 15.5 9');
  icon(next, 'M10 3.5v13M4.5 11l5.5 5.5 5.5-5.5');
  icon(dismiss, 'M4.5 4.5l11 11M15.5 4.5l-11 11');

  const row = part('div', 'rr-replace-row', bar);
  row.id = 'rr-replace-row';
  row.hidden = true;
  expand.setAttribute('aria-controls', row.id);
  const box = part('div', 'rr-find-field', row);
  icon(box, 'M3 5h8a4 4 0 0 1 0 8H4m3.5-3.5L4 13l3.5 3.5');
  const replacement = part('input', 'rr-find-input', box);
  replacement.id = 'rr-replace-input';
  replacement.type = 'text';
  replacement.placeholder = 'Replace with';
  replacement.setAttribute('aria-label', 'Replace with in pending .rr proposals');
  replacement.autocomplete = 'off';
  replacement.spellcheck = false;
  replacement.maxLength = input.maxLength;
  const one = button(row, 'replace', 'Replace this match (Enter)', () => replace(false));
  const all = button(row, 'replace-all', 'Replace all matches in pending .rr proposals (Ctrl+Enter)', () => replace(true));
  one.textContent = 'Replace';
  all.textContent = 'Replace All';
  const note = part('div', 'rr-replace-note', row);
  note.setAttribute('role', 'status');
  let savedScope, pending, feedback = '', failed = false;

  function expandReplace(enabled) {
    if (enabled === !row.hidden) return;
    if (enabled) {
      savedScope = changesOnly.ariaPressed;
      proposals.prepare();
    }
    row.hidden = !enabled;
    root.classList.toggle('rr-replacing', enabled);
    expand.setAttribute('aria-expanded', String(enabled));
    changesOnly.ariaPressed = enabled ? 'true' : savedScope;
    changesOnly.disabled = enabled;
    changesOnly.title = enabled ? 'Replace only in pending .rr proposals' : changesOnly.getAttribute('aria-label');
    cells = null;
  }

  function updateButtons() {
    if (row.hidden) return;
    const {blocked} = proposals.context();
    one.disabled = all.disabled = Boolean(pending || blocked || !hits.length);
    note.classList.toggle('error', failed && !pending);
    note.title = note.textContent = pending ? 'Saving changes to .rr…' :
      (failed && feedback) || blocked || feedback || 'Pending .rr proposals only';
  }

  // The right column can include original text on either side of a compact
  // replacement. Keep its full line for word boundaries, but restrict matches
  // to the actual after field, using the same UTF-16 offsets as DOM ranges.
  function proposalCells() {
    const {file, revision, blocked} = proposals.context();
    if (blocked) return [];
    const hunks = new Map(file.hunks.map(hunk => [hunk.id, hunk]));
    const result = [];
    for (const block of root.querySelectorAll('.hunk-pending:not(.hunk-conflict)')) {
      const hunk = hunks.get(block.dataset.overviewHunk);
      const span = hunk?.proposalRange;
      if (!span || hunk.conflict || (hunk.decision && hunk.decision !== 'pending') || !hunk.newLines) continue;
      const draft = hunk.draftAfter;
      let base = 0;
      for (const node of block.querySelectorAll('.right.added .code-text')) {
        const text = node.dataset.emptyLine ? '' : node.textContent;
        const end = base + text.length;
        if (base < span.end && end > span.start && text && draft.slice(base, end) === text) {
          result.push({node, text, hunk, revision, base, from: Math.max(0, span.start - base), to: span.end - base});
        }
        base = end + 1;
      }
    }
    return result;
  }

  function replace(every) {
    if (row.hidden || pending) return;
    if (frame) search(false);
    const {file, revision, blocked} = proposals.context();
    if (blocked || !hits.length || hits[current].cell.revision !== revision) {
      refresh();
      return;
    }
    // Build each new draft from the same snapshot. Neither $ nor backslashes
    // have substitution semantics, and a replacement is never searched again.
    const value = replacement.value;
    const updates = new Map();
    let total = 0, growth = 0;
    for (const hit of every ? hits : [hits[current]]) {
      const {cell, offset, length} = hit;
      if (cell.text.slice(offset, offset + length) === value) continue;
      growth += value.length - length;
      if (growth > 5 * 1024 * 1024) {
        failed = true;
        feedback = 'The replacement exceeds the 5 MiB text limit.';
        updateButtons();
        return;
      }
      const {id, draftAfter} = cell.hunk;
      let change = updates.get(id);
      if (!change) {
        change = {parts: [], cursor: 0, draftAfter};
        updates.set(id, change);
      }
      const start = cell.base + offset;
      change.parts.push(draftAfter.slice(change.cursor, start), value);
      change.cursor = start + length;
      total++;
    }
    if (!total) {
      failed = false;
      feedback = 'No text changed.';
      if (!every) move(1);
      updateButtons();
      return;
    }
    const edits = Array.from(updates, ([hunkId, {parts, cursor, draftAfter}]) => {
      parts.push(draftAfter.slice(cursor));
      return {hunkId, draft: parts.join('')};
    });
    const replaceId = crypto.randomUUID();
    pending = {replaceId, total, remaining: hits.length - current - 1, every, query: input.value};
    replacement.focus({preventScroll: true});
    updateButtons();
    proposals.submit({type: 'replacePending', filePath: file.path, revision, replaceId, edits});
  }

  function finishReplace(message) {
    if (!pending || pending.replaceId !== message.replaceId) return false;
    const {total, remaining, every, query} = pending;
    pending = null;
    failed = !message.ok;
    feedback = failed ? message.error || 'Could not replace text in .rr.' :
      'Replaced ' + total + (total === 1 ? ' match' : ' matches') + ' in pending .rr proposals.';
    cells = null;
    if (!bar.hidden && !row.hidden) {
      search(false);
      if (!failed && !every && query === input.value && hits.length) {
        // Advance past the replacement, even when it contains the query.
        current = Math.max(0, hits.length - remaining) % hits.length;
        show(true);
      }
    }
    return true;
  }

  let cells, hits = [], current = 0, marked, returnFocus, frame;
  const surfaces = '.code-text, .rr-notebook-line-text, .rr-notebook-output-text, .rr-notebook-markdown';
  // Scope whole blocks, including both sides and every row of a multiline change.
  const changeBlocks = '.hunk, .pending-editor-fallback, [data-notebook-group], [data-notebook-linked-group]';
  function readCells() {
    if (!row.hidden) return proposalCells();
    const result = [];
    const selector = changesOnly.ariaPressed === 'true' ? ':is(' + changeBlocks + ') :is(' + surfaces + ')' : surfaces;
    for (const cell of root.querySelectorAll(selector)) {
      // The transparent textarea and its highlighted mirror describe the
      // same text. Use only the mirror, even when it is inert.
      if (cell.closest('details:not([open])') || !cell.getClientRects().length) continue;
      if (cell.matches('.rr-notebook-markdown')) {
        const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const node = walker.currentNode;
          if (!node.parentElement.closest('annotation, .katex-mathml') && node.data.trim()) {
            result.push({node, text: node.data});
          }
        }
      } else {
        result.push({node: cell, text: cell.textContent});
      }
    }
    return result;
  }

  // A literal match can span several word-level edit highlights.
  function rangeAt(hit) {
    if (hit.range) return hit.range;
    const {cell, offset, length} = hit;
    const range = new Range();
    if (cell.node.nodeType === Node.TEXT_NODE) {
      range.setStart(cell.node, offset);
      range.setEnd(cell.node, offset + length);
    } else {
      const walker = document.createTreeWalker(cell.node, NodeFilter.SHOW_TEXT);
      let start = 0;
      while (walker.nextNode()) {
        const node = walker.currentNode, end = start + node.length;
        if (start <= offset && offset < end) range.setStart(node, offset - start);
        if (offset + length <= end) { range.setEnd(node, offset + length - start); break; }
        start = end;
      }
    }
    return hit.range = range;
  }

  function show(reveal) {
    marked?.classList.remove('rr-find-active');
    const hit = hits[current];
    const missing = !hit && Boolean(input.value);
    bar.classList.toggle('rr-find-missing', missing);
    previous.disabled = next.disabled = !hit;
    updateButtons();
    count.textContent = hit ? (current + 1) + ' of ' + hits.length : missing ? 'No results' : '';
    if (!hit) { CSS.highlights.delete('rr-current'); return; }
    const range = rangeAt(hit);
    marked = range.startContainer.parentElement.closest('.code-source, .rr-notebook-pane');
    marked?.classList.add('rr-find-active');
    const active = new Highlight(range);
    active.priority = 1;
    CSS.highlights.set('rr-current', active);
    if (!reveal) return;
    const scroll = root.querySelector('[data-scroll-area]');
    if (!scroll) return;
    const box = scroll.getBoundingClientRect(), rect = range.getBoundingClientRect();
    if (rect.top < box.top + 6 || rect.bottom > box.bottom - 6) {
      scroll.scrollTop += rect.top - box.top - (scroll.clientHeight - rect.height) / 2;
    }
  }

  function search(reset, keepMatch = false) {
    cancelAnimationFrame(frame);
    frame = 0;
    if (reset) { feedback = ''; failed = false; }
    const last = !reset || keepMatch ? hits[current] : null;
    hits = [];
    CSS.highlights.delete('rr-matches');
    if (input.value) {
      const literal = input.value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
      const boundary = '[\\p{L}\\p{M}\\p{N}_]';
      const pattern = word.ariaPressed === 'true' ? '(?<!' + boundary + ')' + literal + '(?!' + boundary + ')' : literal;
      const regex = new RegExp(pattern, matchCase.ariaPressed === 'true' ? 'gu' : 'giu');
      cells ??= readCells();
      const highlights = new Highlight();
      for (const cell of cells) {
        regex.lastIndex = cell.from ?? 0;
        for (const match of cell.text.matchAll(regex)) {
          if (cell.to !== undefined && match.index + match[0].length > cell.to) break;
          const hit = {cell, offset: match.index, length: match[0].length};
          hits.push(hit);
          // Limit simultaneous painted ranges, never the navigable results.
          if (hits.length <= 1500) highlights.add(rangeAt(hit));
        }
      }
      CSS.highlights.set('rr-matches', highlights);
    }
    const saved = last ? hits.findIndex(hit => hit.cell.node === last.cell.node && hit.offset === last.offset) : -1;
    current = saved >= 0 ? saved : reset ? 0 : Math.max(0, Math.min(current, hits.length - 1));
    show(reset);
  }

  function refresh() {
    cells = null;
    if (!bar.hidden && !row.hidden) updateButtons();
    if (!bar.hidden && input.value && !frame) frame = requestAnimationFrame(() => search(false));
  }
  function move(step) {
    if (frame) search(false);
    if (hits.length) {
      current = (current + step + hits.length) % hits.length;
      show(true);
    }
    input.focus({preventScroll: true});
  }
  function toggle(event) {
    const node = event.currentTarget;
    node.ariaPressed = String(node.ariaPressed !== 'true');
    if (node === changesOnly) cells = null;
    search(true);
    input.focus({preventScroll: true});
  }
  function open(withReplace = false) {
    const oldQuery = input.value;
    const active = document.activeElement;
    if (!bar.contains(active)) {
      returnFocus = active;
      const selection = window.getSelection();
      const text = active instanceof HTMLTextAreaElement ? active.value.slice(active.selectionStart, active.selectionEnd) :
        selection?.anchorNode && root.contains(selection.anchorNode) ? selection.toString() : '';
      if (text && text.length <= input.maxLength && !/[\r\n]/.test(text)) input.value = text;
    }
    if (!beforeOpen()) return;
    const opening = bar.hidden;
    bar.hidden = false;
    root.classList.add('rr-finding');
    expandReplace(withReplace);
    input.focus({preventScroll: true});
    input.select();
    search(true, !opening && oldQuery === input.value);
  }
  function close(restore = true) {
    if (bar.hidden) return;
    cancelAnimationFrame(frame);
    frame = 0;
    CSS.highlights.delete('rr-matches');
    CSS.highlights.delete('rr-current');
    marked?.classList.remove('rr-find-active');
    expandReplace(false);
    root.classList.remove('rr-finding');
    bar.hidden = true;
    if (restore) {
      const target = returnFocus?.isConnected ? returnFocus : root.querySelector('.pending-editor textarea');
      target?.focus({preventScroll: true});
    }
    cells = marked = returnFocus = null;
    hits = [];
  }

  field.addEventListener('click', event => {
    if (event.target === field) input.focus({preventScroll: true});
  });
  for (const type of ['focusin', 'focusout']) bar.addEventListener(type, event => {
    if (!bar.contains(event.relatedTarget)) onFocusChange();
  });
  input.addEventListener('input', () => search(true));
  replacement.addEventListener('input', () => { feedback = ''; failed = false; updateButtons(); });
  root.addEventListener('toggle', refresh, true);
  window.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    const command = event.ctrlKey || event.metaKey;
    const replaceKey = event.code === 'KeyH' || event.key.toLowerCase() === 'h';
    if (command && !event.altKey && !event.shiftKey && (replaceKey || event.code === 'KeyF' || event.key.toLowerCase() === 'f')) {
      event.preventDefault(); event.stopImmediatePropagation(); open(replaceKey);
      return;
    }
    if (bar.hidden) return;
    const inside = bar.contains(event.target);
    if (event.key === 'Escape' && (inside || !root.querySelector('.review-action-menu,.why-popover,.completion-dialog'))) {
      event.preventDefault(); event.stopImmediatePropagation(); close(inside);
    } else if (!row.hidden && event.key === 'Tab' && !command && !event.altKey &&
        (event.shiftKey ? event.target === replacement : event.target === input)) {
      event.preventDefault(); event.stopImmediatePropagation();
      const destination = event.shiftKey ? input : replacement;
      destination.focus({preventScroll: true});
      destination.select();
    } else if (event.target === replacement && event.key === 'Enter' && !event.altKey && !event.shiftKey) {
      event.preventDefault(); event.stopImmediatePropagation();
      if (!event.repeat) replace(command);
    } else if (!command && !event.altKey && (event.key === 'F3' || (event.target === input && event.key === 'Enter'))) {
      event.preventDefault(); event.stopImmediatePropagation(); move(event.shiftKey ? -1 : 1);
    } else if (inside && !event.altKey && (command
      ? ['a', 'c', 'v', 'x', 'y', 'z', 'arrowleft', 'arrowright', 'backspace', 'delete', 'home', 'end'].includes(event.key.toLowerCase())
      : event.key.length === 1 || ['Enter', 'Tab', 'Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key))) {
      // Keep text editing local while allowing workbench commands like Ctrl+P.
      event.stopImmediatePropagation();
    }
  }, true);
  return {open, refresh, close, finishReplace, focused: () => bar.contains(document.activeElement)};
};
