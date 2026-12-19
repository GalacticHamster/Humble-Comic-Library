// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Provider-neutral download management: the downloadable-file model, planning, and the download
   queue on a record store (download-store.js), with native browser download integration.
   Nothing here knows how a provider authenticates, lists entitlements or signs links. A provider
   adapter supplies normalized files and a just-in-time `acquire` that returns a short-lived URL.
   Signed URLs are never stored, exported or logged by this module: a transfer keeps only a one-way
   digest of its URL, to recognize it in the browser's download list.

   Safeguards against unintended repeated transfers, independent of one another:
   - every native transfer initiation is written to the attempt journal before the browser is asked;
   - per-file limits on link requests, initiations and resumes survive restarts;
   - a transfer whose outcome cannot be established is held for review, never restarted;
   - a circuit breaker stops new initiations after repeated anomalies (replacement or lost
     transfers), or when a session initiates more transfers than its confirmed plan allows. */
(function (global) {
  'use strict';
  const P = global.LibraryDownloadPaths;
  if (!P) throw Error('download-paths.js must load before download-core.js.');
  const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const int = (v, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v >= 0 && v <= max ? v : null;
  const iso = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
  const KEY = /^[A-Za-z0-9][A-Za-z0-9:._~-]{0,199}$/u;
  const TOKEN = /^[a-z0-9][a-z0-9_-]{0,31}$/u;
  const CONTENT_TYPES = new Set(['book', 'comic', 'audiobook', 'video', 'software', 'game', 'unknown']);
  const cleanText = (v, max = 300) => typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, max) : '';
  const { hash, segment, fileName, joinPath, validRelativePath, LIMITS } = P;

  // ---------------------------------------------------------------- files
  // A downloadable file as every provider must describe it. `providerRef` is opaque to the engine:
  // only the adapter that produced it reads it, when it acquires a fresh URL.
  function normalizeFile(raw) {
    if (!object(raw)) throw Error('Invalid download file.');
    const f = {
      fileKey: raw.fileKey, provider: raw.provider, accountId: raw.accountId,
      purchaseId: raw.purchaseId, purchaseTitle: cleanText(raw.purchaseTitle) || 'Untitled purchase',
      itemId: raw.itemId, itemTitle: cleanText(raw.itemTitle) || 'Untitled item',
      contentType: CONTENT_TYPES.has(raw.contentType) ? raw.contentType : 'unknown',
      format: typeof raw.format === 'string' && /^[a-z0-9]{1,12}$/u.test(raw.format) ? raw.format : 'unknown',
      label: cleanText(raw.label, 80) || null, fileName: fileName(raw.fileName),
      expectedSize: int(raw.expectedSize), checksums: {}, supplemental: raw.supplemental === true,
      observedAt: iso(raw.observedAt), providerRef: raw.providerRef
    };
    for (const k of ['fileKey', 'purchaseId', 'itemId', 'accountId']) if (typeof f[k] !== 'string' || !KEY.test(f[k])) throw Error(`Invalid download file ${k}.`);
    if (!TOKEN.test(f.provider ?? '') || !f.observedAt) throw Error('Invalid download file provider or time.');
    if (object(raw.checksums)) {
      if (/^[a-f0-9]{32}$/iu.test(raw.checksums.md5 ?? '')) f.checksums.md5 = raw.checksums.md5.toLowerCase();
      if (/^[a-f0-9]{40}$/iu.test(raw.checksums.sha1 ?? '')) f.checksums.sha1 = raw.checksums.sha1.toLowerCase();
    }
    if (!object(f.providerRef) || JSON.stringify(f.providerRef).length > 2000) throw Error('Invalid provider file reference.');
    return f;
  }
  // What identifies the provider's current version of a file, when the provider says. A changed
  // signature means a re-upload, so an earlier completion no longer covers it.
  const signature = f => f.checksums?.md5 ? 'md5:' + f.checksums.md5 : f.checksums?.sha1 ? 'sha1:' + f.checksums.sha1 : f.expectedSize !== null && f.expectedSize !== undefined ? 'size:' + f.expectedSize : null;
  const advertisedVersion = f => JSON.stringify([f.expectedSize ?? null, f.checksums?.md5 ?? null, f.checksums?.sha1 ?? null]);
  function localChecksum(value) {
    const format = value?.algorithm === 'md5' ? /^[a-f0-9]{32}$/iu : value?.algorithm === 'sha1' ? /^[a-f0-9]{40}$/iu : null;
    return typeof value?.value === 'string' && format?.test(value.value) ? {algorithm: value.algorithm, value: value.value.toLowerCase()} : null;
  }
  function sameLocalChecksum(a, b) {
    return Boolean(a && b && a.algorithm === b.algorithm && a.value === b.value);
  }

  // ---------------------------------------------------------------- planning
  // Deterministic and side-effect free: planning never starts a download.
  const DEFAULT_POLICY = Object.freeze({
    mode: 'preferred', // preferred | all | selected
    preferences: Object.freeze({
      book: Object.freeze(['epub', 'pdf']),
      comic: Object.freeze(['cbz', 'cbr', 'pdf', 'epub']),
      audiobook: Object.freeze(['mp3', 'm4b', 'm4a', 'flac', 'ogg', 'wav', 'zip'])
    }),
    // Content types whose every preferred format is kept, not only the first one available.
    keepAllPreferred: Object.freeze([]),
    selectedFormats: Object.freeze([]),
    supplemental: true,
    redownload: false
  });
  // Formats that are alternative editions of the same content, per type. Preferences choose among
  // these only; any other format (source code, extras, unknown) is a companion file and is kept.
  const EDITIONS = Object.freeze({
    book: new Set(['epub', 'pdf', 'mobi', 'azw3', 'azw', 'prc', 'kfx', 'fb2', 'djvu', 'txt', 'lit']),
    comic: new Set(['cbz', 'cbr', 'cb7', 'pdf', 'epub', 'mobi', 'azw3']),
    audiobook: new Set(['mp3', 'm4b', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wav', 'zip'])
  });
  function policyOf(raw = {}) {
    const p = { ...DEFAULT_POLICY, ...(object(raw) ? raw : {}) };
    if (!['preferred', 'all', 'selected'].includes(p.mode)) throw Error('Invalid download policy.');
    const formats = v => Array.isArray(v) ? [...new Set(v.filter(x => typeof x === 'string' && /^[a-z0-9]{1,12}$/u.test(x)))] : [];
    p.preferences = Object.fromEntries(Object.entries(object(p.preferences) ? p.preferences : {}).filter(([k]) => CONTENT_TYPES.has(k)).map(([k, v]) => [k, formats(v)]));
    p.selectedFormats = formats(p.selectedFormats);
    p.keepAllPreferred = Array.isArray(p.keepAllPreferred) ? p.keepAllPreferred.filter(k => CONTENT_TYPES.has(k)) : [];
    p.formatModes = Object.fromEntries(Object.keys(EDITIONS).flatMap(type => {
      const mode = object(raw?.formatModes) && raw.formatModes[type];
      return ['preferred', 'selected', 'all'].includes(mode) ? [[type, mode]] : [];
    }));
    p.duplicatePurchases = p.duplicatePurchases === 'separate' ? 'separate' : 'skip-identical';
    p.supplemental = p.supplemental !== false; p.redownload = p.redownload === true;
    delete p.layout;
    return p;
  }
  // Chooses files for one item (a title within a purchase). Every distinct file of a chosen format is
  // kept: volumes, audiobook parts and same-format variants are never collapsed by size.
  function chooseForItem(files, policy) {
    const chosen = [], excluded = [], notes = [];
    const main = files.filter(f => !f.supplemental), extra = files.filter(f => f.supplemental);
    const type = main[0]?.contentType, editions = EDITIONS[type];
    const formats = [...new Set(main.map(f => f.format))];
    const explicit = policy.formatModes?.[type];
    const mode = explicit ?? policy.mode;
    let keep;
    if (mode === 'all') keep = new Set(formats);
    else if (mode === 'selected') {
      const wanted = explicit ? policy.preferences[type] ?? [] : policy.selectedFormats;
      keep = new Set(formats.filter(f => wanted.includes(f) || explicit && !editions.has(f)));
      if (explicit && !formats.some(f => wanted.includes(f) && editions.has(f)) && formats.some(f => editions.has(f))) notes.push('no-selected-format');
    }
    else {
      const prefs = policy.preferences[type] ?? [];
      const alternatives = editions ? formats.filter(f => editions.has(f)) : formats;
      const companions = editions ? formats.filter(f => !editions.has(f)) : [];
      const available = prefs.filter(f => alternatives.includes(f));
      if (!prefs.length || !available.length) { keep = new Set(formats); if (prefs.length && alternatives.length) notes.push('no-preferred-format'); }
      else keep = new Set([...(!explicit && policy.keepAllPreferred.includes(type) ? available : available.slice(0, 1)), ...companions]);
      if (companions.length && available.length) notes.push('companion-files-kept');
    }
    for (const f of main) (keep.has(f.format) ? chosen : excluded).push(keep.has(f.format) ? f : { file: f, reason: 'format-not-selected' });
    for (const f of extra) (policy.supplemental ? chosen : excluded).push(policy.supplemental ? f : { file: f, reason: 'supplemental-excluded' });
    const perFormat = new Map();
    for (const f of chosen) if (!f.supplemental) perFormat.set(f.format, (perFormat.get(f.format) ?? 0) + 1);
    if ([...perFormat.values()].some(n => n > 1)) notes.push('multiple-files-same-format');
    return { chosen, excluded, notes };
  }
  // files: normalized files. paths: Map fileKey -> relative path (from download-paths.js).
  // history: Map fileKey -> completion record for the same account. unresolved: adapter-reported items
  // without downloadable files, passed through unchanged. active: file keys already queued.
  // How a provider's file now differs from the one a completion or verification recorded.
  // content-changed: a checksum of the same kind differs, or the size differs. checksum-added: a
  // checksum is now published for a file of the same size. renamed: same contents, new name.
  // A new signed link is never a change: links are not part of a file's facts.
  function providerChange(previous, file) {
    if (!previous) return null;
    const before = previous.signature ?? null, now = signature(file);
    const named = previous.intendedName && file.fileName && previous.intendedName !== file.fileName;
    if (!before || !now) return 'unknown';
    if (before === now) return named ? 'renamed' : 'unchanged';
    const [kb, vb] = before.split(':'), [kn] = now.split(':');
    if (kb === kn) return 'content-changed';
    const priorSize = kb === 'size' ? Number(vb) : previous.expectedSize ?? null;
    if (priorSize != null && file.expectedSize != null && priorSize !== file.expectedSize) return 'content-changed';
    return kb === 'size' ? 'checksum-added' : 'unknown';
  }
  // One category per file for incremental backup planning, from all evidence. mode: 'record' (this
  // browser's history, and imported history when trusted) or 'location' (a checked backup location).
  // Imported history and history alone never establish that a file is in a checked location.
  const INCLUDE = Object.freeze({ new: ['new-purchase', 'newly-listed', 'not-recorded'], repair: ['missing'], replace: ['differs'], updates: ['changed'], retry: ['failed-before'] });
  // equivalent: content with this file's published checksum was completed for another file (another
  // purchase) of this account. Identical content is never this purchase's own copy, but it need not be
  // downloaded again: these categories are not selected by default, and can be chosen like any other.
  function incrementalCategory({ file, history = null, imported = null, verification = null, open = false, failed = false, purchasedAt = null, lastBackupAt = null, mode = 'record', trustImported = false, equivalent = false }) {
    if (open) return 'queued';
    const v = mode === 'location' ? verification : null;
    if (v?.acceptedCopy && v.acceptedCopy.providerVersion === advertisedVersion(file) && v.relativePath === v.acceptedCopy.relativePath) {
      if (v.state === 'mismatch' && sameLocalChecksum(v.observedChecksum, v.acceptedCopy.checksum)) return 'accepted-copy';
      if (!v.observedChecksum) return 'uncertain';
    }
    const prior = history ?? (imported?.completion ? { signature: imported.completion.signature, intendedName: imported.fileName, expectedSize: imported.expectedSize } : null);
    if (providerChange(prior, file) === 'content-changed') return 'changed';
    if (mode === 'location') {
      if (v?.state === 'located' && v.providerSignature && v.providerSignature !== signature(file) && providerChange({ signature: v.providerSignature, expectedSize: v.expectedSize }, file) === 'content-changed') return 'changed';
      if (v?.state === 'located') return 'satisfied';
      if (v?.state === 'mismatch') return 'differs';
      // Missing means downloaded before (here or elsewhere) and not in the folder now; a file never
      // downloaded is simply not in the backup yet.
      // A missing result counts only inside coverage the person confirmed; an older result without it is no evidence.
      if (v?.state === 'missing' && v.coverage === 'confirmed' && (history || imported)) return 'missing';
      // The same content, confirmed by checksum, belongs to several purchases in this folder.
      if (v?.state === 'ambiguous' && v.reason === 'content-confirmed-shared' && v.checksum?.result === 'match') return 'equivalent-present';
      if (v && ['ambiguous', 'probable', 'needs-checksum'].includes(v.state)) return 'uncertain';
      if (history || imported) return 'needs-verification';
    } else {
      if (history) return 'satisfied';
      if (imported) return trustImported && !imported.conflict ? 'satisfied-imported' : 'needs-verification';
      if (equivalent) return 'equivalent-downloaded';
    }
    if (failed) return 'failed-before';
    // New since the last backup activity, by the purchase's verified date or else by when the file
    // was first listed. Without either date nothing is called new: it is simply not recorded.
    if (lastBackupAt && purchasedAt && purchasedAt > lastBackupAt) return 'new-purchase';
    if (lastBackupAt && file.firstListedAt && file.firstListedAt > lastBackupAt) return 'newly-listed';
    return 'not-recorded';
  }
  // files: normalized files. paths: Map fileKey -> relative path (from download-paths.js).
  // categories: optional Map fileKey -> { category, include, newCopy } from incrementalCategory; when
  // given it decides each entry's status and default selection.
  function plan({ files = [], policy: rawPolicy, paths = new Map(), history = new Map(), unresolved = [], active = new Set(), categories = null } = {}) {

    const policy = policyOf(rawPolicy), seen = new Set(), duplicates = [];
    const byItem = new Map(), cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
    // Input order never affects the result.
    const ordered = [...files].sort((a, b) => cmp(a.purchaseId, b.purchaseId) || cmp(a.itemId, b.itemId) || cmp(a.fileKey, b.fileKey));
    for (const f of ordered) {
      if (seen.has(f.fileKey)) { duplicates.push(f.fileKey); continue; }
      seen.add(f.fileKey);
      const k = JSON.stringify([f.purchaseId, f.itemId]);
      if (!byItem.has(k)) byItem.set(k, []);
      byItem.get(k).push(f);
    }
    const selected = [], excluded = [], notes = [];
    for (const list of byItem.values()) {
      // Same content offered twice under one item (identical checksum and size) is downloaded once.
      const unique = [], sigs = new Map();
      for (const f of list) {
        // A file the provider lists as empty (0 bytes) is an anomaly of its listing: shown, never planned.
        if (f.expectedSize === 0) { excluded.push({ file: f, reason: 'provider-empty-file' }); continue; }
        const s = f.checksums.md5 && f.expectedSize !== null ? f.format + ':' + f.checksums.md5 + ':' + f.expectedSize : null;
        if (s && sigs.has(s)) { excluded.push({ file: f, reason: 'duplicate-content' }); continue; }
        if (s) sigs.set(s, f); unique.push(f);
      }
      const r = chooseForItem(unique, policy);
      selected.push(...r.chosen); excluded.push(...r.excluded);
      for (const n of r.notes) notes.push({ purchaseId: list[0].purchaseId, itemId: list[0].itemId, note: n });
    }
    const entries = [];
    for (const f of selected) {
      const target = paths.get(f.fileKey);
      if (!validRelativePath(target)) { excluded.push({ file: f, reason: 'no-path' }); continue; }
      if (categories) {
        const c = categories.get(f.fileKey) ?? { category: 'not-recorded', include: false };
        entries.push({ file: f, target, status: c.category, include: c.include === true, newCopy: c.newCopy === true });
        continue;
      }
      const done = history.get(f.fileKey), change = providerChange(done, f);
      const status = active.has(f.fileKey) ? 'already-queued' : done ? (change === 'content-changed' ? 'changed-since-download' : 'completed-before') : 'new';
      entries.push({ file: f, target, status, include: status === 'new' || status === 'changed-since-download' || status === 'completed-before' && policy.redownload });
    }
    const included = entries.filter(e => e.include);
    const size = included.reduce((n, e) => n + (e.file.expectedSize ?? 0), 0);
    return {
      policy, entries, excluded, notes, unresolved, duplicates,
      summary: {
        purchases: new Set(included.map(e => e.file.purchaseId)).size, items: new Set(included.map(e => e.file.purchaseId + '\u0000' + e.file.itemId)).size,
        files: included.length, knownBytes: size, unknownSize: included.filter(e => e.file.expectedSize === null).length,
        completedBefore: entries.filter(e => e.status === 'completed-before').length, alreadyQueued: entries.filter(e => e.status === 'already-queued').length,
        excluded: excluded.length, unresolved: unresolved.length
      }
    };
  }
  function formatBytes(n) {
    if (!Number.isFinite(n) || n < 0) return 'unknown size';
    const units = ['bytes', 'KB', 'MB', 'GB', 'TB']; let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return i ? `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}` : `${n} bytes`;
  }

  // ---------------------------------------------------------------- queue
  // review: the engine cannot verify the outcome and will not start another transfer automatically.
  const STATES = ['queued', 'signing', 'starting', 'downloading', 'paused', 'retry-wait', 'review', 'completed', 'failed', 'cancelled', 'needs-signin', 'unresolved'];
  const ACTIVE = new Set(['signing', 'starting', 'downloading']);
  const runnableSession = (session, paused) => session?.status === 'active' && (!paused || session.startWhilePaused === true);
  const RETRYABLE_BLOCK = new Set(['provider-unavailable', 'incompatible', 'download-action-unavailable', 'signin', 'account', 'account-unavailable', 'disk-full']);
  const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'unresolved']);
  const OPEN = STATES.filter(s => !TERMINAL.has(s));
  const TRANSITIONS = {
    queued: ['signing', 'paused', 'cancelled', 'failed'],
    signing: ['starting', 'queued', 'retry-wait', 'needs-signin', 'unresolved', 'failed', 'cancelled', 'paused'],
    starting: ['downloading', 'queued', 'retry-wait', 'failed', 'cancelled', 'completed', 'review'],
    downloading: ['completed', 'paused', 'retry-wait', 'failed', 'cancelled', 'downloading', 'review'],
    paused: ['queued', 'downloading', 'cancelled', 'retry-wait', 'completed', 'failed', 'review'],
    'retry-wait': ['queued', 'signing', 'downloading', 'cancelled', 'paused', 'failed', 'review'],
    review: ['queued', 'completed', 'cancelled'],
    'needs-signin': ['queued', 'cancelled'],
    failed: ['queued', 'cancelled'],
    unresolved: ['queued', 'cancelled'],
    cancelled: ['queued'],
    completed: []
  };
  // Browser interrupt reasons (Chrome's InterruptReason; Firefox reports the same names).
  const INTERRUPT = {
    user: new Set(['USER_CANCELED']),
    space: new Set(['FILE_NO_SPACE']),
    fatal: new Set(['FILE_ACCESS_DENIED', 'FILE_NAME_TOO_LONG', 'FILE_TOO_LARGE', 'FILE_VIRUS_INFECTED', 'FILE_BLOCKED', 'FILE_SECURITY_CHECK_FAILED', 'FILE_SAME_AS_SOURCE']),
    // The link was refused or changed: a fresh URL is needed, resuming cannot help.
    resign: new Set(['SERVER_FORBIDDEN', 'SERVER_UNAUTHORIZED', 'SERVER_BAD_CONTENT', 'SERVER_NO_RANGE', 'SERVER_CONTENT_LENGTH_MISMATCH', 'SERVER_CROSS_ORIGIN_REDIRECT', 'SERVER_CERT_PROBLEM', 'FILE_HASH_MISMATCH', 'FILE_TOO_SHORT'])
  };
  const DEFAULTS = Object.freeze({
    concurrency: 2,
    // Link requests per file (transient failures), backed off.
    maxAttempts: 4, backoffMs: Object.freeze([5000, 30000, 120000, 600000]),
    // Native transfers started per file: the first, then at most two replacements.
    maxInitiations: 3,
    // Browser resumes of an interrupted transfer, per file.
    maxResumes: 5,
    // Provider holds (tab missing, page changed, rate limits) per file before it fails.
    maxHolds: 20,
    resumeWindowMs: 20 * 60000, cooldownMs: 120000,
    // Circuit breaker: anomalies (replacement or lost transfers) within the window.
    breakerEvents: 6, breakerWindowMs: 15 * 60000,
    // A session may initiate its planned files plus this margin (at least breakerMinMargin).
    breakerPlanMargin: 0.1, breakerMinMargin: 3
  });
  const redact = v => String(v ?? '').replace(/[a-z][a-z0-9+.-]*:\/\/\S+/giu, '[link]').replace(/[A-Za-z]:\\\S*|\/(?:home|Users)\/\S*/gu, '[path]').slice(0, 160);
  const baseName = p => typeof p === 'string' ? p.split(/[\\/]/u).at(-1) : null;
  const urlDigest = url => 'fnv64:' + hash(url);

  // db: a LibraryDownloadStore database. downloads: chrome.downloads / browser.downloads (or null
  // without the permission). provider: { id, acquire(item) -> {ok:true,url} | {ok:false,code,...},
  // allowUrl(url) }. account: async () -> the active local account id.
  function createEngine({ db, downloads, provider, account, extensionId = null, now = Date.now, uuid = () => global.crypto.randomUUID(), schedule = () => {}, settings = {} } = {}) {
    if (!db?.tx || !provider || typeof provider.acquire !== 'function' || typeof provider.allowUrl !== 'function' || typeof account !== 'function') throw Error('Download engine is not configured.');
    const config = { ...DEFAULTS, ...settings };
    let reconciled = false, api = downloads, pumping = null, pumpAgain = false, lastError = null;
    const stamp = () => new Date(now()).toISOString();
    const Q = ['queue', 'attempts', 'history', 'sessions', 'control'];
    const control = async (t, key, fallback) => ({ key, ...fallback, ...(await t.get('control', key)) });
    const QUEUE_DEFAULT = { seq: 0, paused: false, blocked: null, cooldownUntil: 0 };
    function move(item, to, patch = {}) {
      if (item.state !== to && !TRANSITIONS[item.state]?.includes(to)) throw Error(`Invalid download transition ${item.state} -> ${to}.`);
      Object.assign(item, patch, { state: to, updatedAt: stamp() });
      if (patch.error !== undefined) item.error = patch.error === null ? null : redact(patch.error);
      // A browser download ID is tracked only while the transfer may still change.
      if (!ACTIVE.has(to) && to !== 'paused') item.downloadId = null;
      return item;
    }
    const tx = (fn, stores = Q) => db.tx(stores, 'readwrite', fn);
    const byIds = async (t, ids) => (await Promise.all(ids.map(id => t.get('queue', id)))).filter(Boolean);
    // Open items across accounts in one state, oldest first.
    const inState = (t, accountId, state, limit = 200) => t.query('queue', { index: 'state', prefix: [accountId, state], limit });

    // ---------------------------------------------------------------- circuit breaker
    async function anomaly(t, kind, detail) {
      const b = await control(t, 'breaker', { tripped: null, events: [] }), at = now();
      b.events = [...b.events.filter(e => at - e.at < config.breakerWindowMs), { at, kind }].slice(-50);
      if (!b.tripped && b.events.length >= config.breakerEvents) b.tripped = { reason: 'repeated-anomalies', at: stamp(), detail: `${b.events.length} replacement or lost transfers within ${Math.round(config.breakerWindowMs / 60000)} minutes` };
      await t.put('control', b);
      return b;
    }
    async function tripBreaker(t, reason, detail) {
      const b = await control(t, 'breaker', { tripped: null, events: [] });
      if (!b.tripped) { b.tripped = { reason, at: stamp(), detail: redact(detail) }; await t.put('control', b); }
    }

    // ---------------------------------------------------------------- sessions and enqueue
    // entries: [{file, target}] from a confirmed plan. A new session is created for them unless
    // sessionId names an active session of the same account. folders: stable folder assignments to
    // record with them ([{accountId, policyKey, purchaseId, folder, year}]).
    async function enqueue(entries, { redownload = false, newCopy = false, sessionId = null, folders = [], label = null, expectedAccount, validateSavedFiles = false, startNewPlan = false } = {}) {
      if (expectedAccount !== undefined && await account() !== expectedAccount) throw Error('The saved account changed. Review the plan again.');
      const r = await tx(async t => {
        const m = await control(t, 'queue', QUEUE_DEFAULT), skipped = [], added = [];
        if (startNewPlan && (m.blocked || m.cooldownUntil > now() || (await control(t, 'breaker', {})).tripped)) {
          throw Error('Downloads are on hold. Review the reason before starting this plan.');
        }
        const valid = [];
        for (const raw of entries) {
          let file;
          try { file = normalizeFile(raw.file); } catch { skipped.push({ fileKey: raw?.file?.fileKey ?? null, reason: 'invalid' }); continue; }
          if (file.provider !== provider.id) { skipped.push({ fileKey: file.fileKey, reason: 'wrong-provider' }); continue; }
          if (!validRelativePath(raw.target)) { skipped.push({ fileKey: file.fileKey, reason: 'invalid-path' }); continue; }
          valid.push({ file, target: raw.target, newCopy: typeof raw.newCopy === 'boolean' ? raw.newCopy : undefined });
        }
        const accounts = new Set(valid.map(v => v.file.accountId));
        if (accounts.size > 1) throw Error('One plan belongs to one account.');
        if (expectedAccount !== undefined && (accounts.size !== 1 || !accounts.has(expectedAccount))) throw Error('The saved account changed. Review the plan again.');
        if (validateSavedFiles) for (const { file } of valid) {
          const row = await t.get('files', [file.accountId, file.fileKey]);
          if (!row) throw Error('A selected file changed. Review a new plan.');
          const { observedAt: nowObserved, ...current } = normalizeFile(row);
          const { observedAt: plannedObserved, ...planned } = file;
          if (JSON.stringify(current) !== JSON.stringify(planned)) throw Error('A selected file changed. Review a new plan.');
        }
        let session = sessionId ? await t.get('sessions', sessionId) : null;
        if (session && (session.status !== 'active' || !accounts.has(session.accountId))) session = null;
        const seen = new Set();
        for (const { file, target, newCopy: entryCopy } of valid) {
          // A plan may ask for a new copy of particular files (a repair) rather than all of them.
          const copy = entryCopy ?? newCopy;
          const k = file.accountId + '\u0000' + file.fileKey;
          if (seen.has(k)) { skipped.push({ fileKey: file.fileKey, reason: 'duplicate' }); continue; }
          seen.add(k);
          const open = (await t.query('queue', { index: 'file', prefix: [file.accountId, file.fileKey] })).filter(it => !TERMINAL.has(it.state));
          if (open.length) { skipped.push({ fileKey: file.fileKey, reason: 'already-queued' }); continue; }
          const previous = await t.get('history', [file.accountId, file.fileKey]);
          if (previous && previous.signature === signature(file) && !redownload && !copy) { skipped.push({ fileKey: file.fileKey, reason: 'completed-before' }); continue; }
          if (!session) { session = { id: uuid(), accountId: file.accountId, createdAt: stamp(), status: 'active', held: null, label: label ? cleanText(label, 80) : null, planned: 0, initiations: 0,
            ...(startNewPlan && m.paused ? { startWhilePaused: true } : {}) }; }
          const at = stamp(), item = {
            id: uuid(), seq: ++m.seq, accountId: file.accountId, sessionId: session.id, fileKey: file.fileKey, file, target, state: 'queued',
            kind: copy && previous ? 'new-copy' : previous ? 'redownload' : 'initial',
            signings: 0, initiations: 0, resumes: 0, holds: 0, claim: 0, downloadId: null, attemptId: null, resumeId: null,
            nextAttemptAt: null, error: null, createdAt: at, updatedAt: at, completedAt: null, bytes: null
          };
          await t.put('queue', item); added.push(item.id); session.planned++;
        }
        if (session && added.length) await t.put('sessions', session);
        if (added.length) for (const f of folders) {
          const saved = await t.get('folders', [f.accountId, f.policyKey, f.purchaseId]);
          if (saved && (saved.folder !== f.folder || saved.category && f.category && saved.category.join('/') !== f.category.join('/'))) throw Error('The download folders changed. Review the plan again.');
          if (!saved || !saved.category && f.category) await t.put('folders', { accountId: f.accountId, policyKey: f.policyKey, purchaseId: f.purchaseId, folder: f.folder, folderKey: P.pathKey(f.folder), ...(typeof f.year === 'string' && /^(?:\d{4}|Undated)$/u.test(f.year) ? { year: f.year } : {}), ...(f.category ? { category: f.category } : {}), assignedAt: saved?.assignedAt ?? stamp() });
        }
        if (added.length) await t.put('control', m);
        return { added: added.length, skipped, sessionId: added.length ? session.id : null };
      }, validateSavedFiles ? [...Q, 'folders', 'files'] : [...Q, 'folders']);
      pump(); return r;
    }

    // ---------------------------------------------------------------- pump
    // Claims work in one transaction, then acquires URLs outside it, so a slow provider never blocks
    // events. Re-entrant calls while a pump runs are folded into one follow-up pump.
    function pump() {
      if (pumping) { pumpAgain = true; return pumping; }
      pumping = (async () => {
        try {
          do { pumpAgain = false; await pumpOnce(); } while (pumpAgain);
        } catch (error) {
          // A storage or browser failure ends this pump; the next event or alarm tries again.
          lastError = redact(error?.message ?? error);
        } finally { pumping = null; }
      })();
      return pumping;
    }
    async function pumpOnce() {
      if (!api) return;
      if (!reconciled) { reconciled = true; await reconcile(); }
      else await sweep();
      const active = await account().catch(() => null), t0 = now();
      const claimed = await tx(async t => {
        const m = await control(t, 'queue', QUEUE_DEFAULT), b = await control(t, 'breaker', { tripped: null, events: [] });
        // Sessions of another account are held when the active account changes: switching back
        // does not silently release them.
        const sessions = await t.query('sessions', {});
        if (active) for (const s of sessions) if (s.status === 'active' && s.accountId !== active) { s.status = 'held'; s.held = { reason: 'account-changed', at: stamp() }; await t.put('sessions', s); }
        if (m.blocked || m.cooldownUntil > t0 || !active || b.tripped) return [];
        const live = new Set(sessions.filter(s => s.accountId === active && runnableSession(s, m.paused)).map(s => s.id));
        if (!live.size) return [];
        let running = 0;
        for (const s of ACTIVE) running += (await inState(t, active, s, 50)).length;
        const slots = Math.max(0, config.concurrency - running);
        if (!slots) return [];
        const due = it => live.has(it.sessionId) && (it.state === 'queued' || it.state === 'retry-wait' && it.nextAttemptAt <= t0);
        const queued = await inState(t, active, 'queued', 100), retries = await inState(t, active, 'retry-wait', 200);
        let candidates = [...queued, ...retries].filter(due);
        if (candidates.length < slots && (queued.length === 100 || retries.length === 200)) {
          candidates = [];
          for (const id of live) for (const row of await t.query('queue', { index: 'session', prefix: [id] })) if (due(row)) candidates.push(row);
        }
        const ready = candidates.sort((a, b) => a.seq - b.seq).slice(0, slots);
        const out = [];
        for (const it of ready) {
          if (it.state === 'retry-wait' && it.resumeId !== null && t0 - Date.parse(it.updatedAt) < config.resumeWindowMs && it.resumes < config.maxResumes) { out.push({ resume: it }); continue; }
          if (it.signings >= config.maxAttempts) { move(it, 'failed', { error: it.error ?? 'link-request-limit' }); await t.put('queue', it); continue; }
          move(it, 'signing', { claim: it.claim + 1, signings: it.signings + 1, nextAttemptAt: null });
          await t.put('queue', it);
          out.push({ id: it.id, claim: it.claim, snapshot: JSON.parse(JSON.stringify(it)) });
        }
        return out;
      });
      try { schedule(); } catch {}
      for (const c of claimed) {
        if (c.resume) await resumeTransfer(c.resume);
        else acquire(c);
      }
    }
    async function nextWake() {
      if (!api) return null;
      const active = await account().catch(() => null), at = now();
      return db.tx(['queue', 'sessions', 'control'], 'readonly', async t => {
        const sessions = await t.query('sessions', {});
        const accounts = new Set(sessions.filter(s => s.status !== 'closed').map(s => s.accountId));
        for (const id of accounts) for (const state of ACTIVE) {
          if (await t.count('queue', { index: 'state', prefix: [id, state] })) return at;
        }
        const m = await control(t, 'queue', QUEUE_DEFAULT), b = await control(t, 'breaker', { tripped: null, events: [] });
        const live = new Set(sessions.filter(s => s.accountId === active && runnableSession(s, m.paused)).map(s => s.id));
        if (!live.size || m.blocked && m.blocked.reason !== 'library-sync' || b.tripped) return null;
        let wake = Infinity;
        for (const state of ['queued', 'retry-wait']) for (const row of await inState(t, active, state, Infinity)) {
          if (live.has(row.sessionId)) wake = Math.min(wake, Math.max(row.nextAttemptAt ?? at, m.cooldownUntil));
        }
        return Number.isFinite(wake) ? wake : null;
      });
    }
    async function discard(id) { try { await api?.cancel(id); } catch {} }
    async function resumeTransfer(it) {
      // A network or shutdown interruption the browser can resume: the same transfer continues, so
      // no new initiation is counted.
      let ok = false;
      try { await api.resume(it.resumeId); ok = true; } catch {}
      await tx(async t => {
        const cur = await t.get('queue', it.id);
        if (!cur || cur.state !== 'retry-wait' || cur.resumeId !== it.resumeId) return;
        if (ok) move(cur, 'downloading', { downloadId: cur.resumeId, resumeId: null, resumes: cur.resumes + 1, error: null });
        else { cur.resumeId = null; cur.nextAttemptAt = now(); }
        await t.put('queue', cur);
      });
      if (!ok) await discard(it.resumeId);
      pump();
    }
    // A failure anywhere in one acquisition (storage included) returns the entry to the queue when
    // storage allows; nothing was started, and the link request stays counted.
    async function acquire(claimed) {
      try { await acquireOnce(claimed); }
      catch (error) {
        lastError = redact(error?.message ?? error);
        await tx(async t => { const it = await t.get('queue', claimed.id); if (it?.state === 'signing' && it.claim === claimed.claim) { move(it, 'queued', { error: 'storage-error' }); await t.put('queue', it); } }).catch(() => {});
      }
      pump();
    }
    async function acquireOnce({ id, claim, snapshot }) {
      let result;
      try { result = await provider.acquire(snapshot); } catch { result = { ok: false, code: 'transient' }; }
      if (!object(result)) result = { ok: false, code: 'transient' };
      let url = null;
      if (result.ok) { try { url = new URL(result.url); } catch { url = null; } }
      const stillActive = await account().catch(() => null);
      // Intent is recorded before the browser is asked, in the attempt journal, so a restart in
      // between is reconciled from evidence rather than by starting a second transfer.
      const start = await tx(async t => {
        const it = await t.get('queue', id);
        if (!it || it.state !== 'signing' || it.claim !== claim) return null; // cancelled or superseded meanwhile
        const session = await t.get('sessions', it.sessionId), m = await control(t, 'queue', QUEUE_DEFAULT);
        if (stillActive !== it.accountId || !runnableSession(session, m.paused) || result.ok && (m.blocked || m.cooldownUntil > now())) {
          // A link that was provided but cannot be used now (the account changed, the work was paused,
          // or another file's provider-wide hold or cooldown began meanwhile) is not this file's
          // failure: its link request is not counted against the file's attempts. A provider-wide hold
          // counts toward the file's hold limit instead, so repeated holds stay bounded.
          const held = result.ok && stillActive === it.accountId && runnableSession(session, m.paused);
          if (held && it.holds + 1 > config.maxHolds) move(it, 'failed', { error: m.blocked?.reason ?? 'rate-limited' });
          else move(it, 'queued', { error: null, ...(result.ok ? { signings: Math.max(0, it.signings - 1) } : {}), ...(held ? { holds: it.holds + 1 } : {}) });
          await t.put('queue', it);
          return null;
        }
        if (!result.ok) { await failAcquire(t, it, result); return null; }
        if (!url || url.username || url.password || !provider.allowUrl(url)) { move(it, 'unresolved', { error: 'unexpected-download-host' }); await t.put('queue', it); return null; }
        if (!api) { move(it, 'queued', { error: 'downloads-permission-missing' }); await t.put('queue', it); return null; }
        const b = await control(t, 'breaker', { tripped: null, events: [] });
        if (b.tripped) { move(it, 'queued', { error: 'safety-stop' }); await t.put('queue', it); return null; }
        if (it.initiations >= config.maxInitiations) { move(it, 'failed', { error: 'transfer-limit' }); await t.put('queue', it); return null; }
        // Plan enforcement: a session never initiates far more transfers than it planned files.
        const allowance = session.planned + Math.max(config.breakerMinMargin, Math.ceil(session.planned * config.breakerPlanMargin));
        if (session.initiations >= allowance) { await tripBreaker(t, 'plan-exceeded', `${session.initiations} transfers for ${session.planned} planned files`); move(it, 'queued', { error: 'safety-stop' }); await t.put('queue', it); return null; }
        const number = it.initiations + 1, kind = number > 1 ? 'replacement' : it.kind;
        const attempt = { id: uuid(), itemId: it.id, number, kind, accountId: it.accountId, fileKey: it.fileKey, sessionId: it.sessionId, requestedAt: stamp(), intendedPath: it.target, urlDigest: urlDigest(url.href), downloadId: null, outcome: 'requested', actualName: null, bytes: null, finishedAt: null, error: null };
        await t.put('attempts', attempt);
        if (number > 1) await anomaly(t, 'replacement');
        session.initiations++; await t.put('sessions', session);
        move(it, 'starting', { initiations: number, attemptId: attempt.id, startedAt: attempt.requestedAt, downloadId: null });
        await t.put('queue', it);
        return { it, attempt };
      });
      if (start) {
        let downloadId = null, error = null;
        try { downloadId = await api.download({ url: url.href, filename: start.it.target, conflictAction: 'uniquify', saveAs: false }); } catch (e) { error = e; }
        await tx(async t => {
          const it = await t.get('queue', id), attempt = await t.get('attempts', start.attempt.id);
          if (error) { attempt.outcome = 'rejected'; attempt.error = redact(error?.message ?? error); attempt.finishedAt = stamp(); await t.put('attempts', attempt); }
          else { attempt.downloadId = downloadId; attempt.outcome = 'started'; await t.put('attempts', attempt); }
          if (!it || it.attemptId !== attempt.id || it.state !== 'starting') {
            // Cancelled while the browser was starting it: stop the transfer that did start.
            if (!error) await t.put('control', { key: 'discard:' + downloadId, downloadId, at: stamp() });
            return;
          }
          if (error) move(it, 'failed', { error: 'browser-rejected: ' + (error?.message ?? error) });
          else move(it, 'downloading', { downloadId, error: null });
          await t.put('queue', it);
        });
        if (!error) await discardOrphans();
      }
    }
    async function discardOrphans() {
      const orphans = await db.tx(['control'], 'readonly', t => t.query('control', { range: { lower: 'discard:', upper: 'discard;' } }));
      for (const o of orphans) { await discard(o.downloadId); await tx(t => t.delete('control', o.key), ['control']); }
    }
    async function failAcquire(t, it, result) {
      const code = typeof result.code === 'string' ? result.code : 'transient', m = await control(t, 'queue', QUEUE_DEFAULT);
      // A provider-wide condition holds the queue; it is not the file's fault, but each file still
      // has a limit on how often it can be held.
      const hold = async (to, patch, metaPatch) => {
        if (it.holds + 1 > config.maxHolds) move(it, 'failed', { error: code });
        else move(it, to, { ...patch, holds: it.holds + 1, signings: Math.max(0, it.signings - 1) });
        await t.put('queue', it); await t.put('control', { ...m, ...metaPatch });
      };
      if (code === 'signin' || code === 'account' || code === 'account-unavailable') return hold('needs-signin', { error: code }, { blocked: { reason: code, accountId: it.accountId, at: stamp() } });
      if (['provider-unavailable', 'incompatible', 'download-action-unavailable', 'library-sync', 'validation-disarmed'].includes(code)) return hold('queued', { error: code }, { blocked: { reason: code, accountId: it.accountId, at: stamp() } });
      if (code === 'rate-limited') { const wait = Math.max(config.cooldownMs, int(result.retryAfterMs) ?? 0); return hold('retry-wait', { error: code, nextAttemptAt: now() + wait }, { cooldownUntil: now() + wait }); }
      if (code === 'transient') return retryOrFail(t, it, code);
      move(it, 'unresolved', { error: code }); await t.put('queue', it);
    }
    async function retryOrFail(t, it, code, patch = {}) {
      if (it.signings >= config.maxAttempts) move(it, 'failed', { error: code, ...patch });
      else move(it, 'retry-wait', { error: code, nextAttemptAt: now() + config.backoffMs[Math.min(Math.max(it.signings, 1), config.backoffMs.length) - 1], ...patch });
      await t.put('queue', it);
    }

    // ---------------------------------------------------------------- browser evidence
    // Whether browser download d is the transfer attempt a started: started by this extension (when
    // the browser reports it), and, when both are known, for the same URL (by digest). The saved
    // file name is not evidence either way: browsers may change it. Records from before URL digests
    // were kept fall back to the planned folder and name stem.
    function ours(it, a, d) {
      if (!d) return false;
      // Chrome and Firefox report the starting extension for extension downloads; a download
      // without it was started by the user.
      if (extensionId && d.byExtensionId !== extensionId) return false;
      if (a?.urlDigest && typeof d.url === 'string' && d.url) return urlDigest(d.url) === a.urlDigest;
      return nameMatches(it.target, d);
    }
    function nameMatches(target, d) {
      const f = String(d.filename ?? '').replace(/\\/gu, '/');
      if (!f) return false;
      const name = target.split('/').at(-1), dot = name.lastIndexOf('.'), stem = dot > 0 ? name.slice(0, dot) : name;
      const pattern = new RegExp('^' + stem.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + '(?: ?\\(\\d+\\))?(?:\\.[^./]+)?$', 'u');
      const dirs = target.split('/').slice(0, -1).join('/').toLowerCase();
      return pattern.test(f.split('/').at(-1) ?? '') && f.toLowerCase().includes('/' + dirs + '/');
    }
    // Browser downloads that may be attempt a's transfer when its ID was never recorded or no longer
    // matches: this extension's downloads started since the attempt was requested, not tracked by
    // any other entry. Exact: the URL digest matches. Otherwise only name-based candidates remain.
    async function candidatesFor(it, a) {
      const after = new Date(Date.parse(a?.requestedAt ?? it.startedAt ?? it.updatedAt) - 5000).toISOString();
      const list = await api.search({ startedAfter: after, limit: 500 }).catch(() => []);
      const mine = list.filter(d => !extensionId || d.byExtensionId === extensionId);
      const exact = a?.urlDigest ? mine.filter(d => typeof d.url === 'string' && urlDigest(d.url) === a.urlDigest) : [];
      const named = mine.filter(d => !exact.includes(d) && nameMatches(it.target, d));
      return { exact, named };
    }

    async function complete(t, it, d, evidence = 'browser-reported-complete') {
      const a = it.attemptId ? await t.get('attempts', it.attemptId) : null, actual = baseName(d?.filename), intended = it.target.split('/').at(-1);
      // The transfer byte count can differ from the saved size after decompression.
      const savedSize = int(d?.fileSize), expectedSize = int(it.file.expectedSize);
      const bytes = savedSize ?? int(d?.bytesReceived);
      if (evidence === 'browser-reported-complete' && expectedSize !== null && savedSize !== null && savedSize !== expectedSize) {
        if (a) {
          Object.assign(a, { outcome: 'size-mismatch', actualName: actual, bytes, finishedAt: stamp(), downloadId: a.downloadId ?? d?.id ?? null });
          await t.put('attempts', a);
        }
        review(it, 'size-mismatch');
        Object.assign(it, { actualName: actual, bytes, nameDiffers: actual !== null && actual !== intended });
        await t.put('queue', it);
        return;
      }
      const record = {
        accountId: it.accountId, fileKey: it.fileKey, provider: provider.id, purchaseId: it.file.purchaseId, itemId: it.file.itemId,
        purchaseTitle: it.file.purchaseTitle, itemTitle: it.file.itemTitle, contentType: it.file.contentType, format: it.file.format, intendedPath: it.target, intendedName: intended, actualName: actual,
        // The browser may change a name (a " (n)" suffix, or an extension from the server's own file
        // name). The difference is recorded and shown; it never causes another transfer.
        nameDiffers: actual !== null && actual !== intended, completedAt: stamp(), bytes, expectedSize: it.file.expectedSize, signature: signature(it.file),
        // What is known, and how: the browser reported completion (or a person confirmed the file).
        // Size agreement is a weak check, never checksum verification, and says nothing about the
        // file's later existence.
        evidence, sizeCheck: expectedSize === null || savedSize === null ? 'unknown' : savedSize === expectedSize ? 'matches-expected' : 'differs-from-expected',
        checksumVerified: false, attemptId: it.attemptId, sessionId: it.sessionId, downloads: ((await t.get('history', [it.accountId, it.fileKey]))?.downloads ?? 0) + 1
      };
      await t.put('history', record);
      if (a) { Object.assign(a, { outcome: evidence === 'browser-reported-complete' ? 'completed' : 'confirmed', actualName: actual, bytes, finishedAt: stamp(), downloadId: a.downloadId ?? d?.id ?? null }); await t.put('attempts', a); }
      move(it, 'completed', { completedAt: record.completedAt, bytes, error: null, review: null, actualName: actual, nameDiffers: record.nameDiffers });
      await t.put('queue', it);
    }
    async function interrupted(t, it, d, reason) {
      const code = String(reason ?? d?.error ?? 'FAILED'), a = it.attemptId ? await t.get('attempts', it.attemptId) : null;
      if (a) { a.outcome = 'interrupted'; a.error = code; a.finishedAt = stamp(); await t.put('attempts', a); }
      if (INTERRUPT.user.has(code)) { if (it.state !== 'cancelled') { move(it, 'cancelled', { error: 'cancelled-in-browser' }); await t.put('queue', it); } return null; }
      if (INTERRUPT.space.has(code)) { move(it, 'failed', { error: code }); await t.put('queue', it); const m = await control(t, 'queue', QUEUE_DEFAULT); await t.put('control', { ...m, blocked: { reason: 'disk-full', accountId: it.accountId, at: stamp() } }); return null; }
      if (INTERRUPT.fatal.has(code)) { move(it, 'failed', { error: code }); await t.put('queue', it); return null; }
      const resumable = !INTERRUPT.resign.has(code) && d?.canResume === true && it.resumes < config.maxResumes;
      const id = it.downloadId;
      // A replacement transfer needs a new link and counts against the file's transfer limit.
      if (!resumable && it.initiations >= config.maxInitiations) move(it, 'failed', { error: code });
      else move(it, 'retry-wait', { error: code, resumeId: resumable ? id : null, nextAttemptAt: now() + (resumable ? 0 : config.backoffMs[0]) });
      await t.put('queue', it);
      return resumable ? null : id;
    }
    function review(it, reason) { move(it, 'review', { error: reason, review: { reason, at: stamp() } }); }
    const downloadedForReview = it => it.state === 'review' && it.review?.reason === 'size-mismatch';

    // Browser download events. Only downloads this engine tracks are considered.
    async function changed(delta) {
      if (!api || !Number.isInteger(delta?.id)) return;
      const tracked = await db.tx(['queue'], 'readonly', t => t.query('queue', { index: 'download', range: { lower: delta.id, upper: delta.id } }));
      if (!tracked.length) return;
      const [d] = await api.search({ id: delta.id }).catch(() => []);
      let toDiscard = null, recheck = null;
      await tx(async t => {
        const it = (await t.query('queue', { index: 'download', range: { lower: delta.id, upper: delta.id } }))[0];
        if (!it) return;
        const a = it.attemptId ? await t.get('attempts', it.attemptId) : null;
        // The ID now names a download this item did not start (Firefox may renumber after a restart).
        if (d && !ours(it, a, d)) { recheck = it.id; return; }
        const state = delta.state?.current, paused = delta.paused?.current;
        if (state === 'complete') return complete(t, it, d);
        if (state === 'interrupted') {
          // Firefox reports a paused download as interrupted (USER_CANCELED) with paused set.
          if (d?.paused === true || paused === true) { if (it.state === 'downloading') { move(it, 'paused', { error: null }); await t.put('queue', it); } return; }
          toDiscard = await interrupted(t, it, d, delta.error?.current); return;
        }
        if (paused === true && it.state === 'downloading') { move(it, 'paused', { error: null }); await t.put('queue', it); }
        else if ((paused === false || state === 'in_progress') && it.state === 'paused') { move(it, 'downloading'); await t.put('queue', it); }
      });
      if (toDiscard !== null) await discard(toDiscard);
      if (recheck) await relocate(recheck);
      pump();
    }
    // A tracked transfer whose ID is gone or names another download: find it again by its URL digest.
    // Exactly one match is followed; anything else is held for review, never restarted.
    async function relocate(id) {
      const snap = await db.tx(['queue', 'attempts'], 'readonly', async t => { const it = await t.get('queue', id); return it ? { it, a: it.attemptId ? await t.get('attempts', it.attemptId) : null } : null; });
      if (!snap) return;
      const { exact } = await candidatesFor(snap.it, snap.a);
      const others = await db.tx(['queue'], 'readonly', async t => { const out = new Set(); for (const d of exact) if ((await t.query('queue', { index: 'download', range: { lower: d.id, upper: d.id } })).some(o => o.id !== id)) out.add(d.id); return out; });
      const free = exact.filter(d => !others.has(d.id));
      await tx(async t => {
        const it = await t.get('queue', id);
        if (!it || it.attemptId !== snap.it.attemptId || !(ACTIVE.has(it.state) || it.state === 'paused')) return;
        if (free.length === 1) {
          const a = await t.get('attempts', it.attemptId); a.downloadId = free[0].id; await t.put('attempts', a);
          it.downloadId = free[0].id; await t.put('queue', it);
          await applyBrowserState(t, it, free[0]);
          return;
        }
        await anomaly(t, 'lost');
        review(it, free.length > 1 ? 'ambiguous-transfer' : 'transfer-not-found'); await t.put('queue', it);
      });
    }
    async function applyBrowserState(t, it, d) {
      if (d.state === 'complete') { await complete(t, it, d); return null; }
      if (d.state === 'interrupted' && !d.paused) return interrupted(t, it, d, d.error);
      if (d.paused && it.state === 'downloading') { move(it, 'paused'); await t.put('queue', it); }
      else if (!d.paused && it.state === 'paused') { move(it, 'downloading'); await t.put('queue', it); }
      return null;
    }

    // ---------------------------------------------------------------- recovery
    // After a background or browser restart, an extension reload or a regained permission: bring
    // every unfinished entry into agreement with the browser's download list, from evidence.
    async function reconcile() {
      if (!api) return;
      const accounts = await db.tx(['sessions'], 'readonly', async t => [...new Set((await t.query('sessions', {})).map(s => s.accountId))]);
      for (const accountId of accounts) {
        // An interrupted link request never reached the browser: queue it again (it was counted).
        for (const it of await db.tx(['queue'], 'readonly', t => inState(t, accountId, 'signing', 500))) {
          await tx(async t => { const cur = await t.get('queue', it.id); if (cur?.state === 'signing') { move(cur, 'queued', { error: 'restarted' }); await t.put('queue', cur); } });
        }
        // Interrupted between recording the intent and saving the browser's ID: the crash window.
        for (const it of await db.tx(['queue'], 'readonly', t => inState(t, accountId, 'starting', 500))) await recoverStart(it);
        for (const state of ['downloading', 'paused']) {
          for (const it of await db.tx(['queue'], 'readonly', t => inState(t, accountId, state, 2000))) {
            // A file paused before any native start has nothing in browser history to reconcile.
            if (state === 'paused' && it.downloadId == null) continue;
            await check(it);
          }
        }
      }
    }
    async function recoverStart(it) {
      const a = it.attemptId ? await db.tx(['attempts'], 'readonly', t => t.get('attempts', it.attemptId)) : null;
      if (a?.downloadId !== null && a?.downloadId !== undefined) {
        const [d] = await api.search({ id: a.downloadId }).catch(() => []);
        await tx(async t => { const cur = await t.get('queue', it.id); if (cur?.state !== 'starting') return; if (d && ours(cur, a, d)) { cur.downloadId = d.id; move(cur, 'downloading'); await t.put('queue', cur); await applyBrowserState(t, cur, d); } else { await anomaly(t, 'lost'); review(cur, 'transfer-not-found'); await t.put('queue', cur); } });
        return;
      }
      const { exact, named } = await candidatesFor(it, a);
      const tracked = await db.tx(['queue'], 'readonly', async t => { const out = new Set(); for (const d of [...exact, ...named]) if ((await t.query('queue', { index: 'download', range: { lower: d.id, upper: d.id } })).length) out.add(d.id); return out; });
      const free = exact.filter(d => !tracked.has(d.id)), loose = named.filter(d => !tracked.has(d.id));
      await tx(async t => {
        const cur = await t.get('queue', it.id);
        if (!cur || cur.state !== 'starting' || cur.attemptId !== it.attemptId) return;
        const attempt = cur.attemptId ? await t.get('attempts', cur.attemptId) : null;
        if (free.length === 1) {
          if (attempt) { attempt.downloadId = free[0].id; attempt.outcome = 'adopted'; await t.put('attempts', attempt); }
          cur.downloadId = free[0].id; move(cur, 'downloading'); await t.put('queue', cur); await applyBrowserState(t, cur, free[0]); return;
        }
        if (free.length > 1 || loose.length) { await anomaly(t, 'lost'); review(cur, 'ambiguous-start'); await t.put('queue', cur); return; }
        // Nothing in the browser's list could be this transfer: it never started. The initiation
        // stays counted.
        if (attempt) { attempt.outcome = 'not-started'; attempt.finishedAt = stamp(); await t.put('attempts', attempt); }
        if (cur.initiations >= config.maxInitiations) move(cur, 'failed', { error: 'transfer-limit' }); else move(cur, 'queued', { error: 'restarted' });
        await t.put('queue', cur);
      });
    }
    // One tracked transfer against the browser's current record of it.
    async function check(it) {
      const a = it.attemptId ? await db.tx(['attempts'], 'readonly', t => t.get('attempts', it.attemptId)) : null;
      const [d] = Number.isInteger(it.downloadId) ? await api.search({ id: it.downloadId }).catch(() => []) : [];
      if (!d || !ours(it, a, d)) return relocate(it.id);
      let toDiscard = null;
      await tx(async t => { const cur = await t.get('queue', it.id); if (cur && cur.downloadId === it.downloadId && (cur.state === 'downloading' || cur.state === 'paused')) toDiscard = await applyBrowserState(t, cur, d); });
      if (toDiscard !== null) await discard(toDiscard);
    }
    // Cheap check of the running transfers on every pump, so a missed browser event (a dropped
    // listener, a stopped background) never leaves an entry waiting forever.
    async function sweep() {
      const active = await account().catch(() => null);
      if (!active) return;
      for (const it of await db.tx(['queue'], 'readonly', t => inState(t, active, 'downloading', 20))) await check(it);
    }

    // ---------------------------------------------------------------- commands
    async function command(op, ids = [], options = {}) {
      const toCancel = [], toPause = [], toResume = [];
      // Read before the transaction: an IndexedDB transaction may only await its own requests.
      const active = await account().catch(() => null);
      if (options.expectedAccount !== undefined && options.expectedAccount !== active) throw Error('The saved account changed. Review the download list again.');
      const r = await tx(async t => {
        const m = await control(t, 'queue', QUEUE_DEFAULT); let changedCount = 0;
        if (op === 'pause-all' || op === 'resume-all') {
          await t.put('control', { ...m, paused: op === 'pause-all' });
          if (op === 'pause-all') for (const s of await t.query('sessions', {})) {
            if (s.startWhilePaused) await t.put('sessions', { ...s, startWhilePaused: false });
          }
          if (op === 'pause-all' && options.holdWaiting && active) {
            for (const s of await t.query('sessions', { index: 'account', prefix: [active] })) {
              if (s.status !== 'active') continue;
              // A group whose files have all finished has nothing to hold.
              if (!(await t.query('queue', { index: 'session', prefix: [s.id] })).some(it => OPEN.includes(it.state))) continue;
              await t.put('sessions', { ...s, status: 'held', held: { reason: 'permission-revoked', at: stamp() } });
            }
          } else if (op === 'pause-all') {
            if (active) for (const it of await inState(t, active, 'downloading', 2000)) { toPause.push(it.downloadId); move(it, 'paused'); await t.put('queue', it); changedCount++; }
          }
        }
        if (op === 'reset-safety-stop') { const b = await control(t, 'breaker', { tripped: null, events: [] }); await t.put('control', { ...b, tripped: null, events: [] }); changedCount++; }
        if (op === 'clear-finished') {
          if (active) for (const s of ['completed', 'cancelled']) for (const it of await inState(t, active, s, 5000)) { await t.delete('queue', it.id); changedCount++; }
        }
        for (const it of await byIds(t, ids.slice(0, 50000))) {
          if (it.accountId !== active) continue;
          if (op === 'pause') {
            if (it.state === 'downloading') { toPause.push(it.downloadId); move(it, 'paused'); }
            else if (['queued', 'retry-wait'].includes(it.state)) move(it, 'paused');
            else continue;
          } else if (op === 'resume') {
            if (it.state !== 'paused') continue;
            if (it.downloadId !== null) { toResume.push(it.id); continue; }
            move(it, 'queued');
          } else if (op === 'cancel') {
            if (TERMINAL.has(it.state)) continue;
            if (it.downloadId !== null) toCancel.push(it.downloadId);
            if (it.resumeId !== null) toCancel.push(it.resumeId);
            move(it, 'cancelled', { resumeId: null, error: null });
          } else if (op === 'retry') {
            // An explicit decision: the file gets a fresh set of attempts.
            if (!['failed', 'unresolved', 'cancelled', 'needs-signin'].includes(it.state)) continue;
            move(it, 'queued', { signings: 0, initiations: 0, resumes: 0, holds: 0, error: null, resumeId: null, nextAttemptAt: null, kind: 'retry' });
          } else if (op === 'review-download-again') {
            // A person decided another transfer is wanted although the last one's outcome is unknown.
            if (it.state !== 'review') continue;
            move(it, 'queued', { signings: 0, initiations: 0, holds: 0, error: null, review: null, kind: 'new-copy' });
          } else if (op === 'review-mark-complete') {
            if (it.state !== 'review') continue;
            const checkedFile = it.review?.reason === 'size-mismatch' ? { filename: it.actualName, fileSize: it.bytes } : null;
            await complete(t, it, checkedFile, 'user-confirmed'); changedCount++; continue;
          } else continue;
          await t.put('queue', it); changedCount++;
        }
        return { changed: changedCount };
      });
      for (const id of toPause) { try { await api?.pause(id); } catch {} }
      for (const id of toCancel) await discard(id);
      for (const id of toResume) {
        const it = await db.tx(['queue'], 'readonly', t => t.get('queue', id));
        let ok = false; try { await api?.resume(it.downloadId); ok = true; } catch {}
        if (!ok) await discard(it.downloadId);
        await tx(async t => { const cur = await t.get('queue', id); if (cur?.state !== 'paused') return; if (ok) move(cur, 'downloading'); else move(cur, 'queued'); await t.put('queue', cur); });
        r.changed++;
      }
      pump(); return r;
    }
    // Pending work, by session, for review: what is waiting, and whether it may run.
    async function sessions(accountId) {
      return db.tx(['sessions', 'queue'], 'readonly', async t => {
        const out = [];
        for (const s of await t.query('sessions', { index: 'account', prefix: [accountId] })) {
          const items = await t.query('queue', { index: 'session', prefix: [s.id] }), counts = {};
          for (const it of items) counts[it.state] = (counts[it.state] ?? 0) + 1;
          const open = items.filter(it => !TERMINAL.has(it.state)).length;
          const sum = (rows, field) => rows.reduce((total, row) => total + (field(row) ?? 0), 0);
          const completed = items.filter(it => it.state === 'completed'), downloaded = items.filter(downloadedForReview);
          const pending = items.filter(it => !TERMINAL.has(it.state) && !downloadedForReview(it));
          const purchases = new Set(items.map(it => it.file.purchaseId));
          out.push({ id: s.id, createdAt: s.createdAt, status: s.status, held: s.held, startWhilePaused: s.startWhilePaused === true, label: s.label, planned: s.planned, initiations: s.initiations, open, counts,
            purchaseTitle: purchases.size === 1 ? items[0].file.purchaseTitle : null, downloadedForReview: downloaded.length,
            bytesComplete: sum(completed, it => it.bytes), bytesRemaining: sum(pending, it => it.file.expectedSize), unknownRemaining: pending.filter(it => it.file.expectedSize === null).length });
        }
        return out;
      });
    }
    // release: a held session may run again. hold: stop starting its files. cancel: cancel its open files.
    async function sessionCommand(op, sessionId, expectedAccount) {
      const toCancel = [];
      const active = await account();
      if (!active || expectedAccount !== undefined && active !== expectedAccount) throw Error('The saved account changed. Review the download list again.');
      const r = await tx(async t => {
        const s = await t.get('sessions', sessionId);
        if (!s) return { changed: 0 };
        if (s.accountId !== active) throw Error('This download group belongs to another saved account.');
        if (op === 'release') { s.status = 'active'; s.held = null; }
        else if (op === 'hold') { s.status = 'held'; s.held = { reason: 'held-by-request', at: stamp() }; }
        else if (op === 'cancel') {
          let n = 0;
          for (const it of await t.query('queue', { index: 'session', prefix: [sessionId] })) {
            if (TERMINAL.has(it.state)) continue;
            if (it.downloadId !== null) toCancel.push(it.downloadId);
            if (it.resumeId !== null) toCancel.push(it.resumeId);
            move(it, 'cancelled', { resumeId: null, error: null }); await t.put('queue', it); n++;
          }
          s.status = 'closed';
          await t.put('sessions', s); return { changed: n };
        } else throw Error('Unknown session command.');
        await t.put('sessions', s); return { changed: 1 };
      });
      for (const id of toCancel) await discard(id);
      pump(); return r;
    }
    // Lets queued work continue once its blocking condition clears (for example a provider tab opened).
    async function unblock(reasons) {
      await tx(async t => { const m = await control(t, 'queue', QUEUE_DEFAULT); if (m.blocked && reasons.includes(m.blocked.reason)) await t.put('control', { ...m, blocked: null }); }, ['control']);
      return pump();
    }
    async function retryBlock(reason, expectedAccount) {
      if (!RETRYABLE_BLOCK.has(reason) || !expectedAccount || await account() !== expectedAccount) return false;
      const cleared = await tx(async t => {
        const m = await control(t, 'queue', QUEUE_DEFAULT);
        if (m.blocked?.reason !== reason || m.blocked.accountId !== expectedAccount) return false;
        for (const row of await inState(t, expectedAccount, 'needs-signin', Infinity)) {
          if (row.error !== reason || (await t.get('sessions', row.sessionId))?.status !== 'active') continue;
          move(row, 'queued', { error: null });
          await t.put('queue', row);
        }
        await t.put('control', { ...m, blocked: null });
        return true;
      });
      if (cleared) pump();
      return cleared;
    }
    // The queue view: counts per state and a page of entries; never URLs, browser paths or provider references.
    async function status({ accountId = null, states = OPEN, sessionId = null, limit = 200, offset = 0 } = {}) {
      const active = accountId ?? await account().catch(() => null);
      const view = await db.tx(['queue', 'control', 'sessions'], 'readonly', async t => {
        const m = await control(t, 'queue', QUEUE_DEFAULT), b = await control(t, 'breaker', { tripped: null, events: [] }), counts = Object.fromEntries(STATES.map(s => [s, 0])), items = [];
        let skip = offset;
        if (active) for (const s of STATES) {
          counts[s] = await t.count('queue', { index: 'state', prefix: [active, s] });
          if (sessionId || !states.includes(s) || items.length >= limit) continue;
          if (skip >= counts[s]) { skip -= counts[s]; continue; }
          const rows = await inState(t, active, s, skip + limit - items.length);
          items.push(...rows.slice(skip));
          skip = 0;
        }
        let visibleCount = states.reduce((sum, s) => sum + counts[s], 0);
        if (active && sessionId) {
          const session = await t.get('sessions', sessionId);
          const rows = session?.accountId === active ? (await t.query('queue', { index: 'session', prefix: [sessionId] }))
            .filter(it => it.accountId === active && states.includes(it.state)) : [];
          visibleCount = rows.length;
          items.push(...rows.slice(offset, offset + limit));
        }
        const held = active ? (await t.query('sessions', { index: 'account', prefix: [active] })).filter(s => s.status === 'held').length : 0;
        return { m, b, counts, items, held, visibleCount };
      });
      const progress = new Map();
      if (api) for (const it of view.items.filter(it => ['downloading', 'paused'].includes(it.state) && it.downloadId !== null).slice(0, 20)) {
        const [d] = await api.search({ id: it.downloadId }).catch(() => []);
        if (d) progress.set(it.id, { received: int(d.bytesReceived), total: int(d.totalBytes) || int(d.fileSize) || it.file.expectedSize, paused: d.paused === true, canResume: d.canResume === true });
      }
      return {
        enabled: Boolean(api), paused: view.m.paused, blocked: view.m.blocked, cooldownUntil: view.m.cooldownUntil, safetyStop: view.b.tripped, heldSessions: view.held, activeAccount: active, counts: view.counts,
        visibleCount: view.visibleCount,
        items: view.items.sort((a, b) => a.seq - b.seq).map(it => ({ id: it.id, sessionId: it.sessionId, state: it.state, error: it.error, review: it.review ?? null, accountId: it.accountId, target: it.target,
          fileKey: it.fileKey, purchaseId: it.file.purchaseId, purchaseTitle: it.file.purchaseTitle, itemTitle: it.file.itemTitle, format: it.file.format, label: it.file.label,
          expectedSize: it.file.expectedSize, signings: it.signings, initiations: it.initiations, resumes: it.resumes, nextAttemptAt: it.nextAttemptAt, updatedAt: it.updatedAt,
          completedAt: it.completedAt, bytes: it.bytes, actualName: it.actualName ?? null, nameDiffers: it.nameDiffers ?? false, progress: progress.get(it.id) ?? null }))
      };
    }
    async function history(accountId, { limit = 500 } = {}) {
      return db.tx(['history'], 'readonly', t => t.query('history', { index: 'completed', prefix: [accountId], reverse: true, limit }));
    }
    // For many files, one scan of the account's records replaces a lookup per file.
    const MANY = 200;
    async function historyFor(accountId, fileKeys) {
      return db.tx(['history'], 'readonly', async t => {
        const out = new Map();
        if (fileKeys.length > MANY) { const want = new Set(fileKeys); for (const r of await t.query('history', { prefix: [accountId] })) if (want.has(r.fileKey)) out.set(r.fileKey, r); return out; }
        for (const k of fileKeys) { const r = await t.get('history', [accountId, k]); if (r) out.set(k, r); }
        return out;
      });
    }
    // File keys among fileKeys that have an open queue entry for the account.
    async function openFor(accountId, fileKeys) {
      return db.tx(['queue'], 'readonly', async t => {
        const out = new Set();
        if (fileKeys.length > MANY) { const want = new Set(fileKeys); for (const it of await t.query('queue', { index: 'file', prefix: [accountId] })) if (want.has(it.fileKey) && !TERMINAL.has(it.state)) out.add(it.fileKey); return out; }
        for (const k of fileKeys) if ((await t.query('queue', { index: 'file', prefix: [accountId, k] })).some(it => !TERMINAL.has(it.state))) out.add(k);
        return out;
      });
    }
    async function attempts(itemId) { return db.tx(['attempts'], 'readonly', t => t.query('attempts', { index: 'item', prefix: [itemId] })); }
    // Asks the browser whether completed files are still where it saved them. The answer is the
    // browser's current belief, not verification, and is not stored.
    async function presence(accountId, fileKeys) {
      const done = await historyFor(accountId, fileKeys.slice(0, 200)), result = {};
      for (const [key, r] of done) {
        const a = r.attemptId ? await db.tx(['attempts'], 'readonly', t => t.get('attempts', r.attemptId)) : null;
        if (!api || !a || !Number.isInteger(a.downloadId)) { result[key] = 'unknown'; continue; }
        const [d] = await api.search({ id: a.downloadId }).catch(() => []);
        result[key] = d && ours({ target: r.intendedPath ?? r.target }, a, d) ? d.exists !== false ? 'browser-reports-present' : 'browser-reports-missing' : 'unknown';
      }
      return result;
    }
    async function show(accountId, fileKey) {
      if (!api?.show || !accountId || await account() !== accountId) return false;
      const row = (await historyFor(accountId, [fileKey])).get(fileKey);
      const attempt = row?.attemptId ? await db.tx(['attempts'], 'readonly', t => t.get('attempts', row.attemptId)) : null;
      if (!Number.isInteger(attempt?.downloadId)) return false;
      const [native] = await api.search({ id: attempt.downloadId }).catch(() => []);
      if (!native || !ours({ target: row.intendedPath }, attempt, native) || native.exists === false || await account() !== accountId) return false;
      await api.show(native.id);
      return true;
    }
    return {
      enqueue, pump, changed, command, sessions, sessionCommand, status, unblock, retryBlock, presence, show, history, historyFor, attempts, openFor, nextWake,
      reconcile: async () => { reconciled = false; return pump(); },
      setDownloads(next) { api = next ?? null; reconciled = false; },
      get idle() { return !pumping; }, get lastError() { return lastError; }, config
    };
  }

  // Plain-language progress for the Activity view, from the engine status and the provider's latest
  // progress report. Only states the engine really holds are described; nothing is estimated.
  function clock(ms) { const s = Math.max(0, Math.round(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }
  function activitySummary(status, now = Date.now()) {
    const syncWait = Boolean(status?.syncBusy || status?.blocked?.reason === 'library-sync');
    if (!status || status.safetyStop || status.blocked && !syncWait) return null;
    const c = status.counts ?? {}, items = status.items ?? [];
    const p = status.providerProgress && now - status.providerProgress.at < 20000 ? status.providerProgress : null;
    if (c.signing) {
      const since = Math.min(...items.filter(i => i.state === 'signing').map(i => Date.parse(i.updatedAt)).filter(Number.isFinite));
      const so = Number.isFinite(since) ? ' ' + clock(now - since) + ' so far.' : '';
      const what = p?.stage === 'finding' ? 'Humble’s download method is being located: ' + p.done + ' of ' + p.total + ' scripts checked. This can take about a minute.'
        : p?.stage === 'reading' ? 'Checking the purchase with Humble before requesting its download link.'
        : p?.stage === 'signing' ? 'Requesting the download link from Humble.' : 'Getting download links from Humble.';
      return { kind: 'working', text: what + so + ' Nothing needs to be done.' };
    }
    if (c.starting) return { kind: 'working', text: 'Starting the browser download.' };
    if (c.downloading || status.paused) return null;
    if (c['retry-wait']) {
      const next = Math.min(...items.filter(i => i.state === 'retry-wait').map(i => i.nextAttemptAt).filter(Number.isFinite));
      return { kind: 'waiting', text: Number.isFinite(next) && next > now ? 'Waiting to retry. Next attempt in ' + clock(next - now) + '.' : 'Retrying now.' };
    }
    if (c.queued && syncWait) return { kind: 'waiting', text: 'Waiting for the Humble Library sync to finish. Downloads will continue automatically.' };
    if (c.queued && status.syncBusy) return { kind: 'waiting', text: 'Waiting for the Humble Library sync to finish. Downloads will continue automatically.' };
    if (c.queued && !status.heldSessions) return { kind: 'waiting', text: 'Queued. Starting shortly.' };
    return null;
  }
  // The per-file line that changes while waiting: elapsed time getting a link, or the next retry.
  function waitDetail(item, now = Date.now()) {
    if (item.state === 'signing') { const t = Date.parse(item.updatedAt); return Number.isFinite(t) ? 'Getting download link: ' + clock(now - t) + ' so far.' : ''; }
    if (item.state === 'retry-wait' && Number.isFinite(item.nextAttemptAt)) return item.nextAttemptAt > now ? 'Next attempt in ' + clock(item.nextAttemptAt - now) + '.' : 'Retrying now.';
    return '';
  }

  global.LibraryDownloads = Object.freeze({
    activitySummary, waitDetail, hash, segment, fileName, joinPath, validRelativePath, normalizeFile, signature, advertisedVersion, localChecksum, sameLocalChecksum, plan, policyOf, chooseForItem, formatBytes, urlDigest, providerChange, incrementalCategory, INCLUDE,
    createEngine, DEFAULT_POLICY, EDITIONS, STATES, OPEN, TRANSITIONS, INTERRUPT, LIMITS, DEFAULTS, redact
  });
})(globalThis);
