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
  const storage = context.storageUri || context.globalStorageUri;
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
      workerData: { root, cache: cacheFor(context, folder).fsPath },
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
  if (clearing.has(folder.uri.fsPath)) return notify('showInformationMessage', 'PlotTrace：正在清理缓存。');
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

function registerTraceStatus(context) {
  const {window, workspace} = vscode;
  const item = window.createStatusBarItem('plottrace.trace', vscode.StatusBarAlignment.Right, 100);
  item.name = 'PlotTrace: 溯源当前图片';
  item.text = '$(go-to-file) 溯源';
  item.tooltip = 'PlotTrace：打开当前图片的来源脚本';
  item.command = 'plottrace.trace';
  function update() {
    const uri = activeResource();
    if (workspace.isTrusted && isImage(uri) && workspace.getWorkspaceFolder(uri)) item.show();
    else item.hide();
  }
  context.subscriptions.push(item,
    window.tabGroups.onDidChangeTabs(update),
    window.tabGroups.onDidChangeTabGroups(update),
    window.onDidChangeActiveTextEditor(update),
    workspace.onDidChangeWorkspaceFolders(update));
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
  constructor(context, folder, panel, cacheUri) {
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
    this.disposables = [];
    this.disposables.push(panel.webview.onDidReceiveMessage((msg) => {
      this.onMessage(msg).catch((err) => {
        this.send({ type: 'error', message: '操作失败：' + errText(err) });
      });
    }));
    this.disposables.push(panel.onDidChangeViewState(() => {
      // A hidden Webview is destroyed; it cannot answer pending raster requests.
      if (!panel.visible) this.cancelThumbs();
    }));
    this.disposables.push(panel.onDidDispose(() => {
      if (this.disposed) return;
      this.dispose();
    }));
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
        if (this.data) this.send(this.data);
        else if (!this.scanning) this.requestScan();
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
        if (!file || !vscode.workspace.isTrusted) continue;
        const rel = path.relative(await fsp.realpath(this.rootPath), await fsp.realpath(file));
        if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
        const stat = await fsp.lstat(file);
        if (!stat.isFile() || stat.size > 32 * 1024 * 1024) continue;
        const raw = await fsp.readFile(file);
        if (!withinPixelLimit(raw)) continue;
        const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
        if (this.disposed || job.gen !== this.generation) return null;
        const png = await new Promise(resolve => {
          const finish = data => { clearTimeout(timer); this.raster = null; resolve(data); };
          const timer = setTimeout(() => finish(null), 22000);
          this.raster = { id:entry.id, finish };
          this.send({type:'raster', id:entry.id, generation:job.gen, bytes});
        });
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

async function clearCache(context) {
  const folder = current?.folder || pickFolder();
  if (!trustedLocalFolder(folder)) return;
  const root = folder.uri.fsPath;
  const dir = cacheFor(context, folder).fsPath;
  const ok = await vscode.window.showWarningMessage(
    `清理 ${root} 的 PlotTrace 缓存？将关闭该图谱并删除索引与缩略图，不会修改原始文件。`,
    {modal:true}, '清理');
  if (ok !== '清理' || clearing.has(root)) return;
  if (scans.has(root) || (current?.rootPath === root && current.thumbBusy)) {
    return notify('showInformationMessage', 'PlotTrace：扫描或缩略图生成中，请完成后再清理。');
  }
  clearing.add(root);
  try {
    if (current?.rootPath === root) current.dispose();
    if (unmatched.folder?.uri.fsPath === root) unmatched.update(undefined);
    // Limit deletion to known cache files, never traverse directories or links.
    const storage = (context.storageUri || context.globalStorageUri).fsPath;
    const relative = path.relative(storage, dir).split(path.sep).join('/');
    if (!/^plottrace-cache\/[a-f0-9]{20}$/.test(relative)) throw Error('缓存目录异常');
    for (const part of [path.dirname(dir), dir]) {
      if ((await fsp.lstat(part)).isSymbolicLink()) throw Error('缓存目录是链接，已停止清理');
    }
    let removed = 0;
    for (const entry of await fsp.readdir(dir, {withFileTypes:true})) {
      if (!entry.isFile() || !/^(?:v[12]\.json|[a-f0-9]{24}\.png)$/.test(entry.name)) continue;
      await fsp.unlink(path.join(dir, entry.name));
      removed++;
    }
    notify('showInformationMessage', `PlotTrace：已清理 ${removed} 个缓存文件。`);
  } catch (error) {
    if (error.code === 'ENOENT') notify('showInformationMessage', 'PlotTrace：没有可清理的缓存。');
    else notify('showErrorMessage', 'PlotTrace：清理失败：' + errText(error));
  } finally { clearing.delete(root); }
}

let current = null;

async function openPlot(context) {
  const folder = pickFolder();
  if (!folder) {
    notify('showWarningMessage', 'PlotTrace：请先打开一个文件夹工作区。');
    return;
  }
  if (!trustedLocalFolder(folder)) return;
  if (clearing.has(folder.uri.fsPath)) return notify('showInformationMessage', 'PlotTrace：正在清理缓存。');
  if (current && !current.disposed && current.rootUri.toString() === folder.uri.toString()) {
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
  const controller = new PlotTraceController(context, folder, panel, cacheUri);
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
    home, home.onDidChangeVisibility(onVisibility),
    vscode.commands.registerCommand('plottrace.trace', uri => traceImage(context, uri)),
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
