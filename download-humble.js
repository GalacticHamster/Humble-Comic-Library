// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Humble adapter for download management. Everything Humble-specific lives here: which saved
   purchases may be downloaded, reading a purchase's download details from the signed-in Library,
   finding the page's current signing action, and asking Humble for a short-lived link to one file.
   Requests run in a Humble tab's content script with the browser's own session, exactly like the
   Library sync: no cookies are read, and no credentials, keys or links are stored. */
(function (global) {
  'use strict';
  const D = () => global.LibraryDownloads, E = () => global.HumbleLibraryEntitlements;
  const PROVIDER = 'humble', ROOT = 'Humble Library', MESSAGE = 'HCL_DL_PROVIDER', READY = 'HCL_DL_PROVIDER_READY';
  const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const KEY = /^[A-Za-z0-9][A-Za-z0-9:._~-]{0,199}$/u;
  const key = v => typeof v === 'string' && KEY.test(v) ? v : null;
  const int = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
  const fail = (code, message) => Object.assign(Error(message ?? code), { code });

  // Hosts accepted for signed download links. Development test packages replace this list with a
  // local origin; release code accepts HTTPS Humble download hosts only.
  const TEST_ORIGINS = Object.freeze([]);
  function allowUrl(url) {
    if (TEST_ORIGINS.includes(url.origin)) return true;
    return url.protocol === 'https:' && url.port === '' && (url.hostname === 'dl.humble.com' || url.hostname.endsWith('.humble.com') || url.hostname.endsWith('.humblebundle.com'));
  }

  // ------------------------------------------------------------ inventory admission
  // Downloadable purchases come from HB's existing Library observations for the active saved account,
  // never from a second inventory. Download availability never changes ownership records.
  const CONTENT = new Set(['book', 'comic', 'audiobook', 'video', 'software', 'game']);
  function inventory(state) {
    const ent = E(), accountId = state.humbleAccountId ?? null;
    const scope = accountId ? ent.collection(state.libraryEntitlements ?? undefined).scopes.find(s => s.localAccountId !== null && s.localAccountId === accountId) : null;
    if (!scope) return { accountId, scope: null, purchases: [] };
    const kinds = ent.historicalKinds([...(state.libraryItems ?? []), ...(state.historicalLibraryItems ?? [])]), dates = ent.orderDates(scope), purchases = new Map();
    for (const r of scope.observations) {
      let p = purchases.get(r.parentId);
      if (!p) purchases.set(r.parentId, p = { purchaseId: r.parentId, title: r.parentTitle ?? null, purchasedAt: dates.get(r.parentId)?.purchasedAt ?? null, firstSeenAt: null, items: [], otherEntitlements: 0 });
      if (!p.title && r.parentTitle) p.title = r.parentTitle;
      if (r.firstObservedAt && (!p.firstSeenAt || r.firstObservedAt < p.firstSeenAt)) p.firstSeenAt = r.firstObservedAt;
      if (r.namespace !== 'download_drm_free') { p.otherEntitlements++; continue; }
      const kind = ent.resolvedMedia(r, kinds, state.mediaTypeOverrides);
      p.items.push({ itemId: r.nativeId, title: r.title, contentType: CONTENT.has(kind) ? kind : 'unknown', admitted: r.purchaseStatus === 'purchased' });
    }
    const list = [...purchases.values()].filter(p => p.items.length).sort((a, b) => String(a.title ?? '').localeCompare(String(b.title ?? '')) || (a.purchaseId < b.purchaseId ? -1 : 1));
    return { accountId, scope: { principalId: scope.principalId, userId: scope.userId }, purchases: list };
  }
  const sameScope = (a, b) => object(a) && object(b) && a.principalId === b.principalId && a.userId === b.userId;

  // ------------------------------------------------------------ detail parsing
  const providerText = v => typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 300) : '';
  // The unsigned relative path Humble keys a file's signed link by. Absolute links, traversal and
  // odd characters are refused: such a file stays unresolved rather than being guessed.
  function relativeLink(v) {
    if (typeof v !== 'string' || !v || v.length > 1000 || /^[a-z][a-z0-9+.-]*:|^\/\/|^\/|\\|[\u0000-\u001f\u007f]/iu.test(v)) return null;
    if (v.split('/').some(s => !s || s === '.' || s === '..')) return null;
    return v;
  }
  const NAMED = /\b(epub|pdf|mobi|azw3|prc|cbz|cbr|mp3|m4b|m4a|aac|flac|ogg|opus|wav|mp4|mkv|mov|m4v|webm)\b/iu;
  function formatOf(label, link) {
    const ext = (/\.([A-Za-z0-9]{1,12})$/u.exec(link.split('/').at(-1) ?? '')?.[1] ?? '').toLowerCase();
    const named = (NAMED.exec(label ?? '')?.[1] ?? '').toLowerCase();
    // A label naming a media format wins over an archive extension: "MP3" delivered as a ZIP is MP3 audio.
    if (named && (ext === 'zip' || ext === '' || ext === named)) return named;
    return ext || named || 'unknown';
  }
  const supplemental = label => /\b(?:supplement(?:s|al)?|bonus|extras?|companion)\b/iu.test(label ?? '');
  const safeDecode = s => { try { return decodeURIComponent(s); } catch { return s; } };
  // Humble's client encodes each path segment like Python's quote(safe="-_.~").
  const encodeLink = link => link.split('/').map(s => encodeURIComponent(s).replace(/[!'()*]/gu, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())).join('/');

  // Reads one account-checked purchase detail page into per-item download facts. A malformed item is
  // reported as unresolved without affecting its siblings. Key entitlements are counted only: their
  // contents (including redemption keys) are never read.
  function parseDetail(f, { purchaseId, principalId, userId }) {
    if (E().principal(f) !== principalId) throw fail('account', 'The signed-in Humble account is not the saved account.');
    const cs = f.components.filter(c => c.name === 'ProductKeysDownloads'), t = f.resolve;
    if (cs.length !== 1 || t(cs[0].props?.productEntitlementId) !== purchaseId) throw fail('incompatible', 'Unrecognized Library purchase page.');
    const parent = t(cs[0].props.userLibraryItem);
    if (!object(parent)) throw fail('incompatible', 'Unrecognized Library purchase page.');
    const owner = t(parent.userId);
    if (owner !== undefined && owner !== null && owner !== userId) throw fail('account', 'The purchase belongs to a different Humble account.');
    const entitlements = t(parent.entitlements), downloads = t(entitlements?.downloads), keys = t(entitlements?.keys);
    if (downloads !== undefined && downloads !== null && !Array.isArray(downloads)) throw fail('incompatible', 'Unrecognized download list.');
    const items = [], seen = new Map();
    for (const raw of (downloads ?? []).slice(0, 5000)) {
      const entry = { itemId: null, title: '', status: 'unresolved', files: [], problems: [] };
      try {
        const c = t(raw); if (!object(c)) throw Error('item');
        entry.itemId = key(t(c.id)); entry.title = providerText(t(c.title));
        if (!entry.itemId) throw Error('identity');
        if (t(c.type) !== 'download_drm_free') { entry.status = 'not-direct-download'; items.push(entry); continue; }
        if (t(c.revoked) === true || t(c.temporaryAccess) === true || t(c.giftStatus) === 'gifted') { entry.status = 'not-accessible'; items.push(entry); continue; }
        const groups = t(c.downloads);
        for (const g of Array.isArray(groups) ? groups.slice(0, 100).map(t) : []) {
          if (!object(g)) { entry.problems.push('malformed-download'); continue; }
          const platform = typeof t(g.platform) === 'string' && /^[a-z0-9][a-z0-9 _-]{0,23}$/iu.test(t(g.platform)) ? t(g.platform).toLowerCase() : 'unknown';
          const downloadKey = typeof t(g.key) === 'string' && /^[A-Za-z0-9_.-]{1,64}$/u.test(t(g.key)) ? t(g.key) : null;
          const structs = t(g.downloadStruct ?? g.download_struct);
          for (const s of Array.isArray(structs) ? structs.slice(0, 200).map(t) : []) {
            if (!object(s)) { entry.problems.push('malformed-file'); continue; }
            const link = relativeLink(t(object(t(s.url)) ? t(s.url).web : null));
            if (!link) { entry.problems.push(typeof t(object(t(s.url)) ? t(s.url).web : null) === 'string' ? 'unsupported-link' : 'missing-link'); continue; }
            const label = providerText(t(s.name)) || null, md5 = t(s.md5), sha1 = t(s.sha1);
            entry.files.push({ platform, downloadKey, label, link, size: int(t(s.fileSize ?? s.file_size)),
              md5: typeof md5 === 'string' && /^[a-f0-9]{32}$/iu.test(md5) ? md5.toLowerCase() : null, sha1: typeof sha1 === 'string' && /^[a-f0-9]{40}$/iu.test(sha1) ? sha1.toLowerCase() : null });
          }
        }
        entry.status = entry.files.length ? 'downloadable' : entry.problems.length ? 'unresolved' : 'no-files';
      } catch { entry.status = 'unresolved'; entry.files = []; entry.problems.push('malformed-item'); }
      if (entry.itemId) {
        // The same entitlement listed twice with different details cannot be attributed: neither copy is used.
        const prior = seen.get(entry.itemId);
        if (prior) { if (JSON.stringify(prior.files) !== JSON.stringify(entry.files) || prior.status !== entry.status) { prior.status = 'ambiguous'; prior.files = []; } continue; }
        seen.set(entry.itemId, entry);
      }
      items.push(entry);
    }
    return { purchaseId, purchaseTitle: providerText(t(parent.title)) || null, items, otherEntitlements: Array.isArray(keys) ? Math.min(keys.length, 100000) : 0 };
  }

  // Joins the saved inventory and the provider's detail into normalized files. Only items in both,
  // admitted as purchases and with exact identifiers, produce files; everything else is reported.
  function admit({ purchase, detail, accountId, scope, observedAt }) {
    const L = D(), byId = new Map(detail.items.filter(i => i.itemId).map(i => [i.itemId, i])), files = [], items = [];
    for (const inv of purchase.items) {
      const d = byId.get(inv.itemId);
      let resolution;
      if (!inv.admitted) resolution = 'not-accessible';
      else if (!d) resolution = 'missing-at-provider';
      else if (d.status !== 'downloadable') resolution = { 'not-accessible': 'not-accessible', 'no-files': 'no-direct-download', 'not-direct-download': 'no-direct-download' }[d.status] ?? 'unresolved';
      else resolution = 'verified';
      const produced = [];
      if (resolution === 'verified') for (const file of d.files) {
        try {
          const name = safeDecode(file.link.split('/').at(-1));
          produced.push(L.normalizeFile({
            fileKey: `${PROVIDER}:${inv.itemId}:${L.hash([file.platform, file.downloadKey ?? '', file.link].join('\u0000'))}`, provider: PROVIDER, accountId,
            purchaseId: purchase.purchaseId, purchaseTitle: purchase.title ?? detail.purchaseTitle, itemId: inv.itemId, itemTitle: inv.title,
            contentType: inv.contentType, format: formatOf(file.label, file.link), label: file.label, fileName: name,
            expectedSize: file.size, checksums: { md5: file.md5, sha1: file.sha1 }, supplemental: supplemental(file.label), observedAt,
            providerRef: { purchaseId: purchase.purchaseId, itemId: inv.itemId, link: file.link, downloadKey: file.downloadKey, platform: file.platform, principalId: scope.principalId, userId: scope.userId }
          }));
        } catch { d.problems.push('invalid-file'); }
      }
      if (resolution === 'verified' && !produced.length) resolution = 'unresolved';
      files.push(...produced);
      items.push({ itemId: inv.itemId, title: inv.title, contentType: inv.contentType, resolution, files: produced.length, problems: d ? [...new Set(d.problems)].slice(0, 5) : [] });
    }
    // Listed by Humble but absent from the saved Library: run a Library sync before downloading these.
    const known = new Set(purchase.items.map(i => i.itemId));
    for (const d of detail.items) if (d.itemId && !known.has(d.itemId) && d.status !== 'not-direct-download') items.push({ itemId: d.itemId, title: d.title, contentType: 'unknown', resolution: 'not-in-library', files: 0, problems: [] });
    const unparsed = detail.items.filter(d => !d.itemId).length;
    return { purchaseId: purchase.purchaseId, purchaseTitle: purchase.title ?? detail.purchaseTitle, observedAt, accountId, items, files, redeemElsewhere: purchase.otherEntitlements, unparsed };
  }

  // ------------------------------------------------------------ provider requests (content script)
  // Script chunk paths named by the page's own module references, read as text only and never run.
  function chunkPaths(f, first) {
    const paths = new Set(), stack = [first, ...f.modules.values()].filter(Boolean); let visits = 0;
    while (stack.length && ++visits < 5000) {
      const v = stack.shift();
      if (Array.isArray(v)) { stack.unshift(...v); continue; }
      if (typeof v !== 'string') continue;
      const path = v.startsWith('static/chunks/') ? '/_next/' + v : v.startsWith('_next/static/') ? '/' + v : /^[\w-]+\.js$/u.test(v) ? '/_next/static/chunks/' + v : v;
      if (/^\/_next\/static\/chunks\/[\w./-]+\.js(?:\?[^#]*)?$/u.test(path) && !path.includes('..')) paths.add(path.split('?')[0]);
    }
    return [...paths];
  }
  // Finds the signing action's identifier from the exact export name. Exactly one identifier must
  // be found; anything else is reported as an incompatible page rather than guessed.
  function actionIn(source) {
    const name = '"getSignedUrlsForEntitlements"', found = new Set();
    if (!source.includes(name)) return found;
    for (const m of source.matchAll(/createServerReference\)\("([a-f0-9]{40,64})"[^)]{0,400}?"getSignedUrlsForEntitlements"\)/gu)) found.add(m[1]);
    if (!found.size) for (let i = source.indexOf(name); i >= 0; i = source.indexOf(name, i + 1)) {
      const hashes = new Set([...source.slice(Math.max(0, i - 400), i).matchAll(/"([a-f0-9]{40,64})"/gu)].map(m => m[1]));
      if (hashes.size === 1) found.add([...hashes][0]);
    }
    return found;
  }
  function signedLink(f, file) {
    const t = f.resolve, results = [...f.models.values()].map(v => { try { return t(v); } catch { return null; } }).filter(v => object(v) && typeof v.ok === 'boolean');
    if (results.length !== 1) throw fail('stale', 'Unrecognized signing response.');
    const r = results[0];
    if (!r.ok) {
      const code = String(t(r.code) ?? '');
      if (code === 'not_authenticated') throw fail('signin');
      if (/rate/iu.test(code)) throw fail('rate-limited');
      if (t(r.retryable) === true || /upstream|timeout|unavailable/iu.test(code)) throw fail('transient');
      throw fail('refused', 'Humble declined to provide this file.');
    }
    const signed = t(t(r.data)?.signedUrls);
    if (!object(signed)) throw fail('file-missing');
    const wanted = new Set([file.link, encodeLink(file.link)]), exact = new Set(), any = new Set();
    for (const [, byKey] of Object.entries(signed).slice(0, 500)) {
      const keyed = t(byKey); if (!object(keyed)) continue;
      for (const [dk, byLink] of Object.entries(keyed).slice(0, 500)) {
        const links = t(byLink); if (!object(links)) continue;
        for (const [rel, value] of Object.entries(links).slice(0, 2000)) {
          const url = t(value);
          if (typeof url !== 'string' || !(wanted.has(rel) || safeDecode(rel) === file.link)) continue;
          any.add(url); if (file.downloadKey && dk === file.downloadKey) exact.add(url);
        }
      }
    }
    const urls = exact.size ? exact : any;
    if (urls.size !== 1) throw fail(urls.size ? 'ambiguous' : 'file-missing');
    const url = [...urls][0];
    try { if (new URL(url).protocol !== 'https:' && !TEST_ORIGINS.includes(new URL(url).origin)) throw 0; } catch { throw fail('unexpected-download-host'); }
    return url;
  }
  function createSource({ fetcher = global.fetch.bind(global), spacingMs = 1000, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
    let last = -Infinity, action = null, gate = Promise.resolve();
    const details = new Map();
    // One request at a time, spaced like the Library sync.
    const paced = (path, init) => { const run = gate.then(async () => { const d = last + spacingMs - now(); if (d > 0) await sleep(d); last = now(); return fetcher(path, init); }); gate = run.catch(() => {}); return run; };
    async function detail(purchaseId, scope, maxAgeMs) {
      const cached = details.get(purchaseId);
      if (cached && now() - cached.at <= maxAgeMs && sameScope(cached.scope, scope)) return cached;
      const f = await E().read(paced, '/home/library/' + encodeURIComponent(purchaseId));
      const value = { f, parsed: parseDetail(f, { purchaseId, ...scope }), at: now(), scope: { principalId: scope.principalId, userId: scope.userId } };
      details.delete(purchaseId); details.set(purchaseId, value);
      if (details.size > 30) details.delete(details.keys().next().value);
      return value;
    }
    async function discover(f) {
      const pkd = f.components.find(c => c.name === 'ProductKeysDownloads');
      const found = new Set();
      for (const path of chunkPaths(f, pkd?.module).slice(0, 24)) {
        let r; try { r = await paced(path, { credentials: 'omit', signal: AbortSignal.timeout(12000) }); } catch { continue; }
        if (!r.ok) continue;
        const source = await r.text();
        if (source.length > 4000000) continue;
        for (const a of actionIn(source)) found.add(a);
        if (found.size) break;
      }
      if (found.size !== 1) throw fail('incompatible', 'Could not identify the Library download action.');
      return [...found][0];
    }
    async function post(purchaseId, itemId) {
      try {
        return await E().read(paced, '/home/library/' + encodeURIComponent(purchaseId), { method: 'POST', headers: { 'Next-Action': action, 'Content-Type': 'text/plain;charset=UTF-8' }, body: JSON.stringify([[itemId]]) });
      } catch (error) {
        if (error.status === 404 || error.unexpected) throw fail('stale');
        throw error;
      }
    }
    return {
      async metadata({ purchaseId, scope }) { return (await detail(purchaseId, scope, 0)).parsed; },
      // Re-reads the purchase (cached up to two minutes) so a file is signed only while the signed-in
      // account still lists exactly this entitlement and file, then signs that one entitlement.
      async sign({ ref, scope }) {
        let d = await detail(ref.purchaseId, scope, 120000);
        for (let round = 0; round < 2; round++) {
          const item = d.parsed.items.filter(i => i.itemId === ref.itemId);
          if (item.length !== 1 || item[0].status !== 'downloadable') throw fail('not-entitled', 'Humble no longer lists this item as a download.');
          const file = item[0].files.filter(x => x.link === ref.link && (x.downloadKey ?? null) === (ref.downloadKey ?? null));
          if (file.length !== 1) throw fail('file-missing', 'Humble no longer lists this file.');
          try {
            action ??= await discover(d.f);
            return signedLink(await post(ref.purchaseId, ref.itemId), file[0]);
          } catch (error) {
            // A changed page build retires the action: look again once from a fresh page.
            if (error.code !== 'stale' || round) throw error.code === 'stale' ? fail('incompatible', 'Humble’s signing response changed.') : error;
            action = null; d = await detail(ref.purchaseId, scope, -1);
          }
        }
        throw fail('incompatible');
      },
      get action() { return action; }
    };
  }
  function errorCode(error) {
    if (error?.code) return error.code;
    if (error?.signin) return 'signin';
    if (error?.rateLimited) return 'rate-limited';
    if (error?.fatalScope) return 'account';
    if (error?.transient) return 'transient';
    return 'incompatible';
  }

  // ------------------------------------------------------------ content-script bridge
  let bridge = null;
  function installBridge({ runtime = global.chrome?.runtime, storage = global.chrome?.storage?.local, fetcher } = {}) {
    if (bridge || !runtime?.onMessage || !storage) return;
    bridge = 'pending';
    storage.get({ hclDownloadsExperimental: false }).then(v => {
      if (v.hclDownloadsExperimental !== true) { bridge = null; return; }
      const source = createSource(fetcher ? { fetcher } : {});
      bridge = source;
      runtime.onMessage.addListener((message, sender, respond) => {
        if (message?.type !== MESSAGE) return false;
        // Only this extension's background may ask; pages and other extensions cannot.
        if (sender?.id !== runtime.id || sender.tab) return false;
        const scope = object(message.scope) ? { principalId: message.scope.principalId, userId: message.scope.userId } : null;
        if (!scope || typeof scope.principalId !== 'string' || typeof scope.userId !== 'string') { respond({ ok: false, code: 'invalid' }); return false; }
        const work = message.op === 'metadata' && key(message.purchaseId) ? source.metadata({ purchaseId: message.purchaseId, scope }).then(detail => ({ ok: true, detail }))
          : message.op === 'sign' && object(message.ref) && key(message.ref.purchaseId) && key(message.ref.itemId) && relativeLink(message.ref.link) ? source.sign({ ref: message.ref, scope }).then(url => ({ ok: true, url }))
          : Promise.resolve({ ok: false, code: 'invalid' });
        work.then(respond, error => respond({ ok: false, code: errorCode(error), retryAfterMs: Number.isFinite(error?.retryAfter) ? error.retryAfter : null }));
        return true;
      });
      runtime.sendMessage({ type: READY }).catch(() => {});
    }, () => { bridge = null; });
  }

  // ------------------------------------------------------------ background side
  // Humble tabs that announced themselves; the most recent first. Kept for the browser session only.
  function createRemote({ tabs, session, timeoutMs = 90000 }) {
    const KEY_TABS = 'hclDownloadProviderTabs';
    const list = async () => { try { return (await session.get({ [KEY_TABS]: [] }))[KEY_TABS].filter(Number.isInteger); } catch { return []; } };
    const save = async v => { try { await session.set({ [KEY_TABS]: v.slice(0, 5) }); } catch {} };
    return {
      async register(tabId) { if (Number.isInteger(tabId)) await save([tabId, ...(await list()).filter(t => t !== tabId)]); },
      async count() { return (await list()).length; },
      async send(message) {
        for (const tabId of await list()) {
          let timer;
          try {
            const reply = await Promise.race([tabs.sendMessage(tabId, message, { frameId: 0 }), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('timeout')), timeoutMs); })]);
            if (object(reply)) return reply;
          } catch (error) { if (String(error?.message) === 'timeout') return { ok: false, code: 'transient' }; }
          finally { clearTimeout(timer); }
          await save((await list()).filter(t => t !== tabId));
        }
        return { ok: false, code: 'provider-unavailable' };
      }
    };
  }
  const STATE_KEYS = { libraryEntitlements: { version: 1, scopes: [] }, humbleAccountId: null, libraryItems: [], historicalLibraryItems: [], mediaTypeOverrides: {} };
  // The engine's provider: re-checks that the item still belongs to the active saved account's
  // Library before a Humble tab is asked to sign it.
  function backgroundProvider({ area, remote }) {
    return {
      id: PROVIDER, allowUrl,
      async acquire(item) {
        const inv = inventory(await area.get(STATE_KEYS)), ref = item.file.providerRef;
        if (inv.accountId !== item.accountId || !sameScope(inv.scope, ref)) return { ok: false, code: 'account' };
        const p = inv.purchases.find(x => x.purchaseId === ref.purchaseId), i = p?.items.find(x => x.itemId === ref.itemId);
        if (!i?.admitted) return { ok: false, code: 'not-entitled' };
        return remote.send({ type: MESSAGE, op: 'sign', scope: inv.scope, ref: { purchaseId: ref.purchaseId, itemId: ref.itemId, link: ref.link, downloadKey: ref.downloadKey } });
      }
    };
  }

  global.HumbleDownloads = Object.freeze({ PROVIDER, ROOT, MESSAGE, READY, STATE_KEYS, allowUrl, inventory, parseDetail, admit, formatOf, supplemental, encodeLink, relativeLink,
    actionIn, chunkPaths, signedLink, createSource, installBridge, createRemote, backgroundProvider, errorCode, sameScope });
})(globalThis);
