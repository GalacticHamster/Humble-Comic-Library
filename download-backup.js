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
  // A folder compared without a leading date: 261028_Name, 20261028_Name, 2026-10-28_Name, the
  // undated 000000_Name of older tools and Name all compare as name. File names keep their digits.
  const DATED = /^(?:\d{6}|\d{8}|\d{4}-\d{2}-\d{2})[_ -](?=.)/u;
  const folderKey = s => norm(s).replace(DATED, '');
  const comparable = lower => lower.map((s, i) => i < lower.length - 1 ? folderKey(s) : s);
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
      const name = parts.at(-1), lower = parts.map(norm), entry = { id: index.files.length, path: parts.join('/'), segments: parts, lower, cmp: comparable(lower), name, size: raw.size, lastModified: Number.isFinite(raw.lastModified) ? raw.lastModified : null };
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
    return files.map(f => {
      const paths = (f.paths ?? []).map(p => {
        const s = segments(p.path), lower = (s ?? []).map(norm);
        return { layout: p.layout, segments: s, lower, cmp: comparable(lower), folderAt: Number.isInteger(p.folderAt) && p.folderAt > 0 && p.folderAt < lower.length - 1 ? p.folderAt : null };
      }).filter(p => p.segments);
      const plannedNames = new Set(paths.map(p => p.lower.at(-1)));
      const recordedNames = new Set((f.names ?? []).map(norm));
      const names = [...new Set([norm(f.fileName), ...plannedNames, ...recordedNames])];
      return { ...f, paths, plannedNames, recordedNames, names, lowerName: norm(f.fileName) };
    });
  }
  // Longest common suffix of a local path and an expected path, the expected root folder excluded
  // (the selected folder may carry any name: a copy, a drive folder, the reference tool's folder).
  // Folders compare without a leading date (folderKey): a missing, unknown or different purchase date
  // does not hide a purchase's folder. exact: the aligned folders are also equal with their dates.
  // folder: the local folder aligned with the purchase's own folder, when the expected path names one.
  function alignment(entry, expected) {
    const e = expected.cmp.slice(1), l = entry.cmp, el = expected.lower.slice(1);
    let k = 0, exact = true;
    while (k < e.length && k < l.length && e[e.length - 1 - k] === l[l.length - 1 - k]) { if (el[el.length - 1 - k] !== entry.lower[entry.lower.length - 1 - k]) exact = false; k++; }
    const at = expected.folderAt == null ? -1 : expected.folderAt - 1, depth = e.length - at;
    const folder = at >= 0 && at >= e.length - k && entry.segments.length >= depth ? { name: entry.segments[entry.segments.length - depth], parent: entry.segments.slice(0, entry.segments.length - depth).join('/') } : null;
    return { k, exact, folder, below: e.slice(0, e.length - k), above: l.slice(0, l.length - k), e, el };
  }
  // Where the selected folder sits in an expected layout, from one aligned path: the whole tree
  // (prefix []), or one folder of it (prefix: the folder's expected path, root excluded). key: the same
  // place compared without folder dates (folders of one place may carry different dates).
  function scopeOf(a, layout) {
    if (a.below.length === 0) return { layout, prefix: '', key: '', offset: a.above.slice(1).join('/') };
    if (a.above.length === 0) return { layout, prefix: a.el.slice(0, a.e.length - a.k + 1).join('/'), key: a.e.slice(0, a.e.length - a.k + 1).join('/'), offset: '' };
    return null;
  }

  // ---------------------------------------------------------------- matching
  // Matches every expected file against the index with lookups only (no all-pairs comparison).
  // complete: the directory listing finished without errors. bySize: also offer local files that
  // match no expected name but have a provider file's exact size, as candidates for a checksum
  // (checksum-only recognition; only for a check that reads checksums, since an equal size alone
  // proves nothing). Returns per-file results and the scope.
  function match(index, rawFiles, { complete = true, bySize = false } = {}) {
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
        const better = a => !best || a.k > best.a.k || a.k === best.a.k && a.exact && !best.a.exact;
        for (const p of f.paths) { const a = alignment(entry, p); const need = Math.min(2, a.e.length); if (a.k >= need && better(a)) best = { a, layout: p.layout }; }
        // A recorded browser name or a renamed extension aligns on the expected folders, with the
        // local name in place of the planned one.
        if (!best && (nameKind === 'recorded' || nameKind === 'extension-changed')) for (const p of f.paths) {
          if (nameKind === 'extension-changed' && norm(stemOf(entry.name)) !== norm(stemOf(p.lower.at(-1)))) continue;
          const swapped = { lower: [...p.lower.slice(0, -1), norm(entry.name)], cmp: [...p.cmp.slice(0, -1), norm(entry.name)], folderAt: p.folderAt }, a = alignment(entry, swapped), need = Math.min(2, a.e.length);
          if (a.k >= need && better(a)) best = { a, layout: p.layout };
        }
        const size = f.expectedSize == null ? 'unknown' : entry.size === f.expectedSize ? 'match' : 'mismatch';
        // A file with the same stem but another extension is a candidate only when its size agrees: a
        // book.pdf beside a missing book.epub is another file, never a damaged copy of it.
        if (nameKind === 'extension-changed' && size !== 'match') return;
        const prev = candidates.get(entry.id);
        const rank = best && size !== 'mismatch' ? (nameKind === 'extension-changed' ? 'path-renamed' : 'path') : !best && size === 'match' && nameKind !== 'extension-changed' ? 'name-size' : !best && size === 'match' ? 'name-size-renamed' : best ? 'path-size-mismatch' : null;
        if (!rank || prev && RANK[prev.rank] <= RANK[rank]) return;
        candidates.set(entry.id, { entry, rank, size, nameKind, alignment: best ? best.a.k : 0, exact: best ? best.a.exact : false, folder: best?.a.folder ?? null, layout: best?.layout ?? null, scope: best ? scopeOf(best.a, best.layout) : null });
      };
      for (const n of f.names) for (const entry of index.byName.get(n) ?? []) consider(entry, f.plannedNames.has(n) ? 'planned' : f.recordedNames.has(n) ? 'recorded' : 'provider');
      for (const stem of new Set(f.names.map(n => norm(stemOf(n))))) {
        for (const entry of index.byStem.get(stem) ?? []) if (!f.names.includes(norm(entry.name))) consider(entry, 'extension-changed');
      }
      const list = [...candidates.values()].sort((a, b) => score(a) - score(b) || b.alignment - a.alignment);
      results.set(f.fileKey, { file: f, candidates: list });
      for (const c of list) { if (!claims.has(c.entry.id)) claims.set(c.entry.id, []); claims.get(c.entry.id).push({ fileKey: f.fileKey, rank: c.rank, score: score(c) }); }
      // Any aligned path shows where the selected folder sits, whatever the size says.
      const aligned = list.find(c => c.scope);
      if (aligned) { const k = JSON.stringify([aligned.scope.layout, aligned.scope.key, aligned.scope.offset]), v = scopeVotes.get(k); scopeVotes.set(k, { scope: v?.scope ?? aligned.scope, n: (v?.n ?? 0) + 1 }); }
    }
    // The scope: the place most aligned paths agree on (at least 90% of them), shown by enough files:
    // a tenth of the files expected there, up to three. One stray file at its expected place never
    // makes the rest of a large library missing.
    const votes = [...scopeVotes.values()].sort((a, b) => b.n - a.n), total = votes.reduce((n, v) => n + v.n, 0);
    const under = s => f => f.paths.some(p => p.layout === s.layout && (s.key === '' || p.cmp.slice(1).join('/').startsWith(s.key + '/')));
    const top = votes.length && votes[0].n / total >= 0.9 ? votes[0].scope : null;
    const scope = top && votes[0].n >= Math.min(3, Math.max(1, Math.ceil(files.filter(under(top)).length / 10))) ? top : null;
    // How much of the scope was found, so a mostly empty place can be pointed out.
    const coverage = { expected: 0, found: 0 };
    const inScope = f => scope !== null && under(scope)(f);
    for (const [fileKey, r] of results) {
      const f = r.file, list = r.candidates;
      // A local file belongs to this provider file only if no other provider file has an equal or
      // stronger claim on it: repeated purchases and identical contents stay ambiguous, unless only one of
      // them aligns with its date as well (the dated folder of exactly that purchase).
      const owned = c => (claims.get(c.entry.id) ?? []).every(o => o.fileKey === fileKey || o.score > score(c));
      const paths = list.filter(c => c.rank === 'path' && owned(c)), renamed = list.filter(c => c.rank === 'path-renamed' && owned(c));
      const names = list.filter(c => c.rank === 'name-size' && owned(c)), mismatched = list.filter(c => c.rank === 'path-size-mismatch');
      const shared = f.names.some(n => (pairCount.get(n + '\u0000' + f.expectedSize) ?? 0) > 1);
      let state, chosen = null, reason;
      if (paths.length) { state = 'located'; chosen = paths[0]; reason = paths.length > 1 ? 'several-copies' : 'expected-path'; }
      else if (renamed.length === 1) { state = 'needs-checksum'; chosen = renamed[0]; reason = 'extension-differs'; }
      else if (names.length === 1 && !shared && (claims.get(names[0].entry.id) ?? []).length === 1 && f.expectedSize != null) { state = 'probable'; chosen = names[0]; reason = 'name-and-size-elsewhere'; }
      // A file at an expected place that another purchase claims as strongly (repeated purchases whose
      // folders differ only by date) is ambiguous, never missing.
      else if (list.some(c => ['path-renamed', 'name-size', 'name-size-renamed'].includes(c.rank) || c.rank === 'path' && !owned(c))) { state = 'ambiguous'; reason = shared || names.length > 1 || list.some(c => !owned(c)) ? 'several-candidates' : 'weak-evidence'; }
      else if (mismatched.length) { state = 'mismatch'; chosen = mismatched[0]; reason = 'size-differs'; }
      else if (complete && inScope(f)) { state = 'missing'; reason = 'not-in-selected-folder'; }
      else { state = 'unknown'; reason = scope === null ? 'scope-undetermined' : complete ? 'outside-selected-scope' : 'listing-incomplete'; }
      // Not found, but the folder holds the same name at another size (an older version the provider
      // has since replaced) or the same name in another format (one the provider may no longer
      // offer). Said in the reason only: such a file is never this provider file.
      if (state === 'missing' || state === 'unknown') {
        const same = index.byName.get(f.lowerName) ?? [], stem = (index.byStem.get(norm(stemOf(f.fileName))) ?? []).filter(e => extOf(e.name) !== extOf(f.fileName));
        if (same.some(e => f.expectedSize != null && e.size !== f.expectedSize && !incomplete(e.name, e.size, f.expectedSize))) reason = 'older-version';
        else if (stem.length) reason = 'other-format';
      }
      r.state = state; r.reason = reason; r.chosen = chosen; r.inScope = inScope(f);
      // Local files another provider file also claims: identical content found there is not this
      // purchase's own copy (see resolve).
      r.shared = new Set(list.filter(c => (claims.get(c.entry.id) ?? []).some(o => o.fileKey !== fileKey)).map(c => c.entry.id));
      if (r.inScope) { coverage.expected++; if (!['missing', 'unknown'].includes(state)) coverage.found++; }
      // Identical published content claimed by another file's expected path: equivalent content,
      // not this file's own copy.
      if (state !== 'located' && f.checksums?.md5) for (const c of list) for (const o of claims.get(c.entry.id) ?? []) {
        const other = results.get(o.fileKey)?.file;
        if (o.fileKey !== fileKey && o.rank === 'path' && other?.checksums?.md5 === f.checksums.md5) r.equivalentContent = { fileKey: o.fileKey, path: c.entry.path };
      }
    }
    if (bySize) sizeCandidates(index, results, claims);
    return { results, scope, coverage, complete, partial: index.partial, ignored: index.ignored, ignoredFolders: index.ignoredFolders, rejected: index.rejected, truncated: index.truncated };
  }
  // Checksum-only recognition: a provider file with no candidate at all, and every local file that no
  // provider file claims by name, of exactly its size. An indexed lookup: each local file is read at
  // most once whatever the number of provider files of its size, and its digest decides among them.
  // Provider files of one size with the same published checksum are identical content, so a local
  // file matching it is shared and never assigned to one of them; different checksums are told apart
  // by the digest itself.
  function sizeCandidates(index, results, claims) {
    const local = new Map(), wanted = new Map();
    for (const e of index.files) if (!claims.has(e.id) && e.size > 0 && !incomplete(e.name, e.size, e.size)) (local.get(e.size) ?? local.set(e.size, []).get(e.size)).push(e);
    for (const r of results.values()) if (!r.candidates.length && r.file.expectedSize > 0 && (r.file.checksums?.md5 || r.file.checksums?.sha1)) (wanted.get(r.file.expectedSize) ?? wanted.set(r.file.expectedSize, []).get(r.file.expectedSize)).push(r);
    for (const [size, rs] of wanted) {
      const entries = local.get(size) ?? [];
      if (!entries.length) continue;
      const sum = r => r.file.checksums.md5 ? 'md5:' + r.file.checksums.md5.toLowerCase() : 'sha1:' + r.file.checksums.sha1.toLowerCase();
      const same = new Map(); for (const r of rs) same.set(sum(r), (same.get(sum(r)) ?? 0) + 1);
      for (const r of rs) {
        r.withoutSize = { state: r.state, reason: r.reason };
        r.candidates = entries.map(entry => ({ entry, rank: 'size-only', size: 'match', nameKind: 'other-name', alignment: 0, exact: false, folder: null, layout: null, scope: null }));
        r.state = 'needs-checksum'; r.reason = 'size-only'; r.chosen = r.candidates[0];
        r.shared = same.get(sum(r)) > 1 ? new Set(entries.map(e => e.id)) : new Set();
      }
    }
  }
  const RANK = { path: 0, 'path-renamed': 1, 'name-size': 2, 'name-size-renamed': 3, 'path-size-mismatch': 4, 'size-only': 5 };
  // An aligned folder whose date differs (or is absent on one side) is weaker than one that agrees.
  const score = c => RANK[c.rank] + (['path', 'path-renamed'].includes(c.rank) && !c.exact ? 0.5 : 0);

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
  // The local files a checksum read covers for one result: every size-only candidate; up to five of an
  // ambiguous result or of several copies at the expected place (a damaged copy there never hides a
  // good one beside it, such as a repair the browser saved under a numbered name); otherwise the chosen file.
  function toHash(r) {
    if (r.reason === 'size-only') return r.candidates;
    if (r.state === 'ambiguous') return r.candidates.slice(0, 5);
    if (r.reason === 'several-copies') return r.candidates.filter(c => c.rank === 'path').slice(0, 5);
    return r.chosen ? [r.chosen] : [];
  }
  // Resolves a result after checksums were computed for some of its candidates (entryId -> digests).
  // A matching checksum proves the content. It makes the file this purchase's own copy only when no
  // other provider file claims that local file; identical content shared with another purchase (a
  // repeat or overlapping bundle) stays ambiguous, marked as confirmed content.
  function resolve(r, computed) {
    const verified = r.candidates.filter(c => computed.has(c.entry.id) && checksumResult(r.file, computed.get(c.entry.id)).result === 'match').sort((a, b) => RANK[a.rank] - RANK[b.rank]);
    const own = verified.filter(c => !r.shared?.has(c.entry.id));
    if (own.length) {
      const c = own[0];
      return { ...r, state: 'located', chosen: c, reason: c.rank === 'path' ? 'expected-path' : c.rank === 'path-size-mismatch' ? 'provider-size-outdated' : c.rank === 'size-only' ? 'checksum-only' : c.nameKind === 'extension-changed' ? 'extension-differs' : 'name-and-size-elsewhere', checksum: { ...checksumResult(r.file, computed.get(c.entry.id)), path: c.entry.path } };
    }
    if (verified.length) { const c = verified[0]; return { ...r, state: 'ambiguous', chosen: c, reason: 'content-confirmed-shared', checksum: { ...checksumResult(r.file, computed.get(c.entry.id)), path: c.entry.path } }; }
    // An equal size alone proved nothing: a different checksum there is another file, not a damaged copy.
    if (r.reason === 'size-only') return r.candidates.every(c => computed.has(c.entry.id)) ? { ...r, ...r.withoutSize, chosen: null } : r;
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

  // ---------------------------------------------------------------- intended coverage
  // What the person says the checked folder should contain. A recognized layout and place show where
  // the folder fits in the library, not that every file expected there was meant to be kept in it; a
  // file not found is missing only inside the confirmed coverage. Everything else not found is unknown.
  //   mode     partial     (default) some of the library, extent unknown: nothing is missing
  //            complete    every file expected in the recognized place
  //            categories  the listed content types within the place
  //            purchases   purchases with at least one file found in the folder
  //   formats  preferred   only files the format preferences select (default) | all
  // A provider file published as empty (0 bytes) is an anomaly of the provider's listing and never missing.
  const COVERAGE_MODES = ['partial', 'complete', 'categories', 'purchases'];
  const FOUND = new Set(['located', 'probable', 'needs-checksum', 'ambiguous', 'mismatch']);
  function normalizeCoverage(raw) {
    const mode = COVERAGE_MODES.includes(raw?.mode) ? raw.mode : 'partial';
    const categories = mode === 'categories' && Array.isArray(raw.categories) ? [...new Set(raw.categories.filter(c => typeof c === 'string' && /^[a-z]{1,20}$/u.test(c)))].sort() : [];
    return { mode: mode === 'categories' && !categories.length ? 'partial' : mode, categories, formats: raw?.formats === 'all' ? 'all' : 'preferred' };
  }
  // rows: [{ purchaseId, contentType, wanted, expectedSize, state, reason }]. Returns new rows: a covered
  // missing file carries coverage: 'confirmed'; an uncovered one becomes unknown.
  function applyCoverage(rows, raw) {
    const c = normalizeCoverage(raw), represented = new Set(rows.filter(r => FOUND.has(r.state)).map(r => r.purchaseId));
    return rows.map(r => {
      if (r.state !== 'missing') return { ...r, coverage: null };
      if (r.expectedSize === 0) return { ...r, state: 'unknown', reason: 'provider-empty-file', coverage: null };
      const covered = c.mode === 'complete' || c.mode === 'categories' && c.categories.includes(r.contentType) || c.mode === 'purchases' && represented.has(r.purchaseId);
      return covered && (c.formats === 'all' || r.wanted === true) ? { ...r, coverage: 'confirmed' } : { ...r, state: 'unknown', reason: 'outside-confirmed-coverage', coverage: null };
    });
  }

  // ---------------------------------------------------------------- recognized purchase folders
  // Folders a check recognized as purchases' own folders, so future downloads can keep using their
  // names. rows: [{ purchaseId, state, match, folder: { name, parent }, layout }]. A purchase qualifies
  // when every file of it found at its expected place lies in one local folder under one layout, and no
  // other purchase's files lie in that folder. Returns [{ purchaseId, folder, parent, layout, files }].
  function recognizedFolders(rows) {
    const byPurchase = new Map(), owners = new Map(), mixed = new Set();
    for (const r of rows) {
      if (r.state !== 'located' || r.match !== 'expected-path') continue;
      if (!r.folder?.name || !r.layout) { mixed.add(r.purchaseId); continue; }
      const place = (r.folder.parent ? norm(r.folder.parent) + '/' : '') + norm(r.folder.name);
      const p = byPurchase.get(r.purchaseId);
      if (!p) byPurchase.set(r.purchaseId, { purchaseId: r.purchaseId, folder: r.folder.name, parent: r.folder.parent, layout: r.layout, place, files: 1 });
      else if (p.place !== place || p.layout !== r.layout) mixed.add(r.purchaseId);
      else p.files++;
      if (!owners.has(place)) owners.set(place, new Set()); owners.get(place).add(r.purchaseId);
    }
    return [...byPurchase.values()].filter(p => !mixed.has(p.purchaseId) && owners.get(p.place).size === 1).map(({ place, ...p }) => p);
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

  global.LibraryDownloadBackup = Object.freeze({ IGNORED_FOLDERS, COVERAGE_MODES, folderKey, normalizeCoverage, applyCoverage, recognizedFolders, segments, incomplete, buildIndex, prepare, alignment, scopeOf, match, checksumResult, toHash, resolve, looksLikeEpub, reusable, summarize, RANK });
})(globalThis);
