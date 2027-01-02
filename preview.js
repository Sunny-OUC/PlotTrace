/* PlotTrace hover preview — standalone module, no dependencies, no innerHTML, CSP friendly.
 * Public API: window.plotPreview = { init(post, getItem), reset() }.
 * init(post, getItem) is called once by ui.js:
 *   post(message)        forwards a message to the extension host
 *   getItem(index)       returns { path, modified } for a numeric item index
 * reset()                called whenever the graph is re-rendered (cancels + clears blob cache)
 *
 * Request: post({ type: 'preview', id: <numeric item index>, request: <numeric counter> })
 * Reply:   window message { type: 'preview', id, request, bytes: Uint8Array, size } (bytes null = unavailable)
 */
(function () {
  'use strict';

  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  var HOVER_DELAY = 400;
  var MAX_WIDTH = 640;
  var MAX_HEIGHT = 480;
  var MAX_VIEWPORT = 0.7;
  var VIEW_MARGIN = 8;
  var GAP = 10;
  var CACHE_MAX = 4;
  var BACKSLASH = String.fromCharCode(92);
  var MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

  var initialized = false;
  var postFn = null;
  var getItemFn = null;
  var card = null;
  var bodyEl = null;
  var imgEl = null;
  var metaEl = null;
  var nameEl = null;
  var factsEl = null;

  var active = null;      // current preview session { token, id, request, item, key, thumb, url, owned, phase, byteLength }
  var candidate = null;   // loaded .gthumb element currently under the pointer
  var hoverTimer = 0;
  var token = 0;
  var requestCounter = 0;
  var cache = new Map();  // id -> { key, url, width, height, size }
  var suppressed = false; // pointer is down (click/drag)
  var lastX = 0;
  var lastY = 0;
  var eventsBound = false;

  /* ---------------- small helpers ---------------- */

  function isFiniteNumber(n) {
    return typeof n === 'number' && isFinite(n);
  }

  function baseName(path) {
    var s = String(path || '');
    var cut = Math.max(s.lastIndexOf('/'), s.lastIndexOf(BACKSLASH));
    return cut >= 0 ? s.slice(cut + 1) : s;
  }

  function cacheKey(item) {
    var modified = item.modified === undefined || item.modified === null ? '' : String(item.modified);
    return String(item.path) + '|' + modified;
  }

  function formatSize(bytes) {
    if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return Math.round(bytes) + ' B';
    var kb = bytes / 1024;
    if (kb < 1024) return (kb >= 100 ? String(Math.round(kb)) : kb.toFixed(1)) + ' KB';
    var mb = kb / 1024;
    if (mb < 1024) return (mb >= 100 ? String(Math.round(mb)) : mb.toFixed(1)) + ' MB';
    var gb = mb / 1024;
    return (gb >= 100 ? String(Math.round(gb)) : gb.toFixed(1)) + ' GB';
  }

  function formatModified(modified) {
    var date = null;
    if (typeof modified === 'number' && isFinite(modified) && modified > 0) date = new Date(modified);
    else if (typeof modified === 'string' && modified) {
      var parsed = new Date(modified);
      if (isFinite(parsed.getTime())) date = parsed;
    }
    if (!date || !isFinite(date.getTime())) return '';
    try {
      var text = date.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
      return '修改于 ' + text;
    } catch (err) {
      return '';
    }
  }

  function mimeFor(path, bytes) {
    // Prefer magic bytes so the Blob decodes even if the extension is unusual.
    if (bytes && bytes.length >= 4) {
      if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
      if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
      if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
          bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
    }
    var name = baseName(path);
    var dot = name.lastIndexOf('.');
    var ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
    return MIME[ext] || 'application/octet-stream';
  }

  function toBytes(value) {
    if (!value) return null;
    if (typeof Uint8Array !== 'undefined' && value instanceof Uint8Array) return value;
    if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) return new Uint8Array(value);
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    if (Array.isArray(value)) return Uint8Array.from(value);
    if (typeof value === 'object' && typeof value.length === 'number') {
      try { return Uint8Array.from(value); } catch (err) { return null; }
    }
    return null;
  }

  function safeRevoke(url) {
    if (!url) return;
    try { URL.revokeObjectURL(url); } catch (err) { /* ignore */ }
  }

  function isCurrent(t) {
    return !!active && active.token === t;
  }

  /* ---------------- blob URL cache (bounded, revoked on reset/eviction) ---------------- */

  function cacheEvict(id) {
    var rec = cache.get(id);
    if (!rec) return;
    cache.delete(id);
    safeRevoke(rec.url);
  }

  function cacheTouch(id, rec) {
    cache.delete(id);
    cache.set(id, rec);
  }

  function cachePut(id, rec) {
    cacheEvict(id);
    cache.set(id, rec);
    while (cache.size > CACHE_MAX) {
      var oldest = cache.keys().next().value;
      if (oldest === id) break;
      cacheEvict(oldest);
    }
  }

  function clearCache() {
    cache.forEach(function (rec) { safeRevoke(rec.url); });
    cache.clear();
  }

  /* ---------------- preview card DOM ---------------- */

  function createCard() {
    card = document.createElement('div');
    card.className = 'plot-preview';
    card.id = 'plot-preview';
    card.setAttribute('role', 'tooltip');
    card.setAttribute('aria-hidden', 'true');
    card.hidden = true;

    bodyEl = document.createElement('div');
    bodyEl.className = 'plot-preview-body';

    var loading = document.createElement('div');
    loading.className = 'plot-preview-loading';
    var spinner = document.createElement('span');
    spinner.className = 'plot-preview-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    var loadingText = document.createElement('span');
    loadingText.className = 'plot-preview-loading-text';
    loadingText.textContent = '正在加载预览…';
    loading.append(spinner, loadingText);

    imgEl = document.createElement('img');
    imgEl.className = 'plot-preview-img';
    imgEl.alt = '';
    imgEl.draggable = false;
    imgEl.decoding = 'async';

    bodyEl.append(loading, imgEl);

    metaEl = document.createElement('div');
    metaEl.className = 'plot-preview-meta';
    nameEl = document.createElement('div');
    nameEl.className = 'plot-preview-name';
    factsEl = document.createElement('div');
    factsEl.className = 'plot-preview-facts';
    metaEl.append(nameEl, factsEl);

    card.append(bodyEl, metaEl);
    document.body.appendChild(card);
  }

  function hideCard() {
    if (!card) return;
    card.hidden = true;
    card.className = 'plot-preview';
    card.style.left = '';
    card.style.top = '';
    card.style.width = '';
    card.style.maxWidth = '';
    card.style.maxHeight = '';
    if (imgEl) {
      imgEl.onload = null;
      imgEl.onerror = null;
      imgEl.removeAttribute('src');
      imgEl.style.width = '';
      imgEl.style.height = '';
    }
    if (factsEl) factsEl.replaceChildren();
    if (nameEl) { nameEl.textContent = ''; nameEl.removeAttribute('title'); }
  }

  function setFacts(parts) {
    factsEl.replaceChildren();
    var labels = [];
    parts.forEach(function (part) { if (part) labels.push(part); });
    labels.forEach(function (label, i) {
      if (i > 0) {
        var sep = document.createElement('span');
        sep.className = 'plot-preview-sep';
        sep.setAttribute('aria-hidden', 'true');
        sep.textContent = '·';
        factsEl.append(sep);
      }
      var span = document.createElement('span');
      span.className = 'plot-preview-fact';
      span.textContent = label;
      factsEl.append(span);
    });
  }

  /* ---------------- sizing / placement ---------------- */

  function viewportCaps() {
    var vw = window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
    return {
      vw: vw,
      vh: vh,
      maxW: Math.max(1, Math.min(MAX_WIDTH, Math.floor(vw * MAX_VIEWPORT))),
      maxH: Math.max(1, Math.min(MAX_HEIGHT, Math.floor(vh * MAX_VIEWPORT)))
    };
  }

  function placeCard(thumb, caps) {
    var rect = thumb.getBoundingClientRect();
    var box = card.getBoundingClientRect();
    var w = box.width;
    var h = box.height;
    var vw = caps.vw;
    var vh = caps.vh;
    var spaceAbove = rect.top - GAP - VIEW_MARGIN;
    var spaceBelow = vh - rect.bottom - GAP - VIEW_MARGIN;
    var left = rect.left + (rect.width - w) / 2;
    var top = rect.top + (rect.height - h) / 2;
    if (vw - rect.right >= w + GAP + VIEW_MARGIN) left = rect.right + GAP;
    else if (rect.left >= w + GAP + VIEW_MARGIN) left = rect.left - GAP - w;
    else if (spaceAbove >= h) top = rect.top - GAP - h;
    else if (spaceBelow >= h) top = rect.bottom + GAP;
    else if (spaceBelow >= spaceAbove) top = rect.bottom + GAP;
    else top = rect.top - GAP - h;
    top = Math.max(VIEW_MARGIN, Math.min(vh - VIEW_MARGIN - h, top));
    left = Math.max(VIEW_MARGIN, Math.min(vw - VIEW_MARGIN - w, left));
    card.style.left = Math.round(left) + 'px';
    card.style.top = Math.round(top) + 'px';
  }

  function showLoading(thumb, item) {
    var caps = viewportCaps();
    card.className = 'plot-preview is-loading';
    card.hidden = false;
    card.style.maxWidth = caps.maxW + 'px';
    card.style.maxHeight = caps.maxH + 'px';
    card.style.width = Math.min(220, caps.maxW) + 'px';
    card.style.left = '0px';
    card.style.top = '0px';
    nameEl.textContent = baseName(item.path) || '(未命名)';
    nameEl.title = String(item.path);
    factsEl.replaceChildren();
    imgEl.removeAttribute('src');
    imgEl.style.width = '';
    imgEl.style.height = '';
    placeCard(thumb, caps);
  }

  function finishImage(t, url, nw, nh, sizeVal, byteLen) {
    if (!isCurrent(t)) return;
    var a = active;
    if (a.phase === 'ready') return;
    if (!(nw > 0 && nh > 0) || !a.thumb || !a.thumb.isConnected) { abortActive(); return; }
    var size = isFiniteNumber(sizeVal) && sizeVal >= 0 ? sizeVal : byteLen;
    a.phase = 'ready';
    a.width = nw;
    a.height = nh;
    a.size = size;

    nameEl.textContent = baseName(a.item.path) || '(未命名)';
    nameEl.title = String(a.item.path);
    setFacts([nw + ' × ' + nh, formatSize(size), formatModified(a.item.modified)]);

    // Measure the metadata block first, then fit the image inside the remaining box.
    var caps = viewportCaps();
    card.className = 'plot-preview is-measuring';
    card.style.width = '';
    card.style.maxWidth = caps.maxW + 'px';
    card.style.maxHeight = caps.maxH + 'px';
    var metaH = metaEl.offsetHeight || 0;
    var availW = Math.max(1, caps.maxW - 2);
    var availH = Math.max(32, caps.maxH - 2 - metaH);
    var scale = Math.min(availW / nw, availH / nh, 1);
    var dw = Math.max(1, Math.round(nw * scale));
    var dh = Math.max(1, Math.round(nh * scale));
    if (dw + 2 > caps.maxW) dw = Math.max(1, caps.maxW - 2);
    if (dh + 2 + metaH > caps.maxH) dh = Math.max(1, caps.maxH - 2 - metaH);
    imgEl.style.width = dw + 'px';
    imgEl.style.height = dh + 'px';
    imgEl.alt = '';
    card.className = 'plot-preview is-ready';

    if (a.owned) {
      a.owned = false;
      cachePut(a.id, { key: a.key, url: a.url, width: nw, height: nh, size: size });
    }
    placeCard(a.thumb, caps);
  }

  /* ---------------- session lifecycle ---------------- */

  function abortActive() {
    var a = active;
    active = null;
    token += 1;
    if (imgEl) { imgEl.onload = null; imgEl.onerror = null; }
    if (a && a.owned && a.url) safeRevoke(a.url);
    hideCard();
  }

  function attachImg(url, t, fresh, onReady, onFail) {
    var done = false;
    imgEl.onload = function () {
      if (done) return;
      done = true;
      if (!isCurrent(t)) { if (fresh) safeRevoke(url); return; }
      onReady();
    };
    imgEl.onerror = function () {
      if (done) return;
      done = true;
      if (!isCurrent(t)) { if (fresh) safeRevoke(url); return; }
      onFail();
    };
    imgEl.src = url;
    if (imgEl.complete && imgEl.naturalWidth > 0 && !done) imgEl.onload();
  }

  function beginPreview(thumb) {
    var id = Number(thumb.getAttribute('data-thumb-id'));
    if (!isFinite(id) || id < 0 || Math.floor(id) !== id) return;
    var item = null;
    try { item = getItemFn ? getItemFn(id) : null; } catch (err) { item = null; }
    if (!item || typeof item.path !== 'string' || !item.path) return;

    var key = cacheKey(item);
    var rec = cache.get(id);
    if (rec && rec.key !== key) { cacheEvict(id); rec = null; }
    if (active) abortActive();

    var myToken = ++token;
    active = {
      token: myToken,
      id: id,
      request: 0,
      item: { path: item.path, modified: item.modified },
      key: key,
      thumb: thumb,
      url: '',
      owned: false,
      phase: 'waiting',
      byteLength: 0
    };
    showLoading(thumb, active.item);

    if (rec) {
      cacheTouch(id, rec);
      active.phase = 'decoding';
      active.url = rec.url;
      active.owned = false;
      active.byteLength = rec.size || 0;
      attachImg(rec.url, myToken, false, function () {
        finishImage(myToken, rec.url, imgEl.naturalWidth || rec.width, imgEl.naturalHeight || rec.height, rec.size, rec.size || 0);
      }, function () {
        cacheEvict(id);
        if (isCurrent(myToken)) abortActive();
      });
      return;
    }

    var request = ++requestCounter;
    active.request = request;
    try {
      postFn({ type: 'preview', id: id, request: request });
    } catch (err) {
      if (isCurrent(myToken)) abortActive();
    }
  }

  /* ---------------- host reply ---------------- */

  function onMessage(event) {
    var msg = event && event.data;
    if (!msg || typeof msg !== 'object' || msg.type !== 'preview') return;
    var a = active;
    if (!a || a.phase !== 'waiting') return;
    if (msg.id !== a.id || msg.request !== a.request) return;
    var bytes = toBytes(msg.bytes);
    if (!bytes || !bytes.byteLength) { abortActive(); return; }
    var myToken = a.token;
    var url;
    try {
      url = URL.createObjectURL(new Blob([bytes], { type: mimeFor(a.item.path, bytes) }));
    } catch (err) {
      abortActive();
      return;
    }
    a.phase = 'decoding';
    a.url = url;
    a.owned = true;
    a.byteLength = bytes.byteLength;
    var size = isFiniteNumber(msg.size) && msg.size >= 0 ? msg.size : bytes.byteLength;
    attachImg(url, myToken, true, function () {
      finishImage(myToken, url, imgEl.naturalWidth, imgEl.naturalHeight, size, bytes.byteLength);
    }, function () {
      abortActive();
    });
  }

  /* ---------------- delegated hover ---------------- */

  function isLoadedThumb(el) {
    return !!el && el.nodeType === 1 && el.isConnected === true &&
      el.classList.contains('gthumb') && el.classList.contains('is-loaded');
  }

  function thumbFromEvent(e) {
    var t = e.target;
    if (!t || t.nodeType !== 1 || typeof t.closest !== 'function') return null;
    var direct = t.closest('image.gthumb, .gthumb');
    if (direct) return isLoadedThumb(direct) ? direct : null;
    var node = t.closest('.gnode.gartifact, .gartifact');
    if (!node) return null;
    var thumb = node.querySelector('image.gthumb.is-loaded');
    if (!thumb || !isLoadedThumb(thumb)) return null;
    var r = thumb.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return null;
    return thumb;
  }

  function pointInThumb(x, y, thumb) {
    var r = thumb.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  }

  function clearHoverTimer() {
    if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = 0; }
  }

  function cancelHover() {
    clearHoverTimer();
    candidate = null;
    abortActive();
  }

  function onPointerMove(e) {
    if (!initialized) return;
    if (e.pointerType === 'touch') return;
    if (e.buttons) {
      suppressed = true;
      cancelHover();
      return;
    }
    if (suppressed) suppressed = false; // pointerup was missed; buttons are released
    lastX = e.clientX;
    lastY = e.clientY;
    var thumb = thumbFromEvent(e);
    if (thumb === candidate) return;
    candidate = thumb;
    clearHoverTimer();
    abortActive();
    if (!thumb) return;
    hoverTimer = setTimeout(function () {
      hoverTimer = 0;
      if (!initialized || suppressed || candidate !== thumb) return;
      if (!isLoadedThumb(thumb) || !pointInThumb(lastX, lastY, thumb)) return;
      beginPreview(thumb);
    }, HOVER_DELAY);
  }

  function onPointerDown(e) {
    if (e.pointerType === 'touch') { cancelHover(); return; }
    suppressed = true;
    cancelHover();
  }

  function onPointerUp() {
    suppressed = false;
  }

  function onPointerCancel() {
    suppressed = false;
    cancelHover();
  }

  function onPointerLeave() {
    cancelHover();
  }

  function onScroll() {
    cancelHover();
  }

  function onWheel() {
    cancelHover();
  }

  function onResize() {
    cancelHover();
  }

  function onBlur() {
    suppressed = false;
    cancelHover();
  }

  function onDragStart() {
    cancelHover();
  }

  function onKeyDown() {
    cancelHover();
  }

  function onVisibility() {
    if (document.hidden) { suppressed = false; cancelHover(); }
  }

  function onPageHide() {
    cancelHover();
    clearCache();
  }

  /* ---------------- public API ---------------- */

  function bindEvents() {
    if (eventsBound) return;
    eventsBound = true;
    window.addEventListener('message', onMessage);
    document.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerCancel, true);
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('wheel', onWheel, { capture: true, passive: true });
    window.addEventListener('resize', onResize);
    window.addEventListener('blur', onBlur);
    window.addEventListener('dragstart', onDragStart, true);
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('visibilitychange', onVisibility);
    if (document.documentElement) {
      document.documentElement.addEventListener('pointerleave', onPointerLeave);
      document.documentElement.addEventListener('mouseleave', onPointerLeave);
    }
  }

  function init(postFnArg, getItemArg) {
    if (typeof postFnArg === 'function') postFn = postFnArg;
    if (typeof getItemArg === 'function') getItemFn = getItemArg;
    if (initialized || !postFn || !getItemFn) return;
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', function () { if (!initialized) init(); }, { once: true });
      return;
    }
    createCard();
    bindEvents();
    initialized = true;
  }

  function reset() {
    if (!initialized) return;
    cancelHover();
    clearCache();
  }

  window.plotPreview = { init: init, reset: reset };
})();
