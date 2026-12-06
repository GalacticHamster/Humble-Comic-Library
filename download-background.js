// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Background side of download management (experimental). Owns the download database, the queue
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

  // ---------------------------------------------------------------- database, migration, engine
  // Opened once per background start. Listeners are registered synchronously below and wait for it.
  let migration = { state: 'pending' };
  const ready = (async () => {
    const db = await S.indexedDB(global.indexedDB, 'hcl-downloads-' + H.PROVIDER);
    const actions = {
      get: async () => (await db.tx(['control'], 'readonly', t => t.get('control', 'provider-action'))).id ?? null,
      set: id => db.tx(['control'], 'readwrite', t => t.put('control', { key: 'provider-action', id, learnedAt: new Date().toISOString() }))
    };
    const engine = D.createEngine({ db, downloads: null, extensionId: chrome.runtime.id, provider: H.backgroundProvider({ area, remote, actions }), schedule, account });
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
    engine.setDownloads(migration.state === 'done' ? chrome.downloads ?? null : null);
    if (migration.state === 'done') engine.pump();
  }

  // Reads one purchase through a Humble tab and admits its files for the active account.
  async function readPurchase(accountId, purchaseId) {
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
  chrome.permissions?.onAdded?.addListener(p => { if (p.permissions?.includes('downloads')) { listen(); withService(s => { if (migration.state === 'done') { s.engine.setDownloads(chrome.downloads); s.engine.reconcile(); } }); } });
  chrome.permissions?.onRemoved?.addListener(p => { if (p.permissions?.includes('downloads')) withService(s => s.engine.setDownloads(null)); });
  chrome.alarms?.onAlarm.addListener(a => {
    if (a.name !== ALARM) return;
    withService(async s => {
      if (migration.state !== 'done') await migrate(s);
      s.engine.pump();
      const accountId = await account();
      if (accountId) { await s.discovery.unpause(['rate-limited']); const d = await s.discovery.status(accountId); if (d.counts.pending && !d.paused) s.discovery.run(); }
    }).catch(() => {});
  });

  // ---------------------------------------------------------------- policies and paths
  const DEFAULT_FORMATS = { mode: 'preferred', supplemental: true, keepAllPreferred: [], selectedFormats: [] };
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
  async function planFor(db, engine, { purchaseIds, policy, organization: orgOverride }) {
    if (!Array.isArray(purchaseIds) || purchaseIds.length > 2000 || purchaseIds.some(v => typeof v !== 'string')) throw Error('Choose up to 2,000 purchases.');
    const inv = H.inventory(await state());
    if (!inv.scope) throw Error('Sync your Humble Library first.');
    const saved = await savedPolicy(db, inv.accountId), organization = orgOverride ? P.normalizeOrganization({ root: H.ROOT, ...orgOverride }) : saved.organization;
    const purchases = inv.purchases.filter(p => purchaseIds.includes(p.purchaseId)).map(purchaseContext);
    const filesByPurchase = new Map(), unresolved = [], loaded = [];
    await db.tx(['files', 'purchases'], 'readonly', async t => {
      for (const p of purchases) {
        const r = await t.get('purchases', [inv.accountId, p.purchaseId]);
        if (!r?.observedAt) continue;
        loaded.push(p.purchaseId);
        filesByPurchase.set(p.purchaseId, await t.query('files', { index: 'purchase', prefix: [inv.accountId, p.purchaseId] }));
        for (const i of r.items) if (i.resolution !== 'verified') unresolved.push({ purchaseId: p.purchaseId, purchaseTitle: r.purchaseTitle, itemId: i.itemId, title: i.title, resolution: i.resolution, keptFiles: i.keptFiles ?? 0 });
      }
    });
    const files = [...filesByPurchase.values()].flat(), keys = files.map(f => f.fileKey);
    const { paths, assign, folders } = await pathsFor(db, inv.accountId, organization, purchases.filter(p => filesByPurchase.has(p.purchaseId)), filesByPurchase);
    const [history, active] = await Promise.all([engine.historyFor(inv.accountId, keys), engine.openFor(inv.accountId, keys)]);
    const plan = D.plan({ files: files.map(f => D.normalizeFile(f)), policy: { ...saved.formats, ...(policy ?? {}) }, paths, history, unresolved, active });
    return { plan, assign, folders, organization, loaded, accountId: inv.accountId, stale: new Set(files.filter(f => f.staleSince).map(f => f.fileKey)) };
  }
  const view = (f, stale) => ({ fileKey: f.fileKey, purchaseId: f.purchaseId, purchaseTitle: f.purchaseTitle, itemId: f.itemId, itemTitle: f.itemTitle, contentType: f.contentType, format: f.format, label: f.label, fileName: f.fileName, expectedSize: f.expectedSize, supplemental: f.supplemental, hasChecksum: Boolean(f.checksums.md5 || f.checksums.sha1), stale: stale.has(f.fileKey) });

  // ---------------------------------------------------------------- requests from this extension's pages
  const handlers = {
    async state({ db, engine, discovery }) {
      // Open entries and the most recent finished ones.
      const s = await engine.status({ states: D.STATES, limit: 1000 }), flag = (await area.get({ hclDownloadsExperimental: false })).hclDownloadsExperimental === true, accountId = await account();
      return { ...s, permission: Boolean(chrome.downloads), experimental: flag, providerTabs: await remote.count(), migration: { state: migration.state, counts: migration.counts ?? null },
        discovery: accountId ? await discovery.status(accountId) : null, lastError: engine.lastError };
    },
    async inventory({ db }) {
      const inv = H.inventory(await state());
      const records = await db.tx(['purchases'], 'readonly', async t => { const m = new Map(); for (const p of inv.purchases) { const r = await t.get('purchases', [inv.accountId, p.purchaseId]); if (r) m.set(p.purchaseId, r); } return m; });
      return { bound: Boolean(inv.scope), purchases: inv.purchases.map(p => { const r = records.get(p.purchaseId); return { purchaseId: p.purchaseId, title: p.title, purchasedAt: p.purchasedAt, firstSeenAt: p.firstSeenAt, items: p.items.length,
        contentTypes: [...new Set(p.items.map(i => i.contentType))], detailsLoadedAt: r?.observedAt ?? null, detailsStatus: r?.status ?? null }; }) };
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
    async discover({ discovery }, { mode = 'new', purchaseIds = null }) {
      const inv = H.inventory(await state());
      if (!inv.scope) throw Error('Sync your Humble Library first.');
      const r = await discovery.start(inv.accountId, inv.purchases.map(p => ({ purchaseId: p.purchaseId, title: p.title })), { mode, purchaseIds: Array.isArray(purchaseIds) ? purchaseIds.filter(v => typeof v === 'string').slice(0, 100000) : null });
      discovery.run(); schedule('soon');
      return r;
    },
    async 'discovery-command'({ discovery }, { action }) {
      const accountId = await account(); if (!accountId) throw Error('Sync your Humble Library first.');
      if (!['pause', 'resume', 'cancel'].includes(action)) throw Error('Unknown discovery command.');
      await discovery.command(action, accountId); if (action === 'resume') discovery.run();
      return discovery.status(accountId);
    },
    async policy({ db }) {
      const accountId = await account(); if (!accountId) throw Error('Sync your Humble Library first.');
      const saved = await savedPolicy(db, accountId);
      return { ...saved, presets: Object.fromEntries(Object.keys(P.PRESETS).map(k => [k, P.normalizeOrganization({ preset: k, root: saved.organization.root })])), layouts: P.LAYOUTS, dateFormats: P.DATE_FORMATS, nameStyles: P.NAME_STYLES };
    },
    async 'policy-set'({ db }, { organization, formats }) {
      const accountId = await account(); if (!accountId) throw Error('Sync your Humble Library first.');
      const org = P.normalizeOrganization({ root: H.ROOT, ...(organization ?? {}) }), f = D.policyOf({ ...DEFAULT_FORMATS, ...(formats ?? {}) });
      const record = { accountId, name: 'default', organization: { ...org }, formats: { mode: f.mode, supplemental: f.supplemental, keepAllPreferred: f.keepAllPreferred, selectedFormats: f.selectedFormats }, savedAt: new Date().toISOString() };
      await db.tx(['policies'], 'readwrite', t => t.put('policies', record));
      return savedPolicy(db, accountId);
    },
    // Where files would go under an organization policy, without saving anything.
    async preview({ db, engine }, { purchaseIds, organization }) {
      const { plan, folders } = await planFor(db, engine, { purchaseIds, organization, policy: { mode: 'all' } });
      const byPurchase = new Map();
      for (const e of plan.entries) if (!byPurchase.has(e.file.purchaseId)) byPurchase.set(e.file.purchaseId, e.target);
      return { folders: folders.map(f => ({ ...f, example: byPurchase.get(f.purchaseId) ?? null })) };
    },
    async plan({ db, engine }, message) {
      const { plan, folders, stale } = await planFor(db, engine, message);
      return { summary: plan.summary, notes: plan.notes, unresolved: plan.unresolved, policy: plan.policy, folders,
        entries: plan.entries.map(e => ({ ...view(e.file, stale), target: e.target, status: e.status, include: e.include })),
        excluded: plan.excluded.map(x => ({ ...view(x.file, stale), reason: x.reason })) };
    },
    async enqueue({ db, engine }, { purchaseIds, policy, fileKeys, label }) {
      if (!Array.isArray(fileKeys) || fileKeys.length > 50000) throw Error('Choose files to download.');
      const { plan, assign } = await planFor(db, engine, { purchaseIds, policy }), wanted = new Set(fileKeys);
      const chosen = plan.entries.filter(e => wanted.has(e.file.fileKey) && (e.include || plan.policy.redownload));
      const used = new Set(chosen.map(e => e.file.purchaseId));
      return engine.enqueue(chosen.map(e => ({ file: e.file, target: e.target })), { newCopy: plan.policy.redownload, folders: assign.filter(a => used.has(a.purchaseId)), label: typeof label === 'string' ? label : null });
    },
    async command({ engine }, { action, ids }) {
      if (!['pause', 'resume', 'cancel', 'retry', 'pause-all', 'resume-all', 'clear-finished', 'review-download-again', 'review-mark-complete', 'reset-safety-stop'].includes(action) || ids !== undefined && (!Array.isArray(ids) || ids.length > 50000)) throw Error('Unknown download command.');
      return engine.command(action, ids ?? []);
    },
    async sessions({ engine }) { const accountId = await account(); return accountId ? engine.sessions(accountId) : []; },
    async 'session-command'({ engine }, { action, sessionId }) {
      if (!['release', 'hold', 'cancel'].includes(action) || typeof sessionId !== 'string') throw Error('Unknown session command.');
      const accountId = await account(), mine = accountId ? (await engine.sessions(accountId)).some(s => s.id === sessionId) : false;
      if (!mine) throw Error('This download session belongs to another account.');
      return engine.sessionCommand(action, sessionId);
    },
    async presence({ engine }, { fileKeys }) { const accountId = await account(); return accountId ? engine.presence(accountId, Array.isArray(fileKeys) ? fileKeys.filter(k => typeof k === 'string') : []) : {}; },
    async history({ engine }) {
      const accountId = await account(); if (!accountId) return [];
      // Without the provider's file references or any browser file path.
      return (await engine.history(accountId, { limit: 500 })).map(r => ({ fileKey: r.fileKey, purchaseTitle: r.purchaseTitle, itemTitle: r.itemTitle, intendedPath: r.intendedPath, intendedName: r.intendedName, actualName: r.actualName, nameDiffers: r.nameDiffers,
        completedAt: r.completedAt, bytes: r.bytes, expectedSize: r.expectedSize, sizeCheck: r.sizeCheck, evidence: r.evidence }));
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
  const ownPage = sender => sender?.id === chrome.runtime.id && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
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
