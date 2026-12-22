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
  if (config.spotlight) PURCHASES['purchase-2000ad'] = config.spotlight;
  const signs = {}, metadataReads = [];
  let mode = 'ok', signGate = null;
  if (globalThis.hclTestDownloadListener) chrome.runtime.onMessage.removeListener(globalThis.hclTestDownloadListener);
  // Firefox can run each phase in its own script sandbox, where the earlier listener is not
  // reachable for removal. Only the newest phase recorded on the page answers.
  const providerPhase = document.documentElement.dataset.hclTestProvider = crypto.randomUUID();
  globalThis.hclTestDownloadListener = (m, sender, respond) => {
    if (m?.type !== 'HCL_DL_TEST_PROVIDER' || sender.id !== chrome.runtime.id) return false;
    if (document.documentElement.dataset.hclTestProvider !== providerPhase) return false;
    const q = m.message;
    if (mode === 'unavailable') { respond({ ok: false, code: 'provider-unavailable' }); return false; }
    if (q.op === 'metadata') {
      metadataReads.push(q.purchaseId);
      respond({ ok: true, detail: { purchaseId: q.purchaseId, purchaseTitle: PURCHASES[q.purchaseId].title, otherEntitlements: 0,
        items: PURCHASES[q.purchaseId].items.map(([itemId, title, files]) => ({ itemId, title, status: 'downloadable', problems: [], files: files.map(([label, link, size]) => ({ platform: 'ebook', downloadKey: null, label, link, size, md5: config.md5?.[link] ?? null, sha1: null })) })) } });
    }
    else if (q.op === 'sign') {
      const n = signs[q.ref.link] = (signs[q.ref.link] ?? 0) + 1;
      // The first link for expiring.epub has already expired (HTTP 403).
      const reply = { ok: true, url: `${base}/files/${q.ref.link === 'expiring.epub' && n === 1 ? 'expired' : encodeURIComponent(q.ref.link)}?token=SYNTHETIC_SECRET` };
      // A delayed provider (first-time action discovery, paced requests): the answer arrives later.
      if (signGate) { signGate.then(() => respond(reply)); return true; }
      respond(reply);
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

  const seed = (enabled = true) => chrome.storage.local.set({ humbleAccountId: ACCOUNT, humbleProfileLabel: '', hclDownloadsExperimental: enabled, libraryEntitlements: { version: 1, scopes: [{ principalId: 'principal-A', userId: 'hub-A', localAccountId: ACCOUNT, profileLabel: '', lastScan: null, sync: null,
      observations: [obs('item-1', 'Synthetic Prose', 'purchase-1', PURCHASES['purchase-1'].title, ['epub', 'pdf']), obs('item-2', 'Synthetic Comic', 'purchase-1', PURCHASES['purchase-1'].title, ['cbz']),
        ...PURCHASES['purchase-2'].items.map(([id, title]) => obs(id, title, 'purchase-2', PURCHASES['purchase-2'].title, ['epub']))] }] } });
  if (phase === 'workflow-options-titles' || phase === 'workflow-options-groups') {
    const title = phase.endsWith('titles');
    document.getElementById(title ? 'library-view-titles' : 'library-view-groups').click();
    const search = document.getElementById('library-search');
    search.value = title ? 'Synthetic Prose' : 'Synthetic Shelf';
    search.dispatchEvent(new Event('input', {bubbles: true}));
    const row = await until('matching Library entry', () => [...document.querySelectorAll('#library-preview details > summary')]
      .find(summary => summary.textContent.includes(title ? 'Synthetic Prose' : 'Synthetic Shelf')), 10000);
    if (!row.parentElement.open) row.click();
    const link = await until('visible download link', () => [...row.parentElement.querySelectorAll('a')]
      .find(a => a.textContent === (title ? 'Download files' : 'Download purchase') && a.getClientRects().length), 10000);
    const params = new URL(link.href).searchParams;
    check(params.get('purchase') === 'purchase-1' && params.get('title') === (title ? 'item-1' : null) && params.get('account') === ACCOUNT,
      'the Library link carries the exact selected title or purchase and account');
    link.click();
    return {checks: ['opened Download Manager from ' + (title ? 'Titles' : 'Bundles & Orders')]};
  }
  if (phase === 'workflow-launched-title' || phase === 'workflow-launched-purchase') {
    const titles = phase.endsWith('title') ? 1 : 2;
    await until('selection from the Library link', () => document.getElementById('dl-selection').textContent.startsWith(titles + ' title') &&
      /in 1 purchase/.test(document.getElementById('dl-selection').textContent), 12000);
    return {checks: ['Download Manager applied the source selection in the new tab']};
  }
  if (phase === 'ordinary-bootstrap') {
    await seed(false);
    return {checks: []};
  }
  if (phase === 'ordinary-start' || phase === 'ordinary-blocked') {
    const el = id => document.getElementById(id);
    const control = key => [...document.querySelectorAll('[data-control]')].find(n => n.dataset.control === key);
    const select = async key => (await until(key, () => control(key), 10000)).click();
    const open = async key => {
      const summary = await until(key, () => control('open/' + key), 10000);
      if (!summary.parentElement.open) summary.click();
    };
    const nav = view => document.querySelector('[data-view="' + view + '"]').click();
    const start = () => {
      if (config.firefox) document.documentElement.dataset.hclChecks = 'click-start';
      else el('dl-start').click();
    };
    if (phase === 'ordinary-start') {
      check((await request('state')).counts.queued === 0 && !(await request('sessions')).length, 'engine starts idle');
      const tabCount = (await chrome.tabs.query({})).length;
      await chrome.storage.local.set({hclDownloadsExperimental: true});
      await until('already-open library tab connected', async () => (await request('state')).providerTabs === 1, 12000).catch(async e => {
        const {providerTabs, experimental, migration} = await request('state');
        throw Error(e.message + ': ' + JSON.stringify({providerTabs, experimental, migration}));
      });
      await chrome.storage.local.set({hclDownloadsExperimental: false});
      await until('download manager disabled', async () => !(await request('state')).experimental, 10000);
      await chrome.storage.local.set({hclDownloadsExperimental: true});
      await chrome.storage.session.remove('hclDownloadProviderTabs');
      await until('local probe recovers an existing bridge without a saved registration', async () => (await request('check-humble-tab')).ready, 12000);
      const providerTab = (await chrome.tabs.query({})).find(tab => tab.url === base + '/home/library');
      check(providerTab, 'the opened synthetic library tab is identifiable');
      const activated = new Promise(resolve => {
        const listener = ({tabId}) => { if (tabId === providerTab.id) { chrome.tabs.onActivated.removeListener(listener); resolve(true); } };
        chrome.tabs.onActivated.addListener(listener);
      });
      el('dl-open-humble').click();
      const managerTab = await chrome.tabs.getCurrent();
      check((await chrome.tabs.get(providerTab.id)).active || await Promise.race([activated, sleep(5000).then(() => false)]), 'opening the library activates the existing tab: ' + el('dl-message').textContent + ' ' + document.documentElement.dataset.hclOrdinaryError);
      check((await chrome.tabs.query({})).length === tabCount, 'opening the library reused the existing tab');
      await chrome.tabs.update(managerTab.id, {active: true});

      check((await request('metadata', {purchaseId: 'purchase-1'})).files === 4, 'real bridge verifies the fixture account and caches its four files');
      await request('command', {action: 'pause-all', expectedAccount: ACCOUNT});
      const db = await LibraryDownloadStore.indexedDB(indexedDB, 'hcl-downloads-humble'), now = new Date().toISOString();
      await db.tx(['files', 'sessions', 'queue'], 'readwrite', async t => {
        const files = await t.query('files', {prefix: [ACCOUNT]});
        for (const [i, name] of ['comic vol 1.cbz', 'comic vol 2.cbz', 'prose.pdf'].entries()) {
          const file = files.find(f => f.fileName === name), held = i === 0, id = 'prior-' + i;
          await t.put('sessions', {id, accountId: ACCOUNT, status: held ? 'held' : 'active', held: held ? {reason: 'held-by-request'} : null, planned: 1, createdAt: now, initiations: 0, label: id});
          await t.put('queue', {id, accountId: ACCOUNT, sessionId: id, seq: i - 10, file, fileKey: file.fileKey, target: 'fixture/' + name,
            state: i === 2 ? 'paused' : 'queued', downloadId: null, resumeId: null, signings: 0, initiations: 0, resumes: 0, holds: 0, claim: 0, updatedAt: now});
        }
      });
      await db.close();
      nav('activity');
      await until('distinct old states', () => /1 group held/.test(el('dl-queue-status').textContent) &&
        /1 file paused/.test(el('dl-queue-status').textContent) && !el('dl-resume-all').hidden, 10000);
      nav('library');
      await open('p/purchase-1');
      await select('title/purchase-1/item-1');
      el('dl-plan').click();
      await until('new plan ready during a pause', () => !el('dl-start').disabled && /this plan only/.test(el('dl-start-status').textContent), 15000);
      start();
      await until('startup stage reaches Activity from the Humble tab', () => /download method is being located/.test(el('dl-startup').textContent) && /\d of \d/.test(el('dl-startup').textContent), 12000);
      await until('only the new file completed', async () => (await request('state')).counts.completed === 1, 30000);
      const groups = await request('sessions'), state = await request('state');
      check(state.paused && state.counts.paused === 1 && state.counts.queued === 2, 'global and individual pauses were preserved: ' + JSON.stringify({paused: state.paused, counts: state.counts, groups: groups.map(s => [s.label, s.status, s.counts])}));
      check(groups.filter(s => s.id.startsWith('prior-')).every(s => !s.initiations) &&
        groups.find(s => s.id === 'prior-0').status === 'held', 'older authorized, held, and individually paused groups did not start');
      await request('session-command', {action: 'cancel', sessionId: 'prior-1', expectedAccount: ACCOUNT});
      await request('session-command', {action: 'cancel', sessionId: 'prior-2', expectedAccount: ACCOUNT});
      await until('no resume action for held-only work', () => el('dl-resume-all').hidden && /1 group held/.test(el('dl-queue-status').textContent), 10000);
      return {checks: ['idle engine, existing authenticated fixture tab, registration recovery and tab reuse',
        'the production content script delivered its cold signing-discovery stage through the background to Activity',
        'first Start during global pause completed only the reviewed file and preserved earlier held, queued and paused work',
        'Activity distinguishes held and paused work and hides Resume when only held work remains']};
    }
    nav('library');
    await open('p/purchase-1');
    await open('purchase-1/item-1');
    const pdf = await until('PDF override', () => [...el('dl-purchases').querySelectorAll('label')]
      .find(n => n.textContent.includes('prose.pdf'))?.firstElementChild, 12000);
    pdf.click();
    el('dl-plan').click();
    await until('reviewed PDF plan', () => !el('dl-start').disabled, 10000);
    start();
    await until('blocked group explains action and counts as attention', () => /Blocked\. Humble did not provide a usable download action/.test(el('dl-sessions').textContent) &&
      /1 blocked/.test(el('dl-queue-status').textContent) && /Retry getting download links/.test(el('dl-sessions').textContent), 35000);
    check((await request('state')).counts.completed === 1, 'the signing failure did not start another file');
    const db = await LibraryDownloadStore.indexedDB(indexedDB, 'hcl-downloads-humble');
    try { check(!await db.tx(['control'], 'readonly', t => t.get('control', 'provider-action')), 'the rejected remembered action does not survive in the worker cache'); }
    finally { await db.close(); }
    nav('library');
    el('dl-plan').click();
    await until('queued selection identifies the blocked files', () => !el('dl-resolve-start').hidden &&
      /already queued.*queue is blocked/.test(el('dl-start-status').textContent) && el('dl-start').disabled, 15000);
    el('dl-resolve-start').click();
    await until('queued plan links directly to Activity', () => !el('dl-activity').hidden, 10000);
    nav('library');
    el('dl-clear-selection').click();
    await open('p/purchase-1');
    await select('title/purchase-1/item-2');
    el('dl-plan').click();
    await until('inline resolution for a blocked new plan', () => !el('dl-resolve-start').hidden &&
      el('dl-start').disabled && /Humble did not provide a usable download action/.test(el('dl-start-status').textContent), 15000);
    return {checks: ['a signing conflict clears the remembered action and shows a link-specific retry without starting a transfer',
      'reviewing already-queued files explains the blocker and links directly to Activity']};
  }
  if (phase.startsWith('manager-') || ['workflow-ui', 'workflow-backup', 'workflow-library-preview'].includes(phase)) {
    const el = id => document.getElementById(id), label = id => el(id).textContent;
    const button = text => [...document.querySelectorAll('button')].find(b => b.textContent === text && b.getClientRects().length);
    const control = key => [...document.querySelectorAll('[data-control]')].find(n => n.dataset.control === key);
    const input = (id, value) => { el(id).value = value; el(id).dispatchEvent(new Event('input', { bubbles: true })); };
    const open = async key => {
      const summary = await until(key, () => control('open/' + key), 10000);
      if (!summary.parentNode.open) summary.click();
    };
    const nav = name => document.querySelector('[data-view="' + name + '"]').click();
    const prioritize = format => {
      for (const row of el('dl-format-book').children) {
        if (row.querySelector('strong').textContent === format) {
          row.querySelector('button').click();
          break;
        }
      }
    };
    if (phase === 'workflow-ui') {
      await seed();
      check((await request('backup-locations')).every(location => location.kind === 'browser-downloads' && !location.lastCheck),
        'no configured backup location or prior folder check');
      await until('synthetic inventory', () => /2 matching purchases/.test(label('dl-inventory-status')), 12000);
      check(el('dl-start').disabled && /Select a title or purchase/.test(label('dl-start-status')), 'disabled Start is explained beside the action');
      const checkedFiles = () => [...el('dl-plan-list').querySelectorAll('input:checked')]
        .map(box => box.closest('.dl-row').querySelector('.dl-path').textContent.split('/').at(-1)).sort();
      const review = async expected => {
        el('dl-plan').click();
        await until('exact plan selection', () => JSON.stringify(checkedFiles()) === JSON.stringify([...expected].sort()) &&
          label('dl-plan-summary').includes(expected.length + ' file'), 12000).catch(error => {
          throw Error(error.message + ': expected ' + expected + ', checked ' + checkedFiles() + '. ' + label('dl-plan-summary') + ' ' + label('dl-selection'));
        });
        await until('start readiness', () => el('dl-start').disabled === !expected.length, 12000);
      };
      const clickStart = () => {
        if (config.firefox) document.documentElement.dataset.hclChecks = 'click-start';
        else el('dl-start').click();
      };
      const start = async (files, count) => {
        await review(files);
        clickStart();
        await until('completed native transfers', async () => (await request('state')).counts.completed === count, 20000);
        nav('library');
      };
      const clear = async () => {
        el('dl-clear-selection').click();
        await until('empty selection', () => /^0 titles/.test(label('dl-selection')), 12000);
      };
      const purchase = await until('purchase checkbox without opening card', () => control('purchase/purchase-1'), 12000);
      purchase.click();
      await review(['prose.epub', 'comic vol 1.cbz', 'comic vol 2.cbz']);
      check(metadataReads.join() === 'purchase-1' && !Object.keys(signs).length, 'preparation reads just the selected purchase, then stops before signing');
      if (config.firefox) check(!await chrome.permissions.contains({permissions: ['downloads']}), 'preparation does not prompt for downloads');
      nav('library');
      await open('p/purchase-1');
      await open('purchase-1/item-1');
      const preferred = await until('preferred EPUB checkbox', () => [...el('dl-purchases').querySelectorAll('label')]
        .find(x => x.textContent.includes('prose.epub'))?.querySelector('input'), 12000);
      check(preferred.checked, 'the preferred file is shown checked for the selected title');
      await clear();
      const pdf = await until('individual PDF checkbox', () => [...el('dl-purchases').querySelectorAll('label')]
        .find(x => x.textContent.includes('prose.pdf'))?.querySelector('input'), 12000);
      pdf.click();
      await start(['prose.pdf'], 1);
      if (config.firefox) check(await chrome.permissions.contains({permissions: ['downloads']}), 'Start requests and receives the native permission');
      await review([]);
      el('dl-redownload').click();
      await review(['prose.pdf']);
      el('dl-redownload').click();
      await clear();
      (await until('title checkbox', () => control('title/purchase-1/item-1'), 12000)).click();
      const prefer = async (format, first) => {
        nav('preferences');
        prioritize(format);
        el('dl-org-save').click();
        await until('saved preference', async () => (await request('policy')).formats.preferences.book[0] === first, 12000);
        nav('library');
      };
      await prefer('PDF', 'pdf');
      await review([]);
      check(/1 completed file skipped/.test(label('dl-plan-summary')), 'completed preferred PDF is skipped without automatically picking another format');
      await prefer('EPUB', 'epub');
      if (config.phase6g) {
        nav('preferences');
        const set = (kind, mode) => {
          const choice = el('dl-format-mode-' + kind);
          choice.value = mode;
          choice.dispatchEvent(new Event('change', {bubbles: true}));
        };
        set('book', 'selected');
        set('comic', 'all');
        set('audiobook', 'preferred');
        el('dl-org-save').click();
        await until('saved type-specific modes', async () => (await request('policy')).formats.formatModes?.comic === 'all', 12000);
        const p = await request('plan', {purchaseIds: ['purchase-1'], expectedAccount: ACCOUNT});
        check(p.entries.filter(row => row.itemId === 'item-1' && row.include).length === 1 &&
          p.entries.some(row => row.itemId === 'item-1' && row.fileName === 'prose.pdf' && !row.include),
          'the saved selection skips the completed preferred PDF and includes the uncompleted EPUB');
        set('book', 'preferred');
        el('dl-org-save').click();
        await until('preferred book restored', async () => (await request('policy')).formats.formatModes?.book === 'preferred', 12000);
        nav('library');
      }
      await start(['prose.epub'], 2);
      await clear();
      control('purchase/purchase-1').click();
      await start(['comic vol 1.cbz', 'comic vol 2.cbz'], 4);
      await review([]);
      check(/4 completed files skipped/.test(label('dl-plan-summary')), 'ordinary purchase replan excludes all four completed files');
      await clear();
      await open('p/purchase-2');
      (await until('first title in second purchase', () => control('title/purchase-2/item-3'), 12000)).click();
      (await until('second title in second purchase', () => control('title/purchase-2/item-4'), 12000)).click();
      await review(['slow.epub', 'expiring.epub']);
      control('purchase/purchase-1').click();
      control('purchase/purchase-2').click();
      await review(['slow.epub', 'expiring.epub', 'cancel.epub', 'restart.epub']);
      await clear();
      input('dl-search', 'Restart Title');
      el('dl-select-filtered').click();
      await review(['restart.epub']);
      await clear();
      el('dl-select-all').click();
      await review(['slow.epub', 'expiring.epub', 'cancel.epub', 'restart.epub']);
      check(/6 titles selected in 2 purchases/.test(label('dl-selection')), 'entire Library selection includes results outside the filter');
      const native = await chrome.downloads.search({});
      check(native.length === 4 && native.every(item => item.state === 'complete'), 'no native starts from multiple, filtered or whole-library plans');
      check(Object.values(signs).every(count => count === 1) && Object.keys(signs).length === 4, 'only the four intended files were signed');
      PURCHASES['purchase-2'].items.push(['item-7', 'Mismatched Title', [['EPUB', 'mismatch.epub', 500]]]);
      await seed();
      check((await request('metadata', {purchaseId: 'purchase-2'})).ok, 'mismatch fixture has a known listed size');
      await clear();
      input('dl-search', 'Mismatched Title');
      await until('size mismatch purchase', () => control('purchase/purchase-2'), 12000);
      el('dl-select-filtered').click();
      await until('mismatched title selected', () => /^1 title/.test(label('dl-selection')), 12000);
      await review(['mismatch.epub']);
      clickStart();
      await until('mismatched size needs review', async () => (await request('state')).counts.review === 1, 20000);
      el('dl-queue-filter').value = 'problems';
      el('dl-queue-filter').dispatchEvent(new Event('change', {bubbles: true}));
      await until('actionable mismatch explanation', () => /file size differs/.test(label('dl-queue')) && button('Confirm this is the intended file'), 12000);
      const history = await request('history-page', {expectedAccount: ACCOUNT, search: 'mismatch.epub'});
      check(history.entries.length === 0, 'an unverified file is not recorded as completed');
      check(signs['mismatch.epub'] === 1 && (await chrome.downloads.search({})).length === 5, 'a size mismatch does not retry');
      return {checks: ['closed purchase selection, scoped automatic file discovery, checked preferred format and no transfers during preparation',
        'individual override, reordered format priorities, preferred title and ordinary purchase download through review and Start',
        ...(config.firefox ? ['optional native download permission requested from the first Start action'] : []),
        'completed files excluded, intentional new copy available, no backup location needed',
        'multiple titles, multiple purchases, filtered and whole-library plans start no transfers',
        'a mismatched saved size requires review and records neither completion nor an automatic retry']};
    }
    if (phase === 'workflow-library-preview') {
      nav('library');
      input('dl-search', '');
      el('dl-clear-selection').click();
      await open('p/purchase-1');
      (await until('visible title checkbox', () => control('title/purchase-1/item-1'), 10000)).click();
      await open('purchase-1/item-1');
      await until('selected preferred file', () => [...el('dl-purchases').querySelectorAll('label')]
        .some(row => /prose.epub/.test(row.textContent) && row.firstElementChild.checked), 10000);
      control('open/p/purchase-1').scrollIntoView({block: 'center'});
      return {checks: ['selected-title preview shows which preferred file will be reviewed']};
    }
    if (phase === 'workflow-backup') {
      nav('backup');
      const visible = id => Boolean(el(id).getClientRects().length);
      check(!visible('dl-backup-check') && !visible('dl-backup-update-plan'), 'backup initially shows workflow choices');
      button('Create a new backup').click();
      await until('create backup options', () => visible('dl-backup-create'), 10000);
      check(!visible('dl-backup-check') && Boolean(button('Prepare a library download plan')), 'create has its own plan action');
      button('Update an existing backup').click();
      await until('update backup options', () => button('Update an existing backup').getAttribute('aria-pressed') === 'true', 10000);
      check(visible('dl-backup-check') && el('dl-backup-level').value === 'quick' && !visible('dl-backup-update-plan'), 'update starts with Quick folder checking');
      check([...el('dl-backup-level').options].some(option => option.value === 'full'), 'checksum verification is available');
      button('Verify an existing backup').click();
      await until('verify backup options', () => button('Verify an existing backup').getAttribute('aria-pressed') === 'true', 10000);
      check(visible('dl-backup-check') && !visible('dl-backup-update-plan'), 'verification starts with a check and leaves download actions hidden');
      button('Update an existing backup').click();
      await until('update is selected', () => button('Update an existing backup').getAttribute('aria-pressed') === 'true', 10000);
      const plan = await request('plan', {purchaseIds: ['purchase-1'], expectedAccount: ACCOUNT});
      const file = plan.entries.find(entry => entry.fileName === 'prose.epub');
      const path = file.target;
      await HumbleBackupView.runWith({kind: 'input', root: path.split('/')[0], entries: [{path, size: file.expectedSize, lastModified: 1700000000000}], complete: true, errors: 0,
        file: async () => { throw Error('Quick unexpectedly opened a file'); }}, 'browser-downloads');
      const review = await until('quick folder review', () => HumbleBackupView.review, 15000);
      check(review.rows.some(row => row.fileName === file.fileName && row.state === 'located') && review.rows.every(row => row.state !== 'missing'), 'Quick finds a named, size-matched file without assuming coverage');
      check(!visible('dl-backup-update-plan'), 'the update plan stays hidden before saving review');
      el('dl-backup-apply').click();
      await until('saved update summary', () => visible('dl-backup-update-plan') && /1\s+Located/.test(label('dl-backup-totals')), 15000);
      el('dl-backup-plan').click();
      await until('backup download plan ready for review', () => /Incremental plan:/.test(label('dl-plan-summary')), 15000);
      nav('backup');
      return {checks: ['Create, Update and Verify have distinct entry points with Quick default and Full available',
        'Quick folder check, safe unknown coverage, saved summary and reviewed incremental plan without signing or transfers']};
    }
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
      prioritize('PDF');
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
      check(!el('dl-startup').hidden && /^Waiting for the Humble Library sync to finish/.test(label('dl-startup')), 'the manager says why queued work has not started: ' + label('dl-startup'));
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
      // Releasing a group can start signing immediately. Install the fixture gate before
      // releasing any work and keep the provider pending until the UI has shown progress.
      let finishSigning;
      signGate = new Promise(resolve => { finishSigning = resolve; });
      try {
        for (const session of await request('sessions')) if (session.open) await request('session-command', { action: 'release', sessionId: session.id, expectedAccount: ACCOUNT });
        nav('activity');
        await request('command', { action: 'resume-all', expectedAccount: ACCOUNT });
        await until('visible waiting status with elapsed time', () => !el('dl-startup').hidden && /^Getting download links from Humble\. \d:\d\d so far\./.test(label('dl-startup')), 8000)
          .catch(async e => { throw Error(e.message + ' ' + JSON.stringify({ startup: label('dl-startup'), counts: (await request('state')).counts })); });
        await until('the row shows its own waiting time', () => /Getting download link: \d:\d\d so far/.test(label('dl-queue')), 4000);
        const first = label('dl-startup');
        await until('the waiting time advances', () => /^Getting download links from Humble\. \d:\d\d so far\./.test(label('dl-startup')) && label('dl-startup') !== first, 4000);
      } finally {
        signGate = null;
        finishSigning();
      }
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
      el('dl-clear-selection').click();
      input('dl-search', '');
      await until('reopened Download Manager', () => /2 matching purchases/.test(label('dl-inventory-status')), 15000);
      const totals = (await request('state')).counts;
      check(totals.completed === (config.workflows ? 4 : 3) && el('dl-format-book').firstElementChild.textContent.startsWith(config.workflows ? 'EPUB' : 'PDF'), 'saved history and preferences are visible');
      const { libraryEntitlements } = await chrome.storage.local.get('libraryEntitlements');
      const rows = Array.from({ length: 8250 }, (_, i) => {
        const group = Math.floor(i / 40), copy = config.phase6g && group >= 100 && group < 110;
        return obs('scale-item-' + i, 'Synthetic Title ' + (copy ? i % 40 : i), 'scale-group-' + group,
          copy ? 'Synthetic Repeated Bundle' : 'Synthetic Purchase ' + group, ['epub']);
      });
      const placeholders = config.phase6g ? Array.from({length: 10}, (_, i) =>
        obs('repeat-link-' + i, 'Companion bundle link', 'scale-group-' + (100 + i), 'Synthetic Repeated Bundle', [])) : [];
      libraryEntitlements.scopes[0].observations.push(...rows, ...placeholders);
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
      const titleCount = 8250 + libraryEntitlements.scopes[0].observations.length - rows.length;
      check(label('dl-selection').startsWith(titleCount.toLocaleString() + ' titles'), 'entire library selection spans all pages');
      const db = await LibraryDownloadStore.indexedDB(indexedDB, 'hcl-downloads-humble');
      const observedAt = new Date().toISOString();
      await db.tx(['files', 'purchases'], 'readwrite', async t => {
        for (let i = 0; i < rows.length; i += 40) {
          const group = rows.slice(i, i + 40), parent = group[0], items = [];
          for (const row of group) {
            items.push({ itemId: row.nativeId, title: row.title, resolution: 'verified', files: 2 });
            for (const format of ['epub', 'pdf']) {
              const name = row.nativeId + '.' + format;
              const duplicate = row.parentTitle === 'Synthetic Repeated Bundle';
              const providerName = duplicate ? row.title + '.' + format : name;
              const checksum = duplicate ? (row.title.split(' ').at(-1) + (format === 'pdf' ? 'b' : 'a')).padStart(32, '0') : null;
              await t.put('files', { accountId: ACCOUNT, provider: 'humble', purchaseId: parent.parentId, purchaseTitle: parent.parentTitle,
                itemId: row.nativeId, itemTitle: row.title, fileKey: 'humble:' + name, fileName: providerName, format, label: format.toUpperCase(),
                contentType: 'book', expectedSize: 4096, supplemental: false, checksums: checksum ? {md5: checksum} : {}, observedAt, itemVerifiedAt: observedAt,
                providerRef: { ...row.scope, purchaseId: parent.parentId, itemId: row.nativeId, link: providerName, platform: 'ebook' } });
            }
          }
          const placeholder = placeholders.find(row => row.parentId === parent.parentId);
          if (placeholder) items.push({itemId: placeholder.nativeId, title: placeholder.title, resolution: 'no-direct-download', files: 0, problems: []});
          await t.put('purchases', { accountId: ACCOUNT, purchaseId: parent.parentId, purchaseTitle: parent.parentTitle, status: 'complete', observedAt, items, unparsed: 0, redeemElsewhere: 0 });
        }
      });
      await db.close();
      await chrome.storage.local.set({humbleProfileLabel: 'Large synthetic library'});
      await until('refreshed inventory', () => /Large synthetic library/.test(label('dl-account')), 30000);
      const plannedAt = performance.now();
      el('dl-plan').click();
      await until('large reviewed plan', () => config.phase6g ? /7,89[0-6] files/.test(label('dl-plan-summary')) : /8,25[0-6] files/.test(label('dl-plan-summary')), 75000);
      const plannedIn = performance.now() - plannedAt;
      const planList = el('dl-plan-list'), mounted = planList.children.length;
      check(mounted >= 207 && mounted <= 209 && !planList.querySelector('input'), 'large plans mount one collapsed summary per purchase');
      const firstGroup = [...planList.querySelectorAll('summary')].find(s => s.textContent.includes('Synthetic Purchase'));
      check(firstGroup?.textContent.includes('160 KB') && /40 files/.test(firstGroup.textContent), 'large summary shows file count, estimated size and destination');
      firstGroup.click();
      await until('expanded group details', () => firstGroup.parentElement.querySelectorAll('input').length === 40, 12000);
      check(planList.querySelectorAll('input').length === 40, 'only the expanded group mounts file details');
      firstGroup.scrollIntoView({block: 'center'});
      if (config.phase6g) {
        const review = el('dl-duplicate-review');
        check(!review.hidden && !review.open && /9 identical bundle copies skipped/.test(label('dl-duplicate-summary')) && /1.4 MB/.test(label('dl-duplicate-summary')), 'the default collapsed summary discloses count and estimated space saved');
        el('dl-duplicate-summary').click();
        await until('expanded duplicate evidence', () => review.open && Boolean(el('dl-duplicate-list').getClientRects().length), 10000);
        check(el('dl-duplicate-list').children.length === 9 && /Skipped: Synthetic Repeated Bundle/.test(label('dl-duplicate-list')) &&
          /Kept: Synthetic Repeated Bundle/.test(label('dl-duplicate-list')) && /Purchase date unknown/.test(label('dl-duplicate-list')) &&
          /80 matching files/.test(label('dl-duplicate-list')) && /1 matching entry with no direct download/.test(label('dl-duplicate-list')) &&
          /40 files skipped/.test(label('dl-duplicate-list')) && /MD5 matched on 80 files/.test(label('dl-duplicate-list')) &&
          /published checksums/.test(review.textContent),
          'each exclusion distinguishes the full matching inventory from selected files skipped: ' + el('dl-duplicate-list').firstElementChild?.textContent);
        const independentStart = performance.now();
        el('dl-include-duplicates').click();
        el('dl-plan').click();
        await until('large plan with separate bundles', () => /8,25[0-6] files/.test(label('dl-plan-summary')) && review.hidden, 75000);
        checks.push(`Nine proven duplicate bundles skipped; explicit include restores 360 files. Whole-library plan ${plannedIn.toFixed(0)} ms with comparison, ${(performance.now() - independentStart).toFixed(0)} ms with all purchases separate`);
      }
      samples.sort((a, b) => a - b);
      checks.push(`${titleCount.toLocaleString()} titles, 209 purchases, 16,500 synthetic file records, 12 mounted purchase rows and ${mounted} plan summaries. Storage-to-render ${load.toFixed(0)} ms, search/filter median ${samples[10].toFixed(1)} ms and p95 ${samples[18].toFixed(1)} ms, whole-library select ${selectedIn.toFixed(1)} ms, large plan ${plannedIn.toFixed(0)} ms`);
    }
    // Real browser zoom (tabs.setZoom on this page's own tab), every view: no horizontal scrolling,
    // the view's actions inside the window, and an accessible name for every control.
    if (phase === 'manager-zoom') {
      const tab = await chrome.tabs.getCurrent(), metrics = [];
      const named = n => (n.getAttribute('aria-label') || n.labels?.[0]?.textContent || n.textContent || n.title || n.getAttribute('aria-labelledby') && document.getElementById(n.getAttribute('aria-labelledby'))?.textContent || '').trim().length > 0;
      for (const zoom of [1, 1.25, 1.5, 2]) {
        await chrome.tabs.setZoom(tab.id, zoom);
        await until('zoom applied', async () => Math.abs(await chrome.tabs.getZoom(tab.id) - zoom) < 0.01, 5000); await sleep(300);
        for (const view of ['library', 'preferences', 'activity', 'completed', 'backup']) {
          await globalThis.HumbleDownloadManager.showView(view); await sleep(250);
          const section = document.querySelector('[data-section="' + view + '"]') ?? document.querySelector('main') ?? document.body;
          const controls = [...section.querySelectorAll('button, input, select, textarea')].filter(n => n.offsetParent !== null && n.type !== 'hidden');
          const outside = controls.filter(n => { const r = n.getBoundingClientRect(); return r.right > innerWidth + 1 || r.left < -1; });
          const unnamed = controls.filter(n => !named(n));
          const overflow = document.documentElement.scrollWidth - innerWidth;
          metrics.push({ zoom, view, cssWidth: innerWidth, overflow, controls: controls.length, outside: outside.length, unnamed: unnamed.map(n => n.id || n.className || n.tagName).slice(0, 5) });
          check(overflow <= 1, `no horizontal scrolling at ${zoom * 100}% in ${view} (${innerWidth} CSS px): overflow ${overflow}`);
          check(!outside.length, `every visible control of ${view} fits at ${zoom * 100}%: ` + outside.map(n => n.id || n.textContent.slice(0, 30)).join(', '));
          check(!unnamed.length, `every visible control of ${view} has an accessible name at ${zoom * 100}%: ` + JSON.stringify(unnamed.map(n => n.outerHTML.slice(0, 80))));
        }
      }
      await chrome.tabs.setZoom(tab.id, 1);
      const live = [...document.querySelectorAll('[role=status],[aria-live],progress,[role=progressbar]')].map(n => n.id || n.getAttribute('role') || n.tagName);
      check(live.length >= 3, 'progress and status regions are announced: ' + live.join(', '));
      checks.push('browser zoom 100%, 125%, 150% and 200%: every view without horizontal scrolling, controls inside the window and named; status and progress regions present');
      return { checks, metrics, live };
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
  if (phase === 'workflow-clear-data') {
    const before = await chrome.storage.local.get(['humbleAccountId', 'libraryEntitlements']);
    const nativeCount = (await chrome.downloads.search({})).length;
    await LibraryBackupAccess.handleStore.put('checkpoint:synthetic', {fixture: true});
    const refused = await request('delete-data').catch(e => e);
    check(/Confirm/.test(refused.message), 'installed worker requires confirmation');
    check((await request('delete-data', {confirmed: true})).cleared === true, 'installed worker cleared manager data');
    const state = await request('inventory');
    check(state.purchases.length === 209 && state.purchases.every(p => !p.detailsLoadedAt), 'ownership remains while file details are gone');
    check(JSON.stringify(await chrome.storage.local.get(['humbleAccountId', 'libraryEntitlements'])) === JSON.stringify(before), 'ownership payload is unchanged');
    check((await chrome.downloads.search({})).length === nativeCount && await LibraryBackupAccess.handleStore.get('checkpoint:synthetic') === null, 'browser history is kept and folder checkpoints are cleared');
    return {checks: ['installed confirmed deletion cleared manager stores and folder checkpoints, preserving ownership and native download history']};
  }
  if (phase === 'seed') { await seed(); return { checks: ['synthetic saved Library seeded'] }; }
  if (phase === 'plan-only') {
    await seed();
    for (const purchaseId of Object.keys(PURCHASES)) check((await request('metadata', {purchaseId})).ok, 'synthetic metadata admitted');
    const requests = { purchaseIds: ['purchase-1', 'purchase-2'], expectedAccount: ACCOUNT };
    const plans = [
      { name: 'one title', input: {purchaseIds: ['purchase-1'], itemIds: ['item-1']}, expected: ['prose.epub'] },
      { name: 'one purchase', input: {purchaseIds: ['purchase-1']}, expected: ['comic vol 1.cbz', 'comic vol 2.cbz', 'prose.epub'] },
      { name: 'titles from several purchases', input: {itemIds: ['item-2', 'item-4']}, expected: ['comic vol 1.cbz', 'comic vol 2.cbz', 'expiring.epub'] }
    ];
    for (const t of plans) {
      const p = await request('plan', {...requests,...t.input});
      check(JSON.stringify(p.entries.filter(f=>f.include).map(f=>f.fileName).sort()) === JSON.stringify(t.expected), t.name);
    }
    const reviewed = await request('plan', {...requests,purchaseIds:['purchase-1'],itemIds:['item-1']});
    const pdf = reviewed.entries.find(f=>f.fileName==='prose.pdf'), epub = reviewed.entries.find(f=>f.fileName==='prose.epub');
    check(pdf.selectable && !pdf.include && epub.include, 'a single non-preferred file can be explicitly chosen in review');
    const db = await LibraryDownloadStore.indexedDB(indexedDB, 'hcl-downloads-humble');
    await db.tx(['history','files'], 'readwrite', async t => {
      const f = await t.get('files', [ACCOUNT, epub.fileKey]);
      await t.put('history', {fileKey: f.fileKey, accountId: ACCOUNT, provider: 'humble', purchaseId: f.purchaseId, itemId: f.itemId,
        intendedName: 'prose.epub', actualName: 'prose.zip', completedAt: new Date().toISOString(), nameDiffers: true, signature: LibraryDownloads.signature(f),
        evidence: 'browser-reported-complete'});
    });
    await db.close();
    const args = {...requests,purchaseIds:['purchase-1'],itemIds:['item-1']};
    const noRepeat = (await request('plan', args)).entries.find(f=>f.fileKey===epub.fileKey);
    const repeat = (await request('plan', {...args,policy:{redownload:true}})).entries.find(f=>f.fileKey===epub.fileKey);
    check(!noRepeat.include && !noRepeat.selectable && repeat.include && repeat.selectable, 'ZIP-named EPUB is excluded normally and allowed as an intentional new copy');
    const location = await request('backup-location-save', {label:'Synthetic location',rootName:'Synthetic location'});
    const save = (results, check) => request('backup-apply', {locationId:location.id,expectedAccount:ACCOUNT,results,check});
    const repair = async () => (await request('plan', {...args,incremental:{locationId:location.id,include:['repair']}})).entries.find(f=>f.fileKey===epub.fileKey);
    await save([{fileKey:epub.fileKey,state:'missing',coverage:'confirmed'}],{id:'first',complete:true,coverage:{mode:'complete',formats:'all'}});
    check((await repair()).include, 'current confirmed absence permits an explicit repair plan');
    await save([],{id:'second',complete:true,coverage:{mode:'partial'}});
    const narrowed = await repair();
    check(!narrowed.include && narrowed.status==='needs-verification', 'a later partial check leaves that file unknown and excluded from repairs');
    check(!(await request('sessions')).length && !(await chrome.downloads.search({})).length && !Object.keys(signs).length, 'no queue entries, signing, or downloads');
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = chrome.runtime.getURL('download-migrate.js');
      script.onload = resolve;
      script.onerror = reject;
      document.head.append(script);
    });
    const work = await LibraryDownloadStore.indexedDB(indexedDB, 'hcl-migration-fixture');
    const shards = structuredClone(config.legacy);
    const migrated = await LibraryDownloadMigration.migrate({
      area: {get: async () => structuredClone(shards), remove: async keys => keys.forEach(k => delete shards[k])},
      db: work, provider: 'humble'
    });
    const running = await work.tx(['queue','attempts'], 'readonly', async t => {
      const q = (await t.query('queue', {})).find(r => r.accountId === ACCOUNT && r.file.itemId === 'item-3');
      return [q,await t.get('attempts',q.attemptId)];
    });
    check(migrated.state === 'done' && migrated.counts.attempts === 5 && running[0].downloadId === 3 &&
      running[1].downloadId === 3 && running[0].signings === 1 && running[0].initiations === 1, 'migration preserves live transfer identity and attempt counters');
    let signRequests = 0;
    const engine = LibraryDownloads.createEngine({db:work,downloads:chrome.downloads,extensionId:chrome.runtime.id,account:async()=>ACCOUNT,
      provider:{id:'humble',allowUrl:()=>false,acquire:()=>{signRequests++; throw Error('unexpected signing');}}});
    await engine.command('resume-all');
    await engine.pump();
    check((await engine.sessions(ACCOUNT)).every(s=>s.status==='held') && signRequests===0 && !(await chrome.downloads.search({})).length,
      'restore and resume-all do not release migrated groups or start new native work');
    await work.close();
    return {checks:['installed planning covers single-file override, title, purchase, multi-purchase selection, and intentional repeat without starting transfers',
      'current confirmed absence can be selected for repair while an older absence outside the saved coverage cannot',
      'legacy queue fixtures retain native IDs and attempt counters and stay held after resume-all']};
  }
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
    // An undated purchase gets no date prefix (never 000000_).
    check(ref.folders[0].folder === 'SyntheticShelf' && ref.folders[0].example.startsWith('Humble Library/Books/Comics/SyntheticShelf/') && ref.folders[0].state === 'new', 'reference-compatible preview: ' + JSON.stringify(ref));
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
    mode = 'ok'; await request('retry-download-block', {reason: 'provider-unavailable', expectedAccount: ACCOUNT});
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
    if ((await request('state')).blocked?.reason === 'provider-unavailable') await request('retry-download-block', {reason: 'provider-unavailable', expectedAccount: ACCOUNT});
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
  // ---------------------------------------------------------------- two manager pages at once
  // A second Download Manager document (an iframe: its own document and script realm, the same
  // background). The background stays authoritative for every conflicting action.
  if (phase === 'tabs') {
    const frame = document.createElement('iframe'); frame.src = location.href; frame.style.cssText = 'width:900px;height:700px'; document.body.append(frame);
    await until('second manager page loaded', async () => frame.contentDocument?.readyState === 'complete' && frame.contentWindow.HumbleDownloadManager?.request, 30000);
    const other = (op, data = {}) => frame.contentWindow.HumbleDownloadManager.request(op, data);
    const native = async name => (await chrome.downloads.search({})).filter(d => d.byExtensionId === chrome.runtime.id && d.filename.replace(/\\/gu, '/').split('/').at(-1).startsWith(name.replace(/\.[^.]+$/u, ''))).length;
    await request('command', { action: 'resume-all' });
    // Plans computed at the same time by both pages are the same plan.
    const ask = { purchaseIds: ['purchase-1'], policy: { redownload: true }, expectedAccount: ACCOUNT };
    const [p1, p2] = await Promise.all([request('plan', ask), other('plan', ask)]);
    check(p1.stamp === p2.stamp, 'simultaneous plans agree'); checks.push('two pages planning at once get the same reviewed plan');
    // Both pages start the same file at the same moment: one transfer.
    const key = p1.entries.find(e => e.fileName === 'comic vol 1.cbz').fileKey, before = await native('comic vol 1.cbz');
    const both = await Promise.allSettled([request('enqueue', { ...ask, fileKeys: [key], stamp: p1.stamp }), other('enqueue', { ...ask, fileKeys: [key], stamp: p2.stamp })]);
    const added = both.filter(r => r.status === 'fulfilled').reduce((n, r) => n + r.value.added, 0);
    check(added === 1, 'one of the two submissions queued the file: ' + JSON.stringify(both.map(r => r.status === 'fulfilled' ? r.value.added : r.reason.message)));
    await until('the file downloaded once', async () => (await item('comic vol 1.cbz'))?.state === 'completed' && (await native('comic vol 1.cbz')) === before + 1, 60000);
    await sleep(1500); check(await native('comic vol 1.cbz') === before + 1, 'exactly one native transfer started');
    checks.push('two pages starting the same file at once start one transfer');
    // A plan reviewed in one page, preferences changed in the other: the first page's plan is refused.
    const saved = await request('policy'), plan = await request('plan', { purchaseIds: ['purchase-1'], policy: {}, expectedAccount: ACCOUNT });
    await other('policy-set', { formats: { mode: 'selected', selectedFormats: ['pdf'] }, expectedAccount: ACCOUNT });
    const stalePolicy = await request('enqueue', { purchaseIds: ['purchase-1'], policy: {}, fileKeys: plan.entries.filter(e => e.selectable).map(e => e.fileKey), stamp: plan.stamp, expectedAccount: ACCOUNT }).catch(e => e);
    await other('policy-set', { organization: saved.organization, formats: saved.formats, expectedAccount: ACCOUNT });
    check(stalePolicy instanceof Error && /Review a new plan/u.test(stalePolicy.message), 'a plan reviewed before the other page changed preferences is refused: ' + stalePolicy?.message);
    checks.push('a plan reviewed in one page is refused after the other page changes preferences');
    // Pause in one page and resume in the other at once, then cancel from the other page.
    await planAndQueue('purchase-2', ['slow.epub'], { redownload: true });
    const slow = await until('slow download running', async () => { const i = await item('slow.epub'); return i?.state === 'downloading' && i.progress?.received > 0 && i; });
    const slowBefore = await native('slow.epub');
    await Promise.allSettled([request('command', { action: 'pause', ids: [slow.id] }), other('command', { action: 'resume', ids: [slow.id] })]);
    await sleep(1000);
    const mid = await item('slow.epub');
    check(['paused', 'downloading', 'completed'].includes(mid.state), 'a consistent state after simultaneous pause and resume: ' + mid.state);
    await until('the simultaneous pause and resume settle', async () => ['paused', 'downloading', 'completed'].includes((await item('slow.epub'))?.state) && (await item('slow.epub')).state !== 'starting', 15000);
    if ((await item('slow.epub')).state !== 'completed') { await request('command', { action: 'resume', ids: [slow.id] }); await until('slow transfer finished', async () => (await item('slow.epub'))?.state === 'completed', 60000); }
    check(await native('slow.epub') === slowBefore, 'the slow file used one transfer');
    // Paused in one page, cancelled from the other: stays cancelled and is not started again.
    await planAndQueue('purchase-2', ['cancel.epub'], { redownload: true });
    const victim = await until('cancellable transfer running', async () => { const i = await item('cancel.epub'); return i?.state === 'downloading' && i; });
    await request('command', { action: 'pause', ids: [victim.id] });
    await until('paused', async () => (await item('cancel.epub'))?.state === 'paused', 15000);
    const cancelBefore = await native('cancel.epub');
    await other('command', { action: 'cancel', ids: [victim.id] });
    await until('cancelled from the other page', async () => (await item('cancel.epub'))?.state === 'cancelled', 15000)
      .catch(async e => { const i = await item('cancel.epub'); throw Error(e.message + ' ' + JSON.stringify({ state: i?.state, error: i?.error, progress: i?.progress })); });
    await request('command', { action: 'resume-all' }); await sleep(1500);
    check((await item('cancel.epub')).state === 'cancelled' && await native('cancel.epub') === cancelBefore, 'stays cancelled; no transfer was started again');
    checks.push('simultaneous pause and resume leave one consistent transfer; a cancel from the other page holds');
    // A session held after an account switch, released from one page; the second release changes nothing.
    await request('command', { action: 'pause-all' });
    await planAndQueue('purchase-1', ['comic vol 2.cbz'], { redownload: true });
    // As in the main checks: the queue runs while another saved account is active, so the session is held.
    await chrome.storage.local.set({ humbleAccountId: OTHER }); await request('command', { action: 'resume-all' }); await sleep(1500);
    await chrome.storage.local.set({ humbleAccountId: ACCOUNT }); await request('command', { action: 'resume-all' }); await sleep(1000);
    const held = await until('held session listed', async () => (await request('sessions')).find(x => x.status === 'held' && x.open));
    const c2 = await native('comic vol 2.cbz');
    await Promise.allSettled([request('session-command', { action: 'release', sessionId: held.id }), other('session-command', { action: 'release', sessionId: held.id })]);
    await until('released work completed', async () => (await item('comic vol 2.cbz'))?.state === 'completed', 60000);
    await sleep(1500); check(await native('comic vol 2.cbz') === c2 + 1, 'released once, transferred once');
    checks.push('a held session released from both pages at once runs once');
    // A reviewed plan in one page while the account changes: refused.
    const planA = await request('plan', { purchaseIds: ['purchase-1'], policy: { redownload: true }, expectedAccount: ACCOUNT });
    await chrome.storage.local.set({ humbleAccountId: OTHER });
    const wrong = await other('enqueue', { purchaseIds: ['purchase-1'], policy: { redownload: true }, fileKeys: [planA.entries[0].fileKey], stamp: planA.stamp, expectedAccount: ACCOUNT }).then(() => null, e => String(e.message));
    await chrome.storage.local.set({ humbleAccountId: ACCOUNT });
    check(typeof wrong === 'string', 'a plan reviewed for one account is refused after an account switch'); checks.push('(refused with: ' + wrong + ')'); checks.push('a plan reviewed before an account switch is refused in the other page');
    // The same history imported by both pages at once: imported once.
    const m = (await request('history-export', { expectedAccount: ACCOUNT })).manifest; m.source = { id: '66666666-0000-4000-8000-000000000000' };
    const text = JSON.stringify(m), imports = await Promise.allSettled([request('history-import', { text, apply: true, expectedAccount: ACCOUNT }), other('history-import', { text, apply: true, expectedAccount: ACCOUNT })]);
    const again = await request('history-import', { text, expectedAccount: ACCOUNT });
    check(imports.every(r => r.status === 'fulfilled') && again.counts.accepted === 0 && again.counts.updated === 0 && again.counts.present === m.records.length, 'simultaneous imports keep one record per file: ' + JSON.stringify([imports.map(r => r.status), again.counts]));
    checks.push('the same history imported by both pages at once is recorded once per file');
    // Backup locations: two folders saved for one location at once, and a location removed during a check.
    const loc = await request('backup-location-save', { label: 'Shared drive', rootName: 'Backup' }), file = p1.entries[0];
    const row = (selection, path) => ({ locationId: loc.id, selection, results: [{ fileKey: file.fileKey, state: 'located', relativePath: path, localSize: 1, localModified: 1, size: 'mismatch' }], expectedAccount: ACCOUNT });
    await Promise.all([request('backup-apply', row({ key: 'tab-one-0001', continuity: 'new' }, 'Backup/one/x')), other('backup-apply', row({ key: 'tab-two-0001', continuity: 'new' }, 'Backup/two/x'))]);
    const stored = (await request('backup-expected', { locationId: loc.id, page: 0, expectedAccount: ACCOUNT })).files.find(f => f.fileKey === file.fileKey).previous;
    check(stored.selectionKey === 'tab-one-0001' && stored.relativePath === 'Backup/one/x' || stored.selectionKey === 'tab-two-0001' && stored.relativePath === 'Backup/two/x', 'one whole result, never a mix of two folders: ' + JSON.stringify(stored));
    await other('backup-location-remove', { id: loc.id, expectedAccount: ACCOUNT });
    const late = await request('backup-apply', row({ key: 'tab-one-0001', continuity: 'new' }, 'Backup/one/x')).catch(e => e);
    check(late instanceof Error && /removed/u.test(late.message), 'results for a location removed in the other page are refused');
    checks.push('results from two pages for one location stay whole; a location removed in one page refuses the other page’s results');
    // A stale action after the background restarted: refused, not replayed.
    const stale = await other('enqueue', { ...ask, fileKeys: [key], stamp: p1.stamp }).then(() => null, e => String(e.message));
    check(typeof stale === 'string', 'an old plan submitted again is refused'); checks.push('an outdated plan submitted from the other page is refused');
    frame.remove();
    return { checks };
  }
  // ---------------------------------------------------------------- browser download history removed
  if (phase === 'native-history-prepare') {
    // Clear this browser's download list for some completed files while the manager is open, and
    // one transfer while it runs.
    await request('command', { action: 'resume-all' });
    const all = (await chrome.downloads.search({})).filter(d => d.byExtensionId === chrome.runtime.id);
    const erase = all.filter(d => d.state === 'complete' && /prose|expiring/u.test(d.filename));
    for (const d of erase) await chrome.downloads.erase({ id: d.id });
    await planAndQueue('purchase-2', ['slow.epub'], { redownload: true });
    const running = await until('slow download running', async () => { const i = await item('slow.epub'); return i?.state === 'downloading' && i.progress?.received > 0 && i; });
    const active = (await chrome.downloads.search({ state: 'in_progress' })).filter(d => d.byExtensionId === chrome.runtime.id);
    for (const d of active) await chrome.downloads.erase({ id: d.id });
    const counted = (await chrome.downloads.search({})).filter(d => d.byExtensionId === chrome.runtime.id).length;
    return { checks: ['browser download history cleared for completed files and for a running transfer'], erased: erase.length + active.length, slowId: running.id, counted };
  }
  if (phase === 'native-history-check') {
    // Files were also removed, renamed, moved and replaced on disk by the test (outside the browser).
    const ours = async () => (await chrome.downloads.search({})).filter(d => d.byExtensionId === chrome.runtime.id);
    const startedBefore = (await ours()).length, history = await request('history');
    const key = name => history.find(h => h.intendedPath.endsWith('/' + name))?.fileKey;
    const presence = await request('presence', { fileKeys: ['prose.epub', 'comic vol 1.cbz', 'comic vol 2.cbz', 'expiring.epub'].map(key).filter(Boolean), expectedAccount: ACCOUNT });
    check(presence[key('prose.epub')] === 'unknown', 'a file whose browser record was cleared: presence unknown, not missing: ' + JSON.stringify(presence));
    const showErased = await request('show-completed', { fileKey: key('prose.epub'), expectedAccount: ACCOUNT }).catch(e => e);
    check(showErased instanceof Error, 'show is unavailable without the browser record');
    checks.push('after the browser list was cleared: presence is unknown and the browser cannot be asked to show the file');
    check(history.some(h => h.intendedPath.endsWith('/prose.epub')) && history.some(h => h.intendedPath.endsWith('/expiring.epub')), 'completion records are kept');
    const plan = await request('plan', { purchaseIds: ['purchase-1', 'purchase-2'], policy: {}, expectedAccount: ACCOUNT });
    check(plan.entries.filter(e => ['prose.epub', 'expiring.epub', 'comic vol 1.cbz', 'comic vol 2.cbz'].includes(e.fileName)).every(e => !e.include), 'nothing is planned again because the browser forgot it or the file changed on disk');
    // The transfer whose record was cleared while running: never restarted on its own.
    await request('command', { action: 'resume-all' }); await sleep(3000);
    const slow = (await request('state')).items.filter(i => i.target.endsWith('/slow.epub')).at(-1);
    check((await ours()).length === startedBefore, 'no transfer was started: ' + JSON.stringify({ before: startedBefore, after: (await ours()).length, slow: slow?.state }));
    checks.push('clearing the browser list (completed and running) and changing files on disk start nothing and erase no completion record: running transfer ended as ' + slow?.state);
    // The completed-files view: the browser's status check makes its own actions unavailable.
    await globalThis.HumbleDownloadManager.showView('completed');
    const rowFor = name => [...document.querySelectorAll('#dl-history .dl-row')].find(r => r.querySelector('.dl-path')?.textContent.endsWith('/' + name));
    const row = await until('completed view lists prose.epub', async () => rowFor('prose.epub'), 20000);
    [...row.querySelectorAll('button')].find(b => /Check browser file status/u.test(b.textContent)).click();
    await until('status shown', async () => row.querySelector('[role=status]').textContent.length > 0, 10000);
    const showButton = [...row.querySelectorAll('button')].find(b => /Show in browser download folder/u.test(b.textContent));
    check(showButton.disabled && /no longer lists this download/u.test(row.querySelector('[role=status]').textContent) && /record is kept/u.test(row.querySelector('[role=status]').textContent), 'the view explains and disables the browser action: ' + row.querySelector('[role=status]').textContent);
    checks.push('the completed-files view disables Show in folder when the browser no longer lists the download, and says the record is kept');
    return { checks, presence };
  }
  // ---------------------------------------------------------------- existing-backup checks
  const backupView = () => globalThis.HumbleBackupView;
  if (phase === 'purchase-activity-seed') {
    const {title, items} = config.spotlight, purchaseId = 'purchase-2000ad';
    await seed();
    const {libraryEntitlements} = await chrome.storage.local.get('libraryEntitlements');
    libraryEntitlements.scopes[0].observations.push(...items.map(([id, name, files]) => obs(id, name, purchaseId, title, files.map(f => f[0].toLowerCase()))));
    await chrome.storage.local.set({libraryEntitlements});
    check((await request('metadata', {purchaseId})).files === 52, 'real worker saves the 45-title inventory');
    return {checks: []};
  }
  if (phase === 'purchase-activity') {
    const el = id => document.getElementById(id), text = id => el(id).textContent;
    const manager = globalThis.HumbleDownloadManager, purchaseId = 'purchase-2000ad';
    const search = value => { el('dl-search').value = value; el('dl-search').dispatchEvent(new Event('input', {bubbles: true})); };
    const {title, items} = config.spotlight;
    await until('the manager loaded the opted-in account after restart', () => manager.account() === ACCOUNT && el('dl-setup').hidden, 12000);
    await manager.showView('library');
    search(title);
    await until('the Spotlight inventory', () => /1 matching purchase/.test(text('dl-inventory-status')));
    el('dl-select-filtered').click();
    await until('all Spotlight titles selected', () => /45 titles/.test(text('dl-selection')));
    el('dl-plan').click();
    const folder = `Humble Library/Comics/${title}/`;
    await until('one reviewed purchase destination', () => /45 files from 45 titles/.test(text('dl-plan-summary')) && text('dl-plan-list').includes(folder.slice(0,-1)), 12000)
      .catch(e => { throw Error(`${e.message}. ${text('dl-message')} ${text('dl-start-status')} ${text('dl-plan-summary')}`); });
    check(!text('dl-plan-list').includes('and other folders'), 'the UI shows one folder for the purchase');
    const plan = (args = {}) => request('plan', {purchaseIds: [purchaseId], expectedAccount: ACCOUNT, ...args});
    const preferred = (await plan()).entries.filter(f => f.include);
    check(preferred.filter(f => f.format === 'pdf').length === 38 && preferred.filter(f => f.format === 'cbz').length === 7 && preferred.every(f => f.target.startsWith(folder)),
      'CBZ-preferred plan keeps 38 PDFs and 7 CBZs together');
    const changed = (await plan({itemIds: [items[0][0]], policy: {preferences: {comic: ['pdf', 'cbz']}}})).entries;
    check(changed.length === 2 && changed.find(f => f.include)?.format === 'pdf' && changed.every(f => f.target.startsWith(folder) && f.selectable),
      'a partial selection, changed preference and explicit alternate format keep their destination');
    const location = await request('backup-location-save', {label: 'Split fixture'});
    const expected = (await request('backup-expected', {purchaseIds: [purchaseId], locationId: location.id, expectedAccount: ACCOUNT})).files;
    const listing = preferred.map(f => {
      const meta = expected.find(r => r.fileKey === f.fileKey);
      const path = f.format === 'pdf' ? meta.paths.find(p => p.path.startsWith(`Humble Library/Books/${title}/`))?.path : f.target;
      check(path, 'legacy exact destination is a backup candidate');
      return {path, size: f.expectedSize, lastModified: 1700000000000};
    });
    await manager.showView('backup');
    document.querySelector('[data-backup-mode="update"]').click();
    await backupView().loadLocations(location.id);
    await backupView().runWith({kind: 'input', root: 'Humble Library', entries: listing, complete: true, errors: 0,
      file: async () => { throw Error('Quick should not read file contents'); }}, location.id);
    check(backupView().review.rows.filter(r => r.state === 'located').length === 45, 'Quick recognizes both old folders');
    el('dl-backup-apply').click();
    await until('split check saved', () => /Saved \d/.test(text('dl-backup-progress')));
    const backupPlan = await plan({incremental: {locationId: location.id, include: ['new', 'repair', 'replace']}});
    check(backupPlan.entries.filter(f => f.status === 'satisfied').length === 45 && !backupPlan.entries.some(f => f.include), 'checked split files do not re-enter the ordinary backup plan');

    // Populate the same durable outcomes as the 19-file case and a separate failed group.
    const db = await LibraryDownloadStore.indexedDB(indexedDB, 'hcl-downloads-humble');
    const at = '2026-11-10T00:00:00.000Z';
    const fixtures = [{id: 'group-one', name: 'Travel books fixture', completed: 16, review: 3, failed: 0},
      {id: 'group-other', name: 'Other purchase fixture', completed: 0, review: 0, failed: 1}];
    try {
      await db.tx(['sessions', 'queue', 'history'], 'readwrite', async t => {
        let seq = 0;
        for (const g of fixtures) {
          const states = [...Array(g.completed).fill('completed'), ...Array(g.review).fill('review'), ...Array(g.failed).fill('failed')];
          await t.put('sessions', {id: g.id, accountId: ACCOUNT, createdAt: at, status: g.review ? 'active' : 'closed', planned: states.length, initiations: states.length});
          for (const state of states) {
            const id = 'fixture-' + (++seq), file = {purchaseId: g.id, purchaseTitle: g.name, itemTitle: 'Test volume ' + seq, expectedSize: 2000, format: 'pdf'};
            const target = 'Test/' + id + '.pdf';
            await t.put('queue', {id, accountId: ACCOUNT, sessionId: g.id, fileKey: id, state, seq, file, target, updatedAt: at,
              ...(state === 'review' ? {review: {reason: 'size-mismatch', at}, bytes: 1999} : state === 'completed' ? {bytes: 2000} : {error: 'SERVER_FAILED'})});
            if (state === 'completed') await t.put('history', {accountId: ACCOUNT, fileKey: id, purchaseId: g.id, purchaseTitle: g.name, itemTitle: file.itemTitle, intendedPath: target, completedAt: at});
          }
        }
      });
    } finally { await db.close(); }
    await manager.showView('activity');
    const group = await until('purchase group summary', () => [...el('dl-sessions').querySelectorAll('article')].find(n => n.textContent.includes('Travel books fixture')));
    check(/16 completed of 19/.test(group.textContent) && /3 downloaded, awaiting review/.test(group.querySelector('.dl-warning')?.textContent), 'group reconciles all 19 files with attention counts prominently marked');
    check(/1 could not be downloaded/.test(text('dl-sessions')), 'failed work is listed separately');
    group.querySelector('[data-control="review/group-one"]').click();
    await until('the three group review entries', () => el('dl-queue').querySelectorAll('article').length === 3 && /Downloaded · Needs review/.test(text('dl-queue')));
    check(!text('dl-queue').includes('Other purchase fixture') && /Travel books fixture/.test(text('dl-queue-group-name')), 'group link isolates its own review entries');
    el('dl-clear-queue-group').click();
    await until('the other group is included again', () => /Other purchase fixture/.test(text('dl-queue')));
    await manager.showView('completed');
    await until('History lists only the accepted completions', () => el('dl-history').querySelectorAll('article').length === 16);
    return {checks: ['actual UI plans the 45-title PDF/CBZ purchase together and recognizes both old folders for backup',
      'Activity distinguishes 16 completed, 3 downloaded for review, and failed transfers; direct group review and History reconcile']};
  }
  if (phase === 'backup-kept-first' || phase === 'backup-kept-reloaded') {
    const el = id => document.getElementById(id), manager = globalThis.HumbleDownloadManager;
    const first = phase === 'backup-kept-first';
    if (first) {
      await seed();
      check((await request('metadata', {purchaseId: 'purchase-1'})).ok, 'fixture purchase was read');
    }
    const location = first ? await request('backup-location-save', {label: 'Inspected fixture'}) :
      (await request('backup-locations')).find(x => x.label === 'Inspected fixture');
    const expected = async () => (await request('backup-expected', {locationId: location.id, expectedAccount: ACCOUNT})).files.find(f => f.fileName === 'prose.epub');
    const complete = async (fill, level) => {
      await manager.showView('backup');
      document.querySelector('[data-backup-mode="update"]').click();
      await backupView().loadLocations(location.id);
      el('dl-backup-level').value = level;
      const meta = await expected(), path = meta.paths[0].path, root = path.split('/')[0];
      const file = new File([new Uint8Array(meta.expectedSize).fill(fill)], meta.fileName, {lastModified: 1700000000000});
      await backupView().runWith({kind: 'input', root, entries: [{path, size: file.size, lastModified: file.lastModified}], complete: true, errors: 0,
        file: async p => p === path ? file : null}, location.id);
      return backupView().review.rows.find(r => r.fileKey === meta.fileKey);
    };
    async function save() {
      el('dl-backup-apply').click();
      await until('backup review saved', () => /Saved \d/.test(el('dl-backup-progress').textContent), 16000);
    }
    if (first) {
      const row = await complete(41, 'full');
      check(row.state === 'mismatch' && row.checksum?.result === 'mismatch' && row.localSize === row.expectedSize, 'Full check identified different bytes at the same size');
      const keep = [...el('dl-backup-review-list').querySelectorAll('button')].find(b => b.textContent === 'Keep this inspected copy');
      check(keep, 'the mismatch offers the explicit keep action');
      const confirm = window.confirm;
      try { window.confirm = () => true; keep.click(); }
      finally { window.confirm = confirm; }
      await until('the review displays acceptance', () => /Kept by you.*differs/.test(el('dl-backup-review-list').textContent), 12000);
      await save();
      await until('backup plan action is visible', () => !el('dl-backup-update-plan').hidden, 12000);
      el('dl-backup-plan').click();
      const box = await until('kept file is present in the plan', async () => document.querySelector('[data-control="plan/' + (await expected()).fileKey + '"]'), 15000);
      check(!box.checked && !box.disabled && /select to download another copy/.test(box.closest('.dl-row').textContent), 'kept copy is excluded from the default plan but can be selected explicitly');
      box.click();
      check(box.checked, 'the file may be explicitly reselected');
      return {checks: ['Full checksum check, explicit acceptance, save, and manual replacement selection through the installed Backup UI']};
    }
    const saved = (await expected()).previous;
    check(saved?.acceptedCopy && saved.checksum?.result === 'mismatch', 'the worker restart preserved both the acceptance and the provider mismatch');
    const quick = await complete(41, 'quick');
    check(quick.accepted === 'unchecked' && !quick.observedChecksum, 'Quick does not claim that the local checksum was read');
    await save();
    const unchecked = (await expected()).previous;
    check(!unchecked.checksum && unchecked.acceptedCopy?.verification?.checksum?.result === 'mismatch', 'Quick keeps the original mismatch evidence alongside an unchecked current result');
    const same = await complete(41, 'full');
    check(same.accepted === 'confirmed' && same.checksum?.result === 'mismatch', 'Full reaffirms the retained digest');
    await save();
    const changed = await complete(42, 'full');
    check(!changed.accepted && changed.state === 'mismatch' && changed.localSize === saved.localSize && changed.localModified === saved.localModified,
      'Full detects different content even at the same size and modification time');
    await save();
    check(!(await expected()).previous.acceptedCopy, 'the changed digest invalidates the saved acceptance');
    return {checks: ['Acceptance survives a restart, Quick reports no reread, and a fresh Full checksum invalidates a same-size replacement']};
  }
  if (phase === 'backup-prepare') {
    await seed();
    for (const id of ['purchase-1', 'purchase-2']) check((await request('metadata', { purchaseId: id })).ok, 'details read for ' + id);
    await planAndQueue('purchase-1', ['prose.epub', 'comic vol 2.cbz']);
    await until('two downloads complete', async () => (await request('state')).counts.completed >= 2);
    checks.push('two files downloaded and recorded before the backup check');
    document.querySelector('[data-view="backup"]').click();
    document.querySelector('[data-backup-mode="update"]').click();
    await until('backup locations listed', async () => document.getElementById('dl-backup-location').options.length >= 2);
    document.getElementById('dl-backup-location').value = '__new'; document.getElementById('dl-backup-label').value = 'Synthetic drive';
    document.getElementById('dl-backup-level').value = 'full';
    document.getElementById('dl-backup-input').dataset.location = '__new';
    checks.push('the Backup view lists the browser download folder and offers a new folder');
    return { checks };
  }
  // Firefox: its directory dialog cannot be answered by automation, so the page builds the same
  // files (same names, relative paths and bytes) and hands them to the same adapter shape.
  if (phase === 'backup-inject') {
    const body = (name, size) => { const seed = [...name].reduce((a, c) => a + c.charCodeAt(0), 0), b = new Uint8Array(size); for (let i = 0; i < size; i++) b[i] = (i * 31 + seed) & 255; return b; };
    const files = new Map(), entries = [];
    for (const e of config.listing) { const f = new File([e.source ? body(e.source, e.size) : new Uint8Array(e.size).fill(1)], e.path.split('/').at(-1), { lastModified: 1700000000000 }); files.set(e.path, f); entries.push({ path: e.path, size: f.size, lastModified: f.lastModified }); }
    const location = await request('backup-location-save', { label: 'Synthetic drive', rootName: entries[0].path.split('/')[0] });
    await backupView().loadLocations(location.id);
    backupView().runWith({ kind: 'input', root: entries[0].path.split('/')[0], entries, complete: true, errors: 0, file: async p => files.get(p) ?? null }, location.id);
    checks.push('the same synthetic backup was handed to the folder adapter in the page');
    return { checks };
  }
  if (phase === 'backup-review') {
    const review = await until('the check finished', async () => backupView().review, 120000);
    const row = name => review.rows.find(r => r.fileName === name);
    check(review.scope && review.scope.prefix === '' && review.complete, 'whole library scope: ' + JSON.stringify(review.scope));
    check(review.ignored.includes('_sync_state') && review.partial.some(p => p.path.endsWith('comic vol 2.cbz.part')), 'tool folder skipped and partial transfer excluded: ' + JSON.stringify([review.ignored, review.partial]));
    check(row('prose.epub').state === 'located' && row('prose.epub').reason === 'expected-path' && row('prose.epub').checksum?.result === 'match', 'prose.epub at its reference-compatible path, checksum matches: ' + JSON.stringify(row('prose.epub')));
    check(row('comic vol 1.cbz').state === 'located' && row('comic vol 1.cbz').checksum?.result === 'match', 'comic vol 1 found and verified');
    // Nothing is missing until the person says what the folder should contain.
    check(!document.getElementById('dl-backup-coverage').hidden && review.rows.every(r => r.state !== 'missing') && row('comic vol 2.cbz').reason === 'outside-confirmed-coverage', 'default coverage marks nothing missing: ' + JSON.stringify(row('comic vol 2.cbz')));
    check(/not counted as missing/u.test(document.getElementById('dl-backup-review-summary').textContent), 'the review says why files not found are not missing');
    // The review keeps apart a verified current file, a name-and-size find, identical shared content, and an older version or another format.
    const say = r => backupView().describe(r), md5 = { algorithm: 'md5', result: 'match' };
    check(/^Verified: this purchase’s copy/u.test(say({ state: 'located', reason: 'expected-path', checksum: md5 })), 'verified current file: ' + say({ state: 'located', reason: 'expected-path', checksum: md5 }));
    check(/not verified by checksum/u.test(say({ state: 'located', reason: 'expected-path' })), 'name and size only');
    check(/^Identical content found.*not counted as this purchase’s own copy/u.test(say({ state: 'ambiguous', reason: 'content-confirmed-shared', checksum: md5 })), 'shared content');
    check(/older version/u.test(say({ state: 'unknown', reason: 'older-version' })) && /another format/u.test(say({ state: 'missing', reason: 'other-format' })) && /^Not found/u.test(say({ state: 'unknown', reason: 'older-version' })), 'older version and other format are not the file');
    checks.push('the backup review tells apart a verified current file, a name-and-size find, identical shared content, and an older version or another format');
    document.querySelector('input[name="dl-backup-coverage"][value="complete"]').click();
    await until('coverage applied', async () => backupView().review.rows.some(r => r.state === 'missing'), 10000);
    checks.push('files not found count as missing only after the person confirms the folder holds the whole recognized place');
    check(row('comic vol 2.cbz').state === 'missing' && row('comic vol 2.cbz').coverage === 'confirmed', 'a .part file is not a copy: ' + JSON.stringify(row('comic vol 2.cbz')));
    check(row('prose.pdf').state === 'located' && row('prose.pdf').reason === 'name-and-size-elsewhere' && row('prose.pdf').checksum?.result === 'match', 'a copy elsewhere is confirmed by its checksum: ' + JSON.stringify(row('prose.pdf')));
    check(row('slow.epub').state === 'missing', 'files of a purchase absent from the backup are missing in a whole-library check');
    checks.push('the check recognized expected paths, a copy elsewhere (by checksum), a partial transfer and missing files, and skipped the tool folder');
    document.getElementById('dl-backup-apply').click();
    await until('results saved', async () => /Saved \d/u.test(document.getElementById('dl-backup-progress').textContent), 30000);
    check(/Folder names kept for \d/u.test(document.getElementById('dl-backup-progress').textContent), 'recognized purchase folders kept for future downloads: ' + document.getElementById('dl-backup-progress').textContent);
    const locationId = review.locationId, account = ACCOUNT;
    const summary = await request('backup-summary', { locationId, expectedAccount: account });
    const stored = (await request('backup-expected', { locationId, page: 0, expectedAccount: account })).files.map(f => [f.fileName, f.wanted, f.previous?.state, f.previous?.reason]);
    check(summary.categories.satisfied >= 2 && summary.categories.missing >= 1 && summary.evidence.checksumVerified >= 2, 'location summary: ' + JSON.stringify([summary, stored]));
    const record = await request('backup-summary', { expectedAccount: account });
    check(record.categories.satisfied === 2 && !record.categories.missing, 'without a location the summary uses this browser’s history: ' + JSON.stringify(record));
    checks.push('results saved per location; the summary separates the checked folder from browser history');
    // A repair plan: only the file recorded as downloaded but missing from the folder, as a new copy.
    const plan = await request('plan', { purchaseIds: ['purchase-1', 'purchase-2'], policy: {}, incremental: { locationId, include: ['repair'] }, expectedAccount: account });
    const byName = Object.fromEntries(plan.entries.map(e => [e.fileName, e]));
    check(byName['comic vol 2.cbz'].status === 'missing' && byName['comic vol 2.cbz'].include && byName['comic vol 2.cbz'].newCopy, 'repair entry: ' + JSON.stringify(byName['comic vol 2.cbz']));
    check(byName['prose.epub'].status === 'satisfied' && !byName['prose.epub'].include && !byName['prose.epub'].selectable, 'a verified file is neither chosen nor choosable');
    check(byName['slow.epub'].status === 'not-recorded' && !byName['slow.epub'].include, 'a never-downloaded file is not a repair: ' + JSON.stringify(byName['slow.epub']));
    const before = (await request('state')).counts.completed;
    const queued = await request('enqueue', { purchaseIds: ['purchase-1', 'purchase-2'], policy: {}, incremental: { locationId, include: ['repair'] }, fileKeys: [byName['comic vol 2.cbz'].fileKey], stamp: plan.stamp, expectedAccount: account });
    check(queued.added === 1, 'one repair queued');
    await until('repair completes', async () => (await request('state')).counts.completed > before);
    checks.push('a repair plan downloads only the missing file, as a new copy beside the earlier one');
    // The page’s own plan view shows the categories.
    await globalThis.HumbleDownloadManager.planIncremental({ locationId, include: ['new', 'repair'] });
    await until('incremental plan shown', async () => /Incremental plan:/u.test(document.getElementById('dl-plan-summary').textContent), 30000);
    checks.push('the Download Manager reviews an incremental plan with its categories');
    // Portable history: export, re-import, an import from elsewhere, and a foreign manifest.
    const exported = await request('history-export', { expectedAccount: account });
    const text = JSON.stringify(exported.manifest);
    for (const secret of ['SYNTHETIC_SECRET', '127.0.0.1', 'token=', 'downloadId', 'principal-A', 'hub-A', ACCOUNT]) check(!text.includes(secret), 'the history file leaks ' + secret);
    const first = await request('history-import', { text, apply: true, expectedAccount: account });
    const again = await request('history-import', { text, expectedAccount: account });
    check(first.association === 'same-account' && again.counts.present === exported.records && again.counts.accepted === 0, 'repeated import changes nothing: ' + JSON.stringify([first.counts, again.counts]));
    const slow = (await request('plan', { purchaseIds: ['purchase-2'], policy: {} })).entries.find(e => e.fileName === 'slow.epub').fileKey;
    const elsewhere = { ...exported.manifest, source: { id: '99999999-0000-4000-8000-000000000000' }, records: [{ fileKey: slow, fileName: 'slow.epub', expectedSize: config.slowSize, checksums: {}, completion: { evidence: 'browser-reported-complete', completedAt: '2026-01-01T00:00:00.000Z', sizeCheck: 'matches-expected' }, verifications: [] }] };
    const imported = await request('history-import', { text: JSON.stringify(elsewhere), apply: true, expectedAccount: account });
    check(imported.applied === 1, 'history from another installation imported');
    const cat = async trust => (await request('plan', { purchaseIds: ['purchase-2'], policy: {}, incremental: { include: ['new'], trustImported: trust }, expectedAccount: account })).entries.find(e => e.fileName === 'slow.epub').status;
    check(await cat(false) === 'needs-verification' && await cat(true) === 'satisfied-imported', 'imported history needs checking unless trusted');
    const located = (await request('plan', { purchaseIds: ['purchase-2'], policy: {}, incremental: { locationId, include: ['new', 'repair'] }, expectedAccount: account })).entries.find(e => e.fileName === 'slow.epub').status;
    check(located === 'missing', 'imported history never makes a file present in a checked folder: ' + located);
    const foreign = { ...exported.manifest, account: { digest: 'f'.repeat(64) }, records: exported.manifest.records.map(r => ({ ...r, fileKey: 'humble:other:' + r.fileKey.split(':').at(-1), expectedSize: 7 })) };
    const refused = await request('history-import', { text: JSON.stringify(foreign), expectedAccount: account });
    check(refused.association === 'other-account', 'a foreign history is not offered: ' + refused.association);
    let threw = false; try { await request('history-import', { text: JSON.stringify(foreign), apply: true, confirmAssociation: true, expectedAccount: account }); } catch { threw = true; }
    check(threw, 'a foreign history cannot be imported even with confirmation');
    checks.push('history exports carry no links or account identifiers; re-import is idempotent; imported history needs a check; a foreign history is refused');
    const { report } = await request('diagnostics');
    check(report.storage.database.storesWithLinks.length === 0 && report.storage.database.stores.verifications >= 4 && report.storage.database.stores.imports >= 1, 'database link scan: ' + JSON.stringify(report.storage.database));
    checks.push('no store, including verification and imported history, holds a link');
    return { checks, locationId };
  }
  // Checksum throughput, cancellation, responsiveness and a file changing while it is read.
  if (phase === 'backup-show') {
    document.querySelector('[data-view="backup"]').click();
    document.querySelector('[data-backup-mode="verify"]').click();
    await until('summary shown', async () => document.getElementById('dl-backup-summary').textContent.length > 20, 30000);
    return { checks: ['the Backup view summarizes the checked location'] };
  }
  // Folder continuity: a different folder with the same paths, sizes and times as one checked
  // before (drive A, then drive B under the same location name) never inherits its checksums.
  if (phase === 'backup-continuity') {
    const view = backupView(), level = document.getElementById('dl-backup-level');
    // Later phases read the folder the backup check used.
    globalThis.backupSourceForLaterPhases = view.source;
    const body = (name, size, salt) => { const seed = [...name].reduce((a, c) => a + c.charCodeAt(0), 0) + salt, b = new Uint8Array(size); for (let i = 0; i < size; i++) b[i] = (i * 31 + seed) & 255; return b; };
    // salt 0: the contents the synthetic provider serves; salt 1: other contents, same sizes and times.
    const sourceOf = salt => { const files = new Map(), entries = []; for (const e of config.listing) { const f = new File([e.source ? body(e.source, e.size, salt) : new Uint8Array(e.size).fill(1)], e.path.split('/').at(-1), { lastModified: 1700000000000 }); files.set(e.path, f); entries.push({ path: e.path, size: f.size, lastModified: f.lastModified }); } return { kind: 'input', root: entries[0].path.split('/')[0], entries, complete: true, errors: 0, file: async p => files.get(p) ?? null }; };
    const location = await request('backup-location-save', { label: 'Primary Backup', rootName: 'HumbleBundles_New' });
    await view.loadLocations(location.id);
    const run = async (source, selection, lvl) => { level.value = lvl; await view.runWith(source, location.id, selection); check(view.review, 'check finished: ' + document.getElementById('dl-backup-progress').textContent); return view.review; };
    const save = async () => { document.getElementById('dl-backup-apply').click(); await until('results saved', async () => !view.review, 30000); };
    const row = (r, name) => r.rows.find(x => x.fileName === name), matched = r => r.rows.filter(x => x.checksum?.result === 'match');
    const A = { key: 'continuity-drive-A', continuity: 'same-handle' };
    let r = await run(sourceOf(0), A, 'full');
    check(matched(r).length >= 2 && matched(r).every(x => x.method === 'fresh') && !r.notes.reused, 'drive A: every checksum calculated: ' + JSON.stringify(r.notes));
    await save();
    r = await run(sourceOf(0), A, 'full');
    check(r.notes.reused >= 1 && matched(r).some(x => x.method === 'fresh') && matched(r).filter(x => x.method === 'reused').length === r.notes.reused && !r.notes.reuseRefused,
      'the same kept folder again: earlier results reused after a fresh sample matched: ' + JSON.stringify(r.notes));
    checks.push('a kept folder checked again reuses earlier checksums only after a fresh sample matches, and labels them as reused');
    await save();
    r = await run(sourceOf(1), { key: 'continuity-drive-B', continuity: 'different' }, 'full');
    check(!r.notes.reused && row(r, 'prose.epub').state === 'mismatch' && row(r, 'prose.epub').checksum?.result === 'mismatch' && matched(r).length === 0,
      'drive B chosen under the same location: nothing reused, different contents found: ' + JSON.stringify([r.notes, row(r, 'prose.epub')]));
    checks.push('drive B under the same location name (same paths, sizes, times; other contents): no earlier checksum reused, the differences are found');
    r = await run(sourceOf(1), A, 'full');
    check(r.notes.reuseRefused && !r.notes.reused && row(r, 'prose.epub').checksum?.result === 'mismatch' && matched(r).length === 0,
      'drive B where the browser reports the kept folder (same mount point): the sample differs, nothing reused: ' + JSON.stringify(r.notes));
    checks.push('a different drive at the place of the kept folder: the fresh sample differs, so no earlier result is reused');
    r = await run(sourceOf(0), { key: 'continuity-input-C', continuity: 'unknown' }, 'quick');
    check(matched(r).length === 0 && row(r, 'prose.epub').state === 'located', 'a quick check through a folder input calculates and reuses nothing');
    await save();
    const s = await request('backup-summary', { locationId: location.id, expectedAccount: ACCOUNT });
    check(s.evidence.checksumVerified === 0 && s.evidence.checksumEarlierOnly >= 2 && s.evidence.sizeMatched >= 2, 'earlier checksums stay earlier evidence, not results of the latest check: ' + JSON.stringify(s.evidence));
    checks.push('after a quick check of a folder not confirmed as the same, earlier checksum matches are reported as earlier evidence only');
    // The background refuses a reuse claim that does not continue an earlier match of the same selection.
    const expected = (await request('backup-expected', { locationId: location.id, page: 0, expectedAccount: ACCOUNT })).files.find(f => f.fileName === 'prose.epub');
    const claim = { fileKey: expected.fileKey, state: 'located', reason: 'expected-path', match: 'expected-path', relativePath: expected.previous.relativePath, localSize: expected.previous.localSize, localModified: expected.previous.localModified, size: 'match',
      checksum: { algorithm: 'md5', result: 'match', expected: expected.checksums.md5 }, method: 'reused' };
    await request('backup-apply', { locationId: location.id, selection: { key: 'continuity-drive-D', continuity: 'same-handle' }, results: [claim], expectedAccount: ACCOUNT });
    const after = (await request('backup-expected', { locationId: location.id, page: 0, expectedAccount: ACCOUNT })).files.find(f => f.fileName === 'prose.epub').previous;
    check(after.checksum === null && after.earlier?.expected === expected.checksums.md5, 'a reuse claim without continuity is not recorded as a checksum: ' + JSON.stringify(after));
    await request('backup-apply', { locationId: location.id, selection: { key: 'continuity-drive-D', continuity: 'unknown' }, results: [{ ...claim, method: 'fresh', checksum: { ...claim.checksum, expected: 'f'.repeat(32) } }], expectedAccount: ACCOUNT });
    check((await request('backup-expected', { locationId: location.id, page: 0, expectedAccount: ACCOUNT })).files.find(f => f.fileName === 'prose.epub').previous.checksum === null, 'a result against a checksum Humble no longer lists is not recorded');
    checks.push('the background records no reused checksum without continuity and no match against a provider checksum that changed');
    // The folder comparison with real directory handles (origin-private file system, both browsers).
    const root = await navigator.storage.getDirectory(), dir = async (...names) => { let d = root; for (const n of names) d = await d.getDirectoryHandle(n, { create: true }); return d; };
    const dA = await dir('continuity-A', 'Backup'), dB = await dir('continuity-B', 'Backup'), dA2 = await dir('continuity-A', 'Backup');
    const kept = { handle: dA, key: 'continuity-kept-A' };
    const same = await view.selectionFor(kept, dA2), other = await view.selectionFor(kept, dB), legacy = await view.selectionFor({ handle: dA, key: null }, dA2), first = await view.selectionFor(null, dA);
    check(same.continuity === 'same-entry' && same.key === kept.key, 'the same folder chosen again keeps its selection: ' + JSON.stringify(same));
    check(other.continuity === 'different' && other.key !== kept.key && dB.name === dA.name, 'another folder with the same name is a new selection: ' + JSON.stringify(other));
    check(legacy.continuity === 'different' && first.continuity === 'new', 'a kept folder without a selection key, and a first folder, start new selections');
    await root.removeEntry('continuity-A', { recursive: true }); await root.removeEntry('continuity-B', { recursive: true });
    checks.push('real directory handles: the same folder keeps its selection; another folder with the same name does not');
    await request('backup-location-remove', { id: location.id, expectedAccount: ACCOUNT });
    return { checks };
  }
  if (phase === 'backup-export') return { checks: [], manifest: (await request('history-export', { expectedAccount: ACCOUNT })).manifest };
  // A history exported by the other browser, for the same (synthetic) account.
  if (phase === 'backup-cross') {
    const text = JSON.stringify(config.crossManifest), preview = await request('history-import', { text, expectedAccount: ACCOUNT });
    check(preview.ok && preview.association === 'same-account' && preview.source === 'other-installation', 'the other browser’s history is recognized: ' + JSON.stringify(preview));
    const applied = await request('history-import', { text, apply: true, expectedAccount: ACCOUNT });
    check(applied.applied === preview.counts.accepted + preview.counts.updated && applied.applied > 0, 'imported: ' + JSON.stringify(applied.counts));
    const again = await request('history-import', { text, expectedAccount: ACCOUNT });
    check(again.counts.accepted === 0 && again.counts.updated === 0, 'importing it again changes nothing');
    return { checks: ['a history exported by the other browser imports as the same account from another installation, once'] };
  }
  if (phase === 'backup-throughput') {
    const A = globalThis.LibraryBackupAccess, source = globalThis.backupSourceForLaterPhases ?? backupView().source;
    const big = config.firefox ? new File(Array.from({ length: 64 }, () => new Uint8Array(4 * 1024 * 1024).fill(7)), 'large.bin') : await source.file(source.entries.find(e => e.path.endsWith('large.bin')).path);
    const pool = A.verifier({ workers: 1 }), lags = []; let ticking = true, lastTick = performance.now();
    const tick = () => { const now = performance.now(); lags.push(now - lastTick); lastTick = now; if (ticking) setTimeout(tick, 16); }; setTimeout(tick, 16);
    const heap0 = performance.memory?.usedJSHeapSize ?? null; let heapMax = heap0;
    const sampler = setInterval(() => { if (performance.memory) heapMax = Math.max(heapMax, performance.memory.usedJSHeapSize); }, 50);
    const t0 = performance.now(), r = await pool.verify(big, ['md5']), ms = performance.now() - t0;
    ticking = false; clearInterval(sampler);
    check(r.status === 'complete' && r.bytes === big.size, 'large file hashed: ' + JSON.stringify({ status: r.status, bytes: r.bytes }));
    // Cancellation: how soon a running read stops.
    const started = pool.verify(big, ['md5']); await new Promise(res => setTimeout(res, 300)); const c0 = performance.now(); pool.cancel(); const cancelled = await started; const cancelMs = performance.now() - c0;
    check(cancelled.status === 'cancelled' && !cancelled.digests, 'a cancelled read produces no checksum');
    pool.close();
    const sorted = [...lags].sort((a, b) => a - b);
    return { checks: ['a large file is hashed in bounded slices in a worker; cancellation stops it without a result'], metrics: { bytes: big.size, ms: Math.round(ms), mibPerSecond: +(big.size / 1048576 / (ms / 1000)).toFixed(1),
      cancelMs: Math.round(cancelMs), mainThreadLagMedianMs: +sorted[Math.floor(sorted.length / 2)].toFixed(1), mainThreadLagMaxMs: +sorted.at(-1).toFixed(1), heapGrowthMiB: heap0 === null ? null : +((heapMax - heap0) / 1048576).toFixed(1) } };
  }
  if (phase === 'backup-modify-start') {
    const source = globalThis.backupSourceForLaterPhases ?? backupView().source, pool = globalThis.LibraryBackupAccess.verifier({ workers: 1 });
    const file = await source.file(source.entries.find(e => e.path.endsWith('large.bin')).path);
    globalThis.hclModified = pool.verify(file, ['md5']).then(r => { pool.close(); return r; });
    return { checks: [] };
  }
  if (phase === 'backup-modify-finish') {
    const r = await globalThis.hclModified;
    check(r.status !== 'complete' && !r.digests, 'a file changed during reading gets no checksum: ' + JSON.stringify({ status: r.status, error: r.error }));
    return { checks: ['a file that changed while being read is reported as changed, never verified (' + r.status + ')'] };
  }
  // Library-scale measurements of the backup workflow (synthetic data, real browser storage).
  if (phase === 'backup-scale') {
    const ms = () => performance.now(), out = {}, account = ACCOUNT;
    const { libraryEntitlements } = await chrome.storage.local.get('libraryEntitlements');
    // Titles with an EPUB and a PDF each: 8,250 titles are 16,500 files (--scale-files sets the count).
    const rows = Array.from({ length: Math.ceil((config.scaleFiles ?? 16500) / 2) }, (_, i) => obs('scale-item-' + i, 'Synthetic Title ' + i, 'scale-group-' + Math.floor(i / 40), 'Humble Book Bundle: Synthetic Purchase ' + Math.floor(i / 40), ['epub']));
    libraryEntitlements.scopes[0].observations.push(...rows);
    await chrome.storage.local.set({ libraryEntitlements });
    const md5 = n => n.toString(16).padStart(32, '0');
    const db = await LibraryDownloadStore.indexedDB(indexedDB, 'hcl-downloads-humble'), observedAt = new Date().toISOString();
    let t = ms();
    await db.tx(['files', 'purchases'], 'readwrite', async tr => {
      for (let i = 0; i < rows.length; i += 40) {
        const group = rows.slice(i, i + 40), parent = group[0], items = [];
        for (const row of group) {
          items.push({ itemId: row.nativeId, title: row.title, resolution: 'verified', files: 2 });
          for (const format of ['epub', 'pdf']) {
            const name = row.nativeId + '.' + format, n = Number(row.nativeId.split('-').at(-1)) * 2 + (format === 'pdf' ? 1 : 0);
            await tr.put('files', { accountId: account, provider: 'humble', purchaseId: parent.parentId, purchaseTitle: parent.parentTitle, itemId: row.nativeId, itemTitle: row.title, fileKey: 'humble:' + name, fileName: name, format, label: format.toUpperCase(),
              contentType: 'book', expectedSize: 4096 + n, supplemental: false, checksums: { md5: md5(n + 1) }, observedAt, itemVerifiedAt: observedAt, firstListedAt: observedAt,
              providerRef: { ...row.scope, purchaseId: parent.parentId, itemId: row.nativeId, link: name, platform: 'ebook' } });
          }
        }
        await tr.put('purchases', { accountId: account, purchaseId: parent.parentId, purchaseTitle: parent.parentTitle, status: 'complete', order: i, observedAt, items });
      }
    });
    out.seedFiles = rows.length * 2; out.seedMs = Math.round(ms() - t); await db.close();
    // Expected paths for the whole library, as a check requests them.
    const location = await request('backup-location-save', { label: 'Scale drive', rootName: 'Scale' });
    t = ms(); const expected = [];
    for (let page = 0, pages = 1; page < pages; page++) { const r = await request('backup-expected', { locationId: location.id, page, expectedAccount: account }); expected.push(...r.files); pages = r.pages; }
    out.expectedFiles = expected.length; out.expectedPathsMs = Math.round(ms() - t);
    // A local listing: 90% of the files at their reference-compatible paths, plus unrelated files.
    const B = globalThis.LibraryDownloadBackup, entries = [];
    for (const f of expected) { const ref = f.paths.find(p => p.path.includes('/Books/Books/')) ?? f.paths[0]; if (Number(f.fileKey.replace(/\D/gu, '')) % 10) entries.push({ path: 'Scale/' + ref.path.split('/').slice(1).join('/'), size: f.expectedSize, lastModified: 1 }); }
    for (let i = 0; i < 4000; i++) entries.push({ path: 'Scale/Other/' + (i % 50) + '/file-' + i + '.bin', size: i, lastModified: 1 });
    const heap0 = performance.memory?.usedJSHeapSize ?? null;
    t = ms(); const index = B.buildIndex(entries); out.indexEntries = entries.length; out.indexMs = Math.round(ms() - t);
    t = ms(); const result = B.match(index, expected); out.matchMs = Math.round(ms() - t);
    out.heapGrowthMiB = heap0 === null ? null : +((performance.memory.usedJSHeapSize - heap0) / 1048576).toFixed(1);
    const states = {}; for (const r of result.results.values()) states[r.state] = (states[r.state] ?? 0) + 1; out.states = states;
    out.mismatchSample = [...result.results.values()].filter(r => r.state === 'mismatch').slice(0, 3).map(r => ({ fileName: r.file.fileName, expectedSize: r.file.expectedSize, paths: r.file.paths.map(p => p.layout + ':' + p.path), local: r.chosen?.entry.path, localSize: r.chosen?.entry.size }));
    check(states.located > rows.length * 2 * 0.8 && result.scope?.prefix === '', 'large backup matched: ' + JSON.stringify([states, result.scope]));
    const results = [...result.results.values()].filter(r => r.state !== 'unknown').map(r => ({ fileKey: r.file.fileKey, state: r.state, reason: r.reason, relativePath: r.chosen?.entry.path ?? null, localSize: r.chosen?.entry.size ?? null, localModified: 1, size: r.chosen?.size ?? 'unknown', method: 'fresh' }));
    t = ms(); for (let i = 0; i < results.length; i += 5000) await request('backup-apply', { locationId: location.id, results: results.slice(i, i + 5000), expectedAccount: account, check: i + 5000 >= results.length ? { id: 'scale-check', complete: true, scope: 'whole library', level: 'quick', counts: states } : null });
    out.applyResults = results.length; out.applyMs = Math.round(ms() - t);
    t = ms(); const summary = await request('backup-summary', { locationId: location.id, expectedAccount: account }); out.summaryMs = Math.round(ms() - t); out.summaryCategories = summary.categories;
    const ids = (await request('inventory')).purchases.map(p => p.purchaseId);
    t = ms(); const plan = await request('plan', { purchaseIds: ids, policy: {}, incremental: { locationId: location.id, include: ['new', 'repair'] }, expectedAccount: account }); out.incrementalPlanFiles = plan.entries.length; out.incrementalPlanMs = Math.round(ms() - t);
    // An ordinary (not incremental) plan of the same purchases: the difference is evidence categorization.
    t = ms(); const ordinary = await request('plan', { purchaseIds: ids, policy: {}, expectedAccount: account }); out.ordinaryPlanFiles = ordinary.entries.length; out.ordinaryPlanMs = Math.round(ms() - t);
    t = ms(); const summaryOnly = await request('backup-summary', { locationId: location.id, expectedAccount: account }); out.summaryAgainMs = Math.round(ms() - t);
    // Switching to another saved account and back, with the views' first requests.
    t = ms(); await chrome.storage.local.set({ humbleAccountId: OTHER }); await request('state', { summaryOnly: true }); await request('inventory');
    await chrome.storage.local.set({ humbleAccountId: ACCOUNT }); await request('state', { summaryOnly: true }); await request('inventory'); out.accountSwitchMs = Math.round(ms() - t);
    t = ms(); const exported = await request('history-export', { expectedAccount: account }); out.exportRecords = exported.records; out.exportMs = Math.round(ms() - t);
    const text = JSON.stringify(exported.manifest); out.exportMiB = +(text.length / 1048576).toFixed(1);
    const other = JSON.stringify({ ...exported.manifest, source: { id: '77777777-0000-4000-8000-000000000000' } });
    t = ms(); const preview = await request('history-import', { text: other, expectedAccount: account }); out.importPreviewMs = Math.round(ms() - t);
    t = ms(); const applied = await request('history-import', { text: other, apply: true, expectedAccount: account }); out.importApplyMs = Math.round(ms() - t); out.importApplied = applied.applied;
    check(preview.association === 'same-account' && applied.applied === exported.records, 'large history imported');
    // Directory handles: a deep origin-private tree stands in for a picked folder (same API).
    const A = globalThis.LibraryBackupAccess, opfs = await navigator.storage.getDirectory(), rootDir = await opfs.getDirectoryHandle('scale-backup', { create: true });
    t = ms();
    for (let b = 0; b < 50; b++) {
      let dir = await rootDir.getDirectoryHandle('Bundle' + b, { create: true });
      for (let d = 0; d < (b % 5) + 1; d++) dir = await dir.getDirectoryHandle('level' + d, { create: true });
      for (let i = 0; i < 40; i++) { const fh = await dir.getFileHandle('file-' + i + '.epub', { create: true }); const w = await fh.createWritable(); await w.write(new Uint8Array(64)); await w.close(); }
    }
    out.handleTreeWriteMs = Math.round(ms() - t);
    t = ms(); const listing = await A.fromHandle(rootDir); out.handleFiles = listing.entries.length; out.handleEnumerateMs = Math.round(ms() - t); out.handleComplete = listing.complete;
    await opfs.removeEntry('scale-backup', { recursive: true });
    check(listing.entries.length === 2000 && listing.complete, 'handle listing complete');
    // A plain folder input for timing a large selection (the Backup view's own input starts a check).
    if (!document.getElementById('hcl-scale-input')) document.body.append(Object.assign(document.createElement('input'), { id: 'hcl-scale-input', type: 'file', webkitdirectory: true, hidden: true }));
    return { checks: [`library-scale backup measurements (${rows.length * 2} files) completed`], metrics: out };
  }
  if (phase === 'backup-scale-input') {
    const w0 = performance.now(), input = document.getElementById('hcl-scale-input');
    await until('the selection is listed', async () => input.files.length >= 20000, 120000);
    const listedMs = Math.round(performance.now() - w0), t0 = performance.now();
    const r = globalThis.LibraryBackupAccess.fromInput(input.files), ms = Math.round(performance.now() - t0);
    check(r.entries.length === 20000 && r.entries.every(e => e.path.startsWith('ScaleBackup/')), 'relative paths from the selected folder');
    return { checks: ['a 20,000-file folder was selected through the folder input'], metrics: { inputFiles: r.entries.length, browserListingMs: listedMs, adapterMs: ms, root: r.root } };
  }
  throw Error('Unknown phase ' + phase);
}
