/* PlotTrace webview script — no dependencies, no innerHTML, CSP compliant. */
(function () {
  'use strict';

  var NS = 'http://www.w3.org/2000/svg';
  var DEFAULT_PAGE_SIZE = 8;
  var PAGE_SIZES = [4, 6, 8, 9, 12, 16, 20, 24];
  var PAGE_COLS = { 4: 2, 6: 3, 8: 3, 9: 3, 12: 4, 16: 4, 20: 5, 24: 6 };
  var THUMB_BATCH = 8;
  var THUMB_TIMEOUT = 30000;      // whole display batch budget; re-armed while the host queue makes progress
  var RASTER_TIMEOUT = 20000;     // per-image decode + PNG encode guard (reply bytes:null when exceeded)
  var RASTER_MAX_W = 420;
  var RASTER_MAX_H = 270;
  var READY_TIMEOUT = 90000;
  var RASTER = new Set(['png', 'jpg', 'jpeg', 'webp']);
  var THEME_KEY = 'plottrace.theme';
  var TYPE_FILTERS = [
    { key: 'all', label: '全部' },
    { key: 'image', label: '图片' },
    { key: 'svg', label: 'SVG' },
    { key: 'pdf', label: 'PDF' },
    { key: 'csv', label: 'CSV' }
  ];
  var SORT_OPTIONS = [
    { key: 'smart', label: '智能排序', title: '按时间排列同一脚本近期生成的批次' },
    { key: 'modified', label: '修改时间', title: '严格按修改时间排序；缺少修改时间的条目始终排最后' },
    { key: 'name', label: '文件名', title: '按文件名自然排序，例如 run_2 排在 run_10 前面' },
    { key: 'script', label: '来源脚本', title: '按首个来源脚本分组，组内按文件名自然排序；未匹配来源的产物始终排最后' }
  ];
  var SORT_KEYS = SORT_OPTIONS.map(function (o) { return o.key; });
  var NATURAL = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
  var REDUCED_MOTION = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  var api = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
  var vscode = {
    postMessage: function (m) { if (api) api.postMessage(m); },
    getState: function () {
      try { return api && typeof api.getState === 'function' ? api.getState() : null; }
      catch (err) { return null; }
    },
    setState: function (value) {
      try { if (api && typeof api.setState === 'function') api.setState(value); }
      catch (err) { /* state unavailable */ }
    }
  };

  var state = {
    items: [],
    errors: [],
    loaded: false,
    loading: true,
    hostError: '',
    dismissed: '',
    query: '',
    source: '',
    terms: [],
    type: 'all',
    directory: '',
    page: 1,
    sort: 'smart',
    sortDir: 'desc',
    pageSize: DEFAULT_PAGE_SIZE,
    theme: 'dark',
    thumbUrls: new Map(),
    thumbRequested: new Set(),
    thumbFailed: new Set()
  };

  var dom = {};
  var graph = null;
  var drag = null;
  var thumbBatches = [];
  var thumbEpoch = 0;
  var rasterChain = Promise.resolve();
  var waitTimer = 0;
  var searchTimer = 0;
  var themeAnnounceTimer = 0;
  var hostThemeSeen = false;
  var composing = false;

  /* ---------------- tiny DOM helpers (never innerHTML) ---------------- */

  function $(id) { return document.getElementById(id); }

  function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }

  function appendChildren(el, children) {
    for (var i = 0; i < children.length; i++) {
      var c = children[i];
      if (c === null || c === undefined || c === false) continue;
      if (Array.isArray(c)) { appendChildren(el, c); continue; }
      el.append(c);
    }
  }

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') el.className = v;
        else if (k === 'dataset') Object.keys(v).forEach(function (d) { el.dataset[d] = String(v[d]); });
        else el.setAttribute(k, v === true ? '' : String(v));
      });
    }
    appendChildren(el, Array.prototype.slice.call(arguments, 2));
    return el;
  }

  function svgEl(tag, attrs) {
    var el = document.createElementNS(NS, tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        el.setAttribute(k, String(v));
      });
    }
    return el;
  }

  function icon(name, cls) {
    var svg = svgEl('svg', { class: 'icon' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true', focusable: 'false' });
    svg.append(svgEl('use', { href: '#i-' + name }));
    return svg;
  }

  function post(message) {
    try { vscode.postMessage(message); } catch (err) { /* host channel unavailable */ }
  }

  /* ---------------- theme (manual light/dark, persisted + mirrored to host) ---------------- */

  function normalizeTheme(value) {
    return value === 'light' || value === 'dark' ? value : '';
  }

  function readPersisted() {
    var out = {};
    try {
      var raw = window.localStorage.getItem(THEME_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') Object.keys(parsed).forEach(function (k) { out[k] = parsed[k]; });
      }
    } catch (err) { /* storage unavailable */ }
    var saved = vscode.getState();
    if (saved && typeof saved === 'object') Object.keys(saved).forEach(function (k) { out[k] = saved[k]; });
    return out;
  }

  // Merge partial options (theme, directory, sort, sortDir, pageSize) into persisted webview state.
  function persistOptions(patch) {
    var saved = readPersisted();
    Object.keys(patch).forEach(function (k) { saved[k] = patch[k]; });
    vscode.setState(saved);
    // Keep paths and searches in the panel only, not in shared preferences.
    var prefs = { theme: saved.theme, sort: saved.sort, sortDir: saved.sortDir, pageSize: saved.pageSize };
    try { window.localStorage.setItem(THEME_KEY, JSON.stringify(prefs)); } catch (err) { /* ignore */ }
  }

  function persistTheme(theme) { persistOptions({ theme: theme }); }

  function applyTheme(theme, persist, notify) {
    state.theme = theme;
    document.body.setAttribute('data-theme', theme);
    if (dom.themeToggle) {
      var label = theme === 'light' ? '切换到深色主题' : '切换到浅色主题';
      dom.themeToggle.setAttribute('aria-label', label);
      dom.themeToggle.title = label;
    }
    if (persist) persistTheme(theme);
    if (notify) post({ type: 'theme', theme: theme });
  }

  // The host broadcasts its saved theme on 'ready'. Only announce ours if that broadcast never arrives.
  function armThemeAnnounce() {
    if (themeAnnounceTimer) clearTimeout(themeAnnounceTimer);
    themeAnnounceTimer = setTimeout(function () {
      themeAnnounceTimer = 0;
      if (!hostThemeSeen) post({ type: 'theme', theme: state.theme });
    }, 1000);
  }

  function scrollTopSoft() {
    try { window.scrollTo({ top: 0, behavior: REDUCED_MOTION ? 'auto' : 'smooth' }); }
    catch (err) { window.scrollTo(0, 0); }
  }

  /* ---------------- data helpers ---------------- */

  function baseName(path) {
    var i = path.lastIndexOf('/');
    return i >= 0 ? path.slice(i + 1) : path;
  }

  function dirName(path) {
    var i = path.lastIndexOf('/');
    if (i > 0) return path.slice(0, i);
    if (i === 0) return '/';
    return '';
  }

  function extOf(path) {
    var base = baseName(path);
    var dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  }

  function categoryOf(path) {
    var ext = extOf(path);
    if (RASTER.has(ext)) return 'image';
    if (ext === 'svg' || ext === 'pdf' || ext === 'csv') return ext;
    return 'other';
  }

  function fitText(text, maxUnits) {
    // Keep identifying suffixes such as _hire / _lore.
    var chars = Array.from(String(text));
    function width(c) { return c.codePointAt(0) >= 0x2e80 ? 2 : 1; }
    if (chars.reduce(function (n, c) { return n + width(c); }, 0) <= maxUnits) return text;
    var start = '', end = '';
    var budget = maxUnits - 1;
    while (budget > 0) {
      var left = start.length <= end.length;
      var ch = left ? chars.shift() : chars.pop();
      budget -= width(ch);
      if (budget < 0) break;
      if (left) start += ch; else end = ch + end;
    }
    return start + '…' + end;
  }

  function normalizeItem(raw, index) {
    var src = raw && typeof raw === 'object' ? raw : {};
    var path = typeof src.path === 'string' && src.path ? src.path : '(未知路径)';
    var rawLinks = Array.isArray(src.links) ? src.links : [];
    var links = rawLinks.map(function (l) {
      var o = l && typeof l === 'object' ? l : {};
      return {
        source: typeof o.source === 'string' && o.source ? o.source : '(未知脚本)',
        method: typeof o.method === 'string' ? o.method : '',
        uncertain: !!o.uncertain
      };
    });
    var hay = path + ' ' + links.map(function (l) { return l.source; }).join(' ');
    var modified;
    if (typeof src.modified === 'number' && isFinite(src.modified)) modified = src.modified;
    else if (typeof src.modified === 'string' && src.modified.trim() !== '' && isFinite(Number(src.modified))) modified = Number(src.modified);
    return {
      index: index,
      path: path,
      name: baseName(path),
      modified: modified,
      script: links.length ? links[0].source : null,
      links: links,
      hay: hay.toLowerCase()
    };
  }

  // Parent directory of a workspace-relative path ('' = workspace root).
  function dirOf(path) {
    var d = dirName(path);
    return d === '/' ? '' : d;
  }

  function naturalCompare(a, b) {
    if (a === b) return 0;
    var c = NATURAL.compare(a, b);
    if (c !== 0) return c;
    return a < b ? -1 : a > b ? 1 : 0;
  }

  // Directory options: 全部 / 根目录 / indented hierarchy (parents before children), each with DIRECT child counts.
  // Only relative output paths supplied by this panel’s workspace scan are used.
  function setSource(path) {
    state.source = path;
    dom.sourceFilter.hidden = !path;
    dom.sourceFilter.title = path + " · 取消脚本筛选";
    dom.sourceFilter.firstElementChild.textContent = path;
    if (state.loaded) rebuildDirectories();
  }

  function matchesSource(item) {
    return !state.source || item.links.some(function (link) { return link.source === state.source; });
  }

  function rebuildDirectories() {
    var count = 0;
    var direct = new Map();
    var allDirs = new Set();
    state.items.forEach(function (item) {
      if (!matchesSource(item)) return;
      count++;
      var dir = dirOf(item.path);
      direct.set(dir, (direct.get(dir) || 0) + 1);
      var d = dir;
      while (d) {
        if (allDirs.has(d)) break;
        allDirs.add(d);
        d = dirOf(d);
      }
    });
    var nodes = Array.from(allDirs).map(function (p) {
      var segs = p.split('/');
      return { path: p, name: segs[segs.length - 1], depth: segs.length - 1, count: direct.get(p) || 0 };
    });
    nodes.sort(function (a, b) {
      var as = a.path.split('/'), bs = b.path.split('/');
      var n = Math.min(as.length, bs.length);
      for (var i = 0; i < n; i++) {
        var c = naturalCompare(as[i], bs[i]);
        if (c) return c;
      }
      return as.length - bs.length;
    });
    var options = [];
    var allOpt = new Option('全部目录（' + count + '）', '');
    allOpt.title = '显示所有目录中的产物';
    options.push(allOpt);
    var rootOpt = new Option('根目录（' + (direct.get('') || 0) + '）', '.');
    rootOpt.title = '仅显示工作区根目录下的直接产物';
    options.push(rootOpt);
    nodes.forEach(function (n) {
      var opt = new Option('\u00A0\u00A0'.repeat(n.depth) + (n.depth ? '└ ' : '') + n.name + '（' + n.count + '）', n.path);
      opt.title = n.path + ' · 仅直接子项 ' + n.count + ' 个';
      options.push(opt);
    });
    dom.directory.replaceChildren(...options);
    var next = options.some(function (o) { return o.value === state.directory; }) ? state.directory : '';
    selectDirectory(next);
  }

  function selectDirectory(value) {
    state.directory = dom.directory.value = value;
    var opt = dom.directory.selectedOptions[0];
    dom.directory.title = opt?.title || opt?.text || '全部目录';
    persistOptions({ directory: value });
  }

  function inDirectory(item) {
    if (!matchesSource(item)) return false;
    var dir = dirOf(item.path);
    if (state.directory === '') return true;
    if (state.directory === '.') return dir === '';
    return dir === state.directory; // exact direct children only, never descendants
  }

  // Scanner order is newest batch first.
  // Every ordering falls back to the original input index so equal keys stay stable and open/thumbnail ids keep working.
  function sortEntries(list) {
    var dir = state.sortDir === 'desc' ? -1 : 1;
    var mode = state.sort;
    var arr = list.slice();
    if (mode === 'smart') {
      if (dir > 0) arr.reverse();
      return arr;
    }
    arr.sort(function (a, b) {
      var c = 0;
      if (mode === 'modified') {
        var ah = Number.isFinite(a.modified), bh = Number.isFinite(b.modified);
        if (ah && bh) c = a.modified < b.modified ? -1 : a.modified > b.modified ? 1 : 0;
        else if (ah !== bh) return ah ? -1 : 1;   // missing modified time always last
        if (c !== 0) return c * dir;
        return a.index - b.index;
      }
      if (mode === 'name') {
        c = naturalCompare(a.name, b.name);
        if (c === 0) c = naturalCompare(a.path, b.path);
        if (c !== 0) return c * dir;
        return a.index - b.index;
      }
      // 'script': group by primary (first listed) source script; unmatched items always last.
      var as = a.script, bs = b.script;
      if (as === null || bs === null) {
        if (as === null && bs === null) {
          c = naturalCompare(a.name, b.name);
          if (c === 0) c = naturalCompare(a.path, b.path);
          if (c !== 0) return c * dir;
          return a.index - b.index;
        }
        return as === null ? 1 : -1;
      }
      c = naturalCompare(baseName(as), baseName(bs)) || naturalCompare(as, bs);
      if (c === 0) c = naturalCompare(a.name, b.name);
      if (c === 0) c = naturalCompare(a.path, b.path);
      if (c !== 0) return c * dir;
      return a.index - b.index;
    });
    return arr;
  }

  function filteredEntries() {
    var q = state.query.trim().toLowerCase();
    var terms = q ? Array.from(new Set(q.split(/\s+/).filter(Boolean))) : [];
    state.terms = terms;
    var type = state.type;
    var list = state.items.filter(function (it) {
      if (!inDirectory(it)) return false;
      if (type !== 'all' && categoryOf(it.path) !== type) return false;
      if (!terms.length) return true;
      for (var i = 0; i < terms.length; i++) {
        if (it.hay.indexOf(terms[i]) === -1) return false;
      }
      return true;
    });
    return sortEntries(list);
  }

  function pageList(cur, total) {
    if (total <= 7) {
      var all = [];
      for (var i = 1; i <= total; i++) all.push(i);
      return all;
    }
    var set = new Set([1, total, cur - 1, cur, cur + 1]);
    if (cur <= 3) { set.add(2); set.add(3); set.add(4); }
    if (cur >= total - 2) { set.add(total - 1); set.add(total - 2); set.add(total - 3); }
    var nums = Array.from(set).filter(function (n) { return n >= 1 && n <= total; }).sort(function (a, b) { return a - b; });
    var out = [];
    nums.forEach(function (n, idx) {
      if (idx > 0 && n - nums[idx - 1] > 1) out.push(0);
      out.push(n);
    });
    return out;
  }

  /* ---------------- hosting protocol ---------------- */

  function sendOpen(itemIndex, linkIndex) {
    if (!isFinite(itemIndex) || itemIndex < 0 || itemIndex >= state.items.length) return;
    var msg = { type: 'open', id: Math.trunc(itemIndex) };
    if (isFinite(linkIndex) && linkIndex >= 0) msg.link = Math.trunc(linkIndex);
    post(msg);
  }

  function armWaitTimer() {
    if (waitTimer) clearTimeout(waitTimer);
    waitTimer = setTimeout(function () {
      waitTimer = 0;
      if (state.loading || (!state.loaded && !state.hostError)) {
        state.loading = false;
        state.hostError = '扫描超时，未能收到工作区数据。';
        updateRefreshButton();
        render();
      }
    }, READY_TIMEOUT);
  }

  function clearWaitTimer() {
    if (waitTimer) { clearTimeout(waitTimer); waitTimer = 0; }
  }

  function clearThumbTimers() {
    thumbBatches.forEach(function (batch) { if (batch.timer) clearTimeout(batch.timer); });
    thumbBatches = [];
  }

  function armThumbBatch(ids) {
    var batch = { ids: ids.slice(), timer: 0, done: false };
    thumbBatches.push(batch);
    batch.timer = setTimeout(function () { expireThumbBatch(batch); }, THUMB_TIMEOUT);
  }

  function expireThumbBatch(batch) {
    if (batch.done) return;
    batch.done = true;
    batch.timer = 0;
    batch.ids.forEach(function (id) {
      if (!state.thumbUrls.has(id) && state.thumbRequested.has(id)) {
        state.thumbRequested.delete(id);
        state.thumbFailed.add(id);
      }
    });
    var idx = thumbBatches.indexOf(batch);
    if (idx >= 0) thumbBatches.splice(idx, 1);
  }

  // Re-arm every still-open display batch: the host queue legitimately takes a while
  // (raster → canvas → PNG for each image), so queue progress extends the deadline.
  function touchThumbTimers() {
    for (var i = thumbBatches.length - 1; i >= 0; i--) {
      var batch = thumbBatches[i];
      var open = batch.ids.some(function (id) {
        return state.thumbRequested.has(id) && !state.thumbUrls.has(id);
      });
      if (batch.timer) clearTimeout(batch.timer);
      batch.timer = 0;
      if (!open) {
        batch.done = true;
        thumbBatches.splice(i, 1);
        continue;
      }
      (function (b) {
        b.timer = setTimeout(function () { expireThumbBatch(b); }, THUMB_TIMEOUT);
      })(batch);
    }
  }

  function refresh() {
    if (state.loading) return;
    state.loading = true;
    state.hostError = '';
    updateRefreshButton();
    render();
    post({ type: 'refresh' });
    armWaitTimer();
  }

  function updateRefreshButton() {
    if (!dom.refreshBtn) return;
    var loading = state.loading;
    dom.refreshBtn.disabled = loading;
    dom.refreshBtn.classList.toggle('is-loading', loading);
    dom.refreshBtn.setAttribute('aria-busy', loading ? 'true' : 'false');
    dom.refreshBtn.title = loading ? '正在扫描工作区…' : '重新扫描工作区';
    if (dom.refreshLabel) dom.refreshLabel.textContent = loading ? '扫描中…' : '重新扫描';
  }

  function onData(msg) {
    clearWaitTimer();
    clearThumbTimers();
    var raw = Array.isArray(msg.items) ? msg.items : [];
    state.items = raw.map(normalizeItem);
    if (!state.loaded) {
      var view = vscode.getState()?.view;
      if (view && view.source === state.source) {
        state.page = view.page;
        state.type = view.type;
        state.directory = view.directory;
        state.query = dom.searchInput.value = view.query;
        syncSearch();
      }
    }
    rebuildDirectories();
    state.errors = Array.isArray(msg.errors) ? msg.errors.filter(function (x) { return typeof x === 'string' && x; }) : [];
    state.loaded = true;
    state.loading = false;
    state.hostError = '';
    state.dismissed = '';
    state.thumbUrls.clear();
    state.thumbRequested.clear();
    state.thumbFailed.clear();
    thumbEpoch += 1;
    updateRefreshButton();
    render();
  }

  function onThumbs(msg) {
    var urls = msg && msg.urls && typeof msg.urls === 'object' ? msg.urls : null;
    if (!urls) return;
    var changed = false;
    Object.keys(urls).forEach(function (key) {
      var id = Number(key);
      var url = urls[key];
      if (!isFinite(id) || id < 0 || id >= state.items.length) return;
      if (typeof url !== 'string' || !url) return;
      state.thumbUrls.set(id, url);
      state.thumbFailed.delete(id);
      changed = true;
    });
    if (changed) applyThumbs();
    touchThumbTimers();
  }

  function onError(msg) {
    clearWaitTimer();
    state.loading = false;
    state.hostError = msg && typeof msg.message === 'string' && msg.message ? msg.message : '发生未知错误。';
    state.dismissed = '';
    updateRefreshButton();
    render();
  }

  function onMessage(event) {
    var msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'data') onData(msg);
    else if (msg.type === 'source' && typeof msg.source === 'string') {
      setSource(msg.source);
      clearFilters(false);
    }
    else if (msg.type === 'thumbs') onThumbs(msg);
    else if (msg.type === 'raster') onRaster(msg);
    else if (msg.type === 'error') onError(msg);
    else if (msg.type === 'theme') {
      hostThemeSeen = true;
      if (themeAnnounceTimer) { clearTimeout(themeAnnounceTimer); themeAnnounceTimer = 0; }
      var theme = normalizeTheme(msg.theme);
      if (theme && theme !== state.theme) applyTheme(theme, true, false);
    }
  }

  /* ---------------- thumbnails ---------------- */

  function requestThumbs(pageEntries) {
    var want = [];
    pageEntries.forEach(function (it) {
      var id = it.index;
      if (!RASTER.has(extOf(it.path))) return;
      if (state.thumbUrls.has(id) || state.thumbRequested.has(id) || state.thumbFailed.has(id)) return;
      want.push(id);
    });
    for (var i = 0; i < want.length; i += THUMB_BATCH) {
      (function (batch) {
        batch.forEach(function (id) { state.thumbRequested.add(id); });
        post({ type: 'thumbs', ids: batch });
        armThumbBatch(batch);
      })(want.slice(i, i + THUMB_BATCH));
    }
  }

  function applyThumbs() {
    var nodes = document.querySelectorAll('[data-thumb-id]');
    nodes.forEach(function (el) {
      var id = Number(el.getAttribute('data-thumb-id'));
      var url = state.thumbUrls.get(id);
      if (!url) return;
      if (el.getAttribute('data-applied') === url) return;
      el.setAttribute('data-applied', url);
      state.thumbFailed.delete(id);
      if (el.tagName.toLowerCase() === 'image') el.setAttribute('href', url);
      else el.setAttribute('src', url);
    });
  }

  /* ---------------- native canvas raster → PNG thumbnail (no workspace access) ---------------- */

  // Accept structured-clone payloads: Uint8Array (usual), other ArrayBuffer views,
  // a raw ArrayBuffer, or a plain numeric array. Anything else is rejected.
  function toUint8Array(value) {
    if (!value) return null;
    try {
      if (value instanceof Uint8Array) return value;
      if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) return new Uint8Array(value);
      if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      if (Array.isArray(value)) return new Uint8Array(value);
      if (typeof value === 'object' && value.buffer) {
        return new Uint8Array(value.buffer, value.byteOffset || 0, value.byteLength || value.buffer.byteLength);
      }
    } catch (err) { /* fall through */ }
    return null;
  }

  function sniffRasterMime(bytes) {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
    return '';
  }

  function loadRasterImageElement(url) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.decoding = 'async';
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('raster decode failed')); };
      img.src = url;
    });
  }

  async function decodeRaster(bytes) {
    var blob = new Blob([bytes], { type: sniffRasterMime(bytes) });
    if (typeof createImageBitmap === 'function') {
      try {
        var bitmap = await createImageBitmap(blob);
        if (bitmap && bitmap.width > 0 && bitmap.height > 0) {
          return {
            source: bitmap,
            width: bitmap.width,
            height: bitmap.height,
            release: function () { try { bitmap.close(); } catch (err) { /* ignore */ } }
          };
        }
        try { if (bitmap && bitmap.close) bitmap.close(); } catch (err) { /* ignore */ }
      } catch (err) { /* fall back to <img> below */ }
    }
    var url = URL.createObjectURL(blob);
    try {
      var img = await loadRasterImageElement(url);
      return {
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        release: function () { try { URL.revokeObjectURL(url); } catch (err) { /* ignore */ } }
      };
    } catch (err) {
      try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
      throw err;
    }
  }

  function makeRasterCanvas(width, height) {
    if (typeof OffscreenCanvas === 'function') {
      try {
        var off = new OffscreenCanvas(width, height);
        if (off.getContext('2d')) return off;
      } catch (err) { /* fall through to a DOM canvas */ }
    }
    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  function canvasToPngBytes(canvas) {
    return new Promise(function (resolve, reject) {
      function fromBlob(blob) {
        if (!blob) { reject(new Error('raster encode failed')); return; }
        blob.arrayBuffer().then(function (buffer) { resolve(new Uint8Array(buffer)); }, reject);
      }
      try {
        if (typeof canvas.convertToBlob === 'function') {
          canvas.convertToBlob({ type: 'image/png' }).then(fromBlob, reject);
          return;
        }
        if (typeof canvas.toBlob === 'function') {
          canvas.toBlob(fromBlob, 'image/png');
          return;
        }
        reject(new Error('raster encode unsupported'));
      } catch (err) { reject(err); }
    });
  }

  // Downscale only: fit inside 420x270, keep aspect ratio, never upscale smaller images.
  function fitRasterSize(width, height) {
    var scale = Math.min(1, RASTER_MAX_W / width, RASTER_MAX_H / height);
    return {
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale))
    };
  }

  async function encodeRasterThumbnail(bytes) {
    var decoded = null;
    var canvas = null;
    try {
      decoded = await decodeRaster(bytes);
      if (!(decoded.width > 0 && decoded.height > 0)) throw new Error('invalid raster size');
      var size = fitRasterSize(decoded.width, decoded.height);
      canvas = makeRasterCanvas(size.width, size.height);
      var ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas unavailable');
      ctx.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
      ctx.clearRect(0, 0, size.width, size.height);
      ctx.drawImage(decoded.source, 0, 0, size.width, size.height);
      decoded.release();
      decoded = null;
      var out = await canvasToPngBytes(canvas);
      if (!out || !out.byteLength) throw new Error('empty png');
      return out;
    } finally {
      if (decoded) decoded.release();
      if (canvas) {
        if (canvas.tagName === 'CANVAS') { canvas.width = 0; canvas.height = 0; }
        else if (typeof canvas.close === 'function') { try { canvas.close(); } catch (err) { /* ignore */ } }
      }
    }
  }

  // Handles exactly one host raster message and always answers it once, echoing id + generation.
  async function handleRaster(msg, epoch) {
    var id = msg.id;
    var generation = msg.generation;
    var out = null;
    var guard = 0;
    try {
      var input = toUint8Array(msg.bytes);
      if (!input || !input.byteLength) throw new Error('empty raster');
      var job = encodeRasterThumbnail(input);
      job.catch(function () { /* outcome is awaited below */ });
      var timeout = new Promise(function (resolve) {
        guard = setTimeout(function () { resolve(null); }, RASTER_TIMEOUT);
      });
      var result = await Promise.race([job, timeout]);
      out = result && result.byteLength ? result : null;
    } catch (err) {
      out = null;
    }
    if (guard) { clearTimeout(guard); guard = 0; }
    if (!out && epoch === thumbEpoch && typeof id === 'number' && isFinite(id)) {
      state.thumbFailed.add(id);
      state.thumbRequested.delete(id);
    }
    post({ type: 'thumbnail', id: id, generation: generation, bytes: out });
    if (epoch === thumbEpoch) touchThumbTimers();
  }

  // Serialize raster jobs so a burst of messages is still answered in order, one reply each.
  function onRaster(msg) {
    var epoch = thumbEpoch;
    touchThumbTimers();
    rasterChain = rasterChain.then(function () { return handleRaster(msg, epoch); },
      function () { return handleRaster(msg, epoch); });
  }

  /* ---------------- banner ---------------- */

  function bannerModel() {
    if (state.hostError && state.loaded) {
      return { kind: 'error', text: state.hostError, action: { label: '重试', run: refresh } };
    }
    if (state.errors.length) {
      var shown = state.errors.slice(0, 3).join('、');
      var more = state.errors.length > 3 ? ' 等' : '';
      return { kind: 'warn', text: '有 ' + state.errors.length + ' 个脚本解析失败，已跳过：' + shown + more, action: null };
    }
    return null;
  }

  function renderBanner() {
    var model = bannerModel();
    dom.banner.replaceChildren();
    dom.banner.hidden = true;
    dom.banner.removeAttribute('data-kind');
    if (!model) return;
    var key = model.kind + '|' + model.text;
    if (state.dismissed === key) return;
    dom.banner.hidden = false;
    dom.banner.dataset.kind = model.kind;
    dom.banner.append(
      icon(model.kind === 'error' ? 'warning' : 'alert'),
      h('div', { class: 'banner-text' }, model.text)
    );
    if (model.action) {
      var actionBtn = h('button', { type: 'button', class: 'btn banner-action' }, model.action.label);
      actionBtn.addEventListener('click', model.action.run);
      dom.banner.append(actionBtn);
    }
    var closeBtn = h('button', { type: 'button', class: 'banner-close', 'aria-label': '关闭提示', title: '关闭提示' }, icon('close'));
    closeBtn.addEventListener('click', function () { state.dismissed = key; renderBanner(); });
    dom.banner.append(closeBtn);
  }

  /* ---------------- state panel ---------------- */

  function makeButton(label, cls, iconName, onClick) {
    var b = h('button', { type: 'button', class: 'btn' + (cls ? ' ' + cls : '') }, iconName ? icon(iconName) : null, h('span', {}, label));
    b.addEventListener('click', onClick);
    return b;
  }

  function clearFilters(focusSearch) {
    if (focusSearch !== false && state.source) {
      post({ type: 'source', source: '' });
      setSource('');
    }
    selectDirectory('');
    state.query = '';
    state.type = 'all';
    state.page = 1;
    if (dom.searchInput) dom.searchInput.value = '';
    syncSearch();
    render();
    if (focusSearch !== false) dom.searchInput.focus();
  }

  function renderState(mode) {
    var card = h('div', { class: 'state-card' });
    if (mode === 'loading') {
      card.append(
        h('div', { class: 'spinner spinner-lg', 'aria-hidden': 'true' }),
        h('h2', { class: 'state-title' }, '正在扫描工作区…'),
        h('p', { class: 'state-desc' }, '静态分析脚本中的 savefig、to_csv 等输出路径，不会执行任何代码。')
      );
    } else if (mode === 'error') {
      card.append(
        h('div', { class: 'state-art is-error' }, icon('warning')),
        h('h2', { class: 'state-title' }, '加载失败'),
        h('p', { class: 'state-desc' }, state.hostError || '无法获取工作区数据。'),
        h('div', { class: 'state-actions' }, makeButton('重试', 'btn-primary', 'refresh', refresh))
      );
    } else if (mode === 'empty') {
      var types = h('div', { class: 'state-types', 'aria-label': '支持的产物类型' });
      ['PNG', 'JPG', 'WEBP', 'SVG', 'PDF', 'CSV'].forEach(function (t) { types.append(h('span', { class: 'type-pill' }, t)); });
      card.append(
        h('div', { class: 'state-art' }, icon('sparkles')),
        h('h2', { class: 'state-title' }, '还没有发现产物'),
        h('p', { class: 'state-desc' }, 'PlotTrace 会静态扫描 Python 脚本中的 savefig、to_csv、write_image 与 imwrite 输出路径，并把对应的图表、SVG、PDF 和 CSV 绘制成溯源图谱。'),
        types,
        h('div', { class: 'state-actions' }, makeButton('重新扫描', 'btn-primary', 'refresh', refresh))
      );
    } else if (mode === 'nomatch') {
      var q = state.query.trim();
      var desc = q
        ? '没有同时匹配「' + q + '」的产物。试试更短的关键词，或清除搜索与筛选。'
        : state.source ? '当前脚本和筛选条件下没有匹配的产物。可点击脚本路径旁的 × 查看其他脚本。'
          : '当前目录或类型下没有产物，换个筛选条件或查看全部。';
      card.append(
        h('div', { class: 'state-art' }, icon('search')),
        h('h2', { class: 'state-title' }, '没有找到匹配的产物'),
        h('p', { class: 'state-desc' }, desc),
        h('div', { class: 'state-actions' }, makeButton('清除搜索与筛选', 'btn-primary', 'close', clearFilters))
      );
    }
    dom.stateEl.replaceChildren(card);
  }

  /* ---------------- graph ---------------- */

  function fitGraph() {
    if (!graph) return;
    var rect = dom.graphSvg.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) return;
    var pad = 22;
    var top = $('graph-shell').querySelector('.graph-tools').offsetHeight + 10;
    var bottom = 4;
    var k = Math.min((rect.width - pad * 2) / graph.worldW, (rect.height - top - bottom) / graph.worldH, 1.05);
    graph.view.k = clamp(k, 0.16, 2);
    graph.view.x = (rect.width - graph.worldW * graph.view.k) / 2;
    graph.view.y = (rect.height + top - bottom - graph.worldH * graph.view.k) / 2;
    graph.autoFit = true;
    applyGraphTransform();
  }

  function applyGraphTransform() {
    if (!graph || !graph.world) return;
    graph.world.setAttribute('transform', 'translate(' + graph.view.x.toFixed(2) + ' ' + graph.view.y.toFixed(2) + ') scale(' + graph.view.k.toFixed(4) + ')');
    if (dom.zoomLevel) dom.zoomLevel.textContent = Math.round(graph.view.k * 100) + '%';
  }

  function zoomGraphAt(px, py, nextK) {
    if (!graph) return;
    var k = clamp(nextK, 0.16, 3.2);
    var wx = (px - graph.view.x) / graph.view.k;
    var wy = (py - graph.view.y) / graph.view.k;
    graph.view.k = k;
    graph.view.x = px - wx * k;
    graph.view.y = py - wy * k;
    graph.autoFit = false;
    applyGraphTransform();
  }

  function activateGraphNode(node) {
    if (!graph || !node) return;
    if (node.classList.contains('gsource')) {
      var rep = graph.sourceRep.get(node.getAttribute('data-source'));
      if (rep) sendOpen(rep.item, rep.link);
    } else if (node.classList.contains('gartifact')) {
      sendOpen(Number(node.getAttribute('data-item')), -1);
    }
  }

  function highlightGraphNode(node) {
    if (!graph || !node) return;
    var isSource = node.classList.contains('gsource');
    var key = isSource ? node.getAttribute('data-source') : node.getAttribute('data-item');
    if (key === null) return;
    var hotEdges = new Set();
    var hotArt = new Set();
    var hotSrc = new Set();
    graph.keys.forEach(function (k) {
      var hit = isSource ? k.source === key : k.item === key;
      if (hit) { hotEdges.add(k.edge); hotArt.add(k.item); hotSrc.add(k.source); }
    });
    if (isSource) hotSrc.add(key); else hotArt.add(key);
    graph.edgeEls.forEach(function (el) {
      var hot = hotEdges.has(el);
      el.classList.toggle('is-hot', hot);
      el.classList.toggle('is-dim', !hot);
      var line = el.querySelector('.gedge-line');
      if (line) line.setAttribute('marker-end', hot ? 'url(#garrow-hot)' : 'url(#garrow)');
    });
    graph.nodeEls.forEach(function (n) {
      var hot = n.kind === 'artifact' ? hotArt.has(n.id) : hotSrc.has(n.id);
      n.el.classList.toggle('is-hot', hot);
      n.el.classList.toggle('is-dim', !hot);
    });
  }

  function clearGraphHighlight() {
    if (!graph) return;
    graph.edgeEls.forEach(function (el) {
      el.classList.remove('is-hot', 'is-dim');
      var line = el.querySelector('.gedge-line');
      if (line) line.setAttribute('marker-end', 'url(#garrow)');
    });
    graph.nodeEls.forEach(function (n) { n.el.classList.remove('is-hot', 'is-dim'); });
  }

  function renderGraph(entries) {
    var svg = dom.graphSvg;
    svg.replaceChildren();
    graph = null;
    if (!entries.length) return;

    var defs = svgEl('defs');
    var world = svgEl('g', { class: 'graph-world' });
    svg.append(defs, world);

    var PAD = 32, SRC_W = 214, SRC_H = 48, ART_W = 172, ART_H = 140;
    var COL_GAP = 30, ROW_GAP = 30, COL_OFFSET = 92, SRC_GAP = 22;
    var n = entries.length;
    var cols = PAGE_COLS[state.pageSize] || PAGE_COLS[DEFAULT_PAGE_SIZE]; // layout columns follow the chosen page size
    var rows = Math.ceil(n / cols);
    var AX = PAD + SRC_W + COL_OFFSET;

    var pos = new Map();
    entries.forEach(function (e, i) {
      pos.set(String(e.index), {
        x: AX + (i % cols) * (ART_W + COL_GAP),
        y: PAD + Math.floor(i / cols) * (ART_H + ROW_GAP)
      });
    });
    var gridBottom = PAD + rows * ART_H + (rows - 1) * ROW_GAP;

    var sourceMap = new Map();
    entries.forEach(function (e) {
      e.links.forEach(function (link, li) {
        if (state.source && link.source !== state.source) return;
        var s = sourceMap.get(link.source);
        if (!s) {
          s = { name: link.source, links: [], sum: 0, count: 0, y: 0 };
          sourceMap.set(link.source, s);
        }
        s.links.push({ entry: e, linkIndex: li });
        var p = pos.get(String(e.index));
        // Later columns connect above the row, the first connects from its left.
        s.sum += p.y + (p.x === AX ? 53 : -5 - (p.x - AX) * 4 / (ART_W + COL_GAP));
        s.count += 1;
      });
    });
    var sources = Array.from(sourceMap.values());
    sources.sort(function (a, b) {
      return (a.sum / a.count) - (b.sum / b.count) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    });
    var prevBottom = null;
    sources.forEach(function (s) {
      var y = s.sum / s.count - SRC_H / 2;
      y = Math.max(y, PAD);
      if (prevBottom !== null) y = Math.max(y, prevBottom + SRC_GAP);
      s.y = y;
      prevBottom = y + SRC_H;
    });
    var sourcesBottom = sources.length ? sources[sources.length - 1].y + SRC_H : PAD;
    var worldW = AX + cols * ART_W + (cols - 1) * COL_GAP + PAD;
    var worldH = Math.max(gridBottom, sourcesBottom) + PAD;

    ['garrow', 'garrow-hot'].forEach(function (id) {
      var marker = svgEl('marker', { id: id, viewBox: '0 0 10 10', refX: '8.4', refY: '5', markerWidth: '6', markerHeight: '6', orient: 'auto' });
      marker.append(svgEl('path', { class: id, d: 'M 0 0 L 10 5 L 0 10 Z' }));
      defs.append(marker);
    });

    var edgeLayer = svgEl('g', { class: 'graph-edges' });
    var nodeLayer = svgEl('g', { class: 'graph-nodes' });
    world.append(edgeLayer, nodeLayer);

    var keys = [], edgeEls = [], nodeEls = [];

    sources.forEach(function (s) {
      s.links.forEach(function (rec) {
        var e = rec.entry;
        var link = e.links[rec.linkIndex];
        var p = pos.get(String(e.index));
        var sx = PAD + SRC_W, sy = s.y + SRC_H / 2;
        var ex = p.x - 2, ey = p.y + 53;
        var bend = Math.max(36, (ex - sx) * 0.45);
        var d = 'M ' + sx + ' ' + sy + ' C ' + (sx + bend) + ' ' + sy + ', ' + (ex - bend) + ' ' + ey + ', ' + ex + ' ' + ey;
        // Route to later columns through the gap above each row, not behind cards.
        if (p.x > AX) {
          var column = Math.round((p.x - AX) / (ART_W + COL_GAP));
          var lane = p.y - 5 - column * 4;
          var end = p.x + ART_W / 2;
          d = `M ${sx} ${sy} C ${sx+48} ${sy}, ${AX-60} ${lane}, ${AX-8} ${lane}` +
              ` H ${end-10} Q ${end} ${lane} ${end} ${lane+7} V ${p.y-2}`;
        }
        var g = svgEl('g', { class: 'gedge', 'data-item': String(e.index), 'data-link': String(rec.linkIndex), 'data-source': s.name });
        var line = svgEl('path', { class: 'gedge-line', d: d, 'marker-end': 'url(#garrow)' });
        if (link.uncertain) { line.setAttribute('stroke-dasharray', '5 4'); g.classList.add('is-uncertain'); }
        var hit = svgEl('path', { class: 'gedge-hit', d: d, fill: 'none', stroke: 'transparent', 'stroke-width': '14' });
        var tip = svgEl('title');
        tip.textContent = link.source + ' → ' + e.path + '（' + (link.method || '来源') + (link.uncertain ? '，来源不确定' : '') + '）';
        g.append(line, hit, tip);
        edgeLayer.append(g);
        edgeEls.push(g);
        keys.push({ edge: g, item: String(e.index), source: s.name });
      });
    });

    entries.forEach(function (e) {
      var p = pos.get(String(e.index));
      var ext = extOf(e.path);
      var cat = categoryOf(e.path);
      var g = svgEl('g', {
        class: 'gnode gartifact' + (e.links.length ? '' : ' is-orphan'),
        'data-item': String(e.index),
        'data-kind': 'artifact',
        tabindex: '0',
        role: 'button'
      });
      g.setAttribute('aria-label', '打开产物 ' + e.path + '（' + (e.links.length ? e.links.length + ' 处来源' : '未发现来源') + '）');
      var tip = svgEl('title');
      var date = Number.isFinite(e.modified) ? '\n修改于 ' + new Date(e.modified).toLocaleString('zh-CN') : '';
      tip.textContent = e.path + date + '\n' + (e.links.length ? e.links.length + ' 处生成来源' : '未发现生成来源') + '\n点击打开产物';
      g.append(tip, svgEl('rect', { class: 'node-bg', x: p.x, y: p.y, width: ART_W, height: ART_H, rx: 6 }));

      var ph = svgEl('g', { class: 'gph', 'data-cat': cat, transform: 'translate(' + (p.x + 10) + ' ' + (p.y + 10) + ')' });
      ph.append(svgEl('rect', { class: 'gph-bg', x: 0, y: 0, width: 152, height: 86, rx: 4 }));
      if (cat === 'csv') ph.append(svgEl('use', { href: '#i-csv', x: 55, y: 10, width: 42, height: 42 }));
      var phText = svgEl('text', { class: 'gph-text', x: 76, y: cat === 'csv' ? 70 : 47, 'text-anchor': 'middle' });
      phText.textContent = ext ? ext.toUpperCase() : 'FILE';
      ph.append(phText);
      g.append(ph);

      if (RASTER.has(ext)) {
        var clipId = 'gclip-' + e.index;
        var clip = svgEl('clipPath', { id: clipId });
        clip.append(svgEl('rect', { x: p.x + 10, y: p.y + 10, width: 152, height: 86, rx: 4 }));
        defs.append(clip);
        var img = svgEl('image', {
          class: 'gthumb', x: p.x + 10, y: p.y + 10, width: 152, height: 86,
          preserveAspectRatio: 'xMidYMid meet', 'clip-path': 'url(#' + clipId + ')',
          'data-thumb-id': String(e.index), 'aria-hidden': 'true'
        });
        img.addEventListener('load', function () {
          img.classList.add('is-loaded');
          g.classList.add('has-thumb');
        });
        img.addEventListener('error', function () {
          state.thumbFailed.add(e.index);
          state.thumbRequested.delete(e.index);
        });
        g.append(img);
      }

      var nameText = svgEl('text', { class: 'node-title', x: p.x + 11, y: p.y + 113 });
      nameText.textContent = fitText(baseName(e.path), 23);
      var subText = svgEl('text', { class: 'node-sub', x: p.x + 11, y: p.y + 129 });
      subText.textContent = fitText(dirName(e.path) || '工作区根目录', 26);
      g.append(nameText, subText);

      nodeLayer.append(g);
      nodeEls.push({ el: g, kind: 'artifact', id: String(e.index) });
    });

    sources.forEach(function (s) {
      var g = svgEl('g', { class: 'gnode gsource', 'data-kind': 'source', 'data-source': s.name, tabindex: '0', role: 'button' });
      g.setAttribute('aria-label', '打开来源脚本 ' + s.name);
      var tip = svgEl('title');
      tip.textContent = s.name + '\n关联 ' + s.count + ' 处 · 点击打开来源';
      g.append(tip);
      g.append(
        svgEl('rect', { class: 'gs-bg', x: PAD, y: s.y, width: SRC_W, height: SRC_H, rx: 6 }),
        svgEl('rect', { class: 'gs-bar', x: PAD + 10, y: s.y + 11, width: 3, height: 26, rx: 1.5 })
      );
      var nameText = svgEl('text', { class: 'node-title gs-title', x: PAD + 22, y: s.y + 20.5 });
      nameText.textContent = fitText(baseName(s.name), 26);
      var subText = svgEl('text', { class: 'node-sub gs-sub', x: PAD + 22, y: s.y + 36.5 });
      subText.textContent = fitText((dirName(s.name) || '工作区根目录') + ' · ' + s.count + ' 处', 32);
      g.append(nameText, subText);
      nodeLayer.append(g);
      nodeEls.push({ el: g, kind: 'source', id: s.name });
    });

    var sourceRep = new Map();
    sources.forEach(function (s) {
      var rep = s.links[0];
      sourceRep.set(s.name, { item: rep.entry.index, link: rep.linkIndex });
    });

    graph = {
      world: world,
      view: { x: 0, y: 0, k: 1 },
      autoFit: true,
      worldW: worldW,
      worldH: worldH,
      keys: keys,
      edgeEls: edgeEls,
      nodeEls: nodeEls,
      sourceRep: sourceRep
    };

    fitGraph();
  }

  /* ---------------- graph interaction ---------------- */

  function onGraphPointerDown(e) {
    if (!graph) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    var target = e.target && e.target.closest ? e.target.closest('.gnode, .gedge') : null;
    if (!target) dom.graphSvg.focus({preventScroll:true});
    drag = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      vx: graph.view.x,
      vy: graph.view.y,
      moved: false,
      node: target && target.classList.contains('gnode') ? target : null,
      edge: target && target.classList.contains('gedge') ? target : null
    };
    try { dom.graphSvg.setPointerCapture(e.pointerId); } catch (err) {}
    dom.graphSvg.classList.add('is-panning');
    if (e.cancelable) e.preventDefault();
  }

  function onGraphPointerMove(e) {
    if (!drag || e.pointerId !== drag.id || !graph) return;
    var dx = e.clientX - drag.x;
    var dy = e.clientY - drag.y;
    if (!drag.moved && Math.sqrt(dx * dx + dy * dy) > 4) {
      drag.moved = true;
      clearGraphHighlight();
    }
    if (drag.moved) {
      graph.view.x = drag.vx + dx;
      graph.view.y = drag.vy + dy;
      graph.autoFit = false;
      applyGraphTransform();
    }
  }

  function onGraphPointerUp(e) {
    if (!drag || e.pointerId !== drag.id) return;
    var d = drag;
    drag = null;
    dom.graphSvg.classList.remove('is-panning');
    try { dom.graphSvg.releasePointerCapture(e.pointerId); } catch (err) {}
    if (d.moved || e.type !== 'pointerup') return;
    if (d.node) activateGraphNode(d.node);
    else if (d.edge) sendOpen(Number(d.edge.getAttribute('data-item')), Number(d.edge.getAttribute('data-link')));
  }

  function onGraphPointerCancel(e) {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    dom.graphSvg.classList.remove('is-panning');
  }

  function onGraphWheel(e) {
    if (!graph) return;
    e.preventDefault();
    var rect = dom.graphSvg.getBoundingClientRect();
    var unit = e.deltaMode === 1 ? 24 : (e.deltaMode === 2 ? rect.height : 1);
    var factor = clamp(Math.exp(-e.deltaY * unit * 0.0016), 0.5, 2);
    zoomGraphAt(e.clientX - rect.left, e.clientY - rect.top, graph.view.k * factor);
  }

  /* ---------------- search / filters / paging ---------------- */

  function syncSearch() {
    var has = !!dom.searchInput.value;
    dom.searchClear.hidden = !has;
    dom.searchBox.classList.toggle('has-value', has);
  }

  function applySearch() {
    var v = dom.searchInput.value;
    if (v === state.query) return;
    state.query = v;
    state.page = 1;
    render();
  }

  function scheduleSearch() {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(function () { searchTimer = 0; applySearch(); }, 90);
  }

  function clearQuery() {
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = 0; }
    dom.searchInput.value = '';
    syncSearch();
    if (state.query !== '') {
      state.query = '';
      state.page = 1;
      render();
    }
  }

  function setType(key) {
    if (state.type === key) return;
    state.type = key;
    state.page = 1;
    render();
  }

  function onPageKey(e) {
    if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey ||
        state.loading || dom.pager.hidden || state.totalPages < 2) return;
    if (e.target.closest?.('input, textarea, select, button, a, [role=button]') || e.target.isContentEditable) return;
    var space = e.key === ' ' || e.key === 'Spacebar';
    if (!space && (e.shiftKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight'))) return;
    e.preventDefault();
    var backward = space ? e.shiftKey : e.key === 'ArrowLeft';
    if (!e.repeat) goPage(state.page + (backward ? -1 : 1));
  }

  function goPage(n) {
    var pages = state.totalPages || 1;
    var next = n < 1 ? pages : n > pages ? 1 : n;
    if (next === state.page) return;
    state.page = next;
    render();
    scrollTopSoft();
  }

  /* ---------------- chips / pagination ---------------- */

  function buildChips() {
    dom.chipEls = new Map();
    TYPE_FILTERS.forEach(function (f) {
      var btn = h('button', { type: 'button', class: 'chip', 'data-type': f.key, 'aria-pressed': 'false' },
        h('span', { class: 'chip-label' }, f.label),
        h('span', { class: 'chip-count' }, '–')
      );
      btn.addEventListener('click', function () { setType(f.key); });
      dom.chipEls.set(f.key, btn);
      dom.typeChips.append(btn);
    });
  }

  function updateChips() {
    var counts = { all: 0, image: 0, svg: 0, pdf: 0, csv: 0 };
    state.items.forEach(function (it) {
      if (!inDirectory(it)) return;
      counts.all++;
      var c = categoryOf(it.path);
      if (c === 'image' || c === 'svg' || c === 'pdf' || c === 'csv') counts[c] += 1;
    });
    dom.chipEls.forEach(function (btn, key) {
      var active = state.type === key;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      var countEl = btn.querySelector('.chip-count');
      if (countEl) countEl.textContent = state.loaded ? String(counts[key]) : '–';
    });
  }

  function renderPagination(mode, total, totalPages) {
    var nav = dom.pagination;
    nav.replaceChildren();
    // Footer (sort / direction / page size) stays reachable whenever there is scanned data, even with one page.
    var hasItems = state.loaded && state.items.length > 0 && (mode === 'view' || mode === 'nomatch');
    dom.pager.hidden = !hasItems;
    var show = mode === 'view' && totalPages > 1;
    nav.hidden = !show;
    if (!show) return;
    nav.append(h('span', { class: 'page-meta' }, '第 ' + state.page + ' / ' + totalPages + ' 页'));

    var prev = h('button', { type: 'button', class: 'page-btn', 'aria-label': '上一页', title: '上一页' }, icon('chevron-left'));
    if (state.page === 1) prev.title = '上一页（跳至末页）';
    prev.title += ' · ← / Shift+空格';
    prev.addEventListener('click', function () { goPage(state.page - 1); });
    nav.append(prev);

    pageList(state.page, totalPages).forEach(function (n) {
      if (n === 0) {
        nav.append(h('span', { class: 'page-ellipsis', 'aria-hidden': 'true' }, '…'));
        return;
      }
      var b = h('button', { type: 'button', class: 'page-btn' + (n === state.page ? ' is-active' : ''), 'aria-label': '第 ' + n + ' 页', title: '第 ' + n + ' 页' }, String(n));
      if (n === state.page) b.setAttribute('aria-current', 'page');
      b.addEventListener('click', function () { if (n !== state.page) goPage(n); });
      nav.append(b);
    });

    var next = h('button', { type: 'button', class: 'page-btn', 'aria-label': '下一页', title: '下一页' }, icon('chevron-right'));
    if (state.page === totalPages) next.title = '下一页（回到首页）';
    next.title += ' · → / 空格';
    next.addEventListener('click', function () { goPage(state.page + 1); });
    nav.append(next);
  }

  /* ---------------- footer controls: sort / direction / page size ---------------- */

  function buildFooterControls() {
    var sortOpts = SORT_OPTIONS.map(function (o) {
      var opt = new Option(o.label, o.key);
      opt.title = o.title;
      return opt;
    });
    dom.sortSelect.replaceChildren(...sortOpts);
    var sizeOpts = PAGE_SIZES.map(function (n) {
      var opt = new Option(n + ' 个', String(n));
      opt.title = '每页 ' + n + ' 个 · 每行 ' + (PAGE_COLS[n] || 3) + ' 个';
      return opt;
    });
    dom.pageSize.replaceChildren(...sizeOpts);
  }

  function syncFooterControls() {
    if (dom.sortSelect && dom.sortSelect.value !== state.sort) dom.sortSelect.value = state.sort;
    if (dom.pageSize && dom.pageSize.value !== String(state.pageSize)) dom.pageSize.value = String(state.pageSize);
    var asc = state.sortDir !== 'desc';
    if (dom.sortDirLabel) dom.sortDirLabel.textContent = asc ? '升序' : '降序';
    if (dom.sortDirIcon) dom.sortDirIcon.setAttribute('href', asc ? '#i-arrow-up' : '#i-arrow-down');
    if (dom.sortDirBtn) {
      var text = '当前' + (asc ? '升序' : '降序') + '，点击切换为' + (asc ? '降序' : '升序');
      dom.sortDirBtn.setAttribute('aria-label', '切换排序方向：' + text);
      dom.sortDirBtn.title = '切换排序方向：' + text;
    }
  }

  function setSort(key) {
    if (SORT_KEYS.indexOf(key) === -1 || key === state.sort) return;
    state.sort = key;
    state.sortDir = key === 'smart' || key === 'modified' ? 'desc' : 'asc';
    state.page = 1;
    persistOptions({ sort: key, sortDir: state.sortDir });
    render();
  }

  function toggleSortDir() {
    state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
    state.page = 1;
    persistOptions({ sortDir: state.sortDir });
    render();
  }

  function setPageSize(n) {
    var size = Number(n);
    if (PAGE_SIZES.indexOf(size) === -1 || size === state.pageSize) return;
    state.pageSize = size;
    state.page = 1;
    persistOptions({ pageSize: size });
    render();
  }

  /* ---------------- main render ---------------- */

  function render() {
    window.plotPreview.reset();
    var entries = filteredEntries();
    var total = entries.length;
    var pageSize = state.pageSize;
    var totalPages = Math.max(1, Math.ceil(total / pageSize));
    state.totalPages = totalPages;
    state.page = clamp(state.page, 1, totalPages);
    if (state.loaded) {
      var view = { source: state.source, query: state.query, type: state.type, directory: state.directory, page: state.page };
      vscode.setState(Object.assign({}, vscode.getState(), { view: view }));
    }
    var start = (state.page - 1) * pageSize;
    var pageEntries = entries.slice(start, start + pageSize);

    updateChips();
    syncFooterControls();
    renderBanner();

    var mode = 'view';
    if (!state.loaded) mode = state.hostError ? 'error' : 'loading';
    else if (state.items.length === 0) mode = 'empty';
    else if (total === 0) mode = 'nomatch';

    if (mode === 'view') {
      dom.stateEl.hidden = true;
    } else {
      dom.stateEl.hidden = false;
      renderState(mode);
    }

    var showGraph = mode === 'view';
    dom.directory.parentElement.hidden = !showGraph && mode !== 'nomatch';
    dom.viewGraph.hidden = !showGraph;

    if (showGraph) {
      renderGraph(pageEntries);
    } else {
      graph = null;
      drag = null;
      dom.graphSvg.replaceChildren();
    }

    renderPagination(mode, total, totalPages);

    if (showGraph) {
      requestThumbs(pageEntries);
      applyThumbs();
    }
  }

  /* ---------------- wiring ---------------- */

  function bindEvents() {
    dom.directory.addEventListener('change', function () {
      selectDirectory(dom.directory.value);
      state.page = 1;
      render();
    });
    dom.sortSelect.addEventListener('change', function () { setSort(dom.sortSelect.value); });
    dom.sortDirBtn.addEventListener('click', toggleSortDir);
    dom.pageSize.addEventListener('change', function () { setPageSize(dom.pageSize.value); });
    dom.refreshBtn.addEventListener('click', refresh);
    dom.themeToggle.addEventListener('click', function () {
      if (themeAnnounceTimer) { clearTimeout(themeAnnounceTimer); themeAnnounceTimer = 0; }
      applyTheme(state.theme === 'light' ? 'dark' : 'light', true, true);
    });

    dom.searchInput.addEventListener('compositionstart', function () { composing = true; });
    dom.searchInput.addEventListener('compositionend', function () { composing = false; scheduleSearch(); });
    dom.searchInput.addEventListener('input', function () {
      syncSearch();
      if (!composing) scheduleSearch();
    });
    dom.searchInput.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (dom.searchInput.value) clearQuery();
        else dom.searchInput.blur();
      } else if (e.key === 'Enter') {
        if (searchTimer) { clearTimeout(searchTimer); searchTimer = 0; }
        applySearch();
      }
    });
    dom.searchClear.addEventListener('click', function () {
      clearQuery();
      dom.searchInput.focus();
    });

    document.addEventListener('keydown', onPageKey);
    document.addEventListener('keydown', function (e) {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      var t = e.target;
      var typing = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
      if (e.key === '/' && !typing) {
        e.preventDefault();
        dom.searchInput.focus();
        dom.searchInput.select();
      }
    });

    dom.graphSvg.addEventListener('pointerdown', onGraphPointerDown);
    dom.graphSvg.addEventListener('pointermove', onGraphPointerMove);
    dom.graphSvg.addEventListener('pointerup', onGraphPointerUp);
    dom.graphSvg.addEventListener('pointercancel', onGraphPointerCancel);
    dom.graphSvg.addEventListener('wheel', onGraphWheel, { passive: false });
    dom.graphSvg.addEventListener('pointerover', function (e) {
      var n = e.target && e.target.closest ? e.target.closest('.gnode') : null;
      if (n) highlightGraphNode(n);
    });
    dom.graphSvg.addEventListener('pointerout', function (e) {
      var n = e.target && e.target.closest ? e.target.closest('.gnode') : null;
      if (n && !(e.relatedTarget && n.contains(e.relatedTarget))) clearGraphHighlight();
    });
    dom.graphSvg.addEventListener('focusin', function (e) {
      var n = e.target && e.target.closest ? e.target.closest('.gnode') : null;
      if (n) highlightGraphNode(n);
    });
    dom.graphSvg.addEventListener('focusout', function (e) {
      var n = e.target && e.target.closest ? e.target.closest('.gnode') : null;
      if (n) clearGraphHighlight();
    });
    dom.graphSvg.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
      var n = e.target && e.target.closest ? e.target.closest('.gnode') : null;
      if (!n) return;
      e.preventDefault();
      activateGraphNode(n);
    });
    dom.graphSvg.addEventListener('dblclick', function (e) {
      var t = e.target && e.target.closest ? e.target.closest('.gnode, .gedge') : null;
      if (!t) fitGraph();
    });

    dom.zoomIn.addEventListener('click', function () {
      if (!graph) return;
      var r = dom.graphSvg.getBoundingClientRect();
      zoomGraphAt(r.width / 2, r.height / 2, graph.view.k * 1.25);
    });
    dom.zoomOut.addEventListener('click', function () {
      if (!graph) return;
      var r = dom.graphSvg.getBoundingClientRect();
      zoomGraphAt(r.width / 2, r.height / 2, graph.view.k / 1.25);
    });
    dom.zoomFit.addEventListener('click', function () { fitGraph(); });

    window.addEventListener('message', onMessage);
  }

  function setupGraphObserver() {
    if (typeof ResizeObserver !== 'function') return;
    var ro = new ResizeObserver(function () {
      if (graph && graph.autoFit && !dom.viewGraph.hidden) fitGraph();
    });
    ro.observe(dom.graphSvg);
  }

  function init() {
    dom.refreshBtn = $('refresh-btn');
    dom.refreshLabel = $('refresh-label');
    dom.themeToggle = $('theme-toggle');
    dom.searchBox = $('search-box');
    dom.sourceFilter = $('source-filter');
    dom.sourceFilter.addEventListener('click', clearFilters);
    dom.searchInput = $('search-input');
    dom.searchClear = $('search-clear');
    dom.typeChips = $('type-chips');
    dom.banner = $('banner');
    dom.stateEl = $('state');
    dom.viewGraph = $('view-graph');
    dom.graphSvg = $('graph');
    dom.directory = $('directory');
    dom.zoomIn = $('zoom-in');
    dom.zoomOut = $('zoom-out');
    dom.zoomFit = $('zoom-fit');
    dom.zoomLevel = $('zoom-level');
    dom.pagination = $('pagination');
    dom.pager = $('pager');
    dom.sortSelect = $('sort-select');
    dom.sortDirBtn = $('sort-direction');
    dom.sortDirLabel = $('sort-direction-label');
    dom.sortDirIcon = $('sort-direction-icon');
    dom.pageSize = $('page-size');

    if (!dom.refreshBtn || !dom.searchInput || !dom.graphSvg || !dom.themeToggle || !dom.pager ||
        !dom.sortSelect || !dom.pageSize || !dom.sortDirBtn) {
      return; /* unexpected document; stay quiet */
    }

    var saved = readPersisted();
    state.directory = typeof saved.directory === 'string' ? saved.directory : '';
    state.sort = SORT_KEYS.indexOf(saved.sort) !== -1 ? saved.sort : 'smart';
    state.sortDir = saved.sortDir === 'asc' ? 'asc' : 'desc';
    var savedSize = Number(saved.pageSize);
    state.pageSize = PAGE_SIZES.indexOf(savedSize) !== -1 ? savedSize : DEFAULT_PAGE_SIZE;
    applyTheme(normalizeTheme(saved.theme) || 'dark', true, false);
    buildChips();
    buildFooterControls();
    bindEvents();
    setupGraphObserver();
    window.plotPreview.init(post, function (index) { return state.items[index]; });
    syncSearch();
    updateRefreshButton();
    render();
    post({ type: 'ready' });
    armThemeAnnounce();
    armWaitTimer();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
