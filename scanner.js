'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {parentPort, workerData} = require('worker_threads');
const {read} = require('./reader');
const {cleanWorkspace, cleanStorage} = require('./cache');
const skip = new Set(['.git','.venv','venv','node_modules','__pycache__','.ipynb_checkpoints','.vscode']);
const slash = file => file.split(path.sep).join('/');
const fold = process.platform === 'win32' ? s => s.toLowerCase() : s => s;

function recentFirst(items) {
  const order = new Intl.Collator('en', {numeric:true, sensitivity:'base'});
  items.sort((a,b) => b.modified - a.modified || order.compare(a.path,b.path) || a.path.localeCompare(b.path));
  const groups = [], latest = new Map();
  for (const item of items) {
    const [link] = item.links;
    const source = item.links.length === 1 && !link.uncertain ? link.source : null;
    let batch = latest.get(source);
    if (!batch || batch[0].modified - item.modified > 300000) {
      groups.push(batch = []);
      if (source) latest.set(source, batch);
    }
    batch.push(item);
  }
  return groups.flat();
}

// Only * is special. Match segments without constructing a regex from user code.
function matches(segment, pattern) {
  const parts = pattern.split('*');
  if (parts.length === 1) return segment === pattern;
  if (!segment.startsWith(parts[0]) || !segment.endsWith(parts.at(-1))) return false;
  let pos = parts[0].length;
  for (const part of parts.slice(1,-1)) {
    pos = segment.indexOf(part, pos);
    if (pos < 0) return false;
    pos += part.length;
  }
  return pos <= segment.length - parts.at(-1).length;
}

function candidates(pattern, root, file, files) {
  const found = new Set();
  const bases = new Set([root, path.dirname(file)]);
  if (!pattern.includes('*')) {
    for (const base of bases) {
      const item = files.get(fold(path.resolve(base, pattern)));
      if (item) found.add(item);
    }
    return found;
  }
  if (!path.parse(pattern).name.replace(/[*_.-]/g, '')) return found;
  const suffix = pattern.startsWith('*' + path.sep);
  const tests = suffix ? [pattern.slice(2)] : [...bases].map(base => path.resolve(base, pattern));
  for (const test of tests) {
    const parts = fold(test).split(path.sep);
    for (const [key,item] of files) {
      const names = suffix ? fold(item.path).split('/') : key.split(path.sep);
      const offset = names.length - parts.length;
      if (offset < 0 || (!suffix && offset)) continue;
      if (parts.every((p,i) => matches(names[offset+i],p))) found.add(item);
    }
  }
  return found;
}

function scan(root, cache, legacy) {
  let complete = true;
  const index = path.join(cache, 'v2.json');
  fs.mkdirSync(cache, {recursive:true});
  let old = {};
  try {
    const data = JSON.parse(fs.readFileSync(index, 'utf8'));
    if (data.engine === 1 && data.records) old = data.records;
  } catch { /* First scan or interrupted write. */ }
  const scripts = new Map(), files = new Map(), errors = [];
  const pending = [root];
  const relative = p => slash(path.relative(root,p));
  while (pending.length) {
    const base = pending.pop();
    let entries;
    try { entries = fs.readdirSync(base, {withFileTypes:true}); }
    catch (err) { if (base === root) throw err; complete = false; continue; }
    for (const entry of entries) {
      const p = path.join(base,entry.name);
      if (entry.isDirectory() && !skip.has(entry.name)) pending.push(p);
      if (!entry.isFile() || !/.(py|png|jpe?g|webp|pdf|svg|csv)$/i.test(p)) continue;
      let stat;
      try { stat = fs.lstatSync(p,{bigint:true}); } catch { complete = false; continue; }
      if (!stat.isFile()) continue;
      const stamp = `${stat.mtimeNs}:${stat.size}`;
      if (/.py$/i.test(p)) scripts.set(p,stamp);
      else {
        const key = crypto.createHash('sha256').update(p + '\0' + stamp).digest('hex').slice(0,24);
        files.set(fold(p), {path:relative(p), key, links:[], modified:Number(stat.mtimeNs/1000000n)});
      }
    }
  }
  // Invalidate importers transitively, including newly created and deleted modules.
  const dirty = new Set(), importers = new Map();
  for (const p of new Set([...Object.keys(old), ...scripts.keys()])) {
    if (old[p]?.stamp !== scripts.get(p)) dirty.add(p);
    for (const dep of old[p]?.deps || []) {
      if (!importers.has(dep)) importers.set(dep, []);
      importers.get(dep).push(p);
    }
  }
  for (const p of dirty) for (const owner of importers.get(p) || []) dirty.add(owner);
  const records = Object.create(null), parsed = new Set();
  function load(p, globals = true) {
    if (!scripts.has(p) || parsed.has(p)) return records[p] || {};
    if (!globals && !dirty.has(p)) return records[p] = old[p];
    parsed.add(p);
    records[p] = {};
    try {
      const text = fs.readFileSync(p,'utf8');
      const result = read(p,text,load);
      if (result.error) errors.push(relative(p));
      return records[p] = {...result, stamp:result.error ? null : scripts.get(p)};
    } catch { errors.push(relative(p)); return {}; }
  }
  for (const p of [...scripts.keys()].sort()) {
    const seen = new Set();
    for (const [line,method,pattern] of load(p,false).calls || []) {
      const signature = JSON.stringify([line,method,pattern]);
      if (seen.has(signature)) continue;
      seen.add(signature);
      const found = candidates(pattern,root,p,files);
      for (const item of found) {
        item.links.push({source:relative(p),line,method,uncertain:pattern.includes('*') || found.size>1});
      }
    }
  }
  // Keep inferred outputs, not unrelated script constants.
  for (const record of Object.values(records)) delete record.env;
  fs.writeFileSync(index,JSON.stringify({engine:1,records}));
  if (complete) {
    try {
      cleanWorkspace(cache, new Set(Array.from(files.values(), item => item.key)));
      if (legacy && legacy !== path.dirname(path.dirname(cache))) cleanStorage(legacy, path.basename(cache));
    } catch { /* A busy cache file can be retried on the next scan. */ }
  }
  return {items:recentFirst([...files.values()]), scripts:scripts.size, errors, parsed:parsed.size};
}

if (parentPort) parentPort.postMessage(scan(workerData.root,workerData.cache,workerData.legacy));
module.exports = {scan};
