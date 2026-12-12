// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Backup view of the Download Manager: checking an existing backup folder, the backup summary,
   incremental plans and portable history. Folder contents are read on this computer only; file
   names, checksums and contents are never sent anywhere. Nothing here writes, renames, moves or
   deletes a file. */
(function () {
  'use strict';
  const M = globalThis.HumbleDownloadManager, B = globalThis.LibraryDownloadBackup, A = globalThis.LibraryBackupAccess, D = globalThis.LibraryDownloads;
  if (!M || !B || !A) return;
  const $ = id => document.getElementById(id);
  const make = (tag, props = {}, ...children) => { const n = Object.assign(document.createElement(tag), props); n.append(...children); return n; };
  const say = (id, value) => { $(id).textContent = value; };
  const n = v => Number(v ?? 0).toLocaleString(), plural = (v, one, many = one + 's') => n(v) + ' ' + (v === 1 ? one : many);
  const bytes = v => D.formatBytes(v ?? NaN);
  const BROWSER = 'browser-downloads', NEW = '__new';
  const STATE = { located: 'Found', probable: 'Probably found (same name and size elsewhere)', 'needs-checksum': 'Found under another file extension; needs a checksum',
    ambiguous: 'Several possible files', mismatch: 'Found, but size or checksum differs', missing: 'Not in the checked folder', unknown: 'Not checked (outside the selected folder)' };
  const REASON = { 'expected-path': 'at its expected place', 'several-copies': 'several copies found', 'name-and-size-elsewhere': 'same name and size in another folder', 'extension-differs': 'saved with a different extension',
    'several-candidates': 'more than one file could be this one', 'checksum-only': 'identified by its checksum under another name', 'size-only': 'only the size matches; needs a checksum',
    'provider-size-outdated': 'Humble’s listed size is out of date: the checksum matches Humble’s', 'content-confirmed-shared': 'the checksum matches, but the same file belongs to more than one purchase', 'weak-evidence': 'not enough evidence', 'size-differs': 'the size differs from Humble’s', 'checksum-differs': 'the checksum differs from Humble’s',
    'not-in-selected-folder': 'not in the selected folder', 'older-version': 'this folder has a file of the same name but another size, probably an older version', 'other-format': 'this folder has the same title in another format', 'outside-selected-scope': 'outside the selected folder', 'listing-incomplete': 'the folder could not be read completely', 'scope-undetermined': 'the folder’s place in your backup could not be determined',
    'user-associated': 'chosen by you', 'outside-confirmed-coverage': 'not found; this folder is not confirmed to hold it', 'provider-empty-file': 'Humble lists this file as empty (0 bytes)' };
  let locations = [], source = null, review = null, controller = null, pool = null, reviewPage = 0, lastHandle = null;
  let workflow = null;
  function showWorkflow(mode) {
    workflow = mode;
    for (const button of document.querySelectorAll('[data-backup-mode]')) button.setAttribute('aria-pressed', String(button.dataset.backupMode === mode));
    $('dl-backup-create').hidden = mode !== 'create';
    $('dl-backup-check').hidden = mode === 'create';
    $('dl-backup-level').value = 'quick';
    describeLocation();
  }

  async function loadLocations(select = null) {
    locations = await M.request('backup-locations');
    const box = $('dl-backup-location'), current = select ?? box.value ?? BROWSER;
    box.replaceChildren(...locations.map(l => make('option', { value: l.id, textContent: l.label + (l.lastCheck ? ' · checked ' + new Date(l.lastCheck.finishedAt).toLocaleDateString() + (l.lastCheck.complete ? '' : ' (incomplete)') : ' · not checked') })),
      make('option', { value: NEW, textContent: 'Add a backup folder…' }));
    box.value = current === NEW || locations.some(l => l.id === current) ? current : BROWSER;
    describeLocation();
  }
  function describeLocation() {
    const l = locations.find(x => x.id === $('dl-backup-location').value);
    $('dl-backup-label-field').hidden = $('dl-backup-location').value !== NEW;
    $('dl-backup-update-plan').hidden = workflow !== 'update' || !l?.lastCheck || Boolean(review);
    $('dl-backup-again').hidden = !(l && l.kind === 'selected-folder' && A.pickerAvailable());
    say('dl-backup-location-status', $('dl-backup-location').value === NEW ? 'Name the folder above, then choose it below. Its name is kept in this browser to recognize it later; the browser does not reveal where it is.'
      : l?.kind === 'browser-downloads' ? 'Files this browser downloaded. To check them, choose the browser’s download folder (or the Humble Library folder inside it).'
      : l ? 'Folder “' + (l.rootName ?? l.label) + '”. ' + (l.lastCheck ? 'Last checked ' + new Date(l.lastCheck.finishedAt).toLocaleString() + '. Results describe the folder at that time.' : 'Not checked yet.') : '');
  }
  // ---------------------------------------------------------------- choosing a folder
  // A folder selection: key names it, continuity says whether it is the folder checked before.
  // 'same-handle': the folder kept for this location, opened again; 'same-entry': a newly chosen
  // folder the browser reports is the same entry as the kept one; 'different', 'new' and 'unknown'
  // (a folder input, which browsers cannot compare): a new selection, so no earlier checksum and no
  // interrupted check is reused for it. A kept folder stays in this browser only.
  const CONTINUOUS = new Set(['same-handle', 'same-entry']);
  const newSelection = continuity => ({ key: crypto.randomUUID(), continuity });
  async function keptFolder(locationId) {
    const v = await A.handleStore.get(locationId).catch(() => null);
    // Folders kept before selections had keys have none: nothing checked through them is reused.
    return !v ? null : v.handle ? { handle: v.handle, key: typeof v.key === 'string' ? v.key : null } : { handle: v, key: null };
  }
  // A newly chosen folder: the kept folder's selection when the browser reports the same entry.
  async function selectionFor(prior, handle) {
    const same = prior?.key && typeof prior.handle?.isSameEntry === 'function' ? await prior.handle.isSameEntry(handle).catch(() => false) : false;
    return same ? { key: prior.key, continuity: 'same-entry' } : newSelection(prior ? 'different' : 'new');
  }
  async function choose(again = false) {
    if (!M.account()) { say('dl-backup-progress', 'Sync your Humble Library first.'); return; }
    let locationId = $('dl-backup-location').value;
    if (A.pickerAvailable()) {
      const prior = locationId === NEW ? null : await keptFolder(locationId);
      let handle = again ? prior?.handle ?? null : null, selection = null;
      if (handle) {
        if (await A.permission(handle, true) !== 'granted') { say('dl-backup-progress', 'Permission to read the folder was not given. Choose the folder again.'); return; }
        selection = prior.key ? { key: prior.key, continuity: 'same-handle' } : newSelection('new');
      } else {
        try { handle = await showDirectoryPicker({ id: 'hb-backup', mode: 'read' }); }
        catch (e) { if (e?.name === 'AbortError') { say('dl-backup-progress', 'No folder chosen. Nothing was read.'); return; } $('dl-backup-input').click(); return; }
        selection = await selectionFor(prior, handle);
      }
      lastHandle = handle;
      locationId = await ensureLocation(locationId, handle.name);
      await A.handleStore.put(locationId, { handle, key: selection.key }).catch(() => {});
      controller = new AbortController();
      running(true); say('dl-backup-progress', 'Listing files in “' + handle.name + '”…');
      try { source = await A.fromHandle(handle, { signal: controller.signal, onProgress: p => say('dl-backup-progress', 'Listing: ' + plural(p.files, 'file') + ' in ' + plural(p.folders, 'folder') + '…') }); }
      catch (e) { running(false); say('dl-backup-progress', e?.name === 'AbortError' ? 'Check cancelled. Nothing was saved.' : 'The folder could not be read.'); return; }
      return check(locationId, selection);
    }
    $('dl-backup-input').dataset.location = locationId;
    $('dl-backup-input').click();
  }
  async function ensureLocation(locationId, rootName) {
    if (locationId !== NEW) return locationId;
    const label = $('dl-backup-label').value.trim() || rootName || 'Backup folder';
    const saved = await M.request('backup-location-save', { label, rootName });
    await loadLocations(saved.id);
    return saved.id;
  }
  $('dl-backup-input').addEventListener('change', async () => {
    const input = $('dl-backup-input');
    if (!input.files.length) { say('dl-backup-progress', 'No folder chosen, or the folder is empty. Nothing was read.'); return; }
    source = A.fromInput(input.files);
    const locationId = await ensureLocation(input.dataset.location || $('dl-backup-location').value, source.root);
    input.value = '';
    controller = new AbortController(); running(true);
    await check(locationId, newSelection('unknown')).catch(e => { running(false); say('dl-backup-progress', e.message); });
  });
  function running(on) {
    $('dl-backup-cancel').hidden = !on; $('dl-backup-pick').disabled = on; $('dl-backup-bar').hidden = !on;
    for (const button of document.querySelectorAll('[data-backup-mode]')) button.disabled = on;
  }

  // ---------------------------------------------------------------- the check
  // Completed checksums of the current check, kept so an interrupted check of the same folder
  // selection can continue. A checkpoint of another selection is never used.
  const checkpoint = {
    async load(id, key) { try { const v = await A.handleStore.get('checkpoint:' + id); return v?.key && v.key === key && Array.isArray(v.entries) ? new Map(v.entries.map(x => [x.path, x])) : new Map(); } catch { return new Map(); } },
    async save(id, key, map) { await A.handleStore.put('checkpoint:' + id, { key, entries: [...map.values()].slice(-50000) }).catch(() => {}); },
    clear(id) { return A.handleStore.remove('checkpoint:' + id).catch(() => {}); }
  };
  // A few files whose earlier results would be reused, read again first: about one in ten, one to
  // four files of at most 256 MiB each (or the smallest one), chosen at random.
  function sampleOf(list) {
    if (!list.length) return [];
    const order = list.map(x => [crypto.getRandomValues(new Uint32Array(1))[0], x]).sort((a, b) => a[0] - b[0]).map(p => p[1]);
    const small = order.filter(x => x.entry.size <= 256 * 1024 * 1024).slice(0, Math.min(4, Math.max(1, Math.ceil(list.length / 10))));
    return small.length ? small : [order.reduce((a, b) => b.entry.size < a.entry.size ? b : a)];
  }
  async function check(locationId, selection = newSelection('unknown')) {
    const level = $('dl-backup-level').value, scope = M.account(), startedAt = new Date().toISOString(), signal = controller.signal;
    const continuous = CONTINUOUS.has(selection.continuity);
    const index = B.buildIndex(source.entries);
    say('dl-backup-progress', 'Comparing ' + plural(index.files.length, 'file') + ' with your Humble Library…');
    // Expected files, one page of purchases at a time.
    const files = [];
    let dataEpoch;
    for (let page = 0, pages = 1; page < pages; page++) {
      if (signal.aborted) return cancelled();
      const r = await M.request('backup-expected', { locationId, page, expectedAccount: scope });
      if (page === 0) dataEpoch = r.dataEpoch;
      else if (dataEpoch !== r.dataEpoch) throw Error('Download Manager data was cleared. Check the folder again.');
      files.push(...r.files); pages = r.pages;
      say('dl-backup-progress', 'Reading your library: ' + plural(files.length, 'file') + '…');
    }
    if (M.account() !== scope) { running(false); say('dl-backup-progress', 'The saved account changed. Check again.'); return; }
    // A full check also offers files under other names that have a provider file's exact size.
    const result = B.match(index, files, { complete: source.complete, bySize: level === 'full' || level === 'force' });
    const byId = new Map(index.files.map(e => [e.id, e])), computed = new Map(), notes = { changed: 0, unreadable: 0, reused: 0, epub: 0, reuseRefused: false };
    // Which files to read, by level. A requested full check never reuses earlier results.
    const force = level === 'force', wantHash = r => level === 'full' || level === 'force' ? ['located', 'probable', 'needs-checksum', 'ambiguous'].includes(r.state) || r.state === 'mismatch' && r.reason === 'size-differs' : level === 'uncertain' ? ['probable', 'needs-checksum', 'ambiguous'].includes(r.state) : false;
    const saved = force || !continuous ? new Map() : await checkpoint.load(locationId, selection.key), jobs = [], jobsByEntry = new Map(), reuse = [];
    for (const r of result.results.values()) {
      const accepted = r.file.previous?.acceptedCopy;
      const algorithm = r.file.checksums.md5 ? 'md5' : r.file.checksums.sha1 ? 'sha1' : accepted?.checksum.algorithm;
      if (!wantHash(r) || !algorithm) continue;
      // A size-only result reads every local file of its size (each file once across all results).
      for (const c of (r.reason === 'size-only' ? r.candidates : r.state === 'ambiguous' ? r.candidates.slice(0, 5) : [r.chosen])) {
        const prev = r.file.previous;
        if (!accepted && !force && continuous && prev && B.reusable(prev, c.entry, r.file, { selectionKey: selection.key })) { if (!reuse.some(x => x.entry.id === c.entry.id)) reuse.push({ entry: c.entry, file: r.file, algorithm: prev.checksum.algorithm }); continue; }
        const cp = accepted ? null : saved.get(c.entry.path);
        if (cp && cp.size === c.entry.size && cp.lastModified === c.entry.lastModified) { computed.set(c.entry.id, cp.digests); continue; }
        const job = jobsByEntry.get(c.entry.id);
        if (!job) { const next = {entry: c.entry, algorithms: [algorithm]}; jobs.push(next); jobsByEntry.set(c.entry.id, next); }
        else if (!job.algorithms.includes(algorithm)) job.algorithms.push(algorithm);
      }
    }
    // Earlier results are reused only if a fresh sample of those files still matches: the browser
    // cannot tell a different drive or replaced folder at the same place apart.
    const sample = sampleOf(reuse), sampled = new Set(sample.map(x => x.entry.id));
    const sampleJobs = sample.map(x => ({ entry: x.entry, algorithms: [x.algorithm], file: x.file }));
    let total = [...sampleJobs, ...jobs].reduce((s, j) => s + j.entry.size, 0), done = 0, finished = 0;
    $('dl-backup-bar').max = Math.max(1, total); $('dl-backup-bar').value = 0;
    pool = A.verifier({ workers: 2 });
    const t0 = performance.now();
    const run = async job => {
      if (signal.aborted) return;
      const file = await source.file(job.entry.path).catch(() => null);
      if (!file) { notes.unreadable++; return; }
      let last = 0;
      const r = await pool.verify(file, job.algorithms, { head: 64, onProgress: p => { done += p.bytes - last; last = p.bytes; } });
      done += Math.max(0, (r.bytes ?? 0) - last); finished++;
      if (r.status === 'complete') {
        // A file kept as a handle is read again afterwards: if it changed meanwhile, the result is not used.
        const after = source.kind === 'handle' ? await source.file(job.entry.path).catch(() => null) : file;
        if (!after || after.size !== job.entry.size || after.lastModified !== job.entry.lastModified) { notes.changed++; return; }
        computed.set(job.entry.id, r.digests);
        if (B.looksLikeEpub(r.head)) notes.epub++;
        saved.set(job.entry.path, { path: job.entry.path, size: job.entry.size, lastModified: job.entry.lastModified, digests: r.digests });
        if (continuous && finished % 25 === 0) checkpoint.save(locationId, selection.key, saved);
      } else if (r.status === 'changed') notes.changed++; else if (r.status !== 'cancelled') notes.unreadable++;
      $('dl-backup-bar').value = done;
      const seconds = (performance.now() - t0) / 1000;
      say('dl-backup-progress', 'Checksums: ' + plural(finished, 'file') + ' of ' + n(jobs.length + sampleJobs.length) + ' · ' + bytes(done) + ' of ' + bytes(total) + (seconds > 2 && done ? ' · about ' + bytes(done / seconds) + '/s' : ''));
    };
    await Promise.all(sampleJobs.map(run));
    const sampleMatches = sampleJobs.every(j => computed.has(j.entry.id) && B.checksumResult(j.file, computed.get(j.entry.id)).result === 'match');
    for (const x of reuse) {
      if (sampled.has(x.entry.id)) continue;
      if (sampleMatches) { computed.set(x.entry.id, { [x.algorithm]: x.file.checksums[x.algorithm], reused: true }); notes.reused++; }
      else { jobs.push({ entry: x.entry, algorithms: [x.algorithm] }); total += x.entry.size; }
    }
    if (reuse.length && !sampleMatches && !signal.aborted) notes.reuseRefused = true;
    $('dl-backup-bar').max = Math.max(1, total);
    await Promise.all(jobs.map(run));
    pool.close(); pool = null;
    if (signal.aborted) { if (continuous) await checkpoint.save(locationId, selection.key, saved); return cancelled(continuous); }
    if (continuous) await checkpoint.save(locationId, selection.key, saved);
    // Resolve with checksums, then keep everything for review.
    const rows = [];
    for (const r of result.results.values()) {
      const resolved = B.resolve(r, computed), c = resolved.chosen, digests = c ? computed.get(c.entry.id) : null;
      const previous = r.file.previous?.acceptedCopy;
      const algorithm = r.file.checksums.md5 ? 'md5' : r.file.checksums.sha1 ? 'sha1' : previous?.checksum.algorithm;
      const observedChecksum = !digests?.reused ? D.localChecksum({algorithm, value: digests?.[algorithm]}) : null;
      const retained = previous?.providerVersion === r.file.providerVersion && previous.relativePath === c?.entry.path && previous.localSize === c?.entry.size &&
        (!observedChecksum || D.sameLocalChecksum(previous.checksum, observedChecksum)) && resolved.checksum?.result !== 'match';
      rows.push({ fileKey: r.file.fileKey, purchaseId: r.file.purchaseId, contentType: r.file.contentType, title: r.file.itemTitle, purchase: r.file.purchaseTitle, fileName: r.file.fileName, wanted: r.file.wanted, expectedSize: r.file.expectedSize, history: r.file.history,
        providerVersion: r.file.providerVersion, checksums: r.file.checksums, observedChecksum, accepted: retained ? observedChecksum ? 'confirmed' : 'unchecked' : null,
        folder: c?.rank === 'path' ? c.folder : null, folderExact: c?.exact ?? null, layout: c?.layout ?? null,
        state: resolved.state, reason: resolved.reason, candidates: r.state === 'ambiguous' ? r.candidates.slice(0, 5).map(x => ({ path: x.entry.path, size: x.entry.size, lastModified: x.entry.lastModified,
          checksum: computed.has(x.entry.id) ? B.checksumResult(r.file, computed.get(x.entry.id)) : null, method: computed.get(x.entry.id)?.reused ? 'reused' : 'fresh' })) : [],
        relativePath: c?.entry.path ?? null, localSize: c?.entry.size ?? null, localModified: c?.entry.lastModified ?? null, size: c?.size ?? 'unknown', nameKind: c?.nameKind ?? null,
        checksum: resolved.checksum ? { algorithm: resolved.checksum.algorithm, result: resolved.checksum.result, expected: resolved.checksum.expected } : digests ? B.checksumResult(r.file, digests) : null,
        method: digests?.reused ? 'reused' : 'fresh', match: c ? (c.rank === 'path' ? 'expected-path' : c.nameKind === 'extension-changed' ? 'extension-differs' : 'name-and-size') : null,
        equivalent: r.equivalentContent ?? null });
    }
    review = { locationId, selection, found: rows, rows: B.applyCoverage(rows, { mode: 'partial' }), scope: result.scope, coverage: result.coverage, complete: source.complete, partial: result.partial, ignored: result.ignoredFolders, rejected: result.rejected, truncated: result.truncated, level, startedAt, notes, root: source.root, id: crypto.randomUUID(), dataEpoch };
    running(false);
    say('dl-backup-progress', 'Check finished. Review the results below; nothing is saved until you select Save these results.');
    reviewPage = 0;
    setupCoverage();
    await renderReview();
  }
  // ---------------------------------------------------------------- coverage and folder names
  const TYPE_NAMES = { comic: 'Comics', book: 'Books', audiobook: 'Audiobooks', game: 'Games', software: 'Software', video: 'Video', unknown: 'Other' };
  function coverageChoice() {
    const mode = document.querySelector('input[name="dl-backup-coverage"]:checked')?.value ?? 'partial';
    return B.normalizeCoverage({ mode, categories: [...document.querySelectorAll('#dl-backup-coverage-types input:checked')].map(x => x.value), formats: $('dl-backup-coverage-all-formats').checked ? 'all' : 'preferred' });
  }
  function setupCoverage() {
    $('dl-backup-coverage-panel').open = workflow === 'update';
    // Each check starts from the cautious choice: nothing is missing until the person says what belongs here.
    for (const x of document.querySelectorAll('input[name="dl-backup-coverage"]')) x.checked = x.value === 'partial';
    $('dl-backup-coverage-all-formats').checked = false;
    const types = [...new Set(review.found.filter(x => x.state === 'missing' || x.state === 'located').map(x => x.contentType ?? 'unknown'))].sort();
    $('dl-backup-coverage-types').replaceChildren(...types.map(t => make('label', {}, make('input', { type: 'checkbox', value: t }), ' ' + (TYPE_NAMES[t] ?? t))));
    $('dl-backup-coverage').hidden = !review.scope;
    const folders = B.recognizedFolders(review.found), differ = new Set(review.found.filter(x => x.state === 'located' && x.folderExact === false).map(x => x.purchaseId));
    review.folders = folders;
    $('dl-backup-folders').hidden = !folders.length;
    const renamed = folders.filter(f => differ.has(f.purchaseId)).length;
    say('dl-backup-folders-summary', plural(folders.length, 'purchase') + ' found in a folder of its own' + (renamed ? ', ' + n(renamed) + ' of them named differently from this extension’s choice (for example another date or no date)' : '') + '. Keeping these names means new files of these purchases go into folders with the same names; nothing is renamed or moved.');
    $('dl-backup-keep-folders').checked = folders.length > 0; $('dl-backup-keep-layout').checked = false;
  }
  function recompute() { review.rows = B.applyCoverage(review.found, coverageChoice()); reviewPage = 0; renderReview().catch(e => say('dl-backup-progress', e.message)); }
  function cancelled(kept = false) { running(false); pool?.close(); pool = null; say('dl-backup-progress', 'Check cancelled. Nothing was saved.' + (kept ? ' Completed checksums are kept so the next check of this folder can continue.' : '')); }
  async function renderReview() {
    const r = review, wanted = r.rows.filter(x => x.wanted), s = B.summarize(wanted.map(x => ({ state: x.state, expectedSize: x.expectedSize, size: x.size, checksum: x.checksum })));
    const where = r.scope ? (r.scope.prefix ? 'the folder “' + r.scope.prefix + '” of your library' : 'your whole library') : 'a folder whose place in your library could not be determined (nothing is marked missing)';
    const notFound = r.rows.filter(x => x.wanted && x.reason === 'outside-confirmed-coverage').length;
    say('dl-backup-review-summary', 'Checked “' + r.root + '” as ' + where + (r.complete ? '.' : ', but some files or folders could not be read: nothing is marked missing.') +
      ' Of ' + plural(s.files, 'file') + ' in your preferred formats: ' + n(s.states.located ?? 0) + ' found (' + s.percentFiles + '% of files, ' + s.percentBytes + '% of known size), ' +
      n(s.checksumVerified) + ' confirmed by checksum, ' + n(s.states.missing ?? 0) + ' not in the folder, ' + n((s.states.ambiguous ?? 0) + (s.states.probable ?? 0) + (s.states['needs-checksum'] ?? 0)) + ' uncertain, ' +
      n(s.states.mismatch ?? 0) + ' different, ' + n(s.states.unknown ?? 0) + ' not checked or not known to be here.' +
      (notFound ? ' ' + plural(notFound, 'file') + ' expected in this place ' + (notFound === 1 ? 'was' : 'were') + ' not found; they are not counted as missing because this folder is not confirmed to hold them (see “What should this folder contain?”).' : '') +
      (r.partial.length ? ' ' + plural(r.partial.length, 'incomplete download') + ' (such as .part files) were not counted.' : '') + (r.ignored.length ? ' Tool folders were skipped: ' + r.ignored.join(', ') + '.' : '') +
      (r.scope && r.coverage.expected && r.coverage.found * 2 < r.coverage.expected ? ' Fewer than half of the files expected in this place were found here. If you keep them in several folders, check each one: “not in the checked folder” means only that.' : '') +
      (r.notes.reused ? ' ' + plural(r.notes.reused, 'earlier checksum result') + ' reused: same folder, same size and time, not read again.' : '') +
      (r.notes.reuseRefused ? ' A few files read again differed from the earlier check, so no earlier result was reused and every file was read.' : '') +
      (!CONTINUOUS.has(r.selection.continuity) && r.level !== 'quick' ? ' This folder could not be confirmed as the one checked before, so every checksum was calculated now.' : '') +
      (r.notes.changed ? ' ' + plural(r.notes.changed, 'file') + ' changed while being read and were not counted.' : '') +
      (r.notes.unreadable ? ' ' + plural(r.notes.unreadable, 'file') + ' could not be read.' : ''));
    // Whether repairs would land in this folder.
    const located = r.rows.filter(x => x.state === 'located' && x.relativePath).slice(0, 200).map(x => x.relativePath);
    const hint = located.length && M.enabled() ? await M.request('destination-hint', { samples: located }).catch(() => null) : null;
    $('dl-backup-destination').hidden = !hint || hint.relation === 'contains-browser-downloads';
    say('dl-backup-destination', 'This folder could not be confirmed as your browser’s download directory. Downloads from a plan go to the browser’s download directory; change it in your browser first if repairs should land in this folder.');
    const order = { ambiguous: 0, 'needs-checksum': 1, probable: 2, mismatch: 3, missing: 4, located: 5, unknown: 6 };
    // Not found, but an older version or another format is here: listed so the person can see it.
    const list = r.rows.filter(x => x.state !== 'unknown' || ['older-version', 'other-format'].includes(x.reason)).sort((a, b) => order[a.state] - order[b.state] || String(a.title).localeCompare(String(b.title)));
    const host = $('dl-backup-review-list'), start = reviewPage * 25;
    host.replaceChildren(...list.slice(start, start + 25).map(row => {
      const node = make('article', { className: 'dl-row' }, make('strong', { textContent: row.title + ' · ' + row.fileName }), make('p', { textContent: row.purchase ?? '' }),
        make('p', { textContent: describe(row) }),
        row.relativePath ? make('p', { className: 'dl-path', textContent: row.relativePath }) : '',
        row.nameKind === 'extension-changed' ? make('p', { className: 'dl-warning', textContent: 'Saved with a different extension than Humble’s name. ' + (row.checksum?.result === 'match' ? 'The checksum shows it is the same file; you may rename it yourself.' : 'A checksum is needed before it counts.') }) : '',
        row.equivalent ? make('p', { textContent: 'The same contents are at another purchase’s place in this folder (' + row.equivalent.path + '); this purchase’s own copy is not there.' }) : '');
      if (row.state === 'ambiguous') for (const c of row.candidates) {
        const b = make('button', { type: 'button', className: 'secondary', textContent: 'This one: ' + c.path + ' (' + bytes(c.size) + (c.checksum?.result === 'match' ? ', checksum matches' : c.checksum?.result === 'mismatch' ? ', checksum differs' : '') + ')' });
        b.addEventListener('click', () => { Object.assign(row, { state: 'located', reason: 'user-associated', match: 'user-associated', relativePath: c.path, localSize: c.size, localModified: c.lastModified, size: row.expectedSize == null ? 'unknown' : c.size === row.expectedSize ? 'match' : 'mismatch', checksum: c.checksum?.algorithm ? c.checksum : null, method: c.method }); renderReview(); });
        node.append(b);
      }
      if (row.state === 'mismatch' && row.relativePath && row.localSize > 0 && row.accepted !== 'confirmed') {
        const keep = make('button', {type: 'button', className: 'secondary', textContent: 'Keep this inspected copy'});
        keep.addEventListener('click', async () => {
          keep.disabled = true;
          try { await keepInspected(row); }
          catch (error) { say('dl-backup-progress', error.message); }
          finally { keep.disabled = false; }
        });
        node.append(keep);
      }
      return node;
    }));
    const pages = $('dl-backup-review-pages'), prev = make('button', { type: 'button', className: 'secondary', textContent: 'Previous', disabled: reviewPage === 0 }), next = make('button', { type: 'button', className: 'secondary', textContent: 'Next', disabled: start + 25 >= list.length });
    prev.addEventListener('click', () => { reviewPage--; renderReview(); }); next.addEventListener('click', () => { reviewPage++; renderReview(); });
    pages.replaceChildren(prev, make('span', { textContent: 'Page ' + (reviewPage + 1) + ' of ' + Math.max(1, Math.ceil(list.length / 25)) }), next);
    $('dl-backup-review').hidden = false;
    $('dl-backup-update-plan').hidden = true;
  }
  // One plain description per result, keeping apart: Humble's current file verified as this purchase's
  // copy; a file found by name and size only; identical content shared with another purchase; and an
  // older version or another format that is not the file.
  function describe(row) {
    if (row.accepted === 'confirmed') return 'Kept by you. Size or checksum differs from Humble’s listing.';
    if (row.accepted === 'unchecked') return 'Previously kept by you. This check did not read the file’s checksum.';
    const sum = row.checksum?.result === 'match' ? ' · checksum ' + row.checksum.algorithm.toUpperCase() + ' matches' + (row.method === 'reused' ? ' (earlier result reused: same folder, size and time; not read again)' : '') : '';
    if (row.state === 'located' && row.checksum?.result === 'match') return 'Verified: this purchase’s copy of Humble’s current file' + (REASON[row.reason] ? ' — ' + REASON[row.reason] : '') + sum;
    if (row.state === 'located') return 'Found by name and size (not verified by checksum)' + (REASON[row.reason] ? ' — ' + REASON[row.reason] : '');
    if (row.reason === 'content-confirmed-shared') return 'Identical content found: the checksum matches, but the same file belongs to more than one purchase, so it is not counted as this purchase’s own copy' + sum;
    if (row.reason === 'older-version') return 'Not found — this folder has an older version (same name, different size)';
    if (row.reason === 'other-format') return 'Not found — this folder has the same title in another format';
    return STATE[row.state] + (REASON[row.reason] ? ' — ' + REASON[row.reason] : '') + (row.checksum?.result === 'mismatch' ? ' · checksum differs' : '');
  }
  async function keepInspected(row) {
    if (!confirm('Keep this copy after inspecting it? Save the check to remember your choice. The size or checksum discrepancy remains recorded.')) return;
    const check = review, folder = source, account = M.account();
    const found = check?.found.find(x => x.fileKey === row.fileKey);
    if (!found || found.state !== 'mismatch') return;
    const file = await folder.file(row.relativePath);
    if (file?.size !== row.localSize || file.lastModified !== row.localModified) throw Error('The file changed. Check the folder again.');
    const algorithm = row.checksums.md5 ? 'md5' : 'sha1';
    const reader = A.verifier({workers: 1});
    let result;
    try { result = await reader.verify(file, [algorithm]); }
    finally { reader.close(); }
    if (review !== check || source !== folder || account !== M.account()) return;
    const after = await folder.file(row.relativePath);
    const observedChecksum = result.status === 'complete' ? D.localChecksum({algorithm, value: result.digests?.[algorithm]}) : null;
    if (!observedChecksum || after?.size !== file.size || after.lastModified !== file.lastModified ||
        row.observedChecksum && !D.sameLocalChecksum(row.observedChecksum, observedChecksum)) throw Error('The file changed or could not be read. Check the folder again.');
    if (row.checksums[algorithm]?.toLowerCase() === observedChecksum.value) throw Error('This copy matches Humble’s checksum. Run a Full check to record the match.');
    const acceptance = {observedChecksum, accepted: 'confirmed', keepInspected: true};
    Object.assign(found, acceptance);
    Object.assign(row, acceptance);
    await renderReview();
  }
  async function apply() {
    const r = review; if (!r) return;
    const coverage = coverageChoice();
    const results = r.rows.filter(x => x.state !== 'unknown').map(x => ({ fileKey: x.fileKey, state: x.state, reason: x.reason, match: x.match, coverage: x.coverage, relativePath: x.relativePath, localSize: x.localSize, localModified: x.localModified, size: x.size,
      checksum: x.checksum?.algorithm ? { algorithm: x.checksum.algorithm, result: x.checksum.result, expected: x.checksum.expected } : null,
      observedChecksum: x.observedChecksum, providerVersion: x.providerVersion, keepInspected: x.keepInspected === true, method: x.method }));
    const counts = results.reduce((o, x) => { o[x.state] = (o[x.state] ?? 0) + 1; return o; }, {});
    let written = 0;
    for (let i = 0; i < results.length || i === 0; i += 5000) {
      const last = i + 5000 >= results.length;
      written += (await M.request('backup-apply', { locationId: r.locationId, results: results.slice(i, i + 5000), selection: r.selection, expectedAccount: M.account(), checkId: r.id, coverage, dataEpoch: r.dataEpoch,
        check: last ? { id: r.id, startedAt: r.startedAt, complete: r.complete, scope: r.scope ? (r.scope.prefix || 'whole library') : 'undetermined', level: r.level === 'force' ? 'full' : r.level, counts, coverage } : null })).written;
      if (last) break;
    }
    await checkpoint.clear(r.locationId);
    // Folder names recognized in this check, kept for future downloads under the layout they matched.
    let kept = null;
    if ($('dl-backup-keep-folders').checked && r.folders?.length) {
      const byLayout = new Map(); for (const f of r.folders) { if (!byLayout.has(f.layout)) byLayout.set(f.layout, []); byLayout.get(f.layout).push({ purchaseId: f.purchaseId, folder: f.folder }); }
      const main = [...byLayout.entries()].sort((a, b) => b[1].length - a[1].length)[0][0];
      kept = { assigned: 0, kept: 0, conflicts: 0, organized: false };
      for (const [layout, folders] of byLayout) {
        const x = await M.request('backup-folders', { layout, folders, organize: layout === main && $('dl-backup-keep-layout').checked, expectedAccount: M.account() }).catch(() => null);
        if (x) { kept.assigned += x.assigned; kept.kept += x.kept; kept.conflicts += x.conflicts; kept.organized ||= x.organized; }
      }
    }
    review = null; $('dl-backup-review').hidden = true;
    say('dl-backup-progress', 'Saved ' + plural(written, 'result') + ' for this location.' + (kept ? ' Folder names kept for ' + plural(kept.assigned + kept.kept, 'purchase') + (kept.conflicts ? '; ' + plural(kept.conflicts, 'purchase') + ' already had another folder, or the name was in use, and kept the earlier one' : '') + '.' + (kept.organized ? ' Future downloads use this layout.' : '') : ''));
    await loadLocations(r.locationId); await summary();
  }
  // ---------------------------------------------------------------- summary and plans
  const CATEGORY = { satisfied: 'In the backup', 'accepted-copy': 'Kept by you despite a mismatch', differs: 'Present, but different from Humble’s listing', 'satisfied-imported': 'Recorded in imported history', missing: 'Missing', changed: 'Changed at Humble since your copy', uncertain: 'Needs a file check',
    'needs-verification': 'Recorded as downloaded, not found by a check yet', 'new-purchase': 'Purchased since the last backup', 'newly-listed': 'Listed since the last backup', 'not-recorded': 'No download recorded',
    'failed-before': 'Did not finish before', queued: 'Queued' };
  const locationFor = () => { const l = locations.find(x => x.id === $('dl-backup-location').value); return l?.lastCheck ? l.id : null; };
  async function summary() {
    if (!M.account()) return;
    const s = await M.request('backup-summary', { locationId: locationFor(), trustImported: $('dl-backup-trust').checked, expectedAccount: M.account() });
    const accounted = (s.categories.satisfied ?? 0) + (s.categories['satisfied-imported'] ?? 0) + (s.categories['accepted-copy'] ?? 0), known = Object.values(s.bytes).reduce((a, b) => a + b, 0), knownAccounted = (s.bytes.satisfied ?? 0) + (s.bytes['satisfied-imported'] ?? 0) + (s.bytes['accepted-copy'] ?? 0);
    const pct = (a, b) => b ? Math.min(accounted < s.files ? 99.9 : 100, Math.floor(1000 * a / b) / 10) : 0;
    say('dl-backup-summary', (locationFor() ? 'For the checked location' : 'From this browser’s download history') + ', whole library: ' + plural(s.files, 'file') + ' in your preferred formats (' + n(s.excludedByFormat) + ' other formats not counted). ' +
      pct(accounted, s.files) + '% of files and ' + pct(knownAccounted, known) + '% of known size accounted for; ' + pct(s.evidence.checksumVerified, s.files) + '% confirmed by checksum' + (s.unknownSize ? '; ' + plural(s.unknownSize, 'file') + ' of unknown size' : '') + '.');
    $('dl-backup-summary-list').replaceChildren(...Object.entries(s.categories).sort((a, b) => b[1] - a[1]).map(([k, v]) => make('li', { textContent: (CATEGORY[k] ?? k) + ': ' + n(v) + ' · ' + bytes(s.bytes[k]) })),
      make('li', { className: 'dl-muted', textContent: 'Evidence (files may have several kinds): ' + n(s.evidence.recordedCompletion) + ' recorded downloads, ' + n(s.evidence.imported) + ' imported, ' + n(s.evidence.sizeMatched) + ' size matches, ' + n(s.evidence.checksumVerified) + ' checksum matches.' }));
    $('dl-backup-totals').replaceChildren(...[
      ['Recorded downloads', s.evidence.recordedCompletion], ['Located in checked folder', s.evidence.located],
      ['Checksum confirmed', s.evidence.checksumVerified], ['Confirmed missing', s.categories.missing],
      ['Need review', (s.categories.uncertain ?? 0) + (s.categories.changed ?? 0) + (s.categories.differs ?? 0) + (s.categories['needs-verification'] ?? 0)]
    ].map(([label, count]) => make('li', {}, make('strong', {textContent: n(count)}), ' ' + label)));
  }
  async function plan() {
    const include = [...document.querySelectorAll('[data-include]')].filter(x => x.checked).map(x => x.dataset.include);
    if (!include.length) { say('dl-backup-progress', 'Choose what to include.'); return; }
    await M.planIncremental({ locationId: locationFor(), trustImported: $('dl-backup-trust').checked, include });
  }
  // ---------------------------------------------------------------- portable history
  let pendingImport = null;
  async function exportHistory() {
    const { manifest, fileName, records } = await M.request('history-export', { expectedAccount: M.account() });
    const url = URL.createObjectURL(new Blob([JSON.stringify(manifest, null, 1)], { type: 'application/json' }));
    const a = make('a', { href: url, download: fileName }); document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    say('dl-history-port-status', 'Saved a history file with ' + plural(records, 'file') + '. It contains no download links or sign-in details.');
  }
  const IMPORT_ERRORS = { 'too-large': 'This file is too large to be a download history.', 'not-json': 'This is not a download history file.', 'not-a-history-file': 'This is not a download history file.',
    'newer-version': 'This history was made by a newer version. Update the extension first.', 'invalid-version': 'This history file is damaged.', 'other-provider': 'This history is for another store.',
    'no-account': 'This history has no account information.', 'no-source': 'This history file is damaged.', 'no-records': 'This history file is damaged.', 'too-many-records': 'This history has too many files.' };
  async function previewImport(file) {
    if (file.size > 32 * 1024 * 1024) { say('dl-history-port-status', IMPORT_ERRORS['too-large']); return; }
    const text = await file.text(), r = await M.request('history-import', { text, expectedAccount: M.account() });
    if (!r.ok) { say('dl-history-port-status', IMPORT_ERRORS[r.error] ?? 'This history could not be read.'); return; }
    pendingImport = text;
    const c = r.counts;
    $('dl-history-import-list').replaceChildren(...[
      [r.association === 'same-account' ? 'From the same Humble account' + (r.source === 'this-installation' ? ' (this browser)' : ' (another browser or installation)') : 'This history belongs to another Humble account, so it cannot be imported. Files shared with your library do not show it is yours: customers of the same bundle receive the same files.'],
      [plural(c.records, 'file') + ' in the history: ' + n(c.accepted) + ' new, ' + n(c.updated) + ' updated, ' + n(c.present) + ' already imported, ' + n(c.rejected) + ' rejected.'],
      [n(c.conflicting) + ' describe a different version than Humble lists now (kept apart), ' + n(c.unmatched) + ' are not in your checked file information yet.'],
      [n(c.needsVerification) + ' are not recorded in this browser: importing records them as downloaded elsewhere, not as present on this computer.']].map(([t]) => make('li', { textContent: t })));
    $('dl-history-import-apply').disabled = r.association !== 'same-account';
    $('dl-history-import-review').hidden = false;
  }
  async function applyImport() {
    const r = await M.request('history-import', { text: pendingImport, apply: true, expectedAccount: M.account() });
    pendingImport = null; $('dl-history-import-review').hidden = true;
    say('dl-history-port-status', 'Imported ' + plural(r.applied, 'record') + ' as history from elsewhere. Check a backup folder to confirm which files are present.');
    await summary();
  }
  // ---------------------------------------------------------------- wiring
  const guard = fn => () => Promise.resolve().then(fn).catch(e => { running(false); say('dl-backup-progress', e.message); });
  for (const button of document.querySelectorAll('[data-backup-mode]')) button.addEventListener('click', guard(async () => {
    showWorkflow(button.dataset.backupMode);
    if (workflow !== 'create') await summary();
  }));
  $('dl-backup-create-plan').addEventListener('click', guard(M.prepareNewBackup));
  $('dl-backup-location').addEventListener('change', guard(async () => { describeLocation(); await summary(); }));
  $('dl-backup-pick').addEventListener('click', guard(() => choose(false)));
  $('dl-backup-again').addEventListener('click', guard(() => choose(true)));
  $('dl-backup-cancel').addEventListener('click', () => { controller?.abort(); pool?.cancel(); });
  $('dl-backup-apply').addEventListener('click', guard(apply));
  $('dl-backup-coverage').addEventListener('change', () => { if (review) recompute(); });
  $('dl-backup-discard').addEventListener('click', () => { review = null; $('dl-backup-review').hidden = true; describeLocation(); say('dl-backup-progress', 'Results discarded. Nothing was saved.'); });
  $('dl-backup-summary-refresh').addEventListener('click', guard(summary));
  $('dl-backup-plan').addEventListener('click', guard(plan));
  $('dl-history-export').addEventListener('click', () => exportHistory().catch(e => say('dl-history-port-status', e.message)));
  $('dl-history-import').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) previewImport(f).catch(x => say('dl-history-port-status', x.message)); });
  $('dl-history-import-apply').addEventListener('click', () => applyImport().catch(e => say('dl-history-port-status', e.message)));
  $('dl-history-import-cancel').addEventListener('click', () => { pendingImport = null; $('dl-history-import-review').hidden = true; say('dl-history-port-status', 'Nothing was imported.'); });
  document.querySelector('[data-view="backup"]').addEventListener('click', () => { loadLocations().then(summary).catch(e => say('dl-backup-progress', e.message)); });
  // For installed-browser tests: run a check over a source with the same shape as a selection.
  globalThis.HumbleBackupView = Object.freeze({ get review() { return review; }, get source() { return source; }, loadLocations, summary, selectionFor, describe,
    runWith(s, locationId, selection) { source = s; controller = new AbortController(); running(true); return check(locationId, selection ?? newSelection('unknown')).catch(e => { running(false); say('dl-backup-progress', e.message); }); } });
})();
