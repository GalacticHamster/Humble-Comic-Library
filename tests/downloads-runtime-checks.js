// Installed-extension download checks. Evaluated in the packaged extension's downloads.html of a
// disposable profile. The page stands in for a Humble tab (development test packages only) and
// answers the background's metadata and signing requests with synthetic purchases whose links
// point at the local test server. Everything else is the real extension and browser.
async function installedDownloadChecks(phase, config) {
  const checks = [], base = `http://127.0.0.1:${config.port}`;
  const ACCOUNT = '11111111-1111-4111-8111-111111111111', OTHER = '22222222-2222-4222-8222-222222222222';
  const check = (ok, message) => { if (!ok) throw Error('Check failed: ' + message); };
  const request = async (op, data = {}) => { const r = await chrome.runtime.sendMessage({ type: 'HCL_DL', op, ...data }); if (!r?.ok) throw Error(`${op}: ${r?.error}`); return r.result; };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const until = async (label, fn, ms = 90000) => { const end = Date.now() + ms; let last; while (Date.now() < end) { last = await fn(); if (last) return last; await sleep(200); } throw Error('Timed out waiting for ' + label); };
  const item = async name => (await request('state')).items.filter(i => i.target.endsWith('/' + name)).at(-1);
  const PURCHASES = {
    'purchase-1': { title: 'Humble Book Bundle: Synthetic Shelf', items: [['item-1', 'Synthetic Prose', [['EPUB', 'prose.epub', 1000], ['PDF', 'prose.pdf', 2000]]], ['item-2', 'Synthetic Comic', [['CBZ', 'comic vol 1.cbz', 3000], ['CBZ', 'comic vol 2.cbz', 3000]]]] },
    'purchase-2': { title: 'Humble Book Bundle: Synthetic Network', items: [['item-3', 'Slow Title', [['EPUB', 'slow.epub', config.slowSize]]], ['item-4', 'Expiring Title', [['EPUB', 'expiring.epub', 1000]]], ['item-5', 'Cancelled Title', [['EPUB', 'cancel.epub', config.slowSize]]], ['item-6', 'Restart Title', [['EPUB', 'restart.epub', config.slowSize]]]] }
  };
  const signs = {};
  let mode = 'ok';
  chrome.runtime.onMessage.addListener((m, sender, respond) => {
    if (m?.type !== 'HCL_DL_TEST_PROVIDER' || sender.id !== chrome.runtime.id) return false;
    const q = m.message;
    if (mode === 'unavailable') { respond({ ok: false, code: 'provider-unavailable' }); return false; }
    if (q.op === 'metadata') respond({ ok: true, detail: { purchaseId: q.purchaseId, purchaseTitle: PURCHASES[q.purchaseId].title, otherEntitlements: 0,
      items: PURCHASES[q.purchaseId].items.map(([itemId, title, files]) => ({ itemId, title, status: 'downloadable', problems: [], files: files.map(([label, link, size]) => ({ platform: 'ebook', downloadKey: null, label, link, size, md5: null, sha1: null })) })) } });
    else if (q.op === 'sign') {
      const n = signs[q.ref.link] = (signs[q.ref.link] ?? 0) + 1;
      // The first link for expiring.epub has already expired (HTTP 403).
      respond({ ok: true, url: `${base}/files/${q.ref.link === 'expiring.epub' && n === 1 ? 'expired' : encodeURIComponent(q.ref.link)}?token=SYNTHETIC_SECRET` });
    } else respond({ ok: false, code: 'invalid' });
    return false;
  });
  const obs = (nativeId, title, parentId, parentTitle, formats) => ({ scope: { principalId: 'principal-A', userId: 'hub-A' }, namespace: 'download_drm_free', nativeId, title, parentId, parentTitle, source: 'authenticated-humble-library',
    observedAt: '2026-11-01T00:00:00.000Z', firstObservedAt: '2026-11-01T00:00:00.000Z', delivery: { platforms: ['ebook'], formats },
    eligibility: { expired: false, preOrdered: false, outOfStock: false, redeemable: true, directRedeem: false, parentPreOrder: false, revoked: null, temporaryAccess: null, giftStatus: 'unassigned', parentType: 'bundle', integration: 'none', redemptionGroups: 'none',
      unavailableBefore: { state: 'none', value: null }, unavailableAfter: { state: 'none', value: null }, redeemedAt: { state: 'none', value: null } } });
  const planAndQueue = async (purchaseId, names, policy = {}) => {
    const plan = await request('plan', { purchaseIds: [purchaseId], policy });
    const keys = plan.entries.filter(e => names.includes(e.fileName)).map(e => e.fileKey);
    check(keys.length === names.length, `plan lists ${names.join(', ')}`);
    return request('enqueue', { purchaseIds: [purchaseId], policy, fileKeys: keys });
  };

  const seed = () => chrome.storage.local.set({ humbleAccountId: ACCOUNT, humbleProfileLabel: '', hclDownloadsExperimental: true, libraryEntitlements: { version: 1, scopes: [{ principalId: 'principal-A', userId: 'hub-A', localAccountId: ACCOUNT, profileLabel: '', lastScan: null, sync: null,
      observations: [obs('item-1', 'Synthetic Prose', 'purchase-1', PURCHASES['purchase-1'].title, ['epub', 'pdf']), obs('item-2', 'Synthetic Comic', 'purchase-1', PURCHASES['purchase-1'].title, ['cbz']),
        ...['item-3', 'item-4', 'item-5', 'item-6'].map(id => obs(id, PURCHASES['purchase-2'].items.find(i => i[0] === id)[1], 'purchase-2', PURCHASES['purchase-2'].title, ['epub']))] }] } });
  if (phase === 'seed') { await seed(); return { checks: ['synthetic saved Library seeded'] }; }
  if (phase === 'humble') {
    // A real content script on an intercepted Humble Library page signs the files.
    await until('a Humble tab registered', async () => (await request('state')).providerTabs > 0, 30000); checks.push('the Humble tab registered itself as the link provider');
    const meta = await request('metadata', { purchaseId: 'purchase-1' });
    check(meta.ok && meta.items.every(i => i.resolution === 'verified') && meta.files === 4, 'details from the Humble page: ' + JSON.stringify(meta)); checks.push('the content script read and parsed the account-checked purchase page');
    const plan = await request('plan', { purchaseIds: ['purchase-1'], policy: {} });
    const q = await request('enqueue', { purchaseIds: ['purchase-1'], policy: {}, fileKeys: plan.entries.filter(e => e.include).map(e => e.fileKey) });
    check(q.added === 3, 'queued from Humble details');
    await until('Humble-signed downloads complete', async () => (await request('state')).counts.completed === 3);
    checks.push('files signed by the Humble tab downloaded natively and were recorded');
    const stored = JSON.stringify(await chrome.storage.local.get(null));
    check(!stored.includes('SYNTHETIC_SECRET') && !stored.includes('127.0.0.1'), 'no links stored'); checks.push('no signed links are stored');
    // The compatibility report describes the page and signing structure without any identifier,
    // title, file name or link.
    const { report } = await request('diagnostics'), text = JSON.stringify(report);
    for (const secret of ['purchase-1', 'item-1', 'item-2', 'principal-A', 'hub-A', 'Synthetic', 'prose', 'comic vol', 'SYNTHETIC_SECRET', 'token=', '/files/', ACCOUNT])
      check(!text.includes(secret), 'the report leaks ' + secret + ': ' + text);
    const detail = report.provider.details.at(-1), signing = report.provider.signing.filter(e => e.outcome === 'signed');
    check(detail.outcome === 'parsed' && detail.shape.components === 1 && detail.shape.purchaseIdMatches === true && detail.shape.items === 2 && detail.shape.linkKinds.relative === 4 && detail.shape.labels.EPUB === 1, 'detail shape: ' + JSON.stringify(detail));
    check(signing.length === 3 && signing.every(e => e.shape.ok === true && e.shape.linkMatch && e.shape.queryParameterNames.includes('token') && Object.keys(e.shape.hosts).length === 1), 'signing shape: ' + JSON.stringify(signing));
    check(report.provider.discovery.at(-1).candidates === 1 && report.provider.discovery.at(-1).foundInChunk >= 1, 'discovery: ' + JSON.stringify(report.provider.discovery));
    check(report.storage.database.storesWithLinks.length === 0 && report.storage.database.stores.attempts === 3, 'the download database holds no link: ' + JSON.stringify(report.storage.database));
    check(report.storage.local.keysWithLinks.length === 0 && report.history.length === 3 && report.history.every(h => h.sizeCheck === 'matches-expected'), 'report storage and history: ' + JSON.stringify([report.storage, report.history]));
    checks.push('the compatibility report describes page, discovery and signing structure without identifiers, titles or links');
    const s = await request('state');
    return { checks, targets: s.items.filter(i => i.state === 'completed').map(i => i.target) };
  }
  if (phase === 'main') {
    const before = await request('state');
    check(before.permission === true, 'the downloads permission is available'); checks.push('downloads permission available to the background');
    await seed();
    const inv = await request('inventory');
    check(inv.bound && inv.purchases.length === 2, 'saved Library purchases are offered'); checks.push('download inventory comes from saved Library records');
    const meta = await request('metadata', { purchaseId: 'purchase-1' });
    check(meta.ok && meta.items.every(i => i.resolution === 'verified') && meta.files === 4, 'details admitted: ' + JSON.stringify(meta)); checks.push('purchase details admitted against saved entitlements');
    const plan = await request('plan', { purchaseIds: ['purchase-1'], policy: {} });
    const chosen = plan.entries.filter(e => e.include).map(e => e.fileName).sort();
    check(JSON.stringify(chosen) === JSON.stringify(['comic vol 1.cbz', 'comic vol 2.cbz', 'prose.epub']), 'preferred formats with both comic volumes: ' + chosen); checks.push('plan keeps both comic volumes and the preferred book format');
    const queued = await request('enqueue', { purchaseIds: ['purchase-1'], policy: {}, fileKeys: plan.entries.filter(e => e.include).map(e => e.fileKey) });
    check(queued.added === 3, 'three files queued');
    await until('three completed downloads', async () => (await request('state')).counts.completed === 3);
    const history = await request('history');
    check(history.length === 3 && history.every(h => h.evidence === 'browser-reported-complete' && h.sizeCheck === 'matches-expected' && !h.nameDiffers && h.actualName === h.intendedName), 'completion records: ' + JSON.stringify(history));
    checks.push('native downloads started from just-in-time links and recorded on completion');
    const again = await request('enqueue', { purchaseIds: ['purchase-1'], policy: {}, fileKeys: plan.entries.filter(e => e.include).map(e => e.fileKey) });
    check(again.added === 0 && again.skipped.every(s => s.reason === 'completed-before'), 'completed files are not downloaded again'); checks.push('incremental: completed files are skipped');
    await planAndQueue('purchase-1', ['prose.epub'], { redownload: true });
    await until('redownload', async () => (await request('history')).some(h => h.intendedPath.endsWith('/prose.epub') && h.nameDiffers && /^prose ?\(1\)\.epub$/u.test(h.actualName)));
    checks.push('an explicit new copy never overwrites: the browser renamed it, and the actual name is recorded beside the intended one');

    // Organization: the reference-compatible folders, and stable folder assignments.
    const ref = await request('preview', { purchaseIds: ['purchase-1'], organization: { preset: 'reference-compatible' } });
    check(ref.folders[0].folder === '000000_SyntheticShelf' && ref.folders[0].example.startsWith('Humble Library/Books/Comics/000000_SyntheticShelf/') && ref.folders[0].state === 'new', 'reference-compatible preview: ' + JSON.stringify(ref));
    const same = await request('preview', { purchaseIds: ['purchase-1'] });
    check(same.folders[0].state === 'existing' && same.folders[0].folder === 'Humble Book Bundle_ Synthetic Shelf', 'the folder first used is kept: ' + JSON.stringify(same));
    checks.push('folder previews: the reference-compatible convention, and a purchase keeps the folder it was first given');

    // Background discovery reads the purchase not read yet, and starts nothing.
    const queuedBefore = (await request('state')).items.length;
    const marked = await request('discover', { mode: 'new' });
    check(marked.marked === 1, 'one new purchase to read: ' + JSON.stringify(marked));
    await until('background discovery finished', async () => { const d = (await request('state')).discovery; return d && d.counts.pending === 0 && d.counts.complete === 2 && !d.running; });
    check((await request('state')).items.length === queuedBefore, 'discovery queued nothing'); checks.push('background discovery reads new purchases and never queues a download');
    await planAndQueue('purchase-2', ['expiring.epub']);
    await until('expired link replaced', async () => (await item('expiring.epub'))?.state === 'completed');
    check(signs['expiring.epub'] === 2, 'a fresh link was requested after the expired one'); checks.push('an expired link (HTTP 403) is replaced by a fresh one and completes');

    await planAndQueue('purchase-2', ['slow.epub']);
    const slow = await until('slow download running', async () => { const i = await item('slow.epub'); return i?.state === 'downloading' && i.progress?.received > 0 && i; });
    await request('command', { action: 'pause', ids: [slow.id] });
    let seen; await until('paused in the browser', async () => { const i = seen = await item('slow.epub'); return i.state === 'paused' && i.progress?.paused; }, 15000).catch(e => { throw Error(e.message + ' ' + JSON.stringify({state: seen.state, error: seen.error, progress: seen.progress})); });
    checks.push('pause reaches the browser download');
    await sleep(500);
    await request('command', { action: 'resume', ids: [slow.id] });
    await until('resumed download completes', async () => (await item('slow.epub'))?.state === 'completed');
    checks.push('resume continues the same transfer to completion');

    await planAndQueue('purchase-2', ['cancel.epub']);
    const cancel = await until('cancellable download running', async () => { const i = await item('cancel.epub'); return i?.state === 'downloading' && i; });
    await request('command', { action: 'cancel', ids: [cancel.id] });
    check((await item('cancel.epub')).state === 'cancelled', 'cancelled'); await sleep(1000);
    check((await item('cancel.epub')).state === 'cancelled', 'stays cancelled after the browser reports it'); checks.push('cancel stops the browser download and stays cancelled');

    mode = 'unavailable';
    await planAndQueue('purchase-1', ['comic vol 1.cbz'], { redownload: true });
    await until('provider unavailable is reported', async () => (await request('state')).blocked?.reason === 'provider-unavailable');
    mode = 'ok'; await request('command', { action: 'resume-all' });
    await until('continues after the provider returns', async () => (await item('comic vol 1.cbz'))?.state === 'completed');
    checks.push('without a Humble tab the queue waits, then continues');

    await request('command', { action: 'pause-all' });
    await planAndQueue('purchase-1', ['comic vol 2.cbz'], { redownload: true });
    await chrome.storage.local.set({ humbleAccountId: OTHER });
    await request('command', { action: 'resume-all' }); await sleep(1500);
    // The queue view belongs to the active account: the other account's entry is not listed, and no link was requested for it.
    const signedBefore = signs['comic vol 2.cbz'] ?? 0;
    check(!(await item('comic vol 2.cbz')) && (signs['comic vol 2.cbz'] ?? 0) === signedBefore, 'held while another saved account is active'); checks.push('queued work never runs under another saved account, and is not shown under it');
    await chrome.storage.local.set({ humbleAccountId: ACCOUNT }); await request('command', { action: 'resume-all' }); await sleep(1500);
    check((await item('comic vol 2.cbz')).state === 'queued', 'switching back does not silently release it');
    const waiting = (await request('sessions')).filter(x => x.status === 'held' && x.held.reason === 'account-changed' && x.open);
    check(waiting.length >= 1, 'held sessions are listed for review: ' + JSON.stringify(await request('sessions')));
    for (const x of waiting) await request('session-command', { action: 'release', sessionId: x.id });
    await until('runs once released', async () => (await item('comic vol 2.cbz'))?.state === 'completed');
    checks.push('switching back to the account does not silently release its work; releasing the reviewed session does');

    const stored = JSON.stringify(await chrome.storage.local.get(null));
    check(!stored.includes('SYNTHETIC_SECRET') && !stored.includes('127.0.0.1'), 'no download links in extension storage'); checks.push('no signed links are stored');
    const status = JSON.stringify(await request('state')) + JSON.stringify(await request('history'));
    check(!/[A-Za-z]:\\|\/tmp\/|\/home\/|SYNTHETIC_SECRET/u.test(status), 'page views carry no browser paths or links'); checks.push('status views carry no file system paths or links');

    // Left running across the background restart.
    await planAndQueue('purchase-2', ['restart.epub']);
    await until('restart download running', async () => (await item('restart.epub'))?.state === 'downloading');
    return { checks, signs };
  }
  if (phase === 'revoke') {
    await chrome.permissions.remove({ permissions: ['downloads'] });
    await until('permission removed', async () => !(await request('state')).permission);
    await planAndQueue('purchase-1', ['prose.epub'], { redownload: true });
    await sleep(1500);
    check((await item('prose.epub')).state === 'queued', 'nothing starts without the permission'); checks.push('without the downloads permission queued files wait');
    return { checks };
  }
  if (phase === 'regrant') {
    const s = await request('state'); check(s.permission, 'permission granted again');
    // This page's stand-in provider listener starts now; a link request made before it existed blocked the queue.
    if (s.blocked) await request('command', { action: 'resume-all' });
    let seen; await until('continues after the permission returns', async () => (seen = await item('prose.epub'))?.state === 'completed', 60000).catch(async e => { throw Error(e.message + ' ' + JSON.stringify({ item: seen, blocked: (await request('state')).blocked })); });
    checks.push('granting the permission again continues the queue');
    return { checks };
  }
  if (phase === 'restart') {
    await until('download finished across the background restart is recorded', async () => (await item('restart.epub'))?.state === 'completed');
    const h = (await request('history')).find(r => r.intendedPath.endsWith('/restart.epub'));
    check(h?.sizeCheck === 'matches-expected', 'restart completion recorded'); checks.push('a transfer that finished while the background was stopped is reconciled');
    const s = await request('state');
    return { checks, targets: s.items.filter(i => i.state === 'completed').map(i => i.target), counts: s.counts };
  }
  throw Error('Unknown phase ' + phase);
}
