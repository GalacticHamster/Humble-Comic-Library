// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Checksum worker for local backup verification. Reads one user-selected file at a time in bounded
   slices (never the whole file in memory), hashes it with the provider-published algorithms, and
   reports progress. A cancelled or failed read never produces a checksum. Files never leave the
   computer: nothing here sends data anywhere. */
importScripts('download-hash.js');
const CHUNK = 4 * 1024 * 1024, PROGRESS = 16 * 1024 * 1024;
// Files being read, and those asked to stop. A cancel for a file that already finished is ignored.
const active = new Set(), cancelled = new Set();
onmessage = async event => {
  const m = event.data;
  if (m?.op === 'cancel') { if (active.has(m.id)) cancelled.add(m.id); return; }
  if (m?.op !== 'verify') return;
  const { id, file, algorithms = [], head = 0 } = m;
  active.add(id);
  try {
    const hashers = algorithms.filter(a => LibraryDownloadHash.ALGORITHMS.includes(a)).map(a => LibraryDownloadHash.create(a));
    const total = file.size;
    let offset = 0, reported = 0, first = null;
    while (offset < total) {
      if (cancelled.has(id)) { postMessage({ id, type: 'result', status: 'cancelled', bytes: offset }); return; }
      const end = Math.min(total, offset + CHUNK);
      const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
      // A short read means the file changed after it was selected.
      if (bytes.length !== end - offset) { postMessage({ id, type: 'result', status: 'changed', bytes: offset }); return; }
      if (offset === 0 && head) first = bytes.slice(0, head);
      for (const h of hashers) h.update(bytes);
      offset = end;
      if (offset - reported >= PROGRESS) { reported = offset; postMessage({ id, type: 'progress', bytes: offset, total }); }
    }
    if (total === 0 && head) first = new Uint8Array(0);
    if (cancelled.has(id)) { postMessage({ id, type: 'result', status: 'cancelled', bytes: offset }); return; }
    postMessage({ id, type: 'result', status: 'complete', bytes: offset, digests: Object.fromEntries(hashers.map(h => [h.algorithm, h.digest()])), head: first });
  } catch (error) {
    // Browsers refuse to read a selected file that changed or disappeared since it was chosen.
    const name = String(error?.name ?? '');
    postMessage({ id, type: 'result', status: name === 'NotReadableError' || name === 'NotFoundError' ? 'changed' : 'unreadable', error: name.slice(0, 40) || 'Error' });
  } finally { active.delete(id); cancelled.delete(id); }
};
