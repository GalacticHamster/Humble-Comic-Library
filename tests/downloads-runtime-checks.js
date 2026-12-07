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
  if (globalThis.hclTestDownloadListener) chrome.runtime.onMessage.removeListener(globalThis.hclTestDownloadListener);
  globalThis.hclTestDownloadListener = (m, sender, respond) => {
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
  };
  chrome.runtime.onMessage.addListener(globalThis.hclTestDownloadListener);
  const obs = (nativeId, title, parentId, parentTitle, formats) => ({ scope: { principalId: 'principal-A', userId: 'hub-A' }, namespace: 'download_drm_free', nativeId, title, parentId, parentTitle, source: 'authenticated-humble-library',
    observedAt: '2026-11-01T00:00:00.000Z', firstObservedAt: '2026-11-01T00:00:00.000Z', delivery: { platforms: ['ebook'], formats },
    eligibility: { expired: false, preOrdered: false, outOfStock: false, redeemable: true, directRedeem: false, parentPreOrder: false, revoked: null, temporaryAccess: null, giftStatus: 'unassigned', parentType: 'bundle', integration: 'none', redemptionGroups: 'none',
      unavailableBefore: { state: 'none', value: null }, unavailableAfter: { state: 'none', value: null }, redeemedAt: { state: 'none', value: null } } });
  const planAndQueue = async (purchaseId, names, policy = {}) => {
    const plan = await request('plan', { purchaseIds: [purchaseId], policy });
    const keys = plan.entries.filter(e => names.includes(e.fileName)).map(e => e.fileKey);
    check(keys.length === names.length, `plan lists ${names.join(', ')}`);
    return request('enqueue', { purchaseIds: [purchaseId], policy, fileKeys: keys, stamp: plan.stamp });
  };

  const seed = () => chrome.storage.local.set({ humbleAccountId: ACCOUNT, humbleProfileLabel: '', hclDownloadsExperimental: true, libraryEntitlements: { version: 1, scopes: [{ principalId: 'principal-A', userId: 'hub-A', localAccountId: ACCOUNT, profileLabel: '', lastScan: null, sync: null,
      observations: [obs('item-1', 'Synthetic Prose', 'purchase-1', PURCHASES['purchase-1'].title, ['epub', 'pdf']), obs('item-2', 'Synthetic Comic', 'purchase-1', PURCHASES['purchase-1'].title, ['cbz']),
        ...['item-3', 'item-4', 'item-5', 'item-6'].map(id => obs(id, PURCHASES['purchase-2'].items.find(i => i[0] === id)[1], 'purchase-2', PURCHASES['purchase-2'].title, ['epub']))] }] } });
  if (phase.startsWith('manager-')) {
    const el = id => document.getElementById(id), label = id => el(id).textContent;
    const button = text => [...document.querySelectorAll('button')].find(b => b.textContent === text && b.getClientRects().length);
    const control = key => [...document.querySelectorAll('[data-control]')].find(n => n.dataset.control === key);
    const input = (id, value) => { el(id).value = value; el(id).dispatchEvent(new Event('input', { bubbles: true })); };
    const open = async key => {
      const summary = await until(key, () => control('open/' + key), 10000);
      if (!summary.parentNode.open) summary.click();
    };
    const nav = name => document.querySelector('[data-view="' + name + '"]').click();
    if (phase === 'manager-library') {
      await seed();
      const meta = await request('metadata', { purchaseId: 'purchase-1' });
      check(meta.files === 4, 'synthetic files verified by real worker');
      input('dl-search', 'Synthetic Prose');
      await until('inventory', () => /1 matching purchase/.test(label('dl-inventory-status')), 15000);
      await chrome.storage.local.set({ hclLibraryEntitlementControl: { token: 'synthetic', startedAt: new Date().toISOString() } });
      const deferred = await request('metadata', { purchaseId: 'purchase-2' });
      check(!deferred.ok && deferred.code === 'library-sync', 'file discovery defers during ownership sync');
      await chrome.storage.local.remove('hclLibraryEntitlementControl');
      el('dl-select-filtered').click();
      await until('filtered selection contains only the matching title', () => /1 title/.test(label('dl-selection')), 5000);
      input('dl-search', '');
      check(/1 title/.test(label('dl-selection')), 'clearing the filter retains selection');
      el('dl-select-all').click();
      await until('whole library includes both purchases', () => /6 titles/.test(label('dl-selection')), 5000);
      el('dl-clear-selection').click();
      await until('selection cleared', () => /0 titles/.test(label('dl-selection')), 5000);
      await open('p/purchase-1');
      await open('purchase-1/item-1');
      const pdf = await until('PDF override', () => [...el('dl-purchases').querySelectorAll('label')].find(x => x.textContent.includes('prose.pdf'))?.querySelector('input'), 15000);
      pdf.focus();
      pdf.click();
      check(document.activeElement === pdf, 'file selection keeps keyboard focus');
      const key = pdf.dataset.control;
      await chrome.storage.local.set({ humbleProfileLabel: 'Synthetic account' });
      await until('background refresh restores the focused selected file', () =>
        /Synthetic account/.test(label('dl-account')) && document.activeElement === control(key) && control(key)?.checked, 10000);
      el('dl-plan').click();
      await until('reviewed plan', () => !el('dl-start').disabled, 12000);
      check(/1 file from 1 title/.test(label('dl-plan-summary')) && /prose.pdf/.test(label('dl-plan-list')), 'individual selection overrides default format');
      check([...el('dl-plan-list').querySelectorAll('input')].filter(x => x.checked).length === 1, 'exactly one file is selected');
      checks.push('manager filters, scoped selections, title/file disclosure, focused override and actual plan');
    }
    if (phase === 'manager-preferences') {
      nav('preferences');
      input('dl-format-book', 'PDF, EPUB');
      input('dl-org-preset', 'reference-compatible');
      await until('selected path preview', () => /SyntheticShelf/.test(label('dl-org-list')), 10000);
      check(/Paths for selected purchases/.test(label('dl-org-status')), 'preview uses saved checked details');
      el('dl-org-save').click();
      await until('saved format preferences', async () => (await request('policy')).formats.preferences?.book?.[0] === 'pdf', 10000);
      el('dl-clear-selection').click();
      input('dl-org-root', 'Humble Library');
      await until('reference example', () => /261028_KurtBusieksAstroCityThe30thAnniversaryByImageComics/.test(label('dl-org-list')), 10000);
      checks.push('manager saves format priorities and previews real and reference-compatible paths');
    }
    if (phase === 'manager-metadata') {
      const selection = { purchaseIds: ['purchase-1'], itemIds: ['item-1'], expectedAccount: ACCOUNT };
      const plan = await request('plan', selection), pdf = plan.entries.find(row => row.fileName === 'prose.pdf');
      const db = await LibraryDownloadStore.indexedDB(indexedDB, 'hcl-downloads-humble');
      await db.tx(['files'], 'readwrite', async t => {
        const saved = await t.get('files', [ACCOUNT, pdf.fileKey]);
        await t.put('files', { ...saved, expectedSize: saved.expectedSize + 10 });
      });
      const submission = { ...selection, stamp: plan.stamp, fileKeys: [pdf.fileKey] };
      const stale = await request('enqueue', submission).catch(e => e);
      check(stale instanceof Error && /File information or selection preferences changed/.test(stale.message), 'updated file facts invalidate a confirmed plan');
      const wrong = await request('enqueue', { ...submission, expectedAccount: OTHER }).catch(e => e);
      check(wrong instanceof Error && /saved account changed/.test(wrong.message), 'a stale account cannot start a reviewed plan');
      check((await request('sessions')).length === 0, 'neither rejected plan creates a session');
      await request('metadata', { purchaseId: 'purchase-1' });
      await db.close();
      checks.push('reviewed plan cannot submit changed metadata or a foreign account, and creates no stale session');
    }
    if (phase === 'manager-activity') {
      nav('library');
      await open('p/purchase-1');
      const title = await until('comic title', () => control('title/purchase-1/item-2'), 10000);
      title.click();
      el('dl-plan').click();
      await until('comic plan', () => !el('dl-start').disabled && /2 files/.test(label('dl-plan-summary')), 12000);
      const review = await request('plan', { purchaseIds: ['purchase-1'], itemIds: ['item-2'], expectedAccount: ACCOUNT });
      const invalid = await request('enqueue', { purchaseIds: ['purchase-1'], itemIds: ['item-1'], expectedAccount: ACCOUNT,
        stamp: review.stamp, fileKeys: review.entries.map(f => f.fileKey) }).catch(e => e);
      check(invalid instanceof Error && /Review a new plan/.test(invalid.message), 'review for a different selection cannot queue files');
      await chrome.storage.local.set({ hclLibraryEntitlementControl: { token: 'synthetic', startedAt: new Date().toISOString() } });
      el('dl-start').click();
      await until('queue activity', () => !el('dl-activity').hidden && /2 waiting/.test(label('dl-queue-status')), 15000);
      await until('download group actions', () => button('Hold new transfers'), 10000);
      button('Hold new transfers').click();
      await until('held group visible', () => button('Review and release group'), 12000).catch(async e => {
        throw Error(e.message + ' ' + JSON.stringify({ message: label('dl-message'), groups: await request('sessions') }));
      });
      check((await request('state')).counts.completed === 0, 'held work has not downloaded');
      await chrome.storage.local.remove('hclLibraryEntitlementControl');
      checks.push('manager rejects a mismatched review, queues the exact plan, and displays held-group recovery');
    }
    if (phase === 'manager-completed') {
      for (const session of await request('sessions')) if (session.open) await request('session-command', { action: 'release', sessionId: session.id, expectedAccount: ACCOUNT });
      await request('command', { action: 'resume-all', expectedAccount: ACCOUNT });
      await until('two native completions', async () => (await request('state')).counts.completed === 2, 30000);
      await planAndQueue('purchase-1', ['comic vol 1.cbz'], { redownload: true });
      await until('native conflict completion', async () => (await request('state')).counts.completed === 3, 20000);
      nav('completed');
      await until('completed rows', () => /comic vol 1.cbz/.test(label('dl-history')) && /filename differ/i.test(label('dl-history-status')), 12000);
      el('dl-history-discrepancy').click();
      await until('filtered discrepancy rows', () => el('dl-history').querySelectorAll('article').length === 1, 12000);
      check(/comic vol 1/.test(label('dl-history')) && !/comic vol 2/.test(label('dl-history')), 'history filtering keeps only the renamed copy');
      nav('library');
      input('dl-download-filter', 'completed');
      await until('completed purchase', () => /1 matching purchase/.test(label('dl-inventory-status')), 10000);
      input('dl-download-filter', '');
      nav('completed');
      await until('discrepancy view restored', () => el('dl-history').querySelectorAll('article').length === 1, 10000);
      checks.push('manager history shows native filename discrepancies and filters to renamed copies');
    }
    if (phase === 'manager-scale') {
      await until('reopened Download Manager', () => /2 matching purchases/.test(label('dl-inventory-status')), 15000);
      check((await request('state')).counts.completed === 3 && el('dl-format-book').value.startsWith('PDF'), 'reopening preserves history and preferences');
      const { libraryEntitlements } = await chrome.storage.local.get('libraryEntitlements');
      const rows = Array.from({ length: 8250 }, (_, i) => obs('scale-item-' + i, 'Synthetic Title ' + i, 'scale-group-' + Math.floor(i / 40), 'Synthetic Purchase ' + Math.floor(i / 40), ['epub']));
      libraryEntitlements.scopes[0].observations.push(...rows);
      nav('library');
      const start = performance.now();
      await chrome.storage.local.set({ libraryEntitlements });
      await until('large inventory', () => /209 matching purchases/.test(label('dl-inventory-status')), 45000);
      const load = performance.now() - start;
      check(el('dl-purchases').children.length === 12, 'large library keeps a bounded DOM');
      const samples = [];
      for (let i = 0; i < 20; i++) {
        const t = performance.now();
        input('dl-search', 'Synthetic Title ' + (100 + i));
        samples.push(performance.now() - t);
      }
      input('dl-search', '');
      const selectedAt = performance.now();
      el('dl-select-all').click();
      await Promise.resolve();
      const selectedIn = performance.now() - selectedAt;
      check(/8,256 titles/.test(label('dl-selection')), 'entire library selection spans all pages');
      const db = await LibraryDownloadStore.indexedDB(indexedDB, 'hcl-downloads-humble');
      const observedAt = new Date().toISOString();
      await db.tx(['files', 'purchases'], 'readwrite', async t => {
        for (let i = 0; i < rows.length; i += 40) {
          const group = rows.slice(i, i + 40), parent = group[0], items = [];
          for (const row of group) {
            items.push({ itemId: row.nativeId, title: row.title, resolution: 'verified', files: 2 });
            for (const format of ['epub', 'pdf']) {
              const name = row.nativeId + '.' + format;
              await t.put('files', { accountId: ACCOUNT, provider: 'humble', purchaseId: parent.parentId, purchaseTitle: parent.parentTitle,
                itemId: row.nativeId, itemTitle: row.title, fileKey: 'humble:' + name, fileName: name, format, label: format.toUpperCase(),
                contentType: 'book', expectedSize: 4096, supplemental: false, checksums: {}, observedAt, itemVerifiedAt: observedAt,
                providerRef: { ...row.scope, purchaseId: parent.parentId, itemId: row.nativeId, link: name, platform: 'ebook' } });
            }
          }
          await t.put('purchases', { accountId: ACCOUNT, purchaseId: parent.parentId, purchaseTitle: parent.parentTitle, status: 'complete', observedAt, items });
        }
      });
      await db.close();
      const plannedAt = performance.now();
      el('dl-plan').click();
      await until('large reviewed plan', () => /8,25[0-6] files/.test(label('dl-plan-summary')), 75000);
      const plannedIn = performance.now() - plannedAt;
      check(el('dl-plan-list').children.length === 32, 'large plan keeps a bounded DOM');
      samples.sort((a, b) => a - b);
      checks.push(`8,256 titles, 209 purchases, 16,500 synthetic file records, 12 mounted purchase rows and 32 plan rows. Storage-to-render ${load.toFixed(0)} ms, search/filter median ${samples[10].toFixed(1)} ms and p95 ${samples[18].toFixed(1)} ms, whole-library select ${selectedIn.toFixed(1)} ms, large plan ${plannedIn.toFixed(0)} ms`);
    }
    if (phase === 'manager-narrow') {
      check(!el('dl-preferences').hidden, 'native Enter activates the keyboard-focused navigation control');
      await chrome.storage.local.set({ galacticHamsterAppearance: { mode: 'dark', followGl: false } });
      await until('dark theme', () => document.documentElement.dataset.ghTheme === 'dark', 10000);
      check(innerWidth <= 520 && document.documentElement.scrollWidth <= innerWidth, 'narrow dark layout does not overflow horizontally');
      check(getComputedStyle(document.activeElement).outlineStyle !== 'none', 'keyboard focus has a visible outline');
      checks.push('native keyboard navigation, visible focus, dark theme and no horizontal overflow at 500 CSS pixels');
    }
    return { checks };
  }
  if (phase === 'seed') { await seed(); return { checks: ['synthetic saved Library seeded'] }; }
  if (phase === 'humble') {
    // A real content script on an intercepted Humble Library page signs the files.
    await until('a Humble tab registered', async () => (await request('state')).providerTabs > 0, 30000); checks.push('the Humble tab registered itself as the link provider');
    const meta = await request('metadata', { purchaseId: 'purchase-1' });
    check(meta.ok && meta.items.every(i => i.resolution === 'verified') && meta.files === 4, 'details from the Humble page: ' + JSON.stringify(meta)); checks.push('the content script read and parsed the account-checked purchase page');
    const plan = await request('plan', { purchaseIds: ['purchase-1'], policy: {} });
    const q = await request('enqueue', { purchaseIds: ['purchase-1'], policy: {}, fileKeys: plan.entries.filter(e => e.include).map(e => e.fileKey), stamp: plan.stamp });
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
    const queued = await request('enqueue', { purchaseIds: ['purchase-1'], policy: {}, fileKeys: plan.entries.filter(e => e.include).map(e => e.fileKey), stamp: plan.stamp });
    check(queued.added === 3, 'three files queued');
    await until('three completed downloads', async () => (await request('state')).counts.completed === 3);
    const history = await request('history');
    check(history.length === 3 && history.every(h => h.evidence === 'browser-reported-complete' && h.sizeCheck === 'matches-expected' && !h.nameDiffers && h.actualName === h.intendedName), 'completion records: ' + JSON.stringify(history));
    checks.push('native downloads started from just-in-time links and recorded on completion');
    const again = await chrome.runtime.sendMessage({ type: 'HCL_DL', op: 'enqueue', purchaseIds: ['purchase-1'], policy: {},
      fileKeys: plan.entries.filter(e => e.include).map(e => e.fileKey), stamp: plan.stamp });
    const upToDate = await request('plan', { purchaseIds: ['purchase-1'], policy: {} });
    check(!again.ok && upToDate.entries.filter(e => e.status === 'completed-before').every(e => !e.selectable)
      && upToDate.summary.completedBefore === 3, 'completed files are not downloaded again'); checks.push('incremental: stale plans are rejected and completed files are skipped');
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
    if (!config.firefox) {
      await planAndQueue('purchase-2', ['restart.epub']);
      await until('restart download running', async () => (await item('restart.epub'))?.state === 'downloading');
    }
    return { checks, signs };
  }
  if (phase === 'revoke') {
    await request('command', { action: 'pause-all' });
    await planAndQueue('purchase-1', ['prose.epub'], { redownload: true });
    await until('pending group before revocation', async () => (await item('prose.epub'))?.state === 'queued', 10000);
    await chrome.permissions.remove({ permissions: ['downloads'] });
    await until('permission removed', async () => !(await request('state')).permission);
    await until('affected groups held', async () => (await request('sessions')).some(s => s.open && s.held?.reason === 'permission-revoked'));
    const attempt = await planAndQueue('purchase-1', ['prose.epub'], { redownload: true }).catch(e => e);
    check(attempt instanceof Error && /Enable downloads/u.test(attempt.message), 'new plans are refused without permission');
    check((await item('prose.epub')).state === 'queued', 'nothing starts without the permission'); checks.push('without download permission new plans are refused and pending files are held');
    return { checks };
  }
  if (phase === 'regrant') {
    const s = await request('state'); check(s.permission, 'permission granted again');
    // This page's stand-in provider listener starts now; a link request made before it existed blocked the queue.
    await request('command', { action: 'resume-all' });
    check((await item('prose.epub')).state === 'queued', 'resume all does not release the affected group');
    for (const group of (await request('sessions')).filter(row => row.open && row.held?.reason === 'permission-revoked')) {
      await request('session-command', { action: 'release', sessionId: group.id });
    }
    let seen; await until('continues after the permission returns', async () => (seen = await item('prose.epub'))?.state === 'completed', 60000).catch(async e => { throw Error(e.message + ' ' + JSON.stringify({ item: seen, blocked: (await request('state')).blocked })); });
    checks.push('permission restoration leaves unstarted work held until its group is explicitly released');
    await planAndQueue('purchase-2', ['restart.epub']);
    await until('restart download running', async () => (await item('restart.epub'))?.state === 'downloading');
    return { checks };
  }
  if (phase === 'restart') {
    await until('download finished across the background restart is recorded', async () => (await item('restart.epub'))?.state === 'completed', 30000)
      .catch(async e => { throw Error(e.message + ' ' + JSON.stringify({ row: await item('restart.epub'), state: (await request('state')).blocked })); });
    const h = (await request('history')).find(r => r.intendedPath.endsWith('/restart.epub'));
    check(h?.sizeCheck === 'matches-expected', 'restart completion recorded'); checks.push('a transfer that finished while the background was stopped is reconciled');
    const s = await request('state');
    return { checks, targets: s.items.filter(i => i.state === 'completed').map(i => i.target), counts: s.counts };
  }
  throw Error('Unknown phase ' + phase);
}
