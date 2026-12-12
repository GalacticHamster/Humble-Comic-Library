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
  const PROVIDER = 'humble', ROOT = 'Humble Library', MESSAGE = 'HCL_DL_PROVIDER', READY = 'HCL_DL_PROVIDER_READY', PROGRESS = 'HCL_DL_PROVIDER_PROGRESS';
  const STAGES = new Set(['reading', 'finding', 'signing']);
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
    return url.protocol === 'https:' && url.port === '' && !url.username && !url.password &&
      (url.hostname.endsWith('.humble.com') || url.hostname.endsWith('.humblebundle.com'));
  }

  // ------------------------------------------------------------ inventory admission
  // Downloadable purchases come from HB's existing Library observations for the active saved account,
  // never from a second inventory. Download availability never changes ownership records.
  const CONTENT = new Set(['book', 'comic', 'audiobook', 'video', 'software', 'game']);
  // Purchase dates for native purchases, from the same historical/native reconciliation the Titles and
  // Bundles & Orders views use (HumbleLibraryBrowser.reconcile): a historical order's own transaction
  // date when that order is confidently associated with the native purchase, else Humble's Order
  // History date matched by name (orderDates). Sources:
  //   historical-order               same purchase name and most titles shared
  //   historical-order-similar-name  similar name, every title of the smaller record shared
  //   historical-order-repeat        repeat purchases of one bundle with identical contents: paired in
  //                                  a fixed order, so the date is one of those orders' dates. Used to
  //                                  name folders, never as the purchase's own date.
  //   order-history                  Humble's Order History, matched by name
  //   campaign-date                  only when none of the above dates a purchase: the start of the
  //                                  bundle's sale from the packaged campaign index, matched by a
  //                                  name the index gives exactly one campaign
  //                                  (HumbleCampaignDates). An approximation used to name folders,
  //                                  never as the purchase's own date.
  // Nothing else (first seen, release dates, sync times) stands in for a purchase date.
  const VERIFIED_DATE = new Set(['historical-order', 'historical-order-similar-name', 'order-history']);
  let dateMemo = null;
  function dateFingerprint(state, scope) {
    // Cheap to compute; changes whenever records that can change the association change.
    let h = 0; const add = s => { s = String(s ?? ''); for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; };
    for (const p of state.purchaseSummaries ?? []) { add(p?.purchaseKey); add(p?.purchasedAt); add(p?.sourceBundle); }
    let titles = 0; for (const i of state.libraryItems ?? []) titles += String(i?.title ?? '').length + (i?.provenance?.length ?? 0);
    add(Object.keys(scope.orders?.lines ?? {}).length);
    return [state.humbleAccountId, (state.libraryItems ?? []).length, titles, scope.observations.length, scope.sync?.updatedAt ?? '', Object.keys(state.mediaTypeOverrides ?? {}).length, h].join('|');
  }
  function evidenceDates(state, scope) {
    const B = global.HumbleLibraryBrowser, ent = E(), out = new Map();
    const iso = ms => Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    for (const [id, d] of ent.orderDates(scope)) out.set(id, { at: d.purchasedAt, source: 'order-history' });
    if (!B?.buildGroups || !B.reconcile || !(state.purchaseSummaries?.length || state.libraryItems?.length)) return out;
    const key = dateFingerprint(state, scope);
    if (dateMemo?.key === key) return dateMemo.dates;
    const { groups } = B.reconcile(B.buildGroups({ items: state.libraryItems ?? [], purchaseSummaries: state.purchaseSummaries ?? [], libraryEntitlements: state.libraryEntitlements, humbleAccountId: state.humbleAccountId, mediaTypeOverrides: state.mediaTypeOverrides ?? null, entitlements: ent }).groups);
    for (const g of groups) {
      if (g.source !== 'unified' || !g.native?.parentId || g.historical?.purchasedAt == null) continue;
      out.set(g.native.parentId, { at: iso(g.historical.purchasedAt), source: g.evidence?.interchangeable ? 'historical-order-repeat' : g.evidence?.sameName ? 'historical-order' : 'historical-order-similar-name', historicalTitle: g.historicalName ?? null });
    }
    dateMemo = { key, dates: out };
    return out;
  }
  function purchaseDates(state, scope) {
    const base = evidenceDates(state, scope), C = global.HumbleCampaignDates;
    if (!C || !global.HumbleCampaignIndex) return base;
    const open = new Map();
    for (const r of scope.observations) {
      if (!r?.parentId || base.has(r.parentId)) continue;
      const o = open.get(r.parentId) ?? { title: null, firstSeen: null }; open.set(r.parentId, o);
      o.title ??= r.parentTitle ?? null;
      if (r.firstObservedAt && (!o.firstSeen || r.firstObservedAt < o.firstSeen)) o.firstSeen = r.firstObservedAt;
    }
    let out = base;
    for (const [id, o] of open) {
      const m = C.lookup(o.title, { notAfter: o.firstSeen });
      if (m.status !== 'dated') continue;
      if (out === base) out = new Map(base);
      out.set(id, { at: m.date + 'T00:00:00.000Z', source: 'campaign-date', campaign: { name: m.name, end: m.end, precision: m.precision, match: m.match } });
    }
    return out;
  }
  // options.dates: false skips the date association (link signing and metadata reads need no date).
  function inventory(state, { dates: withDates = true } = {}) {
    const ent = E(), accountId = state.humbleAccountId ?? null;
    const scope = accountId ? ent.collection(state.libraryEntitlements ?? undefined).scopes.find(s => s.localAccountId !== null && s.localAccountId === accountId) : null;
    if (!scope) return { accountId, scope: null, purchases: [] };
    const kinds = ent.historicalKinds([...(state.libraryItems ?? []), ...(state.historicalLibraryItems ?? [])]), dates = withDates ? purchaseDates(state, scope) : new Map(), purchases = new Map();
    for (const r of scope.observations) {
      let p = purchases.get(r.parentId);
      if (!p) { const d = dates.get(r.parentId) ?? null; purchases.set(r.parentId, p = { purchaseId: r.parentId, title: r.parentTitle ?? null, purchasedAt: d && VERIFIED_DATE.has(d.source) ? d.at : null, folderDate: d?.at ?? null, dateSource: d?.source ?? null, historicalTitle: d?.historicalTitle ?? null, firstSeenAt: null, items: [], otherEntitlements: 0 }); }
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
  function parseDetail(f, { purchaseId, principalId, userId, confirmed = false }) {
    const principal = E().principalEvidence(f);
    if (principal.state === 'signed-out') throw fail('signin', 'Sign in to Humble again.');
    if (principal.state === 'conflict' || principal.state === 'known' && principal.value !== principalId)
      throw fail('account', 'The signed-in Humble account is not the saved account.');
    const cs = f.components.filter(c => c.name === 'ProductKeysDownloads'), t = f.resolve;
    if (cs.length !== 1 || t(cs[0].props?.productEntitlementId) !== purchaseId) throw fail('incompatible', 'Unrecognized Library purchase page.');
    const parent = t(cs[0].props.userLibraryItem);
    if (!object(parent)) throw fail('incompatible', 'Unrecognized Library purchase page.');
    const owner = t(parent.userId), ownerKnown = typeof owner === 'string' && owner.length > 0 && !owner.startsWith('$');
    if (ownerKnown && owner !== userId) throw fail('account', 'The purchase belongs to a different Humble account.');
    const entitlements = t(parent.entitlements), downloads = t(entitlements?.downloads), keys = t(entitlements?.keys);
    if (principal.state !== 'known' && !ownerKnown) {
      if (!object(entitlements) || !Array.isArray(downloads) && !Array.isArray(keys)) throw fail('incompatible', 'Unrecognized purchase entitlements.');
      if (!confirmed) throw fail('account-unavailable', 'Confirm that the signed-in Humble account matches the saved library.');
    }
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

  // ------------------------------------------------------------ compatibility report
  // Structural summaries of Humble's responses, for diagnosing provider changes. They record field
  // names, value kinds, counts and download hosts only: never identifiers, titles, file names, links,
  // keys, checksums or account data.
  const FIELD = /^[A-Za-z_$][A-Za-z0-9_$]{0,40}$/u;
  const kindOf = v => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
  const fieldsOf = (v, into = new Set()) => { if (object(v)) for (const k of Object.keys(v).slice(0, 200)) into.add(FIELD.test(k) ? k : '(other)'); return into; };
  const tally = (map, k) => map.set(k, (map.get(k) ?? 0) + 1);
  const counts = m => Object.fromEntries([...m].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).slice(0, 60));
  const sorted = s => [...s].sort();
  // Short provider vocabulary (platforms, gift states, error codes); anything else is summarized.
  const token = v => typeof v === 'string' ? /^[A-Za-z0-9 ._+-]{1,24}$/u.test(v) ? v : '(other text)' : kindOf(v);
  // A file label is reported only when it names a format or a supplement; other labels may be titles.
  const labelToken = v => typeof v !== 'string' ? kindOf(v) : NAMED.test(v) && v.length <= 24 && /^[A-Za-z0-9 ()+.-]+$/u.test(v) ? v.trim() : supplemental(v) ? '(supplement label)' : '(other label)';
  function linkFeatures(w, into) {
    const kind = typeof w !== 'string' ? kindOf(w) : /^https:\/\//iu.test(w) ? 'absolute-https' : /^[a-z][a-z0-9+.-]*:/iu.test(w) ? 'absolute-other'
      : w.startsWith('/') ? 'root-relative' : relativeLink(w) ? 'relative' : 'relative-refused';
    tally(into.kinds, kind);
    if (typeof w !== 'string') return;
    if (w.includes('%')) tally(into.features, 'percent-encoded');
    if (/\s/u.test(w)) tally(into.features, 'whitespace');
    if (/[^\x20-\x7e]/u.test(w)) tally(into.features, 'non-ascii');
    if (w.includes('?')) tally(into.features, 'query');
    if (encodeLink(w) !== w) tally(into.features, 'changes-when-encoded');
    tally(into.features, 'segments-' + Math.min(w.split('/').length, 5));
    tally(into.extensions, (/\.([A-Za-z0-9]{1,8})$/u.exec(w.split(/[?#]/u)[0].split('/').at(-1) ?? '')?.[1] ?? '(none)').toLowerCase());
  }
  function detailShape(f, purchaseId, scope = null) {
    const t = f.resolve, s = { components: 0 }, itemFields = new Set(), groupFields = new Set(), structFields = new Set(), urlFields = new Set();
    const types = new Map(), access = new Map(), platforms = new Map(), downloadKeys = new Map(), labels = new Map(), sizes = new Map(), checksums = new Map();
    const links = { kinds: new Map(), features: new Map(), extensions: new Map() };
    try {
      const identity = E().principalEvidence(f);
      s.principalPresent = identity.state === 'known';
      s.principalState = identity.state;
      if (scope && s.principalPresent) s.principalMatches = identity.value === scope.principalId;
      const cs = f.components.filter(c => c.name === 'ProductKeysDownloads'); s.components = cs.length;
      if (cs.length !== 1) return s;
      // Where the signing action would be found: the component's module reference and its chunk list,
      // reduced to path shapes (letters and digits collapsed). Chunk paths are public static assets.
      const mod = cs[0].module, shapes = new Map(), kinds = new Map();
      const walk = (v, depth = 0) => { if (depth > 3) return; if (Array.isArray(v)) { for (const x of v.slice(0, 200)) walk(x, depth + 1); return; } tally(kinds, kindOf(v)); if (typeof v === 'string') tally(shapes, v.length > 160 ? '(long text)' : v.replace(/[A-Za-z0-9_]+/gu, 'x')); };
      walk(mod);
      const own = counts(shapes); shapes.clear(); for (const m of [...f.modules.values()].slice(0, 300)) walk(m);
      s.module = { kind: kindOf(mod), length: Array.isArray(mod) ? mod.length : null, valueKinds: counts(kinds), stringShapes: own, allModuleStringShapes: counts(shapes), chunkPaths: chunkPaths(f, mod).length, chunkPathsAllModules: chunkPaths(f, null).length, modules: f.modules.size };
      const props = cs[0].props; s.propsFields = sorted(fieldsOf(props));
      s.purchaseIdMatches = t(props?.productEntitlementId) === purchaseId;
      const parent = t(props?.userLibraryItem); s.parentFields = sorted(fieldsOf(parent)); s.parentUserIdKind = kindOf(t(parent?.userId));
      if (scope && s.parentUserIdKind === 'string') s.parentUserMatches = t(parent.userId) === scope.userId;
      const ent = t(parent?.entitlements); s.entitlementFields = sorted(fieldsOf(ent));
      const list = t(ent?.downloads), keys = t(ent?.keys); s.downloadsKind = kindOf(list); s.keyEntitlements = Array.isArray(keys) ? keys.length : kindOf(keys);
      s.items = Array.isArray(list) ? list.length : 0;
      for (const raw of Array.isArray(list) ? list.slice(0, 500) : []) {
        const c = t(raw); fieldsOf(c, itemFields); tally(types, token(t(c?.type)));
        if (t(c?.revoked) === true) tally(access, 'revoked');
        if (t(c?.temporaryAccess) === true) tally(access, 'temporary-access');
        if (c && 'giftStatus' in c) tally(access, 'gift-' + token(t(c.giftStatus)));
        const groups = t(c?.downloads);
        for (const g of Array.isArray(groups) ? groups.slice(0, 100).map(t) : []) {
          fieldsOf(g, groupFields); tally(platforms, token(t(g?.platform)));
          const k = t(g?.key); tally(downloadKeys, typeof k === 'string' ? /^[A-Za-z0-9_.-]{1,64}$/u.test(k) ? 'accepted' : 'refused' : kindOf(k));
          const structs = t(g?.downloadStruct ?? g?.download_struct);
          for (const st of Array.isArray(structs) ? structs.slice(0, 200).map(t) : []) {
            fieldsOf(st, structFields); const url = t(st?.url); fieldsOf(url, urlFields);
            linkFeatures(object(url) ? t(url.web) : undefined, links);
            tally(labels, labelToken(t(st?.name)));
            const size = t(st?.fileSize ?? st?.file_size); tally(sizes, Number.isSafeInteger(size) ? size > 0 ? 'positive-integer' : 'zero-or-negative' : kindOf(size));
            for (const h of ['md5', 'sha1']) tally(checksums, h + '-' + (typeof t(st?.[h]) === 'string' && t(st[h]) ? 'present' : 'absent'));
          }
        }
      }
    } catch { s.error = 'unreadable'; }
    return Object.assign(s, { itemFields: sorted(itemFields), types: counts(types), access: counts(access), groupFields: sorted(groupFields), platforms: counts(platforms), downloadKeys: counts(downloadKeys),
      structFields: sorted(structFields), urlFields: sorted(urlFields), linkKinds: counts(links.kinds), linkFeatures: counts(links.features), extensions: counts(links.extensions), labels: counts(labels), sizes: counts(sizes), checksums: counts(checksums) });
  }
  function signShape(f, file) {
    const t = f.resolve, s = { models: f.models.size, results: 0 };
    try {
      const results = [...f.models.values()].map(v => { try { return t(v); } catch { return null; } }).filter(v => object(v) && typeof v.ok === 'boolean');
      s.results = results.length;
      const r = results[0]; if (!r) return s;
      s.ok = r.ok; s.resultFields = sorted(fieldsOf(r));
      if (!r.ok) { s.code = token(t(r.code)); s.retryable = kindOf(t(r.retryable)); return s; }
      const data = t(r.data), signed = t(data?.signedUrls); s.dataFields = sorted(fieldsOf(data)); s.signedUrlsKind = kindOf(signed);
      if (!object(signed)) return s;
      const enc = encodeLink(file.link), match = new Map(), keys = new Map(), hosts = new Map(), params = new Set(), named = new Map();
      s.subproducts = Object.keys(signed).length; s.links = 0;
      for (const byKey of Object.values(signed).slice(0, 500)) {
        const k = t(byKey); if (!object(k)) { tally(keys, '(not an object)'); continue; }
        for (const [dk, byLink] of Object.entries(k).slice(0, 500)) {
          tally(keys, file.downloadKey ? dk === file.downloadKey ? 'matches-file-key' : 'other-key' : 'file-has-no-key');
          const l = t(byLink); if (!object(l)) continue;
          for (const [rel, value] of Object.entries(l).slice(0, 2000)) {
            s.links++;
            const m = rel === enc && rel === file.link ? 'encoded-equals-raw' : rel === enc ? 'encoded' : rel === file.link ? 'raw' : safeDecode(rel) === file.link ? 'decodes-to-link' : 'other-file';
            tally(match, m);
            if (m === 'other-file') continue;
            try {
              const u = new URL(t(value));
              tally(hosts, u.protocol + '//' + u.hostname + (u.port ? ':' + u.port : '')); tally(named, safeDecode(u.pathname.split('/').at(-1)) === safeDecode(file.link.split('/').at(-1)) ? 'path-ends-with-file-name' : 'other-path');
              for (const p of u.searchParams.keys()) params.add(FIELD.test(p) ? p : '(other)');
              s.allowedHost = allowUrl(u);
            } catch { tally(hosts, '(unparsable)'); }
          }
        }
      }
      Object.assign(s, { linkMatch: counts(match), downloadKeys: counts(keys), hosts: counts(hosts), urlPath: counts(named), queryParameterNames: sorted(params) });
    } catch { s.error = 'unreadable'; }
    return s;
  }

  // ------------------------------------------------------------ provider requests (content script)
  // Script chunk paths named by the page's own module references, read as text only and never run.
  // Next.js script chunks, including App Router route chunks such as app/(group)/x/%5Bid%5D/page-….js.
  const CHUNK = /^\/_next\/static\/chunks\/[\w./()[\]%@~+-]+\.js(?:\?[^#"'\s]*)?$/u;
  // Script chunks the purchase page's HTML loads (<script src>), the way the page itself finds them.
  function htmlChunkPaths(html) {
    const paths = new Set();
    for (const m of String(html).slice(0, 8 * 1024 * 1024).matchAll(/<script\b[^>]*\bsrc="([^"]{1,400})"/giu)) {
      let path;
      try { const u = new URL(m[1].replace(/&amp;/gu, '&'), 'https://www.humblebundle.com/'); if (u.origin !== 'https://www.humblebundle.com') continue; path = u.pathname; } catch { continue; }
      if (CHUNK.test(path) && !path.includes('..')) paths.add(path);
    }
    // Route chunks (app/…) carry page-specific server actions: read them first.
    return [...paths].sort((a, b) => Number(!a.includes('/chunks/app/')) - Number(!b.includes('/chunks/app/')));
  }
  function chunkPaths(f, first) {
    const paths = new Set(), stack = [first, ...f.modules.values()].filter(Boolean); let visits = 0;
    while (stack.length && ++visits < 5000) {
      const v = stack.shift();
      if (Array.isArray(v)) { stack.unshift(...v); continue; }
      if (typeof v !== 'string') continue;
      const path = v.startsWith('static/chunks/') ? '/_next/' + v : v.startsWith('_next/static/') ? '/' + v : /^[\w-]+\.js$/u.test(v) ? '/_next/static/chunks/' + v : v;
      if (CHUNK.test(path) && !path.includes('..')) paths.add(path.split('?')[0]);
    }
    return [...paths];
  }
  // Finds the signing action's identifier from the exact export name. Exactly one identifier must
  // be found; anything else is reported as an incompatible page rather than guessed.
  const ACTION_ID = /^[a-f0-9]{40,64}$/u;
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
  function createSource({ fetcher = global.fetch.bind(global), spacingMs = 1000, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), onProgress = null } = {}) {
    // Coarse stage reports for the manager's Activity view (never links, titles or identifiers).
    const progress = (stage, done = 0, total = 0) => { try { onProgress?.({ stage, done, total }); } catch {} };
    let last = -Infinity, action = null, actionFrom = null, discovering = null, gate = Promise.resolve();
    const details = new Map();
    // Recent structural summaries for the compatibility report; kept in this tab's memory only.
    const trace = { details: [], discovery: [], signing: [] };
    const remember = (list, entry) => { list.push({ at: new Date(now()).toISOString(), ...entry }); if (list.length > 10) list.shift(); };
    // One request at a time, spaced like the Library sync.
    const paced = (path, init) => { const run = gate.then(async () => { const d = last + spacingMs - now(); if (d > 0) await sleep(d); last = now(); return fetcher(path, init); }); gate = run.catch(() => {}); return run; };
    async function detail(purchaseId, scope, maxAgeMs) {
      const cached = details.get(purchaseId);
      if (cached && now() - cached.at <= maxAgeMs && sameScope(cached.scope, scope) && cached.scope.confirmed === Boolean(scope.confirmed)) return cached;
      let f;
      try { f = await E().read(paced, '/home/library/' + encodeURIComponent(purchaseId)); }
      catch (error) { remember(trace.details, { outcome: errorCode(error), status: Number.isInteger(error?.status) ? error.status : null }); throw error; }
      const shape = detailShape(f, purchaseId, scope);
      let parsed;
      try { parsed = parseDetail(f, { purchaseId, ...scope }); }
      catch (error) { remember(trace.details, { outcome: errorCode(error), shape }); throw error; }
      const statuses = new Map(); for (const i of parsed.items) tally(statuses, i.status);
      remember(trace.details, { outcome: 'parsed', itemStatuses: counts(statuses), problems: counts(parsed.items.flatMap(i => i.problems).reduce((m, x) => tally(m, x) && m, new Map())), shape });
      const value = { f, parsed, at: now(), scope: { principalId: scope.principalId, userId: scope.userId, confirmed: Boolean(scope.confirmed) } };
      details.delete(purchaseId); details.set(purchaseId, value);
      if (details.size > 30) details.delete(details.keys().next().value);
      return value;
    }
    async function discover(f, purchaseId) {
      const pkd = f.components.find(c => c.name === 'ProductKeysDownloads'), found = new Set();
      let paths = chunkPaths(f, pkd?.module), source = 'module-references';
      const entry = { chunkPaths: paths.length, htmlChunkPaths: null, fetched: 0, unreadable: 0, foundInChunk: null };
      // Without module chunk references, read the purchase page's own script list from its HTML.
      if (!paths.length) {
        source = 'page-scripts';
        try {
          const r = await paced('/home/library/' + encodeURIComponent(purchaseId), { credentials: 'same-origin', redirect: 'manual', cache: 'no-store', headers: { Accept: 'text/html' }, signal: AbortSignal.timeout(12000) });
          if (r.type === 'opaqueredirect' || [301, 302, 303, 307, 308, 401, 403].includes(r.status)) throw Object.assign(Error('Sign in to Humble again.'), { signin: true });
          if (r.ok) paths = htmlChunkPaths(await r.text());
        } catch (error) { if (error.signin) throw error; }
        entry.htmlChunkPaths = paths.length;
      }
      entry.source = source;
      const scanned = paths.slice(0, 40);
      for (const [index, path] of scanned.entries()) {
        progress('finding', index, scanned.length);
        let source;
        try {
          const r = await paced(path, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(12000) });
          entry.fetched++;
          if (!r.ok) { entry.unreadable++; continue; }
          source = await r.text();
        } catch { entry.unreadable++; continue; }
        if (source.length > 4000000) continue;
        for (const a of actionIn(source)) found.add(a);
        if (found.size) {
          // Where the action was found, as a path shape only (hashes and numbers replaced), to tune the reading order.
          entry.foundInChunk = index + 1; entry.foundPathShape = path.replace(/[0-9a-f]{8,}/giu, 'h').replace(/\d+/gu, 'n').slice(0, 120);
          entry.foundIsRouteChunk = path.includes('/chunks/app/');
          break;
        }
      }
      remember(trace.discovery, { ...entry, candidates: found.size, identifierLength: found.size === 1 ? [...found][0].length : null });
      if (found.size !== 1) throw fail('download-action-unavailable', 'Could not identify the Library download action.');
      return [...found][0];
    }
    async function post(purchaseId, itemId, id) {
      try {
        return await E().read(paced, '/home/library/' + encodeURIComponent(purchaseId), { method: 'POST', headers: { 'Next-Action': id, 'Content-Type': 'text/plain;charset=UTF-8' }, body: JSON.stringify([[itemId]]) });
      } catch (error) {
        const stale = error.status === 404 || error.status === 409 || error.unexpected;
        remember(trace.signing, { outcome: stale ? 'stale-action' : errorCode(error), status: Number.isInteger(error?.status) ? error.status : null, unexpectedType: error?.unexpected === true });
        if (error.status === 409) throw fail('action-conflict');
        if (error.status === 404 || error.unexpected) throw fail('stale');
        throw error;
      }
    }
    return {
      async metadata({ purchaseId, scope }) { return (await detail(purchaseId, scope, 0)).parsed; },
      // Re-reads the purchase (cached up to two minutes) so a file is signed only while the signed-in
      // account still lists exactly this entitlement and file, then signs that one entitlement.
      // hint: an action identifier learned earlier (by another tab or before a reload). It is only a
      // starting point: a stale one is replaced by discovery, exactly as a changed page build is.
      async sign({ ref, scope, hint = null }) {
        if (action === null && typeof hint === 'string' && ACTION_ID.test(hint)) { action = hint; actionFrom = 'remembered'; }
        progress('reading');
        let d = await detail(ref.purchaseId, scope, scope.confirmed ? -1 : 120000);
        let conflicted = null;
        for (let round = 0; round < 2; round++) {
          const item = d.parsed.items.filter(i => i.itemId === ref.itemId);
          if (item.length !== 1 || item[0].status !== 'downloadable') throw fail('not-entitled', 'Humble no longer lists this item as a download.');
          const file = item[0].files.filter(x => x.link === ref.link && (x.downloadKey ?? null) === (ref.downloadKey ?? null));
          if (file.length !== 1) throw fail('file-missing', 'Humble no longer lists this file.');
          let attempted = null;
          try {
            // One discovery at a time: concurrent requests wait for the same one.
            if (action === null) { discovering ??= discover(d.f, ref.purchaseId).finally(() => { discovering = null; }); action = await discovering; actionFrom = 'discovered'; }
            attempted = action;
            if (conflicted) {
              remember(trace.discovery, {outcome: 'action-rechecked', changed: attempted !== conflicted});
              if (attempted === conflicted) throw fail('action-conflict');
            }
            progress('signing');
            const reply = await post(ref.purchaseId, ref.itemId, attempted), shape = signShape(reply, file[0]);
            try { const url = signedLink(reply, file[0]); remember(trace.signing, { outcome: 'signed', shape }); return url; }
            catch (error) { remember(trace.signing, { outcome: errorCode(error), shape }); throw error; }
          } catch (error) {
            // A changed page build retires the action: look again once from a fresh page.
            if (error.code !== 'stale' && error.code !== 'action-conflict') throw error;
            if (action === attempted) {
              remember(trace.discovery, { outcome: 'action-retired', from: actionFrom });
              action = null; actionFrom = null;
            }
            if (round) throw fail('download-action-unavailable', 'Humble’s signing response changed.');
            if (error.code === 'action-conflict') conflicted = attempted;
            d = await detail(ref.purchaseId, scope, -1);
          }
        }
        throw fail('incompatible');
      },
      get action() { return action; },
      report: () => JSON.parse(JSON.stringify({ actionKnown: action !== null, actionFrom, ...trace }))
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
  let bridge = null, watching = false, enabled = false;
  function installBridge({ runtime = global.chrome?.runtime, storage = global.chrome?.storage?.local, changes = global.chrome?.storage?.onChanged, fetcher } = {}) {
    if (!runtime?.onMessage || !storage || watching) return;
    watching = true;
    let changed = false;
    const announce = () => runtime.sendMessage({ type: READY }).catch(() => {});
    function setEnabled(next) {
      enabled = next === true;
      if (!enabled) return;
      if (bridge) { announce(); return; }
      const source = bridge = createSource({ ...(fetcher ? { fetcher } : {}), onProgress: p => runtime.sendMessage({ type: PROGRESS, ...p }).catch(() => {}) });
      runtime.onMessage.addListener((message, sender, respond) => {
        if (message?.type !== MESSAGE || !enabled) return false;
        // Only this extension's background may ask; pages and other extensions cannot.
        if (sender?.id !== runtime.id || sender.tab) return false;
        // This only tests the local content-script connection. It does not contact Humble or
        // attest to the account; metadata and signing still verify the authenticated response.
        if (message.op === 'bridge-status') {
          respond({ ready: true, library: /^\/home\/library(?:\/|$)/u.test(global.location?.pathname ?? '') });
          return false;
        }
        if (message.op === 'diagnostics') { respond({ ok: true, report: source.report() }); return false; }
        const scope = object(message.scope) ? { principalId: message.scope.principalId, userId: message.scope.userId, confirmed: message.scope.confirmed === true } : null;
        if (!scope || typeof scope.principalId !== 'string' || typeof scope.userId !== 'string') { respond({ ok: false, code: 'invalid' }); return false; }
        const work = message.op === 'metadata' && key(message.purchaseId) ? source.metadata({ purchaseId: message.purchaseId, scope }).then(detail => ({ ok: true, detail }))
          : message.op === 'sign' && object(message.ref) && key(message.ref.purchaseId) && key(message.ref.itemId) && relativeLink(message.ref.link) ? source.sign({ ref: message.ref, scope, hint: typeof message.hint === 'string' ? message.hint : null }).then(url => ({ ok: true, url, action: source.action }))
          : Promise.resolve({ ok: false, code: 'invalid' });
        work.then(respond, error => respond({ ok: false, code: errorCode(error), retryAfterMs: Number.isFinite(error?.retryAfter) ? error.retryAfter : null }));
        return true;
      });
      announce();
    }
    changes?.addListener((change, areaName) => {
      if (areaName !== 'local' || !change.hclDownloadsExperimental) return;
      changed = true;
      setEnabled(change.hclDownloadsExperimental.newValue);
    });
    // A settings change delivered during the initial read is newer than that snapshot.
    storage.get({ hclDownloadsExperimental: false }).then(value => {
      if (!changed) setEnabled(value.hclDownloadsExperimental);
    }).catch(() => {});
  }

  // ------------------------------------------------------------ background side
  // Humble tabs that announced themselves; the most recent first. Kept for the browser session only.
  // A first request in a fresh Humble tab may discover the action from up to 40 paced scripts
  // (about a minute) before signing: the reply is awaited long enough not to be dropped.
  function createRemote({ tabs, windows, session, timeoutMs = 180000 }) {
    const KEY_TABS = 'hclDownloadProviderTabs';
    const list = async () => { try { return (await session.get({ [KEY_TABS]: [] }))[KEY_TABS].filter(Number.isInteger); } catch { return []; } };
    const save = async v => { try { await session.set({ [KEY_TABS]: v.slice(0, 5) }); } catch {} };
    let checked = null, probing = null;
    async function readyTabs(force = false) {
      if (!tabs.query) return (await list()).map(id => ({ id, library: false }));
      if (!force && checked && Date.now() < checked.until) return checked.tabs;
      if (probing) return probing;
      probing = (async () => {
        const known = await list(), current = await tabs.query({}).catch(() => []);
        const ids = [...new Set([...known, ...current.filter(t => !t.discarded).map(t => t.id)])].filter(Number.isInteger).slice(0, 80);
        const found = await Promise.all(ids.map(async id => {
          let timer;
          try {
            const reply = await Promise.race([tabs.sendMessage(id, { type: MESSAGE, op: 'bridge-status' }, { frameId: 0 }),
              new Promise(resolve => { timer = setTimeout(() => resolve(null), 800); })]);
            return reply?.ready === true ? { id, library: reply.library === true } : null;
          } catch { return null; }
          finally { clearTimeout(timer); }
        }));
        const ready = found.filter(Boolean).sort((a, b) => Number(b.library) - Number(a.library)).slice(0, 5);
        checked = { tabs: ready, until: Date.now() + (ready.length ? 10000 : 3000) };
        return ready;
      })().finally(() => { probing = null; });
      return probing;
    }
    return {
      async register(tabId) { if (Number.isInteger(tabId)) { await save([tabId, ...(await list()).filter(t => t !== tabId)]); checked = null; } },
      async count(force = false) { return (await readyTabs(force)).length; },
      async focus() {
        const tab = (await readyTabs(true))[0];
        if (!tab || !tabs.update) return false;
        let activated;
        try { activated = await tabs.update(tab.id, { active: true }); } catch { checked = null; return false; }
        if (Number.isInteger(activated?.windowId)) await windows?.update(activated.windowId, { focused: true }).catch(() => {});
        return true;
      },
      // A tab signed out, or signed in to another Humble account (for example in another container
      // or profile window), does not stop work another Humble tab can do: each tab checks the account
      // itself, so the next tab is asked and the first such answer is kept for when none succeeds.
      async send(message) {
        let refused = null;
        for (const { id: tabId } of await readyTabs()) {
          let timer;
          try {
            const reply = await Promise.race([tabs.sendMessage(tabId, message, { frameId: 0 }), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('timeout')), timeoutMs); })]);
            if (object(reply)) {
              if (reply.ok === false && ['account', 'signin', 'account-unavailable'].includes(reply.code)) {
                if (!refused || refused.code === 'account-unavailable' && reply.code !== 'account-unavailable') refused = reply;
                continue;
              }
              return reply;
            }
          } catch (error) { if (String(error?.message) === 'timeout') return { ok: false, code: 'transient' }; }
          finally { clearTimeout(timer); }
          await save((await list()).filter(t => t !== tabId));
          checked = null;
        }
        return refused ?? { ok: false, code: 'provider-unavailable' };
      }
    };
  }
  const STATE_KEYS = { libraryEntitlements: { version: 1, scopes: [] }, humbleAccountId: null, libraryItems: [], historicalLibraryItems: [], purchaseSummaries: [], mediaTypeOverrides: {} };
  const confirmationKey = accountId => 'hclDownloadAccountConfirmation:' + accountId;
  async function providerScope(area, accountId, scope) {
    const k = confirmationKey(accountId), saved = (await area.get({ [k]: null }))[k];
    return sameScope(scope, saved) ? { ...scope, confirmed: true } : scope;
  }
  // The engine's provider: re-checks that the item still belongs to the active saved account's
  // Library before a Humble tab is asked to sign it.
  // actions remembers the last signing action identifier a tab reported, so a
  // reloaded or new tab can skip the minute-long discovery. It is the provider's public build
  // identifier, not a credential; a stale one is replaced by discovery in the tab.
  function backgroundProvider({ area, remote, actions = null }) {
    return {
      id: PROVIDER, allowUrl,
      async acquire(item) {
        const inv = inventory(await area.get(STATE_KEYS), { dates: false }), ref = item.file.providerRef;
        if (inv.accountId !== item.accountId || !sameScope(inv.scope, ref)) return { ok: false, code: 'account' };
        const p = inv.purchases.find(x => x.purchaseId === ref.purchaseId), i = p?.items.find(x => x.itemId === ref.itemId);
        if (!i?.admitted) return { ok: false, code: 'not-entitled' };
        const hint = await actions?.get().catch(() => null) ?? null;
        const reply = await remote.send({ type: MESSAGE, op: 'sign', scope: await providerScope(area, inv.accountId, inv.scope), hint, ref: { purchaseId: ref.purchaseId, itemId: ref.itemId, link: ref.link, downloadKey: ref.downloadKey } });
        if (reply?.ok && typeof reply.action === 'string' && ACTION_ID.test(reply.action) && reply.action !== hint) await actions?.set(reply.action).catch(() => {});
        if (hint && reply?.code === 'download-action-unavailable') await actions?.remove?.(hint).catch(() => {});
        return reply?.ok ? { ok: true, url: reply.url } : reply;
      }
    };
  }

  global.HumbleDownloads = Object.freeze({ PROVIDER, ROOT, VERIFIED_DATE, purchaseDates, MESSAGE, READY, PROGRESS, STAGES, STATE_KEYS, allowUrl, inventory, parseDetail, admit, formatOf, supplemental, encodeLink, relativeLink,
    actionIn, chunkPaths, htmlChunkPaths, signedLink, detailShape, signShape, createSource, installBridge, createRemote, backgroundProvider, errorCode, sameScope, providerScope, confirmationKey });
})(globalThis);
