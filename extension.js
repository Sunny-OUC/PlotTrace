'use strict';

const vscode = require('vscode');
const { Worker } = require('worker_threads');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const fsp = fs.promises;
const VIEW_TYPE = 'plottrace.panel';
const MAX_THUMBS = 24;
const KEY_RE = /^[a-f0-9]{24}$/;
const IMAGE_RE = /\.(png|jpe?g|webp)$/i;
const MAX_RASTER_BYTES = 32 * 1024 * 1024;
const REFRESH_DEBOUNCE_MS = 1500;
// Directories the scanner ignores; files inside them must not trigger refreshes.
const SKIP_DIRS = new Set(['.git', '.venv', 'venv', 'node_modules', '__pycache__', '.ipynb_checkpoints', '.vscode']);
const RELEVANT_FILE_RE = /\.(py|png|jpe?g|webp|pdf|svg|csv)$/i;

function killAll() {
  for (const job of scans.values()) void job.worker.terminate();
  scans.clear();
}

// Real VS Code URIs always carry a scheme; tolerate minimal shims that omit it.
function isLocalUri(uri) {
  const scheme = uri && uri.scheme;
  return !scheme || scheme === 'file';
}

// Notifications are best-effort so a minimal host harness without them still works.
function notify(kind, message) {
  try {
    const fn = vscode.window && vscode.window[kind];
    if (typeof fn === 'function') fn.call(vscode.window, message);
  } catch (_) { /* ignore */ }
}

function errText(err) {
  if (!err) return '未知错误';
  if (typeof err === 'string') return err;
  return err.message ? String(err.message) : String(err);
}


// Resolve a scanner-reported relative path and refuse anything outside root.
function resolveWithin(rootPath, relPath) {
  if (typeof relPath !== 'string' || relPath === '' || path.isAbsolute(relPath)) return null;
  const root = path.resolve(rootPath);
  const full = path.resolve(root, relPath);
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

// Validate a workspace-relative source filter ("src/plot.py"); returns it with forward slashes.
function normalizeSource(rootPath, source) {
  if (typeof source !== 'string' || source === '') return null;
  const slashed = source.replace(/\\/g, '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) return null;
  if (slashed.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) return null;
  const full = resolveWithin(rootPath, slashed);
  if (!full) return null;
  return path.relative(path.resolve(rootPath), full).split(path.sep).join('/');
}

function relativeSlashPath(rootPath, filePath) {
  return path.relative(path.resolve(rootPath), path.resolve(filePath)).split(path.sep).join('/');
}


function normalizeData(raw) {
  const items = [];
  if (Array.isArray(raw.items)) {
    for (const it of raw.items) {
      if (!it || typeof it.path !== 'string' || typeof it.key !== 'string') continue;
      const links = [];
      if (Array.isArray(it.links)) {
        for (const l of it.links) {
          if (!l || typeof l.source !== 'string') continue;
          links.push({
            source: l.source,
            line: Number.isFinite(l.line) ? l.line : 1,
            method: typeof l.method === 'string' ? l.method : '',
            uncertain: !!l.uncertain,
          });
        }
      }
      items.push({ path: it.path, key: it.key, modified: it.modified, links });
    }
  }
  return {
    type: 'data',
    items,
    scripts: Number.isFinite(raw.scripts) ? raw.scripts : 0,
    errors: Array.isArray(raw.errors) ? raw.errors.map((e) => String(e)) : [],
    parsed: Number.isFinite(raw.parsed) ? raw.parsed : 0,
  };
}

function pickFolder() {
  const folders = vscode.workspace.workspaceFolders || [];
  if (!folders.length) return undefined;
  const resource = activeResource();
  if (resource) {
    const folder = vscode.workspace.getWorkspaceFolder(resource);
    if (folder) return folder;
  }
  return folders[0];
}

function trustedLocalFolder(folder) {
  if (!vscode.workspace.isTrusted) {
    notify('showWarningMessage', 'PlotTrace：仅支持受信任的本地工作区，请先信任此工作区。');
    return false;
  }
  if (!folder || !isLocalUri(folder.uri)) {
    notify('showWarningMessage', 'PlotTrace：仅支持本地文件系统工作区。');
    return false;
  }
  return true;
}

function cacheFor(context, folder) {
  const storage = context.globalStorageUri;
  const key = crypto.createHash('sha256').update(folder.uri.toString()).digest('hex').slice(0, 20);
  return vscode.Uri.joinPath(storage, 'plottrace-cache', key);
}

// Share concurrent scans within one workspace.
const scans = new Map();
function acquireScan(context, folder) {
  const root = folder.uri.fsPath;
  let job = scans.get(root);
  if (!job) {
    const worker = new Worker(path.join(context.extensionPath, 'scanner.js'), {
      workerData: { root, cache: cacheFor(context, folder).fsPath, legacy: context.storageUri?.fsPath },
    });
    job = { users: 0, worker };
    job.result = new Promise((resolve, reject) => {
      worker.once('message', data => resolve(normalizeData(data)));
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('扫描已停止')));
    }).finally(() => { if (scans.get(root) === job) scans.delete(root); });
    scans.set(root, job);
  }
  job.users++;
  let released = false;
  return { result: job.result, release() {
    if (released) return;
    released = true;
    if (--job.users === 0 && scans.get(root) === job) {
      scans.delete(root);
      void job.worker.terminate();
    }
  } };
}

