'use strict';
const fs = require('fs');
const path = require('path');
const {name, publisher} = require('./package.json');
const id = `${publisher}.${name}`.toLowerCase();
const bucket = 'plottrace-cache';
const workspaceKey = /^[a-f0-9]{20}$/;
const thumbnail = /^([a-f0-9]{24})[.]png$/;

// Never follow links below a storage root or recursively delete a directory.
function directory(dir) {
  const info = fs.lstatSync(dir, {throwIfNoEntry:false});
  return !!info && info.isDirectory() && !info.isSymbolicLink();
}

function storageDirectory(storage) {
  const parent = path.dirname(storage);
  return directory(parent) && (path.basename(parent) === 'globalStorage' || directory(path.dirname(parent))) && directory(storage);
}

function empty(dir) {
  try { fs.rmdirSync(dir); }
  catch (err) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(err.code)) throw err; }
}

// In a scan, keep the index and all live thumbnails. Manual cleanup removes both.
function cleanWorkspace(dir, live) {
  const parent = path.dirname(dir);
  if (!workspaceKey.test(path.basename(dir)) || path.basename(parent) !== bucket ||
      !storageDirectory(path.dirname(parent)) || !directory(parent) || !directory(dir)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(dir, {withFileTypes:true})) {
    if (!entry.isFile()) continue;
    const match = thumbnail.exec(entry.name);
    if (match) {
      if (live?.has(match[1])) continue;
    } else if (live || !/^v[12][.]json$/.test(entry.name)) continue;
    try { fs.unlinkSync(path.join(dir, entry.name)); count++; }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  if (!live) empty(dir);
  return count;
}

function cleanStorage(storage, key) {
  const root = path.join(storage, bucket);
  if (!storageDirectory(storage) || !directory(root)) return 0;
  let removed = 0;
  for (const entry of key ? [key] : fs.readdirSync(root)) {
    if (workspaceKey.test(entry)) removed += cleanWorkspace(path.join(root, entry));
  }
  empty(root);
  return removed;
}

// The old layout used workspaceStorage/<VS Code workspace id>/<extension id>.
function clear(globalStorage, legacyStorage, key) {
  let removed = cleanStorage(globalStorage, key);
  if (legacyStorage) removed += cleanStorage(legacyStorage, key);
  const user = path.dirname(path.dirname(globalStorage));
  const old = path.join(user, 'workspaceStorage');
  if (path.basename(path.dirname(globalStorage)) === 'globalStorage' && directory(old)) {
    for (const workspace of fs.readdirSync(old, {withFileTypes:true})) {
      if (!workspace.isDirectory() || !/^[a-f0-9]+$/i.test(workspace.name)) continue;
      const storage = path.join(old, workspace.name, id);
      if (storage !== legacyStorage) removed += cleanStorage(storage, key);
    }
  }
  return removed;
}

module.exports = {cleanWorkspace, cleanStorage, clear, id, bucket};

if (require.main === module) {
  const {parentPort, workerData} = require('worker_threads');
  if (parentPort) parentPort.postMessage(clear(workerData.globalStorage, workerData.legacyStorage, workerData.key));
}
