// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Experimental download manager page. Talks only to this extension's background; it never sees
   download links, browser file paths or provider references. */
(function () {
  'use strict';
  const D = globalThis.LibraryDownloads, $ = id => document.getElementById(id);
  const make = (tag, props = {}, ...children) => { const n = Object.assign(document.createElement(tag), props); n.append(...children); return n; };
  const request = async (op, data = {}) => {
    const r = await chrome.runtime.sendMessage({ type: 'HCL_DL', op, ...data });
    if (!r?.ok) throw Error(r?.error ?? 'The extension did not respond. Reload this page.');
    return r.result;
  };
  const number = n => Number(n ?? 0).toLocaleString(), plural = (n, one, many = one + 's') => `${number(n)} ${n === 1 ? one : many}`;
  const BLOCKED = {
    'provider-unavailable': 'Waiting for a Humble tab. Open your Humble Library in a tab; downloads continue automatically.',
    signin: 'Humble asked you to sign in, so downloads paused. Sign in on humblebundle.com, then select Resume all. Queued downloads were kept.',
    account: 'The Humble account signed in now is not your saved account, so nothing was downloaded for it. Sign in to the saved account, then select Resume all.',
    incompatible: 'Humble’s Library page changed in a way this version cannot use, so downloads paused. Queued downloads were kept; an extension update may be needed.',
    'disk-full': 'Your disk is full, so downloads paused. Free some space, then select Resume all.'
  };
  const STATE = { queued: 'Waiting', signing: 'Requesting link', starting: 'Starting', downloading: 'Downloading', paused: 'Paused', 'retry-wait': 'Will retry', completed: 'Done',
    failed: 'Failed', cancelled: 'Cancelled', 'needs-signin': 'Sign in needed', unresolved: 'Not available' };
  const REASON = { 'not-entitled': 'Humble no longer lists this item as a download for this account.', 'file-missing': 'Humble no longer lists this file.', ambiguous: 'Humble returned more than one link for this file, so none was used.',
    'unexpected-download-host': 'Humble returned a link to an unexpected site, so it was not used.', refused: 'Humble declined to provide this file.', 'ambiguous-start': 'The browser may have started this file twice; check your download folder before retrying.',
    'download-removed-from-browser': 'The download was removed from the browser’s list.', 'cancelled-in-browser': 'Cancelled in the browser.' };
  const RESOLUTION = { 'not-accessible': 'Gifted, revoked or temporary access', 'missing-at-provider': 'Not listed by Humble for this purchase now', 'no-direct-download': 'No direct download (key, redemption or streaming only)',
    'not-in-library': 'Listed by Humble but not yet in your saved Library; run a Library sync first', unresolved: 'Download details could not be read reliably' };

  let status = null, inventory = [], planResult = null;
  const selected = new Set(), loaded = new Set();

  async function refresh() {
    try { status = await request('state'); } catch (error) { $('dl-permission').textContent = error.message; return; }
    $('dl-permission').textContent = status.permission ? 'Downloads are allowed for this extension.' : 'Downloads are off. Allow downloads to use this page; your browser will ask for permission to manage downloads.';
    $('dl-enable').hidden = status.permission && status.experimental; $('dl-disable').hidden = !status.permission;
    $('dl-provider').textContent = status.providerTabs ? 'A Humble tab is available for reading download details.' : 'Open your Humble Library in a tab and keep it open while downloads run.';
    renderQueue();
  }
  function renderQueue() {
    const s = status, parts = [];
    if (!s) return;
    const c = s.counts, active = c.signing + c.starting + c.downloading, waiting = c.queued + c['retry-wait'];
    parts.push(s.items.length ? `${plural(active, 'file')} downloading, ${number(waiting)} waiting, ${number(c.completed)} done, ${number(c.failed + c.unresolved)} not downloaded.` : 'Nothing queued.');
    if (s.paused) parts.push('Paused: select Resume all to continue.');
    if (s.blocked) parts.push(BLOCKED[s.blocked.reason] ?? 'Downloads paused. Select Resume all to try again.');
    if (s.cooldownUntil > Date.now()) parts.push(`Humble asked for fewer requests; continuing in about ${Math.max(1, Math.ceil((s.cooldownUntil - Date.now()) / 60000))} minutes.`);
    if (s.items.some(i => i.held)) parts.push('Some files belong to another saved account and wait until it is active again.');
    $('dl-queue-status').textContent = parts.join(' ');
    const rows = s.items.slice(-300).reverse().map(i => {
      const bar = i.progress ? make('progress', { max: i.progress.total || 1, value: i.progress.received || 0 }) : '';
      const actions = make('span');
      const button = (text, op) => { const b = make('button', { type: 'button', textContent: text }); b.addEventListener('click', () => request('command', { action: op, ids: [i.id] }).then(refresh, showError)); actions.append(b); };
      if (['downloading', 'queued', 'retry-wait'].includes(i.state)) button('Pause', 'pause');
      if (i.state === 'paused') button('Resume', 'resume');
      if (['failed', 'unresolved', 'cancelled', 'needs-signin'].includes(i.state)) button('Retry', 'retry');
      if (!['completed', 'failed', 'cancelled', 'unresolved'].includes(i.state)) button('Cancel', 'cancel');
      const why = i.error ? (REASON[i.error.split(':')[0]] ?? (i.state === 'retry-wait' ? 'Temporary problem; trying again automatically.' : i.error)) : '';
      return make('tr', {}, make('td', {}, make('strong', { textContent: i.itemTitle }), make('br'), make('span', { className: 'dl-muted', textContent: i.target })),
        make('td', { textContent: (STATE[i.state] ?? i.state) + (i.held ? ' (other saved account)' : '') + (why ? ' — ' + why : '') }),
        make('td', { className: 'num' }, bar, ' ', i.progress?.total ? D.formatBytes(i.progress.total) : D.formatBytes(i.expectedSize ?? NaN)), make('td', {}, actions));
    });
    $('dl-queue').replaceChildren(rows.length ? make('table', { className: 'dl-table' }, make('tbody', {}, ...rows)) : '');
  }
  async function renderHistory() {
    const list = await request('history').catch(() => []);
    const rows = list.slice(0, 100).map(r => make('tr', {}, make('td', {}, make('strong', { textContent: r.itemTitle }), make('br'), make('span', { className: 'dl-muted', textContent: r.target + (r.renamedByBrowser ? ' (renamed by the browser to avoid replacing a file)' : '') })),
      make('td', { textContent: new Date(r.completedAt).toLocaleString() }), make('td', { className: 'num', textContent: D.formatBytes(r.bytes ?? NaN) }),
      make('td', { textContent: { 'matches-expected': 'Size matches Humble', 'differs-from-expected': 'Size differs from Humble', unknown: 'Size not checked' }[r.sizeCheck] })));
    $('dl-history').replaceChildren(rows.length ? make('table', { className: 'dl-table' }, make('tbody', {}, ...rows)) : make('p', { textContent: 'No files downloaded yet.' }));
  }
  async function loadInventory() {
    const r = await request('inventory');
    inventory = r.purchases;
    for (const p of inventory) if (p.detailsLoadedAt) loaded.add(p.purchaseId);
    $('dl-inventory-status').textContent = r.bound ? `${plural(inventory.length, 'purchase')} with DRM-free items in your saved Library.` : 'Sync your Humble Library first: downloads start from purchases already saved by the Library sync.';
    renderPurchases();
  }
  function renderPurchases() {
    const q = $('dl-search').value.trim().toLowerCase(), list = inventory.filter(p => !q || String(p.title ?? '').toLowerCase().includes(q)).slice(0, 200);
    $('dl-purchases').replaceChildren(...list.map(p => {
      const box = make('input', { type: 'checkbox', checked: selected.has(p.purchaseId) });
      box.addEventListener('change', () => { if (box.checked) selected.add(p.purchaseId); else selected.delete(p.purchaseId); });
      return make('label', {}, box, ' ', p.title ?? 'Untitled purchase', make('span', { className: 'dl-muted', textContent: ` · ${plural(p.items, 'item')}${p.purchasedAt ? ' · purchased ' + new Date(p.purchasedAt).toLocaleDateString() : ''}${loaded.has(p.purchaseId) ? ' · details read' : ''}` }));
    }));
  }
  const CODE = { 'provider-unavailable': 'No Humble tab is available. Open your Humble Library, then try again.', signin: 'Sign in to Humble in this browser, then try again.', account: 'The signed-in Humble account is not your saved account. Nothing was read for it.',
    'rate-limited': 'Humble asked for fewer requests. Try again in a few minutes.', transient: 'Humble did not respond. Try again shortly.', incompatible: 'Humble’s Library page could not be read by this version.' };
  async function loadDetails() {
    const ids = [...selected];
    if (!ids.length) { $('dl-load-status').textContent = 'Select at least one purchase.'; return; }
    let done = 0, failed = 0;
    for (const purchaseId of ids) {
      $('dl-load-status').textContent = `Reading download details: ${number(done)} of ${number(ids.length)}…`;
      const r = await request('metadata', { purchaseId }).catch(error => ({ ok: false, message: error.message }));
      if (r.ok) { loaded.add(purchaseId); done++; }
      else { failed++; $('dl-load-status').textContent = CODE[r.code] ?? r.message ?? 'Download details could not be read.'; if (['provider-unavailable', 'signin', 'account', 'rate-limited', 'incompatible'].includes(r.code)) break; }
    }
    if (!failed) $('dl-load-status').textContent = `Read download details for ${plural(done, 'purchase')}. Nothing was downloaded yet.`;
    renderPurchases();
  }
  const policy = () => ({ mode: $('dl-mode').value, supplemental: $('dl-supplemental').checked, layout: $('dl-layout').value, redownload: $('dl-redownload').checked });
  async function showPlan() {
    const ids = [...selected].filter(id => loaded.has(id));
    if (!ids.length) { $('dl-plan-summary').textContent = 'Read download details for the selected purchases first.'; return; }
    planResult = { ids, policy: policy(), ...(await request('plan', { purchaseIds: ids, policy: policy() })) };
    const s = planResult.summary;
    $('dl-plan-summary').textContent = `${plural(s.files, 'file')} from ${plural(s.items, 'title')}: ${D.formatBytes(s.knownBytes)}${s.unknownSize ? `, plus ${plural(s.unknownSize, 'file')} of unknown size` : ''}. ` +
      `${s.completedBefore ? `${plural(s.completedBefore, 'file')} already downloaded in this browser${planResult.policy.redownload ? ' will be downloaded again' : ' are skipped'}. ` : ''}${s.alreadyQueued ? `${plural(s.alreadyQueued, 'file')} already queued. ` : ''}${s.excluded ? `${plural(s.excluded, 'other file')} not chosen by the format setting. ` : ''}Nothing downloads until you select Download.`;
    const rows = planResult.entries.map(e => {
      const box = make('input', { type: 'checkbox', checked: e.include }); box.dataset.fileKey = e.fileKey;
      return make('tr', {}, make('td', {}, box), make('td', {}, make('strong', { textContent: e.itemTitle }), make('br'), make('span', { className: 'dl-muted', textContent: e.target })),
        make('td', { textContent: (e.label ?? e.format.toUpperCase()) + (e.supplemental ? ' (supplement)' : '') }), make('td', { className: 'num', textContent: D.formatBytes(e.expectedSize ?? NaN) }),
        make('td', { textContent: { new: '', 'completed-before': 'Downloaded before', 'changed-since-download': 'Updated by Humble since last download', 'already-queued': 'Already queued' }[e.status] }));
    });
    $('dl-plan-list').replaceChildren(make('table', { className: 'dl-table' }, make('tbody', {}, ...rows)));
    const unresolved = planResult.unresolved;
    $('dl-unresolved-box').hidden = !unresolved.length;
    $('dl-unresolved-summary').textContent = `${plural(unresolved.length, 'item')} cannot be downloaded here`;
    $('dl-unresolved').replaceChildren(...unresolved.slice(0, 500).map(u => make('li', { textContent: `${u.title} (${u.purchaseTitle}): ${RESOLUTION[u.resolution] ?? u.resolution}` })));
    $('dl-start').disabled = !rows.length;
  }
  async function start() {
    if (!planResult) return;
    const keys = [...$('dl-plan-list').querySelectorAll('input[type=checkbox]:checked')].map(b => b.dataset.fileKey);
    const chosen = planResult.entries.filter(e => keys.includes(e.fileKey)), bytes = chosen.reduce((n, e) => n + (e.expectedSize ?? 0), 0);
    if (!chosen.length) { $('dl-start-status').textContent = 'Select at least one file.'; return; }
    if ((chosen.length > 25 || bytes > 5 * 1024 ** 3) && !confirm(`Download ${plural(chosen.length, 'file')} (${D.formatBytes(bytes)}${chosen.some(e => e.expectedSize === null) ? ' plus files of unknown size' : ''})?\n\nCheck that your download folder has enough free space.`)) return;
    const r = await request('enqueue', { purchaseIds: planResult.ids, policy: planResult.policy, fileKeys: keys });
    $('dl-start-status').textContent = `Queued ${plural(r.added, 'file')}.${r.skipped.length ? ` ${plural(r.skipped.length, 'file')} skipped (already queued or downloaded).` : ''}`;
    await refresh();
  }
  const showError = error => { $('dl-start-status').textContent = error.message; };
  $('dl-enable').addEventListener('click', async () => {
    // The permission request must stay inside the click.
    const granted = await chrome.permissions.request({ permissions: ['downloads'] }).catch(() => false);
    if (granted) await chrome.storage.local.set({ hclDownloadsExperimental: true });
    $('dl-permission').textContent = granted ? 'Downloads are allowed.' : 'Permission was not granted; nothing changed.';
    refresh();
  });
  $('dl-disable').addEventListener('click', async () => {
    await chrome.storage.local.set({ hclDownloadsExperimental: false });
    await chrome.permissions.remove({ permissions: ['downloads'] }).catch(() => false);
    refresh();
  });
  async function saveReport() {
    $('dl-report-status').textContent = 'Preparing the report…';
    const { report, fileName } = await request('diagnostics');
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    try { await chrome.downloads.download({ url, filename: fileName, conflictAction: 'uniquify', saveAs: false }); $('dl-report-status').textContent = 'Report saved to your download folder.'; }
    finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
  }
  $('dl-report').addEventListener('click', () => saveReport().catch(error => { $('dl-report-status').textContent = error.message; }));
  $('dl-open-humble').addEventListener('click', () => chrome.tabs.create({ url: 'https://www.humblebundle.com/home/library' }));
  $('dl-search').addEventListener('input', renderPurchases);
  $('dl-load').addEventListener('click', () => loadDetails().catch(error => { $('dl-load-status').textContent = error.message; }));
  $('dl-plan').addEventListener('click', () => showPlan().catch(error => { $('dl-plan-summary').textContent = error.message; }));
  $('dl-start').addEventListener('click', () => start().catch(showError));
  $('dl-pause-all').addEventListener('click', () => request('command', { action: 'pause-all' }).then(refresh, showError));
  $('dl-resume-all').addEventListener('click', () => request('command', { action: 'resume-all' }).then(refresh, showError));
  $('dl-clear').addEventListener('click', () => request('command', { action: 'clear-finished' }).then(refresh, showError));
  refresh(); loadInventory().catch(error => { $('dl-inventory-status').textContent = error.message; }); renderHistory();
  setInterval(() => { if (document.visibilityState === 'visible') { refresh(); if (status?.counts.completed) renderHistory(); } }, 2000);
})();