async function openSource(file, line, viewColumn = vscode.ViewColumn.Active) {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  const row = Math.max(0, Math.min(doc.lineCount - 1, Math.trunc(line) - 1));
  const pos = new vscode.Position(row, 0);
  return vscode.window.showTextDocument(doc, {
    preview: false, preserveFocus: false, viewColumn,
    selection: new vscode.Range(pos, pos),
  });
}

function activeResource() {
  return vscode.window.tabGroups?.activeTabGroup?.activeTab?.input?.uri
    || vscode.window.activeTextEditor?.document.uri;
}

async function traceImage(context, resource) {
  const uri = resource?.fsPath ? resource : activeResource();
  if (!isImage(uri)) {
    return notify('showInformationMessage', 'PlotTrace：请先打开工作区内的图片。');
  }
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (!folder) return notify('showInformationMessage', 'PlotTrace：图片不在当前工作区内。');
  if (!trustedLocalFolder(folder)) return;
  if (clearing.has('*') || clearing.has(folder.uri.fsPath)) return notify('showInformationMessage', 'PlotTrace：正在清理缓存。');
  const scan = acquireScan(context, folder);
  try {
    const {items} = await scan.result;
    const root = folder.uri.fsPath;
    const item = items.find(it => path.relative(uri.fsPath, path.resolve(root, it.path)) === '');
    if (!item?.links.length) {
      return notify('showInformationMessage', 'PlotTrace：没有匹配到这张图片的来源脚本。');
    }
    let link = item.links[0];
    if (item.links.length > 1 || link.uncertain) {
      const choices = item.links.map(source => ({
        label: path.basename(source.source),
        description: path.dirname(source.source) + (source.uncertain ? ' · 可能匹配' : ''),
        source,
      }));
      const pick = await vscode.window.showQuickPick(choices, {
        placeHolder: '选择 ' + path.basename(uri.fsPath) + ' 的来源脚本', matchOnDescription: true,
      });
      if (!pick) return;
      link = pick.source;
    }
    const file = resolveWithin(root, link.source);
    if (file) await openSource(file, link.line);
  } catch (err) {
    notify('showErrorMessage', 'PlotTrace：' + errText(err));
  } finally { scan.release(); }
}

function isImage(uri) {
  return uri && isLocalUri(uri) && /\.(png|jpe?g|webp|svg)$/i.test(uri.fsPath);
}

function isPythonFile(uri) {
  return !!(uri && isLocalUri(uri) && typeof uri.fsPath === 'string' && /\.py$/i.test(uri.fsPath));
}

