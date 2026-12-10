// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* One-time, versioned migration of download records from the sharded storage.local layout used
   before the record store (download-store.js):
     dlq:<provider>:<n>   queue entries (object id -> entry)
     dlh:<provider>:<n>   completion history (object fileKey -> record)
     dlm:<provider>:<n>   saved file metadata (object purchaseId -> record)
     dlqMeta:<provider>   queue control ({seq, paused, blocked, cooldownUntil})
   Only these keys are read or removed: no other extension storage is touched.

   Idempotent and safe to interrupt: records get deterministic keys, the copy is verified record by
   record against the source, and the source is removed only after verification. Pending entries are
   moved into a held session per account, so no new transfer starts until the pending work is
   reviewed; transfers already running are still followed. */
(function (global) {
  'use strict';
  const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const VERSION = 1;
  const KEY = 'migration:storage-local';
  const OPEN_ACTIVE = new Set(['downloading', 'paused']);
  const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'unresolved']);
  const STATES = new Set(['queued', 'signing', 'starting', 'downloading', 'paused', 'retry-wait', 'completed', 'failed', 'cancelled', 'needs-signin', 'unresolved']);

  const legacyKeys = (provider, all) => Object.keys(all).filter(k => k === 'dlqMeta:' + provider || new RegExp(`^(?:dlq|dlh|dlm):${provider.replace(/[^a-z0-9_-]/gu, '')}:\\d+$`, 'u').test(k));
  // Turns the legacy records into store records. Pure; malformed records are counted, not guessed.
  function transform(provider, all, now) {
    const out = { queue: [], attempts: [], history: [], files: [], purchases: [], sessions: new Map(), control: null, skipped: { queue: 0, history: 0, metadata: 0 } };
    const at = new Date(now()).toISOString();
    const shards = prefix => Object.entries(all).filter(([k]) => k.startsWith(prefix + ':' + provider + ':')).flatMap(([, v]) => object(v) ? Object.entries(v) : []);
    let order = 0;
    for (const [purchaseId, r] of shards('dlm')) {
      if (!object(r) || typeof r.accountId !== 'string' || !Array.isArray(r.files) || !Array.isArray(r.items)) { out.skipped.metadata++; continue; }
      for (const f of r.files) if (object(f) && typeof f.fileKey === 'string') out.files.push({ ...f, accountId: r.accountId, purchaseId: f.purchaseId ?? purchaseId, itemVerifiedAt: r.observedAt ?? null, staleSince: null });
      const unresolved = r.items.filter(i => i?.resolution !== 'verified').length;
      out.purchases.push({ accountId: r.accountId, purchaseId, purchaseTitle: r.purchaseTitle ?? null, status: unresolved ? 'partial' : 'complete', order: ++order, observedAt: r.observedAt ?? null, checkedAt: r.observedAt ?? null,
        attempts: 0, nextAttemptAt: null, error: null, items: r.items.map(i => ({ itemId: i.itemId, title: i.title ?? null, contentType: i.contentType ?? 'unknown', resolution: i.resolution, files: i.files ?? 0, problems: Array.isArray(i.problems) ? i.problems : [], verifiedAt: i.resolution === 'verified' ? r.observedAt ?? null : null })),
        redeemElsewhere: r.redeemElsewhere ?? 0, unparsed: r.unparsed ?? 0 });
    }
    const metadata = new Map(out.files.map(f => [JSON.stringify([f.accountId, f.fileKey]), f]));
    for (const [fileKey, h] of shards('dlh')) {
      if (!object(h) || typeof h.accountId !== 'string') { out.skipped.history++; continue; }
      const intended = typeof h.target === 'string' ? h.target.split('/').at(-1) : null;
      // Phase 2 completion records omitted format and media. The same account's file metadata
      // carries them. A browser-assigned extension may differ and cannot establish format.
      const file = metadata.get(JSON.stringify([h.accountId, fileKey]));
      out.history.push({ accountId: h.accountId, fileKey, provider, purchaseId: h.purchaseId ?? null, itemId: h.itemId ?? null, purchaseTitle: h.purchaseTitle ?? null, itemTitle: h.itemTitle ?? null,
        contentType: file?.contentType ?? null, format: h.format ?? file?.format ?? null,
        intendedPath: h.target ?? null, intendedName: intended, actualName: null, nameDiffers: h.renamedByBrowser === true, completedAt: h.completedAt ?? at, bytes: h.bytes ?? null, expectedSize: h.expectedSize ?? null,
        signature: h.signature ?? null, evidence: h.evidence ?? 'browser-reported-complete', sizeCheck: h.sizeCheck ?? 'unknown', checksumVerified: false, attemptId: null, sessionId: null, downloads: 1, migratedFrom: 'storage-local' });
    }
    for (const [id, it] of shards('dlq')) {
      if (!object(it) || typeof it.accountId !== 'string' || !object(it.file) || typeof it.file.fileKey !== 'string' || !STATES.has(it.state)) { out.skipped.queue++; continue; }
      const open = !TERMINAL.has(it.state), sessionId = 'migrated-' + it.accountId;
      if (open && !out.sessions.has(it.accountId)) out.sessions.set(it.accountId, { id: sessionId, accountId: it.accountId, createdAt: at, status: 'held', held: { reason: 'migrated', at }, label: 'Pending before the storage update', planned: 0, initiations: 0 });
      // A link request in flight never reached the browser.
      let state = it.state === 'signing' ? 'queued' : it.state;
      const tracking = OPEN_ACTIVE.has(state) || state === 'starting';
      const downloadId = OPEN_ACTIVE.has(state) && Number.isInteger(it.downloadId) ? it.downloadId : null;
      if (OPEN_ACTIVE.has(state) && downloadId === null) state = 'review';
      // Transfers before this version: the count is unknown, at least one if a transfer was tracked.
      const initiations = tracking || state === 'completed' ? 1 : 0;
      const attemptId = tracking ? 'migrated-' + id : null;
      out.queue.push({ id, seq: Number.isSafeInteger(it.seq) ? it.seq : 0, accountId: it.accountId, sessionId: open ? sessionId : 'migrated-closed-' + it.accountId, fileKey: it.file.fileKey, file: it.file, target: it.target, state,
        kind: 'initial', signings: Math.min(Number.isSafeInteger(it.attempts) ? it.attempts : 0, 4), initiations, resumes: 0, holds: 0, claim: Number.isSafeInteger(it.attempt) ? it.attempt : 0,
        downloadId, attemptId, resumeId: Number.isInteger(it.resumeId) ? it.resumeId : null, nextAttemptAt: it.nextAttemptAt ?? null, error: it.error ?? null,
        review: state === 'review' ? { reason: 'migrated-without-transfer', at } : null, startedAt: it.startedAt ?? null,
        createdAt: it.createdAt ?? at, updatedAt: it.updatedAt ?? at, completedAt: it.completedAt ?? null, bytes: it.bytes ?? null });
      if (attemptId) out.attempts.push({ id: attemptId, itemId: id, number: 1, kind: 'initial', accountId: it.accountId, fileKey: it.file.fileKey, sessionId, requestedAt: it.startedAt ?? it.updatedAt ?? at,
        intendedPath: it.target, urlDigest: null, downloadId, outcome: state === 'starting' ? 'requested' : 'started', actualName: null, bytes: null, finishedAt: null, error: null, migratedFrom: 'storage-local' });
    }
    for (const it of out.queue) { const s = out.sessions.get(it.accountId); if (s && it.sessionId === s.id && !TERMINAL.has(it.state)) s.planned++; }
    const meta = all['dlqMeta:' + provider];
    out.control = { key: 'queue', seq: Math.max(object(meta) && Number.isSafeInteger(meta.seq) ? meta.seq : 0, ...out.queue.map(q => q.seq)), paused: object(meta) && meta.paused === true, blocked: object(meta) && object(meta.blocked) ? meta.blocked : null, cooldownUntil: object(meta) && Number.isSafeInteger(meta.cooldownUntil) ? meta.cooldownUntil : 0 };
    return out;
  }

  // area: chrome.storage.local. Returns { state, counts }. Throws only when the database cannot be
  // used at all; the legacy records then stay where they are, and the migration runs again later.
  async function migrate({ area, db, provider, now = Date.now }) {
    const done = await db.tx(['control'], 'readonly', t => t.get('control', KEY));
    if (done?.state === 'done' && done.version >= VERSION) return { state: 'done', counts: done.counts, already: true };
    const all = await area.get(null), keys = legacyKeys(provider, all);
    if (!keys.length) {
      const record = { key: KEY, version: VERSION, state: 'done', counts: { queue: 0, history: 0, files: 0, purchases: 0 }, finishedAt: new Date(now()).toISOString(), source: 'none' };
      await db.tx(['control'], 'readwrite', t => t.put('control', record));
      return { state: 'done', counts: record.counts };
    }
    const data = transform(provider, all, now);
    const counts = { queue: data.queue.length, history: data.history.length, files: data.files.length, purchases: data.purchases.length, attempts: data.attempts.length, skipped: data.skipped };
    await db.tx(['control'], 'readwrite', t => t.put('control', { key: KEY, version: VERSION, state: 'copying', counts, startedAt: new Date(now()).toISOString() }));
    await db.tx(['queue', 'attempts', 'history', 'files', 'purchases', 'sessions', 'control'], 'readwrite', async t => {
      // Records already written by this migration (or created since) are kept, not overwritten: a
      // rerun after an interruption must not roll back work the engine has done.
      const keep = async (store, key, value) => { if (!(await t.get(store, key))) await t.put(store, value); };
      for (const r of data.files) await keep('files', [r.accountId, r.fileKey], r);
      for (const r of data.purchases) await keep('purchases', [r.accountId, r.purchaseId], r);
      for (const r of data.history) await keep('history', [r.accountId, r.fileKey], r);
      for (const r of data.sessions.values()) await keep('sessions', r.id, r);
      for (const r of data.attempts) await keep('attempts', r.id, r);
      for (const r of data.queue) await keep('queue', r.id, r);
      const control = await t.get('control', 'queue');
      await t.put('control', control ? { ...control, seq: Math.max(control.seq ?? 0, data.control.seq) } : data.control);
    });
    // Verification: every source record is present in the store.
    const missing = await db.tx(['queue', 'history', 'files', 'purchases'], 'readonly', async t => {
      let n = 0;
      for (const r of data.queue) if (!(await t.get('queue', r.id))) n++;
      for (const r of data.history) if (!(await t.get('history', [r.accountId, r.fileKey]))) n++;
      for (const r of data.files) if (!(await t.get('files', [r.accountId, r.fileKey]))) n++;
      for (const r of data.purchases) if (!(await t.get('purchases', [r.accountId, r.purchaseId]))) n++;
      return n;
    });
    if (missing) { await db.tx(['control'], 'readwrite', t => t.put('control', { key: KEY, version: VERSION, state: 'failed-verification', counts, missing })); return { state: 'failed-verification', counts, missing }; }
    await db.tx(['control'], 'readwrite', t => t.put('control', { key: KEY, version: VERSION, state: 'verified', counts }));
    await area.remove(keys);
    const record = { key: KEY, version: VERSION, state: 'done', counts, finishedAt: new Date(now()).toISOString(), source: 'storage-local' };
    await db.tx(['control'], 'readwrite', t => t.put('control', record));
    return { state: 'done', counts };
  }

  global.LibraryDownloadMigration = Object.freeze({ VERSION, KEY, legacyKeys, transform, migrate });
})(globalThis);
