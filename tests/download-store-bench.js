// Download storage benchmark on real IndexedDB, evaluated in an installed browser page by
// tests/download-store-browser.mjs --perf. Synthetic data only. Times are wall-clock in the page;
// "logical bytes" are the JSON size of records written by the application, not the browser's
// physical database writes (which a page cannot observe).
globalThis.storeBench = async function storeBench(S) {
  const L = globalThis.LibraryDownloads, P = globalThis.LibraryDownloadPaths;
  const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
  const out = {}, ms = () => performance.now();
  const stats = list => { const s = [...list].sort((a, b) => a - b), q = p => s[Math.min(s.length - 1, Math.floor(p * s.length))]; return { n: s.length, median: +q(0.5).toFixed(2), p95: +q(0.95).toFixed(2), max: +s.at(-1).toFixed(2) }; };
  const file = (n, account = A, o = {}) => ({ fileKey: `humble:i${n}:f`, provider: 'humble', accountId: account, purchaseId: `p${Math.floor(n / 8)}`, purchaseTitle: `Synthetic Bundle ${Math.floor(n / 8)}`, itemId: `i${n}`, itemTitle: `Synthetic Title ${n}`,
    contentType: n % 3 ? 'book' : 'comic', format: n % 2 ? 'epub' : 'pdf', label: n % 2 ? 'EPUB' : 'PDF', fileName: `synthetic_title_${n}.${n % 2 ? 'epub' : 'pdf'}`, expectedSize: 1000 + n, checksums: { md5: (n + 1).toString(16).padStart(32, '0') },
    supplemental: false, observedAt: '2026-11-01T00:00:00.000Z', providerRef: { purchaseId: `p${Math.floor(n / 8)}`, itemId: `i${n}`, link: `synthetic_title_${n}.epub`, downloadKey: null, platform: 'ebook' }, itemVerifiedAt: '2026-11-01T00:00:00.000Z', staleSince: null, ...o });
  let dbn = 0; const fresh = () => S.indexedDB(indexedDB, 'bench-' + (++dbn) + '-' + Date.now());

  // Cold open of a new database (schema creation), then a warm open (an ordinary wake-up).
  let t = ms(); let db = await fresh(); out.openNewDatabaseMs = +(ms() - t).toFixed(1);
  const name = db.name; await db.close(); t = ms(); db = await S.indexedDB(indexedDB, name); out.reopenDatabaseMs = +(ms() - t).toFixed(1);

  // Metadata: 16,663 files (the observed library), then 50,000, in purchase-sized transactions.
  async function insertFiles(db, count, account = A) {
    const t0 = ms(); const perPurchase = 8;
    for (let start = 0; start < count; start += perPurchase * 25) {
      await db.tx(['files', 'purchases'], 'readwrite', async tr => {
        for (let n = start; n < Math.min(count, start + perPurchase * 25); n++) await tr.put('files', file(n, account));
        for (let p = Math.floor(start / perPurchase); p < Math.ceil(Math.min(count, start + perPurchase * 25) / perPurchase); p++) await tr.put('purchases', { accountId: account, purchaseId: 'p' + p, status: 'complete', order: p, observedAt: '2026-11-01T00:00:00.000Z', items: [], redeemElsewhere: 0, unparsed: 0 });
      });
    }
    return +(ms() - t0).toFixed(0);
  }
  out.metadata16663InsertMs = await insertFiles(db, 16663);
  // One purchase re-read: its files rewritten, nothing else.
  let before = db.stats.bytesWritten; t = ms();
  await db.tx(['files', 'purchases'], 'readwrite', async tr => { const list = await tr.query('files', { index: 'purchase', prefix: [A, 'p100'] }); for (const f of list) await tr.put('files', { ...f, observedAt: '2026-12-01T00:00:00.000Z' }); });
  out.metadataOnePurchaseUpdate = { ms: +(ms() - t).toFixed(2), logicalKiB: +((db.stats.bytesWritten - before) / 1024).toFixed(1) };
  const lookups = []; for (let i = 0; i < 200; i++) { const p = 'p' + Math.floor(Math.random() * 2000); const t1 = ms(); await db.tx(['files'], 'readonly', tr => tr.query('files', { index: 'purchase', prefix: [A, p] })); lookups.push(ms() - t1); }
  out.metadataPurchaseLookupMs = stats(lookups);
  const db50 = await fresh(); out.metadata50000InsertMs = await insertFiles(db50, 50000);
  const l50 = []; for (let i = 0; i < 200; i++) { const p = 'p' + Math.floor(Math.random() * 6250); const t1 = ms(); await db50.tx(['files'], 'readonly', tr => tr.query('files', { index: 'purchase', prefix: [A, p] })); l50.push(ms() - t1); }
  out.metadata50000PurchaseLookupMs = stats(l50);
  // A second account with the same provider identifiers: separate records, separate lookups.
  out.secondAccountSameIdentifiersInsertMs = await insertFiles(db50, 16663, B);
  out.accountsKeptApart = (await db50.tx(['files'], 'readonly', tr => tr.count('files', { index: 'purchase', prefix: [B, 'p1'] }))) === 8 && (await db50.tx(['files'], 'readonly', tr => tr.get('files', [A, 'humble:i9:f']))).accountId === A;
  await db50.destroy();

  // Planning 36,000 files (paths and plan) from records.
  const many = []; for (let n = 0; n < 36000; n++) many.push(L.normalizeFile(file(n)));
  t = ms();
  const policy = P.normalizeOrganization({ preset: 'reference-compatible' }), byPurchase = new Map();
  for (const f of many) { if (!byPurchase.has(f.purchaseId)) byPurchase.set(f.purchaseId, []); byPurchase.get(f.purchaseId).push(f); }
  const paths = new Map();
  for (const [pid, list] of byPurchase) { const purchase = { purchaseId: pid, title: list[0].purchaseTitle, purchasedAt: '2026-10-28T12:00:00Z', itemKinds: { book: 5, comic: 3 } }; for (const [k, v] of P.purchasePaths({ files: list, purchase, policy, folder: P.bundleFolder(purchase, policy) }).paths) paths.set(k, v); }
  const plan = L.plan({ files: many, paths, policy: { mode: 'all' } });
  out.plan36000Ms = +(ms() - t).toFixed(0); out.plan36000Files = plan.summary.files;

  // Queue: 10,000 entries through the engine (one transaction), then single state changes.
  const fake = { calls: 0, async download() { return ++fake.calls; }, async search() { return []; }, async pause() {}, async resume() {}, async cancel() {} };
  const engine = L.createEngine({ db, downloads: null, provider: { id: 'humble', allowUrl: () => true, acquire: async () => ({ ok: false, code: 'transient' }) }, account: async () => A, extensionId: 'bench' });
  t = ms(); const q = await engine.enqueue(plan.entries.slice(0, 10000).map(e => ({ file: e.file, target: e.target }))); out.queue10000InsertMs = +(ms() - t).toFixed(0); out.queued = q.added;
  const ids = (await engine.status({ limit: 400 })).items.map(i => i.id), changes = [], bytes = [];
  for (const id of ids.slice(0, 200)) { const b0 = db.stats.bytesWritten, p0 = db.stats.puts, t1 = ms(); await engine.command('pause', [id]); changes.push(ms() - t1); bytes.push([db.stats.bytesWritten - b0, db.stats.puts - p0]); }
  out.queueStateChangeMs = stats(changes);
  out.queueStateChangeLogical = { maxKiB: +(Math.max(...bytes.map(b => b[0])) / 1024).toFixed(2), recordsPerChange: Math.max(...bytes.map(b => b[1])) };
  const statusTimes = []; for (let i = 0; i < 50; i++) { const t1 = ms(); await engine.status({ limit: 200 }); statusTimes.push(ms() - t1); }
  out.queueStatusPageMs = stats(statusTimes);
  const counted = []; for (let i = 0; i < 50; i++) { const t1 = ms(); await db.tx(['queue'], 'readonly', tr => tr.count('queue', { index: 'state', prefix: [A, 'queued'] })); counted.push(ms() - t1); }
  out.queueIndexedCountMs = stats(counted);

  // Recovery: 2,000 tracked transfers checked against the browser's list after a restart.
  await db.tx(['queue', 'attempts'], 'readwrite', async tr => {
    const list = await tr.query('queue', { index: 'state', prefix: [A, 'queued'], limit: 2000 });
    let n = 100000; for (const it of list) { const id = ++n; await tr.put('attempts', { id: 'a' + id, itemId: it.id, number: 1, kind: 'initial', accountId: A, fileKey: it.fileKey, sessionId: it.sessionId, requestedAt: '2026-12-01T00:00:00.000Z', intendedPath: it.target, urlDigest: L.urlDigest('https://dl.example/' + id), downloadId: id, outcome: 'started' }); await tr.put('queue', { ...it, state: 'downloading', downloadId: id, attemptId: 'a' + id, initiations: 1 }); }
  });
  const browser = new Map(); for (let id = 100001; id <= 102000; id++) browser.set(id, { id, url: 'https://dl.example/' + id, state: 'in_progress', paused: false, byExtensionId: 'bench', filename: 'x' });
  const api = { async search(qy) { return qy.id !== undefined ? (browser.has(qy.id) ? [browser.get(qy.id)] : []) : [...browser.values()]; }, async download() { return 0; }, async pause() {}, async resume() {}, async cancel() {} };
  const restarted = L.createEngine({ db, downloads: api, provider: { id: 'humble', allowUrl: () => true, acquire: async () => ({ ok: false, code: 'transient' }) }, account: async () => A, extensionId: 'bench' });
  await engine.command('pause-all'); t = ms(); await restarted.reconcile(); out.recover2000TransfersMs = +(ms() - t).toFixed(0);

  // History: 20,000 completion records, then the newest page and point lookups.
  t = ms();
  for (let start = 0; start < 20000; start += 500) await db.tx(['history'], 'readwrite', async tr => { for (let n = start; n < start + 500; n++) await tr.put('history', { accountId: A, fileKey: `humble:h${n}:f`, completedAt: new Date(Date.UTC(2026, 0, 1) + n * 60000).toISOString(), signature: 'md5:' + n, evidence: 'browser-reported-complete' }); });
  out.history20000InsertMs = +(ms() - t).toFixed(0);
  const hp = []; for (let i = 0; i < 50; i++) { const t1 = ms(); await engine.history(A, { limit: 500 }); hp.push(ms() - t1); } out.historyNewestPageMs = stats(hp);
  const keys = Array.from({ length: 1000 }, (_, i) => `humble:h${i * 17}:f`); t = ms(); await engine.historyFor(A, keys); out.historyLookup1000Ms = +(ms() - t).toFixed(0);

  // Wake-up: open the database and read what a background needs first (migration record, queue control, a status page).
  const wake = []; for (let i = 0; i < 10; i++) { await db.close(); const t1 = ms(); db = await S.indexedDB(indexedDB, name); await db.tx(['control'], 'readonly', tr => tr.get('control', 'migration:storage-local')); const e = L.createEngine({ db, downloads: null, provider: { id: 'humble', allowUrl: () => true, acquire: async () => ({}) }, account: async () => A }); await e.status({ limit: 50 }); wake.push(ms() - t1); }
  out.wakeUpMs = stats(wake);

  // Migration of 10,000 legacy queue entries and 5,000 history records into a fresh database.
  const M = globalThis.LibraryDownloadMigration;
  if (M) {
    const legacy = {}; for (let s = 0; s < 32; s++) legacy['dlq:humble:' + s] = {}; for (let s = 0; s < 32; s++) legacy['dlh:humble:' + s] = {};
    for (let n = 0; n < 10000; n++) { const f = L.normalizeFile(file(n)); legacy['dlq:humble:' + (n % 32)]['q' + n] = { id: 'q' + n, seq: n, accountId: A, file: f, target: 'Humble Library/Books/B/' + f.fileName, state: n % 4 ? 'queued' : 'completed', attempts: 0, attempt: 0, downloadId: null, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' }; }
    for (let n = 0; n < 5000; n++) legacy['dlh:humble:' + (n % 32)]['humble:h' + n + ':f'] = { accountId: A, target: 'Humble Library/Books/B/h' + n + '.epub', completedAt: '2026-11-01T00:00:00.000Z', signature: 'md5:' + n, evidence: 'browser-reported-complete', sizeCheck: 'unknown' };
    legacy['dlqMeta:humble'] = { seq: 10000, paused: false, blocked: null, cooldownUntil: 0 };
    const area = { data: legacy, async get() { return JSON.parse(JSON.stringify(this.data)); }, async remove(keys) { for (const k of keys) delete this.data[k]; } };
    const mdb = await fresh(); t = ms(); const r = await M.migrate({ area, db: mdb, provider: 'humble' }); out.migrate10000Queue5000HistoryMs = +(ms() - t).toFixed(0); out.migrationState = r.state;
    await mdb.destroy();
  }
  await db.destroy();
  return out;
};