function registerTraceStatus(context) {
  const {window, workspace} = vscode;
  const trace = window.createStatusBarItem('plottrace.trace', vscode.StatusBarAlignment.Right, 100);
  trace.name = 'PlotTrace: 溯源当前图片';
  trace.text = '$(go-to-file) 溯源';
  trace.tooltip = 'PlotTrace：打开当前图片的来源脚本';
  trace.command = 'plottrace.trace';
  const outputs = window.createStatusBarItem('plottrace.outputs', vscode.StatusBarAlignment.Right, 99);
  outputs.name = 'PlotTrace: 查看当前脚本的产物';
  outputs.text = '$(graph) 查看产物';
  outputs.tooltip = 'PlotTrace：只看当前 Python 脚本关联的产物';
  outputs.command = 'plottrace.outputs';
  function update() {
    const uri = activeResource();
    const trusted = workspace.isTrusted;
    const inWorkspace = !!(uri && trusted && typeof workspace.getWorkspaceFolder === 'function'
      && workspace.getWorkspaceFolder(uri));
    if (trusted && inWorkspace && isImage(uri)) trace.show();
    else trace.hide();
    if (trusted && inWorkspace && isPythonFile(uri)) outputs.show();
    else outputs.hide();
  }
  context.subscriptions.push(trace, outputs,
    window.onDidChangeActiveTextEditor(update),
    workspace.onDidChangeWorkspaceFolders(update));
  if (window.tabGroups && typeof window.tabGroups.onDidChangeTabs === 'function') {
    context.subscriptions.push(window.tabGroups.onDidChangeTabs(update));
  }
  if (window.tabGroups && typeof window.tabGroups.onDidChangeTabGroups === 'function') {
    context.subscriptions.push(window.tabGroups.onDidChangeTabGroups(update));
  }
  if (typeof workspace.onDidGrantWorkspaceTrust === 'function') {
    context.subscriptions.push(workspace.onDidGrantWorkspaceTrust(update));
  }
  update();
}

// Guard compressed, high-resolution images before Chromium allocates a pixel buffer.
function withinPixelLimit(data) {
  const fits = (w, h) => w > 0 && h > 0 && w * h <= 64_000_000;
  if (data.length < 24) return false;
  if (data.readUInt32BE(0) === 0x89504e47) return fits(data.readUInt32BE(16), data.readUInt32BE(20));
  if (data.toString('ascii', 8, 12) === 'WEBP') {
    if (data.length < 30) return false;
    switch (data.toString('ascii', 12, 16)) {
      case 'VP8X': return fits(data.readUIntLE(24,3) + 1, data.readUIntLE(27,3) + 1);
      case 'VP8 ': return fits(data.readUInt16LE(26) & 16383, data.readUInt16LE(28) & 16383);
      case 'VP8L': return fits((data.readUInt16LE(21) & 16383) + 1, ((data.readUIntLE(22,3) >> 6) & 16383) + 1);
    }
  }
  if (data.readUInt16BE(0) !== 0xffd8) return false;
  for (let i = 2; i + 9 < data.length && data[i] === 255;) {
    if (data[i+1] === 255) { i++; continue; }
    const marker = data[i+1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4,0xc8,0xcc].includes(marker)) {
      return fits(data.readUInt16BE(i+7), data.readUInt16BE(i+5));
    }
    if (marker === 0xda) break;
    i += 2 + data.readUInt16BE(i+2);
  }
  return false;
}

class PlotTraceController {
  constructor(context, folder, panel, cacheUri, initialSource) {
    this.context = context;
    this.folder = folder;
    this.rootUri = folder.uri;
    this.rootPath = folder.uri.fsPath;
    this.panel = panel;
    this.cacheUri = cacheUri;
    this.cachePath = cacheUri.fsPath;
    this.disposed = false;
    this.scan = null;
    this.raster = null;
    this.scanning = false;
    this.pendingScan = false;
    this.data = null;
    this.thumbQueue = [];
    this.thumbBusy = false;
    this.generation = 0;
    this.source = normalizeSource(this.rootPath, initialSource || '');
    this.dirty = false;
    this.refreshTimer = null;
    this.watcher = null;
    this.disposables = [];
    this.disposables.push(panel.webview.onDidReceiveMessage((msg) => {
      this.onMessage(msg).catch((err) => {
        this.send({ type: 'error', message: '操作失败：' + errText(err) });
      });
    }));
    this.disposables.push(panel.onDidChangeViewState(() => this.onViewStateChanged()));
    this.disposables.push(panel.onDidDispose(() => {
      if (this.disposed) return;
      this.dispose();
    }));
    this.setupAutoRefresh();
  }

  reveal() {
    try { this.panel.reveal(vscode.ViewColumn.Active, false); } catch (_) { /* ignore */ }
  }

