// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Provider-neutral existing-backup recognition: a bounded local file index from a user-selected
   directory, conservative matching of local files to provider file records, scope detection,
   checksum results, reuse of earlier verification, and backup summaries.

   Pure functions over plain data: no browser, storage or provider access. Local paths are relative
   to the directory the user selected; nothing here sees or stores an absolute path.

   Evidence ranks, strongest first, for one provider file and one local file:
     path         the local path ends with the file's expected bundle folder and name, size agrees
     path-renamed as above, but the extension differs (a browser renamed it): needs a checksum or
                  a format check before it counts
     name-size    same file name and size, elsewhere; unique among provider files and local files
   A file name alone, a size alone, or a similar title never establishes identity. */
(function (global) {
  'use strict';
  // Folders that belong to tools, not to the backup: listed as ignored, never read.
  const IGNORED_FOLDERS = new Set(['_sync_state', '.git', '$recycle.bin', 'system volume information', '.trash', '.trashes', '.ds_store']);
  // Names of incomplete or temporary transfers.
  const PARTIAL = /\.(?:part|crdownload|partial|download|tmp|temp|opdownload|!ut|bc!|aria2)$/iu;
  const norm = s => String(s ?? '').normalize('NFC').toLowerCase();
  const stemOf = name => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(0, i) : name; };
  const extOf = name => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(i + 1).toLowerCase() : ''; };

  // A safe relative path as segments, or null. Separators of either kind; no traversal, no absolute.
  function segments(path) {
    if (typeof path !== 'string' || !path || path.length > 2000) return null;
    const parts = path.replace(/\\/gu, '/').split('/');
    if (parts[0] === '' || /^[A-Za-z]:$/u.test(parts[0])) return null;
    if (parts.some(p => !p || p === '.' || p === '..' || /[\u0000-\u001f]/u.test(p))) return null;
    return parts.map(p => p.normalize('NFC'));
  }
  // Why a local file cannot count as a backed-up copy, or null.
  function incomplete(name, size, expectedSize = null) {
    if (PARTIAL.test(name)) return 'partial-transfer';
    if (/^~\$|^\.~lock\./u.test(name)) return 'temporary-file';
    if (size === 0 && expectedSize !== 0) return 'empty-file';
    return null;
  }

  // ---------------------------------------------------------------- local index
  // entries: [{ path, size, lastModified }] from a directory selection, path including the selected
  // folder's own name as its first segment (as browsers report it). Bounded: at most `limit` files.
  function buildIndex(entries, { limit = 500000 } = {}) {
    const index = { files: [], byName: new Map(), byStem: new Map(), partial: [], ignored: 0, rejected: 0, root: null, truncated: false, ignoredFolders: new Set() };
    for (const raw of entries) {
      if (index.files.length >= limit) { index.truncated = true; break; }
      const parts = segments(raw?.path);
      if (!parts || !Number.isSafeInteger(raw.size) || raw.size < 0) { index.rejected++; continue; }
      index.root ??= parts[0];
      const ignored = parts.slice(0, -1).find(p => IGNORED_FOLDERS.has(p.toLowerCase()));
      if (ignored) { index.ignored++; index.ignoredFolders.add(ignored); continue; }
      const name = parts.at(-1), entry = { id: index.files.length, path: parts.join('/'), segments: parts, lower: parts.map(norm), name, size: raw.size, lastModified: Number.isFinite(raw.lastModified) ? raw.lastModified : null };
      const why = incomplete(name, raw.size);
      if (why && why !== 'empty-file') { index.partial.push({ path: entry.path, reason: why, size: raw.size }); continue; }
      index.files.push(entry);
      const add = (map, key) => { if (!map.has(key)) map.set(key, []); map.get(key).push(entry); };
      add(index.byName, norm(name)); add(index.byStem, norm(stemOf(name)));
    }
    index.ignoredFolders = [...index.ignoredFolders];
    return index;
  }

  // ---------------------------------------------------------------- expected files
  // files: [{ fileKey, fileName, expectedSize, checksums: {md5, sha1}, format, supplemental,
  //           paths: [{ layout, path }]  expected relative paths, each starting with the root folder,
  //           names: []                   other names the file is known to have (a browser-assigned name),
  //           history: bool               a completion was recorded for this file }]
  function prepare(files) {
    return files.map(f => ({ ...f, paths: (f.paths ?? []).map(p => ({ layout: p.layout, segments: segments(p.path), lower: (segments(p.path) ?? []).map(norm) })).filter(p => p.segments),
      lowerName: norm(f.fileName), names: [...new Set([f.fileName, ...(f.names ?? [])].filter(Boolean).map(norm))] }));
  }
  // Longest common suffix of a local path and an expected path, the expected root folder excluded
  // (the selected folder may carry any name: a copy, a drive folder, the reference tool's folder).
  function alignment(entry, expected) {
    const e = expected.lower.slice(1), l = entry.lower;
    let k = 0;
    while (k < e.length && k < l.length && e[e.length - 1 - k] === l[l.length - 1 - k]) k++;
    return { k, below: e.slice(0, e.length - k), above: l.slice(0, l.length - k), e };
  }
  // Where the selected folder sits in an expected layout, from one aligned path: the whole tree
  // (prefix []), or one folder of it (prefix: the folder's expected path, root excluded).
  function scopeOf(a, layout) {
    if (a.below.length === 0) return { layout, prefix: '', offset: a.above.slice(1).join('/') };
    if (a.above.length === 0) return { layout, prefix: a.e.slice(0, a.e.length - a.k + 1).join('/'), offset: '' };
    return null;
  }

  // ---------------------------------------------------------------- matching
  // Matches every expected file against the index with lookups only (no all-pairs comparison).
  // complete: the directory listing finished without errors. Returns per-file results and the scope.
  function match(index, rawFiles, { complete = true } = {}) {
    const files = prepare(rawFiles), results = new Map(), claims = new Map(), scopeVotes = new Map();
    // How many provider files share a name and size: a shared pair can never identify a file by itself.
    const pairCount = new Map();
    for (const f of files) for (const n of f.names) { const k = n + '\u0000' + f.expectedSize; pairCount.set(k, (pairCount.get(k) ?? 0) + 1); }
    for (const f of files) {
      const candidates = new Map();
      const consider = (entry, nameKind) => {
        // Partial and temporary transfers were set aside when indexing; an empty file stays a candidate
        // whose size cannot match.
        const why = incomplete(entry.name, entry.size, f.expectedSize); if (why && why !== 'empty-file') return;
        let best = null;
        for (const p of f.paths) { const a = alignment(entry, p); const need = Math.min(2, a.e.length); if (a.k >= need && (!best || a.k > best.a.k)) best = { a, layout: p.layout }; }
        // A recorded browser name or a renamed extension aligns on the expected folders, with the
        // local name in place of the planned one.
        if (!best && nameKind !== 'provider') for (const p of f.paths) {
          const swapped = { lower: [...p.lower.slice(0, -1), norm(entry.name)] }, a = alignment(entry, swapped), need = Math.min(2, a.e.length);
          if (a.k >= need && (!best || a.k > best.a.k)) best = { a, layout: p.layout };
        }
        const size = f.expectedSize == null ? 'unknown' : entry.size === f.expectedSize ? 'match' : 'mismatch';
        // A file with the same stem but another extension is a candidate only when its size agrees: a
        // book.pdf beside a missing book.epub is another file, never a damaged copy of it.
        if (nameKind === 'extension-changed' && size !== 'match') return;
        const prev = candidates.get(entry.id);
        const rank = best && size !== 'mismatch' ? (nameKind === 'extension-changed' ? 'path-renamed' : 'path') : !best && size === 'match' && nameKind !== 'extension-changed' ? 'name-size' : !best && size === 'match' ? 'name-size-renamed' : best ? 'path-size-mismatch' : null;
        if (!rank || prev && RANK[prev.rank] <= RANK[rank]) return;
        candidates.set(entry.id, { entry, rank, size, nameKind, alignment: best ? best.a.k : 0, scope: best ? scopeOf(best.a, best.layout) : null });
      };
      for (const n of f.names) for (const entry of index.byName.get(n) ?? []) consider(entry, n === f.lowerName ? 'provider' : 'recorded');
      for (const entry of index.byStem.get(norm(stemOf(f.fileName))) ?? []) if (extOf(entry.name) !== extOf(f.fileName) && !f.names.includes(norm(entry.name))) consider(entry, 'extension-changed');
      const list = [...candidates.values()].sort((a, b) => RANK[a.rank] - RANK[b.rank] || b.alignment - a.alignment);
      results.set(f.fileKey, { file: f, candidates: list });
      for (const c of list) { if (!claims.has(c.entry.id)) claims.set(c.entry.id, []); claims.get(c.entry.id).push({ fileKey: f.fileKey, rank: c.rank }); }
      // Any aligned path shows where the selected folder sits, whatever the size says.
      const aligned = list.find(c => c.scope);
      if (aligned) { const k = JSON.stringify(aligned.scope); scopeVotes.set(k, (scopeVotes.get(k) ?? 0) + 1); }
    }
    // The scope: the place most aligned paths agree on (at least 90% of them), shown by enough files:
    // a tenth of the files expected there, up to three. One stray file at its expected place never
    // makes the rest of a large library missing.
    const votes = [...scopeVotes.entries()].sort((a, b) => b[1] - a[1]), total = votes.reduce((n, [, c]) => n + c, 0);
    const under = s => f => f.paths.some(p => p.layout === s.layout && (s.prefix === '' || p.lower.slice(1).join('/').startsWith(norm(s.prefix) + '/')));
    const top = votes.length && votes[0][1] / total >= 0.9 ? JSON.parse(votes[0][0]) : null;
    const scope = top && votes[0][1] >= Math.min(3, Math.max(1, Math.ceil(files.filter(under(top)).length / 10))) ? top : null;
    // How much of the scope was found, so a mostly empty place can be pointed out.
    const coverage = { expected: 0, found: 0 };
    const inScope = f => scope !== null && under(scope)(f);
    for (const [fileKey, r] of results) {
      const f = r.file, list = r.candidates;
      const owned = c => (claims.get(c.entry.id) ?? []).every(o => o.fileKey === fileKey || RANK[o.rank] > RANK[c.rank]) ;
      const paths = list.filter(c => c.rank === 'path' && owned(c)), renamed = list.filter(c => c.rank === 'path-renamed' && owned(c));
      const names = list.filter(c => c.rank === 'name-size' && owned(c)), mismatched = list.filter(c => c.rank === 'path-size-mismatch');
      const shared = f.names.some(n => (pairCount.get(n + '\u0000' + f.expectedSize) ?? 0) > 1);
      let state, chosen = null, reason;
      if (paths.length) { state = 'located'; chosen = paths[0]; reason = paths.length > 1 ? 'several-copies' : 'expected-path'; }
      else if (renamed.length === 1) { state = 'needs-checksum'; chosen = renamed[0]; reason = 'extension-differs'; }
      else if (names.length === 1 && !shared && (claims.get(names[0].entry.id) ?? []).length === 1 && f.expectedSize != null) { state = 'probable'; chosen = names[0]; reason = 'name-and-size-elsewhere'; }
      else if (list.some(c => ['path-renamed', 'name-size', 'name-size-renamed'].includes(c.rank))) { state = 'ambiguous'; reason = shared || names.length > 1 || list.some(c => !owned(c)) ? 'several-candidates' : 'weak-evidence'; }
      else if (mismatched.length) { state = 'mismatch'; chosen = mismatched[0]; reason = 'size-differs'; }
      else if (complete && inScope(f)) { state = 'missing'; reason = 'not-in-selected-folder'; }
      else { state = 'unknown'; reason = scope === null ? 'scope-undetermined' : complete ? 'outside-selected-scope' : 'listing-incomplete'; }
      r.state = state; r.reason = reason; r.chosen = chosen; r.inScope = inScope(f);
      if (r.inScope) { coverage.expected++; if (!['missing', 'unknown'].includes(state)) coverage.found++; }
      // Identical published content claimed by another file's expected path: equivalent content,
      // not this file's own copy.
      if (state !== 'located' && f.checksums?.md5) for (const c of list) for (const o of claims.get(c.entry.id) ?? []) {
        const other = results.get(o.fileKey)?.file;
        if (o.fileKey !== fileKey && o.rank === 'path' && other?.checksums?.md5 === f.checksums.md5) r.equivalentContent = { fileKey: o.fileKey, path: c.entry.path };
      }
    }
    return { results, scope, coverage, complete, partial: index.partial, ignored: index.ignored, ignoredFolders: index.ignoredFolders, rejected: index.rejected, truncated: index.truncated };
  }
  const RANK = { path: 0, 'path-renamed': 1, 'name-size': 2, 'name-size-renamed': 3, 'path-size-mismatch': 4 };

  // ---------------------------------------------------------------- checksums
  // Applies computed digests for one local file to a result. digests: { md5?, sha1? } from a
  // completed read. Only provider-published algorithms are compared.
  function checksumResult(file, digests) {
    for (const algorithm of ['sha1', 'md5']) {
      const expected = file.checksums?.[algorithm];
      // expected: the provider checksum compared against, so a result is never recorded against a
      // checksum the provider published later.
      if (expected && digests?.[algorithm]) return { algorithm, result: digests[algorithm].toLowerCase() === expected.toLowerCase() ? 'match' : 'mismatch', expected: expected.toLowerCase() };
    }
    return { algorithm: null, result: 'unavailable' };
  }
  // Resolves a result after checksums were computed for some of its candidates (entryId -> digests).
  function resolve(r, computed) {
    const verified = r.candidates.filter(c => computed.has(c.entry.id) && checksumResult(r.file, computed.get(c.entry.id)).result === 'match');
    if (verified.length) {
      const c = verified.sort((a, b) => RANK[a.rank] - RANK[b.rank])[0];
      return { ...r, state: 'located', chosen: c, reason: c.rank === 'path' ? 'expected-path' : c.nameKind === 'extension-changed' ? 'extension-differs' : 'name-and-size-elsewhere', checksum: { ...checksumResult(r.file, computed.get(c.entry.id)), path: c.entry.path } };
    }
    const tested = r.chosen && computed.has(r.chosen.entry.id) ? checksumResult(r.file, computed.get(r.chosen.entry.id)) : null;
    if (tested?.result === 'mismatch') return { ...r, state: 'mismatch', reason: 'checksum-differs', checksum: { ...tested, path: r.chosen.entry.path } };
    return r;
  }
  // An EPUB container begins with a stored "mimetype" entry naming application/epub+zip.
  function looksLikeEpub(head) {
    const b = head instanceof Uint8Array ? head : new Uint8Array(head ?? []);
    if (b.length < 58 || b[0] !== 0x50 || b[1] !== 0x4b || b[2] !== 3 || b[3] !== 4) return false;
    return new TextDecoder().decode(b.subarray(30, 58)) === 'mimetypeapplication/epub+zip';
  }

  // ---------------------------------------------------------------- reuse of earlier verification
  // An earlier checksum verification may be reused only within the same folder selection (a kept
  // folder the browser confirmed is the one checked before: selectionKey), for the same path, size,
  // exact modification time and provider checksum. A newly chosen folder never reuses, even under
  // the same location name: another drive can hold the same paths, sizes and times. Size and time
  // cannot show that contents are unchanged, so reuse is labelled as such and a requested full
  // verification never reuses.
  function reusable(previous, entry, file, { force = false, selectionKey = null } = {}) {
    if (force || !selectionKey || !previous || previous.checksum?.result !== 'match') return false;
    if (previous.selectionKey !== selectionKey) return false;
    if (previous.relativePath !== entry.path || previous.localSize !== entry.size) return false;
    // The same browser reports the same time for an unchanged file; any difference is a change.
    if (previous.localModified == null || previous.localModified !== entry.lastModified) return false;
    const now = file.checksums?.[previous.checksum.algorithm];
    return Boolean(now) && now.toLowerCase() === previous.checksum.expected?.toLowerCase();
  }

  // ---------------------------------------------------------------- summary
  // States partition the files; evidence counts overlap and are reported separately.
  function summarize(rows) {
    const s = { files: rows.length, bytes: 0, states: {}, accountedFiles: 0, accountedBytes: 0, checksumVerified: 0, sizeMatched: 0, unknownSize: 0 };
    for (const r of rows) {
      s.states[r.state] = (s.states[r.state] ?? 0) + 1;
      const size = r.expectedSize ?? 0; s.bytes += size; if (r.expectedSize == null) s.unknownSize++;
      if (r.state === 'located') { s.accountedFiles++; s.accountedBytes += size; }
      if (r.checksum?.result === 'match') s.checksumVerified++;
      if (r.size === 'match') s.sizeMatched++;
    }
    s.percentFiles = s.files ? Math.floor(1000 * s.accountedFiles / s.files) / 10 : 0;
    s.percentBytes = s.bytes ? Math.floor(1000 * s.accountedBytes / s.bytes) / 10 : 0;
    s.percentChecksum = s.files ? Math.floor(1000 * s.checksumVerified / s.files) / 10 : 0;
    // Never 100% while any file is unknown, ambiguous or unchecked.
    if (s.accountedFiles < s.files && s.percentFiles >= 100) s.percentFiles = 99.9;
    return s;
  }

  global.LibraryDownloadBackup = Object.freeze({ IGNORED_FOLDERS, segments, incomplete, buildIndex, prepare, alignment, scopeOf, match, checksumResult, resolve, looksLikeEpub, reusable, summarize, RANK });
})(globalThis);
