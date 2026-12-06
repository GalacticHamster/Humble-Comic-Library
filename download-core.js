// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Provider-neutral download management: the downloadable-file model, path sanitization, planning,
   sharded persistent storage, the download queue and native browser download integration.
   Nothing here knows how a provider authenticates, lists entitlements or signs links. A provider
   adapter supplies normalized files and a just-in-time `acquire` that returns a short-lived URL.
   Signed URLs are never stored, exported or logged by this module. */
(function (global) {
  'use strict';
  const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const int = (v, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v >= 0 && v <= max ? v : null;
  const iso = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
  const KEY = /^[A-Za-z0-9][A-Za-z0-9:._~-]{0,199}$/u;
  const TOKEN = /^[a-z0-9][a-z0-9_-]{0,31}$/u;
  const CONTENT_TYPES = new Set(['book', 'comic', 'audiobook', 'video', 'software', 'game', 'unknown']);
  const cleanText = (v, max = 300) => typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, max) : '';

  // 64-bit FNV-1a as 16 hex characters. Used for storage sharding and short stable suffixes only,
  // never as an identity or integrity check.
  function hash(value) {
    let h = 0xcbf29ce484222325n;
    for (const byte of new TextEncoder().encode(String(value))) { h ^= BigInt(byte); h = (h * 0x100000001b3n) & 0xffffffffffffffffn; }
    return h.toString(16).padStart(16, '0');
  }

  // ---------------------------------------------------------------- paths
  // Relative paths under the browser's download directory. Each segment is rewritten so that Chrome
  // and Firefox accept it unchanged on Windows, macOS and Linux: no separators, traversal, reserved
  // device names, control/format characters, leading or trailing dots and spaces.
  const RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/iu;
  const SHORTCUT = /^(?:lnk|local|url|scf|desktop|webloc|inetloc)$/iu;
  const LIMITS = Object.freeze({ segment: 80, file: 120, path: 200 });
  const codePoints = (s, max) => { const cp = [...s]; return cp.length > max ? cp.slice(0, max).join('') : s; };
  function segment(raw, { max = LIMITS.segment, fallback = 'Untitled' } = {}) {
    let s = typeof raw === 'string' ? raw : '';
    s = s.normalize('NFC').replace(/[\ud800-\udfff]/gu, '_'); // with the u flag only lone surrogates match
    s = s.replace(/[\p{Cc}\p{Cf}\p{Co}]+/gu, ' ').replace(/[<>:"/\\|?*]/gu, '_').replace(/\s+/gu, ' ').trim();
    s = s.replace(/^[.\s]+/u, '').replace(/[.\s]+$/u, '');
    if (!s) s = fallback;
    if (RESERVED.test(s.split('.')[0].trim())) s = '_' + s;
    s = codePoints(s, max).replace(/[.\s]+$/u, '');
    return s || fallback;
  }
  function fileName(raw, { max = LIMITS.file, fallback = 'download' } = {}) {
    const base = (typeof raw === 'string' ? raw : '').split(/[\\/]/u).filter(Boolean).at(-1) ?? '';
    const m = /^(.*?)(?:\.([A-Za-z0-9]{1,10}))?$/su.exec(base.trim());
    let stem = m?.[1] ?? '', ext = m?.[2] ?? '';
    if (!stem && ext) { stem = ext; ext = ''; }
    if (ext && SHORTCUT.test(ext)) { stem = stem + '_' + ext; ext = ''; }
    const s = segment(stem, { max: Math.max(1, max - (ext ? ext.length + 1 : 0)), fallback });
    return ext ? `${s}.${ext}` : s;
  }
  // Joins already sanitized segments; refuses anything that could escape the download directory.
  function joinPath(segments) {
    if (!Array.isArray(segments) || !segments.length || segments.length > 8) throw Error('Invalid download path.');
    for (const s of segments) if (typeof s !== 'string' || !s || s === '.' || s === '..' || /[\\/:\u0000-\u001f]/u.test(s) || s !== s.trim() || /^\.|\.$/u.test(s)) throw Error('Invalid download path segment.');
    const path = segments.join('/');
    if ([...path].length > LIMITS.path) throw Error('Download path is too long.');
    return path;
  }
  function validRelativePath(path) {
    try { return typeof path === 'string' && joinPath(path.split('/')) === path; } catch { return false; }
  }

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

  // ---------------------------------------------------------------- planning
  // Deterministic and side-effect free: planning never starts a download.
  const DEFAULT_POLICY = Object.freeze({
    mode: 'preferred', // preferred | all | selected
    preferences: Object.freeze({
      book: Object.freeze(['epub', 'pdf']),
      comic: Object.freeze(['cbz', 'cbr', 'pdf', 'epub']),
      audiobook: Object.freeze(['mp3', 'm4b', 'm4a', 'flac', 'ogg', 'wav'])
    }),
    // Content types whose every preferred format is kept, not only the first one available.
    keepAllPreferred: Object.freeze([]),
    selectedFormats: Object.freeze([]),
    supplemental: true,
    layout: 'type-purchase', // type-purchase | purchase
    redownload: false
  });
  const CATEGORY = { book: 'Books', comic: 'Comics', audiobook: 'Audiobooks', video: 'Video', software: 'Software', game: 'Games' };
  function policyOf(raw = {}) {
    const p = { ...DEFAULT_POLICY, ...(object(raw) ? raw : {}) };
    if (!['preferred', 'all', 'selected'].includes(p.mode) || !['type-purchase', 'purchase'].includes(p.layout)) throw Error('Invalid download policy.');
    const formats = v => Array.isArray(v) ? [...new Set(v.filter(x => typeof x === 'string' && /^[a-z0-9]{1,12}$/u.test(x)))] : [];
    p.preferences = Object.fromEntries(Object.entries(object(p.preferences) ? p.preferences : {}).filter(([k]) => CONTENT_TYPES.has(k)).map(([k, v]) => [k, formats(v)]));
    p.selectedFormats = formats(p.selectedFormats);
    p.keepAllPreferred = Array.isArray(p.keepAllPreferred) ? p.keepAllPreferred.filter(k => CONTENT_TYPES.has(k)) : [];
    p.supplemental = p.supplemental !== false; p.redownload = p.redownload === true;
    return p;
  }
  // Chooses files for one item (a title within a purchase). Every distinct file of a chosen format is
  // kept: volumes, audiobook parts and same-format variants are never collapsed by size.
  function chooseForItem(files, policy) {
    const chosen = [], excluded = [], notes = [];
    const main = files.filter(f => !f.supplemental), extra = files.filter(f => f.supplemental);
    const formats = [...new Set(main.map(f => f.format))];
    let keep;
    if (policy.mode === 'all') keep = new Set(formats);
    else if (policy.mode === 'selected') keep = new Set(formats.filter(f => policy.selectedFormats.includes(f)));
    else {
      const prefs = policy.preferences[main[0]?.contentType] ?? [];
      const available = prefs.filter(f => formats.includes(f));
      if (!prefs.length || !available.length) { keep = new Set(formats); if (prefs.length && formats.length) notes.push('no-preferred-format'); }
      else keep = new Set(policy.keepAllPreferred.includes(main[0].contentType) ? available : available.slice(0, 1));
    }
    for (const f of main) (keep.has(f.format) ? chosen : excluded).push(keep.has(f.format) ? f : { file: f, reason: 'format-not-selected' });
    for (const f of extra) (policy.supplemental ? chosen : excluded).push(policy.supplemental ? f : { file: f, reason: 'supplemental-excluded' });
    const perFormat = new Map();
    for (const f of chosen) if (!f.supplemental) perFormat.set(f.format, (perFormat.get(f.format) ?? 0) + 1);
    if ([...perFormat.values()].some(n => n > 1)) notes.push('multiple-files-same-format');
    return { chosen, excluded, notes };
  }
  // Paths: <root>/<category>/<purchase>/<file>, or <root>/<purchase>/<file>. Distinct files that
  // would share a name move into a title folder; any remaining clash gets a short stable suffix.
  function layoutPaths(files, { root, layout }) {
    const dir = f => [segment(root, { fallback: 'Downloads' }), ...(layout === 'type-purchase' ? [CATEGORY[f.contentType] ?? 'Other'] : []), segment(f.purchaseTitle)];
    const key = parts => parts.join('/').toLowerCase();
    const first = new Map();
    for (const f of files) { const k = key([...dir(f), f.fileName]); first.set(k, (first.get(k) ?? 0) + 1); }
    const paths = new Map(), used = new Set(), conflicts = [];
    for (const f of files) {
      let parts = [...dir(f), f.fileName];
      if (first.get(key(parts)) > 1) { parts = [...dir(f), segment(f.itemTitle), f.fileName]; conflicts.push(f.fileKey); }
      if (used.has(key(parts))) {
        const name = f.fileName, dot = name.lastIndexOf('.'), tag = ' [' + hash(f.fileKey).slice(0, 6) + ']';
        parts[parts.length - 1] = dot > 0 ? fileName(name.slice(0, dot) + tag + name.slice(dot)) : fileName(name + tag);
      }
      used.add(key(parts));
      // A path over the limit shortens its purchase and title folders before failing.
      let path;
      try { path = joinPath(parts); }
      catch { parts = parts.map((p, i) => i === parts.length - 1 ? p : segment(p, { max: 32 })); path = joinPath(parts); }
      paths.set(f.fileKey, path);
    }
    return { paths, conflicts };
  }
  // files: normalized files. history: Map fileKey -> completion record. unresolved: adapter-reported
  // items without downloadable files, passed through to the report unchanged.
  function plan({ files = [], policy: rawPolicy, history = new Map(), unresolved = [], root = 'Downloads', active = new Set() } = {}) {
    const policy = policyOf(rawPolicy), seen = new Set(), duplicates = [];
    const byItem = new Map(), cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
    // Input order never affects the result (which duplicate is kept, which name gets a suffix).
    const ordered = [...files].sort((a, b) => cmp(a.purchaseId, b.purchaseId) || cmp(a.itemId, b.itemId) || cmp(a.fileKey, b.fileKey));
    for (const f of ordered) {
      // Exact duplicates (same provider file) are planned once.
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
        const s = f.checksums.md5 && f.expectedSize !== null ? f.format + ':' + f.checksums.md5 + ':' + f.expectedSize : null;
        if (s && sigs.has(s)) { excluded.push({ file: f, reason: 'duplicate-content' }); continue; }
        if (s) sigs.set(s, f); unique.push(f);
      }
      const r = chooseForItem(unique, policy);
      selected.push(...r.chosen); excluded.push(...r.excluded);
      for (const n of r.notes) notes.push({ purchaseId: list[0].purchaseId, itemId: list[0].itemId, note: n });
    }
    const { paths, conflicts } = layoutPaths(selected, { root, layout: policy.layout });
    const entries = selected.map(f => {
      const done = history.get(f.fileKey), sig = signature(f);
      const status = active.has(f.fileKey) ? 'already-queued' : done ? (done.signature && sig && done.signature !== sig ? 'changed-since-download' : 'completed-before') : 'new';
      return { file: f, target: paths.get(f.fileKey), status, include: status === 'new' || status === 'changed-since-download' || status === 'completed-before' && policy.redownload };
    });
    const included = entries.filter(e => e.include);
    const size = included.reduce((n, e) => n + (e.file.expectedSize ?? 0), 0);
    return {
      policy, entries, excluded, notes, unresolved, duplicates,
      summary: {
        purchases: new Set(included.map(e => e.file.purchaseId)).size, items: new Set(included.map(e => e.file.purchaseId + '\u0000' + e.file.itemId)).size,
        files: included.length, knownBytes: size, unknownSize: included.filter(e => e.file.expectedSize === null).length,
        completedBefore: entries.filter(e => e.status === 'completed-before').length, alreadyQueued: entries.filter(e => e.status === 'already-queued').length,
        excluded: excluded.length, unresolved: unresolved.length, renamedForConflicts: conflicts.length
      }
    };
  }
  function formatBytes(n) {
    if (!Number.isFinite(n) || n < 0) return 'unknown size';
    const units = ['bytes', 'KB', 'MB', 'GB', 'TB']; let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return i ? `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}` : `${n} bytes`;
  }

  // ---------------------------------------------------------------- storage
  // A record map spread over a fixed number of storage keys, so one change rewrites one shard and
  // large libraries never rewrite every record. Only the owning context (the background) writes it.
  function createShardedMap(area, prefix, shards = 32) {
    const keyOf = id => `${prefix}:${parseInt(hash(id).slice(-4), 16) % shards}`;
    const keys = Array.from({ length: shards }, (_, i) => `${prefix}:${i}`);
    let cache = null;
    return {
      keys,
      async load() {
        if (cache) return cache;
        const raw = await area.get(keys), map = new Map();
        for (const k of keys) if (object(raw[k])) for (const [id, v] of Object.entries(raw[k])) map.set(id, v);
        cache = map; return map;
      },
      async write(ids) {
        const map = await this.load(), dirty = new Set([...ids].map(keyOf)), patch = {};
        for (const k of dirty) patch[k] = {};
        for (const [id, v] of map) { const k = keyOf(id); if (dirty.has(k)) patch[k][id] = v; }
        if (dirty.size) await area.set(patch);
      },
      forget() { cache = null; },
      async clear() { cache = new Map(); await area.remove(keys); }
    };
  }

  // ---------------------------------------------------------------- queue
  const STATES = ['queued', 'signing', 'starting', 'downloading', 'paused', 'retry-wait', 'completed', 'failed', 'cancelled', 'needs-signin', 'unresolved'];
  const ACTIVE = new Set(['signing', 'starting', 'downloading']);
  const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'unresolved']);
  const OPEN = new Set(STATES.filter(s => !TERMINAL.has(s)));
  const TRANSITIONS = {
    queued: ['signing', 'paused', 'cancelled'],
    signing: ['starting', 'queued', 'retry-wait', 'needs-signin', 'unresolved', 'failed', 'cancelled', 'paused'],
    starting: ['downloading', 'queued', 'retry-wait', 'failed', 'cancelled', 'completed'],
    downloading: ['completed', 'paused', 'retry-wait', 'failed', 'cancelled', 'downloading'],
    paused: ['queued', 'downloading', 'cancelled', 'retry-wait', 'completed', 'failed'],
    'retry-wait': ['queued', 'signing', 'downloading', 'cancelled', 'paused', 'failed'],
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
  const DEFAULTS = Object.freeze({ concurrency: 2, maxAttempts: 4, backoffMs: Object.freeze([5000, 30000, 120000, 600000]), resumeWindowMs: 20 * 60000, cooldownMs: 120000 });
  const redact = v => String(v ?? '').replace(/[a-z][a-z0-9+.-]*:\/\/\S+/giu, '[link]').replace(/[A-Za-z]:\\\S*|\/(?:home|Users)\/\S*/gu, '[path]').slice(0, 160);

  // downloads: chrome.downloads / browser.downloads (or null when the permission is missing).
  // provider: { id, acquire(item) -> {ok:true,url} | {ok:false,code,retryAfterMs?}, allowUrl(url) }.
  // account: async () -> the active local account id; work for any other account is held.
  function createEngine({ area, downloads, provider, account, extensionId = null, now = Date.now, uuid = () => global.crypto.randomUUID(), schedule = () => {}, settings = {} } = {}) {
    if (!area || !provider || typeof provider.acquire !== 'function' || typeof provider.allowUrl !== 'function' || typeof account !== 'function') throw Error('Download engine is not configured.');
    const config = { ...DEFAULTS, ...settings };
    const queue = createShardedMap(area, 'dlq:' + provider.id, 32), history = createShardedMap(area, 'dlh:' + provider.id, 32), metaKey = 'dlqMeta:' + provider.id;
    let tail = Promise.resolve(), reconciled = false, api = downloads;
    const serial = fn => { const run = tail.then(fn, fn); tail = run.catch(() => {}); return run; };
    const meta = async () => ({ seq: 0, paused: false, blocked: null, cooldownUntil: 0, ...(await area.get({ [metaKey]: null }))[metaKey] });
    const saveMeta = m => area.set({ [metaKey]: m });
    const stamp = () => new Date(now()).toISOString();
    function move(item, to, patch = {}) {
      if (item.state !== to && !TRANSITIONS[item.state]?.includes(to)) throw Error(`Invalid download transition ${item.state} -> ${to}.`);
      Object.assign(item, patch, { state: to, updatedAt: stamp() });
      if (patch.error !== undefined) item.error = patch.error === null ? null : redact(patch.error);
      return item;
    }
    const byDownload = items => { const m = new Map(); for (const it of items.values()) if (Number.isInteger(it.downloadId) && (ACTIVE.has(it.state) || it.state === 'paused')) m.set(it.downloadId, it); return m; };

    async function enqueue(entries, { redownload = false } = {}) {
      return serial(async () => {
        const items = await queue.load(), done = await history.load(), m = await meta(), changed = [], skipped = [];
        const open = new Map([...items.values()].filter(it => OPEN.has(it.state)).map(it => [it.accountId + '\u0000' + it.file.fileKey, it]));
        for (const raw of entries) {
          let file;
          try { file = normalizeFile(raw.file); } catch { skipped.push({ fileKey: raw?.file?.fileKey ?? null, reason: 'invalid' }); continue; }
          if (file.provider !== provider.id) { skipped.push({ fileKey: file.fileKey, reason: 'wrong-provider' }); continue; }
          if (!validRelativePath(raw.target)) { skipped.push({ fileKey: file.fileKey, reason: 'invalid-path' }); continue; }
          if (open.has(file.accountId + '\u0000' + file.fileKey)) { skipped.push({ fileKey: file.fileKey, reason: 'already-queued' }); continue; }
          const previous = done.get(file.fileKey);
          if (previous && previous.accountId === file.accountId && previous.signature === signature(file) && !redownload) { skipped.push({ fileKey: file.fileKey, reason: 'completed-before' }); continue; }
          const at = stamp(), item = { id: uuid(), seq: ++m.seq, accountId: file.accountId, file, target: raw.target, state: 'queued', attempts: 0, attempt: 0,
            downloadId: null, startedAt: null, nextAttemptAt: null, resumeId: null, error: null, createdAt: at, updatedAt: at, completedAt: null, bytes: null };
          items.set(item.id, item); open.set(file.accountId + '\u0000' + file.fileKey, item); changed.push(item.id);
        }
        if (changed.length) { await queue.write(changed); await saveMeta(m); }
        return { added: changed.length, skipped };
      }).then(r => { pump(); return r; });
    }

    // Claims work under the lock, then acquires URLs outside it so a slow provider never blocks events.
    function pump() {
      return serial(async () => {
        if (!api) return [];
        if (!reconciled) await reconcileLocked();
        else await sweepLocked();
        const items = await queue.load(), m = await meta(), active = await account().catch(() => null), t = now(), claimed = [];
        if (m.paused || m.blocked || m.cooldownUntil > t || !active) { scheduleNext(items, m); return []; }
        const running = [...items.values()].filter(it => ACTIVE.has(it.state)).length;
        const ready = [...items.values()].filter(it => it.accountId === active && (it.state === 'queued' || it.state === 'retry-wait' && it.nextAttemptAt <= t)).sort((a, b) => a.seq - b.seq);
        for (const it of ready.slice(0, Math.max(0, config.concurrency - running))) {
          if (it.state === 'retry-wait' && it.resumeId !== null && t - Date.parse(it.updatedAt) < config.resumeWindowMs) {
            // A network or shutdown interruption the browser can resume: continue the same transfer.
            try { await api.resume(it.resumeId); move(it, 'downloading', { downloadId: it.resumeId, resumeId: null, error: null }); await queue.write([it.id]); continue; }
            catch { await discard(it.resumeId); it.resumeId = null; }
          } else if (it.resumeId !== null) { await discard(it.resumeId); it.resumeId = null; }
          move(it, 'signing', { attempt: it.attempt + 1, attempts: it.attempts + 1, nextAttemptAt: null });
          claimed.push({ id: it.id, attempt: it.attempt, snapshot: JSON.parse(JSON.stringify(it)) });
        }
        if (claimed.length) await queue.write(claimed.map(c => c.id));
        scheduleNext(items, m);
        return claimed;
      }).then(claimed => { for (const c of claimed) acquire(c); return claimed.length; });
    }
    async function discard(id) { try { await api?.cancel(id); } catch {} }
    function scheduleNext(items, m) {
      const pending = [...items.values()].some(it => it.state === 'queued' || it.state === 'retry-wait' || ACTIVE.has(it.state));
      try { schedule(pending && !m.paused ? 'soon' : null); } catch {}
    }
    async function acquire({ id, attempt, snapshot }) {
      let result;
      try { result = await provider.acquire(snapshot); } catch { result = { ok: false, code: 'transient' }; }
      if (!object(result)) result = { ok: false, code: 'transient' };
      await serial(async () => {
        const items = await queue.load(), it = items.get(id), m = await meta();
        if (!it || it.state !== 'signing' || it.attempt !== attempt) return; // cancelled or superseded meanwhile
        if (!result.ok) return failAcquire(it, result, m);
        let url;
        try { url = new URL(result.url); } catch { url = null; }
        if (!url || url.username || url.password || !provider.allowUrl(url)) { move(it, 'unresolved', { error: 'unexpected-download-host' }); await queue.write([id]); return; }
        // Intent is saved before the browser is asked, so a restart in between is reconciled rather
        // than starting a second copy blindly.
        if (!api) { move(it, 'queued', { error: 'downloads-permission-missing', attempts: Math.max(0, it.attempts - 1) }); await queue.write([id]); return; }
        move(it, 'starting', { startedAt: stamp(), downloadId: null }); await queue.write([id]);
        try {
          const downloadId = await api.download({ url: url.href, filename: it.target, conflictAction: 'uniquify', saveAs: false });
          move(it, 'downloading', { downloadId, error: null });
        } catch (error) { move(it, 'failed', { error: 'browser-rejected: ' + (error?.message ?? error) }); }
        await queue.write([id]);
      });
      pump();
    }
    async function failAcquire(it, result, m) {
      const code = typeof result.code === 'string' ? result.code : 'transient';
      if (code === 'signin' || code === 'account') {
        move(it, 'needs-signin', { error: code });
        await queue.write([it.id]); await saveMeta({ ...m, blocked: { reason: code, accountId: it.accountId, at: stamp() } }); return;
      }
      if (code === 'provider-unavailable' || code === 'incompatible') {
        move(it, 'queued', { error: code, attempts: Math.max(0, it.attempts - 1) });
        await queue.write([it.id]); await saveMeta({ ...m, blocked: { reason: code, accountId: it.accountId, at: stamp() } }); return;
      }
      if (code === 'rate-limited') {
        const wait = Math.max(config.cooldownMs, int(result.retryAfterMs) ?? 0);
        move(it, 'retry-wait', { error: code, nextAttemptAt: now() + wait, attempts: Math.max(0, it.attempts - 1) });
        await queue.write([it.id]); await saveMeta({ ...m, cooldownUntil: now() + wait }); return;
      }
      if (code === 'transient') return retryOrFail(it, code);
      move(it, 'unresolved', { error: code }); await queue.write([it.id]);
    }
    async function retryOrFail(it, code, patch = {}) {
      if (it.attempts >= config.maxAttempts) move(it, 'failed', { error: code, ...patch });
      else move(it, 'retry-wait', { error: code, nextAttemptAt: now() + config.backoffMs[Math.min(it.attempts, config.backoffMs.length) - 1], ...patch });
      await queue.write([it.id]);
    }

    async function complete(it, d) {
      const done = await history.load(), name = typeof d?.filename === 'string' ? d.filename.split(/[\\/]/u).at(-1) : null;
      const bytes = int(d?.fileSize) ?? int(d?.bytesReceived);
      const record = {
        fileKey: it.file.fileKey, provider: provider.id, accountId: it.accountId, purchaseId: it.file.purchaseId, itemId: it.file.itemId,
        purchaseTitle: it.file.purchaseTitle, itemTitle: it.file.itemTitle, target: it.target, completedAt: stamp(), bytes,
        expectedSize: it.file.expectedSize, signature: signature(it.file),
        // What is known, and how: the browser reported completion. Size agreement is a weak check,
        // never checksum verification, and says nothing about the file's later existence.
        evidence: 'browser-reported-complete',
        sizeCheck: it.file.expectedSize === null || bytes === null ? 'unknown' : bytes === it.file.expectedSize ? 'matches-expected' : 'differs-from-expected',
        checksumVerified: false, renamedByBrowser: name !== null && name !== it.target.split('/').at(-1)
      };
      done.set(it.file.fileKey, record);
      move(it, 'completed', { completedAt: record.completedAt, bytes, error: null });
      await history.write([it.file.fileKey]); await queue.write([it.id]);
    }
    async function interrupted(it, d, reason) {
      const code = String(reason ?? d?.error ?? 'FAILED');
      if (INTERRUPT.user.has(code)) { if (it.state !== 'cancelled') { move(it, 'cancelled', { error: 'cancelled-in-browser' }); await queue.write([it.id]); } return; }
      if (INTERRUPT.space.has(code)) { move(it, 'failed', { error: code }); await queue.write([it.id]); const m = await meta(); await saveMeta({ ...m, blocked: { reason: 'disk-full', accountId: it.accountId, at: stamp() } }); return; }
      if (INTERRUPT.fatal.has(code)) { move(it, 'failed', { error: code }); await queue.write([it.id]); return; }
      const resumable = !INTERRUPT.resign.has(code) && d?.canResume === true;
      if (!resumable) await discard(it.downloadId);
      await retryOrFail(it, code, { resumeId: resumable ? it.downloadId : null, downloadId: null });
    }
    // Browser download events. Only downloads this engine started are considered.
    function changed(delta) {
      return serial(async () => {
        const items = await queue.load(), it = byDownload(items).get(delta?.id);
        if (!it || !api) return;
        const state = delta.state?.current, paused = delta.paused?.current;
        const [d] = await api.search({ id: it.downloadId }).catch(() => []);
        // The ID now names a download this item did not start (Firefox may renumber after a restart).
        if (d && !ours(it, d)) return lost(it);
        if (state === 'complete') return complete(it, d);
        if (state === 'interrupted') {
          // Firefox reports a paused download as interrupted (USER_CANCELED) with paused set.
          if (d?.paused === true || paused === true) { if (it.state === 'downloading') { move(it, 'paused', { error: null }); await queue.write([it.id]); } return; }
          return interrupted(it, d, delta.error?.current);
        }
        if ((paused === true) && it.state === 'downloading') { move(it, 'paused', { error: null }); await queue.write([it.id]); }
        else if ((paused === false || state === 'in_progress') && it.state === 'paused') { move(it, 'downloading'); await queue.write([it.id]); }
      }).then(() => pump());
    }

    // After a background restart, browser restart or a regained permission: bring every unfinished
    // item into agreement with the browser's own download list.
    async function reconcileLocked() {
      reconciled = true;
      const items = await queue.load(), changedIds = [];
      for (const it of items.values()) {
        if (it.state === 'signing') { move(it, 'queued', { error: 'restarted' }); changedIds.push(it.id); continue; }
        if (it.state === 'starting' && (it.downloadId === null || it.downloadId === undefined)) {
          const found = await findStarted(it);
          if (found.length === 0) move(it, 'queued', { error: 'restarted' });
          else if (found.length > 1) move(it, 'failed', { error: 'ambiguous-start' });
          else { it.downloadId = found[0].id; move(it, 'downloading'); await applyBrowserState(it, found[0]); }
          changedIds.push(it.id); continue;
        }
        if ((ACTIVE.has(it.state) || it.state === 'paused') && it.downloadId !== null && it.downloadId !== undefined) {
          const [d] = await api.search({ id: it.downloadId }).catch(() => []);
          if (!d || !ours(it, d)) {
            if (it.state === 'paused') { move(it, 'failed', { error: 'download-removed-from-browser', downloadId: null }); changedIds.push(it.id); } else await lost(it);
            continue;
          }
          if (await applyBrowserState(it, d)) changedIds.push(it.id);
        }
      }
      if (changedIds.length) await queue.write(changedIds);
    }
    // Cheap check of the few running transfers on every pump, so a missed browser event (a dropped
    // listener, a stopped background) never leaves an item waiting forever.
    async function sweepLocked() {
      const items = await queue.load(), changedIds = [];
      for (const it of [...items.values()].filter(i => i.state === 'downloading' && Number.isInteger(i.downloadId)).slice(0, 20)) {
        const [d] = await api.search({ id: it.downloadId }).catch(() => []);
        if (d && !ours(it, d)) { await lost(it); continue; }
        if (d && await applyBrowserState(it, d)) changedIds.push(it.id);
      }
      if (changedIds.length) await queue.write(changedIds);
    }
    async function applyBrowserState(it, d) {
      if (d.state === 'complete') { await complete(it, d); return true; }
      if (d.state === 'interrupted' && !d.paused) { await interrupted(it, d, d.error); return true; }
      if (d.paused && it.state === 'downloading') { move(it, 'paused'); return true; }
      if (!d.paused && it.state === 'paused') { move(it, 'downloading'); return true; }
      return false;
    }
    // Downloads begun around the saved start time whose file name is the planned one, allowing the
    // browser's " (n)" de-duplication suffix. Exactly one match is adopted; none means the browser
    // never started it; several are left for the user rather than guessed.
    // Restart recovery adopts only a download this extension started for this item's planned file,
    // and never one another queue item already tracks.
    async function findStarted(it) {
      const after = new Date(Date.parse(it.startedAt ?? it.updatedAt) - 5000).toISOString();
      const list = await api.search({ startedAfter: after, limit: 200 }).catch(() => []);
      const tracked = new Set([...(await queue.load()).values()].filter(o => o.id !== it.id && Number.isInteger(o.downloadId)).map(o => o.downloadId));
      return list.filter(d => !tracked.has(d.id) && ours(it, d, true));
    }
    // Whether a browser download is the one this item started: made by this extension (when the
    // browser says which extension started it) and saved at the item's planned place, allowing the
    // browser's " (n)" rename. A download ID alone is not trusted. Before the browser has chosen a
    // file name only the extension check applies, unless a name is required.
    function ours(it, d, requireName = false) {
      if (extensionId && d.byExtensionId !== extensionId && (d.byExtensionId !== undefined || requireName)) return false;
      const f = String(d.filename ?? '').replace(/\\/gu, '/');
      if (!f) return !requireName;
      // The browser may add " (n)" and may change the extension: Chrome on Windows replaces one the
      // system does not know (.epub) with the server's content type (.zip).
      const name = it.target.split('/').at(-1), dot = name.lastIndexOf('.'), stem = dot > 0 ? name.slice(0, dot) : name;
      const pattern = new RegExp('^' + stem.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + '(?: ?\\(\\d+\\))?(?:\\.[^./]+)?$', 'u');
      const dirs = it.target.split('/').slice(0, -1).join('/').toLowerCase();
      return pattern.test(f.split('/').at(-1) ?? '') && f.toLowerCase().includes('/' + dirs + '/');
    }
    // A tracked download that is gone or no longer this item's is retried like any other failure:
    // counted and backed off, never restarted at once without limit.
    async function lost(it) { await retryOrFail(it, 'download-removed-from-browser', { downloadId: null }); }

    async function command(op, ids = []) {
      return serial(async () => {
        const items = await queue.load(), changedIds = [], m = await meta();
        if (op === 'pause-all' || op === 'resume-all') {
          await saveMeta({ ...m, paused: op === 'pause-all', ...(op === 'resume-all' ? { blocked: null, cooldownUntil: 0 } : {}) });
          if (op === 'pause-all') for (const it of items.values()) if (it.state === 'downloading') { try { await api?.pause(it.downloadId); } catch {} move(it, 'paused'); changedIds.push(it.id); }
        }
        if (op === 'clear-finished') {
          for (const it of [...items.values()]) if (it.state === 'completed' || it.state === 'cancelled') { items.delete(it.id); changedIds.push(it.id); }
        }
        for (const id of ids) {
          const it = items.get(id); if (!it) continue;
          if (op === 'pause') {
            if (it.state === 'downloading') { try { await api?.pause(it.downloadId); } catch {} move(it, 'paused'); }
            else if (['queued', 'retry-wait'].includes(it.state)) move(it, 'paused');
            else continue;
          } else if (op === 'resume') {
            if (it.state !== 'paused') continue;
            if (it.downloadId !== null) { try { await api?.resume(it.downloadId); move(it, 'downloading'); } catch { await discard(it.downloadId); move(it, 'queued', { downloadId: null }); } }
            else move(it, 'queued');
          } else if (op === 'cancel') {
            if (TERMINAL.has(it.state)) continue;
            if (it.downloadId !== null) await discard(it.downloadId);
            if (it.resumeId !== null) await discard(it.resumeId);
            move(it, 'cancelled', { downloadId: null, resumeId: null, error: null });
          } else if (op === 'retry') {
            if (!['failed', 'unresolved', 'cancelled', 'needs-signin'].includes(it.state)) continue;
            move(it, 'queued', { attempts: 0, error: null, downloadId: null, resumeId: null, nextAttemptAt: null });
          } else continue;
          changedIds.push(it.id);
        }
        if (op === 'retry' && m.blocked) await saveMeta({ ...(await meta()), blocked: null });
        if (changedIds.length) await queue.write(changedIds);
        return { changed: changedIds.length };
      }).then(r => { pump(); return r; });
    }
    // Lets queued work continue once its blocking condition clears (for example a provider tab opened).
    function unblock(reasons) {
      return serial(async () => { const m = await meta(); if (m.blocked && reasons.includes(m.blocked.reason)) await saveMeta({ ...m, blocked: null }); }).then(() => pump());
    }
    async function status() {
      const [items, done, m, active] = await serial(async () => [await queue.load(), await history.load(), await meta(), await account().catch(() => null)]);
      const list = [...items.values()].sort((a, b) => a.seq - b.seq), counts = Object.fromEntries(STATES.map(s => [s, 0]));
      for (const it of list) counts[it.state]++;
      const progress = new Map();
      if (api) for (const it of list.filter(it => ['downloading', 'paused'].includes(it.state) && it.downloadId !== null).slice(0, 20)) {
        const [d] = await api.search({ id: it.downloadId }).catch(() => []);
        if (d) progress.set(it.id, { received: int(d.bytesReceived), total: int(d.totalBytes) || int(d.fileSize) || it.file.expectedSize, paused: d.paused === true, canResume: d.canResume === true });
      }
      // The view never carries URLs, browser file paths or provider references.
      return {
        enabled: Boolean(api), paused: m.paused, blocked: m.blocked, cooldownUntil: m.cooldownUntil, activeAccount: active, counts, completedFiles: done.size,
        items: list.map(it => ({ id: it.id, state: it.state, error: it.error, accountId: it.accountId, held: it.accountId !== active, target: it.target,
          fileKey: it.file.fileKey, purchaseId: it.file.purchaseId, purchaseTitle: it.file.purchaseTitle, itemTitle: it.file.itemTitle, format: it.file.format, label: it.file.label,
          expectedSize: it.file.expectedSize, attempts: it.attempts, nextAttemptAt: it.nextAttemptAt, updatedAt: it.updatedAt, completedAt: it.completedAt, bytes: it.bytes, progress: progress.get(it.id) ?? null }))
      };
    }
    // Asks the browser whether completed files are still where it saved them. The answer is the
    // browser's current belief, not verification, and is not stored.
    async function presence(fileKeys) {
      const done = await history.load(), result = {};
      for (const key of fileKeys.slice(0, 200)) {
        const r = done.get(key); if (!r) continue;
        // Searched by the planned name's stem (the browser may have added " (n)"); only this
        // extension's download of the planned file counts.
        const name = r.target.split('/').at(-1), dot = name.lastIndexOf('.'), stem = (dot > 0 ? name.slice(0, dot) : name).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
        const list = api ? await api.search({ filenameRegex: '(^|[\\\\/])' + stem + '[^\\\\/]*$', limit: 20 }).catch(() => []) : [];
        const own = list.filter(d => ours({ target: r.target }, d, true));
        result[key] = own.length ? own.some(d => d.exists !== false) ? 'browser-reports-present' : 'browser-reports-missing' : 'unknown';
      }
      return result;
    }
    return {
      enqueue, pump, changed, command, status, unblock, presence,
      history: async () => serial(() => history.load()),
      reconcile: () => serial(async () => { reconciled = false; if (api) await reconcileLocked(); }).then(() => pump()),
      setDownloads(next) { api = next ?? null; reconciled = false; queue.forget(); history.forget(); },
      config
    };
  }

  global.LibraryDownloads = Object.freeze({
    hash, segment, fileName, joinPath, validRelativePath, normalizeFile, signature, plan, policyOf, chooseForItem, layoutPaths, formatBytes,
    createShardedMap, createEngine, DEFAULT_POLICY, STATES, TRANSITIONS, INTERRUPT, LIMITS, redact
  });
})(globalThis);