  send(message) {
    if (this.disposed) return;
    try {
      const result = this.panel.webview.postMessage(message);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (_) { /* webview gone */ }
  }

  ensureTrusted() {
    if (!vscode.workspace.isTrusted) {
      this.send({ type: 'error', message: '仅支持受信任的本地工作区：请先信任此工作区后再刷新。' });
      return false;
    }
    if (!isLocalUri(this.rootUri)) {
      this.send({ type: 'error', message: '仅支持本地文件系统工作区。' });
      return false;
    }
    return true;
  }

  async onMessage(msg) {
    if (this.disposed || !msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'ready':
        this.send({type: 'theme', theme: this.context.globalState?.get('theme', 'dark') || 'dark'});
        if (this.source) this.send({ type: 'source', source: this.source });
        if (this.data) this.send(this.data);
        else if (!this.scanning) this.requestScan();
        if (this.dirty && this.panel.visible && this.autoRefreshEnabled()) this.requestScan();
        break;
      case 'theme':
        if (msg.theme === 'dark' || msg.theme === 'light') {
          await this.context.globalState?.update('theme', msg.theme);
        }
        break;
      case 'refresh':
        this.requestScan();
        break;
      case 'thumbnail':
        if (this.raster && msg.id === this.raster.id && msg.generation === this.generation) {
          this.raster.finish(msg.bytes);
        }
        break;
      case 'thumbs':
        this.queueThumbs(msg.ids);
        break;
      case 'preview':
        await this.handlePreview(msg);
        break;
      case 'source': {
        if (typeof msg.source === 'string') {
          if (msg.source === '') this.source = null;
          else this.setSource(msg.source);
        }
        break;
      }
      case 'open':
        await this.openItem(msg);
        break;
      default:
        break;
    }
  }

  // Scans are strictly serialized; a refresh arriving mid-scan queues exactly one rerun.
  requestScan() {
    if (this.disposed) return;
    if (!this.ensureTrusted()) return;
    // The scan about to start (or the queued rerun) covers every change marked so far.
    this.clearRefreshTimer();
    this.dirty = false;
    if (this.scanning) {
      this.pendingScan = true;
      return;
    }
    this.scanning = true;
    this.runScan()
      .catch((err) => {
        if (!this.disposed) this.send({ type: 'error', message: errText(err) });
      })
      .then(() => {
        this.scanning = false;
        if (this.pendingScan && !this.disposed) {
          this.pendingScan = false;
          this.requestScan();
        }
      });
  }

  async runScan() {
    const scan = this.scan = acquireScan(this.context, this.folder);
    let data;
    try { data = await scan.result; }
    finally { scan.release(); this.scan = null; }
    if (this.disposed || !this.ensureTrusted()) return;
    this.data = data;
    unmatched.update(this.folder, data.items);
    this.cancelThumbs();
    this.send(data);
  }

  cancelThumbs() {
    this.generation += 1;
    this.thumbQueue.length = 0;
    this.raster?.finish(null);
  }

  setSource(source) {
    this.source = normalizeSource(this.rootPath, source);
    return this.source;
  }

  // Tell the Webview which script's outputs to show (only while a source filter is active).
  sendSource() {
    if (this.disposed || !this.source) return;
    this.send({ type: 'source', source: this.source });
  }

  autoRefreshEnabled() {
    try {
      const config = vscode.workspace.getConfiguration('plottrace', this.folder.uri);
      const value = config && typeof config.get === 'function' ? config.get('autoRefresh') : undefined;
      return value !== false;
    } catch (_) {
      return true;
    }
  }

  setupAutoRefresh() {
    try {
      const workspace = vscode.workspace;
      if (typeof workspace.createFileSystemWatcher !== 'function') return;
      const pattern = typeof vscode.RelativePattern === 'function'
        ? new vscode.RelativePattern(this.folder, '**/*')
        : this.rootPath.replace(/\\/g, '/').replace(/\/+$/, '') + '/**/*';
      const watcher = workspace.createFileSystemWatcher(pattern);
      if (!watcher) return;
      this.watcher = watcher;
      this.disposables.push(watcher);
      for (const event of ['onDidCreate', 'onDidChange', 'onDidDelete']) {
        if (typeof watcher[event] === 'function') {
          const subscription = watcher[event](uri => this.onWatchedFile(uri));
          if (subscription) this.disposables.push(subscription);
        }
      }
      if (typeof workspace.onDidChangeConfiguration === 'function') {
        const subscription = workspace.onDidChangeConfiguration(() => this.onAutoRefreshConfigChanged());
        if (subscription) this.disposables.push(subscription);
      }
    } catch (_) { /* Auto refresh is optional; manual refresh still works. */ }
  }

  onWatchedFile(uri) {
    if (this.disposed || !this.autoRefreshEnabled()) return;
    const fsPath = uri && typeof uri.fsPath === 'string' ? uri.fsPath : null;
    if (!fsPath) return;
    const rel = path.relative(path.resolve(this.rootPath), path.resolve(fsPath));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
    if (rel.split(path.sep).some(segment => SKIP_DIRS.has(segment))) return;
    if (!RELEVANT_FILE_RE.test(fsPath)) return;
    this.dirty = true;
    // A hidden panel keeps the dirty flag; the refresh runs once it becomes visible again.
    if (this.panel.visible) this.scheduleAutoRefresh();
  }

  scheduleAutoRefresh() {
    this.clearRefreshTimer();
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      if (this.disposed || !this.autoRefreshEnabled()) return;
      if (!this.panel.visible) return;
      this.requestScan();
    }, REFRESH_DEBOUNCE_MS);
  }

  clearRefreshTimer() {
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  onAutoRefreshConfigChanged() {
    if (this.disposed) return;
    if (!this.autoRefreshEnabled()) {
      this.clearRefreshTimer();
      this.dirty = false;
      return;
    }
    if (this.panel.visible && this.dirty) {
      this.clearRefreshTimer();
      this.requestScan();
    }
  }

  onViewStateChanged() {
    if (this.disposed) return;
    if (!this.panel.visible) {
      // A hidden Webview is destroyed; it cannot answer pending raster requests.
      this.cancelThumbs();
      this.clearRefreshTimer();
      return;
    }
    if (this.dirty && this.autoRefreshEnabled()) {
      this.clearRefreshTimer();
      this.requestScan();
    }
  }


  queueThumbs(ids) {
    if (!this.panel.visible || !this.data || !Array.isArray(ids)) return;
    const items = this.data.items;
    const seen = new Set();
    const batch = [];
    for (const raw of ids) {
      if (typeof raw !== 'number' && typeof raw !== 'string') continue;
      const text = String(raw).trim();
      if (!/^\d+$/.test(text)) continue;
      const id = Number(text);
      if (!Number.isSafeInteger(id) || id < 0 || id >= items.length) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      const item = items[id];
      if (!KEY_RE.test(item.key) || typeof item.path !== 'string' || !IMAGE_RE.test(item.path)) continue;
      batch.push({ id, key: item.key, path: item.path });
      if (batch.length >= MAX_THUMBS) break;
    }
    if (!batch.length) return;
    this.thumbQueue.push({ gen: this.generation, entries: batch });
    void this.pumpThumbs();
  }

  async pumpThumbs() {
    if (this.thumbBusy || this.disposed) return;
    this.thumbBusy = true;
    try {
      while (!this.disposed && this.thumbQueue.length) {
        const job = this.thumbQueue.shift();
        if (job.gen !== this.generation) continue;
        const urls = await this.generateThumbs(job);
        if (urls && job.gen === this.generation && !this.disposed && Object.keys(urls).length) {
          this.send({ type: 'thumbs', urls });
        }
      }
    } finally {
      this.thumbBusy = false;
      if (!this.disposed && this.thumbQueue.length) void this.pumpThumbs();
    }
  }

  async generateThumbs(job) {
    if (job.gen !== this.generation) return null;
    const batch = job.entries;
    const cached = await Promise.all(batch.map(({key}) =>
      fsp.access(path.join(this.cachePath, key + '.png')).then(() => true, () => false)));
    if (this.disposed || job.gen !== this.generation) return null;
    for (const [i, entry] of batch.entries()) {
      if (cached[i]) continue;
      if (this.disposed || job.gen !== this.generation) return null;
      try {
        const file = resolveWithin(this.rootPath, entry.path);
        if (!file) continue;
        const raster = await this.readSafeRaster(file);
        if (!raster) continue;
        const bytes = raster.bytes;
        if (this.disposed || job.gen !== this.generation) return null;
        const png = await new Promise(resolve => {
          const finish = data => { clearTimeout(timer); this.raster = null; resolve(data); };
          const timer = setTimeout(() => finish(null), 22000);
          this.raster = { id:entry.id, finish };
          this.send({type:'raster', id:entry.id, generation:job.gen, bytes});
        });
        if (this.disposed || job.gen !== this.generation) return null;
        if (!(png instanceof Uint8Array) || png.length < 24 || png.length > 1024 * 1024) continue;
        const buffer = Buffer.from(png);
        if (buffer.toString('hex',0,8) !== '89504e470d0a1a0a' ||
            buffer.readUInt32BE(16) > 420 || buffer.readUInt32BE(20) > 270) continue;
        await fsp.writeFile(path.join(this.cachePath, entry.key + '.png'), buffer, {flag:'wx'});
      } catch { /* Missing or unreadable images retain a placeholder. */ }
    }
    if (this.disposed || job.gen !== this.generation) return null;
    const urls = {};
    for (const entry of batch) {
      if (!KEY_RE.test(entry.key)) continue;
      const file = path.join(this.cachePath, entry.key + '.png');
      const rel = path.relative(this.cachePath, file);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      let isFile = false;
      try { isFile = fs.statSync(file).isFile(); } catch (_) { /* missing */ }
      if (!isFile) continue;
      let url = '';
      try { url = this.panel.webview.asWebviewUri(vscode.Uri.file(file)).toString(); } catch (_) { continue; }
      if (!url) continue;
      urls[String(entry.id)] = url;
    }
    return urls;
  }

  // Hover preview: return the untouched original raster (PNG/JPEG/WebP) under the same safety limits.
  async handlePreview(msg) {
    if (this.disposed) return;
    const id = msg.id;
    const request = msg.request;
    const reply = (bytes, size) => {
      if (this.disposed) return;
      if (bytes) this.send({ type: 'preview', id, request, bytes, size });
      else this.send({ type: 'preview', id, request, bytes: null });
    };
    try {
      const items = this.data ? this.data.items : [];
      if (!Number.isInteger(id) || id < 0 || id >= items.length) { reply(null); return; }
      const item = items[id];
      if (!item || typeof item.path !== 'string' || !IMAGE_RE.test(item.path)) { reply(null); return; }
      const file = resolveWithin(this.rootPath, item.path);
      if (!file) { reply(null); return; }
      const raster = await this.readSafeRaster(file);
      if (this.disposed) return;
      if (!raster) { reply(null); return; }
      reply(raster.bytes, raster.size);
    } catch (_) {
      reply(null);
    }
  }

  // Shared gate for original rasters: trusted local workspace, realpath containment, size and pixel limits.
  async readSafeRaster(file) {
    if (!vscode.workspace.isTrusted || !isLocalUri(this.rootUri)) return null;
    const rel = path.relative(await fsp.realpath(this.rootPath), await fsp.realpath(file));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const stat = await fsp.lstat(file);
    if (!stat.isFile() || stat.size > MAX_RASTER_BYTES) return null;
    const raw = await fsp.readFile(file);
    if (!withinPixelLimit(raw)) return null;
    return { bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), size: raw.byteLength };
  }

  async openItem(msg) {
    if (!this.ensureTrusted()) return;
    const items = this.data ? this.data.items : [];
    const id = msg.id;
    if (!Number.isInteger(id) || id < 0 || id >= items.length) {
      this.send({ type: 'error', message: '无法打开：条目不存在，请先刷新图谱。' });
      return;
    }
    const item = items[id];
    const linkIndex = msg.link;
    let targetPath = null;
    let line = null;
    if (linkIndex === undefined || linkIndex === null) {
      targetPath = resolveWithin(this.rootPath, item.path);
      if (!targetPath) {
        this.send({ type: 'error', message: '无法打开：文件路径超出工作区范围。' });
        return;
      }
    } else {
      if (!Number.isInteger(linkIndex) || linkIndex < 0 || linkIndex >= item.links.length) {
        this.send({ type: 'error', message: '无法打开：来源不存在，请刷新后重试。' });
        return;
      }
      const link = item.links[linkIndex];
      targetPath = resolveWithin(this.rootPath, link.source);
      if (!targetPath) {
        this.send({ type: 'error', message: '无法打开：来源路径超出工作区范围。' });
        return;
      }
      line = Number.isFinite(link.line) ? Math.max(1, Math.floor(link.line)) : 1;
    }
    const viewColumn = this.panel.viewColumn ?? vscode.ViewColumn.Active;
    try {
      if (line !== null) {
        await openSource(targetPath, line, viewColumn);
      } else {
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(targetPath), {
          viewColumn, preview: false, preserveFocus: false,
        });
      }
    } catch (err) {
      this.send({ type: 'error', message: '打开文件失败：' + errText(err) });
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingScan = false;
    this.clearRefreshTimer();
    this.dirty = false;
    this.cancelThumbs();
    this.scan?.release();
    for (const d of this.disposables.splice(0)) {
      try { d.dispose(); } catch (_) { /* ignore */ }
    }
    try { this.panel.dispose(); } catch (_) { /* ignore */ }
  }
}

