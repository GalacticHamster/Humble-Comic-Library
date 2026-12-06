// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Background side of download management (experimental). Owns the queue and the browser's native
   downloads; Humble tabs only sign individual files on request. Inactive until the optional
   "downloads" permission is granted. */
(function (global) {
  'use strict';
  const chrome = global.chrome, D = global.LibraryDownloads, H = global.HumbleDownloads;
  if (!chrome?.runtime || !D || !H) return;
  const area = chrome.storage.local, ALARM = 'hcl-downloads', META = 'dlm:' + H.PROVIDER;
  // Development test packages set this to true so an extension test page stands in for a Humble
  // tab; release packages always talk to Humble tabs.
  const TEST_PROVIDER = false;
  const remote = TEST_PROVIDER
    ? { register: async () => {}, count: async () => 1, send: async message => (await chrome.runtime.sendMessage({ type: 'HCL_DL_TEST_PROVIDER', message }).catch(() => null)) ?? { ok: false, code: 'provider-unavailable' } }
    : H.createRemote({ tabs: chrome.tabs, session: chrome.storage.session ?? { get: async v => v, set: async () => {} } });
  const metadata = D.createShardedMap(area, META, 64);
  const schedule = when => {
    if (!chrome.alarms) return;
    if (!when) { chrome.alarms.clear(ALARM).catch?.(() => {}); return; }
    chrome.alarms.get(ALARM).then(a => { if (!a) chrome.alarms.create(ALARM, { periodInMinutes: 1 }); }).catch(() => {});
  };
  const engine = D.createEngine({
    area, downloads: chrome.downloads ?? null, extensionId: chrome.runtime.id, provider: H.backgroundProvider({ area, remote }), schedule,
    account: async () => (await area.get({ humbleAccountId: null })).humbleAccountId
  });
  // Firefox replaces the downloads namespace (and drops its listeners) when the permission is
  // removed and granted again, so listen on each namespace object once.
  let listeningOn = null;
  const listen = () => { if (chrome.downloads?.onChanged && listeningOn !== chrome.downloads) { chrome.downloads.onChanged.addListener(d => { engine.changed(d); }); listeningOn = chrome.downloads; } };
  // Registered synchronously at startup so a download event can wake the background.
  if (chrome.downloads) { listen(); engine.pump(); }
  chrome.permissions?.onAdded?.addListener(p => { if (p.permissions?.includes('downloads')) { listen(); engine.setDownloads(chrome.downloads); engine.reconcile(); } });
  chrome.permissions?.onRemoved?.addListener(p => { if (p.permissions?.includes('downloads')) engine.setDownloads(null); });
  chrome.alarms?.onAlarm.addListener(a => { if (a.name === ALARM) engine.pump(); });

  const ownPage = sender => sender?.id === chrome.runtime.id && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
  const humbleTab = sender => { try { return sender?.id === chrome.runtime.id && new URL(sender.url).origin === 'https://www.humblebundle.com' && Number.isInteger(sender.tab?.id) && sender.frameId === 0; } catch { return false; } };
  const state = () => area.get(H.STATE_KEYS);
  // Saved download details for the active account only.
  async function savedDetails(accountId, purchaseIds) {
    const map = await metadata.load();
    return purchaseIds.map(id => map.get(id)).filter(r => r && r.accountId === accountId);
  }
  // Every plan is computed here from saved, account-checked details: pages choose purchases, files
  // and a policy, never paths, links or file facts.
  async function planFor({ purchaseIds, policy }) {
    if (!Array.isArray(purchaseIds) || purchaseIds.length > 2000 || purchaseIds.some(v => typeof v !== 'string')) throw Error('Choose up to 2,000 purchases.');
    const inv = H.inventory(await state());
    if (!inv.scope) throw Error('Sync your Humble Library first.');
    const details = await savedDetails(inv.accountId, purchaseIds), files = [], unresolved = [];
    for (const d of details) {
      for (const f of d.files) files.push(f);
      for (const i of d.items) if (i.resolution !== 'verified') unresolved.push({ purchaseId: d.purchaseId, purchaseTitle: d.purchaseTitle, itemId: i.itemId, title: i.title, resolution: i.resolution });
    }
    const status = await engine.status(), active = new Set(status.items.filter(i => !['completed', 'failed', 'cancelled', 'unresolved'].includes(i.state) && i.accountId === inv.accountId).map(i => i.fileKey));
    const history = await engine.history();
    return { plan: D.plan({ files, policy, history: new Map([...history].filter(([, r]) => r.accountId === inv.accountId)), unresolved, root: H.ROOT, active }), loaded: details.map(d => d.purchaseId) };
  }
  const view = f => ({ fileKey: f.fileKey, purchaseId: f.purchaseId, purchaseTitle: f.purchaseTitle, itemId: f.itemId, itemTitle: f.itemTitle, contentType: f.contentType, format: f.format, label: f.label, fileName: f.fileName, expectedSize: f.expectedSize, supplemental: f.supplemental, hasChecksum: Boolean(f.checksums.md5 || f.checksums.sha1) });
  const handlers = {
    async state() {
      const s = await engine.status(), flag = (await area.get({ hclDownloadsExperimental: false })).hclDownloadsExperimental === true;
      return { ...s, permission: Boolean(chrome.downloads), experimental: flag, providerTabs: await remote.count() };
    },
    async inventory() {
      const inv = H.inventory(await state()), saved = await metadata.load();
      return { bound: Boolean(inv.scope), purchases: inv.purchases.map(p => ({ purchaseId: p.purchaseId, title: p.title, purchasedAt: p.purchasedAt, firstSeenAt: p.firstSeenAt, items: p.items.length,
        contentTypes: [...new Set(p.items.map(i => i.contentType))], detailsLoadedAt: saved.get(p.purchaseId)?.accountId === inv.accountId ? saved.get(p.purchaseId).observedAt : null })) };
    },
    async metadata({ purchaseId }) {
      const inv = H.inventory(await state()), purchase = inv.purchases.find(p => p.purchaseId === purchaseId);
      if (!inv.scope) throw Error('Sync your Humble Library first.');
      if (!purchase) throw Error('This purchase is not in your saved Humble Library.');
      const reply = await remote.send({ type: H.MESSAGE, op: 'metadata', purchaseId, scope: inv.scope });
      if (!reply?.ok) return { ok: false, code: reply?.code ?? 'transient' };
      // The account may have changed while the page was read.
      const now = H.inventory(await state());
      if (now.accountId !== inv.accountId || !H.sameScope(now.scope, inv.scope)) return { ok: false, code: 'account' };
      const record = H.admit({ purchase, detail: reply.detail, accountId: inv.accountId, scope: inv.scope, observedAt: new Date().toISOString() });
      (await metadata.load()).set(purchaseId, record); await metadata.write([purchaseId]);
      return { ok: true, purchaseTitle: record.purchaseTitle, items: record.items, files: record.files.length, redeemElsewhere: record.redeemElsewhere };
    },
    async plan(message) {
      const { plan } = await planFor(message);
      return { summary: plan.summary, notes: plan.notes, unresolved: plan.unresolved, policy: plan.policy,
        entries: plan.entries.map(e => ({ ...view(e.file), target: e.target, status: e.status, include: e.include })),
        excluded: plan.excluded.map(x => ({ ...view(x.file), reason: x.reason })) };
    },
    async enqueue({ purchaseIds, policy, fileKeys }) {
      if (!Array.isArray(fileKeys) || fileKeys.length > 50000) throw Error('Choose files to download.');
      const { plan } = await planFor({ purchaseIds, policy }), wanted = new Set(fileKeys);
      const chosen = plan.entries.filter(e => wanted.has(e.file.fileKey) && (e.include || plan.policy.redownload));
      return engine.enqueue(chosen.map(e => ({ file: e.file, target: e.target })), { redownload: plan.policy.redownload });
    },
    async command({ action, ids }) {
      if (!['pause', 'resume', 'cancel', 'retry', 'pause-all', 'resume-all', 'clear-finished'].includes(action) || ids !== undefined && (!Array.isArray(ids) || ids.length > 50000)) throw Error('Unknown download command.');
      return engine.command(action, ids ?? []);
    },
    async presence({ fileKeys }) { return engine.presence(Array.isArray(fileKeys) ? fileKeys.filter(k => typeof k === 'string') : []); },
    // A compatibility report for diagnosing Humble changes: response structure, counts, download
    // hosts and outcomes only. It never contains titles, file names, identifiers, links or keys.
    async diagnostics() {
      const tab = await remote.send({ type: H.MESSAGE, op: 'diagnostics' }), provider = tab?.ok ? tab.report : { unavailable: tab?.code ?? 'provider-unavailable' };
      const tally = (o, k) => { o[k] = (o[k] ?? 0) + 1; return o; };
      const inv = H.inventory(await state()), saved = await metadata.load(), status = await engine.status(), history = await engine.history();
      const records = [...saved.values()].filter(r => r.accountId === inv.accountId).map(r => ({
        observedAt: r.observedAt, items: r.items.length, resolutions: r.items.reduce((o, i) => tally(o, i.resolution), {}), problems: r.items.flatMap(i => i.problems).reduce(tally, {}),
        files: r.files.length, formats: r.files.reduce((o, f) => tally(o, f.contentType + ':' + f.format), {}), supplemental: r.files.filter(f => f.supplemental).length,
        withSize: r.files.filter(f => f.expectedSize !== null).length, withChecksum: r.files.filter(f => f.checksums.md5 || f.checksums.sha1).length, redeemElsewhere: r.redeemElsewhere, unparsed: r.unparsed }));
      // Extension storage must never hold a download link: count, by key name only, any stored value
      // naming a host the provider signed links for, and any download record holding a web address.
      const hosts = new Set(['https://dl.humble.com', ...(provider.signing ?? []).flatMap(e => Object.keys(e.shape?.hosts ?? {}))].filter(h => /^https?:\/\/[a-z0-9.-]+(?::\d+)?$/iu.test(h)));
      const scan = async storageArea => {
        const all = storageArea ? await storageArea.get(null).catch(() => ({})) : {}, found = [];
        for (const [k, v] of Object.entries(all)) {
          const text = JSON.stringify(v) ?? '';
          if ([...hosts].some(h => text.includes(h.replace(/^https?:\/\//u, ''))) || /^(?:dlq|dlh|dlm|dlqMeta):/u.test(k) && /[a-z][a-z0-9+.-]*:\/\//iu.test(text)) found.push(/^[A-Za-z0-9:_-]{1,60}$/u.test(k) ? k : '(other key)');
        }
        return { keys: Object.keys(all).length, keysWithLinks: found.sort() };
      };
      return {
        report: {
          kind: 'humble-download-compatibility-report', version: 1, createdAt: new Date().toISOString(), browser: navigator.userAgent.match(/(Firefox|Chrome)\/[\d.]+/u)?.[0] ?? 'unknown',
          build: chrome.runtime.getManifest().version_name ?? chrome.runtime.getManifest().version, permission: Boolean(chrome.downloads), providerTabs: await remote.count(), accountBound: Boolean(inv.scope), savedPurchases: inv.purchases.length,
          provider, details: records,
          queue: { paused: status.paused, blocked: status.blocked?.reason ?? null, counts: status.counts,
            items: status.items.map(i => ({ state: i.state, error: i.error, format: i.format, expectedSize: i.expectedSize, bytes: i.bytes, attempts: i.attempts })) },
          history: [...history.values()].filter(r => r.accountId === inv.accountId).map(r => ({ evidence: r.evidence, sizeCheck: r.sizeCheck, bytes: r.bytes, expectedSize: r.expectedSize, checksumVerified: r.checksumVerified, renamedByBrowser: r.renamedByBrowser, completedAt: r.completedAt })),
          storage: { signingHostsChecked: [...hosts], local: await scan(area), session: await scan(chrome.storage.session) }
        },
        fileName: H.ROOT + '/compatibility-report-' + new Date().toISOString().replace(/[:.]/gu, '-') + '.json'
      };
    },
    async history() {
      const accountId = (await area.get({ humbleAccountId: null })).humbleAccountId, all = await engine.history();
      // Without the provider's file references or any browser file path.
      return [...all.values()].filter(r => r.accountId === accountId).sort((a, b) => b.completedAt.localeCompare(a.completedAt)).slice(0, 500)
        .map(r => ({ fileKey: r.fileKey, purchaseTitle: r.purchaseTitle, itemTitle: r.itemTitle, target: r.target, completedAt: r.completedAt, bytes: r.bytes, expectedSize: r.expectedSize, sizeCheck: r.sizeCheck, evidence: r.evidence, renamedByBrowser: r.renamedByBrowser }));
    }
  };
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type === H.READY) {
      if (!humbleTab(sender)) return false;
      remote.register(sender.tab.id).then(() => engine.unblock(['provider-unavailable'])).catch(() => {});
      return false;
    }
    if (message?.type !== 'HCL_DL') return false;
    if (!ownPage(sender)) { respond({ ok: false, error: 'Untrusted download request.' }); return false; }
    const handler = Object.hasOwn(handlers, message.op) ? handlers[message.op] : null;
    if (!handler) { respond({ ok: false, error: 'Unknown download request.' }); return false; }
    handler(message).then(result => respond({ ok: true, result }), error => respond({ ok: false, error: D.redact(error?.message ?? error) }));
    return true;
  });
  global.HumbleDownloadService = Object.freeze({ engine, remote, metadata });
})(globalThis);
