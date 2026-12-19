// Find in the visible comparison. Keep search outside the document renderer:
// highlighting must not replace source spans, edit a draft or change its selection.
window.createReviewFind = function createReviewFind(root, beforeOpen, onFocusChange) {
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

  let cells, hits = [], current = 0, marked, returnFocus, frame;
  const surfaces = '.code-text, .rr-notebook-line-text, .rr-notebook-output-text, .rr-notebook-markdown';
  // Scope whole blocks, including both sides and every row of a multiline change.
  const changeBlocks = '.hunk, .pending-editor-fallback, [data-notebook-group], [data-notebook-linked-group]';
  function readCells() {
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

  function search(reset) {
    cancelAnimationFrame(frame);
    frame = 0;
    const last = reset ? null : hits[current];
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
        for (const match of cell.text.matchAll(regex)) {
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
  function open() {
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
    input.focus({preventScroll: true});
    input.select();
    search(opening || oldQuery !== input.value);
  }
  function close(restore = true) {
    if (bar.hidden) return;
    cancelAnimationFrame(frame);
    frame = 0;
    CSS.highlights.delete('rr-matches');
    CSS.highlights.delete('rr-current');
    marked?.classList.remove('rr-find-active');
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
  root.addEventListener('toggle', refresh, true);
  window.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    const command = event.ctrlKey || event.metaKey;
    if (command && !event.altKey && !event.shiftKey && (event.code === 'KeyF' || event.key.toLowerCase() === 'f')) {
      event.preventDefault(); event.stopImmediatePropagation(); open();
      return;
    }
    if (bar.hidden) return;
    const inside = bar.contains(event.target);
    if (event.key === 'Escape' && (inside || !root.querySelector('.review-action-menu,.why-popover,.completion-dialog'))) {
      event.preventDefault(); event.stopImmediatePropagation(); close(inside);
    } else if (!command && !event.altKey && (event.key === 'F3' || (event.target === input && event.key === 'Enter'))) {
      event.preventDefault(); event.stopImmediatePropagation(); move(event.shiftKey ? -1 : 1);
    } else if (inside && !event.altKey && (command
      ? ['a', 'c', 'v', 'x', 'y', 'z', 'arrowleft', 'arrowright', 'backspace', 'delete', 'home', 'end'].includes(event.key.toLowerCase())
      : event.key.length === 1 || ['Enter', 'Tab', 'Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key))) {
      // Keep text editing local while allowing workbench commands like Ctrl+P.
      event.stopImmediatePropagation();
    }
  }, true);
  return {open, refresh, close, focused: () => bar.contains(document.activeElement)};
};