function buildHtml(context, panel) {
  const webview = panel.webview;
  return fsp.readFile(path.join(context.extensionPath, 'index.html'), 'utf8').then((source) => {
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'ui.js')).toString();
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'style.css')).toString();
    const nonce = crypto.randomBytes(16).toString('base64');
    return source
      .split('{{csp}}').join(webview.cspSource)
      .split('{{script}}').join(scriptUri)
      .split('{{previewScript}}').join(webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'preview.js')).toString())
      .split('{{previewStyle}}').join(webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'preview.css')).toString())
      .split('{{style}}').join(styleUri)
      .split('{{nonce}}').join(nonce);
  });
}

class UnmatchedTree {
  constructor() {
    this.changed = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.changed.event;
    this.paths = [];
  }
  update(folder, items = []) {
    this.folder = folder;
    this.paths = items.filter(item => !item.links.length).map(item => item.path);
    this.changed.fire(undefined);
  }
  getTreeItem(item) { return item; }
  getChildren(parent) {
    if (!this.folder) return [];
    if (!parent) {
      const count = this.paths.length;
      const group = new vscode.TreeItem(`未匹配产物 (${count})`, count
        ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
      group.id = 'plottrace.unmatched';
      group.tooltip = `${this.folder.name}：没有找到保存脚本的产物（不含候选匹配）`;
      return [group];
    }
    if (parent.id !== 'plottrace.unmatched') return [];
    return this.paths.map(relative => {
      const uri = vscode.Uri.joinPath(this.folder.uri, ...relative.split('/'));
      const item = new vscode.TreeItem(path.basename(relative));
      item.resourceUri = uri;
      item.description = path.posix.dirname(relative) === '.' ? '工作区根目录' : path.posix.dirname(relative);
      item.tooltip = relative;
      item.command = {command:'vscode.open', title:'打开产物', arguments:[uri, {preview:false}]};
      return item;
    });
  }
  dispose() { this.changed.dispose(); }
}

let unmatched;
const clearing = new Set();

async function clearCache(context, all = false) {
  const folder = all ? null : current?.folder || pickFolder();
  if (!all && !trustedLocalFolder(folder)) return;
  const root = folder?.uri.fsPath;
  const ok = await vscode.window.showWarningMessage(
    `清理${all ? '所有工作区' : root}的 PlotTrace 缓存？将关闭相关图谱并删除索引与缩略图，不会修改原始文件。`,
    {modal:true}, '清理');
  if (ok !== '清理' || clearing.size) return;
  if ((all ? scans.size : scans.has(root)) || (current?.thumbBusy && (all || current.rootPath === root))) {
    return notify('showInformationMessage', 'PlotTrace：扫描或缩略图生成中，请完成后再清理。');
  }
  clearing.add(all ? '*' : root);
  try {
    if (all || current?.rootPath === root) current?.dispose();
    if (all || unmatched.folder?.uri.fsPath === root) unmatched.update(undefined);
    const removed = await new Promise((resolve, reject) => {
      const worker = new Worker(path.join(context.extensionPath, 'cache.js'), {
        workerData: {globalStorage:context.globalStorageUri.fsPath, legacyStorage:context.storageUri?.fsPath,
          key:all ? undefined : path.basename(cacheFor(context,folder).fsPath)},
      });
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('缓存清理已停止')));
    });
    notify('showInformationMessage', `PlotTrace：已清理 ${removed} 个缓存文件。`);
  } catch (error) {
    notify('showErrorMessage', 'PlotTrace：清理失败：' + errText(error));
  } finally { clearing.clear(); }
}

