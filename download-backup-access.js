// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Provider-neutral access to a backup folder the person selects, in extension pages.

   Two read-only adapters give the same shape: entries { path, size, lastModified } with paths
   relative to the selected folder (its own name first), and file(path) for reading one file.
   - Directory input (<input type=file webkitdirectory>): Chrome and Firefox. A new selection is
     needed after the page reloads.
   - Directory handle (showDirectoryPicker): Chrome. The handle may be kept for this browser only
     (never exported); the browser may ask again before it can be read.
   Neither adapter writes, renames, moves or deletes anything, and nothing outside the selected
   folder is listed. A verifier pool hashes files in workers with bounded concurrency. */
(function (global) {
  'use strict';
  const MAX_FILES = 500000;
  // From a directory <input>'s selection.
  function fromInput(fileList) {
    const files = [...fileList], byPath = new Map(), entries = [];
    for (const f of files.slice(0, MAX_FILES)) {
      const path = f.webkitRelativePath || f.name;
      byPath.set(path, f); entries.push({ path, size: f.size, lastModified: f.lastModified });
    }
    return { kind: 'input', root: entries[0]?.path.split('/')[0] ?? null, entries, complete: files.length <= MAX_FILES, errors: 0, file: async path => byPath.get(path) ?? null };
  }
  // From a directory handle: a bounded, cancellable recursive listing. Unreadable folders are
  // counted; when any occurs the listing is incomplete (and nothing will be called missing).
  async function fromHandle(root, { signal, onProgress } = {}) {
    const entries = [], handles = new Map(); let errors = 0, folders = 0;
    async function walk(dir, prefix, depth) {
      if (depth > 64) { errors++; return; }
      let iterator;
      try { iterator = dir.entries(); } catch { errors++; return; }
      try {
        for await (const [name, handle] of iterator) {
          if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
          const path = prefix + '/' + name;
          if (handle.kind === 'directory') { folders++; await walk(handle, path, depth + 1); continue; }
          if (entries.length >= MAX_FILES) { errors++; return; }
          try { const f = await handle.getFile(); entries.push({ path, size: f.size, lastModified: f.lastModified }); handles.set(path, handle); }
          catch { errors++; }
          if (entries.length % 500 === 0) onProgress?.({ files: entries.length, folders });
        }
      } catch (error) { if (error?.name === 'AbortError') throw error; errors++; }
    }
    await walk(root, root.name, 0);
    return { kind: 'handle', root: root.name, entries, complete: errors === 0, errors, file: async path => handles.get(path)?.getFile() ?? null, handleOf: path => handles.get(path) ?? null };
  }
  // Read permission for a kept handle: 'granted', 'prompt' (ask with a click) or 'denied'.
  async function permission(handle, ask = false) {
    if (!handle?.queryPermission) return 'unsupported';
    let state = await handle.queryPermission({ mode: 'read' }).catch(() => 'denied');
    if (state === 'prompt' && ask) state = await handle.requestPermission({ mode: 'read' }).catch(() => 'denied');
    return state;
  }

  // A small pool of workers hashing one file each. verify(file, algorithms) -> result.
  function verifier({ url = 'download-verify-worker.js', workers = 2 } = {}) {
    const idle = [], all = [], waiting = [], pending = new Map(); let next = 0, closed = false;
    for (let i = 0; i < Math.max(1, Math.min(workers, 4)); i++) {
      const w = new Worker(url); all.push(w); idle.push(w);
      w.onmessage = e => { const m = e.data, job = pending.get(m.id); if (!job) return; if (m.type === 'progress') { job.onProgress?.(m); return; } pending.delete(m.id); job.resolve(m); idle.push(job.worker); pump(); };
      // A worker that fails is stopped: its file counts as unreadable and the others continue. When
      // no worker is left, the files still waiting are unreadable too (nothing waits forever).
      w.onerror = e => {
        e.preventDefault?.();
        for (const [id, job] of pending) if (job.worker === w) { pending.delete(id); job.resolve({ id, status: 'unreadable', error: 'WorkerError' }); }
        all.splice(all.indexOf(w), 1); if (idle.includes(w)) idle.splice(idle.indexOf(w), 1); w.terminate();
        if (!all.length) for (const job of waiting.splice(0)) job.resolve({ id: job.id, status: 'unreadable', error: 'WorkerError' });
        pump();
      };
    }
    function pump() { while (!closed && idle.length && waiting.length) { const job = waiting.shift(), worker = idle.pop(); job.worker = worker; pending.set(job.id, job); worker.postMessage({ op: 'verify', id: job.id, file: job.file, algorithms: job.algorithms, head: job.head }); } }
    return {
      verify(file, algorithms, { head = 0, onProgress } = {}) { return new Promise(resolve => { if (closed) { resolve({ status: 'cancelled' }); return; } if (!all.length) { resolve({ status: 'unreadable', error: 'WorkerError' }); return; } const id = ++next; waiting.push({ id, file, algorithms, head, onProgress, resolve }); pump(); }); },
      cancel() { for (const job of waiting.splice(0)) job.resolve({ id: job.id, status: 'cancelled' }); for (const [id, job] of pending) job.worker.postMessage({ op: 'cancel', id }); },
      close() { closed = true; this.cancel(); setTimeout(() => { for (const w of all) w.terminate(); }, 1000); },
      get busy() { return pending.size + waiting.length; }
    };
  }
  // Keeping a handle (Chrome) in this browser only, in a small page-owned database.
  const handleStore = {
    open: () => new Promise((res, rej) => {
      const r = indexedDB.open('hcl-backup-handles', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('handles');
      r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); res(r.result); };
      r.onerror = () => rej(r.error);
    }),
    async use(mode, operation) {
      const db = await this.open();
      try {
        return await new Promise((res, rej) => {
          const t = db.transaction('handles', mode), request = operation(t.objectStore('handles'));
          t.oncomplete = () => res(request.result ?? null);
          t.onabort = () => rej(t.error ?? Error('Backup folder storage was interrupted.'));
        });
      } finally { db.close(); }
    },
    put(id, handle) { return this.use('readwrite', store => store.put(handle, id)); },
    get(id) { return this.use('readonly', store => store.get(id)); },
    remove(id) { return this.use('readwrite', store => store.delete(id)); }
  };
  global.LibraryBackupAccess = Object.freeze({ fromInput, fromHandle, permission, verifier, handleStore, pickerAvailable: () => typeof global.showDirectoryPicker === 'function', MAX_FILES });
})(globalThis);
