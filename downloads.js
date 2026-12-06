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
  const SAFETY = {
    'repeated-anomalies': 'Downloads stopped as a precaution: several files had to be started again or disappeared from the browser’s download list in a short time. Nothing was deleted. Check your download folder, then select Continue after checking.',
    'plan-exceeded': 'Downloads stopped as a precaution: more transfers were started than the files you chose. Nothing was deleted. Check your download folder, then select Continue after checking.'
  };
  const STATE = { queued: 'Waiting', signing: 'Requesting link', starting: 'Starting', downloading: 'Downloading', paused: 'Paused', 'retry-wait': 'Will retry', review: 'Needs your check', completed: 'Done',
    failed: 'Failed', cancelled: 'Cancelled', 'needs-signin': 'Sign in needed', unresolved: 'Not available' };
  const REASON = { 'not-entitled': 'Humble no longer lists this item as a download for this account.', 'file-missing': 'Humble no longer lists this file.', ambiguous: 'Humble returned more than one link for this file, so none was used.',
    'unexpected-download-host': 'Humble returned a link to an unexpected site, so it was not used.', refused: 'Humble declined to provide this file.', 'cancelled-in-browser': 'Cancelled in the browser.',
    'transfer-not-found': 'The download disappeared from the browser’s list, so it is not known whether it finished. Check your download folder.',
    'ambiguous-start': 'The browser may already have started this file. Check your download folder before downloading it again.',
    'ambiguous-transfer': 'More than one browser download could be this file. Check your download folder.',
    'migrated-without-transfer': 'This file was downloading before an update, and the browser no longer lists it. Check your download folder.',
    'transfer-limit': 'This file was started three times without finishing, so it was not tried again.', 'link-request-limit': 'Humble did not provide a link after several tries.', 'safety-stop': 'Waiting while downloads are stopped as a precaution.' };
  const HELD = { migrated: 'Waiting from before an update', 'account-changed': 'Belongs to another Humble account, or waited while another account was active', 'held-by-request': 'Held' };
  const RESOLUTION = { 'not-accessible': 'Gifted, revoked or temporary access', 'missing-at-provider': 'Not listed by Humble for this purchase now', 'no-direct-download': 'No direct download (key, redemption or streaming only)',
    'not-in-library': 'Listed by Humble but not yet in your saved Library; run a Library sync first', unresolved: 'Download details could not be read reliably' };

  let status = null, inventory = [], planResult = null, policy = null;
  const selected = new Set(), loaded = new Set();

  async function refresh() {
    try { status = await request('state'); } catch (error) { $('dl-permission').textContent = error.message; return; }
    $('dl-permission').textContent = status.permission ? 'Downloads are allowed for this extension.' : 'Downloads are off. Allow downloads to use this page; your browser will ask for permission to manage downloads.';
    $('dl-enable').hidden = status.permission && status.experimental; $('dl-disable').hidden = !status.permission;
    $('dl-provider').textContent = status.providerTabs ? 'A Humble tab is available for reading download details.' : 'Open your Humble Library in a tab and keep it open while downloads run.';
    const m = status.migration;
    $('dl-migration').textContent = m?.state === 'done' ? '' : m?.state === 'pending' ? 'Updating saved download records…' : 'Saved download records from an earlier version could not be moved yet, so downloads are paused. They are kept and will be moved on the next try.';
    const d = status.discovery;
    if (d && (d.counts.pending || d.running)) $('dl-load-status').textContent = `${d.paused ? 'Reading paused' : 'Reading download details'}: ${number(d.counts.complete + d.counts.partial)} read, ${number(d.counts.pending)} to go${d.counts.failed ? `, ${number(d.counts.failed)} could not be read` : ''}.${d.paused?.reason === 'provider-unavailable' ? ' Open your Humble Library in a tab to continue.' : ''}`;
    renderQueue(); renderSessions();
  }
  function renderQueue() {
    const s = status, parts = [];
    if (!s) return;
    const c = s.counts, active = c.signing + c.starting + c.downloading, waiting = c.queued + c['retry-wait'];
    parts.push(s.items.length ? `${plural(active, 'file')} downloading, ${number(waiting)} waiting, ${number(c.completed)} done, ${number(c.failed + c.unresolved)} not downloaded${c.review ? `, ${number(c.review)} need your check` : ''}.` : 'Nothing queued.');
    if (s.paused) parts.push('Paused: select Resume all to continue.');
    if (s.blocked) parts.push(BLOCKED[s.blocked.reason] ?? 'Downloads paused. Select Resume all to try again.');
    if (s.cooldownUntil > Date.now()) parts.push(`Humble asked for fewer requests; continuing in about ${Math.max(1, Math.ceil((s.cooldownUntil - Date.now()) / 60000))} minutes.`);
    if (s.heldSessions) parts.push(`${plural(s.heldSessions, 'group')} of files ${s.heldSessions === 1 ? 'is' : 'are'} waiting for you under Waiting work.`);
    $('dl-queue-status').textContent = parts.join(' ');
    $('dl-safety').hidden = !s.safetyStop; $('dl-safety-reset').hidden = !s.safetyStop;
    $('dl-safety').textContent = s.safetyStop ? SAFETY[s.safetyStop.reason] ?? SAFETY['repeated-anomalies'] : '';
    const rows = s.items.slice(-300).reverse().map(i => {
      const bar = i.progress ? make('progress', { max: i.progress.total || 1, value: i.progress.received || 0 }) : '';
      const actions = make('span');
      const button = (text, op) => { const b = make('button', { type: 'button', textContent: text }); b.addEventListener('click', () => request('command', { action: op, ids: [i.id] }).then(refresh, showError)); actions.append(b); };
      if (['downloading', 'queued', 'retry-wait'].includes(i.state)) button('Pause', 'pause');
      if (i.state === 'paused') button('Resume', 'resume');
      if (['failed', 'unresolved', 'cancelled', 'needs-signin'].includes(i.state)) button('Retry', 'retry');
      if (i.state === 'review') { button('It is in my folder', 'review-mark-complete'); button('Download again', 'review-download-again'); }
      if (!['completed', 'failed', 'cancelled', 'unresolved'].includes(i.state)) button('Cancel', 'cancel');
      const code = (i.review?.reason ?? i.error ?? '').split(':')[0];
      const why = code ? (REASON[code] ?? (i.state === 'retry-wait' ? 'Temporary problem; trying again automatically.' : i.error)) : '';
      const name = i.nameDiffers && i.actualName ? ` Saved by the browser as ${i.actualName}.` : '';
      return make('tr', {}, make('td', {}, make('strong', { textContent: i.itemTitle }), make('br'), make('span', { className: 'dl-muted', textContent: i.target + name })),
        make('td', { textContent: (STATE[i.state] ?? i.state) + (why ? ' — ' + why : '') }),
        make('td', { className: 'num' }, bar, ' ', i.progress?.total ? D.formatBytes(i.progress.total) : D.formatBytes(i.expectedSize ?? NaN)), make('td', {}, actions));
    });
    $('dl-queue').replaceChildren(rows.length ? make('table', { className: 'dl-table' }, make('tbody', {}, ...rows)) : '');
  }
  async function renderSessions() {
    const list = (await request('sessions').catch(() => [])).filter(s => s.open || s.status === 'held');
    $('dl-sessions').replaceChildren(list.length ? make('table', { className: 'dl-table' }, make('tbody', {}, ...list.map(s => {
      const actions = make('span');
      const button = (text, action) => { const b = make('button', { type: 'button', textContent: text }); b.addEventListener('click', () => request('session-command', { action, sessionId: s.id }).then(refresh, showError)); actions.append(b); };
      if (s.status === 'held') button('Continue', 'release'); else if (s.open) button('Hold', 'hold');
      if (s.open) button('Cancel waiting files', 'cancel');
      return make('tr', {}, make('td', { textContent: `${s.label ?? 'Selection'} from ${new Date(s.createdAt).toLocaleString()}` }),
        make('td', { textContent: `${plural(s.open, 'file')} not finished of ${number(s.planned)}` }), make('td', { textContent: s.status === 'held' ? HELD[s.held?.reason] ?? 'Held' : 'Running' }), make('td', {}, actions));
    }))) : make('p', { className: 'dl-muted', textContent: 'No waiting work.' }));
  }
  async function renderHistory() {
    const list = await request('history').catch(() => []);
    const rows = list.slice(0, 100).map(r => make('tr', {}, make('td', {}, make('strong', { textContent: r.itemTitle }), make('br'),
      make('span', { className: 'dl-muted', textContent: (r.intendedPath ?? '') + (r.nameDiffers && r.actualName ? ` (saved by the browser as ${r.actualName})` : '') + (r.evidence === 'user-confirmed' ? ' (you confirmed it is in your folder)' : '') })),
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
      return make('label', {}, box, ' ', p.title ?? 'Untitled purchase', make('span', { className: 'dl-muted', textContent: ` · ${plural(p.items, 'item')}${p.purchasedAt ? ' · purchased ' + new Date(p.purchasedAt).toLocaleDateString() : ''}${loaded.has(p.purchaseId) ? ' · details read' + (p.detailsStatus === 'partial' ? ' (some items could not be read)' : '') : ''}` }));
    }));
  }
  const CODE = { 'provider-unavailable': 'No Humble tab is available. Open your Humble Library, then try again.', signin: 'Sign in to Humble in this browser, then try again.', account: 'The signed-in Humble account is not your saved account. Nothing was read for it.',
    'rate-limited': 'Humble asked for fewer requests. Try again in a few minutes.', transient: 'Humble did not respond. Try again shortly.', incompatible: 'Humble’s Library page could not be read by this version.' };
  async function loadDetails() {
    const ids = [...selected];
    if (!ids.length) { $('dl-load-status').textContent = 'Select at least one purchase.'; return; }
    const r = await request('discover', { mode: 'selected', purchaseIds: ids });
    $('dl-load-status').textContent = `Reading download details for ${plural(r.marked, 'purchase')} in the background. Nothing is downloaded.`;
  }

  // ---------------------------------------------------------------- folders and file names
  const ORG_FIELDS = { layout: 'dl-org-layout', date: 'dl-org-date', undated: 'dl-org-undated', bundleName: 'dl-org-bundle', fileName: 'dl-org-file' };
  let shown = { categories: 'type', bundleMax: 100 };
  function showOrganization(o) {
    shown = { categories: o.categories, bundleMax: o.bundleMax };
    $('dl-org-root').value = o.root;
    for (const [k, id] of Object.entries(ORG_FIELDS)) $(id).value = o[k];
    $('dl-org-strip').checked = o.stripPrefix;
  }
  const organization = () => {
    const preset = $('dl-org-preset').value;
    if (preset !== 'custom') return { preset, root: $('dl-org-root').value };
    // Custom: the shown settings, with the category rule of the preset they started from.
    const o = { root: $('dl-org-root').value, stripPrefix: $('dl-org-strip').checked, categories: shown.categories, bundleMax: shown.bundleMax };
    for (const [k, id] of Object.entries(ORG_FIELDS)) o[k] = $(id).value;
    return o;
  };
  async function loadPolicy() {
    policy = await request('policy');
    $('dl-org-layout').replaceChildren(...Object.entries(policy.layouts).map(([v, label]) => make('option', { value: v, textContent: label })));
    showOrganization(policy.organization);
    $('dl-org-preset').value = 'custom';
    $('dl-mode').value = policy.formats.mode; $('dl-supplemental').checked = policy.formats.supplemental;
  }
  async function previewFolders() {
    const ids = [...selected].filter(id => loaded.has(id));
    if (!ids.length) { $('dl-org-status').textContent = 'Select purchases whose details were read.'; return; }
    const r = await request('preview', { purchaseIds: ids, organization: organization() });
    $('dl-org-status').textContent = 'Example locations. Nothing was saved or downloaded.';
    const STATE_TEXT = { existing: 'already used for this purchase', new: 'new', 'new-with-suffix': 'new; another purchase already uses this name, so a short code was added' };
    $('dl-org-list').replaceChildren(make('table', { className: 'dl-table' }, make('tbody', {}, ...r.folders.map(f => make('tr', {}, make('td', { textContent: f.example ?? f.folder }), make('td', { className: 'dl-muted', textContent: STATE_TEXT[f.state] ?? '' }))))));
  }
  async function saveOrganization() {
    const saved = await request('policy-set', { organization: organization(), formats: { mode: $('dl-mode').value, supplemental: $('dl-supplemental').checked } });
    policy = { ...policy, ...saved }; showOrganization(saved.organization); $('dl-org-preset').value = 'custom';
    $('dl-org-status').textContent = 'Folder settings saved. They apply to files you download from now on; files already downloaded stay where they are.';
  }
  // A preset fills in the individual settings, so what it means is visible before saving.
  $('dl-org-preset').addEventListener('change', () => { const p = policy?.presets?.[$('dl-org-preset').value]; if (p) showOrganization({ ...p, root: $('dl-org-root').value || p.root }); });
  for (const id of [...Object.values(ORG_FIELDS), 'dl-org-strip']) $(id).addEventListener('change', () => { $('dl-org-preset').value = 'custom'; });

  const formats = () => ({ mode: $('dl-mode').value, supplemental: $('dl-supplemental').checked, redownload: $('dl-redownload').checked });
  async function showPlan() {
    const ids = [...selected].filter(id => loaded.has(id));
    if (!ids.length) { $('dl-plan-summary').textContent = 'Read download details for the selected purchases first.'; return; }
    planResult = { ids, policy: formats(), ...(await request('plan', { purchaseIds: ids, policy: formats() })) };
    const s = planResult.summary;
    $('dl-plan-summary').textContent = `${plural(s.files, 'file')} from ${plural(s.items, 'title')}: ${D.formatBytes(s.knownBytes)}${s.unknownSize ? `, plus ${plural(s.unknownSize, 'file')} of unknown size` : ''}. ` +
      `${s.completedBefore ? `${plural(s.completedBefore, 'file')} already downloaded in this browser${planResult.policy.redownload ? ' will be downloaded again as new copies' : ' are skipped'}. ` : ''}${s.alreadyQueued ? `${plural(s.alreadyQueued, 'file')} already queued. ` : ''}${s.excluded ? `${plural(s.excluded, 'other file')} not chosen by the format setting. ` : ''}Nothing downloads until you select Download.`;
    const rows = planResult.entries.map(e => {
      const box = make('input', { type: 'checkbox', checked: e.include }); box.dataset.fileKey = e.fileKey;
      return make('tr', {}, make('td', {}, box), make('td', {}, make('strong', { textContent: e.itemTitle }), make('br'), make('span', { className: 'dl-muted', textContent: e.target })),
        make('td', { textContent: (e.label ?? e.format.toUpperCase()) + (e.supplemental ? ' (supplement)' : '') + (e.stale ? ' (listed earlier; Humble did not confirm it on the last read)' : '') }), make('td', { className: 'num', textContent: D.formatBytes(e.expectedSize ?? NaN) }),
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
    const r = await request('enqueue', { purchaseIds: planResult.ids, policy: planResult.policy, fileKeys: keys, label: `${plural(chosen.length, 'file')}` });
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
  const discovery = action => request('discovery-command', { action }).then(refresh, error => { $('dl-load-status').textContent = error.message; });
  $('dl-report').addEventListener('click', () => saveReport().catch(error => { $('dl-report-status').textContent = error.message; }));
  $('dl-open-humble').addEventListener('click', () => chrome.tabs.create({ url: 'https://www.humblebundle.com/home/library' }));
  $('dl-search').addEventListener('input', renderPurchases);
  $('dl-load').addEventListener('click', () => loadDetails().catch(error => { $('dl-load-status').textContent = error.message; }));
  $('dl-discover-new').addEventListener('click', () => request('discover', { mode: 'new' }).then(r => { $('dl-load-status').textContent = r.marked ? `Reading download details for ${plural(r.marked, 'purchase')} in the background. Nothing is downloaded.` : 'Details were already read for every purchase.'; refresh(); }, error => { $('dl-load-status').textContent = error.message; }));
  $('dl-discover-pause').addEventListener('click', () => discovery('pause'));
  $('dl-discover-resume').addEventListener('click', () => discovery('resume'));
  $('dl-discover-cancel').addEventListener('click', () => discovery('cancel'));
  $('dl-org-preview').addEventListener('click', () => previewFolders().catch(error => { $('dl-org-status').textContent = error.message; }));
  $('dl-org-save').addEventListener('click', () => saveOrganization().catch(error => { $('dl-org-status').textContent = error.message; }));
  $('dl-plan').addEventListener('click', () => showPlan().catch(error => { $('dl-plan-summary').textContent = error.message; }));
  $('dl-start').addEventListener('click', () => start().catch(showError));
  $('dl-pause-all').addEventListener('click', () => request('command', { action: 'pause-all' }).then(refresh, showError));
  $('dl-resume-all').addEventListener('click', () => request('command', { action: 'resume-all' }).then(refresh, showError));
  $('dl-clear').addEventListener('click', () => request('command', { action: 'clear-finished' }).then(refresh, showError));
  $('dl-safety-reset').addEventListener('click', () => request('command', { action: 'reset-safety-stop' }).then(refresh, showError));
  refresh(); loadInventory().catch(error => { $('dl-inventory-status').textContent = error.message; }); renderHistory(); loadPolicy().catch(() => {});
  setInterval(() => { if (document.visibilityState === 'visible') { refresh(); if (status?.counts.completed) renderHistory(); loadInventory().catch(() => {}); } }, 3000);
})();