let current = null;

// "查看产物" entry: only Python .py files; filters the PlotTrace graph to this script's outputs.
async function showOutputs(context, resource) {
  const uri = resource && resource.fsPath ? resource : activeResource();
  if (!isPythonFile(uri)) {
    return notify('showInformationMessage', 'PlotTrace：请先打开工作区内的 Python 脚本。');
  }
  const folder = typeof vscode.workspace.getWorkspaceFolder === 'function'
    ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
  if (!folder) return notify('showInformationMessage', 'PlotTrace：脚本不在当前工作区内。');
  if (!trustedLocalFolder(folder)) return;
  if (clearing.has('*') || clearing.has(folder.uri.fsPath)) return notify('showInformationMessage', 'PlotTrace：正在清理缓存。');
  const source = normalizeSource(folder.uri.fsPath, relativeSlashPath(folder.uri.fsPath, uri.fsPath));
  if (!source) return;
  if (current && !current.disposed && current.rootUri.toString() === folder.uri.toString()) {
    current.setSource(source);
    current.reveal();
    current.sendSource();
    if (!current.data && !current.scanning) current.requestScan();
    return;
  }
  await openPlot(context, { folder, source });
}

async function openPlot(context, options = {}) {
  const folder = options.folder || pickFolder();
  if (!folder) {
    notify('showWarningMessage', 'PlotTrace：请先打开一个文件夹工作区。');
    return;
  }
  if (!trustedLocalFolder(folder)) return;
  if (clearing.has('*') || clearing.has(folder.uri.fsPath)) return notify('showInformationMessage', 'PlotTrace：正在清理缓存。');
  if (current && !current.disposed && current.rootUri.toString() === folder.uri.toString()) {
    const source = options.source != null ? normalizeSource(current.rootPath, options.source) : null;
    if (source) {
      current.setSource(source);
      current.sendSource();
    } else if (current.source) {
      current.setSource(null);
      current.send({ type: 'source', source: '' });
    }
    current.reveal();
    current.requestScan();
    return;
  }
  if (current) {
    const old = current;
    current = null;
    old.dispose();
  }
  unmatched.update(undefined);
  const cacheUri = cacheFor(context, folder);
  const panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'PlotTrace', vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: false,
    // Only the bundled UI assets and this workspace's cache directory are reachable.
    localResourceRoots: [context.extensionUri, cacheUri],
  });
  const controller = new PlotTraceController(context, folder, panel, cacheUri, options.source != null ? options.source : null);
  current = controller;
  panel.onDidDispose(() => {
    if (current === controller) current = null;
  });
  try {
    panel.webview.html = await buildHtml(context, panel);
  } catch (err) {
    controller.dispose();
    if (current === controller) current = null;
    notify('showErrorMessage', 'PlotTrace：无法加载界面文件（index.html / ui.js / style.css）：' + errText(err));
  }
}

