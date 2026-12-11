// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Provider-neutral metadata discovery for large libraries: which files each purchase offers.

   Bounded and paced: one purchase at a time, a short pause between purchases, a limited number per
   run. Resumable: each purchase's state is a checkpoint record, so a stopped background, a browser
   restart or a lost provider tab continues where it stopped. Discovery reads; it never queues or
   starts a download.

   Freshness and completeness are separate: observedAt says when a purchase was last read
   successfully; status says whether every item was resolved (complete), some were not (partial),
   or the purchase could not be read (failed). A later incomplete reply never removes files that
   were verified before: an item that cannot be resolved now keeps its earlier files, marked with
   staleSince. */
(function (global) {
  'use strict';
  const DEFAULTS = Object.freeze({ batch: 25, spacingMs: 1500, maxAttempts: 3, backoffMs: Object.freeze([60000, 300000, 1800000]), staleMs: 30 * 24 * 3600000 });
  // Conditions that concern the provider as a whole: discovery pauses instead of failing purchases.
  const PROVIDER_WIDE = new Set(['provider-unavailable', 'signin', 'account', 'account-unavailable', 'incompatible', 'rate-limited', 'library-sync', 'manager-disabled', 'validation-disarmed']);
  const MODES = ['new', 'stale', 'retry', 'all', 'selected', 'prepare'];
  // Item outcomes that a later read would not change: the provider lists no file for the item (keys or
  // external delivery only), or the item is not accessible (gifted, revoked, temporary). A purchase whose
  // only gaps are these is complete; a retry never reads it again (a stale refresh still does).
  const TERMINAL = new Set(['verified', 'no-direct-download', 'not-accessible']);
  const unresolvedItems = items => (items ?? []).some(i => !TERMINAL.has(i.resolution));

  // previous: the purchase's stored file records. record: the adapter's newly admitted purchase
  // ({ items: [{itemId, resolution, ...}], files: [...] }). Returns the files to store and the items.
  function merge(previous, record, observedAt) {
    const verified = new Set(record.items.filter(i => i.resolution === 'verified').map(i => i.itemId));
    // When a file was first listed is kept across reads (incremental backups use it, never as a
    // purchase date).
    const first = new Map(previous.map(f => [f.fileKey, f.firstListedAt ?? f.observedAt ?? null]));
    const files = record.files.map(f => ({ ...f, itemVerifiedAt: observedAt, staleSince: null, firstListedAt: first.get(f.fileKey) ?? observedAt }));
    const kept = [];
    for (const f of previous) {
      if (verified.has(f.itemId)) continue; // replaced by the new reply
      kept.push({ ...f, staleSince: f.staleSince ?? observedAt });
    }
    const keptByItem = new Map(); for (const f of kept) keptByItem.set(f.itemId, (keptByItem.get(f.itemId) ?? 0) + 1);
    const items = record.items.map(i => ({ ...i, verifiedAt: i.resolution === 'verified' ? observedAt : null, keptFiles: keptByItem.get(i.itemId) ?? 0 }));
    // Items that disappeared from the reply but had files keep them, reported as such.
    for (const [itemId, n] of keptByItem) if (!items.some(i => i.itemId === itemId)) items.push({ itemId, title: kept.find(f => f.itemId === itemId)?.itemTitle ?? null, contentType: 'unknown', resolution: 'missing-at-provider', files: 0, problems: [], verifiedAt: null, keptFiles: n });
    return { files: [...files, ...kept], items, removed: previous.filter(f => verified.has(f.itemId) && !record.files.some(n => n.fileKey === f.fileKey)).map(f => f.fileKey) };
  }

  // read(accountId, purchaseId) -> { ok: true, record } | { ok: false, code, retryAfterMs? }
  // account: async () -> the active account. sleep(ms): pacing between purchases.
  function createDiscovery({ db, read, account, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), settings = {} } = {}) {
    if (!db?.tx || typeof read !== 'function' || typeof account !== 'function') throw Error('Discovery is not configured.');
    const config = { ...DEFAULTS, ...settings };
    const stamp = () => new Date(now()).toISOString();
    const key = accountId => 'discovery:' + accountId;
    let running = null, stopRequested = false;
    const controlOf = (t, accountId) => t.get('control', key(accountId)).then(c => c ?? { key: key(accountId), accountId, state: 'idle', paused: null, order: 0, startedAt: null, finishedAt: null, mode: null });

    // Marks purchases to read. purchases: [{purchaseId, title}] from the saved inventory.
    async function start(accountId, purchases, { mode = 'new', purchaseIds = null } = {}) {
      if (!MODES.includes(mode)) throw Error('Unknown discovery mode.');
      const t0 = now(), wanted = purchaseIds ? new Set(purchaseIds) : null;
      return db.tx(['purchases', 'control'], 'readwrite', async t => {
        const c = await controlOf(t, accountId); let marked = 0;
        if (mode === 'prepare' && (!wanted?.size || await t.count('purchases', { index: 'status', prefix: [accountId, 'pending'] }))) {
          return { marked: 0, busy: true };
        }
        for (const p of purchases) {
          if (wanted && !wanted.has(p.purchaseId)) continue;
          const r = await t.get('purchases', [accountId, p.purchaseId]);
          const include = mode === 'all' || mode === 'selected' || (mode === 'prepare' && !r?.observedAt && r?.status !== 'failed') || (mode === 'new' && !r) || (mode === 'stale' && (!r || !r.observedAt || t0 - Date.parse(r.observedAt) > config.staleMs)) || (mode === 'retry' && r && (r.status === 'failed' || r.status === 'partial' && unresolvedItems(r.items)));
          if (!include || r?.status === 'pending') continue;
          await t.put('purchases', { ...(r ?? { accountId, purchaseId: p.purchaseId, observedAt: null, items: [], redeemElsewhere: 0, unparsed: 0 }), purchaseTitle: p.title ?? r?.purchaseTitle ?? null,
            status: 'pending', previous: r?.status ?? null, order: ++c.order, attempts: 0, nextAttemptAt: null, error: null });
          marked++;
        }
        Object.assign(c, { state: marked ? 'pending' : c.state, paused: null, mode, startedAt: marked ? stamp() : c.startedAt });
        await t.put('control', c);
        return { marked };
      });
    }
    // Reads pending purchases until none is due, the batch is used up, discovery is paused, or the
    // provider is unavailable. One run at a time.
    function run() {
      if (running) return running;
      stopRequested = false;
      running = (async () => { try { return await runBatch(); } finally { running = null; } })();
      return running;
    }
    async function runBatch() {
      const accountId = await account().catch(() => null);
      if (!accountId) return { read: 0, reason: 'no-account' };
      let readCount = 0;
      for (let i = 0; i < config.batch && !stopRequested; i++) {
        const next = await db.tx(['purchases', 'control'], 'readonly', async t => {
          const c = await controlOf(t, accountId);
          if (c.paused) return { paused: c.paused };
          const due = (await t.query('purchases', { index: 'status', prefix: [accountId, 'pending'], limit: 50 })).find(p => !p.nextAttemptAt || p.nextAttemptAt <= now());
          return { due };
        });
        if (next.paused) return { read: readCount, reason: 'paused' };
        if (!next.due) { await finishIfDone(accountId); return { read: readCount, reason: 'done' }; }
        if (readCount) await sleep(config.spacingMs);
        readCount++;
        const { outcome } = await readAndStore(accountId, next.due.purchaseId, true);
        if (outcome === 'paused') return { read: readCount, reason: 'paused' };
      }
      return { read: readCount, reason: stopRequested ? 'stopped' : 'batch' };
    }
    // Reads one purchase and stores the result. pendingOnly: only a purchase still marked pending
    // (a batch run); otherwise any purchase (an immediate read of one purchase).
    async function readAndStore(accountId, purchaseId, pendingOnly) {
        let result;
        try { result = await read(accountId, purchaseId); } catch { result = { ok: false, code: 'transient' }; }
        return db.tx(['purchases', 'files', 'control'], 'readwrite', async t => {
          const p = await t.get('purchases', [accountId, purchaseId]) ?? (pendingOnly ? null : { accountId, purchaseId, purchaseTitle: null, status: 'unread', order: 0, observedAt: null, items: [], attempts: 0, nextAttemptAt: null, error: null, redeemElsewhere: 0, unparsed: 0 });
          if (!p || pendingOnly && p.status !== 'pending') return 'skipped'; // cancelled meanwhile
          if (result?.ok) {
            const previous = await t.query('files', { index: 'purchase', prefix: [accountId, p.purchaseId] }), at = stamp();
            const m = merge(previous, result.record, at);
            for (const k of m.removed) await t.delete('files', [accountId, k]);
            for (const f of m.files) await t.put('files', { ...f, accountId });
            const incomplete = unresolvedItems(m.items);
            await t.put('purchases', { ...p, purchaseTitle: result.record.purchaseTitle ?? p.purchaseTitle, status: incomplete ? 'partial' : 'complete', observedAt: at, checkedAt: at, attempts: 0, nextAttemptAt: null, error: null,
              items: m.items, redeemElsewhere: result.record.redeemElsewhere ?? 0, unparsed: result.record.unparsed ?? 0 });
            return 'read';
          }
          const code = typeof result?.code === 'string' ? result.code : 'transient';
          if (PROVIDER_WIDE.has(code) && !pendingOnly) return 'provider';
          if (PROVIDER_WIDE.has(code)) {
            // The purchase stays pending; discovery pauses until the condition is cleared.
            const c = await controlOf(t, accountId); c.paused = { reason: code, at: stamp(), retryAfter: code === 'rate-limited' ? now() + Math.max(120000, Number(result.retryAfterMs) || 0) : null };
            await t.put('control', c); return 'paused';
          }
          const attempts = p.attempts + 1;
          if (attempts >= config.maxAttempts) await t.put('purchases', { ...p, status: 'failed', attempts, error: code, checkedAt: stamp(), nextAttemptAt: null });
          else await t.put('purchases', { ...p, attempts, error: code, checkedAt: stamp(), nextAttemptAt: now() + config.backoffMs[Math.min(attempts, config.backoffMs.length) - 1] });
          return 'retry';
        }).then(outcome => ({ outcome, result }));
    }
    async function finishIfDone(accountId) {
      await db.tx(['purchases', 'control'], 'readwrite', async t => {
        const c = await controlOf(t, accountId);
        if ((await t.count('purchases', { index: 'status', prefix: [accountId, 'pending'] })) === 0 && c.state === 'pending') { c.state = 'idle'; c.finishedAt = stamp(); await t.put('control', c); }
      });
    }
    // Pause keeps pending purchases; resume clears a pause (including a provider pause); cancel
    // returns pending purchases to their previous state.
    async function command(op, accountId) {
      if (op === 'pause' || op === 'cancel') stopRequested = true;
      await db.tx(['purchases', 'control'], 'readwrite', async t => {
        const c = await controlOf(t, accountId);
        if (op === 'pause') c.paused = { reason: 'paused-by-request', at: stamp() };
        else if (op === 'resume') c.paused = null;
        else if (op === 'cancel') {
          for (const p of await t.query('purchases', { index: 'status', prefix: [accountId, 'pending'], limit: 100000 })) await t.put('purchases', { ...p, status: p.previous ?? (p.observedAt ? 'complete' : 'unread'), nextAttemptAt: null });
          c.state = 'idle'; c.paused = null; c.finishedAt = stamp();
        } else throw Error('Unknown discovery command.');
        await t.put('control', c);
      });
    }
    // Lets a provider-wide pause end once its condition clears (a tab opened, a cooldown passed).
    async function unpause(reasons) {
      const accountId = await account().catch(() => null); if (!accountId) return;
      await db.tx(['control'], 'readwrite', async t => { const c = await controlOf(t, accountId); if (c.paused && reasons.includes(c.paused.reason) && (!c.paused.retryAfter || c.paused.retryAfter <= now())) { c.paused = null; await t.put('control', c); } });
    }
    async function status(accountId) {
      return db.tx(['purchases', 'control'], 'readonly', async t => {
        const c = await controlOf(t, accountId), counts = {};
        for (const s of ['pending', 'complete', 'partial', 'failed']) counts[s] = await t.count('purchases', { index: 'status', prefix: [accountId, s] });
        return { state: c.state, paused: c.paused, mode: c.mode, startedAt: c.startedAt, finishedAt: c.finishedAt, counts, running: Boolean(running) };
      });
    }
    async function nextWake(accountId) {
      if (!accountId) return null;
      return db.tx(['purchases', 'control'], 'readonly', async t => {
        const c = await controlOf(t, accountId);
        if (c.paused) {
          if (c.paused.reason === 'rate-limited') return c.paused.retryAfter;
          return c.paused.reason === 'library-sync' ? now() + 60_000 : null;
        }
        const pending = await t.query('purchases', { index: 'status', prefix: [accountId, 'pending'], limit: 50 });
        return pending.length ? Math.min(...pending.map(p => p.nextAttemptAt ?? now())) : null;
      });
    }
    // Records saved before terminal outcomes were told apart: a partial purchase whose only gaps are
    // terminal is complete. From the saved items alone; no provider request. Idempotent.
    async function normalize(accountId) {
      return db.tx(['purchases'], 'readwrite', async t => {
        let changed = 0;
        for (const p of await t.query('purchases', { index: 'status', prefix: [accountId, 'partial'], limit: 100000 })) if (!unresolvedItems(p.items)) { await t.put('purchases', { ...p, status: 'complete' }); changed++; }
        return { changed };
      });
    }
    // Reads one purchase now (outside any batch), with the same merge rules. Returns the read result.
    async function readNow(accountId, purchaseId) { const { outcome, result } = await readAndStore(accountId, purchaseId, false); return { outcome, result }; }
    return { start, run, command, unpause, status, nextWake, readNow, normalize, get running() { return Boolean(running); }, config };
  }

  global.LibraryDownloadDiscovery = Object.freeze({ DEFAULTS, PROVIDER_WIDE, MODES, TERMINAL, merge, createDiscovery });
})(globalThis);
