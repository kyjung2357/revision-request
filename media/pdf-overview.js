// The track covers the entire document, even when only nearby pages are painted.
export function createPdfOverview(scroll, rail) {
  const bar = rail.parentElement;
  const up = bar.querySelector('#scroll-up'), down = bar.querySelector('#scroll-down');
  const line = 22;
  const thumb = rail.querySelector('.change-scrollbar-thumb');
  const layer = rail.querySelector('.change-markers');
  const markers = new Map();
  let maximum = 0, travel = 0, lastJump, drag, frame = 0;

  function updateThumb() {
    const top = Math.max(0, Math.min(maximum, scroll.scrollTop));
    thumb.style.transform = 'translateY(' + (maximum ? travel * top / maximum : 0) + 'px)';
    rail.setAttribute('aria-valuenow', String(Math.round(top)));
    up.disabled = top <= 0;
    down.disabled = top >= maximum - .5;
  }

  function measure() {
    frame = 0;
    const height = rail.clientHeight, total = scroll.scrollHeight, viewport = scroll.clientHeight;
    if (!height || !total) return;
    maximum = Math.max(0, total - viewport);
    const thumbHeight = Math.min(height, Math.max(24, height * viewport / total));
    travel = height - thumbHeight;
    thumb.hidden = !maximum;
    thumb.style.height = thumbHeight + 'px';
    rail.setAttribute('aria-valuemax', String(maximum));
    updateThumb();

    // Read layout once per changed page, before writing marker styles.
    const boxes = new Map();
    for (const {page} of markers.values()) {
      if (!boxes.has(page)) boxes.set(page, {top: page.offsetTop, height: page.offsetHeight});
    }
    for (const [node, marker] of markers) {
      const box = boxes.get(marker.page);
      const size = Math.max(3, marker.height * box.height * height / total);
      marker.y = box.top + marker.top * box.height;
      node.style.top = Math.max(0, Math.min(height - size, marker.y * height / total)) + 'px';
      node.style.height = size + 'px';
    }
  }
  function layout() {
    if (!frame) frame = requestAnimationFrame(measure);
  }

  function load(overview, pages, manifest) {
    drag = lastJump = null;
    markers.clear();
    const fragment = document.createDocumentFragment();
    const entries = new Map(manifest?.entries.map(entry => [entry.id, entry]));
    for (const {entryId, page, top, height} of overview?.markers ?? []) {
      const entry = entries.get(entryId), request = entry && manifest.request.request[entry.index];
      if (!request || !pages[page]) continue;
      const node = document.createElement('div');
      node.dataset.overviewTarget = entryId;
      markers.set(node, {entry, request, top, height, page: pages[page].node, y: 0});
      fragment.append(node);
    }
    layer.replaceChildren(fragment);
    layout();
  }

  function updateDecisions(decisions) {
    for (const [node, marker] of markers) {
      const {entry, request} = marker, value = decisions[entry.id];
      if (value === marker.value) continue;
      marker.value = value;
      const pending = value === 'pending';
      const removed = pending ? !!request.before : value === 'ignored';
      const added = pending ? !!request.after : value === 'accepted';
      node.className = 'change-scrollbar-marker' + (removed ? ' removed' : '') +
        (added ? ' added' : '') + (pending ? '' : ' resolved');
      node.title = 'Change ' + (entry.index + 1) + ', page ' + marker.page.dataset.pageNumber + ', ' + value;
    }
  }

  function jump(event) {
    // Closely spaced controls can project onto the same pixel. A repeated
    // click visits each of them without moving the markers off their pages.
    const hits = document.elementsFromPoint(event.clientX, event.clientY).filter(node => markers.has(node)).reverse();
    if (!hits.length) return;
    lastJump = hits[(hits.indexOf(lastJump) + 1) % hits.length];
    const target = markers.get(lastJump);
    scroll.scrollTop = target.y - Math.min(40, scroll.clientHeight / 4);
  }

  rail.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    rail.focus({preventScroll: true});
    const marker = markers.has(event.target);
    if (!marker && event.target !== thumb && travel) {
      const position = event.clientY - rail.getBoundingClientRect().top - thumb.clientHeight / 2;
      scroll.scrollTop = maximum * position / travel;
    }
    drag = {id: event.pointerId, top: scroll.scrollTop, y: event.clientY, marker};
    rail.setPointerCapture(event.pointerId);
  });
  rail.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.id || !travel) return;
    const dy = event.clientY - drag.y;
    if (drag.marker && Math.abs(dy) < 3) return;
    drag.marker = false;
    scroll.scrollTop = drag.top + maximum * dy / travel;
  });
  rail.addEventListener('pointerup', event => {
    if (event.pointerId !== drag?.id) return;
    if (drag.marker) jump(event);
    drag = null;
  });
  rail.addEventListener('lostpointercapture', event => {
    if (event.pointerId === drag?.id) drag = null;
  });
  function bindArrow(button, delta) {
    let timer;
    const stop = () => clearTimeout(timer);
    const step = () => { scroll.scrollTop += delta; };
    function repeat() {
      if (button.disabled) return;
      step();
      timer = setTimeout(repeat, 50);
    }
    button.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      rail.focus({preventScroll: true});
      button.setPointerCapture(event.pointerId);
      step();
      timer = setTimeout(repeat, 350);
    });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) button.addEventListener(type, stop);
    window.addEventListener('blur', stop);
    // Keyboard and assistive clicks have no preceding pointerdown.
    button.addEventListener('click', event => { if (event.detail === 0) step(); });
  }
  bindArrow(up, -line);
  bindArrow(down, line);
  bar.addEventListener('wheel', event => {
    if (event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    scroll.scrollTop += event.deltaY * (event.deltaMode === 1 ? line : event.deltaMode === 2 ? scroll.clientHeight : 1);
  }, {passive: false});
  rail.addEventListener('keydown', event => {
    const top = scroll.scrollTop, step = scroll.clientHeight * .9;
    const next = {ArrowUp: top - line, ArrowDown: top + line, PageUp: top - step, PageDown: top + step, Home: 0, End: maximum}[event.key];
    if (typeof next !== 'number') return;
    event.preventDefault();
    scroll.scrollTop = next;
  });
  scroll.addEventListener('scroll', updateThumb, {passive: true});
  const observer = new ResizeObserver(layout);
  observer.observe(scroll);
  observer.observe(rail);
  return {load, updateDecisions, layout};
}