function activate(context) {
  unmatched = new UnmatchedTree();
  const home = vscode.window.createTreeView('plottrace.home', {
    treeDataProvider: unmatched,
  });
  let visible = false;
  function onVisibility(event) {
    if (visible === event.visible) return;
    visible = event.visible;
    if (visible && vscode.workspace.workspaceFolders?.length) return openPlot(context);
  }
  context.subscriptions.push(
    unmatched,
    vscode.commands.registerCommand('plottrace.clearCache', () => clearCache(context)),
    vscode.commands.registerCommand('plottrace.clearAllCaches', () => clearCache(context, true)),
    home, home.onDidChangeVisibility(onVisibility),
    vscode.commands.registerCommand('plottrace.trace', uri => traceImage(context, uri)),
    vscode.commands.registerCommand('plottrace.outputs', uri => showOutputs(context, uri)),
    vscode.commands.registerCommand('plottrace.open', () => openPlot(context)),
    new vscode.Disposable(() => {
      if (current) {
        const old = current;
        current = null;
        old.dispose();
      }
      killAll();
    })
  );
  registerTraceStatus(context);
  onVisibility(home);
}

function deactivate() {
  if (current) {
    const old = current;
    current = null;
    old.dispose();
  }
  killAll();
}

module.exports = {
  activate,
  deactivate,
};
