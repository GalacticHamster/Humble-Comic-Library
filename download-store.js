// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Provider-neutral record storage for download management.

   One database per provider, owned by the background. Every independently updated entity is one
   record, so an ordinary change writes one small record instead of a shared collection. Records
   that belong to an account are keyed by [accountId, ...]: a provider's file key is never assumed
   to be unique across accounts.

   Two interchangeable backends implement one transactional interface:
   - indexedDB(...) for the browsers (Chrome service worker, Firefox event page);
   - memory() for unit tests, with the same key ordering, index, uniqueness and atomicity rules.
   The same contract tests run against both.

   Inside db.tx(stores, mode, fn), fn may await only the operations of its transaction object (as
   IndexedDB requires). A thrown error aborts the whole transaction: nothing it wrote is kept. */
(function (global) {
  'use strict';

  // ---------------------------------------------------------------- schema
  const VERSION = 1;
  const SCHEMA = Object.freeze({
    // Provider file metadata, one record per file.
    files: { keyPath: ['accountId', 'fileKey'], indexes: { purchase: { keyPath: ['accountId', 'purchaseId'] } } },
    // Metadata discovery state per purchase: freshness and completeness, kept separately.
    purchases: { keyPath: ['accountId', 'purchaseId'], indexes: { status: { keyPath: ['accountId', 'status', 'order'] } } },
    // Queue entries. A browser download ID belongs to at most one entry while it is tracked.
    queue: { keyPath: 'id', indexes: {
      state: { keyPath: ['accountId', 'state', 'seq'] },
      file: { keyPath: ['accountId', 'fileKey'] },
      session: { keyPath: ['sessionId', 'seq'] },
      download: { keyPath: 'downloadId', unique: true }
    } },
    // Every native transfer initiation, written before the browser is asked to start it.
    attempts: { keyPath: 'id', indexes: { item: { keyPath: ['itemId', 'number'] }, download: { keyPath: 'downloadId' }, time: { keyPath: ['accountId', 'requestedAt'] } } },
    // Completed files, by account and provider file key; independent of paths and naming policies.
    history: { keyPath: ['accountId', 'fileKey'], indexes: { completed: { keyPath: ['accountId', 'completedAt'] } } },
    // Download sessions: one confirmed plan each, released, held or closed as a unit.
    sessions: { keyPath: 'id', indexes: { account: { keyPath: ['accountId', 'createdAt'] } } },
    // Saved organization and format policies.
    policies: { keyPath: ['accountId', 'name'] },
    // Stable folder assignments: once a purchase has a folder under a naming policy, it keeps it.
    folders: { keyPath: ['accountId', 'policyKey', 'purchaseId'], indexes: { folder: { keyPath: ['accountId', 'policyKey', 'folderKey'], unique: true } } },
    // Queue and scheduler control, discovery control, circuit breaker and migration state.
    control: { keyPath: 'key' }
  });

  // ---------------------------------------------------------------- keys
  // IndexedDB key order for the key types used here: numbers < strings < arrays.
  const rank = k => typeof k === 'number' ? 1 : typeof k === 'string' ? 2 : Array.isArray(k) ? 3 : 0;
  function validKey(k) {
    if (typeof k === 'number') return !Number.isNaN(k);
    if (typeof k === 'string') return true;
    if (Array.isArray(k)) return k.every(validKey);
    return false;
  }
  function cmp(a, b) {
    const ra = rank(a), rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 3) { for (let i = 0; i < Math.min(a.length, b.length); i++) { const c = cmp(a[i], b[i]); if (c) return c; } return a.length - b.length; }
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const keyOf = (value, keyPath) => Array.isArray(keyPath) ? keyPath.map(p => value?.[p]) : value?.[keyPath];
  // A prefix range over an array index: every key that starts with prefix (arrays sort after all
  // strings and numbers, so [...prefix, []] is above every key with that prefix).
  const prefixRange = (prefix, after) => ({ lower: after !== undefined ? [...prefix, after] : prefix, lowerOpen: after !== undefined, upper: [...prefix, []] });

  // ---------------------------------------------------------------- memory backend
  function memory(name = 'memory') {
    const data = Object.fromEntries(Object.keys(SCHEMA).map(s => [s, new Map()]));
    const stats = { transactions: 0, puts: 0, deletes: 0, bytesWritten: 0 };
    let tail = Promise.resolve(), failNext = null;
    const encode = k => JSON.stringify(k);
    const clone = v => structuredClone(v);
    function check(store, value, pending) {
      const s = SCHEMA[store], key = keyOf(value, s.keyPath);
      if (!validKey(key)) throw Object.assign(Error(`DataError: invalid key for ${store}`), { name: 'DataError' });
      for (const [iname, idx] of Object.entries(s.indexes ?? {})) {
        if (!idx.unique) continue;
        const ik = keyOf(value, idx.keyPath); if (!validKey(ik)) continue;
        for (const [k, other] of pending) if (k !== encode(key) && other && validKey(keyOf(other, idx.keyPath)) && cmp(keyOf(other, idx.keyPath), ik) === 0) throw Object.assign(Error(`ConstraintError: ${store}.${iname}`), { name: 'ConstraintError' });
      }
      return key;
    }
    function inRange(k, r) {
      if (!r) return true;
      if (r.lower !== undefined) { const c = cmp(k, r.lower); if (c < 0 || c === 0 && r.lowerOpen) return false; }
      if (r.upper !== undefined) { const c = cmp(k, r.upper); if (c > 0 || c === 0 && r.upperOpen) return false; }
      return true;
    }
    function tx(stores, mode, fn) {
      const names = [].concat(stores);
      for (const s of names) if (!SCHEMA[s]) throw Error('Unknown store ' + s);
      const run = async () => {
        stats.transactions++;
        // Writes go to a working copy of each touched store and replace the originals only on success.
        const work = new Map(), view = s => { if (!names.includes(s)) throw Error(`Store ${s} is not in this transaction.`); if (!work.has(s)) work.set(s, new Map(data[s])); return work.get(s); };
        let written = 0, puts = 0, deletes = 0;
        const t = {
          async get(s, key) { const v = view(s).get(encode(key)); return v === undefined ? undefined : clone(v); },
          async put(s, value) {
            if (mode !== 'readwrite') throw Error('ReadOnlyError');
            if (failNext && failNext(s, value)) { failNext = null; throw Object.assign(Error('Simulated storage failure'), { name: 'AbortError' }); }
            const copy = clone(value), m = view(s), key = check(s, copy, m);
            m.set(encode(key), copy); written += JSON.stringify(copy).length; puts++;
          },
          async delete(s, key) { if (mode !== 'readwrite') throw Error('ReadOnlyError'); view(s).delete(encode(key)); deletes++; },
          async query(s, { index, prefix, after, range, limit = Infinity, reverse = false } = {}) {
            const def = SCHEMA[s], kp = index ? def.indexes[index].keyPath : def.keyPath, r = prefix ? prefixRange(prefix, after) : range;
            const rows = [];
            for (const v of view(s).values()) { const k = keyOf(v, kp); if (validKey(k) && inRange(k, r)) rows.push([k, keyOf(v, def.keyPath), v]); }
            rows.sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
            if (reverse) rows.reverse();
            return rows.slice(0, limit).map(x => clone(x[2]));
          },
          async count(s, o = {}) { return (await t.query(s, o)).length; }
        };
        const result = await fn(t);
        for (const [s, m] of work) data[s] = m;
        stats.puts += puts; stats.deletes += deletes; stats.bytesWritten += written;
        return result;
      };
      // Transactions run one at a time, like overlapping IndexedDB readwrite transactions.
      const p = tail.then(run, run); tail = p.catch(() => {}); return p;
    }
    return {
      name, backend: 'memory', tx, stats,
      // Test hook: the next put matching the predicate fails, aborting its transaction.
      failNextPut(predicate) { failNext = predicate; },
      async close() {}, async destroy() { for (const s of Object.keys(data)) data[s] = new Map(); },
      snapshot() { return Object.fromEntries(Object.entries(data).map(([s, m]) => [s, [...m.values()].map(clone)])); }
    };
  }

  // ---------------------------------------------------------------- IndexedDB backend
  const request = r => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
  async function indexedDB(factory, name) {
    if (!factory?.open) throw Error('IndexedDB is not available.');
    const db = await new Promise((resolve, reject) => {
      const open = factory.open(name, VERSION);
      open.onupgradeneeded = () => {
        const d = open.result;
        for (const [s, def] of Object.entries(SCHEMA)) {
          const store = d.objectStoreNames.contains(s) ? open.transaction.objectStore(s) : d.createObjectStore(s, { keyPath: def.keyPath });
          for (const [i, idx] of Object.entries(def.indexes ?? {})) if (!store.indexNames.contains(i)) store.createIndex(i, idx.keyPath, { unique: Boolean(idx.unique) });
        }
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
      open.onblocked = () => reject(Error('The download database is open in an older version of the extension.'));
    });
    const stats = { transactions: 0, puts: 0, deletes: 0, bytesWritten: 0 };
    db.onversionchange = () => db.close();
    function tx(stores, mode, fn) {
      const names = [].concat(stores), transaction = db.transaction(names, mode, { durability: 'strict' });
      stats.transactions++;
      let written = 0, puts = 0, deletes = 0;
      const range = r => r ? IDBKeyRange.bound(r.lower ?? -Infinity, r.upper ?? [[]], Boolean(r.lowerOpen), Boolean(r.upperOpen)) : undefined;
      const t = {
        get: (s, key) => request(transaction.objectStore(s).get(key)),
        put: (s, value) => { written += JSON.stringify(value).length; puts++; return request(transaction.objectStore(s).put(value)); },
        delete: (s, key) => { deletes++; return request(transaction.objectStore(s).delete(key)); },
        query(s, { index, prefix, after, range: r, limit = Infinity, reverse = false } = {}) {
          const source = index ? transaction.objectStore(s).index(index) : transaction.objectStore(s), kr = range(prefix ? prefixRange(prefix, after) : r);
          if (!reverse && Number.isFinite(limit)) return request(source.getAll(kr, limit));
          if (!reverse) return request(source.getAll(kr));
          return new Promise((resolve, reject) => {
            const out = [], c = source.openCursor(kr, 'prev');
            c.onsuccess = () => { const cur = c.result; if (!cur || out.length >= limit) return resolve(out); out.push(cur.value); cur.continue(); };
            c.onerror = () => reject(c.error);
          });
        },
        count(s, { index, prefix, after, range: r } = {}) { const source = index ? transaction.objectStore(s).index(index) : transaction.objectStore(s); return request(source.count(range(prefix ? prefixRange(prefix, after) : r))); }
      };
      const done = new Promise((resolve, reject) => { transaction.oncomplete = () => resolve(); transaction.onabort = () => reject(transaction.error ?? Error('The download database transaction was aborted.')); transaction.onerror = () => {}; });
      return (async () => {
        let result;
        try { result = await fn(t); }
        catch (error) { try { transaction.abort(); } catch {} await done.catch(() => {}); throw error; }
        await done;
        stats.puts += puts; stats.deletes += deletes; stats.bytesWritten += written;
        return result;
      })();
    }
    return {
      name, backend: 'indexedDB', tx, stats,
      async close() { db.close(); },
      async destroy() { db.close(); await request(factory.deleteDatabase(name)).catch(() => {}); }
    };
  }

  global.LibraryDownloadStore = Object.freeze({ VERSION, SCHEMA, memory, indexedDB, cmp, validKey, prefixRange });
})(globalThis);
