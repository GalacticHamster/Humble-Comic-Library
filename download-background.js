// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Owns the download database, the queue
   and the browser's native downloads; Humble tabs only read purchases and sign individual files on
   request. Inactive until the optional "downloads" permission is granted. */
(function (global) {
  'use strict';
  const chrome = global.chrome, D = global.LibraryDownloads, H = global.HumbleDownloads, S = global.LibraryDownloadStore, P = global.LibraryDownloadPaths;
  const M = global.LibraryDownloadMigration, Dv = global.LibraryDownloadDiscovery;
  if (!chrome?.runtime || !D || !H || !S || !P || !M || !Dv) return;
  const area = chrome.storage.local, ALARM = 'hcl-downloads';
  // Development test packages set this to true so an extension test page stands in for a Humble
  // tab; release packages always talk to Humble tabs.
  const TEST_PROVIDER = false;
  const remote = TEST_PROVIDER
    ? { register: async () => {}, count: async () => 1, send: async message => (await chrome.runtime.sendMessage({ type: 'HCL_DL_TEST_PROVIDER', message }).catch(() => null)) ?? { ok: false, code: 'provider-unavailable' } }
    : H.createRemote({ tabs: chrome.tabs, session: chrome.storage.session ?? { get: async v => v, set: async () => {} } });
  const schedule = when => {
    if (!chrome.alarms) return;
    if (!when) return;
    chrome.alarms.get(ALARM).then(a => { if (!a) chrome.alarms.create(ALARM, { periodInMinutes: 1 }); }).catch(() => {});
  };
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
      get: async () => (await db.tx(['control'], 'readonly', t => t.get('control', 'provider-action'))).id ?? null,
      set: id => db.tx(['control'], 'readwrite', t => t.put('control', { key: 'provider-action', id, learnedAt: new Date().toISOString() }))
    };
    const provider = H.backgroundProvider({ area, remote, actions });
    const engine = D.createEngine({ db, downloads: null, extensionId: chrome.runtime.id, provider: { ...provider,
      acquire: async item => await syncBusy() ? { ok: false, code: 'library-sync' } : provider.acquire(item) }, schedule, account });
    const discovery = Dv.createDiscovery({ db, account, read: readPurchase });
    const service = { db, engine, discovery };
    await migrate(service);
    return service;
  })();
  ready.catch(() => {});
  const withService = fn => ready.then(fn);
  // Downloads start only after the earlier storage has moved: until then the engine sees no
  // downloads permission, so nothing is started from a half-migrated queue.
  async function migrate({ db, engine }) {
    try { migration = await M.migrate({ area, db, provider: H.PROVIDER }); }
    catch (error) { migration = { state: 'error', error: D.redact(error?.message ?? error) }; }
    const enabled = (await area.get({ hclDownloadsExperimental: false })).hclDownloadsExperimental === true;
    engine.setDownloads(migration.state === 'done' && enabled ? chrome.downloads ?? null : null);
    if (migration.state === 'done') engine.pump();
  }

  // Reads one purchase through a Humble tab and admits its files for the active account.
  async function readPurchase(accountId, purchaseId) {
    if (await syncBusy()) return { ok: false, code: 'library-sync' };
    const inv = H.inventory(await state()), purchase = inv.purchases.find(p => p.purchaseId === purchaseId);
    if (!inv.scope || inv.accountId !== accountId) return { ok: false, code: 'account' };
    if (!purchase) return { ok: false, code: 'not-in-library' };
    const reply = await remote.send({ type: H.MESSAGE, op: 'metadata', purchaseId, scope: inv.scope });
    if (!reply?.ok) return { ok: false, code: reply?.code ?? 'transient', retryAfterMs: reply?.retryAfterMs };
    // The account may have changed while the page was read.
    const now = H.inventory(await state());
    if (now.accountId !== inv.accountId || !H.sameScope(now.scope, inv.scope)) return { ok: false, code: 'account' };
    return { ok: true, record: H.admit({ purchase, detail: reply.detail, accountId: inv.accountId, scope: inv.scope, observedAt: new Date().toISOString() }) };
  }

  // Firefox replaces the downloads namespace (and drops its listeners) when the permission is
  // removed and granted again, so listen on each namespace object once.
  let listeningOn = null;
  const listen = () => { if (chrome.downloads?.onChanged && listeningOn !== chrome.downloads) { chrome.downloads.onChanged.addListener(d => { withService(s => s.engine.changed(d)).catch(() => {}); }); listeningOn = chrome.downloads; } };
  // Registered synchronously at startup so a download event can wake the background.
  if (chrome.downloads) listen();
  const updateAccess = () => withService(async s => {
    const enabled = (await area.get({ hclDownloadsExperimental: false })).hclDownloadsExperimental === true;
    s.engine.setDownloads(migration.state === 'done' && enabled ? chrome.downloads ?? null : null);
    if (enabled && migration.state === 'done' && chrome.downloads) await s.engine.pump();
  });
  const holdForPermission = () => withService(async s => {
    s.engine.setDownloads(null);
    await s.engine.command('pause-all', [], { holdWaiting: true });
  });
  chrome.permissions?.onAdded?.addListener(p => {
    if (p.permissions?.includes('downloads')) { listen(); updateAccess().catch(() => {}); }
  });
  chrome.permissions?.onRemoved?.addListener(p => { if (p.permissions?.includes('downloads')) holdForPermission().catch(() => {}); });
  const resumeAfterSync = () => withService(async s => {
    if (await syncBusy()) return;
    await s.engine.unblock(['library-sync']);
    await s.discovery.unpause(['library-sync']);
    s.discovery.run();
  });
  chrome.storage.onChanged?.addListener((changes, namespace) => {
    if (namespace === 'local' && Object.hasOwn(changes, 'hclLibraryEntitlementControl')) resumeAfterSync().catch(() => {});
    if (namespace === 'local' && changes.hclDownloadsExperimental?.newValue === false) holdForPermission().catch(() => {});
    if (namespace === 'local' && Object.hasOwn(changes, 'hclDownloadsExperimental')) updateAccess().catch(() => {});
  });
  chrome.alarms?.onAlarm.addListener(a => {
    if (a.name !== ALARM) return;
    withService(async s => {
      if (migration.state !== 'done') await migrate(s);
      await resumeAfterSync();
      s.engine.pump();
      const accountId = await account();
      if (accountId) { await s.discovery.unpause(['rate-limited']); const d = await s.discovery.status(accountId); if (d.counts.pending && !d.paused) s.discovery.run(); }
    }).catch(() => {});
  });

  // ---------------------------------------------------------------- policies and paths
  const DEFAULT_FORMATS = D.DEFAULT_POLICY;
  async function savedPolicy(db, accountId) {
    const r = await db.tx(['policies'], 'readonly', t => t.get('policies', [accountId, 'default']));
    let organization;
    try { organization = P.normalizeOrganization({ root: H.ROOT, ...(r?.organization ?? {}) }); } catch { organization = P.normalizeOrganization({ root: H.ROOT }); }
    return { organization, formats: { ...DEFAULT_FORMATS, ...(r?.formats ?? {}) }, savedAt: r?.savedAt ?? null };
  }
  // Folder names and paths for purchases under an organization policy. A purchase keeps the folder
  // it was first given under that policy; a new folder that would match another purchase's gets a
  // stable suffix. Returns the paths and the assignments still to be recorded.
  async function pathsFor(db, accountId, organization, purchases, filesByPurchase) {
    const key = P.policyKey(organization), paths = new Map(), assign = [], taken = new Map(), view = [];
    await db.tx(['folders'], 'readonly', async t => {
      for (const p of purchases) {
        const existing = await t.get('folders', [accountId, key, p.purchaseId]);
        let folder = existing?.folder ?? null, state = existing ? 'existing' : 'new';
        if (!folder) {
          folder = P.bundleFolder(p, organization);
          const clash = async f => { const k = P.pathKey(f), other = (await t.query('folders', { index: 'folder', prefix: [accountId, key, k] }))[0]; return (other && other.purchaseId !== p.purchaseId) || (taken.has(k) && taken.get(k) !== p.purchaseId); };
          if (await clash(folder)) { folder = P.withSuffix(folder, p.purchaseId, organization.bundleMax); state = 'new-with-suffix'; }
          taken.set(P.pathKey(folder), p.purchaseId);
          assign.push({ accountId, policyKey: key, purchaseId: p.purchaseId, folder });
        }
        for (const [k, v] of P.purchasePaths({ files: filesByPurchase.get(p.purchaseId) ?? [], purchase: p, policy: organization, folder }).paths) paths.set(k, v);
        view.push({ purchaseId: p.purchaseId, folder, state });
      }
    });
    return { paths, assign, folders: view, policyKey: key };
  }
  const purchaseContext = p => ({ purchaseId: p.purchaseId, title: p.title, purchasedAt: p.purchasedAt, itemKinds: p.items.reduce((o, i) => { o[i.contentType] = (o[i.contentType] ?? 0) + 1; return o; }, {}) });

  // Every plan is computed here from saved, account-checked details: pages choose purchases, files
  // and a policy, never paths, links or file facts.
  async function planFor(db, engine, { purchaseIds, itemIds, policy, organization: orgOverride, expectedAccount }) {
    if (!keyList(purchaseIds, 2000) || itemIds != null && !keyList(itemIds, 50000)) throw Error('Choose up to 2,000 purchases.');
    const inv = H.inventory(await state());
    if (!inv.scope) throw Error('Sync your Humble Library first.');
    if (expectedAccount !== undefined && expectedAccount !== inv.accountId) throw Error('The saved account changed. Review the plan again.');
    const saved = await savedPolicy(db, inv.accountId), organization = orgOverride ? P.normalizeOrganization({ root: H.ROOT, ...orgOverride }) : saved.organization;
    const ids = new Set(purchaseIds), titles = itemIds == null ? null : new Set(itemIds);
    const native = inv.purchases.filter(p => ids.has(p.purchaseId));
    const purchases = native.map(purchaseContext);
    const eligibleByPurchase = new Map(native.map(p => [p.purchaseId, new Set(p.items.filter(i => i.admitted).map(i => i.itemId))]));
    const filesByPurchase = new Map(), unresolved = [], loaded = [];
    await db.tx(['files', 'purchases'], 'readonly', async t => {
      for (const p of purchases) {
        const r = await t.get('purchases', [inv.accountId, p.purchaseId]);
        if (!r?.observedAt) {
          unresolved.push({ purchaseId: p.purchaseId, purchaseTitle: p.title, title: p.title, resolution: 'unchecked' });
          continue;
        }
        loaded.push(p.purchaseId);
        filesByPurchase.set(p.purchaseId, (await t.query('files', { index: 'purchase', prefix: [inv.accountId, p.purchaseId] }))
          .filter(f => eligibleByPurchase.get(p.purchaseId).has(f.itemId) && H.sameScope(inv.scope, f.providerRef)));
        for (const i of r.items ?? []) if (i.resolution !== 'verified' && (!titles || titles.has(i.itemId))) unresolved.push({ purchaseId: p.purchaseId, purchaseTitle: r.purchaseTitle, itemId: i.itemId, title: i.title, resolution: i.resolution, keptFiles: i.keptFiles ?? 0 });
      }
    });
    const files = [...filesByPurchase.values()].flat();
    const candidates = files.filter(f => !titles || titles.has(f.itemId)).map(f => D.normalizeFile(f));
    const keys = candidates.map(f => f.fileKey);
    const { paths, assign, folders } = await pathsFor(db, inv.accountId, organization, purchases.filter(p => filesByPurchase.has(p.purchaseId)), filesByPurchase);
    const [history, active] = await Promise.all([engine.historyFor(inv.accountId, keys), engine.openFor(inv.accountId, keys)]);
    const preference = D.policyOf({ ...saved.formats, ...(policy ?? {}) });
    const plan = D.plan({ files: candidates, policy: preference, paths, history, unresolved, active });
    const all = D.plan({ files: candidates, policy: { ...preference, mode: 'all', supplemental: true }, paths, history, unresolved, active });
    const selected = new Set(plan.entries.filter(e => e.include).map(e => e.file.fileKey));
    const rows = all.entries.map(e => ({ ...e, selectable: e.include, include: selected.has(e.file.fileKey) }));
    const digestValue = [inv.accountId, inv.scope, preference.redownload, rows.map(e => {
      const { observedAt, ...facts } = e.file;
      return [facts, e.target, e.status, e.include, e.selectable];
    })];
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(digestValue))));
    const stamp = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
    return { plan, rows, stamp, assign, folders, organization, loaded, accountId: inv.accountId, stale: new Set(files.filter(f => f.staleSince).map(f => f.fileKey)) };
  }
  const view = (f, stale) => ({ fileKey: f.fileKey, purchaseId: f.purchaseId, purchaseTitle: f.purchaseTitle, itemId: f.itemId, itemTitle: f.itemTitle, contentType: f.contentType, format: f.format, label: f.label, fileName: f.fileName, expectedSize: f.expectedSize, supplemental: f.supplemental, hasChecksum: Boolean(f.checksums.md5 || f.checksums.sha1), stale: stale.has(f.fileKey) });
  const historyView = r => ({ fileKey: r.fileKey, purchaseTitle: r.purchaseTitle, itemTitle: r.itemTitle, contentType: r.contentType, format: r.format,
    intendedPath: r.intendedPath, intendedName: r.intendedName, actualName: r.actualName, nameDiffers: r.nameDiffers, completedAt: r.completedAt,
    bytes: r.bytes, expectedSize: r.expectedSize, sizeCheck: r.sizeCheck, evidence: r.evidence });

  // ---------------------------------------------------------------- requests from this extension's pages
  const handlers = {
    async state({ engine, discovery }, { page, queueStates, summaryOnly } = {}) {
      const size = Number.isInteger(page) ? 40 : 1000;
      const s = await engine.status({ states: Array.isArray(queueStates) ? queueStates.filter(v => D.STATES.includes(v)) : D.STATES, limit: summaryOnly ? 0 : size, offset: Number.isInteger(page) ? Math.max(0, Math.min(page, 2500)) * size : 0 });
      const flag = (await area.get({ hclDownloadsExperimental: false })).hclDownloadsExperimental === true, accountId = s.activeAccount;
      return { ...s, permission: Boolean(chrome.downloads), experimental: flag, providerTabs: await remote.count(), migration: { state: migration.state, counts: migration.counts ?? null },
        discovery: accountId ? await discovery.status(accountId) : null, syncBusy: await syncBusy() };
    },
    async inventory({ db }) {
      const inv = H.inventory(await state());
      const records = await db.tx(['purchases'], 'readonly', async t => { const m = new Map(); for (const p of inv.purchases) { const r = await t.get('purchases', [inv.accountId, p.purchaseId]); if (r) m.set(p.purchaseId, r); } return m; });
      const label = (await area.get({ humbleProfileLabel: '' })).humbleProfileLabel;
      return { bound: Boolean(inv.scope), accountId: inv.accountId, accountLabel: label, purchases: inv.purchases.map(p => { const r = records.get(p.purchaseId); return { purchaseId: p.purchaseId, title: p.title, purchasedAt: p.purchasedAt, firstSeenAt: p.firstSeenAt, items: p.items,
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
      return rows.filter(f => f.itemId === itemId && H.sameScope(inv.scope, f.providerRef)).map(f => ({ fileKey: f.fileKey, fileName: f.fileName, expectedSize: f.expectedSize, format: f.format, stale: Boolean(f.staleSince) }));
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
    // Background discovery: mode new | stale | retry | all | selected (with purchaseIds).
    async discover({ discovery }, { mode = 'new', purchaseIds = null, expectedAccount }) {
      const inv = H.inventory(await state());
      if (!inv.scope) throw Error('Sync your Humble Library first.');
      if (expectedAccount !== undefined && expectedAccount !== inv.accountId) throw Error('The saved account changed. Review the selection again.');
      if (purchaseIds !== null && !keyList(purchaseIds, 2000)) throw Error('Choose up to 2,000 purchases.');
      const r = await discovery.start(inv.accountId, inv.purchases.filter(p => p.items.some(i => i.admitted)).map(p => ({ purchaseId: p.purchaseId, title: p.title })), { mode, purchaseIds });
      discovery.run(); schedule('soon');
      return r;
    },
    async 'discovery-command'({ discovery }, { action, expectedAccount }) {
      const accountId = await account(); if (!accountId) throw Error('Sync your Humble Library first.');
      if (expectedAccount !== undefined && expectedAccount !== accountId) throw Error('The saved account changed. Open its availability view again.');
      if (!['pause', 'resume', 'cancel'].includes(action)) throw Error('Unknown discovery command.');
      await discovery.command(action, accountId); if (action === 'resume') discovery.run();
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
      const record = { accountId, name: 'default', organization: { ...org }, formats: { mode: f.mode, preferences: f.preferences, supplemental: f.supplemental, keepAllPreferred: f.keepAllPreferred, selectedFormats: f.selectedFormats }, savedAt: new Date().toISOString() };
      await db.tx(['policies'], 'readwrite', t => t.put('policies', record));
      return savedPolicy(db, accountId);
    },
    // Where files would go under an organization policy, without saving anything.
    async preview({ db, engine }, { purchaseIds, itemIds, organization, expectedAccount }) {
      const { plan, folders } = await planFor(db, engine, { purchaseIds, itemIds, organization, expectedAccount, policy: { mode: 'all' } });
      const byPurchase = new Map();
      for (const e of plan.entries) if (!byPurchase.has(e.file.purchaseId)) byPurchase.set(e.file.purchaseId, e.target);
      return { folders: folders.map(f => ({ ...f, example: byPurchase.get(f.purchaseId) ?? null })) };
    },
    async plan({ db, engine }, message) {
      const { plan, folders, stale, rows, stamp, organization } = await planFor(db, engine, message);
      return { stamp, summary: plan.summary, notes: plan.notes, unresolved: plan.unresolved, policy: plan.policy, folders, organization,
        entries: rows.map(e => ({ ...view(e.file, stale), target: e.target, status: e.status, include: e.include, selectable: e.selectable })),
        excluded: plan.excluded.map(x => ({ ...view(x.file, stale), reason: x.reason })) };
    },
    async enqueue({ db, engine }, message) {
      const { fileKeys, label, stamp: confirmed, confirmedLarge } = message;
      if (!keyList(fileKeys, 50000) || !fileKeys.length) throw Error('Choose files to download.');
      const { hclDownloadsExperimental } = await area.get({ hclDownloadsExperimental: false });
      if (!hclDownloadsExperimental || !chrome.downloads || migration.state !== 'done') throw Error('Enable downloads before starting the plan.');
      const { plan, assign, rows, stamp, accountId } = await planFor(db, engine, message), wanted = new Set(fileKeys);
      if (stamp !== confirmed) throw Error('File information or selection preferences changed. Review a new plan before downloading.');
      const chosen = rows.filter(e => wanted.has(e.file.fileKey) && e.selectable);
      if (chosen.length !== wanted.size) throw Error('Some selected files are no longer available. Review a new plan.');
      if ((chosen.length > 25 || chosen.reduce((bytes,e) => bytes + (e.file.expectedSize ?? 0), 0) > 5 * 1024 ** 3) && confirmedLarge !== true) throw Error('Confirm the large download plan first.');
      const used = new Set(chosen.map(e => e.file.purchaseId));
      return engine.enqueue(chosen.map(e => ({ file: e.file, target: e.target })), { expectedAccount: accountId, validateSavedFiles: true,
        newCopy: plan.policy.redownload, folders: assign.filter(a => used.has(a.purchaseId)), label: typeof label === 'string' ? label : null });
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
    // A compatibility report for diagnosing Humble changes: response structure, counts, download
    // hosts and outcomes only. It never contains titles, file names, identifiers, links or keys.
    async diagnostics({ db, engine, discovery }) {
      const tab = await remote.send({ type: H.MESSAGE, op: 'diagnostics' }), provider = tab?.ok ? tab.report : { unavailable: tab?.code ?? 'provider-unavailable' };
      const tally = (o, k) => { o[k] = (o[k] ?? 0) + 1; return o; };
      const inv = H.inventory(await state()), accountId = inv.accountId, status = await engine.status({ states: D.STATES, limit: 5000 });
      const [records, history, snapshot] = await db.tx(['purchases', 'files', 'history', 'queue', 'attempts', 'sessions', 'policies', 'folders', 'control'], 'readonly', async t => {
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
          build: chrome.runtime.getManifest().version_name ?? chrome.runtime.getManifest().version, permission: Boolean(chrome.downloads), providerTabs: await remote.count(), accountBound: Boolean(inv.scope), savedPurchases: inv.purchases.length,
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
      remote.register(sender.tab.id).then(() => withService(async s => { await s.engine.unblock(['provider-unavailable']); await s.discovery.unpause(['provider-unavailable']); s.discovery.run(); })).catch(() => {});
      return false;
    }
    if (message?.type !== 'HCL_DL') return false;
    if (!ownPage(sender)) { respond({ ok: false, error: 'Untrusted download request.' }); return false; }
    const handler = Object.hasOwn(handlers, message.op) ? handlers[message.op] : null;
    if (!handler) { respond({ ok: false, error: 'Unknown download request.' }); return false; }
    withService(s => handler(s, message)).then(result => respond({ ok: true, result }), error => respond({ ok: false, error: D.redact(error?.message ?? error) }));
    return true;
  });
  global.HumbleDownloadService = Object.freeze({ ready, remote, get migration() { return migration; } });
})(globalThis);
