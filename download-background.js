// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Owns the download database, the queue
   and the browser's native downloads; Humble tabs only read purchases and sign individual files on
   request. Inactive until the optional "downloads" permission is granted. */
(function (global) {
  'use strict';
  const chrome = global.chrome, D = global.LibraryDownloads, H = global.HumbleDownloads, S = global.LibraryDownloadStore, P = global.LibraryDownloadPaths;
  const M = global.LibraryDownloadMigration, Dv = global.LibraryDownloadDiscovery, Hy = global.LibraryDownloadHistory, Bk = global.LibraryDownloadBackup;
  if (!chrome?.runtime || !D || !H || !S || !P || !M || !Dv || !Hy || !Bk) return;
  const area = chrome.storage.local, ALARM = 'hcl-downloads';
  const CLEARED = 'hclDownloadDataClearedAt';
  // Development test packages set this to true so an extension test page stands in for a Humble
  // tab; release packages always talk to Humble tabs.
  const TEST_PROVIDER = false;
  const remote = TEST_PROVIDER
    ? { register: async () => {}, count: async () => 1, focus: async () => false, send: async message => (await chrome.runtime.sendMessage({ type: 'HCL_DL_TEST_PROVIDER', message }).catch(() => null)) ?? { ok: false, code: 'provider-unavailable' } }
    : H.createRemote({ tabs: chrome.tabs, windows: chrome.windows, session: chrome.storage.session ?? { get: async v => v, set: async () => {} } });
  let scheduling = false, scheduleAgain = false, clearing = false, requests = 0, providerProgress = null;
  const hasDownloadPermission = async () => Boolean(chrome.downloads && await chrome.permissions.contains({ permissions: ['downloads'] }));
  const optedIn = async () => (await area.get({ hclDownloadsExperimental: false })).hclDownloadsExperimental === true;
  function schedule() {
    if (!chrome.alarms) return;
    scheduleAgain = true;
    if (scheduling) return;
    scheduling = true;
    withService(async s => {
      while (scheduleAgain) {
        scheduleAgain = false;
        const [queue, discovery] = !clearing && await optedIn()
          ? await Promise.all([s.engine.nextWake(), account().then(id => s.discovery.nextWake(id))]) : [];
        const due = Math.min(queue ?? Infinity, discovery ?? Infinity), old = await chrome.alarms.get(ALARM);
        if (!Number.isFinite(due)) { if (old) await chrome.alarms.clear(ALARM); }
        else if (!old || old.periodInMinutes || old.scheduledTime > Math.max(due, Date.now() + 60_000) + 500) {
          await chrome.alarms.create(ALARM, { when: Math.max(due, Date.now() + 60_000) });
        }
      }
    }).catch(() => {}).finally(() => { scheduling = false; if (scheduleAgain) schedule(); });
  }
  const state = () => area.get(H.STATE_KEYS);
  const account = async () => (await area.get({ humbleAccountId: null })).humbleAccountId;
  const syncBusy = async () => {
    const { hclLibraryEntitlementControl: c } = await area.get({ hclLibraryEntitlementControl: null });
    return Boolean(c?.token && Date.now() - Date.parse(c.startedAt) < 15 * 60 * 1000);
  };
  const keyList = (list, max) => Array.isArray(list) && list.length <= max && list.every(k => typeof k === 'string' && k.length > 0 && k.length <= 300);

  // ---------------------------------------------------------------- database, migration, engine
  // Opened once per background start. Listeners are registered synchronously below and wait for it.
  let migration = { state: 'pending' };
  const ready = (async () => {
    const db = await S.indexedDB(global.indexedDB, 'hcl-downloads-' + H.PROVIDER);
    const actions = {
      get: async () => (await db.tx(['control'], 'readonly', t => t.get('control', 'provider-action')))?.id ?? null,
      set: id => db.tx(['control'], 'readwrite', t => t.put('control', { key: 'provider-action', id, learnedAt: new Date().toISOString() })),
      remove: id => db.tx(['control'], 'readwrite', async t => {
        if ((await t.get('control', 'provider-action'))?.id === id) await t.delete('control', 'provider-action');
      })
    };
    const provider = H.backgroundProvider({ area, remote, actions });
    const engine = D.createEngine({ db, downloads: null, extensionId: chrome.runtime.id, provider: { ...provider,
      acquire: async item => await syncBusy() ? { ok: false, code: 'library-sync' } : provider.acquire(item) }, schedule, account });
    const discovery = Dv.createDiscovery({ db, account, read: readPurchase });
    const service = { db, engine, discovery };
    await migrate(service);
    // Saved purchase records from before terminal outcomes were told apart (see LibraryDownloadDiscovery.TERMINAL).
    await account().then(a => a ? discovery.normalize(a) : null).catch(() => {});
    return service;
  })();
  ready.catch(() => {});
  const withService = fn => ready.then(fn);
  function runDiscovery(s) {
    schedule();
    return s.discovery.run().catch(() => {}).finally(schedule);
  }
  // Downloads start only after the earlier storage has moved: until then the engine sees no
  // downloads permission, so nothing is started from a half-migrated queue.
  async function migrate({ db, engine }) {
    try { migration = await M.migrate({ area, db, provider: H.PROVIDER }); }
    catch (error) { migration = { state: 'error', error: D.redact(error?.message ?? error) }; }
    const enabled = migration.state === 'done' && await optedIn(), allowed = enabled && await hasDownloadPermission();
    engine.setDownloads(allowed ? chrome.downloads : null);
    // Work left running or waiting without the permission (removed while the background was not
    // running, so no removal event arrived) is held as on removal, never shown as progressing.
    if (enabled && !allowed) {
      const { counts } = await engine.status({ states: [], limit: 0 });
      if (['downloading', 'starting', 'signing', 'queued', 'retry-wait'].some(k => counts[k] > 0)) await engine.command('pause-all', [], { holdWaiting: true });
    }
    if (migration.state === 'done') engine.pump();
  }

  // Reads one purchase through a Humble tab and admits its files for the active account.
  async function readPurchase(accountId, purchaseId) {
    if (clearing || !await optedIn()) return { ok: false, code: 'manager-disabled' };
    if (await syncBusy()) return { ok: false, code: 'library-sync' };
    const inv = H.inventory(await state(), { dates: false }), purchase = inv.purchases.find(p => p.purchaseId === purchaseId);
    if (!inv.scope || inv.accountId !== accountId) return { ok: false, code: 'account' };
    if (!purchase) return { ok: false, code: 'not-in-library' };
    const reply = await remote.send({ type: H.MESSAGE, op: 'metadata', purchaseId, scope: await H.providerScope(area, inv.accountId, inv.scope) });
    if (!reply?.ok) return { ok: false, code: reply?.code ?? 'transient', retryAfterMs: reply?.retryAfterMs };
    // The account may have changed while the page was read.
    const now = H.inventory(await state(), { dates: false });
    if (now.accountId !== inv.accountId || !H.sameScope(now.scope, inv.scope)) return { ok: false, code: 'account' };
    return { ok: true, record: H.admit({ purchase, detail: reply.detail, accountId: inv.accountId, scope: inv.scope, observedAt: new Date().toISOString() }) };
  }

  // Firefox replaces the downloads namespace (and drops its listeners) when the permission is
  // removed and granted again, so listen on each namespace object once.
  let listeningOn = null;
  const listen = () => { if (chrome.downloads?.onChanged && listeningOn !== chrome.downloads) { chrome.downloads.onChanged.addListener(d => { if (!clearing) withService(s => s.engine.changed(d)).catch(() => {}); }); listeningOn = chrome.downloads; } };
  // Registered synchronously at startup so a download event can wake the background.
  if (chrome.downloads) listen();
  const updateAccess = () => withService(async s => {
    if (clearing) return;
    const enabled = await optedIn();
    const allowed = enabled && migration.state === 'done' && await hasDownloadPermission();
    s.engine.setDownloads(allowed ? chrome.downloads : null);
    if (allowed) await s.engine.pump();
    if (enabled) await s.discovery.unpause(['manager-disabled']);
    schedule();
  });
  const holdForPermission = () => withService(async s => {
    if (clearing) return;
    s.engine.setDownloads(null);
    await s.engine.command('pause-all', [], { holdWaiting: true });
    schedule();
  });
  chrome.permissions?.onAdded?.addListener(p => {
    if (p.permissions?.includes('downloads')) { listen(); updateAccess().catch(() => {}); }
  });
  chrome.permissions?.onRemoved?.addListener(p => { if (p.permissions?.includes('downloads')) holdForPermission().catch(() => {}); });
  const resumeAfterSync = () => withService(async s => {
    if (clearing || !await optedIn() || await syncBusy()) return;
    await s.engine.unblock(['library-sync']);
    await s.discovery.unpause(['library-sync']);
    if (await s.discovery.nextWake(await account()) !== null) runDiscovery(s);
  });
  chrome.storage.onChanged?.addListener((changes, namespace) => {
    if (namespace === 'local' && Object.hasOwn(changes, 'hclLibraryEntitlementControl')) resumeAfterSync().catch(() => {});
    if (namespace === 'local' && changes.hclDownloadsExperimental?.newValue === false) holdForPermission().catch(() => {});
    else if (namespace === 'local' && (changes.hclDownloadsExperimental?.newValue === true || Object.hasOwn(changes, 'humbleAccountId'))) updateAccess().catch(() => {});
  });
  chrome.alarms?.onAlarm.addListener(a => {
    if (a.name !== ALARM) return;
    withService(async s => {
      if (clearing || !await optedIn()) { schedule(); return; }
      if (migration.state !== 'done') await migrate(s);
      if (!await syncBusy()) {
        if (await s.engine.nextWake() !== null) await s.engine.unblock(['library-sync']);
        await s.discovery.unpause(['library-sync', 'rate-limited']);
      } else if (await s.engine.nextWake() !== null) {
        await s.engine.pump();
      }
      const due = await s.discovery.nextWake(await account());
      if (due !== null && due <= Date.now()) runDiscovery(s);
      schedule();
    }).catch(() => {});
  });
  schedule();

  // ---------------------------------------------------------------- policies and paths
  const DEFAULT_FORMATS = D.DEFAULT_POLICY;
  async function savedPolicy(db, accountId) {
    const r = await db.tx(['policies'], 'readonly', t => t.get('policies', [accountId, 'default']));
    let organization;
    try { organization = P.normalizeOrganization({ root: H.ROOT, ...(r?.organization ?? {}) }); } catch { organization = P.normalizeOrganization({ root: H.ROOT }); }
    return { organization, formats: D.policyOf({ ...DEFAULT_FORMATS, ...(r?.formats ?? {}), redownload: false }), savedAt: r?.savedAt ?? null };
  }
  // Folder names and paths for purchases under an organization policy. A purchase keeps the folder
  // it was first given under that policy; a new folder that would match another purchase's gets a
  // stable suffix. Returns the paths and the assignments still to be recorded. The year folder
  // (year layouts) is recorded with a new assignment; an assignment recorded without one keeps the
  // year of the purchase's evidence dates, so an approximate campaign date added later never moves
  // its files.
  async function pathsFor(db, accountId, organization, purchases, filesByPurchase, { includeLegacy = false } = {}) {
    const key = P.policyKey(organization), paths = new Map(), legacy = new Map(), assign = [], taken = new Map(), view = [];
    await db.tx(['folders'], 'readonly', async t => {
      for (const p of purchases) {
        const existing = await t.get('folders', [accountId, key, p.purchaseId]);
        let folder = existing?.folder ?? null, state = existing ? 'existing' : 'new';
        const files = filesByPurchase.get(p.purchaseId) ?? [];
        const classified = !['type', 'bundle'].includes(organization.layout);
        const category = classified ? existing?.category ?? P.purchaseCategory(p, files, organization.categories) : null;
        const year = existing ? existing.year ?? P.yearFolder({ purchasedAt: p.evidenceDate }) : P.yearFolder(p);
        if (!folder) {
          folder = P.bundleFolder(p, organization);
          const clash = async f => { const k = P.pathKey(f), other = (await t.query('folders', { index: 'folder', prefix: [accountId, key, k] }))[0]; return (other && other.purchaseId !== p.purchaseId) || (taken.has(k) && taken.get(k) !== p.purchaseId); };
          if (await clash(folder)) { folder = P.withSuffix(folder, p.purchaseId, organization.bundleMax); state = 'new-with-suffix'; }
          taken.set(P.pathKey(folder), p.purchaseId);
        }
        if (!existing || classified && !existing.category) assign.push({ accountId, policyKey: key, purchaseId: p.purchaseId, folder, year, category });
        const options = { files, purchase: { ...p, year }, policy: organization, folder, category };
        for (const [k, v] of P.purchasePaths(options).paths) paths.set(k, v);
        if (includeLegacy && classified) for (const [k, v] of P.purchasePaths({ ...options, legacy: true }).paths) if (v !== paths.get(k)) legacy.set(k, v);
        view.push({ purchaseId: p.purchaseId, folder, state });
      }
    });
    return { paths, legacy, assign, folders: view, policyKey: key };
  }
  // Folder names use the purchase's verified date, the date of an identical repeat purchase, or
  // else the start of its bundle's campaign (see HumbleDownloads.purchaseDates); never a first-seen
  // or sync time. evidenceDate leaves out the campaign date.
  const purchaseContext = p => ({ purchaseId: p.purchaseId, title: p.title, items: p.items, purchasedAt: p.folderDate ?? p.purchasedAt, evidenceDate: p.dateSource === 'campaign-date' ? p.purchasedAt : p.folderDate ?? p.purchasedAt, itemKinds: p.items.reduce((o, i) => { o[i.contentType] = (o[i.contentType] ?? 0) + 1; return o; }, {}) });

  // ---------------------------------------------------------------- backup evidence
  const BROWSER_LOCATION = 'browser-downloads';
  // Verified files of admitted titles for some purchases of the active account.
  async function eligibleFiles(db, inv, purchases) {
    return db.tx(['files'], 'readonly', async t => {
      const out = [];
      for (const p of purchases) {
        const ok = new Set(p.items.filter(i => i.admitted).map(i => i.itemId));
        for (const f of await t.query('files', { index: 'purchase', prefix: [inv.accountId, p.purchaseId] })) if (ok.has(f.itemId) && H.sameScope(inv.scope, f.providerRef)) out.push(f);
      }
      return out;
    });
  }
  // How a checked folder relates to the folder checked before (see downloads-backup.js).
  const SELECTION_CONTINUITY = ['same-handle', 'same-entry', 'different', 'new', 'unknown'];
  // A random identifier of this installation, so repeated imports of one export are recognized.
  async function installationId(db) {
    return db.tx(['control'], 'readwrite', async t => { const c = await t.get('control', 'installation'); if (c?.id) return c.id; const id = crypto.randomUUID(); await t.put('control', { key: 'installation', id }); return id; });
  }
  // A one-way digest of the provider account scope: lets another installation of the same account
  // recognize a history file without the file carrying account identifiers.
  async function accountDigest(scope) {
    const bytes = new TextEncoder().encode([H.PROVIDER, scope.principalId, scope.userId].join('\n'));
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
  }
  // One evidence category per file (see LibraryDownloads.incrementalCategory). include: which
  // groups a plan selects by default (new, repair, updates, retry).
  async function categorize(db, engine, inv, files, { mode = 'record', locationId = null, trustImported = false, include = [] } = {}) {
    const keys = files.map(f => f.fileKey), purchased = new Map(inv.purchases.map(p => [p.purchaseId, p.purchasedAt]));
    const [history, open] = await Promise.all([engine.historyFor(inv.accountId, keys), engine.openFor(inv.accountId, keys)]);
    const { imports, verifications, failed, lastCheck } = await db.tx(['imports', 'verifications', 'queue', 'checks'], 'readonly', async t => {
      const imports = new Map(), verifications = new Map(), failed = new Set();
      // Per file: imported records (only of this same account, see LibraryDownloadHistory.association),
      // the location's result and queue entries. For many files, one scan per store replaces a
      // lookup per file; the records and their order are the same.
      const bulk = keys.length > 200, want = new Set(keys), group = rows => { const m = new Map(); for (const r of rows) if (want.has(r.fileKey)) { if (!m.has(r.fileKey)) m.set(r.fileKey, []); m.get(r.fileKey).push(r); } return m; };
      const allImports = bulk ? group(await t.query('imports', { prefix: [inv.accountId] })) : null;
      const allVerifications = bulk && locationId ? group(await t.query('verifications', { prefix: [inv.accountId, locationId] })) : null;
      const allQueue = bulk ? group(await t.query('queue', { index: 'file', prefix: [inv.accountId] })) : null;
      for (const k of keys) {
        const all = (bulk ? allImports.get(k) ?? [] : await t.query('imports', { prefix: [inv.accountId, k] })).filter(i => i.association === 'same-account');
        if (all.length) imports.set(k, all.find(i => !i.conflict) ?? all[0]);
        if (locationId) { const v = bulk ? allVerifications.get(k)?.[0] : await t.get('verifications', [inv.accountId, locationId, k]); if (v) verifications.set(k, v); }
        const q = bulk ? [...(allQueue.get(k) ?? [])] : await t.query('queue', { index: 'file', prefix: [inv.accountId, k] });
        if (q.length && ['failed', 'unresolved', 'review'].includes(q.sort((a, b) => b.seq - a.seq)[0].state)) failed.add(k);
      }
      const lastCheck = locationId ? (await t.query('checks', { index: 'location', prefix: [inv.accountId, locationId], reverse: true, limit: 1 }))[0] ?? null : null;
      return { imports, verifications, failed, lastCheck };
    });
    // The last backup activity: the newest completion recorded here, or the location's last check.
    const newest = (await engine.history(inv.accountId, { limit: 1 }))[0]?.completedAt ?? null;
    const lastBackupAt = [newest, lastCheck?.finishedAt].filter(Boolean).sort().at(-1) ?? null;
    const selected = new Set(include.flatMap(k => D.INCLUDE[k] ?? []));
    const out = new Map();
    for (const f of files) {
      const h = history.get(f.fileKey) ?? null, imported = imports.get(f.fileKey)?.record ? { ...imports.get(f.fileKey).record, conflict: imports.get(f.fileKey).conflict } : null;
      const saved = verifications.get(f.fileKey) ?? null;
      // A later saved check can narrow a folder's coverage. Keep earlier observations in the
      // database, but only current confirmed absence can authorize a repair.
      const v = saved?.state === 'missing' && (
        (saved.checkId && saved.checkId !== lastCheck?.id) ||
        (lastCheck && (lastCheck.complete !== true || lastCheck.coverage?.mode === 'partial' ||
          (!saved.checkId && (!saved.observedAt || saved.observedAt < lastCheck.startedAt))))
      ) ? null : saved;
      const verification = v?.reason === 'content-confirmed-shared' ?
        h || imported ? { ...v, reason: 'shared-with-another-purchase' } : null : v;
      const category = D.incrementalCategory({ file: { ...D.normalizeFile(f), firstListedAt: f.firstListedAt ?? null }, history: h, imported, verification, open: open.has(f.fileKey), failed: failed.has(f.fileKey),
        purchasedAt: purchased.get(f.purchaseId) ?? null, lastBackupAt, mode: locationId ? 'location' : mode, trustImported });
      out.set(f.fileKey, { category, include: selected.has(category), newCopy: category === 'accepted-copy' || Boolean(h) && ['missing', 'differs', 'changed'].includes(category), history: h, imported, verification: v });
    }
    return out;
  }

  const bundleName = p => p.title?.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase() || null;
  const logicalFile = f => JSON.stringify([f.itemTitle, f.contentType, f.fileName, f.format, f.supplemental, f.providerRef.platform,
    f.expectedSize, f.checksums.md5 ?? null, f.checksums.sha1 ?? null]);

  // Compare whole, independently described purchases. File membership is a multiset grouped by
  // entitlement, so two copies, different tiers, and regrouped parts cannot silently coalesce.
  function bundleIdentity(p, r, files) {
    if (!bundleName(p) || p.otherEntitlements !== 0 || !r?.observedAt || r.status !== 'complete' || r.unparsed !== 0 || r.redeemElsewhere !== 0 || !files.length) return null;
    if (files.some(f => f.staleSince || !(f.expectedSize > 0) || !(f.checksums?.md5 || f.checksums?.sha1))) return null;
    const byItem = new Map(), records = new Map(r.items.map(i => [i.itemId, i]));
    for (const f of files) {
      if (!byItem.has(f.itemId)) byItem.set(f.itemId, []);
      byItem.get(f.itemId).push(logicalFile(f));
    }
    if (records.size !== p.items.length || r.items.length !== records.size) return null;
    const content = [], nonDownloads = [];
    for (const i of p.items) {
      const item = records.get(i.itemId), listed = byItem.get(i.itemId);
      if (!i.admitted || !item || item.problems?.length) return null;
      // A resolved link or placeholder has no bytes to checksum. Require it to appear in both
      // inventories with the same title and type, and never substitute it for an unresolved file.
      if (item.resolution === 'no-direct-download' && item.files === 0 && !listed && i.title) {
        nonDownloads.push(JSON.stringify([i.title, i.contentType]));
      } else {
        if (item.resolution !== 'verified' || !listed?.length || item.files !== listed.length) return null;
        content.push(JSON.stringify(listed.sort()));
        byItem.delete(i.itemId);
      }
    }
    if (byItem.size) return null;
    return { key: JSON.stringify([bundleName(p), content.sort(), nonDownloads.sort()]), nonDownloads: nonDownloads.length };
  }

  async function duplicateGroups(db, engine, inv, native, records, filesByPurchase, rows, titles, keep, locationId) {
    const eligible = new Set(native.filter(p => !keep.has(p.purchaseId) && (!titles || p.items.every(i => !i.admitted || titles.has(i.itemId)))).map(p => p.purchaseId));
    const names = new Set(native.filter(p => eligible.has(p.purchaseId)).map(bundleName).filter(Boolean));
    if (!names.size) return [];
    const siblings = inv.purchases.filter(p => names.has(bundleName(p)));
    const counts = new Map(), labels = new Map();
    for (const p of siblings) {
      const name = bundleName(p), copy = (counts.get(name) ?? 0) + 1;
      counts.set(name, copy);
      labels.set(p.purchaseId, { title: p.title, copy, purchasedAt: p.purchasedAt,
        relatedOrderDate: p.dateSource === 'historical-order-repeat' ? p.folderDate : null });
    }
    const repeated = siblings.filter(p => counts.get(bundleName(p)) > 1);
    if (!repeated.length) return [];
    const repeatedIds = new Set(repeated.map(p => p.purchaseId));
    const groups = new Map(), selectedRows = new Map();
    for (const row of rows) {
      const id = row.file.purchaseId;
      if (!repeatedIds.has(id)) continue;
      if (!selectedRows.has(id)) selectedRows.set(id, []);
      selectedRows.get(id).push(row);
    }
    await db.tx(['purchases', 'files'], 'readonly', async t => {
      for (const p of repeated) {
        const id = p.purchaseId;
        if (keep.has(id) || selectedRows.has(id) && !eligible.has(id)) continue;
        const r = records.get(id) ?? await t.get('purchases', [inv.accountId, id]);
        if (r?.status !== 'complete') continue;
        const files = filesByPurchase.get(id) ?? (await t.query('files', { index: 'purchase', prefix: [inv.accountId, id] }))
          .filter(f => H.sameScope(inv.scope, f.providerRef));
        const identity = bundleIdentity(p, r, files);
        if (!identity) continue;
        if (!groups.has(identity.key)) groups.set(identity.key, []);
        groups.get(identity.key).push({ id, files, nonDownloads: identity.nonDownloads, rows: selectedRows.get(id) ?? [] });
      }
    });
    const groupsWithChoice = [...groups.values()].filter(g => g.length > 1 && g.some(p => p.rows.some(r => r.include)));
    if (!groupsWithChoice.length) return [];
    const files = groupsWithChoice.flatMap(g => g.flatMap(p => p.files));
    const keys = files.map(f => f.fileKey);
    const history = await engine.historyFor(inv.accountId, keys);
    // A checked folder supplies its own evidence: copies located there, and content confirmed there by
    // checksum but shared by the repeat purchases' common folder, which counts for the purchase that
    // recorded downloading it (here or by imported same-account history).
    const evidence = locationId ? await db.tx(['verifications', 'checks', 'imports'], 'readonly', async t => {
      const check = (await t.query('checks', { index: 'location', prefix: [inv.accountId, locationId], reverse: true, limit: 1 }))[0];
      const verified = new Set(), shared = new Set(), imported = new Set();
      if (check) for (const v of await t.query('verifications', { prefix: [inv.accountId, locationId] })) {
        if (v.checkId !== check.id || v.checksum?.result !== 'match') continue;
        const key = JSON.stringify([v.fileKey, v.checksum.algorithm, v.checksum.expected]);
        if (v.state === 'located') verified.add(key);
        else if (v.state === 'ambiguous' && v.reason === 'content-confirmed-shared') shared.add(key);
      }
      for (const k of keys) if ((await t.query('imports', { prefix: [inv.accountId, k] })).some(i => i.association === 'same-account' && i.record?.completion)) imported.add(k);
      return { verified, shared, imported };
    }) : null;
    const isComplete = f => evidence ? Object.entries(f.checksums).some(([a, digest]) => {
      const key = JSON.stringify([f.fileKey, a, digest]);
      return evidence.verified.has(key) || evidence.shared.has(key) && (history.has(f.fileKey) || evidence.imported.has(f.fileKey));
    }) : history.get(f.fileKey)?.signature === D.signature(f) && history.get(f.fileKey)?.sizeCheck !== 'differs-from-expected';
    const exclusions = [];
    for (const group of groupsWithChoice) {
      // Every member already has the exact same full inventory. Compare the union of the requested
      // file facts against a candidate already present, or require its own plan to cover the union.
      // The purchase whose copies are already present is kept, so its planned updates and repairs
      // are never skipped in favor of a repeat purchase that was never downloaded.
      const needed = new Set(group.flatMap(p => p.rows.filter(r => r.include).map(r => logicalFile(r.file))));
      const ranked = group.map(p => {
        const done = new Set(p.files.filter(isComplete).map(logicalFile));
        const chosen = new Set(p.rows.filter(r => r.include).map(r => logicalFile(r.file)));
        return { ...p, present: done.size, complete: [...needed].every(k => done.has(k)), covers: [...needed].every(k => done.has(k) || chosen.has(k)) };
      }).filter(p => p.covers).sort((a, b) => Number(b.complete) - Number(a.complete) || b.present - a.present || a.id.localeCompare(b.id));
      const representative = ranked[0];
      if (!representative) continue;
      for (const p of group) {
        if (p.id === representative.id || !p.rows.some(r => r.include)) continue;
        const saved = p.rows.filter(r => r.include);
        exclusions.push({ purchaseId: p.id, representative: representative.id, files: saved.length, bytes: saved.reduce((n, r) => n + r.file.expectedSize, 0),
          skipped: labels.get(p.id), retained: labels.get(representative.id), matchedFiles: p.files.length, matchedNonDownloads: p.nonDownloads,
          checksums: { md5: p.files.filter(f => f.checksums.md5).length, sha1: p.files.filter(f => f.checksums.sha1).length },
          coverage: representative.complete ? locationId ? 'verified-backup' : 'recorded-downloads' : 'plan' });
        for (const row of p.rows) Object.assign(row, { status: 'identical-bundle-copy', include: false, selectable: false });
      }
    }
    return exclusions;
  }

  // Every plan is computed here from saved, account-checked details: pages choose purchases, files
  // and a policy, never paths, links or file facts.
  async function planFor(db, engine, { purchaseIds, itemIds, policy, organization: orgOverride, expectedAccount, incremental = null, keepPurchaseIds = [] }) {
    if (!keyList(purchaseIds, 2000) || itemIds != null && !keyList(itemIds, 50000)) throw Error('Choose up to 2,000 purchases.');
    const inv = H.inventory(await state());
    if (!inv.scope) throw Error('Sync your Humble Library first.');
    if (expectedAccount !== undefined && expectedAccount !== inv.accountId) throw Error('The saved account changed. Review the plan again.');
    const saved = await savedPolicy(db, inv.accountId), organization = orgOverride ? P.normalizeOrganization({ root: H.ROOT, ...orgOverride }) : saved.organization;
    const ids = new Set(purchaseIds), titles = itemIds == null ? null : new Set(itemIds);
    const native = inv.purchases.filter(p => ids.has(p.purchaseId));
    const purchases = native.map(purchaseContext);
    const eligibleByPurchase = new Map(native.map(p => [p.purchaseId, new Set(p.items.filter(i => i.admitted).map(i => i.itemId))]));
    const filesByPurchase = new Map(), records = new Map(), unresolved = [], loaded = [];
    await db.tx(['files', 'purchases'], 'readonly', async t => {
      const bulk = purchases.length > 100;
      const cached = bulk ? new Map((await t.query('purchases', { prefix: [inv.accountId] })).map(r => [r.purchaseId, r])) : null;
      if (bulk) for (const f of await t.query('files', { prefix: [inv.accountId] })) {
        if (!cached.get(f.purchaseId)?.observedAt || !eligibleByPurchase.get(f.purchaseId)?.has(f.itemId) || !H.sameScope(inv.scope, f.providerRef)) continue;
        if (!filesByPurchase.has(f.purchaseId)) filesByPurchase.set(f.purchaseId, []);
        filesByPurchase.get(f.purchaseId).push(f);
      }
      for (const p of purchases) {
        const r = bulk ? cached.get(p.purchaseId) : await t.get('purchases', [inv.accountId, p.purchaseId]);
        if (!r?.observedAt) {
          unresolved.push({ purchaseId: p.purchaseId, purchaseTitle: p.title, title: p.title, resolution: 'unchecked' });
          continue;
        }
        loaded.push(p.purchaseId);
        records.set(p.purchaseId, r);
        if (!bulk) filesByPurchase.set(p.purchaseId, (await t.query('files', { index: 'purchase', prefix: [inv.accountId, p.purchaseId] }))
          .filter(f => eligibleByPurchase.get(p.purchaseId).has(f.itemId) && H.sameScope(inv.scope, f.providerRef)));
        else if (!filesByPurchase.has(p.purchaseId)) filesByPurchase.set(p.purchaseId, []);
        for (const i of r.items ?? []) if (i.resolution !== 'verified' && (!titles || titles.has(i.itemId))) unresolved.push({ purchaseId: p.purchaseId, purchaseTitle: r.purchaseTitle, itemId: i.itemId, title: i.title, resolution: i.resolution, keptFiles: i.keptFiles ?? 0 });
      }
    });
    const files = [...filesByPurchase.values()].flat();
    const candidates = files.filter(f => !titles || titles.has(f.itemId)).map(f => D.normalizeFile(f));
    const keys = candidates.map(f => f.fileKey);
    const { paths, assign, folders } = await pathsFor(db, inv.accountId, organization, purchases.filter(p => filesByPurchase.has(p.purchaseId)), filesByPurchase);
    const [history, active] = await Promise.all([engine.historyFor(inv.accountId, keys), engine.openFor(inv.accountId, keys)]);
    const preference = D.policyOf({ ...saved.formats, ...(policy ?? {}) });
    // An incremental plan: each preferred file in one evidence category; the chosen groups are
    // selected, and only files that need a transfer can be chosen.
    let categories = null;
    if (incremental) {
      const include = Array.isArray(incremental.include) ? incremental.include.filter(k => Object.hasOwn(D.INCLUDE, k)) : [];
      const locationId = typeof incremental.locationId === 'string' ? incremental.locationId.slice(0, 64) : null;
      categories = await categorize(db, engine, inv, files.filter(f => !titles || titles.has(f.itemId)), { mode: locationId ? 'location' : 'record', locationId, trustImported: incremental.trustImported === true, include });
    }
    const plan = D.plan({ files: candidates, policy: preference, paths, history, unresolved, active, categories });
    const all = categories ? plan : D.plan({ files: candidates, policy: { ...preference, mode: 'all', formatModes: {}, supplemental: true }, paths, history, unresolved, active });
    const selected = new Set(plan.entries.filter(e => e.include).map(e => e.file.fileKey));
    const satisfied = new Set(['satisfied', 'satisfied-imported']);
    const rows = categories ? plan.entries.map(e => ({ ...e, selectable: e.status !== 'queued' && (!satisfied.has(e.status) || preference.redownload), newCopy: e.newCopy || (satisfied.has(e.status) && preference.redownload) }))
      : all.entries.map(e => ({ ...e, selectable: e.include, include: selected.has(e.file.fileKey) }));
    const duplicatePurchases = preference.duplicatePurchases === 'skip-identical' ? await duplicateGroups(db, engine, inv, native, records, filesByPurchase, rows, titles,
      new Set(keyList(keepPurchaseIds, 2000) ? keepPurchaseIds : []), incremental?.locationId ?? null) : [];
    const digestValue = [inv.accountId, inv.scope, preference.redownload, incremental ? JSON.stringify(incremental) : null, rows.map(e => {
      const { observedAt, ...facts } = e.file;
      // The latest completion recorded for the file: a plan reviewed before a copy finished (an
      // explicit new copy, submitted again from another page) is stale once it has.
      return [facts, e.target, e.status, e.include, e.selectable, e.newCopy ?? null, history.get(e.file.fileKey)?.completedAt ?? null];
    })];
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(digestValue))));
    const stamp = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
    return { plan, rows, stamp, assign, folders, organization, loaded, duplicatePurchases, accountId: inv.accountId, stale: new Set(files.filter(f => f.staleSince).map(f => f.fileKey)) };
  }
  const view = (f, stale) => ({ fileKey: f.fileKey, purchaseId: f.purchaseId, purchaseTitle: f.purchaseTitle, itemId: f.itemId, itemTitle: f.itemTitle, contentType: f.contentType, format: f.format, label: f.label, fileName: f.fileName, expectedSize: f.expectedSize, supplemental: f.supplemental, hasChecksum: Boolean(f.checksums.md5 || f.checksums.sha1), stale: stale.has(f.fileKey) });
  const historyView = r => ({ fileKey: r.fileKey, purchaseTitle: r.purchaseTitle, itemTitle: r.itemTitle, contentType: r.contentType, format: r.format,
    intendedPath: r.intendedPath, intendedName: r.intendedName, actualName: r.actualName, nameDiffers: r.nameDiffers, completedAt: r.completedAt,
    bytes: r.bytes, expectedSize: r.expectedSize, sizeCheck: r.sizeCheck, evidence: r.evidence });

  // ---------------------------------------------------------------- requests from this extension's pages
  const handlers = {
    async 'delete-data'({ db, engine, discovery }, { confirmed }) {
      if (confirmed !== true) throw Error('Confirm that you want to clear Download Manager data.');
      if (requests !== 1 || discovery.running || !engine.idle) throw Error('Wait for file checks or downloads to settle and try again.');
      const active = new Set(['signing', 'starting', 'downloading', 'paused']);
      const tracked = await db.tx(['queue'], 'readonly', async t =>
        (await t.query('queue')).some(row => active.has(row.state)));
      const native = await hasDownloadPermission() ? await chrome.downloads.search({ state: 'in_progress' }) : [];
      if (tracked || native.some(row => row.byExtensionId === chrome.runtime.id)) throw Error('Finish or cancel active downloads before clearing Download Manager data.');
      engine.setDownloads(null);
      const all = await area.get(null);
      const oldKeys = [...M.legacyKeys(H.PROVIDER, all), ...Object.keys(all).filter(k => k.startsWith('hclDownloadAccountConfirmation:'))];
      // Disable the bridge and invalidate other open reviews before clearing either database.
      await area.set({ hclDownloadsExperimental: false, [CLEARED]: crypto.randomUUID() });
      if (chrome.alarms) await chrome.alarms.clear(ALARM);
      if (oldKeys.length) await area.remove(oldKeys);
      await chrome.storage.session?.remove?.('hclDownloadProviderTabs');
      await S.clearBackupHandles(global.indexedDB);
      const names = Object.keys(S.SCHEMA);
      await db.tx(names, 'readwrite', async t => {
        for (const name of names) await t.clear(name);
        await t.put('control', { key: M.KEY, version: M.VERSION, state: 'done', counts: {} });
      });
      migration = { state: 'done', counts: {} };
      return { cleared: true };
    },
    async 'confirm-provider-account'(_, {expectedAccount, confirmed}) {
      const inv = H.inventory(await state(), {dates: false});
      if (!inv.scope || inv.accountId !== expectedAccount || typeof confirmed !== 'boolean') throw Error('The saved account changed. Review your account again.');
      const key = H.confirmationKey(inv.accountId);
      if (confirmed) await area.set({[key]: inv.scope});
      else await area.remove(key);
      return {confirmed};
    },
    async state({ engine, discovery }, { page, queueStates, summaryOnly, sessionId } = {}) {
      const size = Number.isInteger(page) ? 40 : 1000;
      const s = await engine.status({ states: Array.isArray(queueStates) ? queueStates.filter(v => D.STATES.includes(v)) : D.STATES, sessionId: keyList([sessionId], 1) ? sessionId : null,
        limit: summaryOnly ? 0 : size, offset: Number.isInteger(page) ? Math.max(0, Math.min(page, 2500)) * size : 0 });
      const flag = (await area.get({ hclDownloadsExperimental: false })).hclDownloadsExperimental === true, accountId = s.activeAccount;
      return { ...s, permission: await hasDownloadPermission(), experimental: flag, providerTabs: flag ? await remote.count() : 0, providerProgress: flag ? providerProgress : null, migration: { state: migration.state, counts: migration.counts ?? null },
        discovery: accountId ? await discovery.status(accountId) : null, syncBusy: await syncBusy() };
    },
    async inventory({ db }) {
      const inv = H.inventory(await state());
      const records = await db.tx(['purchases'], 'readonly', async t => new Map(inv.accountId ?
        (await t.query('purchases', { prefix: [inv.accountId] })).map(r => [r.purchaseId, r]) : []));
      const label = (await area.get({ humbleProfileLabel: '' })).humbleProfileLabel;
      return { bound: Boolean(inv.scope), accountId: inv.accountId, accountLabel: label, purchases: inv.purchases.map(p => { const r = records.get(p.purchaseId); return { purchaseId: p.purchaseId, title: p.title, purchasedAt: p.purchasedAt, folderDate: p.folderDate, dateSource: p.dateSource, firstSeenAt: p.firstSeenAt, items: p.items,
        contentTypes: [...new Set(p.items.map(i => i.contentType))], detailsLoadedAt: r?.observedAt ?? null, detailsStatus: r?.status ?? null, verifiedFiles: r?.items?.reduce((count, item) => count + (item.files ?? item.keptFiles ?? 0), 0) ?? 0 }; }) };
    },
    async 'purchase-activity'({ db }, { kind, expectedAccount }) {
      const accountId = await account();
      if (!accountId || accountId !== expectedAccount) throw Error('The saved account changed. Review the selection again.');
      const activity = {
        open: ['queued', 'signing', 'starting', 'downloading', 'paused', 'retry-wait'],
        attention: ['review', 'failed', 'needs-signin', 'unresolved']
      };
      if (kind !== 'completed' && !Object.hasOwn(activity, kind)) throw Error('Unknown purchase activity filter.');
      if (kind === 'completed') return db.tx(['history'], 'readonly', async t =>
        [...new Set((await t.query('history', { prefix: [accountId] })).map(r => r.purchaseId))]);
      return db.tx(['queue'], 'readonly', async t => {
        const ids = new Set();
        for (const state of activity[kind]) for (const row of await t.query('queue', { index: 'state', prefix: [accountId, state] })) ids.add(row.file.purchaseId);
        return [...ids];
      });
    },
    async files({ db }, { purchaseId, itemId, expectedAccount }) {
      const inv = H.inventory(await state());
      if (!expectedAccount || expectedAccount !== inv.accountId) throw Error('The saved account changed. Review the download list again.');
      const p = inv.purchases.find(p => p.purchaseId === purchaseId);
      if (!p?.items.some(i => i.itemId === itemId && i.admitted)) return [];
      const rows = await db.tx(['files'], 'readonly', t => t.query('files', { index: 'purchase', prefix: [inv.accountId, purchaseId] }));
      return rows.filter(f => f.itemId === itemId && H.sameScope(inv.scope, f.providerRef)).map(f => ({ fileKey: f.fileKey, fileName: f.fileName, expectedSize: f.expectedSize, format: f.format, contentType: f.contentType, supplemental: f.supplemental, stale: Boolean(f.staleSince) }));
    },
    // Reads one purchase now.
    async metadata({ discovery }, { purchaseId }) {
      const inv = H.inventory(await state());
      if (!inv.scope) throw Error('Sync your Humble Library first.');
      if (!inv.purchases.some(p => p.purchaseId === purchaseId)) throw Error('This purchase is not in your saved Library.');
      const { result } = await discovery.readNow(inv.accountId, purchaseId);
      if (!result?.ok) return { ok: false, code: result?.code ?? 'transient' };
      const r = result.record;
      return { ok: true, purchaseTitle: r.purchaseTitle, items: r.items, files: r.files.length, redeemElsewhere: r.redeemElsewhere };
    },
    // Background discovery also accepts a scoped prepare request from plan review.
    async discover({ discovery }, { mode = 'new', purchaseIds = null, expectedAccount }) {
      if (!await optedIn()) throw Error('Enable Download Manager to check files.');
      const inv = H.inventory(await state());
      if (!inv.scope) throw Error('Sync your Humble Library first.');
      if (expectedAccount !== undefined && expectedAccount !== inv.accountId) throw Error('The saved account changed. Review the selection again.');
      if (purchaseIds !== null && !keyList(purchaseIds, 2000)) throw Error('Choose up to 2,000 purchases.');
      const r = await discovery.start(inv.accountId, inv.purchases.filter(p => p.items.some(i => i.admitted)).map(p => ({ purchaseId: p.purchaseId, title: p.title })), { mode, purchaseIds });
      if (!r.busy && (mode !== 'prepare' || r.marked)) runDiscovery({ discovery });
      return r;
    },
    async 'discovery-command'({ discovery }, { action, expectedAccount }) {
      const accountId = await account(); if (!accountId) throw Error('Sync your Humble Library first.');
      if (expectedAccount !== undefined && expectedAccount !== accountId) throw Error('The saved account changed. Open its availability view again.');
      if (!['pause', 'resume', 'cancel'].includes(action)) throw Error('Unknown discovery command.');
      if (action === 'resume' && !await optedIn()) throw Error('Enable Download Manager to resume file checks.');
      await discovery.command(action, accountId); if (action === 'resume') runDiscovery({ discovery }); else schedule();
      return discovery.status(accountId);
    },
    async policy({ db }) {
      const accountId = await account(); if (!accountId) throw Error('Sync your Humble Library first.');
      const saved = await savedPolicy(db, accountId);
      return { ...saved, presets: Object.fromEntries(Object.keys(P.PRESETS).map(k => [k, P.normalizeOrganization({ preset: k, root: saved.organization.root })])), layouts: P.LAYOUTS, dateFormats: P.DATE_FORMATS, nameStyles: P.NAME_STYLES };
    },
    async 'policy-set'({ db }, { organization, formats, expectedAccount }) {
      const accountId = await account(); if (!accountId) throw Error('Sync your Humble Library first.');
      if (expectedAccount !== undefined && expectedAccount !== accountId) throw Error('The saved account changed. Open its preferences again.');
      const org = P.normalizeOrganization({ root: H.ROOT, ...(organization ?? {}) }), f = D.policyOf({ ...DEFAULT_FORMATS, ...(formats ?? {}) });
      const record = { accountId, name: 'default', organization: { ...org }, formats: { ...f, redownload: false }, savedAt: new Date().toISOString() };
      await db.tx(['policies'], 'readwrite', t => t.put('policies', record));
      return savedPolicy(db, accountId);
    },
    // Where files would go under an organization policy, without saving anything.
    async preview({ db, engine }, { purchaseIds, itemIds, organization, expectedAccount }) {
      const { plan, folders } = await planFor(db, engine, { purchaseIds, itemIds, organization, expectedAccount, policy: { mode: 'all', formatModes: {}, duplicatePurchases: 'separate' } });
      const byPurchase = new Map();
      for (const e of plan.entries) if (!byPurchase.has(e.file.purchaseId)) byPurchase.set(e.file.purchaseId, e.target);
      return { folders: folders.map(f => ({ ...f, example: byPurchase.get(f.purchaseId) ?? null })) };
    },
    async plan({ db, engine }, message) {
      const { plan, folders, stale, rows, stamp, organization, duplicatePurchases } = await planFor(db, engine, message);
      return { stamp, summary: plan.summary, notes: plan.notes, unresolved: plan.unresolved, policy: plan.policy, folders, organization, duplicatePurchases,
        entries: rows.map(e => ({ ...view(e.file, stale), target: e.target, status: e.status, include: e.include, selectable: e.selectable, newCopy: e.newCopy ?? false })),
        excluded: plan.excluded.map(x => ({ ...view(x.file, stale), reason: x.reason })) };
    },
    async enqueue({ db, engine }, message) {
      const { fileKeys, label, stamp: confirmed, confirmedLarge, startNewPlan } = message;
      if (!keyList(fileKeys, 50000) || !fileKeys.length) throw Error('Choose files to download.');
      const { hclDownloadsExperimental } = await area.get({ hclDownloadsExperimental: false });
      if (!hclDownloadsExperimental || !await hasDownloadPermission() || migration.state !== 'done') throw Error('Enable downloads before starting the plan.');
      const { plan, assign, rows, stamp, accountId } = await planFor(db, engine, message), wanted = new Set(fileKeys);
      if (stamp !== confirmed) throw Error('File information or selection preferences changed. Review a new plan before downloading.');
      const chosen = rows.filter(e => wanted.has(e.file.fileKey) && e.selectable);
      if (chosen.length !== wanted.size) throw Error('Some selected files are no longer available. Review a new plan.');
      if ((chosen.length > 25 || chosen.reduce((bytes,e) => bytes + (e.file.expectedSize ?? 0), 0) > 5 * 1024 ** 3) && confirmedLarge !== true) throw Error('Confirm the large download plan first.');
      const used = new Set(chosen.map(e => e.file.purchaseId));
      return engine.enqueue(chosen.map(e => ({ file: e.file, target: e.target, ...(typeof e.newCopy === 'boolean' ? { newCopy: e.newCopy } : {}) })), { expectedAccount: accountId, validateSavedFiles: true,
        newCopy: plan.policy.redownload, folders: assign.filter(a => used.has(a.purchaseId)), label: typeof label === 'string' ? label : null, startNewPlan: startNewPlan === true });
    },
    async 'focus-humble-tab'() { return remote.focus(); },
    async 'check-humble-tab'() { return { ready: Boolean(await optedIn() && await remote.count(true)) }; },
    async 'retry-download-block'({ engine, discovery }, { expectedAccount, reason, preparation }) {
      if (!await optedIn() || !expectedAccount || await account() !== expectedAccount) throw Error('Select the saved Humble account before retrying.');
      if (reason !== 'disk-full' && !await remote.count(true)) throw Error('Reload your Humble Library tab, then check again. If it is still not found, open Humble Library in a new tab.');
      if (preparation === true && ['provider-unavailable', 'signin', 'account', 'account-unavailable', 'incompatible'].includes(reason)) {
        await discovery.unpause([reason]);
        runDiscovery({ discovery });
      } else await engine.retryBlock(reason, expectedAccount);
    },
    async command({ engine }, { action, ids, expectedAccount }) {
      if (!['pause', 'resume', 'cancel', 'retry', 'pause-all', 'resume-all', 'clear-finished', 'review-download-again', 'review-mark-complete', 'reset-safety-stop'].includes(action) || ids !== undefined && !keyList(ids, 50000)) throw Error('Unknown download command.');
      return engine.command(action, ids ?? [], { expectedAccount });
    },
    async sessions({ engine }) { const accountId = await account(); return accountId ? engine.sessions(accountId) : []; },
    async 'session-command'({ engine }, { action, sessionId, expectedAccount }) {
      if (!['release', 'hold', 'cancel'].includes(action) || typeof sessionId !== 'string') throw Error('Unknown session command.');
      return engine.sessionCommand(action, sessionId, expectedAccount);
    },
    async presence({ engine }, { fileKeys, expectedAccount }) {
      const accountId = await account();
      return accountId && (expectedAccount === undefined || expectedAccount === accountId) && keyList(fileKeys, 200) ? engine.presence(accountId, fileKeys) : {};
    },
    async 'show-completed'({ engine }, { fileKey, expectedAccount }) {
      if (!keyList([fileKey], 1) || !expectedAccount || !await engine.show(expectedAccount, fileKey)) throw Error('The browser no longer has a matching download to show.');
      return true;
    },
    async 'history-page'({ db }, { after, search, media, format, date, discrepancy, evidence, expectedAccount }) {
      const accountId = await account(), q = typeof search === 'string' ? search.slice(0, 200).toLocaleLowerCase() : '';
      if (!accountId || expectedAccount !== accountId) throw Error('The saved account changed. Open its history again.');
      if (after != null && !keyList([after], 1)) throw Error('Invalid history page.');
      const matches = r => (!q || [r.itemTitle, r.purchaseTitle, r.actualName, r.intendedName].some(x => x?.toLocaleLowerCase().includes(q))) &&
        (!media || (r.contentType ?? 'unknown') === media) && (!format || r.format === format) &&
        (!date || r.completedAt?.slice(0, 10) === date) && (!evidence || r.evidence === evidence) && (!discrepancy || r.nameDiffers);
      return db.tx(['history'], 'readonly', async t => {
        const page = [];
        let cursor = after ?? undefined, discrepancies = 0, continued = false, scanned = 0;
        for (;;) {
          const batch = await t.query('history', { prefix: [accountId], after: cursor, limit: 256 });
          for (const row of batch) {
            if (row.nameDiffers) discrepancies++;
            if (matches(row)) {
              if (page.length < 40) page.push(historyView(row));
              else continued = true;
            }
          }
          scanned += batch.length;
          if (batch.length < 256 || (after || scanned >= 50000) && continued) break;
          cursor = batch.at(-1).fileKey;
        }
        return { entries: page, after: continued ? page.at(-1).fileKey : null, discrepancies: after ? null : discrepancies, countedAll: scanned < 50000 };
      });
    },
    async history({ engine }) {
      const accountId = await account(); if (!accountId) return [];
      // Without the provider's file references or any browser file path.
      return (await engine.history(accountId, { limit: 500 })).map(historyView);
    },
    // ------------------------------------------------------------ backup locations and verification
    // Backup locations: the browser's download folder (always present) and folders a person selected
    // to check. A location is a label and the selected folder's own name; browsers do not reveal
    // absolute paths, and none is stored.
    async 'backup-locations'({ db }) {
      const accountId = await account();
      return db.tx(['locations', 'checks'], 'readonly', async t => {
        const list = await t.query('locations', {});
        if (!list.some(l => l.id === BROWSER_LOCATION)) list.unshift({ id: BROWSER_LOCATION, label: 'Browser download folder', kind: 'browser-downloads', rootName: null, createdAt: null });
        for (const l of list) l.lastCheck = accountId ? (await t.query('checks', { index: 'location', prefix: [accountId, l.id], reverse: true, limit: 1 }))[0] ?? null : null;
        return list;
      });
    },
    async 'backup-location-save'({ db }, { id, label, rootName }) {
      const clean = v => typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, 80) : '';
      if (!clean(label)) throw Error('Name the backup location.');
      if (id === BROWSER_LOCATION) throw Error('The browser download folder cannot be renamed.');
      const record = { id: typeof id === 'string' && /^[A-Za-z0-9-]{8,64}$/u.test(id) ? id : crypto.randomUUID(), label: clean(label), kind: 'selected-folder', rootName: clean(rootName) || null, createdAt: new Date().toISOString() };
      await db.tx(['locations'], 'readwrite', async t => { const prior = await t.get('locations', record.id); if (id && !prior) throw Error('This backup location was removed. Add it again as a new location.'); await t.put('locations', { ...record, createdAt: prior?.createdAt ?? record.createdAt }); });
      return record;
    },
    async 'backup-location-remove'({ db }, { id, expectedAccount }) {
      const accountId = await account();
      if (!accountId || accountId !== expectedAccount) throw Error('The saved account changed. Open the backup view again.');
      if (id === BROWSER_LOCATION || typeof id !== 'string') throw Error('This location cannot be removed.');
      // Removes the location and this account's results for it; files on disk are never touched.
      return db.tx(['locations', 'verifications', 'checks'], 'readwrite', async t => {
        let n = 0; for (const v of await t.query('verifications', { prefix: [accountId, id] })) { await t.delete('verifications', [accountId, id, v.fileKey]); n++; }
        for (const check of await t.query('checks', {index: 'location', prefix: [accountId, id]})) await t.delete('checks', check.id);
        await t.delete('locations', id); return { removed: n };
      });
    },
    // What a check of a location compares against, one page of purchases at a time: every verified
    // file of the account with its expected paths under the saved organization and the presets, the
    // names browsers gave it, its size and checksums, and the earlier result at this location.
    async 'backup-expected'({ db, engine }, { locationId, purchaseIds = null, page = 0, expectedAccount }) {
      const inv = H.inventory(await state());
      if (!inv.scope || inv.accountId !== expectedAccount) throw Error('The saved account changed. Open the backup view again.');
      if (purchaseIds !== null && !keyList(purchaseIds, 5000)) throw Error('Choose up to 5,000 purchases.');
      if (typeof locationId !== 'string' || !Number.isInteger(page) || page < 0) throw Error('Invalid backup check.');
      const wanted = purchaseIds ? new Set(purchaseIds) : null, PAGE = 150;
      const native = inv.purchases.filter(p => (!wanted || wanted.has(p.purchaseId)) && p.items.some(i => i.admitted));
      const slice = native.slice(page * PAGE, (page + 1) * PAGE), saved = await savedPolicy(db, inv.accountId);
      const files = await eligibleFiles(db, inv, slice);
      const organizations = [saved.organization, ...Object.keys(P.PRESETS).map(k => P.normalizeOrganization({ preset: k, root: saved.organization.root }))];
      const layouts = new Map(); for (const o of organizations) layouts.set(P.policyKey(o), o);
      const contexts = slice.map(purchaseContext), byPurchase = new Map();
      for (const file of files) {
        if (!byPurchase.has(file.purchaseId)) byPurchase.set(file.purchaseId, []);
        byPurchase.get(file.purchaseId).push(file);
      }
      // The name an older tool may have used for the folder: the historical order's bundle name, when
      // the reconciliation associated it and it differs from the Library's purchase name.
      const historical = slice.filter(p => p.historicalTitle && p.historicalTitle !== p.title).map(p => ({ ...purchaseContext(p), title: p.historicalTitle }));
      const paths = new Map(), filePurchase = new Map(files.map(f => [f.fileKey, f.purchaseId]));
      const addPaths = (key, org, result) => {
        const folders = new Map(result.folders.map(f => [f.purchaseId, f.folder]));
        for (const [fileKey, path] of result.paths) {
          const list = paths.get(fileKey) ?? []; if (list.some(p => p.path === path)) continue;
          // Where the purchase's own folder is in the path (null for layouts without one).
          const folder = folders.get(filePurchase.get(fileKey)), at = folder && org.layout !== 'type' ? path.split('/').indexOf(folder) : -1;
          list.push({ layout: key, path, folderAt: at > 0 ? at : null }); paths.set(fileKey, list);
        }
      };
      for (const [key, org] of layouts) {
        const add = r => { addPaths(key, org, r); addPaths(key, org, { ...r, paths: r.legacy }); };
        add(await pathsFor(db, inv.accountId, org, contexts, byPurchase, {includeLegacy: true}));
        if (historical.length) add(await pathsFor(db, inv.accountId, org, historical, byPurchase, {includeLegacy: true}));
      }
      const keys = files.map(f => f.fileKey), history = await engine.historyFor(inv.accountId, keys);
      const plan = D.plan({ files: files.map(f => D.normalizeFile(f)), policy: saved.formats, paths: new Map(files.map(f => [f.fileKey, paths.get(f.fileKey)?.[0]?.path])) });
      const chosen = new Set(plan.entries.map(e => e.file.fileKey));
      const prior = await db.tx(['verifications'], 'readonly', async t => { const m = new Map(); for (const k of keys) { const v = await t.get('verifications', [inv.accountId, locationId, k]); if (v) m.set(k, v); } return m; });
      for (const h of history.values()) if (h.intendedPath) { const list = paths.get(h.fileKey) ?? []; if (!list.some(p => p.path === h.intendedPath)) list.push({ layout: 'history', path: h.intendedPath }); paths.set(h.fileKey, list); }
      return {
        page, pages: Math.ceil(native.length / PAGE), purchases: native.length, dataEpoch: (await area.get({ [CLEARED]: null }))[CLEARED],
        files: files.map(f => ({ fileKey: f.fileKey, purchaseId: f.purchaseId, purchaseTitle: f.purchaseTitle, itemTitle: f.itemTitle, contentType: f.contentType, fileName: f.fileName, format: f.format,
          expectedSize: f.expectedSize, checksums: { md5: f.checksums?.md5 ?? null, sha1: f.checksums?.sha1 ?? null }, supplemental: f.supplemental, wanted: chosen.has(f.fileKey),
          paths: paths.get(f.fileKey) ?? [], names: [history.get(f.fileKey)?.actualName].filter(Boolean), history: history.has(f.fileKey),
          providerVersion: D.advertisedVersion(f), previous: prior.get(f.fileKey) ?? null }))
      };
    },
    // Records what a check found. Results were reviewed on the page; every file must belong to the
    // active account, and every path must be relative to the selected folder.
    // selection: { key, continuity } of the folder selection that was checked (see downloads-backup.js).
    // A checksum result is kept only against the provider checksum it was compared with, if that is
    // still the provider's checksum. A reused result is kept only if it continues an earlier match of
    // the same file in the same, established folder selection. An earlier match this check did not
    // repeat stays as earlier evidence, never as a result of this check.
    async 'backup-apply'({ db }, { locationId, check, checkId, coverage: rawCoverage, results, selection: rawSelection = null, expectedAccount, dataEpoch = null }) {
      if (dataEpoch !== (await area.get({ [CLEARED]: null }))[CLEARED]) throw Error('Download Manager data was cleared. Check the folder again.');
      const accountId = await account();
      if (!accountId || accountId !== expectedAccount) throw Error('The saved account changed. Check the folder again.');
      if (typeof locationId !== 'string' || !Array.isArray(results) || results.length > 20000) throw Error('Invalid verification results.');
      const STATES = new Set(['located', 'mismatch', 'missing', 'ambiguous', 'probable', 'needs-checksum', 'unknown']);
      const selection = rawSelection && typeof rawSelection.key === 'string' && /^[A-Za-z0-9-]{8,64}$/u.test(rawSelection.key) && SELECTION_CONTINUITY.includes(rawSelection.continuity)
        ? { key: rawSelection.key, continuity: rawSelection.continuity } : null;
      const continuous = Boolean(selection) && ['same-handle', 'same-entry'].includes(selection.continuity);
      const id = typeof check?.id === 'string' ? check.id : typeof checkId === 'string' && checkId.length <= 64 ? checkId : null;
      const coverage = check?.coverage ?? rawCoverage;
      const declared = coverage == null ? null : Bk.normalizeCoverage(coverage);
      return db.tx(['verifications', 'files', 'locations', 'checks'], 'readwrite', async t => {
        if (locationId !== BROWSER_LOCATION && !await t.get('locations', locationId)) throw Error('This backup location was removed.');
        let written = 0;
        const at = new Date().toISOString();
        for (const r of results) {
          if (!r || typeof r.fileKey !== 'string' || !STATES.has(r.state)) continue;
          // Missing is recorded only inside the coverage the person confirmed (LibraryDownloadBackup.applyCoverage).
          if (r.state === 'missing' && r.coverage !== 'confirmed') continue;
          const f = await t.get('files', [accountId, r.fileKey]); if (!f) continue;
          if (r.state === 'missing' && (f.expectedSize === 0 || check?.complete === false || declared?.mode === 'partial' ||
            (declared?.mode === 'categories' && !declared.categories.includes(f.contentType)))) continue;
          const path = r.relativePath == null ? null : Hy.relativePath(r.relativePath); if (r.relativePath != null && !path) continue;
          const localSize = Number.isSafeInteger(r.localSize) ? r.localSize : null, localModified = Number.isFinite(r.localModified) ? r.localModified : null;
          const providerVersion = D.advertisedVersion(f);
          if (r.keepInspected === true && r.providerVersion !== providerVersion) throw Error('Humble’s file information changed. Check the folder again before keeping a copy.');
          const current = r.checksum && ['md5', 'sha1'].includes(r.checksum.algorithm) ? f.checksums?.[r.checksum.algorithm]?.toLowerCase() ?? null : null;
          // A checksum result must be one the provider published for this file, compared with the
          // checksum the provider lists now: a result against an earlier provider version describes
          // another file version and is not recorded.
          if (r.checksum != null && !(current && ['match', 'mismatch'].includes(r.checksum.result) && typeof r.checksum.expected === 'string' && r.checksum.expected.toLowerCase() === current)) continue;
          let checksum = r.checksum ? { algorithm: r.checksum.algorithm, result: r.checksum.result, expected: current } : null;
          const prior = await t.get('verifications', [accountId, locationId, r.fileKey]);
          let method = checksum ? (r.method === 'reused' ? 'reused' : 'fresh') : null;
          if (method === 'reused' && !(continuous && prior?.selectionKey === selection.key && prior.checksum?.result === 'match' && prior.checksum.expected === checksum.expected &&
            prior.relativePath === path && prior.localSize === localSize && prior.localModified === localModified)) { checksum = null; method = null; }
          const earlier = checksum ? null : prior?.checksum?.result === 'match' ? { algorithm: prior.checksum.algorithm, expected: prior.checksum.expected, relativePath: prior.relativePath ?? null, observedAt: prior.observedAt ?? null, method: prior.method ?? 'fresh' } : prior?.earlier ?? null;
          const observedChecksum = path && r.method !== 'reused' ? D.localChecksum(r.observedChecksum) : null;
          const previous = prior?.acceptedCopy;
          let acceptedCopy = previous?.providerVersion === providerVersion && previous.relativePath === path && previous.localSize === localSize &&
            (!observedChecksum || D.sameLocalChecksum(observedChecksum, previous.checksum)) && checksum?.result !== 'match' ? previous : null;
          if (r.keepInspected === true && r.state === 'mismatch' && path && localSize > 0 && observedChecksum) {
            const expected = f.checksums?.[observedChecksum.algorithm]?.toLowerCase() ?? null;
            const sizeDiffers = Number.isSafeInteger(f.expectedSize) && localSize !== f.expectedSize;
            const mismatch = expected && expected !== observedChecksum.value ? {algorithm: observedChecksum.algorithm, expected, result: 'mismatch'} : null;
            if (checksum?.result !== 'match' && expected !== observedChecksum.value && (sizeDiffers || mismatch)) {
              acceptedCopy = {providerVersion, relativePath: path, localSize, checksum: observedChecksum, acceptedAt: at,
                verification: {state: 'mismatch', size: sizeDiffers ? 'mismatch' : f.expectedSize == null ? 'unknown' : 'match', checksum: checksum ?? mismatch}};
            }
          }
          await t.put('verifications', { accountId, locationId, fileKey: r.fileKey, state: r.state, reason: typeof r.reason === 'string' ? r.reason.slice(0, 40) : null, match: typeof r.match === 'string' ? r.match.slice(0, 40) : null,
            relativePath: path, localSize, localModified,
            observedChecksum, acceptedCopy,
            size: ['match', 'mismatch', 'unknown'].includes(r.size) ? r.size : 'unknown', expectedSize: f.expectedSize ?? null, checksum, method, earlier,
            selectionKey: selection?.key ?? null, continuity: selection?.continuity ?? 'unknown', coverage: r.state === 'missing' ? 'confirmed' : null,
            providerSignature: D.signature(D.normalizeFile(f)), observedAt: at, checkId: id });
          written++;
        }
        if (check && typeof check.id === 'string') await t.put('checks', { id: check.id, accountId, locationId, startedAt: typeof check.startedAt === 'string' ? check.startedAt : at, finishedAt: at,
          complete: check.complete === true, scope: typeof check.scope === 'string' ? check.scope.slice(0, 300) : null, level: ['quick', 'full', 'uncertain', 'selected'].includes(check.level) ? check.level : 'quick', continuity: selection?.continuity ?? 'unknown', coverage: Bk.normalizeCoverage(check.coverage),
          counts: check.counts && typeof check.counts === 'object' ? Object.fromEntries(Object.entries(check.counts).filter(([k, v]) => /^[a-z-]{1,30}$/u.test(k) && Number.isSafeInteger(v)).slice(0, 20)) : {} });
        return { written };
      });
    },
    // Keeps the names of purchase folders a check recognized (LibraryDownloadBackup.recognizedFolders)
    // for future downloads under the layout they were recognized in. layout: that layout's policy key.
    // An existing assignment is never replaced, and a name another purchase already has under the layout
    // is not given out again. organize: also make that layout the saved organization. Names only; the
    // checked folder is not assumed to be the browser's download directory.
    async 'backup-folders'({ db }, { layout, folders, organize = false, expectedAccount }) {
      const inv = H.inventory(await state(), { dates: false });
      if (!inv.scope || inv.accountId !== expectedAccount) throw Error('The saved account changed. Check the folder again.');
      if (!Array.isArray(folders) || folders.length > 5000) throw Error('Invalid folder list.');
      const saved = await savedPolicy(db, inv.accountId);
      const org = [saved.organization, ...Object.keys(P.PRESETS).map(k => P.normalizeOrganization({ preset: k, root: saved.organization.root }))].find(o => P.policyKey(o) === layout);
      if (!org || org.layout === 'type') throw Error('This folder layout cannot keep purchase folders.');
      const known = new Set(inv.purchases.map(p => p.purchaseId)), at = new Date().toISOString(), out = { assigned: 0, kept: 0, conflicts: 0, rejected: 0, organized: false };
      await db.tx(['folders'], 'readwrite', async t => {
        for (const x of folders) {
          if (!x || !known.has(x.purchaseId) || typeof x.folder !== 'string' || !x.folder || P.segment(x.folder, { max: P.LIMITS.segment, fallback: '' }) !== x.folder) { out.rejected++; continue; }
          const existing = await t.get('folders', [inv.accountId, layout, x.purchaseId]);
          if (existing) { if (existing.folder === x.folder) out.kept++; else out.conflicts++; continue; }
          if ((await t.query('folders', { index: 'folder', prefix: [inv.accountId, layout, P.pathKey(x.folder)] })).length) { out.conflicts++; continue; }
          await t.put('folders', { accountId: inv.accountId, policyKey: layout, purchaseId: x.purchaseId, folder: x.folder, folderKey: P.pathKey(x.folder), assignedAt: at, source: 'backup-check' });
          out.assigned++;
        }
      });
      if (organize === true && P.policyKey(saved.organization) !== layout) {
        await db.tx(['policies'], 'readwrite', async t => { const r = await t.get('policies', [inv.accountId, 'default']); await t.put('policies', { accountId: inv.accountId, name: 'default', formats: r?.formats ?? {}, ...(r ?? {}), organization: { ...org }, savedAt: at }); });
        out.organized = true;
      }
      return out;
    },
    // Whether a selected folder appears to contain files this browser downloaded at the same
    // relative places (so repairs would land there). Counts only; no browser path leaves the worker.
    async 'destination-hint'(_, { samples }) {
      if (!Array.isArray(samples) || !await hasDownloadPermission()) return { relation: 'unknown', compared: 0 };
      const done = (await chrome.downloads.search({ state: 'complete', limit: 2000, orderBy: ['-startTime'] }).catch(() => [])).filter(d => d.byExtensionId === chrome.runtime.id);
      const tails = new Set(done.map(d => String(d.filename ?? '').replace(/\\/gu, '/').toLowerCase()));
      let compared = 0, inside = 0;
      for (const s of samples.slice(0, 200)) {
        const rel = Hy.relativePath(s); if (!rel) continue; compared++;
        const tail = '/' + rel.toLowerCase();
        for (const t of tails) if (t.endsWith(tail)) { inside++; break; }
      }
      return { relation: inside ? 'contains-browser-downloads' : 'not-established', compared, matched: inside };
    },
    // ------------------------------------------------------------ portable history
    async 'history-export'({ db, engine }, { expectedAccount }) {
      const inv = H.inventory(await state());
      if (!inv.scope || inv.accountId !== expectedAccount) throw Error('The saved account changed. Open the backup view again.');
      const [history, verifications, files, locations, sourceId, saved] = await Promise.all([
        db.tx(['history'], 'readonly', t => t.query('history', { prefix: [inv.accountId] })),
        db.tx(['verifications'], 'readonly', t => t.query('verifications', { prefix: [inv.accountId] })),
        db.tx(['files'], 'readonly', async t => new Map((await t.query('files', { prefix: [inv.accountId] })).map(f => [f.fileKey, f]))),
        db.tx(['locations'], 'readonly', t => t.query('locations', {})), installationId(db), savedPolicy(db, inv.accountId)]);
      const manifest = Hy.exportManifest({ provider: H.PROVIDER, accountDigest: await accountDigest(inv.scope), sourceId, generator: { name: 'Humble Library', version: chrome.runtime.getManifest().version },
        organization: { ...saved.organization }, history, verifications, files, locations: [{ id: BROWSER_LOCATION, label: 'Browser download folder' }, ...locations] });
      return { manifest, fileName: 'humble-library-download-history-' + new Date().toISOString().slice(0, 10) + '.json', records: manifest.records.length };
    },
    async 'history-import'({ db }, { text: raw, apply = false, expectedAccount }) {
      const inv = H.inventory(await state());
      if (!inv.scope || inv.accountId !== expectedAccount) throw Error('The saved account changed. Open the backup view again.');
      if (typeof raw !== 'string') throw Error('Choose a download history file.');
      const v = Hy.validate(raw, { provider: H.PROVIDER });
      if (!v.ok) return { ok: false, error: v.error };
      const m = v.manifest, own = await installationId(db);
      const [localFiles, localHistory, existing] = await db.tx(['files', 'history', 'imports'], 'readonly', async t => {
        const files = new Map(), history = new Map(), prior = new Map();
        for (const r of m.records) {
          const f = await t.get('files', [inv.accountId, r.fileKey]); if (f) files.set(r.fileKey, f);
          const h = await t.get('history', [inv.accountId, r.fileKey]); if (h) history.set(r.fileKey, h);
          const i = await t.get('imports', [inv.accountId, r.fileKey, m.sourceId]); if (i) prior.set(r.fileKey, i);
        }
        return [files, history, prior];
      });
      const association = Hy.association(m, { accountDigest: await accountDigest(inv.scope), localFiles });
      const plan = Hy.plan(m, { existing, localFiles, localHistory });
      const review = { ok: true, source: m.sourceId === own ? 'this-installation' : 'other-installation', exportedAt: m.exportedAt, generator: m.generator, association: association.status, overlap: association.overlap,
        counts: { ...plan.counts, rejected: v.rejected.length, duplicates: v.duplicates, records: m.records.length }, rejectedReasons: v.rejected.slice(0, 50).reduce((o, r) => { o[r.reason] = (o[r.reason] ?? 0) + 1; return o; }, {}), ignoredFields: v.ignoredFields };
      if (!apply) return review;
      if (association.status !== 'same-account') throw Error('This history belongs to another Humble account. It was not imported.');
      // One transaction: an interrupted import keeps nothing, and existing records are never deleted.
      await db.tx(['imports'], 'readwrite', async t => {
        for (const op of plan.ops) await t.put('imports', { accountId: inv.accountId, fileKey: op.fileKey, sourceId: op.sourceId, exportedAt: op.exportedAt, importedAt: new Date().toISOString(),
          association: association.status, conflict: op.conflict, matched: op.matched, record: op.record });
      });
      return { ...review, applied: plan.ops.length };
    },
    // A summary of the backup for the selected scope: every eligible file under the saved formats,
    // in one evidence category each, with known bytes; evidence counts that overlap are separate.
    async 'backup-summary'({ db, engine }, { locationId = null, purchaseIds = null, trustImported = false, expectedAccount }) {
      const inv = H.inventory(await state());
      if (!inv.scope || inv.accountId !== expectedAccount) throw Error('The saved account changed. Open the backup view again.');
      if (purchaseIds !== null && !keyList(purchaseIds, 5000)) throw Error('Choose up to 5,000 purchases.');
      const wanted = purchaseIds ? new Set(purchaseIds) : null, native = inv.purchases.filter(p => (!wanted || wanted.has(p.purchaseId)) && p.items.some(i => i.admitted));
      const files = await eligibleFiles(db, inv, native), saved = await savedPolicy(db, inv.accountId);
      const plan = D.plan({ files: files.map(f => D.normalizeFile(f)), policy: saved.formats, paths: new Map(files.map(f => [f.fileKey, 'x/' + D.fileName(f.fileName)])) });
      const chosen = plan.entries.map(e => e.file.fileKey), byKey = new Map(files.map(f => [f.fileKey, f]));
      const cats = await categorize(db, engine, inv, chosen.map(k => byKey.get(k)), { mode: locationId ? 'location' : 'record', locationId, trustImported });
      // Checksum evidence: verified by the latest check (calculated then, or reused within the same
      // folder selection), or only by an earlier check that the latest one did not repeat.
      const out = { scope: purchaseIds ? 'selected-purchases' : 'whole-library', purchases: native.length, files: chosen.length, excludedByFormat: plan.excluded.length, categories: {}, bytes: {}, unknownSize: 0,
        evidence: { checksumVerified: 0, checksumFresh: 0, checksumReused: 0, checksumEarlierOnly: 0, sizeMatched: 0, located: 0, recordedCompletion: 0, imported: 0 } };
      for (const k of chosen) {
        const c = cats.get(k), f = byKey.get(k);
        out.categories[c.category] = (out.categories[c.category] ?? 0) + 1;
        out.bytes[c.category] = (out.bytes[c.category] ?? 0) + (f.expectedSize ?? 0);
        if (f.expectedSize == null) out.unknownSize++;
        const v = c.verification;
        if (v?.state === 'located' && v.checksum?.result === 'match') { out.evidence.checksumVerified++; if (v.method === 'reused') out.evidence.checksumReused++; else out.evidence.checksumFresh++; }
        else if (v?.earlier?.expected && v.earlier.expected === f.checksums?.[v.earlier.algorithm]?.toLowerCase()) out.evidence.checksumEarlierOnly++;
        if (c.verification?.size === 'match') out.evidence.sizeMatched++;
        if (v?.state === 'located') out.evidence.located++;
        if (c.history) out.evidence.recordedCompletion++;
        if (c.imported) out.evidence.imported++;
      }
      return out;
    },
    // A compatibility report for diagnosing Humble changes: response structure, counts, download
    // hosts and outcomes only. It never contains titles, file names, identifiers, links or keys.
    async diagnostics({ db, engine, discovery }) {
      const tab = await remote.send({ type: H.MESSAGE, op: 'diagnostics' }), provider = tab?.ok ? tab.report : { unavailable: tab?.code ?? 'provider-unavailable' };
      const tally = (o, k) => { o[k] = (o[k] ?? 0) + 1; return o; };
      const inv = H.inventory(await state()), accountId = inv.accountId, status = await engine.status({ states: D.STATES, limit: 5000 });
      const [records, history, snapshot] = // Every store, so the link scan below also covers stores added later.
      await db.tx(Object.keys(S.SCHEMA), 'readonly', async t => {
        const out = [];
        for (const r of accountId ? await t.query('purchases', { index: 'status', prefix: [accountId], limit: 5000 }) : []) {
          const files = await t.query('files', { index: 'purchase', prefix: [accountId, r.purchaseId] });
          out.push({ observedAt: r.observedAt, status: r.status, items: r.items.length, resolutions: r.items.reduce((o, i) => tally(o, i.resolution), {}), problems: r.items.flatMap(i => i.problems ?? []).reduce(tally, {}),
            files: files.length, stale: files.filter(f => f.staleSince).length, formats: files.reduce((o, f) => tally(o, f.contentType + ':' + f.format), {}), supplemental: files.filter(f => f.supplemental).length,
            withSize: files.filter(f => f.expectedSize !== null).length, withChecksum: files.filter(f => f.checksums?.md5 || f.checksums?.sha1).length, redeemElsewhere: r.redeemElsewhere, unparsed: r.unparsed });
        }
        const h = accountId ? await t.query('history', { index: 'completed', prefix: [accountId], limit: 5000 }) : [];
        // Every store, for the link scan below.
        const snap = {}; for (const s of Object.keys(S.SCHEMA)) snap[s] = await t.query(s, {});
        return [out, h, snap];
      });
      // Extension storage must never hold a download link: count, by store or key name only, any
      // value naming a host the provider signed links for, and any download record holding a web address.
      const hosts = new Set(['https://dl.humble.com', 'https://cdn.humble.com', ...(provider.signing ?? []).flatMap(e => Object.keys(e.shape?.hosts ?? {}))].filter(h => /^https?:\/\/[a-z0-9.-]+(?::\d+)?$/iu.test(h)));
      const linky = text => [...hosts].some(h => text.includes(h.replace(/^https?:\/\//u, ''))) || /[a-z][a-z0-9+.-]*:\/\//iu.test(text);
      const scan = async storageArea => {
        const all = storageArea ? await storageArea.get(null).catch(() => ({})) : {}, found = [];
        for (const [k, v] of Object.entries(all)) { const text = JSON.stringify(v) ?? ''; if ([...hosts].some(h => text.includes(h.replace(/^https?:\/\//u, ''))) || /^(?:dlq|dlh|dlm|dlqMeta):/u.test(k) && linky(text)) found.push(/^[A-Za-z0-9:_-]{1,60}$/u.test(k) ? k : '(other key)'); }
        return { keys: Object.keys(all).length, keysWithLinks: found.sort() };
      };
      const database = { stores: {}, storesWithLinks: [] };
      for (const [s, rows] of Object.entries(snapshot)) { database.stores[s] = rows.length; if (rows.some(r => linky(JSON.stringify(r)))) database.storesWithLinks.push(s); }
      return {
        report: {
          kind: 'humble-download-compatibility-report', version: 2, createdAt: new Date().toISOString(), browser: navigator.userAgent.match(/(Firefox|Chrome)\/[\d.]+/u)?.[0] ?? 'unknown',
          build: chrome.runtime.getManifest().version_name ?? chrome.runtime.getManifest().version, permission: await hasDownloadPermission(), providerTabs: await remote.count(), accountBound: Boolean(inv.scope), savedPurchases: inv.purchases.length,
          migration: { state: migration.state, counts: migration.counts ?? null }, discovery: accountId ? await discovery.status(accountId) : null,
          provider, details: records,
          queue: { paused: status.paused, blocked: status.blocked?.reason ?? null, safetyStop: status.safetyStop?.reason ?? null, heldSessions: status.heldSessions, counts: status.counts,
            items: status.items.map(i => ({ state: i.state, error: i.error, review: i.review?.reason ?? null, format: i.format, expectedSize: i.expectedSize, bytes: i.bytes, signings: i.signings, initiations: i.initiations, nameDiffers: i.nameDiffers })) },
          history: history.map(r => ({ evidence: r.evidence, sizeCheck: r.sizeCheck, bytes: r.bytes, expectedSize: r.expectedSize, checksumVerified: r.checksumVerified, nameDiffers: r.nameDiffers, completedAt: r.completedAt })),
          storage: { signingHostsChecked: [...hosts], local: await scan(area), session: await scan(chrome.storage.session), database }
        },
        fileName: H.ROOT + '/compatibility-report-' + new Date().toISOString().replace(/[:.]/gu, '-') + '.json'
      };
    }
  };
  const ownPage = sender => sender?.id === chrome.runtime.id && typeof sender.url === 'string' && sender.url.split(/[?#]/u)[0] === chrome.runtime.getURL('downloads.html');
  const humbleTab = sender => { try { return sender?.id === chrome.runtime.id && new URL(sender.url).origin === 'https://www.humblebundle.com' && Number.isInteger(sender.tab?.id) && sender.frameId === 0; } catch { return false; } };
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type === H.READY) {
      if (!humbleTab(sender)) return false;
      remote.register(sender.tab.id).then(() => withService(async s => {
        if (clearing || !await optedIn()) return;
        await s.engine.unblock(['provider-unavailable']);
        await s.discovery.unpause(['provider-unavailable']);
        if (await s.discovery.nextWake(await account()) !== null) runDiscovery(s);
      })).catch(() => {});
      return false;
    }
    if (message?.type === H.PROGRESS) {
      // Stage reports from the Humble tab: counts only, kept in memory, shown in the Activity view.
      if (!humbleTab(sender) || !H.STAGES.has(message.stage)) return false;
      const n = v => Number.isInteger(v) && v >= 0 && v <= 1000 ? v : 0;
      providerProgress = { stage: message.stage, done: n(message.done), total: n(message.total), at: Date.now() };
      return false;
    }
    if (message?.type !== 'HCL_DL') return false;
    if (!ownPage(sender)) { respond({ ok: false, error: 'Untrusted download request.' }); return false; }
    const handler = Object.hasOwn(handlers, message.op) ? handlers[message.op] : null;
    if (!handler) { respond({ ok: false, error: 'Unknown download request.' }); return false; }
    if (clearing) { respond({ ok: false, error: 'Download Manager data is being cleared.' }); return false; }
    const deletion = message.op === 'delete-data';
    if (deletion) clearing = true;
    requests++;
    const finish = () => { requests--; if (deletion) { clearing = false; schedule(); } };
    withService(s => handler(s, message)).then(result => { finish(); respond({ ok: true, result }); },
      error => { finish(); respond({ ok: false, error: D.redact(error?.message ?? error) }); });
    return true;
  });
  global.HumbleDownloadService = Object.freeze({ ready, remote, get migration() { return migration; } });
})(globalThis);
